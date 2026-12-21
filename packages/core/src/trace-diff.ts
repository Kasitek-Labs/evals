import type {
  AtifArgumentChange,
  AtifObservationResult,
  AtifStep,
  AtifTraceDiff,
  AtifTrajectory,
  JsonObject,
  JsonValue,
  TrialResult,
} from "@kasitek/evals-contracts";
import { trajectoryViewForTrial } from "./trajectory-view.js";

export interface TraceMetrics {
  latencyMs?: number;
  costUsd?: number;
  totalTokens?: number;
}

export interface DiffAtifOptions {
  taskId: string;
  trial: number;
  baselineRunId: string;
  candidateRunId: string;
  baselineMetrics?: TraceMetrics;
  candidateMetrics?: TraceMetrics;
  baselinePassed?: boolean;
  candidatePassed?: boolean;
}

interface ObservationNote {
  status?: string;
  text: string;
}

interface CallInfo {
  id: string;
  name: string;
  arguments: JsonObject;
  step: number;
  observation?: ObservationNote;
}

interface ObservationChangeInternal {
  toolCallId: string;
  before?: string;
  after?: string;
  regressed: boolean;
}

function stable(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(",")}]`;
  return `{${Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key]!)}`)
    .join(",")}}`;
}

function contentText(value: string | JsonValue): string {
  return typeof value === "string" ? value : stable(value);
}

function observationMap(trajectory: AtifTrajectory): Map<string, ObservationNote> {
  const map = new Map<string, ObservationNote>();
  for (const step of trajectory.steps) {
    for (const result of step.observation?.results ?? []) {
      if (!result.source_call_id) continue;
      const status = typeof result.extra?.status === "string" ? result.extra.status : undefined;
      map.set(result.source_call_id, {
        ...(status ? { status } : {}),
        text: contentText(result.content),
      });
    }
  }
  return map;
}

function callsFor(trajectory: AtifTrajectory): CallInfo[] {
  const observations = observationMap(trajectory);
  const calls: CallInfo[] = [];
  for (const step of trajectory.steps) {
    // Calls recorded in one step are treated as independent/parallel work:
    // completion order within the step must not create a false regression.
    const stepCalls: CallInfo[] = (step.tool_calls ?? []).map((call) => ({
      id: call.tool_call_id,
      name: call.function_name,
      arguments: call.arguments,
      step: step.step_id,
      ...(observations.has(call.tool_call_id) ? { observation: observations.get(call.tool_call_id) } : {}),
    }));
    stepCalls.sort((left, right) => {
      const byName = left.name.localeCompare(right.name);
      if (byName !== 0) return byName;
      const byArgs = stable(left.arguments as unknown as JsonValue).localeCompare(stable(right.arguments as unknown as JsonValue));
      if (byArgs !== 0) return byArgs;
      return left.id.localeCompare(right.id);
    });
    calls.push(...stepCalls);
  }
  return calls;
}

function toolErrorCount(result: AtifObservationResult): number {
  return result.extra?.status === "error" || result.extra?.status === "denied" ? 1 : 0;
}

function trajectoryToolErrors(trajectory: AtifTrajectory): number {
  return trajectory.steps.reduce(
    (sum, step) => sum + (step.observation?.results ?? []).reduce((count, result) => count + toolErrorCount(result), 0),
    0,
  );
}

function trajectoryTokens(trajectory: AtifTrajectory): number {
  const final = trajectory.final_metrics;
  if (final && (final.total_prompt_tokens !== undefined || final.total_completion_tokens !== undefined)) {
    return (final.total_prompt_tokens ?? 0) + (final.total_completion_tokens ?? 0);
  }
  return trajectory.steps.reduce(
    (sum, step) => sum + (step.metrics?.prompt_tokens ?? 0) + (step.metrics?.completion_tokens ?? 0),
    0,
  );
}

function trajectoryCost(trajectory: AtifTrajectory): number {
  if (trajectory.final_metrics?.total_cost_usd !== undefined) return trajectory.final_metrics.total_cost_usd;
  return trajectory.steps.reduce((sum, step) => sum + (step.metrics?.cost_usd ?? 0), 0);
}

