import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

/** 定义名只允许小写字母、数字、下划线和短横线，便于作为工具参数与 UI 标识。 */
export const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** 子代理默认的只读工具集；与 btw 一致，不继承主会话时只给读能力。 */
export const DEFAULT_SUBAGENT_TOOLS = ["read", "grep", "find", "ls"] as const;

/** pi 内建工具名；不受父会话当前激活状态限制，子会话会自行创建。 */
export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read", "bash", "edit", "write", "grep", "find", "ls", "powershell",
]);

/** 无论定义里怎么写都不能交给子代理的工具：防止递归派发与通过 codemode/tool_search 间接触达父会话工具。 */
export const FORBIDDEN_SUBAGENT_TOOLS = ["subagent", "subagent_list", "subagent_resume", "subagent_stop", "codemode", "tool_search"] as const;

const FORBIDDEN_SET = new Set<string>(FORBIDDEN_SUBAGENT_TOOLS);
const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export type SubagentSystemPromptMode = "append" | "replace";
export type SubagentDefaultContext = "fresh";
export type SubagentTransport = "pi" | "acp";

/** ACP 外部命令后端的启动配置：argv 直接交给 spawn，不经过 shell。 */
export interface SubagentAcpConfig {
  command: string;
  args: string[];
  /** ACP 会话 cwd；null 表示使用本次派发的工作目录。相对路径在派发时基于派发目录解析。 */
  cwd: string | null;
  /** 附加到子进程环境变量的键值对；不会打印，也不会继承主进程的其他环境变量。 */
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
  /** 定义声明的技能名（旧 pi-subagents 的 skill/skills 字段，仅 pi 后端生效），加载后注入子代理提示或过滤继承技能。 */
  skills: string[];
  /** 覆盖思考等级（仅 pi 后端生效）；null 表示沿用主会话当前思考等级。 */
  thinking: ThinkingLevel | null;
  /** 正文如何进入系统提示：append 追加到默认提示后，replace 替换成定义正文（pi 与 ACP 都支持）。 */
  systemPromptMode: SubagentSystemPromptMode;
  /** 旧字段（仅 pi 后端生效）：true 继承标准项目上下文文件，false 不注入；null 表示未声明，回落到 agentsMd 规则。 */
  inheritProjectContext: boolean | null;
  /** 旧字段（仅 pi 后端生效）：true 继承主会话可用技能；false 只注入定义里显式列出的 skills。 */
  inheritSkills: boolean;
  /** 目前只支持 fresh（独立空上下文）；fork 会被拒绝（pi 后端语义，ACP 忽略）。 */
  defaultContext: SubagentDefaultContext;
  /** 该定义的单次运行超时（毫秒）；null 表示使用扩展全局默认（5 小时或 BEARBOT_SUBAGENT_TIMEOUT_MS）。 */
  timeoutMs: number | null;
  /** pi：当前同进程 pi AgentSession（默认）；acp：通过外部命令启动 ACP agent。 */
  transport: SubagentTransport;
  /** transport 为 acp 时的外部命令配置；pi 后端为 null。 */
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
    tools: def.tools,
    denyTools: def.denyTools,
    transport: def.transport,
    timeoutMs: def.timeoutMs,
  };
  if (def.transport === "acp") {
    return {
      ...base,
      acp: def.acp
        ? { command: def.acp.command, argsCount: def.acp.args.length, envKeys: Object.keys(def.acp.env), cwd: def.acp.cwd }
        : null,
    };
  }
  return base;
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
  if (value === undefined || value === null || value === false) return [];
  return splitList(value);
}

const parseBool = (value: unknown, fallback: boolean): boolean | null => {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
};

