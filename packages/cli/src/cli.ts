#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  normalizeToAtifTrajectory,
  type RunSummary,
  type TaskSpec,
  type TrialResult,
} from "@kasitek/evals-contracts";
import {
  EvalRunner,
  LocalArtifactStore,
  RunBundleReader,
  SqliteEvalStore,
  applyAgentProfile,
  compareSummaries,
  connectAgentServer,
  gradeTrial,
  importBundle,
  importBundles,
  listConnectedAgents,
  listManagedRuntimes,
  loadConnections,
  managedRuntimeLogs,
  loadSuite,
  publicConnection,
  resolveAgentTarget,
  startManagedRuntime,
  startOAuthConnection,
  stopManagedRuntime,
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
  evals validate <suite> [--json]
  evals run <suite> --target <file> [--trials N] [--concurrency N]
        [--tag TAG] [--task ID] [--out DIR] [--baseline BUNDLE] [--fail-on-regression]
        [--max-cost-usd USD] [--experiment ID] [--tag-run TAG] [--db PATH] [--no-db] [--json]
  evals inspect <bundle> [--failed] [--task ID] [--trial N] [--raw] [--atif] [--json]
  evals compare <bundleA> <bundleB> [bundleC...] [--format table|markdown|json]
  evals db import [resultsDir] [--db PATH]
  evals baseline set <runIdOrBundle> [--label LABEL] [--note NOTE] [--profile ID] [--approved-by WHO] [--db PATH]
  evals baseline show [--profile ID] [--suite ID] [--db PATH] [--json]
  evals baseline history [--profile ID] [--suite ID] [--limit N] [--db PATH] [--json]
  evals connect <url> --api-key <key> [--label NAME] [--json]
  evals connect <url> --browser [--label NAME] [--json]
  evals connections [--json]
  evals agents [--connection ID] [--json]
  evals profile list [--json]
  evals profile apply <file> --connection <id> [--json]
  evals runtime start [--profile lite|full] [--keep] [--json]
  evals runtime list [--json]
  evals runtime stop <id> [--keep-volumes] [--json]
  evals runtime logs <id> [--json]
  evals run <suite> --connection <id> --agent <id> [--trials N] [--concurrency N]
        [--tag TAG] [--task ID] [--out DIR] [--json]
  evals run <suite> --target <file> [--trials N] [--concurrency N]
        [--tag TAG] [--task ID] [--out DIR] [--json]
  evals health --target <file> [--json]
  evals ui [--port 4320]
  evals prune [--days 30] [--dry-run]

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

async function connectCommand(parsed: Parsed): Promise<number> {
  const baseUrl = parsed.positionals[0];
  if (!baseUrl) throw new CliError("connect requires an agent-server URL", 2);
  if (has(parsed.flags, "browser")) {
    const flow = await startOAuthConnection({
      baseUrl,
      ...(flag(parsed.flags, "label") ? { label: flag(parsed.flags, "label")! } : {}),
    });
    console.error(`open ${flow.authUrl}`);
    const result = await flow.complete;
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: true, data: { connection: publicConnection(result.connection), agents: result.agents } }));
    } else {
      console.log(`connected ${result.connection.label} · ${result.connection.baseUrl} · tenant ${result.connection.tenantId ?? "unknown"}`);
      console.log(`${result.agents.length} agent(s) available`);
    }
    return 0;
  }
  const apiKey = flag(parsed.flags, "api-key") ?? process.env.EVALS_AGENT_SERVER_API_KEY;
  if (!apiKey) throw new CliError("connect requires --api-key, --browser, or EVALS_AGENT_SERVER_API_KEY", 2);
  const result = await connectAgentServer({
    baseUrl,
    apiKey,
    ...(flag(parsed.flags, "label") ? { label: flag(parsed.flags, "label")! } : {}),
  });
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { connection: publicConnection(result.connection), agents: result.agents } }));
  } else {
    console.log(`connected ${result.connection.label} · ${result.connection.baseUrl} · tenant ${result.connection.tenantId ?? "unknown"}`);
    console.log(`${result.agents.length} agent(s) available`);
    for (const agent of result.agents) console.log(`  ${agent.id}  ${agent.name}  v${agent.latestVersion ?? "?"}  ${agent.model ?? ""}`);
  }
  return 0;
}

