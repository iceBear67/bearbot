import { execFileSync } from "node:child_process";
import { relative } from "node:path";
import type { RuleContext } from "@alint-js/plugin";
import {
  formatOutputLanguageInstruction,
  formatSourceWithLineNumbers,
  generateStructured,
} from "@alint-js/core/structured-output";
import { defineRule } from "@alint-js/plugin";
import { array, description, number, object, picklist, pipe, string, type InferOutput } from "valibot";

const fileFindingSchema = pipe(
  object({
    confidence: pipe(
      picklist(["high", "medium", "low"]),
      description('Confidence level: exactly "high", "medium", or "low".'),
    ),
    line: pipe(
      number(),
      description("1-based left-column line number where the violation starts."),
    ),
    message: pipe(
      string(),
      description("Concise explanation naming the exact symbol, helper, or pattern that violates the rule."),
    ),
    suggestion: pipe(
      string(),
      description("Concrete remediation direction without a code patch, under 45 words."),
    ),
  }),
  description("One diagnostic finding for a source file."),
);

const fileResponseSchema = pipe(
  object({
    findings: pipe(
      array(fileFindingSchema),
      description("All qualifying findings. Return an empty array when no violation exists."),
    ),
  }),
  description("Report qualifying findings for the inspected file."),
);

const projectFindingSchema = pipe(
  object({
    confidence: pipe(
      picklist(["high", "medium", "low"]),
      description('Confidence level: exactly "high", "medium", or "low".'),
    ),
    filePath: pipe(
      string(),
      description("Repository-relative path of the file that is missing a required test or still holds obsolete checks."),
    ),
    line: pipe(
      number(),
      description("1-based line number in filePath (use 1 if file-level)."),
    ),
    message: pipe(
      string(),
      description("Concrete description of the missing cross-component test, missing registration assertion, or obsolete placeholder test."),
    ),
    suggestion: pipe(
      string(),
      description("Concrete remediation direction under 45 words."),
    ),
  }),
  description("One project-level contract sync finding."),
);

const projectResponseSchema = pipe(
  object({
    findings: pipe(
      array(projectFindingSchema),
      description("All qualifying findings. Return an empty array when changes are properly covered."),
    ),
  }),
  description("Report cross-component contract and test sync findings."),
);

type FileFinding = InferOutput<typeof fileFindingSchema>;

const HANDROLLED_STANDIN_PROMPT = `You are reviewing a test file in the bearbot repository (Go or TypeScript).
bearbot strictly requires real components in tests: real bearbotd, real gateway, real bearbot-ui, real pi processes, real git, real uv, and real npm.

Report ONLY clear violations of these rules (return empty findings when clean):
1. Hand-rolled stand-in internal servers standing in for bearbotd (agent.sock, ui-ctl.sock), gateway (gateway.sock, gateway-ctl.sock), or bearbot-ui (ingest.sock). Note: capturing outbound third-party IM APIs (Telegram/Slack/QQ HTTP endpoints) or mock OpenAI SSE model endpoints is permitted because no external service is called in tests; do NOT flag those.
2. Fake child binaries or scripts standing in for real bearbot binaries (such as node -e fake pi-RPC scripts, #!/bin/sh sleep 30 standing in for bearbot-ui, or test-binary helper subprocesses simulating bearbot-vault).
3. In-memory net.Pipe() JSON-RPC stand-in peers combined with direct mutation of unexported runtime fields to bypass real daemon/child lifecycle.
4. Type-cast mutation of private runtime fields (e.g. mutating dispatcher.current or bridge internals) or injecting synthetic pi lifecycle events into extensionRunner.emit instead of running real turns.
5. In ui/web/test, simulating browser globals (fake CacheStorage, Proxy-forged Response.type, fake localStorage/window/document via node:vm).

Ignore legitimate real-component harnesses (testenv, daemon-env.ts, createInProcessGateway with real gateway modules, mock OpenAI SSE model servers, and ACP test workers exercising the real ACP stdio protocol).`;

const TAUTOLOGICAL_OR_PADDING_PROMPT = `You are reviewing a test file in the bearbot repository (Go or TypeScript) for low-value, broken, or tautological tests.

Report ONLY concrete, high-signal defects (return empty findings when clean):
1. Tautological tests that mutate internal state directly and immediately assert reading that same state back, or reimplement a production formula inline in the test body without invoking the production function.
2. Broken assertions or sabotaged test logic: impossible expressions (e.g. !errors.Is(err, err)), callbacks that override the exact behavior the test claims to verify (e.g. resetting backoff to 1ms inside a test claiming to verify a 60s cap), or assertions accepting unrelated status codes (e.g. 400 || 301 || 404) that mask whether the target handler ran.
3. Pure coverage-padding tests that only check hardcoded package constants, trivial 3-line getters/switches already exercised by integration tests, or SSR renderToStaticMarkup smoke checks that only assert echoed prop strings with zero behavior or security checks.

Do NOT flag concise table-driven tests that exercise meaningful validation, parsing, security, or error paths.`;

