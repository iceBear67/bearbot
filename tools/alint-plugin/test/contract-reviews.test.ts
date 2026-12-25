import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveConfigForFile } from "@alint-js/core";
import { beforeEach, describe, expect, test } from "vitest";
import config from "../../../alint.config.ts";
import { collectContractReviews } from "../contract-reviews.ts";
import { isTestFilePath } from "../test-paths.ts";

const repo = resolve(import.meta.dirname, "../../..");
const workflow = "extensions/bearbot-workflow/index.ts";
const registration = "extensions/bearbot-workflow/test/pi-rpc.test.ts";
const bridge = "extensions/bearbot-im/src/bridge.ts";
const integration = "extensions/bearbot-workflow/test/sandbox-and-engine.test.ts";

test("alint and the file rules agree on real test infrastructure and exclude plugin tests", () => {
  for (const path of [
    "extensions/shared/test-helpers.ts", "extensions/shared/test-setup.ts",
    "extensions/bearbot-subagent/test/mock-acp-agent.mjs", "extensions/bearbot-workflow/test/test-acp-worker.mjs",
    "gateway/test/helpers.ts", "extensions/bearbot-im/test/daemon-env.ts", "extensions/bearbot-recovery/test/pi-rpc.ts",
    "daemon/internal/testenv/config.go", "daemon/internal/testenv/terminal.go", "daemon/e2e/ui_test.go", "ui/web/test/ws.test.ts",
  ]) {
    const { ignored, config: { rules } } = resolveConfigForFile(join(repo, path), config, { cwd: repo });
    expect(ignored, path).toBe(false);
    expect(isTestFilePath(path), path).toBe(true);
    expect(Object.keys(rules), path).toEqual(expect.arrayContaining([
      "bearbot-static/no-forbidden-test-patterns", "bearbot/no-handrolled-standins",
      "bearbot/no-tautological-or-padding-tests", "bearbot/no-flaky-timing-or-shared-state", "bearbot/test-observable-outcome",
    ]));
    expect(rules["js/no-test-only-production-wrapper"], path).toBeUndefined();
  }
  const pluginTest = "tools/alint-plugin/test/rules.test.ts";
  expect(resolveConfigForFile(join(repo, pluginTest), config, { cwd: repo }).ignored).toBe(true);
  expect(isTestFilePath(pluginTest)).toBe(false);
  expect(isTestFilePath("extensions/shared/runtime-utils.ts")).toBe(false);
});

