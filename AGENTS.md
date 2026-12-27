# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

bearbot connects the pi coding agent (`@earendil-works/pi-coding-agent` 1.10.0) to Telegram, QQ, Slack and a local terminal console. Administrators ask the agent in chat to extend itself by writing pi extensions, skills and MCP configuration under the workspace `.pi/`. Each change is checked, snapshotted with git and applied by restarting the agent process. Failures are repaired by a separate recovery agent, and administrators can roll back. One container runs one agent and one workspace. An optional credential vault (`[vault]`) lets the agent use external service credentials while its files, environment and logs contain only placeholder tokens; `bearbot-vault` replaces them for allowed hosts and request locations (DESIGN 17, `VAULT_DESIGN.md`). An optional Web console (`[ui]`, default disabled) runs `bearbot-ui` as user `bearbot-ui`, authenticates administrators with Passkey or CLI-approved one-time tokens, and exposes `/ui` with live telemetry, threads, main-session, vault, logs, incidents and diagnostics views over WebSocket (`UI_DESIGN.md`).

`DESIGN.md` describes the implementation exactly, and code comments cite its sections (for example "DESIGN 5.12"). When code behavior changes, update the matching DESIGN.md section in the same change. `VAULT_DESIGN.md` is the detailed design of the credential vault; code behavior must match it, its implementation is summarized in DESIGN.md section 17, and both documents are updated together. `DESIGN_MULTI_WORKSPACE.md` and `DESIGN_STALE.md` are abandoned designs; do not use them. The WeCom adapter (`packages/chat-adapter-wecom/`, DESIGN 6.2.4) is not implemented, and config validation rejects `[platforms.wecom] enabled = true`.

Several other documents repeat parts of DESIGN.md for different readers. A change that touches behavior, a command, a type in `sdk/index.ts` or a wire field must update every one of them that mentions it, in the same change. Search them for the old name or rule before you finish:

