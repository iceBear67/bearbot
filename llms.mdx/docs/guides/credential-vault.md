# 凭据库 (/bearbot/docs/guides/credential-vault)

凭据库让 agent 使用外部服务，同时让真实凭据远离 agent。agent 在配置文件、环境变量、扩展代码和日志中只能看到占位令牌；真实凭据保存在只有管理员和独立的 `bearbot-vault` 进程可以访问的位置。

## 工作原理 [#工作原理]

agent 可以编写扩展、执行命令并读取工作区里的文件，所以直接把真实凭据写进配置、环境变量或 `.env` 会让 agent 和其他扩展拿到真实凭据。凭据库把凭据拆成两部分：

- **真实凭据**：管理员输入的真实 API Key、令牌或密码，保存在凭据库中，agent 无法读取。
- **占位令牌**：形如 `bbv1_...` 的随机字符串，交给 agent 使用。它本身不能访问外部服务，只有经过 `bearbot-vault` 代理时才会被替换。

管理员添加凭据时，可以同时限定允许替换的目标主机、路径和请求位置。例如只为 `github.com` 的请求替换 `Authorization` 请求头，或只允许在某个 API 路径下替换正文中的令牌。没有限定的条件表示允许用于对应范围内的全部请求。

一次请求的过程如下：

<Mermaid chart="sequenceDiagram\n  participant admin as 管理员\n  participant store as 凭据库\n  participant agent as agent 与扩展\n  participant proxy as bearbot-vault 代理\n  participant service as 外部服务\n\n  admin->>store: 添加真实凭据与允许条件\n  store-->>proxy: 同步凭据与规则\n  admin->>agent: 把占位令牌交给 agent\n  agent->>proxy: 携带占位令牌的请求\n  alt 允许替换\n    proxy->>service: 替换为真实凭据\n    service-->>proxy: 返回响应\n    proxy-->>agent: 换回占位令牌\n  else 不匹配\n    proxy->>service: 原样转发\n    service-->>proxy: 返回响应\n    proxy-->>agent: 原样返回\n  end" />

1. 管理员添加凭据后，把对应的占位令牌写入 agent 使用的扩展配置、环境变量或 MCP 配置。
2. agent 像使用普通凭据一样，把占位令牌放进请求头、查询参数、路径或请求正文，向目标服务发起 HTTP 或 HTTPS 请求。
3. 启用凭据库时，以 `bearbot` 身份运行的进程发往约定端口的 HTTP/HTTPS 请求会被透明地交给 `bearbot-vault`。代理检查目标主机、路径和占位令牌所在的请求位置：条件满足时把占位令牌替换为真实凭据，再发给外部服务；条件不满足时按原样转发，占位令牌不会被替换。
4. 外部服务返回响应后，代理会把响应中出现的真实凭据（包括 Base64 等编码形式）替换回占位令牌，再把响应交给 agent。
5. agent 收到的响应和它自己的文件、日志中都只包含占位令牌。真实凭据始终保存在凭据库和代理进程的内存中。

默认只在 HTTPS 连接中替换：代理会校验外部服务的证书，并使用容器内的临时根证书与 agent 完成 TLS 通信，agent 仍然按正常方式验证 HTTPS。需要访问只提供明文 HTTP 的服务时，才显式打开 `--apply-to-http`；明文 HTTP 无法验证上游身份，应只对可信目标开启。

凭据库只处理以 `bearbot` 身份运行的进程，包括 agent 编写的扩展、命令和 MCP 服务器。没有匹配凭据或不支持代理的流量按普通网络流量转发；agent 发往 `udp/443` 的 QUIC 流量会被拒绝，让客户端改用 TCP。

## 启用与配置 [#启用与配置]

凭据库默认关闭。启用时在 `bearbot.toml` 中设置：

