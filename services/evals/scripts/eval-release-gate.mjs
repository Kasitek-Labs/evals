#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const args = process.argv.slice(2);

function fail(message) {
  console.error(`eval release gate: ${message}`);
  process.exit(2);
}

function values(name) {
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1]) result.push(args[index + 1]);
  }
  return result;
}

function value(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage:
  eval-release-gate --dataset-version <id> --agent <ref> [--agent <ref>]
                    --baseline <runId> [--k 3] [--min-pass 0.8]
                    [--judge-model deepseek/deepseek-v4.1-flash-1017]
                    [--timeout 600]

Environment: EVALS_API_URL, EVALS_OPERATOR_TOKEN`);
  process.exit(0);
}

const datasetVersion = value("--dataset-version");
const agents = values("--agent");
const baseline = value("--baseline");
if (!datasetVersion || !agents.length) fail("--dataset-version and at least one --agent are required");
if (!baseline) fail("--baseline is required so the gate can detect regressions");

const k = value("--k", "3");
const minPass = value("--min-pass", "0.8");
const timeout = value("--timeout", "600");
const judgeModel = value("--judge-model", "deepseek/deepseek-v4.1-flash-1017");

function cli(cliArgs) {
  return spawnSync(
    "pnpm",
    ["--filter", "@kasitek/evals-service", "exec", "tsx", "src/eval-cli.ts", ...cliArgs],
    {
      cwd: root,
      env: process.env,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
}

function emit(result) {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

const run = cli([
  "run",
  "--dataset-version", datasetVersion,
  "--k", k,
  "--min-pass", minPass,
  "--judge-model", judgeModel,
  "--timeout", timeout,
  "--print-run-ids",
  ...agents.flatMap((agent) => ["--agent", agent]),
]);
emit(run);
if (run.status !== 0) {
  console.error(`eval release gate: run gate failed with exit ${run.status}`);
  process.exit(run.status ?? 1);
}
const runIds = [...String(run.stdout ?? "").matchAll(/^RUN_ID (\S+)$/gm)].map((match) => match[1]);
if (!runIds.length) fail("the run command did not return a run id");

for (const runId of runIds) {
  const comparison = cli(["compare", runId, "--baseline", baseline]);
  emit(comparison);
  if (comparison.status !== 0) {
    console.error(`eval release gate: compare gate failed for ${runId} with exit ${comparison.status}`);
    process.exit(comparison.status ?? 1);
  }
}

console.log(`eval release gate: passed (${runIds.length} run${runIds.length === 1 ? "" : "s"})`);
process.exit(0);
