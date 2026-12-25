import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { errorMessage, parsePositiveInt } from "../../shared/runtime-utils.ts";
import { normalizeModelSpec } from "./model.ts";

/** 定义名只允许小写字母、数字、下划线和短横线，便于作为工具参数与 UI 标识。 */
export const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** 子代理默认的只读工具集；与 btw 一致，不继承主会话时只给读能力。 */
export const DEFAULT_SUBAGENT_TOOLS = ["read", "grep", "find", "ls"] as const;

/** pi 内建工具名；不受父会话当前激活状态限制，子会话会自行创建。 */
export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read", "bash", "edit", "write", "grep", "find", "ls", "powershell",
]);

/** 无论定义里怎么写都不能交给子代理的工具：防止递归派发与通过 codemode/tool_search/workflow 间接触达父会话工具。 */
export const FORBIDDEN_SUBAGENT_TOOLS = [
  "subagent",
  "subagent_list",
  "subagent_resume",
  "subagent_stop",
  "subagent_steer",
  "workflow_run",
  "workflow_list",
  "workflow_status",
  "workflow_cancel",
  "workflow_resume",
  "workflow_reply",
  "codemode",
  "tool_search",
] as const;

const FORBIDDEN_SET = new Set<string>(FORBIDDEN_SUBAGENT_TOOLS);
const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export type SubagentSystemPromptMode = "append" | "replace";
export type SubagentDefaultContext = "fresh";
export type SubagentTransport = "pi" | "acp";

/** ACP 外部命令后端的启动配置：argv 直接交给 spawn，不经过 shell。 */
export interface SubagentAcpConfig {
  command: string;
  args: string[];
  cwd: string | null;
  env: Record<string, string>;
}

export const CONTACT_SUPERVISOR_TOOL = "contact_supervisor";

export interface SubagentDefinition {
  name: string;
  description: string;
  systemPrompt: string;
  sourcePath: string;
  tools: string[] | null;
  denyTools: string[];
  inheritTools: boolean;
  agentsMd: boolean;
  skills: string[];
  model?: string | null;
  thinking: ThinkingLevel | null;
  systemPromptMode: SubagentSystemPromptMode;
  inheritProjectContext: boolean | null;
  inheritSkills: boolean;
  defaultContext: SubagentDefaultContext;
  timeoutMs: number | null;
  transport: SubagentTransport;
  acp: SubagentAcpConfig | null;
}

export interface DefinitionLoadResult {
  agents: SubagentDefinition[];
  errors: string[];
}

export interface PublicSubagentAcpConfig {
  command: string;
  argsCount: number;
  envKeys: string[];
  cwd: string | null;
}

/** 供 subagent_list 工具结果 details 使用的公开摘要，不包含 ACP env 值与 args。 */
export interface PublicSubagentDefinition {
  name: string;
  description: string;
  sourcePath: string;
  model: string | null;
  tools: string[] | null;
  denyTools: string[];
  transport: SubagentTransport;
  timeoutMs: number | null;
  acp?: PublicSubagentAcpConfig | null;
}

export function toPublicSubagentDefinition(def: SubagentDefinition): PublicSubagentDefinition {
  const base: PublicSubagentDefinition = {
    name: def.name,
    description: def.description,
    sourcePath: def.sourcePath,
    model: def.model ?? null,
    tools: def.tools,
    denyTools: def.denyTools,
    transport: def.transport,
    timeoutMs: def.timeoutMs,
  };
  return def.transport === "acp"
    ? { ...base, acp: def.acp ? { command: def.acp.command, argsCount: def.acp.args.length, envKeys: Object.keys(def.acp.env), cwd: def.acp.cwd } : null }
    : base;
}

export interface SubagentToolResolution {
  tools: string[];
  unresolved: string[];
}

const splitList = (value: unknown): string[] | null => {
  if (value === undefined || value === null) return null;
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
  if (raw === null || raw.some((item) => typeof item !== "string")) return null;
  return raw.map((item) => item.trim()).filter((item) => item !== "");
};

/** 规范化工具选择器参数（字符串、逗号分隔字符串或字符串数组）；非法类型返回 null。 */
export function normalizeToolSelectors(value: unknown): string[] | null {
  return value === undefined || value === null || value === false ? [] : splitList(value);
}

const parseBool = (value: unknown): boolean | undefined | null =>
  value === undefined || value === null
    ? undefined
    : typeof value === "boolean"
      ? value
      : value === "true"
        ? true
        : value === "false"
          ? false
          : null;

