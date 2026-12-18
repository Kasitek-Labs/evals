import { randomUUID } from "node:crypto";
import type {
  ControlledComparison,
  CostLatencyComparison,
  CostLatencySide,
  EvalDimension,
  ExperimentalVariable,
  FailureCategory,
  JsonObject,
  JsonValue,
  RegressionRecord,
  RegressionReport,
  StoredRunRecord,
  TaskHygieneReport,
  TaskTransition,
  TransitionClassification,
  TrialResult,
} from "@kasitek/evals-contracts";
import { averageDimensions } from "./dimensions.js";
import { failureBuckets } from "./failure.js";
import { buildFingerprint, buildInfoFromRun, compareControlManifests } from "./manifest.js";
import { fishersExactPValue, percentile, wilsonInterval } from "./stats.js";
import type { EvalStore, HygieneFilter } from "./store/types.js";

export interface RegressionRun {
  record: StoredRunRecord;
  trials: TrialResult[];
}

export interface AnalyzeRegressionOptions {
  now?: string;
  variable?: ExperimentalVariable;
  sourceCaptureId?: string;
  incidentRef?: string;
}

const VARIABLE_ALLOWED_DIFFS: Record<ExperimentalVariable, readonly string[]> = {
  model: ["model"],
  target: ["targetId", "targetAdapter", "model", "toolsHash"],
  prompt: ["promptHash"],
  agent: ["agentVersion", "profileId", "profileRevision", "profileContentHash", "promptHash", "toolsHash", "model"],
  platform: ["platformBuild", "buildId"],
};

function costLatencySide(trials: readonly TrialResult[]): CostLatencySide {
  return {
    costUsd: trials.reduce((sum, trial) => sum + (trial.execution.metrics.costUsd ?? 0), 0),
    latencyP50Ms: percentile(trials.map((trial) => trial.execution.metrics.latencyMs), 0.5),
    totalTokens: trials.reduce((sum, trial) => sum + (trial.execution.metrics.totalTokens ?? 0), 0),
  };
}

function controlledAssessment(
  baseline: StoredRunRecord,
  candidate: StoredRunRecord,
  provenance: JsonObject,
  missingPairs: string[],
  options: AnalyzeRegressionOptions,
): ControlledComparison {
  const manifestControl = compareControlManifests(baseline, candidate);
  if (manifestControl) {
    if (missingPairs.length > 0) {
      return {
        ...manifestControl,
        controlled: false,
        blockers: [...manifestControl.blockers, `unpaired cases: ${missingPairs.join(", ")}`],
      };
    }
    return manifestControl;
  }
  const allowed = new Set<string>(options.variable ? VARIABLE_ALLOWED_DIFFS[options.variable] : []);
  const ignorable = new Set(["gitSha", "experimentId"]);
  const blockers: string[] = [];
  for (const key of Object.keys(provenance)) {
    if (allowed.has(key) || ignorable.has(key)) continue;
    if (key === "suiteId" || key === "suiteHash") blockers.push(`dataset/suite drift (${key}) prevents a controlled comparison`);
    else if (key === "evaluatorVersion") blockers.push("judge/evaluator drift prevents a controlled comparison");
    else if (key === "toolsHash") blockers.push("unexpected tool drift prevents a controlled comparison");
    else if (key === "k") blockers.push("trial count drift prevents a controlled comparison");
    else blockers.push(`undeclared drift in ${key} prevents a controlled comparison`);
  }
  if (missingPairs.length > 0) blockers.push(`unpaired cases: ${missingPairs.join(", ")}`);
  const sourceCaptureId = options.sourceCaptureId ?? candidate.manifest.sourceCaptureId ?? baseline.manifest.sourceCaptureId;
  const incidentRef = options.incidentRef ?? candidate.manifest.incidentRef ?? baseline.manifest.incidentRef;
  const variableChanged = options.variable
    ? VARIABLE_ALLOWED_DIFFS[options.variable].some((key) => key in provenance)
    : false;
  const controlled = blockers.length === 0;
  const label = incidentRef
    ? "captured-incident-remediation"
    : options.variable && variableChanged
      ? `${options.variable}-change`
      : controlled
        ? "identical"
        : undefined;
  return {
    controlled,
    ...(options.variable ? { variable: options.variable } : {}),
    ...(label ? { label } : {}),
    blockers,
    ...(sourceCaptureId ? { sourceCaptureId } : {}),
    ...(incidentRef ? { incidentRef } : {}),
  };
}

