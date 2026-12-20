import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

const work = await mkdtemp(join(tmpdir(), "evals-engine-consumer-"));
const packDir = join(work, "packs");
const consumerDir = join(work, "consumer");
const scopeDir = join(consumerDir, "node_modules", "@kasitek");
await mkdir(packDir, { recursive: true });
await mkdir(scopeDir, { recursive: true });

for (const filter of ["@kasitek/evals-contracts", "@kasitek/evals-core", "@kasitek/evals-host"]) {
  run("pnpm", ["--filter", filter, "pack", "--pack-destination", packDir], { cwd: root });
}
const packs = await readdir(packDir);
for (const [pkg, prefix] of [["evals-contracts", "kasitek-evals-contracts-"], ["evals-core", "kasitek-evals-core-"], ["evals-host", "kasitek-evals-host-"]]) {
  const tarball = packs.find((name) => name.startsWith(prefix) && name.endsWith(".tgz"));
  if (!tarball) throw new Error(`missing packed tarball for ${pkg}`);
  const destination = join(scopeDir, pkg);
  await mkdir(destination, { recursive: true });
  run("tar", ["-xzf", join(packDir, tarball), "-C", destination, "--strip-components=1"]);
}

// Provide the published package's runtime dependency tree without installing or
// reaching the network. The engine subpath itself only needs contracts + ajv.
const coreNodeModules = join(root, "packages/core/node_modules");
for (const entry of await readdir(coreNodeModules, { withFileTypes: true })) {
  if (entry.name === "@kasitek" || entry.name.startsWith(".")) continue;
  const target = await realpath(join(coreNodeModules, entry.name));
  await symlink(target, join(consumerDir, "node_modules", entry.name), "dir");
}

const consumerScript = `import { compilePlan, executeTrial, evaluationEngine } from "@kasitek/evals-core/engine";
const capabilities = { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true };
const suite = {
  schemaVersion: "1.0", id: "consumer", title: "Consumer", suiteKind: "regression",
  tasks: [{ id: "t1", title: "One", turns: [{ content: "hi" }], graders: [{ type: "text", op: "exact", value: "ok" }] }],
};
const compiled = compilePlan({ suite, suiteHash: "" }, capabilities, { now: "2026-12-15T00:00:00.000Z", targetId: "mock" });
if (!compiled.ok || !compiled.plan) throw new Error("compile failed: " + JSON.stringify(compiled.blockers));
const recorded = [];
const trial = await executeTrial(compiled.plan, { taskId: "t1", trial: 1 }, {
  runId: "consumer-run",
  target: { id: "mock", title: "Mock", adapter: "fixture" },
  targetAdapter: {
    id: "mock",
    capabilities,
    async healthCheck() { return { ok: true, message: "ok" }; },
    async runTrial() {
      return { status: "completed", finalOutput: "ok", transcript: [{ role: "assistant", content: "ok" }], toolCalls: [], approvals: [], metrics: { latencyMs: 0, turns: 1, toolCalls: 0 } };
    },
  },
  environmentResolver: {
    async prepare(ctx) { return { id: "env", provider: "none", env: {}, async snapshot() { return { state: {}, sideEffects: [] }; }, async teardown() {} }; },
  },
  evidenceSink: { recordTrial(t) { recorded.push(t.trialId); } },
  clock: { now: () => "2026-12-15T00:00:01.000Z" },
});
if (typeof evaluationEngine.summarize !== "function") throw new Error("missing engine summarize");
const rootModule = await import("@kasitek/evals-core");
const host = await import("@kasitek/evals-host");
const hostedSuite = { id: "consumer-host", name: "Consumer host", version: 1, cases: [{ id: "t1", title: "One", input: "hi", expected: "ok" }] };
const hostedTarget = { id: "host-fixture", name: "Host fixture", kind: "fixture", config: { variant: "good" } };
const hostedCompiled = host.compileHostedPlan({ suite: hostedSuite, target: hostedTarget, now: "2026-12-15T00:00:00.000Z" });
if (!hostedCompiled.ok || !hostedCompiled.plan) throw new Error("host compile failed: " + JSON.stringify(hostedCompiled.blockers));
const recordedHost = [];
const hostedTrial = await host.executeHostedTrial({
  storage: { recordTrial(t) { recordedHost.push(t.trialId); } },
  network: { policy: { allowHttpTargets: false, allowPrivateTargets: false, timeoutMs: 1000 }, fetch, lookup: async () => [] },
  credentials: { async resolve() { return null; } },
}, { plan: hostedCompiled.plan, runId: "host-run", suite: hostedSuite, target: hostedTarget, taskId: "t1", trial: 1 });
const outcome = host.hostedTrialOutcome(hostedTrial);
if (outcome.status !== "passed" || outcome.actual !== "ok") throw new Error("host outcome mismatch: " + JSON.stringify(outcome));
const evidence = host.createSpectraEvidenceV1({ exportedAt: "2026-12-15T00:00:02.000Z", run: { id: "host-run" }, trials: [outcome.canonical], events: [], comparison: null });
const migrated = host.migrateSpectraEvidenceV1ToV2(JSON.stringify(evidence), { migratedAt: "2026-12-15T00:00:03.000Z" });
if (!host.isSpectraEvidenceV2(migrated) || host.readSpectraEvidence(JSON.stringify(evidence)).schemaVersion !== "spectra.evidence.v1") throw new Error("evidence compatibility failed");
console.log(JSON.stringify({ ok: true, passed: trial.passed, score: trial.score, recorded, rootExport: typeof rootModule.EvalRunner, hostOutcome: outcome.status, hostRecorded: recordedHost, hostMigrated: migrated.schemaVersion }));
`;
await writeFile(join(consumerDir, "consumer.mjs"), consumerScript, "utf8");

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith("EVALS_") || key === "DATABASE_URL" || key.startsWith("PG") || key === "NODE_PATH") delete env[key];
}
// The consumer runs with a read-only working directory and no database URL.
let output;
try {
  await chmod(consumerDir, 0o555);
  output = run(process.execPath, ["consumer.mjs"], { cwd: consumerDir, env });
} finally {
  await chmod(consumerDir, 0o755);
}
const result = JSON.parse(output.trim());
if (!result.ok || !result.passed || result.score !== 1 || result.recorded?.[0] !== "t1:1" || result.rootExport !== "function" || result.hostOutcome !== "passed" || result.hostRecorded?.[0] !== "t1:1" || result.hostMigrated !== "spectra.evidence.v2") {
  throw new Error(`engine consumer check failed: ${output}`);
}
console.log(`engine consumer: ok (packed @kasitek/evals-core/engine and @kasitek/evals-host, no CLI/DB/server, root export intact)`);
