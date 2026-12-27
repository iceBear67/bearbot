# bearbot Web UI 设计方案

## 第一部分：现有代码的必要修改与原因

为了将 Web UI 作为独立受控进程 `bearbot-ui` 接入 bearbot 的多进程架构，实现基于 Passkey 与命令行一次性令牌的认证、`/ui` 控制台路由、预装遥测扩展采集、按讨论串联合查看对话、实时查看 pi 主会话状态与服务器资源图表，需要对现有代码进行以下最小范围的修改：

### 1. 配置、路径与预装扩展加载（`config/config.go`、`layout/paths.go`、`layout/users.go`、`layout/env.go`、`daemon/go.mod`）
- **修改必要性**：
  - `config/config.go` 使用反射驱动结构体标签（`toml`、`dur`、`min`、`nonempty`）解析 `bearbot.toml` 并拒绝未知字段，需要在 `Config` 中新增 `UI` 配置段（`enabled`、`listen`、`base_url`、`passkey`、`rp_id`、`rp_name`、`session_ttl`、`login_token_ttl`）、在 `defaults()` 中设置默认值、在 `validate()` 中校验监听地址、端口冲突、`base_url` 与 WebAuthn 安全上下文条件、`rp_id` 域名合法性以及时长上下界。
  - `layout/paths.go` 使用 `rel` 结构体标签统一管理运行时路径，新增 `UICtlSock`（`/run/bearbot/ui-ctl.sock`）、`UIRunDir`（`/run/bearbot/ui`）、`UIIngestSock`（`/run/bearbot/ui/ingest.sock`）、`UIDataDir`（`/bearbot/profile/bearbot/ui`）、`UIBin`（`/usr/local/bin/bearbot-ui`）、`UILog`（`/bearbot/profile/bearbot/logs/ui.log`）、`UIAuthDB`（`/bearbot/config/ui-auth.db`）、`TelemetryDB`（`/bearbot/profile/bearbot/ui/telemetry.db`）与 `BearbotTelemetryExt`（`/opt/bearbot/extensions/bearbot-telemetry`）。
  - `layout/users.go` 需要参考 `Vault` / `VaultExists` / `VaultGroup` 的模式，支持可选解析并校验独立用户 `bearbot-ui`（不归属于 `bearbot` 与 `bearbot-vault` 用户组，且 `Credential` 返回空附加组 `[]uint32{}`）。
  - `layout/env.go` 的 `AgentArgs` 追加 `-e p.BearbotTelemetryExt` 以预装遥测插件，`AgentEnv` 在 `[ui] enabled = true` 时注入 `BEARBOT_UI_INGEST_SOCKET=/run/bearbot/ui/ingest.sock`。
  - `daemon/go.mod` 引入成熟的 WebAuthn 协议库 `github.com/go-webauthn/webauthn`，由 `bearbotd` 统一完成 Passkey 注册与验证；`ui/go.mod` 引入 `modernc.org/sqlite` 由 `bearbot-ui` 直接维护 `telemetry.db`。

### 2. 守护进程生命周期、CLI 子命令与管理输出（`cmd/bearbotd/main.go`、`api/adminsock.go`、`cli/cli.go`）
- **修改必要性**：
  - `bearbotd` 启动与停止流程位于 `cmd/bearbotd/main.go` 的 `serve` 函数中。启用 `[ui] enabled = true` 时，需要在 `serve` 中创建 `/bearbot/profile/bearbot/ui`（`bearbot-ui:bearbot-ui 0700`）与 `/run/bearbot/ui`（`bearbot-ui:bearbot 02710`，`--rootless` 模式下为 `0700`）、自动将旧路径 `/bearbot/profile/bearbot/daemon/telemetry.db` 迁移至 `/bearbot/profile/bearbot/ui/telemetry.db`、打开认证数据库 `ui-auth.db`（`root 0600`）、启动服务器资源定时采样器、监听 `/run/bearbot/ui-ctl.sock`、以 `bearbot-ui` 用户（`--rootless` 模式下以当前用户）启动并退避监管 `bearbot-ui`（传入 `--ctl-sock`、`--ingest-sock`、`--telemetry-db`、`--agent-uid`），在关闭阶段按顺序停止 `bearbot-ui` 与采样器。
  - 一次性令牌的提交批准仅允许通过命令行工具执行，因此在 `cli/cli.go` 新增 `bearbotd ui approve <token>`、`bearbotd ui passkey list` 与 `bearbotd ui passkey revoke <id>` 子命令，并在 `api/adminsock.go` 注册对应的 `/admin/v1/ui/...` 管理接口；同时在 `adminLogs` 中增加 `ui` 日志目标，在 `adminStatus` 中补充 UI 进程、访问地址与认证状态输出。

### 3. 守护进程内部接口与通知分发（`api/api.go`、`gateway/gateway.go`、新增 `api/uisock.go`）
- **修改必要性**：
  - `gateway/gateway.go` 的 `rpcHandler.Handle` 当前直接忽略 JSON-RPC 通知（`req.Notif`），且对每个普通请求均写入 `Info` 日志；为避免高频讨论串消息产生无效往返与日志刷屏，需要在 `gateway.go` 中增加通知分发回调，接收 gateway 发出的单向通知 `ui.threadEvent` 并直接广播到实时事件总线。
  - 新增 `/run/bearbot/ui-ctl.sock`（`root:bearbot-ui 0660`，通过 `SO_PEERCRED` 校验对端 UID 与当前 `bearbot-ui` 子进程 PID），提供认证挑战与 WebAuthn 协议处理、特权只读查询与控制操作、`recovery` 实时状态、以及实时事件流（NDJSON）。其中凭据部分更新直接调用 `vault.Manager.UpdateFields`，实时日志订阅直接调用 `proc.LogWriter.SubscribeTail(n)` 以保持并发更新安全与日志无漏行无重复。
  - `agent.sock` 保持仅承载特权控制操作；`bearbot-telemetry`、`bearbot-subagent` 与 `bearbot-workflow` 通过 `bearbot-ui` 监听的 `/run/bearbot/ui/ingest.sock` 直接向 `bearbot-ui` 上报遥测、主会话实时态、子代理与工作流事件。

### 4. 只读结构化查询暴露（`vault/audit.go`、`vault/manager.go`、`incident/record.go`、`agent/ops.go`）
- **修改必要性**：
  - `vault.AuditStore.Hosts()` 目前只返回主机名切片，不包含 `last_seen_at`。需要在 `AuditStore` 与 `Manager` 上新增只读方法 `HostEntries()` 返回带时间戳的滚动主机审计记录（保持原有 `Hosts()` 行为不变）。
  - `incident/record.go` 目前只暴露格式化文本列表 `ListText`，需要新增只读方法 `List(p layout.Paths) ([]*Record, error)` 返回结构化故障记录列表（保持 `ListText` 行为不变）。
  - `snapshot.Repo.List(ctx, runningSnapshot)` 已返回结构化 `*snapshot.Listing`，在 `agent.Supervisor` 上补充只读转发方法暴露快照列表、故障列表、当前会话文件读取与进程运行指标。

