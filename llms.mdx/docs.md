# bearbot 文档 (/bearbot/docs)

<Cards>
<Card title="快速开始" href="/docs/getting-started/quick-start" description="准备挂载目录与配置，启动第一个 bearbot 容器。" />

<Card title="聊天与命令" href="/docs/guides/chat-commands" description="管理员令牌、频道绑定、/bb 命令以及 !bb 和 !steer。" />

<Card title="Web 控制台" href="/docs/guides/web-console" description="运行总览、讨论串、主会话、子代理、凭据库、日志、故障恢复与诊断页面。" />

<Card title="凭据库" href="/docs/guides/credential-vault" description="用占位令牌隔离真实凭据，按主机、路径与请求位置替换。" />

<Card title="配置参考" href="/docs/reference/config" description="bearbot.toml 全部配置项与取值规则。" />

<Card title="命令行参考" href="/docs/reference/cli" description="bearbotd 子命令与日志查看方式。" />
</Cards>

## 文档结构 [#文档结构]

| 部分 | 内容 |
|---|---|
| [快速开始](/docs/getting-started) | 了解整体结构与进程划分、准备环境、配置模型、领取管理员身份并绑定频道 |
| [使用指南](/docs/guides) | 各聊天平台接入、聊天命令、自我扩展流程、故障恢复、Web 控制台、子代理与凭据库 |
| [参考手册](/docs/reference) | `bearbot.toml`、命令行、目录布局、子代理定义字段与常见问题 |
| [运维](/docs/operations) | 常见故障排查与挂载目录迁移 |

## 组成 [#组成]

| 组件 | 作用 |
|---|---|
| `bearbotd` | Go 编写的容器入口。启动并监视其余进程，管理检查、应用、回滚、故障恢复、快照、凭据库运行时，并提供 `bearbotd` 命令行 |
| gateway | Node 进程。连接各 IM 平台与控制台，处理管理员令牌与 `/bb` 命令，保存管理员、绑定与消息记录 |
| `bearbot-vault` | 可选的凭据代理进程。拦截 `bearbot` 用户的 HTTP/HTTPS 请求，替换占位令牌并清洗响应 |
| `bearbot-ui` | 可选的 Web 控制台进程。提供 `/ui` 页面、Passkey 与命令行令牌认证以及 WebSocket 实时事件 |
| agent 进程 | `pi --mode rpc`。加载 `bearbot-im`、`bearbot-subagent`、`bearbot-telemetry` 与 `bearbot-task-monitor` 等预装扩展，也加载工作区中的自有扩展 |
| recovery | 独立的 pi 进程。在 agent 进程启动失败或反复退出时诊断并修复工作区 |

## 下一步 [#下一步]

- 首次部署从 [准备环境与启动容器](/docs/getting-started/quick-start) 开始。
- 已经有运行中的容器时，直接查看 [聊天与命令](/docs/guides/chat-commands) 或 [Web 控制台](/docs/guides/web-console)。
- 需要让 agent 访问外部服务且不希望它看到真实凭据时，阅读 [凭据库](/docs/guides/credential-vault)。