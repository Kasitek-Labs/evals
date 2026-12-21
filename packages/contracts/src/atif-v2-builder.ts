import {
  ATIF_V2_SCHEMA_VERSION,
  nativeAtifV2Metrics,
  validateAtifV2Ndjson,
  type AtifV2CoverageState,
  type AtifV2Evidence,
  type AtifV2Record,
} from "./atif-v2.js";
import type { JsonObject, JsonValue } from "./index.js";

export interface AtifV2BuildStepMetricInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  costSource?: string;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  retryCount?: number;
  responseId?: string;
}

export interface AtifV2BuildErrorInput {
  code?: string;
  message?: string;
  extensions?: Record<string, Record<string, unknown>>;
}

export interface AtifV2BuildActionInput {
  actionId: string;
  name: string;
  arguments: JsonObject;
  type?: string;
  output?: JsonValue;
  errored?: boolean;
  error?: AtifV2BuildErrorInput;
  startTime?: string;
  endTime?: string;
  executor?: string;
  canonical?: Record<string, unknown>;
  extensions?: Record<string, Record<string, unknown>>;
}

export interface AtifV2BuildStepInput {
  source: "system" | "user" | "agent";
  timestamp?: string;
  endTime?: string;
  text?: string;
  reasoning?: string;
  model?: { name?: string; provider?: string; version?: string };
  metrics?: AtifV2BuildStepMetricInput;
  actions?: readonly AtifV2BuildActionInput[];
  stopReason?: string;
  error?: AtifV2BuildErrorInput;
  extensions?: Record<string, Record<string, unknown>>;
  /** Actual provider model calls attributed to this step (defaults to 1 for agent steps with output). */
  modelCalls?: number;
  incomplete?: boolean;
}

export interface AtifV2BuildSessionInput {
  sessionId?: string;
  trajectoryId?: string;
  createdTime?: string;
  agent: {
    name: string;
    version?: string;
    model?: { name?: string; provider?: string; version?: string };
  };
  status?: string;
  startTime?: string;
  endTime?: string;
  steps: readonly AtifV2BuildStepInput[];
  finalMetrics?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    costUsd?: number;
    costSource?: string;
    durationMs?: number;
    modelCalls?: number;
  };
  extensions?: Record<string, Record<string, unknown>>;
  documentExtensions?: Record<string, Record<string, unknown>>;
}

export interface AtifV2BuiltDocuments {
  eventRecords: Record<string, unknown>[];
  trajectoryRecords: Record<string, unknown>[];
  eventsNdjson: string;
  trajectoriesNdjson: string;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

function validTimestamp(value: string | undefined, fallback: string): string {
  if (typeof value === "string" && ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value))) {
    return value;
  }
  return fallback;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as T;
}

function outputParts(value: JsonValue | undefined): Array<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value ? [{ type: "text", text: value }] : [];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return [{ type: "data", data: value }];
  }
  return [{ type: "text", text: JSON.stringify(value) }];
}

function errorPayload(error: AtifV2BuildErrorInput | undefined): Record<string, unknown> | undefined {
  if (!error) return undefined;
  return compact({
    ...(error.code ? { code: error.code } : {}),
    ...(error.message ? { message: error.message } : {}),
    ...(error.extensions ? { extensions: error.extensions } : {}),
  });
}

function stepMetricsPayload(metrics: AtifV2BuildStepMetricInput | undefined): Record<string, unknown> | undefined {
  if (!metrics) return undefined;
  return compact({
    ...(metrics.inputTokens !== undefined ? { input_tokens: metrics.inputTokens } : {}),
    ...(metrics.outputTokens !== undefined ? { output_tokens: metrics.outputTokens } : {}),
    ...(metrics.cacheReadTokens !== undefined ? { cache_read_tokens: metrics.cacheReadTokens } : {}),
    ...(metrics.cacheWriteTokens !== undefined ? { cache_write_tokens: metrics.cacheWriteTokens } : {}),
    ...(metrics.reasoningTokens !== undefined ? { reasoning_tokens: metrics.reasoningTokens } : {}),
    ...(metrics.costUsd !== undefined ? { cost_usd: metrics.costUsd } : {}),
    ...(metrics.costSource ? { cost_source: metrics.costSource } : {}),
    ...(metrics.durationMs !== undefined ? { duration_ms: metrics.durationMs } : {}),
    ...(metrics.timeToFirstTokenMs !== undefined
      ? { time_to_first_token_ms: metrics.timeToFirstTokenMs }
      : {}),
    ...(metrics.retryCount !== undefined ? { retry_count: metrics.retryCount } : {}),
    ...(metrics.responseId ? { response_id: metrics.responseId } : {}),
  });
}

