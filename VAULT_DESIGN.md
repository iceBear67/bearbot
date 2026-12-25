# bearbot 凭据库设计

## 1. 目的和保护范围

凭据库让 agent 使用外部服务的真实凭据，同时让 agent 只能读取占位令牌。agent 的工作区配置、扩展代码、MCP 配置、环境变量和日志中出现的是占位令牌；真实凭据保存在只有 root 与 `bearbot-vault` 进程能够读取的位置。agent 发往外部服务的 HTTP 与 HTTPS 请求经过容器内的透明中间人代理，代理把允许的目标和请求位置中的占位令牌替换为真实凭据。

设计覆盖静态凭据在 HTTP 请求中的替换：请求头、URL、表单、JSON 正文、压缩正文都可以承载占位令牌。OAuth 授权码交换、动态刷新令牌、mTLS 客户端证书等需要理解具体服务协议的场景，通过第 7.3 节定义的协议处理器扩展。网关进程持有 IM 平台令牌，运行在受信任位置，不经过凭据代理。agent 进程、试运行、recovery、`bearbotd login` 以及它们启动的子进程都以 `bearbot` 用户身份运行；daemon 在容器的网络命名空间中用 nftables 匹配这个用户的套接字，把其中 TCP 80 与 443 端口的连接重定向到凭据代理。

不在支持范围内的协议由内核直接转发，不进入用户态代理。agent 发出的 QUIC 直接禁止，`bearbot` 用户的 `udp/443` 流量收到端口不可达响应，客户端会回退到 TCP 上的 HTTP/2。其他用户和其他协议按容器的普通路由转发。

## 2. 进程和用户

在现有 `root`、`bearbot`、`bearbot-gw` 三个用户之外增加 `bearbot-vault`：

| 用户 | 运行的程序 | 权限 |
|---|---|---|
| `root` | `bearbotd` | 管理配置、凭据数据库、主机审计日志、nftables 规则和 CA 信任库 |
| `bearbot` | agent 进程、试运行、recovery、`login` 及它们的子进程 | 与容器其他进程共用网络命名空间；发出的 TCP 80 与 443 流量被 nftables 重定向到凭据代理；没有 Linux capability |
| `bearbot-gw` | gateway | 与容器其他进程共用网络命名空间，流量不经过凭据代理 |
| `bearbot-vault` | `bearbot-vault` 进程 | 与容器其他进程共用网络命名空间，只监听回环地址上的透明端口并连接上游做 HTTP/HTTPS 中间人代理；没有 root 权限，没有 Linux capability |

`bearbotd` 以 root 身份安装 nftables 规则，启动 `bearbot-vault` 时切换到 `bearbot-vault` 身份。`bearbot-vault` 是独立的 Go 程序，由同一个 Go 模块构建，安装为 `/usr/local/bin/bearbot-vault`，属主 root，权限 0755。进程启动后先关闭 core dump（`RLIMIT_CORE=0`）并把 `prctl(PR_SET_DUMPABLE)` 设为 0，再通过控制 socket 从 daemon 接收占位令牌到真实凭据的映射和 CA 私钥；二者只存在于 daemon 与 vault 进程内存中，避免同容器内的其他用户读取它的内存和环境。

容器启动参数增加以下要求：

```text
--cap-add NET_ADMIN
```

`NET_ADMIN` 用于安装和更新 daemon 管理的 nftables 表。容器保持单一网络命名空间，沿用 Docker 提供的 `eth0`、路由和 DNS 配置。agent 进程由 daemon 以 `bearbot` 身份启动，启动前显式清空补充组（传入非 `nil` 空切片）并从 Bounding 集合中移除 `CAP_NET_ADMIN`、`CAP_NET_RAW`、`CAP_SYS_ADMIN`、`CAP_SYS_PTRACE` 与 `CAP_SYS_RAWIO`，切换 UID 后 Permitted、Effective 与 Ambient 集合均为空。`--rootless` 模式的守护进程没有 `NET_ADMIN`，`[vault] enabled = true` 时 daemon 直接报错退出。

## 3. 单网络命名空间与流量分流

容器只有一个网络命名空间，Docker 的 `eth0`、回环接口、路由和 DNS 配置由 daemon、gateway、vault 和 agent 共用。nftables 在容器内维护一张 `inet` 类型的表，通过 `meta skuid` 匹配套接字所属用户，只处理 `bearbot` 用户创建的套接字发出的流量：

```text
容器网络命名空间
├── eth0、lo（Docker 配置）
├── bearbotd                         root
├── gateway                          bearbot-gw
├── bearbot-vault                    bearbot-vault    127.0.0.1:15001、[::1]:15001
└── agent、试运行、recovery、login    bearbot
```

```text
bearbot 用户的套接字
  TCP 80/443（非回环目标） → nftables 输出 NAT 链重定向 → 127.0.0.1:15001 或 [::1]:15001
  UDP 443                  → nftables 输出过滤链拒绝，返回端口不可达
  其他流量                 → Docker 路由直接转发
bearbot-vault 用户的套接字 → 以 bearbot-vault 用户连接上游，不匹配 skuid 规则
```

`meta skuid` 在输出路径读取生成数据包的套接字所属用户。`bearbot` 用户下的所有进程，包括 agent 启动的命令和 MCP 服务器，创建的 TCP 套接字都满足该条件。vault 以 `bearbot-vault` 用户连接上游，gateway 以 `bearbot-gw` 用户运行，它们的流量不匹配规则，继续使用容器的普通路由。

### 3.1 nftables 规则

daemon 在容器网络命名空间中维护独立的 nftables 表 `inet bearbot_vault`，创建和替换时使用单个事务。表中包含两条输出链，内部按 `meta nfproto ipv4` 与 `meta nfproto ipv6` 分别匹配；当容器内核或回环接口未启用 IPv6 时，只安装 IPv4 规则：

| 链 | 钩子与优先级 | 规则 |
|---|---|---|
| `output_nat` | `output`，`dstnat` | `meta skuid` 为 `bearbot`、目标地址不属于回环地址、TCP 目标端口属于 `intercept_tcp_ports` 的连接重定向到 vault 监听端口；IPv4 连接的目的地址改写为 `127.0.0.1:15001`，IPv6 可用时 IPv6 连接改写为 `[::1]:15001` |
| `output_filter` | `output`，`filter` | `meta skuid` 为 `bearbot`、UDP 目标端口属于 `block_udp_ports` 的数据包被拒绝，返回端口不可达的 ICMP 响应；默认配置拒绝 `udp/443` |

两条链的默认动作是放行。其他用户、其他端口和其他协议的数据包不命中规则，由内核按 Docker 的路由直接转发。容器不需要开启 `ip_forward`，也没有额外的 veth 接口或转发路径。

回环地址在输出 NAT 规则中排除（IPv4 为 `127.0.0.0/8`，IPv6 为 `::1`），agent 访问本机测试服务时继续走普通回环路径。agent 直接连接 vault 监听端口时，目标端口不在 `intercept_tcp_ports` 中，数据包不会被 NAT 改写；vault 在接受连接后检查原始目标地址，发现读取失败或目标就是监听地址时立即关闭连接。扩展新的协议时，把对应 TCP 端口加入 `intercept_tcp_ports`，并在 vault 中注册协议处理器。

