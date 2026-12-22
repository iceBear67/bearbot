/** 子代理会话 id 前缀；compaction 与 subagent runner 共用同一判定，避免聊天压缩提示泄漏到子代理会话。 */
export const SUBAGENT_SESSION_PREFIX = "subagent-";

export const isSubagentSessionId = (sessionId: string | null | undefined): boolean =>
  typeof sessionId === "string" && sessionId.startsWith(SUBAGENT_SESSION_PREFIX);

/** 由 runId 生成子代理会话 id。 */
export const subagentSessionId = (runId: string): string => `${SUBAGENT_SESSION_PREFIX}${runId}`;

/** 从子代理会话 id 取回 runId；不是子代理会话时返回 null。 */
export const runIdFromSubagentSessionId = (sessionId: string | null | undefined): string | null =>
  isSubagentSessionId(sessionId) ? sessionId!.slice(SUBAGENT_SESSION_PREFIX.length) : null;
