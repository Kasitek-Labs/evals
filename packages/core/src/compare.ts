import type {
  Comparison,
  ComparisonTask,
  ControlledComparison,
  EvalDimension,
  ExperimentalVariable,
  RunSummary,
} from "@kasitek/evals-contracts";

export type { Comparison, ComparisonTask } from "@kasitek/evals-contracts";

export interface CompareSummariesOptions {
  variable?: ExperimentalVariable;
  sourceCaptureId?: string;
  incidentRef?: string;
}

function controlledComparison(
  summaries: RunSummary[],
  missingPairs: string[],
  options: CompareSummariesOptions,
): ControlledComparison {
  const blockers: string[] = [];
  const first = summaries[0]!;
  const suiteIds = new Set(summaries.map((summary) => summary.suiteId));
  if (suiteIds.size > 1) blockers.push(`suite changed: ${[...suiteIds].join(" -> ")}`);
  const suiteHashes = new Set(summaries.map((s) => s.suiteHash).filter(Boolean));
  if (suiteHashes.size > 1) blockers.push("dataset/suite content drift (suiteHash) prevents a controlled comparison");
  const datasetDigests = new Set(summaries.map((s) => s.datasetDigest).filter(Boolean));
  if (datasetDigests.size > 1) blockers.push("dataset revision drift prevents a controlled comparison");
  const graderDigests = new Set(summaries.map((s) => s.graderDigest).filter(Boolean));
  if (graderDigests.size > 1) blockers.push("grader/judge drift prevents a controlled comparison");
  const targetIds = new Set(summaries.map((summary) => summary.targetId));
  if (targetIds.size > 1 && options.variable !== "target") {
    blockers.push("target changed without a declared target variable");
  }
  if (missingPairs.length > 0) {
    blockers.push(`unpaired cases: ${missingPairs.join(", ")}`);
  }
  const controlled = blockers.length === 0;
  const label = options.incidentRef
    ? "captured-incident-remediation"
    : options.variable && targetIds.size > 1
      ? `${options.variable}-change`
      : controlled
        ? "identical"
        : undefined;
  return {
    controlled,
    ...(options.variable ? { variable: options.variable } : {}),
    ...(label ? { label } : {}),
    blockers,
    ...(options.sourceCaptureId ? { sourceCaptureId: options.sourceCaptureId } : {}),
    ...(options.incidentRef ? { incidentRef: options.incidentRef } : {}),
  };
}

export function compareSummaries(
  summaries: RunSummary[],
  options: CompareSummariesOptions = {},
): Comparison {
  if (summaries.length < 2) throw new Error("Compare requires at least two run summaries");
  const taskIds = new Set<string>();
  for (const summary of summaries) for (const task of summary.tasks) taskIds.add(task.taskId);
  const tasks: ComparisonTask[] = [...taskIds].sort().map((taskId) => {
    const first = summaries.flatMap((summary) => summary.tasks).find((task) => task.taskId === taskId);
    return {
      taskId,
      title: first?.title ?? taskId,
      results: summaries.map((summary) => {
        const task = summary.tasks.find((candidate) => candidate.taskId === taskId);
        return {
          runId: summary.runId,
          passed: task?.passed ?? 0,
          attempts: task?.attempts ?? 0,
          passAtK: task?.passAtK ?? 0,
          passPowerK: task?.passPowerK ?? 0,
          hardGateViolations: task?.hardGateViolations ?? 0,
          ...(task ? {} : { missing: true }),
        };
      }),
    };
  });
  const missingPairs = [...taskIds]
    .filter((taskId) => summaries.some((summary) => !summary.tasks.some((task) => task.taskId === taskId)))
    .sort();
  const dimensionKeys = new Set<EvalDimension>();
  for (const summary of summaries) {
    for (const key of Object.keys(summary.dimensions ?? {})) dimensionKeys.add(key as EvalDimension);
  }
  const changedDimensions = [...dimensionKeys].filter((dimension) => {
    const values = summaries.map((summary) => summary.dimensions?.[dimension] ?? 0);
    return Math.max(...values) - Math.min(...values) > 1e-9;
  }).sort();
  return {
    runs: summaries.map((summary) => ({
      runId: summary.runId,
      targetId: summary.targetId,
      passAt1: summary.passAt1,
      passAtK: summary.passAtK,
      passPowerK: summary.passPowerK,
      meanScore: summary.meanScore,
      ...(summary.coverage ? { coverage: summary.coverage } : {}),
      ...(summary.costUsd !== undefined ? { costUsd: summary.costUsd } : {}),
      ...(summary.latencyP50Ms !== undefined ? { latencyP50Ms: summary.latencyP50Ms } : {}),
      ...(summary.totalTrials !== undefined ? { totalTrials: summary.totalTrials } : {}),
    })),
    tasks,
    missingPairs,
    changedDimensions,
    controlled: controlledComparison(summaries, missingPairs, options),
  };
}

