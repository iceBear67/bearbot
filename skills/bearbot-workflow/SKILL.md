---
name: bearbot-workflow
description: 在 bearbot 主会话中使用 workflow_run 与 workflow_resume 编写多阶段 JavaScript 编排脚本协调后台子代理时使用。说明工具参数、QuickJS 沙箱约束、全局对象 wf 与阶段对象 p 的完整接口、返回结构、并发与配额规则、动态派发与审查修复循环范例、产物读取以及检查点恢复写法。
---

# bearbot 多阶段工作流编排

`bearbot-workflow` 是 bearbot 内置扩展，允许主会话通过 `workflow_run` 提交一段 JavaScript 编排脚本，在独立的 QuickJS WASM 沙箱中按阶段调度 `bearbot-subagent` 的后台子代理；其他扩展也可以通过 `/opt/bearbot/sdk/index.ts` 的 `submitWorkflow(pi, request)`（底层事件 `bearbot-workflow:submit`）程序化提交工作流并直接等待结果句柄，从主会话回路卸载后台编排（用法见技能 `bearbot-extension-dev` 第 7 节）。

## 1. 适用场景与基本流程

- **适用场景**：需要分阶段推进任务、依据前序子代理输出动态决定后续派发数量与内容、按受控并发度批量执行子代理、执行审查与修复循环，或希望中途失败后从已完成阶段检查点恢复。
- **单次任务直接用 `subagent`**：只需要派发单个独立后台任务时，直接调用 `subagent`，无需套一层工作流。
- **标准步骤**：
  1. 先调用 `subagent_list` 确认当前可用的子代理定义名称（`agent` 字段必须匹配已加载定义）。
  2. 调用 `workflow_run` 提交编排脚本。调用阶段会同步检查脚本大小与 JavaScript 语法，通过后立即返回 `workflowId` 并在后台执行。
  3. **不要轮询等待**：不要反复调用 `workflow_status`、`workflow_list` 或 `sleep` 等待结束。工作流进入完成、失败或超时终态时，会把完整报告写入工作区 `workflow-out/<workflowId>.md`，并以 `kind="prompt"` 回合自动唤醒主会话，`role` 继承启动或恢复时的回合角色（`admin` 回合为 `admin`，成员等其余情况与旧记录回落 `member`）。
  4. 中途按需查询进度用 `workflow_status` / `workflow_list`，人工中止用 `workflow_cancel`（取消时同步停止关联子代理且不发送完成通知），中断后继续用 `workflow_resume`。

## 2. 工具清单与参数

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `workflow_run` | 启动新工作流 | `name`（必填，1–80 字符）、`script`（必填，JS 异步函数体）、`input?`（可 JSON 序列化初始输入）、`model?`（本工作流内 `pi` 后端子代理的默认模型，格式 `<provider>/<modelId>` 或唯一 `<modelId>`，启动前同步校验）、`timeoutMs?`（总超时毫秒，默认 5 小时 `18000000`）、`maxSubagents?`（默认 32，硬上限 64）、`maxConcurrency?`（默认 4，不超过全局子代理并发上限） |
| `workflow_list` | 列出运行中与最近保留的最多 20 条工作流 | 无 |
| `workflow_status` | 查看单个工作流的阶段明细、当前待答复提问、历史提问记录、默认模型、关联子代理、最近日志、错误与产物路径 | `workflowId` |
| `workflow_reply` | 答复当前运行中工作流的待答复提问并让工作流从暂停点继续执行 | `workflowId`、`askId?`、`option?`（预设选项 `id` / `label` / 1-based 序号）、`answer?`（自由文本或补充说明）、`note?` |
| `workflow_cancel` | 取消运行中的工作流（含等待提问答复的工作流）并停止其运行中及排队中的子代理 | `workflowId`、`reason?` |
| `workflow_resume` | 基于已完成阶段检查点恢复失败、超时或已取消的工作流 | `workflowId`、`script?`（可选修正后的新脚本）、`fromPhase?`（清除该阶段及之后检查点并从该阶段重跑）、`model?`（可选覆盖原工作流默认模型；省略时沿用原记录）、`timeoutMs?` |

