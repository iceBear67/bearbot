import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket as ServerWebSocket } from "ws";
import { createWSManager, wsTopics, type WSEvent, type WSStatus } from "@bearbot/ui-client/ws";

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("createWSManager against real WebSocketServer", () => {
  let wss: WebSocketServer;
  let baseUrl: string;
  let wsUrl: string;
  let serverSockets: ServerWebSocket[] = [];
  let serverMessages: Array<{ socket: ServerWebSocket; msg: Record<string, unknown> }> = [];
  const activeManagers: Array<ReturnType<typeof createWSManager>> = [];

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
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsUrl = `ws://127.0.0.1:${addr.port}/ui/api/v1/ws`;
  });

  afterEach(() => {
    while (activeManagers.length > 0) {
      activeManagers.pop()!.stop();
    }
    for (const s of serverSockets) {
      if (s.readyState === s.OPEN || s.readyState === s.CONNECTING) {
        s.terminate();
      }
    }
    serverSockets = [];
    serverMessages = [];
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => wss.close((err) => (err ? reject(err) : resolve())));
  });

  it("fails fast on invalid options or missing url/baseUrl outside browser", () => {
    expect(() => createWSManager({ pingIntervalMs: 0 })).toThrow(RangeError);
    expect(() => createWSManager({ initialBackoffMs: 2000, maxBackoffMs: 1000 })).toThrow(RangeError);
    expect(() => createWSManager({ pingIntervalMs: 3_000_000_000 })).toThrow(RangeError);

    const noTarget = createWSManager();
    expect(() => noTarget.start()).toThrow(/url or baseUrl/);

    const badProto = createWSManager({ baseUrl: "ftp://127.0.0.1:18080" });
    expect(() => badProto.start()).toThrow(/Unsupported WebSocket baseUrl protocol/);
  });

  it("connects via baseUrl, ref-counts subscriptions, routes topic events, and ignores malformed frames", async () => {
    const manager = createWSManager({ baseUrl, initialBackoffMs: 50, maxBackoffMs: 200 });
    activeManagers.push(manager);

    const statuses: WSStatus[] = [];
    const unsubStatus = manager.onStatus((s) => statuses.push(s));

    const gotA: WSEvent[] = [];
    const gotB: WSEvent[] = [];
    const topic = wsTopics.thread("t-42");
    const unsubA = manager.subscribe(topic, (ev) => gotA.push(ev));
    const unsubB = manager.subscribe(topic, (ev) => gotB.push(ev));

    manager.start();
    await waitFor(() => manager.getStatus() === "connected", 3000, "connected");
    await waitFor(() => serverMessages.some((m) => m.msg.type === "subscribe"), 2000, "subscribe frame");

    const subMsgs = serverMessages.filter((m) => m.msg.type === "subscribe");
    expect(subMsgs).toHaveLength(1);
    expect(subMsgs[0]!.msg.topics).toEqual(["thread:t-42"]);
    expect(statuses).toEqual(["disconnected", "connecting", "connected"]);

    const srvSock = serverSockets[0]!;
    srvSock.send("{broken-json");
    srvSock.send(JSON.stringify({ type: "event", topic: wsTopics.session, ts: 10, data: { ignored: true } }));
    srvSock.send(JSON.stringify({ type: "event", topic, ts: 11, data: { seq: 1 } }));
    await waitFor(() => gotA.length === 1 && gotB.length === 1, 2000, "both listeners notified");
    expect(gotA[0]).toEqual({ topic: "thread:t-42", ts: 11, data: { seq: 1 } });

    unsubA();
    srvSock.send(JSON.stringify({ type: "event", topic, ts: 12, data: { seq: 2 } }));
    await waitFor(() => gotB.length === 2, 2000, "second listener still active");
    expect(gotA).toHaveLength(1);
    expect(serverMessages.filter((m) => m.msg.type === "unsubscribe")).toHaveLength(0);

    unsubB();
    await waitFor(() => serverMessages.some((m) => m.msg.type === "unsubscribe"), 2000, "unsubscribe frame");
    expect(serverMessages.find((m) => m.msg.type === "unsubscribe")?.msg.topics).toEqual(["thread:t-42"]);

    unsubStatus();
  });

  it("reconnects via explicit url with re-subscription and resets reconnect state on stop()", async () => {
    const manager = createWSManager({ url: wsUrl, initialBackoffMs: 60, maxBackoffMs: 240 });
    activeManagers.push(manager);

    let reconnects = 0;
    const unsubReconnect = manager.onReconnect(() => {
      reconnects += 1;
    });
    const unsubTopic = manager.subscribe(wsTopics.overview, () => {});

    manager.start();
    await waitFor(() => serverSockets.length === 1 && manager.getStatus() === "connected", 3000, "initial connect");
    expect(reconnects).toBe(0);

    serverSockets[0]!.close(1011, "server restart");
    await waitFor(() => serverSockets.length === 2 && manager.getStatus() === "connected", 3000, "reconnect");
    await waitFor(
      () => serverMessages.some((m) => m.socket === serverSockets[1] && m.msg.type === "subscribe"),
      2000,
      "resubscribe after reconnect",
    );
    expect(reconnects).toBe(1);

    manager.stop();
    expect(manager.getStatus()).toBe("disconnected");
    manager.start();
    await waitFor(() => serverSockets.length === 3 && manager.getStatus() === "connected", 3000, "fresh start");
    expect(reconnects).toBe(1);

    unsubTopic();
    unsubReconnect();
  });

  it("ignores delayed close from replaced socket and halts reconnect on close code 1008", async () => {
    let revokedCount = 0;
    const manager = createWSManager({
      url: wsUrl,
      initialBackoffMs: 60,
      maxBackoffMs: 240,
      onRevoked: () => {
        revokedCount += 1;
      },
    });
    activeManagers.push(manager);

    const received: WSEvent[] = [];
    const unsub = manager.subscribe(wsTopics.workflows, (ev) => received.push(ev));

    manager.start();
    await waitFor(() => serverSockets.length === 1 && manager.getStatus() === "connected", 3000, "socket 1");
    const firstSock = serverSockets[0]!;

    manager.stop();
    manager.start();
    firstSock.close(1008, "stale socket revoked");

    await waitFor(() => serverSockets.length === 2 && manager.getStatus() === "connected", 3000, "socket 2");
    await waitFor(() => firstSock.readyState === firstSock.CLOSED, 2000, "socket 1 closed");
    expect(revokedCount).toBe(0);

    serverSockets[1]!.send(JSON.stringify({ type: "event", topic: wsTopics.workflows, ts: 99, data: { ok: true } }));
    await waitFor(() => received.length === 1, 2000, "socket 2 event");

    // Revoke active socket with 1008 -> callback fires and manager stays disconnected without reconnecting.
    serverSockets[1]!.close(1008, "session revoked");
    await waitFor(() => revokedCount === 1 && manager.getStatus() === "disconnected", 2000, "active socket revoked");
    const countAfterRevoke = serverSockets.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(serverSockets).toHaveLength(countAfterRevoke);
    expect(manager.getStatus()).toBe("disconnected");

    unsub();
  });
});
