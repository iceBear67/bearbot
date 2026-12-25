import { randomBytes } from "node:crypto";
import { formatTimeout, parsePositiveInt } from "../../shared/runtime-utils.ts";
import type {
  WorkflowAskOption,
  WorkflowAskRecord,
  WorkflowAskSelectedOption,
  WorkflowAskSource,
  WorkflowAskTimeoutAction,
  WorkflowPendingAsk,
} from "./store.ts";

export const WORKFLOW_ASK_ACTION_ID = "wf_ask";
export const WORKFLOW_UI_URL_ENV = "BEARBOT_UI_URL";

export const MAX_ASK_QUESTION_CHARS = 2000;
export const MAX_ASK_CONTEXT_CHARS = 8000;
export const MAX_ASK_OPTIONS = 12;
export const MAX_ASK_OPTION_ID_CHARS = 64;
export const MAX_ASK_OPTION_LABEL_CHARS = 80;
export const MAX_ASK_OPTION_DESC_CHARS = 300;
export const MAX_ASK_ANSWER_CHARS = 8000;
export const MAX_ASK_KEY_CHARS = 64;
export const MAX_ASK_HISTORY = 50;

const SAFE_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:#-]{0,63}$/;

export interface AskOptionInput {
  id?: string;
  label: string;
  description?: string;
  style?: "primary" | "danger";
}

export interface AskRequestInput {
  question: string;
  options?: Array<string | AskOptionInput>;
  context?: string;
  allowFreeText?: boolean;
  timeoutMs?: number;
  onTimeout?: WorkflowAskTimeoutAction;
  defaultAnswer?: string;
  key?: string;
  wakeSupervisor?: boolean;
}

export interface NormalizedAskRequest {
  question: string;
  options: WorkflowAskOption[];
  context?: string;
  allowFreeText: boolean;
  timeoutMs?: number;
  onTimeout: WorkflowAskTimeoutAction;
  defaultAnswer?: string;
  key?: string;
  wakeSupervisor: boolean;
}

export interface SandboxAskResult {
  askId: string;
  answered: boolean;
  timedOut: boolean;
  answer: string;
  selectedOption?: WorkflowAskSelectedOption;
  note?: string;
  answeredBy?: string;
  source: WorkflowAskSource;
  answeredAt: number;
}

export interface AskReplyInput {
  askId?: string;
  option?: string;
  answer?: string;
  note?: string;
  answeredBy?: string;
  source: Exclude<WorkflowAskSource, "timeout">;
}

export function createAskId(): string {
  return `a${randomBytes(4).toString("hex")}`;
}

export function resolveUiBaseUrl(envValue: string | undefined = process.env[WORKFLOW_UI_URL_ENV]): string {
  const trimmed = (envValue ?? "").trim().replace(/\/+$/, "");
  if (trimmed === "") return "";
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return "";
  return trimmed;
}

export function workflowUiUrl(uiBaseUrl: string, workflowId: string): string {
  if (uiBaseUrl === "") return "";
  return `${uiBaseUrl}/ui/workflows/${encodeURIComponent(workflowId)}`;
}

