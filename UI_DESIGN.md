# bearbot Web UI 设计方案

## 第一部分：现有代码的必要修改与原因

为了将 Web UI 作为独立受控进程 `bearbot-ui` 接入 bearbot 的多进程架构，实现机器人管理员一次性令牌登录、预装遥测扩展采集、按讨论串联合查看对话、实时查看 pi 主会话状态与服务器资源图表，需要对现有代码进行以下最小范围的修改：

### 1. 配置、路径与预装扩展加载（`daemon/internal/config/config.go`、`daemon/internal/layout/paths.go`、`layout/users.go`、`layout/env.go`）
- **修改必要性**：`bearbot.toml` 解析器默认拒绝未知字段，必须新增 `[ui]` 配置段（`enabled`、`listen`、`session_ttl`、`login_token_ttl`、`secure_cookie`）及校验规则；`layout.Paths` 必须新增 `UICtlSock`（`/run/bearbot/ui-ctl.sock`）、`UIBin`（`/usr/local/bin/bearbot-ui`）、`UILog`（`/bearbot/profile/bearbot/logs/ui.log`）、`TelemetryDB`（`/bearbot/profile/bearbot/daemon/telemetry.db`）与 `BearbotTelemetryExt`（`/opt/bearbot/extensions/bearbot-telemetry`）；`layout.Users` 必须支持可选解析并校验独立用户 `bearbot-ui`；`layout/env.go` 的 `AgentArgs` 需追加 `-e p.BearbotTelemetryExt` 以预装遥测插件。

### 2. 守护进程生命周期、事件总线与系统资源采样（`daemon/cmd/bearbotd/run.go`、`daemon/internal/api/adminsock.go`）
- **修改必要性**：`bearbotd` 监管全部子进程。启用 `[ui] enabled = true` 时，需要在 `run.go` 中初始化遥测存储（`telemetry.db`）、启动服务器资源定时采样器、监听 `/run/bearbot/ui-ctl.sock` 并以 `bearbot-ui` 用户（`--rootless` 模式下以当前用户）启动与退避重启 `bearbot-ui`，关闭时按顺序停止。同时在 `adminsock.go` 中支持 `logs ui` 并在 `status` 中输出 UI 进程状态。

### 3. 守护进程内部接口扩展（`daemon/internal/api/api.go`、`api/agentsock.go`、`api/ctl.go`、新增 `api/uisock.go`）
- **修改必要性**：
  - `agent.sock`（`api/agentsock.go`）需要新增遥测上报接口（`POST /v1/telemetry/usage`、`POST /v1/telemetry/turn`、`POST /v1/telemetry/live`），接收预装插件 `bearbot-telemetry` 上报的 Token 用量、阶段耗时与 pi 主会话实时状态。
  - `gateway-ctl.sock`（`api/ctl.go`）需要注册 `ui.approveLogin`（核销一次性登录令牌）与 `ui.threadEvent`（接收 gateway 推送的新消息事件并广播至实时事件总线）。
  - 新增 `/run/bearbot/ui-ctl.sock`（`root:bearbot-ui 0660`，通过 `SO_PEERCRED` 校验对端 UID 与当前 `bearbot-ui` 子进程 PID）提供结构化 JSON 查询、控制操作与实时事件流（NDJSON），供 `bearbot-ui` 通过 WebSocket 向浏览器推送。

### 4. Vault 审计查询与只读数据暴露（`daemon/internal/vault/audit.go`、`vault/manager.go`、`daemon/internal/agent/ops.go`）
- **修改必要性**：`AuditStore.Hosts()` 目前仅返回主机名列表，不包含 `last_seen_at`。需要在 `AuditStore` 与 `Manager` 上新增只读方法 `HostEntries()` 返回带时间戳的滚动主机审计记录（保持原有 `Hosts()` 行为不变，不影响命令行输出）。在 `agent.Supervisor` 上补充只读结构化方法，返回快照列表、故障列表、当前会话文件读取与进程运行指标。