describe("cross-component review input from Git", () => {
  let root: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bearbot-contract-"));
    const keys = ["ALINT_DIFF_BASE", "ALINT_FULL"];
    const original = keys.map((key) => [key, process.env[key]] as const);
    for (const key of keys) delete process.env[key];
    git("clone", "--quiet", "--shared", repo, ".");
    return () => {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    };
  });

  test("reads late changes and untracked test assertions without mixing unrelated contracts", () => {
    git("rm", "--cached", "--quiet", workflow, registration, bridge, integration, "gateway/test/helpers.ts");
    process.env.ALINT_DIFF_BASE = git("write-tree");
    git("rm", "--quiet", "DESIGN.md", "gateway/drizzle/meta/0000_snapshot.json");
    const reviews = collectContractReviews(root);
    const tools = reviews.find((r) => r.topic === "tool registration" && r.paths.includes(workflow))!;
    expect(tools.production).toContain('name: "workflow_resume"');
    expect(tools.tests).toContain("expect(result.active).toContain(tool)");
    expect(tools.paths).toContain(registration);
    expect(tools.paths).not.toContain(bridge);
    const env = reviews.find((r) => r.paths.includes(bridge) && r.paths.includes(integration) && r.production.includes("Symbol.for"))!;
    expect(env.production).toContain("delete process.env.BEARBOT_UI_INGEST_SOCKET");
    expect(env.tests).toContain("expect(process.env.BEARBOT_UI_INGEST_SOCKET).toBeUndefined()");
    for (const review of reviews) {
      expect(review.paths).not.toContain("DESIGN.md");
      expect(review.paths).not.toContain("gateway/drizzle/meta/0000_snapshot.json");
      expect(review.paths).not.toContain("gateway/test/helpers.ts");
    }
  });

  test("preserves a staged removal and the untracked working copy at the same path", () => {
    git("rm", "--cached", "--quiet", workflow);
    const tools = collectContractReviews(root).find((r) => r.topic === "tool registration")!;
    expect(tools.production).toMatch(/^-\s*name: "workflow_resume"/m);
    expect(tools.production).toMatch(/^\+\s*name: "workflow_resume"/m);
  });

  test("reads staged patches and excludes TypeScript under documentation and generated directories", () => {
    git("mv", "-f", "extensions/bearbot-subagent/index.ts", workflow);
    git("mv", bridge, "docs/bridge.ts");
    git("mv", "sdk/index.ts", "gateway/drizzle/index.ts");
    const reviews = collectContractReviews(root);
    const tools = reviews.find((r) => r.topic === "tool registration" && r.paths.includes(workflow))!;
    expect(tools.production).toMatch(/^-\s*name: "workflow_resume"/m);
    expect(tools.production).toMatch(/^\+\s*name: "subagent_resume"/m);
    const paths = reviews.flatMap((r) => r.paths);
    expect(paths).toContain(bridge);
    expect(paths).toContain("sdk/index.ts");
    expect(paths).not.toContain("docs/bridge.ts");
    expect(paths).not.toContain("gateway/drizzle/index.ts");
  });

  test("uses the supplied commit for moves, unstaged deletions and deleted tests even without a local HEAD", () => {
    process.env.ALINT_DIFF_BASE = git("rev-parse", "HEAD");
    const renamed = "extensions/bearbot-workflow/entry point.ts";
    git("mv", workflow, renamed);
    git("rm", "--quiet", registration);
    rmSync(join(root, bridge));
    git("symbolic-ref", "HEAD", "refs/heads/unborn");
    const reviews = collectContractReviews(root);
    const tools = reviews.find((r) => r.topic === "tool registration")!;
    expect(tools.paths).toEqual(expect.arrayContaining([workflow, renamed, registration]));
    expect(tools.production).toMatch(/^-\s*pi\.registerTool\(/m);
    expect(tools.production).toMatch(/^\+\s*pi\.registerTool\(/m);
    expect(tools.tests).toMatch(/^-\s*expect\(result\.tools\)/m);
    expect(reviews.some((r) => r.production.includes("-    delete process.env.BEARBOT_AGENT_SOCKET"))).toBe(true);
  });

  test("does not trigger on tests or documentation alone, and checks test environment parity independently", () => {
    git("rm", "--quiet", registration, "README.md");
    expect(collectContractReviews(root)).toEqual([]);
    git("rm", "--quiet", "daemon/internal/testenv/config.go");
    const [parity] = collectContractReviews(root);
    expect(parity!.tests).toMatch(/^-[^\n]*\[daemon\]/m);
    expect(parity!.tests).toContain("File: extensions/bearbot-im/test/daemon-env.ts");
    expect(parity!.paths).not.toContain(registration);
  });

  test("explicit full reviews inspect current source and tests with a clean checkout", () => {
    expect(collectContractReviews(root)).toEqual([]);
    process.env.ALINT_FULL = "1";
    const reviews = collectContractReviews(root);
    expect(reviews.some((r) => r.full && r.paths.includes(workflow) && r.tests.includes("expect(result.active)"))).toBe(true);
    expect(reviews.some((r) => r.production.includes("/ctl/v1/") && r.tests.includes("/ctl/v1/"))).toBe(true);
    expect(reviews.some((r) => r.production.includes("admin.createToken") && r.tests.includes('request("admin.createToken"'))).toBe(true);
  });

  test("reports a missing Git base instead of treating the checkout as clean", () => {
    process.env.ALINT_DIFF_BASE = "refs/heads/unborn";
    expect(() => collectContractReviews(root)).toThrow(/refs\/heads\/unborn/);
  });
});