const parseOptionalBool = (value: unknown): { value: boolean | null; error?: string } => {
  if (value === undefined || value === null) return { value: null };
  if (typeof value === "boolean") return { value };
  if (value === "true") return { value: true };
  if (value === "false") return { value: false };
  return { value: null, error: "必须是布尔值" };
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

  let transport: SubagentTransport = "pi";
  if (fm.transport !== undefined && fm.transport !== null) {
    if (fm.transport !== "pi" && fm.transport !== "acp") {
      return { error: `${path}: transport 必须是 pi 或 acp` };
    }
    transport = fm.transport;
  }
  let acpCommand: string | null = null;
  let acpArgs: string[] = [];
  let acpCwd: string | null = null;
  const acpEnv: Record<string, string> = {};
  if (transport === "acp") {
    if (typeof fm.command !== "string" || fm.command.trim() === "") {
      return { error: `${path}: transport: acp 需要非空 command（外部命令路径，按 argv 启动，不经过 shell）` };
    }
    if (/[\0\r\n]/.test(fm.command)) {
      return { error: `${path}: command 不能包含 NUL 或换行符` };
    }
    acpCommand = fm.command.trim();
    if (fm.args !== undefined && fm.args !== null) {
      if (!Array.isArray(fm.args) || fm.args.some((arg) => typeof arg !== "string")) {
        return { error: `${path}: args 必须是字符串数组（按 argv 传给 spawn，不经过 shell）` };
      }
      acpArgs = [...(fm.args as string[])];
    }
    if (fm.cwd !== undefined && fm.cwd !== null) {
      if (typeof fm.cwd !== "string" || fm.cwd.trim() === "" || fm.cwd.includes("\0")) {
        return { error: `${path}: cwd 必须是非空字符串` };
      }
      acpCwd = fm.cwd.trim();
    }
    if (fm.env !== undefined && fm.env !== null) {
      if (typeof fm.env !== "object" || Array.isArray(fm.env)) {
        return { error: `${path}: env 必须是字符串键值映射` };
      }
      for (const [key, value] of Object.entries(fm.env as Record<string, unknown>)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          return { error: `${path}: env 变量名不合法：${key}` };
        }
        if (typeof value !== "string") {
          return { error: `${path}: env.${key} 必须是字符串` };
        }
        acpEnv[key] = value;
      }
    }
  }
  const tools = splitList(fm.tools);
  if (fm.tools !== undefined && tools === null) return { error: `${path}: tools 必须是逗号分隔字符串或字符串数组` };
  const denyTools = splitList(fm.denyTools) ?? [];
  if (fm.denyTools !== undefined && splitList(fm.denyTools) === null) {
    return { error: `${path}: denyTools 必须是逗号分隔字符串或字符串数组` };
  }

  let skills: string[] = [];
  const rawSkills = fm.skills !== undefined ? fm.skills : fm.skill;
  if (rawSkills !== undefined && rawSkills !== null) {
    if (rawSkills === false) {
      skills = [];
    } else {
      const parsed = splitList(rawSkills);
      if (parsed === null) return { error: `${path}: skills 必须是逗号分隔字符串或字符串数组` };
      skills = parsed;
    }
  }

  let thinking: ThinkingLevel | null = null;
  if (fm.thinking !== undefined && fm.thinking !== null) {
    const rawThinking = fm.thinking === false || fm.thinking === "false" ? "off" : fm.thinking;
    if (typeof rawThinking !== "string" || !THINKING_LEVELS.includes(rawThinking.trim() as ThinkingLevel)) {
      return { error: `${path}: thinking 必须是 ${THINKING_LEVELS.join(", ")} 之一` };
    }
    thinking = rawThinking.trim() as ThinkingLevel;
  }

  const rawPromptMode = fm.systemPromptMode;
  let systemPromptMode: SubagentSystemPromptMode = "append";
  if (rawPromptMode !== undefined && rawPromptMode !== null) {
    if (rawPromptMode !== "append" && rawPromptMode !== "replace") {
      return { error: `${path}: systemPromptMode 必须是 append 或 replace` };
    }
    systemPromptMode = rawPromptMode;
  }

  const inheritProjectContext = parseOptionalBool(fm.inheritProjectContext);
  if (inheritProjectContext.error) return { error: `${path}: inheritProjectContext ${inheritProjectContext.error}` };

  let defaultContext: SubagentDefaultContext = "fresh";
  const rawDefaultContext = fm.defaultContext;
  if (rawDefaultContext !== undefined && rawDefaultContext !== null && rawDefaultContext !== false && rawDefaultContext !== "false") {
    if (rawDefaultContext === "fresh") {
      defaultContext = "fresh";
    } else if (rawDefaultContext === "fork") {
      return { error: `${path}: defaultContext: fork 不受支持，bearbot-subagent 只支持 fresh 独立上下文` };
    } else {
      return { error: `${path}: defaultContext 必须是 fresh（或省略）` };
    }
  }

  const inheritTools = parseBool(fm.inheritTools, false);
  if (inheritTools === null) return { error: `${path}: inheritTools 必须是布尔值` };
  if (transport === "acp" && inheritTools) {
    return { error: `${path}: transport: acp 不支持 inheritTools: true；ACP 子代理只暴露 tools 中明确声明的宿主侧工具` };
  }
  const agentsMd = parseBool(fm.agentsMd, true);
  if (agentsMd === null) return { error: `${path}: agentsMd 必须是布尔值` };
  const inheritSkills = parseBool(fm.inheritSkills, false);
  if (inheritSkills === null) return { error: `${path}: inheritSkills 必须是布尔值` };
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
      skills,
      thinking,
      systemPromptMode,
      inheritProjectContext: inheritProjectContext.value,
      inheritSkills,
      defaultContext,
      timeoutMs,
      transport,
      acp: transport === "acp" && acpCommand !== null ? { command: acpCommand, args: acpArgs, cwd: acpCwd, env: acpEnv } : null,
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

