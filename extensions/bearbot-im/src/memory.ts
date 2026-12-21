import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { StopReason } from "@earendil-works/pi-ai";
import { escapeAttr } from "./render.ts";

/**
 * Memory is the single file `<workspace>/AGENTS.md` (DESIGN 7.5). The cache is refreshed on session_start and
 * session_compact and put into the system prompt in before_agent_start, so a change made in the middle of a session
 * reaches the prompt after the next new session or compaction.
 */
export class Memory {
  private cached: string | null = null;
  readonly file: string;
  private readonly workspaceLexical: string;

  constructor(
    private readonly workspaceReal: string,
    workspaceDir: string = workspaceReal,
  ) {
    this.file = join(workspaceReal, "AGENTS.md");
    this.workspaceLexical = resolve(workspaceDir);
  }

  get content(): string | null {
    return this.cached;
  }

  reload(): void {
    try {
      this.cached = stripBom(readFileSync(this.file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.cached = null;
    }
  }

  private isWorkspaceContextFile(entryPath: string): boolean {
    const dir = dirname(entryPath);
    if (resolve(dir) === this.workspaceLexical) return true;
    try {
      return realpathSync(dir) === this.workspaceReal;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  }

  /**
   * pi loads one context file per directory (AGENTS.override.md > AGENTS.md > AGENTS.MD > CLAUDE.md > CLAUDE.MD).
   * The entry of the workspace directory is replaced by the cached AGENTS.md, or appended when pi loaded none;
   * without AGENTS.md the workspace entry is removed, so only AGENTS.md serves as memory.
   */
  applyToContextFiles(contextFiles: { path: string; content: string }[]): void {
    let replaced = false;
    for (let i = 0; i < contextFiles.length;) {
      if (!this.isWorkspaceContextFile(contextFiles[i].path)) {
        i += 1;
        continue;
      }
      if (this.cached === null || replaced) {
        contextFiles.splice(i, 1);
      } else {
        contextFiles[i] = { path: this.file, content: this.cached };
        replaced = true;
        i += 1;
      }
    }
    if (this.cached !== null && !replaced) {
      contextFiles.push({ path: this.file, content: this.cached });
    }
  }

  /** Content of the `bearbot-memory` steer message sent after a compaction in the middle of a round. */
  steerText(): string {
    const body = this.cached ?? "（AGENTS.md 不存在，当前没有记忆）";
    return `<bearbot-memory path="${escapeAttr(this.file)}">\n上下文刚刚被压缩，以下是工作区 AGENTS.md 的最新内容（长期记忆）：\n\n${body}\n</bearbot-memory>`;
  }
}

const BOM = 0xfeff;

function stripBom(text: string): string {
  return text.charCodeAt(0) === BOM ? text.slice(1) : text;
}

/**
 * Whether a compaction during a turn should steer the refreshed memory into the round (contracts 9.1 item 6): only
 * when the round continues after the compaction, i.e. the compaction retries the request or the last assistant
 * message asked for tool calls. Otherwise the next round's before_agent_start uses the refreshed cache.
 */
export function shouldSteerMemory(willRetry: boolean, lastAssistantStopReason: StopReason | null): boolean {
  return willRetry || lastAssistantStopReason === "toolUse";
}
