const CACHE_NAME = "bearbot-ui-shell-v2";
const PRECACHE_URLS = [
  "/ui/manifest.webmanifest",
  "/ui/theme-init.js",
  "/ui/locale-init.js",
  "/ui/icons/icon-192.png",
  "/ui/icons/icon-512.png",
  "/ui/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("bearbot-ui-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith("/ui")) return;
  if (url.pathname.startsWith("/ui/api/")) return;

  if (url.pathname.startsWith("/ui/assets/") || url.pathname.startsWith("/ui/icons/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const resp = await fetch(req);
        if (resp.ok && resp.type === "basic") {
          void cache.put(req, resp.clone());
        }
        return resp;
      }),
    );
    return;
  }

  if (
    req.mode === "navigate" ||
    url.pathname === "/ui" ||
    url.pathname === "/ui/" ||
    url.pathname === "/ui/manifest.webmanifest" ||
    url.pathname === "/ui/theme-init.js" ||
    url.pathname === "/ui/locale-init.js"
  ) {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp.ok && resp.type === "basic") {
            const copy = resp.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return resp;
        })
        .catch(async () => {
          const cached = await caches.match(req);
          if (cached) return cached;
          if (req.mode === "navigate") {
            const fallback = (await caches.match("/ui/")) || (await caches.match("/ui"));
            if (fallback) return fallback;
          }
          const acceptLanguage = (req.headers.get("Accept-Language") || "").toLowerCase();
          const english = acceptLanguage.length > 0 && !acceptLanguage.split(",").some((part) => part.trim().startsWith("zh"));
          const fallbackText = english
            ? "Offline and no cached content available. Check your network connection and try again."
            : "离线且暂无缓存，请检查网络连接后重试。";
          return new Response(fallbackText, {
            status: 503,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        }),
    );
  }
});
