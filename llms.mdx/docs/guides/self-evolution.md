# 自我演进与版本回滚 (/bearbot/docs/guides/self-evolution)

bearbot 可以在运行中扩展自己的功能。管理员在聊天或控制台里提出需求，agent 把扩展、技能、提示模板、MCP 配置和自定义模型服务写入工作区，然后让改动经过检查和应用后生效。

除工作区外，agent 还可以用 `sudo apt install <包名>` 安装容器内的工具。容器重建后这些安装会丢失，长期依赖需要写入扩展依赖或 profile 目录。

## 检查与应用流程 [#检查与应用流程]

1. **编写**：agent 在对应位置编写或修改扩展，并登记到 `AGENTS.md`。
2. **检查**：agent 检查改动的位置、类型和试运行结果。试运行中不会发送消息、启动服务或安排定时任务。
3. **应用**：检查通过后保存快照并安排重启。如果检查不通过，agent 会修改后重新检查；如果后台仍有正在运行的子代理或工作流，应用默认会拒绝并提醒等待结束或先安排重启后的恢复，确认后再强制应用。
4. **重启**：当前回合结束后，agent 进程重启并沿用同一个会话。
5. **结果确认**：新进程启动后，agent 验证新功能并把结果告诉发起者。
6. **观察期**：应用后的观察期内，进程意外退出会直接建立故障。

## 工具的读写权限与 Classifier [#工具的读写权限与-classifier]

成员发送的消息中，工具调用在每次执行前由 classifier 判断是否允许；管理员与会话系统发起的回合直接放行。

- 管理员可以通过 `/bb classifier allow|deny|clear` 设置允许或拒绝的工具规则；
- 内置规则允许聊天相关工具、后台任务与工作流的只读查询工具以及继承当前回合权限的后台子代理派发与管理操作（不含实时引导），允许读取工作区内的文件，拒绝写入文件与管理 bearbot 的工具，其他工具由模型判断；
- `CLASSIFIER.md` 中可以用自然语言补充允许的场景，classifier 会读取这个文件辅助判断。

`/bb classifier status` 查看开关状态与规则，`/bb classifier off` 关闭判断。

## 快照与回滚 [#快照与回滚]

每次应用、故障修复、回滚和恢复运行都会保存快照，可以查看差异并回到之前的状态。

| 引用 | 含义 |
|---|---|
| `init` | 快照仓库创建时的状态 |
| `apply/<n>` | 第 n 次应用时的状态；`apply/<n>^` 是这次应用之前的状态 |
| `incident/<id>/before`、`incident/<id>/attempt-<n>` | 故障发生时与每次修复后的状态 |
| `rollback/<n>/before`、`rollback/<n>/after` | 管理员回滚之前与之后的状态 |
| `resume/<n>` | 管理员恢复运行时的状态 |
| `last-good` | 最近一次度过观察期的状态 |

### 查看与回滚 [#查看与回滚]

```text
/bb snapshot list
/bb snapshot diff apply/12
/bb rollback
/bb rollback apply/12^
```

命令行等价操作：

```sh
docker exec bearbot bearbotd snapshot list
docker exec bearbot bearbotd snapshot diff apply/12 apply/11
docker exec bearbot bearbotd rollback
```

- 回滚默认目标是最近一次应用之前的快照（`apply/<n>^`）。没有任何应用记录时必须指定快照。
- 回滚不经过 agent 进程，即使 agent 被自己编写的扩展卡住也能执行。
- 回滚恢复扩展、技能、MCP 配置、提示模板与模型配置；`AGENTS.md` 与 `CLASSIFIER.md` 保持当前内容，回复中会列出它们与目标快照的差异。
- 需要安装依赖的扩展在回滚后会自动重新安装依赖。
- 回滚后 agent 会收到通知，把回滚写入记忆并暂停相关任务，直到管理员发起新的一轮对话。

回滚回复与管理员通知包含发起者、目标快照、被撤销的应用、恢复的文件、`AGENTS.md` 与 `CLASSIFIER.md` 的差异，以及 agent 是否已经启动。