开启凭据库时不应在 `[agent.env]` 中配置指向非拦截端口的 `HTTP_PROXY` 或 `HTTPS_PROXY` 环境变量，否则遵循代理环境变量的客户端会直接连接代理端口而跳过 80 与 443 端口的拦截规则。

### 3.2 原始目标地址与连接处理

vault 使用 `tcp4` 监听 `127.0.0.1:15001`，在容器内核与回环接口启用 IPv6 时同时使用 `tcp6` 监听 `[::1]:15001`；监听端口固定，且不出现在 `intercept_tcp_ports` 的配置中。接受连接后，vault 对 IPv4 连接使用 `SO_ORIGINAL_DST`，对 IPv6 连接使用 `IP6T_SO_ORIGINAL_DST` 读取 NAT 重定向前的目标地址和端口。

当原始目标地址读取失败（例如未经过 NAT 的直连返回 `ENOENT`）、原始目标端口不在 `intercept_tcp_ports` 中、或者原始目标属于回环地址或容器自身非回环接口地址时，vault 立即关闭连接。其他连接按原始目标地址和端口处理：主机匹配至少一个凭据且协议可识别的连接终止 TLS 并解析 HTTP 请求，没有匹配凭据或协议无法识别的流量按原始字节转发到原始目标（配置 `upstream_proxy` 时经代理的 CONNECT 隧道，第 7.4 节）。

agent 不能修改 nftables 表。agent 以 `bearbot` 身份运行时没有 `CAP_NET_ADMIN`，即使利用用户命名空间创建新的网络命名空间，新命名空间里也只有回环接口，无法访问外部网络，不能绕过容器网络命名空间中的规则。

### 3.3 DNS 与 IPv6

所有进程继续使用 `/etc/resolv.conf` 中由 Docker 提供的 `127.0.0.11` 解析域名，DNS 查询使用 UDP 与 TCP 53 端口，不在拦截端口中，直接由 Docker 的 DNS 处理。容器内不需要额外的 DNS 转发器。

容器内核与回环接口启用 IPv6 时，vault 监听 `[::1]:15001`，拦截与拒绝规则同时覆盖 IPv4 和 IPv6，`bearbot` 用户的 IPv6 HTTP 与 HTTPS 连接同样被重定向，IPv6 的 `udp/443` 同样被拒绝；容器未启用 IPv6 时，vault 仅监听 `127.0.0.1:15001` 并仅安装 IPv4 规则，IPv6 连接按容器原有行为失败。

## 4. 信任根

daemon 每次启动时生成一个临时根 CA，算法使用 ECDSA P-256。根证书私钥只保存在 daemon 与 vault 进程内存中；vault 生成叶证书时使用通过控制 socket 收到的私钥，daemon 将根证书写入信任库。daemon 重启后生成新的根 CA，旧 CA 随之失效；vault 进程单独重启时 daemon 把同一个根 CA 重新交给它，已经启动的 agent 不需要更新信任库。CA 私钥不写入挂载卷，容器停止后不再存在。

daemon 在启动 agent 之前完成以下信任配置：

1. 把根证书写入 `/usr/local/share/ca-certificates/bearbot-vault.crt`（属主 root:root，权限 0644），运行 `update-ca-certificates` 更新系统证书包 `/etc/ssl/certs/ca-certificates.crt`。
2. 创建只读公开目录 `/run/bearbot/vault-ca`（属主 root:root，权限 0755），将更新后的系统证书包复制到 `/run/bearbot/vault-ca/ca-bundle.pem`（属主 root:root，权限 0644）。该目录与 `bearbot-vault` 私有运行目录 `/run/bearbot/vault`（root:bearbot-vault，0750）分离，保证 `bearbot` 用户可以读取且不重复拼接根证书。单独指向根证书会让只信任 `SSL_CERT_FILE` 的程序拒绝所有未经过中间人的站点，因此环境变量指向合并后的系统证书包副本。
3. 为 agent、试运行、recovery、`login` 以及以 `bearbot` 身份运行的工具进程（`ToolEnv`，覆盖 `npm`、`uv`、`tsc`）设置以下环境变量：
   - `SSL_CERT_FILE`、`CURL_CA_BUNDLE`、`REQUESTS_CA_BUNDLE`、`GIT_SSL_CAINFO`、`PIP_CERT`、`NPM_CONFIG_CAFILE` 指向 `/run/bearbot/vault-ca/ca-bundle.pem`；
   - `NODE_EXTRA_CA_CERTS` 指向 `/usr/local/share/ca-certificates/bearbot-vault.crt`；
   - `UV_SYSTEM_CERTS=true`，使 `uv` 使用系统与 `SSL_CERT_FILE` 指定的证书包。

`bearbotd login` 作为独立命令执行时，若 `[vault] enabled = true`，启动前检查 `/run/bearbot/vault-ca/ca-bundle.pem` 与根证书文件存在；文件不存在（daemon 未运行）时直接报错退出，提示先启动 daemon。

根证书是公开信息，agent 可以读取，无法修改 root 拥有的系统证书包和环境变量。agent 自己覆盖信任设置只会使中间人连接的 TLS 校验失败，无法绕过网络重定向。

vault 只对主机条件匹配至少一个凭据的连接终止 TLS。其他 HTTPS 连接直接把加密字节转发到原始目标，客户端与服务器完成端到端握手，本地根证书不参与这些连接。对需要终止的连接，vault 按 SNI 动态签发叶证书，证书使用 ECDSA P-256，包含该 SNI 的 DNS SAN，有效期 7 天，保存在内存中的 LRU 缓存中，按 SNI 复用；命中缓存时检查剩余有效期，距离过期不足 1 小时或已过期时重新签发并替换缓存条目。连接上游时使用容器系统根证书校验证书和主机名，校验证书失败时关闭连接，不跳过校验。

## 5. 凭据存储与占位令牌

### 5.1 数据库结构

凭据保存在 SQLite 数据库 `/bearbot/config/vault.db`，属主 root，权限 0600，所在目录 `/bearbot/config` 保持 root 0700。只有 daemon 打开数据库。daemon 启动时对已存在的数据库及其伴随文件校验属主和权限；文件不存在时以 `O_CREATE|O_EXCL|O_NOFOLLOW` 和 `0600` 预创建并初始化表结构。由于 `runDaemon` 使用 `umask(0002)`，打开数据库与初始化之后对 `.db`、`-journal`、`-wal`、`-shm` 显式执行属主与 `0600` 权限修正。打开后校验表结构、每条记录的占位令牌唯一、域名后缀和路径前缀合法，校验失败时 daemon 退出。真实凭据在磁盘上只保存在这个 root 拥有的文件中。

数据库驱动使用 `modernc.org/sqlite`，每个连接启用外键并设置 `busy_timeout`。表结构：

```sql
CREATE TABLE vault_meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
) STRICT;

CREATE TABLE credentials (
  name TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  dummy TEXT NOT NULL UNIQUE,
  path_prefixes TEXT NOT NULL,
  placements TEXT NOT NULL,
  apply_to_http INTEGER NOT NULL DEFAULT 0 CHECK (apply_to_http IN (0, 1)),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE credential_hosts (
  credential TEXT NOT NULL REFERENCES credentials(name) ON DELETE CASCADE,
  suffix TEXT NOT NULL,
  PRIMARY KEY (credential, suffix)
) STRICT;
```

