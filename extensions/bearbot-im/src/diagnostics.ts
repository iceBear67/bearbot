import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { escapeText, localIso } from "./render.ts";

export type DiagnosticLevel = "error" | "warning";

export interface DiagnosticRecord {
  id: string;
  time: string;
  source: string;
  level: DiagnosticLevel;
  message: string;
  detail?: string;
  delivered: boolean;
}

export interface DiagnosticInput {
  source: string;
  level: DiagnosticLevel;
  message: string;
  detail?: string;
  notifyAdmins?: boolean;
}

export type AdminNotifier = (record: DiagnosticRecord) => void;

export const ADMIN_NOTIFY_INTERVAL_MS = 60 * 60 * 1000;
const KEPT_DELIVERED = 500;
const DETAIL_LIMIT_IN_TURN = 4000;
const ADMIN_NOTICE_LIMIT = 1500;
const ADMIN_NOTICE_TRUNCATED = "…（已截断）";
const RECORD_KEYS = new Set(["id", "time", "source", "level", "message", "detail", "delivered"]);

export const errorDetail = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const diagnosticsFile = (workspaceDir: string): string =>
  join(workspaceDir, ".bearbot", "diagnostics.jsonl");

function parseDiagnosticRecord(raw: unknown, lineNo: number): DiagnosticRecord {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`diagnostics.jsonl 第 ${lineNo} 行不是 JSON 对象`);
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!RECORD_KEYS.has(key)) throw new Error(`diagnostics.jsonl 第 ${lineNo} 行包含未知字段 ${key}`);
  }
  if (["id", "time", "source", "message"].some((k) => typeof obj[k] !== "string")) {
    throw new Error(`diagnostics.jsonl 第 ${lineNo} 行缺少合法的字符串字段`);
  }
  if (obj.level !== "error" && obj.level !== "warning") throw new Error(`diagnostics.jsonl 第 ${lineNo} 行的 level 不合法`);
  if (typeof obj.delivered !== "boolean") throw new Error(`diagnostics.jsonl 第 ${lineNo} 行的 delivered 不是布尔值`);
  if (obj.detail !== undefined && typeof obj.detail !== "string") throw new Error(`diagnostics.jsonl 第 ${lineNo} 行的 detail 不是字符串`);
  return obj as unknown as DiagnosticRecord;
}

export class Diagnostics {
  private readonly records: DiagnosticRecord[] = [];
  private notifier: AdminNotifier | null = null;
  private readonly lastNotified = new Map<string, number>();

  constructor(private readonly file: string | null) {
    if (file === null) return;
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) return;
    for (const [index, line] of readFileSync(file, "utf8").split("\n").entries()) {
      if (line.trim() !== "") this.records.push(parseDiagnosticRecord(JSON.parse(line), index + 1));
    }
  }

  setNotifier(notifier: AdminNotifier): void { this.notifier = notifier; }

  add(input: DiagnosticInput): DiagnosticRecord {
    const record: DiagnosticRecord = {
      id: randomUUID(),
      time: localIso(new Date()),
      source: input.source,
      level: input.level,
      message: input.message,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      delivered: false,
    };
    if (this.file === null) {
      process.stderr.write(`[bearbot 诊断 ${record.level}] ${record.source}：${record.message}${record.detail === undefined ? "" : `\n${record.detail}`}\n`);
      return record;
    }
    this.records.push(record);
    appendFileSync(this.file, `${JSON.stringify(record)}\n`);
    if (record.level === "error" && input.notifyAdmins !== false && this.notifier) {
      const now = Date.now();
      const last = this.lastNotified.get(record.source);
      if (last === undefined || now - last >= ADMIN_NOTIFY_INTERVAL_MS) {
        this.lastNotified.set(record.source, now);
        this.notifier(record);
      }
    }
    return record;
  }

  err = (source: string, message: string, detail?: string, notifyAdmins?: boolean): DiagnosticRecord =>
    this.add({ source, level: "error", message, ...(detail === undefined ? {} : { detail }), ...(notifyAdmins === undefined ? {} : { notifyAdmins }) });

  warn = (source: string, message: string, detail?: string, notifyAdmins?: boolean): DiagnosticRecord =>
    this.add({ source, level: "warning", message, ...(detail === undefined ? {} : { detail }), ...(notifyAdmins === undefined ? {} : { notifyAdmins }) });

  pending = (): DiagnosticRecord[] => this.records.filter((r) => !r.delivered);
  tail = (n: number): DiagnosticRecord[] => this.records.slice(-n);

  markDelivered(ids: string[]): void {
    if (this.file === null || ids.length === 0) return;
    const set = new Set(ids);
    for (const r of this.records) if (set.has(r.id)) r.delivered = true;
    let toDrop = this.records.filter((r) => r.delivered).length - KEPT_DELIVERED;
    for (let i = 0; i < this.records.length && toDrop > 0;) {
      if (this.records[i].delivered) { this.records.splice(i, 1); toDrop -= 1; } else i += 1;
    }
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, this.records.map((r) => `${JSON.stringify(r)}\n`).join(""));
    renameSync(temp, this.file);
  }
}

export function formatDiagnosticsForTurn(records: DiagnosticRecord[]): string {
  const lines = [
    "<bearbot-diagnostics>",
    "以下是上一轮之后产生的诊断信息，请优先处理（admin 回合中可以直接修复；member 回合中需要修改文件时，告诉用户需要管理员处理）：",
  ];
  for (const r of records) {
    lines.push(`[${r.time}] ${r.level} 来源 ${escapeText(r.source)}：${escapeText(r.message)}`);
    if (r.detail) {
      const detail = r.detail.length > DETAIL_LIMIT_IN_TURN
        ? `${r.detail.slice(0, DETAIL_LIMIT_IN_TURN)}\n……（已截断，完整内容见 bearbot_logs 的 diagnostics）`
        : r.detail;
      lines.push(escapeText(detail));
    }
  }
  lines.push("</bearbot-diagnostics>");
  return lines.join("\n");
}

function fitNoticeText(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  return max <= ADMIN_NOTICE_TRUNCATED.length
    ? text.slice(0, max)
    : `${text.slice(0, max - ADMIN_NOTICE_TRUNCATED.length)}${ADMIN_NOTICE_TRUNCATED}`;
}

export function formatAdminNotice(record: DiagnosticRecord): string {
  const head = `bearbot 诊断（${record.level}）\n来源：`;
  const tail = "\n同一来源每小时最多通知一次，完整内容会在下一轮交给 agent。";
  const detailText = record.detail ?? "";
  const hasDetail = detailText !== "";
  let budget = ADMIN_NOTICE_LIMIT - head.length - tail.length - 1 - (hasDetail ? 1 : 0);
  const sourceCap = record.message.length > 0 ? Math.max(40, Math.floor(budget / 4)) : budget;
  const source = fitNoticeText(record.source, Math.min(budget, Math.max(sourceCap, budget - record.message.length - detailText.length)));
  budget -= source.length;
  const messageCap = hasDetail ? Math.max(80, Math.floor(budget / 2)) : budget;
  const message = fitNoticeText(record.message, Math.min(budget, Math.max(messageCap, budget - detailText.length)));
  budget -= message.length;
  return `${head}${source}\n${message}${hasDetail ? `\n${fitNoticeText(detailText, budget)}` : ""}${tail}`;
}
