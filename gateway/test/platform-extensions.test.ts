import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { APP_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND } from "../src/rpc.ts";
import type { WirePlatformExtension } from "../src/types.ts";
import { createInProcessGateway, putBinding, RpcPeer, waitFor } from "./helpers.ts";

const QQ_PLATFORM = { qq: { appId: "102000000", clientSecret: "not-a-real-secret", sandbox: true, markdown: true } };
const GROUP_OPENID = "G_MUTE_TEST_1";
const GROUP = `qq:group/${GROUP_OPENID}`;
const C2C = "qq:c2c/U_C2C_TEST_1";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

type RecordedRequest = {
  method: string;
  url: string;
  auth: string | undefined;
  body: Record<string, unknown> | null;
};

async function startMockQQApi(
  handler: (req: RecordedRequest, res: ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; tokenEndpoint: string; requests: RecordedRequest[]; close(): Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/app/getAppAccessToken") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "test-access-token", expires_in: 7200 }));
        return;
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "",
        auth: req.headers.authorization,
        body: raw === "" ? null : (JSON.parse(raw) as Record<string, unknown>),
      };
      requests.push(recorded);
      void Promise.resolve(handler(recorded, res)).catch((err: unknown) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: String(err) }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    tokenEndpoint: `${baseUrl}/app/getAppAccessToken`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function setQQEndpoints(baseUrl: string, tokenEndpoint: string): () => void {
  const prevApi = process.env.QQ_API_BASE_URL;
  const prevTok = process.env.QQ_TOKEN_URL;
  process.env.QQ_API_BASE_URL = baseUrl;
  process.env.QQ_TOKEN_URL = tokenEndpoint;
  return () => {
    if (prevApi === undefined) delete process.env.QQ_API_BASE_URL;
    else process.env.QQ_API_BASE_URL = prevApi;
    if (prevTok === undefined) delete process.env.QQ_TOKEN_URL;
    else process.env.QQ_TOKEN_URL = prevTok;
  };
}

describe("gateway platform extensions protocol & QQ group mute", () => {
  test("hello and platform.list return empty when QQ is disabled; platform.call fails with APP_ERROR", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bbext-noqq-",
      name: "ext-noqq",
      config: { platforms: {} },
      withChat: false,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());

    await gw.peer!.close();
    const peer = await RpcPeer.connect(gw.cfg.gatewaySocket);
    cleanups.push(() => peer.close());

    const hello = (await peer.request("hello", {})) as { extensions: WirePlatformExtension[] };
    expect(hello.extensions).toEqual([]);
    expect(await peer.request("platform.list", {})).toEqual({ extensions: [] });

    const err = await peer.requestError("platform.call", {
      platform: "qq",
      action: "group.mute.get",
      params: { target: GROUP },
    });
    expect(err).toMatchObject({ code: APP_ERROR, message: "平台 qq 没有启用" });
  });

  test("PlatformExtensions.register fails fast on invalid names, empty description, or duplicates", async () => {
    const gw = await createInProcessGateway({
      prefix: "/tmp/bbext-reg-",
      name: "ext-reg",
      config: { platforms: {} },
      withChat: false,
    });
    cleanups.push(() => gw.close());

    const base = {
      platform: "custom",
      action: "ping.one",
      description: "test action",
      readOnly: true,
      paramsSchema: z.strictObject({}),
      execute: async () => ({ ok: true }),
    };

    expect(() => gw.platformExtensions.register({ ...base, platform: "Bad-Name" })).toThrow(/非法的平台扩展名/);
    expect(() => gw.platformExtensions.register({ ...base, action: "bad..action" })).toThrow(/非法的平台扩展操作名/);
    expect(() => gw.platformExtensions.register({ ...base, description: "   " })).toThrow(/缺少 description/);
    gw.platformExtensions.register(base);
    expect(() => gw.platformExtensions.register(base)).toThrow(/重复注册/);
  });

  test("hello, platform.list, and QQ group.mute.get / group.mute.update work end-to-end with strict validation", async () => {
    const api = await startMockQQApi((req, res) => {
      if (req.method === "GET" && req.url === `/v2/groups/${GROUP_OPENID}/restrict_chat_setting`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            global_rule: { mode: "none" },
            members: [
              {
                member_openid: "MEMBER_1",
                mute_expire_at: "2026-12-26T20:00:00+08:00",
                username: "Alice",
              },
            ],
            extra_qq_field: "kept",
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === `/v2/groups/${GROUP_OPENID}/restrict_chat_setting`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ updated: true }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 404, message: "not found" }));
    });
    cleanups.push(() => api.close());
    cleanups.push(setQQEndpoints(api.baseUrl, api.tokenEndpoint));

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbext-qq-",
      name: "ext-qq",
      config: { platforms: QQ_PLATFORM },
      withChat: false,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());

    await gw.peer!.close();
    const peer = await RpcPeer.connect(gw.cfg.gatewaySocket);
    cleanups.push(() => peer.close());

    const hello = (await peer.request("hello", {})) as { extensions: WirePlatformExtension[] };
    expect(hello.extensions.map((e) => [e.platform, e.action, e.readOnly])).toEqual([
      ["qq", "group.mute.get", true],
      ["qq", "group.mute.update", false],
    ]);
    expect(hello.extensions[0]!.inputSchema).toMatchObject({
      type: "object",
      required: ["target"],
    });
    expect(hello.extensions[1]!.inputSchema).toMatchObject({
      type: "object",
      required: ["target", "members"],
    });

    expect(await peer.request("platform.list", { platform: "qq" })).toEqual({ extensions: hello.extensions });
    expect(await peer.request("platform.list", { platform: "telegram" })).toEqual({ extensions: [] });

    // Unknown action on enabled platform -> METHOD_NOT_FOUND
    expect(await peer.requestError("platform.call", { platform: "qq", action: "group.nonexistent" })).toMatchObject({
      code: METHOD_NOT_FOUND,
    });

    // Malformed envelope -> INVALID_PARAMS
    expect((await peer.requestError("platform.call", { platform: "", action: "group.mute.get" })).code).toBe(INVALID_PARAMS);
    expect((await peer.requestError("platform.call", { platform: "qq", action: "group.mute.get", params: [] })).code).toBe(INVALID_PARAMS);

    // Unbound group -> APP_ERROR before any HTTP request
    expect(
      await peer.requestError("platform.call", {
        platform: "qq",
        action: "group.mute.get",
        params: { target: GROUP },
      }),
    ).toMatchObject({ code: APP_ERROR, message: `目标 ${GROUP} 不是已绑定的频道` });
    expect(api.requests).toHaveLength(0);

    // Bind group and C2C
    putBinding(gw.repo, GROUP, { channelName: "测试群" });
    putBinding(gw.repo, C2C, { channelName: "私聊" });

    // Bound C2C or wrong platform -> INVALID_PARAMS before any HTTP request
    expect(
      (await peer.requestError("platform.call", { platform: "qq", action: "group.mute.get", params: { target: C2C } })).code,
    ).toBe(INVALID_PARAMS);
    expect(
      (await peer.requestError("platform.call", { platform: "qq", action: "group.mute.get", params: { target: "telegram:-100" } })).code,
    ).toBe(INVALID_PARAMS);

    const futureExpireA = new Date(Date.now() + 3_600_000).toISOString().replace("Z", "+00:00");
    const futureExpireB = new Date(Date.now() + 7_200_000).toISOString();

    // Parameter validation errors on group.mute.update -> INVALID_PARAMS, zero HTTP requests
    const badUpdateParams: Record<string, unknown>[] = [
      { target: GROUP, members: [] },
      {
        target: GROUP,
        members: Array.from({ length: 11 }, (_, i) => ({ op: "del", member: `qq:M${i}` })),
      },
      { target: GROUP, members: [{ op: "add", member: "qq:M1" }] },
      { target: GROUP, members: [{ op: "add", member: "qq:M1", muteExpireAt: "2026-12-26 20:00:00" }] },
      { target: GROUP, members: [{ op: "add", member: "qq:M1", muteExpireAt: "2020-01-01T00:00:00Z" }] },
      { target: GROUP, members: [{ op: "del", member: "qq:M1", muteExpireAt: futureExpireA }] },
      { target: GROUP, members: [{ op: "del", member: "telegram:123" }] },
      { target: GROUP, members: [{ op: "del", member: "qq:" }] },
      { target: GROUP, members: [{ op: "del", member: "qq:group/G1" }] },
      { target: GROUP, members: [{ op: "del", member: " qq:M1 " }] },
    ];
    for (const params of badUpdateParams) {
      const err = await peer.requestError("platform.call", { platform: "qq", action: "group.mute.update", params });
      expect(err.code, JSON.stringify(params)).toBe(INVALID_PARAMS);
    }
    expect(api.requests).toHaveLength(0);

    // group.mute.get succeeds and preserves QQ payload
    const got = (await peer.request("platform.call", {
      platform: "qq",
      action: "group.mute.get",
      params: { target: GROUP },
    })) as { result: Record<string, unknown> };
    expect(got.result).toEqual({
      global_rule: { mode: "none" },
      members: [
        {
          member_openid: "MEMBER_1",
          mute_expire_at: "2026-12-26T20:00:00+08:00",
          username: "Alice",
        },
      ],
      extra_qq_field: "kept",
    });

    // group.mute.update normalizes qq: prefix and bare openid for add/update/del
    const updated = (await peer.request("platform.call", {
      platform: "qq",
      action: "group.mute.update",
      params: {
        target: GROUP,
        members: [
          { op: "add", member: "qq:MEMBER_A", muteExpireAt: futureExpireA },
          { op: "update", member: "MEMBER_B", muteExpireAt: futureExpireB },
          { op: "del", member: "qq:MEMBER_C" },
        ],
      },
    })) as { result: Record<string, unknown> };
    expect(updated.result).toEqual({ updated: true });

    expect(api.requests).toEqual([
      {
        method: "GET",
        url: `/v2/groups/${GROUP_OPENID}/restrict_chat_setting`,
        auth: "QQBot test-access-token",
        body: null,
      },
      {
        method: "POST",
        url: `/v2/groups/${GROUP_OPENID}/restrict_chat_setting`,
        auth: "QQBot test-access-token",
        body: {
          members: [
            { member_openid: "MEMBER_A", mute_expire_at: futureExpireA, op: "add" },
            { member_openid: "MEMBER_B", mute_expire_at: futureExpireB, op: "update" },
            { member_openid: "MEMBER_C", op: "del" },
          ],
        },
      },
    ]);
  });

  test("QQ permission errors propagate fail-fast as APP_ERROR and whenIdle waits for inflight calls", async () => {
    let releaseGet: (() => void) | null = null;
    const api = await startMockQQApi(async (req, res) => {
      if (req.method === "GET") {
        await new Promise<void>((resolve) => {
          releaseGet = resolve;
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ global_rule: { mode: "none" }, members: [] }));
        return;
      }
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 11282, message: "ErrorCheckAdminNotPass", trace_id: "trace-mute-403" }));
    });
    cleanups.push(() => api.close());
    cleanups.push(setQQEndpoints(api.baseUrl, api.tokenEndpoint));

    const gw = await createInProcessGateway({
      prefix: "/tmp/bbext-err-",
      name: "ext-err",
      config: { platforms: QQ_PLATFORM },
      withChat: false,
      listenBridge: true,
    });
    cleanups.push(() => gw.close());
    putBinding(gw.repo, GROUP);

    const peer = gw.peer!;

    // 1. Permission error propagates with QQ error details
    const err = await peer.requestError("platform.call", {
      platform: "qq",
      action: "group.mute.update",
      params: { target: GROUP, members: [{ op: "del", member: "qq:MEMBER_1" }] },
    });
    expect(err.code).toBe(APP_ERROR);
    expect(err.message).toContain("平台扩展调用失败");
    expect(err.message).toContain("11282");

    // 2. whenIdle() waits until inflight platform.call finishes
    const inflightCall = peer.request("platform.call", {
      platform: "qq",
      action: "group.mute.get",
      params: { target: GROUP },
    });
    const release = await waitFor("GET handler entered", () => releaseGet ?? undefined);
    let idleDone = false;
    const idlePromise = gw.platformExtensions.whenIdle().then(() => {
      idleDone = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(idleDone).toBe(false);
    release();
    await inflightCall;
    await idlePromise;
    expect(idleDone).toBe(true);
  });
});