| Document | Reader | Repeats |
|---|---|---|
| `skills/bearbot-middleware/SKILL.md` | the agent, when it writes middleware | message routing and steering rules (DESIGN 7.2), the `InboundMessage` type (8.2), initial `trigger` values (6.5), middleware semantics (8.3) |
| `skills/bearbot-extension-dev/SKILL.md` | the agent, when it writes extensions | the SDK API (DESIGN 8), check and apply (5.6, 9) |
| `skills/bearbot-subagent/SKILL.md` | the agent, when it defines, dispatches, steers, resumes, or stops subagents | `subagent_*` tools, markdown frontmatter fields (pi and ACP), tool selectors and deny rules, model/timeout priority, role/classifier rules, artifacts and resume semantics (DESIGN 7.12) |
| `skills/bearbot-workflow/SKILL.md` | the agent, when it writes workflow orchestration scripts | `workflow_*` tools, QuickJS sandbox limits, `wf`/`p` API, phase checkpoints and resume semantics (DESIGN 7.13) |
| `skills/bearbot-recovery/SKILL.md` | the recovery agent | the repair flow (DESIGN 5.7, 10) |
| `extensions/bearbot-im/prompt/*.md` | the model, in every turn | the turn text (DESIGN 7.3), roles (7.4), btw (7.11) |
| `extensions/bearbot-subagent/` | the agent and administrators | markdown subagent definitions (legacy pi-subagents fields `skills`/`thinking`/`inheritProjectContext`/`inheritSkills`/`agentsMd`/`defaultContext` apply to the pi backend only, plus `systemPromptMode` and `mcp:` tool aliases), `transport: acp` local external-command ACP backend (`command`/`args`/`cwd`/`env`, host tools and `contact_supervisor` via native ACP v1 `mcpServers` HTTP/stdio on a shared local loopback MCP server routed by `/mcp/<runId>` + per-run bearer token, no inherited builtins, secret-redacted stderr/JSON-RPC errors/stopReason/bridge token, 1 MiB stdout caps and process-group cleanup), tool inheritance/deny rules, per-dispatch `attachedFiles` (prompt list for pi; comma-joined `BEARBOT_SUBAGENT_ATTACHED_FILES` env for ACP instead of prompt, persisted for resume) and `extraTools` (pi and ACP; unmatched selectors error), 5-hour default timeout (maximum `2147483647` ms for subagent, workflow, phase and ask timers, including resume), resumable persisted sessions (`backend`/`acpSessionId`; ACP keeps a header-only placeholder `.jsonl`, session/resume and session/load replays suppressed, failed resume falls back to a fresh session), completion notifications via `bearbot.prompt`, scoped `bearbot-subagent:connect` bridge for workflows, Web UI subagents page (DESIGN 7.12, `UI_DESIGN.md`) |
| `extensions/bearbot-workflow/` | the agent and administrators | `workflow_run`/`workflow_list`/`workflow_status`/`workflow_reply`/`workflow_cancel`/`workflow_resume` multi-phase JS subagent orchestration in `quickjs-wasi` sandboxes (`wf.phase`, in-process `wf.ask`/`p.ask` supervisor decision prompts via `bearbot.prompt`, `<workflow-pending-asks>`, and `workflow_reply`, dynamic `spawn`/`start`/`spawnAll`/`resume`/`startResume`, `wf.memory`/`p.memory` plain-text shared memory stores with per-workflow/phase/spawn isolation persisted in `workflow-runs/<id>.memory/*.md`, subagent-injected `workflow_memory_read`/`workflow_memory_write`/`workflow_abort` tools for pi and ACP backends, `parseJson`, `readArtifact`), programmatic offloading via `pi.events` `bearbot-workflow:submit` (`submitWorkflow` in `sdk/index.ts`, returns `{ workflowId, done, cancel }` without waking the main session), custom sandbox method registration via `pi.events` `bearbot-workflow:register-method` (`registerWorkflowMethod` in `sdk/index.ts`, supporting sync/async `wf`/`p` top-level or namespaced methods with context, conflict validation, and `<workflow_custom_methods>` prompt injection), persisted phase checkpoints (`workflow-runs/`), workspace reports (`workflow-out/`), completion notifications via `bearbot.prompt`, `ui/internal/workflow` event storage via `bearbot-ui` `ingest.sock` and read-only Web UI workflows page (DESIGN 7.13, `UI_DESIGN.md`) |
| `README.md` | administrators | `/bb` and `!` commands, configuration, vault setup and commands |
| `docs/content/docs/` (and `docs/app/(home)/`) | human administrators | user-facing guides, commands, configuration, Web console pages, file layout and operations (omit internal development details) |
| this file | Claude Code | the architecture summary below |

The documentation site under `docs/` targets human administrators. Whenever a change adds or alters user-facing features, commands, configuration, Web console pages, or workspace/profile file layouts, update the corresponding pages in `docs/content/docs/` (and `docs/app/(home)/` when applicable) in the same change. Write docs site content from an administrator's usage and operations perspective without internal development details, and never use `docs/` as an implementation reference (consult `DESIGN.md`, `VAULT_DESIGN.md`, `UI_DESIGN.md`, and the codebase for implementation details).

## Commands

Run these from the repository root unless noted. Install dependencies with `npm ci`.

