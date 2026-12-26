# 准备环境与启动容器 (/bearbot/docs/getting-started/quick-start)

## 需要的软件 [#需要的软件]

- Docker 与 Docker Compose 插件
- 镜像由 GitHub Actions 发布到 `ghcr.io/icebear67/bearbot`，不需要本地安装 Go 或 Node.js

## 准备挂载目录 [#准备挂载目录]

仓库已经提供了 `docker-compose.yml` 与 `local-test/` 示例目录。先建立三个挂载目录并复制示例配置：

```sh
mkdir -p local-test/profile local-test/workspace local-test/config
cp config/bearbot.example.toml local-test/config/bearbot.toml
cp .env.example .env
```

生产环境可以改用 `/srv/bearbot/profile`、`/srv/bearbot/workspace`、`/srv/bearbot/config` 这样的目录，并同步修改 `docker-compose.yml` 中的挂载路径。

## 配置环境变量 [#配置环境变量]

`.env` 中按需填写聊天平台凭据。配置文件中通过 `${变量名}` 引用容器环境变量；变量不存在时 daemon 启动失败，未启用平台的配置节不展开。

```dotenv
# 聊天平台凭据
TELEGRAM_BOT_TOKEN=1234567890:ABCdef...
QQ_BOT_APP_ID=102030405
QQ_BOT_CLIENT_SECRET=abcdef...
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
```

模型服务凭据在容器启动后通过交互式登录配置，见 [配置模型服务](/docs/getting-started/configuration)。示例配置 `config/bearbot.example.toml` 的 `[agent.env]` 与 `[recovery.env]` 引用了模型服务凭据的环境变量；`.env` 中没有定义这些变量时，在 `local-test/config/bearbot.toml` 中删除这两个变量，否则 daemon 会因变量不存在而启动失败。

## 启动容器 [#启动容器]

`docker-compose.yml` 的内容如下，使用 CI 发布的 `ghcr.io/icebear67/bearbot:latest`（nightly 构建为 `:latest-nightly`），也可以改成 `1.2.3`、`1.2` 这样的版本标签：

```yaml
services:
  bearbot:
    image: ghcr.io/icebear67/bearbot:latest
    restart: unless-stopped
    stop_grace_period: 120s
    tty: true
    stdin_open: true
    tmpfs:
      - /run/bearbot
    volumes:
      - ./local-test/profile:/bearbot/profile
      - ./local-test/workspace:/bearbot/workspace
      - ./local-test/config:/bearbot/config
    env_file: .env
    cap_add:
      - NET_ADMIN
```

```sh
docker compose up -d
```

<Callout type="warn" title="两个必需的容器配置">
`tmpfs: /run/bearbot` 存放运行期间的临时文件。`stop_grace_period` 需要大于 `[daemon] shutdown_grace`（默认 90 秒），以便等待 agent 当前回合正常结束。
</Callout>

启用凭据库时还需要保留 `cap_add: NET_ADMIN`，见 [凭据库](/docs/guides/credential-vault)。启用 Web 控制台时还需要映射控制台监听端口，见 [Web 控制台](/docs/guides/web-console)。

## 检查运行状态 [#检查运行状态]

```sh
docker exec bearbot bearbotd status
docker exec bearbot bearbotd logs daemon -n 50
docker exec bearbot bearbotd logs gateway -f
docker exec bearbot bearbotd logs agent -f
```

`daemon.log` 中依次出现 `gateway ready` 与 `agent ready` 表示网关与 agent 已就绪。

## 自行构建镜像 [#自行构建镜像]

需要用本地代码构建镜像时，在仓库根目录执行：

```sh
docker build -t bearbot .
```

自行构建的镜像可以在 `docker-compose.yml` 中使用 `image: bearbot`，或者为服务添加 `build: .`。

可以用 `--build-arg` 调整镜像中的版本和用户 ID：

| 参数 | 默认值 | 作用 |
|---|---|---|
| `PI_VERSION` | `1.10.0` | `@earendil-works/pi-coding-agent` 版本 |
| `TYPESCRIPT_VERSION` | `7.1.2` | 类型检查使用的 TypeScript 版本 |
| `PYTHON_VERSION` | `3.14.10` | 给 agent 使用的 CPython 版本 |
| `BEARBOT_UID` / `BEARBOT_GID` | `1000` | 运行 agent 的用户与组 |
| `BEARBOT_GW_UID` | `1001` | gateway 使用的用户 |
| `BEARBOT_VAULT_UID` | `1002` | 凭据库使用的用户 |
| `BEARBOT_UI_UID` | `1003` | Web 控制台使用的用户 |

推送 `v*` 标签时，GitHub Actions 会在全部检查和镜像检查通过后构建 `linux/amd64` 与 `linux/arm64` 镜像，发布到 `ghcr.io/icebear67/bearbot`，按语义化版本生成 `1.2.3`、`1.2` 标签；正式版标签（`v<主>.<次>.<修订>`，如 `v1.2.3`）另加 `latest`，nightly 标签（`v<主>.<次>.<修订>-nightly` 或 `v<主>.<次>.<修订>-nightly.<数字>`，如 `v1.2.3-nightly`、`v1.2.3-nightly.20261224`，仅 `-nightly` 后缀不区分大小写，前缀 `v` 必须小写）另加 `latest-nightly` 且不更新 `latest`，其他预发布标签（如 `v1.2.3-rc.1`）不更新 `latest`。`latest` 供默认生产部署使用，`latest-nightly` 用于跟踪 nightly 构建。

## 接下来 [#接下来]

- [配置模型服务](/docs/getting-started/configuration)
- [成为管理员并绑定聊天频道](/docs/getting-started/admin-setup)