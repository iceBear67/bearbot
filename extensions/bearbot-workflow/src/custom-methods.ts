import type {
  Unsubscribe,
  WorkflowSandboxMethodContext,
  WorkflowSandboxMethodDefinition,
  WorkflowSandboxMethodScope,
} from "../../../sdk/index.ts";
import { errorMessage } from "../../shared/runtime-utils.ts";

const JS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const MAX_EXTENSION_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_SIGNATURE_LENGTH = 200;

export const WORKFLOW_RESERVED_NAMES: ReadonlySet<string> = new Set([
  "id",
  "name",
  "input",
  "model",
  "memory",
  "agents",
  "phase",
  "ask",
  "parseJson",
  "truncate",
  "readArtifact",
  "sleep",
  "log",
]);

export const PHASE_RESERVED_NAMES: ReadonlySet<string> = new Set([
  "name",
  "key",
  "index",
  "previousRuns",
  "memory",
  "spawn",
  "start",
  "spawnAll",
  "resume",
  "startResume",
  "ask",
  "log",
]);

export const JS_RESERVED_PROPERTY_NAMES: ReadonlySet<string> = new Set([
  "constructor",
  "__proto__",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
  "then",
]);

export interface WorkflowCustomMethodEntry {
  readonly extension: string;
  readonly namespace?: string;
  readonly name: string;
  readonly scope: WorkflowSandboxMethodScope;
  readonly description?: string;
  readonly signature?: string;
  readonly execute: (ctx: WorkflowSandboxMethodContext, ...args: unknown[]) => unknown | Promise<unknown>;
}

const includesWorkflow = (scope: WorkflowSandboxMethodScope): boolean => scope === "workflow" || scope === "both";
const includesPhase = (scope: WorkflowSandboxMethodScope): boolean => scope === "phase" || scope === "both";
const scopesOverlap = (a: WorkflowSandboxMethodScope, b: WorkflowSandboxMethodScope): boolean =>
  (includesWorkflow(a) && includesWorkflow(b)) || (includesPhase(a) && includesPhase(b));

export const formatCustomMethodLabel = (entry: Pick<WorkflowCustomMethodEntry, "namespace" | "name">): string =>
  entry.namespace ? `${entry.namespace}.${entry.name}` : entry.name;

function validateIdentifier(value: unknown, fieldName: string): string {
  if (typeof value !== "string") throw new Error(`${fieldName} 必须是字符串`);
  const trimmed = value.trim();
  if (!JS_IDENTIFIER_RE.test(trimmed)) {
    throw new Error(`${fieldName} 必须是合法的 JavaScript 标识符（1-64 字符）：${value}`);
  }
  if (JS_RESERVED_PROPERTY_NAMES.has(trimmed)) {
    throw new Error(`${fieldName} 不能使用保留属性名：${trimmed}`);
  }
  return trimmed;
}

function normalizeDefinition(raw: unknown): WorkflowCustomMethodEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("工作流自定义方法定义必须是对象");
  }
  const def = raw as Partial<WorkflowSandboxMethodDefinition>;
  if (typeof def.extension !== "string" || def.extension.trim() === "") {
    throw new Error("工作流自定义方法缺少非空的 extension 名称");
  }
  const extension = def.extension.trim();
  if (extension.length > MAX_EXTENSION_NAME_LENGTH) {
    throw new Error(`extension 名称长度不能超过 ${MAX_EXTENSION_NAME_LENGTH} 个字符`);
  }

  const name = validateIdentifier(def.name, "name");
  const namespace = def.namespace === undefined ? undefined : validateIdentifier(def.namespace, "namespace");

  const rawScope = def.scope ?? "workflow";
  if (rawScope !== "workflow" && rawScope !== "phase" && rawScope !== "both") {
    throw new Error(`scope 必须是 "workflow"、"phase" 或 "both"，收到了：${String(rawScope)}`);
  }

  let description: string | undefined;
  if (def.description !== undefined) {
    if (typeof def.description !== "string") throw new Error("description 如果提供，必须是字符串");
    const trimmed = def.description.trim();
    if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
      throw new Error(`description 长度不能超过 ${MAX_DESCRIPTION_LENGTH} 个字符`);
    }
    if (trimmed !== "") description = trimmed;
  }

  let signature: string | undefined;
  if (def.signature !== undefined) {
    if (typeof def.signature !== "string") throw new Error("signature 如果提供，必须是字符串");
    const trimmed = def.signature.trim();
    if (trimmed.length > MAX_SIGNATURE_LENGTH) {
      throw new Error(`signature 长度不能超过 ${MAX_SIGNATURE_LENGTH} 个字符`);
    }
    if (trimmed !== "") signature = trimmed;
  }

  if (typeof def.execute !== "function") {
    throw new Error("工作流自定义方法必须提供 execute 函数");
  }

  const topKey = namespace ?? name;
  if (includesWorkflow(rawScope) && WORKFLOW_RESERVED_NAMES.has(topKey)) {
    throw new Error(`工作流自定义方法不能覆盖内置属性 wf.${topKey}`);
  }
  if (includesPhase(rawScope) && PHASE_RESERVED_NAMES.has(topKey)) {
    throw new Error(`工作流自定义方法不能覆盖内置阶段属性 p.${topKey}`);
  }

  return {
    extension,
    ...(namespace === undefined ? {} : { namespace }),
    name,
    scope: rawScope,
    ...(description === undefined ? {} : { description }),
    ...(signature === undefined ? {} : { signature }),
    execute: def.execute,
  };
}