function modelMetadata(model: { name?: string; provider?: string; version?: string } | undefined): Record<string, unknown> | undefined {
  if (!model) return undefined;
  const payload = compact({
    ...(model.name ? { name: model.name } : {}),
    ...(model.provider ? { provider: model.provider } : {}),
    ...(model.version ? { version: model.version } : {}),
  });
  return Object.keys(payload).length > 0 ? payload : undefined;
}

function stepModelCalls(step: AtifV2BuildStepInput): number {
  if (step.modelCalls !== undefined) return Math.max(0, Math.trunc(step.modelCalls));
  if (step.source !== "agent") return 0;
  if (step.metrics || step.text || step.reasoning || step.stopReason || (step.actions?.length ?? 0) > 0) {
    return 1;
  }
  return 0;
}

function aggregateFinalMetrics(
  input: AtifV2BuildSessionInput,
  timestamps: { start?: string; end?: string },
): Record<string, unknown> {
  const explicit = input.finalMetrics;
  const totals = {
    inputTokens: explicit?.inputTokens,
    outputTokens: explicit?.outputTokens,
    cacheReadTokens: explicit?.cacheReadTokens,
    cacheWriteTokens: explicit?.cacheWriteTokens,
    reasoningTokens: explicit?.reasoningTokens,
    costUsd: explicit?.costUsd,
    costSource: explicit?.costSource,
    durationMs: explicit?.durationMs,
    modelCalls: explicit?.modelCalls,
  };
  const add = (current: number | undefined, value: number | undefined): number | undefined =>
    value === undefined ? current : (current ?? 0) + value;
  let sawCost = totals.costUsd !== undefined;
  const costSources = new Set<string>();
  if (totals.costSource) costSources.add(totals.costSource);
  if (explicit === undefined) {
    for (const step of input.steps) {
      const metrics = step.metrics;
      if (!metrics) continue;
      totals.inputTokens = add(totals.inputTokens, metrics.inputTokens);
      totals.outputTokens = add(totals.outputTokens, metrics.outputTokens);
      totals.cacheReadTokens = add(totals.cacheReadTokens, metrics.cacheReadTokens);
      totals.cacheWriteTokens = add(totals.cacheWriteTokens, metrics.cacheWriteTokens);
      totals.reasoningTokens = add(totals.reasoningTokens, metrics.reasoningTokens);
      totals.modelCalls = add(totals.modelCalls, stepModelCalls(step));
      if (metrics.costUsd !== undefined) {
        totals.costUsd = add(totals.costUsd, metrics.costUsd);
        sawCost = true;
        if (metrics.costSource) costSources.add(metrics.costSource);
      }
      if (step.source === "agent" && (metrics.costUsd === undefined || !metrics.costSource)) {
        // Cost source is required to keep reported vs estimated distinct.
        if (metrics.costUsd === undefined) sawCost = false;
      }
    }
    if (totals.modelCalls === undefined) {
      totals.modelCalls = input.steps.reduce((sum, step) => sum + stepModelCalls(step), 0);
    }
  }
  let durationMs = totals.durationMs;
  if (durationMs === undefined && timestamps.start && timestamps.end) {
    durationMs = Math.max(0, Date.parse(timestamps.end) - Date.parse(timestamps.start));
  }
  const final: Record<string, unknown> = {
    total_steps: input.steps.length,
    total_llm_calls: totals.modelCalls ?? 0,
  };
  if (totals.inputTokens !== undefined) final.total_input_tokens = totals.inputTokens;
  if (totals.outputTokens !== undefined) final.total_output_tokens = totals.outputTokens;
  if (totals.cacheReadTokens !== undefined) final.total_cache_read_tokens = totals.cacheReadTokens;
  if (totals.cacheWriteTokens !== undefined) final.total_cache_write_tokens = totals.cacheWriteTokens;
  if (totals.reasoningTokens !== undefined) final.total_reasoning_tokens = totals.reasoningTokens;
  if (totals.costUsd !== undefined && sawCost) {
    final.total_cost_usd = totals.costUsd;
    if (costSources.size === 1) final.cost_source = [...costSources][0];
  }
  if (durationMs !== undefined) final.total_duration_ms = durationMs;
  return final;
}