export function platformOfTarget(target: string): string | undefined {
  const colon = target.indexOf(":");
  if (colon <= 0) return undefined;
  return target.slice(0, colon);
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

function toSelected(option: WorkflowAskOption): WorkflowAskSelectedOption {
  return {
    id: option.id,
    label: option.label,
    ...(option.description ? { description: option.description } : {}),
  };
}

function matchOption(options: readonly WorkflowAskOption[], raw: string, allowIndex: boolean): WorkflowAskOption | null {
  const trimmed = raw.trim();
  if (trimmed === "" || options.length === 0) return null;
  const byId = options.find((opt) => opt.id === trimmed);
  if (byId) return byId;
  const byLabel = options.find((opt) => opt.label === trimmed);
  if (byLabel) return byLabel;
  if (allowIndex && /^\d+$/.test(trimmed)) {
    const idx = Number(trimmed) - 1;
    if (idx >= 0 && idx < options.length) return options[idx]!;
  }
  return null;
}

function formatOptionChoices(options: readonly WorkflowAskOption[]): string {
  return options.map((opt, idx) => `${idx + 1}. ${opt.label}（id: ${opt.id}）`).join("、");
}

export function normalizeAskRequest(raw: unknown): NormalizedAskRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("ask 参数必须是对象：{ question, options?, context?, ... }");
  }
  const input = raw as Partial<AskRequestInput>;
  if (typeof input.question !== "string" || input.question.trim() === "") {
    throw new Error("ask 需要非空字符串 question");
  }
  const question = input.question.trim();
  if (question.length > MAX_ASK_QUESTION_CHARS) {
    throw new Error(`ask 的 question 长度不能超过 ${MAX_ASK_QUESTION_CHARS} 个字符`);
  }

  let context: string | undefined;
  if (input.context !== undefined) {
    if (typeof input.context !== "string") throw new Error("ask 的 context 必须是字符串");
    const trimmed = input.context.trim();
    if (trimmed !== "") {
      if (trimmed.length > MAX_ASK_CONTEXT_CHARS) {
        throw new Error(`ask 的 context 长度不能超过 ${MAX_ASK_CONTEXT_CHARS} 个字符`);
      }
      context = trimmed;
    }
  }

  const options: WorkflowAskOption[] = [];
  if (input.options !== undefined) {
    if (!Array.isArray(input.options)) throw new Error("ask 的 options 必须是数组");
    if (input.options.length > MAX_ASK_OPTIONS) {
      throw new Error(`ask 的 options 最多支持 ${MAX_ASK_OPTIONS} 项`);
    }
    const seenIds = new Set<string>();
    for (let i = 0; i < input.options.length; i += 1) {
      const item = input.options[i];
      let id: string;
      let label: string;
      let description: string | undefined;
      let style: "primary" | "danger" | undefined;
      if (typeof item === "string") {
        label = item.trim();
        id = `opt_${i + 1}`;
      } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        if (typeof item.label !== "string" || item.label.trim() === "") {
          throw new Error(`ask.options[${i}] 需要非空字符串 label`);
        }
        label = item.label.trim();
        if (item.id !== undefined) {
          if (typeof item.id !== "string" || item.id.trim() === "") {
            throw new Error(`ask.options[${i}].id 如果提供，必须是非空字符串`);
          }
          id = item.id.trim();
        } else {
          id = `opt_${i + 1}`;
        }
        if (item.description !== undefined) {
          if (typeof item.description !== "string") {
            throw new Error(`ask.options[${i}].description 必须是字符串`);
          }
          const desc = item.description.trim();
          if (desc !== "") description = truncateText(desc, MAX_ASK_OPTION_DESC_CHARS);
        }
        if (item.style !== undefined) {
          if (item.style !== "primary" && item.style !== "danger") {
            throw new Error(`ask.options[${i}].style 只能是 primary 或 danger`);
          }
          style = item.style;
        }
      } else {
        throw new Error(`ask.options[${i}] 必须是字符串或包含 label 的对象`);
      }
      if (label === "") throw new Error(`ask.options[${i}] 的 label 不能为空`);
      if (label.length > MAX_ASK_OPTION_LABEL_CHARS) {
        throw new Error(`ask.options[${i}] 的 label 长度不能超过 ${MAX_ASK_OPTION_LABEL_CHARS} 个字符`);
      }
      if (id.length > MAX_ASK_OPTION_ID_CHARS) {
        throw new Error(`ask.options[${i}] 的 id 长度不能超过 ${MAX_ASK_OPTION_ID_CHARS} 个字符`);
      }
      if (seenIds.has(id)) throw new Error(`ask.options 存在重复的 id：${id}`);
      seenIds.add(id);
      options.push({
        id,
        label,
        ...(description ? { description } : {}),
        ...(style ? { style } : {}),
      });
    }
  }

  const allowFreeText = input.allowFreeText === undefined ? true : input.allowFreeText;
  if (typeof allowFreeText !== "boolean") throw new Error("ask 的 allowFreeText 必须是布尔值");
  if (!allowFreeText && options.length === 0) {
    throw new Error("ask 将 allowFreeText 设为 false 时必须提供至少一个 options 选项");
  }

  let timeoutMs: number | undefined;
  if (input.timeoutMs !== undefined) {
    const parsed = parsePositiveInt(input.timeoutMs);
    if (parsed === null) throw new Error("ask 的 timeoutMs 必须是正整数（毫秒）");
    timeoutMs = parsed;
  }

  const onTimeout: WorkflowAskTimeoutAction = input.onTimeout ?? "fail";
  if (onTimeout !== "fail" && onTimeout !== "default" && onTimeout !== "return") {
    throw new Error("ask 的 onTimeout 只能是 fail、default 或 return");
  }

  let defaultAnswer: string | undefined;
  if (input.defaultAnswer !== undefined) {
    if (typeof input.defaultAnswer !== "string") throw new Error("ask 的 defaultAnswer 必须是字符串");
    const trimmed = input.defaultAnswer.trim();
    if (trimmed.length > MAX_ASK_ANSWER_CHARS) {
      throw new Error(`ask 的 defaultAnswer 长度不能超过 ${MAX_ASK_ANSWER_CHARS} 个字符`);
    }
    defaultAnswer = trimmed;
  }
  if (onTimeout === "default") {
    if (!defaultAnswer) throw new Error("ask 将 onTimeout 设为 default 时必须提供非空 defaultAnswer");
    if (!allowFreeText && !matchOption(options, defaultAnswer, true)) {
      throw new Error(`ask 的 defaultAnswer 必须匹配预设选项之一：${formatOptionChoices(options)}`);
    }
  }

  let key: string | undefined;
  if (input.key !== undefined) {
    if (typeof input.key !== "string" || !SAFE_KEY_PATTERN.test(input.key.trim())) {
      throw new Error(`ask 的 key 只能包含字母、数字、._:#- 且长度不超过 ${MAX_ASK_KEY_CHARS} 个字符`);
    }
    key = input.key.trim();
  }

  const wakeSupervisor = input.wakeSupervisor === true;
  if (input.wakeSupervisor !== undefined && typeof input.wakeSupervisor !== "boolean") {
    throw new Error("ask 的 wakeSupervisor 必须是布尔值");
  }

  return {
    question,
    options,
    ...(context ? { context } : {}),
    allowFreeText,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    onTimeout,
    ...(defaultAnswer === undefined ? {} : { defaultAnswer }),
    ...(key === undefined ? {} : { key }),
    wakeSupervisor,
  };
}