### 5. Gateway 令牌拦截、讨论串查询与实时消息推送（`gateway/src/ingest.ts`、`gateway/src/ctl-server.ts`、`gateway/src/repo.ts`、`gateway/src/outbound.ts`）
- **修改必要性**：
  - 在 `ingest.ts` 消息入口（紧随 `bearbot-` 管理员令牌检测之后）拦截 `^bbui-\S+$` 一次性登录令牌，禁止写入 `message_log` 与转发给 agent，校验管理员身份后调用 `bearbotd` 的 `ui.approveLogin` 并回复确认结果。
  - 在 `repo.ts` 新增只读查询方法，在 `ctl-server.ts` 新增 `threads.list`（按讨论串汇总频道名称、平台、绑定配置、用户/机器人消息计数、最近活跃时间）与 `threads.messages`（分页查询指定讨论串的 `message_log` 历史记录）。
  - 在 `ingest.ts` 与 `outbound.ts` 写入 `message_log` 后，异步向 `bearbotd` 发送非阻塞通知 `ui.threadEvent`，使 Web UI 讨论串页面通过 WebSocket 实时刷新。

### 6. `bearbot-im` 阶段耗时打点事件（`extensions/bearbot-im/src/dispatch.ts`、`src/classifier.ts`、`src/bridge.ts`）
- **修改必要性**：排队等待、准入判断（classifier）、收尾处理与发送消息这四个阶段位于 `bearbot-im` 内部。在关键节点通过 `pi.events.emit("bearbot:telemetry:phase", ...)` 发出轻量内存事件，由预装插件 `bearbot-telemetry` 订阅并汇总，不改变 `bearbot-im` 任何既有调度与消息语义。

### 7. 容器镜像与测试环境同步（`Dockerfile`、`daemon/internal/testenv/`、`extensions/bearbot-im/test/daemon-env.ts`）
- **修改必要性**：`Dockerfile` 需新增前端构建阶段、`bearbot-ui` 二进制编译步骤、`bearbot-ui` 用户（UID 1003，无附加组），并将 `extensions/bearbot-telemetry` 复制至 `/opt/bearbot/extensions/`；测试环境同步链接 `bearbot-telemetry` 与 `UIBin`。

---

## 第二部分：新增模块与完整设计方案

### 1. 进程架构与实时通信拓扑

```mermaid
flowchart LR
    Browser["浏览器（React + WebSocket）"] <-->|"HTTP / WS (/api/v1/ws)"| UI["bearbot-ui (UID 1003)"]
    UI <-->|"ui-ctl.sock (JSON + 事件流)"| Daemon["bearbotd (root)"]
    GW["gateway (bearbot-gw)"] <-->|"gateway-ctl.sock (JSON-RPC)"| Daemon
    Agent["pi + bearbot-im + bearbot-telemetry (bearbot)"] -->|"agent.sock (遥测 + 控制)"| Daemon
    Vault["bearbot-vault (bearbot-vault)"] <-->|"vault-ctl.sock (JSON-RPC)"| Daemon
```

权限与隔离规则：
- `bearbotd` 在 root 模式下通过 `bearbotd __spawn` 启动 `bearbot-ui`，清除全部 Linux capabilities，设置 `setsid`，不附加 `bearbot` 或 `bearbot-vault` 用户组。
- `bearbot-ui` 启动时执行 `RLIMIT_CORE = 0` 与 `PR_SET_DUMPABLE = 0`，禁止内存转储。
- `bearbot-ui` 不直接读取 `/bearbot/config/`、`/bearbot/workspace/`、`/bearbot/profile/`，全部数据与控制均通过 `/run/bearbot/ui-ctl.sock` 完成，`bearbotd` 使用 `SO_PEERCRED` 校验对端 UID 与当前子进程 PID。
- `bearbot-ui` 异常退出时，`bearbotd` 按 1 秒至 60 秒指数退避重启，不影响 `gateway`、`agent` 与 `bearbot-vault`。

### 2. 配置项（`bearbot.toml`）

```toml
[ui]
enabled = false             # 默认关闭
listen = "127.0.0.1:18080"  # HTTP 与 WebSocket 监听地址
session_ttl = "12h"         # 浏览器会话有效期（1m..30d）
login_token_ttl = "5m"      # 一次性登录令牌有效期（30s..30m）
secure_cookie = false       # 置于 HTTPS 反向代理后时设为 true
```

