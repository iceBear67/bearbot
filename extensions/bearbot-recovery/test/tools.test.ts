import { createServer as createHttpServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	DEFAULT_MAX_LINES,
	type BuildSystemPromptOptions,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import {
	captureTools,
	createTestScope,
	createToolCaller,
	listenServer,
	startExtensionSession,
} from "../../shared/test-helpers.ts";
import bearbotRecovery from "../index.ts";

const scope = createTestScope();
afterEach(() => scope.cleanup());

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

describe("bearbot-recovery tools, prompt injection, output truncation, and callDaemon errors", () => {
	async function setupHarness(
		handler: (method: string, url: string, body: unknown) => { status: number; raw: string },
	) {
		const root = scope.tempDir("bb-rec-tools-", true);
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const sockPath = join(root, "agent.sock");

		const received: Array<{ method: string; url: string; body: unknown }> = [];
		const server = createHttpServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				const rawBody = Buffer.concat(chunks).toString("utf8");
				const parsedBody = rawBody === "" ? undefined : JSON.parse(rawBody);
				received.push({ method: req.method ?? "", url: req.url ?? "", body: parsedBody });
				const reply = handler(req.method ?? "", req.url ?? "", parsedBody);
				res.writeHead(reply.status, { "content-type": "application/json" });
				res.end(reply.raw);
			});
		});
		await listenServer(server, sockPath);
		scope.addCleanup(
			() =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		);

		scope.setEnvs({
			BEARBOT_AGENT_SOCKET: sockPath,
			BEARBOT_INCIDENT_ID: "inc-20261224-001",
		});

		const tools = new Map<string, ToolDefinition>();
		const { session, errors } = await startExtensionSession({
			cwd: root,
			agentDir,
			scope,
			extensionFactories: [{ name: "bearbot-recovery", factory: captureTools(tools, bearbotRecovery) }],
		});
		expect(errors).toEqual([]);
		expect(process.env.BEARBOT_AGENT_SOCKET).toBeUndefined();
		const { callTool } = createToolCaller({ tools, cwd: root, session });
		return { session, tools, callTool, received };
	}

	test("executes all 4 recovery tools and injects before_agent_start system prompt section", async () => {
		const responses = {
			logs: [] as string[],
			check: { id: "chk-1", passed: true, reportPath: "/bearbot/profile/checks/chk-1.json" } as Record<string, unknown>,
			snapshot: { text: "apply/1 init" } as Record<string, unknown>,
			report: { accepted: true } as Record<string, unknown>,
		};

		const h = await setupHarness((_method, url) => {
			if (url.startsWith("/v1/logs")) return { status: 200, raw: JSON.stringify({ lines: responses.logs }) };
			if (url === "/v1/check") return { status: 200, raw: JSON.stringify(responses.check) };
			if (url === "/v1/snapshot") return { status: 200, raw: JSON.stringify(responses.snapshot) };
			if (url === "/v1/recovery/report") return { status: 200, raw: JSON.stringify(responses.report) };
			return { status: 404, raw: JSON.stringify({ error: "not found" }) };
		});

		expect([...h.tools.keys()].sort()).toEqual([
			"recovery_check",
			"recovery_logs",
			"recovery_report",
			"recovery_snapshot",
		]);

		// Verify before_agent_start injects sections.bearbot_recovery with incident ID
		const promptOpts: BuildSystemPromptOptions = {
			sections: {},
			contextFiles: [],
		} as unknown as BuildSystemPromptOptions;
		const beforeResult = await h.session.extensionRunner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "diagnose" },
			promptOpts,
		);
		expect(beforeResult.systemPromptOptions.sections.bearbot_recovery).toContain("当前处理的故障：inc-20261224-001");
		expect(beforeResult.systemPromptOptions.sections.bearbot_recovery).toContain("recovery_logs");

		// 1. recovery_logs: empty & populated
		expect(textOf(await h.callTool("recovery_logs", { source: "agent", kind: "stderr" }))).toBe(
			"没有日志记录（source=agent，kind=stderr）。",
		);
		responses.logs = ["err line 1", "err line 2"];
		expect(textOf(await h.callTool("recovery_logs", { source: "daemon", kind: "stderr", n: 10 }))).toBe(
			"err line 1\nerr line 2",
		);
		expect(h.received.at(-1)?.url).toBe("/v1/logs?source=daemon&kind=stderr&n=10");

		// 2. recovery_check: passed & failed
		const checkPass = textOf(await h.callTool("recovery_check", {}));
		expect(checkPass).toContain("检查通过（chk-1）。");
		expect(checkPass).toContain('"passed": true');

		responses.check = { id: "chk-2", passed: false, reportPath: "/bearbot/profile/checks/chk-2.json" };
		const checkFail = textOf(await h.callTool("recovery_check", {}));
		expect(checkFail).toContain("检查未通过（chk-2）。");

		// 3. recovery_snapshot: list, diff, restore (empty & non-empty)
		expect(textOf(await h.callTool("recovery_snapshot", { action: "list" }))).toBe("apply/1 init");

		responses.snapshot = { text: " file.ts | 2 +-" };
		expect(textOf(await h.callTool("recovery_snapshot", { action: "diff", ref: "apply/1", ref2: "apply/2" }))).toBe(
			" file.ts | 2 +-",
		);
		expect(h.received.at(-1)?.body).toEqual({ action: "diff", ref: "apply/1", ref2: "apply/2", paths: undefined });

		responses.snapshot = { text: "restore summary", restored: [] };
		const restoreEmpty = textOf(await h.callTool("recovery_snapshot", { action: "restore", ref: "last-good", paths: [] }));
		expect(restoreEmpty).toContain("没有文件被恢复。");

		responses.snapshot = { text: "restore summary", restored: ["workspace/.pi/extensions/broken.ts"] };
		const restoreFiles = textOf(await h.callTool("recovery_snapshot", { action: "restore", ref: "last-good" }));
		expect(restoreFiles).toContain("恢复的文件（1 个）：\nworkspace/.pi/extensions/broken.ts");

		// 4. recovery_report: fixed & cannot_fix
		const fixedText = textOf(await h.callTool("recovery_report", {
			status: "fixed",
			summary: "repaired syntax error",
			changed_files: ["/bearbot/workspace/.pi/extensions/a.ts"],
			lesson: "run check before apply",
		}));
		expect(fixedText).toContain("daemon 已收到修复报告");
		expect(h.received.at(-1)?.body).toEqual({
			status: "fixed",
			summary: "repaired syntax error",
			changed_files: ["/bearbot/workspace/.pi/extensions/a.ts"],
			lesson: "run check before apply",
		});

		const cannotFixText = textOf(await h.callTool("recovery_report", {
			status: "cannot_fix",
			summary: "missing external dependency",
			changed_files: [],
			lesson: "verify binaries",
		}));
		expect(cannotFixText).toContain("daemon 已收到无法修复的报告");
	}, 20_000);

	test("applies limitOutput tail truncation for logs and head truncation for check/snapshot", async () => {
		const manyLines = Array.from({ length: DEFAULT_MAX_LINES + 100 }, (_, i) => `line-${i + 1}`);
		const bigReport = {
			id: "chk-big",
			passed: false,
			reportPath: "/bearbot/profile/checks/chk-big.json",
			details: manyLines,
		};

		const h = await setupHarness((_method, url) => {
			if (url.startsWith("/v1/logs")) return { status: 200, raw: JSON.stringify({ lines: manyLines }) };
			if (url === "/v1/check") return { status: 200, raw: JSON.stringify(bigReport) };
			if (url === "/v1/snapshot") return { status: 200, raw: JSON.stringify({ text: manyLines.join("\n") }) };
			return { status: 404, raw: "{}" };
		});

		// Tail truncation on recovery_logs keeps the last lines
		const logsOut = textOf(await h.callTool("recovery_logs", { source: "agent", kind: "stderr", n: DEFAULT_MAX_LINES + 100 }));
		expect(logsOut).toContain("只显示最后");
		expect(logsOut).toContain(`line-${DEFAULT_MAX_LINES + 100}`);
		expect(logsOut).not.toContain("\nline-1\n");

		// Head truncation on recovery_check keeps the beginning and includes reportPath hint
		const checkOut = textOf(await h.callTool("recovery_check", {}));
		expect(checkOut).toContain("只显示开头");
		expect(checkOut).toContain("完整报告：/bearbot/profile/checks/chk-big.json");

		// Head truncation on recovery_snapshot keeps the beginning and includes git hint
		const snapOut = textOf(await h.callTool("recovery_snapshot", { action: "diff", ref: "apply/1" }));
		expect(snapOut).toContain("只显示开头");
		expect(snapOut).toContain("line-1");
		expect(snapOut).toContain("可以用 git 命令查看快照仓库中的完整内容。");
	}, 20_000);

	test("callDaemon handles HTTP 4xx/5xx JSON, raw body error, non-JSON, and schema mismatch", async () => {
		let nextReply: { status: number; raw: string } = { status: 400, raw: JSON.stringify({ error: "bad request param" }) };
		const h = await setupHarness(() => nextReply);

		// 4xx with ErrorBody
		nextReply = { status: 400, raw: JSON.stringify({ error: "bad request param" }) };
		await expect(h.callTool("recovery_logs", { source: "agent", kind: "stderr" })).rejects.toThrow(
			"daemon 拒绝了 GET /v1/logs?source=agent&kind=stderr&n=200（HTTP 400）：bad request param",
		);

		// 5xx JSON without error field falls back to raw JSON body
		nextReply = { status: 503, raw: JSON.stringify({ detail: "unavailable" }) };
		await expect(h.callTool("recovery_check", {})).rejects.toThrow(
			'daemon 拒绝了 POST /v1/check（HTTP 503）：{"detail":"unavailable"}',
		);

		// Non-JSON response
		nextReply = { status: 502, raw: "<html>502</html>" };
		await expect(h.callTool("recovery_snapshot", { action: "list" })).rejects.toThrow(
			"daemon 对 POST /v1/snapshot 的响应（HTTP 502）不是 JSON：<html>502</html>",
		);

		// HTTP 200 schema mismatch
		nextReply = { status: 200, raw: JSON.stringify({ accepted: false }) };
		await expect(h.callTool("recovery_report", {
			status: "fixed",
			summary: "s",
			changed_files: [],
			lesson: "l",
		})).rejects.toThrow("daemon 对 POST /v1/recovery/report 的响应不符合约定");

		nextReply = { status: 200, raw: JSON.stringify({ id: "chk-bad" }) };
		await expect(h.callTool("recovery_check", {})).rejects.toThrow("不符合约定");
	}, 20_000);
});