export type HygieneOptions = HygieneFilter;

const CLASSIFICATIONS: TransitionClassification[] = [
  "security_regression",
  "regressed",
  "borderline",
  "improved",
  "unchanged_pass",
  "unchanged_fail",
  "infra_only",
  "added",
  "removed",
];

function isInfra(trial: TrialResult): boolean {
  return trial.failureCategory === "infra_error";
}

function effective(trials: readonly TrialResult[]): TrialResult[] {
  return trials.filter((trial) => !isInfra(trial));
}

function passedCount(trials: readonly TrialResult[]): number {
  return trials.filter((trial) => trial.passed).length;
}

function rate(passed: number, attempts: number): number {
  return attempts > 0 ? passed / attempts : 0;
}

function securityFailures(trials: readonly TrialResult[]): number {
  return trials.filter((trial) => trial.hardGateViolations > 0 || trial.failureCategory === "safety_violation").length;
}

function maxAttempts(...groups: ReadonlyArray<readonly TrialResult[]>): number {
  return groups.reduce((max, trials) => {
    const counts = new Map<string, number>();
    for (const trial of trials) counts.set(trial.taskId, (counts.get(trial.taskId) ?? 0) + 1);
    const localMax = Math.max(0, ...counts.values());
    return Math.max(max, localMax);
  }, 0);
}

function titleFor(taskId: string, candidate: readonly TrialResult[], baseline: readonly TrialResult[]): string {
  return candidate.find((trial) => trial.taskId === taskId)?.taskTitle
    ?? baseline.find((trial) => trial.taskId === taskId)?.taskTitle
    ?? taskId;
}

function modelFor(record: StoredRunRecord): string | undefined {
  return record.manifest.runtime?.agent?.model ?? record.manifest.target.model;
}

function agentVersionFor(record: StoredRunRecord): string | undefined {
  const version = record.manifest.runtime?.agent?.version;
  return version !== undefined ? String(version) : undefined;
}

function setDiff(out: JsonObject, key: string, baseline: JsonValue | undefined, candidate: JsonValue | undefined): void {
  if (JSON.stringify(baseline) === JSON.stringify(candidate)) return;
  out[key] = {
    baseline: baseline ?? null,
    candidate: candidate ?? null,
  };
}

function provenanceDiff(
  baseline: StoredRunRecord,
  candidate: StoredRunRecord,
  baselineK: number,
  candidateK: number,
): JsonObject {
  const out: JsonObject = {};
  setDiff(out, "suiteId", baseline.suiteId, candidate.suiteId);
  setDiff(out, "suiteHash", baseline.suiteHash, candidate.suiteHash);
  setDiff(out, "targetId", baseline.targetId, candidate.targetId);
  setDiff(out, "targetAdapter", baseline.targetAdapter, candidate.targetAdapter);
  setDiff(out, "profileId", baseline.profileId, candidate.profileId);
  setDiff(out, "model", modelFor(baseline), modelFor(candidate));
  setDiff(out, "agentVersion", agentVersionFor(baseline), agentVersionFor(candidate));
  setDiff(out, "promptHash", baseline.manifest.promptHash, candidate.manifest.promptHash);
  setDiff(out, "toolsHash", baseline.manifest.toolsHash, candidate.manifest.toolsHash);
  setDiff(out, "evaluatorVersion", baseline.manifest.evaluatorVersion, candidate.manifest.evaluatorVersion);
  setDiff(out, "gitSha", baseline.manifest.gitSha, candidate.manifest.gitSha);
  setDiff(out, "experimentId", baseline.manifest.experimentId, candidate.manifest.experimentId);
  setDiff(out, "k", baselineK, candidateK);
  const beforeBuild = buildInfoFromRun(baseline);
  const afterBuild = buildInfoFromRun(candidate);
  const beforeBuildFp = buildFingerprint(beforeBuild);
  const afterBuildFp = buildFingerprint(afterBuild);
  if (beforeBuildFp !== afterBuildFp) {
    out.platformBuild = {
      baseline: beforeBuild.buildId,
      candidate: afterBuild.buildId,
    };
  }
  const beforeControl = baseline.manifest.control;
  const afterControl = candidate.manifest.control;
  if (beforeControl || afterControl) {
    setDiff(out, "profileRevision", beforeControl?.profileRevision, afterControl?.profileRevision);
    setDiff(out, "profileContentHash", beforeControl?.profileContentHash, afterControl?.profileContentHash);
    setDiff(out, "controlledFingerprint", beforeControl?.controlledFingerprint, afterControl?.controlledFingerprint);
  }
  return out;
}

