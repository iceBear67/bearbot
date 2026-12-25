import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getAppScheme } from "../src/theme/theme";

const PUBLIC_DIR = path.resolve(import.meta.dirname, "../public");
const THEME_INIT_SOURCE = fs.readFileSync(path.join(PUBLIC_DIR, "theme-init.js"), "utf8");
const MANIFEST_SOURCE = fs.readFileSync(path.join(PUBLIC_DIR, "manifest.webmanifest"), "utf8");

function hexFromArgb(argb: number): string {
  return "#" + (argb & 0xffffff).toString(16).padStart(6, "0");
}

describe("PWA manifest language neutrality", () => {
  it("does not hard-code Chinese name, description or lang", () => {
    expect(MANIFEST_SOURCE).not.toMatch(/[\u4e00-\u9fff]/);
    const manifest = JSON.parse(MANIFEST_SOURCE) as Record<string, unknown>;
    expect(manifest.lang).toBeUndefined();
    expect(manifest.name).toBe("bearbot");
  });
});

describe("public/theme-init.js surface hex parity", () => {
  it("matches exact getAppScheme light/dark surface hex values", () => {
    const match = THEME_INIT_SOURCE.match(/dark\s*\?\s*"(#[0-9a-f]{6})"\s*:\s*"(#[0-9a-f]{6})"/i);
    expect(match).not.toBeNull();
    expect(match?.[1].toLowerCase()).toBe(hexFromArgb(getAppScheme("dark").surface));
    expect(match?.[2].toLowerCase()).toBe(hexFromArgb(getAppScheme("light").surface));
  });
});
