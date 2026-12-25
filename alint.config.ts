import { defineConfig, ignorePatternsAIAgents, ignorePatternsCommon } from "@alint-js/cli";
import languagesPlugin from "@alint-js/languages";
import jsPlugin from "@alint-js/plugin-js";
import { bearbotSemanticPlugin, bearbotStaticPlugin } from "./tools/alint-plugin/index.ts";

export default defineConfig([
  {
    ignores: [
      ...ignorePatternsCommon,
      ...ignorePatternsAIAgents,
      "docs/**",
      "ui/internal/server/dist/**",
      "gateway/dist/**",
      "gateway/drizzle/**",
      "tools/alint-plugin/test/**",
    ],
  },
  {
    ignore: {
      gitignore: true,
    },
  },
  {
    plugins: {
      languages: languagesPlugin,
      "bearbot-static": bearbotStaticPlugin,
      bearbot: bearbotSemanticPlugin,
      js: jsPlugin,
    },
  },
  {
    // Project-level deterministic checks (zero model calls) and cross-component contract review.
    rules: {
      "bearbot-static/no-test-only-ts-exports": "error",
      "bearbot-static/daemon-env-parity": "error",
      "bearbot/cross-component-contract-sync": "warn",
    },
  },
  {
    // Test files across Go and TypeScript.
    files: [
      "daemon/**/*_test.go",
      "ui/**/*_test.go",
      "gateway/test/**/*.{ts,tsx}",
      "extensions/**/test/**/*.{ts,tsx}",
      "ui/web/test/**/*.{ts,tsx}",
    ],
    rules: {
      "bearbot-static/no-forbidden-test-patterns": "error",
      "bearbot/no-handrolled-standins": "error",
      "bearbot/no-tautological-or-padding-tests": "warn",
      "bearbot/no-flaky-timing-or-shared-state": "warn",
    },
  },
  {
    // Production TypeScript modules checked against test-only wrapper proliferation.
    files: [
      "extensions/**/*.ts",
      "gateway/src/**/*.ts",
      "ui/web/src/**/*.{ts,tsx}",
    ],
    ignores: [
      "**/*.test.{ts,tsx}",
      "**/test/**",
    ],
    rules: {
      "js/no-test-only-production-wrapper": "warn",
    },
  },
]);
