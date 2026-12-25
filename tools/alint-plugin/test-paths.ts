import { matchesGlob } from "node:path";

export const testFileGlobs = [
  "**/*_test.go",
  "daemon/{e2e,internal/testenv}/**/*.go",
  "**/*.test.{ts,tsx,mjs}",
  "**/test/**/*.{ts,tsx,mjs}",
  "extensions/shared/test-*.{ts,tsx,mjs}",
];

export function isTestFilePath(relativePath: string): boolean {
  const path = relativePath.replaceAll("\\", "/");
  return !path.startsWith("tools/alint-plugin/test/") && testFileGlobs.some((glob) => matchesGlob(path, glob));
}