function parseAcpFrontmatter(path: string, fm: Record<string, unknown>): { acp?: SubagentAcpConfig; error?: string } {
  if (typeof fm.command !== "string" || fm.command.trim() === "") {
    return { error: `${path}: transport: acp 需要非空 command（外部命令路径，按 argv 启动，不经过 shell）` };
  }
  if (/[\0\r\n]/.test(fm.command)) return { error: `${path}: command 不能包含 NUL 或换行符` };
  let args: string[] = [];
  if (fm.args !== undefined && fm.args !== null) {
    if (!Array.isArray(fm.args) || fm.args.some((arg) => typeof arg !== "string")) {
      return { error: `${path}: args 必须是字符串数组（按 argv 传给 spawn，不经过 shell）` };
    }
    args = [...(fm.args as string[])];
  }
  let cwd: string | null = null;
  if (fm.cwd !== undefined && fm.cwd !== null) {
    if (typeof fm.cwd !== "string" || fm.cwd.trim() === "" || fm.cwd.includes("\0")) {
      return { error: `${path}: cwd 必须是非空字符串` };
    }
    cwd = fm.cwd.trim();
  }
  const env: Record<string, string> = {};
  if (fm.env !== undefined && fm.env !== null) {
    if (typeof fm.env !== "object" || Array.isArray(fm.env)) return { error: `${path}: env 必须是字符串键值映射` };
    for (const [key, value] of Object.entries(fm.env as Record<string, unknown>)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { error: `${path}: env 变量名不合法：${key}` };
      if (typeof value !== "string") return { error: `${path}: env.${key} 必须是字符串` };
      env[key] = value;
    }
  }
  return { acp: { command: fm.command.trim(), args, cwd, env } };
}