### 5. Gateway 讨论串查询与实时消息推送（`gateway/src/main.ts`、`ctl-server.ts`、`message-log.ts`、`repo.ts`）
- **修改必要性**：
  - 在 `gateway/src/main.ts` 中将 `log`（`MessageLog`）注入 `CtlServer`，并在 `MessageLog` 写入成功后挂载回调，由 `CtlServer.notify("ui.threadEvent", ...)` 异步推送新消息通知，统一覆盖入站与出站全部写入路径。
  - 在 `message-log.ts` / `repo.ts` 新增讨论串只读聚合与分页查询，并在 `ctl-server.ts` 中遵循现有的 `zod` 校验模式（`rpc(z.object(...), ...)`）注册 `threads.list` 与 `threads.messages`。
  - Gateway 与聊天入口不修改 `ingest.ts`，任何 IM 平台与终端控制台均不接收或核销 Web UI 令牌。

### 6. `bearbot-im` 阶段耗时打点事件（`extensions/bearbot-im/src/dispatch.ts`、`classifier.ts`、`bridge.ts`）
- **修改必要性**：排队等待、准入判断（classifier）、收尾处理与发送消息这四个阶段位于 `bearbot-im` 内部。在关键节点通过 `pi.events.emit("bearbot:telemetry:phase", ...)` 发出轻量内存事件，由预装插件 `bearbot-telemetry` 订阅并汇总，不改变 `bearbot-im` 既有调度与消息语义。

### 7. 容器镜像与测试环境同步（`Dockerfile`、`daemon/internal/testenv/config.go`、`extensions/bearbot-im/test/daemon-env.ts`）
- **修改必要性**：`Dockerfile` 需要新增前端构建阶段、`bearbot-ui` 二进制编译步骤、`bearbot-ui` 系统用户（UID 1003，无登录终端，无附加用户组），并将 `extensions/bearbot-telemetry` 随 `extensions/` 一并打入 `/opt/bearbot/extensions/`。测试环境已将 `/opt/bearbot/extensions` 软链接至仓库 `extensions/` 目录，只需在配置模板中补充 `[ui]` 配置项并支持构建与链接 `bearbot-ui` 二进制。

---

## 第二部分：新增模块与完整设计方案

### 1. 进程架构与实时通信拓扑

```mermaid
flowchart LR
    Browser["浏览器（React + WebSocket）"] <-->|"HTTP / WS (/ui, /ui/api/v1/ws)"| UI["bearbot-ui (UID 1003)"]
    CLI["bearbotd ui approve|passkey (root CLI)"] -->|"admin.sock (root 0600)"| Daemon["bearbotd (root)"]
    UI <-->|"ui-ctl.sock (特权接口 + 守护进程事件流)"| Daemon
    GW["gateway (bearbot-gw)"] <-->|"gateway-ctl.sock (JSON-RPC)"| Daemon
    Agent["pi + bearbot-im / telemetry / subagent / workflow (bearbot)"] -->|"ui/ingest.sock (遥测 + 子代理 + 工作流事件)"| UI
    Agent <-->|"agent.sock (特权控制)"| Daemon
    Recovery["recovery pi (bearbot)"] <-->|"stdin/stdout RPC + agent.sock"| Daemon
    Vault["bearbot-vault (bearbot-vault)"] <-->|"vault-ctl.sock (JSON-RPC)"| Daemon
```

权限与隔离规则：
- `bearbotd` 在 root 模式下通过 `bearbotd __spawn` 启动 `bearbot-ui`，清除全部 Linux capabilities，设置 `setsid`，不附加 `bearbot` 或 `bearbot-vault` 用户组。
- `bearbot-ui` 启动时执行 `RLIMIT_CORE = 0` 与 `PR_SET_DUMPABLE = 0`，禁止内存转储。
- `bearbot-ui` 仅拥有专属目录 `/bearbot/profile/bearbot/ui`（`bearbot-ui:bearbot-ui 0700`，保存 `telemetry.db`）与 `/run/bearbot/ui`（`bearbot-ui:bearbot 02710`，rootless 为 `0700`，内含 `ingest.sock`）；`bearbot-ui` 无法读取 `/bearbot/config/`（包括 `ui-auth.db` 与 `vault.db`）、`/bearbot/profile/bearbot/daemon/`、`/bearbot/workspace/` 与 `/bearbot/profile/agent/`。
- `bearbot-ui` 监听 `/run/bearbot/ui/ingest.sock`（权限 `0660`，依靠目录 `setgid` 继承 `bearbot` 组），并通过 `SO_PEERCRED` 校验对端 `ucred.Uid == agentUID`（仅接受 `bearbot` 用户上报可观测数据）；全部特权认证、凭据库、日志、快照、诊断、故障与 `recovery` 实时流均通过 `/run/bearbot/ui-ctl.sock` 由 `bearbotd` 执行（`SO_PEERCRED` 校验对端 UID 与当前子进程 PID）。
- `ui/internal/ctlclient` 的 `DoRaw` 与 `DoRawLong` 均接受最大 32 MiB 的完整响应体。`Content-Length` 表明响应体超过上限时立即返回错误；读取期间一旦收到超出上限的第一个字节，也立即返回错误并丢弃已读取的内容。代理、聚合与认证接口统一返回 HTTP 502，响应包含 `code: "daemon_response_too_large"` 与 `error` 超限说明，浏览器根据 `code` 显示当前语言的提示。事件流和日志流各自按行限制大小。
- `bearbot-ui` 异常退出时，`bearbotd` 按 1 秒至 60 秒指数退避重启，不影响 `gateway`、`agent` 与 `bearbot-vault`。

### 2. 配置项（`bearbot.toml`）

```toml
[ui]
enabled = false                      # 默认关闭
listen = "127.0.0.1:18080"           # HTTP 与 WebSocket 监听地址
base_url = "http://localhost:18080"  # 浏览器访问的对外基准地址（协议+主机名+可选端口，不含路径）
passkey = true                       # 是否启用 Passkey（WebAuthn）认证；关闭后每次登录均需通过 CLI 发送令牌
rp_id = ""                           # 可选，WebAuthn Relying Party ID；留空时默认取 base_url 的主机名
rp_name = "bearbot"                  # WebAuthn 站点显示名称
session_ttl = "12h"                  # 浏览器会话有效期（1m..30d）
login_token_ttl = "5m"               # 一次性令牌（新设备注册 / 非 Passkey 登录）有效期（30s..30m）
```

