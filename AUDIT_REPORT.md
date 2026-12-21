# bearbot 独立复核审计报告

## 审计范围

审计覆盖以下代码与文档区域：

- daemon 状态机、进程监管、事故修复、维护钩子与回滚（`daemon/internal/agent/`、`daemon/internal/incident/`、`daemon/internal/rollback/`、`daemon/cmd/bearbotd/`）。
- 快照仓库、试运行检查、配置解析与路径布局（`daemon/internal/snapshot/`、`daemon/internal/check/`、`daemon/internal/config/`、`daemon/internal/layout/`、`daemon/internal/wire/`）。
- 子进程管理、CLI、管理接口、gateway 监管与 pi RPC（`daemon/internal/proc/`、`daemon/internal/api/`、`daemon/internal/gateway/`、`daemon/internal/pirpc/`、`daemon/internal/cli/`）。
- 凭据库存储、快照编译、扫描替换、管理器、控制接口、运行时、审计日志、上报器、CLI、管理接口与 nftables（`daemon/internal/vault/`、`daemon/cmd/bearbot-vault/`）。
- HTTP/1.1 解析、请求替换、响应清洗、压缩与上游代理；TLS 识别与终止、证书签发、协议分发、HTTP/2 与连接池（`daemon/internal/vault/proto/`）。
- gateway 主入口、平台适配器、控制台适配器、配置档案、SQLite 状态与迁移、消息摄入、外发、命令、btw、消息日志与仓库查询（`gateway/src/`、`gateway/drizzle/`）。
- bearbot-im 桥接、出站管线、调度、排队、分类器、渲染、btw、工具、试运行与回滚；SDK、恢复扩展、技能与提示词（`extensions/bearbot-im/`、`extensions/bearbot-recovery/`、`sdk/`、`skills/`、`extensions/bearbot-im/prompt/`）。
- 配置示例、容器镜像、CI、测试环境与设计文档（`config/`、`Dockerfile`、`docker-compose.yml`、`.github/workflows/ci.yml`、`DESIGN.md`、`VAULT_DESIGN.md`、`README.md`、`CLAUDE.md`）。

## 主要参考文档

- `DESIGN.md`：整体行为、状态机、快照、检查、接口、gateway、bearbot-im、SDK、凭据库摘要与部署规则。
- `VAULT_DESIGN.md`：凭据库详细设计，包括路由拦截、快照编译、HTTP/TLS 处理、审计日志、连接关闭与系统信任配置。
- `README.md` 与 `CLAUDE.md`：管理员命令、配置说明、架构约定与测试规则。
- `skills/bearbot-middleware/SKILL.md`、`skills/bearbot-extension-dev/SKILL.md`、`skills/bearbot-recovery/SKILL.md`：模型编写中间件、扩展与执行恢复时使用的行为约定。
- `config/bearbot.example.toml`、`Dockerfile`、`docker-compose.yml`、`.github/workflows/ci.yml`：运行时配置与部署环境。
- `package-lock.json`、`node_modules/` 与 Go module cache 中的依赖实现：用于核对 pi、chat-adapter、Slack Socket Mode、jsonrpc2、Go `net/http`、`x/net/http2` 和 `crypto/tls` 的实际行为。

## 复核方式

逐项阅读生产代码、调用链、并发路径、测试代码、依赖源码、配置模板与设计文档；核对每一处声明的触发条件、实际执行顺序、错误返回路径以及跨组件影响。不同范围中属于同一根因或同一修复点的条目已经合并为一个编号，并保留证据最完整、修复方案最具体的内容以及其余范围的补充信息；不同位置且根因独立的条目分别保留。只收录结论为 CONFIRMED 的条目，REJECTED 条目未写入本报告。

## 确认的问题

### Critical

#### 凭据库

### 1. [Critical] 流式请求正文提前响应时，响应清洗遗漏后续才替换的凭据
- 严重度：Critical
- 位置：`daemon/internal/vault/proto/response.go:215-222,303-336,477`；`daemon/internal/vault/proto/h2.go:148-154,202-226`；`daemon/internal/vault/proto/request.go:553-708`；`daemon/internal/vault/scanner.go:180-198,479-547`
- 问题：流式请求正文的凭据扫描与替换在独立协程中运行，响应处理在 `RoundTrip` 返回后立即按当时的 `plan.replaced` 决定是否清洗、响应编码判定、响应头清洗以及 `NewCleaner` 的模式集合。上游提前发送响应时，后续正文块或 trailer 中首次替换的凭据不会进入响应清洗器，响应可能原样透传或使用不完整的模式集合。
- 预期行为与依据：`VAULT_DESIGN.md` 6.3、6.4 与 `DESIGN.md` 17.4 规定请求正文支持流式转发，响应头、响应正文和 trailer 按本次请求实际替换的凭据清洗，未经替换的真实凭据不得返回给 agent；发生替换且响应使用不支持的 `Content-Encoding` 时返回 502。
- 实际行为：`handleH1Request` 以 `!plan.replaced.Empty()` 固定 `cleaning`（`response.go:216,222`），`streamCleanedBody` 在该时刻创建固定模式表的 `Cleaner`（`response.go:477`）；`handleH2Request` 在 `h2.go:149` 作同样判定。请求正文协程在 `streamScanner.process` 中先写出替换后的真实字节（`scanner.go:186`），再执行 `s.rec.addName`（`scanner.go:190`），并在 trailer 替换完成后才写明对应凭据。Go `net/http` 与 `x/net/http2` 的请求正文写入与响应读取并行，上游可在正文发完前返回响应头、随后读取剩余正文并把真实凭据写入响应头或响应正文；代理按空集合走原始复制，或按不完整集合清洗，后续模式也不在已构造的清洗器中。
- 证据：`daemon/internal/vault/proto/request.go:555-666,682-704` 的流式正文协程与 trailer 替换；`daemon/internal/vault/scanner.go:180-191` 的 `writeOut` 与 `addName` 顺序；`daemon/internal/vault/scanner.go:479-514,527-547` 的 `cleanPatterns` 与 `NewCleaner` 一次性构建模式；`daemon/internal/vault/proto/response.go:215-222,303-336,477`；`daemon/internal/vault/proto/h2.go:148-154,202-226`；`VAULT_DESIGN.md` 6.3、6.4；`DESIGN.md` 17.4。
- 影响：允许或被控制的上游在收到请求头后提前返回分块响应，再读取流式请求正文取得真实凭据并回显，真实凭据会进入 agent 的会话、工具输出或日志；同一请求替换多个凭据时，后续凭据的回显也会绕过清洗。触发条件是正文允许替换并进入流式路径（chunked、超过小正文阈值、压缩编码或带 trailer），HTTP/1.1 与 HTTP/2 上游均受影响。
- 最佳修复方案：在 `buildUpstreamRequest` 作出流式正文或 trailer 替换决定后、启动 `prepareStreamingBody` 前计算本次请求所有可能替换的凭据名称集合，包括 `bodyPairs` 对应凭据以及按 `in.trailer` 名执行 `headerPairs` 得到的候选凭据；响应的清洗分支选择、移除 `Content-Length` 后采用分块或 HTTP/2 帧以及有正文响应的不支持编码 502 判定使用该潜在集合，响应头、正文和 trailer 的清洗使用实时实际替换集合。在 `ReplacedSet` 上提供带互斥保护的读取快照接口，让 `Cleaner` 在每次 `Write`、`Flush` 和头部、trailer 清洗前同步新增名称与 Basic 模式，按潜在集合中清洗形式的固定最大长度预分配缓冲并扩展模式表，避免后续长模式跨已读块漏匹配。将 `streamScanner.process` 的 `s.rec.addName(p.credName)` 移到 `writeOut(p.replacement)` 之前，保证真实字节发往上游前名称已可见。同步修改 `VAULT_DESIGN.md` 6.3、6.4 与 `DESIGN.md` 17.4，写明流式请求按潜在替换集合进入清洗分支与 502 判定、实际替换集合动态扩展清洗模式。增加真实 TCP HTTP/1.1 与 HTTP/2 上游测试：上游在正文读完前发送响应头，随后读取并回显正文或 trailer 中的真实凭据，覆盖仅正文占位、已有请求头替换、压缩正文、trailer 替换以及带回显的不支持 `br` 响应返回 502。
- 置信度：high

### High

#### daemon 生命周期

### 2. [High] 维护标记在修复或观察期状态保存前清除，崩溃后丢失修复流程
- 严重度：High
- 位置：`daemon/internal/incident/incident.go:388-402,506-522,628-645`；`daemon/internal/rollback/rollback.go:195-208`；`daemon/internal/agent/lifecycle.go:142-156`；`daemon/cmd/bearbotd/run.go:285-293`
- 问题：从维护状态执行 `repair` 或成功的 `rollback` 时，代码先通过 `ExitMaintenance` 把 `state.json` 中的 `Maintenance` 清空并执行可能很长的 `on_exit` 钩子，之后才准备故障记录、调用 `m.repair` 写入 `repairing` 或调用 `m.Resolve` 写入 `probation`。中途被强制终止、崩溃或上下文取消时，磁盘上留下既不在维护、也不在修复或观察期的状态。
- 预期行为与依据：`DESIGN.md` 5.7 要求 daemon 在修复期间停止时故障保持“修复中”，下次启动继续修复；5.8 要求维护标记写入 `state.json` 并在容器重启后保持；5.12 要求从维护状态开始的回滚离开维护状态并解决未关闭故障；5.2 第 9 步只在维护标记存在或故障处于 `repairing` 时进入维护或修复流程。清除维护标记时，`state.json` 必须已经表示 `repairing` 或 `probation`。
- 实际行为：`Manager.Repair` 先调用 `ExitMaintenance`，随后才读取已有故障、创建新故障或运行 `m.repair`；`m.repair` 在 `repair.go:37-48` 才保存 `repairing`。`rollback.Run` 先清理维护标记，再调用 `m.Resolve`，`Resolve` 在 `incident.go:506-522` 才保存 `probation`。`ExitMaintenance` 在 `incident.go:634` 先 `h.Update` 写入 `Maintenance = nil`，之后在 `incident.go:643` 执行 `RunHooks`。没有未关闭故障的维护状态执行 `repair` 时，`m.create` 在 `incident.go:247` 等待变更锁，`run.go:285-293` 在 `SIGTERM` 后取消生命周期上下文，`changeLock.lock` 会返回 `context.Canceled`，同样留下无维护标记且无故障的状态。
- 证据：`daemon/internal/incident/incident.go:388-402,506-522,628-645`；`daemon/internal/incident/repair.go:37-48`；`daemon/internal/rollback/rollback.go:195-208`；`daemon/internal/agent/lifecycle.go:142-156`；`daemon/internal/incident/incident.go:529-531` 的 `ProbationEnded` 只关闭 `probation` 故障；`daemon/cmd/bearbotd/run.go:285-293`。
- 影响：在维护钩子或状态切换期间发生强制终止、崩溃或停止操作时，重启的 daemon 进入默认启动流程，跳过维护检查与修复恢复，直接用未验证或回滚未完成的工作区文件启动 agent；已有故障滞留在 `maintenance` 状态，管理员说明、维护原因和中断的修复无法恢复，观察期结束也不会关闭该故障。
- 最佳修复方案：在清除 `Maintenance` 前完成全部可失败准备。已有故障时读取并校验 `incident.json`；没有故障时保留维护标记创建新故障目录、`incident/<id>/before` 与 `incident.json`；把本次 `Repair` 条目（开始时间、管理员说明、维护原因）写入 `incident.json` 并落盘。随后用一次 `h.Update` 原子提交 `Maintenance = nil` 与 `OpenIncident.State = repairing`，新故障同时安装为 `OpenIncident`。回滚路径在 `m.Resolve` 中先保存故障记录的 `probation` 状态与回滚结果，再用一次 `h.Update` 同时提交 `Maintenance = nil` 与 `OpenIncident.State = probation`，取消当前分开的两次状态写入。状态提交成功后检查上下文；上下文已取消时返回上下文错误并保留 `repairing` 或 `probation`，由下次启动继续。未取消时以 `context.WithoutCancel(ctx)` 执行 `on_exit` 钩子，单条命令仍由 `proc.RunSpec.Timeout` 限制在 `hook_timeout` 内。准备阶段任何失败都保留维护标记并返回错误。同步修订 `DESIGN.md` 5.8、5.12 的状态保存与钩子顺序，增加慢速 `on_exit` 钩子期间 `SIGTERM`、`SIGKILL` 的维护状态 `repair` 与 `rollback` 重启测试，检查重启后仍进入修复或观察期且故障状态与管理员说明保留。
- 置信度：high

#### 快照与配置

### 3. [High] 位置检查的文件系统错误直接终止 daemon，符号链接环即可触发退出循环
- 严重度：High
- 位置：`daemon/internal/check/check.go:110-139,338-340`；`daemon/internal/agent/process.go:171-182`；`daemon/internal/agent/lifecycle.go:95-125,169-180`；`daemon/internal/incident/repair.go:107-110,162-163`
- 问题：`CheckLocation` 将 profile 条目访问产生的 `ELOOP`、`ENOTDIR` 等错误作为普通 error 返回，启动与修复流程只把 `*incident.Failure` 转为故障，其余错误直接结束生命周期并导致 `bearbotd` 退出。
- 预期行为与依据：`DESIGN.md` 5.4、5.6、5.7、9.4 规定 profile 中 agent 可创建或修改的条目导致位置检查失败时形成检查失败报告；启动失败建立故障并交给 recovery，gateway 保持在线；修复中的检查错误进入维护状态而不结束 daemon。`/bearbot/profile/agent` 归 bearbot 所有，agent 可创建符号链接环或指向普通文件子路径的符号链接。
- 实际行为：agent 在 `/bearbot/profile/agent` 创建 `extensions -> extensions` 或指向普通文件的符号链接后，`CheckLocation` 在 `os.Stat`、`os.Lstat` 或 `os.ReadDir` 返回 `ELOOP`、`ENOTDIR` 等错误时直接向上返回。`startAgent` 在 `process.go:176-179` 返回该普通 error，`runStart` 在 `lifecycle.go:175-179` 不将其转成 `incidentStep`，`Supervisor.Run` 在 `lifecycle.go:117-124` 返回错误并终止 daemon。`Checker.Run` 在 `check.go:338-340` 及修复流程 `h.Check` 同样返回错误，`repair.go:107-110,162-163` 使 `flowStep` 退出。profile 挂载卷在容器重启后保留异常符号链接，形成连续退出循环。
- 证据：`daemon/internal/check/check.go:106-139,338-340`；`daemon/internal/agent/process.go:171-182`；`daemon/internal/agent/lifecycle.go:95-125,169-180`；`daemon/internal/incident/repair.go:107-110,162-163`；`daemon/internal/layout/init.go:87` 的 `AgentDir` 属主与权限；`daemon/cmd/bearbotd/run.go:269-296`。
- 影响：agent 只需在可写的 profile 目录创建一个符号链接即可让 `bearbotd` 停止运行，绕过故障建立、recovery 修复和维护状态，导致容器反复重启；daemon 退出后 gateway 与凭据库不再受管理。
- 最佳修复方案：在 `CheckLocation` 对每个配置条目访问失败时记录带错误原因的 `Violation` 并令 `Passed = false`，继续检查其余条目，返回正常的失败报告。`startAgent` 把 `CheckLocation` 返回的非 nil error 与 `!loc.Passed` 都转换为 `*incident.Failure{Trigger: incident.TriggerStartFailure}`。`Supervisor.Check` 与修复流程把 `Checker.Run` 的检查执行错误按检查失败处理并进入维护状态；`repair`、`runStart` 等生命周期入口把任何非 `Failure` 错误转为故障 step，不再向 `Supervisor.Run` 传播导致退出。同步在 `DESIGN.md` 5.6、5.7 写明条目访问错误计入位置检查失败。增加启动、`/v1/check` 与 repair 场景下符号链接环和 `ENOTDIR` 的测试，断言 daemon 保持运行、故障进入修复或维护且可回滚。
- 置信度：high

### 4. [High] Python 重建以 root 读取 agent 可写的 pyvenv.cfg，并用未校验版本构造改名路径
- 严重度：High
- 位置：`daemon/internal/layout/python.go:147-170,176-193,215-249`；`daemon/cmd/bearbotd/main.go:63-79`；`daemon/internal/layout/users.go:59-60`
- 问题：容器默认以 root 运行 `bearbotd python rebuild`，`venvVersion` 用 `os.Open` 跟随符号链接读取 bearbot 可写的 `/bearbot/profile/python/pyvenv.cfg`，未限制文件类型和读取大小，未校验版本字符串，并直接拼入 `filepath.Join(p.ProfileDir, "python."+oldVersion+".old")` 作为 root `os.Lstat` 与 `os.Rename` 的目标。
- 预期行为与依据：`DESIGN.md` 4.7 要求读取旧虚拟环境版本并把旧环境改名为固定目录 `/bearbot/profile/python.<旧版本>.old`，同时写明重建以 `bearbot` 身份执行；4.3 规定 `/bearbot/profile` 为 root 0755、`python` 为 bearbot 0775；15 节要求 root 处理 bearbot 可写内容时不跟随符号链接并保持固定路径。版本值必须只含合法版本字符，改名目标必须始终位于 `/bearbot/profile`。
- 实际行为：`venvVersion` 在 `python.go:147-170` 打开 `pyvenv.cfg` 时跟随符号链接，遇到 FIFO 会阻塞，未检查 `fstat` 是否为普通文件，未限制读取长度，也不校验读到的 `version_info` 或 `version`。`oldVersion` 中的 `..` 与斜杠进入 `filepath.Join` 后可使 `backup` 离开 `/bearbot/profile` 的目录层级，例如 `../../../../etc/evil` 会解析到 profile 外的路径；在标准 Docker 部署中三个目录是独立挂载点，跨挂载改名会返回 `EXDEV`，但在同一文件系统部署以及 profile 挂载卷内，root 可把 `python` 目录移入 root 所有的 `bearbot/snapshots.git/refs/tags/...` 或 `objects/...` 等路径；符号链接还可让 root 打开并解析只有 root 可读的文件。`filepath.Glob`、`os.Lstat`、`os.MkdirAll`、`os.Rename` 均以 root 执行，与 4.7 节“以 bearbot 身份执行”不一致。
- 证据：`daemon/internal/layout/python.go:147-170,176-193,215-224,237-241`；`daemon/cmd/bearbotd/main.go:63-79`；`daemon/internal/layout/users.go:59-60`；`daemon/internal/layout/init.go:86-87,107-108`；`daemon/internal/snapshot/snapshot.go:601-615`；`Dockerfile:80` 与 `docker-compose.yml:14-16`；`DESIGN.md` 4.3、4.7、15 节。现有 `daemon/internal/layout/layout_test.go:455-488` 只覆盖正常重建与备份已存在。
- 影响：agent 破坏虚拟环境后可诱导管理员执行 `python rebuild`，让 root 跟随符号链接读取只有 root 可读的文件或解析其内容，被 FIFO 阻塞，或在同一文件系统与 profile 卷内把旧环境目录移动到 root 所有的快照仓库目录等意外位置，向快照仓库注入目录、引用或对象文件；实现与设计规定的执行身份和固定路径规则不一致。
- 最佳修复方案：让 `venvVersion` 以 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` 打开 `pyvenv.cfg`，对描述符执行 `Stat` 确认是普通文件并限制读取大小不超过 1 MiB，超长返回错误；读取后校验版本匹配 `^[0-9A-Za-z][0-9A-Za-z._+-]*$`，限制长度，拒绝含 `/`、`\`、NUL 和纯点路径的值。构造备份名后断言 `filepath.Dir(backup) == p.ProfileDir`、`filepath.Base(backup)` 以 `python.` 开头并以 `.old` 结尾且不含路径分隔符，再执行 `os.Lstat` 与 `os.Rename`。使用 `filepath.Glob` 得到的包路径检查每个匹配项解析后的真实路径位于 `PythonVenv` 内，包名和版本在交给 `uv pip install` 前按 requirement 语法校验；`python -c`、`uv venv`、`uv pip install` 继续经 `asBearbot` 以 bearbot 身份运行。同步修订 `DESIGN.md` 4.7 与 17 节，写明 `/bearbot/profile` 为 root 0755 时 root 只在校验后的固定路径执行目录创建与改名，并与 4.3 节权限一致。增加 `pyvenv.cfg` 为符号链接、FIFO、超长文件、版本含 `..` 与斜杠、备份路径离开 profile 的测试，验证快速报错且不会在 profile 外创建或移动目录。
- 置信度：high

#### 凭据库

### 5. [High] 并发 vault update 在 Manager 锁外读取并合并旧快照，覆盖其他修改并可放宽匹配条件
- 严重度：High
- 位置：`daemon/internal/api/vault.go:74-92,126-149`；`daemon/internal/vault/manager.go:108-116,135-188`；`daemon/internal/vault/store.go:602-658`
- 问题：`adminVaultUpdate` 先调用不持有 `Manager.mu` 的 `m.Get` 读取当前凭据，再在 HTTP 处理协程中用旧值补全省略字段，最后把完整字段传给 `m.Update`。读取、合并、提交不在同一个受锁操作内，并发更新或删除后同名重建会用旧值覆盖已经提交的新值。
- 预期行为与依据：`DESIGN.md` 17.3、17.8 与 `VAULT_DESIGN.md` 5.2、5.3 规定 `Add`、`Update`、`Rotate`、`Remove`、`ClearHosts` 由 `Manager` 串行执行，修改在单个 SQLite 事务中完成；`vault update` 未给出的字段保留提交时的当前值，`hosts`、`path_prefixes`、`placements`、`apply_to_http` 都按最新提交值合并。
- 实际行为：两个并发 HTTP 请求 A、B 都读到同一旧快照。A 收窄 `hosts` 和 `path_prefixes` 并提交新值；B 修改 `placements` 或 `apply_to_http`，但其 `resolved` 使用的是 A 提交前的旧快照，B 随后写入完整列表和布尔值，把 A 的收窄结果恢复为旧的空列表或旧布尔值。删除后同名重建期间到达的旧更新同样会覆盖新凭据字段。`Manager.Update` 只在 `mutate` 闭包内持锁写库，提交值已经由锁外算好。
- 证据：`daemon/internal/api/vault.go:138-143` 的 `m.Get`、`body.resolved(cur)`、`m.Update` 顺序；`daemon/internal/api/vault.go:74-92` 的缺省字段填充；`daemon/internal/vault/manager.go:108-116` 的 `Get` 只读 `atomic.Pointer`；`daemon/internal/vault/manager.go:137-141,157-188`；`daemon/internal/vault/store.go:602-658` 直接覆盖全部字段；`daemon/internal/vault/cli/cli.go:27-93` 的 CLI 仅发送给出的字段。现有 `daemon/internal/api/vault_test.go:388-424` 只验证单线程合并。
- 影响：并发管理操作静默丢失字段修改；丢失的字段若是刚收窄的 `hosts`、`path_prefixes`、`placements` 或刚关闭的 `apply_to_http`，真实凭据会被发送到管理员已经收紧的主机范围、路径范围或替换位置，或者经明文 HTTP 发送。
- 最佳修复方案：在 `Manager` 增加原子部分更新方法 `UpdateFields(name string, hosts, pathPrefixes, placements *[]string, applyToHTTP *bool, updatedAt time.Time)`，在 `m.mu` 的同一临界区及单个 SQLite 事务内读取当前凭据行与 `credential_hosts`，只覆盖非 nil 指针字段，对数组执行规范化，调用 `validateSecretForPlacements` 校验当前 secret 与新条件，写回、递增版本并同步快照。保持现有 `Manager.Update` 全量替换方法供已有调用者使用，避免破坏其他语义。`adminVaultUpdate` 不再调用 `m.Get` 与 `vaultUpdateBody.resolved`，只把请求体中的指针字段传给 `UpdateFields`；CLI 请求格式不变。同步在 `DESIGN.md` 17.3、17.8 写明合并发生在 `Manager` 串行区内。把 `TestVaultUpdateBodyResolvesOmittedFields` 改为验证省略、null、显式空数组三种语义；增加两个并发更新不同字段、以及 remove 后同名 add 与 update 并发的测试，使用可阻塞的 `Sync` 回调拉开并发窗口，断言两个字段修改都保留且匹配条件未被放宽。
- 置信度：high

### 6. [High] 快照推送超时后旧处理器可覆盖已确认的新快照，daemon 仍显示已同步
- 严重度：High
- 位置：`daemon/internal/vault/manager.go:157-208,243-260`；`daemon/internal/vault/runtime.go:1008-1074,1077-1117`；`daemon/cmd/bearbot-vault/main.go:93-98,341-359`；`daemon/internal/vault/snapshot.go:41-44`
- 问题：vault 侧 `handleSnapshotUpdate` 没有版本比较与快照写入互斥，编译完成后无条件执行 `a.snapshot.Store(snap)`；daemon 侧推送超时只放弃等待，不撤回已经写出的请求。旧版本处理器在较新版本确认后完成时会把 vault 快照改回旧版本，daemon 仍记录新版本确认成功并显示 `Synced=true`。
- 预期行为与依据：`DESIGN.md` 17.7 与 `VAULT_DESIGN.md` 5.2 规定快照版本随每次提交递增，较新版本替换当前快照，过期版本被拒绝；daemon 的同步状态依据 vault 确认版本与当前提交版本一致维护。
- 实际行为：`handleSnapshotUpdate` 只检查 `params.Snapshot.Credentials != nil` 与 `a.initialized`，随后在锁外构建并直接 `Store`。`jsonrpc2.Conn.send` 忽略调用上下文，`Wait` 在 `ctx.Done()` 时只放弃等待、不关闭连接，独立协程中的 vault 处理器继续运行。daemon 推送版本 N 的请求在 5 秒后超时，`Manager.mutate` 释放锁；下一次操作提交版本 N+1 并快速确认，`Manager.mutate` 将 `vaultVersion` 设为 N+1。随后旧处理器完成 `Store(snapshotN)`，vault 持有 N，daemon 的 `Status().Synced` 为 true，`resyncLoop` 不再重推。`acquirePush` 在 `ctx.Done()` 与信号量同时就绪时还可能取得信号量，随后 `conn.Call` 仍会写出过期请求。
- 证据：`daemon/cmd/bearbot-vault/main.go:93-96,341-359`；`daemon/internal/vault/runtime.go:1008-1015,1019-1029,1032-1049,1093-1096`；`daemon/internal/vault/manager.go:157-188,190-209,243-260`；`daemon/internal/vault/snapshot.go:41-44`；`jsonrpc2@v0.2.5` 的 `conn.go:264-353,367-373` 与 `async.go` 的 `AsyncHandler`；`DAEMON` 测试 `daemon/cmd/bearbot-vault/main_test.go:450-590` 只覆盖顺序更新。
- 影响：删除、轮换或收窄凭据后，旧快照可能重新生效，已删除的占位符继续被替换，真实凭据继续发往已禁止的主机或路径，daemon 的状态查询却显示同步完成；管理员依据 `vault status` 与 `status` 判断时与实际代理行为不一致。
- 最佳修复方案：在 `vaultApp` 增加快照互斥锁，`handleInit` 与 `handleSnapshotUpdate` 在同一把锁内完成版本比较与快照替换；`NewSnapshot` 编译放在锁外，写入前在锁内读取当前版本：新版本大于当前版本时替换并确认；版本相等时比较按固定排序编码的凭据与规则摘要，一致则幂等确认且不替换，不一致返回版本冲突错误；新版本小于当前版本时返回 JSON-RPC 错误并保留当前快照。daemon 侧在 `acquirePush` 取得信号量后检查 `ctx.Err()`，`sendSnapshot` 在 `conn.Call` 前后检查上下文与当前已提交快照版本，版本已前进时放弃发送并触发重推；`Manager.mutate` 仅在确认版本等于当前提交版本时写入 `vaultVersion` 并标记同步，同步与待确认版本分开记录。更新 `DESIGN.md` 17.7、`VAULT_DESIGN.md` 5.2 的版本递增与过期更新拒绝规则。增加真实控制连接测试：先推送高版本再发送低版本，断言低版本返回错误且快照不变，重复同版本返回成功；构造编译耗时旧快照使其在超时后完成，同时提交并确认新版本，断言 vault 最终快照版本为新版本且 daemon 状态一致。
- 置信度：high

### 7. [High] HTTP/1.1 keep-alive 每个请求嵌套新的 bufio.Reader，常驻内存随请求数线性增长
- 严重度：High
- 位置：`daemon/internal/vault/proto/http1.go:303-356`
- 问题：`serveH1` 在连接建立时创建一个 32 KiB `bufio.Reader`，循环中每个请求又新建一个 32 KiB `bufio.Reader`，通过 `io.MultiReader(bytes.NewReader(block), br)` 把上一轮 reader 作为新 reader 的底层源，并把新 reader 保存为连接级 `br`。旧 reader 链和缓冲区在连接关闭前保持可达。
- 预期行为与依据：`DESIGN.md` 10 节与 `VAULT_DESIGN.md` 10 节要求 HTTP 请求与响应流式处理、复用缓冲区并限制每条连接占用内存，长连接上的常驻内存应当有固定上限。
- 实际行为：每处理一个 keep-alive 请求，就新增一个 32 KiB 缓冲区及一个持有上一轮 `bufio.Reader` 和请求头字节切片的 `MultiReader`；旧缓冲区只有在最底层读取源返回 EOF 时才会被 `io.MultiReader` 释放，而持久连接直到关闭才出现 EOF。N 个请求保留 N 个 32 KiB 缓冲区与嵌套读取层，后续读取还需逐层穿过历史 reader；101 升级后的 `relayUpgrade` 也沿这条读取链读取数据。
- 证据：`daemon/internal/vault/proto/http1.go:304,307-310,335-348,355,397`；`daemon/internal/vault/proto/response.go:403-437` 的升级转发路径；Go 标准库 `io.multiReader` 对已耗尽源的清理逻辑；`VAULT_DESIGN.md` 10 节。
- 影响：agent 在允许拦截的 HTTP/1.1 或 TLS 终止后的长连接上持续发送 keep-alive 请求，会使 `bearbot-vault` 常驻内存随请求数量增长并增加读取延迟，长期或并发连接会耗尽容器内存并导致 vault 重启，期间被拦截流量失败。
- 最佳修复方案：让 `serveH1` 每条连接只维护一个 `bufio.Reader`。使用连接级 `bufio.Reader` 调用 `readHeaderBlock` 读取当前请求头；读取头后把该 reader 中已预读的剩余字节读入连接级有上限的 `pending` 切片，然后以 `br.Reset(io.MultiReader(bytes.NewReader(block), bytes.NewReader(pending), underlyingReader))` 复用同一个 reader，再把该同一 reader 传给 `http.ReadRequest` 与 `handleH1Request`。处理下一个请求时继续从同一个 reader 读取，不再把上一轮的 `bufio.Reader` 作为新 reader 的底层。`pending` 按最大头部与缓冲大小复用，处理结束后消费或校验请求正文已读完，未读完时关闭连接。升级转发继续从该 reader 读取剩余字节。同步更新 `VAULT_DESIGN.md` 10 节的连接缓冲复用说明。增加单条连接连续发送大量 keep-alive 请求的真实连接测试，核对处理后的常驻内存、读取层数与请求数量无关，同时覆盖带请求正文和升级隧道时剩余预读字节不丢失。
- 置信度：high

### 8. [High] 叶证书缓存命中不检查有效期，vault 运行超过 7 天后 HTTPS 拦截持续失败
- 严重度：High
- 位置：`daemon/internal/vault/proto/ca.go:24-25,40-43,207-215,229-256,259-295`；`daemon/internal/vault/proto/api.go:290-295`
- 问题：`LeafCertificate` 在缓存命中时无条件返回已有证书，`leafEntry` 不保存过期时间，`issueLeaf` 只为首次未命中生成有效期 7 天的证书；缓存没有到期刷新或在过期前重新签发逻辑。
- 预期行为与依据：`VAULT_DESIGN.md` 4 节与 `DESIGN.md` 17.1 规定叶证书使用 ECDSA P-256、包含 SNI 的 DNS SAN、有效期 7 天并按 SNI 在容量 1024 的 LRU 中复用；命中返回的证书必须仍在有效期内，临近到期或已过期时重新签发。
- 实际行为：`issueLeaf` 把 `NotBefore` 设为当前时间减 1 分钟、`NotAfter` 设为 `NotBefore + 7*24h`（`ca.go:269-275`），`leafEntry` 只保存 `sni` 与 `cert`。命中分支 `ca.go:229-234` 与锁内二次检查 `ca.go:242-246` 直接返回已有证书，只做 `MoveToFront`。常用 SNI 每次命中都移入 LRU 前端，不会被淘汰；vault 控制连接在快照更新期间保持，进程监督只在 vault 退出或控制断开时重启，vault 与容器长期运行时缓存叶证书必然过期。
- 证据：`daemon/internal/vault/proto/ca.go:22-25,40-43,229-256,269-275`；`daemon/internal/vault/proto/api.go:290-295` 的 `GetCertificate`；`daemon/internal/vault/runtime.go:908-999` 的 vault 监督；`daemon/internal/vault/proto/basic_test.go:47-53,75-76` 只验证缓存复用与有效时长；`VAULT_DESIGN.md` 4 节、`DESIGN.md` 17.1。
- 影响：vault 连续运行超过约 7 天后，缓存中的 SNI 会收到过期叶证书，客户端 TLS 校验失败，这些主机的 HTTPS 终止不可用，直到 vault 重启或超过 1024 个其他 SNI 将条目挤出缓存；常用 SNI 不会被挤出，受影响范围持续存在。
- 最佳修复方案：在 `leafEntry` 增加 `expiresAt time.Time`，签发时取 `cert.Leaf.NotAfter`；定义 `leafRenewBefore = time.Hour`。`LeafCertificate` 命中时检查 `now.Add(leafRenewBefore).Before(entry.expiresAt)`，满足则返回现有证书，不满足则按未命中重新签发；锁外签发后取得锁时再次检查已有条目的剩余有效期，已有有效的新条目则复用并释放新证书，否则用新条目替换并执行容量淘汰。同步在 `VAULT_DESIGN.md` 4 节与 `DESIGN.md` 17.1、17.3 写明缓存叶证书在到期前重新签发。增加同包测试：在 `leafCache` 中构造已过期和进入续期窗口的条目，调用 `LeafCertificate` 断言返回新签发且未过期的证书、有效条目仍返回同一指针，并保留容量上限和 LRU 顺序测试。
- 置信度：high

#### gateway

### 9. [High] 图片重放读取异常未被转换，工作区文件改动导致 gateway 崩溃循环
- 严重度：High
- 位置：`gateway/src/bridge-server.ts:460-504,111-130,249`；`gateway/src/ingest.ts:664-667,698`；`gateway/src/main.ts:154-155`；`daemon/internal/gateway/gateway.go:286-346`
- 问题：`withImageData` 只处理 `ENOENT` 与 `ELOOP`，`realpathSync(cfg.workspaceDir)` 在 try 之外，`readFileSync(opened.fd)` 所在块只有 `finally` 没有异常处理；其他文件系统错误从 `withImageData` 抛出，`pump()` 在 `hello` 的 `setImmediate` 回调和异步下载完成后的 `delivery.pump()` 中没有捕获异常，导致 gateway 进程退出。
- 预期行为与依据：`DESIGN.md` 6.5 与图片附件说明规定图片文件不存在时附件记为“文件已不存在”，被替换为符号链接或其他类型时记为“文件已被替换，没有读取”，消息照常发送；4.4、15 节允许 agent 写入工作区，gateway 必须在 inbox 文件被改写时继续运行并返回附件错误。
- 实际行为：agent 将 `inbox` 或 `inbox/<date>` 替换为普通文件时 `openSync` 返回 `ENOTDIR`，替换为 Unix socket 时返回 `ENXIO`，创建无权限文件或目录收紧权限时返回 `EACCES`，`readFileSync` 读取异常时同样抛出。`openNoFollow` 的 catch 在 `bridge-server.ts:479` 重新抛出非 `ENOENT`/`ELOOP` 错误，`setImmediate(() => this.pump())` 中的异常成为未捕获异常，`void this.download` 中的异常成为未处理 Promise 拒绝，`main.ts` 未注册全局处理器，Node 终止 gateway。daemon 重启 gateway 后，未确认的同一入站行再次重放并触发同样错误。
- 证据：`gateway/src/bridge-server.ts:466,469-480,488-490,494-504,111-129,249`；`gateway/src/ingest.ts:665,698`；`gateway/src/main.ts:154-155`；`gateway/test/gateway.test.ts:557-596` 只覆盖符号链接、FIFO、大小限制与删除；`daemon/internal/gateway/gateway.go:286-346` 的退避重启。
- 影响：agent 对 `/bearbot/workspace/inbox` 的普通文件操作会让一条包含图片的未确认消息反复触发 gateway 崩溃，每次重启间隙所有启用平台的 IM 连接断开，消息、维护提示与 `/bb` 命令无法送达，直到该行被确认或异常被修复。
- 最佳修复方案：在 `withImageData` 内覆盖全部工作区路径变化产生的文件系统异常，转换为附件的 `error` 字段，让消息照常发送。将 `realpathSync(cfg.workspaceDir)` 放入 try，失败时记录警告并返回 `{ ...a, error: errorText(e) }`；把 `openNoFollow` 的 catch 改为：`ENOENT`、`ENOTDIR` 返回 `\"文件已不存在\"`，`ELOOP`、`ENXIO`、`EISDIR` 返回 `INBOX_FILE_REPLACED`，`EACCES`、`EPERM`、`EIO` 及其他错误记录警告并返回 `{ ...a, error: errorText(e) }`；把 `opened.path !== expected`、`!opened.stats.isFile()`、大小检查和 `readFileSync` 放进同一个带 catch 的 try/finally，任意失败都返回 `{ ...a, error: errorText(e) }`，finally 始终关闭描述符并在失败时清除 `data`。不在 `pump()` 或 `setImmediate` 外层吞掉全部异常，以免掩盖数据库与连接错误。在 `gateway/test/gateway.test.ts` 增加真实 gateway 进程测试：把 `inbox/<date>` 替换为普通文件造成 `ENOTDIR`、放入 Unix socket、创建无权限文件、目录中放入 FIFO 后重放未确认图片，断言消息仍送达、附件带对应错误、gateway 仍可处理下一条消息且不回退到崩溃循环。
- 置信度：high