`vault_meta` 中的 `snapshot_version` 在每次凭据变更时递增。`path_prefixes` 和 `placements` 以 JSON 数组保存，`apply_to_http` 为 `0` 或 `1`，`updated_at` 为 Unix 秒，`credential_hosts` 中没有记录表示该凭据没有主机条件。

字段含义：

| 字段 | 含义 |
|---|---|
| `name` | 管理员使用的凭据名称，唯一 |
| `secret` | 真实凭据，只由 daemon 与 vault 读取；不输出到命令行、日志或消息；不限制最小或最大长度 |
| `dummy` | agent 使用的占位令牌，格式为 `bbv1_` 加 32 个 base32 字符，由 `crypto/rand` 生成，字符集为小写字母和数字，在 URL、JSON、表单编码中保持原样 |
| `hosts`（`credential_hosts.suffix`） | 域名后缀列表，不区分大小写，规范化时去掉末尾点；按域名标签分隔匹配，`example.com` 匹配 `example.com` 与 `a.example.com`，`badexample.com` 不命中 `example.com`；省略或空列表匹配所有主机 |
| `path_prefixes` | 允许替换的规范化路径前缀列表，条目以 `/` 开头；`/` 匹配所有路径，其余条目按路径段分隔匹配（例如 `/api` 匹配 `/api` 与 `/api/v1`，不匹配 `/apiv2`）；省略或空列表匹配所有路径 |
| `placements` | 允许替换的请求位置；省略或空列表匹配全部支持的请求位置 |
| `apply_to_http` | 是否允许在明文 HTTP 请求中替换，默认为 `false`（`0`），仅适用于完成上游 TLS 证书校验的 HTTPS 连接；开启为 `true`（`1`）后允许在明文 HTTP 中替换 |
| `clean_response` | 是否清洗 HTTP 响应中回显的真实凭据，默认为 `false`（`0`）；仅开启时才会对该凭据执行响应解压、多编码扫描、重编码并收敛上游 `Accept-Encoding` |

凭据不限制被拦截的 TCP 目标端口；默认只适用于完成上游 TLS 证书校验的 HTTPS 连接，显式开启 `apply_to_http` 后同时适用于明文 HTTP 请求。`hosts`、`path_prefixes` 和 `placements` 都没有配置时，凭据适用于其协议范围内的全部流量和全部替换位置，是否替换仍由请求中是否出现该凭据的占位令牌决定。

`placements` 的取值与替换方式：

| 取值 | 处理方式 |
|---|---|
| `header:<名称>`、`header:*` | 在指定请求头或全部请求头中替换（包括 chunked 请求的 trailer），名称不区分大小写，与 `authorization:basic`、`authorization:bearer` 互相独立，不做 Base64 解码；写入或修改配置时若凭据包含回车、换行或 NUL 且允许用于请求头位置（包含 `header:*`、指定请求头、`authorization:bearer` 或空 `placements`），拒绝该配置 |
| `authorization:basic` | 解析 `Authorization: Basic`，在用户名和密码部分替换占位令牌，再重新 Base64 编码 |
| `authorization:bearer` | 解析 `Authorization: Bearer`（方案名不区分大小写），在令牌部分替换占位令牌 |
| `query:<名称>`、`query:*` | 按原始 `RawQuery` 分段解析并只替换匹配参数的取值部分，使用 `url.QueryEscape` 编码，保留其余参数顺序与原始编码 |
| `path` | 对真实凭据使用 `url.PathEscape` 编码后替换 |
| `body` | 按 `Content-Type` 媒体类型（忽略 `charset` 等参数）选择流式编码器：`application/json` 与 `*+json` 使用 JSON 字符串转义，`application/x-www-form-urlencoded` 使用表单编码，`text/*`、`application/xml`、`*+xml`、`application/graphql` 按原始字节替换，二进制媒体类型跳过 |

空 `placements` 包含以上全部位置。

### 5.2 进程内缓存与更新

daemon 是数据库唯一的读写者。daemon 启动时在一个读事务中加载全部凭据，校验占位令牌唯一和字段格式，构建不可变快照。快照包含按名称索引的凭据、占位令牌到凭据的映射、按域名后缀查询的索引和快照版本。`vault list`、`vault get`、`vault status` 以及后续管理 API 从该缓存读取，请求处理期间不查询 SQLite；只有修改操作写数据库并更新缓存。

管理操作在一个 SQLite 事务中修改 `credentials`、`credential_hosts` 和 `vault_meta`，递增 `snapshot_version` 并写入 `updated_at`，然后提交。提交后 daemon 立即构建新的不可变快照并替换进程内指针，再通过 `/run/bearbot/vault-ctl.sock` 把完整凭据快照和版本同步推送给当前在线的 vault 并等待确认（带超时）。vault 不打开数据库，收到快照后校验、为每条凭据预生成响应清洗所需的多种编码形式（原始、URL 查询编码、URL 路径编码、JSON 字符串转义，以及标准与 URL 安全、带填充与无填充的 Base64 形式），然后在互斥保护下比较快照版本：仅当新版本大于当前版本时替换当前快照并确认；版本号小于当前版本时拒绝更新并保持当前快照；版本号相同时仅在凭据与规则内容完全一致时幂等确认，内容不一致时返回版本冲突错误。已经开始处理的请求持有开始时的快照引用，新连接和新请求使用新快照。

数据库提交是操作成功的依据。命令行或管理 API 返回成功时带已提交的快照版本及 vault 是否已同步确认；`vault status` 返回 daemon 当前版本与 vault 已确认应用的版本。vault 未运行或同步推送超时时，daemon 记录日志并在响应中明确提示尚未同步到 vault，随后在连接建立、重试成功或 vault 重启后发送当前快照，内存缓存始终与已提交的数据库一致。

### 5.3 管理接口

管理员通过 `docker exec bearbot bearbotd vault ...` 管理凭据。命令行经只有 root 可以连接的 `admin.sock` 把请求交给 daemon；读取真实凭据时从终端无回显读取，或者从标准输入读取，真实凭据不出现在进程参数中。命令输出只包含名称、占位令牌、主机后缀、路径前缀、替换位置、`apply_to_http` 状态、更新时间和 vault 运行状态，真实凭据只通过单独的 `vault get --reveal` 或对应读取接口返回。`[vault] enabled = false` 时调用管理命令直接返回错误，提示凭据库未启用。

新增、部分修改、全量修改、轮换、删除和查询实现为 daemon 内部的管理服务接口，CLI 和之后提供给外部调用的管理 API 共用这组接口、校验和事务逻辑；部分更新在 `Manager` 串行区与单个 SQLite 事务内读取当前字段并合并非空输入字段，避免并发更新互相覆盖；网络管理 API 的认证与授权放在 API 入口。`--host` 写入域名后缀列表；省略 `--host`、`--path` 或 `--placement` 时对应列表为空，`--apply-to-http` 默认关闭。