校验规则：
- 无论 `enabled` 是否为 `true`，均校验：
  - `listen` 非空时为合法 `host:port`，端口在 `1..65535` 之间且不为 `15001`；
  - `base_url` 非空时为合法 `http://` 或 `https://` 基准地址（必须包含主机名，端口若存在为 `1..65535`，禁止包含用户信息、路径、查询参数或片段；末尾单独 `/` 与 HTTP 80/HTTPS 443 默认端口归一化移除）；
  - `rp_name` 非空；
  - `rp_id` 非空时必须是合法域名（不能为 IP 地址、不含协议/端口/路径），且当 `base_url` 非空时，`base_url` 的主机名必须等于 `rp_id` 或以 `.` + `rp_id` 结尾；
  - `session_ttl` 在 `1m..30d` 之间，`login_token_ttl` 在 `30s..30m` 之间。
- 当 `enabled = true` 时：
  - `listen` 不能为空；
  - `base_url` 不能为空；
  - 当 `passkey = true` 时，`base_url` 必须满足 WebAuthn 安全上下文要求（`https://` 协议，或者主机名为 `localhost` / `*.localhost`），且生效的 `rp_id` 不能为 IP 地址（防止使用 `http://127.0.0.1:...` 或明文 HTTP 域名导致浏览器拒绝创建 Passkey）。
- Cookie 的 `Secure` 属性根据 `base_url` 的协议自动设定（`https` 为 `true`，`http` 为 `false`）；CSRF 与 WebSocket 的 `Origin` 校验以及 WebAuthn 的 `RPOrigins` 严格匹配归一化后的 `base_url`。`--rootless` 模式允许启用 `[ui]`。

### 3. 控制台路由、Passkey 与 CLI 令牌认证方案

#### 3.1 路径挂载与重定向
- 控制台统一挂载在 `/ui` 下：
  - `GET /` 与 `HEAD /` 返回 `307 Temporary Redirect`，`Location: /ui`。
  - `GET /ui`、`GET /ui/` 以及 `/ui/*` 下的前端页面路由均返回构建后的单页应用入口 `index.html`（Vite `base` 设为 `/ui/`，静态资源位于 `/ui/assets/*`）。
  - 所有 REST 接口位于 `/ui/api/v1/*`，WebSocket 接口位于 `/ui/api/v1/ws`。
  - 浏览器认证 Cookie（`bbui_session`、`bbui_challenge`、`bbui_ceremony`）均设置 `Path=/ui`、`HttpOnly`、`SameSite=Lax`（`https` 时附加 `Secure`）。
  - 其他未匹配的根路径请求返回 `404 Not Found`。

#### 3.2 一次性令牌格式与 CLI 唯一审批渠道
- **令牌格式**：`bbui-<26 位小写 base32 字符>`（128 位 `crypto/rand` 随机熵），内存中仅保存 `SHA-256(strings.ToLower(token))`，有效期由 `[ui] login_token_ttl` 控制，待处理挑战上限 64 条。
- **唯一审批方式**：仅允许通过宿主机或容器内命令行运行 `bearbotd ui approve <token>`（经 `/run/bearbot/admin.sock`，权限 `root:root 0600`）向 `bearbotd` 提交核销。聊天平台（Telegram、QQ、Slack、终端控制台）与 Gateway 不提供任何 Web UI 令牌拦截或审批入口。
- **浏览器绑定**：前端发起令牌挑战时，`bearbot-ui` 下发 `HttpOnly` Cookie `bbui_challenge`（256 位随机密钥）绑定当前浏览器，后续轮询与消费必须携带匹配的 Cookie。

#### 3.3 启用 Passkey 模式（`passkey = true`，默认）
Passkey 凭据持久化在 `/bearbot/config/ui-auth.db`（SQLite WAL，`root 0600`，包含 `ui_meta` 表保存随机 32 字节 WebAuthn 用户标识 `user_handle`，以及 `passkeys` 表保存短标识 `key_id` 如 `pk-a1b2c3d4`、原始 `credential_id`、设备名称、完整 `webauthn.Credential` 序列化数据、创建时间与最近使用时间）。全部 WebAuthn 挑战生成与签名验证由 `bearbotd` 调用 `github.com/go-webauthn/webauthn` 完成，前端使用 `@simplewebauthn/browser`。

1. **已注册设备登录（无需产生或发送令牌）**：
   - 登录页点击「使用 Passkey 登录」，前端请求 `POST /ui/api/v1/auth/passkey/login/begin`。
   - `bearbotd` 构造包含全部已注册凭据的 WebAuthn 断言挑战（有效期 2 分钟），`bearbot-ui` 下发 `bbui_ceremony` Cookie 并返回挑战参数。
   - 浏览器调用 `startAuthentication` 完成本地生物识别或安全密钥签名，将断言提交至 `POST /ui/api/v1/auth/passkey/login/finish`。
   - `bearbotd` 校验签名、Origin、RP ID 与签名计数器（`sign_count`）并更新 `last_used_at`；校验通过后 `bearbot-ui` 签发绑定该 `key_id` 的 256 位随机 `bbui_session` Cookie 并进入 `/ui`。
2. **新设备注册 Passkey（仅此时产生注册令牌）**：
   - 登录页切换至「注册新设备」，输入设备名称后请求 `POST /ui/api/v1/auth/passkey/register/challenge`。
   - `bearbotd` 生成用途为 `passkey_register` 的一次性令牌 `bbui-...`；页面展示令牌、可直接复制的 `bearbotd ui approve bbui-...` 命令与倒计时，并发起长轮询 `GET /ui/api/v1/auth/challenges/{id}/wait`。
   - 运维人员在终端执行 `bearbotd ui approve bbui-...`（容器环境为 `docker exec bearbot bearbotd ui approve bbui-...`）；`bearbotd` 原子标记该挑战为已批准并唤醒等待中的浏览器，终端输出已批准的设备名称。
   - 浏览器收到批准状态后展示「创建 Passkey」按钮（确保在 Safari、Chrome 与 Firefox 上均处于用户点击手势上下文中）；点击后前端请求 `POST /ui/api/v1/auth/passkey/register/begin` 获取 `PublicKeyCredentialCreationOptions`（通过 `ExcludeCredentials` 排除已注册凭据），调用 `startRegistration` 生成凭据并提交至 `POST /ui/api/v1/auth/passkey/register/finish`。
   - `bearbotd` 验证注册响应并将新 Passkey 写入 `ui-auth.db`，原子消费该注册挑战；`bearbot-ui` 随即签发 `bbui_session` Cookie 并直接进入 `/ui`。
   - 在 `passkey = true` 时，`bearbotd` 拒绝创建纯令牌登录挑战。
