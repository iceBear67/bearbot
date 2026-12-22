import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");

describe("main-loop compatibility contract", () => {
  test("wakes the parent session through bearbot.prompt, never through pi.sendMessage triggerTurn", () => {
    expect(source).not.toMatch(/\.sendMessage\s*\(/);
    expect(source).toContain('bearbot.prompt({ role: "member", origin, text })');
  });

  test("does not rely on the old subagent-bridge event names", () => {
    expect(source).not.toContain("subagent:async-complete");
    expect(source).not.toContain("subagent-notify");
  });
});
