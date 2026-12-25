import { defineConfig } from "@alint-js/cli";

export default defineConfig([
  {
    files: [
      "test/**/*.{ts,tsx}",
      "src/pages/**/*.tsx",
    ],
    rules: {
      "bearbot-static/no-forbidden-test-patterns": "error",
      "bearbot/no-fake-browser-or-page-exports": "error",
    },
  },
]);
