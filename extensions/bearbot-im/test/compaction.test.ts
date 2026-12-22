import type { Usage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import {
  buildSummaryPrompt,
  buildTurnPrefixPrompt,
  combineUsage,
  COMPACTION_SYSTEM_PROMPT,
  extractModifiedFiles,
  shouldUseBearbotCompaction,
  SUMMARY_PROMPT,
  TURN_PREFIX_PROMPT,
  UPDATE_SUMMARY_PROMPT,
} from "../src/compaction.ts";

describe("compaction prompts", () => {
  test("prompts describe historical search generically without naming downstream tools", () => {
    for (const text of [COMPACTION_SYSTEM_PROMPT, SUMMARY_PROMPT, UPDATE_SUMMARY_PROMPT, TURN_PREFIX_PROMPT]) {
      expect(text).not.toContain("history_search");
    }
    expect(COMPACTION_SYSTEM_PROMPT).toContain("历史搜索");
  });

  test("buildSummaryPrompt selects initial prompt when no previous summary exists", () => {
    const prompt = buildSummaryPrompt("User: hello\nAssistant: hi", undefined, "保留发布版本");
    expect(prompt).toContain("<conversation>\nUser: hello\nAssistant: hi\n</conversation>");
    expect(prompt).not.toContain("<previous-summary>");
    expect(prompt).toContain("补充要求：保留发布版本");
    expect(prompt).toContain("## 当前活跃事项");
    expect(prompt).toContain("## 当前环境与系统状态");
    expect(prompt).toContain("## 近期结果");
    expect(prompt).toContain("## 本会话临时约定");
  });

  test("buildSummaryPrompt selects update prompt with pruning rules when previous summary exists", () => {
    const prompt = buildSummaryPrompt("User: done", "## 当前活跃事项\n- 旧事项");
    expect(prompt).toContain("<previous-summary>\n## 当前活跃事项\n- 旧事项\n</previous-summary>");
    expect(prompt).toContain("待重新筛选和淘汰的候选内容");
    expect(prompt).not.toContain("补充要求：");
  });

  test("buildTurnPrefixPrompt wraps conversation and optional custom instructions", () => {
    const prompt = buildTurnPrefixPrompt("User: check status", "聚焦报错");
    expect(prompt).toContain("<conversation>\nUser: check status\n</conversation>");
    expect(prompt).toContain(TURN_PREFIX_PROMPT);
    expect(prompt).toContain("补充要求：聚焦报错");
  });
});

describe("compaction session routing", () => {
  test("main chat sessions use bearbot compaction while subagent sessions fall back to pi defaults", () => {
    const main = SessionManager.inMemory("/workspace", { id: "bearbot-20261201-abc" });
    const sub = SessionManager.inMemory("/workspace", { id: "subagent-sa-abc" });
    expect(main.getSessionId()).toBe("bearbot-20261201-abc");
    expect(sub.getSessionId()).toBe("subagent-sa-abc");
    expect(shouldUseBearbotCompaction(main.getSessionId())).toBe(true);
    expect(shouldUseBearbotCompaction(sub.getSessionId())).toBe(false);
    expect(shouldUseBearbotCompaction(undefined)).toBe(true);
  });
});

describe("compaction helpers", () => {
  test("extractModifiedFiles merges edited and written files without read files", () => {
    const result = extractModifiedFiles({
      read: new Set(["/tmp/cache.md", "inbox/a.png"]),
      written: new Set(["AGENTS.md", ".pi/settings.json"]),
      edited: new Set(["CLASSIFIER.md", "AGENTS.md"]),
    });
    expect(result).toEqual([".pi/settings.json", "AGENTS.md", "CLASSIFIER.md"]);
  });

  test("combineUsage sums token counts and costs across two calls", () => {
    const a: Usage = {
      input: 100,
      output: 20,
      cacheRead: 10,
      cacheWrite: 5,
      reasoning: 4,
      totalTokens: 135,
      cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33, totalFromProvider: true },
    };
    const b: Usage = {
      input: 50,
      output: 15,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 65,
      cost: { input: 0.05, output: 0.15, cacheRead: 0, cacheWrite: 0, total: 0.2, totalFromProvider: true },
    };
    expect(combineUsage(a, b)).toEqual({
      input: 150,
      output: 35,
      cacheRead: 10,
      cacheWrite: 5,
      reasoning: 4,
      totalTokens: 200,
      cost: {
        input: 0.15000000000000002,
        output: 0.35,
        cacheRead: 0.01,
        cacheWrite: 0.02,
        total: 0.53,
        totalFromProvider: true,
      },
    });
  });
});
