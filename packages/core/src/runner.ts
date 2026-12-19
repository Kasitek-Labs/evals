import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  EnvironmentResolver,
  FrozenPlan,
  RunManifest,
  RunControlManifest,
  RunSummary,
  SuiteSpec,
  TargetAdapter,
  TargetConfig,
  TaskSpec,
  TrialResult,
} from "@kasitek/evals-contracts";
import { RunBundleWriter } from "./bundle.js";
import { redactValue } from "./redaction.js";
import { provenanceFor, suiteHash as hashSuite } from "./provenance.js";
import { validateControlManifest } from "./manifest.js";
import type { ArtifactStore } from "./artifacts/types.js";
import type { EvalStore } from "./store/types.js";
import { LOCAL_HOST_POLICY } from "@kasitek/evals-contracts";
import {
  BudgetExceededError,
  compilePlan,
  executeTrial,
  summarizePlan,
} from "./engine.js";
import { createStandaloneHost, type StandaloneHost } from "./host/standalone.js";

export type { EnvironmentResolver } from "@kasitek/evals-contracts";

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
  rowIds?: string[];
  /** Versioned dataset assets for `datasetRef` tasks (EVL-06). */
  datasets?: import("@kasitek/evals-contracts").DatasetAssetInput[];
  /** External grader registry for `graderRefs` tasks (EVL-06). */
  graderRegistry?: import("@kasitek/evals-contracts").CompileOptions["graderRegistry"];
  seed?: string;
  coveragePolicy?: import("@kasitek/evals-contracts").CoveragePolicy;
  rubricJudge?: import("@kasitek/evals-contracts").RubricJudgeProvider;
  judgeOptions?: import("@kasitek/evals-contracts").JudgeOptions;
  qualification?: import("@kasitek/evals-contracts").RubricQualificationRecord;
  /** Host policy validated at compile time; standalone default is local (EVL-09). */
  hostPolicy?: import("@kasitek/evals-contracts").HostPolicy;
  outDir?: string;
  infraRetries?: number;
  signal?: AbortSignal;
  cliArgs?: string[];
  onProgress?: (event: RunProgressEvent) => void;
  /** Standalone host context. Defaults to a host for the current workspace. */
  host?: StandaloneHost;
  /** Controlled-input manifest pinned to the run for release/agent-change comparisons. */
  control?: RunControlManifest;
}

export type RunProgressEvent =
  | { type: "eval.started"; runId: string; bundleDir: string; tasks: number; trials: number }
  | { type: "trial.done"; runId: string; trial: TrialResult }
  | { type: "eval.done"; runId: string; summary: RunSummary };

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "run";
}

function bundleDirFor(options: RunOptions, runId: string, host: StandaloneHost, now: () => string): string {
  if (options.outDir) return options.outDir;
  const timestamp = now().replace(/[:.]/g, "-");
  return join(
    host.paths.resultsDir,
    `${timestamp}-${safeName(options.target.id)}-${safeName(options.suite.id)}-${runId.slice(0, 8)}`,
  );
}

