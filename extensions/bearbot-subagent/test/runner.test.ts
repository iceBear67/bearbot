import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import type { SubagentDefinition } from "../src/definitions.ts";
import {
  createSubagentResourceLoader,
  DEFAULT_TIMEOUT_MS,
  formatCompletionPrompt,
  resolveSubagentThinking,
  selectSubagentSkills,
  type SubagentCompletion,
} from "../src/runner.ts";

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
  role: "member",
  status: "completed",
  summary: "全部通过",
  turns: 2,
  toolCalls: 3,
  totalTokens: 120,
  resumeCount: 0,
  resumable: true,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  ...patch,
});

const definition = (patch: Partial<SubagentDefinition> = {}): SubagentDefinition => ({
  name: "worker",
  description: "d",
  systemPrompt: "",
  sourcePath: "",
  tools: null,
  denyTools: [],
  inheritTools: false,
  agentsMd: true,
  skills: [],
  thinking: null,
  systemPromptMode: "append",
  inheritProjectContext: null,
  inheritSkills: false,
  defaultContext: "fresh",
  timeoutMs: null,
  transport: "pi",
  acp: null,
  ...patch,
});

const skill = (name: string): Skill => ({
  name,
  description: `${name} skill`,
  filePath: `/tmp/skills/${name}/SKILL.md`,
  baseDir: `/tmp/skills/${name}`,
  sourceInfo: { path: `/tmp/skills/${name}/SKILL.md`, source: "local", scope: "temporary", origin: "top-level" },
  disableModelInvocation: false,
});

describe("legacy definition runtime semantics", () => {
  test("thinking overrides the parent thinking level when configured", () => {
    expect(resolveSubagentThinking({ thinking: "high" }, "medium")).toBe("high");
    expect(resolveSubagentThinking({ thinking: null }, "medium")).toBe("medium");
    expect(resolveSubagentThinking({ thinking: null }, undefined)).toBeUndefined();
  });

  test("selectSubagentSkills filters explicit skills or inherits all and reports missing", () => {
    const available = [skill("demo"), skill("other"), skill("pi-subagents")];
    expect(selectSubagentSkills({ skills: ["demo", "missing"], inheritSkills: false }, available)).toEqual({
      skills: [available[0]],
      missing: ["missing"],
    });
    expect(selectSubagentSkills({ skills: [], inheritSkills: true }, available).skills.map((s) => s.name)).toEqual(["demo", "other"]);
    expect(selectSubagentSkills({ skills: ["missing"], inheritSkills: true }, available)).toEqual({
      skills: [available[0], available[1]],
      missing: ["missing"],
    });
  });

  test("builds resource loader for replace, project context and skills switches", async () => {
    const workspace = temp();
    const agentDir = join(workspace, "agent");
    mkdirSync(join(workspace, ".pi", "skills", "demo"), { recursive: true });
    mkdirSync(join(workspace, ".pi", "skills", "other"), { recursive: true });
    writeFileSync(join(workspace, ".pi", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: 演示技能\n---\n演示\n");
    writeFileSync(join(workspace, ".pi", "skills", "other", "SKILL.md"), "---\nname: other\ndescription: 其他技能\n---\n其他\n");
    writeFileSync(join(workspace, "AGENTS.md"), "工作区规则\n");

    const replace = await createSubagentResourceLoader(definition({
      systemPrompt: "子代理正文",
      systemPromptMode: "replace",
      inheritProjectContext: false,
      agentsMd: true,
      skills: ["demo"],
      inheritSkills: false,
    }), { cwd: workspace, agentDir });
    expect(replace.loader.getSystemPrompt()).toBe("子代理正文");
    expect(replace.loader.getSkills().skills.map((s) => s.name)).toEqual(["demo"]);
    expect(replace.loader.getAgentsFiles().agentsFiles).toEqual([]);
    expect(replace.loader.getAppendSystemPrompt()).toEqual([]);
    expect(replace.missingSkills).toEqual([]);

    const appended = await createSubagentResourceLoader(definition({
      systemPrompt: "追加正文",
      systemPromptMode: "append",
      inheritProjectContext: null,
      agentsMd: true,
    }), { cwd: workspace, agentDir });
    expect(appended.loader.getSystemPrompt()).toBeUndefined();
    const appendText = appended.loader.getAppendSystemPrompt().join("\n\n");
    expect(appendText).toContain("追加正文");
    expect(appendText).toContain("<agents-md path=\"AGENTS.md\">");
    expect(appendText).toContain("工作区规则");

    const inherited = await createSubagentResourceLoader(definition({
      inheritProjectContext: true,
      agentsMd: false,
      inheritSkills: true,
    }), { cwd: workspace, agentDir });
    expect(inherited.loader.getAgentsFiles().agentsFiles.some((file) => file.path.endsWith("AGENTS.md"))).toBe(true);
    expect(inherited.loader.getSkills().skills.map((s) => s.name).sort()).toEqual(["demo", "other"]);

    const missing = await createSubagentResourceLoader(definition({ skills: ["nope"], inheritSkills: false }), { cwd: workspace, agentDir });
    expect(missing.missingSkills).toEqual(["nope"]);
    expect(missing.loader.getSkills().skills).toEqual([]);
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
    expect(text).toContain("可继续：如需基于此子代理的上下文继续追问或推进后续工作，可调用 subagent_resume（runId：sa-1，并传入 instruction）");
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
