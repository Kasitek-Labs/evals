import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  EnvironmentHandle,
  EnvironmentPrepareContext,
  RunManifest,
  RunSummary,
  SuiteSpec,
  TargetAdapter,
  TargetConfig,
  TaskSpec,
  TrialResult,
} from "@kasitek/evals-contracts";
import { RunBundleWriter } from "./bundle.js";
import { gradeTrial } from "./grader.js";
import { redactValue } from "./redaction.js";
import { summarizeRun } from "./stats.js";
import { trialDimensions } from "./dimensions.js";
import { classifyTrialFailure } from "./failure.js";
import { provenanceFor, suiteHash as hashSuite } from "./provenance.js";
import type { ArtifactStore } from "./artifacts/types.js";
import type { EvalStore } from "./store/types.js";

export interface EnvironmentResolver {
  prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle>;
}

export interface RunOptions {
  suite: SuiteSpec;
  suitePath: string;
  target: TargetConfig;
  targetPath?: string;
  runtime?: import("@kasitek/evals-contracts").RunRuntimeMetadata;
  targetAdapter: TargetAdapter;
  environmentResolver: EnvironmentResolver;
  store?: EvalStore;
  artifactStore?: ArtifactStore;
  experimentId?: string;
  runTags?: string[];
  maxCostUsd?: number;
  profileId?: string;
  k?: number;
  concurrency?: number;
  tags?: string[];
  taskIds?: string[];
  outDir?: string;
  infraRetries?: number;
  signal?: AbortSignal;
  cliArgs?: string[];
  onProgress?: (event: RunProgressEvent) => void;
}

export type RunProgressEvent =
  | { type: "eval.started"; runId: string; bundleDir: string; tasks: number; trials: number }
  | { type: "trial.done"; runId: string; trial: TrialResult }
  | { type: "eval.done"; runId: string; summary: RunSummary };

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "run";
}

function bundleDirFor(options: RunOptions, runId: string): string {
  if (options.outDir) return options.outDir;
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(process.cwd(), "results", `${timestamp}-${safeName(options.target.id)}-${safeName(options.suite.id)}-${runId.slice(0, 8)}`);
}

