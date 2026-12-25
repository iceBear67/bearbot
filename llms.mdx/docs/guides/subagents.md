# 后台子代理 (/bearbot/docs/guides/subagents)

bearbot 预装了后台子代理扩展。主会话可以把任务派发给后台子代理，调用立即返回，不阻塞当前对话；子代理在独立会话中运行，完成后把结果发回主会话。子代理不能再派发子代理。

## 编写子代理定义 [#编写子代理定义]

定义文件放在 `<workspace>/.pi/agents/*.md`。格式为 YAML frontmatter 加系统提示正文：

```markdown
---
name: worker
description: 处理代码或资料任务的后台子代理
tools: read, grep, find, ls, bash, edit, write, mcp:chrome
denyTools: subagent, subagent_list, codemode, tool_search
inheritTools: false
agentsMd: true
timeoutMs: 18000000
---
你是代码子代理，按任务说明直接完成并给出结果。
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `name` | 文件名 | 必须匹配 `^[a-z0-9][a-z0-9_-]{0,63}$` |
| `description` | 必填 | 非空字符串 |
| `tools` / `denyTools` | 无 | 逗号分隔字符串或数组；支持精确工具名、`*` 通配和 `mcp:<服务器>` / `mcp:<服务器>/<工具>` 选择器 |
| `inheritTools` | `false` | 为 `true` 时继承主会话当前工具，可用 `tools` 与 `denyTools` 进一步限制 |
| `agentsMd` | `true` | 是否把工作区 `AGENTS.md` 注入系统提示 |
| `skills` | 无 | 注入指定技能 |
| `model` | 沿用上层或主会话 | 覆盖 `pi` 后端默认模型（`<provider>/<modelId>` 或唯一 `<modelId>`）；`acp` 后端配置会报错 |
| `thinking` | 沿用主会话 | 覆盖思考等级（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`） |
| `systemPromptMode` | `append` | `append` 追加在默认系统提示后；`replace` 用定义正文替换默认系统提示 |
| `inheritSkills` | `false` | 为 `true` 时继承主会话可用技能 |
| `timeoutMs` | `18000000`（5 小时） | 单次运行超时（毫秒） |
| `transport` | `pi` | `pi` 为同进程 pi 会话；`acp` 为外部 ACP agent |
| `command` / `args` / `cwd` / `env` | 无 | 仅 `transport: acp` 读取 |

未指定 `tools` 且不继承时，子代理默认只读 `read`、`grep`、`find`、`ls`。子代理不能再派发子代理，也不能停止或恢复其他子代理。

## 派发与恢复 [#派发与恢复]

子代理派发时传入定义名称和完整的任务说明，也可按次传入 `model` 覆盖 `pi` 后端模型（在多阶段工作流中还可在 `workflow_run` / `workflow_resume` 设置默认模型，或在单次子代理调用中覆盖）。子代理没有主会话历史，任务说明需要写清背景与要求。主会话可以用 `attachedFiles`（字符串数组）标记需要强调的相关文件：这些路径会写入 pi 后端的子代理任务提示，ACP 后端不写进提示词、改为按逗号 join 到环境变量 `BEARBOT_SUBAGENT_ATTACHED_FILES`，恢复时沿用原列表。

主会话可以列出子代理定义、向运行中的子代理追加指示、停止子代理，或者在子代理完成、失败、超时或停止后恢复运行，沿用原来的上下文继续执行。恢复已完成的子代理时需提供后续指令，说明基于已有上下文要继续完成的工作。

在多阶段工作流中，`workflow_run` 的 `maxConcurrency` 限制同一工作流同时运行的子代理数量（默认 4，不超过全局上限）。新任务、批量任务和恢复的任务共用这些名额。达到上限时，`p.start` 和 `p.startResume` 也会排队，直到子代理启动后才返回任务句柄。阶段结束时，工作流会取消该阶段仍在排队的请求，并停止仍在运行的子代理。

结果与状态：

- 每次结束把完整结果或错误写入工作区的 `subagent-out/<runId>.md`，通知与 Web 控制台都会给出路径；
- 完成通知发回主会话并继承派发或恢复时的回合角色（管理员回合为管理员权限，其余为成员）；同来源同角色的多个结果在短时间内合并，不同角色分开通知；
- 单次运行超时默认 5 小时，可以在定义、派发或恢复时覆盖。子代理和工作流的超时（含阶段和提问）范围均为 `1` 至 `2147483647` 毫秒。`[agent.env]` 中生效的 `BEARBOT_SUBAGENT_TIMEOUT_MS` 和 `BEARBOT_WORKFLOW_TIMEOUT_MS` 超限时也会立即报错。恢复旧工作流时，如果原超时超限，请在 `workflow_resume` 中指定有效的 `timeoutMs`；
- 子代理的运行记录、状态、恢复次数与流式步骤显示在 Web 控制台的“子代理”页面。

## 外部 ACP Agent 子代理 [#外部-acp-agent-子代理]

在定义中写 `transport: acp` 时，派发通过外部命令启动一个 ACP agent，例如远程服务器上的开发代理。远程 agent 自带文件与 shell 工具。

```markdown
---
name: remote-dev
description: 远程服务器上的 ACP 开发代理
transport: acp
command: ssh
args: ["dev@example.com", "env", "ACP_AGENT_MODE=edit", "/usr/local/bin/acp-agent", "--stdio"]
cwd: /srv/app
tools: deepseek_search, mcp:gitea
timeoutMs: 7200000
---
你在远程服务器 /srv/app 上完成开发交付。
```

要点：

- `command` 与 `args` 按参数列表启动子进程，不经过 shell；`env` 只作用于本地启动的命令，不会自动转发给 ssh 远端命令。
- 远程 agent 可以使用定义中 `tools` 声明的宿主侧工具，以及用于向主会话汇报的 `contact_supervisor`；在多阶段工作流中启动的子代理（含 `pi` 与 `acp` 后端）还会自动获得工作流共享记忆读写工具与用于在异常时中止整个工作流的 `workflow_abort`。
- 定义 `env` 中的敏感值会自动在输出、错误与通知中隐藏。不要把密钥写进 `command` 或 `args`。
- 超时或停止会取消远程会话并关闭子进程；恢复运行会优先续用原来的远程会话，远程 agent 不支持时重新建立会话并重述原任务。