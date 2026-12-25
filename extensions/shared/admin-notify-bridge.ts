import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { useEventRuntime } from "./runtime-utils.ts";

/** 进程内管理员通知目标解析事件名（供预装扩展跨 jiti 实例查询管理员通知会话串）。 */
export const BEARBOT_ADMIN_NOTIFY_CONNECT_EVENT = "bearbot-admin-notify:connect";

export interface AdminNotifyRuntimeApi {
  readonly apiVersion: 1;
  /** 解析当前全部管理员的通知会话串（去重）；未连接或尚无管理员时返回空数组。 */
  resolveAdminTargets(): Promise<string[]>;
}

export const useAdminNotifyRuntime = (
  pi: ExtensionAPI,
  options: { name: string },
): { getRuntime(): AdminNotifyRuntimeApi | null } =>
  useEventRuntime<AdminNotifyRuntimeApi>(pi, BEARBOT_ADMIN_NOTIFY_CONNECT_EVENT, {
    name: options?.name,
    helperName: "useAdminNotifyRuntime",
  });