async function connectionsCommand(parsed: Parsed): Promise<number> {
  const connections = await loadConnections();
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { connections: connections.map(publicConnection) } }));
  } else if (connections.length === 0) {
    console.log("no connections");
  } else {
    for (const connection of connections) {
      console.log(`${connection.id}  ${connection.label}  ${connection.baseUrl}  tenant ${connection.tenantId ?? "unknown"}`);
    }
  }
  return 0;
}

async function agentsCommand(parsed: Parsed): Promise<number> {
  const connectionId = flag(parsed.flags, "connection");
  const connections = (await loadConnections()).filter((item) => !connectionId || item.id === connectionId);
  if (connectionId && connections.length === 0) throw new CliError("connection not found", 2);
  const agents = [];
  for (const connection of connections) {
    for (const agent of await listConnectedAgents(connection)) {
      agents.push({ ...agent, connectionId: connection.id, connectionLabel: connection.label });
    }
  }
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { agents } }));
  } else if (agents.length === 0) {
    console.log("no agents");
  } else {
    for (const agent of agents) {
      console.log(`${agent.connectionId}  ${agent.id}  ${agent.name}  v${agent.latestVersion ?? "?"}  ${agent.deploymentId ? "deployed" : "not deployed"}  ${agent.model ?? ""}`);
    }
  }
  return 0;
}

async function profileCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "list";
  if (action === "apply") {
    const profilePath = parsed.positionals[1];
    const connectionId = flag(parsed.flags, "connection");
    if (!profilePath || !connectionId) throw new CliError("profile apply requires <file> and --connection <id>", 2);
    const result = await applyAgentProfile({ connectionId, profilePath });
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
    else console.log(`applied ${result.profileId} -> agent ${result.agentId} v${result.version} (${result.createdAgent ? "created" : result.createdVersion ? "new version" : "unchanged"})`);
    return 0;
  }
  if (action === "list") {
    const directory = join(process.cwd(), "profiles");
    const entries = (await readdir(directory, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
    const profiles = [];
    for (const entry of entries) {
      const raw = JSON.parse(await readFile(join(directory, entry), "utf8"));
      const profile = (await import("@kasitek/evals-core")).validateAgentProfile(raw);
      profiles.push({ file: join("profiles", entry), id: profile.id, title: profile.title, agent: profile.agent.name, model: profile.agent.model.model });
    }
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { profiles } }));
    else for (const profile of profiles) console.log(`${profile.id}  ${profile.title}  ${profile.agent}  ${profile.model}  ${profile.file}`);
    return 0;
  }
  throw new CliError(`unknown profile action: ${action}`, 2);
}