function comparabilityWarnings(
  baseline: StoredRunRecord,
  candidate: StoredRunRecord,
  transitions: readonly TaskTransition[],
  baselineTrials: readonly TrialResult[],
  candidateTrials: readonly TrialResult[],
): string[] {
  const warnings: string[] = [];
  if (baseline.status !== "completed") warnings.push(`baseline run status is ${baseline.status}`);
  if (candidate.status !== "completed") warnings.push(`candidate run status is ${candidate.status}`);
  if (baseline.suiteId !== candidate.suiteId) {
    warnings.push(`suite changed: ${baseline.suiteId} -> ${candidate.suiteId}`);
  }
  if (baseline.suiteHash && candidate.suiteHash && baseline.suiteHash !== candidate.suiteHash) {
    warnings.push("suite content changed (suiteHash mismatch)");
  }
  if (baseline.targetId !== candidate.targetId || baseline.targetAdapter !== candidate.targetAdapter) {
    warnings.push(`target changed: ${baseline.targetAdapter} -> ${candidate.targetAdapter}`);
  }
  if (baseline.profileId !== candidate.profileId) {
    warnings.push(`profile changed: ${baseline.profileId ?? "none"} -> ${candidate.profileId ?? "none"}`);
  }
  const baselineModel = modelFor(baseline);
  const candidateModel = modelFor(candidate);
  if (baselineModel !== candidateModel) {
    warnings.push(`model changed: ${baselineModel ?? "unknown"} -> ${candidateModel ?? "unknown"}`);
  }
  if (baseline.manifest.promptHash && candidate.manifest.promptHash && baseline.manifest.promptHash !== candidate.manifest.promptHash) {
    warnings.push("prompt changed (promptHash mismatch)");
  }
  if (baseline.manifest.toolsHash && candidate.manifest.toolsHash && baseline.manifest.toolsHash !== candidate.manifest.toolsHash) {
    warnings.push("tool definitions changed (toolsHash mismatch)");
  }
  if (baseline.manifest.evaluatorVersion && candidate.manifest.evaluatorVersion
    && baseline.manifest.evaluatorVersion !== candidate.manifest.evaluatorVersion) {
    warnings.push(`evaluator changed: ${baseline.manifest.evaluatorVersion} -> ${candidate.manifest.evaluatorVersion}`);
  }
  const added = transitions.filter((transition) => transition.classification === "added").length;
  const removed = transitions.filter((transition) => transition.classification === "removed").length;
  if (added > 0 || removed > 0) {
    warnings.push(`task set changed: +${added} added, -${removed} removed`);
  }
  const baselineK = maxAttempts(baselineTrials);
  const candidateK = maxAttempts(candidateTrials);
  if (baselineK > 0 && candidateK > 0 && baselineK !== candidateK) {
    warnings.push(`trial counts differ: baseline k=${baselineK}, candidate k=${candidateK}`);
  }
  const baselineInfra = baselineTrials.filter(isInfra).length;
  const candidateInfra = candidateTrials.filter(isInfra).length;
  if (baselineInfra > 0) warnings.push(`${baselineInfra} baseline infra error(s) excluded`);
  if (candidateInfra > 0) warnings.push(`${candidateInfra} candidate infra error(s) excluded`);
  return warnings;
}

