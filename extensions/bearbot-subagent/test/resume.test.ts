import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { subagentSessionId } from "../../shared/subagent-session.ts";
import {
  buildAcpFreshResumePrompt,
  buildResumePrompt,
  findRunRecord,
  isResumableStatus,
  listRunRecords,
  readRunRecord,
  reconcileStaleRuns,
  staleStoppedRecord,
  subagentSessionDir,
  writeRunRecord,
  type RunRecord,
} from "../src/resume.ts";

const dirs: string[] = [];
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "bb-subagent-resume-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const recordFor = (runId: string, sessionFile: string, patch: Partial<RunRecord> = {}): RunRecord => ({
  runId,
  sessionId: subagentSessionId(runId),
  sessionFile,
  agent: "worker",
  task: "完成三步任务",
  origin: "telegram:1",
  cwd: "/workspace",
  status: "failed",
  startedAt: 1000,
  updatedAt: 2000,
  endedAt: 2000,
  turns: 1,
  toolCalls: 1,
  totalTokens: 50,
  resumeCount: 0,
  timeoutMs: 18_000_000,
  ...patch,
});

describe("run records and resume lookup", () => {
  test("writes/reads metadata and locates runs by runId, sessionId or session file", () => {
    const root = temp();
    const sessionDir = subagentSessionDir(root, root);
    const runId = "sa-resume-abc";
    const sessionId = subagentSessionId(runId);
    const mgr = SessionManager.create(root, sessionDir, { id: sessionId });
    mgr.appendMessage({ role: "user", content: [{ type: "text", text: "原任务" }] } as never);
    mgr.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "完成了第一步" }],
      api: "test", provider: "test", model: "test", stopReason: "stop", timestamp: Date.now(),
    } as never);
    const sessionFile = mgr.getSessionFile()!;
    expect(sessionFile).not.toBeNull();
    expect(existsSync(sessionFile)).toBe(true);
    writeRunRecord(sessionDir, recordFor(runId, sessionFile, { cwd: root, role: "admin" }));

    const byRun = findRunRecord(sessionDir, runId, root);
    expect(byRun?.record.sessionId).toBe(sessionId);
    expect(byRun?.record.role).toBe("admin");
    expect(byRun?.sessionFile).toBe(sessionFile);
    expect(findRunRecord(sessionDir, sessionId, root)?.record.runId).toBe(runId);
    expect(findRunRecord(sessionDir, sessionFile, root)?.record.runId).toBe(runId);
    expect(findRunRecord(sessionDir, "../../etc/passwd", root)).toBeNull();
    expect(readRunRecord(sessionDir, runId)?.task).toBe("完成三步任务");
    expect(listRunRecords(sessionDir).map((r) => r.runId)).toEqual([runId]);

    const reopened = SessionManager.open(sessionFile, sessionDir);
    expect(reopened.getSessionId()).toBe(sessionId);
    expect(reopened.getCwd()).toBe(root);
    const context = reopened.buildSessionContext();
    expect(context.messages).toHaveLength(2);
    expect(JSON.stringify(context.messages)).toContain("完成了第一步");
  });

  test("rejects metadata whose sessionId does not belong to the recorded run", () => {
    const root = temp();
    const sessionDir = subagentSessionDir(root, root);
    const runId = "sa-bad-session";
    const file = join(sessionDir, `${runId}.meta.json`);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(file, JSON.stringify(recordFor(runId, join(sessionDir, "x.jsonl"), {
      sessionId: "main-session-id",
    })));
    expect(readRunRecord(sessionDir, runId)).toBeNull();
    expect(findRunRecord(sessionDir, runId, root)).toBeNull();
  });

  test("completed, failed, timed_out and stopped runs are resumable while running is not", () => {
    expect(isResumableStatus("completed")).toBe(true);
    expect(isResumableStatus("failed")).toBe(true);
    expect(isResumableStatus("timed_out")).toBe(true);
    expect(isResumableStatus("stopped")).toBe(true);
    expect(isResumableStatus("running")).toBe(false);
  });

  test("converts a stale running record into a resumable stopped record", () => {
    const stale = staleStoppedRecord(
      recordFor("sa-stale-helper", "/tmp/a.jsonl", { status: "running", endedAt: undefined }),
      3000,
    );
    expect(stale.status).toBe("stopped");
    expect(stale.endedAt).toBe(3000);
    expect(stale.updatedAt).toBe(3000);
    expect(stale.error).toContain("可恢复");
    expect(stale.runId).toBe("sa-stale-helper");
  });

  test("reconciles stale running records after a session restart but keeps active runs", () => {
    const root = temp();
    const sessionDir = subagentSessionDir(root, root);
    writeRunRecord(sessionDir, recordFor("sa-stale", join(sessionDir, "a.jsonl"), { status: "running", endedAt: undefined }));
    writeRunRecord(sessionDir, recordFor("sa-active", join(sessionDir, "b.jsonl"), { status: "running", endedAt: undefined }));

    const reconciled = reconcileStaleRuns(sessionDir, new Set(["sa-active"]));
    expect(reconciled.map((r) => r.runId)).toEqual(["sa-stale"]);
    const stale = readRunRecord(sessionDir, "sa-stale");
    expect(stale?.status).toBe("stopped");
    expect(stale?.error).toContain("可恢复");
    expect(readRunRecord(sessionDir, "sa-active")?.status).toBe("running");
  });
});

