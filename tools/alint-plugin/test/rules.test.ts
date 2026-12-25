import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { executeCli } from "@alint-js/cli";
import { afterEach, describe, expect, test } from "vitest";

const REPO = resolve(import.meta.dirname, "../../..");
const PLUGIN_ENTRY = resolve(import.meta.dirname, "../index.ts");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runAlint(cwd: string, argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await executeCli(["node", "alint", ...argv], {
    cwd,
    stdout: { write: (chunk) => { stdout += chunk; return true; } },
    stderr: { write: (chunk) => { stderr += chunk; return true; } },
  });
  return { code, stdout, stderr };
}

function makeFixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-alint-fixture-"));
  tempDirs.push(dir);
  symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
  writeFileSync(
    join(dir, "alint.config.ts"),
    [
      `import { defineConfig } from "@alint-js/cli";`,
      `import languagesPlugin from "@alint-js/languages";`,
      `import { bearbotStaticPlugin } from ${JSON.stringify(PLUGIN_ENTRY)};`,
      `export default defineConfig([`,
      `  { plugins: { languages: languagesPlugin, "bearbot-static": bearbotStaticPlugin } },`,
      `  { rules: { "bearbot-static/no-test-only-ts-exports": "error", "bearbot-static/daemon-env-parity": "error", "bearbot-static/valid-docker-metadata-tags": "error" } },`,
      `  { files: ["**/*_test.go", "**/*.test.ts", "**/*.test.tsx"], rules: { "bearbot-static/no-forbidden-test-patterns": "error" } },`,
      `]);`,
    ].join("\n"),
    "utf8",
  );
  return dir;
}

test("rules with no matching Go or TypeScript calls finish without a model", async () => {
  const result = await runAlint(REPO, [
    "--no-cache", "--no-stats", "--format", "json", "--rule", "bearbot/valid-timer-range,bearbot/no-silent-truncation",
    "extensions/shared/record-store.ts", "ui/internal/telemetry/live.go",
  ]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    execution: { planned: 2, completed: 2, failed: 0 }, diagnostics: [], usage: { records: [], totalTokens: 0 },
  });
});

test("an unchanged timer target reuses results until a referenced validator changes", () => {
  const cwd = mkdtempSync(join(tmpdir(), "bb-alint-cache-"));
  tempDirs.push(cwd);
  const target = "extensions/shared/record-store.ts";
  const validator = "extensions/shared/runtime-utils.ts";
  for (const path of [target, validator, "extensions/bearbot-workflow/src/ask.ts", "extensions/bearbot-subagent/src/definitions.ts"]) {
    mkdirSync(resolve(cwd, path, ".."), { recursive: true });
    copyFileSync(join(REPO, path), join(cwd, path));
  }
  const lint = (...flags: string[]) => JSON.parse(execFileSync(join(REPO, "node_modules/.bin/alint"), [
    "-c", join(REPO, "alint.config.ts"), ...flags, "--no-stats", "--format", "json", "--rule", "bearbot/valid-timer-range", target,
  ], { cwd, encoding: "utf8" }));
  expect(lint()).toMatchObject({ execution: { completed: 1 }, usage: { totalTokens: 0 } });
  expect(lint("--cache-only").execution).toMatchObject({ planned: 1, cached: 1 });
  const source = readFileSync(join(cwd, validator), "utf8");
  writeFileSync(join(cwd, validator), `\n${source}`);
  expect(lint("--cache-only").execution).toMatchObject({ cached: 0, skipped: 1 });
}, 30_000);

test.each([
  ["js/no-test-only-production-wrapper", [
    "ui/web/src/i18n/messages.ts", "ui/web/src/api/client.ts", "extensions/bearbot-subagent/src/runner.ts",
    "extensions/bearbot-subagent/index.ts", "extensions/bearbot-workflow/index.ts",
  ]],
  ["js/no-redundant-catch", ["gateway/src/ctl-server.ts", "extensions/bearbot-workflow/src/engine.ts"]],
] as const)("%s skips files without a local wrapper or a rethrow", async (rule, paths) => {
  const result = await runAlint(REPO, ["--no-cache", "--no-stats", "--format", "json", "--rule", rule, ...paths]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    execution: { planned: paths.length, completed: paths.length, failed: 0 }, diagnostics: [], usage: { records: [], totalTokens: 0 },
  });
});