3. **Passkey 管理与撤销**：
   - 可通过命令行 `bearbotd ui passkey list` / `bearbotd ui passkey revoke <key-id>`，或在已登录的 Web UI 诊断与安全页面查看、撤销已注册设备。
   - 撤销任意 Passkey 时，`bearbotd` 删除对应记录并经事件总线广播 `auth_revoked`，`bearbot-ui` 立即销毁该 `key_id` 关联的全部活跃会话并断开对应 WebSocket 连接。

#### 3.4 关闭 Passkey 模式（`passkey = false`）
- 后端禁用全部 Passkey 注册与登录接口（返回 `403 Forbidden`），登录页仅展示 CLI 一次性令牌登录流程。
- 每次登录时，浏览器请求 `POST /ui/api/v1/auth/token/challenge` 生成用途为 `token_login` 的一次性令牌 `bbui-...` 并长轮询 `GET /ui/api/v1/auth/challenges/{id}/wait`。
- 运维人员通过命令行执行 `bearbotd ui approve bbui-...` 批准后，`bearbot-ui` 校验 `bbui_challenge` Cookie 并消费该挑战，签发 `bbui_session` Cookie 进入 `/ui`。会话过期或主动登出后需再次通过 CLI 审批新令牌。

#### 3.5 持续安全校验
- 所有非只读 HTTP 请求校验 `X-Bearbot-UI: 1` 请求头与 `Origin == base_url`；WebSocket 握手校验 `bbui_session` Cookie 与 `Origin == base_url`。
- 查看真实凭据（`POST /ui/api/v1/vault/credentials/{name}/reveal`）与签发管理员绑定令牌（`POST /ui/api/v1/admins/token`）均设置 `Cache-Control: no-store` 且跳过 gzip 压缩；Passkey 注册、Passkey 登录、Passkey 撤销、CLI 令牌审批与凭据明文查看均写入 `daemon.log` 审计记录。Passkey `finish` 接口校验请求体大小不超过 1 MiB（超出返回 `413`）且为合法 JSON（否则返回 `400`）。

### 4. 预装 Pi 遥测插件（`extensions/bearbot-telemetry/`）

通过 `AgentArgs` 的 `-e /opt/bearbot/extensions/bearbot-telemetry` 自动预装到主 agent 进程中（不加载于 `trial` 与 `recovery`）；`[ui] enabled = true` 时 `AgentEnv` 设置 `BEARBOT_UI_INGEST_SOCKET=/run/bearbot/ui/ingest.sock`（`bearbot-im` 读取后立即从 `process.env` 中移除并通过进程级配置共享给遥测、子代理与工作流扩展），`[ui] enabled = false` 时未设置该变量，扩展停止采集与上报。

#### 4.1 采集维度
1. **模型与上下文使用**：
   - 订阅 `session_start`、`model_select`、`thinking_level_select`、`session_compact`、`message_end`：
   - 记录当前 `provider`、`modelId`、`thinkingLevel`、上下文窗口占用（通过 `ctx.getContextUsage()` 获取 `tokens`、`contextWindow`、`percent`）。
   - 在每条 assistant 消息结束（`message_end`）时读取 `message.usage`（`input`、`output`、`cacheRead`、`cacheWrite`、`totalTokens`、`cost.total` 等），上报至 `POST /v1/telemetry/usage`。
   - 同时跟踪每条 assistant 消息首个流式增量事件（`thinking_delta`、`text_delta`、`toolcall_delta`，无增量时退至首个内容块开始事件）的到达时刻，相对 `message.timestamp` 计算首字延迟 `ttftMs`（并约束在 `0..durationMs` 范围内），在 `message_end` 时通过 `pi.appendEntry("bearbot-telemetry:timing", { messageTimestamp, ttftMs })` 持久化到会话 JSONL（不进入模型上下文）。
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
   - 实时维护当前状态（`phase`: `idle` | `thinking` | `responding` | `tool_running` | `compacting`）、当前活动工具名称与参数摘要及已执行时长、思考文本流节流预览（最长 500 字符，每 200ms 节流合并一次避免高频刷写）、当前活跃 `threadId`、最近 100 条实时事件环形缓存（连续同类型且同 `threadId` 的 `thinking` / `text_delta` 事件直接覆盖上一条，不重复占用缓存名额）。
   - 状态变化时异步推送至 `POST /v1/telemetry/live`，上报失败时记录告警且绝不阻塞或影响 agent 正常回合执行。

