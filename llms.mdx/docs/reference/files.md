# 文件与目录布局 (/bearbot/docs/reference/files)

## 用户 [#用户]

| 用户 | 运行的进程 | 说明 |
|---|---|---|
| `root` | `bearbotd`、维护脚本 | 持有配置、快照、故障记录、凭据数据库、主机审计数据库、nftables 规则与 CA 信任文件 |
| `bearbot` | agent 进程、试运行、recovery，以及处理 agent 文件的辅助命令 | agent 的全部操作都以这个身份进行；启用凭据库时出站 HTTP/HTTPS 请求被重定向到代理 |
| `bearbot-gw` | gateway | 附加组为 `bearbot`，没有家目录 |
| `bearbot-vault` | `bearbot-vault` | 只运行凭据代理，不加入 `bearbot` 组，没有家目录 |
| `bearbot-ui` | `bearbot-ui` | 只运行 Web 控制台，不加入 `bearbot` 或 `bearbot-vault` 组，没有家目录 |

`bearbotd run` 启动时把 umask 设为 `0002`，agent 产生的文件对 `bearbot` 组可读写，gateway 可以读取 agent 要发送的文件并向 `inbox/` 写入收到的文件。

## /bearbot/profile [#bearbotprofile]

```
/bearbot/profile/                       root 0755
├── agent/                              bearbot 0775   PI_CODING_AGENT_DIR
│   ├── auth.json                       模型服务凭据
│   ├── settings.json                   首次启动时写入默认值
│   ├── models.json                     可选：自定义模型服务
│   └── sessions/--bearbot-workspace--/ agent 的会话文件
├── bin/                                bearbot 0775   agent 安装的持久化可执行文件，位于 PATH 最前
├── python/                             bearbot 0775   agent 使用的 Python 虚拟环境
└── bearbot/                            root 0755
    ├── daemon/                         root 0700      state.json、classifier 回合记录
    ├── gateway/                        bearbot-gw 0700 gateway.db、控制台文件
    ├── ui/                             bearbot-ui 0700 启用 Web UI 时创建，保存 telemetry.db（0600）
    ├── logs/                           root 0755      daemon.log、gateway.log、vault.log、ui.log
    │   ├── agent/                      root 0755      stderr.log、rpc-events.jsonl、classifier.jsonl、exits.jsonl
    │   └── recovery/                   root 0755      <故障id>.log
    ├── incidents/<故障id>/              root 0755      incident.json、report.md、attempts/<n>.md
    ├── recovery-sessions/              bearbot 0700   recovery 的 pi 会话文件
    ├── checks/<检查id>/                 root 0755      tsconfig.json、tsc.out、trial-stderr.log、report.json
    └── snapshots.git/                  root 0755      快照仓库
```

`agent/` 中不能使用 `extensions/`、`skills/`、`prompts/`、`mcp.json`、`AGENTS.md`、`SYSTEM.md`、`APPEND_SYSTEM.md` 等位置，位置检查发现它们时检查失败。

首次启动写入的 `agent/settings.json`：

```json
{
  "quietStartup": true,
  "defaultProjectTrust": "never"
}
```

## /bearbot/workspace [#bearbotworkspace]

```
/bearbot/workspace/                     bearbot:bearbot 2770
├── AGENTS.md                           记忆
├── CLASSIFIER.md                       classifier 补充规则
├── .pi/
│   ├── settings.json                   可选：defaultModel 等
│   ├── mcp.json                        MCP 服务器
│   ├── skills/  prompts/
│   ├── SYSTEM.md  APPEND_SYSTEM.md     可选：替换或追加系统提示
│   ├── agents/                         后台子代理定义
│   └── extensions/                     agent 编写的扩展
├── .bearbot/                           diagnostics.jsonl（诊断记录）
├── docs/                               资料目录
├── inbox/<日期>/                        聊天中收到的文件
└── subagent-out/<runId>.md             子代理完整结果与元数据
```

工作区为空时，daemon 会写入 `AGENTS.md` 与 `CLASSIFIER.md` 模板。

## /bearbot/config [#bearbotconfig]

```
/bearbot/config/                        root 0700
├── bearbot.toml
├── vault.db                             root 0600  凭据数据库（启用凭据库时创建）
├── vault-audit.db                       root 0600  主机审计数据库（WAL）
├── ui-auth.db                           root 0600  Passkey 认证数据库（启用 Web UI 时创建）
├── recovery/                            可选：覆盖 recovery profile 模板
│   ├── settings.json                   必须保留 defaultProvider
│   ├── models.json
│   └── auth.json
└── hooks/                               维护脚本（可选）
```

## 镜像内的只读部分 [#镜像内的只读部分]

```
/opt/bearbot/                           root，bearbot 与 bearbot-gw 只能读取
├── node_modules/                       gateway 与预装扩展共用的运行时依赖
├── gateway/                            gateway 编译产物与数据库迁移文件
├── extensions/                         bearbot-im、bearbot-recovery、bearbot-subagent、bearbot-telemetry、bearbot-task-monitor
├── sdk/index.ts                        bearbot SDK
├── skills/                             自带技能
├── recovery-profile/settings.json      recovery profile 模板
├── toolchain/                          类型检查工具
└── python/                             uv 安装的 CPython
/usr/local/bin/bearbotd
/usr/local/bin/bearbot-vault
/usr/local/bin/bearbot-ui
/usr/local/bin/python3.14
/usr/local/bin/pi
/usr/local/bin/apt  /usr/local/bin/apt-get  软件包安装包装脚本
/etc/sudoers.d/bearbot                 只允许 bearbot 免密运行 apt 与 apt-get 包装脚本
```

启用凭据库时，运行时还包含：

```
/usr/local/share/ca-certificates/bearbot-vault.crt   root:root 0644  临时根证书
/run/bearbot/vault-ca/                               root:root 0755  公开证书目录
/run/bearbot/vault-ca/ca-bundle.pem                  root:root 0644  系统证书包副本
/run/bearbot/vault/                                  root:bearbot-vault 0750
/run/bearbot/vault-ctl.sock                          root:bearbot-vault 0660
```

## 给 agent 使用的 Python [#给-agent-使用的-python]

镜像用 uv 安装 CPython 到 `/opt/bearbot/python`，并建立 `/usr/local/bin/python3.14`。持久虚拟环境位于 `/bearbot/profile/python`，由 daemon 在不存在时执行 `uv venv --seed` 创建。

agent 进程、试运行、recovery 的环境变量中设置 `VIRTUAL_ENV=/bearbot/profile/python` 与 `UV_LINK_MODE=copy`，`PATH` 中 `/bearbot/profile/python/bin` 排在 `/usr/local/bin` 之前。`python`、`python3`、`pip` 都是虚拟环境中的程序，`uv pip install` 与 `pip install` 安装的包写入 profile 挂载点。

每次启动都比较虚拟环境与镜像解释器的版本，不一致或执行失败时 daemon 报错退出并提示重建命令：

```sh
docker run --rm <挂载参数> bearbot python rebuild
```