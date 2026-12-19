import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FORBIDDEN_NODE_BUILTINS = new Set([
  "node:child_process",
  "node:cluster",
  "node:dgram",
  "node:fs",
  "node:fs/promises",
  "node:http",
  "node:http2",
  "node:https",
  "node:net",
  "node:os",
  "node:readline",
  "node:tls",
  "node:vm",
  "node:worker_threads",
]);

const FORBIDDEN_PACKAGES = new Set([
  "@kasitek/evals-cli",
  "@kasitek/evals-environments",
  "@kasitek/evals-targets",
  "@kasitek/evals-server",
]);

const FORBIDDEN_RELATIVE_MODULES = [
  "secrets",
  "oauth",
  "connections",
  "agent-server",
  "managed-runtime",
  "profiles",
  "profile-bundle",
  "profile-deploy",
  "mcp-connections",
  "tool-configs",
  "capture",
  "bundle",
  "loader",
  "import",
  "store",
  "artifacts",
  "host",
  "runner",
];

const FORBIDDEN_SOURCE_PATTERNS = [
  { pattern: /\bprocess\.(?:env|cwd)\b/, reason: "reads process environment/cwd" },
  { pattern: /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/, reason: "spawns a child process" },
  { pattern: /["'`]\/ui(?:\/|["'`])/, reason: "references console UI routes" },
  { pattern: /\bEVALS_(?:CONNECTIONS|RUNTIMES|SECRETS|DATABASE|S3)_/, reason: "references standalone connection/runtime configuration" },
];

function dirOf(specifier) {
  return specifier.toLowerCase();
}

function resolveWorkspaceRelative(fromFile, specifier) {
  const parts = [...dirname(fromFile).split("/"), ...specifier.split("/")];
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/").replace(/\.js$/, "");
}

/** Extract runtime (non-type-only) import specifiers from TypeScript source. */
export function runtimeImportSpecifiers(source) {
  const specifiers = [];
  const patterns = [
    /^\s*import\s+(?!type\b)[^;]*?\bfrom\s*["']([^"']+)["']/gm,
    /^\s*export\s+(?!type\b)[^;]*?\bfrom\s*["']([^"']+)["']/gm,
    /^\s*import\s*["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1]);
  }
  return specifiers;
}

/**
 * Walk the transitive runtime import graph from `entry` using an in-memory
 * file map keyed by workspace-relative path.
 */
export function collectEngineGraph(files, entry = "packages/core/src/engine.ts") {
  const visited = new Map();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    const source = files.get(current);
    if (source === undefined) continue;
    visited.set(current, source);
    for (const specifier of runtimeImportSpecifiers(source)) {
      if (!specifier.startsWith(".")) continue;
      const base = resolveWorkspaceRelative(current, specifier);
      const candidates = [`${base}.ts`, `${base}/index.ts`, base];
      const next = candidates.find((candidate) => files.has(candidate));
      if (next) queue.push(next);
    }
  }
  return visited;
}

export function findEngineBoundaryViolations({ files, entry = "packages/core/src/engine.ts" }) {
  const violations = [];
  const graph = collectEngineGraph(files, entry);
  if (graph.size === 0) {
    violations.push({ file: entry, reason: "engine entry point was not found" });
    return { violations, modules: 0 };
  }
  for (const [file, source] of graph) {
    for (const specifier of runtimeImportSpecifiers(source)) {
      if (specifier.startsWith("node:")) {
        if (FORBIDDEN_NODE_BUILTINS.has(specifier)) {
          violations.push({ file, reason: `forbidden runtime import ${specifier}` });
        }
        continue;
      }
      if (FORBIDDEN_PACKAGES.has(specifier)) {
        violations.push({ file, reason: `forbidden package import ${specifier}` });
        continue;
      }
      if (specifier.startsWith(".")) {
        const base = specifier.replace(/\.js$/, "").split("/").pop() ?? "";
        const lower = dirOf(specifier);
        if (
          FORBIDDEN_RELATIVE_MODULES.includes(base) ||
          FORBIDDEN_RELATIVE_MODULES.some((name) =>
            lower === `./${name}.js` || lower === `./${name}` ||
            lower.startsWith(`./${name}/`) || lower.includes(`/${name}/`)
          )
        ) {
          violations.push({ file, reason: `forbidden transitive module import ${specifier}` });
        }
      }
    }
    for (const { pattern, reason } of FORBIDDEN_SOURCE_PATTERNS) {
      if (pattern.test(source)) violations.push({ file, reason });
    }
  }
  return { violations, modules: graph.size };
}

async function collectPackageFiles(packagesDir) {
  const files = new Map();
  const { readdir } = await import("node:fs/promises");
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(?:ts|mjs)$/.test(entry.name) && !/\.test\.(?:ts|mjs)$/.test(entry.name)) {
        files.set(relative(resolve(packagesDir, ".."), path).split("\\").join("/"), await readFile(path, "utf8"));
      }
    }
  };
  await walk(packagesDir);
  return files;
}

export async function checkEngineBoundary(root = fileURLToPath(new URL("..", import.meta.url))) {
  const corePackage = JSON.parse(await readFile(join(root, "packages/core/package.json"), "utf8"));
  const violations = [];
  if (!corePackage.exports?.["./engine"]) {
    violations.push({ file: "packages/core/package.json", reason: "missing ./engine subpath export" });
  }
  if (!corePackage.exports?.["."]) {
    violations.push({ file: "packages/core/package.json", reason: "missing root compatibility export" });
  }
  const files = await collectPackageFiles(join(root, "packages"));
  const result = findEngineBoundaryViolations({ files });
  violations.push(...result.violations);
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`engine boundary: ${violation.file}: ${violation.reason}`);
    }
    process.exitCode = 1;
    return { ok: false, violations, modules: result.modules };
  }
  console.log(`engine boundary: ok (${result.modules} modules)`);
  return { ok: true, violations: [], modules: result.modules };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await checkEngineBoundary();
}
