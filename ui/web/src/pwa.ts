export function registerServiceWorker(): void {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }
  if (!window.isSecureContext) {
    return;
  }
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/ui/sw.js", { scope: "/ui/" }).catch(() => {
      // 非 HTTPS 远程环境或浏览器禁用 Service Worker 时静默忽略。
    });
  });
}
