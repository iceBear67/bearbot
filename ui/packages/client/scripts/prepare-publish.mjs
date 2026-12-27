import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function parseReleaseVersion(raw, explicitDistTag) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error("Release tag or version must be a non-empty string");
  }
  const stripped = raw.trim().replace(/^refs\/tags\//, "");
  if (stripped.includes("/")) {
    throw new Error(`Invalid release tag (contains '/'): ${raw}`);
  }
  const normalized = stripped.startsWith("v") ? stripped.slice(1) : stripped;
  const match = SEMVER_RE.exec(normalized);
  if (!match) {
    throw new Error(`Invalid semver release version: ${raw}`);
  }
  const prerelease = match[4];
  let distTag = "latest";
  if (explicitDistTag && explicitDistTag.trim() !== "") {
    const tag = explicitDistTag.trim();
    if (!/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(tag)) {
      throw new Error(`Invalid npm dist-tag: ${tag}`);
    }
    distTag = tag;
  } else if (prerelease) {
    const firstSegment = prerelease.split(".")[0] ?? "";
    distTag = /^[a-zA-Z][a-zA-Z0-9-]*$/.test(firstSegment) ? firstSegment.toLowerCase() : "next";
  }
  return { version: normalized, distTag, prerelease: Boolean(prerelease) };
}

export function validatePackageArtifacts(pkgDir) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const requiredFiles = new Set(["README.md", "LICENSE.md"]);
  for (const [, target] of Object.entries(pkg.exports ?? {})) {
    if (typeof target === "string") {
      requiredFiles.add(target);
    } else if (target && typeof target === "object") {
      for (const rel of Object.values(target)) {
        if (typeof rel === "string") requiredFiles.add(rel);
      }
    }
  }
  const missing = [];
  for (const rel of requiredFiles) {
    const full = path.resolve(pkgDir, rel);
    if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
      missing.push(rel);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Missing or empty package artifacts: ${missing.sort().join(", ")}`);
  }
  return [...requiredFiles].sort();
}

function parseCliArgs(argv) {
  const args = { write: false, checkDist: false, raw: "", distTag: "", githubOutput: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--write") {
      args.write = true;
    } else if (token === "--check-dist") {
      args.checkDist = true;
    } else if (token === "--tag" || token === "--version") {
      args.raw = argv[++i] ?? "";
    } else if (token === "--dist-tag") {
      args.distTag = argv[++i] ?? "";
    } else if (token === "--github-output") {
      args.githubOutput = argv[++i] ?? "";
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

function main() {
  const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseCliArgs(process.argv.slice(2));

  if (args.raw) {
    const resolved = parseReleaseVersion(args.raw, args.distTag);
    if (args.write) {
      const pkgJsonPath = path.join(pkgDir, "package.json");
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      pkg.version = resolved.version;
      fs.writeFileSync(pkgJsonPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    }
    if (args.githubOutput) {
      fs.appendFileSync(args.githubOutput, `version=${resolved.version}\ndist_tag=${resolved.distTag}\n`, "utf8");
    }
    process.stdout.write(`${JSON.stringify(resolved)}\n`);
  }

  if (args.checkDist) {
    validatePackageArtifacts(pkgDir);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