### 10. [High] Slack 首次连接保持库默认自动重连，可恢复错误无限重试并阻塞关闭流程
- 严重度：High
- 位置：`gateway/src/platforms.ts:29-80,360-388`；`node_modules/@slack/socket-mode/dist/src/SocketModeClient.js:64,99,123-159,187-241`；`node_modules/@slack/web-api/dist/WebClient.js:478-498`
- 问题：`GatewaySlackAdapter.startSocketMode()` 新建 `SocketModeClient` 时未传入 `autoReconnectEnabled: false`，库默认值为 `true`。`apps.connections.open` 遇到 `not_allowed_token_type`、`missing_scope`、`internal_error` 等可恢复 `PlatformError` 或限流重试后抛出的普通 `Error` 时，`retrieveWSSURL()` 递归调用 `delayReconnectAttempt()`，`client.start()` 永不完成，`ConnectLoop` 无法进入失败分支，关闭流程也无法结束。
- 预期行为与依据：`DESIGN.md` 6.1、6.2.3 与 5.10.2 规定 Slack 首次连接由 `ConnectLoop` 按有界退避重试，失败记录平台状态并按 1 秒到 60 秒退避；`drain` 结束连接循环并停止全部平台后响应。
- 实际行为：对不在 `UnrecoverableSocketModeStartError` 集合内的 Slack 错误，`retrieveWSSURL()` 在 `autoReconnectEnabled` 为真时递归等待自身，等待时间随连续失败次数线性增长且没有上限；`await client.start()` 不返回也不拒绝，平台状态停在 `connecting` 且 `lastError` 为空，`ConnectLoop.run` 停在 `await attempt()`。`ConnectLoop.stop()` 先等待 `this.task`，`platforms.ts:383-388` 的 `socketClientForStop.disconnect()` 永不执行；`stopReceiving()` 在 SIGTERM 关闭中挂起，等待 daemon 超时后强制终止。调用 `client.disconnect()` 不能解决首次连接等待，因为 `shuttingDown` 只写日志，不解除 `delayReconnectAttempt()` 的递归 Promise。
- 证据：`gateway/src/platforms.ts:29-80,360-388`；`node_modules/@slack/socket-mode/dist/src/SocketModeClient.js:64,99,123-159,187-241`；`node_modules/@slack/socket-mode/dist/src/UnrecoverableSocketModeStartError.js:8-12`；`node_modules/@slack/web-api/dist/WebClient.js:478-498`；`gateway/test/platforms.test.ts:80-99` 使用关闭端口触发 `RequestError`，属于不可恢复分支。
- 影响：Slack app token 填错类型、应用缺少 `connections:write`、临时限流或服务端错误会使 Slack 平台长期停在连接中状态，没有错误记录与退避；daemon 关闭时 `drain` 等待到超时，gateway 收到 SIGTERM 后卡在 `platforms.stopReceiving()`，只能被强制终止。
- 最佳修复方案：在 `GatewaySlackAdapter.startSocketMode()` 构造 `SocketModeClient` 时传入 `autoReconnectEnabled: false`，让首次 `apps.connections.open` 或握手阶段的所有错误在库内有限重试后由 `client.start()` 拒绝，交给 `ConnectLoop` 调用 `status.failed` 并按 1 秒到 60 秒退避。`await client.start()` 成功连接后再通过窄类型断言把该实例的私有运行时字段 `autoReconnectEnabled` 设为 `true`，恢复库自身在已连接阶段的断线重连，并在注释中说明固定依赖 `@slack/socket-mode` 2.0.7 的字段行为。移除在等待 `this.task` 之前直接中断首次连接的思路。同步更新 `DESIGN.md` 6.2.3 写明首次连接关闭自动重连、收到 `hello` 后开启。回归测试遵守不使用替身服务器的规则：现有拒绝连接端口用例覆盖不可恢复错误；可恢复错误与关闭流程在真实 Slack 环境测试中验证，并增加 `ConnectLoop.stop()` 在首次尝试失败后正常结束的测试。
- 置信度：high

#### bearbot-im

### 11. [High] OutboundPipeline 在 gateway post 完成前结算 progressed，回合结束与 each 发送失去等待语义
- 严重度：High
- 位置：`extensions/bearbot-im/src/pipeline.ts:401-405,450-455`；`extensions/bearbot-im/src/dispatch.ts:633,729-733,777-817`；`gateway/src/bridge-server.ts:265-286`；`gateway/src/rpc.ts:173-193`
- 问题：`OutboundPipeline.run()` 的无中间件尾链在调用 `send(current)` 之前就执行 `progressedResolve()`，`send(current).then(...)` 只结算 `result`。`dispatch.finish()` 与 `message_end` 回复只等待 `run.progressed`，因此最终回复和 `each` 模式的多条助手消息尚未被 gateway 接受，回合就继续确认回滚、调用 `onTurnEnd`、发送 `turn {active:false}` 并启动下一轮。
- 预期行为与依据：`DESIGN.md` 7.2 规定回合结束前等待 `message_end` 阶段助手消息发送完成，`each` 模式按顺序依次发送；`pipeline.ts:404-405` 的接口注释规定 `progressed` 仅在回复已发送、已丢弃或进入中间件扣留时完成。
- 实际行为：`pipeline.ts:453` 先 `progressedResolve()`，`pipeline.ts:454` 才调用 `send(current)`。gateway 断线时该 `post` 可能等待最多 30 秒重连，期间 `progressed` 已完成，`finish()` 继续执行回滚确认、`onTurnEnd`、`turn {active:false}` 并 `kick()`；`each` 模式下多条消息的 gateway 请求由 `gateway/src/rpc.ts` 独立并发发出，平台写入顺序与记录顺序不保证，发送失败诊断也在回合结束后才记录。
- 证据：`extensions/bearbot-im/src/pipeline.ts:404-405,452-455,489-506`；`extensions/bearbot-im/src/dispatch.ts:633,729-733,778-817`；`gateway/src/bridge-server.ts:265-286`；`gateway/src/rpc.ts:173-193`；`extensions/bearbot-im/test/pipeline.test.ts:494-551` 只覆盖丢弃与扣留；`DESIGN.md` 7.2。
- 影响：最终回复在回合结束之后才可能送达平台，`each` 模式多条回复可能乱序；回滚确认时回复仍在发送中，agent 进程在该等待区间被重启或崩溃会丢失未发出的回复；turn 结束通知与其他轮次的输出可能并发。
- 最佳修复方案：修改 `extensions/bearbot-im/src/pipeline.ts:450-455`，在无后续中间件的尾链中先调用 `send(current)`，成功回调里先 `settle` 再 `progressedResolve()`，失败回调里先 `fail(error)` 使 `result` 拒绝、记录发送失败诊断，再 `progressedResolve()`；同步抛出的异常同样进入失败分支并完成 `progressed`。中间件的 `drop` 与扣留分支保持立即解析 `progressed`。`sendThroughOutbound` 与 `eachChain` 继续等待 `run.progressed`，从而自动串行化发送。保持 `watchOutbound` 对 `result` 失败的诊断记录。更新 `pipeline.ts` 对应注释并补充测试：让真实 gateway 尚未完成 `post` 时应答，断言 `progressed` 保持挂起、`finish()` 不调用 `onTurnEnd` 与 `turn {active:false}`；`post` 完成后才继续；发送失败时 `result` 拒绝、失败诊断写入且回合正常结束；两条 `each` 消息按顺序完成。
- 置信度：high

### 12. [High] prompt() 回合的 targets 查询失败成为未处理的 Promise 拒绝，导致 agent 进程退出
- 严重度：High
- 位置：`extensions/bearbot-im/src/dispatch.ts:343-360,431-436,514`；`extensions/bearbot-im/src/gateway-client.ts:186-189,208-221,268-270`
- 问题：`promptChannel()` 直接 `await this.deps.gateway.request<TargetsResult>("targets", {})`，没有异常处理；`start()` 直接等待它。`kick()` 对 `start(batch)` 的拒绝处理函数再次 `throw error`，形成没有处理的 Promise 拒绝，Node 在 pi RPC 模式下会终止 agent 进程。
- 预期行为与依据：`DESIGN.md` 7.2 与 8.3 规定 gateway 重连等待超过 30 秒或断开时请求返回明确错误，作为本轮回合的派发错误记录诊断并回复目标，扩展的 `prompt()` Promise 得到错误结果，agent 进程继续运行；`targets` 只用于生成私聊属性，不属于必须终止进程的错误。
- 实际行为：带已绑定 `origin` 的 `prompt()` 回合调用 `promptChannel` 取得 `targets`；gateway 断开超过 30 秒或请求失败时 `gateway.request` 拒绝，`start()` 拒绝，`kick()` 的拒绝回调执行 `throw error`，该 Promise 没有调用方处理。pi RPC 模式未注册 `unhandledRejection` 处理器，进程退出；如果成员回合已经创建 classifier 记录，daemon 还会按意外退出比较并可能恢复 `CLASSIFIER.md`。
- 证据：`extensions/bearbot-im/src/dispatch.ts:431-436,514,352-360`；`extensions/bearbot-im/src/gateway-client.ts:186-189,208-221,268-270`；`node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js` 只注册信号处理；`DESIGN.md` 7.2、8.3。
- 影响：gateway 重启、断开超过 30 秒期间，任何定时任务、按钮回调或扩展通过 `prompt()` 发起的带 `origin` 回合都会在 30 秒后使 agent 进程退出，回合丢失并触发 daemon 故障与恢复流程。
- 最佳修复方案：让 `Dispatcher.promptChannel()` 捕获 `targets` 请求错误并返回结构化错误结果，不直接把异常抛到 `start()` 之外。为 `QueueEntry` 的 `prompt` 分支保存 `resolve` 与 `reject`；`start()` 在派发前遇到 `promptChannel` 失败时，先拒绝扩展的 `prompt()` Promise，再调用 `ack.complete(turn.seqs)` 与 `finish(turn, { aborted: false, error: \`无法取得频道 ${binding.channel} 的私聊属性：${message}\` })` 后返回，让 `kick()` 按正常完成继续恢复 `starting` 与后续派发；已创建 classifier 记录时由 `finish` 的现有路径结束记录。把 `kick()` 的拒绝路径限定为必须终止进程的 classifier 记录错误，在 `Dispatcher` 增加显式 `fatal` 回调，由 `Bridge` 注入记录诊断并通过 pi 支持的退出路径终止进程，不再用未处理拒绝表达退出。同步在 `DESIGN.md` 7.2 写明 `targets` 请求失败按派发错误处理。增加 gateway 断开达到 30 秒时 `prompt()` 得到明确错误、回合以错误结束并回复目标、agent 进程保持存活的测试。
- 置信度：high

### Medium

#### daemon 生命周期

### 13. [Medium] 显式传入空 paths 被当成未提供，恢复全部重启生效路径
- 严重度：Medium
- 位置：`daemon/internal/api/agentsock.go:192-218`；`daemon/internal/agent/ops.go:437-453`；`daemon/internal/snapshot/snapshot.go:1014-1027`
- 问题：`POST /v1/snapshot` 的 `paths` 为 `[]string`，请求给出 `\"paths\": []` 时解码为非 nil 空切片，未提供字段时为 nil。`Supervisor.SnapshotRestore` 与 `Repo.Restore` 只检查 `len(paths) == 0`，把显式空列表解释为全部 `RestartEffectivePaths`，执行完整恢复并删除目标快照中不存在的文件。
- 预期行为与依据：`DESIGN.md` 5.9 规定请求给出 `paths` 时只恢复其中的这些路径，5.10.1 规定不给 `paths` 时恢复全部重启生效路径；空数组属于给出 `paths`，应恢复零个路径。
- 实际行为：请求 `\"paths\": []` 通过路径校验循环后仍取得变更锁并调用 `Repo.Restore`；`snapshot.go:1014-1017` 因 `len(paths)==0` 将目标展开为 `workspace/.pi`、`profile/agent/settings.json`、`profile/agent/models.json`，恢复全部文件并删除目标提交中不存在的对应文件，还可能执行 npm 安装。`extensions/bearbot-recovery/index.ts` 与 `extensions/bearbot-im/src/tools.ts` 允许空数组并原样转发。
- 证据：`daemon/internal/api/agentsock.go:198-218`；`daemon/internal/agent/ops.go:437-453`；`daemon/internal/snapshot/snapshot.go:1014-1027`；`extensions/bearbot-recovery/index.ts:44-49`；`extensions/bearbot-im/src/tools.ts:311-322`；`DESIGN.md` 5.9、5.10.1。
- 影响：agent 或 recovery 在计算出空文件集合后传入 `paths: []`，原本期望不执行恢复，实际会覆盖全部 `.pi` 与 profile 设置，删除目标快照中不存在的文件，造成范围外文件丢失。
- 最佳修复方案：在 `Supervisor.SnapshotRestore` 完成 `ref` 校验与调用者状态校验后，增加 `paths != nil && len(paths) == 0` 分支，直接返回成功结果，`Restored` 为空列表并附带“没有指定要恢复的路径，没有改动文件”说明；该分支不取得变更锁、不调用 `Repo.Restore`、不执行 npm。保持 `paths == nil` 代表全部路径，以及 `Repo.Restore(..., nil)` 对 rollback 等内部调用者的现有语义。更新 `DESIGN.md` 5.9、5.10.1，并同步修改 `extensions/bearbot-im` 与 `extensions/bearbot-recovery` 中工具描述说明空数组不执行恢复。增加真实 API 测试：分别发送省略 `paths`、`paths: []` 和 `paths: [\"workspace/.pi\"]`，断言省略时恢复全部、空数组时不改动任何文件且不调用 npm、指定路径时只恢复指定路径。
- 置信度：high

### 14. [Medium] “引起故障的应用”从 RunningSnapshot 推断，待应用、未应用编辑和快照恢复后归因错误
- 严重度：Medium
- 位置：`daemon/internal/incident/incident.go:276-306,331-343,553-560`；`daemon/internal/agent/ops.go:310-312,427-463`；`daemon/internal/agent/process.go:183-199`
- 问题：`create` 在提交故障时工作区快照 `incident/<id>/before` 之前，以 `lastApply` 解析出的应用提交与 `st.RunningSnapshot` 是否相等推断 `Origin`。`RunningSnapshot` 只在下次启动通过位置检查后才更新，待应用项、未应用编辑和 `snapshot restore` 都会让该推断与实际故障时文件状态不符。
- 预期行为与依据：`DESIGN.md` 5.7 规定只有故障时工作区文件就是最近一次应用快照时才填写 `origin.thread` 与 `origin.requester`，否则两者都为 `null`；`incident/<id>/before` 完整记录故障时的文件状态。
- 实际行为：`Apply` 只写入 `PendingApply`，`RunningSnapshot` 在 `process.go:189-195` 的启动位置检查通过后才更新，`SnapshotRestore` 不更新它。待应用项存在且进程在观察期退出或在 `DRAINING` 中因 `repair --force` 结束时，故障时工作区可能已经等于最新 `apply/<n>`，`Origin` 却为空；agent 写入未应用编辑、修改 `AGENTS.md`/`CLASSIFIER.md` 或执行 `snapshot restore` 后，`RunningSnapshot` 仍可能等于最近应用提交，故障时文件已不等于该提交，`Origin` 被错误填成该应用。`ProbationEnded` 把该 `Origin` 放入通知，`bearbot-im` 据此选择回复目标，错误来源会改变通知与回复发送的会话串或管理员备用会话串。
- 证据：`daemon/internal/incident/incident.go:280-293,553-560`；`daemon/internal/agent/ops.go:310-312,427-463`；`daemon/internal/agent/process.go:183-199`；`extensions/bearbot-im/src/bridge.ts:622-635`；`gateway/src/bridge-server.ts:393-409`；`DESIGN.md` 5.7、5.9。
- 影响：`incident.json`、`report.md`、故障说明与后续回复目标中的“引起故障的应用”错误或为空；管理员与 recovery 得到错误归因，系统回合回复发送到错误会话串或管理员备用会话串。
- 最佳修复方案：在 `create` 中先提交 `incident/<id>/before`，再把该提交的树与 `lastApply` 解析出的最新应用提交树比较；比较使用完整树哈希或在无路径过滤条件下执行 `git diff --quiet`，只有两棵树完全相同才把 `Origin` 设为该应用的 `Origin`，差异存在时 `Origin` 为 `nil`。保留 `LastApply` 字段记录最近一次应用不变。更新 `DESIGN.md` 5.7 的判定依据为故障时工作区树与最近应用提交树比较。增加四类测试：待应用状态下退出、待应用状态下 `repair --force`、存在未应用编辑、执行 `snapshot restore` 后故障，另加正常应用后立即故障的正向用例，断言 `Origin` 仅在树相等时填写。
- 置信度：high

### 15. [Medium] ClassifierTurnStart 未绑定当前 agent 进程，迟到请求可留下孤立回合记录
- 严重度：Medium
- 位置：`daemon/internal/agent/ops.go:535-598`；`daemon/internal/api/agentsock.go:42-67,228-254`；`daemon/internal/agent/process.go:367-410`；`extensions/bearbot-im/src/dispatch.ts:351-360,499-502`；`extensions/bearbot-im/src/bridge.ts:521-524`
- 问题：`POST /v1/classifier/turn` 的 `gate` 只在读取请求体前检查一次当前状态，`ClassifierTurnStart` 与 `ClassifierTurnEnd` 不校验请求所属进程代数。旧进程请求通过 `gate` 后若在读取请求体时发生进程退出且退出比较先完成，迟到请求仍会写入孤立记录并更新 `state.json`。
- 预期行为与依据：`DESIGN.md` 7.10 规定回合记录属于当前派发 `member` 回合的进程；进程退出、重启或 daemon 启动时先比较并清理未结束记录；新进程的回合开始时不得遇到旧进程留下的未结束记录，迟到请求在进程代数不一致时必须被拒绝且不修改记录与状态。
- 实际行为：`finishExit` 在 `process.go:382-410` 先清空 `s.cur` 再执行 `compareClassifierAfterExit`。迟到请求随后进入 `ClassifierTurnStart`（`ops.go:535-560`），该方法只检查 `turnID`、`recorder.Pending()` 与 `s.update`，不校验 `s.wire`、`s.cur` 或进程代数，于是写入 `current.json` 与 `current.content` 并设置 `ClassifierTurn`。新进程的 `member` 回合调用 `start` 得到 409“上一回合记录尚未结束”，`bearbot-im` 的拒绝路径使进程退出；再次退出时 daemon 用旧记录的开始快照比较 `CLASSIFIER.md`，会把新进程运行期间管理员写入的内容恢复为旧内容。`ClassifierTurnEnd` 也缺少同样校验。
- 证据：`daemon/internal/api/agentsock.go:42-51,64,228-245`；`daemon/internal/agent/ops.go:535-598`；`daemon/internal/agent/process.go:382-410`；`daemon/internal/classifierturn/classifierturn.go:266-286`；`extensions/bearbot-im/src/dispatch.ts:352-360,499-502`；`extensions/bearbot-im/src/bridge.ts:521-524`；`DESIGN.md` 7.10。
- 影响：在进程退出或重启与 `classifier/turn` 请求并发时，迟到请求产生孤儿记录，新进程成员回合被拒绝并退出，形成额外重启；旧记录触发 `CLASSIFIER.md` 比较时恢复新进程期间管理员合法修改的内容，并产生错误诊断通知。
- 最佳修复方案：在 `Supervisor` 中维护递增的 agent 进程代数，并在 `agent.sock` 请求通过 `gate` 进入处理时、读取请求体之前捕获该请求所属代数并放入请求上下文传给 `ClassifierTurnStart` 与 `ClassifierTurnEnd`。两个方法在持有 `classifierMu` 时同时验证 `s.wire.AgentProcessExists()`、`s.cur != nil` 且 `s.cur.gen == callerGen`，任一不满足返回 409 且不写 `current.json`、`current.content` 与 `state.json`。退出流程继续在清除 `s.cur` 后、`classifierMu` 内执行 `compareClassifierAfterExit`，使比较前到达的请求由退出比较收尾、比较后到达的请求被拒绝。更新 `DESIGN.md` 7.10 说明请求与进程代数的绑定规则。增加请求体传输缓慢时进程退出并重启的测试，断言迟到请求返回 409、无孤立文件、新进程回合正常开始且管理员期间修改的 `CLASSIFIER.md` 不被恢复。
- 置信度：high

### 16. [Medium] 进程退出与回滚同时就绪时，已自行退出的进程被记成 daemon 发起停止
- 严重度：Medium
- 位置：`daemon/internal/agent/lifecycle.go:349-350,452-456,506-511`；`daemon/internal/agent/host.go:45-66`；`daemon/internal/agent/process.go:327-346,367-380`
- 问题：`monitor` 的 `select` 同时等待 `ap.p.Done()` 与 `s.rollbackCh`。两者同时就绪时可能选择回滚分支并执行 `runRollback`，其第 3 步 `h.StopAgent` 进入 `stopAgent`，后者在检查 `Exited()` 之前无条件执行 `ap.expected.Store(true)`，随后跳过停止流程并写入 `expected:true` 的退出日志，不执行 `unexpectedExit`。
- 预期行为与依据：`DESIGN.md` 5.4 要求每次意外退出写入 `LastExit` 与 `exits.jsonl`、按 `crash_window` 计数，观察期内退出建立故障，达到 `crash_limit` 建立“反复退出”故障；5.12 要求等待中的回滚在进程意外退出等离开可回滚状态的情形下取消并返回状态错误。同一状态机的 `forceRepair` 已检查 `ap.p.Exited()` 并把退出交给 `unexpectedExit`。
- 实际行为：进程已经退出且回滚请求同时到达时，`monitor` 先选择回滚分支，`stopAgent` 把 `expected` 设为 true，看到 `Exited()` 为真后直接执行退出记录，`finishExit` 记录 `expected:true`，不调用 `recordUnexpectedExit`。随后回滚照常恢复文件、设置 `RunningSnapshot` 并启动新进程；`Deliver.LastExit` 缺失，`Crashes` 不增加，观察期退出故障与 `crash_limit` 均不产生。
- 证据：`daemon/internal/agent/lifecycle.go:349-350,452-456,506-511,535-557`；`daemon/internal/agent/host.go:45-66`；`daemon/internal/agent/process.go:327-328,367-380`；`daemon/internal/agent/process.go` 的 `unexpectedExit` 调用链。
- 影响：进程自行退出被记录为由 daemon 发起，崩溃计数与故障归因丢失，观察期内的退出不会触发“观察期内退出”故障，`crash_limit` 不生效；管理员只看到回滚成功，后续诊断信息不完整。
- 最佳修复方案：在 `monitor` 的 `rollbackCh` 分支进入 `runRollback` 前检查 `ap.p.Exited()`，已经退出时向 `rb.reply` 返回状态错误，并把本次退出交给 `unexpectedExit(ap, "", dr.takeReplies())`，避免先拒绝排空中的重启请求。修改 `stopAgent`：先检查 `ap.p.Exited()`，已退出时返回明确的“进程已退出”结果且不设置 `ap.expected`；只在确认进程仍存活并发出停止信号之前设置 `ap.expected`，调用者收到已退出结果时按 `unexpectedExit` 处理。`forceRepair` 与回滚共用同一判断，检查尽量靠近实际停止点。更新 `DESIGN.md` 5.4、5.12 的并发退出与回滚规则。增加进程退出与回滚同时就绪的并发测试，断言回滚返回状态错误、`exits.jsonl` 记录 `expected:false`、`lastExit` 已交付、崩溃计数与观察期故障按规则产生。
- 置信度：high

#### 快照与配置

### 17. [Medium] 试运行 3 秒观察窗口结束时未同步 pirpc 事件派发，截止时刻事件可丢失或误判退出
- 严重度：Medium
- 位置：`daemon/internal/check/check.go:415-435,461-519`；`daemon/internal/pirpc/pirpc.go:242-248,325,345-377`
- 问题：`Trial` 通过 `pirpc.Options.OnEvent` 异步接收事件，在窗口计时器、进程退出或上下文取消后立即调用 `events.close()`，没有等待 `pirpc` 读取并已入队的事件全部派发完成；随后直接调用窗口结束后的 `p.Exited()` 判断 `exitedEarly`。
- 预期行为与依据：`DESIGN.md` 5.6 规定收到 `get_state` 响应后继续读取 stdout 3 秒，窗口结束前出现的 `extension_error` 使试运行失败，MCP 警告记入报告，窗口结束前进程没有自行退出才算通过。
- 实际行为：`events.close()` 将 `closed` 设为 true 并返回当前切片，`trialEvents.on` 在 `closed` 后直接丢弃事件；已经由 `pirpc.read` 读取并入队但尚未由派发协程调用的事件会丢失。`p.Done()` 分支关闭事件集合也会丢弃队列中事件。窗口计时器触发后才读取 `p.Exited()`，窗口结束后才退出的进程会被错误设置 `exitedEarly=true`。`pirpc.Event.At` 已记录读取时间但 `Trial` 未用于截止判断。
- 证据：`daemon/internal/check/check.go:415-435,461-462,471-506`；`daemon/internal/pirpc/pirpc.go:247-248,325,345-377`；现有测试只覆盖窗口内事件与窗口内崩溃。
- 影响：试运行在窗口截止时刻可能漏报 `extension_error` 而错误通过检查，丢失 MCP 警告；窗口结束瞬间的自行退出会随机改变试运行判定结果。
- 最佳修复方案：在 `pirpc.Client` 增加派发同步屏障：向 `qmu` 队列插入带完成通道的屏障项，由 `dispatch` 处理到屏障项时关闭完成通道，`finish` 或流结束时统一释放尚未完成的屏障。`Trial` 在关闭 `trialEvents` 前写入屏障并等待完成，再额外处理屏障之后到达的事件；窗口截止时间与事件派发按屏障顺序协调，屏障前读取且 `Event.At` 不晚于截止时间的事件计入，屏障后的越界事件不混入。为进程退出由 `proc.Process.wait` 记录退出时间，只有退出时间不晚于窗口截止时间才设置 `exitedEarly`，删除窗口结束后直接查询 `p.Exited()` 的判定。更新 `DESIGN.md` 5.6 说明按读取时间判定窗口内事件。增加截止时刻 `extension_error`、MCP 警告以及窗口结束后退出的窗口截止测试。
- 置信度：high

### 18. [Medium] [platforms.slack] 默认值缺少环境变量占位符，启用 Slack 且省略凭据字段无法展开
- 严重度：Medium
- 位置：`daemon/internal/config/config.go:322-327,486-496,640-680`
- 问题：`defaults()` 的 `rawPlatforms` 只为 Telegram、QQ、WeCom、Console 赋值，缺少 Slack 的 `BotToken` 与 `AppToken` 默认占位符；启用 Slack 且省略字段时，`expandAll` 不替换空字符串，`build` 报凭据为空，也不会读取 `SLACK_BOT_TOKEN`、`SLACK_APP_TOKEN`。
- 预期行为与依据：`DESIGN.md` 12 节与 `config/bearbot.example.toml:49-52` 规定除三个 env map 外每个配置项的示例值就是默认值，Slack 默认 `bot_token = \"${SLACK_BOT_TOKEN}\"`、`app_token = \"${SLACK_APP_TOKEN}\"`；启用 Slack 并省略字段时从环境变量展开，缺失时错误指出变量名。
- 实际行为：`raw.Platforms.Slack` 保持零值，`expandAll` 仅在 `Enabled` 为真时展开 `rawSlack` 字段，空值不展开，`build` 在 `config.go:647-649` 报 `[platforms.slack] bot_token 不能为空` 与 `app_token 不能为空`。测试模板显式写入 Slack 字段，因此测试未暴露默认值缺失。
- 证据：`daemon/internal/config/config.go:322-327,486-496,640-650,663-680`；`daemon/internal/config/config_test.go:300`；`DESIGN.md` 12 节；`config/bearbot.example.toml:49-52`；`daemon/internal/testenv/config.go:197-199`；`extensions/bearbot-im/test/daemon-env.ts:92-95`。
- 影响：管理员按默认值约定仅写 `[platforms.slack] enabled = true` 并使用环境变量提供凭据时，daemon 启动失败并报告凭据为空；环境变量缺失时错误不包含变量名。
- 最佳修复方案：在 `defaults()` 的 `rawPlatforms` 初始化中加入 `Slack: rawSlack{Enabled: false, BotToken: \"${SLACK_BOT_TOKEN}\", AppToken: \"${SLACK_APP_TOKEN}\"}`，保留 `expandAll` 仅在启用时展开及 `build` 对禁用平台清空凭据的逻辑。修改 `daemon/internal/config/config_test.go:300` 的 `slack missing app token` 用例，使其显式设置 `app_token = \"\"` 以测试空值校验；增加启用 Slack 且省略两个字段时成功从环境变量展开的测试，以及缺失变量时错误包含 `SLACK_BOT_TOKEN` 或 `SLACK_APP_TOKEN` 的测试；保持 `TestDefaults`、`TestDisabledSlackNotExpanded`、`TestSlackEnabled` 和示例配置测试通过。
- 置信度：high

#### 进程与接口

