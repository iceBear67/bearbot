import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isTestFilePath } from "./test-paths.ts";

const sourcePath = /^(?:daemon|extensions|gateway|packages|sdk|ui)\/.+\.(?:go|[cm]?[jt]sx?)$/;
const excluded = /\/(?:docs|node_modules|vendor|dist|out|build|coverage|drizzle|generated|\.next)\/|\.(?:d|gen|generated|pb|min|config)\.[^.]+$/;
const testEnvironment = new Set([
  "daemon/internal/testenv/testenv.go",
  "daemon/internal/testenv/config.go",
  "extensions/bearbot-im/test/daemon-env.ts",
]);
const socketAuth = /SO_PEERCRED|PeerCred|[Uu]cred\b|(?:ingest|ui-ctl)\.sock|\b(?:Ingest|UICtl)Sock\b/;

interface Topic {
  name: string;
  source: RegExp;
  tests: RegExp;
  scope?: RegExp;
  owner?: RegExp;
  identifiers?: RegExp;
}

const topics: Topic[] = [
  {
    name: "environment cleanup and global bridge",
    source: /\bBEARBOT_\w+_SOCKET\b|\bdelete\s+(?:process\.)?env\b|\bUnsetenv\(|\bSymbol\.for\s*\(|\bglobalThis\[|\b(?:BRIDGE_)?INSTANCE_KEY\b/,
    tests: /\bBEARBOT_\w+_SOCKET\b|process\.env\.BEARBOT_|\bSymbol\.for\s*\(|\bglobalThis\b|resolveUIIngestSocket|ingest\.sock/,
  },
  {
    name: "pi.events protocol",
    source: /\bpi\s*\.\s*events\b|\.events\.(?:emit|on)\b|\buseEventRuntime\b|\b[A-Z_]+_EVENT\b|["']bearbot(?:-[\w-]+)?:[\w:-]+["']/,
    tests: /\.events\.|\b[A-Z_]+_EVENT\b|bearbot(?:-[\w-]+)?:[\w:-]+|submitWorkflow|registerWorkflowMethod|use(?:Bearbot|ClassifierRuntime|SubagentRuntime)\(/,
    scope: /^(?:extensions|sdk|packages)\//,
  },
  { name: "Unix socket authentication", source: socketAuth, tests: socketAuth },
  {
    name: "tool registration",
    source: /\bregisterTool\s*\(|\b[A-Z_]+_TOOL\s*=|(?:\bname:\s*|^\s*|\badd\(\s*)["'](?:workflow|subagent|bearbot|recovery|im|task)_\w+["']/,
    tests: /\b(?:getAllTools|getActiveTools|toolProbeSource|registerTool)\b|\.(?:tools|active)\b|["'`](?:(?:workflow|subagent|bearbot|recovery|im|task)_\w+|contact_supervisor)["'`]/,
    owner: /^(?:extensions|packages)\/[^/]+/,
    identifiers: /["']((?:workflow|subagent|bearbot|recovery|im|task)_\w+|contact_supervisor)["']/g,
  },
  {
    name: "CLI registration",
    source: /\b(?:cobra\.Command\s*\{|AddCommand\s*\(|Use:\s*["']|(?:post(?:Arg|Empty)?|group)\(\s*")/,
    tests: /\.cli(?:Async)?\(|DaemonBinary\(|\b(?:runCLI|ExecuteC?|SetArgs)\(|--rootless/,
    scope: /^daemon\//,
    identifiers: /(?:Use:\s*|(?:post(?:Arg|Empty)?|group)\(\s*)"([\w-]+)/g,
  },
  {
    name: "extension command registration",
    source: /\bregisterCommand\s*\(/,
    tests: /get_commands|commandNames\(/,
    identifiers: /registerCommand\(\s*["']([\w-]+)/g,
  },
  {
    name: "HTTP and Unix route registration",
    source: /\.(?:Handle(?:Func)?|register\w*Routes)\s*\(|["'`](?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \//,
    tests: /\/[\w.-]+|StatusNotFound|\.ServeHTTP\(/,
    owner: /^.+\.go$/,
    identifiers: /["'`](?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )?(\/[\w./-]+)["'`{]/g,
  },
  {
    name: "gateway Unix RPC registration",
    source: /^\s*["']?[\w.]+["']?:\s*(?:(?:active|rpc)\(|(?:async )?\([^)]*\) =>)/,
    tests: /\.(?:request(?:Error)?|call|notify|Call)\(/,
    owner: /^gateway\/src\/(?:ctl|bridge)-server\.ts$/,
    identifiers: /^\s*["']?([\w.]+)["']?:\s*(?:(?:active|rpc)\(|(?:async )?\([^)]*\) =>)/gm,
  },
];

interface Source {
  path: string;
  lines: string[];
  test: boolean;
}

interface ContractReview {
  topic: string;
  full: boolean;
  paths: string[];
  production: string;
  tests: string;
}

function excerpt(file: Source, matches: (line: string) => boolean): string {
  const selected = new Set<number>();
  for (const [i, line] of file.lines.entries()) {
    if (!matches(line)) continue;
    for (let j = Math.max(0, i - 4); j <= Math.min(file.lines.length - 1, i + 4); j++) selected.add(j);
  }
  if (!selected.size) return "";
  const output = [`File: ${file.path}`];
  let last = -2;
  for (const i of selected) {
    if (last + 1 !== i) output.push("...");
    output.push(file.lines[i]!);
    last = i;
  }
  return output.join("\n");
}

export function collectContractReviews(root: string): ContractReview[] {
  const base = process.env.ALINT_DIFF_BASE?.trim() || "HEAD";
  const full = process.env.ALINT_FULL === "1";
  const git = (...args: string[]) => execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd: root, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, stdio: "pipe",
  });
  const files = new Map<string, string>();
  if (full) {
    for (const path of git("ls-files", "--cached", "-z").split("\0")) files.set(path, "current");
    for (const path of git("ls-files", "--deleted", "-z").split("\0")) files.delete(path);
  } else {
    // Review both sides of a move, even across source, test and ignored directories.
    const entries = git("diff", "--name-status", "-z", "--no-renames", "--end-of-options", base, "--").split("\0");
    for (let i = 0; i + 1 < entries.length; i += 2) files.set(entries[i + 1]!, entries[i]!);
  }
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);

  // Include the corresponding setup even when only one implementation changed.
  const changes = [...files, ...untracked.map((path) => [path, "A"] as const)];
  if (!full && changes.some(([path]) => testEnvironment.has(path))) {
    for (const path of git("ls-files", "-z", "--", ...testEnvironment).split("\0")) {
      if (path && !files.has(path)) changes.push([path, "current"]);
    }
  }

  const sources: Source[] = [];
  for (const [path, status] of changes) {
    if (!sourcePath.test(path) || excluded.test(path)) continue;
    const absolute = join(root, path);
    if (status !== "D" && !lstatSync(absolute).isFile()) continue;
    const text = status === "D" ? git("show", `${base}:${path}`) : readFileSync(absolute, "utf8");
    if (/^(?:\/\/|\/\*)\s*(?:Code generated .* DO NOT EDIT|@generated)/m.test(text) || text.includes("\0")) continue;
    let lines: string[];
    if (status === "M" || status === "T") {
      const diff = git("diff", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=5", "--end-of-options", base, "--", path);
      lines = diff.split("\n").filter((line) => /^[ +\-@]/.test(line) && !/^(?:\+\+\+|---) [ab]\//.test(line));
    } else {
      const mark = status === "D" ? "-" : full || status === "current" ? " " : "+";
      lines = text.split(/\r?\n/).map((line) => mark + line);
    }
    sources.push({ path, lines, test: isTestFilePath(path) });
  }

  const reviews: ContractReview[] = [];
  for (const topic of topics) {
    const groups = new Map<string, ContractReview>();
    for (const file of sources) {
      if (file.test || (topic.scope && !topic.scope.test(file.path))) continue;
      const owner = topic.owner ? topic.owner.exec(file.path)?.[0] : "";
      if (owner === undefined) continue;
      const code = excerpt(file, (line) => (full || /^[+-]/.test(line)) &&
        !/^\s*(?:\/\/|\/\*|\*)/.test(line.slice(1)) && topic.source.test(line.slice(1)));
      if (!code) continue;
      const group = groups.get(owner) ?? { topic: topic.name, full, paths: [], production: "", tests: "" };
      group.paths.push(file.path);
      group.production += `${code}\n`;
      groups.set(owner, group);
    }
    for (const [owner, group] of groups) {
      const source = group.production.replace(/^[+-]/gm, "");
      const identifiers = topic.identifiers ? Array.from(source.matchAll(topic.identifiers), (match) => match[1]!) : [];
      for (const file of sources) {
        if (!file.test || testEnvironment.has(file.path)) continue;
        const sameOwner = owner !== "" && file.path.startsWith(`${owner}/`);
        const code = excerpt(file, (line) => topic.tests.test(line) &&
          (sameOwner || !identifiers.length || identifiers.some((id) => line.includes(id))));
        if (!code) continue;
        group.paths.push(file.path);
        group.tests += `${code}\n`;
      }
      reviews.push(group);
    }
  }

  const environment = sources.filter(({ path }) => testEnvironment.has(path));
  if (environment.length) {
    reviews.push({
      topic: "Go and TypeScript test environment parity", full,
      paths: environment.map(({ path }) => path), production: "",
      tests: environment.map(({ path, lines }) => `File: ${path}\n${lines.join("\n")}`).join("\n\n"),
    });
  }
  return reviews;
}