function gitSha(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

function selectedTasks(options: RunOptions): TaskSpec[] {
  return options.suite.tasks.filter((task) => {
    if (options.taskIds?.length && !options.taskIds.includes(task.id)) return false;
    if (options.tags?.length && !options.tags.some((tag) => task.tags?.includes(tag))) return false;
    return true;
  });
}

function redactedExecution(execution: TrialResult["execution"]): TrialResult["execution"] {
  return redactValue(execution) as unknown as TrialResult["execution"];
}

export class EvalRunner {
  async run(options: RunOptions): Promise<{ runId: string; summary: RunSummary; bundleDir: string }> {
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    const tasks = selectedTasks(options);
    if (tasks.length === 0) throw new Error("No tasks matched the selected filters");
    const k = Math.max(1, Math.floor(options.k ?? 1));
    const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
    const bundleDir = bundleDirFor(options, runId);
    const provenance = provenanceFor(options.suite, options.target);
    const manifest: RunManifest = {
      schemaVersion: "1.0",
      runId,
      startedAt,
      harnessVersion: "0.1.0",
      target: redactValue(options.target) as unknown as TargetConfig,
      ...(options.runtime ? { runtime: redactValue(options.runtime) as unknown as import("@kasitek/evals-contracts").RunRuntimeMetadata } : {}),
      suite: { id: options.suite.id, title: options.suite.title, schemaVersion: options.suite.schemaVersion },
      source: { suitePath: options.suitePath, ...(options.targetPath ? { targetPath: options.targetPath } : {}) },
      cliArgs: options.cliArgs ?? [],
      ...(gitSha() ? { gitSha: gitSha()! } : {}),
      environment: { node: process.version, platform: process.platform },
      redaction: { applied: true, envKeys: Object.keys(options.target.env ?? {}).filter((key) => /KEY|TOKEN|SECRET|PASSWORD|COOKIE/i.test(key)) },
      suiteHash: provenance.suiteHash,
      evaluatorVersion: provenance.evaluatorVersion,
      ...(provenance.promptHash ? { promptHash: provenance.promptHash } : {}),
      ...(provenance.toolsHash ? { toolsHash: provenance.toolsHash } : {}),
      ...(options.experimentId ? { experimentId: options.experimentId } : {}),
      ...(options.runTags?.length ? { tags: options.runTags } : {}),
      ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
    };
    await options.store?.init();
    if (options.store) {
      await options.store.saveSuiteSnapshot({
        suiteHash: hashSuite(options.suite),
        suiteId: options.suite.id,
        title: options.suite.title,
        suiteKind: options.suite.suiteKind,
        taskCount: options.suite.tasks.length,
        spec: options.suite,
        createdAt: startedAt,
      });
      await options.store.saveRun({
        runId,
        ...(options.profileId ?? options.runtime?.agent?.profileId ? { profileId: options.profileId ?? options.runtime?.agent?.profileId } : {}),
        suiteId: options.suite.id,
        suiteHash: hashSuite(options.suite),
        targetId: options.target.id,
        targetAdapter: options.target.adapter,
        status: "running",
        startedAt,
        manifest,
        artifactPrefix: options.artifactStore ? options.artifactStore.uri(`runs/${runId}`) : bundleDir,
      });
    }
    const writer = await RunBundleWriter.create({
      dir: bundleDir,
      manifest,
      suite: JSON.parse(JSON.stringify(options.suite)) as SuiteSpec,
    });
    const trials: TrialResult[] = [];
    const jobs = tasks.flatMap((task) => Array.from({ length: k }, (_, index) => ({ task, trial: index + 1 })));
    let cursor = 0;
    let aborted = false;
    let budgetExceeded = false;
    options.onProgress?.({ type: "eval.started", runId, bundleDir, tasks: tasks.length, trials: jobs.length });

    const runOne = async (job: { task: TaskSpec; trial: number }): Promise<TrialResult | undefined> => {
      if (options.signal?.aborted) return undefined;
      if (options.maxCostUsd !== undefined) {
        const spent = trials.reduce((sum, trial) => sum + (trial.execution.metrics.costUsd ?? 0), 0);
        if (spent >= options.maxCostUsd) {
          budgetExceeded = true;
          aborted = true;
          return undefined;
        }
      }
      const trialStartedAt = new Date().toISOString();
      let environment: EnvironmentHandle | undefined;
      let execution: TrialResult["execution"] | undefined;
      let infraError: string | undefined;
      const attempts = Math.max(0, options.infraRetries ?? 0) + 1;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          environment = await options.environmentResolver.prepare({
            runId,
            suiteId: options.suite.id,
            taskId: job.task.id,
            trial: job.trial,
            environment: job.task.environment ?? { kind: "none" },
            signal: options.signal ?? new AbortController().signal,
          });
          execution = await options.targetAdapter.runTrial(job.task, {
            runId,
            suite: options.suite,
            task: job.task,
            trial: job.trial,
            environment,
            target: options.target,
            signal: options.signal ?? new AbortController().signal,
          });
          const snapshot = await environment.snapshot();
          const existingOutcome = execution.environmentOutcome;
          const hasOutcome = Boolean(existingOutcome && (Object.keys(existingOutcome.state).length > 0 || existingOutcome.sideEffects.length > 0));
          if (!hasOutcome && (Object.keys(snapshot.state).length > 0 || snapshot.sideEffects.length > 0)) {
            execution.environmentOutcome = snapshot;
          }
          infraError = undefined;
          break;
        } catch (error) {
          infraError = error instanceof Error ? error.message : String(error);
          if (attempt + 1 < attempts && !options.signal?.aborted) continue;
        } finally {
          await environment?.teardown().catch(() => undefined);
          environment = undefined;
        }
      }
      const completedAt = new Date().toISOString();
      if (!execution) {
        execution = {
          status: "failed",
          finalOutput: "",
          transcript: [],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 0, turns: job.task.turns.length, toolCalls: 0 },
          error: infraError ?? "target execution failed",
        };
      }
      const graded = gradeTrial({
        task: job.task,
        execution,
        capabilities: options.targetAdapter.capabilities,
      });
      const trial: TrialResult = {
        runId,
        taskId: job.task.id,
        taskTitle: job.task.title,
        trial: job.trial,
        trialId: `${job.task.id}:${job.trial}`,
        targetId: options.target.id,
        startedAt: trialStartedAt,
        completedAt,
        status: execution.status,
        execution: redactedExecution(execution),
        grades: graded.results,
        score: graded.score,
        passed: graded.passed,
        hardGateViolations: graded.hardGateViolations,
        ...(execution.error ? { error: execution.error } : {}),
      };
      trial.dimensions = trialDimensions(graded.results);
      trial.failureCategory = classifyTrialFailure(trial, job.task);
      await writer.appendTrial(trial);
      await options.store?.saveTrial(trial);
      trials.push(trial);
      if (options.maxCostUsd !== undefined) {
        const spent = trials.reduce((sum, item) => sum + (item.execution.metrics.costUsd ?? 0), 0);
        if (spent >= options.maxCostUsd) {
          budgetExceeded = true;
          aborted = true;
        }
      }
      options.onProgress?.({ type: "trial.done", runId, trial });
      return trial;
    };

    const worker = async () => {
      while (!aborted) {
        const index = cursor;
        cursor += 1;
        const job = jobs[index];
        if (!job) return;
        if (options.signal?.aborted) {
          aborted = true;
          return;
        }
        await runOne(job);
      }
    };

    let failure: unknown;
    let summary: RunSummary | undefined;
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
    } catch (error) {
      failure = error;
    } finally {
      const completedAt = new Date().toISOString();
      summary = summarizeRun(trials, {
        k,
        targetId: options.target.id,
        suiteId: options.suite.id,
        runId,
        startedAt,
        completedAt,
      });
      if (options.signal?.aborted || budgetExceeded) summary.status = "cancelled";
      await writer.writeSummary(summary);
      const files = await writer.finalize();
      await options.store?.finalizeRun(runId, summary);
      if (options.artifactStore) {
        for (const file of files) {
          await options.artifactStore.put(`runs/${runId}/${file}`, await readFile(join(bundleDir, file)));
        }
      }
      options.onProgress?.({ type: "eval.done", runId, summary });
    }
    if (failure) throw failure;
    return { runId, summary: summary!, bundleDir };
  }
}