校验规则：无论 `enabled` 是否为 `true`，均校验 `listen`（合法 `host:port`，端口 1..65535 且不为 15001）、`session_ttl` 与 `login_token_ttl`；`enabled = true` 时 `listen` 不能为空且不能与 `[gateway.http] listen` 冲突。`--rootless` 模式允许启用 `[ui]`。

### 3. 一次性令牌鉴权方案

- **令牌格式**：`bbui-<26 位小写 base32 字符>`（128 位 `crypto/rand` 随机熵），内存中仅保存 `SHA-256(strings.ToLower(token))`。
- **完整流程**：
  1. 浏览器请求 `POST /api/v1/auth/challenges`，`bearbot-ui` 向 `bearbotd` 申请挑战并下发绑定该浏览器的 `HttpOnly` Cookie `bbui_challenge`（256 位随机密钥），页面展示 `bbui-...` 令牌、复制按钮与倒计时。
  2. 浏览器发起长轮询 `GET /api/v1/auth/challenges/{id}/wait`。
  3. Bot 管理员在任意聊天平台（Telegram、QQ、Slack、控制台）向机器人发送该 `bbui-...` 令牌。
  4. `gateway` 拦截 `^bbui-\S+$`，不写入 `message_log`、不发往 agent；校验发送者为已登记管理员后调用 `bearbotd` 的 `ui.approveLogin`，核销成功回复 `"Web UI 登录已确认（<identity>）"`，失败回复 `"登录令牌无效、已使用或已过期"`；非管理员发送静默忽略并记录警告日志。
  5. `bearbotd` 原子标记挑战为已批准并唤醒等待中的 `bearbot-ui`；`bearbot-ui` 校验 `bbui_challenge` Cookie 后消费该挑战，签发 256 位随机 `sessionId` 并设置 `bbui_session`（`HttpOnly`、`SameSite=Lax`，配置开启时附加 `Secure`）。
- **持续安全校验**：
  - 所有非幂等 HTTP 请求校验 `X-Bearbot-UI: 1` 请求头与 `Origin` 同源；WebSocket 握手校验 `bbui_session` Cookie 与 `Origin` 同源。
  - 所有写操作与凭据明文查看前，经 `bearbotd` 核验会话 `identity` 仍位于当前管理员列表；管理员被撤销后立即拒绝并销毁会话。
  - 查看真实凭据使用 `POST /api/v1/vault/credentials/{name}/reveal`，设置 `Cache-Control: no-store`，并在 `daemon.log` 记录操作者与凭据名称。

### 4. 预装 Pi 遥测插件（`extensions/bearbot-telemetry/`）

通过 `AgentArgs` 的 `-e /opt/bearbot/extensions/bearbot-telemetry` 自动预装到主 agent 进程中（不加载于 `trial` 与 `recovery`）。

#### 4.1 采集维度
1. **模型与上下文使用**：
   - 订阅 `session_start`、`model_select`、`thinking_level_select`、`session_compact`、`message_end`：
   - 记录当前 `provider`、`modelId`、`thinkingLevel`、上下文窗口占用（通过 `ctx.getContextUsage()` 获取 `tokens`、`contextWindow`、`percent`）。
   - 在每条 assistant 消息结束（`message_end`）时读取 `message.usage`（`input`、`output`、`cacheRead`、`cacheWrite`、`totalTokens`、`cost.total` 等），上报至 `POST /v1/telemetry/usage`。
2. **回合各阶段耗时**：
   - 结合 pi 生命周期钩子（`before_agent_start`、`agent_start`、`turn_start`、`message_start`、`message_end`、`tool_execution_start`、`tool_execution_end`、`turn_end`、`agent_settled`）与 `bearbot-im` 通过 `pi.events` 发出的内部阶段计时事件（`bearbot:telemetry:phase`），采集每个回合的 7 项耗时（毫秒）：
     - `totalMs`（总耗时）
     - `modelMs`（模型生成耗时）
     - `toolMs`（工具调用累计耗时）
     - `queueWaitMs`（排队等待耗时）
     - `classifierMs`（准入判断耗时）
     - `settleMs`（收尾处理耗时）
     - `sendMs`（发送消息耗时）
   - 同时关联当前回合触发来源 `threadId` 与 `channelId`，在回合结束时上报至 `POST /v1/telemetry/turn`。
