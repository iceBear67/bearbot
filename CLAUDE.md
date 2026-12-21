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
| `skills/bearbot-recovery/SKILL.md` | the recovery agent | the repair flow (DESIGN 5.7, 10) |
| `extensions/bearbot-im/prompt/*.md` | the model, in every turn | the turn text (DESIGN 7.3), roles (7.4), btw (7.11) |
| `README.md` | administrators | `/bb` and `!` commands, configuration, vault setup and commands |
| this file | Claude Code | the architecture summary below |

## Commands

Run these from the repository root unless noted. Install dependencies with `npm ci`.

| Task | Command |
|---|---|
| Build gateway (`gateway/dist/main.js`; the Go e2e tests need it) | `npm run build -w gateway` |
| Typecheck gateway and its tests | `npm run typecheck -w gateway` |
| Typecheck bearbot-im, SDK, recovery | `node_modules/.bin/tsc -p extensions/tsconfig.json` and `node_modules/.bin/tsc -p extensions/bearbot-recovery/tsconfig.json` |
| Gateway tests | `npm test -w gateway` (a single file: `npm test -w gateway -- test/<name>.test.ts`) |
| Web UI typecheck and build | `npm --prefix ui/web ci && npm --prefix ui/web run typecheck && npm --prefix ui/web run build` |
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

## Architecture

### Processes

`bearbotd` (Go, runs as root) is the container entry and starts every other process. Children switch to a different user through `SysProcAttr.Credential`; as root, `bearbotd __spawn` applies the credential, supplementary groups and capability restrictions (see Credential vault). Every child starts with `setsid`, so none has a controlling terminal.

| Process | User | Role |
|---|---|---|
| gateway | `bearbot-gw` | The only holder of the chat-sdk `Chat` object. It stays connected to the IM platforms while the agent is broken or stopped. |
| agent process | `bearbot` | `pi --mode rpc` with the `bearbot-im` extension loaded via `-e`. |
| trial run | `bearbot` | A temporary pi started during a check. |
| recovery | `bearbot` | pi with its own profile and the `bearbot-recovery` extension. |
| `bearbot-vault` | `bearbot-vault` | The credential proxy, started only when `[vault] enabled = true`. It listens on loopback `127.0.0.1:15001` (and `[::1]:15001` when IPv6 is available), terminates matching TLS, replaces placeholder tokens in HTTP/1.1 and HTTP/2 requests, cleans responses and reports audited host names. |
| `bearbot-ui` | `bearbot-ui` | The Web console server, started only when `[ui] enabled = true`. It serves `/ui` and `/ui/api/v1/*` and talks to the daemon over `ui-ctl.sock`; it has no supplementary groups and cannot read `/bearbot/config` or `/bearbot/profile`. Passkey credentials live in `/bearbot/config/ui-auth.db`; `[ui]` child startup/backoff follows the vault pattern. |

The sockets live in `/run/bearbot/`:

| Socket | Protocol | Connection |
|---|---|---|
| `gateway.sock` | newline-delimited JSON-RPC | `bearbot-im` → gateway. Carries messages, posts and history. The gateway sends one request back: `btw`. |
| `gateway-ctl.sock` | newline-delimited JSON-RPC | daemon ⇄ gateway. Both sides send requests: status, `/bb` command actions, tokens, notifications, agent state. |
| `agent.sock` | HTTP/JSON | `bearbot-im` and recovery → daemon. Carries check, apply, snapshot restore, the classifier turn record and recovery reports. Which endpoints are accepted depends on the current daemon state. |
| `admin.sock` | HTTP with NDJSON responses | `bearbotd` CLI subcommands → daemon, including `/admin/v1/vault/...`. |
| `vault-ctl.sock` | newline-delimited bidirectional JSON-RPC 2.0 | daemon ⇄ `bearbot-vault` (`root:bearbot-vault 0660`, peer UID and PID checked). Methods: `init`, `ready`, `snapshot.update`, `hosts.clear`, `audit.report`, `connections.close`. |
| `ui-ctl.sock` | HTTP/JSON and NDJSON event stream | `bearbot-ui` → daemon (`root:bearbot-ui 0660`, peer UID and current `bearbot-ui` child PID checked). Auth/passkey ceremonies, query/control endpoints, `/ctl/v1/events` and `/ctl/v1/logs/stream`; `bearbot-ui` proxies browser requests here. |

