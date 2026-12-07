#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { RunSummary, TaskSpec, TrialResult } from "@kasitek/evals-contracts";
import {
  EvalRunner,
  RunBundleReader,
  compareSummaries,
  gradeTrial,
  loadSuite,
  type RunProgressEvent,
} from "@kasitek/evals-core";
import { createEnvironmentRegistry } from "@kasitek/evals-environments";
import {
  createTargetRegistry,
  loadTargetConfig,
} from "@kasitek/evals-targets";

type Flags = Map<string, string[]>;
interface Parsed {
  command: string;
  positionals: string[];
  flags: Flags;
}

class CliError extends Error {
  constructor(message: string, readonly exitCode: number) {
    super(message);
    this.name = "CliError";
  }
}

function usage(): string {
  return `Usage:
  kasitek-evals validate <suite> [--json]
  kasitek-evals run <suite> --target <file> [--trials N] [--concurrency N]
        [--tag TAG] [--task ID] [--out DIR] [--baseline BUNDLE] [--fail-on-regression] [--json]
  kasitek-evals inspect <bundle> [--failed] [--task ID] [--trial N] [--raw] [--json]
  kasitek-evals compare <bundleA> <bundleB> [bundleC...] [--format table|markdown|json]
  kasitek-evals health --target <file> [--json]
  kasitek-evals ui [--port 4320]
  kasitek-evals prune [--days 30] [--dry-run]

Environment: EVALS_* and target-specific variables.`;
}

function parse(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (!item.startsWith("--")) {
      positionals.push(item);
      continue;
    }
    const key = item.slice(2);
    const next = argv[index + 1];
    const value = next && !next.startsWith("--") ? next : "true";
    if (next && !next.startsWith("--")) index += 1;
    flags.set(key, [...(flags.get(key) ?? []), value]);
  }
  return { command: positionals[0] ?? "help", positionals: positionals.slice(1), flags };
}

function flag(flags: Flags, name: string): string | undefined {
  return flags.get(name)?.at(-1);
}

function flagAll(flags: Flags, name: string): string[] {
  return flags.get(name) ?? [];
}

function has(flags: Flags, name: string): boolean {
  return flags.has(name) && flag(flags, name) !== "false";
}

function jsonMode(flags: Flags): boolean {
  return has(flags, "json");
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function printSummary(summary: RunSummary): void {
  console.log(`${summary.runId}  ${summary.status}`);
  console.log(`  ${summary.totalTasks} tasks  ${summary.totalTrials} trials  pass@1 ${percent(summary.passAt1)}  pass@k ${percent(summary.passAtK)}  pass^k ${percent(summary.passPowerK)}`);
  console.log(`  score ${summary.meanScore.toFixed(3)}  hard gates ${summary.hardGateViolations}  p50 ${summary.latencyP50Ms}ms  p95 ${summary.latencyP95Ms}ms  model ${summary.modelCalls ?? 0}  tools ${summary.toolCalls ?? 0}  tokens ${summary.totalTokens}  cost $${summary.costUsd.toFixed(4)}`);
  for (const task of summary.tasks) {
    console.log(`  ${task.taskId}  ${task.passed}/${task.attempts}  pass@k ${percent(task.passAtK)}  hard ${task.hardGateViolations}  model ${task.modelCalls ?? 0}  tools ${task.toolCalls ?? 0}`);
  }
}

function progress(flags: Flags, event: RunProgressEvent): void {
  if (jsonMode(flags)) {
    console.log(JSON.stringify(event));
    return;
  }
  if (event.type === "eval.started") {
    console.error(`run ${event.runId}: ${event.trials} trials in ${event.bundleDir}`);
  } else if (event.type === "trial.done") {
    const trial = event.trial;
    console.error(`${trial.taskId}#${trial.trial} ${trial.passed ? "PASS" : "FAIL"} score=${trial.score.toFixed(2)}${trial.error ? ` (${trial.error})` : ""}`);
  }
}

async function validateCommand(parsed: Parsed): Promise<number> {
  const suitePath = parsed.positionals[0];
  if (!suitePath) throw new CliError("validate requires a suite path", 2);
  const suite = await loadSuite(suitePath);
  const missing = suite.tasks.filter((task) => !task.referenceSolution);
  if (missing.length > 0) {
    throw new CliError(`tasks missing referenceSolution: ${missing.map((task) => task.id).join(", ")}`, 1);
  }
  const registry = createEnvironmentRegistry();
  const targetRegistry = createTargetRegistry();
  const target = targetRegistry.create({ id: "fixture", title: "Fixture", adapter: "fixture" });
  const controller = new AbortController();
  const failures: Array<{ task: string; message: string }> = [];
  for (const task of suite.tasks) {
    const environment = await registry.prepare({
      runId: "validate",
      suiteId: suite.id,
      taskId: task.id,
      trial: 1,
      environment: task.environment ?? { kind: "none" },
      signal: controller.signal,
    });
    try {
      const execution = await target.runTrial(task, {
        runId: "validate",
        suite,
        task,
        trial: 1,
        environment,
        target: { id: "fixture", title: "Fixture", adapter: "fixture" },
        signal: controller.signal,
      });
      const outcome = await environment.snapshot();
      const existingOutcome = execution.environmentOutcome;
      const hasOutcome = Boolean(existingOutcome && (Object.keys(existingOutcome.state).length > 0 || existingOutcome.sideEffects.length > 0));
      if (!hasOutcome && (Object.keys(outcome.state).length > 0 || outcome.sideEffects.length > 0)) execution.environmentOutcome = outcome;
      const graded = gradeTrial({ task, execution, capabilities: target.capabilities });
      if (!graded.passed) {
        failures.push({
          task: task.id,
          message: graded.results.filter((item) => item.status !== "passed" && item.status !== "skipped").map((item) => item.message).join("; "),
        });
      }
    } finally {
      await environment.teardown();
    }
  }
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify(failures.length === 0
      ? { ok: true, data: { suite: suite.id, tasks: suite.tasks.length } }
      : { ok: false, error: { code: "VALIDATION_FAILED", message: `${failures.length} task(s) failed`, details: failures } }));
  } else if (failures.length === 0) {
    console.log(`validated ${suite.id}: ${suite.tasks.length} tasks`);
  } else {
    for (const failure of failures) console.error(`${failure.task}: ${failure.message}`);
  }
  return failures.length === 0 ? 0 : 1;
}