工作流、阶段、提问、子代理派发与恢复的 `timeoutMs` 均为 `1` 至 `2147483647` 之间的整数（毫秒），超限立即报错。启动工作流时省略总超时会读取 `BEARBOT_WORKFLOW_TIMEOUT_MS`，超限时报错，缺失或不符合正整数格式时默认 5 小时。恢复工作流时省略总超时会重新校验原记录的值；旧值超限时需显式传入有效的 `timeoutMs`。

子代理会话内禁止调用以上全部工具，不能递归启动或操作工作流。

## 3. 沙箱运行时与约束

- **执行形式**：`script` 按 `(async () => { <script> })()` 包裹并以严格模式运行，支持顶层 `await` 与 `return`。
- **资源限制**：
  - 脚本源码上限 `64 KiB`。
  - 沙箱内存上限 `32 MiB`，调用帧空间上限 `256 KiB`。
  - 单次同步执行切片上限 `2000 ms`，死循环或长时间纯同步计算会被中断；等待子代理或 `wf.sleep` 期间挂起在 Promise 上，不计入同步切片耗时。
- **隔离限制**：
  - 禁用 `eval()` 以及 `Function`、`AsyncFunction`、`GeneratorFunction`、`AsyncGeneratorFunction` 构造函数动态求值。
  - 没有文件系统、网络、环境变量、子进程或 Node 全局对象，只暴露 `wf` 与轻量 `console`。
- **数据体积与序列化**：
  - 每个 `wf.phase(...)` 的返回值以及整个脚本最终 `return` 值都必须可 JSON 序列化，且序列化后不超过 `256 KiB`。
  - 返回给沙箱的子代理 `summary` 超过 `64 KiB` 时会保留尾部并截断，同时标记 `summaryTruncated: true`；完整内容可通过 `wf.readArtifact(result.artifactPath)` 分段读取。
- **阶段规则**：
  - 所有子代理派发与恢复必须在 `wf.phase(...)` 回调内完成。
  - 禁止在阶段内部嵌套调用 `wf.phase(...)`。

## 4. `wf` 与阶段对象 `p` 接口参考

### 全局只读对象 `wf`

| 属性 / 方法 | 说明 |
|---|---|
| `wf.id` | 当前工作流 ID（`wf-...`） |
| `wf.name` | 工作流名称 |
| `wf.input` | `workflow_run` 传入的初始输入（未传时为 `null`） |
| `wf.model` | 当前工作流的默认模型（规范化的 `<provider>/<modelId>`；未设置时为 `null`） |
| `wf.memory` | 默认纯文本共享记忆存储（名称 `"default"`，持久化并随 `workflow_resume` 保留），提供 `name`（当前默认存储名）、`read()`、`append(text)`、`write(text)`、`clear()`、`use(storeName)`（切换默认存储并返回句柄）、`store(storeName)`（获取指定存储句柄，不切换默认存储）、`stores()`（列出存储名） |
| `await wf.agents()` | 返回当前可用子代理定义公开摘要数组（`name`、`description`、`model`、`transport`、`tools`、`denyTools`、`timeoutMs` 等） |
| `await wf.phase(name, [options], async (p) => { ... })` | 执行一个命名阶段并保存检查点。`options` 可选 `{ timeoutMs?, maxSubagents?, memoryStore? }`。同名阶段多次执行时，阶段键 `p.key` 自动编号为 `name`、`name#2`、`name#3`…… |
| `await wf.ask(request)` | 在当前 pi 进程内向主会话提问并挂起等待 `workflow_reply` 答复（不注册新阶段，等待时间计入运行时间，保留已启动子代理与检查点），收到答复后返回 `AskResult` |
| `wf.parseJson(text)` | 从纯 JSON、Markdown 代码块（` ```json ... ``` `）或混排文本中提取并解析 JSON，失败抛出错误 |
| `wf.truncate(text, maxChars)` | 按字符数截断文本，便于控制传给下一阶段子代理的上下文长度 |
| `await wf.readArtifact(artifactPath, { offset?, maxBytes? })` | 分段读取本工作流已产生子代理的产物文件（`subagent-out/<runId>.md`），返回 `{ content, truncated }`；单次 `maxBytes` 默认 `64 KiB`、上限 `128 KiB`；拒绝读取非本工作流子代理产物路径 |
| `await wf.sleep(ms)` | 等待指定毫秒（`0` 到 `60000`），工作流取消时会立即中断 |
| `wf.log(message, data?)` | 写入工作流日志并上报 Web UI（`console.log` / `console.warn` / `console.error` 也会记入工作流日志） |

