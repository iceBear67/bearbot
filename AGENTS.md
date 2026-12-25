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
| `extensions/bearbot-subagent/` | the agent and administrators | markdown subagent definitions (legacy pi-subagents fields `skills`/`thinking`/`inheritProjectContext`/`inheritSkills`/`agentsMd`/`defaultContext` apply to the pi backend only, plus `systemPromptMode` and `mcp:` tool aliases), `transport: acp` local external-command ACP backend (`command`/`args`/`cwd`/`env`, host tools and `contact_supervisor` via native ACP v1 `mcpServers` HTTP/stdio on a shared local loopback MCP server routed by `/mcp/<runId>` + per-run bearer token, no inherited builtins, secret-redacted stderr/JSON-RPC errors/stopReason/bridge token, 1 MiB stdout caps and process-group cleanup), tool inheritance/deny rules, per-dispatch `attachedFiles` (prompt list for pi; comma-joined `BEARBOT_SUBAGENT_ATTACHED_FILES` env for ACP instead of prompt, persisted for resume) and `extraTools` (pi and ACP; unmatched selectors error), 5-hour default timeout, resumable persisted sessions (`backend`/`acpSessionId`; ACP keeps a header-only placeholder `.jsonl`, session/resume and session/load replays suppressed, failed resume falls back to a fresh session), completion notifications via `bearbot.prompt`, scoped `bearbot-subagent:connect` bridge for workflows, Web UI subagents page (DESIGN 7.12, `UI_DESIGN.md`) |
| `extensions/bearbot-workflow/` | the agent and administrators | `workflow_run`/`workflow_list`/`workflow_status`/`workflow_reply`/`workflow_cancel`/`workflow_resume` multi-phase JS subagent orchestration in `quickjs-wasi` sandboxes (`wf.phase`, `wf.ask`/`p.ask` supervisor decision prompts with `waiting` status, admin-only chat cards/buttons/`workflow_reply`/Web UI replies, restart-persistent waiting & timeout convergence, dynamic `spawn`/`start`/`spawnAll`/`resume`/`startResume`, `wf.memory`/`p.memory` plain-text shared memory stores with per-workflow/phase/spawn isolation persisted in `workflow-runs/<id>.memory/*.md`, subagent-injected `workflow_memory_read`/`workflow_memory_write`/`workflow_abort` tools for pi and ACP backends, `parseJson`, `readArtifact`), programmatic offloading via `pi.events` `bearbot-workflow:submit` (`submitWorkflow` in `sdk/index.ts`, returns `{ workflowId, done, cancel }` without waking the main session), custom sandbox method registration via `pi.events` `bearbot-workflow:register-method` (`registerWorkflowMethod` in `sdk/index.ts`, supporting sync/async `wf`/`p` top-level or namespaced methods with context, conflict validation, and `<workflow_custom_methods>` prompt injection), persisted phase checkpoints (`workflow-runs/`), workspace reports (`workflow-out/`), completion notifications via `bearbot.prompt`, daemon `internal/workflow` event/command bridge and interactive Web UI workflows page (DESIGN 7.13, `UI_DESIGN.md`) |
| `README.md` | administrators | `/bb` and `!` commands, configuration, vault setup and commands |
| `docs/content/docs/` (and `docs/app/(home)/`) | human administrators | user-facing guides, commands, configuration, Web console pages, file layout and operations (omit internal development details) |
| this file | Claude Code | the architecture summary below |

The documentation site under `docs/` targets human administrators. Whenever a change adds or alters user-facing features, commands, configuration, Web console pages, or workspace/profile file layouts, update the corresponding pages in `docs/content/docs/` (and `docs/app/(home)/` when applicable) in the same change. Write docs site content from an administrator's usage and operations perspective without internal development details, and never use `docs/` as an implementation reference (consult `DESIGN.md`, `VAULT_DESIGN.md`, `UI_DESIGN.md`, and the codebase for implementation details).