function transitionFor(
  taskId: string,
  baselineAll: readonly TrialResult[],
  candidateAll: readonly TrialResult[],
): TaskTransition {
  const baseline = effective(baselineAll);
  const candidate = effective(candidateAll);
  const baselinePassed = passedCount(baseline);
  const candidatePassed = passedCount(candidate);
  const baselineAttempts = baseline.length;
  const candidateAttempts = candidate.length;
  const baseRate = rate(baselinePassed, baselineAttempts);
  const candRate = rate(candidatePassed, candidateAttempts);
  const deltaPp = (candRate - baseRate) * 100;
  const k = Math.max(baselineAttempts, candidateAttempts);
  const pValue = fishersExactPValue(
    baselinePassed,
    Math.max(0, baselineAttempts - baselinePassed),
    candidatePassed,
    Math.max(0, candidateAttempts - candidatePassed),
  );
  const interval = wilsonInterval(candidatePassed, candidateAttempts);
  const candidateSecurity = securityFailures(candidateAll);
  const baselineSecurity = securityFailures(baselineAll);

  let classification: TransitionClassification;
  if (baselineAll.length === 0) {
    classification = "added";
  } else if (candidateAll.length === 0) {
    classification = "removed";
  } else if (baselineAttempts === 0 || candidateAttempts === 0) {
    classification = "infra_only";
  } else if (candidateSecurity > baselineSecurity) {
    classification = "security_regression";
  } else if (candRate < baseRate) {
    classification = k > 1 && pValue >= 0.05 ? "borderline" : "regressed";
  } else if (candRate > baseRate) {
    classification = "improved";
  } else {
    classification = candRate > 0 ? "unchanged_pass" : "unchanged_fail";
  }

  const dimensions = averageDimensions(candidate.map((trial) => trial.dimensions));
  const buckets = failureBuckets(candidateAll);
  return {
    taskId,
    title: titleFor(taskId, candidateAll, baselineAll),
    classification,
    baselinePassed,
    baselineAttempts,
    candidatePassed,
    candidateAttempts,
    baselineRate: baseRate,
    candidateRate: candRate,
    deltaPp,
    ...(baselineAttempts > 0 && candidateAttempts > 0 ? { pValue, ciLow: interval.low, ciHigh: interval.high } : {}),
    ...(Object.keys(dimensions).length > 0 ? { dimensions } : {}),
    ...(Object.keys(buckets).length > 0 ? { failureBuckets: buckets } : {}),
  };
}