3. **Pi 主会话实时运行态**：
   - 订阅 `agent_start`、`turn_start`、`message_start`、`message_update`、`message_end`、`tool_execution_start`、`tool_execution_update`、`tool_execution_end`、`session_before_compact`、`session_compact`、`agent_settled`：
   - 实时维护当前状态（`phase`: `idle` | `thinking` | `responding` | `tool_running` | `compacting`）、当前活动工具名称与参数摘要及已执行时长、思考文本流节流预览（最长 500 字符，每 200ms 节流合并一次避免高频刷写）、当前活跃 `threadId`、最近 100 条实时事件环形缓存。
   - 状态变化时异步推送至 `POST /v1/telemetry/live`，上报失败时记录告警且绝不阻塞或影响 agent 正常回合执行。

#### 4.2 守护进程侧持久化与聚合（`daemon/internal/telemetry/`）
- 使用已引入的 `modernc.org/sqlite` 在 `/bearbot/profile/bearbot/daemon/telemetry.db`（WAL 模式）保存两张表：
  - `usage_events`：`id`、`ts`（Unix 毫秒）、`date_local`（`YYYY-MM-DD`）、`provider`、`model`、`thinking_level`、`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`total_tokens`、`cost_usd`、`thread_id`。
  - `turn_metrics`：`id`、`ts`、`thread_id`、`channel_id`、`total_ms`、`model_ms`、`tool_ms`、`queue_wait_ms`、`classifier_ms`、`settle_ms`、`send_ms`、`tool_calls`、`status`。
- 聚合查询接口直接提供：
  - 今日与累计 Token 总量、费用、消息数；
  - 近 14 天按日堆叠统计（`input`、`output`、`cacheRead`、`cacheWrite`、`costUsd`、`messages`）；
  - 今日 Token 构成占比；
  - 最近 200 个回合各阶段耗时的 `p50` 与 `p90` 分位值。
- 定时清理：保留最近 90 天的明细记录（每日汇总统计按天查询，磁盘占用可控）。

### 5. 服务器资源采集（`daemon/internal/sysmon/`）

由 `bearbotd` 直接读取 Linux `/proc` 与系统调用（不派生外部命令），每 2 秒采样一次并保留最近 60 个采样点（2 分钟实时曲线）同时广播到实时事件总线：
- **主机/容器资源**：
  - 内存使用（`/proc/meminfo`：`MemTotal`、`MemAvailable`，计算已用/总量/占比；若存在 cgroup v2 `memory.max` / `memory.current` 则优先取容器限额）；
  - 根分区磁盘（`syscall.Statfs("/")`：已用/总量/占比）；
  - CPU 负载与核心数（`/proc/loadavg` 1/5/15 分钟负载、`runtime.NumCPU()`、`/proc/stat` CPU 使用率）；
  - 系统运行时间（`/proc/uptime`）。
- **bearbot 各进程资源**：
  - 读取 `bearbotd`、`gateway`、`agent`、`bearbot-vault`、`bearbot-ui` 的 PID、运行状态、启动时间、内存 RSS（`/proc/<pid>/statm`）与进程运行时长。

### 6. WebSocket 实时协议（`/api/v1/ws`）

`bearbot-ui` 使用成熟的 `github.com/coder/websocket` 库提供单一多路复用 WebSocket 连接 `/api/v1/ws`：

- **客户端消息**：
  - `{ "type": "subscribe", "topics": ["overview", "session", "threads", "thread:<threadId>", "logs:vault"] }`
  - `{ "type": "unsubscribe", "topics": ["logs:vault"] }`
  - `{ "type": "ping" }`
- **服务端推送消息**：
  - `{ "type": "event", "topic": "overview", "ts": 1734770000000, "data": { ... } }`（状态变更、遥测汇总更新、每 2 秒服务器资源快照）
  - `{ "type": "event", "topic": "session", "ts": ..., "data": { "kind": "state"|"tool_start"|"tool_end"|"thinking"|"message"|"context", ... } }`
  - `{ "type": "event", "topic": "threads", "ts": ..., "data": { "kind": "thread_updated", "thread": { ... } } }`
  - `{ "type": "event", "topic": "thread:<threadId>", "ts": ..., "data": { "kind": "message", "message": { ... } } }`
  - `{ "type": "event", "topic": "logs:<target>", "ts": ..., "data": { "line": "..." } }`
  - `{ "type": "event", "topic": "vault", "ts": ..., "data": { "kind": "sync"|"audit_hosts", ... } }`
- **断线重连**：前端封装统一的 WebSocket 管理器，连接断开后按 1 秒至 15 秒退避重连，重连成功后自动重新订阅当前页面所需主题并触发一次全量状态同步刷新。

### 7. 目录结构

```text
extensions/
└── bearbot-telemetry/
    ├── package.json
    └── index.ts                  # Pi 预装遥测插件：上下文用量、阶段耗时与主会话实时状态采集

