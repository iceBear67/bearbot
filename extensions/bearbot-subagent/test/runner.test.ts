import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  artifactRelativePath,
  DEFAULT_TIMEOUT_MS,
  formatCompletionPrompt,
  formatTimeout,
  isSubagentSession,
  parsePositiveMs,
  resolveTimeoutMs,
  writeRunArtifact,
  type SubagentCompletion,
} from "../src/runner.ts";
import type { RunRecord } from "../src/resume.ts";

const dirs: string[] = [];
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "bb-subagent-runner-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const completion = (patch: Partial<SubagentCompletion> = {}): SubagentCompletion => ({
  runId: "sa-1",
  sessionId: "subagent-sa-1",
  sessionFile: "/tmp/subagent-sa-1.jsonl",
  artifactPath: "subagent-out/sa-1.md",
  agent: "worker",
  task: "检查代码",
  origin: "telegram:1",
  status: "completed",
  summary: "全部通过",
  turns: 2,
  toolCalls: 3,
  totalTokens: 120,
  resumeCount: 0,
  resumable: false,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  ...patch,
});

describe("subagent session identification", () => {
  test("only the subagent- prefix is treated as a subagent session", () => {
    expect(isSubagentSession("subagent-sa-abc123")).toBe(true);
    expect(isSubagentSession("bearbot-20261201-abc")).toBe(false);
    expect(isSubagentSession("")).toBe(false);
    expect(isSubagentSession(undefined)).toBe(false);
  });
});

describe("run timeout resolution", () => {
  test("defaults to five hours and supports env, definition and tool overrides", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(18_000_000);
    expect(formatTimeout(DEFAULT_TIMEOUT_MS)).toBe("5 小时");
    expect(resolveTimeoutMs({ timeoutMs: null }, undefined, undefined)).toBe(18_000_000);
    expect(resolveTimeoutMs({ timeoutMs: null }, undefined, "600000")).toBe(600_000);
    expect(resolveTimeoutMs({ timeoutMs: 900_000 }, undefined, "600000")).toBe(900_000);
    expect(resolveTimeoutMs({ timeoutMs: 900_000 }, 120_000, "600000")).toBe(120_000);
    expect(resolveTimeoutMs({ timeoutMs: null }, undefined, "not-a-number")).toBe(18_000_000);
    expect(parsePositiveMs(0)).toBeNull();
    expect(parsePositiveMs(-5)).toBeNull();
    expect(() => resolveTimeoutMs({ timeoutMs: null }, -1, undefined)).toThrow(/timeoutMs/);
  });
});

describe("completion prompt formatting", () => {
  test("formats completed and failed runs with counters, artifact path and resume hint", () => {
    const text = formatCompletionPrompt([
      completion(),
      completion({
        runId: "sa-2", sessionId: "subagent-sa-2", artifactPath: "subagent-out/sa-2.md",
        agent: "scout", task: "抓取页面", status: "failed", summary: undefined,
        error: "网络错误", turns: 1, toolCalls: 0, totalTokens: 10, resumable: true,
      }),
    ]);
    expect(text).toContain("2 个后台子代理任务已结束");
    expect(text).toContain("子代理 worker（sa-1）已完成");
    expect(text).toContain("结果：\n全部通过");
    expect(text).toContain("产物：subagent-out/sa-1.md");
    expect(text).toContain("子代理 scout（sa-2）失败");
    expect(text).toContain("错误：网络错误");
    expect(text).toContain("2 轮，3 次工具调用，120 tokens");
    expect(text).toContain("可恢复：如需继续，可调用 subagent_resume（runId：sa-2）");
  });

  test("formats timed_out and stopped statuses and resumed counters", () => {
    const text = formatCompletionPrompt([
      completion({ runId: "sa-3", status: "timed_out", summary: undefined, error: "超时", resumable: true, resumeCount: 2 }),
      completion({ runId: "sa-4", status: "stopped", summary: undefined, error: "已手动停止", resumable: true }),
    ]);
    expect(text).toContain("子代理 worker（sa-3）超时");
    expect(text).toContain("已恢复 2 次");
    expect(text).toContain("子代理 worker（sa-4）已停止");
  });

  test("truncates very long results but keeps status and task", () => {
    const long = "尾".repeat(20000);
    const text = formatCompletionPrompt([completion({
      runId: "sa-5", agent: "writer", task: "写长文", summary: long, turns: 1, toolCalls: 0, totalTokens: 1,
    })]);
    expect(text).toContain("子代理 writer（sa-5）已完成");
    expect(text).toContain("结果过长，已截断");
    expect(text.length).toBeLessThan(15000);
  });
});

describe("run artifacts", () => {
  test("writes the full result and metadata into the workspace subagent-out directory", () => {
    const workspace = temp();
    const record: RunRecord = {
      runId: "sa-artifact", sessionId: "subagent-sa-artifact", sessionFile: "/agent/subagent-sessions/x_subagent-sa-artifact.jsonl",
      agent: "worker", task: "整理长结果", origin: "telegram:1", cwd: workspace, status: "timed_out",
      startedAt: 1000, updatedAt: 2000, endedAt: 2000, turns: 2, toolCalls: 3, totalTokens: 100,
      resumeCount: 1, timeoutMs: 18_000_000, error: "超时",
    };
    const rel = artifactRelativePath("sa-artifact");
    expect(rel).toBe("subagent-out/sa-artifact.md");
    const written = writeRunArtifact(workspace, record, { status: "timed_out", error: "超时", artifactRel: rel });
    expect(written).toBe(rel);
    const text = readFileSync(join(workspace, rel), "utf8");
    expect(text).toContain("# 子代理运行 sa-artifact");
    expect(text).toContain("- 状态：超时");
    expect(text).toContain("## 错误\n\n超时");
  });
});
