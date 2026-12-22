import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

/** 定义名只允许小写字母、数字、下划线和短横线，便于作为工具参数与 UI 标识。 */
export const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** 子代理默认的只读工具集；与 btw 一致，不继承主会话时只给读能力。 */
export const DEFAULT_SUBAGENT_TOOLS = ["read", "grep", "find", "ls"] as const;

/** 无论定义里怎么写都不能交给子代理的工具：防止递归派发与通过 codemode/tool_search 间接触达父会话工具。 */
export const FORBIDDEN_SUBAGENT_TOOLS = ["subagent", "subagent_list", "subagent_resume", "subagent_stop", "codemode", "tool_search"] as const;

export interface SubagentDefinition {
  name: string;
  description: string;
  systemPrompt: string;
  sourcePath: string;
  tools: string[] | null;
  denyTools: string[];
  inheritTools: boolean;
  agentsMd: boolean;
  /** 该定义的单次运行超时（毫秒）；null 表示使用扩展全局默认（5 小时或 BEARBOT_SUBAGENT_TIMEOUT_MS）。 */
  timeoutMs: number | null;
}

export interface DefinitionLoadResult {
  agents: SubagentDefinition[];
  errors: string[];
}

const splitList = (value: unknown): string[] | null => {
  if (value === undefined || value === null) return null;
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
  if (raw === null || raw.some((item) => typeof item !== "string")) return null;
  return raw.map((item) => item.trim()).filter((item) => item !== "");
};

const parseBool = (value: unknown, fallback: boolean): boolean | null => {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
};

export function parseDefinitionFile(path: string, fallbackName: string): { def?: SubagentDefinition; error?: string } {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    return { error: `${path}: 读取失败（${error instanceof Error ? error.message : String(error)}）` };
  }
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
  const fm = frontmatter ?? {};
  const rawName = fm.name === undefined ? fallbackName : fm.name;
  if (typeof rawName !== "string" || !AGENT_NAME_PATTERN.test(rawName)) {
    return { error: `${path}: name 必须匹配 ${AGENT_NAME_PATTERN}` };
  }
  if (typeof fm.description !== "string" || fm.description.trim() === "") {
    return { error: `${path}: description 必须是非空字符串` };
  }
  const tools = splitList(fm.tools);
  if (fm.tools !== undefined && tools === null) return { error: `${path}: tools 必须是逗号分隔字符串或字符串数组` };
  const denyTools = splitList(fm.denyTools) ?? [];
  if (fm.denyTools !== undefined && splitList(fm.denyTools) === null) {
    return { error: `${path}: denyTools 必须是逗号分隔字符串或字符串数组` };
  }
  const inheritTools = parseBool(fm.inheritTools, false);
  if (inheritTools === null) return { error: `${path}: inheritTools 必须是布尔值` };
  const agentsMd = parseBool(fm.agentsMd, true);
  if (agentsMd === null) return { error: `${path}: agentsMd 必须是布尔值` };
  const rawTimeout = fm.timeoutMs;
  let timeoutMs: number | null = null;
  if (rawTimeout !== undefined && rawTimeout !== null) {
    const parsed = typeof rawTimeout === "number"
      ? rawTimeout
      : typeof rawTimeout === "string" && /^\d+$/.test(rawTimeout.trim()) ? Number(rawTimeout.trim()) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { error: `${path}: timeoutMs 必须是正整数（毫秒）` };
    }
    timeoutMs = parsed;
  }
  return {
    def: {
      name: rawName,
      description: fm.description.trim(),
      systemPrompt: body.trim(),
      sourcePath: path,
      tools,
      denyTools,
      inheritTools,
      agentsMd,
      timeoutMs,
    },
  };
}

/** 扫描目录下的 markdown 定义；文件名为默认 name，frontmatter 的 name 可覆盖。 */
export function loadDefinitionsFromDir(dir: string, into: Map<string, SubagentDefinition>, errors: string[]): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith(".md")).sort();
  } catch (error) {
    errors.push(`${dir}: 读取目录失败（${error instanceof Error ? error.message : String(error)}）`);
    return;
  }
  for (const filename of entries) {
    const path = join(dir, filename);
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    const fallbackName = basename(filename, ".md");
    const parsed = parseDefinitionFile(path, fallbackName);
    if (parsed.error) {
      errors.push(parsed.error);
      continue;
    }
    if (parsed.def) into.set(parsed.def.name, parsed.def);
  }
}

/**
 * 加载 subagent 定义：先读 agentDir/agents，再读 workspace/.pi/agents；同名时 workspace 覆盖全局。
 * 与 pi 的资源目录约定一致，且错误只进入 errors 列表，不影响其他定义加载。
 */
export function loadDefinitions(cwd: string, agentDir: string): DefinitionLoadResult {
  const agents = new Map<string, SubagentDefinition>();
  const errors: string[] = [];
  if (agentDir) loadDefinitionsFromDir(resolve(agentDir, "agents"), agents, errors);
  loadDefinitionsFromDir(resolve(cwd, ".pi", "agents"), agents, errors);
  return { agents: [...agents.values()].sort((a, b) => a.name.localeCompare(b.name)), errors };
}

const matchPattern = (pattern: string, name: string): boolean => {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === name;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(name);
};

export const matchesAny = (patterns: readonly string[], name: string): boolean =>
  patterns.some((pattern) => matchPattern(pattern, name));

/**
 * 计算子代理可用工具：inheritTools 为真时以主会话当前工具为起点，否则以定义 tools 或只读默认集为起点；
 * tools 非空时作为 allowlist，denyTools 永远剔除，递归派发工具永远禁止。
 */
export function resolveSubagentTools(
  def: SubagentDefinition,
  parentActiveTools: readonly string[],
  availableTools: readonly string[] = parentActiveTools,
): string[] {
  let base: string[];
  if (def.inheritTools) {
    base = [...parentActiveTools];
    if (def.tools && def.tools.length > 0) base = base.filter((name) => matchesAny(def.tools!, name));
  } else if (def.tools && def.tools.length > 0) {
    // 不继承时，精确名保留（内建工具即使当前未 active 也可用）；通配模式按主会话可用工具展开。
    base = [];
    for (const pattern of def.tools) {
      if (pattern.includes("*")) base.push(...availableTools.filter((name) => matchPattern(pattern, name)));
      else base.push(pattern);
    }
  } else {
    base = [...DEFAULT_SUBAGENT_TOOLS];
  }
  const denied = new Set(def.denyTools);
  const forbidden = new Set<string>(FORBIDDEN_SUBAGENT_TOOLS);
  return [...new Set(base)].filter((name) => !denied.has(name) && !matchesAny([...denied], name) && !forbidden.has(name));
}
