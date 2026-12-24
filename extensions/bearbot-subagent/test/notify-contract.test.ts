import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

describe("main-loop compatibility contract", () => {
  test("wakes the parent session through bearbot.prompt with inherited role, never through pi.sendMessage triggerTurn", () => {
    expect(source).not.toMatch(/\.sendMessage\s*\(/);
    expect(source).toContain("bearbot.prompt({ role: entry.role, origin: entry.origin, text })");
    expect(source).not.toMatch(/bearbot\.prompt\(\{\s*role:\s*"member"/);
  });

  test("does not rely on the old subagent-bridge event names", () => {
    expect(source).not.toContain("subagent:async-complete");
    expect(source).not.toContain("subagent-notify");
  });

  test("does not hardcode a personal notification target", () => {
    expect(source).not.toMatch(/telegram:\d/);
    expect(source).not.toContain("FALLBACK_ORIGIN");
    expect(source).toContain("resolveNotificationOrigin");
    expect(source).toContain("NOTIFY_ORIGIN_ENV");
  });
});