const FLAKY_TIMING_OR_STATE_PROMPT = `You are reviewing a test file in the bearbot repository (Go or TypeScript) for flakiness and state-isolation bugs.

Report ONLY concrete, high-signal defects (return empty findings when clean):
1. Fixed wall-clock sleeps (time.Sleep, setTimeout, wf.sleep) used to wait for async startup/readiness or used as negative assertions (asserting nothing happened during N ms) instead of deterministic synchronization (waitFor, channels, readiness signals).
2. Tight real-clock TTL margins (e.g. 150ms TTL paired with 200ms sleep) or unbounded busy-loop races that depend on OS scheduler timing.
3. Port-allocation TOCTOU races (Listen(":0") -> Close() -> reuse port number) or hardcoded fixed host ports that collide across parallel runs.
4. Unjoined background goroutines writing to connections/pipes, process-global syscall.Umask mutation, or shared mutable module/DB/global-locale state across tests without reset in beforeEach/t.Cleanup.

Ignore intentional backoff/retry timer tests when driven by deterministic signals or explicit short retry intervals with generous bounds.`;

const FRONTEND_TEST_SCOPE_PROMPT = `You are reviewing a file under ui/web/ (frontend tests or page components) in the bearbot repository.

Enforce these frontend testing rules (return empty findings when clean):
1. Under ui/web/test/, Vitest suites must focus on pure data parsers (parseSession, liveState), security rendering (XSS, MIME allowlists), and static consistency (i18n dictionaries, manifest/palette parity). Flag any fake CacheStorage, fake ServiceWorkerGlobalScope in node:vm, Proxy-forged Response.type, fake localStorage/window DOM stubs, or SSR smoke tests that only assert echoed prop strings.
2. Under ui/web/src/pages/, flag internal helper functions or state reducers exported solely for unit testing instead of keeping them unexported inside the page component.`;

const CONTRACT_SYNC_PROMPT = `You are reviewing a Git change summary in the bearbot repository to verify cross-component contract tests and registration checks stayed synchronized.

Check ONLY these concrete rules against the changed file list and diff excerpt (return empty findings when not applicable or properly covered):
1. If production changes modify environment variable cleanup (e.g. deleting BEARBOT_*_SOCKET), globalThis[Symbol.for(...)] bridges, pi.events protocols, or daemon/ui socket authentication (SO_PEERCRED, ingest.sock, ui-ctl.sock), check that a real cross-component integration test (without in-memory stand-ins) was added or updated.
2. If production changes add or remove an agent/workflow/subagent tool, CLI subcommand, or HTTP/Unix-socket route, check that the corresponding real-process registration assertion and active-route tests were updated, and that obsolete deleted-route placeholder tests were removed.
3. If production changes modify daemon/internal/testenv/{testenv.go,config.go} or extensions/bearbot-im/test/daemon-env.ts, verify both were updated consistently.`;

