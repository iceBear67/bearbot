---
name: bearbot-subagent
description: 在 bearbot 中编写、管理、派发、引导、恢复与停止后台子代理时使用。说明子代理工具清单与参数、markdown 定义文件位置与全部 frontmatter 字段（pi 后端与外部 ACP 后端）、工具选择器与禁用规则、模型与超时优先级、角色与 classifier 权限约束、恢复与产物机制。
---

# bearbot 后台子代理指南

`bearbot-subagent` 是 bearbot 预装的原生后台子代理扩展，支持在独立会话中异步运行同进程 `pi` 子代理或外部命令启动的 ACP 子代理。

## 1. 适用场景与基本流程

- **适用场景**：需要独立上下文的后台单次任务（调研、代码修改、审查、调用外部 ACP 开发代理等），避免在主会话中占用上下文或阻塞当前回合。
- **多阶段编排改用 `workflow_run`**：如果需要按阶段串联多个子代理、依据前一阶段输出动态决定后续派发、受控批量并发或执行审查修复循环，请参考技能 `bearbot-workflow` 并使用 `workflow_run`。子代理自身不能派发、引导、恢复或停止其他子代理，也不能启动工作流。
- **标准步骤**：
  1. 先调用 `subagent_list` 查看当前可用的子代理定义（含后端类型、工具限制、加载错误）以及保留的可恢复运行。
  2. 如果需要新角色或调整工具、模型、系统提示，在 `<workspace>/.pi/agents/<名称>.md` 创建或修改定义文件（保存后下次调用 `subagent_list` / `subagent` 立即生效，无需重启 agent）。
  3. 调用 `subagent` 异步派发任务。子代理不继承主会话历史，必须在 `task` 中写清完整背景、目标文件路径、约束和期望输出格式。
  4. **不要轮询等待**：`subagent` 会立即返回 `runId`，后台进入完成、失败或超时终态后，完整结果写入工作区 `subagent-out/<runId>.md`，并以 `kind="prompt"` 回合自动通知主会话，`role` 继承该次运行的角色（派发或恢复时的回合为 `admin` 则为 `admin`，其余与旧记录为 `member`）；1.5 秒内同来源且同角色的多个完成结果会合并成一次通知，不同角色分开通知。
  5. 运行中需要补充或调整方向时调用 `subagent_steer`；需要提前中止时调用 `subagent_stop`（手动停止不发完成通知）；完成、失败、超时或停止后需要基于保留上下文继续时调用 `subagent_resume`（已完成运行必须传入非空 `instruction` 说明后续要求）。

## 2. 工具清单与参数

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `subagent_list` | 只读列出可用子代理定义、加载错误与最近最多 10 条可恢复运行（不返回 ACP `env` 值与 `args` 内容） | 无 |
| `subagent` | 异步派发后台子代理，立即返回 `runId` | `agent`（必填，定义名）、`task`（必填，完整独立的任务说明）、`model?`（按次覆盖 `pi` 后端模型，格式 `<provider>/<modelId>` 或唯一 `<modelId>`；ACP 后端传入会报错）、`timeoutMs?`（正整数毫秒，覆盖默认超时）、`extraTools?`（字符串数组，仅本次在定义允许工具基础上追加精确名、`*` 通配或 `mcp:` 选择器） |
| `subagent_steer` | 向运行中的子代理发送实时引导指令，立即返回（`pi` 后端调用会话 `steer()`；ACP 后端取消当前轮次并在同一会话发送新指示继续） | `runId`（`sa-…` 或 `subagent-sa-…`）、`message`（引导指令） |
| `subagent_stop` | 停止运行中的子代理，保留会话、上下文与工作区改动（不发完成通知） | `runId`（`sa-…` 或 `subagent-sa-…`） |
| `subagent_resume` | 基于保留的会话与运行记录继续执行 `completed`、`failed`、`timed_out` 或 `stopped` 的子代理，立即返回 | `runId`（支持 `sa-…`、`subagent-sa-…` 或保留的 `subagent-*.jsonl` 路径）、`instruction?`（恢复 `completed` 运行时必填，说明基于原上下文的后续要求；恢复中断运行时可选）、`model?`（可选覆盖本次 `pi` 后端模型；ACP 后端传入会报错）、`timeoutMs?`（可选本次超时毫秒） |

