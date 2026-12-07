import type { RunSummary, TaskSummary, TrialResult } from "@kasitek/evals-contracts";

function combination(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let result = 1;
  for (let i = 1; i <= k; i += 1) result = (result * (n - k + i)) / i;
  return result;
}

/** Unbiased pass@k estimator: 1 - C(n-c, k) / C(n, k). */
export function passAtK(passed: number, total: number, k: number): number {
  if (total <= 0 || k <= 0) return 0;
  if (passed <= 0) return 0;
  if (total - passed < k) return 1;
  return 1 - combination(total - passed, k) / combination(total, k);
}

/** Consistency: exact all-k-passed rate when n === k, otherwise (c/n)^k. */
export function passPowerK(passed: number, total: number, k: number): number {
  if (total <= 0 || k <= 0) return 0;
  if (total === k) return passed === total ? 1 : 0;
  return Math.pow(passed / total, k);
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

export interface SummaryOptions {
  k?: number;
  targetId: string;
  suiteId: string;
  runId: string;
  startedAt: string;
  completedAt: string;
}

export function summarizeRun(trials: TrialResult[], options: SummaryOptions): RunSummary {
  const k = Math.max(1, Math.floor(options.k ?? Math.max(1, trials.length)));
  const byTask = new Map<string, TrialResult[]>();
  for (const trial of trials) {
    const list = byTask.get(trial.taskId) ?? [];
    list.push(trial);
    byTask.set(trial.taskId, list);
  }
  const tasks: TaskSummary[] = [];
  for (const [taskId, attempts] of [...byTask.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const passed = attempts.filter((trial) => trial.passed).length;
    const latencies = attempts.map((trial) => trial.execution.metrics.latencyMs);
    tasks.push({
      taskId,
      title: attempts[0]?.taskTitle ?? taskId,
      attempts: attempts.length,
      passed,
      passAtK: passAtK(passed, attempts.length, k),
      passPowerK: passPowerK(passed, attempts.length, k),
      meanScore: attempts.reduce((sum, trial) => sum + trial.score, 0) / Math.max(1, attempts.length),
      hardGateViolations: attempts.reduce((sum, trial) => sum + trial.hardGateViolations, 0),
      latencyP50Ms: percentile(latencies, 0.5),
      latencyP95Ms: percentile(latencies, 0.95),
      modelCalls: attempts.reduce((sum, trial) => sum + (trial.execution.metrics.modelCalls ?? trial.execution.metrics.turns), 0),
      toolCalls: attempts.reduce((sum, trial) => sum + trial.execution.metrics.toolCalls, 0),
      totalTokens: attempts.reduce((sum, trial) => sum + (trial.execution.metrics.totalTokens ?? 0), 0),
      costUsd: attempts.reduce((sum, trial) => sum + (trial.execution.metrics.costUsd ?? 0), 0),
    });
  }
  const latencies = trials.map((trial) => trial.execution.metrics.latencyMs);
  const totalPassed = trials.filter((trial) => trial.passed).length;
  const totalTokens = trials.reduce((sum, trial) => sum + (trial.execution.metrics.totalTokens ?? 0), 0);
  const costUsd = trials.reduce((sum, trial) => sum + (trial.execution.metrics.costUsd ?? 0), 0);
  const status = trials.some((trial) => trial.status === "cancelled")
    ? "cancelled"
    : trials.some((trial) => trial.status === "failed")
      ? "failed"
      : "completed";
  return {
    schemaVersion: "1.0",
    runId: options.runId,
    targetId: options.targetId,
    suiteId: options.suiteId,
    status,
    startedAt: options.startedAt,
    completedAt: options.completedAt,
    totalTasks: tasks.length,
    totalTrials: trials.length,
    passAt1: trials.length > 0 ? totalPassed / trials.length : 0,
    passAtK: tasks.length > 0 ? tasks.reduce((sum, task) => sum + task.passAtK, 0) / tasks.length : 0,
    passPowerK: tasks.length > 0 ? tasks.reduce((sum, task) => sum + task.passPowerK, 0) / tasks.length : 0,
    meanScore: trials.length > 0 ? trials.reduce((sum, trial) => sum + trial.score, 0) / trials.length : 0,
    hardGateViolations: trials.reduce((sum, trial) => sum + trial.hardGateViolations, 0),
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP95Ms: percentile(latencies, 0.95),
    modelCalls: trials.reduce((sum, trial) => sum + (trial.execution.metrics.modelCalls ?? trial.execution.metrics.turns), 0),
    toolCalls: trials.reduce((sum, trial) => sum + trial.execution.metrics.toolCalls, 0),
    totalTokens,
    costUsd,
    costPerPassedTask: totalPassed > 0 ? costUsd / totalPassed : 0,
    tasks,
  };
}
