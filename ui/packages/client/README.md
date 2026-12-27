# `@bearbot/ui-client`

Framework-agnostic TypeScript HTTP API and WebSocket client for the `bearbot-ui` backend (`/ui/api/v1` and `/ui/api/v1/ws`).

- Zero runtime dependencies (uses standard `fetch` and `WebSocket`).
- Ships ESM JavaScript and full `.d.ts` declarations.
- Strictly bounded public `exports` (`.`, `./http`, `./ws`, `./types`).

## Installation

```bash
npm install @bearbot/ui-client
```

## Public Entrypoints

| Subpath | Contents |
|---|---|
| `@bearbot/ui-client` | Full public API (`createBearbotClient`, `ApiError`, `isUnauthenticatedAuthPath`, `createWSManager`, `WSManager`, `wsTopics`, and all protocol types) |
| `@bearbot/ui-client/http` | HTTP API client (`createBearbotClient`, `ApiError`, `isUnauthenticatedAuthPath`, client options & error types) |
| `@bearbot/ui-client/ws` | WebSocket subscription manager (`createWSManager`, `WSManager`, `wsTopics`, `WSStatus`, `WSEvent`, `WSTopic`) |
| `@bearbot/ui-client/types` | TypeScript interfaces for bearbot UI REST and WebSocket payloads |

## Quick Example

```ts
import { ApiError, createBearbotClient, createWSManager, wsTopics } from "@bearbot/ui-client";

const client = createBearbotClient({
  onUnauthorized: () => {
    ws.stop();
    // Redirect to your custom login screen
  },
});

const ws = createWSManager({
  onRevoked: () => {
    // Session expired or Passkey revoked
  },
});

const [config, me] = await Promise.all([client.getAuthConfig(), client.getAuthMe()]);
if (me.authenticated) {
  const overview = await client.getOverview();
  console.log(overview.agent.state, config.rpName);

  const unsubscribe = ws.subscribe(wsTopics.overview, (ev) => {
    console.log("overview event", ev.ts, ev.data);
  });
  ws.start();
  // Call unsubscribe() and ws.stop() on teardown.
}
```

## Connecting a Custom UI to Your bearbot Instance

`bearbot-ui` enforces same-origin security for browser sessions:

- Authenticated sessions use an `HttpOnly` cookie scoped to `/ui`.
- Mutating HTTP requests (`POST`, `PUT`, `DELETE`) require `X-Bearbot-UI: 1` (sent automatically by `createBearbotClient`) and `Origin === base_url`.
- WebSocket connections at `/ui/api/v1/ws` require `Origin === base_url` and the session cookie.

Because of these checks, serve your custom UI under the same origin as `bearbot-ui`:

- **Development**: Configure your dev server (for example Vite `server.proxy`) to forward `/ui/api` (with `ws: true`) to `bearbot-ui` (`http://127.0.0.1:18080`).
- **Production**: Place a reverse proxy (Caddy/Nginx) in front of `bearbot-ui`, routing `/ui/api/*` to `bearbot-ui` and serving your custom static bundle at `/ui/*` while setting `[ui].base_url` in `bearbot.toml` to the public origin.

For a complete standalone project, see `examples/custom-ui` in the [bearbot repository](https://github.com/iceBear67/bearbot/tree/main/examples/custom-ui).

## Versioning Policy

- In-repository `ui/packages/client/package.json` keeps a placeholder version (`0.0.0-dev`) for local workspace development; CI rewrites it automatically from the git release tag (or manual workflow input) during publishing.
- Published package versions track bearbot release tags one-to-one: tag `vX.Y.Z` publishes `@bearbot/ui-client@X.Y.Z` under `latest`; prerelease tags such as `v1.1.0-nightly` publish under their prerelease dist-tag (`nightly`).
- Breaking changes to exported symbols, TypeScript payload contracts, or `/ui/api/v1` wire compatibility increment the SemVer major version and are documented in GitHub Releases.
- Custom UIs should pin or use a caret range matching their bearbot deployment version (or install `@bearbot/ui-client@nightly` when tracking nightly builds).