daemon/internal/
├── telemetry/
│   ├── store.go                  # telemetry.db SQLite 读写与 14 天趋势 / p50-p90 聚合
│   └── live.go                   # Pi 主会话实时状态与事件环形缓存
├── sysmon/
│   └── sysmon.go                 # Linux /proc + cgroup + Statfs 服务器与多进程资源采样
└── ui/
    ├── hub.go                    # 守护进程侧多主题实时事件总线
    ├── auth.go                   # 一次性登录挑战管理（生成、核销、长轮询唤醒）
    └── runtime.go                # bearbot-ui 子进程启动与退避监管

ui/
├── go.mod                        # 独立 Go 模块 bearbot/ui（依赖 github.com/coder/websocket）
├── cmd/bearbot-ui/main.go        # 进程入口
├── internal/
│   ├── auth/session.go           # 内存会话表与 challengeSecret 绑定
│   ├── ctlclient/client.go       # /run/bearbot/ui-ctl.sock HTTP 与流式事件客户端
│   └── server/
│       ├── server.go             # 路由、鉴权、CSRF、安全响应头
│       ├── handlers_auth.go      # 登录挑战与登出
│       ├── handlers_proxy.go     # REST API 代理
│       ├── ws.go                 # 多路复用 WebSocket Hub 与主题订阅管理
│       ├── static.go             # //go:embed dist/* 托管前端静态资源
│       └── dist/                 # 前端构建产物
└── web/                          # React 19 + TypeScript + Vite + Tailwind CSS v4 + Recharts + Lucide
    └── src/
        ├── api/                  # REST 客户端 + WebSocket 实时订阅 Hook
        ├── components/           # 侧边栏、图表组件、状态徽章、日志查看器、差异对比视图、确认弹窗
        └── pages/
            ├── LoginPage.tsx         # 一次性令牌登录页
            ├── OverviewPage.tsx      # 运行总览（Token 趋势图、构成图、耗时分布、服务器资源仪表盘与进程表）
            ├── ThreadsPage.tsx       # 联合 Gateway 的讨论串列表与实时对话视图
            ├── SessionPage.tsx       # Pi 主会话实时监控（思考状态、工具调用时间线、上下文窗口与会话控制）
            ├── SecretsPage.tsx       # Vault 凭据管理
            ├── AuditLogsPage.tsx     # Vault 滚动主机审计与全组件实时日志流
            ├── IncidentsPage.tsx     # 故障列表、Recovery Session 回放与修复/恢复/回滚控制
            └── DiagnosticsPage.tsx   # 快照与差异、分类器决策、进程退出、检查报告、管理员管理