function renderNdjson(records: readonly Record<string, unknown>[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + (records.length > 0 ? "\n" : "");
}

/**
 * Deterministically build both ATIF v2.0 stream documents (events + consolidated
 * trajectories) from a normalized runtime session. Both documents are produced
 * from the same input model and reference the same step/action identifiers.
 */
export function buildAtifV2Documents(input: AtifV2BuildSessionInput): AtifV2BuiltDocuments {
  const createdTime = validTimestamp(input.createdTime, new Date().toISOString());
  const trajectoryId = input.trajectoryId ?? input.sessionId ?? "trajectory-1";
  const startTime = input.startTime ? validTimestamp(input.startTime, createdTime) : undefined;
  const endTime = input.endTime ? validTimestamp(input.endTime, createdTime) : undefined;
  const eventRecords: Record<string, unknown>[] = [];
  const trajectoryRecords: Record<string, unknown>[] = [];
  const finalMetrics = aggregateFinalMetrics(input, {
    ...(startTime ? { start: startTime } : {}),
    ...(endTime ? { end: endTime } : {}),
  });

  const metaExtensions = input.documentExtensions;
  eventRecords.push({
    type: "meta",
    meta: compact({
      schema_version: ATIF_V2_SCHEMA_VERSION,
      document_type: "events",
      create_time: createdTime,
      ...(metaExtensions ? { extensions: metaExtensions } : {}),
    }),
  });
  trajectoryRecords.push({
    type: "meta",
    meta: compact({
      schema_version: ATIF_V2_SCHEMA_VERSION,
      document_type: "trajectories",
      create_time: createdTime,
      ...(metaExtensions ? { extensions: metaExtensions } : {}),
    }),
  });

  let sequence = 0;
  const nextEventId = (suffix: string) => {
    sequence += 1;
    return `ev-${String(sequence).padStart(4, "0")}-${suffix}`;
  };
  const pushEvent = (
    eventId: string,
    timestamp: string,
    payload: Record<string, unknown>,
  ) => {
    eventRecords.push({
      type: "event",
      ...(input.sessionId ? { session_id: input.sessionId } : {}),
      trajectory_id: trajectoryId,
      event: {
        event_id: eventId,
        timestamp,
        seq: eventRecords.length,
        ...payload,
      },
    });
  };

  const trajectoryMetadataEventId = nextEventId("trajectory");
  pushEvent(trajectoryMetadataEventId, startTime ?? createdTime, {
    trajectory: compact({
      agent: {
        name: input.agent.name,
        ...(input.agent.version ? { version: input.agent.version } : {}),
        ...(input.agent.model ? { model: modelMetadata(input.agent.model) } : {}),
      },
      status: input.status ?? "running",
    }),
  });

  const consolidatedSteps: Record<string, unknown>[] = [];
  const stepStartTimes: string[] = [];
  const stepEndTimes: string[] = [];
  let previousTimestamp = startTime ?? createdTime;

  for (const [index, step] of input.steps.entries()) {
    const stepNumber = index + 1;
    const stepTimestamp = validTimestamp(step.timestamp, previousTimestamp);
    const stepEnd = validTimestamp(step.endTime, stepTimestamp);
    previousTimestamp = stepEnd;
    stepStartTimes.push(stepTimestamp);
    stepEndTimes.push(stepEnd);

    const stepEventId = nextEventId(`step-${stepNumber}`);
    const actions = step.actions ?? [];
    const content: Record<string, unknown>[] = [];
    if (step.text) content.push({ type: "text", text: step.text });
    if (step.reasoning) content.push({ type: "reasoning", reasoning: { text: step.reasoning } });
    for (const action of actions) {
      content.push({ type: "action", action_id: action.actionId });
    }
    const metrics = stepMetricsPayload(step.metrics);
    const model = modelMetadata(step.model);
    const extensions = compact({
      ...(step.extensions ?? {}),
      ...(step.incomplete ? { "com.dev.evals.capture": { incomplete: true } } : {}),
    });
    const stepEventPayload = compact({
      source: step.source,
      ...(step.source === "agent" || step.actions?.length ? { start_time: stepTimestamp } : {}),
      ...(step.source === "agent" || step.actions?.length ? { end_time: stepEnd } : {}),
      ...(model ? { model } : {}),
      ...(content.length > 0 ? { content } : {}),
      ...(step.stopReason ? { stop_reason: step.stopReason } : {}),
      ...(step.error ? { error: errorPayload(step.error) } : {}),
      ...(metrics && Object.keys(metrics).length > 0 ? { metrics } : {}),
      ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
    });
    pushEvent(stepEventId, stepTimestamp, { step: stepEventPayload });

    const consolidatedActions: Record<string, unknown>[] = [];
    for (const [actionIndex, action] of actions.entries()) {
      const actionEventIds: string[] = [];
      const callEventId = nextEventId(`step-${stepNumber}-action-${actionIndex + 1}-call`);
      actionEventIds.push(callEventId);
      pushEvent(callEventId, action.startTime ? validTimestamp(action.startTime, stepTimestamp) : stepTimestamp, {
        action: compact({
          action_id: action.actionId,
          ...(action.type ? { type: action.type } : { type: "tool" }),
          name: action.name,
          arguments: action.arguments,
          ...(action.executor ? { executor: action.executor } : {}),
          ...(action.startTime ? { start_time: validTimestamp(action.startTime, stepTimestamp) } : {}),
          ...(action.extensions ? { extensions: action.extensions } : {}),
        }),
      });
      const output = outputParts(action.output);
      const needsUpdate =
        output !== undefined ||
        action.errored !== undefined ||
        action.error !== undefined ||
        action.endTime !== undefined ||
        action.canonical !== undefined;
      if (needsUpdate) {
        const resultEventId = nextEventId(`step-${stepNumber}-action-${actionIndex + 1}-result`);
        actionEventIds.push(resultEventId);
        pushEvent(resultEventId, action.endTime ? validTimestamp(action.endTime, stepEnd) : stepEnd, {
          action: compact({
            action_id: action.actionId,
            ...(output !== undefined ? { output } : {}),
            ...(action.errored !== undefined ? { errored: action.errored } : {}),
            ...(action.error ? { error: errorPayload(action.error) } : {}),
            ...(action.endTime ? { end_time: validTimestamp(action.endTime, stepEnd) } : {}),
            ...(action.canonical ? { canonical: action.canonical } : {}),
          }),
        });
      }
      consolidatedActions.push(
        compact({
          action_id: action.actionId,
          event_ids: actionEventIds,
          type: action.type ?? "tool",
          name: action.name,
          arguments: action.arguments,
          ...(action.executor ? { executor: action.executor } : {}),
          ...(action.startTime ? { start_time: validTimestamp(action.startTime, stepTimestamp) } : {}),
          ...(action.endTime ? { end_time: validTimestamp(action.endTime, stepEnd) } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(action.errored !== undefined ? { errored: action.errored } : {}),
          ...(action.error ? { error: errorPayload(action.error) } : {}),
          ...(action.canonical ? { canonical: action.canonical } : {}),
          ...(action.extensions ? { extensions: action.extensions } : {}),
        }),
      );
    }

    consolidatedSteps.push({
      type: "step",
      ...(input.sessionId ? { session_id: input.sessionId } : {}),
      trajectory_id: trajectoryId,
      step: compact({
        step_id: stepNumber,
        event_ids: [stepEventId],
        source: step.source,
        ...(step.source === "agent" || actions.length > 0 ? { start_time: stepTimestamp } : {}),
        ...(step.source === "agent" || actions.length > 0 ? { end_time: stepEnd } : {}),
        ...(model ? { model } : {}),
        ...(content.length > 0 ? { content } : {}),
        ...(consolidatedActions.length > 0 ? { actions: consolidatedActions } : {}),
        ...(step.stopReason ? { stop_reason: step.stopReason } : {}),
        ...(step.error ? { error: errorPayload(step.error) } : {}),
        ...(metrics && Object.keys(metrics).length > 0 ? { metrics } : {}),
        ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
      }),
    });
  }

  const overallStart = startTime ?? stepStartTimes[0] ?? createdTime;
  const overallEnd = endTime ?? stepEndTimes[stepEndTimes.length - 1] ?? overallStart;
  if (input.sessionId) {
    trajectoryRecords.push({
      type: "session",
      session_id: input.sessionId,
      session: compact({
        start_time: overallStart,
        end_time: overallEnd,
        final_metrics: finalMetrics,
        ...(input.extensions ? { extensions: input.extensions } : {}),
      }),
    });
  }
  trajectoryRecords.push({
    type: "trajectory",
    ...(input.sessionId ? { session_id: input.sessionId } : {}),
    trajectory_id: trajectoryId,
    trajectory: compact({
      status: input.status ?? "completed",
      start_time: overallStart,
      end_time: overallEnd,
      agent: {
        name: input.agent.name,
        ...(input.agent.version ? { version: input.agent.version } : {}),
        ...(input.agent.model ? { model: modelMetadata(input.agent.model) } : {}),
      },
      step_count: consolidatedSteps.length,
      ...(consolidatedSteps.length > 0 ? { first_step_id: 1 } : {}),
      final_metrics: finalMetrics,
      ...(input.extensions ? { extensions: input.extensions } : {}),
    }),
  });
  trajectoryRecords.push(...consolidatedSteps);

  return {
    eventRecords,
    trajectoryRecords,
    eventsNdjson: renderNdjson(eventRecords),
    trajectoriesNdjson: renderNdjson(trajectoryRecords),
  };
}

export interface AtifV2EvidenceBuildOptions {
  runId?: string;
  sessionId?: string;
  producer: string;
  captureMode?: AtifV2Evidence["captureMode"];
  capturedAt?: string;
  warnings?: readonly string[];
  losses?: readonly string[];
  coverage?: Partial<Record<string, AtifV2CoverageState>>;
}

/**
 * Build validated ATIF v2 evidence from a normalized session. Throws if the
 * deterministic builder emits a document that fails the pinned validator.
 */
export function buildAtifV2EvidenceFromSession(
  input: AtifV2BuildSessionInput,
  options: AtifV2EvidenceBuildOptions,
): { evidence: AtifV2Evidence; built: AtifV2BuiltDocuments } {
  const built = buildAtifV2Documents({
    ...input,
    ...(options.capturedAt ? { createdTime: options.capturedAt } : {}),
  });
  const eventsValidation = validateAtifV2Ndjson(built.eventsNdjson);
  if (!eventsValidation.valid) {
    throw new Error(
      `ATIF v2 events builder emitted invalid document: ${eventsValidation.issues
        .slice(0, 3)
        .map((issue) => `line ${issue.line}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const trajectoriesValidation = validateAtifV2Ndjson(built.trajectoriesNdjson);
  if (!trajectoriesValidation.valid) {
    throw new Error(
      `ATIF v2 trajectories builder emitted invalid document: ${trajectoriesValidation.issues
        .slice(0, 3)
        .map((issue) => `line ${issue.line}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const metrics = nativeAtifV2Metrics(trajectoriesValidation.records as AtifV2Record[]);
  const warnings = [...(options.warnings ?? [])];
  const covered = (
    key: string,
    value: AtifV2CoverageState,
  ): AtifV2CoverageState => options.coverage?.[key] ?? value;
  const evidence: AtifV2Evidence = {
    schemaVersion: ATIF_V2_SCHEMA_VERSION,
    source: "native",
    captureMode: options.captureMode ?? "post_run",
    producer: options.producer,
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    runs: [
      {
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        documents: [
          {
            format: "trajectories",
            schemaVersion: ATIF_V2_SCHEMA_VERSION,
            ndjson: built.trajectoriesNdjson,
            recordCount: built.trajectoryRecords.length,
          },
          {
            format: "events",
            schemaVersion: ATIF_V2_SCHEMA_VERSION,
            ndjson: built.eventsNdjson,
            recordCount: built.eventRecords.length,
          },
        ],
        warnings,
        ...(metrics ? { metrics } : {}),
      },
    ],
    coverage: {
      ...(options.coverage ?? {}),
      trajectory: covered("trajectory", "reported"),
      events: covered("events", "reported"),
      model_calls: covered("model_calls", metrics?.modelCalls !== undefined ? "reported" : "unavailable"),
      tools: covered(
        "tools",
        metrics?.toolCalls !== undefined ? (metrics.toolCalls > 0 ? "reported" : "measured") : "unavailable",
      ),
      tokens: covered(
        "tokens",
        metrics?.inputTokens !== undefined || metrics?.outputTokens !== undefined
          ? "reported"
          : "unavailable",
      ),
      cost: covered("cost", metrics?.costUsd !== undefined ? "reported" : "unavailable"),
    },
    warnings,
    ...(options.losses?.length ? { losses: [...options.losses] } : {}),
  };
  return { evidence, built };
}