| Task | Command |
|---|---|
| Static test-quality & parity lint (zero model) | `npm run typecheck:alint && npm run lint:static && node_modules/.bin/vitest run tools/alint-plugin/test` |
| Semantic `alint` review on dirty files (requires a model with tool calls) | `npm run lint:semantic` |
| Semantic SARIF for dirty files | `npm run --silent lint:sarif` (redirect stdout to a file in `/tmp`) |
| Explicit local full semantic review, including current cross-component tests and all configured agent reviews | `npm run lint:semantic:all` |
| Build gateway (`gateway/dist/main.js`; the Go e2e tests need it) | `npm run build -w gateway` |
| Typecheck gateway and its tests | `npm run typecheck -w gateway` |
| Typecheck bearbot-im, SDK, recovery | `node_modules/.bin/tsc -p extensions/tsconfig.json` and `node_modules/.bin/tsc -p extensions/bearbot-recovery/tsconfig.json` |
| Gateway tests (shuffled order in CI) | `npm test -w gateway -- --sequence.shuffle` (a single file: `npm test -w gateway -- test/<name>.test.ts`) |
| Web UI client & app typecheck, build, tests and pack check (shuffled order in CI) | `npm --prefix ui ci && npm --prefix ui run build -w @bearbot/ui-client && npm --prefix ui run typecheck -w @bearbot/ui-client && npm --prefix ui run typecheck:test -w @bearbot/ui-client && npm --prefix ui run typecheck -w bearbot-ui-web && npm --prefix ui run typecheck:test -w bearbot-ui-web && npm --prefix ui run build -w bearbot-ui-web && node_modules/.bin/vitest run ui/packages/client/test ui/web/test --sequence.shuffle && npm --prefix ui run verify:pack -w @bearbot/ui-client` |
| Web UI Go vet and race tests | `cd ui && go vet ./... && go test -race -count=1 ./...` |
| Extension tests | `node_modules/.bin/vitest run extensions` (a single file or test: `node_modules/.bin/vitest run extensions/bearbot-im/test/e2e.test.ts -t "<name>"`) |
| Go vet, internal race tests and e2e tests | `cd daemon && go vet ./... && go test -race -count=1 -timeout 20m ./cmd/... ./internal/... && go test -count=1 -timeout 40m ./e2e/...` |
| Vault package tests | `cd daemon && go test -count=1 ./internal/vault/... ./internal/api ./internal/cli ./cmd/bearbot-vault` |
| A single Go test | `cd daemon && go test -count=1 -run '^TestName$' ./e2e/` (or `./internal/<pkg>/`) |
| Regenerate drizzle migrations | `npm run db:generate -w gateway` |

- The `daemon/e2e` suite takes about 11 minutes, which exceeds the default `go test` timeout of 10 minutes, so always pass `-timeout`.
- The gateway console tests need util-linux `script` and `tmux`. The Go and TS test environments symlink `/usr/bin/python3.14`, `/usr/bin/uv` and `/usr/bin/uvx`.
- Run `gofmt` on Go changes.
- No test needs a model service or real IM credentials. Tests that need a model write provider `testprovider` with an address that refuses connections.
- Vault tests in `internal/vault` (including `internal/vault/proto`, `internal/vault/netfilter`, `internal/vault/cli`), `internal/api`, `internal/cli`, `cmd/bearbot-vault` and e2e (`TestVaultCLIDisabled`, `TestVaultEnabledRejectedRootless`, `TestLoginVaultCertsMissing`) are part of the Go test commands. Tests requiring root and `CAP_NET_ADMIN` (`TestRuntimeRootPrerequisites`, `TestLocalInstallExistsRemoveWithCapability`, `TestVaultHandleConnectionRejectsNonInterceptedPortAndLocalAddr`, `TestHelperSubprocessPrivilegedCapDropAndIdentity`) call `t.Skip` when run as a normal user and are executed without skipping in the CI `privileged-tests` container job. The full container redirect scenarios are in VAULT_DESIGN.md section 11.

### Required alint checks

For **every bug fix**, including test and CI failures, review the recurring pattern before finishing:

1. Record the trigger, violated requirement and observable result. Search for other implementations and future changes that could repeat the mistake. Check the existing alint rules and their actual file coverage.
2. If the pattern can recur and a rule can distinguish it from valid code using concrete evidence, add or strengthen an alint rule **in the same change and commit as the fix**. Include the regression test for the behavior. Prefer a deterministic check when possible; use a focused semantic rule for decisions that need context.
3. Run the rule on the real failing revision and fixed code, plus a valid nearby example. Report the results, including false positives or missed cases. For each fix with no rule change, state which rule already covers it or why the problem is specific to one case or cannot be identified reliably. Include this review in the handoff even when no commit was requested.