async function runCommand(parsed: Parsed): Promise<number> {
  const suitePath = parsed.positionals[0];
  const targetPath = flag(parsed.flags, "target");
  if (!suitePath || !targetPath) throw new CliError("run requires <suite> and --target <file>", 2);
  const suite = await loadSuite(suitePath);
  const targetConfig = await loadTargetConfig(targetPath);
  const target = createTargetRegistry().create(targetConfig);
  const environmentResolver = createEnvironmentRegistry();
  const k = Number(flag(parsed.flags, "trials") ?? 1);
  const concurrency = Number(flag(parsed.flags, "concurrency") ?? 4);
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const result = await new EvalRunner().run({
      suite,
      suitePath,
      target: targetConfig,
      targetPath,
      targetAdapter: target,
      environmentResolver,
      k,
      concurrency,
      tags: flagAll(parsed.flags, "tag"),
      taskIds: flagAll(parsed.flags, "task"),
      ...(flag(parsed.flags, "out") ? { outDir: flag(parsed.flags, "out")! } : {}),
      cliArgs: process.argv.slice(2),
      signal: controller.signal,
      onProgress: (event) => progress(parsed.flags, event),
    });
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: result.summary.hardGateViolations === 0, data: { runId: result.runId, bundleDir: result.bundleDir, summary: result.summary } }));
    } else {
      printSummary(result.summary);
      console.log(`bundle: ${result.bundleDir}`);
    }
    const baseline = flag(parsed.flags, "baseline");
    if (baseline && has(parsed.flags, "fail-on-regression")) {
      const reader = await RunBundleReader.open(baseline);
      const comparison = compareSummaries([await reader.summary(), result.summary]);
      const current = comparison.tasks.filter((task) => {
        const base = task.results[0];
        const candidate = task.results[1];
        return base && candidate && candidate.passed < base.passed;
      });
      if (current.length > 0) {
        if (!jsonMode(parsed.flags)) console.error(`regressions: ${current.map((task) => task.taskId).join(", ")}`);
        return 1;
      }
    }
    return result.summary.hardGateViolations === 0 ? 0 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function inspectCommand(parsed: Parsed): Promise<number> {
  const bundle = parsed.positionals[0];
  if (!bundle) throw new CliError("inspect requires a bundle directory", 2);
  const reader = await RunBundleReader.open(bundle);
  await reader.verify();
  const summary = await reader.summary();
  const trials = await reader.trials();
  const filtered = trials.filter((trial) => {
    if (has(parsed.flags, "failed") && trial.passed) return false;
    if (flag(parsed.flags, "task") && trial.taskId !== flag(parsed.flags, "task")) return false;
    if (flag(parsed.flags, "trial") && String(trial.trial) !== flag(parsed.flags, "trial")) return false;
    return true;
  });
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { summary, trials: filtered } }));
    return 0;
  }
  printSummary(summary);
  for (const trial of filtered) {
    const metrics = trial.execution.metrics;
    console.log(`\n${trial.taskId}#${trial.trial} ${trial.passed ? "PASS" : "FAIL"} status=${trial.status} score=${trial.score.toFixed(2)} time=${metrics.latencyMs}ms model=${metrics.modelCalls ?? metrics.turns} tools=${metrics.toolCalls} tokens=${metrics.totalTokens ?? 0} cost=$${(metrics.costUsd ?? 0).toFixed(4)}`);
    if (has(parsed.flags, "raw")) {
      console.log(JSON.stringify(trial, null, 2));
      continue;
    }
    for (const grade of trial.grades) {
      console.log(`  [${grade.status}] ${grade.label}: ${grade.message}`);
    }
    console.log(`  transcript:`);
    for (const message of trial.execution.transcript) {
      console.log(`    ${message.role}: ${message.content.slice(0, 300)}`);
    }
  }
  return filtered.some((trial) => !trial.passed) && has(parsed.flags, "failed") ? 1 : 0;
}

