# Custom UI Example (`@bearbot/ui-client`)

Minimal standalone Vite + TypeScript project showing how another bearbot instance can install `@bearbot/ui-client`, build a custom UI, and connect it to `bearbot-ui`.

## Local Development

1. Start your bearbot instance with `[ui] enabled = true` (default listen address `127.0.0.1:18080`) and set `[ui].base_url` to your dev server origin (for example `http://localhost:5173`).
2. Install dependencies and run Vite:

```bash
npm install
BEARBOT_UI_TARGET=http://127.0.0.1:18080 npm run dev
```

Open `http://localhost:5173/ui/`. Vite proxies `/ui/api` (including WebSocket upgrades on `/ui/api/v1/ws`) to your bearbot instance while preserving same-origin cookies and `Origin` headers.

## Production Build & Reverse Proxy

```bash
npm run build
```

Serve `dist/` at `/ui/` and proxy `/ui/api/` to `bearbot-ui` on the same public origin (configured as `[ui].base_url` in `bearbot.toml`). Example Nginx configuration:

```nginx
server {
  listen 443 ssl;
  server_name bearbot.example.com;

  location /ui/api/ {
    proxy_pass http://127.0.0.1:18080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
  }

  location /ui/ {
    alias /srv/custom-bearbot-ui/dist/;
    try_files $uri $uri/ /ui/index.html;
  }
}
```