async function runFileJudge(
  ctx: RuleContext,
  operation: string,
  systemPrompt: string,
  filePath: string,
  source: string,
): Promise<FileFinding[]> {
  const model = await ctx.model();
  const { findings } = await generateStructured({
    createMessages: (retryFeedback) => [
      { role: "system" as const, content: systemPrompt },
      ...(retryFeedback ? [{ role: "user" as const, content: retryFeedback }] : []),
      {
        role: "user" as const,
        content: [
          formatOutputLanguageInstruction(ctx.outputLanguage),
          `File: ${filePath}\n\n${formatSourceWithLineNumbers(source)}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    ],
    logger: ctx.logger,
    metering: ctx.metering,
    model,
    operation,
    schema: fileResponseSchema,
    signal: ctx.signal,
  });
  return findings.filter((f) => f.confidence !== "low");
}

function isTargetTestFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  if (norm.startsWith("tools/alint-plugin/test/")) return false;
  return norm.endsWith("_test.go") || norm.endsWith(".test.ts") || norm.endsWith(".test.tsx");
}

function createTestFileSemanticRule(operation: string, prompt: string) {
  return defineRule({
    cacheKey: prompt,
    create: (ctx) => ({
      async onTargetFile(target) {
        const rel = relative(ctx.cwd, target.file.path).replace(/\\/g, "/");
        if (!isTargetTestFile(rel)) return;
        const file = await ctx.src.readFile(target.file);
        const findings = await runFileJudge(ctx, operation, prompt, rel, file.text);
        for (const f of findings) {
          ctx.report({
            evidence: { confidence: f.confidence, suggestion: f.suggestion },
            filePath: target.file.path,
            loc: { start: { line: Math.max(1, f.line), column: 0 } },
            message: f.message,
          });
        }
      },
    }),
  });
}

export const noHandrolledStandinsRule = createTestFileSemanticRule(
  "bearbot-no-handrolled-standins",
  HANDROLLED_STANDIN_PROMPT,
);

export const noTautologicalOrPaddingTestsRule = createTestFileSemanticRule(
  "bearbot-no-tautological-or-padding-tests",
  TAUTOLOGICAL_OR_PADDING_PROMPT,
);

export const noFlakyTimingOrSharedStateRule = createTestFileSemanticRule(
  "bearbot-no-flaky-timing-or-shared-state",
  FLAKY_TIMING_OR_STATE_PROMPT,
);

export const noFakeBrowserOrPageExportsRule = defineRule({
  cacheKey: FRONTEND_TEST_SCOPE_PROMPT,
  create: (ctx) => ({
    async onTargetFile(target) {
      const rel = relative(ctx.cwd, target.file.path).replace(/\\/g, "/");
      if (!rel.startsWith("ui/web/test/") && !rel.startsWith("ui/web/src/pages/")) return;
      const file = await ctx.src.readFile(target.file);
      const findings = await runFileJudge(ctx, "bearbot-frontend-test-scope", FRONTEND_TEST_SCOPE_PROMPT, rel, file.text);
      for (const f of findings) {
        ctx.report({
          evidence: { confidence: f.confidence, suggestion: f.suggestion },
          filePath: target.file.path,
          loc: { start: { line: Math.max(1, f.line), column: 0 } },
          message: f.message,
        });
      }
    },
  }),
});

const CONTRACT_SENSITIVE_PATTERN =
  /BEARBOT_[A-Z_]+_SOCKET|Symbol\.for\(|pi\.events|registerTool|HandleFunc|SO_PEERCRED|PeerCredListener|testenv|daemon-env/;

function gitOutput(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }).trim();
  } catch {
    return "";
  }
}

export const crossComponentContractSyncRule = defineRule({
  cache: false,
  create: (ctx) => ({
    async onTargetProject(target) {
      const baseRef = process.env.ALINT_DIFF_BASE?.trim() || "HEAD";
      const changedFilesRaw = gitOutput(target.root, ["diff", "--name-only", baseRef]);
      const untrackedRaw = gitOutput(target.root, ["ls-files", "--others", "--exclude-standard"]);
      const changedFiles = [...new Set([...changedFilesRaw.split(/\r?\n/), ...untrackedRaw.split(/\r?\n/)].filter(Boolean))];
      if (changedFiles.length === 0) return;

      const diffStat = gitOutput(target.root, ["diff", "--stat", baseRef]);
      const diffExcerpt = gitOutput(target.root, ["diff", "--unified=1", baseRef]).slice(0, 24_000);
      if (!CONTRACT_SENSITIVE_PATTERN.test(diffExcerpt) && !changedFiles.some((f) => CONTRACT_SENSITIVE_PATTERN.test(f))) {
        return;
      }

      const model = await ctx.model();
      const { findings } = await generateStructured({
        createMessages: (retryFeedback) => [
          { role: "system" as const, content: CONTRACT_SYNC_PROMPT },
          ...(retryFeedback ? [{ role: "user" as const, content: retryFeedback }] : []),
          {
            role: "user" as const,
            content: [
              formatOutputLanguageInstruction(ctx.outputLanguage),
              `Changed files (${changedFiles.length}):\n${changedFiles.join("\n")}`,
              `Diff stat:\n${diffStat}`,
              `Diff excerpt:\n${diffExcerpt}`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ],
        logger: ctx.logger,
        metering: ctx.metering,
        model,
        operation: "bearbot-cross-component-contract-sync",
        schema: projectResponseSchema,
        signal: ctx.signal,
      });

      for (const f of findings) {
        if (f.confidence === "low") continue;
        ctx.report({
          evidence: { confidence: f.confidence, suggestion: f.suggestion },
          filePath: `${target.root}/${f.filePath.replace(/^\//, "")}`,
          loc: { start: { line: Math.max(1, f.line), column: 0 } },
          message: f.message,
        });
      }
    },
  }),
});