/** 旧 pi-subagents 的 MCP 工具选择器：mcp:<server> 或 mcp:<server>/<tool>。 */
export const MCP_SELECTOR_PREFIX = "mcp:";
export const isMcpToolSelector = (selector: string): boolean => selector.startsWith(MCP_SELECTOR_PREFIX);

const sanitizeMcpPart = (value: string): string => value.replace(/[^A-Za-z0-9_]/g, "_");
const sanitizeMcpToolPattern = (value: string): string => value.replace(/[^A-Za-z0-9_*]/g, "_");

const mcpServerPrefix = (server: string): string => `mcp__${sanitizeMcpPart(server)}__`;

function parseMcpSelector(selector: string): { server: string; tool: string } | null {
  if (!isMcpToolSelector(selector)) return null;
  const raw = selector.slice(MCP_SELECTOR_PREFIX.length).trim();
  if (raw === "") return null;
  const slash = raw.indexOf("/");
  const server = (slash === -1 ? raw : raw.slice(0, slash)).trim();
  const tool = slash === -1 ? "" : raw.slice(slash + 1).trim();
  if (server === "") return null;
  return { server, tool };
}

function mcpSelectorMatchesName(selector: string, name: string): boolean {
  const parsed = parseMcpSelector(selector);
  if (!parsed) return false;
  const prefix = mcpServerPrefix(parsed.server);
  if (!name.startsWith(prefix)) return false;
  if (parsed.tool === "" || parsed.tool === "*") return true;
  const toolName = name.slice(prefix.length);
  const toolPattern = sanitizeMcpToolPattern(parsed.tool);
  return toolPattern.includes("*") ? matchPattern(toolPattern, toolName) : toolPattern === toolName;
}

function expandMcpSelector(selector: string, registry: readonly string[]): string[] {
  const parsed = parseMcpSelector(selector);
  if (!parsed) return [];
  const prefix = mcpServerPrefix(parsed.server);
  const names = registry.filter((name) => name.startsWith(prefix));
  if (parsed.tool === "" || parsed.tool === "*") return names;
  const toolPattern = sanitizeMcpToolPattern(parsed.tool);
  if (toolPattern.includes("*")) return names.filter((name) => matchPattern(toolPattern, name.slice(prefix.length)));
  const exact = `${prefix}${toolPattern}`;
  return names.filter((name) => name === exact);
}

const buildDenyMatcher = (denyTools: readonly string[]): ((name: string) => boolean) => {
  const patterns = [...denyTools];
  return (name: string): boolean =>
    patterns.some((pattern) => isMcpToolSelector(pattern) ? mcpSelectorMatchesName(pattern, name) : matchPattern(pattern, name));
};

/**
 * 解析按次追加的 extraTools：pi 与 ACP 共用同一套选择器语义（精确名、通配、mcp:<server>），
 * ACP 模式只跳过宿主内建工具，递归/恢复/停止/编排工具随后统一剔除。
 */