#### 4.2 `bearbot-ui` 侧持久化与聚合（`ui/internal/telemetry/`）
- 使用 `modernc.org/sqlite` 在 `/bearbot/profile/bearbot/ui/telemetry.db`（WAL 模式，`bearbot-ui 0600`）保存两张表；若旧路径 `/bearbot/profile/bearbot/daemon/telemetry.db` 存在且新路径不存在，`bearbotd` 在启动 `bearbot-ui` 前自动完成原子迁移与属主调整：
  - `usage_events`：`id`、`ts`（Unix 毫秒）、`date_local`（`YYYY-MM-DD`）、`provider`、`model`、`thinking_level`、`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`total_tokens`、`cost_usd`、`thread_id`。
  - `turn_metrics`：`id`、`ts`、`thread_id`、`channel_id`、`total_ms`、`model_ms`、`tool_ms`、`queue_wait_ms`、`classifier_ms`、`settle_ms`、`send_ms`、`tool_calls`、`status`。
- 聚合查询接口（`GET /ui/api/v1/telemetry/summary` 由 `bearbot-ui` 本地直出；`GET /ui/api/v1/overview`、`GET /ui/api/v1/session` 与 `GET /ui/api/v1/threads/{id}/messages` 由 `bearbot-ui` 先请求 `bearbotd` 再合并本地遥测与 `LiveState` 数据；支持可选查询参数 `date=YYYY-MM-DD` 或 `start=YYYY-MM-DD&end=YYYY-MM-DD`）直接提供：
  - 所选单日或区间（`range`、`selected`）、今日（`today`）与 90 天留存累计（`total`）Token 总量、费用、消息数；
  - 按日堆叠统计（`input`、`output`、`cacheRead`、`cacheWrite`、`costUsd`、`messages`）：单日模式返回截至所选日期的 14 天窗口，多日区间返回区间内全部自然日；
  - 所选时段的 Token 构成占比；
  - 最近 200 个回合（显式指定日期/区间时限定于对应本地时间范围）各阶段耗时的 `p50` 与 `p90` 分位值，以及最近 20 个回合的阶段耗时明细（`recentTurns`，按时间升序排列）。
- 定时清理：保留最近 90 天的明细记录。

#### 4.3 子代理实时数据通路（`extensions/bearbot-subagent/` 与 `ui/internal/subagent/`）
- `bearbot-subagent` 随主 agent 预装（`AgentArgs` 与 `TrialArgs`），工具派发/恢复/停止立即返回；后台会话把 `started`、`resumed`、`thinking`、`text`、`tool_start`、`tool_end`、`completed`、`failed`、`timed_out`、`stopped` 连同轮次/工具调用/Token、会话文件、产物路径、恢复次数与超时直连上报到 `bearbot-ui` 的 `POST /v1/subagents/event`（`/run/bearbot/ui/ingest.sock`）。
- `bearbot-ui` 的 `ui/internal/subagent.Store` 在内存中保留运行摘要、状态（运行中/已完成/失败/超时/已停止）、可恢复标记、当前工具、轮次、工具调用数、Token 统计、会话文件/产物路径、恢复次数与最多 500 条事件（最多 50 次运行）；思考/文本事件存储为当前助手消息的累积正文，相邻同类事件替换合并，详情页一次读取即可还原完整步骤。`resumed` 事件把状态改回运行中并清空旧错误/结果，`completed`/`failed`/`timed_out`/`stopped` 均标记为可恢复。
- 查询接口：`GET /ui/api/v1/subagents` 与 `GET /ui/api/v1/subagents/{id}` 由 `bearbot-ui` 在统一认证保护下直接读取本地 `subagent.Store` 并设置 `Cache-Control: no-store`，支持可选 `afterSeq` 查询参数按递增序号增量拉取（缓冲区淘汰或序号重置时返回全量事件并置 `reset: true`）；id 必须匹配 `^[A-Za-z0-9._-]{1,100}$`，不存在返回 404，没有公开网络入口。
- 界面效果（静态演示数据）：[子代理列表](docs/screenshots/subagents-list.png)、[子代理详情](docs/screenshots/subagents-detail.png)。页面位于 `ui/web/src/pages/SubagentsPage.tsx`，复用主会话的 `AssistantMessageView`、`ToolCallCard`、`ThinkingBlock`、`UserMessageBubble` 与 `StatusBadge`；列表支持按状态排序（按「运行中 → 已完成 → 失败（含超时/已停止/已取消）」分大类、分类内按时间倒序，默认进行中/已完成优先，可切换失败优先）、按时间排序（最新优先 / 最早优先）以及按工作流合并为可展开分组（汇总子代理数量、状态分布、轮次/工具/Token 统计并支持跳转工作流详情）；卡片展示定义名、状态徽标、恢复次数（大于 0 时）、所属工作流/阶段、轮次/工具/Token、耗时与开始时间；详情页展示模型、来源、超时、恢复次数、会话 id 与产物路径（由工作流派发时同时展示所属工作流标识并支持跳转），并在已完成、失败、超时或停止时提示主会话用 `subagent_resume` 继续（已完成状态提示需传入 `instruction`），页面本身只读（恢复/停止权限只属于主会话工具，受 classifier 检查）。

#### 4.4 工作流实时数据通路（`extensions/bearbot-workflow/` 与 `ui/internal/workflow/`）
- `bearbot-workflow` 随主 agent 预装（`AgentArgs` 与 `TrialArgs`），将 `started`、`resumed`、`phase_started`、`phase_completed`、`phase_failed`、`subagent_linked`、`log`、`completed`、`failed`、`timed_out`、`cancelled` 直连上报到 `bearbot-ui` 的 `POST /v1/workflows/event`（`/run/bearbot/ui/ingest.sock`）。
- `bearbot-ui` 的 `ui/internal/workflow.Store` 保留最近 50 次工作流摘要、阶段明细、关联子代理引用与最多 500 条带递增 `seq` 的事件，直接通过 `WSHub` 广播 `workflows` 与 `workflow:<workflowId>` 主题。
- 查询接口：`GET /ui/api/v1/workflows` 与 `GET /ui/api/v1/workflows/{id}` 由 `bearbot-ui` 在统一认证保护下直接读取本地 `workflow.Store` 并设置 `Cache-Control: no-store`，支持 `afterSeq` 增量拉取；页面位于 `ui/web/src/pages/WorkflowsPage.tsx`，只读展示并与「子代理」详情页双向跳转。

### 5. 服务器资源采集（`daemon/internal/sysmon/`）

由 `bearbotd` 直接读取 Linux `/proc` 与系统调用（不派生外部命令），每 2 秒采样一次并保留最近 60 个采样点（2 分钟实时曲线）同时广播到实时事件总线：
- **主机/容器资源**：
  - 内存使用（`/proc/meminfo`：`MemTotal`、`MemAvailable`，计算已用/总量/占比；若存在 cgroup v2 `memory.max` / `memory.current` 则优先取容器限额）；
  - 根分区磁盘（`syscall.Statfs("/")`：已用/总量/占比）；
  - CPU 负载与核心数（`/proc/loadavg` 1/5/15 分钟负载、`runtime.NumCPU()`、`/proc/stat` CPU 使用率）；
  - 系统运行时间（`/proc/uptime`）。
- **bearbot 各进程资源**：
  - 读取 `bearbotd`、`gateway`、`agent`、`bearbot-vault`、`bearbot-ui` 的 PID、运行状态、启动时间、内存 RSS（`/proc/<pid>/statm`）与进程运行时长。

### 6. WebSocket 实时协议（`/ui/api/v1/ws`）

`bearbot-ui` 使用 `github.com/coder/websocket` 提供单一多路复用 WebSocket 连接 `/ui/api/v1/ws`：

- **客户端消息**：
  - `{ "type": "subscribe", "topics": ["overview", "session", "incidents", "recovery:<incidentId>", "subagents", "subagent:<runId>", "threads", "thread:<threadId>", "logs:vault"] }`
  - `{ "type": "unsubscribe", "topics": ["logs:vault"] }`
  - `{ "type": "ping" }`
- **服务端推送消息**：
  - `{ "type": "event", "topic": "overview", "ts": 1734770000000, "data": { ... } }`（状态变更、遥测汇总更新、每 2 秒服务器资源快照）
  - `{ "type": "event", "topic": "session", "ts": ..., "data": { "kind": "state"|"tool_start"|"tool_end"|"thinking"|"message"|"context", ... } }`
  - `{ "type": "event", "topic": "threads", "ts": ..., "data": { "kind": "thread_updated", "thread": { ... } } }`
  - `{ "type": "event", "topic": "thread:<threadId>", "ts": ..., "data": { "kind": "message", "message": { ... } } }`
  - `{ "type": "event", "topic": "logs:<target>", "ts": ..., "data": { "line": "..." } }`（单个客户端同时订阅的 `logs:*` 流上限为 8 条）
  - `{ "type": "event", "topic": "vault", "ts": ..., "data": { "kind": "sync"|"audit_hosts", ... } }`
  - `{ "type": "event", "topic": "subagents", "ts": ..., "data": { "kind": "update", "run": { ...SubagentSummary } } }`
  - `{ "type": "event", "topic": "subagent:<runId>", "ts": ..., "data": { "kind": "event", "event": { ...SubagentEvent } } }`
  - `{ "type": "event", "topic": "workflows", "ts": ..., "data": { "kind": "update", "run": { ...WorkflowSummary } } }`
  - `{ "type": "event", "topic": "workflow:<workflowId>", "ts": ..., "data": { "kind": "event", "event": { ...WorkflowEvent } } }`
  - `{ "type": "event", "topic": "incidents", "ts": ..., "data": { "kind": "recovery_start"|"recovery_stop", "incidentId": "..." } }`
  - `{ "type": "event", "topic": "recovery:<incidentId>", "ts": ..., "data": { "kind": "state"|"tool_start"|"tool_end"|"thinking"|"text_delta"|"message", ... } }`
- **断线重连**：前端封装统一的 WebSocket 管理器，连接断开后按 1 秒至 15 秒退避重连，重连成功后自动重新订阅当前页面所需主题并触发一次全量状态同步刷新。

### 7. 目录结构

```text
extensions/
├── bearbot-telemetry/
│   ├── package.json
│   └── index.ts                  # Pi 预装遥测插件：上下文用量、阶段耗时与主会话实时状态采集（直连 ingest.sock）
├── bearbot-subagent/
│   ├── package.json
│   ├── index.ts                  # Pi 预装子代理扩展：subagent / subagent_list / subagent_resume / subagent_stop 工具
│   └── src/                      # definitions.ts 定义解析、runner.ts 隔离会话与产物/超时、resume.ts 持久化与恢复、report.ts UI 上报
└── bearbot-workflow/
    ├── package.json
    ├── index.ts                  # Pi 预装工作流扩展：workflow_* 工具与沙盒编排
    └── src/                      # sandbox.ts、engine.ts、store.ts、report.ts UI 上报