```text
bearbotd vault add github --host github.com --path / \
  --placement header:Authorization --placement body [--apply-to-http]
bearbotd vault update github [--host ... | --clear-hosts] \
  [--path ... | --clear-paths] [--placement ... | --clear-placements] \
  [--apply-to-http=true|false]
bearbotd vault rotate github
bearbotd vault get github [--reveal]
bearbotd vault list
bearbotd vault remove github
bearbotd vault status
bearbotd vault hosts
bearbotd vault hosts clear
```

真实凭据轮换时保留原来的占位令牌，agent 的配置无需修改。删除凭据后，之后的请求不再替换对应占位令牌，外部服务会收到占位令牌并拒绝认证；同时依据 vault 已确认持有的上一版本快照通知 vault 关闭该凭据关联的空闲上游连接（已确认快照版本与删除前版本不一致、凭据缺失或主机后缀为空时关闭全部空闲上游连接）。

## 6. 请求替换

### 6.1 替换前的授权

每个请求在替换前必须满足以下条件：

- 协议条件满足：连接为已完成上游 TLS 证书校验的 HTTPS 连接，或者连接为明文 HTTP 且该凭据的 `apply_to_http` 为开启；
- 请求的目标主机匹配凭据的 `hosts`；`hosts` 为空时匹配所有主机；
- HTTPS 连接经过 TLS 终止时，TLS SNI、HTTP `Host` 或 HTTP/2 `:authority` 三者中的实际主机名一致，防止把凭据发送到同一 IP 上的其他虚拟主机；
- 规范化后的请求路径匹配某个 `path_prefixes`；`path_prefixes` 为空或包含 `/` 时匹配所有路径；
- 替换位置属于 `placements`；`placements` 为空时匹配全部支持的替换位置。

凭据不限制被拦截的 TCP 端口。空 `hosts` 的凭据加入每个主机的候选集合，因此管理员可以用它覆盖其协议范围内的全部被拦截流量。任一条件不满足时，请求中的占位令牌保持原样并正常发送。代理不跟随重定向，也不把凭据附加到其他请求。管理员可以通过域名后缀、路径前缀、替换位置和 `apply_to_http` 限定凭据的可用范围。

### 6.2 匹配算法

快照中编译出按域名后缀查询的索引，后缀按标签倒序保存；处理请求时把主机名按标签逐级查索引，再把 `hosts` 为空的凭据加入候选集合，按连接协议过滤 `apply_to_http`。每个主机缓存合并后的匹配器，使用固定容量的 LRU 缓存（避免大量随机主机名耗尽内存），缓存随快照替换一起丢弃。匹配器只包含候选凭据的占位令牌，采用前缀索引与候选校验，扫描在字节流上线性进行；同一位置出现重叠候选时选择最长的占位令牌。替换后的真实凭据不再次参与匹配，避免真实凭据自身包含 `bbv1_` 前缀时被递归替换。

流式扫描在块尾保留最多“最长占位令牌长度减一”字节，使跨两次读取的占位令牌可以被识别。凭据快照更新时 daemon 向 vault 推送新的版本号和完整快照，vault 原子替换编译好的匹配器与后缀索引；已经开始处理的请求使用开始时取得的版本，新连接和新请求使用新版本。

### 6.3 HTTP 请求处理

HTTP/1.1 与 TLS ALPN 协商的 HTTP/2 共用同一套请求转换逻辑；明文 HTTP 仅处理 HTTP/1.1，不解析明文 h2c。代理使用 Go 标准库解析 HTTP 报文，并使用 `golang.org/x/net/http2` 处理 HTTP/2 帧与流：

- 请求头、查询参数、路径和 chunked trailer 在转发前按各自位置规则完成替换（trailer 改写与正文扫描解耦，不扫描正文或零长度正文携带 trailer 时同样替换并转发）；修改了长度字段时同步更新或删除 `Content-Length`、`Content-MD5`、`Content-Digest`。
- 仅当本次请求的候选凭据包含 `body` 替换位置且 `Content-Type` 属于支持替换的媒体类型时，才扫描并替换请求正文；否则直接透传原始正文和 `Content-Length`。
- 需要扫描正文时按流读取和写出，不把整个正文缓存到内存。未压缩的小正文（默认上限 256 KiB）先读入缓冲区以保留原始 `Content-Length`，超过上限的正文改为分块传输或 HTTP/2 DATA 帧传输；进入流式正文或 trailer 替换时，预先计算本次请求潜在可能替换的凭据集合，用于响应的分块/帧选择与不支持编码的 502 判定。
- 支持 `Transfer-Encoding: chunked` 与 trailer，支持 `Expect: 100-continue`。
- 需要扫描正文且 `Content-Encoding` 为 `identity`、`gzip`、`deflate` 时，正文经过流式解码、替换和重新编码；响应解码结束时先排空底层 HTTP 消息至结束，确保 chunked trailer 已填充后再执行清洗与转发。其他编码的正文不替换，请求头与 URL 中的替换仍然生效。
- 响应式流与 SSE 响应按块转发，不等待流结束；`Upgrade` 握手请求完成替换且 `101 Switching Protocols` 响应头完成清洗后，切换到双向字节转发，WebSocket 帧内容不做解析。
- HTTP/1.1 长连接逐个请求处理；HTTP/2 每个流独立处理请求作用域与响应清洗，流之间不共享可变请求状态。

### 6.4 响应清洗

每个请求记录本次实际替换过的凭据集合；流式正文或 trailer 替换开始前同时记录本次潜在可能替换的凭据集合。响应返回时，非 `identity` 压缩编码在解码器到达 EOF 后先排空底层响应体再刷新清洗器与转发 trailer；响应头、正文和 trailer 仅使用实时实际替换过的凭据集合清洗（流式发送过程中若后续正文或 trailer 首次替换了新凭据，清洗器在写出前同步扩展模式表，并按潜在集合中最长清洗模式长度保留尾部未输出字节，确保跨块与延迟替换不会漏匹配），直接复用快照中为每条凭据预生成的多种编码形式：原始形式、URL 查询编码形式、URL 路径编码形式、JSON 转义形式，以及标准与 URL 安全（含带填充与无填充）的 Base64 形式；当本次请求通过 `authorization:basic` 发生替换时，同时将实际发往上游的完整 `Basic` Base64 凭据串加入本次请求的清洗集合，全部替换回对应的占位令牌。清洗采用流式处理，不缓存完整响应；流式清洗的块缓冲区大小按本次清洗集合与潜在集合中最长模式长度动态决定（至少为最长模式长度的两倍），确保任意长度凭据均可正常流式扫描。

凡是进入流式响应清洗、潜在流式清洗或压缩重编码的响应，删除响应头中的 `Content-Length`、`Content-MD5`、`Content-Digest`，在 HTTP/1.1 上改用 `Transfer-Encoding: chunked`（`HEAD` 请求与 `204`/`304` 等无正文响应除外），在 HTTP/2 上省略 `content-length`。

