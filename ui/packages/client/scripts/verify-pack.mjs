import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validatePackageArtifacts } from "./prepare-publish.mjs";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pkgDir, "../../..");
const exampleDir = path.join(repoRoot, "examples", "custom-ui");

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function main() {
  validatePackageArtifacts(pkgDir);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bearbot-ui-client-pack-"));
  try {
    const packOut = run("npm", ["pack", "--silent", "--pack-destination", tmpRoot], pkgDir).trim();
    const tarballName = packOut.split(/\r?\n/).pop();
    if (!tarballName || !tarballName.endsWith(".tgz")) {
      throw new Error(`Unexpected npm pack output: ${packOut}`);
    }
    const tarballPath = path.join(tmpRoot, tarballName);
    const entries = run("tar", ["-tzf", tarballPath], tmpRoot)
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);

    const requiredEntries = [
      "package/package.json",
      "package/README.md",
      "package/LICENSE.md",
      "package/dist/index.js",
      "package/dist/index.d.ts",
      "package/dist/http.js",
      "package/dist/http.d.ts",
      "package/dist/ws.js",
      "package/dist/ws.d.ts",
      "package/dist/types.js",
      "package/dist/types.d.ts",
    ];
    for (const req of requiredEntries) {
      if (!entries.includes(req)) {
        throw new Error(`Tarball missing required entry: ${req}`);
      }
    }
    const forbiddenPrefixes = ["package/src/", "package/test/", "package/scripts/", "package/node_modules/"];
    for (const entry of entries) {
      if (forbiddenPrefixes.some((p) => entry.startsWith(p))) {
        throw new Error(`Tarball contains forbidden internal file: ${entry}`);
      }
    }

    const consumerDir = path.join(tmpRoot, "custom-ui");
    fs.cpSync(exampleDir, consumerDir, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        return base !== "node_modules" && base !== "dist";
      },
    });
    const consumerPkgPath = path.join(consumerDir, "package.json");
    const consumerPkg = JSON.parse(fs.readFileSync(consumerPkgPath, "utf8"));
    consumerPkg.dependencies["@bearbot/ui-client"] = `file:${tarballPath}`;
    fs.writeFileSync(consumerPkgPath, `${JSON.stringify(consumerPkg, null, 2)}\n`, "utf8");

    run("npm", ["install", "--no-audit", "--no-fund"], consumerDir);
    run("npm", ["run", "typecheck"], consumerDir);
    run("npm", ["run", "build"], consumerDir);

    const builtIndex = path.join(consumerDir, "dist", "index.html");
    if (!fs.existsSync(builtIndex) || fs.statSync(builtIndex).size === 0) {
      throw new Error("Independent example build did not emit dist/index.html");
    }
    process.stdout.write(`Verified tarball ${tarballName} (${entries.length} files) and built standalone custom-ui example.\n`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();