daemon/internal/
├── sysmon/
│   └── sysmon.go                 # Linux /proc + cgroup + Statfs 服务器与多进程资源采样
└── ui/
    ├── hub.go                    # 守护进程侧多主题实时事件总线（含 auth_revoked 广播）
    ├── store.go                  # ui-auth.db SQLite 持久化（user_handle 与 Passkey 凭据表）
    ├── auth.go                   # Passkey WebAuthn 协议校验与 CLI 一次性令牌挑战管理
    └── runtime.go                # bearbot-ui 子进程启动、退避监管与旧 telemetry.db 自动迁移

ui/
├── go.mod                        # 独立 Go 模块 bearbot/ui（依赖 github.com/coder/websocket 与 modernc.org/sqlite）
├── cmd/bearbot-ui/main.go        # 进程入口（同时监听浏览器 HTTP/WS 与 agent 上报 ingest.sock）
├── internal/
│   ├── auth/session.go           # 内存会话表（关联 Passkey key_id）与 challenge/ceremony Cookie 绑定
│   ├── ctlclient/client.go       # /run/bearbot/ui-ctl.sock HTTP 与流式事件客户端
│   ├── sqliteutil/open.go        # 0600 WAL SQLite 打开与配套文件权限加固
│   ├── runstore/store.go         # 通用有界运行记录与事件环形缓存
│   ├── telemetry/
│   │   ├── store.go              # telemetry.db SQLite 读写与 14 天趋势 / p50-p90 聚合
│   │   └── live.go               # Pi 主会话实时状态与事件环形缓存
│   ├── subagent/store.go         # 子代理运行摘要与事件流内存存储（最多 50 次 / 500 事件）
│   ├── workflow/store.go         # 工作流运行摘要、阶段明细与事件流内存存储（最多 50 次 / 500 事件）
│   └── server/
│       ├── server.go             # / 重定向至 /ui、路由、鉴权、CSRF、安全响应头与 agent_state 状态同步
│       ├── ingest.go             # /run/bearbot/ui/ingest.sock 监听（SO_PEERCRED UID 校验）与事件接收广播
│       ├── handlers_local.go     # 本地直出（telemetry/subagents/workflows）与守护进程响应聚合（overview/session/threads）
│       ├── handlers_auth.go      # Passkey 登录/注册、CLI 令牌登录、Passkey 管理与登出
│       ├── handlers_proxy.go     # 特权 REST API 代理
│       ├── ws.go                 # 多路复用 WebSocket Hub、主题订阅与会话撤销断连
│       ├── static.go             # //go:embed dist/* 托管 /ui 前端静态资源
│       └── dist/                 # 前端构建产物（Vite base: "/ui/"）
├── package.json                  # UI 前端 npm workspaces（packages/client、web）与统一锁文件
├── packages/client/              # 独立发布的 @bearbot/ui-client（框架无关 HTTP API 与 WebSocket 客户端及协议类型，零运行时依赖）
│   ├── src/
│   │   ├── index.ts              # 聚合公开入口（.）
│   │   ├── http.ts               # createBearbotClient、ApiError、isUnauthenticatedAuthPath（./http）
│   │   ├── ws.ts                 # WSManager、createWSManager、wsTopics（./ws）
│   │   └── types.ts              # /ui/api/v1 全部请求/响应与实时事件类型（./types）
│   ├── scripts/                  # 发布版本解析与 tarball 独立构建验证脚本
│   └── test/                     # 真实 HTTP/WS 服务器集成测试、导出面与类型检查测试
└── web/                          # React 19 + TypeScript + Vite + material (Material Design 3) + Tailwind CSS v4 + Recharts + Lucide + @simplewebauthn/browser
    └── src/
        ├── api/                  # 消费 @bearbot/ui-client 的薄适配层（附加 i18n 错误文案、展示格式化工具与 React WS Hooks）
        ├── i18n/                 # 简体中文 / 英文双语词典、语言偏好持久化与 React Context
        ├── theme/                # 基于 material/theme/2025 的 Material Design 3 动态色阶（跟随系统 / 浅色 / 深色）与图表色板
        ├── components/           # 基于 material/react 的自适应导航框架、主题与语言切换器、图表组件、状态徽章、差异对比视图、对话框与会话组件
        └── pages/
            ├── LoginPage.tsx         # Passkey 登录、新设备 CLI 审批注册、非 Passkey 令牌登录页
            ├── OverviewPage.tsx      # 运行总览（Token 趋势图、构成图、耗时分布、服务器资源仪表盘与进程表）
            ├── ThreadsPage.tsx       # 联合 Gateway 的讨论串列表与实时对话视图
            ├── SessionPage.tsx       # Pi 主会话实时监控（思考状态、工具调用时间线、上下文窗口与会话控制）
            ├── SubagentsPage.tsx     # 后台子代理列表与详情（状态、当前工具、流式步骤，复用会话组件）
            ├── SecretsPage.tsx       # Vault 凭据管理
            ├── AuditLogsPage.tsx     # Vault 滚动主机审计与全组件实时日志流
            ├── IncidentsPage.tsx     # 故障列表、Recovery Session 回放与修复/恢复/回滚控制
            └── DiagnosticsPage.tsx   # 快照与差异、分类器决策、进程退出、检查报告、管理员与 Passkey 设备管理
