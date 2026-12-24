import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ApiError,
  apiRequest,
  formatBytes,
  formatDurationSec,
  formatMs,
  formatNumber,
  formatTime,
  onUnauthorized,
} from "../src/api/client";

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe("apiRequest against real HTTP server", () => {
  let server: http.Server;
  let origin: string;
  const captured: CapturedRequest[] = [];
  const prevWindow = (globalThis as { window?: unknown }).window;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const url = req.url ?? "/";
        captured.push({ method: req.method ?? "GET", url, headers: req.headers, body });

        if (url === "/ui/api/v1/echo") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              method: req.method,
              uiHeader: req.headers["x-bearbot-ui"] ?? null,
              contentType: req.headers["content-type"] ?? null,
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
        if (url === "/ui/api/v1/json-no-error-field") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: 123 }));
          return;
        }
        if (url === "/ui/api/v1/slow") {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
            }
          }, 500);
          return;
        }
        if (url.startsWith("/ui/api/v1/")) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "未登录或会话已过期" }));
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
    origin = `http://127.0.0.1:${addr.port}`;
    (globalThis as { window?: unknown }).window = { location: { origin } };
  });

  afterEach(() => {
    captured.length = 0;
    onUnauthorized(() => {});
  });

  afterAll(async () => {
    (globalThis as { window?: unknown }).window = prevWindow;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("sends X-Bearbot-UI on mutating methods and omits it on GET/HEAD", async () => {
    const getRes = await apiRequest<{ uiHeader: string | null; contentType: string | null }>("/echo");
    expect(getRes.uiHeader).toBeNull();
    expect(getRes.contentType).toBeNull();

    const headRes = await apiRequest<null>("/head", { method: "HEAD" });
    expect(headRes).toBeNull();
    expect(captured[1]?.headers["x-bearbot-ui"]).toBeUndefined();

    const postNoBody = await apiRequest<{ uiHeader: string | null; contentType: string | null }>("/echo", {
      method: "POST",
    });
    expect(postNoBody.uiHeader).toBe("1");
    expect(postNoBody.contentType).toBeNull();

    const postWithBody = await apiRequest<{ uiHeader: string | null; contentType: string | null; body: string }>(
      "/echo",
      { method: "POST", body: { name: "bearbot" } },
    );
    expect(postWithBody.uiHeader).toBe("1");
    expect(postWithBody.contentType).toBe("application/json");
    expect(JSON.parse(postWithBody.body)).toEqual({ name: "bearbot" });

    for (const method of ["PUT", "DELETE"] as const) {
      const res = await apiRequest<{ method: string; uiHeader: string | null }>("/echo", { method });
      expect(res.method).toBe(method);
      expect(res.uiHeader).toBe("1");
    }
  });

  it("returns null for empty responses and parses non-JSON / fallback error bodies", async () => {
    const empty = await apiRequest<null>("/empty");
    expect(empty).toBeNull();

    await expect(apiRequest("/text-error")).rejects.toMatchObject({
      name: "ApiError",
      status: 502,
      message: "upstream gateway down",
    });

    await expect(apiRequest("/json-no-error-field")).rejects.toMatchObject({
      name: "ApiError",
      status: 500,
      message: "请求失败（HTTP 500）",
    });
  });

  it("invokes onUnauthorized on 401 for protected routes including /auth/passkeys, but skips unauthenticated auth routes", async () => {
    let unauthorizedCount = 0;
    onUnauthorized(() => {
      unauthorizedCount += 1;
    });

    for (const protectedPath of ["/overview", "/auth/passkeys", "/auth/passkeys/pk-123"]) {
      const before = unauthorizedCount;
      await expect(apiRequest(protectedPath)).rejects.toBeInstanceOf(ApiError);
      expect(unauthorizedCount, `expected onUnauthorized for ${protectedPath}`).toBe(before + 1);
    }

    const countAfterProtected = unauthorizedCount;
    for (const publicAuthPath of [
      "/auth/config",
      "/auth/me",
      "/auth/me?t=1",
      "/auth/logout",
      "/auth/token/challenge",
      "/auth/challenges/ch1/wait",
      "/auth/passkey/login/begin",
      "/auth/passkey/login/finish",
      "/auth/passkey/register/begin",
      "/auth/passkey/register/finish",
    ]) {
      await expect(apiRequest(publicAuthPath)).rejects.toBeInstanceOf(ApiError);
      expect(unauthorizedCount, `unexpected onUnauthorized for ${publicAuthPath}`).toBe(countAfterProtected);
    }
  });

  it("supports AbortSignal cancellation", async () => {
    const controller = new AbortController();
    const pending = apiRequest("/slow", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});

describe("client formatting helpers", () => {
  it("formats negative numbers with sign preserved", () => {
    expect(formatNumber(-42)).toBe("-42");
    expect(formatNumber(-1_250)).toBe("-1.25K");
    expect(formatNumber(-1_000_000)).toBe("-1M");
    expect(formatNumber(-2_500_000_000)).toBe("-2.5B");
  });

  it("formats bytes across binary units", () => {
    expect(formatBytes(-10)).toBe("0 B");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.00 KiB");
    expect(formatBytes(15 * 1024)).toBe("15.0 KiB");
    expect(formatBytes(200 * 1024 * 1024)).toBe("200 MiB");
    expect(formatBytes(2.5 * 1024 ** 3)).toBe("2.50 GiB");
    expect(formatBytes(3 * 1024 ** 4)).toBe("3.00 TiB");
  });

  it("formats durations, milliseconds and timestamps", () => {
    expect(formatDurationSec(-5)).toBe("0秒");
    expect(formatDurationSec(0)).toBe("0秒");
    expect(formatDurationSec(45)).toBe("45秒");
    expect(formatDurationSec(125)).toBe("2分 5秒");
    expect(formatDurationSec(3660)).toBe("1时 1分");
    expect(formatDurationSec(90061)).toBe("1天 1时 1分");

    expect(formatMs(42.6)).toBe("43ms");
    expect(formatMs(999)).toBe("999ms");
    expect(formatMs(1000)).toBe("1.00s");
    expect(formatMs(2345)).toBe("2.35s");

    expect(formatTime(null)).toBe("—");
    expect(formatTime(undefined)).toBe("—");
    expect(formatTime(0)).toBe("—");
    expect(formatTime("not-a-date")).toBe("not-a-date");
    expect(formatTime(1_700_000_000_000)).toMatch(/2023/);
    expect(formatTime("2026-12-24T00:00:00Z")).toMatch(/2026/);
  });
});