async function runtimeCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "list";
  if (action === "start") {
    const profile = flag(parsed.flags, "profile") === "full" ? "full" : "lite";
    const result = await startManagedRuntime({ profile, keepVolumes: has(parsed.flags, "keep") });
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({
        ok: true,
        data: { ...result, connection: publicConnection(result.connection) },
      }));
    } else {
      console.log(`runtime ${result.runtime.id} ready at ${result.runtime.baseUrl}`);
      console.log(`connection ${result.connection.id} · ${result.agents.length} agent(s)`);
    }
    return 0;
  }
  if (action === "list") {
    const runtimes = await listManagedRuntimes();
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { runtimes } }));
    else if (runtimes.length === 0) console.log("no managed runtimes");
    else for (const runtime of runtimes) console.log(`${runtime.id}  ${runtime.profile}  ${runtime.status}  ${runtime.baseUrl}`);
    return 0;
  }
  if (action === "stop") {
    const id = parsed.positionals[1];
    if (!id) throw new CliError("runtime stop requires an id", 2);
    const runtime = await stopManagedRuntime(id, { removeVolumes: !has(parsed.flags, "keep-volumes") });
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: runtime }));
    else console.log(`stopped ${runtime.id}`);
    return 0;
  }
  if (action === "logs") {
    const id = parsed.positionals[1];
    if (!id) throw new CliError("runtime logs requires an id", 2);
    const logs = await managedRuntimeLogs(id);
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { logs } }));
    else console.log(logs);
    return 0;
  }
  throw new CliError(`unknown runtime action: ${action}`, 2);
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
  const connectionId = flag(parsed.flags, "connection");
  const agentId = flag(parsed.flags, "agent");
  if (!suitePath) throw new CliError("run requires <suite> and --target <file> or --connection <id> --agent <id>", 2);
  if (!targetPath && !(connectionId && agentId)) {
    throw new CliError("run requires --target <file> or --connection <id> --agent <id>", 2);
  }
  const suite = await loadSuite(suitePath);
  let targetConfig;
  let runtime;
  if (connectionId && agentId) {
    const resolved = await resolveAgentTarget(connectionId, agentId);
    targetConfig = resolved.target;
    runtime = {
      mode: "attached" as const,
      connectionId,
      baseUrl: resolved.connection.baseUrl,
      ...(resolved.connection.tenantId ? { tenantId: resolved.connection.tenantId } : {}),
      authType: resolved.connection.authType,
      agent: {
        id: resolved.agent.id,
        name: resolved.agent.name,
        ...(resolved.agent.latestVersion !== undefined ? { version: resolved.agent.latestVersion } : {}),
        ...(resolved.agent.latestVersionId ? { versionId: resolved.agent.latestVersionId } : {}),
        ...(resolved.agent.deploymentId ? { deploymentId: resolved.agent.deploymentId } : {}),
        ...(resolved.agent.model ? { model: resolved.agent.model } : {}),
      },
      ...(resolved.connection.serverVersion ? { serverVersion: resolved.connection.serverVersion } : {}),
    };
  } else {
    targetConfig = await loadTargetConfig(targetPath!);
  }
  const target = createTargetRegistry().create(targetConfig);
  const environmentResolver = createEnvironmentRegistry();
  const k = Number(flag(parsed.flags, "trials") ?? 1);
  const concurrency = Number(flag(parsed.flags, "concurrency") ?? 4);
  const maxCostRaw = flag(parsed.flags, "max-cost-usd");
  const maxCostUsd = maxCostRaw !== undefined ? Number(maxCostRaw) : undefined;
  if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)) {
    throw new CliError("--max-cost-usd must be a non-negative number", 2);
  }
  const persist = !has(parsed.flags, "no-db");
  const store = persist ? new SqliteEvalStore({ path: flag(parsed.flags, "db") }) : undefined;
  const artifactStore = persist
    ? new LocalArtifactStore(process.env.EVALS_RESULTS_DIR ?? join(process.cwd(), "results"))
    : undefined;
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const result = await new EvalRunner().run({
      suite,
      suitePath,
      target: targetConfig,
      ...(targetPath ? { targetPath } : {}),
      ...(runtime ? { runtime } : {}),
      targetAdapter: target,
      environmentResolver,
      ...(store ? { store } : {}),
      ...(artifactStore ? { artifactStore } : {}),
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(flag(parsed.flags, "experiment") ? { experimentId: flag(parsed.flags, "experiment")! } : {}),
      ...(flagAll(parsed.flags, "tag-run").length ? { runTags: flagAll(parsed.flags, "tag-run") } : {}),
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
    store?.close();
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
  if (has(parsed.flags, "atif")) {
    const trajectories = filtered.map((trial) =>
      normalizeToAtifTrajectory(trial.execution.trajectory, {
        agent: { name: trial.targetId },
        trajectoryId: `${trial.runId}:${trial.taskId}:${trial.trial}`,
        transcript: trial.execution.transcript,
        toolCalls: trial.execution.toolCalls,
        approvals: trial.execution.approvals,
        metrics: trial.execution.metrics,
      }),
    );
    console.log(JSON.stringify(trajectories.length === 1 ? trajectories[0] : trajectories, null, 2));
    return 0;
  }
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
    const atif = normalizeToAtifTrajectory(trial.execution.trajectory, {
      agent: { name: trial.targetId },
      trajectoryId: `${trial.runId}:${trial.taskId}:${trial.trial}`,
      transcript: trial.execution.transcript,
      toolCalls: trial.execution.toolCalls,
      approvals: trial.execution.approvals,
      metrics: trial.execution.metrics,
    });
    console.log(`  trajectory (${atif.schema_version}, ${atif.steps.length} steps):`);
    for (const step of atif.steps) {
      const modelTag = step.model_name ? ` · ${step.model_name}` : "";
      console.log(`    Step ${step.step_id} [${step.source}${modelTag}]`);
      if (step.message) console.log(`      message: ${step.message.slice(0, 300)}`);
      const obsByCall = new Map<string, string>();
      for (const res of step.observation?.results ?? []) {
        if (res.source_call_id) {
          const text = typeof res.content === "string" ? res.content : JSON.stringify(res.content);
          obsByCall.set(res.source_call_id, text);
        }
      }
      for (const call of step.tool_calls ?? []) {
        console.log(`      tool: ${call.function_name}(${JSON.stringify(call.arguments).slice(0, 200)})`);
        const obs = obsByCall.get(call.tool_call_id);
        if (obs) console.log(`        -> ${obs.slice(0, 240)}`);
      }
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

async function dbCommand(parsed: Parsed): Promise<number> {
  const subcommand = parsed.positionals[0];
  if (subcommand !== "import") throw new CliError("db requires a subcommand: import", 2);
  const root = parsed.positionals[1] ?? join(process.cwd(), "results");
  const store = new SqliteEvalStore({ path: flag(parsed.flags, "db") });
  try {
    await store.init();
    const result = await importBundles({ store, root });
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: true, data: { ...result, db: store.path } }));
    } else {
      console.log(`imported ${result.imported} bundle(s), skipped ${result.skipped} · ${store.path}`);
    }
    return result.skipped > 0 && result.imported === 0 ? 1 : 0;
  } finally {
    store.close();
  }
}

