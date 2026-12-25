import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isSafeRecordId } from "../../shared/record-store.ts";

export const DEFAULT_MEMORY_STORE = "default";
export const MEMORY_STORE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const MAX_MEMORY_STORES = 32;
export const MAX_MEMORY_STORE_BYTES = 256 * 1024;
const STORE_SUFFIX = ".md";

export interface MemoryAppendAuthor {
  runId: string;
  agent: string;
  phase?: string;
}

export interface WorkflowMemoryStore {
  readonly name: string;
  read(): string;
  append(text: string, author?: MemoryAppendAuthor): string;
  write(text: string): string;
  clear(): void;
}

export function normalizeMemoryStoreName(raw: unknown, label = "memoryStore"): string {
  if (typeof raw !== "string") throw new Error(`${label} 必须是字符串`);
  const name = raw.trim();
  if (!MEMORY_STORE_NAME_PATTERN.test(name)) {
    throw new Error(`${label} 名称不合法（仅允许字母、数字、点、下划线与短横线，1–64 字符）：${name}`);
  }
  return name;
}

export const workflowMemoryDir = (storeDir: string, workflowId: string): string => {
  if (!isSafeRecordId(workflowId)) throw new Error(`非法 workflowId：${workflowId}`);
  return join(storeDir, `${workflowId}.memory`);
};

function writeTextAtomic(path: string, content: string): void {
  const dir = join(path, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* 清理失败不影响原始错误 */ }
    throw error;
  }
}

/**
 * 工作流级纯文本共享记忆管理器（类 MEMORY.md 缓冲）。
 * 每个命名存储持久化为 `<storeDir>/<workflowId>.memory/<storeName>.md`，随 workflow_resume 保留，
 * 默认使用 "default"，脚本可切换或指定其他存储名以隔离不同子代理的上下文。
 */
export class WorkflowMemoryManager {
  private readonly dir: string;
  private readonly buffers = new Map<string, string>();
  private readonly handles = new Map<string, WorkflowMemoryStore>();
  private activeName = DEFAULT_MEMORY_STORE;

  constructor(storeDir: string, workflowId: string) {
    this.dir = workflowMemoryDir(storeDir, workflowId);
    this.loadExisting();
    if (!this.buffers.has(DEFAULT_MEMORY_STORE)) {
      this.buffers.set(DEFAULT_MEMORY_STORE, "");
    }
  }

  get currentName(): string {
    return this.activeName;
  }

  current(): WorkflowMemoryStore {
    return this.store(this.activeName);
  }

  use(rawName: string): WorkflowMemoryStore {
    const name = normalizeMemoryStoreName(rawName, "memoryStore");
    const handle = this.store(name);
    this.activeName = name;
    return handle;
  }

  store(rawName: string): WorkflowMemoryStore {
    const name = normalizeMemoryStoreName(rawName, "memoryStore");
    if (!this.buffers.has(name)) {
      if (this.buffers.size >= MAX_MEMORY_STORES) {
        throw new Error(`工作流共享记忆存储数量已达上限 ${MAX_MEMORY_STORES}`);
      }
      this.buffers.set(name, "");
    }
    let handle = this.handles.get(name);
    if (!handle) {
      handle = {
        name,
        read: () => this.buffers.get(name) ?? "",
        append: (text: string, author?: MemoryAppendAuthor) => this.appendTo(name, text, author),
        write: (text: string) => this.writeTo(name, text),
        clear: () => { this.writeTo(name, ""); },
      };
      this.handles.set(name, handle);
    }
    return handle;
  }

  stores(): string[] {
    return [...this.buffers.keys()].sort((a, b) => {
      if (a === DEFAULT_MEMORY_STORE) return -1;
      if (b === DEFAULT_MEMORY_STORE) return 1;
      return a.localeCompare(b);
    });
  }

  summaries(): Array<{ name: string; bytes: number }> {
    return this.stores().map((name) => ({
      name,
      bytes: Buffer.byteLength(this.buffers.get(name) ?? "", "utf8"),
    }));
  }

  private loadExisting(): void {
    if (!existsSync(this.dir)) return;
    for (const filename of readdirSync(this.dir).sort()) {
      if (!filename.endsWith(STORE_SUFFIX)) continue;
      const name = basename(filename, STORE_SUFFIX);
      if (!MEMORY_STORE_NAME_PATTERN.test(name)) continue;
      if (this.buffers.size >= MAX_MEMORY_STORES) break;
      const content = readFileSync(join(this.dir, filename), "utf8");
      this.buffers.set(name, content);
    }
  }

  private appendTo(name: string, text: string, author?: MemoryAppendAuthor): string {
    if (typeof text !== "string") throw new Error("共享记忆追加内容必须是字符串");
    const trimmed = text.trim();
    if (trimmed === "") throw new Error("共享记忆追加内容不能为空");
    const entry = author
      ? `## [${new Date().toISOString()} | ${author.agent} (${author.runId})${author.phase ? ` | ${author.phase}` : ""}]\n${trimmed}`
      : trimmed;
    const prev = this.buffers.get(name) ?? "";
    const next = prev === "" ? entry : `${prev}\n\n${entry}`;
    return this.writeTo(name, next);
  }

  private writeTo(name: string, text: string): string {
    if (typeof text !== "string") throw new Error("共享记忆写入内容必须是字符串");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_MEMORY_STORE_BYTES) {
      throw new Error(`共享记忆存储 ${name} 写入后大小为 ${bytes} 字节，超过上限 ${MAX_MEMORY_STORE_BYTES} 字节`);
    }
    writeTextAtomic(join(this.dir, `${name}${STORE_SUFFIX}`), text);
    this.buffers.set(name, text);
    return text;
  }
}
