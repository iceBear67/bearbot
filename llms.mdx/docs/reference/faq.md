# 常见问题 (/bearbot/docs/reference/faq)

## 容器启动了但没有任何反应 [#容器启动了但没有任何反应]

先看组件日志：

```sh
docker exec bearbot bearbotd logs gateway -n 50
docker exec bearbot bearbotd logs daemon -n 100
```

如果 gateway 日志中有 `SQLITE_READONLY`、`EACCES`，并且 daemon 日志反复出现 `gateway exited unexpectedly`，原因是挂载目录中文件的属主不正确。常见于把挂载目录从另一台机器复制过来、用 root 解压但没有使用 `--numeric-owner`，或者宿主机的 Docker 开启了 rootless 或 userns-remap，导致文件属主与容器内的 `bearbot`（UID 1000）、`bearbot-gw`（UID 1001）不一致。

在仓库根目录执行 `./CLEAN.sh` 可以恢复挂载目录中文件的属主与权限并重启容器。处理方式见 [挂载目录迁移](/docs/operations/migrate-volumes)。

## Telegram 群里机器人只回复命令和 @ 它的消息 [#telegram-群里机器人只回复命令和--它的消息]

在 [@BotFather](https://t.me/BotFather) 中把 Privacy Mode 设为 Disable，或者把机器人设为群管理员。

## bot 回复“bearbot 正在修复，暂时无法回复。” [#bot-回复bearbot-正在修复暂时无法回复]

bot 处于故障、修复、回滚或维护状态。使用 `/bb status` 或 `bearbotd status` 查看当前状态与原因：

- 正在修复：等待修复完成，或使用 `/bb resume` 中断修复并恢复运行；
- 已进入维护状态：使用 `/bb repair [说明]` 重新修复、`/bb rollback` 回滚，或 `/bb resume` 恢复运行。

## 改了扩展后 agent 启动失败 [#改了扩展后-agent-启动失败]

agent 进程启动前会检查扩展；启动失败会建立故障并由 recovery 诊断修复。管理员也可以直接回滚：

```text
/bb rollback
```

回滚不经过 agent 进程，即使 agent 被自己写的扩展锁住也可以执行。

## 如何更新模型凭据 [#如何更新模型凭据]

有两种方式：编辑 `bearbot.toml` 的 `[agent.env]` 后重启容器；或者执行 `docker exec -it bearbot bearbotd login` 交互式登录，凭据写入 `profile/agent/auth.json`。

## 凭据库启用了，但 agent 的请求失败 [#凭据库启用了但-agent-的请求失败]

检查 `docker exec bearbot bearbotd vault status`：确认 vault 进程在线、凭据版本与 vault 确认版本一致、最近同步错误与主机审计状态。如果是上游代理配置错误，vault 会直接失败而不会回退直连，错误中会说明原因。

## Web 控制台打不开或无法登录 [#web-控制台打不开或无法登录]

检查 `[ui] enabled`、`listen` 与 `base_url` 配置，以及 `bearbotd logs ui`。Passkey 模式要求 `base_url` 为 `https://` 或 `localhost` 域名；新设备注册需要在终端执行 `bearbotd ui approve <令牌>`。

## 企业微信为什么没有启用选项 [#企业微信为什么没有启用选项]

企业微信适配器尚未实现。`[platforms.wecom] enabled = true` 会被配置校验拒绝，daemon 拒绝启动。