### 19. [Medium] gateway 的 60 秒启动期限未约束 hello，最坏可延长到约 90 秒
- 严重度：Medium
- 位置：`daemon/internal/gateway/gateway.go:40-41,394-424,431-467,475-488`
- 问题：`serve` 设置 `deadline := time.Now().Add(StartTimeout)`，但 `connect` 为 `hello` 单独创建 30 秒上下文，没有使用 `deadline` 的剩余时间；`dial` 成功后直接返回，`deadline` 检查只在失败分支与 `closedByPeer` 分支执行。进程在期限之后仍继续拨号和等待 `hello`。
- 预期行为与依据：`DESIGN.md` 5.5 规定从 gateway 启动开始 60 秒内未完成 `hello` 时终止进程树，进程运行期间连接断开后须在 60 秒内重新完成连接；`StartTimeout` 注释说明其覆盖从进程启动到 `hello` 得到回答的时间。
- 实际行为：gateway 在第 59 秒接受 socket 后不回应 `hello` 时，daemon 再等待完整的 30 秒，约第 89 秒才终止进程；`deadline` 已过而 `net.Dial` 成功时，`dial` 在 `gateway.go:477-480` 先返回成功，随后继续尝试 `hello`，总等待时间约 90 秒。没有其他定时器在 60 秒时终止 gateway。
- 证据：`daemon/internal/gateway/gateway.go:40-41,395,423,433,438-440,456-459,477-481,397-407`；`daemon/cmd/bearbotd/run.go:244-256`；现有 `gateway/internal/gateway/gateway_test.go` 与 `daemon/e2e/gateway_test.go` 未覆盖 `hello` 无响应。
- 影响：不响应 `hello` 或长期拒绝连接后又在期限外接受连接的 gateway 被延迟最多 30 秒终止和重启，启动超时与重连超时语义与设计不一致。
- 最佳修复方案：在 `connect` 每一轮尝试开始时计算 `remaining := time.Until(deadline)`，`remaining <= 0` 时返回超时错误；`dial` 在拨号前检查 `deadline`，拨号成功后再次检查并关闭刚建立的连接、返回超时错误；`hello` 使用 `context.WithDeadline(context.Background(), min(now.Add(RequestTimeout), deadline))`，使 `closedByPeer` 重试与最后一次 `hello` 共用 60 秒上限。更新 `gateway.go` 相关注释。测试遵守不使用替身服务器的规则：增加已过期 `deadline` 下 `connect` 立即失败的测试，验证拨号成功后也不会继续发送请求；在真实 gateway 端到端测试中发送 `SIGSTOP` 暂停进程触发 `hello` 超时，断言约在 60 秒上限内终止进程树并重启。
- 置信度：high

### 20. [Medium] logs -f 先订阅再读取文件尾部，并发写入时重复且乱序输出
- 严重度：Medium
- 位置：`daemon/internal/api/adminsock.go:375-380`；`daemon/internal/proc/logs.go:128-137,150-166,199-209,263-313`
- 问题：`adminLogs` 在 `follow && writer != nil` 时先调用 `writer.Subscribe()`，随后调用不获取 `w.mu` 的 `proc.TailFile(path, n)`。两次操作不在同一临界区，订阅与文件尾部快照对应不同时间点。
- 预期行为与依据：`DESIGN.md` 5.11 规定 `logs ... -f` 先输出调用时的最后 `-n` 行，再输出此后的新行，每行只输出一次且顺序与写入一致。
- 实际行为：`LogWriter.Write` 在 `w.mu` 内先执行 `deliver` 把完整行推入订阅队列，再写文件。`Subscribe()` 登记订阅后、`TailFile` 执行 `Stat` 前完成写入的行同时出现在尾部输出与订阅队列，产生重复；期间写入行数超过 `n` 时，尾部输出较新的行，订阅队列随后从较旧的行开始输出，形成倒序。
- 证据：`daemon/internal/api/adminsock.go:376-380`；`daemon/internal/proc/logs.go:128-137,150-166,199-209,263-313`；`daemon/internal/api/vault_test.go:247-321` 只做顺序写入；`daemon/e2e/gateway_test.go:82-118` 未覆盖并发写入。
- 影响：`bearbotd logs ... -f` 在日志活跃时输出重复行和错误顺序，影响人工诊断及按行解析日志流的脚本。
- 最佳修复方案：在 `proc.LogWriter` 增加受 `w.mu` 保护的 `SubscribeTail(n int) ([]string, *Subscription, error)`，在同一临界区内登记订阅并读取当前文件最后 `n` 行，读取使用 `w.Path()` 与 `TailFile` 相同的完整行切分规则，保留 `MaxRingLineBytes` 限制下的文件行为；读取失败时从 `w.subs` 移除刚登记的订阅并返回错误；`w.closed` 时保持返回尾部行与已关闭订阅。`adminLogs` 的 `follow && writer != nil` 分支调用该原子方法，`writer == nil` 的 recovery 分支保留 `TailFile` 与提示。文件末尾的未换行半行与下一项的订阅半行状态统一协调，防止同一半行被尾部输出后又被订阅输出残段。增加真实 `LogWriter` 上并发写入与启动 follow 的测试，断言输出序列与文件实际完整行序列一致且无重复。
- 置信度：high

### 21. [Medium] JSON 请求解码接受尾随内容并静默截断超过 16 MiB 的请求体
- 严重度：Medium
- 位置：`daemon/internal/api/api.go:79-94`；`daemon/internal/api/agentsock.go:192-200,228-239`；`daemon/internal/api/ctl.go:123-133`
- 问题：`decode` 用 `io.LimitReader(r, 16<<20)` 读取请求体，达到 16 MiB 时 `LimitReader` 返回 EOF，未比较读取长度与上限；随后只执行一次 `dec.Decode(v)`，未检查尾随内容是否为 EOF。带多余 JSON 值、垃圾内容的请求被接受，超过 16 MiB 的请求被截断后继续处理。`ctlParams` 同样缺少第二次 `Decode` 的 EOF 校验。
- 预期行为与依据：`DESIGN.md` 5.10.1、5.10.2、17.8 规定请求体严格按字段解析，空请求体按 `{}` 处理，未知字段、语法错误、尾随内容与超限请求返回 400；`gateway-ctl` 参数无效返回 `-32602`。`daemon/internal/vault/control.go:144-167` 的 `DecodeParams` 已用第二次 `Decode` 检查尾随内容。
- 实际行为：`{} {}`、`{} 垃圾` 以及 `null` 被当作合法请求接受；超过 16 MiB 但前 16 MiB 已构成完整 JSON 或全部为空白时仍进入正常处理，超过部分被静默丢弃。`ctlParams` 只执行一次 `Decode`，但当前 `gateway.go:624-629` 传入的 `jsonrpc2` 参数经过 `UnmarshalJSON` 到 map 后重建，是单个规范化 JSON 值，无法携带尾随内容，此项属于缺少防御性校验。
- 证据：`daemon/internal/api/api.go:80-94`；`daemon/internal/api/agentsock.go:79,163,179,200,234,258,272,287`；`daemon/internal/api/adminsock.go:82,98,112,127,142,156,167,182,413,437,475`；`daemon/internal/api/vault.go:108,128,156,179,208,233,252,275,346`；`daemon/internal/api/ctl.go:127-131`；`gateway/src/gateway.go:624-629` 与 `jsonrpc2.Request.UnmarshalJSON`；`daemon/internal/vault/control.go:144-167`；`DESIGN.md` 5.10.1、5.10.2、17.8。
- 影响：各 `agent.sock`、`admin.sock` 与 vault 管理接口的严格解析约定失效，含多余内容的无效请求被执行；超限请求体被截断后处理，客户端发送内容与服务端解析内容不一致。
- 最佳修复方案：在 `api` 包定义 `maxRequestBody = 16 << 20`，`decode` 使用 `io.LimitReader(r, maxRequestBody+1)` 读取并在 `len(data) > maxRequestBody` 时返回 400 参数错误。保留空白请求体按 `{}` 处理；检查去除空白后的首个字节为 `{`，拒绝 `null` 等非对象值；使用 `DisallowUnknownFields` 执行第一次 `Decode`，再调用一次 `dec.Decode(&struct{}{})`，仅当返回 `io.EOF` 时接受，否则返回 400“请求体包含多余内容”。在 `ctlParams` 中同样增加第二次 `Decode` 并要求返回 `io.EOF`，否则返回 `-32602`，同时检查首个非空白字节为 `{`。更新 `DESIGN.md` 5.10.1、5.10.2、17.8 写明 16 MiB 上限、尾随内容拒绝与非对象拒绝。增加空体、`{} {}`、尾随字符串与数字、`null`、恰好 16 MiB、16 MiB 加一字节、超长空白以及 `ctlParams` 尾随内容的测试，分别通过真实 agent、admin 与 gateway-ctl 入口验证。
- 置信度：high

### 22. [Medium] pi RPC 的 stdout 单条记录无大小上限，可耗尽 daemon 内存
- 严重度：Medium
- 位置：`daemon/internal/pirpc/pirpc.go:279-301,312-340`；`daemon/internal/agent/process.go:73-102`；`daemon/internal/agent/lifecycle.go:352-366`
- 问题：`pirpc.read` 使用 `bufio.Reader.ReadBytes('\\n')` 读取 pi 的 stdout，单条无换行记录会持续累积直到换行或 EOF，没有长度上限；`handleLine` 又把整行复制为 `Event.Raw`，后续 `agent.onEvent`、诊断日志与 Hub 转发继续放大内存占用。agent 编写的扩展向 stdout 写出超长记录或包含超大字符串的 `extension_error`。
- 预期行为与依据：`DESIGN.md` 5.3 与 15 节对同进程 stderr 的内存保留给出每行 16 KiB 上限，并限制 agent 可写内容让 root 进程耗尽内存。来自 agent 扩展的 RPC 记录应有固定大小上限，超限按无法解析的记录处理，结束 stdout 读取并由监督流程终止重启进程。
- 实际行为：`ReadBytes` 对无换行输入持续分配缓冲区，`Event.Raw` 保存整行副本；单个巨大记录即可让 root 身份的 daemon 占用大量内存，期间进程仍在运行，已有 stdout 异常终止路径不触发。
- 证据：`daemon/internal/pirpc/pirpc.go:279-301,312-340`；`daemon/internal/agent/process.go:73-102`；`daemon/internal/agent/lifecycle.go:352-366`；`daemon/internal/pirpc/pirpc.go:304-310` 的 `truncate` 只用于错误文本；`DESIGN.md` 5.3、15 节。
- 影响：一个扩展输出一条超大行即可让 daemon 内存耗尽，触发容器 OOM 并同时中断 gateway、agent 与凭据库服务；包含超大错误文本的 `extension_error` 以同样方式放大占用。
- 最佳修复方案：在 `pirpc` 定义 `const maxRecordBytes = 64 << 20`，将 `read` 改为基于 `bufio.Reader.ReadSlice('\\n')` 的分片读取循环，累计长度超过上限时立即设置 `endErr` 为“pi RPC 记录超过上限”，停止继续读取并 `enqueue(item{end:true})`，不继续排空到换行；保留 EOF 时未以换行结尾的“stdout ended inside a record”语义。同步检查最大合法事件（包含多张图片的 `message_start`、`message_end`，按 `image_max_bytes` 与允许合并的图片数量计算）不超过该上限，并在 `DESIGN.md` 5.3、15 节写明固定上限。增加真实 pi 进程与测试扩展测试：扩展输出无换行超长内容和包含超大字符串的 `extension_error`，断言 `Client.Done()` 关闭、`Err()` 返回协议错误、监督流程终止并重启进程，正常大小事件不受影响。
- 置信度：high

#### 凭据库

### 23. [Medium] 控制参数未拒绝缺失字段，缺失的条件列表被解释为通配范围
- 严重度：Medium
- 位置：`daemon/internal/vault/control.go:52-102,144-167,240-290`；`daemon/internal/vault/snapshot.go:41-79`；`daemon/cmd/bearbot-vault/main.go:341-359`
- 问题：`DecodeParams` 只设置 `DisallowUnknownFields` 并检查尾随内容，不检查必需字段是否出现。缺失字段按 Go 零值解码，缺失的 `hosts`、`pathPrefixes`、`placements` 经规范化成为空列表，`compilePlacements` 把空列表解释为全部替换位置；缺失的版本、布尔值和上游代理配置按零值接受。
- 预期行为与依据：`DESIGN.md` 17.7 要求控制参数未知字段、尾随数据与缺字段都返回 `-32602`；只有显式配置的空列表表示匹配全部主机、全部路径和全部替换位置；缺少版本、端口、凭据列表等必需字段时请求失败。
- 实际行为：缺少 `hosts`、`pathPrefixes`、`placements` 的凭据生成通配规则；省略 `snapshot.version` 得到版本 0 并通过 `NewSnapshot`；`init` 缺少 `upstreamProxy` 按空字符串直连，缺少 `interceptTcpPorts` 生成空端口集合，缺少 `ipv6Available` 按 false；`ready` 缺少 `version` 或 `ipv6Available` 按 0 与 false 通过分发校验。`control.go:259-261` 与 `main.go:371-373` 只对 `hosts` 做 nil 校验，其他列表缺少存在性检查。
- 证据：`daemon/internal/vault/control.go:72-102,144-167,240-260,259-290`；`daemon/internal/vault/snapshot.go:41-79`；`daemon/internal/vault/types.go:114-132,170-207,282-336,350-378`；`daemon/cmd/bearbot-vault/main.go:341-359`；`daemon/internal/vault/control_test.go:90-132` 与 `daemon/cmd/bearbot-vault/main_test.go:450-528` 未覆盖缺字段。
- 影响：控制消息缺少字段时被静默解释为范围最大的通配配置或空代理配置，违背严格参数校验要求；旧版本或错误序列化漏字段时不会被拒绝，管理员设置的凭据范围可能被扩大。控制 socket 仅 root 与 vault 可连接，当前生产 daemon 始终序列化全部字段，风险主要来自协议演化与错误消息。
- 最佳修复方案：为控制 RPC 参数增加必需字段存在性校验。在各参数结构体实现 `UnmarshalJSON`：先解码为 `map[string]json.RawMessage`，要求必需键存在且值不为 `null`，再用类型别名与 `DisallowUnknownFields` 严格解码到结构体字段。必需字段为：`init` 的 `caCertPem`、`caKeyPem`、`snapshot`（含 `version`、`credentials`）、`interceptTcpPorts`、`listenPort`、`ipv6Available`、`upstreamProxy`（允许空字符串）；`snapshot.update` 的 `snapshot.version`、`snapshot.credentials`；`ready` 的 `version`、`listenPort`、`ipv6Available`；`connections.close` 与 `audit.report` 的 `hosts`。每个 `Credential` 要求 `name`、`dummy`、`secret`、`hosts`、`pathPrefixes`、`placements`、`applyToHttp`、`updatedAt`，其中 `secret` 允许空字符串但不允许缺失或 `null`，并从控制结构体的 `secret` 字段移除 `omitempty` 以保持 daemon 始终发送。缺失字段统一返回 `-32602`，显式空列表保持通配语义。更新 `DESIGN.md` 17.7 列出每个方法的必需字段与可选字段。为每个方法补充缺失标量、对象字段和列表字段的 JSON-RPC 测试，断言返回 `-32602` 且不修改 vault 状态。
- 置信度：high

### 24. [Medium] 数据库结构校验漏掉额外自动索引、约束、虚拟表与影子表
- 严重度：Medium
- 位置：`daemon/internal/vault/store.go:142-169,207-261`；`daemon/internal/vault/sqlite.go:219-258`
- 问题：`sqliteMainTables` 过滤 `typ != \"table\"`，跳过 `PRAGMA table_list` 中的 `virtual` 与 `shadow` 对象；`sqliteExplicitIndexes` 用 `name NOT LIKE 'sqlite_%'` 排除自动索引；唯一性和外键检查找到第一个匹配对象即 `break`，CHECK 检查只判断探测插入是否返回任意非 nil 错误。
- 预期行为与依据：`DESIGN.md` 17.3 与 `VAULT_DESIGN.md` 5.1 要求打开时校验完整表结构、占位令牌唯一约束、级联外键、`apply_to_http` 的 CHECK 约束，并拒绝视图、触发器、非预期索引、虚拟表及其他对象。
- 实际行为：带额外 `UNIQUE` 的 `credentials` 表产生额外 `sqlite_autoindex_credentials_*`，但自动索引被排除且唯一性循环在已有 `dummy` 索引处退出，数据库通过校验，管理员写入重复凭据值时触发额外 SQLite 约束错误；额外外键、其他列的 CHECK、虚拟表、影子表也可通过。`checkColumns` 看不到额外约束。
- 证据：`daemon/internal/vault/sqlite.go:219-258`；`daemon/internal/vault/store.go:142-169,207-261`；`daemon/internal/vault/store_test.go` 未覆盖手工 SQL 变体。
- 影响：手工修改、旧版本或不完整迁移产生的数据库被 daemon 接受，后续合法管理操作在事务中失败或出现非预期约束行为，启动结构校验失去阻止语义不一致数据库的作用。
- 最佳修复方案：完整枚举并核对数据库对象。查询 `sqlite_master` 与 `PRAGMA table_list`，要求 `main` 中仅存在 `vault_meta`、`credentials`、`credential_hosts` 三个 STRICT 表，拒绝任何视图、触发器、虚拟表、影子表与额外索引。将三张表的 `sqlite_master.sql` 做空白规范化后分别与 `createVaultMetaSQL`、`createCredentialsSQL`、`createCredentialHostsSQL` 比较；同时用 `PRAGMA index_list`/`index_info` 校验索引数量与属性，用 `PRAGMA foreign_key_list` 校验唯一一条指向 `credentials(name)` 的级联外键，并用可回滚的探测事务验证 `apply_to_http = 2` 被 CHECK 拒绝且 `apply_to_http = 1` 被接受，确认错误来自目标约束。更新 `DESIGN.md` 17.3 与 `VAULT_DESIGN.md` 5.1 的校验清单。增加使用直接 SQL 构造额外 UNIQUE、额外外键、额外 CHECK、视图、触发器、虚拟表和影子表的测试，断言 `OpenStore` 全部拒绝。
- 置信度：high

### 25. [Medium] ClearHosts 未进入 Manager 互斥区，管理回调与 Close 可并发运行
- 严重度：Medium
- 位置：`daemon/internal/vault/manager.go:14-19,157-187,271-311`
- 问题：`ClearHosts` 不获取 `m.mu`，直接调用 `m.opts.Audit.ClearHosts()` 并在独立协程中调用 `OnClearHosts`；`mutate` 与 `Close` 使用 `m.mu`。并发请求 `hosts clear` 与凭据修改时，两者的回调同时运行，`ClearHosts` 也与 `Close` 并发。
- 预期行为与依据：`ManagerOptions` 注释与 `DESIGN.md` 17.3 规定 `Add`、`Update`、`Rotate`、`Remove`、`ClearHosts` 由 `Manager` 串行执行，回调在管理器串行化期间运行，`Close` 关闭存储与审计前不再启动新的管理回调。
- 实际行为：`ClearHosts` 与 `mutate` 的 `OnRemove`、`Sync` 回调、另一个 `ClearHosts` 以及 `Close` 可同时执行；通知 vault 的 `hosts.clear`、`connections.close` 与 `snapshot.update` 可交错启动，关闭期间仍可能启动 `OnClearHosts`。超时返回的 `mutate` 或 `ClearHosts` 协程在释放 `m.mu` 后仍可继续持有回调。
- 证据：`daemon/internal/vault/manager.go:14-19,273-298,303-311`；`manager.go:157-187` 只有 `mutate` 加锁；`manager_test.go` 的 `TestManagerHostsAndClearHosts` 只覆盖顺序调用。
- 影响：依赖回调串行约定的调用方出现控制消息乱序或状态竞争；`Close` 关闭审计存储与数据库期间仍可能启动通知 vault 的回调，进程关闭流程不完整。
- 最佳修复方案：在 `ClearHosts` 入口获取 `m.mu` 并延迟释放，使审计清空、状态更新与 `OnClearHosts` 启动同 `mutate`、`Close` 及其他 `ClearHosts` 串行。为异步回调增加独立串行闸门 `callbackGate chan struct{}`（容量 1）：每个 `OnRemove`、`OnClearHosts`、`Sync` 回调协程先取得闸门，回调退出时释放；`Close` 在关闭存储与审计前取得闸门再释放，等待所有已启动回调完成。回调超时返回不释放该闸门，下一次回调等待前一回调实际退出，避免残留协程重叠。同步更新 `ManagerOptions` 注释与 `DESIGN.md` 17.3 的回调串行与关闭顺序说明。增加阻塞回调与并发 `Add`、`ClearHosts`、`Close` 的测试，断言后续操作等待前一回调结束，关闭后没有新回调启动。
- 置信度：high

### 26. [Medium] 快照同步失败后 lastSnap 仍推进，删除凭据按错误主机列表关闭空闲连接
- 严重度：Medium
- 位置：`daemon/internal/vault/manager.go:171-176`；`daemon/internal/vault/runtime.go:1121-1138,1144-1190`；`daemon/internal/vault/proto/upstream.go:151-188`
- 问题：`Runtime.syncSnapshot` 在调用 `r.pushSnapshot(ctx, snap)` 之前执行 `r.setLastSnapshot(snap)`；推送失败或超时后 `lastSnap` 已指向 daemon 提交的新快照，未必等于 vault 实际持有的上一快照。删除凭据时从 `lastSnap` 查询主机列表并发送 `connections.close`，关闭的主机可能错误。
- 预期行为与依据：`DESIGN.md` 17.3 与 `VAULT_DESIGN.md` 5.3、8.3 规定删除凭据提升版本并在事务提交后通知 vault 关闭与该凭据关联的空闲上游连接；主机后缀无法从 vault 实际持有的上一快照确定时发送空列表关闭全部空闲连接。
- 实际行为：凭据原主机为 A，更新为 B 后同步失败或超时，`lastSnap` 已为 B，vault 仍持有 A 时的旧快照；随后删除该凭据，`handleRemove` 从 `lastSnap` 得到 B 并发送 `connections.close {hosts:[B]}`，vault 只关闭 SNI 匹配 B 的连接，主机 A 上的空闲连接继续保留。原为通配主机后改为 B、vault 重启期间并发修改失败再删除也会出现同样结果。
- 证据：`daemon/internal/vault/runtime.go:1121-1138,1144-1155,1158-1170`；`daemon/internal/vault/manager.go:172-174`；`daemon/internal/vault/proto/upstream.go:151-188`；现有 runtime 测试没有覆盖同步失败后立即删除。
- 影响：已删除凭据关联的旧上游空闲连接保留在连接池中并继续被复用，上游按连接保存的认证或会话状态可能继续沿用被删除凭据建立的连接，违反删除凭据关闭关联连接规则。
- 最佳修复方案：在 `Runtime` 中分别记录最近一次提交的待同步快照与 vault 已确认持有的快照，`sendSnapshot` 仅在确认版本匹配后更新 `confirmedSnap`，`waitAndInitChild` 的 `init` 确认后记录初始已确认快照，`pushCurrentSnapshot` 成功后同步更新。`handleRemove` 仅当 `confirmedSnap` 版本等于本次删除前的版本 `version-1`、包含该凭据且主机列表非空时使用其中的 `Hosts`；版本不一致、快照或凭据不存在、主机列表为空时传入空列表，让 vault 执行 `closeAll`。同步更新 `DESIGN.md` 17.3 与 `VAULT_DESIGN.md` 5.3、8.3 对确认快照与删除连接关闭的说明。增加“更新同步失败后立即删除”和“更新超时后立即删除”的测试，检查发送给 vault 的 `hosts` 与实际旧快照一致或为空列表。
- 置信度：high

### 27. [Medium] deflate 响应清洗未排空解码源，响应 trailer 丢失
- 严重度：Medium
- 位置：`daemon/internal/vault/proto/response.go:331,445-478,536-578`；`daemon/internal/vault/proto/compress.go:70-87`；`daemon/internal/vault/proto/h2.go:202-216`
- 问题：`streamCleanedBody` 对 `deflate` 的解码器读到压缩流 EOF 后直接刷新清洗器、关闭编码器并关闭解码器，没有继续读取底层 `src` 到 HTTP 消息结束。chunked 结束块与 trailer 可能仍在 `src` 中，`resp.Trailer` 尚未填充，随后 H1 与 H2 的 `cleanTrailers` 读到空 map。
- 预期行为与依据：`VAULT_DESIGN.md` 6.3、6.4 要求支持 chunked 与 trailer，并清洗转发响应 trailer；响应正文解码完成后须读取到 HTTP 消息结束，让 `resp.Trailer` 获得实际值并在写出前清洗。
- 实际行为：解压循环读取 `decoded` 至 EOF，随后在 `response.go:563-578` 直接刷新与关闭，不读取 `src`。当压缩流在最后一次 `src.Read` 返回的数据中结束、最终块终止行和 trailer 尚未消费时，`handleH1Request` 在 `response.go:331` 与 H2 在 `h2.go:207-216` 看到的 `resp.Trailer` 为空或只有初始 nil 值；`resp.Body.Close()` 后续自动排空发生在转发 trailer 之后。
- 证据：`daemon/internal/vault/proto/response.go:452-470,536-578,331`；`daemon/internal/vault/proto/compress.go:70-87`；`daemon/internal/vault/proto/request.go:647-662` 的请求侧排空逻辑；`daemon/internal/vault/proto/h2.go:202-216`；Go `compress/zlib` 与 `net/http/internal/chunked` 的延迟 trailer 解析行为。
- 影响：使用 `Content-Encoding: deflate` 且带 chunked trailer 的响应在请求发生凭据替换时丢失 trailer 字段，依赖 trailer 的校验、签名或会话状态信息丢失；未完成消息读取还会增加连接关闭概率。
- 最佳修复方案：在 `streamCleanedBody` 的 `decoded` 读取得到 EOF 后、执行最终 `cleaner.Flush` 与 `encoder.Close` 之前，对非 identity 编码排空 `src`：使用 `io.Copy(io.Discard, io.LimitReader(src, 64<<10))`，读取错误或仍有余量时返回错误，并在调用层取消本次上游请求上下文以阻止复用状态未知的连接；排空完成后再刷新、关闭编码器并关闭解码器，使后续 `cleanTrailers` 读取已填充的 `resp.Trailer`。更新 `VAULT_DESIGN.md` 6.3、6.4 写明 deflate 解码结束须排空源消息。增加 H1 与 H2 的 zlib 和原始 deflate 测试：上游先发送压缩正文并 Flush，再发送最终块与带占位令牌的 trailer，断言客户端收到经过替换的 trailer 且正文完整。
- 置信度：high

### 28. [Medium] 请求正文不扫描时 trailer 完全不执行占位令牌替换
- 严重度：Medium
- 位置：`daemon/internal/vault/proto/request.go:486-512,682-704`；`daemon/internal/vault/snapshot.go:381-393,472-499`
- 问题：`buildUpstreamRequest` 在 `scanBody` 为假时直接把 `in.trailer` 赋给 `outReq.Trailer`，没有执行 `headerPairs` 与 `matcher.ReplaceBytes`。只有在 `prepareStreamingBody` 扫描正文分支中才替换 trailer；`hasBody` 为假时还直接丢弃 `in.trailer`。
- 预期行为与依据：`VAULT_DESIGN.md` 5.1 规定 `header:<名称>` 与 `header:*` 在请求头位置替换；6.3 规定支持 chunked 与 trailer。请求 trailer 与同一请求的普通请求头一样按 header 位置规则替换，并完整转发给上游。
- 实际行为：凭据只允许 `header:X-Token`，或 `Content-Type` 为 `application/octet-stream` 或缺失导致 `pairs` 为空时，`scanBody` 为假，原始 `in.trailer` 被透传，上游收到占位令牌；HTTP/2 请求声明零长度正文并携带 trailer 时 `hasBody` 为假，trailer 被丢弃。
- 证据：`daemon/internal/vault/proto/request.go:486-512,682-704`；`daemon/internal/vault/snapshot.go:328-330,381-393,472-499`；`daemon/internal/vault/proto/stream_test.go:227-293` 只覆盖 `text/plain` 与默认 placements。
- 影响：使用 chunked trailer 传递认证字段的请求在上游收到占位令牌导致认证失败；同一请求的 trailer 替换取决于正文媒体类型和 placements；零长度正文带 trailer 的 HTTP/2 请求丢失 trailer。
- 最佳修复方案：让 trailer 改写与正文扫描完全解耦。在 `buildUpstreamRequest` 中为请求正文统一包装 `trailerRewritingReader`：正常透传读取，当底层正文返回 `io.EOF` 时，Go 的 chunked 读取逻辑已把 trailer 值填入 `in.trailer`，遍历每个键按 `headerPairs(candidates, strings.ToLower(k))` 和 `matcher.ReplaceBytes` 替换值并写回 `outReq.Trailer`，然后返回 `io.EOF`；替换失败时从 `Read` 返回错误使 Transport 中止请求。`scanBody` 为假与为真路径都使用同一包装器，`prepareStreamingBody` 结尾删除重复的 trailer 替换逻辑。`hasBody` 为假但 `len(in.trailer)>0` 时，先读取 `in.body` 到 EOF 取得 trailer，完成同样替换，再设置非 nil 正文读取器并令 `ContentLength = -1`，让 HTTP/1.1 与 HTTP/2 Transport 写出 trailer。把相关 trailer 候选凭据加入第 1 条的潜在替换集合，保证提前响应时也清洗其回显。同步更新 `VAULT_DESIGN.md` 5.1、6.3 的 trailer 规则。增加 `Content-Type` 缺失、`application/octet-stream`、只配置 `header:*` 或 `header:<名称>` 时的 chunked trailer 测试，以及 HTTP/2 零长度正文带 trailer 的测试。
- 置信度：high

### 29. [Medium] 原始路径含反斜杠时被允许执行替换，可绕过 path_prefixes 限制
- 严重度：Medium
- 位置：`daemon/internal/vault/proto/request.go:38-58,328-335`；`daemon/internal/vault/types.go:218-245`
- 问题：`unsafeRawPath` 只检查 NUL、`%2e`、`%2f`、`%5c`、`%00` 与按 `/` 切分的 `.`、`..` 段，没有检查原始反斜杠。`pathAllowed` 用 `path.Clean` 和 `/` 分隔前缀判断，`/api/..\admin` 等路径通过前缀匹配并可完成凭据替换。
- 预期行为与依据：`VAULT_DESIGN.md` 6.5 要求拒绝包含 `.`、`..` 路径段、百分号编码的 `%2e`、`%2f`、`%5c` 或 NUL 的歧义路径执行替换；6.1 要求只有路径匹配 `path_prefixes` 才使用凭据。
- 实际行为：发送 `/api/..\admin` 时 `unsafeRawPath` 返回 false，`decodedPath` 保留反斜杠，路径前缀 `/api` 判断为匹配，请求头、查询、正文或路径中的凭据完成替换。Go `url.URL.EscapedPath` 识别 `RawPath` 含非法字符后按 `u.Path` 重新编码，上游实际收到 `/api/..%5Cadmin`；上游解码 `%5C` 并把反斜杠当作分隔符处理时到达 `/admin`，代理已为该路径使用凭据。
- 证据：`daemon/internal/vault/proto/request.go:38-58,328-335,440-463`；`daemon/internal/vault/types.go:218-245`；`daemon/internal/vault/proto/security_test.go:117-169` 只覆盖 `%5C` 编码形式；`VAULT_DESIGN.md` 6.1、6.5。
- 影响：配置了 `path_prefixes` 的凭据被发送到路径前缀之外的路径，只要上游把解码后的反斜杠当作路径分隔符并规范化 `..`，即可突破管理员的路径限制。
- 最佳修复方案：在 `unsafeRawPath` 的逐字节扫描中加入 `rawPath[i] == '\\\\'` 判断，发现原始反斜杠返回 true，使该请求禁用全部凭据替换。同步在 `VAULT_DESIGN.md` 6.5 的安全路径清单中明确列出原始反斜杠。增加 `/api/..\admin`、`/api/x\..\admin` 与 absolute-form 目标测试，断言代理按 Go URL 编码结果发送路径时请求中不出现真实凭据、占位令牌保持不变。
- 置信度：high

### 30. [Medium] Accept-Encoding 的零质量判断遗漏 q=0.00 等形式
- 严重度：Medium
- 位置：`daemon/internal/vault/proto/request.go:177-210`
- 问题：`convergeAcceptEncoding` 只把 `q=0`、`q=0.0`、`q=0.` 三个字面值当作零质量，HTTP qvalue 允许任意尾随零的 `q=0.00`、`q=0.000` 以及带其他参数的 `gzip;foo=bar;q=0` 未识别，仍被加入 `kept` 并转发上游。
- 预期行为与依据：`VAULT_DESIGN.md` 6.4 要求把 `Accept-Encoding` 收敛为客户端声明且 vault 能解码的子集，qvalue 为零表示客户端拒绝该编码，应从转发集合删除。
- 实际行为：`Accept-Encoding: gzip;q=0.00, deflate;q=0.000, identity;q=0.00` 三项全部进入 `kept` 并发送上游，上游返回 gzip 或 deflate 时代理完成清洗与重编码并把客户端明确拒绝的压缩编码返回。
- 证据：`daemon/internal/vault/proto/request.go:183-209`；`daemon/internal/vault/proto/extra_test.go:18-64` 只测试 `gzip;q=1.0`、`br;q=2` 等；`VAULT_DESIGN.md` 6.4。
- 影响：客户端通过合法 qvalue 拒绝压缩编码时仍收到 gzip 或 deflate 响应，导致解析失败或行为异常。
- 最佳修复方案：对逗号分隔的每个编码项使用 `mime.ParseMediaType` 解析媒体类型与参数，读取 `q` 参数，缺省按 1 处理，用 `strconv.ParseFloat` 解析并可处理任意尾随零；解析结果 `q <= 0` 的项丢弃，解析失败或参数不合法的项按不支持丢弃。对保留的 `gzip`、`deflate`、`identity` 保留原始项格式与顺序，无保留项时输出 `identity`。在 `VAULT_DESIGN.md` 6.4 写明 qvalue 解析规则。增加 `q=0.00`、`q=0.000`、`q=0.5`、`q=1.000`、带其他参数与混合大小写编码的测试。
- 置信度：high

