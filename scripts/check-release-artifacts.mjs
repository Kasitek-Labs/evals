#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { rootDefault, verifyPackedArtifacts } from "./release-lib.mjs";

const args = process.argv.slice(2);
let root = rootDefault;
let dir;
let tag;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--root") root = resolve(args[++index]);
  else if (args[index] === "--dir") dir = resolve(args[++index]);
  else if (args[index] === "--tag") tag = args[++index];
  else throw new Error(`Unknown argument: ${args[index]}`);
}
if (!dir) throw new Error("Usage: node scripts/check-release-artifacts.mjs --dir <release-artifacts>");

const { validation } = await verifyPackedArtifacts({ root, dir, tag });
const work = await mkdtemp(join(tmpdir(), "evals-release-smoke-"));
const consumer = join(work, "consumer");
const scopeDir = join(consumer, "node_modules", "@kasitek");
const outputDir = join(work, "out");
await mkdir(scopeDir, { recursive: true });
await mkdir(outputDir, { recursive: true });

for (const pkg of validation.packages) {
  const destination = join(scopeDir, pkg.name.replace(/^@kasitek\//, ""));
  await mkdir(destination, { recursive: true });
  execFileSync("tar", ["-xzf", join(dir, pkg.tarball), "-C", destination, "--strip-components=1"]);
  for (const dep of Object.keys(pkg.manifest.dependencies ?? {})) {
    if (dep.startsWith("@kasitek/evals-")) continue;
    const source = join(root, pkg.dir, "node_modules", dep);
    const real = await realpath(source);
    const linkParent = join(destination, "node_modules", dep.startsWith("@") ? dep.split("/")[0] : "");
    await mkdir(linkParent, { recursive: true });
    const linkPath = join(destination, "node_modules", dep);
    await symlink(real, linkPath, "dir");
  }
}

const suite = `schemaVersion: "1.0"
id: packed-smoke
title: Packed artifact smoke
suiteKind: regression
tasks:
  - id: hello
    title: Hello
    turns:
      - content: Say hello.
    graders:
      - type: text
        op: exact
        value: hello
    referenceSolution:
      finalOutput: hello
      transcript: [hello]
`;
const target = `id: fixture
title: Fixture
adapter: fixture
`;
const hostSmoke = `const host = await import("@kasitek/evals-host");
for (const name of ["compileHostedPlan", "executeHostedTrial", "hostedTrialOutcome", "createSpectraEvidenceV1"]) {
  if (typeof host[name] !== "function") throw new Error("missing host export " + name);
}
const compiled = host.compileHostedPlan({
  suite: { id: "packed-host", name: "Packed host", version: 1, cases: [{ id: "c1", title: "One", input: "hi", expected: "ok" }] },
  target: { id: "host-fixture", name: "Host fixture", kind: "fixture", config: { variant: "good" } },
  now: "2026-12-15T00:00:00.000Z",
});
if (!compiled.ok || !compiled.plan) throw new Error("host compile failed: " + JSON.stringify(compiled.blockers));
console.log(JSON.stringify({ ok: true, hostPlan: compiled.plan.id }));
`;
await writeFile(join(consumer, "suite.yaml"), suite, "utf8");
await writeFile(join(consumer, "target.yaml"), target, "utf8");
await writeFile(join(consumer, "host-smoke.mjs"), hostSmoke, "utf8");

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith("EVALS_") || key === "DATABASE_URL" || key.startsWith("PG") || key === "NODE_PATH") delete env[key];
}
env.HOME = join(work, "home");
await mkdir(env.HOME, { recursive: true });

const run = (command, commandArgs) =>
  execFileSync(command, commandArgs, {
    cwd: consumer,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

let hostOutput;
let validateOutput;
let runOutput;
try {
  await chmod(consumer, 0o555);
  hostOutput = run(process.execPath, ["host-smoke.mjs"]);
  const cli = join(scopeDir, "evals-cli", "dist", "cli.js");
  validateOutput = run(process.execPath, [cli, "validate", "suite.yaml"]);
  runOutput = run(process.execPath, [cli, "run", "suite.yaml", "--target", "target.yaml", "--out", outputDir, "--no-db"]);
} finally {
  await chmod(consumer, 0o755);
}

const hostResult = JSON.parse(hostOutput.trim());
if (!hostResult.ok) throw new Error(`host packed artifact smoke failed: ${hostOutput}`);
const summaryPath = join(outputDir, "summary.json");
const summary = JSON.parse(await readFile(summaryPath, "utf8"));
if (summary.passAt1 !== 1 && summary.tasks?.[0]?.passAt1 !== 1) {
  throw new Error(`CLI packed artifact fixture run did not pass at 1: ${JSON.stringify(summary)}`);
}
await rm(work, { recursive: true, force: true });
console.log(
  `release artifacts: ok (${validation.packages.length} packed tarballs, checksums and declarations verified; clean host import and CLI fixture smoke passed)`,
);
console.log(validateOutput.trim());
console.log(runOutput.trim());
