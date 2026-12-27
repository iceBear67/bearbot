# bearbot

bearbot 是一个能自我演进的 IM 机器人。它把 [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 接入 Telegram、QQ 官方机器人和 Slack，让 pi 在群聊和私聊中工作。管理员在聊天中提出需求，agent 编写 pi 扩展、技能、MCP 配置给自己增加功能；改动经过检查后生效，改坏了由独立的 recovery agent 诊断修复，修复不了时进入维护状态，管理员可以从聊天或命令行回滚。

一个容器运行一个 agent，使用一个工作区。需要多个互相独立的 bot 时，用不同的容器名与挂载目录运行多个容器。

完整的设计与实现说明见 [DESIGN.md](DESIGN.md)，凭据库的详细设计见 [VAULT_DESIGN.md](VAULT_DESIGN.md)。`DESIGN_MULTI_WORKSPACE.md` 与 `DESIGN_STALE.md` 是已放弃的方案，不描述现在的代码。

## 组成

| 组件 | 目录 | 作用 |
|---|---|---|
| `bearbotd` | `daemon/` | Go 编写的容器入口。启动并监视其余进程；执行检查、应用与回滚；处理故障并调度 recovery；维护快照；管理凭据库的数据库、nftables 规则与 CA 信任文件；提供 `docker exec` 使用的命令行 |
| `bearbot-vault` | `daemon/cmd/bearbot-vault/` | Go 编写的凭据代理进程。由 daemon 以 `bearbot-vault` 用户启动，把 `bearbot` 用户发往外部服务的请求中的占位令牌替换为真实凭据并清洗响应；启用 `[vault]` 时使用 |
| gateway | `gateway/` | 运行 chat-sdk 的 Node 进程。连接各 IM 平台与控制台；处理管理员令牌与 `/bb` 命令；保存管理员、绑定、消息记录（SQLite） |
| `bearbot-ui` | `ui/` | Go 编写的 Web 控制台进程。通过 `/run/bearbot/ui/ingest.sock` 直接接收 agent 扩展上报的遥测、子代理与工作流事件并维护 `telemetry.db`，通过 `/run/bearbot/ui-ctl.sock` 访问 daemon 的特权状态、凭据库、讨论串与日志，提供 `/ui` 页面、Passkey 与 CLI 一次性令牌认证以及 WebSocket 实时事件 |
| `bearbot-telemetry` | `extensions/bearbot-telemetry/` | 预装到 agent 进程的遥测扩展（UI 未启用时不采集）。上报模型用量、回合阶段耗时与主会话实时状态 |
| `bearbot-subagent` | `extensions/bearbot-subagent/` | 预装到 agent 进程的原生后台子代理扩展：按 markdown 定义异步派发独立会话（同进程 pi 或外部命令启动的 ACP agent），完成后非阻塞通知主会话，并在 Web UI「子代理」页展示实时进度 |
| `bearbot-workflow` | `extensions/bearbot-workflow/` | 预装到 agent 进程的多阶段工作流编排扩展：在 QuickJS WASM 沙箱中执行 JavaScript 编排脚本，按阶段动态调度子代理、支持进程内 `wf.ask`/`p.ask` 向主会话提问等待决策、持久化检查点支持恢复，并在 Web UI「工作流」页只读展示实时进度 |
| `bearbot-task-monitor` | `extensions/bearbot-task-monitor/` | 预装到 agent 进程的后台任务监控扩展。提供 `task_run`、`task_list`、`task_output`、`task_kill` 工具，命令结束或超时后按发起回合的角色唤醒 agent（`admin` 回合发起的以 `admin` 唤醒，其余或无活动回合回落 `member`） |
| `bearbot-im` | `extensions/bearbot-im/` | 加载到 agent 进程中的 pi 扩展。连接 gateway，把消息交给 agent，把回复发回 IM；检查成员发起的回合中的工具调用（classifier）；向其他扩展提供订阅与中间件 API |
| bearbot SDK | `sdk/index.ts` | 其他扩展取得 `bearbot-im` API 用的辅助模块与类型定义 |
| recovery 扩展 | `extensions/bearbot-recovery/` | recovery agent 使用的工具：读取故障信息、提交修复报告 |
| 自带技能 | `skills/` | `bearbot-extension-dev`、`bearbot-middleware`、`bearbot-workflow`、`bearbot-recovery` |
| recovery profile 模板 | `recovery-profile/settings.json` | recovery 使用的 pi 设置 |
| 示例配置 | `config/bearbot.example.toml` | 全部配置项与说明 |

## 构建镜像

```sh
docker build -t bearbot .
```

可以用 `--build-arg` 修改 `PI_VERSION`、`TYPESCRIPT_VERSION`、`PYTHON_VERSION`、`BEARBOT_UID`、`BEARBOT_GID`、`BEARBOT_GW_UID`、`BEARBOT_VAULT_UID`、`BEARBOT_UI_UID`，默认值写在 `Dockerfile` 中（`BEARBOT_VAULT_UID` 默认 1002，用于创建 `bearbot-vault` 用户与同名组；`BEARBOT_UI_UID` 默认 1003，用于创建 `bearbot-ui` 用户与同名组）。镜像同时构建并安装 `bearbot-vault` 到 `/usr/local/bin/bearbot-vault`（0755），`bearbot-vault` 用户不加入 `bearbot` 组；`bearbot-ui` 安装到 `/usr/local/bin/bearbot-ui`（0755），不加入 `bearbot` 或 `bearbot-vault` 组；`bearbot-telemetry` 随 `extensions/` 装入 `/opt/bearbot/extensions/`。

推送 `v*` 标签（例如 `v1.2.3`）时，GitHub Actions（`.github/workflows/ci.yml`）先运行全部检查与镜像检查，通过后用默认参数构建 `linux/amd64` 与 `linux/arm64` 镜像，发布为 `ghcr.io/<所有者>/<仓库名>`，按语义化版本生成 `1.2.3`、`1.2` 标签；正式版标签（`v<主>.<次>.<修订>`，如 `v1.2.3`）另加 `latest`，nightly 标签（`v<主>.<次>.<修订>-nightly` 或 `v<主>.<次>.<修订>-nightly.<数字>`，如 `v1.2.3-nightly`、`v1.2.3-nightly.20261224`，仅 `-nightly` 后缀不区分大小写，前缀 `v` 必须小写）另加 `latest-nightly` 且不更新 `latest`，其他预发布标签（如 `v1.2.3-rc.1`）不更新 `latest`。`latest` 供默认生产部署使用，`latest-nightly` 用于跟踪 nightly 构建。

发布时，在本地为 `main` 的最新提交创建标签（例如 `git tag v1.2.3 main`），再用 `git push --atomic origin main v1.2.3` 同时推送分支和标签。GitHub Actions 会创建两次工作流运行。`main` 的前置检查发现该提交已有 `v*` 标签时，会跳过重复的测试、镜像和 alint 检查，由标签工作流执行检查和发布。单独推送标签时，已经开始的测试会继续运行。

GitHub Actions 默认执行 alint 静态检查。启用语义检查时，在仓库的 Actions 设置中配置变量 `ALINT_API_ENDPOINT`、`ALINT_MODEL` 和密钥 `ALINT_API_KEY`，选择支持工具调用的模型。模型会收到相关源码和测试内容。语义检查仅在同仓库的非 Dependabot 拉取请求中自动运行，检查该请求变更的文件，结果供审查参考。推送新提交时，Actions 会取消该请求尚未完成的旧检查，并恢复该请求上次保存的 `.alintcache`。推送 `main` 或发布标签时只执行 alint 静态检查。需要完整语义检查时，在本地运行 `npm run lint:semantic:all`。可在 Actions 下载 SARIF 报告。语义报告默认上传 GitHub Code Scanning，未启用该功能的仓库可设置变量 `ALINT_CODE_SCANNING=false`。

## 快速上手（Getting Started）

bearbot 支持三种运行与调试方式：
1. **Docker Compose 本地部署（推荐）**：使用仓库预置的 [docker-compose.yml](file:///home/icybear/GolandProjects/bearbot/docker-compose.yml) 与 `local-test/` 挂载目录，开箱即用。
2. **Docker 命令行部署**：适合自定义路径与生产环境部署。
3. **终端控制台调试模式（Console）**：零 IM 门槛，直接在终端作为内置管理员与 agent 交互。

---

### 1. 准备挂载目录与权限

容器运行时包含三个持久化挂载点。启动前**必须确保宿主机上这三个目录均已建立**：

| 挂载点 | 宿主机对应（示例） | 职责与内容 |
|---|---|---|
| `/bearbot/profile` | `./local-test/profile` 或 `/srv/bearbot/profile` | Agent 的 profile（凭据 `auth.json`、模型定义 `models.json`、会话记录 `sessions/`）、Python 虚拟环境、安装的二进制可执行文件 `bin/`、日志与 Git 快照仓库。 |
| `/bearbot/workspace` | `./local-test/workspace` 或 `/srv/bearbot/workspace` | Agent 的工作区：记忆 [AGENTS.md](file:///home/icybear/GolandProjects/bearbot/local-test/workspace/AGENTS.md)、Classifier 规则 [CLASSIFIER.md](file:///home/icybear/GolandProjects/bearbot/local-test/workspace/CLASSIFIER.md)、自扩展代码与配置 `.pi/`（`extensions/`、`skills/`、`mcp.json`）、聊天收到的文件 `inbox/`。首次启动为空时 daemon 会自动初始化模板。 |
| `/bearbot/config` | `./local-test/config` 或 `/srv/bearbot/config` | 核心配置文件 `bearbot.toml`、可选的 recovery profile 覆盖配置、维护脚本 hooks；启用凭据库时还有凭据数据库 `vault.db` 与主机审计数据库 `vault-audit.db`（均为 root 0600），启用 Web UI 时还有认证数据库 `ui-auth.db`（root 0600）。 |

#### 初始化目录结构
在仓库根目录下运行：

```sh
mkdir -p local-test/profile local-test/workspace local-test/config
cp config/bearbot.example.toml local-test/config/bearbot.toml
```

> [!NOTE]
> 容器内进程分别以 `root`（daemon）、`bearbot`（Agent/Recovery，默认 UID 1000）、`bearbot-gw`（Gateway，默认 UID 1001）、`bearbot-vault`（凭据代理，默认 UID 1002，仅在启用凭据库时运行）与 `bearbot-ui`（Web 控制台，默认 UID 1003，仅在启用 `[ui]` 时运行）运行。容器启动时，daemon 会自动检查并修正挂载点下各子目录的属主与权限。

---

### 2. 配置环境变量（.env）

复制项目示例并配置 `.env` 文件（[docker-compose.yml](file:///home/icybear/GolandProjects/bearbot/docker-compose.yml) 会自动读取）：

```sh
cp .env.example .env
```

在 `.env` 中按需填入模型 API Key 与聊天平台凭据：

```dotenv
# ==============================
# 模型服务凭据
# ==============================
# 方式 A：使用 Anthropic 官方模型服务
ANTHROPIC_API_KEY=sk-ant-api03-...
BEARBOT_RECOVERY_API_KEY=sk-ant-api03-...

# 方式 B：如使用第三方/OpenAI 兼容模型（如 DeepSeek、Kimi、GLM 等），可在 .env 中定义自定义变量：
# OPENAI_API_KEY=sk-...

# ==============================
# IM 平台凭据（按需配置）
# ==============================
# Telegram 机器人令牌（从 @BotFather 获取）
TELEGRAM_BOT_TOKEN=1234567890:ABCdefGhIJKlmNoPQRsTUVwxyZ_example

# QQ 官方机器人凭据（从 QQ 开放平台获取）
QQ_BOT_APP_ID=102030405
QQ_BOT_CLIENT_SECRET=abcdef1234567890abcdef1234567890

# Slack 应用的机器人令牌（xoxb-…，OAuth & Permissions 页面）与 Socket Mode 应用级令牌（xapp-…，需要 connections:write）
SLACK_BOT_TOKEN=xoxb-example
SLACK_APP_TOKEN=xapp-example
```

---

### 3. 配置模型服务

Bearbot 由三部分依赖模型的能力组成：**Agent 主体**、**Classifier（安全分类器）** 与 **Recovery（故障修复 Agent）**。

#### 选项 A：使用官方 Anthropic 服务（默认）
直接在 `.env` 中提供 `ANTHROPIC_API_KEY` 和 `BEARBOT_RECOVERY_API_KEY`，在 `bearbot.toml` 中配置：
```toml
[agent.env]
ANTHROPIC_API_KEY = "${ANTHROPIC_API_KEY}"

[classifier]
enabled = true
model = "anthropic/claude-haiku-4-5-20251001"

[recovery.env]
ANTHROPIC_API_KEY = "${BEARBOT_RECOVERY_API_KEY}"
```

#### 选项 B：使用 OpenAI 兼容自定义服务（如 DeepSeek、GLM、Kimi 等）
参考 `local-test` 的多模型配置实践：

1. **配置 Agent 模型服务**：在挂载目录的 `profile/agent/models.json` 中配置 provider（支持 `openai-completions` 接口）：
   ```json
   {
     "providers": {
       "deepseek": {
         "name": "DeepSeek API",
         "baseUrl": "https://api.deepseek.com/v1",
         "api": "openai-completions",
         "apiKey": "sk-your-key-here",
         "models": [
           {
             "id": "deepseek-chat",
             "name": "DeepSeek-V3",
             "contextWindow": 65536,
             "maxTokens": 8192
           }
         ]
       }
     }
   }
   ```
2. **指定 Agent 默认使用的模型**：在工作区创建 `workspace/.pi/settings.json`：
   ```json
   {
     "defaultProvider": "deepseek",
     "defaultModel": "deepseek-chat"
   }
   ```
3. **配置 Classifier 模型**：在 `local-test/config/bearbot.toml` 中将 `[classifier] model` 指向自定义模型的 `<服务ID>/<模型ID>`：
   ```toml
   [classifier]
   enabled = true
   model = "deepseek/deepseek-chat"
   ```
4. **配置 Recovery 模型（可选）**：Recovery 使用独立的 profile，若不使用 Anthropic，可在 `config/recovery/` 下放置 `settings.json`、`models.json` 与 `auth.json`，其中 `settings.json` 必须保留 `defaultProvider`。

#### 选项 C：交互式登录模型服务
容器运行后，可随时进入交互式登录命令行：
```sh
docker exec -it bearbot bearbotd login
```
登录成功后凭据会自动写入 `profile/agent/auth.json`。

---

### 4. 启动与管理

#### 方式一：使用 Docker Compose 启动（推荐）

`docker-compose.yml` 已包含 `cap_add: NET_ADMIN` 示例（`[vault] enabled = true` 时需要），并在 `tmpfs` 中挂载 `/run/bearbot`；使用 `[vault]` 时只添加 `NET_ADMIN`，不要添加其他不必要的能力。

```sh
# 构建镜像并后台启动
docker compose up -d --build

# 查看运行状态
docker exec bearbot bearbotd status

# 实时查看日志
docker compose logs -f bearbot
# 或者使用 bearbotd 专用日志命令查看具体组件
docker exec bearbot bearbotd logs agent -f
docker exec bearbot bearbotd logs gateway -f
```

#### 方式二：使用 `docker run` 直接运行

```sh
docker run -d --name bearbot --stop-timeout 120 --tmpfs /run/bearbot \
  -v $(pwd)/local-test/profile:/bearbot/profile \
  -v $(pwd)/local-test/workspace:/bearbot/workspace \
  -v $(pwd)/local-test/config:/bearbot/config \
  --env-file .env \
  bearbot
```

> [!IMPORTANT]
> - `--tmpfs /run/bearbot` 是必需参数，所有跨进程 Unix Socket 通信均位于此内存文件系统中。
> - `--stop-timeout` 必须设置且大于 `[daemon] shutdown_grace`（默认 90 秒），以确保优雅停止 agent 当前正在执行的回合。

> [!NOTE]
> 凭据库（`[vault]`）默认关闭。启用时在 `bearbot.toml` 中设置 `[vault] enabled = true`，并在启动容器时加 `--cap-add NET_ADMIN`；`docker-compose.yml` 已给出 `cap_add: [NET_ADMIN]` 示例。只授予 `NET_ADMIN`，不要同时给容器添加其他不必要的能力；容器内还要存在 `bearbot-vault` 用户（镜像已创建），`--rootless` 模式不支持启用。详见下文“凭据库”。

---

### 5. 成为管理员并绑定聊天频道

服务启动后，Gateway 会连接配置的 IM 平台（Telegram / QQ / Slack）。Bearbot 采用基于令牌的管理员授权和显式频道绑定机制：

1. **生成一次性管理员令牌**：
   ```sh
   docker exec bearbot bearbotd admin token
   ```
   终端会输出形如 `tok-xxxxxxxxxxxxxxxx` 的令牌（默认 10 分钟内有效）。

2. **领取管理员身份**：
   - 打开 Telegram、QQ 或 Slack，在私聊中将令牌直接发送给机器人（私聊最可靠）。
   - 机器人核销成功后会回复：`已成为 bearbot 管理员`。之后所有的系统通知（故障报告、修复通知、回滚提醒）都会发送到该聊天。

3. **绑定工作频道**：
   - 将机器人拉入群聊（或在私聊窗口中），发送绑定指令：
     ```text
     /bb attach
     ```
   - `/bb attach` 支持以下参数调整触发与回复行为：
     - `--trigger mention`（默认群聊模式：仅在 @机器人 时触发）
     - `--trigger all`（处理频道内的所有消息，适用于私聊或专属协作群）
     - `--trigger prefix --prefix <前缀>`（匹配指定前缀的消息才触发）
     - `--reply final|each`（`final` 只回复最终结果，`each` 每轮思考均回复）

> [!TIP]
> - **Telegram 权限提示**：Telegram 群组中机器人要接收非 `/` 开头的消息，必须在 [@BotFather](https://t.me/BotFather) 中通过 `/setprivacy` 将 Privacy mode 设为 `Disable`，或者直接将机器人提升为群管理员。
> - **QQ 平台提示**：QQ 群与 QQ 单聊在官方平台下用户的 OpenID 不同（属于两个身份）。如需在两处都作为管理员，可分别使用 `admin token` 领取，或在已认证的管理端通过 `/bb admin add <身份ID>` 添加。
> - **Slack 平台提示**：使用 Socket Mode，不需要公网地址。应用的 Event Subscriptions 需要订阅 `app_mention`、`message.channels`、`message.groups`、`message.im`、`message.mpim`、`reaction_added`、`reaction_removed`，并开启 Interactivity；斜杠命令可以不注册，`/bb` 与 `!bb` 直接作为普通消息发送即可。频道里要收到普通消息，机器人需要被加入该频道；`/bb attach --trigger all` 时机器人的自己消息不会触发回复。

---

### 6. 控制台调试（Console 模式）

如果你希望在本地无 IM 账号的情况下快速验证 Agent 功能，可以使用内置的终端控制台。控制台用户拥有内置超级管理员权限（`console:operator`），无需生成或领取管理员令牌。

1. 在 `bearbot.toml` 中确认控制台开启：
   ```toml
   [platforms.console]
   enabled = true
   ```
2. 附加到运行中的容器终端（`docker-compose.yml` 默认已配置 `stdin_open: true` 与 `tty: true`）：
   ```sh
   docker attach bearbot
   ```
3. 按一下 `Enter` 键即可看到提示符 `bearbot> `：
   - 直接输入文字并回车即可向 Agent 发送消息。
   - 输入 `:help` 查看控制台命令列表。
   - 输入 `:file <相对工作区的文件路径> [附带文字]` 向 Agent 发送工作区文件。
   - 输入 `::<文字>` 发送以冒号开头的普通消息。
   - 在行末输入 `\` 可换行输入多行消息。
   - 按快捷键 `Ctrl-P` 然后 `Ctrl-Q` 可以脱离（detach）控制台，容器继续在后台运行。

---

### 7. Agent 的自我演进与验证

进入聊天或控制台后，你就可以指导 Agent 自我扩展。例如：
- 发送：`“请阅读 docs/ 目录下的开发指南，并为自己编写一个定时天气推送的扩展，放在 .pi/extensions/ 目录下”`
- Agent 会调用工具编辑 `.pi/extensions/`。
- 编写完成后，Agent 触发 `bearbot_check` 执行类型检查、位置检查与无害试运行。
- 检查通过后调用 `bearbot_apply` 提交 Git 快照并平滑重启。
- 如果新扩展导致语法错误或崩溃，Bearbot 的独立 Recovery Agent 会接管并自动诊断修复；若修复未达预期，管理员可随时发送 `/bb rollback` 回滚到最近一次稳定快照。


## 聊天中的 `/bb` 命令

只有管理员可以使用，非管理员发送时不回应。

| 命令 | 作用 |
|---|---|
| `/bb help` | 命令列表 |
| `/bb here` | 当前频道、会话串、绑定设置与 agent 状态 |
| `/bb attach [--trigger mention\|all\|prefix] [--prefix <文本>] [--reply final\|each] [--interrupt queue\|steer]` | 绑定当前频道，或修改它的绑定设置 |
| `/bb detach [频道ID]` | 解除指定频道的绑定，省略 ID 时解除当前频道的绑定。频道 ID 可从 `/bb status` 查看，例如在控制台输入 `/bb detach telegram:-1001234567890` |
| `/bb new` | 开启新会话，所有绑定的频道都改用新会话 |
| `/bb stop` | 中止正在进行的回合 |
| `/bb compact [说明]` | 压缩当前会话 |
| `/bb restart` | 重启 agent 进程（等待当前回合结束） |
| `/bb status` | daemon、agent、平台与绑定的状态 |
| `/bb repair [说明]`、`/bb resume` | 维护状态下重新运行 recovery 修复；`/bb resume` 可在维护状态直接恢复运行，也可在修复中发送 `steer` 中断 recovery 后切换为恢复运行 |
| `/bb repair --force [说明]` | agent 运行时也可以使用：中止当前回合、停止 agent 进程，建立故障并交给 recovery 修复（例如回合一直不结束、队列中积压了大量消息时）；维护状态下与 `/bb repair` 相同 |
| `/bb rollback [快照]` | 回滚到指定快照，默认为最近一次应用之前的状态 |
| `/bb snapshot list`、`/bb snapshot diff <引用> [引用]` | 查看快照与快照之间的差异 |
| `/bb admin list`、`/bb admin add <身份>`、`/bb admin remove <身份>` | 管理员管理；回复某人的消息发送 `/bb admin add` 可以直接添加这个人 |
| `/bb classifier status\|on\|off` | 查看、打开、关闭 classifier |
| `/bb classifier allow\|deny\|clear <工具模式…>` | 管理 classifier 的放行与拒绝规则 |
| `!bb <问题>` | 在不打断 agent 的情况下询问它正在做什么：一个单独的会话根据当前会话的内容回答，主会话看不到这次问答 |
| `!steer <文本>` | 把这条消息插入自己正在进行的回合，不受绑定的 `interrupt` 设置限制；不能插入时按普通消息排队 |

### 后台子代理

主会话通过 `subagent` 工具异步派发后台子代理，调用立即返回 `runId`，不阻塞当前回合；子代理在独立会话中运行，完成后通过通知回合把结果发回主会话。子代理不能再派发子代理；需要多步编排时在主会话使用 `codemode` 或直接多次派发。`subagent_list` 列出可用定义与可恢复运行。`subagent` 参数为 `agent`、`task`、`timeoutMs`、`attachedFiles` 与 `extraTools`：`attachedFiles` 是字符串数组，表示主代理强调的相关文件路径；pi 后端写入子代理任务提示，`transport: acp` 时把列表按逗号 join 后加入环境变量 `BEARBOT_SUBAGENT_ATTACHED_FILES`（不写进提示词，交由 ACP agent 自行处理）。`extraTools` 是字符串数组（工具名、`*` 通配模式或 `mcp:<服务器>` 选择器），仅本次生效，在定义允许的工具基础上追加，但仍受定义 `denyTools` 与禁用工具约束，且每次都在同一进程内按父会话工具注册表解析。

定义文件为 `<workspace>/.pi/agents/*.md`（同名覆盖 `<agentDir>/agents/*.md` 的全局定义），格式为 YAML frontmatter + 系统提示正文：

```markdown
---
name: worker
description: 处理代码或资料任务的后台子代理
tools: read, grep, find, ls, bash, edit, write, mcp:chrome
denyTools: subagent, subagent_list, codemode, tool_search
inheritTools: false
agentsMd: true
timeoutMs: 18000000
---
你是代码子代理，按任务说明直接完成并给出结果。
```

- `description` 必填；`name` 可选，默认文件名，匹配 `^[a-z0-9][a-z0-9_-]{0,63}$`；`timeoutMs` 可选，单次运行超时（毫秒，正整数）；
- `tools`、`denyTools` 为逗号分隔字符串或数组，支持精确工具名、`*` 通配与旧 pi-subagents 的 `mcp:<服务器>` / `mcp:<服务器>/<工具>` 前缀别名；`mcp:<服务器>` 按父会话工具注册表展开为实际的 `mcp__<服务器>__*` 工具（含 deferred MCP 工具），未匹配的精确工具名、通配模式与 `mcp:` 选择器都会报错并提示可用形式；
- `inheritTools: true` 继承主会话当前工具（可用 `tools` 白名单与 `denyTools` 黑名单进一步限制）；`false` 时使用 `tools` 指定列表，未指定则默认只读 `read`、`grep`、`find`、`ls`；
- 旧 pi-subagents 定义字段（以下仅 `transport: pi` 后端生效，`transport: acp` 会忽略这些字段，只使用 `systemPrompt`/`systemPromptMode`/`timeoutMs`）按原意兼容：`skills`（也接受单数 `skill`，逗号分隔字符串或数组）在加载后把指定技能的 `SKILL.md` 目录注入子代理提示（找不到时告警继续），同时保证有 `read` 可加载技能文件；`thinking`（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`）覆盖主会话思考等级；`systemPromptMode` 为 `append`（默认，正文追加在默认系统提示后）或 `replace`（定义正文替换默认系统提示）；`inheritProjectContext` 显式决定是否继承标准项目上下文文件（`true` 继承，`false` 不注入），未声明时沿用 `agentsMd`（默认开启，注入工作区 `AGENTS.md`）；`inheritSkills`（默认 `false`）为 `true` 时继承主会话可用技能，否则只注入定义 `skills`；`defaultContext` 只支持 `fresh`（每次独立空上下文），`fork` 会被明确拒绝。未知 frontmatter 字段忽略；
- 单次运行超时范围为 `1` 至 `2147483647` 毫秒，优先级为派发或恢复参数 `timeoutMs` > 定义 `timeoutMs` > `[agent.env]` 的 `BEARBOT_SUBAGENT_TIMEOUT_MS` > 默认 `18000000`（5 小时）。定义超限时该文件加载失败；调用参数或生效的环境变量超限时立即报错。环境变量格式错误或为零时使用默认值。运行超时记为 `timed_out`，保留会话与改动并通知主会话，可恢复继续；
- 完成通知的目标 `origin` 来自派发回合或运行记录；没有来源时只在 `[agent.env]` 显式配置 `BEARBOT_SUBAGENT_NOTIFY_ORIGIN` 才发往该目标，未配置时不发往任何个人私聊，结果保留在产物与 Web UI；
- 无论配置如何，子代理都不能拿到 `subagent`/`subagent_list`/`subagent_resume`/`subagent_stop`/`codemode`/`tool_search`（内建工具由子会话创建，父会话可调用的扩展与 MCP 工具按允许列表继承；`extraTools` 也无法绕过该限制）；子代理会话不加载 `bearbot-im` 等扩展（`noExtensions: true`），使用 pi 默认 compaction 提示，不套用聊天状态快照提示；
- **恢复与停止**：已完成、失败、超时、停止（`subagent_stop`、会话关闭或进程重启遗留的运行）都会保留持久化会话文件与运行元数据（`<agentDir>/subagent-sessions/` 下的 `*_subagent-<runId>.jsonl` 与 `<runId>.meta.json`；ACP 运行保留只含 session 头的占位 `.jsonl`）。主会话用 `subagent_resume` 传入 `runId`（也支持 `subagent-<runId>` 或保留的 `.jsonl` 路径）即可基于已有上下文与工作目录继续执行，保留已完成改动、不重复已完成工作（继续提示会重述原任务，但不重新发送 `<subagent-task>` 任务块）；恢复已完成的运行时必须传入非空 `instruction` 说明后续要求，恢复失败/超时/停止的运行时 `instruction` 可选，并可用 `timeoutMs` 覆盖本次超时。恢复与停止只能由主会话工具发起（经过 classifier 检查）。
- **产物与通知**：每次结束会把完整结果/错误与元数据写入工作区的 `subagent-out/<runId>.md`（通知与 UI 中给出路径）；子代理完成、失败或超时时通过 `bearbot.prompt()` 发起普通 `member` 通知回合并按来源合并，不使用 `pi.sendMessage(..., {triggerTurn: true})`，因此不会触发 `bearbot-im` 的 `claimRun` 中止诊断；旧 `subagent-bridge`/pi-subagents 的功能已吸收，不需要同时加载。
- 子代理运行记录、状态（运行中/已完成/失败/超时/已停止）、可恢复标记、恢复次数、会话与产物路径、流式步骤显示在 Web UI 的「子代理」页面，也可通过 `GET /ui/api/v1/subagents` 与 `/ui/api/v1/subagents/{runId}` 读取。

#### 外部 ACP Agent 子代理

定义里写 `transport: acp` 时，派发会通过本地外部命令启动一个 ACP agent，该 agent 自己带文件与 shell 工具，宿主不再把 pi 内建工具传过去：

```markdown
---
name: acp-dev
description: 本地外部 ACP 开发代理
transport: acp
command: /usr/local/bin/acp-agent
args: ["--stdio"]
cwd: .
env:
  ACP_AGENT_MODE: edit
tools: deepseek_search, mcp:gitea
timeoutMs: 7200000
---
你在工作区完成开发交付。
```

- `transport` 省略或为 `pi` 时保持原来的同进程 pi AgentSession 后端；为 `acp` 时必填非空 `command`（外部命令路径/名称，按 argv 传给 `spawn`，**不经过 shell**），`args` 必须是字符串数组，`cwd` 是 ACP 会话与子进程的工作目录（相对路径按派发目录解析），`env` 是字符串键值映射。子进程只继承 `PATH`、`HOME`、locale、`TMPDIR`、`XDG_*`、证书路径等安全基线变量，再叠加定义里的 `env`；派发的 `attachedFiles` 非空时另写入 `BEARBOT_SUBAGENT_ATTACHED_FILES`（按逗号 join，覆盖定义同名变量）。不传递主进程其他环境变量，也不打印 `env` 值或 `args`（`subagent_list` 只显示命令、参数个数和环境变量名）。不要把密钥写进 `command`/`args`（日志无法把它们与普通参数区分），应放在定义 `env` 或外部命令自己的配置里；定义 `env` 中长度至少 4 个字符的值（更短的值不全局替换，避免误伤普通文本）以及本次宿主 bridge 的随机 token 会在 stderr、JSON-RPC 错误、stopReason、正常思考/正文/工具事件、最终摘要、运行记录/产物/完成通知与 `contact_supervisor` 消息里自动脱敏。`inheritTools: true` 在 ACP 模式下报错拒绝。
- **工具暴露**：ACP 模式把定义 `tools` 中明确声明的宿主侧工具（支持精确名、`*` 通配、`mcp:<服务器>` / `mcp:<服务器>/<工具>` 选择器）以及 `subagent` 按次传入的 `extraTools` 追加的宿主侧工具暴露给 ACP agent，并始终附带 `contact_supervisor`（非阻塞地向父会话发消息）。内建工具 `read`/`write`/`bash`/`grep`/`find`/`ls`/`edit`/`powershell` 即使写在 `tools` 或 `extraTools` 里也不会暴露（ACP agent 自带），`subagent`/`subagent_list`/`subagent_resume`/`subagent_stop`/`codemode`/`tool_search` 强制剔除，`denyTools` 照常生效。未声明 `tools` 且未传 `extraTools` 时只暴露 `contact_supervisor`。
- **ACP 协议**：宿主实现 ACP v1 over stdio（换行分隔 JSON-RPC 2.0）：`initialize`、`session/new`、`session/load`、`session/resume`、`session/prompt`、`session/cancel`、`session/update`（`agent_thought_chunk`/`agent_message_chunk`/`tool_call`/`tool_call_update` 映射为现有进度事件）、`session/request_permission`（无人值守自动选择 `allow_once`，其次 `allow_always`，否则 cancelled）。事件流、统计、产物仍走 `POST /v1/subagents/event` 与 `subagent-out/<runId>.md`。agent 声明 `sessionCapabilities.systemPrompt` 时定义正文作为系统提示发送，否则在 prompt 前附带。宿主工具只通过 ACP v1 原生 `mcpServers` 暴露，多个并发 ACP 运行复用同一个本地回环 HTTP 服务并按 `/mcp/<runId>` 与每次运行独立的 Bearer token 隔离工具集：agent 声明 `mcpCapabilities.http: true` 时在 `session/new`/`session/load`/`session/resume` 里声明 `{type:"http", name:"bearbot-host", url:"http://127.0.0.1:<端口>/mcp/<runId>", headers:[Authorization Bearer 本次随机 token]}`，提供标准 MCP Streamable HTTP；否则按规范回退到 stdio MCP（所有 ACP agent 必须支持），使用 `process.execPath` 运行 `acp-mcp-bridge.mjs` 连接对应的 `/mcp/<runId>` 端点。Claude Code ACP 与 Gemini CLI ACP 都支持 ACP 原生 `mcpServers`（stdio/http）；不支持动态 `mcpServers` 的旧 agent 需在 agent 自身配置中预置 MCP 服务器。
- **超时/停止/恢复/通知**：超时或 `subagent_stop` 会发送 `session/cancel` 并关闭子进程，状态记为 `timed_out`/`stopped`，保留运行元数据（含 `acpSessionId`）与产物；成功/失败/超时通知、来源合并与非阻塞唤醒与 pi 后端一致，`contact_supervisor` 则通过普通 `bearbot.prompt()` 回合通知父会话。`subagent_resume` 在 ACP agent 支持 `session/resume` 时优先使用，失败且未中止时若支持 `loadSession` 继续尝试 `session/load`（两者重放的历史更新都不重复计入统计/事件）；都不支持、原会话未建立或恢复请求均失败时回退新建 ACP 会话并在继续提示里重述原任务与补充要求（ACP 会话上下文会丢失，工作区改动保留）。ACP 稳定协议不提供累计 token 数，`totalTokens` 保持 0；需要交互式认证的 agent 需在外部命令/环境中预认证。

## 命令行

在运行中的容器里执行 `docker exec bearbot bearbotd <命令>`：

| 命令 | 作用 |
|---|---|
| `status` | 全部进程、平台、会话、快照、故障与维护状态；末尾包含凭据库状态（未启用，或 vault 进程、凭据版本同步与主机审计状态） |
| `logs <daemon\|gateway\|agent\|vault\|ui\|recovery:<故障id>> [-n 行数] [-f]` | 查看日志；`vault` 读取 `logs/vault.log`，凭据库未启用时返回错误；`ui` 读取 `logs/ui.log`，Web UI 未启用时返回错误 |
| `admin token [--ttl 10m]` | 生成一次性管理员令牌 |
| `admin list`、`admin revoke <身份>` | 管理员管理 |
| `login` | 交互式登录模型服务，需要 `docker exec -it`；启用凭据库时先检查信任证书文件已生成 |
| `restart` | 重启 agent 进程 |
| `incident list`、`incident show <id>` | 故障记录 |
| `repair [说明]`、`resume` | 维护状态下的处理 |
| `repair --force [说明]` | agent 运行时停止它，建立故障并交给 recovery 修复 |
| `rollback [快照]` | 管理员回滚 |
| `snapshot list`、`snapshot diff <引用> [引用]` | 快照查看 |
| `vault add\|update\|rotate\|get\|list\|remove\|status\|hosts\|hosts clear` | 凭据库管理，需要 `[vault] enabled = true`（见下文“凭据库”） |
| `ui approve <令牌>` | 批准浏览器生成的一次性登录令牌或新设备 Passkey 注册令牌（`bbui-...`） |
| `ui passkey list`、`ui passkey revoke <key-id>` | 查看已注册 Passkey，撤销指定设备并断开其全部会话与 WebSocket |
| `python rebuild` | 镜像更换 Python 版本后重建虚拟环境，在 daemon 没有运行时用 `docker run --rm <挂载参数> bearbot python rebuild` 执行 |

凭据库管理示例：

```sh
docker exec -it bearbot bearbotd vault add github --host github.com --path / \
  --placement header:Authorization --placement body
docker exec bearbot bearbotd vault list
docker exec bearbot bearbotd vault get github
docker exec bearbot bearbotd vault get github --reveal
docker exec bearbot bearbotd vault update github --host api.github.com \
  --clear-paths --clear-placements --apply-to-http=false
docker exec bearbot bearbotd vault rotate github
docker exec bearbot bearbotd vault status
docker exec bearbot bearbotd vault hosts
docker exec bearbot bearbotd vault hosts clear
docker exec bearbot bearbotd vault remove github
docker exec bearbot bearbotd logs vault -n 100
```

`vault add` 与 `vault rotate` 的提示写到标准错误，在终端中用 `docker exec -it` 输入时无回显；也可以从标准输入读取（去掉末尾一个换行），例如 `printf '%s' "$SECRET" | docker exec -i bearbot bearbotd vault add github`。真实凭据不会出现在进程参数中。`vault update` 只修改给出的选项，`--clear-hosts`、`--clear-paths`、`--clear-placements` 清空对应列表，`--apply-to-http=true|false` 设置是否允许明文 HTTP；`vault get` 默认不输出真实凭据，只有加 `--reveal` 才输出。`[vault] enabled = false` 时所有 `vault` 命令与 `logs vault` 都返回“凭据库未启用”。

## Web UI 控制台

Web 控制台默认关闭，配置位于 `bearbot.toml` 的 `[ui]`；启用时还需要镜像中的 `bearbot-ui` 用户（默认 UID 1003）：

```toml
[ui]
enabled = true
listen = "127.0.0.1:18080"           # HTTP 与 WebSocket 监听地址
base_url = "http://localhost:18080"  # 浏览器访问的对外基准地址（协议+主机名+可选端口，不含路径）
passkey = true                       # 是否启用 Passkey 认证
rp_id = ""                           # 留空时取 base_url 的主机名
rp_name = "bearbot"
session_ttl = "12h"                  # 浏览器会话有效期（1m～30d）
login_token_ttl = "5m"               # 一次性令牌有效期（30s～30m）
```

`base_url` 为 `http://` 时 `passkey = true` 只允许 `localhost` 或 `*.localhost`；对外网访问应使用 `https://` 并在反向代理终止 TLS。默认监听回环地址，浏览器访问 `/ui`。Passkey 关闭后每次登录都需要在浏览器生成 `bbui-...` 令牌，再由管理员执行 `bearbotd ui approve <令牌>`（容器内通过 `docker exec bearbot bearbotd ui approve <令牌>`）。`bearbotd ui passkey list|revoke <key-id>` 管理已注册设备；撤销后该设备的会话与 WebSocket 立即失效。控制台的认证、凭据库管理、故障与日志等特权数据经 `/run/bearbot/ui-ctl.sock` 由 daemon 处理，遥测、主会话实时态、子代理与工作流进度由 agent 扩展通过 `/run/bearbot/ui/ingest.sock` 直连上报给 `bearbot-ui`；`bearbot-ui` 只以 `bearbot-ui` 用户运行，不能读取 `/bearbot/config` 或工作区。`status` 与 `logs ui` 可用于查看控制台状态和日志。

「子代理」页面的列表与详情（演示数据，不含真实凭据或隐私）：

![子代理列表](docs/screenshots/subagents-list.png)

![子代理详情](docs/screenshots/subagents-detail.png)

## 凭据库

凭据库让 agent 使用外部服务的真实凭据，同时让 agent 的配置、代码、环境变量和日志中只出现占位令牌（`bbv1_` 加 32 个小写字母与数字）。真实凭据只保存在 root 所有的数据库以及 daemon 与 `bearbot-vault` 的进程内存中，并由独立进程 `bearbot-vault` 在 `bearbot` 用户的 HTTP/HTTPS 请求经过时替换占位令牌、在响应中把真实凭据清洗回占位令牌。详细设计见 [VAULT_DESIGN.md](VAULT_DESIGN.md)，实现概述见 [DESIGN.md](DESIGN.md) 第 17 节。

### 启用与配置

- 默认关闭：`config/bearbot.example.toml` 中 `[vault] enabled = false`。启用时在 `/bearbot/config/bearbot.toml` 中设置：

  ```toml
  [vault]
  enabled = true
  intercept_tcp_ports = [80, 443]   # 拦截的 TCP 目标端口，不能包含代理监听端口 15001
  block_udp_ports = [443]           # 拒绝的 UDP 目标端口（QUIC 使用的 443）
  upstream_proxy = ""               # 可选：所有上游连接的 HTTP 代理，http://[用户:密码@]主机[:端口]
  ```

- 容器启动参数需要 `--cap-add NET_ADMIN`；`docker-compose.yml` 中已经给出 `cap_add: [NET_ADMIN]` 示例。只授予这一个能力，不要同时给容器其他不必要的能力；`--rootless` 本地调试模式不支持启用凭据库。所有端口必须在 1～65535 之间、列表内不重复，`intercept_tcp_ports` 不能包含 15001；`enabled = false` 时同样校验。daemon 启动时还会检查 root 身份、`CAP_NET_ADMIN`、`bearbot-vault` 用户以及数据库文件属主与权限，任一项不满足时直接退出，不启动 agent。
- 启用的平台流量中，只有 `bearbot` 用户创建的套接字被 nftables 规则按用户匹配：目标端口属于 `intercept_tcp_ports` 的 TCP 连接被重定向到本地代理，目标端口属于 `block_udp_ports` 的 UDP 数据包被拒绝并返回端口不可达。DNS、其他端口、其他协议、回环地址、gateway 与 vault 自身的流量直接按普通路由转发。代理监听 `127.0.0.1:15001`（启用 IPv6 时同时监听 `[::1]:15001`）；agent 直接连接 15001 端口会被关闭。
- 需要让凭据代理访问上游的流量经过 HTTP 代理时，设置 `[vault] upstream_proxy = "http://[用户:密码@]主机[:端口]"`（端口省略时为 80）。vault 发往上游的所有连接（HTTPS 中间人上游、明文 HTTP、TLS 透传以及原始字节转发）都会先连接该代理并以 `CONNECT 原始目标 IP:端口` 建立隧道，在隧道内完成上游 TLS 校验、HTTP 转发或原始转发后再发送数据；隧道内仍然使用原始目标的 IP 和 SNI。仅支持 `http://` 形式的 HTTP 代理，不支持 `https://` 代理、SOCKS、路径或查询；带用户信息时每个 `CONNECT` 携带 `Proxy-Authorization: Basic`，代理地址与密码只保存在 root 所有的配置文件与进程内存中，不写入日志、错误响应或 agent 环境变量。代理连接或 `CONNECT` 响应失败、超时或返回非 2xx 时直接失败，不回退为直连（HTTP 请求返回 502，原始转发关闭连接）；代理地址可以指向容器回环或外部网络。

### 凭据管理与替换条件

- `bearbotd vault add <名称>` 添加凭据；`vault update <名称>` 修改匹配条件；`vault rotate <名称>` 只替换真实凭据，占位令牌保持不变；`vault remove <名称>` 删除凭据，之后该占位令牌不再被替换；`vault get <名称>`（加 `--reveal` 显示真实凭据）、`vault list`、`vault status`、`vault hosts`、`vault hosts clear` 用于查看与管理。
- 每个凭据可以限定：`--host <后缀>`（可重复；按域名标签匹配，例如 `example.com` 匹配 `example.com` 与 `a.example.com`，省略时匹配所有主机）、`--path <前缀>`（可重复；省略时匹配所有路径）、`--placement <位置>`（`header:<名称>`、`header:*`、`authorization:basic`、`authorization:bearer`、`query:<名称>`、`query:*`、`path`、`body`；省略时匹配全部位置）、`--apply-to-http`（默认关闭）。
- 默认只在完成上游 TLS 证书校验的 HTTPS 连接中替换占位令牌；`apply_to_http` 打开后允许在明文 HTTP 请求中替换，明文 HTTP 无法验证上游身份，只应对可信的明文目标开启。请求中的真实凭据只按匹配的凭据、主机、路径与位置写入，响应中出现的真实凭据（包括经过编码与 Base64 形式）会被替换回占位令牌。`hosts` 等列表为空表示该凭据适用于所有对应范围，建议先用较窄的条件并通过 `vault hosts` 查看实际访问的主机再逐步放开。

### 证书、文件与运行状态

- daemon 每次启动都会生成新的临时根 CA（ECDSA P-256），根 CA 不持久化，daemon 重启后重新生成，旧的根 CA 随之失效；私钥只存在于 daemon 与 `bearbot-vault` 的进程内存中，不写入挂载卷；`bearbot-vault` 单独重启时继续使用同一个根 CA。根证书写入 `/usr/local/share/ca-certificates/bearbot-vault.crt`（root:root 0644）并运行 `update-ca-certificates`，合并后的系统证书包 `/run/bearbot/vault-ca/ca-bundle.pem`（root:root 0644）供 `bearbot` 用户与工具读取。daemon 自动为 agent、试运行、recovery、`bearbotd login`、MCP 服务器以及以 `bearbot` 身份运行的 npm、uv、tsc 等命令设置证书环境变量（`SSL_CERT_FILE`、`CURL_CA_BUNDLE`、`REQUESTS_CA_BUNDLE`、`GIT_SSL_CAINFO`、`PIP_CERT`、`NPM_CONFIG_CAFILE`、`NODE_EXTRA_CA_CERTS`、`UV_SYSTEM_CERTS`），不需要在扩展或 MCP 配置中手工配置证书。
- 数据库与运行文件位置：`/bearbot/config/vault.db` 与 `/bearbot/config/vault-audit.db`（均为 root 0600，审计数据库使用 WAL，`-wal`、`-shm` 同为 root 0600）；`/run/bearbot/vault`（root:bearbot-vault 0750）；`/run/bearbot/vault-ctl.sock`（root:bearbot-vault 0660）；`/run/bearbot/vault-ca/ca-bundle.pem`（root:root 0644）；`/run/bearbot/vault-ca`（root:root 0755）；日志 `/bearbot/profile/bearbot/logs/vault.log`（root 0600），用 `bearbotd logs vault` 查看。
- `bearbot-vault` 意外退出或控制连接断开时，nftables 重定向规则保持不变，`bearbot` 用户发往拦截端口的请求会失败，其他流量照常转发；daemon 以 1 秒到 60 秒的退避重启它并重新发送同一个根 CA 与当前凭据快照，恢复后请求恢复正常。`bearbotd vault status` 或 `bearbotd status` 显示 vault 进程状态、凭据版本与 vault 已确认版本是否一致、最近同步错误与审计写入状态。daemon 正常退出或启动失败时会停止 vault、删除 nftables 表、删除信任文件并运行 `update-ca-certificates --fresh`；`[vault] enabled = false` 时启动也会清理上次异常退出残留的信任文件与规则。
- 启用凭据库时，`bearbotd login` 启动前会检查信任证书文件已经生成；文件不存在说明 daemon 没有运行，直接报错并提示先启动 daemon。

### 主机审计

`bearbotd vault hosts` 列出经过代理的流量实际使用的规范化主机名（只记录主机名，不含路径、请求头、凭据名称或真实凭据）。主机名在首次出现时记录，之后同一主机最多每 60 秒刷新一次；daemon 保留最近 24 小时且最多 50,000 条记录，超过 100,000 条时暂停接收新的上报并执行强制清理（清理到 50,000 条并整理数据库），清理失败时自动重试，期间代理转发不受影响。`bearbotd vault hosts clear` 清空记录并重置 vault 的上报状态。管理员可以用审计记录发现凭据实际访问的主机，再收紧 `hosts` 条件。

### 安全前提

- 凭据库防护的是以 `bearbot` 身份运行的进程（包括 agent 编写的扩展、命令与 MCP 服务器）。agent 没有 `CAP_NET_ADMIN`、`CAP_NET_RAW`、`CAP_SYS_ADMIN`、`CAP_SYS_PTRACE` 与 `CAP_SYS_RAWIO`，无法修改 nftables 规则、路由或系统证书；`bearbot` 与 `bearbot-vault` 的补充组为空，vault 进程关闭 core dump 并设置 `PR_SET_DUMPABLE=0`。
- 镜像中的 `/usr/local/bin/apt`、`/usr/local/bin/apt-get` 包装脚本拒绝本地 `.deb`、路径分隔符、通配符与配置参数，`sudo` 只允许这两个包装脚本，这是凭据库的前提：如果 agent 能让 root 执行任意软件包维护脚本，就能读取凭据数据库与 vault 进程内存。不要放宽 sudoers、apt 包装脚本或给容器添加其他不必要的 capability。
- 真实凭据一旦按允许的条件发往上游就无法撤回；响应清洗只对经过代理的响应生效。`apply_to_http` 默认关闭；`hosts`、路径与位置条件应尽量写窄；不要通过 `vault get --reveal` 或手工写入文件的方式把真实凭据放到 agent 可以读取的位置。凭据库管理接口位于只有 root 可以连接的 `admin.sock` 上，`bearbotd vault ...` 由管理员以 root 在容器内执行。

## 常见问题（FAQ）

### 挂载目录迁移到另一台机器后，容器启动了却没有任何反应

用 `docker exec bearbot bearbotd logs gateway -n 50` 查看 gateway 的日志，如果其中有 `SQLITE_READONLY`、`EACCES` 等错误，`bearbotd logs daemon` 中反复出现 `gateway exited unexpectedly`，原因就是挂载目录中文件的属主不正确。用普通用户解压、用 root 解压但没有加 `--numeric-owner`、或者服务器的 Docker 使用 rootless 模式或 userns-remap，都会让文件的数字属主与容器中的 `bearbot`（UID 1000）、`bearbot-gw`（UID 1001）不一致。daemon 启动时只修正各个目录本身的属主与权限，目录中的文件保持原样；gateway 无法写入 `gateway.db` 而不断退出，daemon 一直等待 gateway 连接，不会启动 agent。daemon 的日志只写入 `profile/bearbot/logs/daemon.log`，所以 `docker compose logs` 中看不到任何输出。

容器运行时，在仓库根目录执行 [CLEAN.sh](CLEAN.sh)：

```sh
./CLEAN.sh
```

它在名为 `bearbot` 的容器中按 DESIGN.md 第 4.3、4.4 节的目录表恢复三个挂载点中全部文件的属主（不跟随符号链接），为工作区恢复 `bearbot` 组的读写权限与目录的 setgid 位，然后重启容器。`profile/` 中的文件权限保持不变，`auth.json` 等凭据文件仍然只有 `bearbot` 可以读取。启用凭据库时 `/bearbot/config/vault.db` 与 `/bearbot/config/vault-audit.db` 的属主保持 root（权限 0600），`CLEAN.sh` 不会把它们交给其他用户。重启后 `bearbotd logs daemon` 中出现 `gateway ready` 与 `agent ready` 即恢复正常。

## 本地开发

需要的软件：Go 1.27、Node.js 24、git、Python 3.14（`/usr/bin/python3.14`）、uv（`/usr/bin/uv`、`/usr/bin/uvx`），以及 gateway 控制台测试使用的 util-linux `script` 与 `tmux`。

```sh
npm ci
npm run build -w gateway
```

Web UI 需要单独安装 `ui/` workspace 依赖并构建静态资源（`go test ./...` 在 `ui` 模块中也需要 `ui/internal/server/dist/index.html`）：

```sh
npm --prefix ui ci && npm --prefix ui run build:client && npm --prefix ui run typecheck && npm --prefix ui run build:web
cd ui && go vet ./... && go test -count=1 ./...
```

需要凭据代理时可另行构建 `bearbot-vault`：

```sh
cd daemon && go build -o bin/bearbot-vault ./cmd/bearbot-vault
```

需要 Web UI 时可另行构建 `bearbot-ui`（先完成上面的前端构建）：

```sh
cd ui && go build -o ../daemon/bin/bearbot-ui ./cmd/bearbot-ui
```

完整镜像会把 `bearbotd`、`bearbot-vault` 与 `bearbot-ui` 分别安装到 `/usr/local/bin/`（0755），并创建 `bearbot-vault`、`bearbot-ui` 用户与同名组。

### 不使用 Docker 运行

`bearbotd` 有两个只用于本地测试的全局参数：`--root <目录>` 把所有路径放在这个目录之下，`--rootless` 让所有子进程以当前用户运行，不切换用户，不修改属主。目录的布局与需要建立的符号链接见 DESIGN.md 第 16.1 节，`daemon/internal/testenv` 按同样的方式为每个测试建立目录。`--rootless` 模式不查找 `bearbot-vault` 用户，也不支持 `[vault] enabled = true`（daemon 直接拒绝）；启用凭据库需要在 root 身份、`bearbot-vault` 用户与 `NET_ADMIN` 能力的容器环境中运行。

```sh
cd daemon && go build -o bin/bearbotd ./cmd/bearbotd
bin/bearbotd --root /tmp/bbroot --rootless run
bin/bearbotd --root /tmp/bbroot --rootless status     # 在另一个终端中执行命令行
```

没有 `--rootless` 时 `bearbotd` 必须以 root 运行。

### 测试

测试全部使用真实组件：真实的 bearbotd、gateway、pi 进程，以及 git、uv、npm，不使用 mock。在仓库根目录执行：

| 命令 | 内容 |
|---|---|
| `npm run build -w gateway` | 编译 gateway，daemon 的端到端测试需要它 |
| `npm run typecheck -w gateway` | gateway 与它的测试的类型检查 |
| `npm test -w gateway` | gateway 的测试 |
| `npm --prefix ui ci && npm --prefix ui run build:client && npm --prefix ui run typecheck && npm --prefix ui run build:web` | 构建 `@bearbot/ui-client` 与 Web UI 静态资源；`ui` 模块测试与 daemon 的 UI 端到端测试需要它 |
| `cd ui && go vet ./... && go test -count=1 ./...` | `bearbot-ui` 的单元测试 |
| `node_modules/.bin/tsc -p extensions/tsconfig.json`、`node_modules/.bin/tsc -p extensions/bearbot-recovery/tsconfig.json` | `bearbot-im`、`bearbot-subagent`、SDK 与 recovery 扩展的类型检查 |
| `node_modules/.bin/vitest run extensions` | `bearbot-im`、`bearbot-subagent` 与 recovery 扩展的测试 |
| `cd daemon && go vet ./... && go test -count=1 -timeout 40m ./...` | Go 的单元测试与端到端测试；端到端测试约需 11 分钟，超过 `go test` 默认的 10 分钟上限，所以必须加 `-timeout`。凭据库测试包含在内（`./internal/vault/...` 等）；需要 root 与 `CAP_NET_ADMIN` 的测试在普通用户环境自动跳过 |

## 尚未实现

- 企业微信适配器（计划放在 `packages/chat-adapter-wecom/`）。配置中 `[platforms.wecom] enabled = true` 时 daemon 拒绝启动。