```toml
[vault]
enabled = true
intercept_tcp_ports = [80, 443]   # 拦截的 TCP 目标端口，不能包含代理端口 15001
block_udp_ports = [443]           # 拒绝的 UDP 目标端口（QUIC 使用的 443）
upstream_proxy = ""               # 可选：所有上游连接的 HTTP 代理
```

容器启动时需要 `--cap-add NET_ADMIN`，只授予这一个能力。运行环境或凭据数据库权限不满足要求时，容器会直接退出。

`intercept_tcp_ports` 决定哪些 TCP 端口进入代理，默认只处理 HTTP 与 HTTPS 常用的 80 和 443 端口。`block_udp_ports` 默认拒绝 QUIC 使用的 UDP 443 端口，促使客户端改用 TCP。`upstream_proxy` 非空时，代理发往外部服务的连接会先通过该 HTTP 代理建立隧道；仅支持 `http://[用户:密码@]主机[:端口]`，不支持 `https://` 代理、SOCKS、路径或查询，代理失败时直接失败，不回退直连。

## 管理凭据 [#管理凭据]

建议使用 [WebUI](./web-console.mdx) 管理凭据库。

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
```

- `vault add` 与 `vault rotate` 从终端无回显读取真实凭据；标准输入不是终端时从标准输入读取并去掉末尾一个换行：`printf '%s' "$SECRET" | docker exec -i bearbot bearbotd vault add github`。真实凭据不会出现在进程参数中。
- `vault update` 只修改给出的选项；`--clear-hosts`、`--clear-paths`、`--clear-placements` 清空对应列表；`--apply-to-http=true|false` 设置是否允许明文 HTTP。
- `vault get` 默认不输出真实凭据，只有加 `--reveal` 才输出。
- `vault rotate` 只替换真实凭据，占位令牌保持不变；`vault remove` 删除凭据，之后该占位令牌不再被替换。
- `[vault] enabled = false` 时所有 `vault` 命令都返回“凭据库未启用”。

## 匹配条件 [#匹配条件]

每个凭据可以限定以下条件，省略表示适用于全部范围：

| 选项 | 说明 |
|---|---|
| `--host <后缀>` | 按域名标签匹配。`example.com` 匹配 `example.com` 与 `a.example.com` |
| `--path <前缀>` | URL 路径前缀 |
| `--placement <位置>` | `header:<名称>`、`header:*`、`authorization:basic`、`authorization:bearer`、`query:<名称>`、`query:*`、`path`、`body` |
| `--apply-to-http` | 默认关闭，只允许 HTTPS 替换 |

建议先用较窄的条件，再通过 `bearbotd vault hosts` 查看实际访问的主机名后逐步放开。

## 证书与运行状态 [#证书与运行状态]

- daemon 每次启动生成新的临时根证书；`bearbot-vault` 单独重启时继续使用同一个根证书。
- daemon 会为 agent、试运行、recovery、`bearbotd login`、MCP 服务器与以 `bearbot` 身份运行的工具设置系统证书环境变量，不需要手工配置。
- daemon 会自动启动并在需要时重启 `bearbot-vault`；daemon 正常退出时清理代理规则与临时证书。

## 主机审计 [#主机审计]

`bearbotd vault hosts` 列出经过代理的流量实际使用的主机名（不记录路径、请求头、凭据名称或真实凭据）。记录保留最近 24 小时，上限 50,000 条。`bearbotd vault hosts clear` 清空记录。

## 安全前提 [#安全前提]

- 凭据库防护的是以 `bearbot` 身份运行的进程，包括 agent 编写的扩展、命令与 MCP 服务器。
- agent 无法修改代理规则、路由或系统证书；容器不要添加其他不必要的 capability，也不要放宽 sudoers 与软件包安装限制。
- 真实凭据一旦按允许的条件发往上游就无法撤回，响应清洗只对经过代理的响应生效。不要把真实凭据通过 `vault get --reveal` 或手工写入文件放到 agent 可以读取的位置。
- `bearbotd vault ...` 由管理员在容器内以 root 执行。