```

### 8. 前端页面与视觉设计

- **前端框架与工具**：React 19、TypeScript、Vite（`base: "/ui/"`）、`material`（`md3.io` Material Design 3 组件库与 2025 动态配色方案）、Tailwind CSS v4、Recharts（图表渲染）、Lucide Icons、`@simplewebauthn/browser`（Passkey 交互）。
- **视觉与交互风格**：基于 `material/react` 组件库与 `material/theme/2025` 动态色阶构建的 Material Design 3 Expressive 运维控制台，全站卡片仅通过容器色阶区分层级，去除常规卡片投影；默认采用「跟随系统」主题模式，通过外置首屏脚本 `/ui/theme-init.js`（符合 `script-src 'self'` CSP）在渲染前应用主题标记与 `theme-color`，并实时监听操作系统 `prefers-color-scheme` 变化，同时通过顶部应用栏右上角的单按钮循环切换并记忆「跟随系统 / 浅色 / 深色」三态偏好。界面支持简体中文（`zh-CN`，默认）与英文（`en-US`）双语切换，通过外置首屏脚本 `/ui/locale-init.js`（符合 `script-src 'self'` CSP，并由 Service Worker 预缓存）在渲染前根据 `localStorage` 或浏览器语言设置 `document.documentElement.lang` 与页面标题，登录页右上角、桌面端侧边栏、平板端折叠栏与手机端抽屉菜单均提供语言切换入口；离线 503 提示依据浏览器语言返回对应文案。界面按桌面端展开式 `NavigationRail`、平板端折叠式 `NavigationRail` 与手机端 `AppBar` 配合模态 `NavigationDrawer` 三级断点自适应，并支持移动端 PWA 安装（提供语言中性 `/ui/manifest.webmanifest`、标准及 `maskable` 与 Apple Touch 图标、仅缓存静态外壳并跳过 `/ui/api/` 的 `/ui/sw.js` Service Worker、`no-cache` 响应头以及安全区留白）；讨论串与故障页在窄屏下采用列表与详情切换视图，宽表页面在手机端切换为卡片列表。顶部应用栏实时显示 WebSocket 连接状态、当前 Agent 状态与主题切换按钮。
- **八大核心页面**：
  1. **运行总览（Overview）**：
     - 顶部日期与区间控制条：提供「今日 / 昨日 / 近 7 天 / 近 14 天 / 近 30 天」快捷预设、前后时段步进按钮，以及基于 `material/react` 模态区间 `Datepicker` 的日期选择器（双击同一天即为单日）；
     - Material 3 Expressive 便当盒主指标区：所选时段 Token 与费用主卡片与 90 天累计卡片采用高对比彩色容器色阶与占据主体约三分之二面积的大字号彩色核心数字，搭配费用、消息数与缓存命中率胶囊徽标；侧栏紧凑呈现活跃讨论串统计与当前模型/思考等级；
     - 用量趋势（Recharts 堆叠柱状图：输入 / 输出 / 缓存命中 / 缓存写入，支持切换 Token / 费用 / 消息数，点击柱条可直接切至对应单日；纵轴刻度与提示框按当前指标格式化：Token 使用 `formatNumber` 的 K / M / B 缩写，费用带 `$` 前缀，消息数为整数）；
     - 所选时段 Token 构成（Recharts 环形图与居中总量数字，配合分量占比色阶网格）；
     - 最近回合处理耗时（p50 / p90 阶段摘要卡片，配合最近 20 轮回合的模型生成 / 工具调用 / 发送消息 / 其他阶段堆叠柱状图）；
     - 服务器资源面板（内存、根分区磁盘、CPU 负载三个环形仪表盘，配合系统运行时长、各 bearbot 子进程 PID / RSS / 状态列表，每 2 秒通过 WebSocket 实时刷新）；
     - Gateway 与接入平台状态条（展示各平台当前连接状态；当存在历史 `lastError` 且当前已恢复连接时，以弱化样式标注“上次错误（时间，当前已恢复）”，避免与当前断连错误混淆）。
  2. **讨论串对话（Threads）**：
     - 左侧为 Gateway 全部讨论串列表（按最近活跃排序，显示平台图标、频道名称、触发模式、收发消息数、未读高亮；首次加载或搜索加载时展示列表骨架屏）；
     - 右侧为实时对话流（区分用户消息、机器人回复、命令与附件；首次加载、切换讨论串或筛选消息加载时展示聊天气泡骨架屏），支持向上加载历史、关键字搜索，并在每轮对话旁展示对应的耗时与 Token 消耗徽标；新消息到达时通过 WebSocket 即时插入。
  3. **Pi 主会话（Main Session）**：
     - 顶部会话操作条：模型与思考等级、实时阶段徽标，以及快捷操作（新建会话、压缩会话、重启 Agent、事件流抽屉）；
     - 底部状态与控制胶囊条：实时活动状态（思考中 / 生成回复 / 执行工具 / 空闲与来源讨论串）、上下文窗口使用率进度条（已用 Token / 窗口上限）、系统与内部消息显隐开关，以及中止当前回合或手动刷新按钮；
     - 中间为主会话事件与工具调用时间线（合并历史会话 JSONL 与 WebSocket 实时推送）；`GET /ctl/v1/session` 基于字节偏移分页（`limit` 默认 40、上限 2000，前端首次拉取 40 条、向上加载更早历史与增量同步各 80 条；`maxBytes` 默认 1 MiB、上限 8 MiB；向后分页遇到单条超过 `maxBytes` 的大记录时按完整行读取至 16 MiB 单行上限，超限或损坏行则跳过并继续前翻，确保不会提前截断历史）；每条助手消息底部除模型、耗时与 Token/费用外，还展示首字延迟（`TTFT`）与输出速度（`tok/s`，存在 `bearbot-telemetry:timing` 时按扣除 TTFT 的解码耗时计算，缺少 TTFT 的历史消息按整体模型耗时计算；同一回合多轮工具调用合并为一条消息时汇总各次请求并支持悬停查看逐次明细）。
  4. **子代理（Subagents）**：卡片列表支持按状态排序（按「运行中 → 已完成 → 失败（含超时/已停止/已取消）」分大类、分类内按时间倒序，默认进行中/已完成优先，可切换失败优先）、按时间排序（最新优先 / 最早优先）与按工作流合并（将同一工作流派发的子代理折叠为可展开分组，汇总工作流状态、子代理数量与状态分布、累计轮次/工具/Token、耗时及工作流详情入口），单张卡片展示后台子代理定义名、状态徽标（运行中/已完成/失败/超时/已停止）、恢复次数（大于 0 时）、任务摘要、当前工具、轮次/工具调用/Token 与耗时；点击进入聊天式详情页并支持返回列表，复用主会话的 `AssistantMessageView`、`ToolCallCard`、`ThinkingBlock`、`UserMessageBubble` 组件展示任务、思考过程、工具调用与流式文本，详情元数据条显示模型、来源、超时、恢复次数、产物路径、会话 id 与（若属于工作流）所属工作流跳转入口，可恢复状态给出 `subagent_resume` 提示，通过 `subagents` / `subagent:<runId>` / `workflows` 主题实时刷新。
  5. **工作流（Workflows）**：卡片列表置顶运行中的工作流，展示工作流名称、状态、当前阶段、已完成/总阶段数、关联子代理数与耗时；只读详情页按阶段时间线展示每阶段状态、阶段产出、关联子代理跳转卡片、脚本折叠查看、日志流、产物路径与 `workflow_resume` 恢复提示，通过 `workflows` / `workflow:<workflowId>` 主题实时刷新。
  5. **凭据库（Secrets）**：Vault 状态与快照同步版本、凭据列表与搜索、占位令牌一键复制、主机/路径/位置规则抽屉编辑、轮换/删除与限时自动隐藏的明文查看；使用审计支持按凭据分组与时间明细视图，时间明细按每页 20 条分页。
  6. **日志与审计（Audit & Logs）**：
     - 标签一：**Vault 主机审计**（`vault-audit.db` 滚动记录，含主机名与最近访问时间、搜索排序、审计状态与一键清空）；
     - 标签二：**实时滚动日志**（支持 `vault`、`daemon`、`gateway`、`agent`、`ui`、`recovery:<id>`，通过 WebSocket 实时推送，支持关键字过滤高亮、暂停滚动与行数调整）。
  7. **故障与恢复（Incidents & Recovery）**：上下文敏感的修复（含强制修复）、恢复运行（维护状态直接恢复，修复中先 `steer` 中断 recovery 并进入 `resuming` 中间状态，待其退出后切换为恢复运行）与回滚控制条；左右分栏展示故障列表、详细尝试记录、Recovery Session JSONL 分页增量回放与流式实时活动视图（复用主会话的 `useJsonlLiveSession`、`SessionTimeline`、`useAutoFollowScroll`）、实时恢复日志，通过 `incidents` / `recovery:<incidentId>` 主题实时刷新。
  8. **诊断与快照（Diagnostics）**：快照列表与交互式统一差异视图（支持快捷回滚）、分类器决策筛选表、Agent 退出记录、历史检查报告列表与详情（列表按每页 10 条分页）、IM 管理员列表与令牌管理、已注册 Passkey 设备列表与撤销。检查请求或历史列表加载失败时，清除旧列表和旧报告，提示请求错误；仅在成功读取空列表后显示“暂无历史检查报告”。检查成功但随后刷新历史列表失败时，仍展示刚返回的报告。

### 9. 构建与测试方案

- **构建**：
  1. `ui/` workspaces：`npm --prefix ui ci && npm --prefix ui run build -w @bearbot/ui-client && npm --prefix ui run typecheck -w @bearbot/ui-client && npm --prefix ui run typecheck:test -w @bearbot/ui-client && npm --prefix ui run typecheck -w bearbot-ui-web && npm --prefix ui run typecheck:test -w bearbot-ui-web && npm --prefix ui run build -w bearbot-ui-web` 输出至 `ui/internal/server/dist`；`npm --prefix ui run verify:pack -w @bearbot/ui-client` 通过 `npm pack` 验证 `examples/custom-ui` 独立构建。
  2. `ui/`：`CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/bearbot-ui ./cmd/bearbot-ui`。
  3. `extensions/`：`node_modules/.bin/tsc -p extensions/tsconfig.json` 覆盖 `bearbot-telemetry` 类型检查。
  4. `Dockerfile` 同步集成上述步骤与 `bearbot-ui` 用户。
- **测试（全部使用真实组件）**：
  1. Go 单元测试：`ui/internal/telemetry`、`ui/internal/subagent`、`ui/internal/workflow`、`ui/internal/runstore`、`ui/internal/sqliteutil`、`ui/internal/auth`、`ui/internal/server`（含 `ingest.sock` 对端 UID 校验、本地聚合与 `GET /` 返回 `307 /ui`）、`daemon/internal/sysmon`、`daemon/internal/ui`（含真实 ECDSA P-256 WebAuthn 认证器流程：CLI 注册令牌审批 -> Passkey 注册 -> Passkey 登录 -> 撤销 Passkey 后会话失效、`passkey = false` 纯令牌登录，以及旧 `telemetry.db` 自动迁移）、`daemon/internal/config`、`daemon/internal/vault`、`daemon/internal/cli`。
  2. Gateway 测试：`gateway/test/` 覆盖 `threads.list` / `threads.messages` 查询与 `ui.threadEvent` 推送，并确认聊天入口不拦截或处理 `bbui-` 令牌。
  3. 端到端集成测试：`daemon/e2e/` 在 `--rootless` 模式下启动真实 `bearbotd` + `gateway` + `bearbot-ui` + `agent`，覆盖 `GET /` 临时重定向至 `/ui`、通过 `bearbotd ui approve` 完成新设备 Passkey 注册与免令牌二次登录、`bearbotd ui passkey list|revoke` 撤销会话、`passkey = false` 模式下每次 CLI 审批登录、WebSocket 订阅实时事件、遥测数据上报与图表聚合查询、讨论串查询、日志流、故障与诊断接口全流程。
