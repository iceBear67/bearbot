# 远程 ACP 子代理开发、review 与反馈修复工作流

`bearbot-subagent` 支持在子代理 markdown 定义里用 `transport: acp` 把任务交给外部 ACP agent。外部命令以 `spawn(argv)` 启动（不经过 shell），宿主通过 ACP 协议驱动会话，并用 MCP-over-ACP（agent 声明 `mcpCapabilities.acp`）或自动生成的 stdio MCP bridge 向远程 agent 暴露**仅限定义里 `tools` 明确声明的宿主侧工具**以及 `contact_supervisor`。

## 1. 定义远程开发与审查代理

`<workspace>/.pi/agents/remote-dev.md`：

```markdown
---
name: remote-dev
description: 远程服务器的 ACP 开发代理
transport: acp
command: ssh
args: ["dev@example.com", "/usr/local/bin/acp-agent", "--stdio"]
cwd: /srv/app
env:
  ACP_AGENT_MODE: edit
tools: deepseek_search, firecrawl_search, mcp:gitea
timeoutMs: 7200000
---
你在远程服务器 /srv/app 上完成开发交付。只做任务要求的改动，结束时给出改动摘要、影响范围与自测结果。
```

`<workspace>/.pi/agents/remote-reviewer.md`：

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
- `env` 只会在安全基线上追加（`PATH`、`HOME`、locale、`TMPDIR` 等），不会传递主进程里的其他环境变量，也不会出现在日志、通知或产物里；stderr/错误里的 `env` 值会自动脱敏。密钥不要写进 `command`/`args`，应放在 `env` 或外部命令自己的配置里。
- ACP 子代理不会继承 `read`/`write`/`bash`/`grep`/`find`/`ls`/`edit` 等宿主内建工具（远程 agent 自带这些能力），也会强制剔除 `subagent`、`subagent_list`、`subagent_resume`、`subagent_stop`、`codemode`、`tool_search`；`inheritTools: true` 与 `extraTools` 在 ACP 模式下被拒绝。
- 远程 agent 自己完成文件与命令操作；这里声明的宿主工具用于补充远程缺少的检索、MCP 等服务，`contact_supervisor` 始终可用（非阻塞通知父会话）。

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

需要中止一个运行中的远程子代理时调用 `tools.subagent_stop({ runId })`；会话与元数据会保留。ACP agent 若声明了 `session/resume` 或 `loadSession`，恢复会复用原 ACP 会话；否则会新建 ACP 会话并在继续提示里重述原任务与补充要求（远程上下文会丢失，但工作区改动仍在，需要在任务里说明先检查已有改动）。

## 3. 协议与恢复限制

- 宿主工具通道优先使用 ACP RFD 草案的 MCP-over-ACP（`agentCapabilities.mcpCapabilities.acp` 为 `true` 时，通过 `mcp/message` 传递 `tools/list`、`tools/call`）；不支持该能力的 ACP agent 会自动回退到 stdio MCP bridge（`session/new` 的 `mcpServers` 里包含本地 bridge 脚本命令）。stdio bridge 要求外部命令所在主机能执行本机 bridge 脚本路径；通过 ssh 连到远程主机时应使用支持 `mcpCapabilities.acp` 的 agent，或把宿主工具留在远程环境里（此时只用 `contact_supervisor` 的会话能力依赖 agent 的对应支持）。
- 远程 agent 的 `session/request_permission` 在无人值守后台里会自动选择 `allow_once`（其次 `allow_always`）；没有允许选项时返回 cancelled。
- 超时或 `subagent_stop` 会发送 `session/cancel` 并结束子进程，状态记为 `timed_out` / `stopped`，保留元数据与 ACP 会话 id。
- ACP 稳定协议不提供累计 token 统计，`totalTokens` 在 ACP 运行中保持 0；工具调用次数与轮次照常统计并上报 `/v1/subagents/event`。
- 需要交互式登录/认证的 ACP agent 目前不支持在后台完成 `authenticate`；请在外部命令或环境中预先完成认证。