发往主机匹配至少一个凭据的请求（由于流式正文可能在发出请求头之后才命中占位令牌，需要在请求转发前收敛编码），会把 `Accept-Encoding` 按媒体类型与参数解析 qvalue 后收敛为客户端原本声明且 vault 能解码的子集（`gzip`、`deflate`、`identity`）：`q <= 0`（包括 `q=0.00` 等任意尾随零形式）及解析失败的编码项丢弃，未声明 `q` 时按 `1` 处理；客户端未发送 `Accept-Encoding` 时保持省略，客户端仅发送不受支持的编码（例如 `br`）时改为 `identity`，不为不支持压缩的客户端添加压缩算法。上游返回其他编码时，如果本次请求已经替换过凭据，或者响应带有正文且存在潜在可替换的流式凭据，vault 返回 502 并关闭该请求，避免把可能包含真实凭据的响应原样交给 agent。

### 6.5 安全解析

代理拒绝以下非法或存在解析歧义的请求：

- 同时出现 `Content-Length` 与 `Transfer-Encoding`；
- 出现多个 `Host` 请求头；
- HTTP/1.1 absolute-form 请求目标中的主机名与 `Host` 请求头不一致；
- HTTPS 连接中 HTTP/1.1 `Host`、HTTP/2 `:authority`、`Host` 头与 TLS SNI 中的主机名不一致，或主机名中包含无效端口；
- 非法请求头名称，或请求头总大小超过 64 KiB。

路径作用域检查前校验请求路径：若原始路径包含 `.`、`..` 路径段、原始反斜杠 `\`，或者包含百分号编码的 `%2e`、`%2f`、`%5c`（不区分大小写）或 NUL 字节，禁止对该请求执行凭据替换，避免代理与上游对路径二次解码结果不一致；通过校验的请求按规范化路径核对 `path_prefixes`，转发上游时保留原始 `RawPath`（仅替换 `path` 位置中的占位令牌），避免破坏依赖 `%2F` 编码的上游接口。运行日志只记录凭据名称、主机、路径、状态码和耗时，不记录请求头、查询参数、正文、真实凭据或占位令牌的完整值；主机审计日志只记录主机名，规则见第 6.6 节。

### 6.6 主机审计日志

vault 记录经过容器的流量实际使用的主机名，用于管理员在凭据使用空前缀通配时查看真实流量并编写更窄的域名后缀规则。

主机名取 HTTPS ClientHello 的 SNI，或者 HTTP/1.1 `Host`、HTTP/2 `:authority`，去掉端口、转换为小写并去掉末尾点。取不到合法主机名时忽略该连接。审计内容只有主机名，不包含路径、方法、请求头、状态码、凭据名称、占位令牌或真实凭据。

审计数据保存在独立的 SQLite 数据库 `/bearbot/config/vault-audit.db`，由 daemon 打开和写入，vault 通过控制 socket 上报。数据库启用 WAL 模式，设置 `journal_mode=WAL`、`synchronous=NORMAL` 和 `busy_timeout`；数据库文件首次不存在时以 `0600` 预创建，打开、开启 WAL 与 `VACUUM` 之后对 `.db`、`-wal`、`-shm` 文件显式修正属主为 root 并保持 0600，所在目录 `/bearbot/config` 为 root 0700。表结构：

```sql
CREATE TABLE audit_hosts (
  id INTEGER PRIMARY KEY,
  credential TEXT NOT NULL,
  host TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL
) STRICT;