export function resolveAskReply(pending: WorkflowPendingAsk, input: AskReplyInput, now = Date.now()): WorkflowAskRecord {
  if (input.askId !== undefined && input.askId.trim() !== "" && input.askId.trim() !== pending.askId) {
    throw new Error(`askId 不匹配：当前等待的提问是 ${pending.askId}，收到 ${input.askId.trim()}`);
  }
  const rawOption = typeof input.option === "string" ? input.option.trim() : "";
  const rawAnswer = typeof input.answer === "string" ? input.answer.trim() : "";
  const rawNote = typeof input.note === "string" ? input.note.trim() : "";
  if (rawAnswer.length > MAX_ASK_ANSWER_CHARS) {
    throw new Error(`答复内容长度不能超过 ${MAX_ASK_ANSWER_CHARS} 个字符`);
  }
  if (rawNote.length > MAX_ASK_ANSWER_CHARS) {
    throw new Error(`补充说明长度不能超过 ${MAX_ASK_ANSWER_CHARS} 个字符`);
  }

  let matched: WorkflowAskOption | null = null;
  let finalAnswer = "";
  let finalNote: string | undefined;

  if (rawOption !== "") {
    matched = matchOption(pending.options, rawOption, true);
    if (!matched) {
      if (pending.options.length === 0) throw new Error("当前提问没有预设选项，请直接提供 answer 文本");
      throw new Error(`无效选项 ${rawOption}，可选：${formatOptionChoices(pending.options)}`);
    }
    finalAnswer = matched.label;
    const extra = rawNote !== "" ? rawNote : (rawAnswer !== "" && rawAnswer !== matched.id && rawAnswer !== matched.label ? rawAnswer : "");
    if (extra !== "") finalNote = extra;
  } else if (rawAnswer !== "") {
    matched = matchOption(pending.options, rawAnswer, !pending.allowFreeText);
    if (matched) {
      finalAnswer = matched.label;
      if (rawNote !== "") finalNote = rawNote;
    } else if (!pending.allowFreeText) {
      throw new Error(`当前提问不允许自由文本，必须从预设选项中选择：${formatOptionChoices(pending.options)}`);
    } else {
      finalAnswer = rawAnswer;
      if (rawNote !== "") finalNote = rawNote;
    }
  } else {
    throw new Error("请提供 option 或 answer 进行答复");
  }

  const answeredBy = typeof input.answeredBy === "string" && input.answeredBy.trim() !== "" ? input.answeredBy.trim() : undefined;
  return {
    askId: pending.askId,
    askKey: pending.askKey,
    ...(pending.phase ? { phase: pending.phase } : {}),
    ...(pending.phaseKey ? { phaseKey: pending.phaseKey } : {}),
    question: pending.question,
    options: pending.options.map((opt) => ({ ...opt })),
    ...(pending.context ? { context: pending.context } : {}),
    status: "answered",
    askedAt: pending.askedAt,
    ...(pending.expiresAt === undefined ? {} : { expiresAt: pending.expiresAt }),
    answeredAt: now,
    answer: finalAnswer,
    ...(matched ? { selectedOption: toSelected(matched) } : {}),
    ...(finalNote ? { note: finalNote } : {}),
    ...(answeredBy ? { answeredBy } : {}),
    source: input.source,
  };
}