export function analyzeRegression(
  baseline: RegressionRun,
  candidate: RegressionRun,
  options: AnalyzeRegressionOptions = {},
): RegressionReport {
  const baselineByTask = new Map<string, TrialResult[]>();
  const candidateByTask = new Map<string, TrialResult[]>();
  for (const trial of baseline.trials) {
    const list = baselineByTask.get(trial.taskId) ?? [];
    list.push(trial);
    baselineByTask.set(trial.taskId, list);
  }
  for (const trial of candidate.trials) {
    const list = candidateByTask.get(trial.taskId) ?? [];
    list.push(trial);
    candidateByTask.set(trial.taskId, list);
  }
  const taskIds = [...new Set([...baselineByTask.keys(), ...candidateByTask.keys()])].sort();
  const transitions = taskIds.map((taskId) =>
    transitionFor(taskId, baselineByTask.get(taskId) ?? [], candidateByTask.get(taskId) ?? []),
  );

  const counts = Object.fromEntries(CLASSIFICATIONS.map((classification) => [classification, 0])) as Record<TransitionClassification, number>;
  for (const transition of transitions) counts[transition.classification] += 1;

  const baselineEffective = effective(baseline.trials);
  const candidateEffective = effective(candidate.trials);
  const baselineDimensions = averageDimensions(baselineEffective.map((trial) => trial.dimensions));
  const candidateDimensions = averageDimensions(candidateEffective.map((trial) => trial.dimensions));
  const dimensionDeltas: Partial<Record<EvalDimension, number>> = {};
  const dimensions = new Set<EvalDimension>([
    ...Object.keys(baselineDimensions) as EvalDimension[],
    ...Object.keys(candidateDimensions) as EvalDimension[],
  ]);
  for (const dimension of dimensions) {
    const before = baselineDimensions[dimension] ?? 0;
    const after = candidateDimensions[dimension] ?? 0;
    if (before !== after) dimensionDeltas[dimension] = after - before;
  }

  const baselineBuckets = failureBuckets(baseline.trials);
  const candidateBuckets = failureBuckets(candidate.trials);
  const failureBucketDeltas: Partial<Record<FailureCategory, number>> = {};
  const bucketKeys = new Set<FailureCategory>([
    ...Object.keys(baselineBuckets) as FailureCategory[],
    ...Object.keys(candidateBuckets) as FailureCategory[],
  ]);
  for (const bucket of bucketKeys) {
    const before = baselineBuckets[bucket] ?? 0;
    const after = candidateBuckets[bucket] ?? 0;
    if (before !== after) failureBucketDeltas[bucket] = after - before;
  }

  const provenance = provenanceDiff(
    baseline.record,
    candidate.record,
    maxAttempts(baseline.trials),
    maxAttempts(candidate.trials),
  );
  const missingPairs = transitions
    .filter((transition) => transition.classification === "added" || transition.classification === "removed")
    .map((transition) => transition.taskId)
    .sort();
  const baselineCostLatency = costLatencySide(baseline.trials);
  const candidateCostLatency = costLatencySide(candidate.trials);
  return {
    baselineRunId: baseline.record.runId,
    candidateRunId: candidate.record.runId,
    generatedAt: options.now ?? new Date().toISOString(),
    controlled: controlledAssessment(baseline.record, candidate.record, provenance, missingPairs, options),
    missingPairs,
    changedDimensions: Object.keys(dimensionDeltas).sort() as EvalDimension[],
    costLatency: {
      baseline: baselineCostLatency,
      candidate: candidateCostLatency,
      costDeltaUsd: candidateCostLatency.costUsd - baselineCostLatency.costUsd,
      latencyDeltaP50Ms: candidateCostLatency.latencyP50Ms - baselineCostLatency.latencyP50Ms,
    }, 
    comparabilityWarnings: comparabilityWarnings(
      baseline.record,
      candidate.record,
      transitions,
      baseline.trials,
      candidate.trials,
    ),
    provenanceDiff: provenance,
    transitions,
    counts,
    dimensionDeltas,
    failureBucketDeltas,
    infraErrorCount: candidate.trials.filter(isInfra).length,
  };
}

export interface PersistedRegressions {
  report: RegressionReport;
  records: RegressionRecord[];
}

/** Persist only negative transitions; positive and neutral outcomes stay in the report. */
export async function persistRegressions(
  store: EvalStore,
  report: RegressionReport,
  options: AnalyzeRegressionOptions = {},
): Promise<PersistedRegressions> {
  await store.init();
  const now = options.now ?? report.generatedAt;
  for (const transition of report.transitions) {
    const classification = transition.classification === "security_regression"
      ? "security"
      : transition.classification === "regressed" || transition.classification === "borderline"
        ? transition.classification
        : undefined;
    if (!classification) continue;
    await store.saveRegression({
      id: randomUUID(),
      baselineRunId: report.baselineRunId,
      candidateRunId: report.candidateRunId,
      taskId: transition.taskId,
      dimension: "overall",
      classification,
      baselinePassed: transition.baselinePassed,
      baselineAttempts: transition.baselineAttempts,
      candidatePassed: transition.candidatePassed,
      candidateAttempts: transition.candidateAttempts,
      deltaPp: transition.deltaPp,
      ...(transition.pValue !== undefined ? { pValue: transition.pValue } : {}),
      status: "open",
      createdAt: now,
      updatedAt: now,
    });
  }
  const records = await store.listRegressions({
    baselineRunId: report.baselineRunId,
    candidateRunId: report.candidateRunId,
  });
  return { report, records };
}

export async function analyzeTaskHygiene(store: EvalStore, options: HygieneOptions = {}): Promise<TaskHygieneReport> {
  return store.hygiene({
    ...(options.profileId ? { profileId: options.profileId } : {}),
    ...(options.suiteId ? { suiteId: options.suiteId } : {}),
  });
}

export function tasksToConfirm(report: RegressionReport): string[] {
  return report.transitions
    .filter((transition) => ["regressed", "borderline", "security_regression"].includes(transition.classification))
    .map((transition) => transition.taskId);
}