CREATE INDEX audit_hosts_last_seen_at ON audit_hosts(last_seen_at);
```

`last_seen_at` 是滚动删除所需的内部时间戳，不包含在 `vault hosts` 的输出中。表按主机名唯一，同一主机名只保留一行并刷新最近观察时间。vault 在固定容量的 LRU 缓存中记录每个主机的最近上报时间：首次观察到某个主机时立即上报，之后只要该主机继续出现，最多每 60 秒刷新一次；缓存满时淘汰最旧条目。daemon 把上报合并成批次，每个批次在一个事务中通过 `INSERT ... ON CONFLICT(host) DO UPDATE SET last_seen_at = excluded.last_seen_at` 写入 WAL。

审计写入由 daemon 的单个写协程串行执行。daemon 启动时以及之后每 5 分钟运行一次滚动清理：

1. 删除 `last_seen_at` 早于当前时间 24 小时的记录；
2. 剩余记录超过 50,000 条时，按 `last_seen_at` 从旧到新删除到 50,000 条；
3. 执行 `PRAGMA wal_checkpoint(TRUNCATE)`，截断 WAL 文件。

写入批次使记录总数超过 100,000 条时，daemon 立即暂停审计写入并进入强制清理：

1. daemon 拒绝新的审计上报，vault 收到忙响应后不阻塞代理请求，将主机名保存在固定容量的待上报队列中，队列满时淘汰最旧条目；
2. 在一个事务中按 `last_seen_at` 从旧到新删除记录，只保留最新 50,000 条；
3. 提交事务后执行 `VACUUM`，再执行 `PRAGMA wal_checkpoint(TRUNCATE)`，并修正伴随文件权限为 root 0600；
4. 清理完成后恢复接受上报，vault 重新发送队列中保留的主机名。

清理或 `VACUUM` 失败时，daemon 记录错误并退避重试，期间继续拒绝新审计记录，代理转发和其他功能不受影响。daemon 在清理过程中退出时，SQLite 事务保证数据库保持一致；下次启动时如果记录数超过 100,000 条，先执行同样的强制清理再接受写入。

`bearbotd vault hosts` 通过 `admin.sock` 返回排序后的主机名列表；`bearbotd vault hosts clear` 通过单调递增的审计代次（`auditGeneration`，在 `init`、`hosts.clear` 与 `audit.report` 中携带）保证清空与上报原子协调：daemon 先递增代次并暂停接受旧批次上报，通知在线 vault 清空本地 LRU、待上报队列并等待进行中的上报返回后再回复确认（vault 未在线或尚未就绪时记录日志后直接继续），随后在一个事务中删除全部记录并执行 `wal_checkpoint(TRUNCATE)`（提交成功而截断失败时记录错误，不回退已清空的记录），最后恢复接受新代次上报；旧代次批次直接丢弃，之后出现的主机名按新代次重新上报。该查询与凭据管理命令共用同一管理 API 入口。

## 7. TLS 与协议分发

### 7.1 连接识别

透明端口收到连接后，先读取原始目标地址和端口，再在首字节探测超时（2 秒）内从连接读取并识别协议：

1. 首字节符合 TLS 记录格式（握手记录）时，按 TLS 记录头中的长度字段循环读取完整 ClientHello（支持跨多条 TLS Handshake 记录分片，读取上限至少 16 KiB，兼容 `X25519MLKEM768` 等后量子混合密钥交换产生的大尺寸 ClientHello），提取 SNI 和 ALPN，进入 HTTPS 处理；
2. 在探测窗口内读到完整首行（含换行符 `\n`）并符合 HTTP/1.1 请求行格式（排除明文 h2c 前言 `PRI * HTTP/2.0`）时，进入 HTTP 处理；未读到换行符时按原始字节转发；
3. 其他内容不继续读取协议，直接进入原始字节转发。

解析失败、读取超时、SNI 缺失或 ALPN 不属于 `http/1.1`、`h2` 时，按原始字节转发。已经读取的字节在转发时先写回上游，不丢数据。

### 7.2 HTTPS 终止条件

HTTPS 连接只有同时满足以下条件才终止 TLS：

- SNI 匹配至少一个凭据的 `hosts`，或者存在 `hosts` 为空的凭据；
- 客户端 ALPN 包含 `http/1.1`、`h2` 或未提供 ALPN。

条件不满足时，vault 连接到原始目标地址（配置 `upstream_proxy` 时经该代理的 CONNECT 隧道），把客户端加密字节转发给上游，响应字节转发回客户端。这类连接保持端到端 TLS，代理看不到明文，也不产生证书签发开销。

终止 TLS 时，vault 使用 SNI 对应的动态证书完成客户端握手，解析 HTTP 请求后再次检查 Host、路径和替换位置条件。连接上游时连接到原始目标 IP 和端口（配置 `upstream_proxy` 时经代理的 CONNECT 隧道，第 7.4 节），TLS SNI 使用请求主机名，ALPN 根据上游支持协商 `h2` 或 `http/1.1`，并验证上游证书链。上游长连接与 HTTP/2 连接池以 `(原始目标 IP, 端口, SNI, 规范化主机名)` 作为隔离键，避免同一 CDN IP 上不同域名复用错误连接，并使明文 HTTP 连接同样可按主机后缀关闭空闲连接。客户端与上游使用不同 HTTP 版本时由代理转换请求和响应语义。

### 7.3 协议分发与原始字节转发

`Server.ServeConn` 在探测阶段只解析一次连接前缀，并直接分发到对应的处理分支：

1. 首字节为 TLS 握手记录且成功解析出合法 SNI、客户端 ALPN 满足第 7.2 节条件、并且当前快照中存在该主机的 HTTPS 候选凭据时，进入 HTTPS 处理（按协商的 ALPN 分发到 HTTP/2 或 HTTP/1.1）；
2. 读取到合法 HTTP/1.1 请求行时，进入明文 HTTP/1.1 处理；
3. 其他连接（包括未命中凭据、ALPN 不支持、ClientHello 畸形或探测超时的连接）直接进入原始字节转发。

配置中的 `intercept_tcp_ports` 决定哪些 TCP 端口进入 vault，未被拦截的端口在内核直接转发。

原始字节转发使用两个方向并发复制，Go 的 `net.TCPConn` 在 Linux 上使用 `splice` 系统调用，不经过用户态缓冲区。转发过程中不解析报文，不修改字节。

### 7.4 上游代理

vault 转发到上游的所有 TCP 连接，包括 TLS 终止后的 MITM 上游连接、明文 HTTP 以及未识别协议的原始字节转发，在配置 `[vault] upstream_proxy` 后都先连接该 HTTP 代理，并以 `CONNECT 原始目标 IP:端口 HTTP/1.1` 建立隧道，再在隧道中执行 TLS 握手、HTTP 转发或原始字节复制；未配置时直接连接原始目标。选择 HTTP CONNECT 代理而不使用 TPROXY：代理只处理 vault 自身的上游连接，不需要给 vault 增加 `CAP_NET_ADMIN`、策略路由或透明套接字，代理的认证、超时与失败路径都在用户态显式处理，上游 TLS 校验与连接池隔离键保持不变。

代理地址格式为 `http://[用户:密码@]主机[:端口]`，省略端口时为 80，只支持 HTTP 代理（不支持 `https://` 代理、SOCKS、路径、查询或片段）。存在用户信息时，每个 `CONNECT` 请求携带 `Proxy-Authorization: Basic ...`。代理地址可以解析到回环或内网地址；vault 以 `bearbot-vault` 用户连接代理，nftables 只匹配 `bearbot` 用户，因此 vault 到代理的连接不命中重定向规则。代理连接与 `CONNECT` 响应受 `dialTimeout` 与请求上下文截止时间限制；连接失败、超时或非 2xx 响应直接关闭该上游连接，不回退到直连，HTTP 请求返回 502，原始字节转发关闭连接。上游 TLS 证书仍在隧道内按系统根证书和请求主机名校验，连接池仍按 `(原始目标 IP, 端口, SNI)` 隔离。代理地址中的密码只保存在配置文件与进程内存中，不写入日志、错误响应或 agent 环境变量，配置与初始化错误不回显密码。

## 8. 启动、运行与配置

### 8.1 配置

`bearbot.toml` 增加 `[vault]`：

```toml
[vault]
enabled = false              # 默认关闭；开启需要 root、NET_ADMIN 与 bearbot-vault 用户
intercept_tcp_ports = [80, 443]
block_udp_ports = [443]
upstream_proxy = ""            # 可选：所有上游连接的 HTTP 代理，http://[用户:密码@]主机[:端口]；为空直接连接
```

配置校验要求端口在 1 到 65535 之间、列表内不重复、`intercept_tcp_ports` 不包含代理监听端口 `15001`；`upstream_proxy` 为空或者是 `http://[用户:密码@]主机[:端口]` 形式的 HTTP 代理地址，端口为 1 到 65535，不允许路径、查询或片段，校验错误不回显其中的密码。`enabled = false` 时不强制要求 `bearbot-vault` 用户或 `CAP_NET_ADMIN`；如果当前以 root 身份启动且存在上次异常退出残留的 `/usr/local/share/ca-certificates/bearbot-vault.crt` 或 `/run/bearbot/vault-ca/ca-bundle.pem`，自动删除并执行 `update-ca-certificates --fresh`，具有 `CAP_NET_ADMIN` 时同步删除残留的 `inet bearbot_vault` 表。`enabled = true` 时 daemon 检查 `bearbot-vault` 用户存在且与 `bearbot` 组互不包含、进程具备 `CAP_NET_ADMIN`、已存在的 `/bearbot/config/vault.db` 与 `/bearbot/config/vault-audit.db` 及其 `-journal`、`-wal`、`-shm` 文件属主与权限为 root 0600，启动 vault 并安装 nftables 表；任一步失败时 daemon 退出，不启动 agent。

### 8.2 启动顺序

1. daemon 校验配置，打开或初始化凭据数据库并构建完整的进程内缓存快照，生成临时根 CA，准备 `bearbot-vault` 私有目录 `/run/bearbot/vault`（属主 root:bearbot-vault，权限 0750）与证书公开目录 `/run/bearbot/vault-ca`（属主 root:root，权限 0755）。
2. daemon 创建并监听 `/run/bearbot/vault-ctl.sock`（root:bearbot-vault，权限 0660），使用双向 JSON-RPC 2.0（复用 `github.com/sourcegraph/jsonrpc2`）；接受连接时通过 `SO_PEERCRED` 校验对端 UID 为 `bearbot-vault` 且 PID 与当前子进程一致。daemon 以 `bearbot-vault` 用户启动 `bearbot-vault`，将其输出写入 `/bearbot/profile/bearbot/logs/vault.log`（属主 root，权限 0600，支持 `bearbotd logs vault` 查看并在 `bearbotd status` 中展示 vault 运行状态），待 `bearbot-vault` 连接控制 socket 后把根 CA、凭据快照和快照版本以及上游代理配置交给它。
3. vault 完成 `127.0.0.1:15001`（IPv6 可用时同时监听 `[::1]:15001`）监听和快照加载后报告就绪；daemon 安装 `inet bearbot_vault` 表并确认规则生效。
4. daemon 写入根证书并运行 `update-ca-certificates`，将更新后的系统证书包复制到 `/run/bearbot/vault-ca/ca-bundle.pem`，并把证书环境变量加入 agent 与工具进程环境。
5. daemon 按原有顺序启动 gateway 与 agent。所有进程使用同一个网络命名空间，`docker exec` 直接运行的管理命令也使用该命名空间。