export function buildTimeoutAskRecord(pending: WorkflowPendingAsk, now = Date.now()): WorkflowAskRecord {
  const defaultText = pending.defaultAnswer ?? "";
  const matched = defaultText !== "" ? matchOption(pending.options, defaultText, true) : null;
  const answer = pending.onTimeout === "default"
    ? (matched ? matched.label : defaultText)
    : (pending.onTimeout === "return" ? (matched ? matched.label : defaultText) : undefined);
  return {
    askId: pending.askId,
    askKey: pending.askKey,
    ...(pending.phase ? { phase: pending.phase } : {}),
    ...(pending.phaseKey ? { phaseKey: pending.phaseKey } : {}),
    question: pending.question,
    options: pending.options.map((opt) => ({ ...opt })),
    ...(pending.context ? { context: pending.context } : {}),
    status: "timed_out",
    askedAt: pending.askedAt,
    ...(pending.expiresAt === undefined ? {} : { expiresAt: pending.expiresAt }),
    answeredAt: now,
    ...(answer !== undefined ? { answer } : {}),
    ...(matched ? { selectedOption: toSelected(matched) } : {}),
    source: "timeout",
  };
}

export function buildCancelledAskRecord(pending: WorkflowPendingAsk, now = Date.now()): WorkflowAskRecord {
  return {
    askId: pending.askId,
    askKey: pending.askKey,
    ...(pending.phase ? { phase: pending.phase } : {}),
    ...(pending.phaseKey ? { phaseKey: pending.phaseKey } : {}),
    question: pending.question,
    options: pending.options.map((opt) => ({ ...opt })),
    ...(pending.context ? { context: pending.context } : {}),
    status: "cancelled",
    askedAt: pending.askedAt,
    ...(pending.expiresAt === undefined ? {} : { expiresAt: pending.expiresAt }),
    answeredAt: now,
  };
}

export function toSandboxAskResult(record: WorkflowAskRecord): SandboxAskResult {
  return {
    askId: record.askId,
    answered: record.status === "answered",
    timedOut: record.status === "timed_out",
    answer: record.answer ?? "",
    ...(record.selectedOption ? { selectedOption: { ...record.selectedOption } } : {}),
    ...(record.note ? { note: record.note } : {}),
    ...(record.answeredBy ? { answeredBy: record.answeredBy } : {}),
    source: record.source ?? "timeout",
    answeredAt: record.answeredAt,
  };
}

export function parseAskActionValue(value: string | undefined): { askId: string; optionIndex: number } | null {
  if (typeof value !== "string") return null;
  const match = /^([a-z0-9]+):(\d+)$/i.exec(value.trim());
  if (!match) return null;
  const idx = Number(match[2]);
  if (!Number.isSafeInteger(idx) || idx < 0) return null;
  return { askId: match[1]!, optionIndex: idx };
}

export function formatAskRemaining(expiresAt: number | undefined, now = Date.now()): string | null {
  if (expiresAt === undefined) return null;
  const remaining = Math.max(0, expiresAt - now);
  return remaining === 0 ? "已到期" : `约 ${formatTimeout(remaining)} 后超时`;
}

