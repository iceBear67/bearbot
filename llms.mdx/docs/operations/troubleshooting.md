# 故障排查 (/bearbot/docs/operations/troubleshooting)

## 查看状态 [#查看状态]

```sh
docker exec bearbot bearbotd status
```

`status` 输出包括：

- gateway 进程与连接状态、各平台连接状态；
- agent 状态与原因、PID、运行时长、重启次数、窗口内意外退出次数；
- 当前会话、观察期、`runningSnapshot` 与 `last-good`；
- 待应用项、当前故障、维护状态、未确认的回滚记录；
- 控制台是否启用；
- 凭据库状态（未启用，或 vault 进程、版本同步、审计状态）；
- Web 控制台状态。

## 日志位置 [#日志位置]

| 对象 | 查看方式 |
|---|---|
| daemon | `bearbotd logs daemon`，文件 `profile/bearbot/logs/daemon.log` |
| gateway | `bearbotd logs gateway`，文件 `profile/bearbot/logs/gateway.log` |
| agent stderr | `bearbotd logs agent`，文件 `profile/bearbot/logs/agent/stderr.log` |
| agent RPC 事件 | `profile/bearbot/logs/agent/rpc-events.jsonl`，记录 `extension_error`、`agent_start`、`agent_settled`、出错回合 |
| agent 退出记录 | `profile/bearbot/logs/agent/exits.jsonl`，每次退出一行，含退出码、信号、是否预期与 stderr 末尾 |
| classifier 判断 | `profile/bearbot/logs/agent/classifier.jsonl` |
| recovery | `bearbotd logs recovery:<故障id>`，文件 `profile/bearbot/logs/recovery/<故障id>.log` |
| 凭据库 | `bearbotd logs vault` |
| Web 控制台 | `bearbotd logs ui` |

日志文件超过 50 MB 时轮转，保留 5 个旧文件。

## 从状态判断问题 [#从状态判断问题]

| 现象 | 可能原因 | 处理 |
|---|---|---|
| agent 状态停在 `starting` | 扩展加载失败、`ready_timeout` 内没有完成 `bridge/ready`、gateway 未连接 | 查看 `agent` 的 stderr 与 daemon 日志；`/bb status` |
| agent 反复重启 | 启动后很快退出，或心跳超时说明事件循环被阻塞 | 查看 `exits.jsonl` 与 stderr；达到 `crash_limit` 后自动建立故障 |
| 进入 `incident` 或 `repairing` | recovery 正在修复 | 等待修复完成；`/bb status` 或 Web 控制台“故障与恢复”查看进度 |
| 进入 `maintenance` | recovery 无法修复、尝试次数用尽、recovery 无法运行，或回滚出错 | `/bb repair [说明]`、`/bb rollback [快照]`、`/bb resume` |
| 消息没有回复 | 频道未绑定、触发方式不匹配、队列中等待、agent 维护中 | `/bb here` 检查绑定与状态；`/bb status` 查看队列与当前回合 |
| 扩展工具在成员回合被拒绝 | classifier 拒绝了调用 | 查看 classifier 决策记录；必要时 `/bb classifier allow` 或调整 `CLASSIFIER.md` |
| 凭据库请求失败 | vault 离线、代理同步未完成、上游代理配置错误 | `bearbotd vault status`、`bearbotd logs vault` |
| Web 控制台无法登录 | `base_url` 不满足 WebAuthn 要求、令牌未审批、Passkey 已撤销 | 查看 `bearbotd logs ui`，执行 `bearbotd ui approve` 或重新注册 |

## 修改配置后不生效 [#修改配置后不生效]

配置文件在 daemon 启动时读取。修改 `bearbot.toml`、环境变量或 `profile/agent/models.json` 后，需要重启容器：

```sh
docker compose up -d --force-recreate
```

只修改工作区中的 `.pi/`、`AGENTS.md`、`CLASSIFIER.md` 时，让 agent 调用 `bearbot_apply` 或者重启 agent（`/bb restart` / `bearbotd restart`）。

## 复核全部检查 [#复核全部检查]

镜像更新后，或者在宿主机上排查问题时，可以在仓库根目录运行完整测试：

| 命令 | 内容 |
|---|---|
| `npm run build -w gateway` | 编译 gateway |
| `npm run typecheck -w gateway` | gateway 类型检查 |
| `npm test -w gateway` | gateway 测试 |
| `npm --prefix ui/web ci && npm --prefix ui/web run typecheck && npm --prefix ui/web run build` | 构建 Web UI |
| `cd ui && go vet ./... && go test -count=1 ./...` | `bearbot-ui` 测试 |
| `node_modules/.bin/tsc -p extensions/tsconfig.json`、`node_modules/.bin/tsc -p extensions/bearbot-recovery/tsconfig.json` | 扩展类型检查 |
| `node_modules/.bin/vitest run extensions` | 扩展测试 |
| `cd daemon && go vet ./... && go test -count=1 -timeout 40m ./...` | Go 单元测试与端到端测试 |