### 8.3 热更新和故障

`vault add`、`vault update`、`vault rotate`、`vault remove` 在一个 SQLite 事务中修改数据库并递增快照版本，提交后 daemon 更新进程内缓存，再通过控制 socket 向在线的 vault 同步推送完整快照并等待确认。删除凭据会提升版本号，并依据 vault 已确认持有的上一版本快照通知 vault 按 `SNI` 或规范化主机名关闭关联到该凭据的空闲上游连接（无法从已确认快照确定具体主机后缀或主机后缀为空时关闭全部空闲上游连接）；正在发送的请求使用开始时的版本完成。推送超时或失败时的提示与后台重试规则见第 5.2 节。

vault 进程意外退出时，nftables 重定向规则保持存在，`bearbot` 用户发往 80 与 443 端口的连接因为没有监听进程而失败，daemon 以退避间隔重启 vault 并重新发送当前凭据快照和 CA。vault 重启期间其他端口、其他用户和其他协议继续按普通路由直通，agent 对外的 HTTP 与 HTTPS 保持不可用，直到 vault 恢复。daemon 连续重启 vault 失败时记录日志并继续退避重试，不关闭重定向规则。daemon 自己重启时删除旧的 nftables 表，重新生成 CA，再按启动顺序启动 vault、安装规则并启动 agent。

`bearbotd` 正常关闭时按原有顺序停止 agent 与 gateway，再停止 vault，删除 nftables 表、删除 `/usr/local/share/ca-certificates/bearbot-vault.crt` 与 `/run/bearbot/vault-ca/ca-bundle.pem` 并运行 `update-ca-certificates --fresh` 恢复系统证书包。启动失败时同样删除已经安装的 nftables 表并清理 CA 信任文件。

## 9. 安全前提

凭据库防范的对象是运行在 `bearbot` 身份下的进程，包括 agent 编写的扩展、命令、MCP 服务器和它们启动的子进程。root 用户、daemon 和 vault 进程本身不在防护范围内；真实凭据在请求发往上游之后已经离开 vault，无法撤回。

现有镜像通过 `/etc/sudoers.d/bearbot` 允许 `bearbot` 以 root 执行 `apt` 与 `apt-get` 包装脚本。如果包装脚本接受本地 `.deb` 文件，包内的维护脚本会以 root 执行，agent 就能读取凭据数据库和 vault 进程内存，凭据库无法提供保护。apt 包装脚本拒绝包含路径分隔符、通配符或 `.deb` 的参数，只接受已配置软件源中的软件包名称；软件源配置由 root 拥有。该限制与凭据库本身一起构成保护前提。

其他约束：

- nftables 规则按套接字所属用户匹配。agent 及其子进程只能以 `bearbot` 用户创建套接字，daemon 以 `bearbot` 身份启动它们时清空补充组并移除全部网络与调试相关 Linux capability；它们创建的 TCP 80 与 443 套接字都会匹配规则。`bearbot-gw` 与 `bearbot-vault` 的套接字由其他用户创建，不匹配规则。
- agent 没有 `CAP_NET_ADMIN`、`CAP_NET_RAW`、`CAP_SYS_ADMIN`、`CAP_SYS_PTRACE` 和 `CAP_SYS_RAWIO`，无法修改 nftables 规则、路由、系统证书包，无法抓取容器内其他进程的网络流量，也无法附加到 vault 进程。
- `/bearbot/config/vault.db`、`/bearbot/config/vault-audit.db` 及其 `-wal`、`-shm` 文件为 root 0600，所在目录为 root 0700；`/run/bearbot/vault-ctl.sock` 为 root:bearbot-vault 0660；`/run/bearbot/vault` 为 root:bearbot-vault 0750；`/run/bearbot/vault-ca` 为 root:root 0755，`/run/bearbot/vault-ca/ca-bundle.pem` 为 root:root 0644；agent 不在 `bearbot-vault` 组中。
- vault 进程在连接控制 socket 之前关闭 core dump 并设置 `PR_SET_DUMPABLE=0`，不把真实凭据写入日志、错误响应或环境变量。
- 向允许主机发送请求本身就是授权的凭据使用。管理员通过域名后缀 `hosts`、路径前缀 `path_prefixes`、替换位置 `placements` 和 `apply_to_http` 限制每个凭据可以使用的目标与协议；凭据默认仅用于完成 TLS 证书校验的 HTTPS 连接，开启 `apply_to_http` 时因为明文 HTTP 无法验证上游身份，应仅用于可信明文目标；`hosts` 为空时该凭据适用于所有被拦截流量，应配合主机审计日志和更窄的条件收窄范围。响应清洗防止上游把真实凭据回显给 agent。

## 10. 性能设计

- nftables 只在容器输出路径匹配套接字所属用户、协议和目标端口；命中 TCP 80 与 443 的连接才进入 vault，其他端口、其他用户和其他协议的流量由内核直接转发。
- 未配置凭据的主机在 HTTPS 握手识别后直接按原始字节转发，不终止 TLS。
- 被拦截的 HTTP 与 HTTPS 使用流式读写，正文和响应不整体缓冲；仅当候选凭据允许 `body` 位置时扫描请求正文，大文件上传、下载和 SSE 流只占用固定大小的缓冲区。
- 缓冲区、请求头和 TLS 握手对象使用对象池复用，HTTP/1.1 长连接复用单一连接级 `bufio.Reader`（通过 `Reset` 衔接已读取请求头与预读字节，不逐请求嵌套新的 `bufio.Reader`）；限制请求头大小与连接空闲时间，避免异常连接或长连接占用内存。
- 根证书与叶证书缓存在内存中，叶证书按 SNI 复用，避免每条连接重新签发证书；上游连接按 `(原始目标 IP, 端口, SNI, 规范化主机名)` 隔离使用连接池与长连接，HTTP/2 复用上游连接。配置 `upstream_proxy` 时每个实际上游 TCP 连接增加一次代理 TCP 连接与 `CONNECT` 握手，隧道建立后复用、隔离与缓存行为不变。
- 占位令牌按主机编译匹配器，扫描只覆盖配置的请求位置；后缀查询按域名标签逐级查索引，按主机缓存的候选匹配器使用有界 LRU 缓存并随快照替换一起失效。响应清洗在快照加载时预生成多种编码形式（包含 Base64），只扫描本次请求实际替换过的真实凭据。
- 凭据数据库只由 daemon 在启动和管理操作时访问，请求处理读取进程内不可变快照；vault 只持有通过控制 socket 收到的编译结果，代理请求不访问 SQLite。
- 主机审计日志在 vault 进程内使用有界 LRU 缓存按主机名去重并按 60 秒间隔刷新上报，待上报队列有固定上限；daemon 把上报合并成批次写入 SQLite WAL 事务；每 5 分钟清理超过 24 小时或超出 50,000 条的最旧记录，超过 100,000 条时暂停写入并在删除到 50,000 条后执行 `VACUUM`。
- 透明端口支持多个接受协程，每个连接独立处理，阻塞等待上游或客户端不影响其他连接。

