import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_SUBAGENT_TOOLS,
  loadDefinitions,
  normalizeToolSelectors,
  parseDefinitionFile,
  resolveSubagentTools,
  resolveSubagentToolsDetailed,
  toPublicSubagentDefinition,
  type SubagentDefinition,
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

  test("defaults: inheritTools false, agentsMd true, tools null, timeoutMs null, legacy fields safe defaults", () => {
    const dir = temp();
    const file = join(dir, "scout.md");
    writeFileSync(file, "---\ndescription: 探查\n---\n");
    const parsed = parseDefinitionFile(file, "scout");
    expect(parsed.def).toMatchObject({
      name: "scout",
      inheritTools: false,
      agentsMd: true,
      tools: null,
      denyTools: [],
      timeoutMs: null,
      skills: [],
      thinking: null,
      systemPromptMode: "append",
      inheritProjectContext: null,
      inheritSkills: false,
      defaultContext: "fresh",
    });
  });

  test("parses legacy pi-subagents fields and ignores unknown fields", () => {
    const dir = temp();
    const file = join(dir, "chaoxing-homework.md");
    writeFileSync(file, [
      "---",
      "name: chaoxing-homework",
      "description: 学习通作业巡检",
      "tools: read, grep, find, ls, bash, write, mcp:chrome",
      "skills: chaoxing, chrome-mcp",
      "thinking: high",
      "systemPromptMode: replace",
      "inheritProjectContext: false",
      "inheritSkills: false",
      "defaultContext: fresh",
      "timeoutMs: 2400000",
      "unknownField: ignored",
      "---",
      "",
      "你是学习通作业巡检子代理。",
      "",
    ].join("\n"));
    const parsed = parseDefinitionFile(file, "fallback");
    expect(parsed.error).toBeUndefined();
    expect(parsed.def).toMatchObject({
      name: "chaoxing-homework",
      tools: ["read", "grep", "find", "ls", "bash", "write", "mcp:chrome"],
      skills: ["chaoxing", "chrome-mcp"],
      thinking: "high",
      systemPromptMode: "replace",
      inheritProjectContext: false,
      inheritSkills: false,
      defaultContext: "fresh",
      timeoutMs: 2400000,
      systemPrompt: "你是学习通作业巡检子代理。",
    });
  });

  test("supports singular skill alias and rejects invalid legacy values", () => {
    const dir = temp();
    const alias = join(dir, "alias.md");
    writeFileSync(alias, "---\nname: alias\ndescription: d\nskill: [a, b]\n---\n");
    expect(parseDefinitionFile(alias, "alias").def?.skills).toEqual(["a", "b"]);

    const cases: Array<[string, string, RegExp]> = [
      ["bad-thinking", "thinking: ultra", /thinking/],
      ["bad-mode", "systemPromptMode: hybrid", /systemPromptMode/],
      ["fork", "defaultContext: fork", /fork/],
      ["bad-context", "inheritProjectContext: maybe", /inheritProjectContext/],
      ["bad-inherit-skills", "inheritSkills: maybe", /inheritSkills/],
      ["bad-skills", "skills: 1", /skills/],
    ];
    for (const [name, field, pattern] of cases) {
      const file = join(dir, `${name}.md`);
      writeFileSync(file, `---\nname: ${name}\ndescription: d\n${field}\n---\n`);
      expect(parseDefinitionFile(file, name).error).toMatch(pattern);
    }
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
    const base: SubagentDefinition = {
      name: "x", description: "d", systemPrompt: "", sourcePath: "", tools: null, denyTools: [],
      inheritTools: false, agentsMd: true, skills: [], thinking: null, systemPromptMode: "append",
      inheritProjectContext: null, inheritSkills: false, defaultContext: "fresh", timeoutMs: null,
      transport: "pi", acp: null,
    };
    expect(resolveSubagentTools(base, ["read", "bash", "subagent"])).toEqual([...DEFAULT_SUBAGENT_TOOLS]);

    const allow: SubagentDefinition = { ...base, tools: ["read", "bash", "subagent", "subagent_list", "subagent_resume", "subagent_stop"] };
    expect(resolveSubagentTools(allow, ["read", "bash", "subagent"])).toEqual(["read", "bash"]);

    const inherit: SubagentDefinition = { ...base, inheritTools: true, tools: ["read", "bash", "im_send"], denyTools: ["bash"] };
    expect(resolveSubagentTools(inherit, ["read", "bash", "im_send", "write", "subagent"])).toEqual(["read", "im_send"]);

    const inheritAll: SubagentDefinition = { ...base, inheritTools: true, denyTools: ["write", "subagent*"] };
    expect(resolveSubagentTools(inheritAll, ["read", "write", "subagent", "subagent_list", "codemode", "tool_search", "im_send"])).toEqual(["read", "im_send"]);
  });

  test("expands mcp: prefix aliases against the parent registry including deferred tools", () => {
    const base: SubagentDefinition = {
      name: "x", description: "d", systemPrompt: "", sourcePath: "", tools: null, denyTools: [],
      inheritTools: false, agentsMd: true, skills: [], thinking: null, systemPromptMode: "append",
      inheritProjectContext: null, inheritSkills: false, defaultContext: "fresh", timeoutMs: null,
      transport: "pi", acp: null,
    };
    const active = ["read", "grep", "subagent", "codemode"];
    const available = [
      ...active,
      "mcp__chrome__navigate_page",
      "mcp__chrome__take_screenshot",
      "mcp__chrome_devtools__other",
      "mcp__teamcity__list_builds",
    ];
    const def: SubagentDefinition = { ...base, tools: ["read", "grep", "mcp:chrome"] };
    expect(resolveSubagentTools(def, active, available)).toEqual([
      "read",
      "grep",
      "mcp__chrome__navigate_page",
      "mcp__chrome__take_screenshot",
    ]);
    const oneTool: SubagentDefinition = { ...base, tools: ["mcp:chrome/take_screenshot"] };
    expect(resolveSubagentTools(oneTool, active, available)).toEqual(["mcp__chrome__take_screenshot"]);
    const mixedWildcard: SubagentDefinition = { ...base, tools: ["read", "mcp:chrome/navigate*"] };
    expect(resolveSubagentTools(mixedWildcard, active, available)).toEqual(["read", "mcp__chrome__navigate_page"]);
    const wildcardDenied: SubagentDefinition = {
      ...base,
      tools: ["read", "mcp:chrome"],
      denyTools: ["mcp:chrome/navigate*"],
    };
    expect(resolveSubagentTools(wildcardDenied, active, available)).toEqual(["read", "mcp__chrome__take_screenshot"]);
    const denied: SubagentDefinition = { ...base, tools: ["read", "mcp:chrome"], denyTools: ["mcp:chrome"] };
    expect(resolveSubagentTools(denied, active, available)).toEqual(["read"]);
    const missing: SubagentDefinition = { ...base, tools: ["read", "mcp:missing"] };
    expect(resolveSubagentToolsDetailed(missing, active, available)).toEqual({ tools: ["read"], unresolved: ["mcp:missing"] });

    const unknownExact = resolveSubagentToolsDetailed(
      { ...base, tools: ["read", "not-a-tool", "missing__*"] },
      active,
      available,
    );
    expect(unknownExact.tools).toEqual(["read"]);
    expect(unknownExact.unresolved).toEqual(["not-a-tool", "missing__*"]);

    const inheritUnknown = resolveSubagentToolsDetailed(
      { ...base, inheritTools: true, tools: ["read", "missing__*", "not-active"] },
      active,
      available,
    );
    expect(inheritUnknown.tools).toEqual(["read"]);
    expect(inheritUnknown.unresolved).toEqual(["missing__*", "not-active"]);
  });

  test("public definition DTO for subagent_list omits ACP env values and args", () => {
    const def: SubagentDefinition = {
      name: "remote",
      description: "远程代理",
      systemPrompt: "秘密提示",
      sourcePath: "/tmp/remote.md",
      tools: ["deepseek_search"],
      denyTools: ["bash"],
      inheritTools: false,
      agentsMd: true,
      skills: [],
      thinking: null,
      systemPromptMode: "append",
      inheritProjectContext: null,
      inheritSkills: false,
      defaultContext: "fresh",
      timeoutMs: 1234,
      transport: "acp",
      acp: {
        command: "ssh",
        args: ["dev@example.com", "--token", "secret-arg-value"],
        cwd: "/srv/app",
        env: { REMOTE_TOKEN: "secret-env-value" },
      },
    };
    const publicDef = toPublicSubagentDefinition(def);
    const serialized = JSON.stringify(publicDef);
    expect(serialized).not.toContain("secret-env-value");
    expect(serialized).not.toContain("secret-arg-value");
    expect(serialized).not.toContain("秘密提示");
    expect(publicDef).toEqual({
      name: "remote",
      description: "远程代理",
      sourcePath: "/tmp/remote.md",
      model: null,
      tools: ["deepseek_search"],
      denyTools: ["bash"],
      transport: "acp",
      timeoutMs: 1234,
      acp: {
        command: "ssh",
        argsCount: 3,
        envKeys: ["REMOTE_TOKEN"],
        cwd: "/srv/app",
      },
    });
  });

  test("extraTools appends over definition allowlist but respects denyTools and forbidden tools", () => {
    const base: SubagentDefinition = {
      name: "x", description: "d", systemPrompt: "", sourcePath: "", tools: null, denyTools: [],
      inheritTools: false, agentsMd: true, skills: [], thinking: null, systemPromptMode: "append",
      inheritProjectContext: null, inheritSkills: false, defaultContext: "fresh", timeoutMs: null,
      transport: "pi", acp: null,
    };
    const active = ["read", "grep", "bash", "subagent", "codemode", "deepseek_search"];
    const available = [...active, "mcp__chrome__navigate_page", "mcp__chrome__take_screenshot"];

    expect(resolveSubagentTools(base, active, available, ["bash", "mcp:chrome", "subagent", "subagent_list", "codemode", "tool_search"])).toEqual([
      ...DEFAULT_SUBAGENT_TOOLS,
      "bash",
      "mcp__chrome__navigate_page",
      "mcp__chrome__take_screenshot",
    ]);

    const denied: SubagentDefinition = { ...base, denyTools: ["bash"] };
    expect(resolveSubagentTools(denied, active, available, ["bash", "deepseek_search"])).toEqual([
      ...DEFAULT_SUBAGENT_TOOLS,
      "deepseek_search",
    ]);

    const inherit: SubagentDefinition = { ...base, inheritTools: true, tools: ["read"] };
    expect(resolveSubagentTools(inherit, active, available, ["mcp:chrome"])).toEqual([
      "read",
      "mcp__chrome__navigate_page",
      "mcp__chrome__take_screenshot",
    ]);

    const unknown = resolveSubagentToolsDetailed(base, active, available, ["not-a-tool", "mcp__chrome__*"]);
    expect(unknown.tools).toContain("mcp__chrome__navigate_page");
    expect(unknown.unresolved).toEqual(["not-a-tool"]);
    expect(normalizeToolSelectors([" read ", "", "bash"])).toEqual(["read", "bash"]);
  });

  test("explicit skills add read tool when missing unless denied", () => {
    const base: SubagentDefinition = {
      name: "x", description: "d", systemPrompt: "", sourcePath: "", tools: ["grep"], denyTools: [],
      inheritTools: false, agentsMd: true, skills: ["demo"], thinking: null, systemPromptMode: "append",
      inheritProjectContext: null, inheritSkills: false, defaultContext: "fresh", timeoutMs: null,
      transport: "pi", acp: null,
    };
    expect(resolveSubagentTools(base, ["grep"], ["grep"])).toEqual(["grep", "read"]);
    expect(resolveSubagentTools({ ...base, denyTools: ["read"] }, ["grep"], ["grep"])).toEqual(["grep"]);
  });

  test("parses frontmatter model for pi definitions and rejects invalid or ACP model", () => {
    const dir = temp();
    const okPath = join(dir, "coder.md");
    writeFileSync(okPath, "---\nname: coder\ndescription: d\nmodel: openrouter/anthropic/claude-sonnet-4\n---\n");
    const ok = parseDefinitionFile(okPath, "coder");
    expect(ok.error).toBeUndefined();
    expect(ok.def?.model).toBe("openrouter/anthropic/claude-sonnet-4");
    expect(toPublicSubagentDefinition(ok.def!).model).toBe("openrouter/anthropic/claude-sonnet-4");

    const badFormat = join(dir, "bad-model.md");
    writeFileSync(badFormat, "---\nname: bad\ndescription: d\nmodel: /leading-slash\n---\n");
    expect(parseDefinitionFile(badFormat, "bad").error).toContain("model");

    const acpWithModel = join(dir, "acp-model.md");
    writeFileSync(acpWithModel, "---\nname: remote\ndescription: d\ntransport: acp\ncommand: /bin/true\nmodel: openai/gpt-5\n---\n");
    expect(parseDefinitionFile(acpWithModel, "remote").error).toContain("transport: acp 不支持 model");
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
