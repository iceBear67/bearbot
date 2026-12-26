# 配置参考 (/bearbot/docs/reference/config)

配置文件默认位于 `/bearbot/config/bearbot.toml`。除 `[agent.env]`、`[gateway.env]` 与 `[recovery.env]` 外，每一项的值都等于不写这一项时的默认值。未知配置项会导致启动失败。

## 通用规则 [#通用规则]

- `${变量名}` 替换为容器环境变量，变量不存在时报错；不是 `${变量名}` 形式的 `${` 也是错误。
- 未启用的平台配置节不展开环境变量。
- 时长使用 Go `time.ParseDuration`，支持 `d` 后缀；所有时长必须大于 0。
- 数值项（如 `crash_limit`、`rules_max_bytes`、`image_max_bytes`）与端口、域名、路径等格式的取值校验见各表。

## daemon [#daemon]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `log_level` | `"info"` | `debug`、`info`、`warn`、`error` |
| `shutdown_grace` | `"90s"` | 收到 SIGTERM 或 SIGINT 后等待 agent 当前回合结束的最长时间；建议 `docker run --stop-timeout 120` |
| `term_grace` | `"10s"` | 停止进程时，关闭 stdin 后、发送 SIGTERM 后各自等待的时长 |

## agent [#agent]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `start_timeout` | `"2m"` | 启动后等待 `get_state` 响应的最长时间，超过记为启动失败 |
| `ready_timeout` | `"30s"` | 等待 `bearbot-im` 连接 gateway 并调用 `bridge/ready` 的最长时间 |
| `heartbeat_interval` | `"30s"` | 心跳 `get_state` 的间隔 |
| `rpc_timeout` | `"30s"` | 每个 RPC 请求等待响应的最长时间 |
| `crash_limit` | `3` | `crash_window` 内意外退出达到该次数即建立故障，不小于 1 |
| `crash_window` | `"10m"` | 意外退出计数窗口 |
| `probation` | `"10m"` | 应用、修复、回滚、恢复运行后的观察期 |
| `drain_timeout` | `"30m"` | 应用或重启时等待当前回合结束的最长时间 |

### [agent.env] [#agentenv]

agent 进程、试运行与 `bearbotd login` 的环境变量。变量名必须是合法的环境变量名，按名称排序传入。

## gateway [#gateway]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `user_name` | `"bearbot"` | bot 名称，也用于控制台输出，不能为空 |
| `crash_limit` | `5` | gateway 连续意外退出超过该次数时执行 `on_enter`，之后每 60 秒重启一次 |
| `token_ttl` | `"10m"` | 管理员令牌默认有效期 |
| `replay_window` | `"10m"` | 补发时早于该时长的消息只作为旁观上下文 |
| `message_retention` | `"30d"` | 消息记录与控制台文件的保留时长 |
| `attachment_timeout` | `"60s"` | 下载一个附件的最长时间 |
| `image_max_bytes` | `5242880` | 不超过该大小的图片同时以 base64 交给模型 |
| `maintenance_notice` | `"bearbot 正在修复，暂时无法回复。"` | 故障、修复、回滚、维护期间对触发消息的回复，每个频道每次维护期间只回复一次 |

### [gateway.env] [#gatewayenv]

gateway 进程环境变量，默认为空；例如 `HTTP_PROXY = "${HTTP_PROXY}"`。

## 平台配置 [#平台配置]

### [platforms.telegram] [#platformstelegram]

| 配置项 | 说明 |
|---|---|
| `enabled` | 是否启用 |
| `bot_token` | BotFather 给出的令牌，启用时不能为空 |

### [platforms.qq] [#platformsqq]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用 |
| `app_id` | | QQ 开放平台的机器人 AppID |
| `client_secret` | | QQ 开放平台的机器人 Client Secret |
| `sandbox` | `false` | 使用 QQ 沙箱环境 |
| `markdown` | `true` | 文本以 QQ 的 markdown 消息发送；`false` 时以纯文本发送 |