function resolveExtraToolSelectors(
  extraTools: readonly string[],
  registry: readonly string[],
  allowBuiltins: boolean,
  unresolved: string[],
): string[] {
  const extra: string[] = [];
  for (const rawSelector of extraTools) {
    const selector = rawSelector.trim();
    if (selector === "") continue;
    if (isMcpToolSelector(selector)) {
      const matches = expandMcpSelector(selector, registry);
      if (matches.length === 0) unresolved.push(selector);
      extra.push(...matches);
    } else if (selector.includes("*")) {
      const matches = registry.filter((name) => matchPattern(selector, name));
      if (matches.length === 0) unresolved.push(selector);
      extra.push(...matches);
    } else if (allowBuiltins) {
      if (BUILTIN_TOOL_NAMES.has(selector) || registry.includes(selector) || FORBIDDEN_SET.has(selector)) {
        extra.push(selector);
      } else {
        unresolved.push(selector);
      }
    } else if (FORBIDDEN_SET.has(selector) || BUILTIN_TOOL_NAMES.has(selector) || selector === CONTACT_SUPERVISOR_TOOL) {
      // ACP 模式不暴露宿主内建与编排工具，contact_supervisor 始终由解析器补在末尾。
      continue;
    } else if (registry.includes(selector)) {
      extra.push(selector);
    } else {
      unresolved.push(selector);
    }
  }
  return extra;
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
  const base: string[] = [];

  if (def.inheritTools) {
    if (def.tools && def.tools.length > 0) {
      const nonMcpPatterns = def.tools.filter((pattern) => !isMcpToolSelector(pattern));
      const mcpSelectors = def.tools.filter(isMcpToolSelector);
      for (const pattern of nonMcpPatterns) {
        const matches = parentActiveTools.filter((name) => matchPattern(pattern, name));
        if (matches.length === 0) {
          if (pattern.includes("*") || (!BUILTIN_TOOL_NAMES.has(pattern) && !FORBIDDEN_SET.has(pattern))) {
            unresolved.push(pattern);
          }
          continue;
        }
        base.push(...matches);
      }
      for (const selector of mcpSelectors) {
        const matches = expandMcpSelector(selector, registry);
        if (matches.length === 0) unresolved.push(selector);
        base.push(...matches);
      }
    } else {
      base.push(...parentActiveTools);
    }
  } else if (def.tools && def.tools.length > 0) {
    for (const selector of def.tools) {
      if (isMcpToolSelector(selector)) {
        const matches = expandMcpSelector(selector, registry);
        if (matches.length === 0) unresolved.push(selector);
        base.push(...matches);
      } else if (selector.includes("*")) {
        const matches = registry.filter((name) => matchPattern(selector, name));
        if (matches.length === 0) unresolved.push(selector);
        base.push(...matches);
      } else if (BUILTIN_TOOL_NAMES.has(selector) || FORBIDDEN_SET.has(selector)) {
        base.push(selector);
      } else if (registry.includes(selector)) {
        base.push(selector);
      } else {
        unresolved.push(selector);
      }
    }
  } else {
    base.push(...DEFAULT_SUBAGENT_TOOLS);
  }

  const extra = resolveExtraToolSelectors(extraTools, registry, true, unresolved);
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
  const base: string[] = [];
  for (const selector of def.tools ?? []) {
    if (isMcpToolSelector(selector)) {
      const matches = expandMcpSelector(selector, registry);
      if (matches.length === 0) unresolved.push(selector);
      base.push(...matches);
    } else if (selector.includes("*")) {
      const matches = registry.filter((name) => matchPattern(selector, name));
      if (matches.length === 0) unresolved.push(selector);
      base.push(...matches);
    } else if (BUILTIN_TOOL_NAMES.has(selector) || FORBIDDEN_SET.has(selector) || selector === CONTACT_SUPERVISOR_TOOL) {
      continue;
    } else if (registry.includes(selector)) {
      base.push(selector);
    } else {
      unresolved.push(selector);
    }
  }
  base.push(...resolveExtraToolSelectors(extraTools, registry, false, unresolved));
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
