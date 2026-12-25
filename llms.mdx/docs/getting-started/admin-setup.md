# 成为管理员并绑定频道 (/bearbot/docs/getting-started/admin-setup)

bearbot 使用一次性管理员令牌授权管理员，并通过显式绑定决定处理哪些频道的消息。

## 领取管理员身份 [#领取管理员身份]

1. 在宿主机生成一次性管理员令牌：

   ```sh
   docker exec bearbot bearbotd admin token
   ```

   令牌默认 10 分钟内有效。

2. 在 Telegram、QQ 或 Slack 中把令牌整段发送给机器人。

3. 机器人核销成功后会回复 `已成为 bearbot 管理员`。之后的故障报告、修复通知与回滚提醒都会发到该聊天。

控制台用户免令牌即可使用，在控制台中输入令牌会提示不需要领取令牌。

管理员可以在聊天中使用 `/bb admin add <身份>` 添加其他人，也可以通过 Web 控制台“诊断与快照 → IM 管理员”生成绑定令牌。通过 `/bb admin add` 添加且尚未领取令牌的管理员没有通知会话串，收不到系统通知。

## 绑定频道 [#绑定频道]

把机器人拉入群聊，或在私聊中发送：

```text
/bb attach
```

绑定参数：

| 参数 | 取值 | 说明 |
|---|---|---|
| `--trigger` | `mention` / `all` / `prefix` | 触发方式。群聊默认 `mention`，私聊默认 `all` |
| `--prefix` | 文本 | `--trigger prefix` 时必填，消息去掉开头空白后以该前缀开头才触发，正文会去掉前缀 |
| `--reply` | `final` / `each` | `final` 只发送最终结果；`each` 每条包含文本的助手消息都发送 |
| `--interrupt` | `queue` / `steer` | 频道内消息在当前回合进行中的处理方式：排队，或者由同一发送者插入自己的回合 |

`/bb attach` 已绑定频道时只修改给出的参数。`/bb here` 可以查看当前频道、会话串、绑定设置与 agent 状态；`/bb detach [频道ID]` 解除绑定。

## 平台注意事项 [#平台注意事项]

<Accordions>
<Accordion title="Telegram">
机器人需要能在群中收到非 `/` 开头的消息，否则只能收到命令和回复它的消息。在 [@BotFather](https://t.me/BotFather) 中把 Privacy Mode 设为 Disable，或者把机器人提升为群管理员。
</Accordion>

<Accordion title="QQ">
QQ 群聊与 QQ 单聊属于两个身份。需要在两处都成为管理员时，可以分别领取令牌，或在已认证的管理端通过 `/bb admin add <身份ID>` 添加。被动回复存在时间窗口，超过窗口的长任务回复可能发送失败。
</Accordion>

<Accordion title="Slack">
不需要公网地址。应用的 Event Subscriptions 需要订阅 `app_mention`、`message.channels`、`message.groups`、`message.im`、`message.mpim`、`reaction_added`、`reaction_removed`，并开启 Interactivity。斜杠命令可以不注册，`/bb` 与 `!bb` 直接作为普通消息发送。频道里要收到普通消息，机器人需要被加入该频道。
</Accordion>
</Accordions>

## 开始对话 [#开始对话]

绑定频道后，在聊天中直接发言即可。例如：

- “帮我写一个每天定时发送天气的扩展”
- “把当前群聊里的资料总结一下”
- `/bb status` 查看 daemon、agent、平台与绑定状态

Agent 编写完扩展后会检查改动、保存快照并重启自身。详见 [自我演进与版本回滚](/docs/guides/self-evolution)。

## 推荐阅读 [#推荐阅读]

- [Web 控制台](/docs/guides/web-console)：在浏览器中查看运行状态、对话、子代理、日志与故障，并执行修复、恢复和回滚。
- [凭据库](/docs/guides/credential-vault)：让 agent 使用外部服务凭据，同时在它的文件、环境变量和日志中只保留占位令牌。