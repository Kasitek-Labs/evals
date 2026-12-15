import type {
  CompileOptions,
  EnvironmentHandle,
  EvaluationEngine,
  EvidenceSink,
  FrozenPlan,
  PlanBlocker,
  PlanResult,
  RunSummary,
  SummaryOptions,
  SuiteSnapshot,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TrialBudgetCheck,
  TrialExecution,
  TrialHost,
  TrialKey,
  TrialResult,
} from "@kasitek/evals-contracts";
import { gradeTrial, type GradeSummary } from "./grader.js";
import { redactValue } from "./redaction.js";
import { summarizeRun } from "./stats.js";
import { trialDimensions } from "./dimensions.js";
import { classifyTrialFailure } from "./failure.js";
import { sha256Json } from "./provenance.js";
import { compareSummaries, type Comparison } from "./compare.js";

export class BudgetExceededError extends Error {
  readonly code = "BUDGET_EXCEEDED";
  constructor(message = "evaluation budget exhausted") {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export class TrialKeyError extends Error {
  readonly code = "UNKNOWN_TRIAL";
  constructor(taskId: string) {
    super(`task not found in frozen plan: ${taskId}`);
    this.name = "TrialKeyError";
  }
}

function isPositiveInteger(value: number | undefined): boolean {
  return value === undefined || (Number.isInteger(value) && value >= 1);
}

function selectedTasks(suite: SuiteSnapshot["suite"], selection: CompileOptions["selection"]): TaskSpec[] {
  return suite.tasks.filter((task) => {
    if (selection?.taskIds?.length && !selection.taskIds.includes(task.id)) return false;
    if (selection?.tags?.length && !selection.tags.some((tag) => task.tags?.includes(tag))) return false;
    return true;
  });
}

/**
 * Pure plan compilation. No model calls, deployments, credentials, filesystem
 * or database access happen here.
 */
export function compilePlan(
  input: SuiteSnapshot,
  capabilities: TargetCapabilities,
  options: CompileOptions = {},
): PlanResult {
  const blockers: PlanBlocker[] = [];
  const suite = input.suite;
  if (!suite || suite.schemaVersion !== "1.0" || !Array.isArray(suite.tasks)) {
    blockers.push({ path: "/suite", code: "INVALID_SUITE", message: "a valid suite snapshot is required" });
    return { ok: false, blockers };
  }
  if (input.suiteHash) {
    const actual = sha256Json(suite as unknown as import("@kasitek/evals-contracts").JsonValue);
    if (actual !== input.suiteHash) {
      blockers.push({
        path: "/suiteHash",
        code: "SUITE_HASH_MISMATCH",
        message: "suite snapshot does not match the supplied suiteHash",
      });
    }
  }
  const k = Math.floor(options.k ?? 1);
  if (!isPositiveInteger(k)) {
    blockers.push({ path: "/k", code: "INVALID_TRIAL_COUNT", message: "k must be a positive integer" });
  }
  const budget = options.budget ?? {};
  if (!isPositiveInteger(budget.concurrency)) {
    blockers.push({ path: "/budget/concurrency", code: "INVALID_CONCURRENCY", message: "concurrency must be a positive integer" });
  }
  if (budget.infraRetries !== undefined && (!Number.isInteger(budget.infraRetries) || budget.infraRetries < 0)) {
    blockers.push({ path: "/budget/infraRetries", code: "INVALID_RETRIES", message: "infraRetries must be a non-negative integer" });
  }
  if (
    budget.maxCostUsd !== undefined &&
    (typeof budget.maxCostUsd !== "number" || !Number.isFinite(budget.maxCostUsd) || budget.maxCostUsd < 0)
  ) {
    blockers.push({ path: "/budget/maxCostUsd", code: "INVALID_BUDGET", message: "maxCostUsd must be a non-negative number" });
  }
  const tasks = selectedTasks(suite, options.selection);
  if (tasks.length === 0) {
    blockers.push({ path: "/selection", code: "EMPTY_SELECTION", message: "No tasks matched the selected filters" });
  }
  if (blockers.length > 0) return { ok: false, blockers };

  const suiteHash = input.suiteHash || sha256Json(suite as unknown as import("@kasitek/evals-contracts").JsonValue);
  const createdAt = options.now ?? new Date().toISOString();
  const fingerprint = sha256Json(
    JSON.parse(
      JSON.stringify({
        suiteHash,
        selection: options.selection ?? {},
        k,
        capabilities,
        budget,
        ...(options.targetId ? { targetId: options.targetId } : {}),
      }),
    ) as import("@kasitek/evals-contracts").JsonValue,
  );
  const plan: FrozenPlan = {
    schemaVersion: "1.0",
    planId: options.planId ?? `plan_${fingerprint.slice(0, 24)}`,
    suiteId: suite.id,
    suiteHash,
    suite: JSON.parse(JSON.stringify(suite)) as SuiteSnapshot["suite"],
    tasks: JSON.parse(JSON.stringify(tasks)) as TaskSpec[],
    k,
    capabilities: { ...capabilities },
    budget: { ...budget },
    createdAt,
    ...(options.targetId ? { targetId: options.targetId } : {}),
    ...(options.selection ? { selection: { ...options.selection } } : {}),
  };
  return { ok: true, plan, blockers: [] };
}

function redactedExecution(
  execution: TrialExecution,
  redact: (value: unknown) => unknown,
): TrialExecution {
  return redact(execution) as TrialExecution;
}

function failedExecution(task: TaskSpec, status: "failed" | "cancelled", error: string): TrialExecution {
  return {
    status,
    finalOutput: "",
    transcript: [],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs: 0, turns: task.turns.length, toolCalls: 0 },
    error,
  };
}

function mergeEnvironmentOutcome(
  execution: TrialExecution,
  snapshot: TrialExecution["environmentOutcome"],
): void {
  const existingOutcome = execution.environmentOutcome;
  const hasOutcome = Boolean(
    existingOutcome && (Object.keys(existingOutcome.state).length > 0 || existingOutcome.sideEffects.length > 0),
  );
  if (!hasOutcome && snapshot && (Object.keys(snapshot.state).length > 0 || snapshot.sideEffects.length > 0)) {
    execution.environmentOutcome = snapshot;
  }
}

function makeTrialResult(input: {
  runId: string;
  task: TaskSpec;
  trial: number;
  startedAt: string;
  completedAt: string;
  execution: TrialExecution;
  graded: GradeSummary | undefined;
  graderError?: string;
}): TrialResult {
  const { runId, task, trial, startedAt, completedAt, execution, graded, graderError } = input;
  const trialResult: TrialResult = {
    runId,
    taskId: task.id,
    taskTitle: task.title,
    trial,
    trialId: `${task.id}:${trial}`,
    targetId: "",
    startedAt,
    completedAt,
    status: graderError ? "failed" : execution.status,
    execution,
    grades: graded?.results ?? [],
    score: graded?.score ?? 0,
    passed: graded?.passed ?? false,
    hardGateViolations: graded?.hardGateViolations ?? 0,
    ...(graderError ? { error: graderError } : execution.error ? { error: execution.error } : {}),
  };
  if (graded) trialResult.dimensions = trialDimensions(graded.results);
  trialResult.failureCategory = classifyTrialFailure(trialResult, task);
  return trialResult;
}

/**
 * Execute one (task, trial) pair. This owns prepare → invoke → observe → grade
 * → redact → dispose and records exactly one redacted trial through the host
 * evidence sink.
 */
export async function executeTrial(plan: FrozenPlan, key: TrialKey, host: TrialHost): Promise<TrialResult> {
  const task = plan.tasks.find((candidate) => candidate.id === key.taskId);
  if (!task) throw new TrialKeyError(key.taskId);
  if (!Number.isInteger(key.trial) || key.trial < 1) {
    throw new Error(`trial number must be a positive integer: ${key.trial}`);
  }
  const now = () => host.clock?.now() ?? new Date().toISOString();
  const trialId = `${task.id}:${key.trial}`;
  if (host.budget && !(await host.budget.allow({ planId: plan.planId, trial: key }))) {
    throw new BudgetExceededError();
  }
  host.onProgress?.({
    type: "trial.started",
    planId: plan.planId,
    runId: host.runId,
    trialId,
    taskId: task.id,
    trial: key.trial,
  });

  const startedAt = now();
  const signal = host.signal ?? new AbortController().signal;
  let environment: EnvironmentHandle | undefined;
  let execution: TrialExecution | undefined;
  let infraError: string | undefined;
  const attempts = Math.max(0, host.infraRetries ?? plan.budget.infraRetries ?? 0) + 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal.aborted) {
      infraError = "cancelled";
      break;
    }
    try {
      environment = await host.environmentResolver.prepare({
        runId: host.runId,
        suiteId: plan.suiteId,
        taskId: task.id,
        trial: key.trial,
        environment: task.environment ?? { kind: "none" },
        signal,
      });
      const trialExecution = await host.targetAdapter.runTrial(task, {
        runId: host.runId,
        suite: plan.suite,
        task,
        trial: key.trial,
        environment,
        target: host.target,
        signal,
      });
      const snapshot = await environment.snapshot();
      mergeEnvironmentOutcome(trialExecution, snapshot);
      execution = trialExecution;
      infraError = undefined;
      break;
    } catch (error) {
      infraError = error instanceof Error ? error.message : String(error);
      if (attempt + 1 >= attempts || signal.aborted) break;
    } finally {
      const handle = environment;
      environment = undefined;
      if (handle) await handle.teardown().catch(() => undefined);
    }
  }
  const completedAt = now();
  const redact = host.redact ?? ((value: unknown) => redactValue(value));
  if (!execution) {
    const cancelled = signal.aborted;
    execution = cancelled
      ? failedExecution(task, "cancelled", infraError ?? "cancelled")
      : failedExecution(task, "failed", infraError ?? "target execution failed");
  }
  const safeExecution = redactedExecution(execution, redact);
  let graded: GradeSummary | undefined;
  let graderError: string | undefined;
  try {
    graded = gradeTrial({
      task,
      execution,
      capabilities: plan.capabilities,
    });
  } catch (error) {
    graderError = `grader failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const trial = makeTrialResult({
    runId: host.runId,
    task,
    trial: key.trial,
    startedAt,
    completedAt,
    execution: safeExecution,
    graded,
    graderError,
  });
  trial.targetId = host.target.id;
  await host.evidenceSink.recordTrial(trial);
  await host.budget?.record?.(trial);
  host.onProgress?.({ type: "trial.done", planId: plan.planId, runId: host.runId, trial });
  return trial;
}

export function summarizePlan(plan: FrozenPlan, trials: TrialResult[], options: SummaryOptions = {}): RunSummary {
  const startedAt = options.startedAt ?? plan.createdAt;
  const completedAt = options.completedAt ?? trials.at(-1)?.completedAt ?? startedAt;
  const summary = summarizeRun(trials, {
    k: plan.k,
    targetId: options.targetId ?? plan.targetId ?? "embedded",
    suiteId: plan.suiteId,
    runId: options.runId ?? plan.planId,
    startedAt,
    completedAt,
  });
  if (options.status) summary.status = options.status;
  return summary;
}

export function comparePlans(baseline: RunSummary, candidate: RunSummary): Comparison {
  return compareSummaries([baseline, candidate]);
}

export const evaluationEngine: EvaluationEngine = {
  compile: compilePlan,
  executeTrial,
  summarize: summarizePlan,
  compare: comparePlans,
};

export type { EvidenceSink, TrialBudgetCheck, TargetConfig };