export function buildAskCard(params: {
  workflowId: string;
  workflowName: string;
  pending: WorkflowPendingAsk;
  uiBaseUrl: string;
}): Record<string, unknown> {
  const { workflowId, workflowName, pending, uiBaseUrl } = params;
  const headerLines = [
    `工作流：${workflowName}（${workflowId}）`,
    ...(pending.phase ? [`阶段：${pending.phase}`] : []),
    `提问 ID：${pending.askId}`,
  ];
  const bodyLines = [
    headerLines.join("\n"),
    "",
    `问题：${pending.question}`,
  ];
  if (pending.context) {
    bodyLines.push("", `上下文：\n${truncateText(pending.context, 1500)}`);
  }
  if (pending.options.length > 0) {
    bodyLines.push(
      "",
      "选项：",
      ...pending.options.map((opt, idx) =>
        `${idx + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ""}`,
      ),
    );
  }
  const remaining = formatAskRemaining(pending.expiresAt);
  const hints: string[] = [];
  if (remaining) hints.push(`超时：${remaining}（超时策略：${pending.onTimeout}）`);
  if (pending.options.length > 0 && pending.allowFreeText) {
    hints.push("可直接点击下方按钮、在 Web UI 答复，或在聊天中回复说明。");
  } else if (pending.options.length > 0) {
    hints.push("请点击下方按钮或在 Web UI 中选择一个预设选项。");
  } else {
    hints.push("请在 Web UI 答复，或在聊天中直接回复说明。");
  }
  bodyLines.push("", hints.join("\n"));

  const children: Array<Record<string, unknown>> = [
    { type: "text", content: bodyLines.join("\n") },
  ];

  const actionButtons: Array<Record<string, unknown>> = pending.options.map((opt, idx) => ({
    type: "button",
    id: WORKFLOW_ASK_ACTION_ID,
    label: truncateText(opt.label, 32),
    value: `${pending.askId}:${idx}`,
    ...(opt.style ? { style: opt.style } : {}),
  }));
  const uiUrl = workflowUiUrl(uiBaseUrl, workflowId);
  if (uiUrl !== "") {
    actionButtons.push({
      type: "link-button",
      label: "在 Web UI 查看/回复",
      url: uiUrl,
    });
  }
  if (actionButtons.length > 0) {
    children.push({ type: "actions", children: actionButtons });
  }

  return {
    type: "card",
    title: "工作流等待决策",
    children,
  };
}

export function buildSettledAskCard(params: {
  workflowId: string;
  workflowName: string;
  pending: WorkflowPendingAsk;
  outcomeText: string;
  uiBaseUrl: string;
}): Record<string, unknown> {
  const { workflowId, workflowName, pending, outcomeText, uiBaseUrl } = params;
  const lines = [
    `工作流：${workflowName}（${workflowId}）`,
    ...(pending.phase ? [`阶段：${pending.phase}`] : []),
    `提问 ID：${pending.askId}`,
    `问题：${pending.question}`,
    "",
    outcomeText,
  ];
  const children: Array<Record<string, unknown>> = [
    { type: "text", content: lines.join("\n") },
  ];
  const uiUrl = workflowUiUrl(uiBaseUrl, workflowId);
  if (uiUrl !== "") {
    children.push({
      type: "actions",
      children: [{ type: "link-button", label: "在 Web UI 查看", url: uiUrl }],
    });
  }
  return {
    type: "card",
    title: "工作流提问已处理",
    children,
  };
}

export function formatAskOutcomeText(record: WorkflowAskRecord): string {
  if (record.status === "answered") {
    const who = record.answeredBy ? `${record.answeredBy} ` : "";
    const answerText = record.selectedOption
      ? `${record.selectedOption.label}${record.note ? `（补充：${truncateText(record.note, 400)}）` : ""}`
      : truncateText(record.answer ?? "", 400);
    return `已答复（${who}经 ${record.source ?? "unknown"}）：${answerText}`;
  }
  if (record.status === "timed_out") {
    return record.answer !== undefined && record.answer !== ""
      ? `提问已超时，采用默认答复：${truncateText(record.answer, 400)}`
      : "提问已超时，工作流已按超时策略收敛。";
  }
  return "提问已随工作流取消而结束。";
}

export function formatAskPromptText(params: {
  workflowId: string;
  workflowName: string;
  pending: WorkflowPendingAsk;
  uiBaseUrl: string;
}): string {
  const { workflowId, workflowName, pending, uiBaseUrl } = params;
  const uiUrl = workflowUiUrl(uiBaseUrl, workflowId);
  const lines = [
    `后台工作流 ${workflowName}（${workflowId}）正在等待主管决策（askId：${pending.askId}${pending.phase ? `，阶段：${pending.phase}` : ""}）：`,
    `问题：${pending.question}`,
  ];
  if (pending.context) {
    lines.push(`上下文：\n${truncateText(pending.context, 2000)}`);
  }
  if (pending.options.length > 0) {
    lines.push(
      "预设选项：",
      ...pending.options.map((opt, idx) =>
        `- ${idx + 1}. ${opt.label}（id: ${opt.id}）${opt.description ? `：${opt.description}` : ""}`,
      ),
    );
  }
  const remaining = formatAskRemaining(pending.expiresAt);
  if (remaining) lines.push(`超时：${remaining}（策略：${pending.onTimeout}）`);
  if (uiUrl !== "") lines.push(`Web UI：${uiUrl}`);
  lines.push(
    `如你可直接决策，请调用 workflow_reply（workflowId: "${workflowId}", askId: "${pending.askId}"）；否则请向管理员转述问题并结束当前回合，待管理员回复后再调用 workflow_reply。`,
  );
  return lines.join("\n");
}