export class WorkflowCustomMethodRegistry {
  private readonly entries: WorkflowCustomMethodEntry[] = [];

  get size(): number {
    return this.entries.length;
  }

  register(raw: unknown): Unsubscribe {
    const entry = normalizeDefinition(raw);
    const topKey = entry.namespace ?? entry.name;

    for (const existing of this.entries) {
      if (!scopesOverlap(entry.scope, existing.scope)) continue;
      const existingTopKey = existing.namespace ?? existing.name;
      if (topKey !== existingTopKey) continue;

      if (!entry.namespace && !existing.namespace) {
        throw new Error(`工作流自定义方法 ${entry.name} 已被扩展 ${existing.extension} 注册`);
      }
      if (!entry.namespace || !existing.namespace) {
        throw new Error(
          `工作流自定义方法 ${formatCustomMethodLabel(entry)} 与扩展 ${existing.extension} 注册的 ${formatCustomMethodLabel(existing)} 在顶层属性 ${topKey} 上冲突`,
        );
      }
      if (entry.extension !== existing.extension) {
        throw new Error(
          `工作流自定义命名空间 ${entry.namespace} 已由扩展 ${existing.extension} 占用，扩展 ${entry.extension} 不能向其中注册方法`,
        );
      }
      if (entry.name === existing.name) {
        throw new Error(`工作流自定义方法 ${entry.namespace}.${entry.name} 已被扩展 ${existing.extension} 注册`);
      }
    }

    this.entries.push(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const idx = this.entries.indexOf(entry);
      if (idx >= 0) this.entries.splice(idx, 1);
    };
  }

  snapshot(): readonly WorkflowCustomMethodEntry[] {
    return Object.freeze(this.entries.slice());
  }

  clear(): void {
    this.entries.length = 0;
  }
}

export function sanitizeCustomMethodResult(value: unknown, methodLabel: string): unknown {
  if (value === undefined) return undefined;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(`自定义工作流方法 ${methodLabel} 的返回值必须可 JSON 序列化：${errorMessage(error)}`);
  }
  if (serialized === undefined) {
    throw new Error(`自定义工作流方法 ${methodLabel} 的返回值必须可 JSON 序列化`);
  }
  return JSON.parse(serialized) as unknown;
}

export function formatCustomMethodsPromptSection(entries: readonly WorkflowCustomMethodEntry[]): string | null {
  if (entries.length === 0) return null;
  const lines = [
    "以下扩展已向工作流沙箱注册自定义方法，可在 workflow_run 与 workflow_resume 的脚本中直接调用（参数与返回值须可 JSON 序列化）：",
  ];
  for (const entry of entries) {
    const label = formatCustomMethodLabel(entry);
    const callPath =
      entry.scope === "workflow"
        ? `wf.${label}`
        : entry.scope === "phase"
          ? `p.${label}`
          : `wf.${label} / p.${label}`;
    const sigPart = entry.signature ? ` ${entry.signature}` : "()";
    const descPart = entry.description ? `：${entry.description}` : "";
    lines.push(`- ${callPath}${sigPart}（扩展：${entry.extension}）${descPart}`);
  }
  return lines.join("\n");
}
