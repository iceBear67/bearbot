import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { defineRule, type RuleContext } from "@alint-js/plugin";
import { parseSync } from "oxc-parser";
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Node } from "yaml";
import { isTestFilePath } from "./test-paths.ts";

interface ForbiddenPattern {
  readonly id: string;
  readonly regex: RegExp;
  readonly message: string;
  readonly pathFilter?: RegExp;
}

const FORBIDDEN_TEST_PATTERNS: readonly ForbiddenPattern[] = [
  {
    id: "vitest-mock",
    regex: /\bvi\.(fn|spyOn|mock|stubGlobal)\s*\(/,
    message: "禁止在测试中使用 vi.fn / vi.spyOn / vi.mock / vi.stubGlobal，必须使用真实组件（AGENTS.md）",
  },
  {
    id: "synthetic-extension-runner-emit",
    regex: /\.extensionRunner\.emit\s*\((?!\s*\{\s*type:\s*["']session_(?:start|shutdown)["'])/,
    message: "禁止通过 extensionRunner.emit 注入非 session_start/session_shutdown 的合成事件，必须通过真实 pi 生命周期触发（AGENTS.md）",
  },
  {
    id: "extension-runner-emit-cast",
    regex: /\.extensionRunner\.emit\s*\([^)\n]*\bas\s+(?:never|any)\b/,
    message: "禁止使用类型强制转换向 extensionRunner.emit 注入伪造事件载荷（AGENTS.md）",
  },
  {
    id: "dispatcher-current-mutation",
    regex: /\bdispatcher\s+as\s+(?:unknown\s+as|any)[^;\n]*\bcurrent\b/,
    message: "禁止通过类型强制转换篡改 dispatcher.current 私有字段，必须通过真实回合派发触发（AGENTS.md）",
  },
  {
    id: "named-standin-server",
    regex: /\b(?:startFakeGateway|startFakeAgent|startGatewayStub|startUnixTestServer|startScriptedRecoveryProcess)\b/,
    message: "禁止自建假内部套接字服务器或脚本化假进程替身，必须连接真实 bearbotd / gateway / pi（AGENTS.md）",
  },
  {
    id: "fake-browser-stub",
    regex: /\b(?:withMockWindow|createMemoryCacheStorage|asBasicResponse)\b/,
    message: "禁止在前端 Vitest 中伪造浏览器全局对象、CacheStorage 或 Response.type（AGENTS.md）",
    pathFilter: /(?:^|\/)ui\/web\/test\//,
  },
];

export function scanForbiddenTestPatterns(relPath: string, text: string): Array<{ line: number; id: string; message: string }> {
  const norm = relPath.replace(/\\/g, "/");
  if (!isTestFilePath(norm)) return [];
  const findings: Array<{ line: number; id: string; message: string }> = [];
  const lines = text.split(/\r?\n/);
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

    for (const rule of FORBIDDEN_TEST_PATTERNS) {
      if (rule.pathFilter && !rule.pathFilter.test(norm)) continue;
      if (rule.regex.test(rawLine)) {
        findings.push({ line: i + 1, id: rule.id, message: `[${rule.id}] ${rule.message}` });
      }
    }
  }
  return findings;
}

export const noForbiddenTestPatternsRule = defineRule({
  cache: false,
  create: (ctx) => ({
    async onTargetFile(target) {
      const rel = relative(ctx.cwd, target.file.path).replace(/\\/g, "/");
      const file = await ctx.src.readFile(target.file);
      for (const finding of scanForbiddenTestPatterns(rel, file.text)) {
        ctx.report({
          filePath: target.file.path,
          loc: { start: { line: finding.line, column: 0 } },
          message: finding.message,
        });
      }
    },
  }),
});

const WALK_SKIP_DIRS = new Set(["node_modules", "dist", "out", ".git", "coverage", ".next"]);

function walkTsFiles(rootDir: string, out: string[] = []): string[] {
  if (!existsSync(rootDir)) return out;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (WALK_SKIP_DIRS.has(entry.name)) continue;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && /\.(?:tsx?|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function isStrictNoTestOnlyExportFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  if (isTestFilePath(norm)) return false;
  if (/^ui\/web\/src\/pages\/.+\.tsx$/.test(norm)) return true;
  if (/^extensions\/bearbot-(?:task-monitor|telemetry|recovery)\/index\.ts$/.test(norm)) return true;
  if (/^extensions\/bearbot-im\/src\/(?:compaction|pipeline|tools)\.ts$/.test(norm)) return true;
  if (/^extensions\/bearbot-subagent\/src\/(?:acp|definitions)\.ts$/.test(norm)) return true;
  if (/^extensions\/bearbot-workflow\/src\/engine\.ts$/.test(norm)) return true;
  if (norm === "gateway/src/profiles.ts") return true;
  return false;
}

function isAnyProdModule(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  if (isTestFilePath(norm)) return false;
  if (norm.startsWith("sdk/") || norm.startsWith("extensions/shared/")) return false;
  if (norm.startsWith("gateway/src/db/")) return false;
  return (
    norm.startsWith("extensions/") ||
    norm.startsWith("gateway/src/") ||
    norm.startsWith("ui/web/src/")
  );
}

function resolveRelativeImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (/\.(?:tsx?|mjs)$/.test(candidate) && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function lineAtOffset(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function countIdentifierOccurrences(text: string, identifier: string): number {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = text.match(new RegExp(`\\b${escaped}\\b`, "g"));
  return matches ? matches.length : 0;
}

interface ImportUsage {
  readonly prodImporters: Set<string>;
  readonly testImporters: Set<string>;
}

function recordUsage(
  usageByTarget: Map<string, Map<string, ImportUsage>>,
  targetFile: string,
  symbol: string,
  importer: string,
  isTest: boolean,
): void {
  let bySymbol = usageByTarget.get(targetFile);
  if (!bySymbol) {
    bySymbol = new Map();
    usageByTarget.set(targetFile, bySymbol);
  }
  let entry = bySymbol.get(symbol);
  if (!entry) {
    entry = { prodImporters: new Set(), testImporters: new Set() };
    bySymbol.set(symbol, entry);
  }
  if (isTest) entry.testImporters.add(importer);
  else entry.prodImporters.add(importer);
}

export interface TestOnlyExportViolation {
  readonly filePath: string;
  readonly line: number;
  readonly symbol: string;
  readonly reason: "zero-prod-callers" | "single-file-test-only";
  readonly testFiles: readonly string[];
}

const exportAnalyses = new WeakMap<RuleContext["src"], {
  violations: TestOnlyExportViolation[];
  wrapperCandidates: Map<string, Set<string>>;
}>();

export function analyzeTsExports(ctx: RuleContext) {
  const cached = exportAnalyses.get(ctx.src);
  if (cached) return cached;
  const repoRoot = ctx.cwd;
  const roots = [
    join(repoRoot, "packages"),
    join(repoRoot, "extensions"),
    join(repoRoot, "gateway"),
    join(repoRoot, "sdk"),
    join(repoRoot, "ui", "web", "src"),
    join(repoRoot, "ui", "web", "test"),
  ];
  const allFiles = roots.flatMap((dir) => walkTsFiles(dir));
  const exportedByFile = new Map<string, { rel: string; text: string; symbols: Map<string, number> }>();
  const usageByTarget = new Map<string, Map<string, ImportUsage>>();
  const wrapperCandidates = new Map<string, Set<string>>();

  for (const filePath of allFiles) {
    const rel = relative(repoRoot, filePath).replace(/\\/g, "/");
    const text = readFileSync(filePath, "utf8");
    const parsed = parseSync(filePath, text);
    const isTest = isTestFilePath(rel);

    if (isTest) {
      for (const { moduleRequest } of parsed.module.dynamicImports) {
        const literal = text.slice(moduleRequest.start, moduleRequest.end);
        if (!/^["'`]/.test(literal)) continue;
        const target = resolveRelativeImport(filePath, literal.slice(1, -1));
        if (target) wrapperCandidates.set(target, new Set(["*"]));
      }
    }
    for (const imp of parsed.module.staticImports) {
      const target = resolveRelativeImport(filePath, imp.moduleRequest.value);
      if (!target || target === filePath) continue;
      for (const entry of imp.entries) {
        if (entry.isType) continue;
        if (entry.importName.kind === "Default") {
          recordUsage(usageByTarget, target, "default", filePath, isTest);
        } else if (entry.importName.kind === "NamespaceObject") {
          recordUsage(usageByTarget, target, "*", filePath, isTest);
        } else if (entry.importName.kind === "Name" && entry.importName.name) {
          recordUsage(usageByTarget, target, entry.importName.name, filePath, isTest);
        }
      }
    }

    const trackExports = !rel.endsWith(".mjs") && isAnyProdModule(rel);
    const symbols = trackExports ? new Map<string, number>() : null;
    for (const exp of parsed.module.staticExports) {
      for (const entry of exp.entries) {
        if (entry.isType) continue;
        if (entry.moduleRequest) {
          const target = resolveRelativeImport(filePath, entry.moduleRequest.value);
          if (target && target !== filePath) {
            if (entry.importName.kind === "All" || entry.importName.kind === "AllButDefault") {
              recordUsage(usageByTarget, target, "*", filePath, isTest);
            } else if (entry.importName.kind === "Name" && entry.importName.name) {
              recordUsage(usageByTarget, target, entry.importName.name, filePath, isTest);
            }
          }
          continue;
        }
        if (symbols && entry.exportName.kind === "Name" && entry.exportName.name) {
          const offset = entry.exportName.start ?? entry.start;
          symbols.set(entry.exportName.name, lineAtOffset(text, offset));
        }
      }
    }
    if (symbols && symbols.size > 0) {
      exportedByFile.set(filePath, { rel, text, symbols });
    }
  }

  for (const [path, symbols] of usageByTarget) {
    for (const [name, usage] of symbols) {
      if (!usage.testImporters.size || (name !== "*" && usage.prodImporters.size)) continue;
      const candidates = wrapperCandidates.get(path) ?? new Set<string>();
      candidates.add(name);
      wrapperCandidates.set(path, candidates);
    }
  }

  const violations: TestOnlyExportViolation[] = [];
  for (const [filePath, info] of exportedByFile) {
    const bySymbol = usageByTarget.get(filePath);
    if (!bySymbol) continue;
    const hasProdNamespaceImport = (bySymbol.get("*")?.prodImporters.size ?? 0) > 0;
    if (hasProdNamespaceImport) continue;

    const strictFile = isStrictNoTestOnlyExportFile(info.rel);
    for (const [symbol, line] of info.symbols) {
      if (/^[A-Z][A-Z0-9_]+$/.test(symbol)) continue; // Shared domain constant
      const usage = bySymbol.get(symbol);
      if (!usage || usage.testImporters.size === 0 || usage.prodImporters.size > 0) continue;

      const testFiles = [...usage.testImporters].map((p) => relative(repoRoot, p).replace(/\\/g, "/")).sort();
      const occurrencesInDefiningFile = countIdentifierOccurrences(info.text, symbol);
      if (occurrencesInDefiningFile <= 1) {
        violations.push({ filePath, line, symbol, reason: "zero-prod-callers", testFiles });
      } else if (strictFile) {
        violations.push({ filePath, line, symbol, reason: "single-file-test-only", testFiles });
      }
    }
  }
  violations.sort((a, b) => a.filePath.localeCompare(b.filePath) || a.line - b.line);
  const analysis = { violations, wrapperCandidates };
  exportAnalyses.set(ctx.src, analysis);
  return analysis;
}

export const noTestOnlyTsExportsRule = defineRule({
  cache: false,
  create: (ctx) => ({
    onTargetProject() {
      for (const v of analyzeTsExports(ctx).violations) {
        const detail =
          v.reason === "zero-prod-callers"
            ? `导出符号 ${v.symbol} 在全部生产代码中零调用，仅被测试文件引用（${v.testFiles.join(", ")}），禁止保留仅服务测试的生产函数`
            : `导出符号 ${v.symbol} 在生产代码中没有跨文件调用方，仅被测试文件引用（${v.testFiles.join(", ")}），禁止为了单元测试导出内部辅助函数`;
        ctx.report({
          filePath: v.filePath,
          loc: { start: { line: v.line, column: 0 } },
          message: detail,
        });
      }
    },
  }),
});

export interface DaemonEnvParityDiff {
  readonly line: number;
  readonly message: string;
}

function parseGoSymlinks(source: string): [string, string][] {
  const blockMatch = /var\s+symlinks\s*=\s*\[\]\[2\]string\s*\{([\s\S]*?)\n\}/.exec(source);
  if (!blockMatch) throw new Error("未找到 daemon/internal/testenv/testenv.go 中的 symlinks 定义");
  const pairs: [string, string][] = [];
  const itemRe = /\{\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\}/g;
  for (const match of blockMatch[1]!.matchAll(itemRe)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

function parseTsSymlinks(source: string): [string, string][] {
  const blockMatch = /const\s+SYMLINKS\s*:\s*\[string,\s*string\]\[\]\s*=\s*\[([\s\S]*?)\];/.exec(source);
  if (!blockMatch) throw new Error("未找到 extensions/bearbot-im/test/daemon-env.ts 中的 SYMLINKS 定义");
  const pairs: [string, string][] = [];
  const itemRe = /\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\]/g;
  for (const match of blockMatch[1]!.matchAll(itemRe)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

function parseDirs(source: string, pattern: RegExp): string[] {
  const blockMatch = pattern.exec(source);
  if (!blockMatch) return [];
  const dirs: string[] = [];
  for (const m of blockMatch[1]!.matchAll(/"([^"]+)"/g)) {
    dirs.push(m[1]!);
  }
  return dirs.sort();
}

function parseTomlSchema(templateText: string): Map<string, Set<string>> {
  const schema = new Map<string, Set<string>>();
  let section = "";
  for (const rawLine of templateText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("{{")) continue;
    const secMatch = /^\[([a-zA-Z0-9_.-]+)\]$/.exec(line);
    if (secMatch) {
      section = secMatch[1]!;
      if (!schema.has(section)) schema.set(section, new Set());
      continue;
    }
    const keyMatch = /^([a-zA-Z0-9_]+)\s*=/.exec(line);
    if (keyMatch && section) {
      schema.get(section)!.add(keyMatch[1]!);
    }
  }
  return schema;
}

export function checkDaemonEnvParity(repoRoot: string): DaemonEnvParityDiff[] {
  const goTestenvPath = join(repoRoot, "daemon/internal/testenv/testenv.go");
  const goConfigPath = join(repoRoot, "daemon/internal/testenv/config.go");
  const tsDaemonEnvPath = join(repoRoot, "extensions/bearbot-im/test/daemon-env.ts");
  if (!existsSync(goTestenvPath) || !existsSync(goConfigPath) || !existsSync(tsDaemonEnvPath)) {
    return [];
  }

  const goTestenv = readFileSync(goTestenvPath, "utf8");
  const goConfig = readFileSync(goConfigPath, "utf8");
  const tsDaemonEnv = readFileSync(tsDaemonEnvPath, "utf8");
  const diffs: DaemonEnvParityDiff[] = [];

  const goSymlinks = parseGoSymlinks(goTestenv);
  const tsSymlinks = parseTsSymlinks(tsDaemonEnv);
  if (JSON.stringify(goSymlinks) !== JSON.stringify(tsSymlinks)) {
    diffs.push({
      line: 35,
      message: `daemon-env.ts 的 SYMLINKS 与 daemon/internal/testenv/testenv.go 不一致（Go=${goSymlinks.length} 项，TS=${tsSymlinks.length} 项）`,
    });
  }

  const goDirs = parseDirs(goTestenv, /for\s+_,\s*d\s*:=\s*range\s*\[\]string\{([^}]+)\}/);
  const tsDirs = parseDirs(tsDaemonEnv, /for\s*\(\s*const\s+dir\s+of\s+\[([^\]]+)\]\s*\)/);
  if (JSON.stringify(goDirs) !== JSON.stringify(tsDirs)) {
    diffs.push({
      line: 155,
      message: `daemon-env.ts 创建的基础目录列表（${tsDirs.join(", ")}）与 daemon/internal/testenv/testenv.go（${goDirs.join(", ")}）不一致`,
    });
  }

  const goTemplateMatch = /\.Parse\(`([\s\S]*?)`\)\)/.exec(goConfig);
  const tsTemplateMatch = /return `(\[daemon\][\s\S]*?)`;/.exec(tsDaemonEnv);
  if (goTemplateMatch && tsTemplateMatch) {
    const goSchema = parseTomlSchema(goTemplateMatch[1]!);
    const tsSchema = parseTomlSchema(tsTemplateMatch[1]!);
    for (const [sec, goKeys] of goSchema) {
      const tsKeys = tsSchema.get(sec);
      if (!tsKeys) {
        diffs.push({
          line: 55,
          message: `daemon-env.ts 缺失配置段 [${sec}]（存在于 daemon/internal/testenv/config.go）`,
        });
        continue;
      }
      for (const k of goKeys) {
        if (!tsKeys.has(k)) {
          diffs.push({
            line: 55,
            message: `daemon-env.ts 的 [${sec}] 段缺失字段 ${k}（存在于 daemon/internal/testenv/config.go）`,
          });
        }
      }
    }
    for (const [sec, tsKeys] of tsSchema) {
      const goKeys = goSchema.get(sec);
      if (!goKeys) {
        diffs.push({
          line: 55,
          message: `daemon-env.ts 多出配置段 [${sec}]（daemon/internal/testenv/config.go 中不存在）`,
        });
        continue;
      }
      for (const k of tsKeys) {
        if (!goKeys.has(k)) {
          diffs.push({
            line: 55,
            message: `daemon-env.ts 的 [${sec}] 段多出字段 ${k}（daemon/internal/testenv/config.go 中不存在）`,
          });
        }
      }
    }
  }

  return diffs;
}

export const daemonEnvParityRule = defineRule({
  cache: false,
  create: (ctx) => ({
    onTargetProject(target) {
      const tsPath = join(target.root, "extensions/bearbot-im/test/daemon-env.ts");
      for (const diff of checkDaemonEnvParity(target.root)) {
        ctx.report({
          filePath: tsPath,
          loc: { start: { line: diff.line, column: 0 } },
          message: diff.message,
        });
      }
    },
  }),
});

const DOCKER_META_TAG_TYPES = new Set([
  "schedule",
  "semver",
  "pep440",
  "match",
  "edge",
  "ref",
  "raw",
  "sha",
]);

const DOCKER_META_REF_EVENTS = new Set(["branch", "tag", "pr"]);
const DOCKER_META_SHA_FORMATS = new Set(["short", "long"]);

interface CsvField {
  readonly value: string;
  readonly quoted: boolean;
}

function parseCsvLine(line: string, relaxQuotes: boolean): { fields?: CsvField[]; error?: string } {
  const fields: CsvField[] = [];
  let i = 0;

  while (i <= line.length) {
    if (i === line.length) {
      if (fields.length > 0 && line.endsWith(",")) {
        fields.push({ value: "", quoted: false });
      }
      break;
    }

    if (line[i] === '"') {
      i += 1;
      let value = "";
      let closed = false;
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            value += '"';
            i += 2;
          } else {
            closed = true;
            i += 1;
            break;
          }
        } else {
          value += line[i]!;
          i += 1;
        }
      }
      if (!closed) {
        if (!relaxQuotes) return { error: "CSV 引号未闭合" };
      } else if (i < line.length && line[i] !== ",") {
        if (!relaxQuotes) return { error: "CSV 闭合引号后存在非法字符" };
        while (i < line.length && line[i] !== ",") {
          value += line[i]!;
          i += 1;
        }
      }
      fields.push({ value, quoted: true });
      if (i < line.length && line[i] === ",") {
        i += 1;
      } else {
        break;
      }
    } else {
      let value = "";
      while (i < line.length && line[i] !== ",") {
        if (line[i] === '"' && !relaxQuotes) {
          return { error: "未加引号的 CSV 字段中出现双引号" };
        }
        value += line[i]!;
        i += 1;
      }
      fields.push({ value, quoted: false });
      if (i < line.length && line[i] === ",") {
        i += 1;
      } else {
        break;
      }
    }
  }

  return { fields };
}

function validateDockerMetadataTagLine(line: string): string[] {
  const pass1 = parseCsvLine(line, true);
  if (!pass1.fields) return [pass1.error ?? "无法按 CSV 解析标签行"];

  for (const field of pass1.fields) {
    if (field.quoted && field.value.includes(",")) {
      return [
        "docker/metadata-action 会先由 actions-toolkit 剥离 CSV 引号并以逗号拼接，再二次按 CSV 拆分，带逗号的引号字段会被截断（请改写模式避免逗号）",
      ];
    }
  }

  const rejoined = pass1.fields.map((f) => f.value).join(",");
  const pass2 = parseCsvLine(rejoined, false);
  if (!pass2.fields) {
    return [`docker/metadata-action 二次 CSV 解析失败: ${pass2.error}`];
  }

  let type: string | undefined;
  const attrs: Record<string, string> = {};
  for (const field of pass2.fields) {
    const parts = field.value.split(/(?<=^[^=]+?)=/).map((item) => item.trim());
    if (parts.length === 1) {
      attrs.value = parts[0]!;
    } else {
      const key = parts[0]!.toLowerCase();
      const value = parts[1]!;
      if (key === "type") {
        if (!DOCKER_META_TAG_TYPES.has(value)) {
          return [`docker/metadata-action 不支持标签类型: ${value}`];
        }
        type = value;
      } else {
        attrs[key] = value;
      }
    }
  }

  const resolvedType = type ?? "raw";
  const errors: string[] = [];

  if (resolvedType === "semver" || resolvedType === "pep440") {
    if (!Object.prototype.hasOwnProperty.call(attrs, "pattern")) {
      errors.push(`type=${resolvedType} 缺少 pattern 属性`);
    }
  } else if (resolvedType === "ref") {
    const event = attrs.event;
    if (!event) {
      errors.push("type=ref 缺少 event 属性");
    } else if (!event.includes("${{") && !DOCKER_META_REF_EVENTS.has(event)) {
      errors.push(`type=ref 的 event 属性无效: ${event}`);
    }
  } else if (resolvedType === "raw") {
    if (!Object.prototype.hasOwnProperty.call(attrs, "value")) {
      errors.push("type=raw 缺少 value 属性");
    }
  } else if (resolvedType === "sha") {
    const format = attrs.format;
    if (format && !format.includes("${{") && !DOCKER_META_SHA_FORMATS.has(format)) {
      errors.push(`type=sha 的 format 属性无效: ${format}`);
    }
  } else if (resolvedType === "match") {
    const pattern = attrs.pattern;
    if (!pattern) {
      errors.push("type=match 缺少 pattern 属性");
      return errors;
    }

    const groupRaw = attrs.group ?? "0";
    let groupNum: number | null = null;
    if (!groupRaw.includes("${{")) {
      if (!/^\d+$/.test(groupRaw)) {
        errors.push(`type=match 的 group 属性必须为非负整数: ${groupRaw}`);
      } else {
        groupNum = Number(groupRaw);
      }
    }

    if (!pattern.includes("${{")) {
      const regexMatch = pattern.match(/^\/(.+)\/(.*)$/);
      const source = regexMatch ? regexMatch[1]! : pattern;
      const flags = regexMatch ? regexMatch[2]! : "";
      try {
        new RegExp(source, flags);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`type=match 的正则表达式无效（若模式中含逗号会先被 CSV 拆分）: ${msg}`);
        return errors;
      }
      if (groupNum !== null) {
        const captureCount = (new RegExp(`(?:${source})|`, flags).exec("")?.length ?? 1) - 1;
        if (groupNum > captureCount) {
          errors.push(`type=match 指定了 group=${groupNum}，但正则仅有 ${captureCount} 个捕获组`);
        }
      }
    }
  }

  return errors;
}

function extractDockerMetadataTagNodes(workflowText: string): Array<{ line: number; value: string; rawSlice: string }> {
  const lineCounter = new LineCounter();
  const doc = parseDocument(workflowText, { lineCounter });
  const results: Array<{ line: number; value: string; rawSlice: string }> = [];

  const collectFromWith = (withNode: Node | null | undefined, key: string) => {
    if (!isMap(withNode)) return;
    const node = withNode.get(key, true);
    if (!isScalar(node) || typeof node.value !== "string" || !node.range) return;
    const startLine = lineCounter.linePos(node.range[0]).line;
    results.push({
      line: startLine,
      value: node.value,
      rawSlice: workflowText.slice(node.range[0], node.range[1]),
    });
  };

  if (!isMap(doc.contents)) return results;
  const jobsNode = doc.contents.get("jobs", true);
  if (!isMap(jobsNode)) return results;

  for (const jobPair of jobsNode.items) {
    const job = jobPair.value;
    if (!isMap(job)) continue;
    const jobUses = job.get("uses");
    if (typeof jobUses === "string" && /^docker\/github-builder\//.test(jobUses)) {
      collectFromWith(job.get("with", true) as Node | undefined, "meta-tags");
    }
    const steps = job.get("steps", true);
    if (!isSeq(steps)) continue;
    for (const step of steps.items) {
      if (!isMap(step)) continue;
      const stepUses = step.get("uses");
      if (typeof stepUses === "string" && /^docker\/metadata-action@/.test(stepUses)) {
        collectFromWith(step.get("with", true) as Node | undefined, "tags");
      }
    }
  }

  return results;
}

function locateTagEntryLines(block: { line: number; value: string; rawSlice: string }): Array<{ line: number; text: string }> {
  const entries: Array<{ line: number; text: string }> = [];
  const rawLines = block.rawSlice.split(/\r?\n/);
  const isBlockScalar = /^[|>][+-]?\d*(?:\s+#.*)?$/.test(rawLines[0]?.trim() ?? "");

  if (isBlockScalar) {
    for (let i = 1; i < rawLines.length; i += 1) {
      const trimmed = rawLines[i]!.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      entries.push({ line: block.line + i, text: trimmed });
    }
    return entries;
  }

  for (const raw of block.value.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    entries.push({ line: block.line, text: trimmed });
  }
  return entries;
}

export const validDockerMetadataTagsRule = defineRule({
  cache: false,
  create: (ctx) => ({
    onTargetProject(target) {
      const workflowsDir = join(target.root, ".github/workflows");
      if (!existsSync(workflowsDir)) return;
      const files = readdirSync(workflowsDir)
        .filter((name) => /\.ya?ml$/.test(name))
        .sort();
      for (const name of files) {
        const filePath = join(workflowsDir, name);
        const text = readFileSync(filePath, "utf8");
        for (const block of extractDockerMetadataTagNodes(text)) {
          for (const entry of locateTagEntryLines(block)) {
            for (const message of validateDockerMetadataTagLine(entry.text)) {
              ctx.report({
                filePath,
                loc: { start: { line: entry.line, column: 0 } },
                message,
              });
            }
          }
        }
      }
    },
  }),
});