export class EvalRunner {
  async run(options: RunOptions): Promise<{ runId: string; summary: RunSummary; bundleDir: string }> {
    const host = options.host ?? createStandaloneHost();
    const clock = { now: () => host.now() };
    const runId = randomUUID();
    const startedAt = clock.now();
    const k = Math.max(1, Math.floor(options.k ?? 1));
    const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
    const snapshot = { suite: options.suite, suiteHash: hashSuite(options.suite), capturedAt: startedAt };
    const compileCapabilities = options.rubricJudge
      ? { ...options.targetAdapter.capabilities, judge: true }
      : options.targetAdapter.capabilities;
    const compiled = compilePlan(snapshot, compileCapabilities, {
      planId: `run_${runId}`,
      targetId: options.target.id,
      k,
      budget: {
        ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
        concurrency,
        ...(options.infraRetries !== undefined ? { infraRetries: options.infraRetries } : {}),
      },
      ...(options.taskIds?.length || options.tags?.length || options.rowIds?.length
        ? {
            selection: {
              ...(options.taskIds?.length ? { taskIds: options.taskIds } : {}),
              ...(options.tags?.length ? { tags: options.tags } : {}),
              ...(options.rowIds?.length ? { rowIds: options.rowIds } : {}),
            },
          }
        : {}),
      ...(options.datasets ? { datasets: options.datasets } : {}),
      ...(options.graderRegistry ? { graderRegistry: options.graderRegistry } : {}),
      ...(options.seed ? { seed: options.seed } : {}),
      target: options.target,
      hostPolicy: options.hostPolicy ?? LOCAL_HOST_POLICY,
      now: startedAt,
    });
    if (!compiled.ok || !compiled.plan) {
      throw new Error(compiled.blockers.map((blocker) => blocker.message).join("; ") || "No tasks matched the selected filters");
    }
    const plan: FrozenPlan = compiled.plan;
    const bundleDir = bundleDirFor(options, runId, host, clock.now);
    const provenance = provenanceFor(options.suite, options.target);
    const metadata = host.runMetadata();
    const control = options.control ? validateControlManifest(options.control) : undefined;
    const manifest: RunManifest = {
      schemaVersion: "1.0",
      runId,
      startedAt,
      harnessVersion: "0.1.0",
      target: redactValue(options.target) as unknown as TargetConfig,
      ...(options.runtime
        ? { runtime: redactValue(options.runtime) as unknown as import("@kasitek/evals-contracts").RunRuntimeMetadata }
        : {}),
      suite: { id: options.suite.id, title: options.suite.title, schemaVersion: options.suite.schemaVersion },
      source: { suitePath: options.suitePath, ...(options.targetPath ? { targetPath: options.targetPath } : {}) },
      cliArgs: options.cliArgs ?? [],
      ...(metadata.gitSha ? { gitSha: metadata.gitSha } : {}),
      environment: metadata.environment,
      redaction: {
        applied: true,
        envKeys: Object.keys(options.target.env ?? {}).filter((key) => /KEY|TOKEN|SECRET|PASSWORD|COOKIE/i.test(key)),
      },
      suiteHash: provenance.suiteHash,
      evaluatorVersion: provenance.evaluatorVersion,
      ...(compiled.warnings.length ? { capabilityWarnings: compiled.warnings } : {}),
      ...(plan.mode ? { mode: plan.mode } : {}),
      ...(plan.hostPolicyName ? { hostPolicy: plan.hostPolicyName } : {}),
      ...(provenance.promptHash ? { promptHash: provenance.promptHash } : {}),
      ...(provenance.toolsHash ? { toolsHash: provenance.toolsHash } : {}),
      ...(options.experimentId ? { experimentId: options.experimentId } : {}),
      ...(options.runTags?.length ? { tags: options.runTags } : {}),
      ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
      ...(control ? { control } : {}),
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
        ...(options.profileId ?? options.runtime?.agent?.profileId ?? control?.profileId
          ? { profileId: options.profileId ?? options.runtime?.agent?.profileId ?? control?.profileId }
          : {}),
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
      expectedTrialIds: plan.manifest?.map((entry) => entry.trialId),
    });
    const trials: TrialResult[] = [];
    const jobs = plan.tasks.flatMap((task) => Array.from({ length: plan.k }, (_, index) => ({ task, trial: index + 1 })));
    let cursor = 0;
    let aborted = false;
    let budgetExceeded = false;
    let failure: unknown;
    let summary: RunSummary | undefined;
    options.onProgress?.({ type: "eval.started", runId, bundleDir, tasks: plan.tasks.length, trials: jobs.length });

    const spentUsd = () => trials.reduce((sum, trial) => sum + (trial.execution.metrics.costUsd ?? 0), 0);
    const budget = options.maxCostUsd !== undefined
      ? {
          allow: () => spentUsd() < options.maxCostUsd!,
        }
      : undefined;

    const runOne = async (job: { task: TaskSpec; trial: number }): Promise<void> => {
      if (options.signal?.aborted) return;
      try {
        await executeTrial(
          plan,
          { taskId: job.task.id, trial: job.trial },
          {
            runId,
            target: options.target,
            targetAdapter: options.targetAdapter,
            environmentResolver: options.environmentResolver,
            clock,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(budget ? { budget } : {}),
            ...(options.infraRetries !== undefined ? { infraRetries: options.infraRetries } : {}),
            ...(options.rubricJudge ? { rubricJudge: options.rubricJudge, judgeOptions: options.judgeOptions, qualification: options.qualification } : {}),
            evidenceSink: {
              async recordTrial(trial) {
                await writer.appendTrial(trial);
                await options.store?.saveTrial(trial);
                trials.push(trial);
                if (options.maxCostUsd !== undefined && spentUsd() >= options.maxCostUsd) {
                  budgetExceeded = true;
                  aborted = true;
                }
              },
            },
            onProgress(event) {
              if (event.type === "trial.done") {
                options.onProgress?.({ type: "trial.done", runId, trial: event.trial });
              }
            },
          },
        );
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          budgetExceeded = true;
          aborted = true;
          return;
        }
        throw error;
      }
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

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
    } catch (error) {
      failure = error;
    } finally {
      const completedAt = clock.now();
      summary = summarizePlan(plan, trials, {
        coveragePolicy: options.coveragePolicy,
        runId,
        targetId: options.target.id,
        startedAt,
        completedAt,
        ...(options.signal?.aborted || budgetExceeded ? { status: "cancelled" as const } : {}),
      });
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