### 阶段对象 `p`

| 属性 / 方法 | 说明 |
|---|---|
| `p.name` | 阶段名称 |
| `p.key` | 阶段检查点键（首次出现等于 `p.name`，重复出现为 `${p.name}#2` 等） |
| `p.index` | 当前阶段序号（从 `0` 开始） |
| `p.previousRuns` | 仅在恢复未完成阶段时非空：上次该阶段已运行的子代理快照数组（含 `runId`、`agent`、`label`、`status`、`artifactPath`、`summaryPreview`、`error`、`resumable`、`turns`、`toolCalls`、`totalTokens`、`resumeCount`） |
| `p.memory` | 本阶段绑定的共享记忆存储句柄（`name`、`read()`、`append(text)`、`write(text)`、`clear()`），优先使用阶段 `options.memoryStore`，否则继承工作流当前默认存储 |
| `await p.spawn(spec)` | 派发单个子代理并等待结束，返回 `SubagentResult` |
| `await p.start(spec)` | 等待获得并发名额，启动单个子代理后返回任务句柄 `{ runId, agent, label?, model?, wait(), steer(msg), stop(reason?) }`，无需等待任务完成 |
| `await p.spawnAll(specs, { concurrency?, failFast? })` | 批量派发并按原顺序返回 `SubagentResult[]`；`concurrency` 受工作流 `maxConcurrency` 上限约束；`failFast: true` 时首个失败会中止同批次其余子代理 |
| `await p.resume(runId, promptOrOpts?)` | 阻塞恢复指定子代理（支持直接传入提示词字符串，或对象 `{ instruction?, model?, timeoutMs?, allowFailure? }`；支持恢复本工作流或其他已结束/失败/超时/停止的子代理，运行中子代理拒绝恢复；`completed` 状态需传非空提示词；自动继承当前阶段共享记忆） |
| `await p.startResume(runId, promptOrOpts?)` | 等待获得并发名额，恢复指定子代理后返回任务句柄 `{ runId, agent, label?, model?, wait(), steer(msg), stop(reason?) }`，无需等待任务完成 |
| `await p.ask(request)` | 在当前阶段内向主管提问并等待答复（同 `wf.ask`，自动关联当前阶段并受阶段超时约束，阶段保持 `running` 且不中断已启动子代理） |
| `p.log(message, data?)` | 写入带阶段名称标记的工作流日志 |

### 扩展注册的自定义沙盒方法

其他扩展可通过 `/opt/bearbot/sdk/index.ts` 的 `registerWorkflowMethod(pi, definition)` 向 `wf` 或阶段对象 `p` 注入额外的只读同步/异步方法（例如 `wf.<name>(...)`、`wf.<namespace>.<name>(...)` 或 `p.<name>(...)`，注册用法见技能 `bearbot-extension-dev` 第 7 节）。当存在已注册方法时，主会话系统提示中的 `<workflow_custom_methods>` 段落会列出当前可用的调用路径、签名、说明与所属扩展；传入参数与返回值均须可 JSON 序列化。

### 向主管提问：`wf.ask(request)` / `p.ask(request)` 参数与返回值

当工作流中途需要方案决策、高风险操作确认或补充约束时，直接调用 `await wf.ask(...)` 或 `await p.ask(...)`，无需抛异常走 `workflow_resume`：

```js
const choice = await p.ask({
  question: "检测到两种可行方案，选哪个？",       // 必填（最多 2000 字符）
  options: [                                       // 可选（最多 12 项；支持字符串或对象）
    { id: "opt-a", label: "方案 A", description: "改动小" },
    { id: "opt-b", label: "方案 B", description: "统一重构" },
  ],
  context: "当前影响 3 个模块...",                 // 可选（最多 8000 字符）
  allowFreeText: true,                             // 可选，默认 true；false 时须匹配预设选项
  timeoutMs: 1800000,                              // 可选：本次提问独立超时（毫秒）
  onTimeout: "fail",                               // 可选："fail"（默认抛错）| "default"（返回 defaultAnswer）| "return"（返回 timedOut: true）
  defaultAnswer: "opt-a",                          // onTimeout 为 "default" 时必填
});
```

返回的 `AskResult` 对象：