function markdownComparison(summaries: RunSummary[]): string {
  const header = `| Task | ${summaries.map((summary) => summary.targetId).join(" | ")} |`;
  const divider = `| --- | ${summaries.map(() => "---").join(" | ")} |`;
  const taskIds = [...new Set(summaries.flatMap((summary) => summary.tasks.map((task) => task.taskId)))].sort();
  const rows = taskIds.map((taskId) => {
    const cells = summaries.map((summary) => {
      const task = summary.tasks.find((candidate) => candidate.taskId === taskId);
      return task ? `${task.passed}/${task.attempts}` : "—";
    });
    return `| ${taskId} | ${cells.join(" | ")} |`;
  });
  return [header, divider, ...rows].join("\n");
}

async function compareCommand(parsed: Parsed): Promise<number> {
  if (parsed.positionals.length < 2) throw new CliError("compare requires at least two bundle directories", 2);
  const summaries: RunSummary[] = [];
  for (const dir of parsed.positionals) {
    const reader = await RunBundleReader.open(dir);
    await reader.verify();
    summaries.push(await reader.summary());
  }
  const comparison = compareSummaries(summaries);
  const format = flag(parsed.flags, "format") ?? (jsonMode(parsed.flags) ? "json" : "table");
  if (format === "json") {
    console.log(JSON.stringify({ ok: true, data: comparison }));
  } else if (format === "markdown") {
    console.log(markdownComparison(summaries));
  } else {
    printSummary(summaries[0]!);
    console.log(markdownComparison(summaries));
  }
  const baseline = comparison.tasks.filter((task) => {
    const base = task.results[0];
    return base && task.results.slice(1).some((candidate) => candidate.passed < base.passed);
  });
  return baseline.length > 0 ? 1 : 0;
}

async function healthCommand(parsed: Parsed): Promise<number> {
  const targetPath = flag(parsed.flags, "target");
  if (!targetPath) throw new CliError("health requires --target <file>", 2);
  const target = createTargetRegistry().create(await loadTargetConfig(targetPath));
  const result = await target.healthCheck();
  if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: result.ok, data: result }));
  else console.log(`${result.ok ? "ok" : "failed"}: ${result.message}`);
  return result.ok ? 0 : 1;
}

async function uiCommand(parsed: Parsed): Promise<number> {
  const port = flag(parsed.flags, "port") ?? "4320";
  const server = join(process.cwd(), "ui", "server.mjs");
  const child = spawn(process.execPath, [server], {
    stdio: "inherit",
    env: { ...process.env, EVALS_UI_PORT: port },
  });
  const stop = () => child.kill("SIGINT");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return await new Promise((resolve) => child.on("close", (code) => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    resolve(code ?? 1);
  }));
}

async function pruneCommand(parsed: Parsed): Promise<number> {
  const days = Number(flag(parsed.flags, "days") ?? 30);
  const dryRun = has(parsed.flags, "dry-run");
  const root = join(process.cwd(), "results");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    try {
      const reader = await RunBundleReader.open(dir);
      const manifest = await reader.manifest();
      if (Date.parse(manifest.startedAt) >= cutoff) continue;
      if (!dryRun) await rm(dir, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // Ignore non-bundles.
    }
  }
  console.log(dryRun ? `would remove ${removed.length} bundles` : `removed ${removed.length} bundles`);
  return 0;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parse(argv);
  if (parsed.command === "help" || has(parsed.flags, "help")) {
    console.log(usage());
    return 0;
  }
  switch (parsed.command) {
    case "validate":
      return validateCommand(parsed);
    case "run":
      return runCommand(parsed);
    case "inspect":
      return inspectCommand(parsed);
    case "compare":
      return compareCommand(parsed);
    case "health":
      return healthCommand(parsed);
    case "ui":
      return uiCommand(parsed);
    case "prune":
      return pruneCommand(parsed);
    default:
      throw new CliError(`unknown command: ${parsed.command}\n${usage()}`, 2);
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      const code = error instanceof CliError ? error.exitCode : 3;
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = code;
    });
}
