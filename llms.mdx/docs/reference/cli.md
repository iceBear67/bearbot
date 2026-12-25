# 命令行参考 (/bearbot/docs/reference/cli)

在运行中的容器里执行：

```sh
docker exec bearbot bearbotd <命令>
```

命令通过 `/run/bearbot/admin.sock` 交给 daemon，输出按行返回。daemon 不可达或命令失败时，把 `bearbotd：<错误>` 打印到标准错误，退出码为 1。

## 全局参数 [#全局参数]

两个参数只用于本地测试与调试：

| 参数 | 说明 |
|---|---|
| `--root <目录>` | 所有路径的根目录前缀，默认为 `/`；命令行据此找到 `admin.sock`，`run` 的配置文件默认为 `<目录>/bearbot/config/bearbot.toml` |
| `--rootless` | 以普通用户运行，所有子进程以 daemon 自己的用户运行，不切换用户、不修改属主 |

## 子命令 [#子命令]

| 命令 | 作用 |
|---|---|
| `run [--config <路径>]` | 启动 daemon（容器入口） |
| `status` | 全部进程、平台、会话、快照、故障与维护状态；末尾包含凭据库状态与 Web 控制台状态 |
| `logs <daemon\|gateway\|agent\|vault\|ui\|recovery:<故障id>> [-n 行数] [-f]` | 查看日志；`-n` 默认 100，最多 10000，`-f` 持续跟随 |
| `admin token [--ttl 10m]` | 生成一次性管理员令牌并打印令牌、有效期与过期时间 |
| `admin list`、`admin revoke <身份>` | 管理员管理；控制台的内置管理员不能撤销 |
| `login [--config <路径>]` | 交互式登录模型服务，需要 `docker exec -it`；凭据写入 `profile/agent/auth.json` |
| `restart` | 重启 agent 进程（等待当前回合结束），只在运行中可以执行 |
| `incident list`、`incident show <id>` | 故障记录与故障详情 |
| `repair [--force] [说明]`、`resume` | 维护状态下的修复或恢复；`repair --force` 也可以中止运行中的 agent 并建立故障 |
| `rollback [快照]` | 管理员回滚，默认为最近一次应用之前的状态 |
| `snapshot list`、`snapshot diff <引用> [引用]` | 快照列表与差异；只给一个引用时与它的父提交比较 |
| `vault ...` | 凭据库管理，需要 `[vault] enabled = true` |
| `ui approve <令牌>` | 批准浏览器生成的一次性登录令牌或新设备 Passkey 注册令牌（`bbui-...`） |
| `ui passkey list`、`ui passkey revoke <key-id>` | 查看与撤销已注册的 Passkey 设备 |
| `python rebuild` | 镜像更换 Python 版本后重建虚拟环境；在 daemon 没有运行时用 `docker run --rm` 执行 |

## 日志 [#日志]

可用日志源：

| 目标 | 文件或内容 |
|---|---|
| `daemon` | `logs/daemon.log` |
| `gateway` | `logs/gateway.log` |
| `agent` | `logs/agent/stderr.log` |
| `vault` | `logs/vault.log`，凭据库未启用时返回错误 |
| `ui` | `logs/ui.log`，Web 控制台未启用时返回错误 |
| `recovery:<故障id>` | 该故障修复期间 recovery 的输出 |

```sh
docker exec bearbot bearbotd logs daemon -n 50
docker exec bearbot bearbotd logs agent -n 200
docker exec bearbot bearbotd logs gateway -f
```

日志文件超过 50 MB 时轮转，保留 5 个旧文件。

## 凭据库子命令 [#凭据库子命令]

```sh
bearbotd vault add <名称> [--host <主机后缀>]... [--path <路径前缀>]... [--placement <替换位置>]... [--apply-to-http]
bearbotd vault update <名称> [--host ...|--clear-hosts] [--path ...|--clear-paths] [--placement ...|--clear-placements] [--apply-to-http=true|false]
bearbotd vault rotate <名称>
bearbotd vault get <名称> [--reveal]
bearbotd vault list
bearbotd vault remove <名称>
bearbotd vault status
bearbotd vault hosts
bearbotd vault hosts clear
```

`vault add` 与 `vault rotate` 从终端无回显读取真实凭据；输入不是终端时从标准输入读取并去掉末尾一个 `\r\n` 或 `\n`。真实凭据不会出现在进程参数、日志或默认输出中。`vault get` 默认不输出真实凭据，加 `--reveal` 才输出。

完整说明见 [凭据库](/docs/guides/credential-vault)。