import type { RollbackRecord } from "./agent-client.ts";


const requesterText = (r: RollbackRecord): string =>
  r.requesters?.length ? r.requesters.join("、") : "（通过命令行）";

const revertedText = (r: RollbackRecord): string =>
  r.reverted.length === 0 ? "无" : r.reverted.map((item) => `${item.ref}：${item.summary}`).join("；");

export const rollbackTurnBody = (record: RollbackRecord): string[] => [
  `管理员 ${requesterText(record)} 把 bot 回滚到了快照 ${record.target}，回滚之前的状态保存在 ${record.saved}。`,
  `被撤销的应用：${revertedText(record)}`,
  "AGENTS.md 与 CLASSIFIER.md 保持回滚之前的内容。",
  "与被撤销的改动有关的任务现在暂停：不要重新实现或重新应用这些改动，也不要继续由它们开始的工作，等待管理员的指示。",
  "请把这次回滚写入 AGENTS.md 的“经验记录”，并告诉管理员你目前的状态、暂停了哪些任务。",
];

export const rollbackReminder = (record: RollbackRecord): string => [
  "## 回滚提醒",
  "",
  `管理员 ${requesterText(record)} 把 bot 回滚到了快照 ${record.target}，回滚之前的状态保存在 ${record.saved}。被撤销的应用：${revertedText(record)}。`,
  "与被撤销的改动有关的任务仍然暂停：不要重新实现或重新应用这些改动，也不要继续由它们开始的工作，等待管理员的指示。与被撤销的改动无关的消息照常处理。",
  "管理员在 IM 中发起的回合正常结束后，这条提醒才会解除。",
].join("\n");

export interface FinishedTurn {
  role: "admin" | "member" | "system";
  viaPrompt: boolean;
  allSendersAdmins: boolean;
  messageCount: number;
  aborted: boolean;
  error: string | undefined;
}

export const rollbackAckAllowed = (turn: FinishedTurn): boolean =>
  turn.role === "admin" && !turn.viaPrompt && turn.messageCount > 0 && turn.allSendersAdmins && !turn.aborted && turn.error === undefined;

export class RollbackState {
  record: RollbackRecord | null = null;
  set(record: RollbackRecord | null): void { this.record = record; }
  clear(id: number): void { if (this.record?.id === id) this.record = null; }
}