```js
{
  askId: "a1b2c3d4",
  answered: true,             // 正常答复为 true；超时回退时为 false
  timedOut: false,
  answer: "方案 A",           // 选中选项时为选项 label，否则为自由文本
  selectedOption: { id: "opt-a", label: "方案 A", description: "改动小" },
  note: "补充说明...",        // 选中选项时若附带补充说明则填充
  source: "tool",             // "tool" | "timeout"
  answeredAt: 1735000000000
}
```

权限、通知与生命周期规则：
- 提问完全发生在 `pi` 进程内，同一时刻单个工作流仅允许存在一个待答复提问。
- 发起提问时沿用工作流继承的 `role` 与 `origin` 通过 `bearbot.prompt` 唤醒主会话（主会话可直接决策调用 `workflow_reply`，或向用户转述等待回复后再调用 `workflow_reply`），并在后续主会话回合注入 `<workflow-pending-asks>` 摘要提醒。
- `admin` 角色工作流的待答复提问仅对 `admin` 回合可见且仅允许 `admin` 回合调用 `workflow_reply`；`member` 角色工作流的提问允许 `admin` 或 `member` 回合答复（`member` 回合受分类器检查）；子代理会话禁止调用 `workflow_reply`。
- 提问挂起仅存在于当前 `pi` 进程内存中；取消或进程重启时按普通运行中工作流中止为 `cancelled` 并保留已完成阶段检查点，重启后可使用 `workflow_resume` 从检查点继续。

### `spec` 与 `SubagentResult` 结构

`p.spawn`、`p.start`、`p.spawnAll` 的单项参数 `spec`：

```js
{
  agent: "coder",            // 必填：subagent_list 中的定义名
  task: "完整独立的任务说明",   // 必填：子代理不继承主会话上下文，需给出必要文件路径与要求
  label: "module-a",         // 可选：在 Web UI 与报告中标识该子代理
  model: "openai/gpt-5",     // 可选：按次覆盖 pi 后端模型（<provider>/<modelId> 或唯一 <modelId>）；ACP 子代理显式传此项会报错
  timeoutMs: 600000,         // 可选：覆盖本次子代理超时（毫秒）
  extraTools: ["mcp:docs"],  // 可选：按次追加允许工具，仍受定义 denyTools 与禁止工具约束
  memoryStore: "branch-a",   // 可选：覆盖本次子代理绑定的共享记忆存储名（不填则继承阶段或工作流默认存储）
  allowFailure: false        // 可选：默认 false（子代理未 completed 时抛错）；设为 true 时返回 ok: false 的结果对象供脚本自行分支处理
}
```

### 工作流子代理内置工具（共享记忆与工作流中止）

由工作流启动或恢复的所有子代理（`pi` 与 `acp` 后端均支持）都会自动附带 `<workflow-context>` 提示并注入以下三个工具：

- `workflow_memory_read({})`：读取当前绑定共享记忆存储中的全部文本，方便查看其他子代理做过的决定与失败尝试，避免反复试错循环。
- `workflow_memory_write({ content, mode?: "append" | "replace" })`：写入当前绑定共享记忆存储。默认 `append` 模式自动附带时间戳与代理标识小节头，避免覆盖其他子代理记录；`replace` 模式整篇替换（传空字符串可清空）。子代理只能读写宿主绑定给自己的单个存储，无法越权访问其他隔离存储。
- `workflow_abort({ reason, details? })`：遇到无法自行解决的阻塞性异常、前提矛盾或需要主管介入决策时，立即中止整个当前工作流、停止同工作流的其他运行中与排队中子代理（不可被脚本 `try/catch` 或 `allowFailure: true` 绕过），保留已完成阶段检查点并将异常原因与详情反馈给主管。

共享记忆存储按 `workflowId` 隔离，默认存在 `"default"`，每个存储以纯文本文件保存在 `<agentDir>/workflow-runs/<workflowId>.memory/<storeName>.md`（单工作流最多 32 个存储、单存储上限 `256 KiB`），`workflow_resume` 恢复后保留已有内容。存储解析优先级为：`单次 spec.memoryStore` > `阶段 options.memoryStore` > `工作流当前默认存储（wf.memory.use(...)，初始为 "default"）`。

模型选择优先级（仅 `pi` 后端）：`单次 spec.model / resume.model` > `workflow_run.model`（工作流默认模型） > `子代理定义 frontmatter model` > `主会话当前模型`。ACP 后端子代理自动忽略工作流默认 `model`，单次显式传入 `model` 时报错。