export function parseDefinitionFile(path: string, fallbackName: string): { def?: SubagentDefinition; error?: string } {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    return { error: `${path}: 读取失败（${errorMessage(error)}）` };
  }
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
  const fm = frontmatter ?? {};
  const err = (msg: string) => ({ error: `${path}: ${msg}` });

  const rawName = fm.name === undefined ? fallbackName : fm.name;
  if (typeof rawName !== "string" || !AGENT_NAME_PATTERN.test(rawName)) return err(`name 必须匹配 ${AGENT_NAME_PATTERN}`);
  if (typeof fm.description !== "string" || fm.description.trim() === "") return err("description 必须是非空字符串");

  const transport: SubagentTransport = fm.transport === undefined || fm.transport === null
    ? "pi"
    : fm.transport === "pi" || fm.transport === "acp"
      ? fm.transport
      : (null as unknown as SubagentTransport);
  if (transport === null) return err("transport 必须是 pi 或 acp");

  let acp: SubagentAcpConfig | null = null;
  if (transport === "acp") {
    const parsedAcp = parseAcpFrontmatter(path, fm);
    if (parsedAcp.error) return { error: parsedAcp.error };
    acp = parsedAcp.acp ?? null;
  }

  const tools = splitList(fm.tools);
  if (fm.tools !== undefined && tools === null) return err("tools 必须是逗号分隔字符串或字符串数组");
  const denyTools = splitList(fm.denyTools);
  if (fm.denyTools !== undefined && denyTools === null) return err("denyTools 必须是逗号分隔字符串或字符串数组");

  const rawSkills = fm.skills !== undefined ? fm.skills : fm.skill;
  const skills = rawSkills === undefined || rawSkills === null || rawSkills === false ? [] : splitList(rawSkills);
  if (skills === null) return err("skills 必须是逗号分隔字符串或字符串数组");

  let model: string | null = null;
  if (fm.model !== undefined && fm.model !== null) {
    try {
      model = normalizeModelSpec(fm.model, "model");
    } catch (error) {
      return err(errorMessage(error));
    }
    if (transport === "acp" && model !== null) {
      return err("transport: acp 不支持 model 字段；外部 ACP 子代理由外部命令自行管理模型");
    }
  }

  let thinking: ThinkingLevel | null = null;
  if (fm.thinking !== undefined && fm.thinking !== null) {
    const rawThinking = fm.thinking === false || fm.thinking === "false" ? "off" : fm.thinking;
    if (typeof rawThinking !== "string" || !THINKING_LEVELS.includes(rawThinking.trim() as ThinkingLevel)) {
      return err(`thinking 必须是 ${THINKING_LEVELS.join(", ")} 之一`);
    }
    thinking = rawThinking.trim() as ThinkingLevel;
  }

  let systemPromptMode: SubagentSystemPromptMode = "append";
  if (fm.systemPromptMode !== undefined && fm.systemPromptMode !== null) {
    if (fm.systemPromptMode !== "append" && fm.systemPromptMode !== "replace") return err("systemPromptMode 必须是 append 或 replace");
    systemPromptMode = fm.systemPromptMode;
  }

  const inheritProjectContext = parseBool(fm.inheritProjectContext);
  if (inheritProjectContext === null) return err("inheritProjectContext 必须是布尔值");

  const rawDefaultContext = fm.defaultContext;
  if (rawDefaultContext !== undefined && rawDefaultContext !== null && rawDefaultContext !== false && rawDefaultContext !== "false" && rawDefaultContext !== "fresh") {
    return rawDefaultContext === "fork"
      ? err("defaultContext: fork 不受支持，bearbot-subagent 只支持 fresh 独立上下文")
      : err("defaultContext 必须是 fresh（或省略）");
  }

  const inheritTools = parseBool(fm.inheritTools);
  if (inheritTools === null) return err("inheritTools 必须是布尔值");
  if (transport === "acp" && inheritTools === true) {
    return err("transport: acp 不支持 inheritTools: true；ACP 子代理只暴露 tools 中明确声明的宿主侧工具");
  }
  const agentsMd = parseBool(fm.agentsMd);
  if (agentsMd === null) return err("agentsMd 必须是布尔值");
  const inheritSkills = parseBool(fm.inheritSkills);
  if (inheritSkills === null) return err("inheritSkills 必须是布尔值");

  let timeoutMs: number | null = null;
  if (fm.timeoutMs !== undefined && fm.timeoutMs !== null) {
    timeoutMs = parsePositiveInt(fm.timeoutMs);
    if (timeoutMs === null) return err("timeoutMs 必须是正整数（毫秒）");
  }

  return {
    def: {
      name: rawName,
      description: fm.description.trim(),
      systemPrompt: body.trim(),
      sourcePath: path,
      tools,
      denyTools: denyTools ?? [],
      inheritTools: inheritTools ?? false,
      agentsMd: agentsMd ?? true,
      skills,
      model,
      thinking,
      systemPromptMode,
      inheritProjectContext: inheritProjectContext ?? null,
      inheritSkills: inheritSkills ?? false,
      defaultContext: "fresh",
      timeoutMs,
      transport,
      acp,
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
    errors.push(`${dir}: 读取目录失败（${errorMessage(error)}）`);
    return;
  }
  for (const filename of entries) {
    const path = join(dir, filename);
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    const parsed = parseDefinitionFile(path, basename(filename, ".md"));
    if (parsed.error) errors.push(parsed.error);
    else if (parsed.def) into.set(parsed.def.name, parsed.def);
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

/** 旧 pi-subagents 的 MCP 工具选择器：mcp:<server> 或 mcp:<server>/<tool>。 */
export const MCP_SELECTOR_PREFIX = "mcp:";
export const isMcpToolSelector = (selector: string): boolean => selector.startsWith(MCP_SELECTOR_PREFIX);

function buildMcpMatcher(selector: string): ((name: string) => boolean) | null {
  if (!isMcpToolSelector(selector)) return null;
  const raw = selector.slice(MCP_SELECTOR_PREFIX.length).trim();
  const slash = raw.indexOf("/");
  const server = (slash === -1 ? raw : raw.slice(0, slash)).trim();
  if (server === "") return null;
  const prefix = `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__`;
  const tool = slash === -1 ? "" : raw.slice(slash + 1).trim();
  const toolPattern = tool === "" || tool === "*" ? null : tool.replace(/[^A-Za-z0-9_*]/g, "_");
  return (name: string): boolean => {
    if (!name.startsWith(prefix)) return false;
    if (toolPattern === null) return true;
    const toolName = name.slice(prefix.length);
    return toolPattern.includes("*") ? matchPattern(toolPattern, toolName) : toolPattern === toolName;
  };
}

const buildDenyMatcher = (denyTools: readonly string[]): ((name: string) => boolean) => {
  const matchers = denyTools.map((pattern) =>
    isMcpToolSelector(pattern)
      ? (buildMcpMatcher(pattern) ?? (() => false))
      : (name: string) => matchPattern(pattern, name),
  );
  return (name: string): boolean => matchers.some((fn) => fn(name));
};

/**
 * 解析工具选择器列表（精确名、通配、mcp:<server>），pi 与 ACP 共用同一套匹配逻辑。
 * - `mode === "acp"`：跳过宿主内建、禁止与 contact_supervisor 工具（ACP 模式下由解析器补在末尾）。
 * - `mode === "inherit"`：非 MCP 选择器仅匹配 `activePool`（父会话激活工具）。
 * - `mode === "pi"`：允许 pi 内建、注册表工具或禁止工具（后续剔除）。
 */
function resolveToolSelectors(
  selectors: readonly string[],
  registry: readonly string[],
  mode: "pi" | "inherit" | "acp",
  unresolved: string[],
  activePool: readonly string[] = registry,
): string[] {
  const matched: string[] = [];
  for (const rawSelector of selectors) {
    const selector = rawSelector.trim();
    if (selector === "") continue;
    if (isMcpToolSelector(selector)) {
      const matcher = buildMcpMatcher(selector);
      const matches = matcher ? registry.filter(matcher) : [];
      if (matches.length === 0) unresolved.push(selector);
      matched.push(...matches);
      continue;
    }
    if (mode === "inherit") {
      const matches = activePool.filter((name) => matchPattern(selector, name));
      if (matches.length === 0) {
        if (selector.includes("*") || (!BUILTIN_TOOL_NAMES.has(selector) && !FORBIDDEN_SET.has(selector))) {
          unresolved.push(selector);
        }
      } else {
        matched.push(...matches);
      }
      continue;
    }
    if (selector.includes("*")) {
      const matches = registry.filter((name) => matchPattern(selector, name));
      if (matches.length === 0) unresolved.push(selector);
      matched.push(...matches);
    } else if (mode === "pi") {
      if (BUILTIN_TOOL_NAMES.has(selector) || registry.includes(selector) || FORBIDDEN_SET.has(selector)) {
        matched.push(selector);
      } else {
        unresolved.push(selector);
      }
    } else if (!FORBIDDEN_SET.has(selector) && !BUILTIN_TOOL_NAMES.has(selector) && selector !== CONTACT_SUPERVISOR_TOOL) {
      if (registry.includes(selector)) matched.push(selector);
      else unresolved.push(selector);
    }
  }
  return matched;
}

/**
 * 计算子代理可用工具并返回未解析的 MCP 选择器。
 * mcp:<server> 前缀会按父会话工具注册表展开成实际的 mcp__<server>__* 工具；
 * 定义允许的工具基础上追加 extraTools，之后统一剔除 denyTools 与 FORBIDDEN_SUBAGENT_TOOLS。
 */
export function resolveSubagentToolsDetailed(
  def: SubagentDefinition,
  parentActiveTools: readonly string[],
  availableTools: readonly string[] = parentActiveTools,
  extraTools: readonly string[] = [],
): SubagentToolResolution {
  const registry = [...new Set([...availableTools, ...parentActiveTools])];
  const unresolved: string[] = [];
  const base = def.inheritTools
    ? (def.tools && def.tools.length > 0
      ? resolveToolSelectors(def.tools, registry, "inherit", unresolved, parentActiveTools)
      : [...parentActiveTools])
    : (def.tools && def.tools.length > 0
      ? resolveToolSelectors(def.tools, registry, "pi", unresolved)
      : [...DEFAULT_SUBAGENT_TOOLS]);

  const extra = resolveToolSelectors(extraTools, registry, "pi", unresolved);
  const denied = buildDenyMatcher(def.denyTools);

  const selected = [...new Set([...base, ...extra])].filter((name) => !denied(name) && !FORBIDDEN_SET.has(name));
  // 显式技能按旧 pi-subagents 的语义需要读工具加载技能文件；未声明且未被拒绝时补上 read。
  if (def.skills.length > 0 && !selected.includes("read") && !denied("read") && !FORBIDDEN_SET.has("read")) {
    selected.push("read");
  }
  return { tools: selected, unresolved: [...new Set(unresolved)] };
}

/**
 * ACP 后端的宿主侧工具：使用定义里 tools 明确声明的选择器，并支持按次追加 extraTools；
 * 永远不补默认只读工具，剔除 pi 内建读写/shell 工具（远程 agent 自带这些能力）与
 * 递归/恢复/停止/编排工具；contact_supervisor 始终追加，用于远程 agent 向父会话发消息。
 */
export function resolveAcpHostToolsDetailed(
  def: SubagentDefinition,
  availableTools: readonly string[],
  extraTools: readonly string[] = [],
): SubagentToolResolution {
  const registry = [...new Set(availableTools)];
  const unresolved: string[] = [];
  const base = resolveToolSelectors([...(def.tools ?? []), ...extraTools], registry, "acp", unresolved);
  const denied = buildDenyMatcher(def.denyTools);
  const selected = [...new Set(base)].filter((name) =>
    !denied(name) && !FORBIDDEN_SET.has(name) && !BUILTIN_TOOL_NAMES.has(name));
  if (!selected.includes(CONTACT_SUPERVISOR_TOOL)) selected.push(CONTACT_SUPERVISOR_TOOL);
  return { tools: selected, unresolved: [...new Set(unresolved)] };
}

/** 兼容旧调用：只返回解析后的工具名列表。 */
export function resolveSubagentTools(
  def: SubagentDefinition,
  parentActiveTools: readonly string[],
  availableTools: readonly string[] = parentActiveTools,
  extraTools: readonly string[] = [],
): string[] {
  return resolveSubagentToolsDetailed(def, parentActiveTools, availableTools, extraTools).tools;
}