### 31. [Medium] 明文 HTTP 上游连接不参与按主机后缀关闭空闲连接
- 严重度：Medium
- 位置：`daemon/internal/vault/proto/request.go:545-551`；`daemon/internal/vault/proto/upstream.go:22-27,151-189`；`daemon/internal/vault/proto/handlers.go:126`；`daemon/internal/vault/runtime.go:1144-1190`
- 问题：上游连接池键用 `sni` 表示主机，明文 HTTP 请求的 `connParams{scheme: SchemeHTTP}` 不带 SNI，`incomingRequest.sni` 为空，所有明文 HTTP 池项使用 `sni == \"\"`。`upstreamPools.closeHosts` 只比较 `hostMatchesSuffix(key.sni, h)`，空字符串不匹配任何非空主机后缀，删除带主机限制且 `apply_to_http=true` 的凭据时不会关闭对应明文 HTTP 空闲连接。
- 预期行为与依据：`VAULT_DESIGN.md` 8.3 与 `DESIGN.md` 17.3、17.5 要求删除凭据后关闭关联到该凭据的空闲上游连接，有主机后缀时按后缀关闭；`apply_to_http` 凭据在明文 HTTP 流量中同样受主机后缀约束。
- 实际行为：明文 HTTP 请求建立 `{addr, port, sni: \"\", forceH1: true}` 池项；删除 `hosts=[\"example.test\"]`、`apply_to_http=true` 的凭据时传入 `hosts:[\"example.test\"]`，`closeHosts` 对每项执行 `hostMatchesSuffix(\"\", \"example.test\")` 返回 false，池项与空闲连接继续保留并复用，直到空闲超时或淘汰。
- 证据：`daemon/internal/vault/proto/request.go:545-551`；`daemon/internal/vault/proto/handlers.go:121-127`；`daemon/internal/vault/proto/response.go:174-177`；`daemon/internal/vault/proto/upstream.go:22-28,142-149,151-189,200-208`；`daemon/internal/vault/runtime.go:1139-1190`；`daemon/cmd/bearbot-vault/main.go:373-399`；`daemon/internal/vault/proto/pool_test.go:66-115` 只覆盖 HTTPS SNI。
- 影响：删除或收窄明文 HTTP 凭据后，对应主机的空闲长连接继续存在并被后续请求复用，上游按连接保存的认证或会话状态可能沿用已删除凭据建立的连接。
- 最佳修复方案：在 `upstreamKey` 增加 `host string` 字段，在 `buildUpstreamRequest` 统一写入 `host: in.normHost`（HTTPS 下已有校验保证与 SNI 一致，明文 HTTP 为规范化 Host），`newTransport` 继续用 `key.sni` 配置 TLS。`upstreamPools.get` 使用该键隔离连接，`closeHosts` 同时判断 `hostMatchesSuffix(key.sni, h) || hostMatchesSuffix(key.host, h)`，任一匹配即删除池项并调用 `CloseIdleConnections`。同步更新 `upstream.go` 注释、`VAULT_DESIGN.md` 7.2、8.3、10 节与 `DESIGN.md` 17.5 中连接池键和关闭规则说明。增加明文 HTTP 上游连接计数测试：为两个主机分别建立空闲连接，调用 `CloseIdleConnectionsForHosts([]string{\"a.example.test\"})` 后，`a` 的下一请求建立新连接，`b` 的连接继续复用。
- 置信度：high

### 32. [Medium] update-ca-certificates --fresh 失败后，后续启动因信任文件已删除而跳过恢复
- 严重度：Medium
- 位置：`daemon/internal/vault/runtime.go:201-228,525-539,1287-1297,1360-1373,1395-1414`；`daemon/cmd/bearbotd/run.go:66-72`
- 问题：`CleanupDisabled` 与 `stopInternal` 只在 `removeTrustFiles` 本次实际删除文件返回 `removed == true` 时执行 `update-ca-certificates --fresh`。若首次删除文件后命令失败、超时或进程崩溃，文件已不存在，下一次禁用模式启动调用 `CleanupDisabled` 得到 `removed=false` 并跳过重建证书包，系统信任库继续保留旧 `bearbot-vault` 根证书。
- 预期行为与依据：`DESIGN.md` 5.2 的清理步骤及 17 节、`VAULT_DESIGN.md` 8 节要求删除信任文件并运行 `update-ca-certificates --fresh` 恢复系统证书包；清理失败后后续启动或关闭必须继续重试，直到系统证书包重建成功。
- 实际行为：`removeTrustFiles` 删除 `/usr/local/share/ca-certificates/bearbot-vault.crt` 与 `/run/bearbot/vault-ca/ca-bundle.pem`，文件不存在时返回 `removed=false` 且不报错；`CleanupDisabled` 与 `stopInternal` 仅在 `removed` 为真时运行命令。一次命令失败后，后续禁用启动与关闭路径不再执行 `--fresh`，`/etc/ssl/certs/ca-certificates.crt` 保留旧条目。
- 证据：`daemon/internal/vault/runtime.go:208-215,529-538,1360-1373,1400-1413`；`daemon/cmd/bearbotd/run.go:66-72`；`daemon/internal/layout/paths.go:161`；`daemon/internal/vault/runtime_test.go:24-97` 只验证 rootless 跳过清理；`DESIGN.md` 5.2、17 节；`VAULT_DESIGN.md` 8 节。
- 影响：一次 `update-ca-certificates` 失败或进程中断后，容器系统证书包长期保留旧根证书，禁用模式启动也无法清除，清理结果与设计状态不一致；旧根 CA 私钥只存在于已退出进程的内存中，直接安全影响有限，问题集中在持久信任状态未恢复。
- 最佳修复方案：把“系统证书包等待重建”状态与本次是否删除文件分开记录。在 root 且非 rootless 的清理路径中，删除信任文件之前先原子写入标记文件 `/usr/local/share/ca-certificates/.bearbot-vault-rebuild-needed`（权限 0600），再删除两个信任文件并执行 `update-ca-certificates --fresh`；命令成功后删除标记，失败时保留标记并返回错误。`CleanupDisabled` 在检测到标记时即使两个信任文件都不存在也执行 `update-ca-certificates --fresh`；`stopInternal` 在 `trustWritten` 为真或标记存在时执行同一恢复流程，失败保留标记并返回错误；后续启动持续重试直到成功。rootless 模式保持跳过。同步修订 `DESIGN.md` 5.2、17 节与 `VAULT_DESIGN.md` 8 节，写明失败重试与标记文件。增加真实清理命令失败测试：在具备 root 与 `CAP_NET_ADMIN` 的测试环境构造不含 `update-ca-certificates` 的 PATH 触发首次失败，恢复 PATH 后以禁用模式再次启动，断言系统证书包重建成功且标记被删除。
- 置信度：high

### 33. [Medium] vault hosts clear 与审计上报不原子，清空前到达的旧主机名会重新写入数据库
- 严重度：Medium
- 位置：`daemon/internal/vault/manager.go:273-298`；`daemon/internal/vault/audit.go:305-325,632-677,707-766`；`daemon/internal/vault/reporter.go:181-212,260-288`；`daemon/internal/vault/control.go:254-284`；`daemon/internal/vault/runtime.go:803-807,1193-1208`；`daemon/cmd/bearbot-vault/main.go:94-95,361-370`
- 问题：`Manager.ClearHosts` 先执行 `AuditLog.ClearHosts` 删除数据库并截断 WAL，再通过 `OnClearHosts` 通知 vault 清空上报状态；vault 的 `AuditReporter.Clear` 只清空本地 LRU、队列、递增代次并取消进行中的 context，已经写出的 `audit.report` 仍会被 daemon 的 `AsyncHandler` 处理协程调用 `AuditLog.Report` 写入数据库。vault 不在线时数据库已清空但命令返回失败；`AuditStore.ClearHosts` 在删除事务提交后执行截断，截断失败直接返回错误且不通知 vault。
- 预期行为与依据：`VAULT_DESIGN.md` 6.6 与 `DESIGN.md` 17.6、17.8 要求 `vault hosts clear` 在一个原子流程中清空审计数据库、截断 WAL，并让 vault 清空 LRU、待上报队列与进行中上报，清空后旧主机名不得重新出现；之后观察到的主机名按首次观察重新上报。
- 实际行为：清空前已经发送或即将写出的旧批次在清空后到达 daemon，`accepting` 已为 true，被写入数据库；`reporter.Clear` 的清空代次没有随 `audit.report` 发送或校验。vault 未连接时 `Runtime.clearHosts` 返回错误，命令在数据库已清空的情况下报告失败。`AuditStore.ClearHosts` 提交成功而 `checkpointTruncate` 失败时，记录已删除但 `Manager.ClearHosts` 返回错误，未通知 vault，vault 保留旧状态。
- 证据：`daemon/internal/vault/manager.go:277-296`；`daemon/internal/vault/audit.go:305-325,632-677,707-766`；`daemon/internal/vault/reporter.go:199-212,266-288`；`daemon/internal/vault/control.go:254-287`；`daemon/internal/vault/runtime.go:803-807,1193-1208`；`daemon/cmd/bearbot-vault/main.go:94-95,361-370`；`jsonrpc2@v0.2.5` 的 `conn.go:264-353` 与 `AsyncHandler`；`VAULT_DESIGN.md` 6.6；`DESIGN.md` 17.6、17.8。
- 影响：`vault hosts clear` 成功后 `vault hosts` 仍可能显示清空前的旧主机名，误导管理员判断已观察主机与收紧匹配条件；vault 离线时命令每次返回失败但数据库已空；截断失败时数据库已清空而 vault 继续按旧队列延迟上报。
- 最佳修复方案：为审计协议增加单调递增的 `auditGeneration`，在 `init`、`hosts.clear` 与 `audit.report` 中携带。调整清空顺序：`Manager.ClearHosts` 在 `m.mu` 内进入清空状态、递增本地代次并暂停接受旧批次；`AuditReporter.Clear` 取消进行中的上报后等待其 `Report` 调用返回再回复 `hosts.clear` 确认；daemon 的 `controlEndpoint` 同步处理 `audit.report`，对代次低于当前值的批次返回成功并丢弃，防止已经写入控制连接的旧请求在清空后落库。vault 确认清空后再由 `AuditStore.ClearHosts` 执行删除事务与 WAL 截断，最后恢复接受新代次上报；确认响应失败或超时时保持数据库不变并返回错误。vault 未连接或尚未就绪时，记录警告后直接清空数据库并返回成功，因为新启动的 vault 会创建新的 `AuditReporter`。`AuditStore.ClearHosts` 区分事务提交失败与提交后的截断失败：提交失败保持原记录并返回错误，截断失败视为记录已清空并在日志中保留截断错误，不阻止通知与恢复。同步修订 `DESIGN.md` 17.6、17.8 与 `VAULT_DESIGN.md` 6.6。增加并发 `audit.report` 与 `vault hosts clear`、vault 离线清空、截断失败以及清空后重新观察主机名的测试。
- 置信度：high

### 34. [Medium] 未找到换行的请求行前缀被当作完整 HTTP/1.1 请求分发
- 严重度：Medium
- 位置：`daemon/internal/vault/proto/handlers.go:115-137`；`daemon/internal/vault/proto/api.go:407-470`；`daemon/internal/vault/proto/http1.go:304-324`
- 问题：`splitFirstLine` 对没有 `\n` 的前缀返回 `(line, false)`，但 `httpHandler.Detect` 与 `httpHandler.Serve` 都丢弃第二个返回值，`parseRequestLine` 把无换行前缀当作完整请求行，连接进入 `serveH1`，原始字节转发未执行。
- 预期行为与依据：`VAULT_DESIGN.md` 6.1 的协议探测规则与 `DESIGN.md` 10 节规定首字节为大写字母时读取第一行并按请求行格式解析，读取超时或解析失败按原始字节转发，已读字节先写回上游。
- 实际行为：客户端发送 `GET / HTTP/1.1`（没有 `\n` 或仅末尾 `\r`）后停顿超过探测超时，探测循环以 `foundLine=false` 保留 `prefix`；`Detect` 与 `Serve` 忽略 `false`，`parseRequestLine` 返回成功并进入 `serveH1`。`serveH1` 等待 120 秒空闲超时后返回 400，上游收不到该前缀，客户端长时间挂起。
- 证据：`daemon/internal/vault/proto/handlers.go:115-172`；`daemon/internal/vault/proto/api.go:32-34,407-470`；`daemon/internal/vault/proto/http1.go:304-324`；`daemon/internal/vault/proto/tls_raw_test.go:216-260` 未覆盖未结束的 HTTP 请求行；`VAULT_DESIGN.md` 6.1；`DESIGN.md` 10 节。
- 影响：探测超时或客户端半关闭写端时，只发送合法请求行前缀的连接被代理接管，最长等待 120 秒后收到 400，上游收不到原始字节；以该前缀开头的非 HTTP 协议连接被错误处理，分多次写入且间隔超过探测超时的慢 HTTP 客户端也无法正常使用。
- 最佳修复方案：在 `httpHandler.Detect` 中检查 `splitFirstLine` 的第二个返回值，`hasNewline` 为 false 时返回 false；在 `httpHandler.Serve` 中同样检查，未找到换行时返回 `ErrNotHandled`，使 `Dispatcher.Serve` 在全部处理器不接受后调用 `rawForward`，先写回 `prefix` 再双向转发。同步更新 `VAULT_DESIGN.md` 6.1 的协议探测说明。增加真实 TCP 测试：设置较小 `Options.ProbeTimeout`（120 毫秒）与回显上游，客户端写入不带 `\r\n` 的 `GET / HTTP/1.1` 和末尾带 `\r` 的变体，超过探测超时后断言客户端与上游收到完整前缀、没有 400 响应，随后继续发送的数据按原始字节双向转发。
- 置信度：high

### 35. [Medium] deflate 格式只凭前两字节判定且失败后不回退，原始 deflate 可确定性失败
- 严重度：Medium
- 位置：`daemon/internal/vault/proto/compress.go:59-87`；`daemon/internal/vault/proto/request.go:592-601`；`daemon/internal/vault/proto/response.go:461-468`
- 问题：`isZlibHeader` 只检查前两字节的 CMF/FLG 关系，命中后固定按 zlib 解码，未命中固定按原始 flate 解码；解码失败时不回退，重编码格式也沿用误判结果。
- 预期行为与依据：`VAULT_DESIGN.md` 6.3、6.4 与 `DESIGN.md` 17.4 要求 `Content-Encoding: deflate` 的 zlib 与原始 deflate 数据都能流式解码、替换，并按实际格式重新编码。
- 实际行为：合法的原始 deflate stored block 可通过填充位构成首个字节，例如首两字节 `0x08 0x1d` 既满足 `isZlibHeader` 又构成合法原始 flate 前缀；代理固定使用 `zlib.NewReader` 后解码或校验失败，请求返回 502/中止，响应流中断。巧合命中率受 CMF 低四位与 CINFO 条件约束，低于单独的 1/31，但可确定性构造。
- 证据：`daemon/internal/vault/proto/compress.go:59-87`；`daemon/internal/vault/proto/request.go:592-601`；`daemon/internal/vault/proto/response.go:461-468`；`daemon/internal/vault/proto/stream_test.go:62-140` 与 `security_test.go:402-440` 只使用标准库生成的默认格式。
- 影响：特定首两字节的合法原始 deflate 请求或响应无法通过代理，表现为 502 或连接中断；agent 可构造请求触发自身失败，上游可构造响应中断连接。
- 最佳修复方案：实现延迟确定格式的 deflate 解码器，在尚未输出任何解压字节前缓存有限长度输入前缀；先用 zlib 解码器尝试，读取阶段报错时用已缓存前缀重建原始 flate 解码器并继续流式输出，同时把实际格式返回给调用方；超过前缀上限或已输出字节后报错按解码错误失败。`prepareStreamingBody` 与 `streamCleanedBody` 在取得首个解码输出后再按实际格式创建编码器，保证重新压缩格式与原始格式一致。同步在 `VAULT_DESIGN.md` 6.3 写明 deflate 格式探测、前缀上限与回退规则。增加以 `0x08 0x1d` 开头的合法原始 deflate 请求体和响应体测试，覆盖凭据替换、响应清洗与重新编码后客户端可正常解压。
- 置信度：high

#### gateway

### 36. [Medium] Slack 连接建立后的 Web API 失败不写入平台状态
- 严重度：Medium
- 位置：`gateway/src/platforms.ts:291-390,470-485`；`gateway/src/platform-status.ts:70-73`；`node_modules/@chat-adapter/slack/dist/index.js:6056-6057,6121-6122,6556-6557,8023-8037`
- 问题：`GatewaySlackAdapter` 没有重写 `SlackAdapter.handleSlackError`，基类只转换限流错误并抛出，其他错误直接抛出；连接成功后的发送、编辑、删除、表情、历史与频道查询等经 `handleSlackError` 的 Web API 失败不会更新 `StatusRecorder`。
- 预期行为与依据：`DESIGN.md` 6.1 规定 Slack 首次连接由 `ConnectLoop` 记录，之后的 Web API 错误由适配器记入平台状态；`DESIGN.md` 5.10.3 规定 `platforms.status` 显示 `lastError` 与 `lastErrorAt`。
- 实际行为：`GatewaySlackAdapter` 只在首次连接失败与 `refreshChannelName` 查询失败时调用 `status.failed` 或 `status.recordError`；发送、编辑、删除、表情与历史查询失败经父类 `handleSlackError` 抛出，状态保持 `connected`，`lastError` 与 `lastErrorAt` 不更新。`lookupUser`/`lookupChannel` 内部吞掉错误返回 null 或原频道 id，不经过 `handleSlackError`。
- 证据：`gateway/src/platforms.ts:291-390,471-483`；`gateway/src/platform-status.ts:70-73`；`node_modules/@chat-adapter/slack/dist/index.js:2951-2962,3285-3371,6056-6057,6121-6122,6556-6557,8023-8037`；`gateway/test/platforms.test.ts:81-99` 只断言首次连接失败。
- 影响：Slack 令牌撤销、缺少权限、限流或发送失败时，`/bb status`、`bearbotd status` 与 `platforms.status` 中 Slack 仍显示已连接且没有最近错误，管理员无法从状态观察到故障。
- 最佳修复方案：在 `GatewaySlackAdapter` 重写 `protected override handleSlackError(error: unknown): never { this.status.recordError(error); return super.handleSlackError(error); }`，在调用父类转换或抛出前记录错误，同时保留 `refreshChannelName` 自身的错误记录。保持 Slack 错误类型不变；如需把认证或权限错误同时转为 `failed`，按 Slack 错误码判定后调用 `status.failed`。在 `gateway/test/platforms.test.ts` 构造真实 `GatewaySlackAdapter`，把 `StatusRecorder` 置为 `connected`，通过生产入口触发 Web API 发送失败（`SLACK_API_URL` 指向拒绝连接的本地地址），断言 `lastError` 与 `lastErrorAt` 更新；不引入替身 Slack 服务。
- 置信度：high

### 37. [Medium] Slack 频道名称缓存按会话串保存，未按频道键缓存
- 严重度：Medium
- 位置：`gateway/src/platforms.ts:294,322-352`；`gateway/src/ingest.ts:283-291,354,440,484,503,540`；`gateway/src/commands.ts:342-355`
- 问题：`cachedChannelName` 与 `refreshChannelName` 直接以传入的会话串 id 作为 `channelNames` 键；`refreshChannelName` 虽用 `decodeThreadId` 取出 `channel` 查询 `conversations.info`，仍把结果保存在原始会话串键下。Slack 频道顶层消息每条使用不同的 `ts`，形成不同键，缓存无法跨顶层消息复用。
- 预期行为与依据：`DESIGN.md` 6.2.3 规定 Slack 首次见到频道时在后台用 `conversations.info` 查询并按频道缓存名称，之后同一频道的消息复用结果，`/bb attach` 记录查到的名称。
- 实际行为：频道顶层消息的会话串为 `slack:<channel>:<ts>`，每条新顶层消息都未命中并触发一次 `conversations.info`，结果写入新的会话串键；`/bb attach` 在顶层消息执行时取得 `channelName=null` 并写入绑定；DM 顶层键固定为 `slack:<channel>:` 可命中，DM 会话线程回复仍按不同根消息重复查询。`channelNames` 没有容量上限，随顶层消息持续增长，并发首条消息还会重复发起查询。
- 证据：`gateway/src/platforms.ts:294,322-352`；`gateway/src/ingest.ts:283-291,354,440,484,503,540`；`gateway/src/commands.ts:342-355`；`node_modules/@chat-adapter/slack/dist/index.js:7458-7466,7740-7742,3844`；`gateway/test/slack-ingest.test.ts:170-185,190,213,230`；`DESIGN.md` 6.2.3。
- 影响：活跃频道每条顶层消息产生额外 `conversations.info` 调用，引发限流风险；`channelNames` 随消息数量无界增长；消息记录、`/bb attach` 绑定名称、`/bb here`、`/bb status`、`targets` 与按钮事件的频道名称缺失。
- 最佳修复方案：在 `GatewaySlackAdapter` 中增加 `channelKey(id: string): string`，调用 `decodeThreadId(id).channel` 后生成 `` `slack:${channel}` ``，`cachedChannelName` 与 `refreshChannelName` 全部使用该键进行查询与写入，传给 `conversations.info` 的 `channel` 保持解码后的频道 id。增加 `private readonly channelNameLoads = new Map<string, Promise<void>>()`，缓存未命中且已有同键进行中查询时复用该 Promise，完成后在 `finally` 中删除，失败不写入 `channelNames`。同步更新 `DESIGN.md` 6.2.3 的缓存键说明。增加真实适配器测试：预先在缓存写入频道键名称后，用 `slack:<channel>:<ts>` 与 `slack:<channel>` 调用 `cachedChannelName` 都命中同一名称；两个不同顶层会话串触发 `refreshChannelName` 时共享同一次查询键，失败后 `channelNameLoads` 被清理。
- 置信度：high

### 38. [Medium] drain 在 IM 平台停止完成后才停止控制台输入
- 严重度：Medium
- 位置：`gateway/src/platforms.ts:526-534`；`gateway/src/main.ts:94,144`；`gateway/src/console-adapter.ts:207-221,258,283,308,324,346-370`
- 问题：`Platforms.stopReceiving()` 在 IIFE 中先 `await Promise.all([telegram?.stopReceiving(), qq?.stopReceiving(), slack?.stopReceiving()])`，之后才调用 `this.console?.stopInput()`。IM 平台停止较慢或任一停止抛出错误时，控制台仍读取并提交输入。
- 预期行为与依据：`DESIGN.md` 5.10.2 与 6.2.5 要求 `drain` 开始时停止全部平台接收事件，包括控制台停止读取输入，全部平台停止完成后响应；SIGTERM 关闭同样停止控制台输入。
- 实际行为：Slack 等待 WebSocket 关闭握手期间控制台仍接受交互行或行模式输入，`acceptLine()`/`submit()` 会把输入送入 `/bb` 命令或 `chat.processMessage`；任一 IM 停止 Promise 拒绝时 `Promise.all` 立即拒绝，`console.stopInput()` 不执行，`stopTask` 永久缓存这次拒绝，后续关闭步骤中断。
- 证据：`gateway/src/platforms.ts:526-534`；`gateway/src/main.ts:94,144`；`gateway/src/console-adapter.ts:207-221,258,283,308,324,346-370`；`gateway/test/gateway.test.ts:756-775` 只覆盖正常停止。
- 影响：daemon 关闭期间 `drain` 响应被拖慢，控制台消息在关闭流程中仍被接收并可能进入 agent；IM 平台停止失败时控制台不停止，SIGTERM 关闭无法完成后续步骤。
- 最佳修复方案：在 `stopReceiving()` 的 IIFE 开头设置 `this.stopping = true` 并立即调用 `this.console?.stopInput()`，再等待 IM 平台停止。使用 `Promise.allSettled` 等待全部平台停止 Promise，汇总第一个或多个拒绝作为错误抛出前先确保控制台已停止；`this.stopTask` 保留当前清理逻辑并允许关闭步骤在全部平台完成或失败后继续记录错误。更新 `gateway/src/platforms.ts` 注释与 `DESIGN.md` 5.10.2 的停止顺序。增加 `drain` 在首个 `await` 前控制台已进入停止状态的测试，以及一个平台停止被延迟或拒绝时控制台保持停止、其余平台等待完成且错误被报告的测试。
- 置信度：high

### 39. [Medium] QQ 出站提及转换跳过特殊或未命中昵称，泄露原始 openid
- 严重度：Medium
- 位置：`gateway/src/qq-mentions.ts:15,44-50,115-125,136-142,187-195`；`gateway/src/outbound.ts:360-371`
- 问题：`OUTBOUND_AT_NAMED_ANGLE` 正则为 `/^@([^@\r\n<>]{1,64})<([^>\s]+)>/`，`rewriteSegment` 又要求 `(!/\s/.test(namePart) || namePart === lookup.nameOf(id))`。昵称含空格且 lookup 未命中当前名称、改名、缓存 LRU 驱逐、昵称含 `@`、`<`、`>`、换行或超过 64 个 UTF-16 码元时，`@昵称<openid>` 不转换，原始标记留在发送文本。
- 预期行为与依据：`DESIGN.md` 6.2.2 要求将 `@用户名<openid>` 等转换为 `<qqbot-at-user id=\"...\" />`，纯文本、引用回复与私聊中整理为 `@用户名`，避免原始标记出现在消息中。
- 实际行为：入站展开使用原始 QQ 昵称拼出 `@昵称<openid>`；出站对改名后的旧昵称、未命中缓存的空格昵称和特殊字符昵称保持原样段输出，markdown 模式不生成提及标签，纯文本、引用回复与私聊模式直接暴露 `<openid>`。
- 证据：`gateway/src/qq-mentions.ts:15,44-50,115-125,136-142,187-195`；`gateway/src/outbound.ts:360-371`；`gateway/test/qq-ingest.test.ts:353-450` 只覆盖当前 lookup 名称一致的 `\"Alice Smith\"`。
- 影响：QQ 群中常见昵称空格、改名、缓存未命中及特殊昵称消息失去可点击提及并留下原始 openid 标记，纯文本与引用回复直接泄露 openid。
- 最佳修复方案：修改 `rewriteSegment` 的命名提及解析，以末尾 `<id>` 的 `isQQMemberId(id, lookup)` 作为转换依据，移除 `namePart === lookup.nameOf(id)` 条件；名称匹配支持空格、`@` 等字符并按 `<id>` 定位，放宽长度限制或分片扫描到闭合 `>`，同时优先识别已知 `qq:` openid 前缀。`formatMention` 在纯文本模式优先使用 `lookup.nameOf(id) ?? namePart` 输出当前昵称，markdown 模式输出 `<qqbot-at-user id=\"...\" />`。入站展开时清理昵称中的换行与 `<`、`>`，防止生成的文本破坏后续解析。更新 `DESIGN.md` 6.2.2 的昵称解析规则。增加改名后的旧昵称、空格未命中、含尖括号、超长昵称，以及 markdown、纯文本、引用回复、私聊四种模式的测试。
- 置信度：high

### 40. [Medium] 控制台单条消息内的同名附件互相覆盖
- 严重度：Medium
- 位置：`gateway/src/console-adapter.ts:576-604`；`gateway/src/outbound.ts:214-246`；`gateway/src/bridge-server.ts:273-283`；`extensions/bearbot-im/src/tools.ts:117-125`
- 问题：`saveFiles()` 对一条消息的全部上传与附件只用 `${id}-${safeFileName(item.name)}` 作为路径，没有检查同一消息内已使用的文件名；`writeFile` 默认截断写入，后写入的同名附件覆盖先写入的内容。
- 预期行为与依据：`DESIGN.md` 6.2.5 要求控制台文件保存到 `<filesDir>/<本地日期>/<消息id>-<文件名>` 并显示各自路径；6.5 的入站附件规则对同一消息重名文件加序号前缀避免覆盖，控制台出站遵循不覆盖规则并输出每个文件的独立路径。
- 实际行为：`post` 携带两个不同目录但同名的文件，或显式指定相同 `name` 的 `FileUpload`、`Attachment` 时，`saveFiles()` 两次得到同一路径，第二次覆盖第一次；终端输出两行相同路径，`console-files` 只保留最后一份内容。
- 证据：`gateway/src/console-adapter.ts:576-604`；`gateway/src/outbound.ts:214-246`；`gateway/src/bridge-server.ts:273-283`；`extensions/bearbot-im/src/tools.ts:117-125`；`gateway/test/gateway.test.ts:515-534` 只覆盖不同名文件；`DESIGN.md` 6.2.5、6.5。
- 影响：agent 向控制台发送多份同名文件时第一份附件静默丢失，终端列出的两个路径指向同一内容，基于附件的调试结果与实际发送内容不一致。
- 最佳修复方案：在 `saveFiles()` 内为单条消息维护 `usedNames: Set<string>`，对 `safeFileName(item.name)` 判重；重复时按消息内序号生成 `${id}-${i + 1}-${safeFileName(item.name)}` 并继续与 `usedNames` 比较直到唯一，再写入并使用最终路径输出。同步更新 `DESIGN.md` 6.2.5 的重名附件命名说明。增加一条消息内两个不同目录同名文件的测试，断言生成两个不同路径、文件内容各自正确、终端输出列出两个独立路径。
- 置信度：high

### 41. [Medium] Slack replyTo 按会话串精确查询导致频道目标失败，线程回复引用指向错误目标
- 严重度：Medium
- 位置：`gateway/src/outbound.ts:342-348`；`gateway/src/message-log.ts:80-94`；`gateway/src/bridge-server.ts:173-181,265-285`；`node_modules/@chat-adapter/slack/dist/index.js:5977-6054`
- 问题：Slack `replyTo` 分支调用 `findMessage(target, content.replyTo)`，查询只使用 `thread_id = target AND message_id = replyTo`。目标为频道 id `slack:<channel>` 时普通频道消息 `thread_id` 为 `slack:<channel>:<ts>`，查询为空；目标为线程时，找到消息后又把 `content.replyTo` 当作 `threadTs` 生成 `slack:<channel>:<replyTs>`，线程回复的 `threadTs` 应是根消息 `threadId` 中的时间戳。
- 预期行为与依据：`DESIGN.md` 6.2.3、6.8 与 7.2 规定 `target` 为频道 id 或会话串 id，Slack 引用回复发送到被引用消息所在的线程；频道顶层消息与线程回复使用线程根 `slack:<channel>:<rootTs>`，DM 顶层消息引用需使用被引用消息自身 `ts` 建立线程。
- 实际行为：`target` 为频道 id 时 `findMessage` 恒为空并抛出“找不到要回复的消息”；`target` 为线程且命中线程回复时，发送使用子消息时间戳 `threadTs: content.replyTo`，`SlackAdapter.postMessage` 原样作为 `thread_ts` 发送并在返回对象保留传入的会话串，gateway 把出站消息记录在 `slack:<channel>:<replyTs>` 下，与线程根和 `im_history` 不一致。
- 证据：`gateway/src/outbound.ts:343-348`；`gateway/src/message-log.ts:81-95`；`gateway/src/bridge-server.ts:173-181,265-285`；`extensions/bearbot-im/src/tools.ts:113-119`；`node_modules/@chat-adapter/slack/dist/index.js:5977-6054`；`gateway/test/slack-ingest.test.ts:288-306` 只覆盖线程目标找不到消息。
- 影响：向 Slack 频道 id 发送带 `replyTo` 的消息直接失败；线程内引用线程回复时可能被 Slack 拒绝，或发送成功但 `message_log`、`im_history`、`targets` 与后续引用查找的会话串错误。
- 最佳修复方案：在 `MessageLog` 增加 `findMessageInTarget(target: string, messageId: string)` 或给 `findMessage` 增加显式查询范围参数：Slack 分支先用 `adapter.channelIdFromThreadId(target) === target` 判断目标是否频道 id，频道目标按 `channel_id = target AND message_id = replyTo AND kind IN ('message','command')` 取 `seq` 最新一行，会话串目标继续按 `thread_id` 查询。取得 `row` 后解码 `row.threadId`：`threadTs` 非空时用 `slack:<channel>:<threadTs>` 作为发送会话串，`threadTs` 为空（DM 顶层）时用 `row.messageId` 作为 `threadTs`，再通过 `adapter.encodeThreadId({ channel, threadTs })` 计算发送目标。同步修正 `DESIGN.md` 6.2.3、6.8 中把被引用消息 id 直接描述为线程时间戳的表述。增加频道 id 目标引用、线程回复引用、DM 顶层引用与不存在消息的测试，断言查询范围与发送会话串正确，不存在时返回明确错误。
- 置信度：high