The daemon also talks to the agent over pi's stdin/stdout RPC: `get_state` for heartbeats, `abort`, `compact`, and the event stream.

Every node script, including pi, tsc and npm, starts as `<node> <script>`. `<node>` is resolved from the daemon's PATH, because the PATH of the children begins with the agent-writable `/bearbot/profile/bin`. pi processes run with `JITI_FS_CACHE=false`. Keep both rules when you add new child processes.

### Daemon (`daemon/`)

- `cmd/bearbotd/run.go` holds the startup order and shutdown (DESIGN 5.2). `main.go` defines the cobra commands and the hidden `__snapshot scan|restore` and `__spawn` helpers.
- `internal/agent` owns the state machine (DESIGN 5.4) and runs every state change on a single lifecycle goroutine:
  - The states are STARTING, RUNNING, DRAINING, RESTARTING, INCIDENT, REPAIRING, MAINTENANCE and ROLLING_BACK.
  - `incident` (repair flow and maintenance) and `rollback` reach the state and the process through the `Host` interfaces of `agent`.
  - A change lock serializes check, apply, snapshot restore, rollback and the repair commits.
- `internal/state` holds `state.json`, which is written atomically and rejects unknown fields. Its fields include `runningSnapshot`, `lastGoodPending` and `probationUntil`, which drive probation: whenever `runningSnapshot` changes, set `lastGoodPending`, and the next start then enters a probation window of fixed length. At the end of the window, `last-good` moves to `runningSnapshot`.
- `internal/snapshot` manages the bare repo `profile/bearbot/snapshots.git`:
  - Root never opens workspace files. It runs `bearbotd __snapshot scan` and `restore` as user `bearbot`, imports the returned pack with `unpack-objects --strict`, validates every entry, and builds trees and commits itself.
  - Snapshot refs: `init`, `apply/<n>`, `incident/<id>/...`, `rollback/<n>/before|after`, `resume/<n>`, `last-good`. Refs are validated with a regular expression, and git calls pass `--end-of-options`.
- `internal/check` runs the location check, the tsc type check and the trial run. `internal/classifierturn` compares `CLASSIFIER.md` after each member turn and restores it if the turn changed it. `internal/wire` holds the JSON types shared between packages.

### Credential vault (`daemon/internal/vault/`, `daemon/cmd/bearbot-vault/`)

`VAULT_DESIGN.md` is the detailed design; DESIGN.md section 17 summarizes the current code. Main points:

