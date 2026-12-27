import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ApiError, createBearbotClient, isUnauthenticatedAuthPath } from "@bearbot/ui-client/http";

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe("createBearbotClient against real HTTP server", () => {
  let server: http.Server;
  let baseUrl: string;
  const captured: CapturedRequest[] = [];
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const url = req.url ?? "/";
        captured.push({ method: req.method ?? "GET", url, headers: req.headers, body });

        if (url === "/ui/api/v1/echo" || url === "/custom/api/echo") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              method: req.method,
              url,
              uiHeader: req.headers["x-bearbot-ui"] ?? null,
              contentType: req.headers["content-type"] ?? null,
              customHeader: req.headers["x-custom-test"] ?? null,
              body,
            }),
          );
          return;
        }
        if (url === "/ui/api/v1/empty") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (url === "/ui/api/v1/head") {
          res.writeHead(200);
          res.end();
          return;
        }
        if (url === "/ui/api/v1/text-error") {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("upstream gateway down");
          return;
        }
        if (url === "/ui/api/v1/too-large") {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "daemon_response_too_large", error: "too large" }));
          return;
        }
        if (url === "/ui/api/v1/json-no-error-field") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: 123 }));
          return;
        }
        if (url === "/ui/api/v1/slow") {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
            }
          }, 500);
          pendingTimers.add(timer);
          req.on("close", () => {
            clearTimeout(timer);
            pendingTimers.delete(timer);
          });
          return;
        }
        if (url.startsWith("/ui/api/v1/unauth/")) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (
          url.startsWith("/ui/api/v1/auth/") &&
          url !== "/ui/api/v1/auth/ok"
        ) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "session expired" }));
          return;
        }
        if (url.startsWith("/ui/api/v1/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, method: req.method, url, body: body ? JSON.parse(body) : null }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(() => {
    captured.length = 0;
  });

  afterAll(async () => {
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("fails fast outside a browser when baseUrl is omitted", async () => {
    const client = createBearbotClient();
    await expect(client.getAuthConfig()).rejects.toThrow(/baseUrl/);
  });

  it("supports custom baseUrl, apiPrefix, headers, and X-Bearbot-UI rules", async () => {
    const client = createBearbotClient({
      baseUrl: `${baseUrl}/`,
      apiPrefix: "/custom/api/",
      headers: { "X-Custom-Test": "default" },
    });

    const getRes = await client.request<{
      url: string;
      uiHeader: string | null;
      contentType: string | null;
      customHeader: string | null;
    }>("/echo");
    expect(getRes.url).toBe("/custom/api/echo");
    expect(getRes.uiHeader).toBeNull();
    expect(getRes.contentType).toBeNull();
    expect(getRes.customHeader).toBe("default");

    const postRes = await client.request<{
      method: string;
      uiHeader: string | null;
      contentType: string | null;
      customHeader: string | null;
      body: string;
    }>("echo", {
      method: "POST",
      headers: { "X-Custom-Test": "override" },
      body: { hello: "world" },
    });
    expect(postRes.method).toBe("POST");
    expect(postRes.uiHeader).toBe("1");
    expect(postRes.contentType).toBe("application/json");
    expect(postRes.customHeader).toBe("override");
    expect(JSON.parse(postRes.body)).toEqual({ hello: "world" });
  });

  it("handles empty responses, error codes, and custom formatError hook", async () => {
    const defaultClient = createBearbotClient({ baseUrl });

    expect(await defaultClient.request<null>("/empty")).toBeNull();
    expect(await defaultClient.request<null>("/head", { method: "HEAD" })).toBeNull();
    expect(captured[1]?.headers["x-bearbot-ui"]).toBeUndefined();

    await expect(defaultClient.request("/text-error")).rejects.toMatchObject({
      name: "ApiError",
      status: 502,
      message: "upstream gateway down",
    });

    await expect(defaultClient.request("/too-large")).rejects.toMatchObject({
      name: "ApiError",
      status: 502,
      code: "daemon_response_too_large",
      message: "Daemon response too large",
    });

    await expect(defaultClient.request("/json-no-error-field")).rejects.toMatchObject({
      name: "ApiError",
      status: 500,
      message: "Request failed (HTTP 500)",
    });

    const customClient = createBearbotClient({
      baseUrl,
      formatError: ({ status, code }) => `custom:${status}:${code ?? "none"}`,
    });
    await expect(customClient.request("/too-large")).rejects.toMatchObject({
      status: 502,
      code: "daemon_response_too_large",
      message: "custom:502:daemon_response_too_large",
    });
  });

  it("isolates onUnauthorized per client instance and skips public auth endpoints", async () => {
    let callsA = 0;
    let callsB = 0;
    const clientA = createBearbotClient({ baseUrl, onUnauthorized: () => { callsA += 1; } });
    const clientB = createBearbotClient({ baseUrl, onUnauthorized: () => { callsB += 1; } });

    await expect(clientA.request("/unauth/overview")).rejects.toBeInstanceOf(ApiError);
    await expect(clientA.listPasskeys()).rejects.toBeInstanceOf(ApiError);
    expect(callsA).toBe(2);
    expect(callsB).toBe(0);

    for (const publicPath of [
      "/auth/config",
      "/auth/me",
      "/auth/me?t=1",
      "/auth/logout",
      "/auth/token/challenge",
      "/auth/challenges/ch1/wait",
      "/auth/passkey/login/begin",
      "/auth/passkey/register/finish",
    ]) {
      expect(isUnauthenticatedAuthPath(publicPath)).toBe(true);
      await expect(clientA.request(publicPath)).rejects.toBeInstanceOf(ApiError);
    }
    expect(isUnauthenticatedAuthPath("/auth/passkeys")).toBe(false);
    expect(callsA).toBe(2);
  });

  it("encodes query params, path segments, and request bodies across domain methods", async () => {
    const client = createBearbotClient({ baseUrl });

    await client.getOverview({ start: "2026-12-01", end: "2026-12-07" });
    await client.listThreads({ limit: 25, search: "deploy prod" });
    await client.getThreadMessages("tg:chat/1", { limit: 40, before: 99, search: "err" });
    await client.renameThread("tg:chat/1", "Release Room");
    await client.getSession({ limit: 50, after: 12, sessionId: "s-1", includeLive: false });
    await client.runSessionAction({ action: "compact", instructions: "keep summary" });
    await client.getSubagent("run/1", { afterSeq: 7 });
    await client.getWorkflow("wf/2", { afterSeq: 3 });
    await client.getLogs({ target: "gateway", n: 200 });
    await client.getSnapshotDiff({ ref: "snap-1", ref2: "snap-2" });
    await client.createVaultCredential({
      name: "GH_TOKEN",
      secret: "s3cr3t",
      hosts: ["api.github.com"],
      pathPrefixes: ["/repos"],
      placements: ["header:authorization"],
      applyToHttp: false,
      cleanResponse: true,
    });
    await client.revealVaultCredential("GH_TOKEN");
    await client.triggerRollback({ snapshot: "snap-1" });

    expect(captured.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /ui/api/v1/overview?start=2026-12-01&end=2026-12-07",
      "GET /ui/api/v1/threads?limit=25&search=deploy+prod",
      "GET /ui/api/v1/threads/tg%3Achat%2F1/messages?limit=40&before=99&search=err",
      "PUT /ui/api/v1/threads/tg%3Achat%2F1/name",
      "GET /ui/api/v1/session?limit=50&after=12&sessionId=s-1&includeLive=0",
      "POST /ui/api/v1/session/action",
      "GET /ui/api/v1/subagents/run%2F1?afterSeq=7",
      "GET /ui/api/v1/workflows/wf%2F2?afterSeq=3",
      "GET /ui/api/v1/logs?target=gateway&n=200",
      "GET /ui/api/v1/snapshots/diff?ref=snap-1&ref2=snap-2",
      "POST /ui/api/v1/vault/credentials",
      "POST /ui/api/v1/vault/credentials/GH_TOKEN/reveal",
      "POST /ui/api/v1/rollback",
    ]);

    expect(JSON.parse(captured[3]!.body)).toEqual({ channelName: "Release Room" });
    expect(JSON.parse(captured[5]!.body)).toEqual({ action: "compact", instructions: "keep summary" });
    expect(JSON.parse(captured[12]!.body)).toEqual({ snapshot: "snap-1" });
    expect(captured[3]!.headers["x-bearbot-ui"]).toBe("1");
  });

  it("supports AbortSignal cancellation", async () => {
    const client = createBearbotClient({ baseUrl });
    const controller = new AbortController();
    const pending = client.request("/slow", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});
