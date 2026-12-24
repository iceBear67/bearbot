import { describe, expect, test } from "vitest";
import {
  ATTACHED_FILES_ENV,
  formatAttachedFilesBlock,
  normalizeAttachedFiles,
} from "../src/attached-files.ts";

describe("subagent attachedFiles", () => {
  test("normalizes string arrays and rejects invalid items", () => {
    expect(ATTACHED_FILES_ENV).toBe("BEARBOT_SUBAGENT_ATTACHED_FILES");
    expect(normalizeAttachedFiles(undefined)).toEqual([]);
    expect(normalizeAttachedFiles(null)).toEqual([]);
    expect(normalizeAttachedFiles([" src/a.ts ", "docs/b.md"])).toEqual(["src/a.ts", "docs/b.md"]);
    expect(normalizeAttachedFiles("src/a.ts")).toBeNull();
    expect(normalizeAttachedFiles([123])).toBeNull();
    expect(normalizeAttachedFiles([""])).toBeNull();
    expect(normalizeAttachedFiles(["  "])).toBeNull();
    expect(normalizeAttachedFiles(["a\nb"])).toBeNull();
    expect(normalizeAttachedFiles(["a\0b"])).toBeNull();
  });

  test("formats a prompt block only when files are present", () => {
    expect(formatAttachedFilesBlock([])).toEqual([]);
    const block = formatAttachedFilesBlock(["src/a.ts", "docs/b.md"]);
    expect(block).toContain("<attached-files>");
    expect(block).toContain("- src/a.ts");
    expect(block).toContain("- docs/b.md");
    expect(block.at(-1)).toContain("请优先阅读");
  });
});
