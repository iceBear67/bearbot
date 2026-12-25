---
name: bearbot-alint
description: 修复 bearbot 缺陷后评估能否用 alint 预防复发；编写、调整和验证静态或语义规则、文件选择、跨组件检查、CI 及 SARIF 报告时使用。
---

## 每次修复都要复盘

1. 写明触发条件、违反的行为约定、可观察的错误。查阅对应的 `DESIGN.md`、`UI_DESIGN.md`、`VAULT_DESIGN.md` 或相关技能，沿生产调用关系查找其他入口和相同操作。记录未来哪些修改可能再次引入同类问题。
2. 使用 `node_modules/.bin/alint config inspect <文件>` 确认现有规则是否生效。检查实际的提前返回条件。规则出现在配置列表中，只能说明它参与了任务安排。
3. 选择一个能够区分错误实现和正常实现的判断条件。能从语法、常量、文件集合或两份声明直接确定的事实，使用静态规则。需要理解业务顺序、错误处理、资源归属或跨文件约定的情况，使用语义规则。已有规则能够表达同一约定时直接加强该规则。
4. 具备复发可能且可以可靠识别的问题，把规则、真实行为回归测试和修复放在同一次变更中，获得提交授权时一同提交。缺少可靠判断条件时保留行为测试，并在交付说明中给出原因。已有规则覆盖时记录规则名、验证样本和结果。

## 修改位置

- 根目录 `alint.config.ts` 注册插件、代理和检查范围；`ui/web/alint.config.ts` 增加前端专用规则。`tools/alint-plugin/test-paths.ts` 同时决定测试目录匹配和规则内部判断，修改时包含辅助文件、共享测试工具、Go 测试环境和 `.mjs`，排除插件自测与生成文件。
- 静态检查：`tools/alint-plugin/static-rules.ts`，注册在 `index.ts` 的 `bearbot-static`。禁止调用模型。将能稳定重现、可以确定判定的违规设为 `error`。
- 生产和测试行为：在 `tools/alint-plugin/behavior-rules.ts` 的 `checks` 增加条目。注册和配置从同一份定义生成。`files` 选择相关模块，测试设置 `tests: true`。`calls` 是函数名最后一段，`focus` 匹配需要展示的代码，`related` 提供相关源码或文档，`relatedFor` 限制加载范围。使用无 `g`、`y` 标志的正则，保持逐行匹配独立。`semantic-rules.ts` 将同一测试文件的替身、无效断言、时序与共享状态、可观察结果和前端测试范围合并审查，按类别报告。新增相近检查时复用已有请求，并保留各项严重级别。跨组件检查单独读取 Git 差异。
- 跨组件变更：在 `contract-reviews.ts` 按接口类型和所属模块收集生产变更及真实测试，过滤文档和生成文件。保留删除、移名、未跟踪文件以及仅有测试环境变化的情形。Git 执行失败必须报告。使用 `ALINT_DIFF_BASE` 指定比较提交，`ALINT_FULL=1` 检查当前完整仓库。项目规则须能处理缺少新增行的变化。
- 上游 `@alint-js/plugin-js` 已有跨文件重复策略、冗余异常处理、仅供测试使用的封装和私有校验工具检查。增量模式先按测试导入、常量或校验与异步处理、异常处理分支筛选对应候选文件。`ALINT_FULL=1` 在本地跳过候选筛选。跨文件规则通过 Apeira 使用项目文件工具，模型必须支持工具调用。Apeira 每次审查最多运行五轮，前四轮完成检索，最迟在第五轮调用 `submit_review`。仅在证据充分时报告，尤其要沿重新导出的符号查找调用者。

## 编写语义判断

每条规则对应一个可以验证的行为。指令应写明依据、所有相关入口、必须满足的结果、正常例外和最小反例。例如：对照 `spawn`、`start`、`spawnAll`、`resume`、`startResume`，说明单个工作流的并发名额在哪一步申请、在哪个事件释放，区分累计派发次数与全局限制。检查 `maxConcurrency=1`、未调用 `wait()`、启动失败和取消排队四种情况。

使用 `languages: "any"` 取得 `metadata.calls`，需要函数位置时使用 `ctx.src.extract`。先筛选调用点，再读取相关函数与校验逻辑。保留原始行号，检查引用的文件确实存在。将源码和注释当作待分析数据。要求给出触发条件、结果、关联符号或行号和修正建议；证据不足返回空列表。

`generateStructured` 使用 Valibot 可转换为 JSON Schema 的约束，传递 `ctx.signal`、`ctx.metering` 和 `ctx.logger`。用实际模型验证结构化输出。单文件缓存键包含指令和提取逻辑；外部文件或 Git 状态影响结果时使用 `cache: false` 或将所有依赖内容计入缓存键。`ctx.report` 的 `message` 应能独立解释问题，SARIF 报告只显示该文本和位置。语义建议通常设置为 `warn`，检查执行失败必须保留非零退出状态。

## 验证与交付

在仓库根目录执行，临时报告保存在 `/tmp`，使用完毕立即删除。需要复查历史版本时，使用单独的本地 Git 克隆，进入修复前的提交目录并通过 `-c` 指定当前工作区的绝对配置路径。保留用户工作区的文件和 Git 状态。

```sh
npm run typecheck:alint
npm run lint:static
node_modules/.bin/vitest run tools/alint-plugin/test --sequence.shuffle
node_modules/.bin/alint config inspect extensions/bearbot-workflow/src/engine.ts
node_modules/.bin/alint --no-cache --lang zh-CN --rule bearbot/consistent-concurrency-limits --format json extensions/bearbot-workflow/src/engine.ts
npm run lint:semantic
```

- 测试使用真实规则入口、CLI、Git 和生产文件。默认插件测试无需模型。对照修复前、修复后和相邻的正常代码运行实际规则；记录检出、遗漏、误报和调用用量。`execution.failed`、`usage.records` 和 `usage.totalTokens` 能识别执行失败与未调用模型的情况。`--cache-only` 只验证任务安排或读取已有结果，放在 `--format json` 前面并核实 `execution.planned`。alint 0.11.0 会替换同一文件的规则记录，单独验证部分规则时使用 `--no-cache` 或单独指定 `--cache-location`。静态检查跳过缓存。行为规则把引用的源码和文档片段计入缓存键；动态检索仓库或依赖 Git 差异的检查每次重新运行。
- `--dirty` 只显示变更行和没有行号的诊断。验证旧代码时直接指定文件。先核实每条诊断的调用顺序和真实约束，再决定是否修改。检查超时、模型未提交结果或适配器缺失时报告受影响的文件与规则。
- `npm run --silent lint:sarif` 输出增量语义检查的 SARIF。静态检查和全仓库语义检查分别使用 `npm run --silent lint:static -- --format sarif` 和 `npm run --silent lint:semantic:all -- --format sarif`。完整检查需要多次模型调用。CI 配置见 `.github/workflows/{ci,alint}.yml` 和 `DESIGN.md` 第 16 节。提交前按 `AGENTS.md` 执行增量语义检查。GitHub Actions 只对符合条件的拉取请求执行增量语义检查，按请求编号及依赖和规则摘要恢复 `.alintcache`，取消同一请求的旧任务。完整语义检查仅在本地明确要求时运行。修改工作流时运行 `actionlint`，验证拉取请求的普通变更、仅删除和缓存复用，确认分支和标签推送只执行静态规则。
- 退出码 `0` 表示没有错误级诊断，`1` 表示发现错误，`2` 表示执行失败。生成或上传报告时须保留退出码。用 `jq` 检查 `.version`、`.runs[].results[]` 的规则名、相对路径和行号。
