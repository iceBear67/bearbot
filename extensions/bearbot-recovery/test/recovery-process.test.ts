import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { buildDaemon, Daemon, TestRoot } from "../../bearbot-im/test/daemon-env.ts";
import { extractText } from "../../shared/stream-utils.ts";
import {
	createTestScope,
	startJsonHttpServer,
	toolProbeSource,
	writeOpenAISse,
	writeOpenAITextSse,
} from "../../shared/test-helpers.ts";
import { commandNames, noModelsWarning, PiRpc, repoRoot } from "./pi-rpc.ts";

const recoveryExt = join(repoRoot, "extensions", "bearbot-recovery");
const recoverySkill = join(repoRoot, "skills", "bearbot-recovery");
const recoveryProfileTemplate = join(repoRoot, "recovery-profile", "settings.json");

interface RecoveryLayout {
	root: string;
	cwd: string;
	home: string;
	agentDir: string;
	sessionsDir: string;
	agentSock: string;
	snapshotsGit: string;
}

const roots: string[] = [];
const processes: PiRpc[] = [];
const daemons: Daemon[] = [];
const daemonRoots: TestRoot[] = [];
const scope = createTestScope();

afterEach(async () => {
	for (const pi of processes.splice(0)) {
		pi.kill();
	}
	for (const d of daemons.splice(0)) {
		await d.stop();
	}
	for (const r of daemonRoots.splice(0)) {
		r.remove();
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
	await scope.cleanup();
});

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function extensionSource(command: string, tool: string): string {
	return [
		'import { Type } from "typebox";',
		"export default function (pi: any) {",
		`  pi.registerCommand("${command}", { handler: async () => {} });`,
		`  pi.registerTool({ name: "${tool}", label: "${tool}", description: "${tool}", parameters: Type.Object({}),`,
		'    async execute() { return { content: [{ type: "text", text: "x" }], details: undefined }; } });',
		"}",
		"",
	].join("\n");
}

function skillSource(name: string): string {
	return `---\nname: ${name}\ndescription: ${name} must not be loaded into recovery.\n---\n\n${name}\n`;
}

function makeLayout(): RecoveryLayout {
	const root = mkdtempSync("/tmp/bb");
	roots.push(root);
	const layout: RecoveryLayout = {
		root,
		cwd: join(root, "bearbot"),
		home: join(root, "home", "bearbot"),
		agentDir: join(root, "run", "bearbot", "recovery", "agent"),
		sessionsDir: join(root, "bearbot", "profile", "bearbot", "recovery-sessions"),
		agentSock: join(root, "run", "bearbot", "agent.sock"),
		snapshotsGit: join(root, "bearbot", "profile", "bearbot", "snapshots.git"),
	};
	mkdirSync(layout.agentDir, { recursive: true });
	mkdirSync(layout.sessionsDir, { recursive: true });
	mkdirSync(layout.home, { recursive: true });
	copyFileSync(recoveryProfileTemplate, join(layout.agentDir, "settings.json"));

	write(join(layout.agentDir, "AGENTS.md"), "PROFILE_AGENTS_MARKER\n");
	write(join(layout.agentDir, "extensions", "global.ts"), extensionSource("globalcmd", "global_tool"));
	write(join(layout.agentDir, "skills", "global-skill", "SKILL.md"), skillSource("global-skill"));
	write(join(layout.agentDir, "prompts", "global-prompt.md"), "---\ndescription: global prompt\n---\nGLOBAL_PROMPT\n");

	write(join(layout.cwd, "AGENTS.md"), "CWD_AGENTS_MARKER\n");
	write(join(layout.cwd, ".pi", "extensions", "distract.ts"), extensionSource("distractcmd", "distract_tool"));
	write(join(layout.cwd, ".pi", "skills", "distract-skill", "SKILL.md"), skillSource("distract-skill"));
	write(join(layout.cwd, ".pi", "prompts", "distract-prompt.md"), "---\ndescription: distract prompt\n---\nDISTRACT_PROMPT\n");
	write(join(layout.cwd, "workspace", "AGENTS.md"), "WORKSPACE_AGENTS_MARKER\n");
	write(join(layout.cwd, "workspace", ".pi", "extensions", "workspace.ts"), extensionSource("workspacecmd", "workspace_tool"));
	write(join(layout.home, ".agents", "skills", "home-skill", "SKILL.md"), skillSource("home-skill"));
	write(join(root, ".agents", "skills", "ancestor-skill", "SKILL.md"), skillSource("ancestor-skill"));
	return layout;
}

function childPath(layout: RecoveryLayout): string {
	const entries = [
		join(layout.root, "bearbot", "profile", "bin"),
		join(layout.root, "bearbot", "profile", "python", "bin"),
		join(layout.root, "usr", "local", "bin"),
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		dirname(process.execPath),
	];
	return [...new Set(entries)].join(":");
}

function recoveryEnvironment(layout: RecoveryLayout, incidentId: string): Record<string, string> {
	const env: Record<string, string> = {
		HOME: layout.home,
		PATH: childPath(layout),
		VIRTUAL_ENV: join(layout.root, "bearbot", "profile", "python"),
		UV_LINK_MODE: "copy",
		PI_SKIP_VERSION_CHECK: "1",
		PI_CODING_AGENT_DIR: layout.agentDir,
		BEARBOT_AGENT_SOCKET: layout.agentSock,
		BEARBOT_INCIDENT_ID: incidentId,
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "safe.directory",
		GIT_CONFIG_VALUE_0: layout.snapshotsGit,
	};
	if (process.env.TZ) env.TZ = process.env.TZ;
	if (process.env.LANG) env.LANG = process.env.LANG;
	return env;
}

function recoveryArgs(layout: RecoveryLayout, incidentId: string): string[] {
	return [
		"-ne",
		"-e",
		recoveryExt,
		"--tools",
		"+grep,+find,+ls",
		"-ns",
		"--skill",
		recoverySkill,
		"-np",
		"-nc",
		"-na",
		"--session-dir",
		layout.sessionsDir,
		"--session-id",
		incidentId,
	];
}

function startRecovery(layout: RecoveryLayout, env: Record<string, string>, incidentId: string): PiRpc {
	const pi = new PiRpc(recoveryArgs(layout, incidentId), { cwd: layout.cwd, env });
	processes.push(pi);
	return pi;
}

describe("recovery 进程（contracts 2.3 的启动参数）", () => {
	test("只加载 bearbot-recovery 扩展与 bearbot-recovery 技能", async () => {
		const layout = makeLayout();
		const incidentId = "inc-20261027083000";
		const pi = startRecovery(layout, recoveryEnvironment(layout, incidentId), incidentId);

		const state = await pi.request({ id: "boot", type: "get_state" }, 20_000);
		expect(state.success).toBe(true);
		const stateData = state.data as { sessionId: string; sessionFile: string; isStreaming: boolean };
		expect(stateData.sessionId).toBe(incidentId);
		expect(stateData.sessionFile.startsWith(`${layout.sessionsDir}/`)).toBe(true);
		expect(stateData.sessionFile.endsWith(`_${incidentId}.jsonl`)).toBe(true);
		expect(stateData.isStreaming).toBe(false);

		const commands = await pi.request({ id: "commands", type: "get_commands" }, 10_000);
		expect(commands.success).toBe(true);
		expect(commandNames(commands)).toEqual(["skill:bearbot-recovery"]);
		const [skill] = (commands.data as { commands: { source: string; sourceInfo: { path: string } }[] }).commands;
		expect(skill.source).toBe("skill");
		expect(skill.sourceInfo.path).toBe(join(recoverySkill, "SKILL.md"));

		expect(pi.records.filter((record) => record.type === "extension_error")).toEqual([]);
		const exit = await pi.close();
		expect(exit).toEqual({ code: 0, signal: null });
		expect(pi.stderr.trim()).toBe(`Warning: No project session found with id '${incidentId}'; creating a new session with that id.\n${noModelsWarning}`);
	}, 30_000);

	test("只注册 4 个 recovery_* 工具，不加载全局、当前目录与工作区扩展中的工具", async () => {
		const layout = makeLayout();
		const incidentId = "inc-20261027083002";
		const probePath = join(layout.root, "probe.ts");
		write(probePath, toolProbeSource("recoveryprobe"));

		const pi = new PiRpc([...recoveryArgs(layout, incidentId), "-e", probePath], {
			cwd: layout.cwd,
			env: recoveryEnvironment(layout, incidentId),
		});
		processes.push(pi);

		const state = await pi.request({ id: "boot", type: "get_state" }, 20_000);
		expect(state.success).toBe(true);
		const probeResp = await pi.request({ id: "probe", type: "prompt", message: "/recoveryprobe" }, 10_000);
		expect(probeResp.success).toBe(true);
		const notifyRecord = await pi.waitFor(
			(r) => r.type === "extension_ui_request" && r.method === "notify",
			10_000,
		);
		const reported = JSON.parse(String(notifyRecord.message)) as { tools: string[]; active: string[] };
		for (const toolName of ["recovery_logs", "recovery_check", "recovery_snapshot", "recovery_report"]) {
			expect(reported.tools).toContain(toolName);
			expect(reported.active).toContain(toolName);
		}
		for (const forbidden of ["global_tool", "distract_tool", "workspace_tool"]) {
			expect(reported.tools).not.toContain(forbidden);
			expect(reported.active).not.toContain(forbidden);
		}
		expect(pi.records.filter((record) => record.type === "extension_error")).toEqual([]);
		expect((await pi.close()).code).toBe(0);
	}, 30_000);

	test.each(["BEARBOT_AGENT_SOCKET", "BEARBOT_INCIDENT_ID"])("缺少 %s 时 recovery 扩展加载失败，进程以 1 退出", async (name) => {
		const layout = makeLayout();
		const incidentId = "inc-20261027083001";
		const env = recoveryEnvironment(layout, incidentId);
		delete env[name];
		const pi = startRecovery(layout, env, incidentId);
		pi.send({ id: "boot", type: "get_state" });

		const exit = await pi.exited;
		expect(exit).toEqual({ code: 1, signal: null });
		expect(pi.records).toEqual([]);
		expect(pi.stderr).toContain(`Failed to load extension "${join(recoveryExt, "index.ts")}"`);
		expect(pi.stderr).toContain(`bearbot-recovery 需要环境变量 ${name}`);
	}, 30_000);

	test("真实 bearbotd + recovery pi 进程：删除 BEARBOT_AGENT_SOCKET、注入故障提示、工具截断与错误响应", async () => {
		const binDir = scope.tempDir("bb-rec-bin-");
		const bin = await buildDaemon(binDir);
		const env = new TestRoot();
		daemonRoots.push(env);
		// Write an extension that prints >60 KiB to stderr during trial check so recovery_check triggers head truncation.
		env.writeWorkspaceFile(
			".pi/extensions/big-trial.ts",
			`export default function () {
  for (let i = 0; i < 160; i += 1) {
    process.stderr.write("trial-line-" + i + "-" + "x".repeat(420) + "\\n");
  }
}
`,
		);
		const d = await Daemon.start(bin, env);
		daemons.push(d);
		await d.waitRunning(90_000);
		await d.waitReady(1, 60_000);

		// Populate agent stderr log with > DEFAULT_MAX_LINES lines so recovery_logs triggers tail truncation.
		const totalLines = DEFAULT_MAX_LINES + 100;
		const manyLines = Array.from({ length: totalLines }, (_, i) => `log-line-${i + 1}`).join("\n") + "\n";
		writeFileSync(env.agentStderrLog, manyLines);

		const toolSteps: Array<{ id: string; name: string; args: Record<string, unknown> }> = [
			{ id: "c-logs-empty", name: "recovery_logs", args: { source: "agent", kind: "exits" } },
			{ id: "c-logs-trunc", name: "recovery_logs", args: { source: "agent", kind: "stderr", n: totalLines } },
			{ id: "c-check-trunc", name: "recovery_check", args: {} },
			{ id: "c-snap-list", name: "recovery_snapshot", args: { action: "list" } },
			{ id: "c-snap-restore-empty", name: "recovery_snapshot", args: { action: "restore", ref: "init", paths: [] } },
			{ id: "c-snap-bad", name: "recovery_snapshot", args: { action: "diff", ref: "no-such-snapshot-ref" } },
			{
				id: "c-report-err",
				name: "recovery_report",
				args: { status: "fixed", summary: "s", changed_files: [], lesson: "l" },
			},
		];

		let stepIndex = 0;
		let capturedSystemPrompt = "";
		const toolResults = new Map<string, string>();
		const llmServer = await startJsonHttpServer((_req, res, body) => {
			const parsed = JSON.parse(body) as { messages: Array<{ role: string; tool_call_id?: string; content: unknown }> };
			if (capturedSystemPrompt === "" && parsed.messages[0]?.role === "system") {
				capturedSystemPrompt = extractText(parsed.messages[0].content);
			}
			for (const msg of parsed.messages) {
				if (msg.role === "tool" && msg.tool_call_id) {
					toolResults.set(msg.tool_call_id, extractText(msg.content));
				}
			}
			const next = toolSteps[stepIndex++];
			if (!next) {
				writeOpenAITextSse(res, "rec-done", "rec-model", "all checked");
				return;
			}
			const created = Math.floor(Date.now() / 1000);
			writeOpenAISse(res, [
				{
					id: `rec-${stepIndex}`,
					object: "chat.completion.chunk",
					created,
					model: "rec-model",
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: next.id,
										type: "function",
										function: { name: next.name, arguments: JSON.stringify(next.args) },
									},
								],
							},
							finish_reason: null,
						},
					],
				},
				{
					id: `rec-${stepIndex}`,
					object: "chat.completion.chunk",
					created,
					model: "rec-model",
					choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				},
			]);
		}, scope);

		const layout = makeLayout();
		const incidentId = "inc-20261224-001";
		write(
			join(layout.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					local: {
						baseUrl: llmServer.baseUrl,
						api: "openai-completions",
						apiKey: "test-key",
						models: [{ id: "rec-model" }],
					},
				},
			}),
		);
		write(
			join(layout.agentDir, "settings.json"),
			JSON.stringify({
				quietStartup: true,
				defaultProjectTrust: "never",
				defaultProvider: "local",
				defaultModel: "rec-model",
			}),
		);

		const envProbe = join(layout.root, "env-probe.ts");
		write(
			envProbe,
			`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.registerCommand("envprobe", {
    handler: async (_args, ctx) => {
      ctx.ui.notify(JSON.stringify({ agentSock: process.env.BEARBOT_AGENT_SOCKET ?? null }), "info");
    },
  });
}
`,
		);

		const recEnv = {
			...recoveryEnvironment(layout, incidentId),
			BEARBOT_AGENT_SOCKET: env.agentSock,
		};
		const pi = new PiRpc([...recoveryArgs(layout, incidentId), "-e", envProbe], {
			cwd: env.path("/bearbot"),
			env: recEnv,
		});
		processes.push(pi);

		expect((await pi.request({ id: "boot", type: "get_state" }, 20_000)).success).toBe(true);

		// 1. Verify BEARBOT_AGENT_SOCKET was deleted from process.env after extension load
		expect((await pi.request({ id: "env", type: "prompt", message: "/envprobe" }, 10_000)).success).toBe(true);
		const envNotify = await pi.waitFor((r) => r.type === "extension_ui_request" && r.method === "notify", 10_000);
		expect(JSON.parse(String(envNotify.message))).toEqual({ agentSock: null });

		// 2. Run a real turn that invokes all 4 recovery tools against real bearbotd
		expect((await pi.request({ id: "run", type: "prompt", message: "run recovery tools" }, 10_000)).success).toBe(true);
		await pi.waitFor((r) => r.type === "agent_end", 120_000);

		expect(capturedSystemPrompt).toContain(`当前处理的故障：${incidentId}`);
		expect(capturedSystemPrompt).toContain("recovery_logs");

		// Empty exits log
		expect(toolResults.get("c-logs-empty")).toBe("没有日志记录（source=agent，kind=exits）。");

		// Tail truncation on recovery_logs keeps the last lines
		const logsOut = toolResults.get("c-logs-trunc") ?? "";
		expect(logsOut).toContain("只显示最后");
		expect(logsOut).toContain(`log-line-${totalLines}`);
		expect(logsOut).not.toContain("\nlog-line-1\n");

		// Head truncation on recovery_check keeps the beginning and includes reportPath hint
		const checkOut = toolResults.get("c-check-trunc") ?? "";
		expect(checkOut).toContain("检查通过（");
		expect(checkOut).toContain("只显示开头");
		expect(checkOut).toContain("完整报告：");

		// recovery_snapshot list and empty restore
		expect(toolResults.get("c-snap-list")).toContain("init");
		expect(toolResults.get("c-snap-restore-empty")).toContain("没有文件被恢复。");

		// Real daemon HTTP 4xx error on invalid snapshot ref and 409 error on recovery_report outside repair
		expect(toolResults.get("c-snap-bad")).toContain("daemon 拒绝了 POST /v1/snapshot");
		expect(toolResults.get("c-report-err")).toContain("daemon 拒绝了 POST /v1/recovery/report（HTTP 409）");

		expect(pi.records.filter((r) => r.type === "extension_error")).toEqual([]);
		expect((await pi.close()).code).toBe(0);
	}, 180_000);
});