- 单个进程内全局同时运行的子代理默认上限为 `8`（环境变量 `BEARBOT_SUBAGENT_MAX_CONCURRENT` 可配，硬上限 `32`）。独立派发或恢复超过上限时直接报错；工作流内派发的子代理则共用同一全局配额并排队等待。
- `completed` 状态的运行支持通过 `subagent_resume` 传入非空 `instruction` 继承原上下文继续推进后续工作；若需要全新隔离上下文执行无关任务，则重新调用 `subagent`。

## 3. 定义文件位置与格式

定义文件是带 YAML frontmatter 的 Markdown 文件，正文为系统提示（可为空）：

- 工作区定义：`<workspace>/.pi/agents/*.md`（推荐，随工作区保存）
- 全局定义：`<agentDir>/agents/*.md`
- 同名定义以工作区覆盖全局；单文件解析出错时仅记入 `subagent_list` 的错误列表，不影响其他定义；未知 frontmatter 字段会被忽略。

### 完整 Frontmatter 字段

| 字段 | 类型 | 默认值 | 适用后端 | 说明 |
|---|---|---|---|---|
| `name` | 字符串 | 文件名（不含 `.md`） | `pi` / `acp` | 必须匹配 `^[a-z0-9][a-z0-9_-]{0,63}$` |
| `description` | 字符串 | 必填 | `pi` / `acp` | 非空简述，展示在 `subagent_list` 中 |
| `tools` | 逗号分隔字符串或字符串数组 | 省略 | `pi` / `acp` | 允许工具白名单，支持精确名、`*` 通配与 `mcp:` 选择器 |
| `denyTools` | 逗号分隔字符串或字符串数组 | `[]` | `pi` / `acp` | 永远剔除的工具选择器（优先级高于 `tools`、`inheritTools` 与 `extraTools`） |
| `inheritTools` | 布尔 | `false` | `pi` | 为 `true` 时以主会话当前 active 工具为候选（若同时写 `tools` 则按其过滤）；`acp` 下设为 `true` 会报错 |
| `model` | 字符串 | 沿用上层或主会话 | `pi` | 默认模型（`<provider>/<modelId>` 或唯一 `<modelId>`）；`acp` 下声明会报错 |
| `thinking` | 枚举或 `false` | 沿用主会话 | `pi` | 思考等级：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`（`false` 等价 `off`） |
| `systemPromptMode` | `append` / `replace` | `append` | `pi` / `acp` | `append` 追加到默认系统提示之后；`replace` 用正文替换默认系统提示 |
| `agentsMd` | 布尔 | `true` | `pi` | 未声明 `inheritProjectContext` 时，是否注入 `<workspace>/AGENTS.md` |
| `inheritProjectContext` | 布尔 | 沿用 `agentsMd` | `pi` | 显式控制是否通过资源加载器继承标准项目上下文文件；`false` 关闭全部项目上下文 |
| `skills` / `skill` | 逗号分隔字符串或字符串数组 | `[]` | `pi` | 显式注入指定技能（名称、描述与 `SKILL.md` 路径），找不到时告警继续；配置后若未声明 `read` 且未拒绝则自动补上 `read` |
| `inheritSkills` | 布尔 | `false` | `pi` | 为 `true` 时继承主会话可用技能 |
| `defaultContext` | `fresh` | `fresh` | `pi` | 仅支持 `fresh` 独立空上下文；写 `fork` 会报错拒绝 |
| `timeoutMs` | 正整数（毫秒） | `18000000`（5 小时） | `pi` / `acp` | 该定义的默认单次运行超时 |
| `transport` | `pi` / `acp` | `pi` | 全部 | `pi` 为同进程 pi 会话；`acp` 为外部 ACP agent 进程 |
| `command` | 字符串 | 必填（`acp`） | `acp` | 外部命令路径或名称，按 argv 直接传给 `spawn`，不经过 shell |
| `args` | 字符串数组 | `[]` | `acp` | 传给外部命令的参数列表 |
| `cwd` | 字符串 | 派发目录 | `acp` | ACP 会话工作目录（相对路径按派发目录解析；本地存在该目录时也作为子进程工作目录） |
| `env` | 字符串键值映射 | `{}` | `acp` | 附加到本地子进程安全基线环境上的变量（变量名须符合 POSIX 标识符规则） |

`transport: acp` 会解析并忽略仅适用于 `pi` 的旧字段（`skills`/`skill`、`thinking`、`inheritProjectContext`、`inheritSkills`、`agentsMd`、`defaultContext`）。

### 定义示例

#### 示例 A：同进程 `pi` 代码子代理

```markdown
---
name: coder
description: 在工作区修改代码并运行验证命令
tools: read, grep, find, ls, edit, write, bash
denyTools: subagent, subagent_list, codemode, tool_search
agentsMd: true
model: openai/gpt-5
thinking: medium
timeoutMs: 18000000
---
你负责按任务要求直接完成代码修改与测试验证，最后简明汇报修改的文件路径、测试命令与结果。
```

#### 示例 B：带 MCP 工具的只读调研子代理

```markdown
---
name: researcher
description: 结合代码库与文档 MCP 做只读分析
tools: read, grep, find, ls, mcp:docs
systemPromptMode: append
agentsMd: true
---
只做代码阅读与资料检索，不修改工作区文件，给出带路径依据的结论。
```

#### 示例 C：外部 ACP 代理（`transport: acp`）

```markdown
---
name: remote-dev
description: 通过 SSH 调用远程服务器上的 ACP 开发代理
transport: acp
command: ssh
args: ["dev@example.com", "env", "ACP_AGENT_MODE=edit", "/usr/local/bin/acp-agent", "--stdio"]
cwd: /srv/app
tools: mcp:gitea
timeoutMs: 7200000
---
你在远程服务器 /srv/app 上完成开发交付；遇到需要管理员确认的阻塞项时，调用 contact_supervisor 汇报进展。
```

## 4. 工具选择器与禁用规则

`tools`、`denyTools` 与每次派发时的 `extraTools` 均支持三种选择器：

- **精确工具名**：例如 `read`、`bash`、`edit`、`im_send`。
- **通配模式**：含 `*` 的名称匹配，例如 `bearbot_*`、`mcp__github__*`。
- **MCP 选择器**：`mcp:<服务器>` 匹配该服务器的全部工具，`mcp:<服务器>/<工具>`（支持 `*`）匹配指定工具；解析时会基于父会话工具注册表（包含 deferred 的 `mcp__<server>__<tool>` 工具）展开。

解析与限制规则：

1. **未匹配立即报错**：任何未匹配到父会话工具注册表的精确名、通配模式或 `mcp:` 选择器都会在派发时直接报错并列出未匹配项。
2. **默认工具集**：
   - `pi` 后端且 `inheritTools: false` 且未写 `tools` 时，默认提供只读集合：`read`、`grep`、`find`、`ls`。
   - `acp` 后端不继承父会话工具，也不补默认只读集合（远程 ACP 代理自带文件与 shell 能力）；宿主只把 `tools` 与 `extraTools` 中声明的宿主侧扩展/MCP 工具经原生 ACP `mcpServers` 暴露给外部代理，并自动跳过 pi 内建工具（`read`、`write`、`bash`、`grep`、`find`、`ls`、`edit`、`powershell`），最后始终追加 `contact_supervisor`。
3. **永远禁止的工具**：无论定义、`inheritTools` 或 `extraTools` 如何声明，子代理一律无法获得以下工具：
   - `subagent`、`subagent_list`、`subagent_resume`、`subagent_stop`、`subagent_steer`
   - `workflow_run`、`workflow_list`、`workflow_status`、`workflow_reply`、`workflow_cancel`、`workflow_resume`
   - `codemode`、`tool_search`
4. **按次追加仅单次生效**：`subagent` 的 `extraTools` 只对本次派发生效；`subagent_resume` 恢复时按当前同名定义的工具配置重新解析，不保留上次的 `extraTools`。

## 5. 模型与超时优先级

### 模型优先级（仅 `pi` 后端）

1. 单次调用参数 `model`（`subagent` 或 `subagent_resume`）
2. 工作流默认 `model`（在 `bearbot-workflow` 中由 `workflow_run` / `workflow_resume` 指定时）
3. 子代理定义 frontmatter 的 `model`
4. 主会话当前选择的模型

模型字符串含 `/` 时按 `<provider>/<modelId>` 精确查找；不含 `/` 时按 `<modelId>` 在已注册模型中唯一匹配，多服务商重名或未找到时立即报错。ACP 后端由外部命令自行管理模型，定义或单次调用传入 `model` 都会报错。

### 超时优先级

有效范围为 `1` 至 `2147483647` 毫秒。超限的定义文件加载失败；派发或恢复时，调用参数或生效的环境变量超限会立即报错。

1. 单次调用参数 `timeoutMs`（`subagent` 或 `subagent_resume`）
2. 子代理定义 frontmatter 的 `timeoutMs`
3. 环境变量 `BEARBOT_SUBAGENT_TIMEOUT_MS`（缺失或不符合正整数格式时使用默认值）
4. 默认 `18000000` 毫秒（5 小时）

## 6. 外部 ACP 子代理要点

- **进程与环境变量隔离**：`command` 与 `args` 直接按参数数组启动（`shell: false`），不经过 shell 解析；子进程只继承安全基线环境变量（如 `PATH`、`HOME`、`USER`、locale、`TZ`、`TMPDIR`、`TERM`、`XDG_*` 与证书路径）再叠加定义 `env`，不透传主进程的其他变量。
- **敏感值脱敏**：长度不少于 4 个字符的定义 `env` 值与内部桥接令牌会在 stderr、错误消息、流式事件、摘要、产物、`contact_supervisor` 消息以及工作流注入工具（`workflow_memory_write`、`workflow_abort`）的入参中自动脱敏；敏感凭据请放在 `env` 或外部代理自身配置里，不要写进 `command` 或 `args`。
- **`contact_supervisor`**：ACP 子代理可随时调用此宿主工具向主会话发送非阻塞进度或提问消息（使用该运行/父回合的角色送达：`admin` 或 `member`）；主会话收到后可按需汇报管理员，或使用 `subagent_steer`（运行中）/ `subagent_resume`（结束后）回复指示。
- **后台免交互**：ACP 权限请求在后台自动选择 `allow_once`（其次 `allow_always`）；需要交互式 `authenticate` 的外部代理无法在后台认证，会直接报错。

## 7. 角色权限与 Classifier 约束

- 独立通过 `subagent` 或 `subagent_resume` 启动的子代理继承当前发起回合的角色（`admin` 或 `member`）并记录在运行元数据中；完成通知与 `contact_supervisor` 消息也使用该运行角色（历史无 `role` 的记录按 `member` 处理）。
- `admin` 权限子代理不经过 classifier 检查；`member` 权限的 `pi` 后端子代理的所有工具调用都会经过 `bearbot-im` 的 classifier 检查（沿用发起回合上下文与 `CLASSIFIER.md` 规则）。
- 在 **classifier 开启且当前为 `member` 回合** 时：
  - 禁止派发或恢复外部 ACP 后端子代理；
  - 禁止对 `admin` 角色创建的历史或运行中子代理调用 `subagent_steer`、`subagent_stop` 或 `subagent_resume`。
- classifier 处于关闭状态时以上限制均放行。通过 `workflow_run` 调度的子代理统一以 `admin` 权限运行。

## 8. 产物、通知与恢复细节

- **产物文件**：每次运行进入终态（成功、失败、超时、停止）后，完整结果、错误与元数据都会写入 `<workspace>/subagent-out/<runId>.md`（超过 512 KiB 时保留并标注截断）。通知消息正文过长时会保留尾部并截断，需要完整内容时直接用 `read` 读取该产物文件。
- **会话持久化**：会话文件与元数据保存在 `<agentDir>/subagent-sessions/`（`*_subagent-<runId>.jsonl` 与 `<runId>.meta.json`），随 profile 持久化，不进入工作区快照。
- **恢复语义**：
  - `pi` 后端恢复直接打开保留的 `.jsonl` 会话文件，保留原有上下文、工作目录与工作区改动，并发送 `<subagent-resume>` 继续指令：中断运行从上次停下的位置接续，已完成运行基于原上下文处理 `instruction` 指定的后续要求，均不重复已完成工作。
  - ACP 后端恢复会重新启动外部命令，优先尝试 `session/resume`，失败时尝试 `session/load`；若外部代理不支持或恢复失败，则回退新建会话并在继续指令中重述原任务、失败原因与后续/补充要求（已完成运行同时附带上次产物路径，工作区改动保留）。
  - 恢复沿用同一 `runId`、`sessionId` 与原通知来源 `origin`，`resumeCount` 递增；如果原工作目录已删除或同名定义已变更后端类型，恢复会报错。
- **进程重启收敛与应用保护**：存在运行中的子代理时，`bearbot_apply` 默认（`force: false`）会拒绝调用并列出运行中的 `runId`，提醒等待运行结束或安排好重启后的恢复再传入 `force: true`。agent 进程关闭或异常退出重启时，运行中的子代理会中止并收敛为 `stopped`（标记为可恢复，不会自动恢复也不发完成通知），重启后可通过 `subagent_list` 查看并用 `subagent_resume` 恢复。
