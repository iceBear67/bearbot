import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket as ServerWebSocket } from "ws";
import { wsManager, type WSEvent, type WSStatus } from "../src/api/ws";

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("WSManager against real WebSocketServer", () => {
  let wss: WebSocketServer;
  let serverSockets: ServerWebSocket[] = [];
  let serverMessages: Array<{ socket: ServerWebSocket; msg: Record<string, unknown> }> = [];
  const prevWindow = (globalThis as { window?: unknown }).window;

  beforeAll(async () => {
    wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ui/api/v1/ws" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    wss.on("connection", (ws) => {
      serverSockets.push(ws);
      ws.on("message", (raw) => {
        try {
          serverMessages.push({ socket: ws, msg: JSON.parse(raw.toString("utf8")) as Record<string, unknown> });
        } catch {
          // ignore
        }
      });
    });
    const addr = wss.address() as AddressInfo;
    (globalThis as { window?: unknown }).window = {
      location: { protocol: "http:", host: `127.0.0.1:${addr.port}` },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
  });

  afterEach(() => {
    wsManager.stop();
    wsManager.setRevokedHandler(() => {});
    for (const s of serverSockets) {
      if (s.readyState === s.OPEN || s.readyState === s.CONNECTING) {
        s.terminate();
      }
    }
    serverSockets = [];
    serverMessages = [];
  });

  afterAll(async () => {
    wsManager.stop();
    (globalThis as { window?: unknown }).window = prevWindow;
    await new Promise<void>((resolve, reject) => wss.close((err) => (err ? reject(err) : resolve())));
  });

  it("ref-counts topic subscriptions, routes events, and tolerates malformed frames", async () => {
    const statuses: WSStatus[] = [];
    const unsubStatus = wsManager.onStatus((s) => statuses.push(s));

    const gotA: WSEvent[] = [];
    const gotB: WSEvent[] = [];
    const unsubA = wsManager.subscribe("overview", (ev) => gotA.push(ev));
    const unsubB = wsManager.subscribe("overview", (ev) => gotB.push(ev));

    wsManager.start();
    await waitFor(() => wsManager.getStatus() === "connected", 3000, "connected");
    await waitFor(() => serverMessages.some((m) => m.msg.type === "subscribe"), 2000, "initial subscribe");

    const subMsgs = serverMessages.filter((m) => m.msg.type === "subscribe");
    expect(subMsgs).toHaveLength(1);
    expect(subMsgs[0].msg.topics).toEqual(["overview"]);
    expect(statuses).toEqual(["disconnected", "connecting", "connected"]);

    // Malformed frame followed by unrelated topic followed by matching topic
    const srvSock = serverSockets[0];
    srvSock.send("{broken-json");
    srvSock.send(JSON.stringify({ type: "event", topic: "session", ts: 10, data: { ignored: true } }));
    srvSock.send(JSON.stringify({ type: "event", topic: "overview", ts: 11, data: { n: 1 } }));
    await waitFor(() => gotA.length === 1 && gotB.length === 1, 2000, "both listeners receive overview event");
    expect(gotA[0]).toEqual({ topic: "overview", ts: 11, data: { n: 1 } });
    expect(gotB[0]).toEqual({ topic: "overview", ts: 11, data: { n: 1 } });

    // Removing first listener does NOT send unsubscribe
    unsubA();
    srvSock.send(JSON.stringify({ type: "event", topic: "overview", ts: 12, data: { n: 2 } }));
    await waitFor(() => gotB.length === 2, 2000, "remaining listener receives event");
    expect(gotA).toHaveLength(1);
    expect(serverMessages.filter((m) => m.msg.type === "unsubscribe")).toHaveLength(0);

    // Removing last listener sends unsubscribe
    unsubB();
    await waitFor(
      () => serverMessages.some((m) => m.msg.type === "unsubscribe"),
      2000,
      "unsubscribe on last listener",
    );
    expect(serverMessages.find((m) => m.msg.type === "unsubscribe")?.msg.topics).toEqual(["overview"]);

    unsubStatus();
  });

  it("reconnects with re-subscription and fires onReconnect, and stop() resets hasConnectedOnce", async () => {
    let reconnects = 0;
    const unsubReconnect = wsManager.onReconnect(() => {
      reconnects += 1;
    });
    const unsubTopic = wsManager.subscribe("session", () => {});

    wsManager.start();
    await waitFor(() => serverSockets.length === 1 && wsManager.getStatus() === "connected", 3000, "first connect");
    expect(reconnects).toBe(0);

    // Drop connection from server with 1011 -> client must reconnect (~1s backoff) and fire onReconnect
    serverSockets[0].close(1011, "server restart");
    await waitFor(() => serverSockets.length === 2 && wsManager.getStatus() === "connected", 3500, "reconnect");
    await waitFor(
      () => serverMessages.some((m) => m.socket === serverSockets[1] && m.msg.type === "subscribe"),
      2000,
      "resubscribe after reconnect",
    );
    expect(reconnects).toBe(1);

    // stop() resets hasConnectedOnce and backoffMs so subsequent start() (re-login) does NOT fire onReconnect
    wsManager.stop();
    expect(wsManager.getStatus()).toBe("disconnected");
    wsManager.start();
    await waitFor(() => serverSockets.length === 3 && wsManager.getStatus() === "connected", 3000, "fresh login connect");
    expect(reconnects).toBe(1);

    unsubTopic();
    unsubReconnect();
  });

  it("ignores delayed close event from a replaced socket so new active socket stays intact", async () => {
    let revokedCount = 0;
    wsManager.setRevokedHandler(() => {
      revokedCount += 1;
    });
    const received: WSEvent[] = [];
    const unsub = wsManager.subscribe("overview", (ev) => received.push(ev));

    wsManager.start();
    await waitFor(() => serverSockets.length === 1 && wsManager.getStatus() === "connected", 3000, "socket 1 connected");
    const firstServerSock = serverSockets[0];

    // Stop and immediately start a new connection before socket 1 finishes closing;
    // server also sends 1008 on socket 1 as it tears down.
    wsManager.stop();
    wsManager.start();
    firstServerSock.close(1008, "stale session revoked");

    await waitFor(() => serverSockets.length === 2 && wsManager.getStatus() === "connected", 3000, "socket 2 connected");
    await waitFor(() => firstServerSock.readyState === firstServerSock.CLOSED, 2000, "socket 1 closed");

    // Socket 2 must remain connected, receive events, and never trigger onRevoked.
    expect(wsManager.getStatus()).toBe("connected");
    expect(revokedCount).toBe(0);
    await waitFor(
      () => serverMessages.some((m) => m.socket === serverSockets[1] && m.msg.type === "subscribe"),
      2000,
      "socket 2 subscribed",
    );
    serverSockets[1].send(JSON.stringify({ type: "event", topic: "overview", ts: 99, data: { alive: true } }));
    await waitFor(() => received.length === 1, 2000, "socket 2 receives event");
    expect(received[0].data).toEqual({ alive: true });
    expect(revokedCount).toBe(0);

    unsub();
  });

  it("handles close code 1008 by invoking onRevoked and halting reconnects", async () => {
    let revokedCount = 0;
    wsManager.setRevokedHandler(() => {
      revokedCount += 1;
    });

    wsManager.start();
    await waitFor(() => serverSockets.length === 1 && wsManager.getStatus() === "connected", 3000, "connected before 1008");

    serverSockets[0].close(1008, "session revoked");
    await waitFor(() => revokedCount === 1 && wsManager.getStatus() === "disconnected", 2000, "revoked callback");

    // Confirm no reconnect attempt is made after 1008 (wait > 1s initial backoff)
    await new Promise((r) => setTimeout(r, 1250));
    expect(serverSockets).toHaveLength(1);
    expect(wsManager.getStatus()).toBe("disconnected");
  });
});