## 11. 测试

不依赖 root 的测试覆盖凭据库代理本身的协议处理：在回环地址上启动真实的 TCP/TLS 上游服务，让测试连接经过代理的协议处理入口并传入目标地址，或者使用独立网络命名空间中的重定向规则，验证 HTTP/1.1、HTTP/2、TLS 证书生成、大尺寸分片 TLS ClientHello（兼容后量子混合密钥交换）、占位令牌跨数据块识别、压缩正文、分块传输、大正文流式转发与无需扫描正文时的原始透传、`apply_to_http` 默认拒绝明文 HTTP 与开启后允许替换、主机后缀、路径与替换位置条件拒绝（含编码路径穿越拒绝）、多 `Host` 与 `:authority` 不一致拒绝、响应清洗（含预生成 Base64、`authorization:basic` Base64、`authorization:bearer` 令牌替换、删除 `Content-Length` 改分块传输不截断响应）、未识别协议的原始字节转发、`SO_ORIGINAL_DST` 失败或目标非法关闭连接、有界缓存防内存无限增长以及代理关闭后的连接失败。测试使用真实的 `bearbot-vault` 进程或 Go 包入口，不使用 mock 模块替代协议实现。上游代理测试使用回环地址上的真实 HTTP CONNECT 代理服务，验证 MITM、明文 HTTP 与原始 TLS 透传的上游连接经代理的目标地址与 `Proxy-Authorization`、代理拒绝或错误状态时不直连回退、以及代理 URL 校验错误不泄露密码。

凭据存储、匹配和缓存测试使用真实的 SQLite 数据库、`bearbotd` 与 `bearbot-vault` 进程，验证域名后缀按标签分隔匹配（包括主域名、多级子域名和仅在字符串结尾相同的其他域名）、空 `hosts`/`path_prefixes`/`placements` 生效且 `apply_to_http` 默认为关闭、省略的列表在重启后保持为空、`vault update` 与 `vault get --reveal` 行为、管理操作提交后快照版本递增且同步确认 daemon 与 vault 版本一致、vault 重启或推送失败重试后取得当前快照、已经开始处理的请求继续使用旧快照、数据库及 `-wal`/`-shm` 权限在 `umask(0002)` 下仍保持 `0600`。审计日志测试验证数据库启用 WAL 模式、`vault hosts` 输出只有规范化主机名且主机名唯一、超过 24 小时和超过 50,000 条的记录被删除、记录超过 100,000 条时暂停接受上报并在删除到 50,000 条和完成 `VACUUM` 后恢复、清理失败时持续拒绝写入且代理仍可转发，以及清空命令删除全部数据库记录并重置上报状态。

CI 的 `privileged-tests` 任务在授予 `NET_ADMIN` 的 Docker 容器中运行 `TestLocalInstallExistsRemoveWithCapability`。测试为本机 UDP 监听端口安装拒绝规则，发送时允许内核返回 `EPERM` 或 `ECONNREFUSED`；若写入成功，随后读取必须返回 `ECONNREFUSED`。删除规则后，测试使用新连接向同一端口发送另一条消息，确认监听端口收到的第一条消息是删除规则后发送的消息。

完整的容器重定向测试在授予 `CAP_NET_ADMIN` 的 Docker 容器中启动真实的 `bearbotd`、`bearbot-vault`、agent 进程和本地测试服务，验证：

- agent 以 `bearbot` 用户运行，TCP 80 与 443 流量被重定向到 vault；gateway 和 vault 的流量不经过 vault，agent 直接连接 vault 监听端口时连接被关闭；
- `bearbot` 用户的 `udp/443` 被拒绝并返回端口不可达，其他 UDP 端口和其他 TCP 端口直接由内核转发；容器启用 IPv6 时 IPv6 的 TCP 80 与 443 以及 UDP 443 使用相同规则，容器未启用 IPv6 时 vault 仅监听 IPv4 并正常启动；
- 回环地址上的 TCP 80 与 443 服务不被重定向；
- `curl`、Node、Python、git、`npm` 与 `uv` 能够通过 `/run/bearbot/vault-ca/ca-bundle.pem` 完成被拦截主机的 HTTPS 校验，没有匹配凭据的主机保持端到端证书；
- 上游只收到允许请求中的真实凭据，未允许主机、路径、位置或未开启 `apply_to_http` 的明文 HTTP 请求保留占位令牌；
- 配置 `hosts` 为空的凭据并拦截多个主机后，`vault hosts` 返回去重后的实际主机名，日志行中不出现路径、请求头和占位令牌；
- 上游响应中的真实凭据（含预生成 Base64 与 Basic Auth 编码形式）在返回到 agent 前被替换为占位令牌；
- agent 的工作区、profile、环境变量、进程参数和日志中找不到真实凭据；
- agent 创建新的用户命名空间和网络命名空间后只有回环接口，无法访问外部网络；
- 终止 vault 进程后，`bearbot` 用户发往 80 与 443 端口的连接失败，其他端口和其他用户仍可直通，daemon 重启 vault 后恢复；
- `--rootless` 模式且 `[vault] enabled = true` 时 daemon 拒绝启动。

## 12. 仓库实现位置

实现集中在以下位置：

```text
daemon/cmd/bearbot-vault/                  vault 程序入口
daemon/cmd/bearbotd/                       启动与关闭顺序、vault 命令注册、login 证书校验
daemon/internal/config/                    [vault] 配置解析与校验
daemon/internal/proc/                      清空补充组与 Bounding capability 控制
daemon/internal/vault/                     SQLite 凭据存储与缓存、主机后缀匹配、审计日志、匹配器与代理服务
daemon/internal/vault/proto/               协议处理器接口、HTTP/1.1、HTTP/2、TLS、上游代理拨号与原始转发
daemon/internal/vault/netfilter/           nftables 表、`meta skuid` 规则与原始目标地址读取
daemon/internal/vault/cli/                 vault 管理命令
daemon/internal/api/                       admin.sock 上的 vault 接口与 logs/status 接入
daemon/internal/layout/                    bearbot-vault 用户校验、目录、CA 环境变量与 ToolEnv
Dockerfile                                 增加 BEARBOT_VAULT_UID、bearbot-vault 用户与构建产物
config/bearbot.example.toml                [vault] 示例配置
docker-compose.yml                         NET_ADMIN 能力配置示例
DESIGN.md / README.md / CLAUDE.md          同步设计、部署参数与命令文档
```

Go 依赖增加 `github.com/google/nftables`、`golang.org/x/net/http2` 和 `modernc.org/sqlite`，控制通道复用已有的 `github.com/sourcegraph/jsonrpc2`。Dockerfile 安装 `bearbot-vault`，创建 `bearbot-vault` 用户（不加入 `bearbot` 组），并根据容器启动参数文档补充 `NET_ADMIN` 的要求。
