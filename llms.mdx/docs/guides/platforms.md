# 聊天平台接入 (/bearbot/docs/guides/platforms)

在 `bearbot.toml` 中启用需要的平台，并把凭据通过容器环境变量传入：

```toml
[platforms.telegram]
enabled = true
bot_token = "${TELEGRAM_BOT_TOKEN}"

[platforms.qq]
enabled = false
app_id = "${QQ_BOT_APP_ID}"
client_secret = "${QQ_BOT_CLIENT_SECRET}"
sandbox = false
markdown = true

[platforms.slack]
enabled = false
bot_token = "${SLACK_BOT_TOKEN}"
app_token = "${SLACK_APP_TOKEN}"

[platforms.console]
enabled = true
```

未启用平台的配置节不会展开环境变量，所以示例中未启用平台的 `${...}` 变量不需要存在。

## Telegram [#telegram]

- 群组中要收到非 `/` 开头的普通消息，需要在 [@BotFather](https://t.me/BotFather) 中关闭隐私模式，或者把机器人设为群管理员。
- 编辑消息后，编辑后的内容会再次送达，不触发 agent。

## QQ [#qq]

- QQ 单聊限制较多，建议使用群聊。
- QQ 开放平台限制被动回复时间窗口和主动消息数量，长任务回复可能失败，失败时会通知管理员。
- 引用回复通过 QQ 的引用消息显示。

## Slack [#slack]

- 应用需要订阅以下事件并开启 Interactivity：

  | 事件 | 用途 |
  |---|---|
  | `app_mention` | 群里 @机器人 |
  | `message.channels`、`message.groups`、`message.im`、`message.mpim` | 频道消息与私聊消息 |
  | `reaction_added`、`reaction_removed` | 表情事件 |

- app token（`xapp-...`）需要 `connections:write` 权限；机器人 token（`xoxb-...`）需要 `message.*`、`app_mentions:read`、`reactions:read`/`reactions:write`、`users:read`、`files:read` 等权限；需要读取邮箱时再加 `users:read.email`。
- `/bb`、`!bb`、`!steer` 作为普通消息发送，斜杠命令可以不注册。
- 发送到 Slack 的长消息会自动分段。

## 控制台 [#控制台]

`[platforms.console] enabled = true` 时，终端控制台可用。详见 [终端控制台](/docs/guides/console)。

## 平台连接状态 [#平台连接状态]

`/bb status`、`bearbotd status` 与 Web 控制台的“运行总览”都会显示每个启用平台的状态、最近断开与重连时间以及最近错误。平台首次连接失败后会在后台重试，不影响其他平台。