describe("bearbot-static alint rules", () => {
  test("passes cleanly against the real repository with zero errors", async () => {
    const res = await runAlint(REPO, ["--no-cache", "--format", "json", "--rule", "bearbot-static/*", "."]);
    expect(res.code, res.stdout + res.stderr).toBe(0);
  }, 30_000);

  test("rejects forbidden stand-in patterns, synthetic events, and fake browser stubs while allowing session_shutdown", async () => {
    const dir = makeFixtureRepo();
    mkdirSync(join(dir, "extensions/bearbot-im/test"), { recursive: true });
    mkdirSync(join(dir, "ui/web/test"), { recursive: true });

    writeFileSync(
      join(dir, "extensions/bearbot-im/test/bad.test.ts"),
      [
        `// vi.fn() inside a comment must be ignored`,
        `await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });`,
        `const spy = vi.fn();`,
        `await session.extensionRunner.emit({ type: "agent_start" } as never);`,
        `(bridge.dispatcher as unknown as { current: unknown }).current = null;`,
        `const gw = startFakeGateway();`,
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "ui/web/test/fake.test.ts"),
      `const cleanup = withMockWindow();\n`,
      "utf8",
    );

    const res = await runAlint(dir, ["--format", "json", "--rule", "bearbot-static/no-forbidden-test-patterns", "."]);
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stdout) as { diagnostics: Array<{ message: string; loc?: { start?: { line?: number } } }> };
    const messages = parsed.diagnostics.map((d) => `${d.loc?.start?.line}:${d.message}`);
    expect(messages.some((m) => m.startsWith("3:[vitest-mock]"))).toBe(true);
    expect(messages.some((m) => m.startsWith("4:[synthetic-extension-runner-emit]"))).toBe(true);
    expect(messages.some((m) => m.startsWith("4:[extension-runner-emit-cast]"))).toBe(true);
    expect(messages.some((m) => m.startsWith("5:[dispatcher-current-mutation]"))).toBe(true);
    expect(messages.some((m) => m.startsWith("6:[named-standin-server]"))).toBe(true);
    expect(messages.some((m) => m.startsWith("1:[fake-browser-stub]"))).toBe(true);
    expect(messages.some((m) => m.startsWith("1:[vitest-mock]") || m.startsWith("2:"))).toBe(false);

    const sarif = await runAlint(dir, ["--format", "sarif", "--rule", "bearbot-static/no-forbidden-test-patterns", "."]);
    expect(sarif.code, sarif.stderr).toBe(1);
    const report = JSON.parse(sarif.stdout);
    expect(report.version).toBe("2.1.0");
    expect(report.runs[0].results).toContainEqual(expect.objectContaining({
      ruleId: "bearbot-static/no-forbidden-test-patterns", level: "error",
      locations: [{ physicalLocation: {
        artifactLocation: { uri: "extensions/bearbot-im/test/bad.test.ts" }, region: { startLine: 3 },
      } }],
    }));
  }, 30_000);

  test("rejects zero-prod-caller exports and strict single-file test-only exports while allowing constants and cross-file prod exports", async () => {
    const dir = makeFixtureRepo();
    mkdirSync(join(dir, "extensions/bearbot-subagent/src"), { recursive: true });
    mkdirSync(join(dir, "extensions/bearbot-subagent/test"), { recursive: true });
    mkdirSync(join(dir, "ui/web/src/pages"), { recursive: true });
    mkdirSync(join(dir, "ui/web/test"), { recursive: true });

    writeFileSync(
      join(dir, "extensions/bearbot-subagent/src/resume.ts"),
      [
        `export const MAX_LIMIT = 10;`,
        `export function prodShared(): number { return MAX_LIMIT; }`,
        `export function onlyForTests(): boolean { return true; }`,
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "extensions/bearbot-subagent/src/consumer.ts"),
      `import { prodShared } from "./resume.ts";\nexport function run() { return prodShared(); }\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "extensions/bearbot-subagent/test/resume.test.ts"),
      `import { MAX_LIMIT, onlyForTests, prodShared } from "../src/resume.ts";\nvoid [MAX_LIMIT, onlyForTests, prodShared];\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "ui/web/src/pages/DemoPage.tsx"),
      [
        `export function internalHelper(x: number): number { return x + 1; }`,
        `export default function DemoPage() { return internalHelper(1); }`,
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "ui/web/test/demo.test.ts"),
      `import { internalHelper } from "../src/pages/DemoPage.tsx";\nvoid internalHelper;\n`,
      "utf8",
    );

    const res = await runAlint(dir, ["--format", "json", "--rule", "bearbot-static/no-test-only-ts-exports", "."]);
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stdout) as { diagnostics: Array<{ message: string }> };
    const msgs = parsed.diagnostics.map((d) => d.message);
    expect(msgs.some((m) => m.includes("onlyForTests"))).toBe(true);
    expect(msgs.some((m) => m.includes("internalHelper"))).toBe(true);
    expect(msgs.some((m) => m.includes("MAX_LIMIT") || m.includes("prodShared"))).toBe(false);
  }, 30_000);

  test("detects daemon-env.ts vs daemon/internal/testenv divergence", async () => {
    const dir = makeFixtureRepo();
    mkdirSync(join(dir, "daemon/internal/testenv"), { recursive: true });
    mkdirSync(join(dir, "extensions/bearbot-im/test"), { recursive: true });

    writeFileSync(
      join(dir, "daemon/internal/testenv/testenv.go"),
      [
        `package testenv`,
        `var symlinks = [][2]string{`,
        `  {"/opt/bearbot/gateway", "@gateway"},`,
        `}`,
        `func x() { for _, d := range []string{"/bearbot/profile", "/bearbot/workspace"} { _ = d } }`,
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "daemon/internal/testenv/config.go"),
      [
        `package testenv`,
        `var configTemplate = template.Must(template.New("t").Parse(\`[daemon]`,
        `log_level = "debug"`,
        `[gateway.env]`,
        `\n\`))`,
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "extensions/bearbot-im/test/daemon-env.ts"),
      [
        `const SYMLINKS: [string, string][] = [`,
        `  ["/opt/bearbot/gateway", "@gateway"],`,
        `];`,
        `function config() {`,
        `  return \`[daemon]`,
        `log_level = "debug"`,
        `\`;`,
        `}`,
        `for (const dir of ["/bearbot/profile", "/bearbot/workspace"]) {}`,
      ].join("\n"),
      "utf8",
    );

    const res = await runAlint(dir, ["--format", "json", "--rule", "bearbot-static/daemon-env-parity", "."]);
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stdout) as { diagnostics: Array<{ message: string }> };
    expect(parsed.diagnostics.some((d) => d.message.includes("[gateway.env]"))).toBe(true);
  }, 30_000);

  test("rejects broken docker/metadata-action tag patterns while allowing valid regexes without commas", async () => {
    const dir = makeFixtureRepo();
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });

    writeFileSync(
      join(dir, ".github/workflows/ci.yml"),
      [
        `name: ci`,
        `jobs:`,
        `  docker:`,
        `    uses: docker/github-builder/.github/workflows/build.yml@v1`,
        `    with:`,
        `      meta-tags: |`,
        `        type=semver,pattern={{version}}`,
        `        type=match,"pattern=/^v(?:0|[1-9][0-9]{0,14})()$/",group=1,prefix=latest`,
        `        type=match,pattern=/^v(?:0|[1-9][0-9]{0,14})()$/,group=1,prefix=broken`,
        `        type=match,pattern=/^v(?![0-9]{16})(?:0|[1-9][0-9]*)()$/,group=2,prefix=bad-group`,
        `        type=match,pattern=/^v(?![0-9]{16})(?:0|[1-9][0-9]*)()$/,group=1,prefix=latest`,
        `  direct:`,
        `    runs-on: ubuntu-latest`,
        `    steps:`,
        `      - uses: docker/metadata-action@v5`,
        `        with:`,
        `          tags: |`,
        `            type=raw,value=edge,enable=\${{ github.ref == 'refs/heads/main' }}`,
        `            type=match,pattern=/^v([0-9]+$/,group=1`,
      ].join("\n"),
      "utf8",
    );

    const res = await runAlint(dir, ["--format", "json", "--rule", "bearbot-static/valid-docker-metadata-tags", "."]);
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stdout) as { diagnostics: Array<{ message: string; loc?: { start?: { line?: number } } }> };
    const byLine = new Map(parsed.diagnostics.map((d) => [d.loc?.start?.line, d.message]));
    expect(byLine.get(8)).toContain("剥离 CSV 引号");
    expect(byLine.get(9)).toContain("正则表达式无效");
    expect(byLine.get(10)).toContain("group=2");
    expect(byLine.get(19)).toContain("正则表达式无效");
    expect(byLine.has(7)).toBe(false);
    expect(byLine.has(11)).toBe(false);
    expect(byLine.has(18)).toBe(false);
  }, 30_000);
});