Read [the project alint skill](.agents/skills/bearbot-alint/SKILL.md) when adding, changing or evaluating rules, file selection, model prompts, or SARIF reporting.

Before finishing any code or test change, run these checks from the repository root alongside the tests for the affected components:

1. Run `npm run typecheck:alint && npm run lint:static && node_modules/.bin/vitest run tools/alint-plugin/test` to check the plugin, scan the repository and run the rule tests. CI runs the same checks.
2. Run `npm run lint:semantic` before committing so it can review staged, unstaged and untracked files. This step requires a configured model provider. If it cannot run, report the reason and which files still need review. Model outages do not block commits. CI runs incremental semantic review only on eligible pull requests, cancels older runs for the same pull request and restores `.alintcache` for that pull request. Static scans use `--no-cache` to preserve semantic entries. Use a separate `--cache-location` or `--no-cache` for individual rule experiments. Full review requires an explicit local request. Static checks must pass before committing and releasing.
3. Review each diagnostic against the code. Fix issues introduced by the change and rerun the affected checks. Report unrelated findings separately and explain any dismissed diagnostics.

### Testing rules

All tests use real components: real `bearbotd`, `bearbot-ui`, gateway, pi processes, git, uv and npm. Do not use stand-in adapters or servers, `vi.fn()`, `vi.spyOn()`, `vi.mock()`, `vi.stubGlobal()`, or module replacement. The following hand-rolled stand-ins and anti-patterns are equally forbidden (and enforced by `alint.config.ts`, `ui/web/alint.config.ts`, and `npm run lint:static`):

- Hand-rolled internal Unix socket servers replacing `agent.sock`, `gateway.sock`, `gateway-ctl.sock`, `ui-ctl.sock`, or `ingest.sock`, fake child scripts (`node -e`, `#!/bin/sh sleep`) standing in for real binaries, or `net.Pipe()` RPC stand-ins mutating unexported runtime fields.
- Type-cast mutations of private runtime state (e.g. `(bridge.dispatcher as unknown as { current }).current`), synthetic `extensionRunner.emit(...)` event injection (only `session_start`/`session_shutdown` lifecycle teardown is permitted), or simulating browser globals (`CacheStorage`, `localStorage`, `ServiceWorkerGlobalScope`, `Proxy`-forged `Response.type`) inside `ui/web/test/`.
- Exporting zero-production-caller helpers, hooks (e.g. test-only config fields), or internal page/module helpers solely for unit tests. Test behavior through production entrypoints.
- Fixed wall-clock sleeps (`time.Sleep`, `setTimeout`, `wf.sleep`) used to wait for async readiness or assert negative outcomes; synchronize with `waitFor`, channels, or real business signals, and reset shared DB/module/locale state in `beforeEach`.
- Changes touching cross-process or cross-extension contracts (env-var cleanup, `Symbol.for(...)` bridges, `pi.events`, `SO_PEERCRED` auth, tool registrations, or HTTP/Unix routes) must update real combined integration tests and remove obsolete placeholder tests.

Tests run as a normal user through rootless mode:

- `bearbotd --root <dir> --rootless <subcommand>` prefixes every path with `<dir>`. With `--rootless`, children run as the current user and ownership is never changed.
- `daemon/internal/testenv` builds the test root under `/tmp`, because unix socket paths are limited to 108 bytes. It symlinks the repository's gateway, extensions, sdk, skills, recovery-profile and `node_modules` pi into the root and writes `bearbot.toml` from a template. In `--rootless` the `bearbot-vault` account is not resolved and `[vault] enabled = true` is rejected.
- `extensions/bearbot-im/test/daemon-env.ts` is the TypeScript copy of the same environment. `TestDaemonEnvTSParity` and `bearbot-static/daemon-env-parity` enforce symlink, base-directory, and TOML section/key parity between both files.

Architecture refer to: ARCHITECTURE.md. Content may be stale, remember to keep this up to date when you edit.