`SubagentResult` 返回对象字段：

```js
{
  ok: true,                  // status === "completed" 时为 true
  runId: "sa-...",
  agent: "coder",
  label: "module-a",
  model: "openai/gpt-5",     // pi 后端实际使用的 <provider>/<modelId>（ACP 后端为 undefined）
  status: "completed",       // "completed" | "failed" | "timed_out" | "stopped"
  summary: "...",            // 子代理最终输出（超过 64 KiB 时截断尾部）
  summaryTruncated: false,   // 为 true 时可调用 wf.readArtifact(artifactPath) 读取完整内容
  error: undefined,          // 失败、超时或停止时的错误说明
  artifactPath: "subagent-out/sa-....md",
  resumable: true,           // 已完成、失败、超时或停止时均为 true，可交给 p.resume(runId)（completed 需传 instruction）
  turns: 4,
  toolCalls: 12,
  totalTokens: 18500,
  resumeCount: 0
}
```

### 并发与配额

- 工作流内部子代理共享 `bearbot-subagent` 的全局并发名额（默认 `8`，环境变量 `BEARBOT_SUBAGENT_MAX_CONCURRENT` 可配，上限 `32`）。名额用尽时，子代理按请求顺序排队等待。
- `p.spawn`、`p.start`、`p.spawnAll` 的每个任务、`p.resume` 和 `p.startResume` 共用单个工作流的 `maxConcurrency`（默认 `4`）。每次派发或恢复占用一个名额，启动失败或子代理运行结束时释放。获得任务句柄后无需调用 `wait()`，后续脚本可以直接等待名额释放。`stop()` 会等待子代理停止并写入结果，然后返回；其他脚本无需再次调用 `wait()` 即可读到 `stopped`。
- 阶段返回、抛出异常、超时或工作流取消时，该阶段仍在排队的请求都会取消，仍在运行的子代理会被停止，阶段等待这些子代理结算并记录终态后再完成。总派发次数受 `maxSubagents`（默认 `32`，上限 `64`）限制，单阶段可用 `{ maxSubagents }` 进一步收紧。
- 主会话同时运行的工作流数量默认上限为 `4`（环境变量 `BEARBOT_WORKFLOW_MAX_RUNS` 可配，硬上限 `16`）。

## 5. 编排范例

### 范例 A：规划阶段 → 动态批量扇出 → 汇总验证

```js
// 阶段 1：让规划子代理产出结构化 JSON 任务清单
const plan = await wf.phase("plan", async (p) => {
  const res = await p.spawn({
    agent: "researcher",
    label: "planner",
    task: [
      `目标：${wf.input.goal}`,
      "请梳理需要独立修改的模块清单，最后只输出一个 JSON 代码块：",
      '{"tasks": [{"id": "mod-a", "files": ["src/a.ts"], "instruction": "..."}]}',
    ].join("\n"),
  });
  const parsed = wf.parseJson(res.summary);
  if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    throw new Error("规划结果缺少非空 tasks 数组");
  }
  return parsed;
});

// 阶段 2：按规划结果动态扇出，受控并发执行
const impl = await wf.phase("implement", { maxSubagents: 12 }, async (p) => {
  const results = await p.spawnAll(
    plan.tasks.map((t) => ({
      agent: "coder",
      label: t.id,
      task: `模块 ${t.id}，涉及文件：${t.files.join(", ")}\n要求：${t.instruction}`,
      allowFailure: true,
    })),
    { concurrency: 3 },
  );
  return results.map((r) => ({
    label: r.label,
    runId: r.runId,
    ok: r.ok,
    status: r.status,
    artifactPath: r.artifactPath,
    summary: wf.truncate(r.summary, 1500),
    error: r.error,
  }));
});

// 阶段 3：针对失败项尝试恢复，随后统一审查
const verify = await wf.phase("verify", async (p) => {
  const retried = [];
  for (const item of impl) {
    if (!item.ok) {
      p.log("恢复失败子代理", { label: item.label, runId: item.runId });
      const recovered = await p.resume(item.runId, {
        instruction: "请检查上次失败原因并完成剩余改动与测试。",
      });
      retried.push({ label: item.label, runId: recovered.runId, ok: recovered.ok });
    }
  }
  const review = await p.spawn({
    agent: "reviewer",
    label: "final-review",
    task: `请检查全部模块改动并运行测试。实现摘要：\n${JSON.stringify(impl, null, 2)}`,
  });
  let reviewText = review.summary;
  if (review.summaryTruncated) {
    const full = await wf.readArtifact(review.artifactPath, { maxBytes: 128 * 1024 });
    reviewText = full.content;
  }
  return { retried, reviewSummary: wf.truncate(reviewText, 4000) };
});

return { taskCount: plan.tasks.length, impl, verify };
```

