import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./extensions/shared/test-setup.ts"],
  },
});
