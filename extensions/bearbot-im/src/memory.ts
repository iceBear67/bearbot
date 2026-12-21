import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { StopReason } from "@earendil-works/pi-ai";
import { escapeAttr } from "./render.ts";

export class Memory {
  private cached: string | null = null;
  readonly file: string;
  private readonly workspaceLexical: string;

  constructor(private readonly workspaceReal: string, workspaceDir: string = workspaceReal) {
    this.file = join(workspaceReal, "AGENTS.md");
    this.workspaceLexical = resolve(workspaceDir);
  }

  get content(): string | null {
    return this.cached;
  }

  reload(): void {
    try {
      const text = readFileSync(this.file, "utf8");
      this.cached = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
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

  applyToContextFiles(contextFiles: { path: string; content: string }[]): void {
    let replaced = false;
    for (let i = 0; i < contextFiles.length;) {
      if (!this.isWorkspaceContextFile(contextFiles[i].path)) {
        i += 1;
      } else if (this.cached === null || replaced) {
        contextFiles.splice(i, 1);
      } else {
        contextFiles[i] = { path: this.file, content: this.cached };
        replaced = true;
        i += 1;
      }
    }
    if (this.cached !== null && !replaced) contextFiles.push({ path: this.file, content: this.cached });
  }

  steerText(): string {
    const body = this.cached ?? "（AGENTS.md 不存在，当前没有记忆）";
    return `<bearbot-memory path="${escapeAttr(this.file)}">\n上下文刚刚被压缩，以下是工作区 AGENTS.md 的最新内容（长期记忆）：\n\n${body}\n</bearbot-memory>`;
  }
}

export const shouldSteerMemory = (willRetry: boolean, lastAssistantStopReason: StopReason | null): boolean =>
  willRetry || lastAssistantStopReason === "toolUse";