## Commands

Run these from the repository root unless noted. Install dependencies with `npm ci`.

| Task | Command |
|---|---|
| Build gateway (`gateway/dist/main.js`; the Go e2e tests need it) | `npm run build -w gateway` |
| Typecheck gateway and its tests | `npm run typecheck -w gateway` |
| Typecheck bearbot-im, SDK, recovery | `node_modules/.bin/tsc -p extensions/tsconfig.json` and `node_modules/.bin/tsc -p extensions/bearbot-recovery/tsconfig.json` |
| Gateway tests | `npm test -w gateway` (a single file: `npm test -w gateway -- test/<name>.test.ts`) |
| Web UI typecheck, build and tests | `npm --prefix ui/web ci && npm --prefix ui/web run typecheck && npm --prefix ui/web run typecheck:test && npm --prefix ui/web run build && npm --prefix ui/web test` (or `node_modules/.bin/vitest run ui/web/test`) |
| Web UI Go vet and tests | `cd ui && go vet ./... && go test -count=1 ./...` |
| Extension tests | `node_modules/.bin/vitest run extensions` (a single file or test: `node_modules/.bin/vitest run extensions/bearbot-im/test/e2e.test.ts -t "<name>"`) |
| Go vet and all Go tests | `cd daemon && go vet ./... && go test -count=1 -timeout 40m ./...` |
| Vault package tests | `cd daemon && go test -count=1 ./internal/vault/... ./internal/api ./internal/cli ./cmd/bearbot-vault` |
| A single Go test | `cd daemon && go test -count=1 -run '^TestName$' ./e2e/` (or `./internal/<pkg>/`) |
| Regenerate drizzle migrations | `npm run db:generate -w gateway` |

- The `daemon/e2e` suite takes about 11 minutes, which exceeds the default `go test` timeout of 10 minutes, so always pass `-timeout`.
- The gateway console tests need util-linux `script` and `tmux`. The Go and TS test environments symlink `/usr/bin/python3.14`, `/usr/bin/uv` and `/usr/bin/uvx`.
- Run `gofmt` on Go changes.
- No test needs a model service or real IM credentials. Tests that need a model write provider `testprovider` with an address that refuses connections.
- Vault tests in `internal/vault` (including `internal/vault/proto`, `internal/vault/netfilter`, `internal/vault/cli`), `internal/api`, `internal/cli`, `cmd/bearbot-vault` and e2e (`TestVaultCLIDisabled`, `TestVaultEnabledRejectedRootless`, `TestLoginVaultCertsMissing`) are part of the Go test commands. Tests requiring root and `CAP_NET_ADMIN` (`TestRuntimeRootPrerequisites`, `TestLocalInstallExistsRemoveWithCapability`) call `t.Skip` when those are unavailable; this repository's CI runs as a normal user and skips them. The full container redirect scenarios are in VAULT_DESIGN.md section 11.

### Testing rules

All tests use real components: real `bearbotd`, gateway, pi processes, git, uv and npm. Do not use stand-in adapters or servers, `vi.fn()`, or module replacement. Tests run as a normal user through rootless mode:

- `bearbotd --root <dir> --rootless <subcommand>` prefixes every path with `<dir>`. With `--rootless`, children run as the current user and ownership is never changed.
- `daemon/internal/testenv` builds the test root under `/tmp`, because unix socket paths are limited to 108 bytes. It symlinks the repository's gateway, extensions, sdk, skills, recovery-profile and `node_modules` pi into the root and writes `bearbot.toml` from a template. In `--rootless` the `bearbot-vault` account is not resolved and `[vault] enabled = true` is rejected.
- `extensions/bearbot-im/test/daemon-env.ts` is the TypeScript copy of the same environment. When you change templates or symlinks in one, change the other too.

Architecture refer to: ARCHITECTURE.md. Content may be stale, remember to keep this up to date when you edit.