### 42. [Medium] Slack 开头带提及时 !steer 被误判为带格式命令
- 严重度：Medium
- 位置：`gateway/src/ingest.ts:115-123,195-199,374-387`；`node_modules/@chat-adapter/slack/dist/index.js:5646-5690`
- 问题：`rawTextOf` 在 Slack 分支先调用 `stripSlackMentions` 识别命令，`!steer` 识别成功；随后 `parsedTextOf` 只对 QQ 去掉开头提及，Slack 的 `message.text` 已转换为以 `@名称` 或 `@U...` 开头，`STEER.exec` 匹配失败并回报“!steer 本身带有格式……”。
- 预期行为与依据：`DESIGN.md` 6.5 规定 Slack 的令牌、`/bb`、`!bb`、`!steer` 都按去掉开头提及后的原始文本识别；管理员发送 `<@BOT> !steer 文本` 时取得 `文本`，标记 `steer: true`、`trigger: true` 并继续按入站消息处理。
- 实际行为：`<@U_BEARBOT> !steer 补充一句` 经 `stripSlackMentions` 识别为 `!steer`，但 `parsedTextOf` 返回 `@bearbot !steer 补充一句` 或 `@U_BEARBOT !steer 补充一句`，`STEER.exec` 不匹配，执行 `outbound.postNotice` 回复格式错误并返回，正文与附件不处理。
- 证据：`gateway/src/ingest.ts:115-123,195-199,374-388`；`node_modules/@chat-adapter/slack/dist/index.js:5646-5690`；`gateway/test/slack-ingest.test.ts:185-215` 没有 `!steer` 用例。
- 影响：Slack 管理员采用常见的 `@机器人 !steer 文本` 写法时无法插入当前回合，消息被丢弃并收到误导性格式错误提示，在管理员权限与绑定检查之前即失败。
- 最佳修复方案：在 Slack 分支增加 `stripLeadingSlackMentionsFromParsed(parsedText: string, rawText: string)`：依据 `rawText` 开头连续的 `<@...>`、`<@...|...>`、`<!...>` 提及数量，在 `parsedText` 中定位这些提及渲染后的前缀并移除与开头提及对应的部分，保留正文内的普通 `@用户`；对名称含空格的情况按解析文本中第一个命令 token `!steer` 的位置截取其后正文，避免按 `@` 单词切分。仅在 `rawText` 去除开头提及后以 `!steer` 开始时应用该函数，其他命令保持现有路径。同步更新 `DESIGN.md` 6.5 的 Slack 提及剥离说明。增加 `<@U_BEARBOT> !steer 正文`、带附件、`!steer@other_bot` 与正文含其他 `@用户` 的测试，断言正文、附件和 `steer` 标记正确。
- 置信度：high

### 43. [Medium] QQ 含附件出站消息只记录一条记录，ref 与引用字段指向最后一条媒体消息
- 严重度：Medium
- 位置：`gateway/src/outbound.ts:297-300,350-390`；`node_modules/@amatsuka/chat-adapter-qq/dist/index.mjs:2125-2135,2460-2463,3168-3189`
- 问题：`Outbound.parts` 对 QQ 只生成一个包含完整正文和全部附件的 `Part`，`Outbound.post` 每个 `Part` 调用一次适配器并只写入一条 `message_log`。QQ 适配器在有正文和附件时依次发送一条说明消息与每条附件一条媒体消息，返回最后一条媒体响应，gateway 的 `messageId`、`ref`、`quoteId` 都取最后一条，正文与前序媒体没有独立记录。
- 预期行为与依据：`DESIGN.md` 6.2.2、6.8 规定 QQ 出站按实际发送的消息记录 `message_log`；正文说明与每个附件媒体分别对应一条记录，各自保存响应消息 id 与 `quote_id`；返回第一条发出的消息 ref，引用回复只作用于第一条发出的消息。
- 实际行为：有正文和附件或纯多附件时，gateway 写入一条混合行，`messageId`、返回 `ref` 与 `quoteId` 取最后一条媒体响应；其他说明消息与媒体消息无法通过 `message_log` 查询；`message_reference` 由适配器应用在第一条载荷，而记录的 `quoteId` 来自最后一条媒体响应。QQ 适配器 `editMessage` 抛出 `NotImplementedError`，`im_edit` 本来不可用，受影响的是 `im_delete`、`im_history` 与引用查找。
- 证据：`gateway/src/outbound.ts:297-300,375-389`；`node_modules/@amatsuka/chat-adapter-qq/dist/index.mjs:2125-2135,2460-2463,3168-3189`；`gateway/test/qq-ingest.test.ts` 只有纯文本与纯文本引用用例。
- 影响：agent 返回的 `ref` 指向最后一条媒体消息，后续 `im_delete` 删除错误消息；`im_history` 缺少真实发送的消息；用户引用说明消息或其他附件时 `replyTo` 无法找到对应记录，带 `replyTo` 发送时记录与真实载荷不一致。
- 最佳修复方案：在 gateway 的 QQ 分支按实际载荷切分 `parts`：有正文时生成独立文本 part，每个附件生成独立媒体 part，卡片单独成为 part；每个 part 独立调用适配器并逐条 `insertOutbound`，记录各自的 `messageId`、payload、附件与响应 `quoteId`，`first ??=` 保留第一条消息的 ref，仅第一个 part 传 `messageReference`。切分后每次适配器调用只产生一个载荷，不再依赖适配器内部多次发送。同步更新 `DESIGN.md` 6.2.2、6.8 的 QQ 出站记录规则。增加正文加多附件、纯多附件、带 `replyTo` 的测试，核对发送顺序、`message_log` 行数、返回 ref、每条 `messageId` 与 `quoteId`。
- 置信度：high

### 44. [Medium] Slack users.info 错误被资料查询吞成 null，无法返回平台查询失败
- 严重度：Medium
- 位置：`gateway/src/profiles.ts:89-99,146-181`；`gateway/src/bridge-server.ts:196-205,349-359`；`node_modules/@chat-adapter/slack/dist/index.js:3299-3342,3474-3491`
- 问题：`SlackAdapter.lookupUser` 与 `getUser` 捕获全部 `users.info` 异常并返回 null；`UserProfiles.info` 与 `avatar` 的 Slack 分支把 null 当作用户不存在，回退历史名称或返回“没有头像”，`bridge-server` 无法把平台查询失败转换为 `-32000`。
- 预期行为与依据：`DESIGN.md` 6.8 规定 Slack 资料与头像查询使用 `users.info`，只有确认用户不存在时返回 null，网络、限流、权限等平台查询失败返回 `-32000`；`im_user` 与 `im_avatar` 区分不存在与查询失败。
- 实际行为：`users.info` 因网络故障、限流或权限错误拒绝时，库内部 catch 返回 null；`im_user` 返回历史名称或 null，`im_avatar` 返回 null 并表现为没有头像，平台状态也没有记录该错误（由第 36 条的 `handleSlackError` 修复覆盖出站路径，资料查询需要显式严格方法）。
- 证据：`gateway/src/profiles.ts:89-99,146-160`；`gateway/src/bridge-server.ts:196-205,349-359`；`node_modules/@chat-adapter/slack/dist/index.js:3299-3342,3474-3491`；`DESIGN.md` 6.8、1265-1266 附近条款。
- 影响：Slack 资料查询持续失败时，`im_user` 返回过期名称或 null，`im_avatar` 报告没有头像，调用方无法区分资料缺失与平台故障，管理员和 agent 做出错误判断。
- 最佳修复方案：在 `GatewaySlackAdapter` 增加公开的严格用户查询方法 `getUserStrict(userId: string)`，复用 8 天缓存键格式与缓存，直接调用 `webClient.users.info({ user: userId })`；仅当 Slack 错误码表示 `user_not_found` 时返回 null，其他错误调用 `this.status.recordError(error)` 后重新抛出。`UserProfiles.info` 与 `avatar` 的 Slack 分支改用该方法，`bridge-server.lookup` 保持对异常返回 `-32000`；`refreshChannelName` 的私聊显示名查询需要忽略不存在的用户时也只捕获确认不存在的错误。更新 `DESIGN.md` 6.8 写明严格查询区分。使用真实 `GatewaySlackAdapter` 与拒绝连接的 `SLACK_API_URL` 测试：调用 `UserProfiles.info` 与 `avatar` 断言抛错并由 `bridge-server` 返回 `-32000`，同时平台状态记录最近错误；用户不存在的分支通过真实 Slack 集成环境验证。
- 置信度：high

### 45. [Medium] Telegram 首次 getMe 错误被库吞掉，平台状态在身份解析失败时显示已连接
- 严重度：Medium
- 位置：`gateway/src/platforms.ts:50-57,116-118,439-449`；`node_modules/@chat-adapter/telegram/dist/index.js:1480-1519,4346,4500-4517`
- 问题：`TelegramAdapter.initialize` 先写入 `chat.getUserName()`，再调用 `ensureBotIdentity()` 并捕获 `getMe` 异常继续执行；`startPolling` 调用 `deleteWebhook` 后正常返回，`ConnectLoop` 在 `platforms.ts:50-54` 立即把 Telegram 标记为 connected。`getMe` 错误不进入平台状态。用户名会在后续 `pollingLoop` 的 `ensureBotIdentity()` 中更新，不会使用错误用户名处理消息。
- 预期行为与依据：`DESIGN.md` 6.1 与 6.2.2 规定 Telegram 首次身份解析失败应作为首次连接失败记录平台状态并由 `ConnectLoop` 按 1 秒到 60 秒退避重试；平台在实际无法拉取更新时不应显示 connected。
- 实际行为：`getMe` 失败被 `TelegramAdapter.initialize` 捕获，`deleteWebhook` 成功时 `super.initialize` 正常返回，`ConnectLoop` 执行 `status.connected()`；`pollingLoop` 每轮先 `ensureBotIdentity()`，持续失败时按退避重试，不调用 `getUpdates`，但 `StatusRecorder` 一直显示 connected 且 `lastError` 为空。用户名问题不存在，成功解析后 `_userName` 会设为真实用户名。
- 证据：`gateway/src/platforms.ts:50-57,116-118,120-142,439-450`；`node_modules/@chat-adapter/telegram/dist/index.js:1436-1438,1480-1519,4346,4500-4517`；`DESIGN.md` 6.1、6.2.2。
- 影响：`getMe` 持续失败而 `deleteWebhook` 成功的部署中，`/bb status` 与 `platforms.status` 显示 Telegram 已连接且没有最近错误，实际没有拉取任何更新；触发条件要求两个接口状态不同，范围较窄。
- 最佳修复方案：在 `GatewayTelegramAdapter.initialize` 的 `ConnectLoop` 回调中先 `await this.ensureBotIdentity()`，再调用 `super.initialize(chat)`；`ensureBotIdentity` 失败直接抛出到 `ConnectLoop`，由 `platforms.ts:55-57` 记录 `status.failed` 并按 1 秒到 60 秒退避。由于 `TelegramAdapter.initialize` 会先用 `chat.getUserName()` 覆盖 `_userName`，在预先调用后保存 `const name = this.userName`，通过 `try { await super.initialize(chat); } finally { this._userName = name; }` 恢复真实用户名，避免预调用使 `ensureBotIdentity` 提前返回后覆盖配置名。更新 `DESIGN.md` 6.1 说明首次身份解析在通知连接成功之前完成。增加 `getMe` 失败时 `ConnectLoop` 记录 `status.failed`、`lastError` 非空且保持退避的测试；现有无效令牌测试继续覆盖 `deleteWebhook` 失败。
- 置信度：high

### 46. [Medium] Slack 已注册斜杠命令的消息 id 为空且时间为 1970 年
- 严重度：Medium
- 位置：`gateway/src/ingest.ts:494-518,600-608`；`extensions/bearbot-im/src/render.ts:144-146,232-235`；`node_modules/@chat-adapter/slack/dist/index.js:3813-3846,4254-4265,7508-7554`
- 问题：Slack 套接字事件的 `slash_commands` 载荷由 `SlackAdapter.handleSlashCommand` 转为表单字段对象，没有 `ts` 与 `channel`。`ingest.command` 对非 `/bb` 命令调用 `adapter.parseMessage(event.raw)`，库按 `event.ts || \"\"` 生成空 id、按 `Number.parseFloat(event.ts || \"0\") * 1e3` 生成 1970 年时间，随后写入 `message_log` 并交给模型。
- 预期行为与依据：`DESIGN.md` 2.2、6.5 与 6.8 规定消息 id、时间、`replyTo` 与附件取自真实事件；Slack 注册斜杠命令作为入站命令应有非空消息 id、当前时间、正确频道与发送者、命令名与参数、空附件和空 `replyTo`。
- 实际行为：`event.triggerId ?? \"\"` 仅在 `parsed` 为空时使用，而 `parsed` 是对象且 `parsed.id` 为空字符串，`parsed?.id ?? event.triggerId ?? \"\"` 得到空字符串；`payload.time` 为 `1970-01-01T00:00:00.000Z`；模型看到的 `<message id=\"\" time=\"1970...\">`，`refDateOf` 观察日期计算基于 1970 年，`message_log` 与 `im_history` 时间错误，`im_send` 的 `replyTo` 无法引用该命令。
- 证据：`gateway/src/ingest.ts:494-518,600-608`；`node_modules/@chat-adapter/slack/dist/index.js:3813-3846,4254-4265,7508-7554`；`extensions/bearbot-im/src/render.ts:144-146,232-235`；`DESIGN.md` 2.2、6.5；`gateway/test/slack-ingest.test.ts:244-250` 只测试普通文本 `/bb`。
- 影响：使用 Slack 注册斜杠命令时，每条命令的时间为 1970 年，模型时间判断、`im_history` 与旁观消息日期显示错误；空 id 无法被后续引用，`replyTo` 语义失效。
- 最佳修复方案：在 `GatewaySlackAdapter` 重写 `parseMessage(raw)`，检测 `typeof raw.command === \"string\"` 且缺少 `ts`、`channel` 的 Slack 表单载荷时，合成当前事件再交给父类解析：`channel` 取 `raw.channel_id`，`user` 取 `raw.user_id`，`text` 取以 `/` 开头的 `raw.command` 加可选空格与 `raw.text`，`ts` 用当前时间生成递增的 Slack 风格时间戳 `seconds.micros`（微秒递增避免碰撞），`attachments` 为空，`thread_ts` 不设置。`parseMessage` 返回的消息 id 使用该 `ts`，`dateSent` 为当前时间；在 `ingest.ts` 保持 `parsed?.id ?? event.triggerId ?? \"\"` 不变。同步更新 `DESIGN.md` 2.2、6.5，写明 Slack 斜杠命令使用合成时间戳作为消息 id，不能作为真实线程目标，`replyTo` 引用合成 id 时返回明确错误。增加通过真实 gateway 套接字事件入口发送 `slash_commands` 载荷的测试，绑定频道后断言收到 `kind=\"command\"`、文本为 `/command args`、id 非空、时间接近当前时间、附件为空。
- 置信度：high

### 47. [Medium] Slack auth.test 返回的真实用户名未写入适配器
- 严重度：Medium
- 位置：`gateway/src/platforms.ts:304-319,517-524`；`gateway/src/bridge-server.ts:249-255,511-520`；`gateway/src/ingest.ts:341-345,360-382`；`extensions/bearbot-im/src/bridge.ts:843-844`；`node_modules/@chat-adapter/slack/dist/index.js:2802,2951-2976`
- 问题：`GatewaySlackAdapter.initialize` 调用 `auth.test` 后只设置 `_botUserId` 与 `_botId`，没有设置 `this.userName`；随后 `super.initialize(chat)` 因 `_botUserId` 已存在跳过父类中 `this.userName = authResult.user` 的分支，适配器一直使用配置的 `[gateway] user_name`。
- 预期行为与依据：`DESIGN.md` 6.1 规定 Slack 适配器的显示名称使用 `auth.test` 返回的真实用户名，配置值只在响应没有用户名时作为回退；6.8 规定 `hello.self`、出站历史发送者名称与命令后缀比较使用该用户名。
- 实际行为：`this.userName` 保持配置值，`Platforms.selfNames().slack`、`hello.self.slack`、`bearbot_status`、`/bb status` 中显示的机器人名称与 `im_history` 出站发送者名称使用配置名；`ingest.ts` 对 `/bb@名称`、`!bb@名称`、`!steer@名称` 的后缀比较也使用配置名，管理员按真实 Slack 用户名发送的命令被当作发给其他机器人而丢弃，按错误配置名发送反而被接受。
- 证据：`gateway/src/platforms.ts:309-317,517-524`；`gateway/src/bridge-server.ts:254,511-512`；`gateway/src/ingest.ts:343,363,376`；`extensions/bearbot-im/src/bridge.ts:843-844`；`node_modules/@chat-adapter/slack/dist/index.js:2802,2951-2976`；`node_modules/@chat-adapter/slack/dist/index.d.ts:842`；`DESIGN.md` 6.1、6.8。
- 影响：配置名与 Slack 实际用户名不同的部署中，机器人显示名称、`hello.self`、出站历史与状态信息错误；带真实用户名的 Slack 文本命令无法识别，带配置名的命令被错误接受。
- 最佳修复方案：在 `gateway/src/platforms.ts:310-316` 的 `auth.test` 成功分支中，在设置 `_botUserId` 与 `_botId` 后，若 `typeof auth.user === \"string\" && auth.user.trim() !== \"\"`，通过窄类型断言写入 `(this as unknown as { userName: string }).userName = auth.user`，保留 `_botUserId` 提前设置以避免 `auth.test` 失败落入父类的静默分支。同步在 `DESIGN.md` 6.1 保留“真实用户名以 `auth.test` 为准”的规则。增加验证 `Platforms.selfNames()`、`hello.self`、出站历史发送者与 `@名称` 命令比较使用真实用户名的测试；需要真实 Slack 凭据的环境完成集成验证，CI 不引入替身 Slack 服务。
- 置信度：high

#### bearbot-im

### 48. [Medium] 异步出站中间件扣留期间不触发诊断，im_send 与 post() 继续等待结果
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/pipeline.ts:404-405,489-512`；`extensions/bearbot-im/src/bridge.ts:292-295,759-766`；`extensions/bearbot-im/src/tools.ts:129-131`；`extensions/bearbot-im/src/dispatch.ts:729-733`；`sdk/index.ts:93-94`
- 问题：`entry.fn(current, next, ctl)` 返回 Promise 时，完成判定与 `returned()` 只在 Promise 兑现后执行；异步中间件返回未决 Promise 且尚未调用 `next` 或 `ctl.drop` 时，既没有按扣留结算 `progressed`，也不启动 `hold_warn_after` 定时器。同步扣留时 `progressed` 完成，但 `OutboundRun.result` 只在发送成功、丢弃或发送失败时结束，`sendOutbound`、`post()` 与 `im_send` 仍等待 `result`。
- 预期行为与依据：`DESIGN.md` 7.2 与 8.3 定义中间件既未调用 `next` 也未调用 `ctl.drop` 即进入扣留；扣留期间调用方停止等待，超过 `hold_warn_after` 产生 `warning` 诊断，`im_send` 与 `post()` 不再等待最终发送结果；中间件 Promise 拒绝时记录中间件异常诊断。
- 实际行为：异步中间件等待外部服务时最终回复流程、`dispatch.finish()` 继续等待，超过 `hold_warn_after` 没有扣留诊断；同步扣留时 `im_send` 工具调用与 `post()` 一直挂起到中间件调用 `next` 或 `drop`，阻塞 agent 工具执行与回合。`sdk/index.ts` 中 `post()` 返回类型只有 `Promise<{ref: string}>`，扣留时没有平台消息引用。
- 证据：`extensions/bearbot-im/src/pipeline.ts:404-405,438-512`；`extensions/bearbot-im/src/dispatch.ts:729-733`；`extensions/bearbot-im/src/bridge.ts:292-295,759-766`；`extensions/bearbot-im/src/tools.ts:129-131`；`sdk/index.ts:93-94`；`DESIGN.md` 7.2、8.3。
- 影响：异步出站中间件延迟调用 `next` 时回合结束流程继续等待且没有诊断；同步或异步扣留期间 `im_send` 与 `post()` 挂起，阻塞模型工具调用与回合进度，违反扣留语义。
- 最佳修复方案：在 `OutboundPipeline` 中把扣留判定移到 `entry.fn` 调用返回之后：返回值建立后若 `step.moved === false`，立即执行 `progressedResolve()` 并创建 `hold_warn_after` 定时器；对返回的 Promise 只附加拒绝处理函数，在拒绝时记录中间件异常诊断并阻止后续链，不再延迟扣留判定。为 `OutboundRun` 增加在首次进入扣留时解决的 `held` Promise，携带 `{ middleware: string; thread: string }`。修改 `OutboundRun.result` 的类型为 `{ ref: string; held: false } | { held: true; middleware: string; thread: string }` 联合返回，`im_send` 工具在扣留时向模型返回“消息被出站中间件 <名称> 扣留，目标 <thread>”，`post()` 返回同等扣留结果且不继续等待最终发送；最终发送失败继续由 `watchOutbound` 写入诊断。同步更新 `sdk/index.ts` 的 `post` 返回类型、`DESIGN.md` 7.2、8.2、8.3 与 `skills/bearbot-middleware/SKILL.md`，并处理 `each` 与扣留分支定时器清理。补充异步中间件挂起时立即结算 `progressed`、超过 `hold_warn_after` 产生诊断、`im_send` 与 `post()` 不阻塞以及扣留后发送失败仍写诊断的测试。
- 置信度：high

### 49. [Medium] Dispatched 阶段允许 steer，消息在 pi 接受前确认并可能与主提示词竞争丢失
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/dispatch.ts:176-188,299-306,524-558,590-599,653-669`；`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1530-1531,1768-1785,1827-1829`
- 问题：`canSteer` 允许 `phase === \"dispatched\"` 与 `\"running\"`，`start()` 调用 `pi.sendUserMessage` 后立即返回并设置阶段为 `dispatched`；pi 的主提示词预检在 `_preparePrompt`、异步 `input` 处理器与认证检查中尚未进入 `_startRun`。此时到达的 steer 会再次调用 `sendUserMessage`，两组预检竞争，steer 预检先进入 `_startRun` 时，主提示词预检被 pi 以“Agent is already processing”拒绝。`steer()` 随后立即把文本加入 `turn.texts` 并确认 `seq`，`claimRun()` 会把只包含 steer 文本的运行认作当前回合主运行，原提示词丢失。
- 预期行为与依据：`DESIGN.md` 7.2 规定触发消息只有在真正插入当前运行后才确认；steer 只能进入已经流式运行的当前回合，pi 尚未开始运行时消息留在队列中，等运行开始后重新评估；发送被拒绝时恢复消息与旁观缓冲区，不让原回合丢失输入。
- 实际行为：`route()` 在 `dispatched` 阶段调用 `steer()`；`steer()` 先 `takeObserved` 清空旁观缓冲区、向 `turn.texts` 加入文本、调用 `sendUserMessage` 并立即 `ack.complete`。pi 仍在主提示词预检时，steer 可先启动独立运行；主提示词被拒绝后，当前回合的 `claimRun()` 用 `turn.texts.includes(event.prompt)` 把该运行认作主运行，原提示词与旁观上下文丢失。发送在运行阶段被 pi 拒绝时，`onDispatchRejected()` 在 `turn.phase === \"running\"` 返回 false，已确认文本与已清空的旁观缓冲区都不恢复。
- 证据：`extensions/bearbot-im/src/dispatch.ts:176-188,299-306,549-558,590-599,653-669`；`gateway/src/ingest.ts` 与 `extensions/bearbot-im/src/pipeline.ts` 的队列派发路径；`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1530-1531,1768-1785,1827-1829`；`extensions/bearbot-im/test/pipeline.test.ts:444` 断言 `dispatched` 阶段允许 steer；`extensions/bearbot-im/test/e2e.test.ts:303-310` 展示真实扩展在 `input` 处理器中异步等待。
- 影响：在 `dispatched` 阶段发送的 steer 可能被确认后丢失，原提示词被独立运行排挤或只由 steer 内容启动，旁观上下文一起丢失；运行阶段被拒绝的 steer 也已被确认，当前回合可能停在 `dispatched` 直到 60 秒看门狗结束。
- 最佳修复方案：把 `canSteer` 限定为 pi 已进入流式运行的阶段（`phase === \"running\"` 且不处于手动压缩状态），`dispatched` 阶段到达的消息继续留在 `TurnQueue`；在 `onAgentStart` 中增加重路由，从队列取出属于当前会话串、发送者、角色且满足 `interrupt = steer` 或 `steer` 标记的消息，在确认 pi 已运行后转为 steer。把 `steer()` 改为创建待确认记录，保存回合编号、原始 `InboundMessage`、渲染文本、旁观消息快照与发送时间；不在调用 `sendUserMessage` 后立即确认或清空 `observedByThread`。主提示词接受以 `before_agent_start` 为准，steer 接受以 `message_start` 中对应文本进入当前运行为准；确认后完成 `ack.complete` 并删除对应旁观快照。收到 `<runtime>/send_user_message` 拒绝、回合中止或文本未进入运行时，恢复旁观快照并把原消息放回队列重排，记录诊断。`claimRun()` 只匹配当前回合最初主提示词 token， steer 文本不再满足主运行认领条件。更新 `DESIGN.md` 7.2 与 `canSteer` 测试。增加异步 `input` 处理器挂起主提示词时发送 steer、运行阶段拒绝后重排队、以及 `each` 与多条 steer 并发的测试。
- 置信度：high

### 50. [Medium] 被 watchdog 放弃的发送文本永久残留，onDispatchRejected 吞掉当前回合的拒绝
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/dispatch.ts:590-599,653-669,682`；`extensions/bearbot-im/src/bridge.ts:647-649`
- 问题：看门狗在连续 60 秒 `ctx.isIdle()` 后把 `turn.texts` 全部推入 `this.abandoned` 字符串数组并结束回合。`onDispatchRejected()` 在任何 `abandoned.length > 0` 时先移出队首并只记录“旧回合已结束”的 warning，不检查错误是否对应当前 `dispatched` 回合。`abandoned` 没有回合标识、发送序号、时间或过期清理，旧文本若因输入处理器静默处理、被排入运行或事件缺失而长期未产生匹配拒绝，会永久残留，后续当前回合的明确拒绝被旧记录吞掉。
- 预期行为与依据：`DESIGN.md` 7.2 规定当前回合被 pi 拒绝时立即按“pi 拒绝了这一轮”结束当前回合并报告原因；只有确认属于已由看门狗结束回合的迟到拒绝才记录 `warning` 且不影响当前回合。
- 实际行为：残留旧文本先被移出并记录旧回合 warning，当前回合继续保持 `dispatched` 且没有收到拒绝错误，直到看门狗再次等待 60 秒后以“pi 在 60 秒内没有开始这一轮”结束；连续拒绝对队列吞吐造成持续延迟。该残留只在扩展输入处理器长时间挂起、事件被吞或事件丢失等异常条件下产生。
- 证据：`extensions/bearbot-im/src/dispatch.ts:653-663,672-686`；`extensions/bearbot-im/src/dispatch.ts:590-599` 只在旧文本真正触发运行时移除一条；`extensions/bearbot-im/src/bridge.ts:647-649`。
- 影响：看门狗放弃回合后，后续回合的模型认证缺失、并发运行冲突等明确拒绝被误报为旧回合警告，用户等待 60 秒以上收到错误结果；当前回合错误处理与诊断内容失真。
- 最佳修复方案：用结构化待确认发送记录替代 `abandoned: string[]`，每条记录保存 `turnId`、`sendSeq`、文本、发送时间、`turnEnded` 标记与过期时间。每次 `pi.sendUserMessage` 创建记录；`input` 事件只标记该记录通过输入处理器，确认依据为主提示词或 steer 实际进入运行的 `before_agent_start`、`message_start`；拒绝时按 `sendSeq` 与当前回合匹配。看门狗结束时把对应记录标记为 `turnEnded = true`，保留 5 分钟供迟到拒绝识别，到期清理。`onDispatchRejected` 优先检查当前回合仍处于 `dispatched` 的未结算发送，命中时立即结束当前回合并报告 pi 拒绝原因；只有没有当前待处理发送且命中 `turnEnded === true` 的旧记录时记录 `warning`。更新 `DESIGN.md` 7.2 对迟到拒绝与待确认记录的说明。增加看门狗放弃后旧输入静默处理或静默入队，随后当前回合被 pi 拒绝仍立即结束并回复、旧记录不吞当前错误的测试。
- 置信度：high

### 51. [Medium] 管理员错误通知在首次 hello 前丢失，单个管理员失败会中断其余管理员通知
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/bridge.ts:400-401,432-445,670-682`；`extensions/bearbot-im/src/diagnostics.ts:110-117`
- 问题：`Bridge.startConnections()` 在 `gateway.start()` 之前安装 `Diagnostics` 通知器，此时 `admins` 仍为空数组，`onHello()` 之后才写入管理员列表。`Diagnostics.maybeNotify()` 在调用通知器前已写入 `lastNotified`，首次 hello 前的错误诊断因没有管理员而不发送，却消耗了该来源一小时的抑制窗口。`notifyAdmins()` 对每个管理员 `origin` 查询和每个目标 `post` 没有逐项异常隔离，一项失败即终止整个循环。
- 预期行为与依据：`DESIGN.md` 7.8 要求对每个管理员取得通知会话串并各发送一次，发送失败记录一条 `warning` 诊断；错误诊断在管理员列表可知后通知，单个管理员或目标失败不影响其他管理员。
- 实际行为：启动阶段其他扩展在 `session_start` 调用 `bearbot.diagnostic({ level: \"error\" })` 或 `bridge.ts:702-703` 的不支持 API 版本流程在首次 `hello` 前产生诊断时，`admins` 为空，`notifyAdmins()` 不发消息，`lastNotified` 已记录，一小时内不重试后补发。多个管理员中第一个 `origin` 请求失败或某个目标 `post` 失败时，`for` 循环抛出，剩余管理员和会话串收不到通知。
- 证据：`extensions/bearbot-im/src/bridge.ts:400-401,203,432-434,670-682,702-703,760-764`；`extensions/bearbot-im/src/diagnostics.ts:110-117`；`DESIGN.md` 7.8。
- 影响：启动阶段错误和不支持 API 版本的诊断只留在文件中，管理员收不到通知且该来源被抑制一小时；多个管理员部署中一个管理员配置失效会屏蔽其余管理员的通知。
- 最佳修复方案：在 `Bridge` 中记录 `adminsKnown` 状态与待发送队列 `pendingAdminNotices: DiagnosticRecord[]`。`Diagnostics` 通知器在 `adminsKnown === false` 时把记录加入队列，不直接丢弃；`onHello()` 赋值 `admins` 后将 `adminsKnown` 设为 true 并逐条补发队列，保留 `Diagnostics.lastNotified` 在排队时记录，保证同一来源一小时内不重复排队。`admins` 为空时保留待发送记录到下次管理员列表变化。重构 `notifyAdmins()`：对每个管理员的 `origin` 请求分别 `try/catch`，成功得到的目标加入去重集合；对每个目标的 `post` 分别 `try/catch`；全部尝试完成后，若任何一步失败，记录一条 `source: \"admin-notify\"`、`level: \"warning\"`、`notifyAdmins: false` 的诊断，保留其余成功通知。更新 `DESIGN.md` 7.8 的首个 hello 补发与逐项隔离规则。增加首次 hello 前调用 `diagnostic({ level: \"error\" })` 并在 hello 后收到管理员通知、两个管理员其中一个发送失败另一个仍收到通知的测试。
- 置信度：high

### 52. [Medium] Memory.applyToContextFiles 用词法路径与真实路径比较，符号链接工作区无法替换上下文文件
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/memory.ts:15-16,37-45`；`extensions/bearbot-im/src/bridge.ts:93,214`；`daemon/internal/layout/paths.go`；`node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js:179-196`
- 问题：`Memory.applyToContextFiles` 直接用 `dirname(entry.path) === this.workspaceReal` 查找工作区上下文文件，而 pi 的 `loadProjectContextFiles` 用不解析符号链接的词法 `resolvePath(options.cwd)` 生成条目路径；工作区路径含符号链接时两个目录字符串永不相等，旧 `AGENTS.md`、`AGENTS.override.md` 或 `CLAUDE.md` 不会被替换或删除。
- 预期行为与依据：`DESIGN.md` 7.1 与 7.3 规定替换目录为工作区真实路径的上下文文件项，缓存到 `AGENTS.md` 时替换为 `{ path: <工作区>/AGENTS.md, content }`，没有该项时追加；`AGENTS.md` 不存在时删除该项，保证模型只看到工作区 `AGENTS.md`。
- 实际行为：词法目录与 `workspaceReal` 不相等，`findIndex` 返回 -1；存在缓存时向 `contextFiles` 追加真实路径的 `AGENTS.md`，pi 原先加载的符号链接路径 `AGENTS.override.md` 或旧 `AGENTS.md` 仍保留；`AGENTS.md` 不存在时也不删除原有上下文文件。
- 证据：`extensions/bearbot-im/src/memory.ts:15-16,37-45`；`extensions/bearbot-im/src/bridge.ts:93,214,309-312`；`daemon/internal/layout/paths.go` 的 `NewPaths` 只做词法清理；`node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js:179-196`；`node_modules/@earendil-works/pi-coding-agent/dist/utils/paths.js:124-128`；`extensions/bearbot-im/test/pi-rpc.test.ts:183-190` 按 `realpath` 接受符号链接工作区。
- 影响：工作区通过符号链接提供时，模型同时看到旧的 `AGENTS.override.md`、旧 `AGENTS.md` 与追加的缓存 `AGENTS.md`，重复和过期规则进入上下文；删除 `AGENTS.md` 后旧上下文仍持续进入系统提示。
- 最佳修复方案：在 `Memory` 中同时保存工作区词法路径 `workspaceDir` 与真实路径 `workspaceReal`。`applyToContextFiles` 对每个条目的目录候选计算 `realpathSync(dirname(entry.path))` 与目录的词法 `resolve(dirname(entry.path))`，与 `workspaceReal` 或词法工作区路径任一相等即视为工作区条目；对不存在或无法 `realpath` 的非工作区历史条目捕获 `ENOENT` 并回退到词法比较，不影响其他条目。命中后用 `{ path: this.file, content: this.cached }` 替换，`cached` 为空时删除全部命中项。同步更新 `DESIGN.md` 7.3 说明词法与真实路径都参与识别。增加符号链接工作区下 `AGENTS.override.md` 被替换、缺失 `AGENTS.md` 时全部工作区项被删除、重复加载不追加多余项的测试，并把 pi 测试的 `cwd` 设为符号链接路径。
- 置信度：high

### 53. [Medium] 排队摘要失败时旁观缓冲区已清空且不恢复
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/dispatch.ts:78-85,107-140,486-521`
- 问题：`TurnQueue.takeNext()` 在组成消息批次时立即调用 `this.takeObserved(thread)`，`takeObserved` 删除并返回该会话串的旁观缓冲区。摘要失败分支在 `dispatch.ts:486-495` 确认触发消息并调用 `finish()` 后返回，没有把 `batch.observed` 放回；只有 `!pi` 分支调用 `queue.restore(batch)`。
- 预期行为与依据：`DESIGN.md` 7.2 规定摘要失败时本轮回合确认、不派发给 agent；旁观缓冲区在派发给 agent 或插入时交给模型后清空，摘要失败未派发时旁观消息必须保留给后续回合，并保持 `observe_limit` 限制。
- 实际行为：摘要失败后 `batch.observed` 被丢弃，触发消息已确认，旁观消息在 `observe()` 时已确认，后续回合的 `<observed>` 缺少这些旁观上下文，gateway 不会补发。
- 证据：`extensions/bearbot-im/src/dispatch.ts:134,137-140,486-495,516-521`；`extensions/bearbot-im/src/dispatch.ts:92-98` 的 `restore`；`extensions/bearbot-im/test/e2e.test.ts:577-605` 只断言摘要失败提示与后续排队消息，未断言旁观消息可见。
- 影响：群聊中排队消息超过 `queued_summary_after` 且摘要模型调用失败时，该会话串最近的旁观消息永久丢失，后续回合模型无法看到失败回合前后其他成员的上下文。
- 最佳修复方案：在 `TurnQueue` 增加 `restoreObserved(thread: string, observed: string[]): void`，把 `[...observed, ...current]` 按 `observeLimit` 截取最新条目写回 `observedByThread`；`observeLimit === 0` 时清空并删除映射，避免 `slice(-0)` 保留全部条目。现有 `restore(batch)` 复用该辅助方法。`dispatch.ts:491-495` 的摘要失败分支在 `ack.complete(turn.seqs)` 与 `finish()` 之前调用 `this.deps.queue.restoreObserved(batch.thread, batch.observed)`，保持触发消息已确认且不重新派发。更新 `DESIGN.md` 7.2 的摘要失败旁观保留说明。增加摘要失败后下一轮 `<observed>` 包含失败前旁观消息、与失败期间新旁观消息顺序正确且不超过 `observe_limit` 的测试，并覆盖 `observe_limit = 0`。
- 置信度：high

