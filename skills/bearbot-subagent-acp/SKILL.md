---
name: bearbot-subagent-acp
description: 在 bearbot 中定义并编排远程 ACP 子代理时使用：编写 transport 为 acp 的子代理 markdown 定义（command/args/cwd/env、宿主工具通过 ACP 原生 mcpServers 的 HTTP 或 stdio bridge 暴露、ssh 反向转发）、用 codemode 分阶段派发开发、审查与反馈修复并由完成通知驱动、失败或超时后用 subagent_resume 恢复，以及协议与恢复限制。
---

# 远程 ACP 子代理开发、审查与反馈修复

`bearbot-subagent` 支持在子代理 markdown 定义里用 `transport: acp` 把任务交给外部 ACP agent。外部命令以 `spawn(argv)` 启动（不经过 shell），宿主通过 ACP 协议驱动会话，并按 ACP v1 原生的 `session/new`/`session/load`/`session/resume` 的 `mcpServers` 声明向 agent 暴露**定义 `tools` 声明的宿主侧工具、按次 `extraTools` 追加的宿主侧工具**以及始终附带的 `contact_supervisor`。宿主工具只走 ACP 原生 `mcpServers`，不使用任何非标准旁路通道。

## 1. 定义远程开发与审查代理

`/bearbot/workspace/.pi/agents/remote-dev.md`：

```markdown
---
name: remote-dev
description: 远程服务器的 ACP 开发代理
transport: acp
command: ssh
args: ["dev@example.com", "env", "ACP_AGENT_MODE=edit", "/usr/local/bin/acp-agent", "--stdio"]
cwd: /srv/app
tools: deepseek_search, firecrawl_search, mcp:gitea
timeoutMs: 7200000
---
你在远程服务器 /srv/app 上完成开发交付。只做任务要求的改动，结束时给出改动摘要、影响范围与自测结果。
```

`/bearbot/workspace/.pi/agents/remote-reviewer.md`：

```markdown
---
name: remote-reviewer
description: 远程服务器的 ACP 代码审查代理
transport: acp
command: ssh
args: ["dev@example.com", "/usr/local/bin/acp-agent", "--stdio"]
cwd: /srv/app
tools: deepseek_search, firecrawl_search, mcp:gitea
timeoutMs: 3600000
---
你只审查、不修改代码。核对需求覆盖、边界条件、测试与交付说明；发现问题时给出可定位到文件与具体行为的问题清单和修复建议。
```

说明：

- `command` 与 `args` 分别作为 argv 传给 `spawn`，不拼 shell；`args` 必须是字符串数组。
- `env` 只会在安全基线上追加到**本地启动的命令**（`PATH`、`HOME`、locale、`TMPDIR` 等），不会传递主进程里的其他环境变量；`command` 是 `ssh`/`ssh.exe` 时额外保留 `SSH_AUTH_SOCK` 供本机 ssh 客户端使用。OpenSSH 不会把本地 `env` 自动转发给远端命令，远端环境变量请写在 ssh 远程命令里（如上面的 `env ACP_AGENT_MODE=edit ...`）或远端 agent 自己的配置里；ssh 免密登录请使用 ssh config、`-i` 或 ssh-agent。长度至少 4 个字符的 `env` 值（更短的值不全局替换，避免误伤普通文本）与本次宿主 bridge 随机 token 会在 stderr、JSON-RPC 错误、stopReason、正常思考/正文/工具事件、最终摘要、运行记录/产物/完成通知与 `contact_supervisor` 消息里自动脱敏；`subagent_list` 的结构化 details 也只返回公开摘要（参数个数与环境变量名，不含值或 `args`）。密钥不要写进 `command`/`args`，应放在 `env`（仅本地命令）或外部命令自己的配置里。
- ACP 子代理不会继承 `read`/`write`/`bash`/`grep`/`find`/`ls`/`edit` 等宿主内建工具（远程 agent 自带这些能力），也会强制剔除 `subagent`、`subagent_list`、`subagent_resume`、`subagent_stop`、`codemode`、`tool_search`；`inheritTools: true` 仍会被拒绝。`subagent` 工具的按次 `extraTools` 在 ACP 模式下与 pi 模式共用同一套选择器解析（精确名、`*` 通配、`mcp:<服务器>` / `mcp:<服务器>/<工具>`），可追加宿主侧扩展/MCP 工具，仍受 `denyTools`、禁止工具列表与“不暴露宿主内建工具”约束。
- 远程 agent 自己完成文件与命令操作；这里声明的宿主工具用于补充远程缺少的检索、MCP 等服务，`contact_supervisor` 始终可用（非阻塞通知父会话）。
- 宿主工具以 ACP v1 原生 MCP 服务器声明提供（随 `session/new`/`session/load`/`session/resume` 的 `mcpServers` 传入）：
  - agent 在 `initialize` 声明 `agentCapabilities.mcpCapabilities.http: true` 时，声明 `{ "type": "http", "name": "bearbot-host", "url": "http://127.0.0.1:<端口>/mcp", "headers": [{ "name": "Authorization", "value": "Bearer <本次随机 token>" }] }`，宿主回环 HTTP 服务实现标准 MCP Streamable HTTP（`initialize`、`notifications/initialized`、`tools/list`、`tools/call`、`ping`）。
  - 未声明 HTTP 能力时按规范回退到所有 ACP agent 必须支持的 stdio：本地/同主机命令使用 `process.execPath` 运行扩展自带的 `acp-mcp-bridge.mjs`；`command` 是 `ssh`（或 `ssh.exe`）时，宿主自动给 ssh 追加 `-R 127.0.0.1:<远端随机端口>:127.0.0.1:<宿主本地端口>` 与 `-o ExitOnForwardFailure=yes`，并在 `mcpServers` 中注入 `node --input-type=module -e <bridge 源码>`（通过 `BEARBOT_ACP_MCP_URL` 指向远端回环端口的 `/rpc`），远程主机需要 `PATH` 中有 `node`（18+，通过 `node:http` 访问宿主回环服务；Claude Code ACP、Gemini CLI 等 Node 环境的 ACP agent 通常满足）。这样不依赖远程主机能访问宿主的脚本路径或本机回环端口。
  - SSH 反向转发失败（端口被占用、sshd 禁止 TCP 转发等）时 ssh 因 `ExitOnForwardFailure=yes` 直接退出，运行会失败并在错误里带上 ssh stderr 与“SSH 反向转发失败”提示，不会静默缺少宿主工具。非 `ssh` 的远程包装命令（如 `sshpass`、`docker exec`）不会被自动改写，需自行保证其目标环境能访问声明的回环地址，或改为直接使用 `ssh`。