### 范例 B：审查与修复循环

同名阶段在循环中会自动生成独立检查点键（`review`、`review#2`、`fix`、`fix#2`），中途中断后恢复不会丢失先前轮次的检查点：

```js
let lastReport = null;
for (let round = 1; round <= 3; round++) {
  const review = await wf.phase("review", async (p) => {
    const r = await p.spawn({
      agent: "reviewer",
      label: `review-r${round}`,
      task: '检查工作区当前改动并输出 JSON：{"passed": true/false, "issues": ["..."]}',
    });
    return wf.parseJson(r.summary);
  });
  lastReport = review;
  if (review.passed) {
    return { passed: true, rounds: round, report: review };
  }
  if (round < 3) {
    await wf.phase("fix", async (p) => {
      const r = await p.spawn({
        agent: "coder",
        label: `fix-r${round}`,
        task: `请逐项修复以下审查问题并验证：\n${review.issues.join("\n")}`,
      });
      return { runId: r.runId, summary: wf.truncate(r.summary, 2000) };
    });
  }
}
return { passed: false, rounds: 3, report: lastReport };
```

### 范例 C：使用 `p.start` 并发启动并按需引导或停止

此例需要至少两个可用的并发名额。若 `maxConcurrency` 为 `1`，第二次 `await p.start(...)` 会等到第一个任务结束，此时无法再向第一个任务发送引导消息。

```js
return await wf.phase("explore", async (p) => {
  const a = await p.start({ agent: "researcher", label: "path-a", task: "调研方案 A", allowFailure: true });
  const b = await p.start({ agent: "researcher", label: "path-b", task: "调研方案 B", allowFailure: true });
  await a.steer("补充给出兼容性与迁移成本评估");
  const [resA, resB] = await Promise.all([a.wait(), b.wait()]);
  return {
    a: { ok: resA.ok, summary: wf.truncate(resA.summary, 2000) },
    b: { ok: resB.ok, summary: wf.truncate(resB.summary, 2000) },
  };
});
```

## 6. 检查点与恢复写法约定

- **保持阶段产出精简且自包含**：恢复工作流时，已完成阶段不会重新执行回调函数，直接返回上次保存的阶段产出。后续阶段依赖的全部信息应通过前序 `wf.phase(...)` 的返回值传递，避免把关键状态只留在阶段回调函数内部副作用里。
- **利用 `p.previousRuns` 避免重复劳动**：某个阶段执行到一半失败或被取消，恢复进入该阶段时可通过 `p.previousRuns` 看到上次该阶段已经完成的子代理与中断的子代理；对 `status !== "completed"` 的条目可直接调用 `p.resume(run.runId)` 接续中断任务，对 `status === "completed"` 的条目也可按需传入 `instruction` 基于原上下文继续。
- **修改脚本或指定重跑起点**：如果原脚本逻辑有误，调用 `workflow_resume` 时传入修正后的 `script`；如果某个已完成阶段的产出需要重新生成，同时传入 `fromPhase`（填阶段名或阶段键，例如 `"implement"` 或 `"review#2"`），引擎会清除该阶段及之后的检查点并从此处继续执行。
- **角色与通知**：工作流记录持久化保存启动或恢复时的回合角色 `role`（旧记录缺省按 `member`），`workflow_resume` 以恢复时的当前回合角色更新记录；完成、失败或超时的唤醒回合使用该角色。
- **产物与排查**：完整阶段产出、关联子代理链接、错误与日志统一保存在工作区 `workflow-out/<workflowId>.md`；管理员也可在 Web UI 的「工作流」页面查看实时阶段时间线并跳转到对应子代理详情。
- **应用重启保护**：存在运行中或正在启动的工作流时，`bearbot_apply` 默认（`force: false`）会拒绝调用并列出运行中的 `workflowId`，提醒等待运行结束或管理好重启后的恢复（重启后通过 `workflow_resume` 从已完成阶段检查点继续）再传入 `force: true`。