- `[vault]` config defaults to `enabled = false`, `intercept_tcp_ports = [80, 443]`, `block_udp_ports = [443]`, `upstream_proxy = ""`. All ports must be 1..65535 and unique, and `intercept_tcp_ports` must not contain the fixed proxy listen port 15001; `upstream_proxy` is empty or `http://[user:pass@]host[:port]` without path/query/fragment (default port 80); these checks also run while disabled. Enabling requires the daemon to run as root with `CAP_NET_ADMIN`, the `bearbot-vault` user/group, and `bearbot`/`bearbot-vault` groups not containing each other; `--rootless` rejects enabled mode. `/bearbot/config/vault.db` and `vault-audit.db` (and existing `-wal`/`-shm`) must be root-owned 0600.
- `internal/layout` resolves the vault paths (`/run/bearbot/vault-ctl.sock`, `/run/bearbot/vault`, `/run/bearbot/vault-ca`, `/usr/local/share/ca-certificates/bearbot-vault.crt`, `vault.log`). When enabled, `vaultEnv` adds `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`, `PIP_CERT`, `NPM_CONFIG_CAFILE` (`/run/bearbot/vault-ca/ca-bundle.pem`), `NODE_EXTRA_CA_CERTS` (`/usr/local/share/ca-certificates/bearbot-vault.crt`) and `UV_NATIVE_TLS=true` to `AgentEnv`, `RecoveryEnv` and `ToolEnv`; `snapshot.Open` receives the config so npm restore runs with them. `bearbotd login` checks both CA files exist when enabled.
- `internal/proc.HelperCommand` (`bearbotd __spawn <uid> <gid> [groups...] -- <path> [args...]`) is used for every child started with a `Credential` as root: it drops `CAP_NET_ADMIN`, `CAP_NET_RAW`, `CAP_SYS_ADMIN`, `CAP_SYS_PTRACE` and `CAP_SYS_RAWIO` from the bounding set, sets supplementary groups/gid/uid, clears the permitted/effective/ambient capability sets and execs the target with the same PID. `bearbot` and `bearbot-vault` get a non-nil empty group slice; gateway keeps its group list; rootless does not use the helper.
- `cmd/bearbotd/run.go` order: disabled mode cleans residual trust files and (if root) runs `update-ca-certificates --fresh` and removes the `inet bearbot_vault` table when `CAP_NET_ADMIN` is available. Enabled mode validates prerequisites, creates `/run/bearbot/vault` (`root:bearbot-vault 0750`), `/run/bearbot/vault-ca` (`root:root 0755`) and `vault.log` (`root 0600`), opens/validates both SQLite databases, generates the ephemeral ECDSA P-256 root CA, listens on `vault-ctl.sock` (`root:bearbot-vault 0660`, `SO_PEERCRED` UID/PID check), starts `bearbot-vault`, completes `init`/`ready`, installs and verifies `inet bearbot_vault`, writes `/usr/local/share/ca-certificates/bearbot-vault.crt` (root 0644), runs `update-ca-certificates` and copies `/run/bearbot/vault-ca/ca-bundle.pem` (root 0644) before gateway and agent start. Shutdown after agent/gateway stops vault, removes the table, deletes trust files and runs `update-ca-certificates --fresh`, then closes databases and `vault.log`; startup failure runs the same cleanup. A vault exit or control disconnect keeps the redirect table and restarts vault with 1 s to 60 s backoff, resending the same CA and current snapshot; snapshot push timeout is 5 s, failures print “尚未同步到 vault” and retry with 1 s to 60 s backoff. `vault remove` asks vault to close idle upstream connections for the removed credential's host suffixes (all when unrestricted or unknown).
- `internal/vault`: `store.go`/`sqlite.go` keep `vault.db` (SQLite via `modernc.org/sqlite`, STRICT `vault_meta`/`credentials`/`credential_hosts`, root 0600) and validate schema, placeholder uniqueness and fields; `types.go`/`snapshot.go`/`scanner.go` compile immutable snapshots (`bbv1_` + 32 base32 tokens, host suffix, path prefix and placement checks, per-host matcher LRU, streaming replacement and response-cleaning encodings including Base64 and `authorization:basic`); `manager.go` caches the snapshot and syncs changes; `audit.go`/`reporter.go` implement the WAL host audit database (24 h retention, 50,000 kept, 100,000 force cleanup with `VACUUM`, pause/retry) and bounded reporter (2048 LRU, 4096 queue, 60 s refresh); `control.go` defines the JSON-RPC methods and error codes; `runtime.go` owns databases, CA, control socket, vault supervision, nftables and trust files.
- `internal/vault/proto`: `ProtocolHandler`/`Dispatcher` (`ErrNotHandled` falls through to raw forwarding); `https` handler parses TLS ClientHello (up to 64 KiB, fragmented records, SNI/ALPN), terminates TLS only when the SNI has candidates and ALPN allows `http/1.1`/`h2`, issues cached ECDSA P-256 7-day leaf certificates from the ephemeral CA and verifies upstream certificates; `http` handler covers HTTP/1.1 only (no h2c). Request replacement enforces host, path, placement and `apply_to_http` (default off), streams bodies with gzip/deflate and chunked/trailer/`Expect: 100-continue`, handles SSE and HTTP/1.1 `Upgrade` tunneling, rejects ambiguous/invalid requests and disables replacement for unsafe encoded paths. Responses are cleaned only for credentials replaced in that request, with `Content-Length` removed and chunked/HTTP/2 framing; upstream `Content-Encoding` outside identity/gzip/deflate returns 502 when replacements happened. HTTP/2 uses `golang.org/x/net/http2`; the upstream pool is keyed by `(destination IP, port, SNI)` with a bounded LRU and force-HTTP/1.1 for plaintext/upgrade requests. When `[vault] upstream_proxy` is set, every upstream TCP connection (MITM, plain HTTP, raw forwarding, handler dials) first opens an HTTP `CONNECT targetIP:port` tunnel to that proxy with optional `Proxy-Authorization: Basic`; failures fail the connection (HTTP 502 or closed raw connection) without falling back to direct dialing, and proxy credentials never appear in logs or errors.
- `internal/vault/netfilter`: `inet bearbot_vault` has `output_nat` (TCP `meta skuid` bearbot, non-loopback, intercept ports → DNAT `127.0.0.1:15001` / `[::1]:15001`) and `output_filter` (UDP block ports rejected with port unreachable), plus IPv6 detection; `OriginalDst` reads `SO_ORIGINAL_DST`/`IP6T_SO_ORIGINAL_DST`, and `IsLocalAddr` rejects loopback and container interface addresses.
- `internal/vault/cli` registers `bearbotd vault add|update|rotate|get|list|remove|status|hosts|hosts clear` from `internal/cli`. Secrets are read with `term.ReadPassword` on a terminal or from stdin and never appear in argv. `internal/api/vault.go` serves `/admin/v1/vault/...` on `admin.sock`; every vault endpoint and `logs vault` return “凭据库未启用” while disabled. `status` appends the vault process, version sync and audit state.

