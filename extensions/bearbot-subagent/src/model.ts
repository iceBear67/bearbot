import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentTransport } from "./definitions.ts";

/**
 * 规范化模型规格字符串（支持 `<provider>/<modelId>` 或唯一 `<modelId>`）。
 * `undefined` 与 `null` 返回 `null`；非法类型、空白、包含空白/控制字符或首尾为 `/` 时报错。
 */
export function normalizeModelSpec(value: unknown, fieldName = "model"): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`${fieldName} 必须是字符串（如 <provider>/<modelId>）`);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new Error(`${fieldName} 不能为空字符串`);
  }
  if (/[\s\0-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${fieldName} 不能包含空白或控制字符：${trimmed}`);
  }
  const slash = trimmed.indexOf("/");
  if (slash === 0 || slash === trimmed.length - 1) {
    throw new Error(`${fieldName} 格式非法（应当为 <provider>/<modelId> 或 <modelId>）：${trimmed}`);
  }
  return trimmed;
}

/** 格式化已解析模型为 `<provider>/<id>` 规范引用。 */
export function formatModelRef(model: Pick<Model<Api>, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

/**
 * 在 `modelRegistry` 中按规范字符串查找唯一 chat 模型。
 * - 含 `/`：按首个 `/` 拆分为 `provider` 与 `modelId`，兼容 `modelId` 内部带 `/` 的服务商；
 * - 不含 `/`：按 `id` 精确匹配；唯一匹配返回，多服务商重名时报错并列出候选。
 */
export function resolveModelFromRegistry(
  rawSpec: string,
  modelRegistry: ExtensionContext["modelRegistry"] | undefined,
  fieldName = "model",
): Model<Api> {
  const spec = normalizeModelSpec(rawSpec, fieldName);
  if (spec === null) {
    throw new Error(`${fieldName} 不能为空`);
  }
  if (!modelRegistry) {
    throw new Error(`当前环境缺少 modelRegistry，无法解析模型：${spec}`);
  }
  const slash = spec.indexOf("/");
  if (slash > 0) {
    const provider = spec.slice(0, slash);
    const modelId = spec.slice(slash + 1);
    const found = modelRegistry.find(provider, modelId);
    if (!found) {
      throw new Error(`找不到模型 ${spec}（请确认服务商与模型 ID 已在模型注册表中配置）`);
    }
    return found;
  }
  const matches = modelRegistry.getAll().filter((m) => m.id === spec);
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    const candidates = matches.map((m) => formatModelRef(m)).join(", ");
    throw new Error(`模型 ${spec} 在多个服务商下存在重名，请使用 <provider>/<modelId> 明确指定：${candidates}`);
  }
  throw new Error(`找不到模型 ${spec}（请使用 <provider>/<modelId> 并确认已配置）`);
}

export interface ResolveSubagentModelInput {
  transport: SubagentTransport;
  /** 本次派发或恢复显式传入的 model 参数（最高优先级）。 */
  callModel?: string | null;
  /** 工作流级默认模型（优先级低于单次 callModel，高于定义 defModel；ACP 后端忽略）。 */
  workflowModel?: string | null;
  /** 子代理定义 frontmatter 的 model 字段（仅 pi 后端生效）。 */
  defModel?: string | null;
  /** 主会话当前模型（兜底）。 */
  fallbackModel: ExtensionContext["model"];
  modelRegistry: ExtensionContext["modelRegistry"] | undefined;
}

/**
 * 解析子代理生效模型：
 * - ACP 后端：单次显式传入 `callModel` 时直接报错；忽略工作流默认模型并返回 `undefined`。
 * - pi 后端：按 `callModel > workflowModel > defModel > fallbackModel` 解析；全部缺失时报错。
 */
export function resolveSubagentModel(input: ResolveSubagentModelInput): Model<Api> | undefined {
  const callSpec = normalizeModelSpec(input.callModel, "model");
  if (input.transport === "acp") {
    if (callSpec !== null) {
      throw new Error("ACP 后端子代理由外部命令自行管理模型，不支持通过 model 参数指定模型");
    }
    return undefined;
  }
  const workflowSpec = normalizeModelSpec(input.workflowModel, "workflow.model");
  const defSpec = normalizeModelSpec(input.defModel, "definition.model");
  const chosenSpec = callSpec ?? workflowSpec ?? defSpec;
  if (chosenSpec !== null) {
    return resolveModelFromRegistry(chosenSpec, input.modelRegistry, "model");
  }
  if (!input.fallbackModel) {
    throw new Error("agent 当前没有选择模型，无法派发或恢复 pi 子代理");
  }
  return input.fallbackModel;
}