- 真实 ACP agent：ACP v1 规范规定所有 agent 必须支持 stdio MCP，HTTP 仅在 `mcpCapabilities.http` 为 `true` 时可用（SSE 已弃用，不使用）；Claude Code ACP（`@agentclientprotocol/claude-agent-acp`）接受 `session/new` 中客户端提供的 stdio/http MCP 服务器；Gemini CLI 的 ACP 模式当前声明 `mcpCapabilities.http/sse` 并接受会话 `mcpServers`，若使用不具备动态 `mcpServers` 的旧版本或其它 agent，需要把 MCP 服务器预置在 agent 自己的配置中（例如 Gemini 的 `settings.json`/`--allowed-mcp-server-names`），否则宿主工具不会出现在该 agent 的工具列表里。

## 2. 用 codemode 编排（不阻塞主会话）

主会话不要在同一个回合里等待子代理结束。`codemode` 只负责派发并保存阶段状态；每次远程子代理完成、失败或超时，都会通过 `bearbot.prompt()` 以普通 `member` 回合通知主会话，由下一个回合接着编排。

第一回合：派发开发交付。

```js
const result = await tools.subagent({
  agent: "remote-dev",
  task: "实现需求：为 /srv/app 的订单接口增加幂等键校验，补充测试并说明交付内容。",
  timeoutMs: 7200000,
});
store("pipeline", { stage: "dev_running" });
text(result);
```

收到开发完成通知后，派发 review/verify 代理（把开发结果和产物路径一起写进 `task`，因为子代理看不到主会话历史）：

```js
const result = await tools.subagent({
  agent: "remote-reviewer",
  task: "REVIEW 远程服务器 /srv/app 的订单接口幂等键改动：核对需求、边界条件、测试与交付说明。开发结果：<上一条通知里的摘要；完整内容见 subagent-out/<runId>.md>。",
  timeoutMs: 3600000,
});
store("pipeline", { stage: "review_running" });
text(result);
```

收到 review 结果后，如果存在问题，把问题反馈给开发代理修复（已完成的运行不能 `subagent_resume`，重新派发同一 `remote-dev` 定义并在任务里带上问题清单；磁盘与远程工作区里的改动会保留）：

```js
const result = await tools.subagent({
  agent: "remote-dev",
  task: "修复审查发现的问题，保留已完成改动，不要重写无关代码：\n<上一条 review 通知里的问题清单>\n完成后补充自测并给出修复摘要。",
  timeoutMs: 7200000,
});
store("pipeline", { stage: "fix_running" });
text(result);
```

修复完成后可再次派发 `remote-reviewer` 复核；全部通过后主会话在最终回复里向请求者交付摘要。如果某个远程运行失败、超时或被停止，可以用 `subagent_resume` 继续（`codemode` 里也可调用）：

```js
const result = await tools.subagent_resume({
  runId: "<失败的 runId>",
  instruction: "继续完成剩余步骤，不要重复已完成内容；完成后给出完整结果。",
  timeoutMs: 7200000,
});
text(result);
```

需要中止一个运行中的远程子代理时调用 `tools.subagent_stop({ runId })`；会话、ACP 会话元数据与占位 `.jsonl` 会保留。ACP agent 若声明了 `session/resume` 或 `loadSession`，恢复会复用原 ACP 会话（`session/resume` 失败且未中止时若支持 `loadSession` 会继续尝试 `session/load`；重放的历史更新不重复计入）；都不支持、原会话未建立或恢复请求均失败时会回退新建 ACP 会话并在继续提示里重述原任务与补充要求（远程上下文会丢失，但工作区改动仍在，需要在任务里说明先检查已有改动）。

## 3. 协议与恢复限制

- 宿主工具通道只使用 ACP v1 原生 `mcpServers`（HTTP 或 stdio），每次 `session/new`/`session/load`/`session/resume` 都会重新声明；不支持的 agent→client 请求（包括任何非标准扩展方法）会按未知方法返回 `-32601`。
- 远程 agent 的 `session/request_permission` 在无人值守后台里会自动选择 `allow_once`（其次 `allow_always`）；没有允许选项时返回 cancelled。
- 超时或 `subagent_stop` 会发送 `session/cancel` 并结束子进程，状态记为 `timed_out` / `stopped`，保留元数据与 ACP 会话 id。
- ACP 稳定协议不提供累计 token 统计，`totalTokens` 在 ACP 运行中保持 0；工具调用次数与轮次照常统计并上报 `/v1/subagents/event`。
- 需要交互式登录/认证的 ACP agent 目前不支持在后台完成 `authenticate`；请在外部命令或环境中预先完成认证。