### Web UI (`daemon/internal/ui/`, `ui/`, `extensions/bearbot-telemetry/`)

`UI_DESIGN.md` is the detailed design. Main points:

- `[ui] enabled` defaults to false; `listen`, `base_url`, `passkey`, `rp_id`, `rp_name`, `session_ttl` and `login_token_ttl` are validated in `internal/config` even while disabled (`base_url` is normalized, including stripping default HTTP/HTTPS ports). Enabling requires the `bearbot-ui` user/group in root mode and rejects a port conflict with `gateway.http.listen`; `--rootless` uses the current user.
- `daemon/internal/ui`: `auth.go` owns Passkey WebAuthn ceremonies and CLI-approved challenges (`bbui-<26 base32>` tokens; only hashes kept in memory; pending challenge and ceremony caps), `store.go` keeps `/bearbot/config/ui-auth.db` (SQLite WAL, root 0600), `runtime.go` supervises `bearbot-ui` with 1 s to 60 s backoff, `hub.go` carries daemon events to the event stream.
- `internal/api/uisock.go` serves `ui-ctl.sock`: `/ctl/v1/auth/*` Passkey/token endpoints, `/ctl/v1/overview`, session/threads/logs/incidents/snapshots/diagnostics/vault queries and controls, `/ctl/v1/events` (NDJSON hub stream) and `/ctl/v1/logs/stream` (tail + follow via `LogWriter.SubscribeTail`; `tail=0` subscribes without replaying the old tail). `bearbot-ui` revalidates sessions against `/ctl/v1/auth/passkeys` on event-stream open and every 30 s, so a missed revocation event still invalidates sessions; WebSocket clients close at `ExpiresAt`.
- `ui/` is a separate Go module (`cmd/bearbot-ui`, `internal/server`, `internal/auth`, `internal/ctlclient`). The HTTP server redirects `/` to `/ui`, checks `Origin == base_url` and `X-Bearbot-UI: 1` for mutating API calls, serves the embedded Vite build from `ui/internal/server/dist` (the tracked `.gitkeep` keeps clean checkouts compiling; build `ui/web` before expecting assets), and proxies API calls to `ui-ctl.sock`. `ui/web` is the React/Vite frontend source; build with `npm --prefix ui/web ci && npm run build`.
- `extensions/bearbot-telemetry` is preloaded into the main agent via `-e` in `AgentArgs` and is disabled by `BEARBOT_TELEMETRY_DISABLED=1` when `[ui] enabled = false`. It reports usage/turn/live telemetry to `agent.sock`; `internal/telemetry` stores 90-day history and aggregates, `internal/sysmon` samples `/proc`/cgroup/statfs every 2 s.
- Gateway thread notifications are gated by `uiThreadEvents` in `gateway.json` (set from `[ui] enabled`); daemon only registers the notification handler while the UI is enabled. CLI commands are `bearbotd ui approve <token>`, `bearbotd ui passkey list|revoke <key-id>`, and `logs ui`; `status` appends UI runtime/auth state.