describe("resume continuation prompt", () => {
  test("keeps the original task, preserves context and forbids repeating completed steps", () => {
    const prompt = buildResumePrompt({ runId: "sa-1", agent: "worker", task: "完成三步任务" });
    expect(prompt).toContain("<subagent-resume run-id=\"sa-1\" agent=\"worker\">");
    expect(prompt).toContain("原任务：完成三步任务");
    expect(prompt).toContain("不要重复已经完成的步骤");
    expect(prompt).not.toContain("<subagent-task");
    expect(buildResumePrompt({ runId: "sa-1", agent: "worker", task: "完成三步任务" }, "只处理第二步")).toContain("补充要求：只处理第二步");
    const withFiles = buildResumePrompt({
      runId: "sa-1",
      agent: "worker",
      task: "完成三步任务",
      attachedFiles: ["src/a.ts", "docs/b.md"],
    });
    expect(withFiles).toContain("<attached-files>");
    expect(withFiles).toContain("- src/a.ts");
    expect(withFiles).toContain("- docs/b.md");
  });

  test("records a redacted-looking fallback reason in fresh ACP resume prompt", () => {
    const prompt = buildAcpFreshResumePrompt(
      { runId: "sa-2", agent: "remote", task: "原任务" },
      "继续修复",
      "unknown session",
    );
    expect(prompt).toContain('fallback="fresh-session"');
    expect(prompt).toContain("上次恢复失败原因：unknown session");
    expect(prompt).toContain("补充要求：继续修复");
  });

  test("generates follow-up continuation prompts when resuming a completed run", () => {
    const prompt = buildResumePrompt(
      { runId: "sa-done", agent: "worker", task: "完成初版实现", status: "completed", attachedFiles: ["src/main.ts"] },
      "补充边界情况的单元测试",
    );
    expect(prompt).toContain('<subagent-resume run-id="sa-done" agent="worker">');
    expect(prompt).toContain("原任务：完成初版实现");
    expect(prompt).toContain("上一次任务已经完成");
    expect(prompt).toContain("后续要求：补充边界情况的单元测试");
    expect(prompt).toContain("<attached-files>");
    expect(prompt).toContain("- src/main.ts");
    expect(prompt).not.toContain("上一次中断运行");
    expect(prompt).not.toContain("<subagent-task");

    const acpFresh = buildAcpFreshResumePrompt(
      { runId: "sa-done-acp", agent: "remote", task: "实现接口", status: "completed", artifactPath: "subagent-out/sa-done-acp.md" },
      "追加鉴权检查",
      "session expired",
    );
    expect(acpFresh).toContain('fallback="fresh-session"');
    expect(acpFresh).toContain("上一次任务已经完成");
    expect(acpFresh).toContain("上次运行产物：subagent-out/sa-done-acp.md");
    expect(acpFresh).toContain("上次恢复失败原因：session expired");
    expect(acpFresh).toContain("后续要求：追加鉴权检查");
  });
});
