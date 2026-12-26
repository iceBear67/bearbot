# 故障与恢复 (/bearbot/docs/guides/recovery)

## 什么时候建立故障 [#什么时候建立故障]

以下情况会触发故障并交给独立的 recovery 进程处理：

- agent 启动失败；
- 应用、修复、管理员回滚或恢复运行后的观察期内进程意外退出；
- 短时间内进程反复意外退出；
- 管理员在维护状态下执行修复，或在 agent 运行时强制修复。

建立故障时，daemon 会保存当时的运行信息与快照，通知管理员，并让 gateway 在修复期间对聊天消息回复维护提示。

## 修复流程 [#修复流程]

1. daemon 启动独立的 recovery 进程，只加载内置的 recovery 扩展，不加载工作区中的扩展。
2. recovery 读取故障报告、日志与最近的改动，分析原因并修复工作区文件。
3. recovery 提交修复结果后，daemon 重新检查并尝试启动 agent。
4. 检查或启动失败时，daemon 把问题发回 recovery 继续修复，直到尝试次数用尽。
5. 修复成功后恢复运行并进入观察期。recovery 会把修复摘要与经验交给 agent，要求它确认功能没有丢失并写入 `AGENTS.md`。

`[recovery] timeout`（默认 30 分钟）限制每次等待修复报告的时间；`[recovery] attempts`（默认 2）限制一次修复流程接受的修复次数。管理员每次执行修复时重新计数。

## 维护状态 [#维护状态]

recovery 也无法修复，或者回滚出错时，bot 进入维护状态：

- 维护状态在容器重启后保持；
- 执行 `[maintenance] on_enter` 中的维护脚本；
- 通知全部管理员；
- 在修复期间对聊天消息回复 `[gateway] maintenance_notice` 配置的文字，每个频道每次维护只回复一次。

### 管理员如何处理 [#管理员如何处理]

| 操作 | 聊天命令 | 命令行 | 效果 |
|---|---|---|---|
| 重新修复 | `/bb repair [说明]` | `bearbotd repair [说明]` | 清除维护状态，带着说明重新运行 recovery |
| 强制修复 | `/bb repair --force [说明]` | `bearbotd repair --force [说明]` | agent 运行中也可以使用：中止当前回合、停止 agent 并建立故障修复 |
| 恢复运行 | `/bb resume` | `bearbotd resume` | 不做改动，保存快照，启动 agent 并进入观察期 |
| 回滚 | `/bb rollback [快照]` | `bearbotd rollback [快照]` | 恢复到指定快照或最近一次应用之前的状态 |
| 查看故障 | `/bb status`、Web 控制台“故障与恢复” | `bearbotd incident list`、`bearbotd incident show <id>` | 查看故障详情与修复尝试 |

故障 id 形如 `inc-<UTC 时间>`，在通知与日志中用于定位同一次故障。

修复进行中执行恢复运行，会中断 recovery 并直接恢复运行。

## 维护脚本 [#维护脚本]

`[maintenance]` 中的每一项是一条以 root 身份在 `/bearbot/config` 下执行的 shell 命令：

```toml
[maintenance]
on_enter = ["/bearbot/config/hooks/notify.sh"]
on_exit = ["/bearbot/config/hooks/leave.sh"]
hook_timeout = "30s"
```

脚本可以通过 `BEARBOT_EVENT` 区分 `maintenance_enter`、`maintenance_exit` 与 `gateway_crash`，通过 `BEARBOT_INCIDENT_ID`、`BEARBOT_REASON` 与 `BEARBOT_REPORT` 获得故障信息。单条命令超时或失败只写入日志，后续命令照常执行。

## 观察期 [#观察期]

应用、修复、管理员回滚与恢复运行后的启动会进入观察期（`[agent] probation`，默认 10 分钟）。观察期内意外退出会直接建立故障。观察期结束后，当前运行状态记为 `last-good`。

## gateway 故障 [#gateway-故障]

gateway 意外退出后会按退避间隔自动重启。连续意外退出超过 `[gateway] crash_limit`（默认 5）时执行一次 `[maintenance] on_enter` 并通知管理员，之后每 60 秒重试一次。