# Web 控制台 (/bearbot/docs/guides/web-console)

Web 控制台默认关闭。启用后可以在浏览器中查看运行状态、对话、子代理、日志与故障，并执行修复、恢复和回滚操作。

## 启用配置 [#启用配置]

```toml
[ui]
enabled = true
listen = "127.0.0.1:18080"           # HTTP 与 WebSocket 监听地址
base_url = "http://localhost:18080"  # 浏览器访问的对外基准地址
passkey = true                       # 是否启用 Passkey 认证
rp_id = ""                           # 留空时取 base_url 的主机名
rp_name = "bearbot"
session_ttl = "12h"                  # 浏览器会话有效期（1m～30d）
login_token_ttl = "5m"               # 一次性令牌有效期（30s～30m）
```

配置注意事项：

- `listen` 使用的端口不能是 15001；
- `base_url` 只写协议、主机名和端口，不要带路径、查询参数；
- `passkey = true` 时 `base_url` 必须是 `https://`，或者主机名为 `localhost` / `*.localhost`；外网访问应在反向代理终止 TLS 并使用 `https://`；
- `rp_id` 非空时必须是合法域名，并与 `base_url` 的主机名匹配。

Compose 需要把控制台端口映射到宿主机，例如在服务中添加 `ports: - "18080:18080"`。之后访问 `http://<地址>/ui`。

## 认证方式 [#认证方式]

### Passkey 模式（passkey = true） [#passkey-模式passkey--true]

1. **已注册设备**：登录页点击“使用 Passkey 登录”，通过系统生物识别或安全密钥完成验证后进入控制台。
2. **注册新设备**：登录页切换到“注册新设备”，填写设备名称并点击“生成注册审批令牌”，页面显示 `bbui-...` 令牌与审批命令。在终端执行：

   ```sh
   docker exec bearbot bearbotd ui approve bbui-...
   ```

   页面收到批准后显示“创建 Passkey”按钮，点击并完成注册后进入控制台。

### CLI 一次性令牌模式（passkey = false） [#cli-一次性令牌模式passkey--false]

每次登录都在页面生成 `bbui-...` 令牌并等待命令行审批。执行 `bearbotd ui approve <令牌>` 后自动进入控制台。会话过期或登出后需要重新审批。

### 设备管理 [#设备管理]

```sh
docker exec bearbot bearbotd ui passkey list
docker exec bearbot bearbotd ui passkey revoke <key-id>
```

也可以在“诊断与快照 → Passkey 设备”中撤销。撤销任意 Passkey 后，该设备关联的活跃浏览器会话会立即断开。

## 页面总览 [#页面总览]

| 页面 | 内容 |
|---|---|
| 运行总览 | Token 与费用、用量趋势、Token 构成、响应耗时分布、服务器资源与进程、平台状态 |
| 讨论串对话 | 讨论串列表、实时对话流、搜索、历史加载与频道重命名 |
| Pi 主会话 | 会话仪表条、实时活动、工具调用时间线与会话控制 |
| 子代理 | 后台子代理列表（按状态排序、按时间排序、按工作流合并）与聊天式详情 |
| 工作流 | 多阶段工作流列表与阶段时间线只读详情 |
| 凭据库 | 凭据管理、规则编辑与主机审计（分组视图、分页时间明细） |
| 日志 | 各组件实时滚动日志与关键字过滤 |
| 故障与恢复 | 故障列表、修复尝试、Recovery Session 回放与修复/恢复/回滚控制 |
| 诊断与快照 | 快照差异、分类器决策、检查报告（分页列表）、IM 管理员与 Passkey 设备 |

### 检查报告 [#检查报告]

在“诊断与快照 → 检查报告”中点击“立即运行检查”。单份报告或历史列表的响应超过 32 MiB 时，控制台会显示超限提示。检查报告仍保存在 `/bearbot/profile/bearbot/checks/<检查编号>/report.json`，可以在容器中直接查看。

### 运行总览 [#运行总览]

<Screenshot src="/screenshots/03-overview-desktop-light-today.png" alt="运行总览" width={1440} height={960} caption="运行总览：所选时段的 Token 与费用、累计用量、用量趋势与 Token 构成" />

## 界面语言与主题 [#界面语言与主题]

控制台支持简体中文与英文两种界面语言，首次访问时按浏览器语言自动选择（无法识别时默认简体中文），并会在浏览器中记住你的选择。登录页右上角和控制台左侧导航栏（手机端位于导航抽屉底部）均提供语言切换按钮；右上角同时提供浅色、深色与跟随系统主题切换。

## 实时更新 [#实时更新]

浏览器会在连接断开后自动重连并刷新当前页面的数据。控制台自身的日志用 `bearbotd logs ui` 查看。