```

### 8. 前端页面与视觉设计

- **前端框架与工具**：React 19、TypeScript、Vite、Tailwind CSS v4、Recharts（图表渲染）、Lucide Icons。
- **视觉与交互风格**：现代高密度运维控制台风格，默认提供干净的浅色与深色双主题（支持一键切换并记住偏好），清晰的信息层级、圆角卡片、柔和边框与等宽数字/代码字体；顶部状态栏实时显示 WebSocket 连接状态与当前 Agent 状态。
- **七大核心页面**：
  1. **运行总览（Overview）**：
     - 顶部四联 KPI 卡片：今日 Token 用量与费用、累计 Token 用量与消息数、当前模型/提供方/思考等级、活跃讨论串与收发统计；
     - 近 14 天用量趋势（Recharts 堆叠柱状图：输入 / 输出 / 缓存命中 / 缓存写入，支持切换 Token / 费用 / 消息数，悬停查看当日明细）；
     - 今日 Token 构成（Recharts 环形图，展示各分量占比）；
     - 响应耗时分布（7 项阶段耗时的 p50 与 p90 水平对比条形图）；
     - 服务器资源面板（内存、根分区磁盘、CPU 负载三个环形仪表盘，配合系统运行时长、各 bearbot 子进程 PID / RSS / 状态列表，每 2 秒通过 WebSocket 实时刷新）。
  2. **讨论串对话（Threads）**：
     - 左侧为 Gateway 全部讨论串列表（按最近活跃排序，显示平台图标、频道名称、触发模式、收发消息数、未读高亮）；
     - 右侧为实时对话流（区分用户消息、机器人回复、命令与附件），支持向上加载历史、关键字搜索，并在每轮对话旁展示对应的耗时与 Token 消耗徽标；新消息到达时通过 WebSocket 即时插入。
  3. **Pi 主会话（Main Session）**：
     - 顶部会话仪表条：当前 Session ID、模型与思考等级、上下文窗口使用率进度条（已用 Token / 窗口上限），以及快捷操作（新建会话、中止当前回合、压缩会话、重启 Agent）；
     - 实时活动面板：展示当前 pi 是否处于「思考中」「生成回复」「执行工具」或「空闲」，实时展示正在调用的工具名称、参数摘要、耗时计时器与思考内容流预览；
     - 下方为主会话事件与工具调用时间线（合并历史会话 JSONL 与 WebSocket 实时推送）。
  4. **凭据库（Secrets）**：Vault 状态与快照同步版本、凭据列表与搜索、占位令牌一键复制、主机/路径/位置规则抽屉编辑、轮换/删除与限时自动隐藏的明文查看。
  5. **日志与审计（Audit & Logs）**：
     - 标签一：**Vault 主机审计**（`vault-audit.db` 滚动记录，含主机名与最近访问时间、搜索排序、审计状态与一键清空）；
     - 标签二：**实时滚动日志**（支持 `vault`、`daemon`、`gateway`、`agent`、`ui`、`recovery:<id>`，通过 WebSocket 实时推送，支持关键字过滤高亮、暂停滚动与行数调整）。
  6. **故障与恢复（Incidents & Recovery）**：上下文敏感的修复（含强制修复）、恢复运行与回滚控制条；左右分栏展示故障列表、详细尝试记录、Recovery Session JSONL 对话与工具调用回放、实时恢复日志。
  7. **诊断与快照（Diagnostics）**：快照列表与交互式统一差异视图（支持快捷回滚）、分类器决策筛选表、Agent 退出记录、历史检查报告详情、管理员列表与注册令牌生成/撤销。

### 9. 构建与测试方案

- **构建**：
  1. `ui/web`：`npm ci && npm run typecheck && npm run build` 输出至 `ui/internal/server/dist`。
  2. `ui/`：`CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/bearbot-ui ./cmd/bearbot-ui`。
  3. `extensions/`：`node_modules/.bin/tsc -p extensions/tsconfig.json` 覆盖 `bearbot-telemetry` 类型检查。
  4. `Dockerfile` 同步集成上述步骤与 `bearbot-ui` 用户。
- **测试（全部使用真实组件）**：
  1. Go 单元测试：`daemon/internal/telemetry`、`daemon/internal/sysmon`、`daemon/internal/ui`、`daemon/internal/config`、`daemon/internal/vault`、`ui/internal/auth`、`ui/internal/server`。
  2. Gateway 测试：`gateway/test/` 覆盖 `bbui-` 令牌拦截与鉴权、`threads.list` / `threads.messages` 查询与 `ui.threadEvent` 推送。
  3. 端到端集成测试：`daemon/e2e/` 在 `--rootless` 模式下启动真实 `bearbotd` + `gateway` + `bearbot-ui` + `agent`，覆盖一次性令牌聊天登录、WebSocket 订阅实时事件、遥测数据上报与图表聚合查询、讨论串查询、日志流、故障与诊断接口全流程。
