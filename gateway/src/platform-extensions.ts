import { z } from "zod";
import type { Platforms } from "./platforms.ts";
import { registerQQExtensions } from "./qq-extensions.ts";
import { platformOf, type Repo } from "./repo.ts";
import { APP_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND, RpcError, parseParams } from "./rpc.ts";
import type { WirePlatformExtension } from "./types.ts";

const PLATFORM_NAME_RE = /^[a-z0-9_]+$/;
const ACTION_NAME_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;

export interface PlatformExtensionContext {
  assertBoundChannel(target: string): string;
}

export interface PlatformExtensionDefinition<S extends z.ZodType = z.ZodType> {
  platform: string;
  action: string;
  description: string;
  readOnly: boolean;
  paramsSchema: S;
  execute: (params: z.infer<S>, ctx: PlatformExtensionContext) => Promise<unknown>;
}

type RegisteredExtension = {
  def: PlatformExtensionDefinition;
  descriptor: WirePlatformExtension;
};

export class PlatformExtensions {
  private readonly entries = new Map<string, RegisteredExtension>();
  private inflight = 0;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: { platforms: Platforms; repo: Repo }) {}

  register<S extends z.ZodType>(def: PlatformExtensionDefinition<S>): void {
    if (!PLATFORM_NAME_RE.test(def.platform)) {
      throw new Error(`非法的平台扩展名：${def.platform}`);
    }
    if (!ACTION_NAME_RE.test(def.action)) {
      throw new Error(`非法的平台扩展操作名：${def.action}`);
    }
    if (def.description.trim() === "") {
      throw new Error(`平台扩展 ${def.platform}.${def.action} 缺少 description`);
    }
    const key = `${def.platform}:${def.action}`;
    if (this.entries.has(key)) {
      throw new Error(`平台扩展重复注册：${def.platform}.${def.action}`);
    }
    const inputSchema = z.toJSONSchema(def.paramsSchema) as Record<string, unknown>;
    this.entries.set(key, {
      def: def as unknown as PlatformExtensionDefinition,
      descriptor: {
        platform: def.platform,
        action: def.action,
        description: def.description,
        readOnly: def.readOnly,
        inputSchema,
      },
    });
  }

  list(platform?: string): WirePlatformExtension[] {
    const out: WirePlatformExtension[] = [];
    for (const entry of this.entries.values()) {
      const p = entry.descriptor.platform;
      if (this.deps.platforms.adapters[p] === undefined) continue;
      if (platform !== undefined && p !== platform) continue;
      out.push(structuredClone(entry.descriptor));
    }
    return out;
  }

  async call(platform: string, action: string, rawParams: unknown): Promise<unknown> {
    const adapter = this.deps.platforms.adapters[platform];
    if (!adapter) {
      throw new RpcError(APP_ERROR, `平台 ${platform} 没有启用`);
    }
    const entry = this.entries.get(`${platform}:${action}`);
    if (!entry) {
      throw new RpcError(METHOD_NOT_FOUND, `平台 ${platform} 不支持扩展操作：${action}`);
    }
    const parsed = parseParams(entry.def.paramsSchema, rawParams);
    const ctx: PlatformExtensionContext = {
      assertBoundChannel: (target: string): string => {
        if (platformOf(target) !== platform) {
          throw new RpcError(INVALID_PARAMS, `目标 ${target} 不属于平台 ${platform}`);
        }
        let channelId: string;
        try {
          channelId = adapter.channelIdFromThreadId(target);
        } catch (e) {
          throw new RpcError(INVALID_PARAMS, `目标 ${target} 不是有效的会话串或频道 id：${(e as Error).message}`);
        }
        if (!this.deps.repo.binding(channelId)) {
          throw new RpcError(APP_ERROR, `目标 ${target} 不是已绑定的频道`);
        }
        return channelId;
      },
    };
    this.inflight += 1;
    try {
      return await entry.def.execute(parsed, ctx);
    } finally {
      if (--this.inflight === 0) {
        for (const w of this.idleWaiters.splice(0)) w();
      }
    }
  }

  whenIdle(): Promise<void> {
    return this.inflight === 0 ? Promise.resolve() : new Promise((resolve) => this.idleWaiters.push(resolve));
  }
}

export function createPlatformExtensions(deps: { platforms: Platforms; repo: Repo }): PlatformExtensions {
  const registry = new PlatformExtensions(deps);
  if (deps.platforms.qq) {
    registerQQExtensions(registry, deps.platforms.qq);
  }
  return registry;
}
