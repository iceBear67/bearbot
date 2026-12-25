import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOCALE,
  MESSAGES,
  detectBrowserLocale,
  parseStoredLocale,
  setCurrentLocale,
  translate,
} from "../src/i18n";
import type { MessageKey } from "../src/i18n";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");
const WEB_DIR = path.resolve(import.meta.dirname, "..");

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "i18n") continue;
      out.push(...collectSourceFiles(full));
    } else if (/\.[jt]sx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("locale detection", () => {
  beforeEach(() => {
    setCurrentLocale(DEFAULT_LOCALE);
  });

  afterEach(() => {
    setCurrentLocale(DEFAULT_LOCALE);
  });

  it("detects Chinese browser languages as zh-CN and other languages as en-US", () => {
    expect(detectBrowserLocale(["zh-CN"])).toBe("zh-CN");
    expect(detectBrowserLocale(["zh-TW", "en-US"])).toBe("zh-CN");
    expect(detectBrowserLocale(["zh-Hans-SG"])).toBe("zh-CN");
    expect(detectBrowserLocale(["en-US"])).toBe("en-US");
    expect(detectBrowserLocale(["fr-FR", "zh-CN"])).toBe("en-US");
    expect(detectBrowserLocale([])).toBe(DEFAULT_LOCALE);
  });

  it("parses only supported stored locales", () => {
    expect(parseStoredLocale("zh-CN")).toBe("zh-CN");
    expect(parseStoredLocale("en-US")).toBe("en-US");
    expect(parseStoredLocale("en")).toBeNull();
    expect(parseStoredLocale(null)).toBeNull();
    expect(parseStoredLocale("")).toBeNull();
  });
});

describe("dictionary coverage", () => {
  it("keeps zh-CN and en-US key sets identical and non-empty", () => {
    const zhKeys = Object.keys(MESSAGES["zh-CN"]).sort();
    const enKeys = Object.keys(MESSAGES["en-US"]).sort();
    expect(enKeys).toEqual(zhKeys);
    for (const key of zhKeys as MessageKey[]) {
      expect(MESSAGES["zh-CN"][key].trim().length, `zh-CN:${key}`).toBeGreaterThan(0);
      expect(MESSAGES["en-US"][key].trim().length, `en-US:${key}`).toBeGreaterThan(0);
    }
  });

  it("uses the same placeholder names in both locales", () => {
    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(MESSAGES["zh-CN"]) as MessageKey[]) {
      expect(placeholders(MESSAGES["en-US"][key]), `placeholders:${key}`).toEqual(
        placeholders(MESSAGES["zh-CN"][key]),
      );
    }
  });

  it("covers every message key referenced by source files", () => {
    const files = collectSourceFiles(SRC_DIR);
    const refs = new Set<string>();
    const pattern = /\b(?:t|tCurrent)\(\s*"([a-zA-Z][\w.]*)"/g;
    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      for (const match of content.matchAll(pattern)) {
        refs.add(match[1]);
      }
    }
    expect(refs.size).toBeGreaterThan(50);
    const missing: string[] = [];
    for (const key of refs) {
      if (!(key in MESSAGES["zh-CN"]) || !(key in MESSAGES["en-US"])) missing.push(key);
    }
    expect(missing).toEqual([]);
  });

  it("has English translations that do not leak Chinese text", () => {
    const leaked: string[] = [];
    for (const [key, value] of Object.entries(MESSAGES["en-US"])) {
      if (/[\u4e00-\u9fff]/.test(value)) leaked.push(key);
    }
    expect(leaked).toEqual([]);
  });

  it("keeps English multi-request TPS tooltip spacing readable", () => {
    const prefix = translate("en-US", "assistant.tpsPrefixMulti", { count: 2 });
    const line = translate("en-US", "assistant.tpsDecode", {
      prefix,
      avg: translate("en-US", "assistant.tpsAvg"),
      tps: "12",
      tokens: "100",
      decodeMs: "2s",
      overall: "20",
      suffix: "",
    });
    expect(prefix).toBe("2 requests ");
    expect(line).toContain("2 requests avg decode speed");
  });
});

describe("CSP-safe index.html", () => {
  const INDEX_HTML = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8");

  it("loads locale initialization as an external same-origin script (no CSP-blocked inline script)", () => {
    expect(INDEX_HTML).toContain('<script src="/ui/locale-init.js"></script>');
    expect(INDEX_HTML).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  });
});
