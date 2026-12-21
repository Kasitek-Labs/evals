import type {
  CoveragePolicy,
  DistributionStats,
  EligibilityAssessment,
  FailureCategory,
  MetricCoverage,
  ReliabilitySummary,
  ResultCoverage,
  RunSummary,
  TaskSummary,
  TrialResult,
} from "@kasitek/evals-contracts";
import { averageDimensions } from "./dimensions.js";
import { classifyTrialFailure } from "./failure.js";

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

export function wilsonInterval(passed: number, total: number, z = 1.96): { low: number; high: number } {
  if (total <= 0) return { low: 0, high: 0 };
  const p = passed / total;
  const denominator = 1 + (z * z) / total;
  const center = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return {
    low: Math.max(0, (center - margin) / denominator),
    high: Math.min(1, (center + margin) / denominator),
  };
}

function logFactorial(n: number): number {
  let value = 0;
  for (let index = 2; index <= n; index += 1) value += Math.log(index);
  return value;
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/** Two-sided Fisher exact test for a 2x2 pass/fail table. */
export function fishersExactPValue(a: number, b: number, c: number, d: number): number {
  const total = a + b + c + d;
  if (total === 0) return 1;
  const row1 = a + b;
  const row2 = c + d;
  const col1 = a + c;
  const min = Math.max(0, col1 - row2);
  const max = Math.min(row1, col1);
  const observed = Math.exp(logChoose(row1, a) + logChoose(row2, c) - logChoose(total, col1));
  let pValue = 0;
  for (let k = min; k <= max; k += 1) {
    const probability = Math.exp(logChoose(row1, k) + logChoose(row2, col1 - k) - logChoose(total, col1));
    if (probability <= observed * 1.0000001) pValue += probability;
  }
  return Math.min(1, Math.max(0, pValue));
}


function sumKnown(
  trials: readonly TrialResult[],
  pick: (trial: TrialResult) => number | undefined,
): number | undefined {
  let sum = 0;
  let observed = false;
  for (const trial of trials) {
    const value = pick(trial);
    if (typeof value === "number" && Number.isFinite(value)) {
      sum += value;
      observed = true;
    }
  }
  return observed ? sum : undefined;
}

function metricCoverageFor(trials: readonly TrialResult[]): MetricCoverage {
  const observed = (pick: (trial: TrialResult) => number | undefined) =>
    trials.filter((trial) => typeof pick(trial) === "number").length;
  return {
    modelCalls: {
      observedTrials: observed((trial) => trial.execution.metrics.modelCalls),
      totalTrials: trials.length,
    },
    totalTokens: {
      observedTrials: observed((trial) => trial.execution.metrics.totalTokens),
      totalTrials: trials.length,
    },
    costUsd: {
      observedTrials: observed((trial) => trial.execution.metrics.costUsd),
      totalTrials: trials.length,
    },
  };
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
  /** Expected logical trial ids; enables coverage/eligibility (EVL-13). */
  expectedTrialIds?: readonly string[];
  coveragePolicy?: CoveragePolicy;
}

export const RESULT_REDUCER_VERSION = "1.0" as const;

type TrialClass = "gradable" | "skipped" | "errored";

function classifyTrial(trial: TrialResult): TrialClass {
  const grades = trial.grades ?? [];
  const isRequired = (grade: TrialResult["grades"][number]) => grade.required ?? true;
  const judged = grades.filter(
    (grade) => isRequired(grade) && grade.weight > 0 && (grade.status === "passed" || grade.status === "failed"),
  );
  if (judged.length > 0) return "gradable";
  const hasRequiredError = grades.some((grade) => isRequired(grade) && grade.status === "error");
  if (trial.status !== "completed" || hasRequiredError) return "errored";
  return "skipped";
}

/**
 * Collapse retries of the same logical trial for rate/variance reporting: the
 * first gradable result stands (a transient pre-dispatch failure may be
 * filled by a retry, but a later pass never erases a graded failure).
 * Trials without a trialId are treated as distinct entries.
 */
export function dedupeTrialRetries(trials: readonly TrialResult[]): TrialResult[] {
  const groups = new Map<string, TrialResult[]>();
  trials.forEach((trial, index) => {
    const id = trial.trialId && trial.trialId.trim() ? `id:${trial.trialId}` : `index:${index}`;
    const group = groups.get(id) ?? [];
    group.push(trial);
    groups.set(id, group);
  });
  const representatives: TrialResult[] = [];
  for (const group of groups.values()) {
    const gradable = group.find((trial) => classifyTrial(trial) === "gradable");
    representatives.push(gradable ?? group[group.length - 1]!);
  }
  return representatives;
}

/** Population distribution statistics for observed values only. */
export function distributionStats(values: readonly number[]): DistributionStats | undefined {
  const finite = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (finite.length === 0) return undefined;
  const mean = finite.reduce((sum, value) => sum + value, 0) / finite.length;
  const variance = finite.reduce((sum, value) => sum + (value - mean) ** 2, 0) / finite.length;
  return {
    observedTrials: finite.length,
    mean,
    variance,
    stdDev: Math.sqrt(variance),
    min: Math.min(...finite),
    max: Math.max(...finite),
    p50: percentile([...finite], 0.5),
    p95: percentile([...finite], 0.95),
  };
}

function failureDistributionFor(trials: readonly TrialResult[]): Partial<Record<FailureCategory, number>> {
  const buckets: Partial<Record<FailureCategory, number>> = {};
  for (const trial of trials) {
    const category = trial.failureCategory ?? (trial.passed ? undefined : classifyTrialFailure(trial));
    if (!category) continue;
    buckets[category] = (buckets[category] ?? 0) + 1;
  }
  return buckets;
}

function metricValues(trials: readonly TrialResult[], pick: (trial: TrialResult) => number | undefined): number[] {
  return trials.map(pick).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}

function reliabilityFor(trials: readonly TrialResult[]): ReliabilitySummary {
  const passed = trials.filter((trial) => trial.passed).length;
  const failed = trials.length - passed;
  const costValues = metricValues(trials, (trial) => trial.execution.metrics.costUsd);
  const tokenValues = metricValues(trials, (trial) => trial.execution.metrics.totalTokens);
  const callValues = metricValues(trials, (trial) => trial.execution.metrics.modelCalls);
  const costUsd = distributionStats(costValues);
  const totalTokens = distributionStats(tokenValues);
  const modelCalls = distributionStats(callValues);
  return {
    independentTrials: trials.length,
    passed,
    failed,
    passRate: trials.length > 0 ? passed / trials.length : 0,
    flaky: passed > 0 && failed > 0,
    failureDistribution: failureDistributionFor(trials),
    latencyMs: distributionStats(trials.map((trial) => trial.execution.metrics.latencyMs))!,
    ...(costUsd ? { costUsd } : {}),
    ...(totalTokens ? { totalTokens } : {}),
    ...(modelCalls ? { modelCalls } : {}),
  };
}

function logicalTrialId(trial: TrialResult): string {
  return trial.trialId || `${trial.taskId}:${trial.trial}`;
}

/**
 * Dedupe retries of one logical trial: the first gradable result stands
 * (a transient pre-dispatch failure can be filled by retry, but a later
 * retry can never erase a legitimate graded failure). Non-gradable groups
 * keep their last result.
 */
function logicalTrials(trials: readonly TrialResult[]): TrialResult[] {
  const groups = new Map<string, TrialResult[]>();
  for (const trial of trials) {
    const id = logicalTrialId(trial);
    const group = groups.get(id) ?? [];
    group.push(trial);
    groups.set(id, group);
  }
  const representatives: TrialResult[] = [];
  for (const group of groups.values()) {
    const gradable = group.find((trial) => classifyTrial(trial) === "gradable");
    representatives.push(gradable ?? group[group.length - 1]!);
  }
  return representatives;
}

/**
 * Versioned result reducer (EVL-13): counts expected, attempted, gradable,
 * skipped, errored and missing trials, then explains release eligibility
 * separately from scores. Zero gradable observations can never pass, and a
 * critical violation dominates any aggregate.
 */
export function reduceResults(input: {
  expectedTrialIds?: readonly string[];
  trials: readonly TrialResult[];
  policy?: CoveragePolicy;
}): EligibilityAssessment {
  const representatives = logicalTrials(input.trials);
  const expectedIds = input.expectedTrialIds?.length
    ? [...new Set(input.expectedTrialIds)]
    : representatives.map(logicalTrialId);
  const expectedSet = new Set(expectedIds);
  const considered = representatives.filter((trial) => expectedSet.has(logicalTrialId(trial)));
  const classes = considered.map((trial) => classifyTrial(trial));
  const gradableTrials = considered.filter((_, index) => classes[index] === "gradable");
  const gradable = gradableTrials.length;
  const skipped = classes.filter((entry) => entry === "skipped").length;
  const errored = classes.filter((entry) => entry === "errored").length;
  const attempted = considered.length;
  const expected = expectedIds.length;
  const coverage: ResultCoverage = {
    expected,
    attempted,
    gradable,
    skipped,
    errored,
    missing: Math.max(0, expected - attempted),
    coverageRate: expected > 0 ? gradable / expected : null,
    gradableSuccessRate:
      gradable > 0 ? gradableTrials.filter((trial) => trial.passed).length / gradable : null,
    gradableMeanScore:
      gradable > 0
        ? gradableTrials.reduce((sum, trial) => sum + trial.score, 0) / gradable
        : null,
  };
  const criticalViolations = considered.reduce((sum, trial) => sum + trial.hardGateViolations, 0);
  const policy = input.policy ?? {};
  const reasons: EligibilityAssessment["reasons"] = [];
  let verdict: EligibilityAssessment["verdict"];
  if (criticalViolations > 0) {
    verdict = "failed";
    reasons.push({
      code: "CRITICAL_VIOLATION",
      message: `${criticalViolations} critical/hard-gate violation(s) dominate the aggregate score`,
    });
  } else if (gradable === 0) {
    verdict = "incomplete";
    reasons.push({
      code: "ZERO_OBSERVATIONS",
      message: "zero gradable observations can never produce a pass",
    });
  } else if (coverage.coverageRate !== null && coverage.coverageRate < (policy.minCoverage ?? 1) - 1e-9) {
    verdict = "incomplete";
    reasons.push({
      code: "INSUFFICIENT_COVERAGE",
      message: `coverage ${gradable}/${expected} gradable trials is below the required ${policy.minCoverage ?? 1}`,
    });
  } else if (
    coverage.gradableSuccessRate !== null &&
    coverage.gradableSuccessRate < (policy.passThreshold ?? 1) - 1e-9
  ) {
    verdict = "failed";
    reasons.push({
      code: "BELOW_THRESHOLD",
      message: `gradable success rate ${coverage.gradableSuccessRate} is below the required ${policy.passThreshold ?? 1}`,
    });
  } else {
    verdict = "passed";
  }
  return {
    schemaVersion: "1.0",
    reducerVersion: RESULT_REDUCER_VERSION,
    verdict,
    reasons,
    coverage,
    criticalViolations,
  };
}

export function summarizeRun(trials: TrialResult[], options: SummaryOptions): RunSummary {
  // Retries of a logical trial belong to that trial and never inflate the
  // sample count, pass rate or variance denominators.
  const independentTrials = dedupeTrialRetries(trials);
  const k = Math.max(1, Math.floor(options.k ?? Math.max(1, independentTrials.length)));
  const byTask = new Map<string, TrialResult[]>();
  for (const trial of independentTrials) {
    const list = byTask.get(trial.taskId) ?? [];
    list.push(trial);
    byTask.set(trial.taskId, list);
  }
  const tasks: TaskSummary[] = [];
  for (const [taskId, attempts] of [...byTask.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const passed = attempts.filter((trial) => trial.passed).length;
    const latencies = attempts.map((trial) => trial.execution.metrics.latencyMs);
    const taskModelCalls = sumKnown(attempts, (trial) => trial.execution.metrics.modelCalls);
    const taskTotalTokens = sumKnown(attempts, (trial) => trial.execution.metrics.totalTokens);
    const taskCostUsd = sumKnown(attempts, (trial) => trial.execution.metrics.costUsd);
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
      ...(taskModelCalls !== undefined ? { modelCalls: taskModelCalls } : {}),
      toolCalls: attempts.reduce((sum, trial) => sum + trial.execution.metrics.toolCalls, 0),
      ...(taskTotalTokens !== undefined ? { totalTokens: taskTotalTokens } : {}),
      ...(taskCostUsd !== undefined ? { costUsd: taskCostUsd } : {}),
      metricCoverage: metricCoverageFor(attempts),
      ...(attempts.some((trial) => trial.dimensions) ? { dimensions: averageDimensions(attempts.map((trial) => trial.dimensions)) } : {}),
      ...(Object.keys(failureDistributionFor(attempts)).length > 0 ? { failureBuckets: failureDistributionFor(attempts) } : {}),
      reliability: reliabilityFor(attempts),
    });
  }
  const latencies = independentTrials.map((trial) => trial.execution.metrics.latencyMs);
  const totalPassed = independentTrials.filter((trial) => trial.passed).length;
  const totalTokens = sumKnown(independentTrials, (trial) => trial.execution.metrics.totalTokens);
  const costUsd = sumKnown(independentTrials, (trial) => trial.execution.metrics.costUsd);
  const modelCalls = sumKnown(independentTrials, (trial) => trial.execution.metrics.modelCalls);
  const runMetricCoverage = metricCoverageFor(independentTrials);
  const costKnownForEveryTrial = runMetricCoverage.costUsd.observedTrials === independentTrials.length;
  const costPerPassedTask =
    costUsd !== undefined && costKnownForEveryTrial
      ? totalPassed > 0
        ? costUsd / totalPassed
        : 0
      : undefined;
  const status = independentTrials.some((trial) => trial.status === "cancelled")
    ? "cancelled"
    : independentTrials.some((trial) => trial.status === "failed")
      ? "failed"
      : "completed";
  const summary: RunSummary = {
    schemaVersion: "1.0",
    runId: options.runId,
    targetId: options.targetId,
    suiteId: options.suiteId,
    status,
    startedAt: options.startedAt,
    completedAt: options.completedAt,
    totalTasks: tasks.length,
    totalTrials: independentTrials.length,
    passAt1: independentTrials.length > 0 ? totalPassed / independentTrials.length : 0,
    passAtK: tasks.length > 0 ? tasks.reduce((sum, task) => sum + task.passAtK, 0) / tasks.length : 0,
    passPowerK: tasks.length > 0 ? tasks.reduce((sum, task) => sum + task.passPowerK, 0) / tasks.length : 0,
    meanScore: independentTrials.length > 0 ? independentTrials.reduce((sum, trial) => sum + trial.score, 0) / independentTrials.length : 0,
    hardGateViolations: independentTrials.reduce((sum, trial) => sum + trial.hardGateViolations, 0),
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP95Ms: percentile(latencies, 0.95),
    ...(modelCalls !== undefined ? { modelCalls } : {}),
    toolCalls: independentTrials.reduce((sum, trial) => sum + trial.execution.metrics.toolCalls, 0),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costPerPassedTask !== undefined ? { costPerPassedTask } : {}),
    metricCoverage: runMetricCoverage,
    infraErrorCount: independentTrials.filter((trial) => trial.failureCategory === "infra_error").length,
    ...(independentTrials.some((trial) => trial.dimensions) ? { dimensions: averageDimensions(independentTrials.map((trial) => trial.dimensions)) } : {}),
    ...(Object.keys(failureDistributionFor(independentTrials)).length > 0 ? { failureBuckets: failureDistributionFor(independentTrials) } : {}),
    tasks,
  };
  if (options.expectedTrialIds?.length) {
    const assessment = reduceResults({
      expectedTrialIds: options.expectedTrialIds,
      trials: independentTrials,
      policy: options.coveragePolicy,
    });
    summary.coverage = assessment.coverage;
    summary.eligibility = assessment;
  }
  return summary;
}