### 54. [Medium] gateway hello 响应经微任务生效，同一数据块中的后续通知被旧快照覆盖
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/gateway-client.ts:241-255,275-322`；`extensions/bearbot-im/src/bridge.ts:406-412,432-445`；`gateway/src/bridge-server.ts:248-249`
- 问题：`GatewayClient` 在 `send(\"hello\").then(...)` 的微任务回调中设置 `helloDone` 并发出 `hello` 事件；`onData()` 在同一同步循环中对后续通知行调用 `onNotification()`，其监听函数同步更新 `Bridge` 状态；随后微任务中的 `onHello()` 用 hello 响应携带的旧快照赋值 `admins`、`classifierSettings`、`self` 与 `bindings`。
- 预期行为与依据：`DESIGN.md` 6.6、8.2 与 8.3 规定通知按 gateway 写入顺序应用，hello 响应之后到达的状态通知在 hello 快照之后生效，最终状态与最后一条通知一致。
- 实际行为：同一 TCP 数据块包含 hello 响应与 `admins.changed`、`classifier.changed` 或 `bindings.changed` 时，通知先同步执行，随后 `Bridge.onHello()` 覆盖状态，并在快照不同时调用 `setBindings` 回退绑定状态；管理员刚开启的 classifier 会回到关闭，成员回合的工具调用可绕过 classifier 检查，直到下一次通知才恢复。
- 证据：`extensions/bearbot-im/src/gateway-client.ts:241-248,277-282,300-301`；`extensions/bearbot-im/src/bridge.ts:407-412,432-445`；`gateway/src/bridge-server.ts:248-249`；现有测试未覆盖同一数据块包含 hello 与通知。
- 影响：重连或启动瞬间的管理员增删、classifier 开关与绑定变化可能被旧快照覆盖，组件状态与 gateway 实际状态不一致，最严重时 classifier 关闭导致工具调用检查被跳过。
- 最佳修复方案：在 `GatewayClient` 中增加 `helloDone` 与 `pendingNotifications` 队列。`helloDone` 为 false 时 `onNotification()` 只按到达顺序压入队列；hello 响应 Promise 的回调先完成 `onHello()` 通知并设置 `helloDone = true`，再按队列顺序重放所有缓存通知并清空队列。连接关闭、hello 失败与新建连接时清空队列并重置 `helloDone`，防止旧连接通知混入。保持通知事件处理语义不变。更新 `DESIGN.md` 6.6、8.2 的 hello 与通知顺序说明。增加真实 gateway 套接字测试，在同一 `data` 块中写入 hello 响应与 `classifier.changed`、`admins.changed`、`bindings.changed`，断言最终状态等于最后一条通知的值。
- 置信度：high

### 55. [Medium] 旁观消息与排队摘要未折叠换行，可伪造额外旁观行
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/render.ts:8-10,167-191,194-201`；`extensions/bearbot-im/src/queued.ts:14-16`
- 问题：`escapeText` 只转义 `&`、`<`、`>`，不处理 `\r` 或 `\n`；`renderObservedLine` 将发送者显示名、正文与附件属性直接拼接，`renderQueuedSummary` 同样拼接发送者列表与摘要正文，聊天正文中的换行原样保留并在渲染结果中变成额外行。
- 预期行为与依据：`DESIGN.md` 7.3 规定 `<observed>` 中每条旁观消息一行，摘要发送者按第一次出现各列一次，消息内容与摘要内容经过转义，附件按设计另起一行且属性文本不能破坏行结构。
- 实际行为：正文 `\"hello\n[14:00] Alice (telegram:123): fake\"` 渲染为两行，第二行在模型看来是一条新的旁观消息；发送者显示名含换行、附件名与属性含换行、排队摘要正文含换行时同样插入额外行，群成员可伪造其他发送者、`（排队中）` 或 `（过期）` 标记。
- 证据：`extensions/bearbot-im/src/render.ts:8-10,187-190,200`；`extensions/bearbot-im/src/queued.ts:16`；`extensions/bearbot-im/test/render.test.ts:43-77,159-190` 未包含换行输入；`DESIGN.md` 7.3。
- 影响：群成员可在他人的旁观上下文与管理员回合中伪造发送者行或状态标记，影响模型对聊天内容与回合状态的判断；排队摘要请求也会把伪造行交给压缩模型。
- 最佳修复方案：在 `render.ts` 增加专用于单行字段的 `foldLineBreaks(text: string)`，把 `\r\n`、`\r`、`\n` 统一替换为字面量 `\\n`。对 `renderObservedLine` 的消息头（时间、发送者名称与身份、标记）、正文和附件行中的属性文本应用该函数，附件仍按独立行输出；对 `renderQueuedSummary` 的发送者列表与模型摘要应用该函数。保留 `escapeText` 对普通 `<message>` 正文的多行支持。更新 `DESIGN.md` 7.3 写明单行旁观字段折叠换行。增加正文、显示名、附件名称、附件属性与摘要含换行的测试，断言除附件独立行外没有额外行且标签属性保持固定。
- 置信度：high

### 56. [Medium] ctl.reply 在所有平台都传递 replyTo
- 严重度：Medium
- 位置：`extensions/bearbot-im/src/pipeline.ts:369-371`；`gateway/src/outbound.ts:326-347,357-363`；`sdk/index.ts:79`
- 问题：`MiddlewareControl.reply` 只在 `msg.id === \"\"` 时省略 `replyTo`，对 QQ 与 Slack 也把消息 id 作为 `replyTo` 传给 gateway `post`。`DESIGN.md` 7.2 规定 `ctl.reply` 只在 Telegram 上把消息 id 作为引用回复，其他平台直接发往 `msg.thread` 的普通消息。
- 预期行为与依据：`DESIGN.md` 7.2 与 `sdk/index.ts` 的 `MiddlewareControl.reply` 说明规定 `ctl.reply(msg, text)` 直接向 `msg.thread` 发送消息，引用行为只适用于 Telegram。
- 实际行为：QQ 上 `ctl.reply` 变成带 `message_reference` 的纯文本引用消息，`findMessage` 找到消息时使用 `row.quoteId` 发送 `postQQMessage` 并输出纯文本 `{ raw }`；Slack 上目标被改为 `<channel>:<msg.id>` 会话串，线程回复和私聊顶层消息被发送到错误目标，查找失败时抛出“找不到要回复的消息”。只有 Telegram 与控制台符合设计。
- 证据：`extensions/bearbot-im/src/pipeline.ts:369-371`；`gateway/src/outbound.ts:326-347,357-363`；`gateway/src/bridge-server.ts:265-285`；`sdk/index.ts:79`；`DESIGN.md` 7.2。
- 影响：扩展在 QQ 与 Slack 中使用 `ctl.reply` 时，消息格式、目标会话与发送结果随平台错误变化，Slack 回复进入新会话串或发送失败，QQ 消息变成引用纯文本。
- 最佳修复方案：将 `extensions/bearbot-im/src/pipeline.ts:370` 的条件改为 `msg.platform === \"telegram\" && msg.id !== \"\"`，其他平台仅发送 `target: msg.thread` 与 `markdown`。同步在 `DESIGN.md` 7.2 与 `sdk/index.ts` 注释明确仅 Telegram 附加 `replyTo`。增加 QQ、Slack、Telegram 三个平台的 `ctl.reply` 测试：QQ 发送普通 markdown 到 `msg.thread`，Slack 发往原会话串且不因查找失败拒绝发送，Telegram 保留引用回复。
- 置信度：high

#### SDK 与恢复

### 57. [Medium] pi.events 处理函数异常被文档描述为只写 stderr 且不产生诊断
- 严重度：Medium
- 位置：`skills/bearbot-extension-dev/SKILL.md:144`；`DESIGN.md:124`；依据 `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js:454-474`；`runner.js:205-208,500-507`；`rpc-mode.js:281-283`；`extensions/bearbot-im/src/bridge.ts:645-656`
- 问题：技能文档称 `pi.events.on` 处理函数异常只写到 stderr、不会成为诊断；`DESIGN.md` 2.1 节也保留“写到 stderr，不产生 `extension_error`”的描述。pi 1.10.0 实际通过 `reportingHandler` 捕获同步异常与返回的被拒绝 Promise，并调用 `runtime.reportError`。
- 预期行为与依据：`DESIGN.md` 7.8 规定 `extension_error` 作为 `error` 诊断转发给管理员；事件处理函数异常由 pi 捕获后上报 `extension_error`，`event` 为 `events:<事件名>`，进入 `bearbot-im` 诊断。
- 实际行为：`loader.js:454-474` 用 `reportingHandler` 包装 `pi.events.on` 的回调，异常经 `runtime.reportError({ extensionPath, event: \`events:${channel}\`, error, stack })` 进入 `extension_error`；daemon `process.go:85-92` 转发该事件，`bridge.ts:645-656` 记为 `error` 诊断。文档描述与此相反。
- 证据：`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js:454-474`；`runner.js:205-208,500-507`；`agent-session.js:2832-2836,2880-2886`；`rpc-mode.js:281-283`；`daemon/internal/agent/process.go:85-92`；`extensions/bearbot-im/src/bridge.ts:645-656`；`skills/bearbot-extension-dev/SKILL.md:144,224` 与 `DESIGN.md:124,1471`。
- 影响：扩展作者误判事件处理函数异常的可见性，忽略已产生并会通知管理员的诊断，或采用错误异常处理方式；技能文件前后结论冲突。
- 最佳修复方案：将 `skills/bearbot-extension-dev/SKILL.md:144` 改为“`pi.events.on` 处理函数抛出的同步异常或被拒绝的 Promise 由 pi 捕获，作为 `extension_error`（`event` 为 `events:<事件名>`）上报并进入诊断；处理函数需要可读错误说明时自行捕获并用 `diagnostic()` 补充信息”。同步修改 `DESIGN.md:124` 删除“写到 stderr，不产生 `extension_error`”的描述，改为上述规则。检索其余技能与提示词，确认无相同错误表述。
- 置信度：high

### 58. [Medium] ctx.reload 被描述为不会读取修改后的扩展代码
- 严重度：Medium
- 位置：`skills/bearbot-extension-dev/SKILL.md:230`；依据 `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:768-771`；`rpc-mode.js:271-273`；`agent-session.js:3159-3195`；`resource-loader.js:378-382,432-435`；`loader.js:94-98,508-537`；`daemon/internal/layout/env.go:86,116`
- 问题：技能文档把“进程内重新加载不会读取修改过的扩展代码”作为禁止 `ctx.reload()` 的原因。pi 1.10.0 的 `ctx.reload()` 清除扩展缓存并用 `moduleCache: false` 的 jiti 重新加载模块，agent 环境设置 `JITI_FS_CACHE=false`，修改后的源码会被重新读取并执行。
- 预期行为与依据：`DESIGN.md` 1335 行附近与 `bridge.ts:874-876` 说明 `ctx.reload()` 会读取修改后的扩展代码并绕过检查与快照；文档必须准确说明风险并继续禁止调用。
- 实际行为：`ctx.reload` 调用 `reloadHandler`，RPC 模式绑定到 `session.reload()`，`_resourceLoader.reload()` 清空扩展缓存并重新加载，加载失败的扩展被静默跳过；技能第 230 行描述与实际行为相反。
- 证据：`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:768-771`；`rpc-mode.js:271-273`；`agent-session.js:3159-3195`；`resource-loader.js:378-382,432-435`；`loader.js:94-98,508-537`；`daemon/internal/layout/env.go:86,116`；`skills/bearbot-extension-dev/SKILL.md:230`；`DESIGN.md:132,110,1335`；`extensions/bearbot-im/src/bridge.ts:874-876`。
- 影响：扩展作者低估 `ctx.reload()` 的风险，调用后会把未经检查与快照的扩展示意代码直接加载到运行中的进程，绕过 self-modification 流程。
- 最佳修复方案：将 `skills/bearbot-extension-dev/SKILL.md:230` 改为：“不要调用 `ctx.reload()`、`ctx.newSession()`、`ctx.switchSession()`、`ctx.fork()`。`ctx.reload()` 会清除扩展缓存并重新读取、执行修改后的扩展代码，绕过检查和快照；加载失败的扩展会被静默跳过且错误不会报告。改动一律通过检查与 `bearbot_apply` 生效。”保持设计文档已有说明，不修改代码。
- 置信度：high

### 59. [Medium] 试运行拒绝方法列表和拒绝方式在两份技能文档中与实现不一致
- 严重度：Medium
- 位置：`skills/bearbot-middleware/SKILL.md:243`；`skills/bearbot-extension-dev/SKILL.md:228`；依据 `extensions/bearbot-im/src/bridge.ts:754-814`；`sdk/index.ts:228-237`；`extensions/bearbot-im/src/trial.ts:5-15`；`DESIGN.md:1488`
- 问题：`bridge.ts` 中 `prompt`、`post`、`edit`、`delete`、`react`、`history`、`user`、`avatar` 都是异步方法，试运行中 `assertNotTrial` 抛出错误使调用返回被拒绝的 Promise；`bindings`、`isAdmin` 为同步方法直接抛出错误。中间件技能遗漏 `user`、`avatar`，两份技能均把全部方法写成直接抛出错误，并省略错误文本中的方法名后缀。
- 预期行为与依据：`DESIGN.md` 7.8 与 `trial.ts:5-15` 规定试运行中异步方法返回被拒绝的 Promise，错误为“试运行中不能调用（<方法名>）”，同步方法直接抛出错误，注册类方法照常工作。
- 实际行为：中间件技能只列出 `post`、`edit`、`delete`、`react`、`history`、`prompt`、`bindings`、`isAdmin`；两份技能统一写成抛出错误，未区分异步拒绝与同步抛出，未写方法名后缀；`pi-rpc.test.ts` 已分别用 `.then` 与 `try/catch` 覆盖全部方法，包括 `user`、`avatar`。
- 证据：`extensions/bearbot-im/src/bridge.ts:754-814`；`sdk/index.ts:228-237`；`extensions/bearbot-im/src/trial.ts:5-15`；`DESIGN.md` 1488 行附近；`extensions/bearbot-im/test/pi-rpc.test.ts:26-41,154-158`。
- 影响：扩展作者遗漏 `user`、`avatar` 的试运行保护，或在启动阶段按同步异常处理异步拒绝，产生未处理 Promise 拒绝并导致试运行失败。
- 最佳修复方案：将两份技能中的说明统一为：“试运行中 `post`、`edit`、`delete`、`react`、`history`、`user`、`avatar`、`prompt` 返回被拒绝的 Promise，`bindings`、`isAdmin` 直接抛出错误，错误文本为‘试运行中不能调用（<方法名>）’；注册类方法照常工作。启动阶段先检查 `bearbot.trial`，对返回 Promise 的方法使用 `await` 或 `.catch` 处理拒绝。”更新 `skills/bearbot-middleware/SKILL.md:243` 与 `skills/bearbot-extension-dev/SKILL.md:228`，保留 `pi-rpc.test.ts` 现有覆盖，并补充一条断言同步抛出与 Promise 拒绝差异的测试。
- 置信度：high

### 60. [Medium] 快照恢复后执行 npm 的条件在技能文档中遗漏锁文件
- 严重度：Medium
- 位置：`skills/bearbot-extension-dev/SKILL.md:93,269`；`skills/bearbot-recovery/SKILL.md:118`；依据 `daemon/internal/snapshot/helper.go:499-535`；`daemon/internal/snapshot/snapshot.go:1006-1008,1041-1048`；`DESIGN.md:785`
- 问题：三份技能说明只把 `package.json` 有变化列为恢复后执行 npm 的条件；实现中 `depFiles` 包含 `package.json`、`package-lock.json`、`npm-shrinkwrap.json`，任一文件有变化且恢复后目录仍有 `package.json` 时触发 npm。
- 预期行为与依据：`DESIGN.md` 5.9 与 `helper.go:499-535` 规定恢复后目录存在 `package.json`，且 `package.json`、`package-lock.json` 或 `npm-shrinkwrap.json` 相对当前内容有变化时，daemon 在该目录以 bearbot 身份执行 `npm ci`（存在 lock 文件时）或 `npm install`；目录已无 `package.json` 时不执行。
- 实际行为：仅恢复或删除锁文件时 daemon 仍执行 `npm ci` 或 `npm install`，安装失败使普通快照恢复返回错误，并在回滚中进入维护状态；技能文档未告知这一点。
- 证据：`daemon/internal/snapshot/helper.go:499-535`；`daemon/internal/snapshot/snapshot.go:1006-1008,1041-1048`；`daemon/internal/snapshot/snapshot_test.go:489-540`；`skills/bearbot-extension-dev/SKILL.md:93,269`；`skills/bearbot-recovery/SKILL.md:118`；`DESIGN.md` 5.9、929 行附近。
- 影响：agent 与 recovery 低估恢复后 npm 安装的触发范围；仅改锁文件时安装失败会使恢复失败并可能触发维护状态。
- 最佳修复方案：将三处统一改为：“恢复后目录中仍有 `package.json`，并且 `package.json`、`package-lock.json` 或 `npm-shrinkwrap.json` 相对当前内容有变化的每个目录，由 daemon 执行 `npm ci`（存在 lock 文件时）或 `npm install`。”在 `skills/bearbot-extension-dev/SKILL.md:93` 描述快照内容时同时列出 `npm-shrinkwrap.json`。检索 `README.md`、`skills/bearbot-middleware/SKILL.md` 与提示词，确认无相同遗漏需要同步。
- 置信度：high

#### 部署与文档

### 61. [Medium] CI 镜像工具校验脚本无法检出断言失败，正向检查调用了包装脚本拒绝的选项
- 严重度：Medium
- 位置：`.github/workflows/ci.yml:58-77`；`container/apt-wrapper:18-21,74-107`；`Dockerfile:59-75`
- 问题：CI 的 `docker run … /bin/sh -c '…'` 内层脚本没有启用失败即退出；正向 `test` 失败后脚本继续执行，最终由 `jq --version` 以状态 0 结束。第 60 行的正向检查执行 `apt-get --version`，而 `apt-wrapper` 的参数解析遇到 `--version` 命中 `-*` 分支并调用 `reject_option` 退出 2，正向断言必然失败却不影响步骤结果。
- 预期行为与依据：CI 镜像任务必须确认 `pi --version` 为 `1.10.0`，并确认 `bearbot` 用户经免密 sudo 正常运行 `/usr/local/bin/apt-get` 包装脚本；任一正向断言或拒绝性检查失败时步骤失败；`apt-wrapper` 只允许列出的包管理调用，其他参数以状态 2 拒绝。
- 实际行为：第 59、60 行失败后脚本继续执行，由第 77 行返回 0；第 60 行调用被包装脚本以状态 2 拒绝；第 61-76 行的拒绝性检查使用显式 `exit 1`，继续有效。镜像中 pi 版本错误、sudoers 规则缺失或包装脚本不可执行时 CI 仍通过。
- 证据：`.github/workflows/ci.yml:58-77`；`container/apt-wrapper:18-21,74-107`；`Dockerfile:59-75`。
- 影响：镜像级工具校验失效，pi 版本、sudoers 与包装脚本配置错误会随镜像发布。
- 最佳修复方案：在 `.github/workflows/ci.yml:58` 的内层脚本开头加入 `set -eu`。将第 60 行改为以 `bearbot` 身份经 `sudo -n` 无参数运行 `/usr/local/bin/apt-get`，捕获合并的标准输出与标准错误，在 `set -e` 下用 `status=0; out=$(...) || status=$?` 接收预期非零状态，断言 `status` 为 2 且输出以 `apt wrapper: usage: apt-get` 开头。把 `apt-get --version` 加入第 61-76 行的拒绝性检查列表，保留现有拒绝性检查。随后在 CI 中运行该步骤验证任一断言失败会终止脚本。
- 置信度：high

### Low

#### daemon 生命周期

### 62. [Low] 维护钩子继承可取消的生命周期上下文，停止信号会中断 on_enter 与 on_exit
- 严重度：Low
- 位置：`daemon/internal/incident/hooks.go:34-46`；`daemon/internal/incident/incident.go:622,643`；`daemon/internal/proc/run.go:99-139`；`daemon/cmd/bearbotd/run.go:285-293`
- 问题：`RunHooks` 把调用者传入的生命周期 `ctx` 直接交给 `proc.Run`；维护钩子来自生命周期协程，收到停止信号后 `cancelLife()` 使 `proc.Run` 选择 `ctx.Done()`、调用 `KillTree` 并返回上下文错误，`RunHooks` 只记录日志继续下一条，后续命令启动后立即被杀死。
- 预期行为与依据：`DESIGN.md` 5.8 与 `config/bearbot.example.toml:99` 规定 `on_enter`、`on_exit` 的每条命令按顺序执行，每条最长运行 `hook_timeout`，失败、无法启动或超时只记录日志并继续后续命令；daemon 停止不应提前终止当前与后续命令。
- 实际行为：停止信号后当前钩子可能执行一部分即被 `KillTree` 终止，后续钩子仍启动并立即取消；维护状态标记已经持久化，重启后不会补执行这些钩子，`state.json` 与外部系统状态不一致。
- 证据：`daemon/internal/incident/hooks.go:43`；`daemon/internal/proc/run.go:127-138`；`daemon/internal/incident/incident.go:622,643`；`daemon/cmd/bearbotd/run.go:288-293`；`DESIGN.md` 5.8；`config/bearbot.example.toml:99`。
- 影响：维护期间依赖 `on_enter`/`on_exit` 执行的外部清理、通知或准备动作在 daemon 停止时被部分执行或跳过，外部系统留下与 daemon 状态不一致的结果。
- 最佳修复方案：在 `RunHooks` 中为每条命令使用 `proc.Run(context.WithoutCancel(ctx), ...)` 或单独构造的不受停止信号取消的上下文，单条命令执行上限继续由 `proc.RunSpec.Timeout` 的 `hook_timeout` 控制并保留 `TimedOut` 结果；让关闭流程在 `cancelLife()` 后继续等待当前钩子按该上限执行结束，`run.go:289-293` 已等待 `supDone`。同步在 `DESIGN.md` 5.8 写明 daemon 停止时维护钩子仍按 `hook_timeout` 完成且总等待时间上限为剩余命令数乘以 `hook_timeout`。增加父上下文取消时慢速钩子仍完成到自身超时、后续钩子继续执行的测试，以及 `SIGTERM` 发生在 `on_exit`/`on_enter` 期间的真实进程测试。
- 置信度：medium

#### 快照与配置

### 63. [Low] DESIGN 5.9 的摘要控制字符限制与实现和测试冲突
- 严重度：Low
- 位置：`daemon/internal/snapshot/snapshot.go:359-394,721-751`；`daemon/internal/snapshot/snapshot_test.go:544-620`；`daemon/internal/wire/wire.go:210-222`；`DESIGN.md:675,770`
- 问题：`DESIGN.md:770` 写明“摘要不能包含控制字符”；`DESIGN.md:675`、`CheckSummary`、`RecoveryReport.Validate` 与测试只禁止 NUL，`TestSummaryControlCharacters` 明确要求保留 `\u001e` 与 `\u001f`，`TestTrailerLikeSummary` 要求支持多行摘要并隔离伪 trailer 解析。
- 预期行为与依据：`DESIGN.md` 5.6 与 5.9 对摘要字符限制保持一致；实现与测试的既定语义是摘要只禁止 NUL，其他控制字符与换行原样保留，git 取首行或首段作为标题，daemon 在提交说明末尾追加独立 trailer 段落，摘要中的伪 trailer 不影响解析。
- 实际行为：`CheckSummary` 只检查 `strings.ContainsRune(summary, 0)`，`Message.text` 仅额外检查 `Requester`/`Thread` 的 `\r\n\0`，多行摘要进入完整提交说明，`snapshot list`/`describe` 通过 `%s` 只返回第一段；DESIGN 5.9 写有更严格规则，与实现及两项测试矛盾。
- 证据：`daemon/internal/snapshot/snapshot.go:359-394,721-751`；`daemon/internal/snapshot/snapshot_test.go:544-592`；`daemon/internal/snapshot/snapshot_test.go:594-620`；`daemon/internal/wire/wire.go:214-220`；`DESIGN.md:675,770`。
- 影响：文档误导后续实现与审计；按文档收紧校验会破坏现有测试与多行摘要支持。
- 最佳修复方案：修改 `DESIGN.md:770` 的规则为摘要只禁止 NUL 字符，其他控制字符与换行原样进入提交说明并由 git 取首行或首段作为标题；daemon 在提交说明末尾写入独立的 `Bearbot-Requester`/`Bearbot-Thread` trailer 段落，摘要中的伪造 trailer 段落不参与解析。保持 `CheckSummary`、`RecoveryReport.Validate` 与现有测试不变，同步检查 DESIGN 5.6 的对应文字与新规则一致。
- 置信度：high

### 64. [Low] 配置变量展开错误打印从 ${ 到值末尾的原始内容，可能泄露凭据
- 严重度：Low
- 位置：`daemon/internal/config/config.go:402-423,428-458,487-506`；`daemon/cmd/bearbotd/main.go:110-113`
- 问题：`Expand` 在 `rest[i:]` 无法匹配引用或匹配位置不为 0 时返回 `fmt.Errorf(\"%s：无效的变量引用 %q（格式为 ${变量名}）\", key, rest[i:])`，`%q` 会把从 `${` 开始到整个配置值末尾的内容转义后写入错误。`expandAll` 将该函数用于 `[vault] upstream_proxy`、平台 token、三个 env map 与 `[maintenance]` 命令，错误随 daemon 启动写入 stderr 与日志。
- 预期行为与依据：`DESIGN.md` 12 节与 `VAULT_DESIGN.md` 7.4、8.1 要求 `upstream_proxy` 校验错误不回显密码，配置值中的真实凭据不得写入错误输出或日志；无效引用错误应只指出配置键与引用格式问题。
- 实际行为：`upstream_proxy = \"http://user:sec${ret@host:3128\"` 或 `KEY = \"secret${bad\"` 的错误包含 `\"${ret@host:3128\"`、`\"${bad\"` 等原始剩余内容，并写入 stderr 或日志；现有 `config_test.go:465-483` 只检查不含 `supersecret`，未覆盖含 `${` 的路径。
- 证据：`daemon/internal/config/config.go:402-414,428-435,448-458,487-495,506`；`daemon/cmd/bearbotd/main.go:110-113`；`daemon/internal/config/config_test.go:307-308,465-483`；`DESIGN.md:2170`；`VAULT_DESIGN.md:326,342`。
- 影响：配置值中出现无效 `${` 时，密码或令牌后缀被写入容器日志或管理员终端 stderr，违反不回显代理密码与凭据不写入日志的约定；触发需要配置值包含该序列。
- 最佳修复方案：将 `daemon/internal/config/config.go:414` 的错误改为 `return \"\", fmt.Errorf(\"%s：无效的变量引用（格式为 ${变量名}）\", key)`，不包含 `rest[i:]` 或任何原始值；缺失环境变量错误保持只包含变量名。在 `daemon/internal/config/config_test.go` 增加包含 `secret${bad` 的 `[vault] upstream_proxy` 与 `[agent.env]` 用例，断言错误包含配置键与“无效的变量引用”，且不包含任何测试秘密片段；保留现有 `bad reference` 与 `unterminated reference` 断言。
- 置信度：high

### 65. [Low] 位置检查对 locationDirs 使用跟随符号链接的 os.Stat，部分同名符号链接漏报
- 严重度：Low
- 位置：`daemon/internal/check/check.go:101-102,108-139`；`daemon/internal/check/check_test.go:97-132`
- 问题：`CheckLocation` 对 `locationDirs`（`extensions`、`skills`、`prompts`）使用跟随符号链接的 `os.Stat`：指向普通文件的同名符号链接因 `!info.IsDir()` 被 `continue` 跳过，指向空目录的符号链接因 `Readdirnames(1)` 返回 `io.EOF` 且 `len(names)==0` 不报违规，悬空符号链接因 `os.ErrNotExist` 被当作不存在跳过。
- 预期行为与依据：`DESIGN.md` 5.6 第 1 步与 9.1 规定 `/bearbot/profile/agent/` 中存在 `extensions/`、`skills/`、`prompts/`（包括同名的符号链接）时位置检查失败并列出路径；只允许条目不存在或为真实空目录。`locationFiles` 已使用 `os.Lstat` 正确拒绝同名符号链接。
- 实际行为：只有指向非空目录的符号链接会被记录违规；指向普通文件、空目录和不存在目标的同名符号链接通过位置检查。
- 证据：`daemon/internal/check/check.go:101-102,108-139`；`daemon/internal/check/check_test.go:97-132` 只验证 `SYSTEM.md` 符号链接；`DESIGN.md` 5.6、9.1。
- 影响：agent 在 profile 留存的同名符号链接不被报告，检查规则与设计不一致；指向普通文件或空目录的链接会使 pi 处理 profile 扩展位置时遇到类型异常，最坏情况导致启动异常或绕过检查加载错误路径。
- 最佳修复方案：把 `locationDirs` 循环先用 `os.Lstat` 检查条目：返回 `os.ErrNotExist` 时继续；`ModeSymlink` 非零时无论目标是否存在都记录违规；真实目录才用 `Readdirnames(1)` 判断非空并记录非空目录违规；其他非目录类型记录违规。条目访问错误按第 3 条的方式记录为检查失败违规。同步在 `DESIGN.md` 5.6 写明使用 `os.Lstat`。增加指向普通文件、空目录、不存在目标和普通非空目录的符号链接测试，断言前三种及非空目录都失败，普通空目录与条目不存在通过。
- 置信度：high

#### 进程与接口

### 66. [Low] 无订阅者时 LogWriter 丢弃半行前缀，后续订阅收到空行或残行
- 严重度：Low
- 位置：`daemon/internal/proc/logs.go:35-59,150-166,189-209,263-313`；`daemon/internal/proc/proc.go:319-328`
- 问题：`deliver` 在 `len(w.subs)==0` 时执行 `w.carry = w.carry[:0]` 并返回，丢弃未换行行的前缀；订阅建立后下一段内容直接与空 `carry` 拼接，后半段被当作完整行投递，若下一段以换行开始则投递空字符串。旧订阅存在时写入的半行残留在 `carry`，旧订阅关闭后新订阅可收到包含订阅前内容的整行。
- 预期行为与依据：`logs.go:189` 的 `Subscription` 注释与 `DESIGN.md` 5.11 规定订阅只接收 `Subscribe` 之后写入的完整行，输出与日志文件真实完整行一致。
- 实际行为：无订阅者时写入 `\"abc\"`（无换行），随后订阅并写入 `\"def\\n\"`，订阅收到 `\"def\"`；下一写入为 `\"\\n\"` 时订阅收到空行；旧订阅关闭后新订阅补全旧半行时收到包含订阅前字节的整行。`Ring` 独立维护 `partial`，与订阅和文件输出不一致。
- 证据：`daemon/internal/proc/logs.go:150-166,189`；`daemon/internal/proc/logs.go:35-59`；`daemon/internal/proc/proc.go:319-328` 的 64 KiB 分块写入；`daemon/internal/proc/logs_test.go:37-100` 只从订阅建立后写入。
- 影响：在写入进行到行中间时启动 `logs ... -f` 会输出缺少前缀的残行或空行，订阅切换期间历史半行进入新订阅流。
- 最佳修复方案：在 `LogWriter` 中维护 `inLine bool` 与有上限的 `carry` 字节切片（上限取 `MaxRingLineBytes`），无订阅者时清空 `carry` 内容但保留 `inLine` 状态；`Subscribe` 在 `inLine` 为真时为该订阅设置 `skipUntilNewline = true`，下一次完整行只更新状态并清空该标记，不投递给该订阅，保证只接收订阅后的完整行。对活跃订阅的 `carry` 设置同一长度上限，超过时丢弃前缀并记录截断标记。该状态与第 20 条的 `SubscribeTail` 统一处理，确保 `TailFile` 输出的末尾未换行半行不会被订阅再次输出残段。更新 `DESIGN.md` 5.11 的订阅起点语义。增加无订阅者写半行后订阅、订阅切换、下一写入以换行开头以及超长无换行输入的测试。
- 置信度：high

#### 凭据库

### 67. [Low] 同一 Basic 头包含多个凭据时，响应清洗只保留一个占位令牌
- 严重度：Low
- 位置：`daemon/internal/vault/snapshot.go:437-461`；`daemon/internal/vault/scanner.go:36-48,479-514`
- 问题：`ReplaceBasicAuthorization` 对同一编码结果 `encoded` 遍历 `local.Names()`，对每个名称调用 `addBasic(encoded, cc.info.Dummy)`，`ReplacedSet.basics` 保存多条相同 `sent`、不同 `dummy` 的记录；`newPatternSet` 按 `string(p.pattern)` 去重，只保留名称排序靠前凭据的占位令牌。
- 预期行为与依据：`VAULT_DESIGN.md` 6.4 要求将通过 `authorization:basic` 实际发往上游的完整 Basic Base64 串加入本次清洗集合，并恢复为其中各凭据对应的原始占位令牌组合。
- 实际行为：用户名与密码位置分别使用凭据 A、B 时，上游收到完整 Base64 串 `base64(realA:realB)`，响应回显该串时只被替换为按名称排序靠前的单个占位令牌，另一个占位令牌消失，响应语义与原请求头不一致。
- 证据：`daemon/internal/vault/snapshot.go:453-457`；`daemon/internal/vault/scanner.go:36-48,483-490,507-511`；`daemon/internal/vault/snapshot_test.go:550-563` 未调用 `CleanBytes` 检查多凭据 Basic 回显。
- 影响：允许的上游回显完整 Basic 凭据串时，返回给 agent 的响应只包含一个占位令牌，另一个凭据的占位令牌丢失。
- 最佳修复方案：把 `basicPattern` 改为保存 `sent` 与 `restored []byte` 两项，`ReplaceBasicAuthorization` 在替换前保存原始解码用户名与密码（含占位令牌），按标准 Base64 编码得到唯一 `restored`，对完整真实编码串只记录一条映射，不再按名称生成多条相同模式记录。`cleanPatterns` 对相同 `sent` 且相同 `restored` 的映射去重；相同 `sent` 出现不同 `restored` 时返回请求处理错误，避免歧义清洗。更新 `VAULT_DESIGN.md` 6.4 的 Basic 清洗恢复规则。增加用户名与密码分别使用两个凭据且响应回显完整 Base64 串的测试，断言返回值为包含两个占位令牌的原始编码串。
- 置信度：high

### 68. [Low] NormalizeHost 接受带正负号和零端口
- 严重度：Low
- 位置：`daemon/internal/vault/types.go:138-164`；`daemon/internal/vault/proto/http1.go:194-224`；`daemon/internal/vault/proto/request.go:469-473`
- 问题：`NormalizeHost` 使用 `net.SplitHostPort` 取出端口后调用 `strconv.Atoi`，只检查 `p < 0 || p > 65535`。`strconv.Atoi` 接受 `+80`、`-0`、`+0`、`0`，这些端口值通过校验并被剥离，主机名保留。
- 预期行为与依据：`VAULT_DESIGN.md` 6.5 要求拒绝主机名中的无效端口；8.1 与配置规则规定合法端口为 1 到 65535 的十进制数字；主机一致性检查与上游请求应基于同一合法主机与端口判断。
- 实际行为：`NormalizeHost(\"example.com:+80\")`、`example.com:-0`、`example.com:0` 都返回 `\"example.com\"` 且无错误，`Host` 头、`:authority` 与 absolute-form 主机名通过一致性检查；`buildUpstreamRequest` 仍把原始 `in.host` 转为 `outReq.Host` 转发，代理与上游对端口的解析可能不同。
- 证据：`daemon/internal/vault/types.go:147-155`；`daemon/internal/vault/proto/http1.go:194-224`；`daemon/internal/vault/proto/request.go:469-473`；`daemon/internal/vault/types_test.go:80` 只覆盖 `abc`、`70000` 等明显无效值。
- 影响：含非规范端口写法的请求通过合法性检查，违反严格解析规则；依赖上游对端口的宽松解析时产生歧义。
- 最佳修复方案：在 `net.SplitHostPort` 后、`strconv.Atoi` 前逐字节验证 `port` 全部为 `'0'` 到 `'9'`，解析后要求 `1 <= p && p <= 65535`，拒绝正负号、零端口与其他字符；再验证主机部分通过 `validHostName`。在 `types_test.go` 增加 `example.com:+80`、`example.com:-0`、`example.com:0`、`example.com:+0` 与超长数字端口测试，断言 `NormalizeHost` 与请求入口均返回错误。
- 置信度：high

### 69. [Low] Store.mutate 提交修改后未重新修正数据库与伴随文件权限
- 严重度：Low
- 位置：`daemon/internal/vault/store.go:42-45,96,103,464,470-509`；`daemon/internal/vault/sqlite.go:94-108`
- 问题：`DESIGN.md` 17.3 规定打开、初始化、修改与关闭后都显式把数据库与存在的伴随文件设为 root 0600；`Store.mutate` 在事务提交后直接返回版本，未调用 `hardenSQLiteFiles`，`Store.Add`、`Update`、`Rotate`、`Remove` 都经过该路径。
- 预期行为与依据：`DESIGN.md` 17.3 要求每次写事务提交后及提交失败释放事务后都修正数据库文件与可能创建的 `-wal`、`-shm` 权限，避免 `umask(0002)` 放宽权限，并返回权限修正错误。
- 实际行为：权限修正只在 `OpenStore`、初始化和 `Store.Close` 时发生；当前未启用 WAL，`-wal`/`-shm` 通常不存在，实际错误权限窗口较小，但与文档“修改后显式修正”的规则不一致。
- 证据：`daemon/internal/vault/store.go:96,103,464,470-508`；`daemon/internal/vault/sqlite.go:94-108`；`daemon/internal/vault/audit.go:257-259` 在审计写入提交后调用了 `hardenSQLiteFiles`；`store_test.go` 只覆盖打开与初始化权限。
- 影响：运行期间数据库权限或伴随文件权限变化时，写操作不会按设计恢复 root 0600，直到关闭或下一次打开。
- 最佳修复方案：在 `Store.mutate` 的 `tx.Commit()` 成功之后调用 `hardenSQLiteFiles(s.path, s.skipOwnerCheck)` 并把错误返回；提交失败并回滚释放事务后同样调用一次并合并错误。在 `DESIGN.md` 17.3 保留并明确该调用点。增加设置 `syscall.Umask(0o002)` 的测试，依次执行 `Add`、`Update`、`Rotate`、`Remove`，每次后检查 `.db` 及存在时的 `-wal`、`-shm` 为 root 0600，非 root 模式检查当前用户可读写且无组或其他写权限。
- 置信度：high

### 70. [Low] NoteVaultSynced 接受更旧版本，vault 重启期间已确认版本可回退
- 严重度：Low
- 位置：`daemon/internal/vault/runtime.go:406-409,762-782,852-867,992-1001`；`daemon/internal/vault/manager.go:182-186,226-239`
- 问题：`Manager.NoteVaultSynced` 只拒绝负版本和大于当前管理版本的版本，随后直接 `m.vaultVersion.Store(version)`。`waitAndInitChild` 在校验 `ready` 后先设置 `r.ready = true`，`supervise` 随后才调用 `m.NoteVaultSynced(version)`；就绪与旧版本记录之间的并发管理操作可能已把 `vaultVersion` 推进到更新版本，旧 `init` 版本随后把它覆盖。
- 预期行为与依据：`DESIGN.md` 17.7 与 `VAULT_DESIGN.md` 5.2 要求快照版本随每次提交单调递增，vault 已确认版本只能前进，重启确认 `init` 版本应在新快照推送前记录，并发确认不得把状态改回旧值。
- 实际行为：vault 重启确认版本 N 并设置 `r.ready = true` 后，并发修改提交并成功推送 N+1，`Manager.mutate` 把 `vaultVersion` 设为 N+1；随后 `supervise` 调用 `NoteVaultSynced(N)`，因 N 不大于当前管理版本 N+1 而成功，把 `vaultVersion` 改回 N。`Status().Synced` 短暂变为 false 并触发多余重推；重推失败时状态持续显示未同步，尽管 vault 实际持有 N+1。
- 证据：`daemon/internal/vault/runtime.go:406-409,859-867,992-1001`；`daemon/internal/vault/manager.go:183-186,226-239`；`runtime.go:1089-1117` 的 `resyncLoop`；现有测试未覆盖重启就绪与并发推送。
- 影响：`vault status` 短暂显示未同步并触发额外快照推送；重试异常时管理员看到的已确认版本与 vault 实际快照不一致。
- 最佳修复方案：在 `Manager` 增加 `advanceConfirmed(version int64)` 单调更新辅助方法：循环读取 `m.vaultVersion`，传入版本小于等于当前值时不回退，版本相等且等于当前管理版本时清理最近同步错误，版本大于当前值且不超过当前管理版本时用 `CompareAndSwap` 写入；`NoteVaultSynced` 与 `Manager.mutate` 的成功确认都调用该方法。调整重启确认顺序，在设置 `r.ready = true` 之前或在同一临界区内先记录 `init` 确认版本，使并发管理推送看到的已确认状态从最新有效版本开始。更新 `DESIGN.md` 17.7 的单调确认规则。增加 `ready` 确认与并发 `Add` 同时发生、随后以旧版本调用 `NoteVaultSynced` 的测试，断言 `Status().VaultVersion` 保持较新版本且 `Synced` 正确。
- 置信度：medium

### 71. [Low] /admin/v1/vault/enabled 不解析请求体，未知字段与非法 JSON 被接受
- 严重度：Low
- 位置：`daemon/internal/api/vault.go:94-97`；`daemon/internal/api/adminsock.go:192`；`daemon/internal/api/vault_test.go:217-223`
- 问题：`adminVaultEnabled` 忽略 `*http.Request`，直接调用 `s.vaultManager()`，没有使用 `decode` 解析请求体。携带 `{\"unknown\":1}` 或损坏 JSON 的 `GET /admin/v1/vault/enabled` 在凭据库启用时直接成功。
- 预期行为与依据：`DESIGN.md` 17.8 与 `DESIGN.md` 5.10.1 的严格请求体约定要求 JSON 接口按字段严格解析，空请求体按 `{}` 处理，未知字段或非法 JSON 返回 400；同组 `adminVaultStatus` 与 `adminVaultHosts` 均调用 `decode(r.Body, &struct{}{})`。
- 实际行为：`adminVaultEnabled` 忽略请求体，`TestVaultEndpointsStrictJSON` 只覆盖 status 与 hosts 的 GET 请求体解析。
- 证据：`daemon/internal/api/vault.go:94-97,251-254,345-348`；`daemon/internal/api/adminsock.go:192`；`daemon/internal/api/vault_test.go:195-224`；`DESIGN.md` 17.8。
- 影响：同一组管理接口的严格解析规则存在例外，错误客户端请求不会被拒绝。
- 最佳修复方案：将 `adminVaultEnabled` 参数改为 `r *http.Request`，在调用 `s.vaultManager()` 之前执行 `decode(r.Body, &struct{}{})`，保留空请求体处理。在 `TestVaultEndpointsStrictJSON` 增加 `GET /admin/v1/vault/enabled` 携带 `{\"unknown\":1}` 与损坏 JSON 的用例，断言返回 400 并包含“请求不是有效的 JSON”；保留 `TestVaultEndpointsUnavailable` 的空请求体断言。
- 置信度：high

### 72. [Low] HTTP/2 的 Expect: 100-continue 由 x/net 消费，417 拒绝检查无法覆盖混合值且文档冲突
- 严重度：Low
- 位置：`daemon/internal/vault/proto/h2.go:109-112`；`node_modules/golang.org/x/net@v0.61.0/internal/httpcommon/request.go:408-412`；`http2/server.go:2212-2226,2477-2481`；`VAULT_DESIGN.md:220`；`DESIGN.md:2579-2580`
- 问题：`golang.org/x/net/http2` 在构造 `http.Request` 时检测到 `100-continue` 标记会删除整个 `Expect` 头并设置 `NeedsContinue`，`handleH2Request` 在 `h2.go:109` 看不到该头，无法对 `Expect: 100-continue, foo` 等混合值执行与 HTTP/1.1 一致的 417 拒绝。`DESIGN.md:2580` 又写成 HTTP/2 出现 Expect 全部返回错误，与 `VAULT_DESIGN.md:220`、`DESIGN.md:2579` 支持 `100-continue` 的规则冲突。
- 预期行为与依据：`VAULT_DESIGN.md` 6.3 与 `DESIGN.md` 17.5 规定 HTTP/1.1 与 HTTP/2 支持 `Expect: 100-continue`，其他 Expect 值返回 417。
- 实际行为：标准客户端发送 `Expect: 100-continue` 时由 `x/net` 自动发送 `100 Continue` 并正常完成请求；`Expect: 100-continue, foo` 也被当作 `100-continue` 处理；`Expect: foo` 在 `h2.go:109` 返回 417，HTTP/1.1 对混合值返回 417。
- 证据：`daemon/internal/vault/proto/h2.go:109-112`；`golang.org/x/net@v0.61.0/internal/httpcommon/request.go:408-412`；`http2/server.go:2212-2226,2477-2481`；`VAULT_DESIGN.md:220`；`DESIGN.md:2579-2580`。
- 影响：`DESIGN.md` 对 HTTP/2 Expect 的描述不成立，混合值在 HTTP/2 与 HTTP/1.1 行为不一致；没有凭据泄露、主机限制绕过或正文处理错误。
- 最佳修复方案：采用 `VAULT_DESIGN.md:220` 的规则，保留 `x/net/http2` 对 `100-continue` 的支持，把 `DESIGN.md:2580` 改为 HTTP/2 拒绝除 `100-continue` 之外的 Expect 值，并说明含 `100-continue` 的 Expect 头由 `x/net` 在进入处理器前消费。在 `h2.go:109` 增加注释说明该分支只处理未被 `x/net` 剥离的 Expect 值。同步在 `VAULT_DESIGN.md` 6.3 写明混合值按 `100-continue` 处理。增加 HTTP/2 测试：客户端带请求体发送 `Expect: 100-continue`，断言收到 100 Continue、请求成功并触发替换；发送 `Expect: foo` 断言返回 417。
- 置信度：high

### 73. [Low] ClientHello 解析接受 Go crypto/tls 拒绝的 SNI 尾点与重复扩展
- 严重度：Low
- 位置：`daemon/internal/vault/proto/tlshello.go:206-352`；`daemon/internal/vault/proto/ca.go:207-215`；`daemon/internal/vault/types.go:135-160`；`daemon/internal/vault/proto/handlers.go:31-52,54-101`
- 问题：`parseClientHelloHandshake` 只对 SNI 与 ALPN 扩展记录重复标记，对其他扩展类型不检查重复；同一 SNI 列表中只取第一个 `host_name`，后续同类型条目被忽略；`normalizeSNI` 调用 `NormalizeHost` 删除 SNI 末尾的点。这些输入会被 Go `crypto/tls` 的 ClientHello 解析拒绝。
- 预期行为与依据：`VAULT_DESIGN.md` 6.1 的协议探测规则规定 ClientHello 解析失败时按原始字节转发；RFC 6066 与 RFC 8446 禁止重复扩展类型、同一 `name_type` 的重复 SNI 条目以及带尾点的 HostName；`VAULT_DESIGN.md` 6.3 与 `DESIGN.md` 17.1 规定只有能完成 `crypto/tls` 握手的匹配 SNI 连接才终止 TLS。
- 实际行为：带重复未知扩展、重复 `host_name` 或 `example.com.` 尾点 SNI 的 ClientHello 在 `httpsHandler.Detect` 返回 true 并进入 `tls.Server`，Go 在 `handshake_messages.go:461-502` 返回解析错误并关闭连接，未按设计原始字节转发；Go 在 `conn.go:1180-1182` 终止握手，`getCertificate` 不会调用，不会签发或缓存叶证书，没有凭据泄露。
- 证据：`daemon/internal/vault/proto/tlshello.go:261,274,288-301`；`daemon/internal/vault/proto/ca.go:207-215`；`daemon/internal/vault/types.go:135-160`；`crypto/tls/handshake_messages.go:461-502`；`crypto/tls/conn.go:1180-1182`；`crypto/tls/handshake_server.go:273`；`daemon/internal/vault/proto/handlers.go:31-52,54-101`；`daemon/internal/vault/proto/tls_raw_test.go:99-163,216-260`。
- 影响：发送这些畸形 ClientHello 且 SNI 命中凭据的客户端无法获得原始字节转发，连接在 TLS 终止路径被关闭；符合规范的客户端不受影响。
- 最佳修复方案：在 `parseClientHelloHandshake` 的扩展循环中使用 `seenExts map[uint16]struct{}` 检查全部扩展类型的重复，重复时返回解析错误；在 SNI 列表循环统计 `name_type == 0` 条目，出现第二个时返回解析错误；在调用 `normalizeSNI` 前检查原始 `name` 以 `.` 结尾并返回解析错误。更新 `VAULT_DESIGN.md` 6.1 将三类输入列入解析失败情形。增加同包与真实连接测试：尾点 SNI、重复 `host_name`、重复未知扩展类型的 `parseClientHelloRaw` 返回错误，`httpsHandler.Detect` 返回 false，`StartProxyFront` 走原始字节转发且回显一致，`ca.leafCacheLen()` 为 0。
- 置信度：high

### 74. [Low] 请求行本身超过上限时连接直接关闭而不返回 431
- 严重度：Low
- 位置：`daemon/internal/vault/proto/http1.go:58-67,84-113,311-323`
- 问题：`readLineLimited` 在单行超过上限时返回 `nil, errHeaderTooLarge`；`readHeaderBlock` 因 `len(line)==0` 且 `len(block)==0` 返回 `nil, errHeaderTooLarge`；`serveH1` 在 `len(block)==0` 分支无条件返回 nil，不写任何响应。431 的写出只在 `len(block)>0` 分支。
- 预期行为与依据：`VAULT_DESIGN.md` 6.5 规定拒绝超过 64 KiB 的请求头，现有拒绝测试验证超大请求头返回 `431 Request Header Fields Too Large`，超长请求行应得到同样响应。
- 实际行为：发送超过上限的请求行时，客户端只看到连接关闭；只有合法请求行已进入 `block` 后发生的超限错误才返回 431。
- 证据：`daemon/internal/vault/proto/http1.go:58-67,84-113,311-323`；`daemon/internal/vault/proto/security_test.go:211-230` 只发送合法请求行加超长头部行。
- 影响：发送超长请求行的客户端得不到明确 431 状态，同一类头部超限请求在不同位置表现不一致。
- 最佳修复方案：在 `serveH1` 的 `err != nil` 分支先判断 `errors.Is(err, errHeaderTooLarge)`，无论 `len(block)` 是否为零都调用 `writeH1Error(bw, http.StatusRequestHeaderFieldsTooLarge)` 并返回；随后保留 EOF、超时与关闭情况下的静默返回和其他错误的 400 处理。增加发送 `GET /<70 KiB> HTTP/1.1\r\nHost: example.test\r\n\r\n` 的测试，断言客户端收到 431 且上游没有收到请求。
- 置信度：high

### 75. [Low] HEAD、204、304 等无正文响应携带不支持 Content-Encoding 时被改成 502
- 严重度：Low
- 位置：`daemon/internal/vault/proto/response.go:28-37,215-222`；`daemon/internal/vault/proto/h2.go:148-154`
- 问题：`handleH1Request` 与 `handleH2Request` 在执行 `bodyAllowed := responseBodyAllowed(...)` 之前就判断 `!cleaning || !codingOK` 并返回 502。HEAD、204、304 与 1xx 响应没有正文，响应头仍按清洗集合处理，却可能因上游保留 `Content-Encoding: br`、zstd 等编码声明被改成 502。
- 预期行为与依据：`VAULT_DESIGN.md` 6.4 将 HEAD、204、304 等无正文响应排除在正文清洗与重编码之外，响应头按清洗集合清洗并保留上游状态码；502 只用于有正文且发生替换时无法解码的响应。
- 实际行为：请求发生替换后，HEAD 或 304 响应带 `Content-Encoding: br` 时，H1 在 `response.go:216-219`、H2 在 `h2.go:150-152` 提前写出 502，原始状态码、响应头及缓存信息全部丢失。
- 证据：`daemon/internal/vault/proto/response.go:28-37,215-222`；`daemon/internal/vault/proto/h2.go:148-154`；`daemon/internal/vault/proto/security_test.go:292-345,347-400`。
- 影响：条件请求、HEAD 探测与 304 缓存刷新在请求发生替换且上游声明不支持编码时失败，客户端收到错误的 502。
- 最佳修复方案：在 H1 与 H2 都先计算 `bodyAllowed := responseBodyAllowed(method, resp.StatusCode)`，再计算 `cleaning`；把不支持编码的 502 条件改为 `bodyAllowed && cleaning && !codingOK`。无正文响应继续执行响应头清洗并保留上游状态码与头。同步在 `VAULT_DESIGN.md` 6.4 明确 502 仅适用于有正文响应。增加 HEAD、204、304 响应携带 `Content-Encoding: br` 且请求发生替换的测试，断言保留原状态码且响应头中的真实凭据已清洗。
- 置信度：medium

### 76. [Low] 响应逐跳头部过滤遗漏 Proxy-Connection
- 严重度：Low
- 位置：`daemon/internal/vault/proto/response.go:121-141,225-244,352-382`；`daemon/internal/vault/proto/h2.go:156-160`；`daemon/internal/vault/proto/request.go:354-364`
- 问题：`responseHopHeaders` 的固定集合包含 `connection`、`keep-alive`、`proxy-authenticate`、`proxy-authorization`、`te`、`trailer`、`transfer-encoding`、`upgrade`，缺少 `proxy-connection`；请求侧 `hopByHop` 已包含 `proxy-connection`。H1 普通响应与 101 升级响应直接按该集合过滤，H2 上游为 HTTP/1.1 时也会复制该头。
- 预期行为与依据：`VAULT_DESIGN.md` 6.4 的逐跳头部处理规则要求代理删除单次连接有效的头部，响应侧 `Proxy-Connection` 不应传给客户端。
- 实际行为：H1 响应复制 `Proxy-Connection: keep-alive` 到 `outHeaders` 并写出，101 升级响应同样保留；`x/net/http2` 上游会自动删除该头，但 `h2.go` 上游为 HTTP/1.1 时会进入转发路径。现有响应头部测试未覆盖该头。
- 证据：`daemon/internal/vault/proto/response.go:121-141,225-244,352-382`；`daemon/internal/vault/proto/h2.go:156-160`；`daemon/internal/vault/proto/request.go:354-364`；`daemon/internal/vault/proto/h2_extra_test.go` 与 `proxy_test.go` 未覆盖。
- 影响：客户端收到 `Proxy-Connection` 后可能把 vault 当作 HTTP 代理调整连接管理，造成连接行为不一致或严格解析报错。
- 最佳修复方案：在 `responseHopHeaders` 固定集合加入 `\"proxy-connection\": {}`，与请求侧逐跳列表保持一致。更新 `VAULT_DESIGN.md` 6.4 的逐跳头部列表。增加 H1 上游响应携带 `Proxy-Connection: keep-alive` 的普通响应与 101 升级响应测试，并增加 H2 下游接 HTTP/1.1 上游响应测试，断言客户端收不到该头且其他端到端头部保留。
- 置信度：high

#### gateway

### 77. [Low] 平台状态时间戳使用 UTC 字符串，与协议规定的本地时区偏移格式不一致
- 严重度：Low
- 位置：`gateway/src/platform-status.ts:75-86`；`gateway/src/time.ts:6-15`；`gateway/src/ctl-server.ts:108`；`gateway/src/repo.ts:71`；`daemon/internal/wire/wire.go:44-50`
- 问题：`StatusRecorder.snapshot()` 用 `d.toISOString()` 生成 `since`、`lastDisconnectAt`、`lastReconnectAt`、`lastErrorAt`，输出 UTC `Z` 形式；`DESIGN.md` 5.10.2 规定协议时间为带本地时区偏移的 ISO 8601，gateway 其余协议时间字段使用 `isoLocal`。
- 预期行为与依据：`DESIGN.md` 5.10.2 与 5.10.3 规定 `StatusInfo` 与 `platforms.status` 的时间使用带本地时区偏移的 ISO 8601，与 `gateway/src/time.ts` 及 daemon `wire.Time` 保持一致。
- 实际行为：上述字段返回 `2026-12-21T08:00:00.000Z` 形式，未使用 `2026-12-21T16:00:00+08:00` 形式；现有 `commands.ts` 与 `adminsock.go` 解析两种格式，显示结果没有差异。
- 证据：`gateway/src/platform-status.ts:76,80-84`；`gateway/src/time.ts:6-15`；`gateway/src/ctl-server.ts:108`；`gateway/src/repo.ts:71`；`gateway/src/bridge-server.ts:371,521`；`daemon/internal/wire/wire.go:44-50`；`daemon/internal/api/adminsock.go:210-218`；`gateway/src/commands.ts:165-175`；`DESIGN.md` 5.10.2、5.10.3。
- 影响：按文档假定本地偏移格式的解析方或字符串比较方得到与协议不一致的格式，现有读取方兼容，影响集中在协议一致性与第三方调用方。
- 最佳修复方案：在 `gateway/src/platform-status.ts` 导入 `isoLocal`，将 `snapshot()` 内 `iso` 改为 `(d: Date | null) => (d ? isoLocal(d) : null)`，保持字段类型不变。在 `gateway/test/platforms.test.ts` 或 `StatusRecorder` 对应测试中断言四个时间字段匹配 `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/`。
- 置信度：medium

### 78. [Low] gateway/package.json 未声明直接导入的 @slack/socket-mode
- 严重度：Low
- 位置：`gateway/src/platforms.ts:5`；`gateway/package.json:12-27`；`package-lock.json:508-518,2143-2155`；`Dockerfile:49-52`；`DESIGN.md:966-968`
- 问题：`gateway/src/platforms.ts:5` 直接导入 `@slack/socket-mode`，`gateway/package.json` 的 `dependencies` 没有该包，当前依赖 npm 工作区提升 `@chat-adapter/slack` 的传递依赖解析到根 `node_modules`，Docker 构建阶段把根 `node_modules` 复制到 `/opt/bearbot/gateway/node_modules`。
- 预期行为与依据：直接导入的运行依赖在 gateway 工作区的 `package.json` 中声明并锁定版本，安装与镜像构建不依赖其他包的传递依赖布局；`DESIGN.md` 6 节的运行时依赖列表包含全部直接依赖。
- 实际行为：`gateway/package.json` 缺少 `@slack/socket-mode`；当前 `package-lock.json` 通过 `@chat-adapter/slack` 的 `^2.0.5` 解析为 2.0.7 并提升到根 `node_modules`，默认镜像可运行；依赖安装布局变化或上游适配器调整依赖后，gateway 启动直接报 `ERR_MODULE_NOT_FOUND`。
- 证据：`gateway/src/platforms.ts:5`；`gateway/package.json:12-27`；`package-lock.json:508-518,2143-2155`；`Dockerfile:49-52`；`DESIGN.md:966-968`。
- 影响：gateway 的直接依赖版本不受自身清单约束，依赖布局变化时在启动阶段失败。
- 最佳修复方案：在 `gateway/package.json` 的 `dependencies` 增加 `\"@slack/socket-mode\": \"2.0.7\"`，运行 npm 重新生成 `package-lock.json`，确认 `packages.gateway.dependencies` 包含该项且 lock 解析版本仍为 2.0.7；在 `DESIGN.md` 6 节运行时依赖列表补充 `@slack/socket-mode`。执行 `npm ci`、`npm run build -w gateway` 与 `npm run typecheck -w gateway` 验证。
- 置信度：high

### 79. [Low] Markdown 分段时较长关闭代码围栏跨段会在下一段生成空代码块
- 严重度：Low
- 位置：`gateway/src/outbound.ts:89-150`；`gateway/test/split.test.ts:25-37`
- 问题：`fenceAfter` 接受长度大于等于开启围栏的合法关闭行并返回 null，但关闭行无法放入当前段时，`flush()` 把 `startFence` 设为 `openFence`，随后关闭行被加入新的 `cur`，下一段 `render` 又在关闭行前插入开启围栏，形成空代码块。
- 预期行为与依据：`DESIGN.md` 6.8 的 Markdown 分段规则要求每个分段内保持语法有效，跨段代码块在段尾闭合，下一段从后续内容重新开始，不产生空白代码块。
- 实际行为：`limit = 30`、文本 `\"```\\n\" + \"x\".repeat(22) + \"\\n````\\nnext\"` 的第一段为 `\"```\\n\" + \"x\".repeat(22) + \"\\n```\"`；处理 `\"````\"` 时触发 `flush()`，该行进入第二段，`startFence` 仍为 `\"```\"`，第二段渲染为 `\"```\\n````\\nnext\"`，`next` 落在空代码块之后。
- 证据：`gateway/src/outbound.ts:99-101,103-118,121-135`；`gateway/test/split.test.ts:25-37` 只测试等长三反引号。
- 影响：消息包含更长的合法关闭围栏并触发 Telegram 4096 或 Slack 12000 字符分段时，分段后的 Markdown 出现空代码块并改变后续显示格式，文字内容不丢失。
- 最佳修复方案：在 `splitText` 循环中识别当前行是否为 `openFence` 的有效关闭行；关闭行无法放入当前段时，先用当前 `openFence` 调用 `flush()` 关闭本段，消费该关闭行并同时清空 `startFence` 与 `openFence`，不把关闭行加入下一段；关闭行能放入当前段时按现有逻辑保留。更新 `gateway/src/outbound.ts` 注释与相关测试。增加三个反引号开启、四个反引号关闭恰好跨段，以及五个反引号开启、更长关闭行的测试，断言每段围栏成对且下一段没有空代码块。
- 置信度：high

### 80. [Low] 已知选项名作为选项值时被误判为缺少参数
- 严重度：Low
- 位置：`gateway/src/commands.ts:97-119,323-331`；`gateway/test/gateway.test.ts:889-896`
- 问题：`parse` 将 `parseArgsStringToArgv` 得到的词列表交给 `yargs-parser`，配置 `narg: 1` 时下一个词恰为已知选项名会被 `yargs-parser` 当作新选项，合法参数被判为缺少值。
- 预期行为与依据：`DESIGN.md` 6.7 规定 `--trigger`、`--prefix`、`--reply`、`--interrupt` 各自取后面的一个词作为值，以 `-` 开头的值也作为值处理；`/bb attach --prefix --reply` 应把 `--reply` 作为 `prefix` 的值。
- 实际行为：`attach --prefix --reply` 报 `Not enough arguments following: reply`，`attach --prefix --reply each` 报 `Not enough arguments following: prefix` 并得到 `reply=\"each\"`，`attach --trigger prefix --prefix --reply` 报 `--reply` 缺少值；使用 `--prefix=--reply` 可绕过，文档未说明差异。
- 证据：`gateway/src/commands.ts:98-111,325-327`；`gateway/test/gateway.test.ts:889-896` 只覆盖 `--prefix -ai`、缺值、空值与重复选项。
- 影响：管理员无法按文档的空格语法把其他已知选项名作为值传入，少量合法命令失败。
- 最佳修复方案：在调用 `yargs-parser` 前处理 `parseArgsStringToArgv` 的词列表：遇到恰好为 `--trigger`、`--prefix`、`--reply`、`--interrupt` 的 token 且存在下一个 token 时，将两词合并为 `--key=<下一个词>` 的单一 token，即使下一个词以 `-` 开头或本身是已知选项；没有下一个 token 时保留原 token 交由 `yargs-parser` 报告缺少值。重复选项继续由 `yargs-parser` 生成数组供现有重复检查使用，未知选项保持位置参数，已有 `--key=value` 写法继续有效。在 `gateway/test/gateway.test.ts` 增加 `--prefix --reply`、`--trigger prefix --prefix --reply`、`--prefix --reply --reply final` 与 `--prefix=--reply` 的测试。
- 置信度：high

#### bearbot-im

### 81. [Low] Diagnostics 在格式化交付文本前标记已送达，字段类型错误可永久丢失诊断
- 严重度：Low
- 位置：`extensions/bearbot-im/src/bridge.ts:355-358`；`extensions/bearbot-im/src/diagnostics.ts:48-55,92-137`；`extensions/bearbot-im/src/render.ts:8-10`；`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:1136-1170`
- 问题：`bridge.ts:357` 先执行 `markDelivered()`，随后在同一表达式调用 `formatDiagnosticsForTurn(pending)`。参数求值顺序使格式化异常发生时记录已经被写为 `delivered: true`；`Diagnostics` 构造函数只做 `JSON.parse` 并断言为 `DiagnosticRecord`，不验证字段类型，`escapeText` 对非字符串字段调用 `replace` 抛出异常。
- 预期行为与依据：`DESIGN.md` 7.8 与诊断文件规则要求先构造并校验交付文本，成功后再标记送达；诊断文件结构或字段类型损坏时在启动加载阶段失败，进程不启动。
- 实际行为：语法合法但字段类型错误的 `diagnostics.jsonl` 使 `formatDiagnosticsForTurn` 抛出 `TypeError`，`markDelivered()` 已把记录标记送达并原子重写文件，pi 捕获扩展回调异常后回合继续，记录不再出现在后续回合；`null` 或缺少 `delivered` 字段的记录在 `pending()` 中甚至更早抛出。
- 证据：`extensions/bearbot-im/src/bridge.ts:357-358`；`extensions/bearbot-im/src/diagnostics.ts:54,95-107,121-137`；`extensions/bearbot-im/src/render.ts:8-10`；`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:1136-1170`。
- 影响：旧版本格式、手工编辑或损坏的诊断记录永久丢失，管理员与后续回合看不到本应交付的错误；部分字段错误导致每次 `before_agent_start` 抛出异常。
- 最佳修复方案：在 `Bridge.onBeforeAgentStart()` 中先计算 `const content = formatDiagnosticsForTurn(pending)`，成功后调用 `this.diagnostics.markDelivered(pending.map((record) => record.id))`，再返回附带 `content` 的消息。扩展 `Diagnostics` 构造函数：逐条解析后验证对象非 null，`id`、`time`、`source`、`message` 为字符串，`level` 为 `\"error\"` 或 `\"warning\"`，`delivered` 为布尔值，`detail` 缺失或为字符串，拒绝未知字段，不符合时抛出带行号的错误，使进程按 `DESIGN.md` 1477 行附近规则启动失败。同步在 `DESIGN.md` 7.8 写明字段校验与 JSONL 损坏处理。增加语法合法但字段类型错误在构造函数抛出、交付格式化失败不提前标记送达的测试。
- 置信度：high

### 82. [Low] AgentClient.request 遇到非 JSON 响应时外层 Promise 永不结算并产生未处理拒绝
- 严重度：Low
- 位置：`extensions/bearbot-im/src/agent-client.ts:126-155`；`daemon/internal/api/agentsock.go:21-28,55-72`
- 问题：`request()` 在 `readBody(res).then((text) => { ... }, reject)` 的完成回调中直接执行 `JSON.parse(text)`。解析抛出 `SyntaxError` 时，`.then` 返回的派生 Promise 拒绝且没有处理，外层 `new Promise` 既不 `resolve` 也不 `reject`，调用方永久挂起；未处理的拒绝在 Node 26 默认使 agent 进程退出。当前 daemon 所有正常接口和兜底路由都返回 JSON，触发限于 HTTP 层错误、路径清理重定向 HTML、代理或未来不兼容响应。
- 预期行为与依据：`DESIGN.md` 8.2 与 8.3 规定 daemon 请求失败返回明确错误，任何状态码和非 JSON 响应都必须让 `request()` 以 `AgentApiError` 或普通 `Error` 拒绝，调用方不挂起，也不产生未处理拒绝。
- 实际行为：`JSON.parse` 异常发生于完成回调且不在 `try/catch` 内，回调返回的 Promise 被丢弃，外层请求保持未决；正常 daemon 错误响应为 `writeJSON` 生成的 JSON，当前不会主动触发，路径规范化重定向返回 HTML 时触发。
- 证据：`extensions/bearbot-im/src/agent-client.ts:139-148`；`daemon/internal/api/agentsock.go:21-28,55-72`；`daemon/internal/api/agentsock.go:68-70` 的 `\"/\"` 兜底路由。
- 影响：出现非 JSON 响应时，工具调用、classifier 决策记录、回合结束等请求失去错误结果，默认配置下 agent 进程退出。
- 最佳修复方案：把 `readBody(res).then` 回调改为自包含处理逻辑，全部路径都调用 `resolve` 或 `reject`：先读取 `status = res.statusCode ?? 0`，在 `try/catch` 内执行 `text === \"\" ? undefined : JSON.parse(text)`；解析失败且 `status >= 400` 时 `reject(new AgentApiError(status, \`daemon 拒绝了 ${method} ${path}：HTTP ${status}，响应不是合法 JSON：${text.slice(0, 200)}\`))`；解析失败且状态成功时 `reject(new Error(\`daemon 对 ${method} ${path} 的响应不是合法 JSON：${error.message}\`))`；解析成功时按现有状态码逻辑拒绝 `AgentApiError` 或解析结果 `resolve(parsed as T)`。不给 `readBody(res).then(callback, reject)` 的派生 Promise 承担错误路径。更新 `DESIGN.md` 8.2 的客户端错误说明。增加真实 daemon 路径规范化返回 HTML 重定向时请求以明确错误拒绝、调用方不挂起且不出现未处理拒绝的测试。
- 置信度：medium

### 83. [Low] 管理员错误通知只截断 detail，总长度可超过 1500 字符
- 严重度：Low
- 位置：`extensions/bearbot-im/src/diagnostics.ts:139-143`
- 问题：`formatAdminNotice()` 只对 `record.detail` 执行 `slice(0, 1500)`，随后拼接固定前缀、完整的 `record.source`、完整的 `record.message` 与固定结尾说明，总长度可明显超过 1500；`message` 与 `source` 没有长度限制。
- 预期行为与依据：`DESIGN.md` 7.8 规定发给管理员的通知内容截断到 1500 个字符；完整诊断保存在 `diagnostics.jsonl` 并在下一轮交给 agent。
- 实际行为：带有较长 `detail`、`message` 或扩展来源名称的通知长度超过 1500，可能超出平台消息限制导致发送失败或被平台截断，固定说明与关键信息丢失，同时消耗每小时一次的通知窗口。
- 证据：`extensions/bearbot-im/src/diagnostics.ts:139-143`；`extensions/bearbot-im/test/state.test.ts:123-138` 只测试文件存取与回合内格式。
- 影响：管理员通知可能无法送达或丢失关键说明，完整记录仍留在诊断文件中但通知的固定说明与来源不可见。
- 最佳修复方案：在 `formatAdminNotice()` 中按整条通知 1500 个字符的总预算组装文本，先保留固定前缀、固定结尾说明与截断提示，再为 `source`、`message` 和 `detail` 分配剩余长度；任一字段超长时在该字段末尾添加 `…（已截断）`，最终保证 `notice.length <= 1500`，并保留“完整内容会在下一轮交给 agent”的说明。补充长 `detail`、长 `message`、长 `source` 以及三者同时超长的测试，断言长度不超过 1500 且包含截断说明。
- 置信度：high

### 84. [Low] cloneMessage 只浅拷贝 meta，嵌套对象修改会泄漏到异常快照与后续中间件
- 严重度：Low
- 位置：`extensions/bearbot-im/src/render.ts:68-83`；`extensions/bearbot-im/src/pipeline.ts:295,320-333`；`sdk/index.ts:59`
- 问题：`cloneMessage()` 只执行 `meta: { ...message.meta }`，`meta` 内的嵌套对象和数组仍与原消息及快照共享引用。`pipeline.ts:295` 在调用中间件前保存 `cloneMessage()` 快照，中间件抛出异常时 `middlewareFailed()` 把该快照传给后续中间件；中间件对 `msg.meta.someObject.field` 的修改已经反映在快照中。
- 预期行为与依据：`DESIGN.md` 8.3 规定中间件收到消息副本；中间件抛出异常时，下一中间件收到的消息内容与进入该中间件之前相同，包括嵌套的 `meta` 数据。
- 实际行为：中间件修改嵌套 `meta` 后抛出异常，后续中间件收到修改后的嵌套值；`meta` 类型为 `Record<string, unknown>`，扩展可存放任意嵌套对象。
- 证据：`extensions/bearbot-im/src/render.ts:68-83`；`extensions/bearbot-im/src/pipeline.ts:295,320-333`；`sdk/index.ts:59`；`extensions/bearbot-im/test/pipeline.test.ts:315-336` 只修改 `msg.text`。
- 影响：中间件异常隔离语义失效，嵌套元数据修改泄漏给后续中间件，后续逻辑基于错误状态执行。
- 最佳修复方案：在 `render.ts` 增加 `cloneMetaValue(value: unknown, seen: WeakMap<object, unknown>)`，对普通对象与数组创建新容器并递归复制可枚举属性，使用 `WeakMap` 处理循环引用，函数、原始值与其他非普通对象保持原引用；`cloneMessage()` 使用该函数复制 `meta`。补充中间件修改嵌套对象与数组后抛出异常的测试，断言后续中间件收到修改前的值，原消息与后续订阅者副本也不共享嵌套可变对象。
- 置信度：high

### 85. [Low] btw 子会话创建期间断线不会中止新建会话
- 严重度：Low
- 位置：`extensions/bearbot-im/src/btw.ts:119-158`；`extensions/bearbot-im/src/bridge.ts:413-418`
- 问题：`Btw.answer()` 在 `await createAgentSession(...)` 完成后才执行 `this.running.add(session)`；`abortAll()` 只遍历 `this.running` 中已登记的会话。连接断开发生在会话创建期间时，`abortAll()` 看不到该请求，创建完成后仍执行 `session.prompt()`。
- 预期行为与依据：`DESIGN.md` 7.11 规定 gateway 连接断开时中止全部进行中的 btw 子会话，已断线请求不再发起模型调用，已创建的会话被释放。
- 实际行为：断线发生时请求不在 `running` 集合中，`abortAll()` 无法处理；`await createAgentSession` 返回后会话被加入集合并执行 `session.prompt()`，产生无法送达的模型调用，延迟进程退出与资源释放。
- 证据：`extensions/bearbot-im/src/btw.ts:128-158`；`extensions/bearbot-im/src/bridge.ts:413-418`；`extensions/bearbot-im/test/btw.test.ts` 只测试无 API key 的错误路径。
- 影响：gateway 断开后仍占用子会话与模型请求资源，日志与会话状态中留下无法送达的回答，延迟清理。
- 最佳修复方案：在 `Btw` 中为每个请求创建取消对象并在调用 `createAgentSession()` 之前登记到 `pending: Set<BtwRequest>`；`abortAll()` 标记所有待确认请求 `aborted = true`，并中止已创建的会话；`answer()` 在 `createAgentSession()` 返回后立即检查 `aborted`，已中止时调用 `session.dispose()` 并抛出中止错误，不执行 `session.prompt()`，未中止时把会话登记到 `running`，在 `finally` 中移除。登记到调用 `prompt()` 之间发生的取消通过监听会话启动并调用 `session.abort()` 处理。更新 `DESIGN.md` 7.11 的断线中止说明。增加断线发生在会话创建期间、创建完成后但 `prompt` 尚未运行的测试，断言无模型调用、会话被释放且 `prompt()` 收到中止错误。
- 置信度：high

### 86. [Low] 系统回合 origin 返回 null 时没有记录目标缺失诊断
- 严重度：Low
- 位置：`extensions/bearbot-im/src/bridge.ts:526-539,568-585,624-643,769-778`；`gateway/src/bridge-server.ts:392-410`
- 问题：`Bridge.origin()` 只在 `gateway.request(\"origin\", ...)` 抛出异常时添加 `error` 诊断；gateway 正常返回 `{ target: null }` 时直接返回 null，不记录诊断。applied、incident 与 rollback 系统回合继续运行，`dispatch` 对 `origin === null` 不发送最终回复，管理员和下一轮 agent 看不到目标缺失提示。
- 预期行为与依据：`DESIGN.md` 7.8 在 `bearbot-im` 产生的诊断中明确列出“系统回合取不到回复目标”；没有绑定频道且管理员没有 `notify_thread` 时 gateway 合法返回 null，该情况应记录一条 `error` 诊断说明最终回复不会发送。
- 实际行为：`result.target === null` 作为正常结果返回，`origin()` 无诊断，系统回合静默运行并跳过最终回复；只有请求异常分支记录“无法取得系统回合的回复目标，这一轮的最终回复不会发送”。
- 证据：`extensions/bearbot-im/src/bridge.ts:526-539,568-585,624-626,769-778`；`gateway/src/bridge-server.ts:392-410`；`gateway/test/gateway.test.ts:163,1096` 断言 `origin` 可返回 `{ target: null }`；`extensions/bearbot-im/src/dispatch.ts:769,777`。
- 影响：管理员仅通过 `/bb admin add` 添加且尚未配置接收会话串、也未启用控制台时，应用确认、故障说明或回滚说明系统回合静默运行，管理员与下一轮 agent 都得不到目标缺失的提示，难以发现回复未送达。
- 最佳修复方案：在 `Bridge.origin()` 中调用 `gateway.request` 成功后检查 `result.target === null`，此时新增一条 `source: \"gateway\"`、`level: \"error\"` 诊断，message 为“系统回合取不到回复目标，这一轮的最终回复不会发送”，`detail` 记录 `requesters` 与 `thread` 信息，然后返回 null；保留请求异常分支，两者用 `if/else` 互斥避免重复记录。更新 `DESIGN.md` 7.8 明确正常返回 null 也算目标缺失并记录诊断。增加 applied、incident、rollback 三个入口在 gateway 返回 null 时产生诊断且不发送最终回复的测试。
- 置信度：high

### 87. [Low] 分类器路径解析异常未捕获，模型收到原始 Node 错误且缺少拒绝记录
- 严重度：Low
- 位置：`extensions/bearbot-im/src/classifier.ts:66-74,104-113,304-325`；`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:972-986`；`node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:496-537`
- 问题：`builtinDecision()` 在 try/catch 之外调用 `resolveToolPath(raw, cwd)`，对 `file://bad/path`、`file://host/x`、`file:///%ZZ` 等路径 `fileURLToPath()` 抛出 `ERR_INVALID_FILE_URL_HOST` 或 `URI malformed`。异常经扩展事件处理链到达 `pi-agent-core` 的 `prepareToolCall()`，被转换为带 Node 错误文本的 `isError: true` 工具结果，`Classifier.onToolCall()` 的拒绝记录未执行。
- 预期行为与依据：`DESIGN.md` 7.10 与 7.5 规定内置规则路径解析失败时判为拒绝，`Classifier.onToolCall()` 写入一次 `builtin` 决策记录并把分类器的拒绝原因作为工具结果交给模型。
- 实际行为：工具调用被阻止，但模型收到原始 Node 解析错误，没有分类器标准拒绝原因，`record()` 未执行，classifier 决策日志缺少该次调用。`agent` 运行不会失败，这是原报告对后果判断需要修正之处。
- 证据：`extensions/bearbot-im/src/classifier.ts:72,104-113,304-325`；`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:972-986`；`node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:496-537`；`extensions/bearbot-im/test/classifier.test.ts:116-118` 只测试 `realpath` 的 `ENOENT`。
- 影响：模型与审计记录缺少标准的分类器拒绝说明，路径解析异常没有被记录为 `builtin` 拒绝依据，后续排查缺少决策日志。
- 最佳修复方案：在 `builtinDecision()` 中用 try/catch 包住 `resolveToolPath(raw, cwd)`，捕获后返回 `{ kind: \"deny\", reason: \`路径 ${raw} 无法解析（${code 或 message}），无法确认它在工作区目录内\` }`，让 `Classifier.onToolCall()` 正常执行 `record()` 并返回拒绝结果。在 `classifier.test.ts` 增加 `file://bad/path`、`file://host/x`、`file:///%ZZ` 测试，断言返回 `deny`、原因包含解析错误、决策记录生成，并保留工作区内合法 `file://` URL 放行测试。
- 置信度：high

### 88. [Low] 排队摘要发送者按格式化字符串去重，同一 QQ 发送者会列出两次
- 严重度：Low
- 位置：`extensions/bearbot-im/src/render.ts:107-124,194-201`
- 问题：`renderQueuedSummary()` 每轮调用 `who()` 并用 `senders.includes(name)` 去重。`who()` 调用共享的 `SenderIdDisplay.format()`，对同一 QQ 身份第一次返回完整身份、第二次返回缩写 `qq:前三位..后三位`，字符串不同，同一发送者被加入两次。
- 预期行为与依据：`DESIGN.md` 7.3 规定摘要发送者按第一次出现的顺序各列一次，每个身份只显示一次。
- 实际行为：同一 QQ 发送者两条排队消息生成 `群主 (qq:03EC4E61221C2854AA0C5D3D4A6C095D)` 与 `群主 (qq:03E..95D)` 两个条目，摘要行看起来来自两个人；同一身份改变显示名时也会重复列出。
- 证据：`extensions/bearbot-im/src/render.ts:114-124,194-201`；`extensions/bearbot-im/test/render.test.ts:178-192` 只使用 telegram 的 Bob 与 Carol 测试去重。
- 影响：模型可能误判群聊排队人数与参与者，QQ 群聊中同一人连续发送消息时容易触发。
- 最佳修复方案：在 `renderQueuedSummary()` 中使用 `seen = new Set<string>()` 按 `message.sender.id` 去重，首次遇到某身份时调用一次 `who()` 并把结果加入 `senders`，保持首次出现顺序与 `SenderIdDisplay` 的缩写规则。增加同一 QQ 身份多条排队消息以及同一身份改变显示名的摘要测试，断言只出现一次。
- 置信度：high

### 89. [Low] bearbot_status 只显示最近 10 条丢弃记录
- 严重度：Low
- 位置：`extensions/bearbot-im/src/bridge.ts:862-864`；`extensions/bearbot-im/src/pipeline.ts:159,365`
- 问题：`pipeline.ts:159` 定义 `DROPS_KEPT = 20` 并按 20 裁剪 `pipeline.drops`，`bridge.ts:862-864` 输出 `drops.slice(-10)`，只列出最近 10 条。
- 预期行为与依据：`DESIGN.md` 7.8 规定 `pipeline.drops` 保留最近 20 条丢弃记录并在 `bearbot_status` 中列出。
- 实际行为：丢弃记录超过 10 条时，`bearbot_status` 只显示最后 10 条，另外 10 条只能依赖日志排查。
- 证据：`extensions/bearbot-im/src/bridge.ts:862-864`；`extensions/bearbot-im/src/pipeline.ts:159,365`；`DESIGN.md` 7.8。
- 影响：管理员通过 `bearbot_status` 只能看到一半的丢弃记录，排障信息不完整。
- 最佳修复方案：在 `pipeline.ts` 导出 `DROPS_KEPT`，`bridge.ts` 改为遍历 `this.pipeline.drops.slice(-DROPS_KEPT)`。增加写入 15 条丢弃记录时 `bearbot_status` 列出全部 15 条、写入超过 20 条时只列最近 20 条的测试。
- 置信度：high

#### SDK 与恢复

### 90. [Low] each 回复模式说明遗漏 error 与 aborted 排除条件
- 严重度：Low
- 位置：`skills/bearbot-middleware/SKILL.md:42`；`extensions/bearbot-im/src/dispatch.ts:619-633`；`DESIGN.md:1376`
- 问题：中间件技能只对 `final` 列出 `toolUse`、`error`、`aborted` 排除条件，对 `each` 描述为每条包含文本的助手消息都发送，遗漏 `stopReason` 为 `error` 或 `aborted` 时跳过以及空文本、`NO_REPLY` 过滤。
- 预期行为与依据：`DESIGN.md` 7.2 与 `dispatch.ts:625-630` 规定所有回复模式在 `message.stopReason` 为 `error` 或 `aborted` 时先跳过，`shouldSendReply` 过滤去掉首尾空白后为空或等于 `NO_REPLY` 的文本；`each` 只额外包含 `toolUse` 消息。
- 实际行为：技能文档让读者预期出错或中止的助手消息也会发送，`each` 模式实际不发送。
- 证据：`extensions/bearbot-im/src/dispatch.ts:619-633`；`extensions/bearbot-im/src/dispatch.ts:160-162`；`DESIGN.md` 1376 行附近；`skills/bearbot-middleware/SKILL.md:42`。
- 影响：扩展与 agent 对 `each` 模式输出范围判断错误，影响回复处理与诊断逻辑。
- 最佳修复方案：将 `skills/bearbot-middleware/SKILL.md:42` 改为：“`each` 时每条包含文本且 `stopReason` 不是 `error`、`aborted` 的助手消息都发送；去掉首尾空白后为空或等于 `NO_REPLY` 时不发送。”保留 `final` 原有排除说明。
- 置信度：high

### 91. [Low] 附件下载失败时的字段说明与 SDK 和 gateway 实现不一致
- 严重度：Low
- 位置：`skills/bearbot-middleware/SKILL.md:199`；`sdk/index.ts:30-37`；`gateway/src/types.ts:88-96`；`gateway/src/ingest.ts:641-650,679-693`；`extensions/bearbot-im/src/render.ts:42-56,133-140`；`DESIGN.md:1190-1191`
- 问题：中间件技能写成“下载失败时只有 `error`”，遗漏始终存在的 `type`、`name` 以及来源提供的 `size`、`mimeType`；`DESIGN.md` 的“记为 `{error}`”同样容易被理解为只含该字段。
- 预期行为与依据：`sdk/index.ts` 与 `gateway/src/types.ts` 定义附件始终包含必需字段 `type`、`name`，可选 `path`、`size`、`mimeType`、`error`；下载失败时不设置 `path`，保留已有 `size`、`mimeType` 并增加 `error`。
- 实际行为：`gateway/src/ingest.ts:641-650` 始终写入 `type`、`name` 并保留来源的 `size`、`mimeType`，下载失败分支 `679-693` 只添加 `error`；技能文档描述与实际消息结构和类型不符。
- 证据：`sdk/index.ts:30-37`；`gateway/src/types.ts:88-96`；`gateway/src/ingest.ts:641-650,679-693`；`extensions/bearbot-im/src/render.ts:42-56,133-140`；`skills/bearbot-middleware/SKILL.md:199`；`DESIGN.md` 1190-1191、1406 行附近。
- 影响：扩展按文档在失败分支假定附件只有 `error`，错误忽略必需的 `type`、`name` 和已有元数据，与 TypeScript 类型和实际消息不一致。
- 最佳修复方案：将 `skills/bearbot-middleware/SKILL.md:199` 改为：“`attachments[].path` 相对工作区目录，下载成功时存在；下载失败时没有 `path`，保留 `type`、`name` 以及已有的 `size`、`mimeType`，并带有 `error`。”将 `DESIGN.md:1191` 的“记为 `{error}`”改为“增加 `error` 字段并保留其余字段”。
- 置信度：high

### 92. [Low] onBindingsChange 的调用时机说明遗漏首次连接同步
- 严重度：Low
- 位置：`skills/bearbot-middleware/SKILL.md:227`；`skills/bearbot-extension-dev/SKILL.md:126`；`extensions/bearbot-im/src/bridge.ts:202,432-437,479-494,742-745`；`gateway/src/bridge-server.ts:249-255`
- 问题：中间件技能把 `onBindingsChange` 调用时机限定为管理员绑定或解除绑定之后，扩展开发技能只写“绑定的频道变化”；`Bridge.onHello()` 在 `!this.bindingsKnown` 时对新进程首次 gateway `hello` 也会调用 `setBindings` 并执行全部监听函数。
- 预期行为与依据：`DESIGN.md` 8.2 与 `bridge.ts:432-437` 规定 `onBindingsChange` 在首次取得绑定列表时调用一次，之后管理员绑定、解除绑定或修改绑定设置使列表变化时再次调用；监听函数应处理相同列表的重复调用并可调用 `bindings()` 读取当前列表。
- 实际行为：每个 agent 进程启动后的首次 gateway 连接都会调用监听函数，按“只在管理员操作时触发”编写的扩展会执行额外副作用，如重复发送通知、重建资源或同步状态。
- 证据：`skills/bearbot-middleware/SKILL.md:227`；`skills/bearbot-extension-dev/SKILL.md:126`；`extensions/bearbot-im/src/bridge.ts:202,432-437,479-494,742-745`；`extensions/bearbot-im/src/gateway-client.ts:312-313`；`gateway/src/bridge-server.ts:76-77,249-255`；`gateway/src/commands.ts:342-366`。
- 影响：扩展在进程启动时产生非预期副作用；依赖只在管理员操作时触发的逻辑出现重复通知或资源重建。
- 最佳修复方案：将两处技能说明统一为：“`onBindingsChange` 在 agent 进程首次连接 gateway 并同步绑定列表时调用已注册监听函数，之后在管理员绑定、解除绑定或修改绑定设置使列表变化时再次调用；监听函数必须幂等，并可用 `bindings()` 读取当前列表。”在 `DESIGN.md` 8.2 补充同一规则，在 `bridge.ts` 的 `onHello` 与 `setBindings` 加简短注释说明首次同步也通知。增加真实 gateway 测试：启动连接首次 hello 调用监听函数一次，`/bb attach` 与 `/bb detach` 各再次调用一次且列表内容正确。
- 置信度：high

### 93. [Low] 试运行启动参数被描述为与正式运行相同
- 严重度：Low
- 位置：`skills/bearbot-extension-dev/SKILL.md:228`；`skills/bearbot-recovery/SKILL.md:108`；`DESIGN.md:87`；`daemon/internal/layout/env.go:18-26,134-137`；`daemon/internal/check/check.go:449-452`
- 问题：两份技能与 `DESIGN.md` 术语表把试运行参数描述为与正式运行相同，遗漏试运行使用 `--no-session`、不传 `--session-id` 与 `--session-dir` 的差异；`DESIGN.md:653` 给出了实际命令。
- 预期行为与依据：`daemon/internal/layout/env.go` 与 `DESIGN.md` 5.6 规定试运行以 `<node> /usr/local/bin/pi --mode rpc --no-session --tools +grep,+find,+ls -e /opt/bearbot/extensions/bearbot-im` 启动，环境为 agent 进程环境加 `BEARBOT_TRIAL=1`，不传 `--session-id` 与 `--session-dir`。
- 实际行为：文档写成与正式运行参数相同或“以 agent 进程的参数和环境（另加 `BEARBOT_TRIAL=1`）启动”，未说明 `--no-session` 与缺少会话参数，`layout_test.go:233-237` 明确验证两组参数不同。
- 证据：`daemon/internal/layout/env.go:18-26,134-137`；`daemon/internal/check/check.go:449-452`；`daemon/internal/layout/layout_test.go:233-237`；`skills/bearbot-extension-dev/SKILL.md:228`；`skills/bearbot-recovery/SKILL.md:108`；`DESIGN.md:87,653`。
- 影响：扩展作者与 recovery 误以为试运行打开当前会话或携带会话参数，依赖会话状态的逻辑出现错误判断。
- 最佳修复方案：将两处技能说明与 `DESIGN.md:87` 改为：“试运行以 `<node> /usr/local/bin/pi --mode rpc --no-session --tools +grep,+find,+ls -e /opt/bearbot/extensions/bearbot-im` 启动，环境为 agent 进程的环境加 `BEARBOT_TRIAL=1`，不传 `--session-id` 与 `--session-dir`。”保留 `DESIGN.md:653` 的完整启动说明，不再使用“与正式运行相同的参数”的表述。
- 置信度：high

### 94. [Low] OutboundReply.replyTo 文档只列 Telegram、QQ，遗漏 Slack
- 严重度：Low
- 位置：`DESIGN.md:1702`；`skills/bearbot-middleware/SKILL.md:131`；`sdk/index.ts:89`；`gateway/src/outbound.ts:40`
- 问题：`replyTo` 的四处说明只列出 Telegram、QQ，未包含已实现的 Slack 引用回复；`gateway/src/outbound.ts:343-348` 已有 Slack 分支，`DESIGN.md` 6.2.3、6.8 也描述 Slack 引用行为。
- 预期行为与依据：所有 `replyTo` 字段说明列出 Telegram、QQ、Slack，并说明 Slack 引用回复将第一条消息发送到被引用消息所在会话线程；扩展作者能据此判断平台支持情况。
- 实际行为：类型注释、SDK 注释与中间件技能均未写 Slack，读者误以为 Slack 不支持 `replyTo`。
- 证据：`DESIGN.md:1702`；`skills/bearbot-middleware/SKILL.md:131`；`sdk/index.ts:89`；`gateway/src/outbound.ts:40,343-348`；对照 `DESIGN.md` 6.2.3、6.8；`README.md` 与 `skills/bearbot-extension-dev/SKILL.md` 无相反平台列表。
- 影响：扩展开发文档与 SDK 注释给出错误的平台范围，扩展作者绕过已有 Slack 引用回复能力。
- 最佳修复方案：将四处 `replyTo` 说明统一为“Telegram、QQ、Slack”，并在 `skills/bearbot-middleware/SKILL.md` 的 `post()` 说明与 `sdk/index.ts` 注释补充“Slack 引用回复会把第一条消息发送到被引用消息所在的会话线程”。无需修改 README 与 `bearbot-extension-dev` 技能。
- 置信度：high

#### 部署与文档

### 95. [Low] TypeScript 测试环境模板缺少 [gateway.env] 节
- 严重度：Low
- 位置：`extensions/bearbot-im/test/daemon-env.ts:69-79,130-145`；`daemon/internal/testenv/config.go:39,96,179-181`；`daemon/internal/testenv/testenv_test.go:58-100`
- 问题：Go 模板始终在 `[gateway]` 与 `[gateway.http]` 之间输出 `[gateway.env]`，即使 `GatewayEnv` 为空；TypeScript 模板从 `maintenance_notice` 后直接写 `[gateway.http]`，`TestRoot` 构造选项没有 `gatewayEnv`，两端模板结构不一致。
- 预期行为与依据：`DESIGN.md` 测试环境约定与 `CLAUDE.md` 要求两份模板一起修改；TypeScript 模板与 Go 模板结构一致，始终输出 `[gateway.env]` 并支持传入 gateway 环境变量。
- 实际行为：`extensions/bearbot-im/test/daemon-env.ts:78` 直接开始 `[gateway.http]`，无 `[gateway.env]`；`TestRoot` 构造函数只接受 `queuedSummaryAfter`。当前空环境默认配置语义等价，现有测试未受影响。
- 证据：`extensions/bearbot-im/test/daemon-env.ts:49-124,130-145`；`daemon/internal/testenv/config.go:39,96,179-181`；`daemon/internal/testenv/testenv_test.go:58-100`；`DESIGN.md` 2468 行附近；提交 `4d2e248` 只修改 Go 模板。
- 影响：TypeScript 端到端测试无法配置或验证 gateway 环境变量，两份模板容易继续偏离。
- 最佳修复方案：在 `daemon-env.ts` 的 `config()` 输出中于 `[gateway]` 与 `[gateway.http]` 之间加入 `[gateway.env]`，在 `TestRoot` 选项增加可选 `gatewayEnv?: Record<string, string>`，按 `KEY = JSON.stringify(value)` 逐行渲染，空映射保留空节。增加测试：用非空 `gatewayEnv` 启动真实 rootless daemon 与 gateway，断言配置解析成功且 gateway 进程环境中读到该变量。
- 置信度：high

### 96. [Low] DESIGN 仓库结构遗漏 0004 迁移文件
- 严重度：Low
- 位置：`DESIGN.md:2359`；`gateway/drizzle/0004_drop_action_message_kind.sql`；`gateway/drizzle/meta/0004_snapshot.json`；`gateway/drizzle/meta/_journal.json:33-39`
- 问题：`DESIGN.md:2359` 的 `gateway/drizzle/` 说明只列出 `0000_init.sql`、`0001_maintenance_notice.sql`、`0002_message_quote.sql`、`0003_bridge_done.sql` 与 `meta/`，遗漏实际存在的 `0004_drop_action_message_kind.sql`。
- 预期行为与依据：`DESIGN.md` 第 14 节的仓库结构说明列出 `gateway/drizzle/` 中现有全部迁移文件，与实际目录和 `meta/_journal.json` 一致。
- 实际行为：目录中存在 `0004_drop_action_message_kind.sql` 与 `0004_snapshot.json`，`_journal.json` 第 5 项登记该迁移，DESIGN 列表未包含。
- 证据：`gateway/drizzle/0004_drop_action_message_kind.sql`；`gateway/drizzle/meta/0004_snapshot.json`；`gateway/drizzle/meta/_journal.json:33-39`；`DESIGN.md:2359`。
- 影响：依据 DESIGN 仓库结构核对迁移路径的维护者会遗漏移除 `action` 消息类型的迁移。
- 最佳修复方案：将 `DESIGN.md:2359` 的迁移列表补上 `0004_drop_action_message_kind.sql`，列出 `0000_init.sql`、`0001_maintenance_notice.sql`、`0002_message_quote.sql`、`0003_bridge_done.sql`、`0004_drop_action_message_kind.sql` 与 `meta/`。
- 置信度：high

### 97. [Low] README 的令牌格式、控制台提示符和 /bb attach 参数与实现不同
- 严重度：Low
- 位置：`README.md:217,228-232,254`；`gateway/src/tokens.ts:20-22`；`gateway/src/console-adapter.ts:64-66`；`gateway/src/commands.ts:246-248,323-337`；`DESIGN.md:1095,1211,1226`
- 问题：README 写令牌形如 `tok-xxxxxxxxxxxxxxxx`，实际生成 `bearbot-` 加 26 个小写 base32 字符；README 写控制台提示符 `bearbot> `，实际为 `> `；README 的 `/bb attach` 参数列表遗漏 `--interrupt queue|steer`。
- 预期行为与依据：`DESIGN.md` 6.3、6.4、6.7 与实现规定令牌为 `` `bearbot-${base32nopad.encode(randomBytes(16)).toLowerCase()}` ``，控制台提示符为 `> `，`/bb attach` 支持 `--interrupt queue|steer`。
- 实际行为：管理员按 README 查找 `tok-` 令牌或等待 `bearbot> ` 提示符时与实际输出不符，无法从 `/bb attach` 参数说明发现 `interrupt` 设置，尽管 README 282 行命令表列出了该选项。
- 证据：`README.md:217,228-232,254,282`；`gateway/src/tokens.ts:20-22`；`gateway/src/console-adapter.ts:64-66`；`gateway/src/commands.ts:246-248,323-337`；`DESIGN.md:1095,1211,1226`。
- 影响：管理员按 README 操作时找不到令牌与提示符，遗漏绑定参数选项。
- 最佳修复方案：将 `README.md:217` 改为说明并示例 `bearbot-` 加 26 个小写 base32 字符的令牌，将 `README.md:254` 的提示符改为 `> `，在 `README.md:228-232` 的 `/bb attach` 参数列表补充 `--interrupt queue|steer` 及含义说明，与 `commands.ts` 和 `DESIGN.md` 保持一致。
- 置信度：high

## 待进一步确认

本次复核没有结论为 UNCERTAIN 的条目。