### Gateway (`gateway/src/`)

- The daemon generates `/run/bearbot/gateway.json` from `bearbot.toml` and passes `[gateway.env]` entries in the gateway's environment; the gateway reads that file for its configuration.
- The gateway receives all messages through `onDirectMessage`, `onNewMention` and `onNewMessage(/[\s\S]*/)` with the `concurrent` strategy; Slack message edits arrive through `onMessageUpdated`. Handlers only write to SQLite and return; queueing, merging and debouncing happen in `bearbot-im`.
- `platforms.ts` builds the adapters. Slack runs in socket mode through `GatewaySlackAdapter`, which looks up the bot user id and starts the socket inside the same 1 s to 60 s retry loop as Telegram and QQ, and caches channel names looked up in the background (DESIGN 6.2.3).
- Data is stored in SQLite through drizzle (migrations in `gateway/drizzle/`), and `state/sqlite-state.ts` is the chat-sdk `StateAdapter` on the same database.
- `commands.ts` handles `/bb` commands, `tokens.ts` the admin tokens, and `console-adapter.ts` the console platform. The console runs on file descriptors 3 and 4, which the daemon hands over from its own stdin and stdout. Its sender is the built-in administrator `console:operator`.
- `btw.ts` handles `!bb <question>` from admins: it never enters `message_log` and goes to `bearbot-im` as a `btw` request (DESIGN 6.9). `!steer <text>` from admins goes the other way: `ingest.ts` records it as a trigger message with `steer: true`, which `bearbot-im` inserts into the sender's own turn whatever the binding's `interrupt` is (DESIGN 6.10).
- `safe-open.ts` opens workspace files without following symlinks.

### bearbot-im (`extensions/bearbot-im/`)

- `bridge.ts` connects to the gateway and the daemon.
- `pipeline.ts` runs subscribers and middleware.
- `dispatch.ts` keeps one queue for all bound channels and hands messages to `pi.sendUserMessage`. It tracks the dispatched turn itself, because a rejected dispatch is reported only as an `extension_error` on `<runtime>`/`send_user_message`, which the daemon forwards.
- `classifier.ts` gates tool calls in `tool_call` for member turns.
- `btw.ts` answers `btw` requests in a separate in-memory pi session (`createAgentSession`) seeded with the main session's current messages, with only `read`, `grep`, `find` and `ls`; the main session is not interrupted and does not see the exchange (DESIGN 7.11).
- Other extensions get the API over `pi.events` through `sdk/index.ts`. Module state is not shared across extensions, because jiti uses `moduleCache: false`.

### Self-modification flow (DESIGN 9)

1. The agent edits `workspace/.pi/`.
2. `bearbot_check` runs the location check, the type check and the trial run.
3. `bearbot_apply` commits the `apply/<n>` snapshot and restarts the agent with the same session id after the current turn.
4. The new process runs a confirmation turn and then enters probation.

If the agent exits inside probation or fails to start, the daemon opens an incident. The incident goes to recovery, then to a check, then to a restart in probation. When recovery cannot fix it, the daemon enters maintenance; administrators then run `/bb repair`, `/bb resume` or `/bb rollback`. Rollback is handled by gateway and daemon only, so it works even when the agent's own extensions lock it up.
