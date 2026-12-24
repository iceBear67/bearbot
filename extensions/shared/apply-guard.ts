import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** bearbot_apply 向 daemon 提交前通过 pi.events 发出的同步检查事件。 */
export const BEARBOT_BEFORE_APPLY_EVENT = "bearbot:before-apply";

export interface BeforeApplyEvent {
  readonly apiVersion: 1;
  readonly force: boolean;
  /** 拒绝本次 bearbot_apply（当 force 为 false 时生效，原因将直接展示给模型）。 */
  reject(reason: string): void;
  /** 附加重启提醒（当 force 为 true 且应用被接受时附在返回结果中）。 */
  warn(notice: string): void;
}

export interface BeforeApplyResult {
  rejections: string[];
  warnings: string[];
}

export function emitBeforeApply(pi: ExtensionAPI, force: boolean): BeforeApplyResult {
  const rejections: string[] = [];
  const warnings: string[] = [];
  const event: BeforeApplyEvent = {
    apiVersion: 1,
    force,
    reject(reason) {
      const trimmed = reason.trim();
      if (trimmed !== "") rejections.push(trimmed);
    },
    warn(notice) {
      const trimmed = notice.trim();
      if (trimmed !== "") warnings.push(trimmed);
    },
  };
  pi.events.emit(BEARBOT_BEFORE_APPLY_EVENT, event);
  return { rejections, warnings };
}
