import type { Usage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { extractText } from "../../shared/stream-utils.ts";
import {
  createTestModelRegistry,
  createTestScope,
  startJsonHttpServer,
  writeOpenAISse,
  writeOpenAITextSse,
} from "../../shared/test-helpers.ts";
import {
  buildSummaryPrompt,
  buildTurnPrefixPrompt,
  combineUsage,
  COMPACTION_SYSTEM_PROMPT,
  compactSession,
  extractModifiedFiles,
  shouldUseBearbotCompaction,
  SUMMARY_PROMPT,
  TURN_PREFIX_PROMPT,
  UPDATE_SUMMARY_PROMPT,
} from "../src/compaction.ts";

const scope = createTestScope();
afterEach(() => scope.cleanup());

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

describe("compactSession execution against real local OpenAI SSE server", () => {
  const userMsg = (text: string) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    timestamp: 1_700_000_000_000,
  });

  function makeEvent(overrides: Partial<SessionBeforeCompactEvent["preparation"]> & {
    signal?: AbortSignal;
    customInstructions?: string;
  } = {}): SessionBeforeCompactEvent {
    const { signal, customInstructions, ...prepOverrides } = overrides;
    return {
      type: "session_before_compact",
      reason: "manual",
      willRetry: false,
      branchEntries: [],
      customInstructions,
      signal: signal ?? new AbortController().signal,
      preparation: {
        firstKeptEntryId: "entry-keep-1",
        messagesToSummarize: [userMsg("Alice asked to check deployments")],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 12_000,
        previousSummary: undefined,
        fileOps: { read: new Set(["README.md"]), written: new Set(), edited: new Set() },
        settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 4000 },
        ...prepOverrides,
      },
    };
  }

  test("performs normal compaction, appends modified-files, and handles subagent/validation guards", async () => {
    const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const srv = await startJsonHttpServer((_req, res, body) => {
      requests.push(JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> });
      writeOpenAITextSse(res, "cmp-1", "compact-model", "## 当前活跃事项\n- 发布检查中");
    }, scope);

    const registry = await createTestModelRegistry({
      local: { baseUrl: srv.baseUrl, models: ["compact-model"] },
    });
    const model = registry.find("local", "compact-model")!;

    const makeCtx = (sessionId: string, withModel = true): ExtensionContext =>
      ({
        model: withModel ? model : undefined,
        modelRegistry: registry,
        sessionManager: SessionManager.inMemory("/workspace", { id: sessionId }),
      }) as unknown as ExtensionContext;

    // Subagent session bypasses bearbot compaction
    expect(await compactSession(makeEvent(), makeCtx("subagent-sa-1"))).toBeUndefined();

    // Missing model / missing firstKeptEntryId fail fast
    await expect(compactSession(makeEvent(), makeCtx("bearbot-1", false))).rejects.toThrow("no active model selected");
    await expect(compactSession(makeEvent({ firstKeptEntryId: "" }), makeCtx("bearbot-1"))).rejects.toThrow("first kept entry has no UUID");

    // Normal compaction with previousSummary, customInstructions, and modified files
    const result = await compactSession(
      makeEvent({
        previousSummary: "## 当前活跃事项\n- 旧事项",
        customInstructions: "保留版本号",
        fileOps: {
          read: new Set(["ignored.md"]),
          written: new Set(["b.ts"]),
          edited: new Set(["a.ts", "b.ts"]),
        },
      }),
      makeCtx("bearbot-main"),
    );

    expect(requests).toHaveLength(1);
    const reqMsgs = requests[0].messages;
    expect(reqMsgs[0].role).toBe("system");
    expect(extractText(reqMsgs[0].content)).toBe(COMPACTION_SYSTEM_PROMPT);
    const userPrompt = extractText(reqMsgs[1].content);
    expect(userPrompt).toContain("<previous-summary>\n## 当前活跃事项\n- 旧事项\n</previous-summary>");
    expect(userPrompt).toContain("补充要求：保留版本号");

    expect(result?.compaction).toBeDefined();
    expect(result?.compaction?.firstKeptEntryId).toBe("entry-keep-1");
    expect(result?.compaction?.tokensBefore).toBe(12_000);
    expect(result?.compaction?.summary).toBe("## 当前活跃事项\n- 发布检查中\n\n<modified-files>\na.ts\nb.ts\n</modified-files>");
    expect(result?.compaction?.details).toEqual({ readFiles: [], modifiedFiles: ["a.ts", "b.ts"] });
  }, 15_000);

  test("performs split-turn compaction with and without history messages and sums usage", async () => {
    let callNum = 0;
    const srv = await startJsonHttpServer((_req, res) => {
      callNum += 1;
      const created = Math.floor(Date.now() / 1000);
      const content = callNum === 1 ? "历史工作摘要" : callNum === 2 ? "当前回合前半段摘要" : "仅前半段摘要";
      writeOpenAISse(res, [
        {
          id: `split-${callNum}`,
          object: "chat.completion.chunk",
          created,
          model: "compact-model",
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
        },
        {
          id: `split-${callNum}`,
          object: "chat.completion.chunk",
          created,
          model: "compact-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 100 * callNum, completion_tokens: 20 * callNum, total_tokens: 120 * callNum },
        },
      ]);
    }, scope);

    const registry = await createTestModelRegistry({
      local: { baseUrl: srv.baseUrl, models: ["compact-model"] },
    });
    const model = registry.find("local", "compact-model")!;
    const ctx = {
      model,
      modelRegistry: registry,
      sessionManager: SessionManager.inMemory("/workspace", { id: "bearbot-split" }),
    } as unknown as ExtensionContext;

    // Split turn WITH history messages: 2 model calls
    const both = await compactSession(
      makeEvent({
        isSplitTurn: true,
        messagesToSummarize: [userMsg("earlier task")],
        turnPrefixMessages: [userMsg("ongoing turn start")],
      }),
      ctx,
    );
    expect(callNum).toBe(2);
    expect(both?.compaction?.summary).toBe("历史工作摘要\n\n---\n\n**当前回合已执行部分（split turn）：**\n\n当前回合前半段摘要");
    expect(both?.compaction?.usage?.input).toBe(300);
    expect(both?.compaction?.usage?.output).toBe(60);

    // Split turn WITHOUT history messages: reuses previousSummary (or fallback) and makes 1 call
    const prefixOnly = await compactSession(
      makeEvent({
        isSplitTurn: true,
        messagesToSummarize: [],
        turnPrefixMessages: [userMsg("ongoing turn start")],
        previousSummary: "已有旧摘要",
      }),
      ctx,
    );
    expect(callNum).toBe(3);
    expect(prefixOnly?.compaction?.summary).toBe("已有旧摘要\n\n---\n\n**当前回合已执行部分（split turn）：**\n\n仅前半段摘要");
  }, 15_000);

  test("rejects aborted, error, length, and tool-call stop reasons", async () => {
    let mode: "error" | "length" | "tool" | "hang" = "error";
    const hanging: Array<() => void> = [];
    const srv = await startJsonHttpServer((_req, res) => {
      const created = Math.floor(Date.now() / 1000);
      if (mode === "error") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream boom" } }));
        return;
      }
      if (mode === "length") {
        writeOpenAISse(res, [
          {
            id: "len-1",
            object: "chat.completion.chunk",
            created,
            model: "compact-model",
            choices: [{ index: 0, delta: { role: "assistant", content: "截断" }, finish_reason: null }],
          },
          {
            id: "len-1",
            object: "chat.completion.chunk",
            created,
            model: "compact-model",
            choices: [{ index: 0, delta: {}, finish_reason: "length" }],
          },
        ]);
        return;
      }
      if (mode === "tool") {
        writeOpenAISse(res, [
          {
            id: "tool-1",
            object: "chat.completion.chunk",
            created,
            model: "compact-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "tool-1",
            object: "chat.completion.chunk",
            created,
            model: "compact-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ]);
        return;
      }
      hanging.push(() => { if (!res.writableEnded) res.end(); });
    }, scope);
    scope.addCleanup(() => { for (const closeRes of hanging) closeRes(); });

    const registry = await createTestModelRegistry({
      local: { baseUrl: srv.baseUrl, models: ["compact-model"] },
    });
    const model = registry.find("local", "compact-model")!;
    const ctx = {
      model,
      modelRegistry: registry,
      sessionManager: SessionManager.inMemory("/workspace", { id: "bearbot-err" }),
    } as unknown as ExtensionContext;

    mode = "error";
    await expect(compactSession(makeEvent(), ctx)).rejects.toThrow("Summarization failed");

    mode = "length";
    await expect(compactSession(makeEvent(), ctx)).rejects.toThrow("hit the token cap");

    mode = "tool";
    await expect(compactSession(makeEvent(), ctx)).rejects.toThrow("attempted to call a tool");

    mode = "hang";
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(compactSession(makeEvent({ signal: controller.signal }), ctx)).rejects.toThrow("Summarization failed");
  }, 15_000);
});
