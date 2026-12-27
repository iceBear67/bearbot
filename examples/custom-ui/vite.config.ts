import { defineConfig } from "vite";

const target = process.env.BEARBOT_UI_TARGET ?? "http://127.0.0.1:18080";

export default defineConfig({
  base: "/ui/",
  server: {
    proxy: {
      "/ui/api": {
        target,
        ws: true,
        changeOrigin: false,
      },
    },
  },
});
