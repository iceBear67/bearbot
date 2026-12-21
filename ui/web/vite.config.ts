import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  base: "/ui/",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../internal/server/dist",
    emptyOutDir: false,
    sourcemap: false,
  },
  server: {
    proxy: {
      "/ui/api": {
        target: "http://127.0.0.1:18080",
        ws: true,
      },
    },
  },
});