### [platforms.slack] [#platformsslack]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用 |
| `bot_token` | | 机器人令牌（`xoxb-...`） |
| `app_token` | | Socket Mode 应用级令牌（`xapp-...`），需要 `connections:write` |

### [platforms.wecom] [#platformswecom]

| 配置项 | 说明 |
|---|---|
| `enabled` | 企业微信适配器尚未实现，设为 `true` 时配置校验失败 |
| `bot_id` / `secret` | 预留 |

### [platforms.console] [#platformsconsole]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 标准输入是终端、管道或普通文件时启用控制台 |

## ui [#ui]

Web 控制台，默认关闭。校验在 `enabled = false` 时同样执行。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用 |
| `listen` | `"127.0.0.1:18080"` | HTTP 与 WebSocket 监听地址，端口不能是 15001 |
| `base_url` | `"http://localhost:18080"` | 浏览器访问的对外基准地址，协议 + 主机名 + 可选端口，不含路径；启用时不能为空 |
| `passkey` | `true` | 是否启用 Passkey；启用且 `passkey = true` 时 `base_url` 必须是 `https://` 或 `localhost` / `*.localhost` |
| `rp_id` | `""` | WebAuthn Relying Party ID，留空时取 `base_url` 的主机名 |
| `rp_name` | `"bearbot"` | WebAuthn 站点显示名称，不能为空 |
| `session_ttl` | `"12h"` | 浏览器会话有效期，1m～30d |
| `login_token_ttl` | `"5m"` | 一次性令牌有效期，30s～30m |

## vault [#vault]

凭据库，默认关闭。校验在 `enabled = false` 时同样执行。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用；启用需要 root 身份、`CAP_NET_ADMIN` 与 `bearbot-vault` 用户 |
| `intercept_tcp_ports` | `[80, 443]` | 被重定向到凭证代理的 TCP 目标端口，每项 1～65535，不重复，不能包含 15001 |
| `block_udp_ports` | `[443]` | 被拒绝的 UDP 目标端口 |
| `upstream_proxy` | `""` | 可选 HTTP 代理地址，格式 `http://[用户:密码@]主机[:端口]`，不支持路径、查询或片段 |

## bridge [#bridge]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `observe_limit` | `30` | 每个会话串保留的旁观消息条数，不小于 0 |
| `queued_summary_after` | `10` | 同一会话串中其他人排队消息超过该条数时由模型压缩为摘要 |
| `hold_warn_after` | `"10m"` | 消息被中间件扣留超过该时长时产生诊断 |
| `error_notice` | `"处理时出现错误，已通知管理员。"` | `member` 回合出错时回复给用户的文字，不能为空 |

## classifier [#classifier]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 数据库中没有开关设置时的值 |
| `model` | `"anthropic/claude-haiku-4-5-20251001"` | 判断成员回合工具调用的模型，写成 `<服务>/<模型 id>` |
| `timeout` | `"15s"` | 一次判断的最长时间，超时的调用被拒绝 |
| `rules_max_bytes` | `32768` | `CLASSIFIER.md` 大小上限，不小于 1 |

## recovery [#recovery]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `timeout` | `"30m"` | 每次向 recovery 发出提示后等待修复报告的最长时间 |
| `attempts` | `2` | 一次修复流程中最多接受几次 `fixed` 报告，管理员每次 `repair` 重新计数 |

### [recovery.env] [#recoveryenv]

recovery 进程环境变量，默认为空。`/bearbot/config/recovery/` 中存在的 `settings.json`、`models.json`、`auth.json` 替换 recovery profile 模板中的同名文件；替换用的 `settings.json` 必须保留 `defaultProvider`。

## maintenance [#maintenance]

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `on_enter` | `[]` | 进入维护状态与 `gateway_crash` 时执行的命令列表 |
| `on_exit` | `[]` | 退出维护状态时执行的命令列表 |
| `hook_timeout` | `"30s"` | 每条命令的最长执行时间 |

每一项是一条 shell 命令行，按顺序以 root 身份用 `/bin/sh -c` 执行，工作目录为 `/bearbot/config`，PATH 固定为 `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`。传给命令的环境变量见 [故障与恢复](/docs/guides/recovery)。