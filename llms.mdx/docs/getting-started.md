# 了解 bearbot (/bearbot/docs/getting-started)

bearbot 把 agent 放在一个容器里运行。一个容器运行一个 agent 和一个工作区；需要多个互相独立的 bot 时，使用不同的容器名和挂载目录运行多个容器。

| 组件 | 作用 |
|---|---|
| `bearbotd` | 容器入口，管理其余进程的生命周期、快照、故障恢复与凭据库 |
| gateway | 连接聊天平台与终端控制台，处理管理员令牌、绑定与消息记录 |
| agent | 在工作区中运行 pi agent，执行管理员的请求 |
| `bearbot-vault` | 可选的凭据代理，按规则替换占位令牌并清洗响应 |
| `bearbot-ui` | 可选的 Web 控制台 |

<Mermaid chart="flowchart TB\n  bearbotd[\"bearbotd（容器入口）\"]\n  gateway[\"gateway\"]\n  agent[\"agent\"]\n  vault[\"bearbot-vault（可选）\"]\n  ui[\"bearbot-ui（可选）\"]\n\n  bearbotd --> gateway\n  bearbotd --> agent\n  bearbotd --> vault\n  bearbotd --> ui\n  gateway <--> agent\n  agent --> vault" />

## 三个挂载点 [#三个挂载点]

容器有三个持久化目录，启动前必须已经存在：

| 挂载点 | 内容 |
|---|---|
| `/bearbot/profile` | 模型凭据、设置与模型定义，会话记录，agent 安装的持久化程序与 Python 环境，日志和快照 |
| `/bearbot/workspace` | agent 的工作目录：记忆 `AGENTS.md`、classifier 补充规则 `CLASSIFIER.md`、扩展配置 `.pi/`、资料 `docs/`、收到的文件 `inbox/` 与子代理结果 `subagent-out/` |
| `/bearbot/config` | 配置文件 `bearbot.toml`、可选的 recovery 配置、维护脚本，以及凭据库与 Web 控制台的数据文件 |

挂载目录必须提前创建。容器启动时会创建缺失的子目录；挂载目录本身不存在或不是目录时，daemon 打印原因并退出。

## agent 的自我演进 [#agent-的自我演进]

管理员可以在聊天中直接要求 agent 增加功能。agent 把扩展、技能、提示模板、MCP 配置和自定义模型服务写到工作区，经过检查和应用后重启生效。新进程启动后，agent 会验证改动并向发起者汇报。

应用、修复、回滚与恢复运行之后都有一段观察期。观察期内进程意外退出会建立故障，由独立的 recovery 进程处理；修复成功后同样进入观察期，失败则进入维护状态并通知管理员。

详细流程见 [自我演进与版本回滚](/docs/guides/self-evolution) 和 [故障与恢复](/docs/guides/recovery)。

## 消息流程 [#消息流程]

聊天平台与控制台的消息由 gateway 接入，管理员命令由 gateway 直接处理，其他触发消息交给 agent。agent 的回复发回原来的对话。

所有绑定的频道共用同一个会话，消息按顺序排队，同一时间只处理一轮。详细规则见 [聊天与命令](/docs/guides/chat-commands)。