function printBaseline(record: {
  scopeKey: string;
  label: string;
  runId: string;
  createdAt: string;
  note?: string;
}): void {
  console.log(`${record.scopeKey}  ${record.label}  ${record.runId}${record.note ? `  (${record.note})` : ""}`);
}

async function baselineCommand(parsed: Parsed): Promise<number> {
  const subcommand = parsed.positionals[0];
  const store = new SqliteEvalStore({ path: flag(parsed.flags, "db") });
  try {
    await store.init();
    if (subcommand === "set") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("baseline set requires <runIdOrBundle>", 2);
      let run = await store.getRun(target);
      if (!run) {
        const info = await stat(target).catch(() => undefined);
        if (!info?.isDirectory()) throw new CliError(`unknown run or bundle: ${target}`, 2);
        run = await importBundle(store, target);
      }
      const profileId = flag(parsed.flags, "profile") ?? run.profileId;
      const scopeKey = profileId
        ? `profile:${profileId}::suite:${run.suiteId}`
        : `target:${run.targetId}::suite:${run.suiteId}`;
      const record = await store.setBaseline({
        scopeKey,
        ...(profileId ? { profileId } : {}),
        suiteId: run.suiteId,
        runId: run.runId,
        label: flag(parsed.flags, "label") ?? run.runId.slice(0, 8),
        ...(flag(parsed.flags, "note") ? { note: flag(parsed.flags, "note")! } : {}),
        ...(flag(parsed.flags, "approved-by") ? { approvedBy: flag(parsed.flags, "approved-by")! } : {}),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: record }));
      else {
        console.log(`baseline set: ${record.label}`);
        printBaseline(record);
      }
      return 0;
    }

    const profileId = flag(parsed.flags, "profile");
    const suiteId = flag(parsed.flags, "suite");
    if (subcommand === "show") {
      const records = profileId && suiteId
        ? [await store.getActiveBaseline(`profile:${profileId}::suite:${suiteId}`)].filter((record): record is NonNullable<typeof record> => Boolean(record))
        : await store.listBaselines({
          ...(profileId ? { profileId } : {}),
          ...(suiteId ? { suiteId } : {}),
          activeOnly: true,
          limit: 100,
        });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: records }));
      else if (records.length === 0) console.log("no active baseline");
      else for (const record of records) printBaseline(record);
      return 0;
    }
    if (subcommand === "history") {
      const records = await store.listBaselines({
        ...(profileId ? { profileId } : {}),
        ...(suiteId ? { suiteId } : {}),
        limit: Number(flag(parsed.flags, "limit") ?? 50),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: records }));
      else if (records.length === 0) console.log("no baseline history");
      else for (const record of records) printBaseline(record);
      return 0;
    }
    throw new CliError("baseline requires a subcommand: set, show, history", 2);
  } finally {
    store.close();
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parse(argv);
  if (parsed.command === "help" || has(parsed.flags, "help")) {
    console.log(usage());
    return 0;
  }
  switch (parsed.command) {
    case "connect":
      return connectCommand(parsed);
    case "connections":
      return connectionsCommand(parsed);
    case "agents":
      return agentsCommand(parsed);
    case "profile":
      return profileCommand(parsed);
    case "runtime":
      return runtimeCommand(parsed);
    case "validate":
      return validateCommand(parsed);
    case "run":
      return runCommand(parsed);
    case "inspect":
      return inspectCommand(parsed);
    case "compare":
      return compareCommand(parsed);
    case "db":
      return dbCommand(parsed);
    case "baseline":
      return baselineCommand(parsed);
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
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      const code = error instanceof CliError ? error.exitCode : 3;
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = code;
    });
}