function callCount(trajectory: AtifTrajectory): number {
  return trajectory.steps.reduce((sum, step) => sum + (step.tool_calls?.length ?? 0), 0);
}

function observationLabel(note: ObservationNote | undefined): string | undefined {
  if (!note) return undefined;
  return `${note.status ?? "ok"}: ${note.text}`;
}

function lcsPairs(baseline: readonly string[], candidate: readonly string[]): Array<[number, number]> {
  const rows = baseline.length + 1;
  const cols = candidate.length + 1;
  const table = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = baseline.length - 1; i >= 0; i -= 1) {
    for (let j = candidate.length - 1; j >= 0; j -= 1) {
      table[i]![j] = baseline[i] === candidate[j]
        ? table[i + 1]![j + 1]! + 1
        : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < baseline.length && j < candidate.length) {
    if (baseline[i] === candidate[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function argumentChangesFor(
  baselineCalls: readonly CallInfo[],
  candidateCalls: readonly CallInfo[],
  pairs: ReadonlyArray<readonly [number, number]>,
): AtifArgumentChange[] {
  const changes: AtifArgumentChange[] = [];
  const compared = new Set<string>();
  const compare = (before: CallInfo, after: CallInfo) => {
    const key = `${before.id}\u0000${after.id}`;
    if (compared.has(key)) return;
    compared.add(key);
    if (stable(before.arguments as unknown as JsonValue) === stable(after.arguments as unknown as JsonValue)) return;
    changes.push({
      toolCallId: after.id,
      toolName: after.name,
      before: before.arguments,
      after: after.arguments,
    });
  };
  for (const [beforeIndex, afterIndex] of pairs) {
    const before = baselineCalls[beforeIndex];
    const after = candidateCalls[afterIndex];
    if (before && after && before.name === after.name) compare(before, after);
  }
  const baselineById = new Map(baselineCalls.map((call) => [call.id, call]));
  for (const call of candidateCalls) {
    const before = baselineById.get(call.id);
    if (before) compare(before, call);
  }
  return changes;
}

function observationChangesFor(
  baselineCalls: readonly CallInfo[],
  candidateCalls: readonly CallInfo[],
  pairs: ReadonlyArray<readonly [number, number]>,
): ObservationChangeInternal[] {
  const changes: ObservationChangeInternal[] = [];
  const compared = new Set<string>();
  const compare = (before: CallInfo, after: CallInfo) => {
    const key = `${before.id}\u0000${after.id}`;
    if (compared.has(key)) return;
    compared.add(key);
    const beforeText = observationLabel(before.observation);
    const afterText = observationLabel(after.observation);
    if (beforeText === afterText) return;
    const beforeStatus = before.observation?.status ?? "ok";
    const afterStatus = after.observation?.status ?? "ok";
    changes.push({
      toolCallId: after.id,
      before: beforeText,
      after: afterText,
      regressed: beforeStatus !== "error" && beforeStatus !== "denied" && (afterStatus === "error" || afterStatus === "denied"),
    });
  };
  for (const [beforeIndex, afterIndex] of pairs) {
    const before = baselineCalls[beforeIndex];
    const after = candidateCalls[afterIndex];
    if (before && after && before.name === after.name) compare(before, after);
  }
  const baselineById = new Map(baselineCalls.map((call) => [call.id, call]));
  for (const call of candidateCalls) {
    const before = baselineById.get(call.id);
    if (before) compare(before, call);
  }
  return changes;
}

function stepSignature(step: AtifStep): string {
  return JSON.stringify({
    source: step.source,
    message: step.message ?? "",
    reasoning: step.reasoning_content ?? "",
    calls: (step.tool_calls ?? [])
      .map((call) => [call.function_name, stable(call.arguments as unknown as JsonValue)])
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    observations: (step.observation?.results ?? [])
      .map((result) => [
        result.source_call_id ?? "",
        result.extra?.status ?? "ok",
        contentText(result.content),
      ])
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  });
}

function divergenceFor(baseline: AtifTrajectory, candidate: AtifTrajectory): { step: number; reason: string } | undefined {
  const max = Math.max(baseline.steps.length, candidate.steps.length);
  for (let index = 0; index < max; index += 1) {
    const before = baseline.steps[index];
    const after = candidate.steps[index];
    if (!before) return { step: index, reason: "candidate has additional steps" };
    if (!after) return { step: index, reason: "baseline has additional steps" };
    if (stepSignature(before) === stepSignature(after)) continue;
    if (before.source !== after.source) return { step: index, reason: "step source changed" };
    const beforeCalls = before.tool_calls ?? [];
    const afterCalls = after.tool_calls ?? [];
    const beforeNames = beforeCalls.map((call) => call.function_name).join(",");
    const afterNames = afterCalls.map((call) => call.function_name).join(",");
    if (beforeNames !== afterNames) return { step: index, reason: "tool call sequence changed" };
    const beforeArgs = beforeCalls.map((call) => stable(call.arguments as unknown as JsonValue)).join("|");
    const afterArgs = afterCalls.map((call) => stable(call.arguments as unknown as JsonValue)).join("|");
    if (beforeArgs !== afterArgs) return { step: index, reason: "tool call arguments changed" };
    const beforeObs = JSON.stringify(before.observation ?? { results: [] });
    const afterObs = JSON.stringify(after.observation ?? { results: [] });
    if (beforeObs !== afterObs) return { step: index, reason: "observation changed" };
    if ((before.message ?? "") !== (after.message ?? "")) return { step: index, reason: "message changed" };
    return { step: index, reason: "step changed" };
  }
  return undefined;
}

/**
 * Compare two ATIF-v1.8 trajectories. A different path that still passes and
 * introduces no failed observations is a benign alternate path, not a
 * behavioral regression.
 */
export function diffAtifTrajectories(
  baseline: AtifTrajectory,
  candidate: AtifTrajectory,
  options: DiffAtifOptions,
): AtifTraceDiff {
  const baselineCalls = callsFor(baseline);
  const candidateCalls = callsFor(candidate);
  const baselineNames = baselineCalls.map((call) => call.name);
  const candidateNames = candidateCalls.map((call) => call.name);
  const pairs = lcsPairs(baselineNames, candidateNames);
  const matchedBaseline = new Set(pairs.map(([index]) => index));
  const matchedCandidate = new Set(pairs.map(([, index]) => index));
  const toolSequenceRemoved = baselineNames.filter((_, index) => !matchedBaseline.has(index));
  const toolSequenceAdded = candidateNames.filter((_, index) => !matchedCandidate.has(index));

  const argumentChanges = argumentChangesFor(baselineCalls, candidateCalls, pairs);
  const observationChanges = observationChangesFor(baselineCalls, candidateCalls, pairs);
  const firstDivergence = divergenceFor(baseline, candidate);

  const tokenDelta = (options.candidateMetrics?.totalTokens ?? trajectoryTokens(candidate))
    - (options.baselineMetrics?.totalTokens ?? trajectoryTokens(baseline));
  const latencyDeltaMs = (options.candidateMetrics?.latencyMs ?? 0) - (options.baselineMetrics?.latencyMs ?? 0);
  const costDeltaUsd = (options.candidateMetrics?.costUsd ?? trajectoryCost(candidate))
    - (options.baselineMetrics?.costUsd ?? trajectoryCost(baseline));
  const toolErrorDelta = trajectoryToolErrors(candidate) - trajectoryToolErrors(baseline);

  const identical = !firstDivergence
    && toolSequenceAdded.length === 0
    && toolSequenceRemoved.length === 0
    && argumentChanges.length === 0
    && observationChanges.length === 0
    && tokenDelta === 0
    && latencyDeltaMs === 0
    && costDeltaUsd === 0;

  const failedAfterPass = options.baselinePassed === true && options.candidatePassed === false;
  const behavioral = failedAfterPass || observationChanges.some((change) => change.regressed);
  const classification = behavioral ? "behavioral_regression" : identical ? "identical" : "benign_alternate_path";

  return {
    taskId: options.taskId,
    trial: options.trial,
    baselineRunId: options.baselineRunId,
    candidateRunId: options.candidateRunId,
    classification,
    stepDelta: candidate.steps.length - baseline.steps.length,
    toolCallDelta: callCount(candidate) - callCount(baseline),
    toolErrorDelta,
    tokenDelta,
    latencyDeltaMs,
    costDeltaUsd,
    baselineToolSequence: baselineNames,
    candidateToolSequence: candidateNames,
    toolSequenceAdded,
    toolSequenceRemoved,
    ...(firstDivergence ? { firstDivergence } : {}),
    argumentChanges,
    observationChanges: observationChanges.map(({ regressed: _regressed, ...change }) => change),
  };
}


/**
 * Diff two trial results through the common ATIF v1.8/v2 view. Uses validated
 * v2 evidence when present, otherwise the immutable legacy trajectory or a
 * derived view. Cross-format and conversion-loss warnings are surfaced on the
 * returned diff; source artifacts are never modified.
 */
export function diffTrialExecutions(
  baselineTrial: TrialResult,
  candidateTrial: TrialResult,
): {
  diff: AtifTraceDiff;
  baselineView: ReturnType<typeof trajectoryViewForTrial>;
  candidateView: ReturnType<typeof trajectoryViewForTrial>;
} {
  const baselineView = trajectoryViewForTrial({
    execution: baselineTrial.execution,
    targetId: baselineTrial.targetId,
    runId: baselineTrial.runId,
    taskId: baselineTrial.taskId,
    trial: baselineTrial.trial,
  });
  const candidateView = trajectoryViewForTrial({
    execution: candidateTrial.execution,
    targetId: candidateTrial.targetId,
    runId: candidateTrial.runId,
    taskId: candidateTrial.taskId,
    trial: candidateTrial.trial,
  });
  const baseDiff = diffAtifTrajectories(baselineView.trajectory, candidateView.trajectory, {
    taskId: baselineTrial.taskId,
    trial: baselineTrial.trial,
    baselineRunId: baselineTrial.runId,
    candidateRunId: candidateTrial.runId,
    baselineMetrics: baselineTrial.execution.metrics,
    candidateMetrics: candidateTrial.execution.metrics,
    baselinePassed: baselineTrial.passed,
    candidatePassed: candidateTrial.passed,
  });
  const warnings: string[] = [];
  if (baselineTrial.taskId !== candidateTrial.taskId || baselineTrial.trial !== candidateTrial.trial) {
    warnings.push(
      `incompatible trials compared: baseline ${baselineTrial.taskId}#${baselineTrial.trial} vs candidate ${candidateTrial.taskId}#${candidateTrial.trial}`,
    );
  }
  if (baselineView.sourceFormat !== candidateView.sourceFormat) {
    warnings.push(
      `cross-format comparison: baseline ${baselineView.sourceFormat} (${baselineView.sourceKind}) vs candidate ${candidateView.sourceFormat} (${candidateView.sourceKind}); compared on common evidence subset`,
    );
  }
  for (const loss of baselineView.losses) warnings.push(`baseline conversion: ${loss}`);
  for (const loss of candidateView.losses) warnings.push(`candidate conversion: ${loss}`);
  for (const warning of baselineView.warnings) warnings.push(`baseline: ${warning}`);
  for (const warning of candidateView.warnings) warnings.push(`candidate: ${warning}`);
  return {
    diff: {
      ...baseDiff,
      baselineSourceFormat: baselineView.sourceFormat,
      candidateSourceFormat: candidateView.sourceFormat,
      baselineSourceKind: baselineView.sourceKind,
      candidateSourceKind: candidateView.sourceKind,
      warnings: [...new Set(warnings)],
    },
    baselineView,
    candidateView,
  };
}
