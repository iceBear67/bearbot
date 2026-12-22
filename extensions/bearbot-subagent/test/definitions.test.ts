import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_SUBAGENT_TOOLS,
  loadDefinitions,
  parseDefinitionFile,
  resolveSubagentTools,
} from "../src/definitions.ts";

const dirs: string[] = [];
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "bb-subagent-defs-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("subagent markdown definitions", () => {
  test("parses frontmatter and body, including blank lines and array tools", () => {
    const dir = temp();
    const file = join(dir, "worker.md");
    writeFileSync(file, [
      "---",
      "name: code-worker",
      "description: 处理代码任务",
      "tools: [read, grep, \"mcp:docs\"]",
      "denyTools: bash, write",
      "inheritTools: false",
      "agentsMd: false",
      "---",
      "",
      "你是代码子代理。",
      "",
      "只做最小改动。",
      "",
    ].join("\n"));
    const parsed = parseDefinitionFile(file, "worker");
    expect(parsed.error).toBeUndefined();
    expect(parsed.def).toMatchObject({
      name: "code-worker",
      description: "处理代码任务",
      tools: ["read", "grep", "mcp:docs"],
      denyTools: ["bash", "write"],
      inheritTools: false,
      agentsMd: false,
      systemPrompt: "你是代码子代理。\n\n只做最小改动。",
    });
  });

  test("workspace definitions override agentDir definitions with the same name", () => {
    const root = temp();
    const agentDir = join(root, "agent");
    const cwd = join(root, "workspace");
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(agentDir, "agents", "reviewer.md"), "---\ndescription: 全局审查\n---\n全局\n");
    writeFileSync(join(cwd, ".pi", "agents", "reviewer.md"), "---\ndescription: 工作区审查\n---\n工作区\n");
    writeFileSync(join(cwd, ".pi", "agents", "bad.md"), "---\ndescription: 非法\ntools: 1\n---\n");
    const result = loadDefinitions(cwd, agentDir);
    expect(result.agents.map((a) => a.name)).toEqual(["reviewer"]);
    expect(result.agents[0].description).toBe("工作区审查");
    expect(result.agents[0].systemPrompt).toBe("工作区");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("bad.md");
  });

  test("defaults: inheritTools false, agentsMd true, tools null, timeoutMs null", () => {
    const dir = temp();
    const file = join(dir, "scout.md");
    writeFileSync(file, "---\ndescription: 探查\n---\n");
    const parsed = parseDefinitionFile(file, "scout");
    expect(parsed.def).toMatchObject({ name: "scout", inheritTools: false, agentsMd: true, tools: null, denyTools: [], timeoutMs: null });
  });

  test("parses timeoutMs and rejects invalid values", () => {
    const dir = temp();
    const ok = join(dir, "slow.md");
    writeFileSync(ok, "---\nname: slow\ndescription: 长任务\ntimeoutMs: 18000000\n---\n");
    expect(parseDefinitionFile(ok, "slow").def?.timeoutMs).toBe(18000000);
    const str = join(dir, "slow2.md");
    writeFileSync(str, "---\nname: slow2\ndescription: 长任务\ntimeoutMs: \"900000\"\n---\n");
    expect(parseDefinitionFile(str, "slow2").def?.timeoutMs).toBe(900000);
    const bad = join(dir, "bad-timeout.md");
    writeFileSync(bad, "---\nname: badtimeout\ndescription: 长任务\ntimeoutMs: -1\n---\n");
    expect(parseDefinitionFile(bad, "badtimeout").error).toContain("timeoutMs");
  });

  test("resolveSubagentTools applies defaults, allowlist, denylist, inheritance and blocks recursion", () => {
    const base = { name: "x", description: "d", systemPrompt: "", sourcePath: "", tools: null, denyTools: [], inheritTools: false, agentsMd: true, timeoutMs: null };
    expect(resolveSubagentTools(base, ["read", "bash", "subagent"])).toEqual([...DEFAULT_SUBAGENT_TOOLS]);

    const allow = { ...base, tools: ["read", "bash", "subagent", "subagent_list", "subagent_resume", "subagent_stop"] };
    expect(resolveSubagentTools(allow, ["read", "bash", "subagent"])).toEqual(["read", "bash"]);

    const inherit = { ...base, inheritTools: true, tools: ["read", "bash", "im_send"], denyTools: ["bash"] };
    expect(resolveSubagentTools(inherit, ["read", "bash", "im_send", "write", "subagent"])).toEqual(["read", "im_send"]);

    const inheritAll = { ...base, inheritTools: true, denyTools: ["write", "subagent*"] };
    expect(resolveSubagentTools(inheritAll, ["read", "write", "subagent", "subagent_list", "codemode", "tool_search", "im_send"])).toEqual(["read", "im_send"]);
  });

  test("rejects invalid name and missing description", () => {
    const dir = temp();
    const badName = join(dir, "bad.md");
    writeFileSync(badName, "---\nname: Bad Name\ndescription: d\n---\n");
    expect(parseDefinitionFile(badName, "bad").error).toContain("name");
    const missing = join(dir, "missing.md");
    writeFileSync(missing, "---\nname: ok\n---\n");
    expect(parseDefinitionFile(missing, "missing").error).toContain("description");
  });
});
