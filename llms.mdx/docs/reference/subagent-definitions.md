# 子代理定义字段 (/bearbot/docs/reference/subagent-definitions)

子代理定义文件位于 `<workspace>/.pi/agents/*.md`。同名定义工作区覆盖全局的 `<agentDir>/agents/*.md`。定义加载错误按文件收集到 `subagent_list` 的输出，不影响其他定义；未知 frontmatter 字段被忽略。

## Frontmatter 字段 [#frontmatter-字段]

| 字段 | 类型 | 默认值 | 适用后端 | 说明 |
|---|---|---|---|---|
| `name` | 字符串 | 文件名 | pi / acp | 必须匹配 `^[a-z0-9][a-z0-9_-]{0,63}$` |
| `description` | 字符串 | 必填 | pi / acp | 非空 |
| `tools` | 字符串或数组 | 无 | pi / acp | 工具 allowlist；逗号分隔字符串或字符串数组 |
| `denyTools` | 字符串或数组 | 无 | pi / acp | 永远剔除的工具模式 |
| `inheritTools` | 布尔 | `false` | pi | 为 `true` 时以主会话当前工具为候选；`acp` 下设为 `true` 会报错 |
| `agentsMd` | 布尔 | `true` | pi | 未声明 `inheritProjectContext` 时是否注入工作区 `AGENTS.md` |
| `skills` / `skill` | 字符串或数组 | 无 | pi | 加载对应技能并注入名称、描述与 `SKILL.md` 路径；找不到时告警继续 |
| `model` | 字符串 | 沿用上层或主会话 | pi | 默认模型（`<provider>/<modelId>` 或唯一 `<modelId>`）；`acp` 下声明会报错 |
| `thinking` | 枚举或 `false` | 沿用主会话 | pi | `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`；`false` 等价 `off` |
| `systemPromptMode` | `append` / `replace` | `append` | pi / acp | `append` 追加到默认系统提示后；`replace` 用正文替换 |
| `inheritProjectContext` | 布尔 | 沿用 `agentsMd` | pi | 显式决定是否继承标准项目上下文文件 |
| `inheritSkills` | 布尔 | `false` | pi | 为 `true` 时继承主会话可用技能 |
| `defaultContext` | `fresh` | `fresh` | pi | 只支持 `fresh`；`fork` 会报错拒绝 |
| `timeoutMs` | 正整数 | `18000000` | pi / acp | 单次运行超时（毫秒） |
| `transport` | `pi` / `acp` | `pi` | | 同进程 pi 会话，或者外部 ACP agent |
| `command` | 字符串 | 必填（acp） | acp | 外部命令路径或名称，按 argv 传给 `spawn`，不经过 shell |
| `args` | 字符串数组 | `[]` | acp | 传给外部命令的参数 |
| `cwd` | 字符串 | 派发目录 | acp | ACP 会话工作目录；本地存在该目录时也作为子进程 cwd |
| `env` | 字符串键值映射 | `{}` | acp | 追加到本地命令环境的安全基线上；变量名须符合 POSIX 规则 |

正文是系统提示正文，可为空。

## 派发参数 [#派发参数]

`subagent` 的 `attachedFiles` 是主代理强调的相关文件路径字符串数组（去掉首尾空白，拒绝空项与 NUL/换行）。列表会写入 pi 后端的任务提示；`transport: acp` 时不写进提示词，改为按逗号 join 到环境变量 `BEARBOT_SUBAGENT_ATTACHED_FILES`（覆盖定义同名变量），并保存在运行记录中供恢复沿用。

## 工具选择器 [#工具选择器]

`tools`、`denyTools` 与每次派发的 `extraTools` 支持三种写法：

| 写法 | 展开 |
|---|---|
| 精确工具名 | 必须存在，例如 `bash`、`im_send` |
| `*` 通配 | 匹配任意字符，例如 `bearbot_*` |
| `mcp:<服务器>` 或 `mcp:<服务器>/<工具>` | 按父会话工具注册表展开为实际 MCP 工具 |

未匹配的精确名称、通配或 `mcp:` 选择器在派发时报错并提示可用形式。

永远不可用的工具包括 `subagent`、`subagent_list`、`subagent_resume`、`subagent_stop`、`subagent_steer`、`codemode` 与 `tool_search`，无论是否继承或通过 `extraTools` 追加。

ACP 模式下还会跳过并强制剔除 pi 内建工具：`read`、`write`、`bash`、`grep`、`find`、`ls`、`edit`、`powershell`。`contact_supervisor` 始终追加。

## 模型优先级（`pi` 后端） [#模型优先级pi-后端]

1. 单次调用参数 `model`（`subagent`、`subagent_resume`、工作流内 `p.spawn` / `p.start` / `p.spawnAll` / `p.resume` / `p.startResume`）
2. 工作流默认 `model`（`workflow_run` / `workflow_resume` 的 `model` 参数）
3. 子代理定义 frontmatter 的 `model`
4. 主会话当前选择的模型

外部 ACP 子代理由外部命令自行管理模型：自动忽略工作流默认 `model`，单次显式传入 `model` 或在定义文件中填写 `model` 均会报错。

## 超时优先级 [#超时优先级]

超时必须是 `1` 至 `2147483647` 之间的整数（毫秒）。定义超限时该文件加载失败；调用参数或生效的环境变量超限时，派发或恢复会立即报错。

1. 派发或恢复时传入的 `timeoutMs`（包括工作流中的子代理）
2. 定义 `timeoutMs`
3. `[agent.env]` 的 `BEARBOT_SUBAGENT_TIMEOUT_MS`（缺失或不符合正整数格式时使用默认值）
4. 默认 `18000000` ms（5 小时）

超时或停止后保留会话与改动，并通知主会话可以恢复。

## 产物与通知 [#产物与通知]

- 产物文件：`<workspace>/subagent-out/<runId>.md`，超过 512 KB 时保留并标注截断。
- 会话文件与元数据：`<agentDir>/subagent-sessions/` 下的 `*_subagent-<runId>.jsonl` 与 `<runId>.meta.json`。
- 完成通知通过 `bearbot.prompt()` 继承该次运行的角色发起回合（管理员回合派发或恢复为 `admin`，成员回合为 `member`；旧记录缺省按 `member`），按 `runId:resumeCount` 去重，1.5 秒内同来源且同角色的完成或失败合并成一次（不同角色分开）；`contact_supervisor` 消息同样使用运行角色。
- 单独派发或恢复的子代理继承当前回合的角色权限：管理员回合创建的子代理不受 classifier 限制；成员回合创建的子代理受与主会话相同的 classifier 约束（classifier 开启时不允许运行外部 ACP 子代理，也不允许成员回合恢复、引导或停止管理员创建的子代理；关闭 classifier 时全部放行）。通过工作流启动的子代理均以管理员权限运行；工作流完成通知则继承启动或恢复工作流时的回合角色。