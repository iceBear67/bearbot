import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppScheme } from "../src/theme/theme";

const PUBLIC_DIR = path.resolve(import.meta.dirname, "../public");
const SW_SOURCE = fs.readFileSync(path.join(PUBLIC_DIR, "sw.js"), "utf8");
const THEME_INIT_SOURCE = fs.readFileSync(path.join(PUBLIC_DIR, "theme-init.js"), "utf8");
const MANIFEST_SOURCE = fs.readFileSync(path.join(PUBLIC_DIR, "manifest.webmanifest"), "utf8");

function hexFromArgb(argb: number): string {
  return "#" + (argb & 0xffffff).toString(16).padStart(6, "0");
}

function createMemoryCacheStorage(origin: string, fetchBasic: (input: RequestInfo | URL) => Promise<Response>) {
  const buckets = new Map<string, Map<string, Response>>();

  const keyFor = (req: RequestInfo | URL): string => {
    if (typeof req === "string") return new URL(req, origin).href;
    if (req instanceof URL) return req.href;
    return new URL(req.url, origin).href;
  };

  const openBucket = (name: string) => {
    let map = buckets.get(name);
    if (!map) {
      map = new Map();
      buckets.set(name, map);
    }
    return {
      async match(req: RequestInfo | URL): Promise<Response | undefined> {
        const hit = map!.get(keyFor(req));
        return hit ? hit.clone() : undefined;
      },
      async put(req: RequestInfo | URL, resp: Response): Promise<void> {
        map!.set(keyFor(req), resp.clone());
      },
      async addAll(urls: string[]): Promise<void> {
        for (const u of urls) {
          const resp = await fetchBasic(new URL(u, origin));
          if (!resp.ok) throw new Error(`precache failed for ${u}: ${resp.status}`);
          map!.set(new URL(u, origin).href, resp.clone());
        }
      },
    };
  };

  return {
    buckets,
    caches: {
      async open(name: string) {
        return openBucket(name);
      },
      async keys(): Promise<string[]> {
        return [...buckets.keys()];
      },
      async delete(name: string): Promise<boolean> {
        return buckets.delete(name);
      },
      async match(req: RequestInfo | URL): Promise<Response | undefined> {
        const k = keyFor(req);
        for (const map of buckets.values()) {
          const hit = map.get(k);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    },
  };
}

describe("public/sw.js caching and API bypass rules", () => {
  let server: http.Server;
  let origin: string;
  let serverOnline = true;
  const hitCounts = new Map<string, number>();

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (!serverOnline) {
        req.socket.destroy();
        return;
      }
      const urlPath = req.url ?? "/";
      hitCounts.set(urlPath, (hitCounts.get(urlPath) ?? 0) + 1);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`served:${urlPath}#${hitCounts.get(urlPath)}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  function loadSW(opts?: { languages?: string[] }) {
    const listeners = new Map<string, (ev: unknown) => void>();
    let skipWaitingCalled = false;
    let clientsClaimCalled = false;

    const asBasicResponse = (resp: Response): Response =>
      new Proxy(resp, {
        get(target, prop) {
          if (prop === "type") return "basic";
          if (prop === "clone") return () => asBasicResponse(target.clone());
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });

    const fetchBasic = async (input: RequestInfo | URL): Promise<Response> => {
      const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const resolved = new URL(targetUrl, origin);
      const realResp = await fetch(resolved);
      // Same-origin browser fetches produce response.type === "basic" per Fetch Standard.
      return resolved.origin === origin ? asBasicResponse(realResp) : realResp;
    };

    const store = createMemoryCacheStorage(origin, fetchBasic);
    const selfObj: Record<string, unknown> = {
      location: { origin },
      ...(opts?.languages ? { navigator: { languages: opts.languages, language: opts.languages[0] } } : {}),
      addEventListener(type: string, fn: (ev: unknown) => void) {
        listeners.set(type, fn);
      },
      skipWaiting: async () => {
        skipWaitingCalled = true;
      },
      clients: {
        claim: async () => {
          clientsClaimCalled = true;
        },
      },
    };
    vm.runInNewContext(SW_SOURCE, {
      self: selfObj,
      caches: store.caches,
      fetch: fetchBasic,
      URL,
      Request,
      Response,
    });

    const dispatchFetch = (req: Request): Promise<Response> | null => {
      let responded: Promise<Response> | null = null;
      listeners.get("fetch")?.({
        request: req,
        respondWith(p: Promise<Response>) {
          responded = p;
        },
      });
      return responded;
    };

    return {
      listeners,
      store,
      dispatchFetch,
      wasSkipWaitingCalled: () => skipWaitingCalled,
      wasClientsClaimCalled: () => clientsClaimCalled,
    };
  }

  it("precaches shell URLs on install and evicts only old bearbot-ui-* caches on activate", async () => {
    serverOnline = true;
    hitCounts.clear();
    const sw = loadSW();

    let installPromise: Promise<unknown> | null = null;
    sw.listeners.get("install")?.({
      waitUntil(p: Promise<unknown>) {
        installPromise = p;
      },
    });
    await installPromise;
    expect(sw.wasSkipWaitingCalled()).toBe(true);
    expect(sw.store.buckets.has("bearbot-ui-shell-v2")).toBe(true);
    expect(sw.store.buckets.get("bearbot-ui-shell-v2")?.has(`${origin}/ui/theme-init.js`)).toBe(true);
    expect(sw.store.buckets.get("bearbot-ui-shell-v2")?.has(`${origin}/ui/locale-init.js`)).toBe(true);

    // Seed an obsolete bearbot cache and an unrelated cache
    await sw.store.caches.open("bearbot-ui-shell-v1");
    await sw.store.caches.open("unrelated-cache-v1");

    let activatePromise: Promise<unknown> | null = null;
    sw.listeners.get("activate")?.({
      waitUntil(p: Promise<unknown>) {
        activatePromise = p;
      },
    });
    await activatePromise;
    expect(sw.wasClientsClaimCalled()).toBe(true);
    expect(await sw.store.caches.keys()).toEqual(["bearbot-ui-shell-v2", "unrelated-cache-v1"]);
  });

  it("never intercepts or caches /ui/api/*, non-GET, cross-origin, or non-/ui requests", async () => {
    serverOnline = true;
    const sw = loadSW();

    expect(sw.dispatchFetch(new Request(`${origin}/ui/api/v1/overview`))).toBeNull();
    expect(sw.dispatchFetch(new Request(`${origin}/ui/api/v1/vault/credentials/a/reveal`, { method: "POST" }))).toBeNull();
    expect(sw.dispatchFetch(new Request(`${origin}/ui/overview`, { method: "POST" }))).toBeNull();
    expect(sw.dispatchFetch(new Request("https://other.example/ui/assets/a.js"))).toBeNull();
    expect(sw.dispatchFetch(new Request(`${origin}/other`))).toBeNull();
    expect(sw.store.buckets.size).toBe(0);
  });

  it("caches /ui/assets/* cache-first and returns 503 offline fallback for uncached navigation", async () => {
    serverOnline = true;
    hitCounts.clear();
    const sw = loadSW();

    // First asset request hits the real HTTP server and caches the response
    const r1 = await sw.dispatchFetch(new Request(`${origin}/ui/assets/main.js`))!;
    expect(await r1.text()).toBe("served:/ui/assets/main.js#1");
    expect(hitCounts.get("/ui/assets/main.js")).toBe(1);

    // Wait briefly for fire-and-forget cache.put, then verify cache hit does not hit server again
    await new Promise((r) => setTimeout(r, 20));
    const r2 = await sw.dispatchFetch(new Request(`${origin}/ui/assets/main.js`))!;
    expect(await r2.text()).toBe("served:/ui/assets/main.js#1");
    expect(hitCounts.get("/ui/assets/main.js")).toBe(1);

    // Simulate network offline for uncached navigation -> 503 offline response
    serverOnline = false;
    const navReq = new Request(`${origin}/ui/overview`);
    Object.defineProperty(navReq, "mode", { value: "navigate" });
    const offlineResp = await sw.dispatchFetch(navReq)!;
    expect(offlineResp.status).toBe(503);
    expect(await offlineResp.text()).toContain("离线");
    serverOnline = true;
  });

  it("uses navigator.languages and primary Accept-Language tag for offline fallback", async () => {
    serverOnline = false;
    try {
      const enNavSw = loadSW({ languages: ["en-US", "zh-CN"] });
      const navReq = new Request(`${origin}/ui/overview`);
      Object.defineProperty(navReq, "mode", { value: "navigate" });
      const enNavResp = await enNavSw.dispatchFetch(navReq)!;
      expect(enNavResp.status).toBe(503);
      expect(await enNavResp.text()).toContain("Offline");

      const zhNavSw = loadSW({ languages: ["zh-CN", "en-US"] });
      const zhNavReq = new Request(`${origin}/ui/overview`);
      Object.defineProperty(zhNavReq, "mode", { value: "navigate" });
      const zhNavResp = await zhNavSw.dispatchFetch(zhNavReq)!;
      expect(zhNavResp.status).toBe(503);
      expect(await zhNavResp.text()).toContain("离线");

      const headerSw = loadSW();
      const headerReq = new Request(`${origin}/ui/overview`, {
        headers: { "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.5" },
      });
      Object.defineProperty(headerReq, "mode", { value: "navigate" });
      const headerResp = await headerSw.dispatchFetch(headerReq)!;
      expect(headerResp.status).toBe(503);
      expect(await headerResp.text()).toContain("Offline");
    } finally {
      serverOnline = true;
    }
  });
});

describe("PWA manifest language neutrality", () => {
  it("does not hard-code Chinese name, description or lang", () => {
    expect(MANIFEST_SOURCE).not.toMatch(/[\u4e00-\u9fff]/);
    const manifest = JSON.parse(MANIFEST_SOURCE) as Record<string, unknown>;
    expect(manifest.lang).toBeUndefined();
    expect(manifest.name).toBe("bearbot");
  });
});

describe("public/theme-init.js initialization and surface hex parity", () => {
  function runThemeInit(opts: { saved?: string | null; throwStorage?: boolean; prefersDark: boolean }) {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const metaAttrs = new Map<string, string>();
    const root = {
      classList: {
        toggle(cls: string, force: boolean) {
          if (force) classes.add(cls);
          else classes.delete(cls);
        },
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, v);
      },
      style: { colorScheme: "" },
    };
    const meta = {
      setAttribute(k: string, v: string) {
        metaAttrs.set(k, v);
      },
    };
    const win = {
      localStorage: {
        getItem() {
          if (opts.throwStorage) throw new Error("SecurityError: storage denied");
          return opts.saved ?? null;
        },
      },
      matchMedia(query: string) {
        return { matches: query === "(prefers-color-scheme: dark)" && opts.prefersDark };
      },
    };
    const doc = {
      documentElement: root,
      querySelector(sel: string) {
        return sel === 'meta[name="theme-color"]' ? meta : null;
      },
    };
    vm.runInNewContext(THEME_INIT_SOURCE, { window: win, document: doc });
    return {
      dark: classes.has("dark"),
      darkTheme: classes.has("dark-theme"),
      modeAttr: attrs.get("data-theme-mode"),
      colorScheme: root.style.colorScheme,
      themeColor: metaAttrs.get("content"),
    };
  }

  it("matches exact getAppScheme light/dark surface hex values and honors saved preference", () => {
    const expectedLightHex = hexFromArgb(getAppScheme("light").surface);
    const expectedDarkHex = hexFromArgb(getAppScheme("dark").surface);

    const light = runThemeInit({ saved: "light", prefersDark: true });
    expect(light).toEqual({
      dark: false,
      darkTheme: false,
      modeAttr: "light",
      colorScheme: "light",
      themeColor: expectedLightHex,
    });

    const dark = runThemeInit({ saved: "dark", prefersDark: false });
    expect(dark).toEqual({
      dark: true,
      darkTheme: true,
      modeAttr: "dark",
      colorScheme: "dark",
      themeColor: expectedDarkHex,
    });
  });

  it("falls back cleanly to prefers-color-scheme when localStorage throws", () => {
    const darkFallback = runThemeInit({ throwStorage: true, prefersDark: true });
    expect(darkFallback.dark).toBe(true);
    expect(darkFallback.themeColor).toBe(hexFromArgb(getAppScheme("dark").surface));

    const lightFallback = runThemeInit({ throwStorage: true, prefersDark: false });
    expect(lightFallback.dark).toBe(false);
    expect(lightFallback.themeColor).toBe(hexFromArgb(getAppScheme("light").surface));
  });
});
