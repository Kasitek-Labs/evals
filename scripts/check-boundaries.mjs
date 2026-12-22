import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEngineBoundary } from "./engine-boundary.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const packagesDir = join(root, "packages");

const packageDeps = {
  "@kasitek/evals-contracts": [],
  "@kasitek/evals-core": ["@kasitek/evals-contracts"],
  "@kasitek/evals-host": ["@kasitek/evals-contracts", "@kasitek/evals-core"],
  "@kasitek/evals-environments": ["@kasitek/evals-contracts"],
  "@kasitek/evals-targets": ["@kasitek/evals-contracts"],
  "@kasitek/evals-cli": [
    "@kasitek/evals-contracts",
    "@kasitek/evals-core",
    "@kasitek/evals-environments",
    "@kasitek/evals-targets",
    "@kasitek/evals-server",
  ],
  "@kasitek/evals-server": [
    "@kasitek/evals-contracts",
    "@kasitek/evals-core",
  ],
};

const external = new Set(["yaml", "ajv", "ajv-formats", "json-source-map", "vitest", "pg", "@aws-sdk/client-s3", "fflate", "jose"]);
const forbidden = [/^products\//, /^services\//, /^apps\//, /^\.\.\/(?:kasitek-|agent-|evals|execution-)/, /^file:/, /^\/home\//];

function fail(message) {
  console.error(`boundary check: ${message}`);
  process.exitCode = 1;
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".mjs")) out.push(path);
  }
  return out;
}

const packageNames = new Map();
for (const entry of await readdir(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const pkgPath = join(packagesDir, entry.name, "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  packageNames.set(pkg.name, join(packagesDir, entry.name));
  const allowed = packageDeps[pkg.name];
  if (!allowed) {
    fail(`unknown package ${pkg.name}`);
    continue;
  }
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    if (dep.startsWith("@kasitek/evals-") && !allowed.includes(dep)) {
      fail(`${pkg.name} may not depend on ${dep}`);
    }
  }
}

for (const [pkgName, pkgDir] of packageNames) {
  const allowed = packageDeps[pkgName];
  for (const file of await walk(pkgDir)) {
    const source = await readFile(file, "utf8");
    const specifiers = [
      ...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm),
      ...source.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    for (const specifier of specifiers) {
      if (forbidden.some((pattern) => pattern.test(specifier))) {
        fail(`${relative(root, file)} imports forbidden path ${specifier}`);
      }
      if (specifier.startsWith(".")) continue;
      if (specifier.startsWith("node:")) {
        if (pkgName === "@kasitek/evals-contracts") {
          fail(`${relative(root, file)} imports node builtin in contracts`);
        }
        continue;
      }
      if (specifier.startsWith("@kasitek/evals-")) {
        const packageName = specifier.split("/").slice(0, 2).join("/");
        if (!allowed.includes(packageName)) {
          fail(`${relative(root, file)} imports disallowed workspace package ${specifier}`);
        }
        continue;
      }
      const rootName = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
      if (!external.has(rootName)) {
        fail(`${relative(root, file)} imports undeclared external package ${specifier}`);
      }
    }
  }
}

if (process.exitCode) process.exit(process.exitCode);
await checkEngineBoundary(root);
if (process.exitCode) process.exit(process.exitCode);
console.log("boundary check: ok");
