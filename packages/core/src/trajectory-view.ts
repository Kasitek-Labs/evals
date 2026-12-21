import {
  ATIF_SCHEMA_VERSION,
  isAtifTrajectory,
  normalizeToAtifTrajectory,
  parseAtifV2Ndjson,
  projectAtifV2Trajectory,
  serializeObservationContent,
  type AtifFinalMetrics,
  type AtifStep,
  type AtifStepMetrics,
  type AtifTrajectory,
  type AtifV2Evidence,
  type JsonObject,
  type TrialExecution,
} from "@kasitek/evals-contracts";

export const TRAJECTORY_VIEW_CONVERTER_VERSION = "1.0.0" as const;

export interface TrajectoryTotalWork {
  modelCalls?: number;
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  costSource?: string;
  durationMs?: number;
}

export interface TrajectoryView {
  trajectory: AtifTrajectory;
  sourceFormat: string;
  sourceKind: "native" | "converted" | "legacy" | "derived" | "unavailable";
  converterVersion?: string;
  warnings: string[];
  losses: string[];
  trajectoryId?: string;
  childTrajectoryIds: string[];
  totalWork?: TrajectoryTotalWork;
}

export interface TrajectoryViewContext {
  targetId?: string;
  runId?: string;
  taskId?: string;
  trial?: number;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function mapStepMetrics(metrics: Record<string, unknown> | undefined): AtifStepMetrics | undefined {
  if (!metrics) return undefined;
  const extra: JsonObject = {};
  if (metrics.cache_write_tokens !== undefined) extra.cache_write_tokens = metrics.cache_write_tokens as number;
  if (metrics.reasoning_tokens !== undefined) extra.reasoning_tokens = metrics.reasoning_tokens as number;
  if (metrics.duration_ms !== undefined) extra.duration_ms = metrics.duration_ms as number;
  if (metrics.time_to_first_token_ms !== undefined) {
    extra.time_to_first_token_ms = metrics.time_to_first_token_ms as number;
  }
  if (metrics.retry_count !== undefined) extra.retry_count = metrics.retry_count as number;
  if (metrics.cost_source !== undefined) extra.cost_source = String(metrics.cost_source);
  if (metrics.response_id !== undefined) extra.response_id = String(metrics.response_id);
  const payload: AtifStepMetrics = {
    ...(num(metrics.input_tokens) !== undefined ? { prompt_tokens: num(metrics.input_tokens)! } : {}),
    ...(num(metrics.output_tokens) !== undefined ? { completion_tokens: num(metrics.output_tokens)! } : {}),
    ...(num(metrics.cache_read_tokens) !== undefined ? { cached_tokens: num(metrics.cache_read_tokens)! } : {}),
    ...(num(metrics.cost_usd) !== undefined ? { cost_usd: num(metrics.cost_usd)! } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
  return Object.keys(payload).length > 0 ? payload : undefined;
}

function mapFinalMetrics(metrics: Record<string, unknown> | undefined): AtifFinalMetrics | undefined {
  if (!metrics) return undefined;
  const extra: JsonObject = {};
  if (metrics.total_cache_write_tokens !== undefined) {
    extra.cache_write_tokens = metrics.total_cache_write_tokens as number;
  }
  if (metrics.total_reasoning_tokens !== undefined) {
    extra.reasoning_tokens = metrics.total_reasoning_tokens as number;
  }
  if (metrics.total_llm_calls !== undefined) extra.model_calls = metrics.total_llm_calls as number;
  if (metrics.total_duration_ms !== undefined) extra.latency_ms = metrics.total_duration_ms as number;
  if (metrics.cost_source !== undefined) extra.cost_source = String(metrics.cost_source);
  const payload: AtifFinalMetrics = {
    ...(num(metrics.total_input_tokens) !== undefined
      ? { total_prompt_tokens: num(metrics.total_input_tokens)! }
      : {}),
    ...(num(metrics.total_output_tokens) !== undefined
      ? { total_completion_tokens: num(metrics.total_output_tokens)! }
      : {}),
    ...(num(metrics.total_cache_read_tokens) !== undefined
      ? { total_cached_tokens: num(metrics.total_cache_read_tokens)! }
      : {}),
    ...(num(metrics.total_cost_usd) !== undefined ? { total_cost_usd: num(metrics.total_cost_usd)! } : {}),
    ...(num(metrics.total_steps) !== undefined ? { total_steps: num(metrics.total_steps)! } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
  return Object.keys(payload).length > 0 ? payload : undefined;
}

function totalWorkFromEvidence(evidence: AtifV2Evidence): TrajectoryTotalWork | undefined {
  const metricsList = evidence.runs
    .map((run) => run.metrics)
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  if (metricsList.length === 0) return undefined;
  const sum = (pick: (entry: NonNullable<AtifV2Evidence["runs"][number]["metrics"]>) => number | undefined) => {
    let total = 0;
    let seen = false;
    for (const entry of metricsList) {
      const value = pick(entry);
      if (value !== undefined) {
        total += value;
        seen = true;
      }
    }
    return seen ? total : undefined;
  };
  const costSource = metricsList.every((entry) => entry.costSource === metricsList[0]!.costSource)
    ? metricsList[0]!.costSource
    : undefined;
  const payload: TrajectoryTotalWork = {
    ...(sum((entry) => entry.modelCalls) !== undefined ? { modelCalls: sum((entry) => entry.modelCalls) } : {}),
    ...(sum((entry) => entry.toolCalls) !== undefined ? { toolCalls: sum((entry) => entry.toolCalls) } : {}),
    ...(sum((entry) => entry.inputTokens) !== undefined ? { inputTokens: sum((entry) => entry.inputTokens) } : {}),
    ...(sum((entry) => entry.outputTokens) !== undefined ? { outputTokens: sum((entry) => entry.outputTokens) } : {}),
    ...(sum((entry) => entry.cacheReadTokens) !== undefined
      ? { cacheReadTokens: sum((entry) => entry.cacheReadTokens) }
      : {}),
    ...(sum((entry) => entry.cacheWriteTokens) !== undefined
      ? { cacheWriteTokens: sum((entry) => entry.cacheWriteTokens) }
      : {}),
    ...(sum((entry) => entry.reasoningTokens) !== undefined
      ? { reasoningTokens: sum((entry) => entry.reasoningTokens) }
      : {}),
    ...(sum((entry) => entry.costUsd) !== undefined ? { costUsd: sum((entry) => entry.costUsd) } : {}),
    ...(costSource ? { costSource } : {}),
    ...(sum((entry) => entry.durationMs) !== undefined ? { durationMs: sum((entry) => entry.durationMs) } : {}),
  };
  return Object.keys(payload).length > 0 ? payload : undefined;
}

/**
 * Derive a legacy-compatible ATIF trajectory common view from validated ATIF
 * v2 consolidated documents. Returns undefined when no valid trajectories
 * document is present so callers can fall back to the immutable v1.8 artifact.
 */
export function trajectoryViewFromV2Evidence(
  evidence: AtifV2Evidence,
  context: TrajectoryViewContext = {},
): TrajectoryView | undefined {
  const warnings: string[] = [...evidence.warnings];
  const losses: string[] = [...(evidence.losses ?? [])];
  for (const run of evidence.runs) {
    for (const document of run.documents) {
      if (document.format !== "trajectories") continue;
      const parsed = parseAtifV2Ndjson(document.ndjson);
      if (parsed.issues.length > 0) {
        warnings.push(
          `ATIF v2 trajectories document rejected for common view: ${parsed.issues
            .slice(0, 3)
            .map((issue) => `line ${issue.line}: ${issue.message}`)
            .join("; ")}`,
        );
        continue;
      }
      const projected = projectAtifV2Trajectory(parsed.records);
      if (projected.length === 0) {
        warnings.push("ATIF v2 trajectories document contained no projections");
        continue;
      }
      const rootIds = new Map(
        projected
          .filter((entry) => entry.parentTrajectoryId)
          .map((entry) => [entry.trajectoryId ?? "", entry.parentTrajectoryId]),
      );
      const rootCandidate =
        projected.find((entry) => entry.trajectoryId === run.runId) ??
        projected.find((entry) => entry.trajectoryId && !rootIds.has(entry.trajectoryId) && !entry.parentTrajectoryId) ??
        projected.find((entry) => !entry.parentTrajectoryId) ??
        projected.find((entry) => entry.status === "completed") ??
        projected[0]!;
      const steps: AtifStep[] = [];
      let stepIndex = 0;
      for (const step of rootCandidate.steps) {
        stepIndex += 1;
        const toolActions = step.actions.filter(
          (action) => !action.type || action.type === "tool",
        );
        const toolCalls = toolActions.map((action) => ({
          tool_call_id: action.actionId,
          function_name: action.name,
          arguments: action.arguments,
          ...(action.type ? { extra: { action_type: action.type } } : {}),
        }));
        const observationResults = toolActions
          .filter(
            (action) =>
              action.output !== undefined || action.status === "error" || action.denied === true,
          )
          .map((action) => ({
            source_call_id: action.actionId,
            content:
              action.output !== undefined ? serializeObservationContent(action.output) : "",
            extra: {
              status: action.denied ? "denied" : action.status,
              ...(action.eventIds ? { event_ids: action.eventIds } : {}),
              ...(action.startTime ? { start_time: action.startTime } : {}),
              ...(action.endTime ? { end_time: action.endTime } : {}),
            },
          }));
        const actionEventRefs: JsonObject = {};
        for (const action of toolActions) {
          if (action.eventIds) actionEventRefs[action.actionId] = action.eventIds;
        }
        steps.push({
          step_id: steps.length + 1,
          source: step.source,
          ...(step.timestamp ? { timestamp: step.timestamp } : {}),
          ...(step.text ? { message: step.text } : {}),
          ...(step.reasoning ? { reasoning_content: step.reasoning } : {}),
          ...(step.modelName ? { model_name: step.modelName } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(observationResults.length > 0
            ? { observation: { results: observationResults } }
            : {}),
          ...(mapStepMetrics(step.metrics) ? { metrics: mapStepMetrics(step.metrics) } : {}),
          extra: {
            ...(step.eventIds ? { event_ids: step.eventIds } : {}),
            ...(Object.keys(actionEventRefs).length > 0 ? { action_event_ids: actionEventRefs } : {}),
            ...(step.extensions ? { extensions: step.extensions as JsonObject } : {}),
          },
        });
      }
      if (steps.length === 0) {
        steps.push({
          step_id: 1,
          source: "agent",
          message: "",
          extra: { empty_trajectory: true },
        });
      }
      const childTrajectoryIds = projected
        .filter((entry) => entry.parentTrajectoryId)
        .map((entry) => entry.trajectoryId)
        .filter((id): id is string => Boolean(id));
      const mappedFinal = mapFinalMetrics(rootCandidate.finalMetrics);
      const conversionLosses = [
        "ATIF v2 documents projected onto the ATIF v1.8 common evidence view; v2-only metadata remains in the source artifact",
      ];
      const trajectory: AtifTrajectory = {
        schema_version: ATIF_SCHEMA_VERSION,
        ...(rootCandidate.sessionId ? { session_id: rootCandidate.sessionId } : {}),
        ...(rootCandidate.trajectoryId ? { trajectory_id: rootCandidate.trajectoryId } : {}),
        agent: {
          name: rootCandidate.agentName ?? context.targetId ?? "agent",
          ...(rootCandidate.agentVersion ? { version: rootCandidate.agentVersion } : {}),
          ...(rootCandidate.modelName ? { model_name: rootCandidate.modelName } : {}),
          ...(rootCandidate.modelProvider
            ? { extra: { model_provider: rootCandidate.modelProvider } }
            : {}),
        },
        steps,
        ...(mappedFinal ? { final_metrics: mappedFinal } : {}),
        extra: {
          derived_from: "ATIF-v2.0",
          source_kind: evidence.source,
          converter_version: TRAJECTORY_VIEW_CONVERTER_VERSION,
          ...(evidence.producer ? { producer: evidence.producer } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(losses.length > 0 ? { losses } : {}),
        },
      };
      return {
        trajectory,
        sourceFormat: "ATIF-v2.0",
        sourceKind: evidence.source,
        converterVersion: TRAJECTORY_VIEW_CONVERTER_VERSION,
        warnings: [...new Set(warnings)],
        losses: [...new Set([...losses, ...conversionLosses])],
        ...(rootCandidate.trajectoryId ? { trajectoryId: rootCandidate.trajectoryId } : {}),
        childTrajectoryIds,
        ...(totalWorkFromEvidence(evidence) ? { totalWork: totalWorkFromEvidence(evidence) } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Common trajectory view for trials regardless of whether they stored ATIF
 * v2 evidence, a legacy ATIF v1.8 trajectory, or only normalized execution
 * fields. The immutable source artifacts are never modified.
 */
export function trajectoryViewForExecution(
  execution: TrialExecution,
  context: TrajectoryViewContext = {},
): TrajectoryView {
  const evidence = execution.atifV2;
  if (evidence) {
    const view = trajectoryViewFromV2Evidence(evidence, context);
    if (view) return view;
  }
  if (isAtifTrajectory(execution.trajectory)) {
    const sourceFormat =
      typeof execution.trajectory.schema_version === "string"
        ? execution.trajectory.schema_version
        : "ATIF-v1.8";
    const warnings = [...(evidence?.warnings ?? [])];
    const losses = [...(evidence?.losses ?? [])];
    if (evidence && evidence.runs.some((run) => run.documents.some((document) => document.format === "trajectories"))) {
      warnings.push("ATIF v2 trajectories evidence could not be converted; using immutable legacy ATIF trajectory");
      losses.push("ATIF v2 derived view unavailable; comparison used legacy ATIF artifact");
    }
    return {
      trajectory: execution.trajectory,
      sourceFormat,
      sourceKind: "legacy",
      warnings: [...new Set(warnings)],
      losses: [...new Set(losses)],
      ...(execution.trajectory.trajectory_id
        ? { trajectoryId: execution.trajectory.trajectory_id }
        : {}),
      childTrajectoryIds: (execution.trajectory.subagent_trajectories ?? [])
        .map((entry) => entry.trajectory_id)
        .filter((id): id is string => Boolean(id)),
    };
  }
  const trajectory = normalizeToAtifTrajectory(undefined, {
    agent: { name: context.targetId ?? "agent" },
    transcript: execution.transcript,
    toolCalls: execution.toolCalls,
    approvals: execution.approvals,
    metrics: execution.metrics,
    ...(context.runId && context.taskId && context.trial !== undefined
      ? { trajectoryId: `${context.runId}:${context.taskId}:${context.trial}` }
      : {}),
  });
  return {
    trajectory,
    sourceFormat: "derived",
    sourceKind: "derived",
    converterVersion: TRAJECTORY_VIEW_CONVERTER_VERSION,
    warnings: [...(evidence?.warnings ?? [])],
    losses: [
      ...(evidence?.losses ?? []),
      "no immutable ATIF trajectory artifact was present; common view was derived from normalized execution fields",
    ],
    ...(trajectory.trajectory_id ? { trajectoryId: trajectory.trajectory_id } : {}),
    childTrajectoryIds: [],
  };
}

/** Convenience wrapper for CLI/API callers that hold trial results. */
export function trajectoryViewForTrial(
  input: {
    execution: TrialExecution;
    targetId?: string;
    runId?: string;
    taskId?: string;
    trial?: number;
  },
): TrajectoryView {
  return trajectoryViewForExecution(input.execution, {
    ...(input.targetId ? { targetId: input.targetId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.trial !== undefined ? { trial: input.trial } : {}),
  });
}
