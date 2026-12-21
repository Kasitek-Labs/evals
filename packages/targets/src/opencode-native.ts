import {
  buildAtifV2EvidenceFromSession,
  type AtifV2BuildActionInput,
  type AtifV2BuildSessionInput,
  type AtifV2BuildStepInput,
  type AtifV2CoverageState,
  type AtifV2Evidence,
  type ApprovalRecord,
  type CanonicalMessage,
  type JsonObject,
  type JsonValue,
  type TaskSpec,
  type ToolCallRecord,
  type TrialExecution,
  type TrialMetrics,
} from "@kasitek/evals-contracts";

export const OPENCODE_NATIVE_PARSER_VERSION = "1.0.0" as const;

export interface NativeParserRedaction {
  redactText(value: string): string;
  redactJson(value: unknown): unknown;
}

export const IDENTITY_REDACTION: NativeParserRedaction = {
  redactText: (value) => value,
  redactJson: (value) => value,
};

export interface OpenCodeParseOptions {
  task: TaskSpec;
  sessionIdFallback?: string;
  modelName?: string;
  version?: string;
  capturedAt?: string;
  durationMs?: number;
  redaction?: NativeParserRedaction;
}

export interface OpenCodeNativeParseResult {
  finalOutput: string;
  transcript: CanonicalMessage[];
  toolCalls: ToolCallRecord[];
  approvals: ApprovalRecord[];
  metrics: TrialMetrics;
  errors: string[];
  warnings: string[];
  coverage: Record<string, AtifV2CoverageState>;
  session: AtifV2BuildSessionInput;
  sessionId: string;
  eventCount: number;
  recognizedEvents: number;
  stepBoundariesInferred: boolean;
  promptSource: "runtime" | "harness";
  unfinishedSteps: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function millisToIso(value: unknown): string | undefined {
  const numeric = asNumber(value);
  if (numeric !== undefined) {
    const date = new Date(numeric);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return undefined;
}

function jsonValue(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" || typeof value === "boolean" || value === null) return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

function jsonObject(value: unknown): JsonObject {
  if (isRecord(value)) {
    const redacted = jsonValue(value);
    return isRecord(redacted) ? (redacted as JsonObject) : {};
  }
  if (value === undefined || value === null) return {};
  return { value: jsonValue(value) ?? "" };
}

function userEventText(event: Record<string, unknown>): string | undefined {
  const parts = Array.isArray(event.parts) ? event.parts : Array.isArray(event.part) ? event.part : undefined;
  if (parts) {
    const texts = parts
      .map((part) => (isRecord(part) && part.type === "text" ? asString(part.text) : undefined))
      .filter((text): text is string => Boolean(text));
    if (texts.length > 0) return texts.join("\n");
  }
  return asString(event.text) ?? asString(event.content);
}

interface OpenCodeTurn {
  timestamp?: number;
  startTimestamp?: string;
  parts: Record<string, unknown>[];
  finish?: Record<string, unknown>;
  implicitBoundary?: boolean;
}

/**
 * Parse `opencode run --format json` NDJSON stdout into normalized execution
 * fields and ATIF v2 evidence. Handles step_start/step_finish boundaries, user
 * events, text/reasoning/tool parts, error and malformed-line warnings.
 */
export function parseOpenCodeJsonLines(
  stdout: string,
  options: OpenCodeParseOptions,
): OpenCodeNativeParseResult {
  const redaction = options.redaction ?? IDENTITY_REDACTION;
  const warnings: string[] = [];
  const errors: string[] = [];
  const events: Record<string, unknown>[] = [];
  const lines = stdout.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!.trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) events.push(parsed);
      else warnings.push(`line ${index + 1}: OpenCode event is not a JSON object`);
    } catch (error) {
      const trailing = index === lines.length - 1 || lines.slice(index + 1).every((line) => !line.trim());
      warnings.push(
        `line ${index + 1}: ${trailing ? "incomplete trailing JSON line ignored" : "malformed JSON line ignored"}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  if (events.length === 0) {
    warnings.push("no OpenCode JSON events were emitted");
  }
  let sessionId: string | undefined;
  let detectedModel: string | undefined;
  let promptFromRuntime = false;
  const userEvents: Array<{ text: string; timestamp?: string }> = [];
  const turns: OpenCodeTurn[] = [];
  let currentTurn: OpenCodeTurn | undefined;
  let recognizedEvents = 0;
  let stepBoundariesInferred = false;
  const unrecognizedTypes = new Set<string>();

  const ensureTurn = (timestamp?: string, inferred = false): OpenCodeTurn => {
    if (!currentTurn) {
      if (inferred) {
        stepBoundariesInferred = true;
        warnings.push("OpenCode events appeared outside step_start/step_finish; step boundary inferred");
      }
      currentTurn = {
        ...(timestamp ? { startTimestamp: timestamp } : {}),
        parts: [],
        ...(inferred ? { implicitBoundary: true } : {}),
      };
    }
    return currentTurn;
  };

  for (const event of events) {
    const type = asString(event.type) ?? "";
    if (!type) {
      warnings.push("OpenCode event missing type ignored");
      continue;
    }
    const eventSessionId =
      asString(event.sessionID) ?? asString(event.sessionId) ?? asString(event.session_id);
    if (!sessionId && eventSessionId) sessionId = eventSessionId;
    const model = asString(event.model) ?? asString(event.modelID) ?? asString(event.modelName);
    if (!detectedModel && model) detectedModel = model;
    const eventTimestamp = millisToIso(event.timestamp) ?? millisToIso(event.time);
    const part = isRecord(event.part) ? event.part : isRecord(event.parts) ? undefined : event;
    const partType = asString(part?.type);

    if (type === "user") {
      recognizedEvents += 1;
      const text = userEventText(event);
      if (text) {
        promptFromRuntime = true;
        userEvents.push({
          text: redaction.redactText(text),
          ...(eventTimestamp ? { timestamp: eventTimestamp } : {}),
        });
      }
      continue;
    }
    if (type === "step_start") {
      recognizedEvents += 1;
      if (currentTurn) {
        warnings.push("OpenCode step_start arrived before previous step_finish; previous step marked incomplete");
        turns.push(currentTurn);
      }
      currentTurn = {
        ...(asNumber(event.timestamp) !== undefined ? { timestamp: event.timestamp as number } : {}),
        ...(eventTimestamp ? { startTimestamp: eventTimestamp } : {}),
        parts: [],
      };
      continue;
    }
    if (type === "step_finish") {
      recognizedEvents += 1;
      const finish = isRecord(event.part) ? event.part : event;
      if (!currentTurn) {
        stepBoundariesInferred = true;
        warnings.push("OpenCode step_finish arrived without step_start; implicit step created");
        currentTurn = {
          ...(eventTimestamp ? { startTimestamp: eventTimestamp } : {}),
          parts: [],
          implicitBoundary: true,
        };
      }
      currentTurn.finish = finish;
      const finishModel =
        asString(finish.model) ?? asString(finish.modelID) ?? asString(finish.modelName);
      if (!detectedModel && finishModel) detectedModel = finishModel;
      turns.push(currentTurn);
      currentTurn = undefined;
      continue;
    }
    if (type === "error") {
      recognizedEvents += 1;
      const error = event.error;
      const message = isRecord(error)
        ? asString(isRecord(error.data) ? error.data.message : undefined) ??
          asString(error.message) ??
          asString(error.name) ??
          JSON.stringify(error)
        : asString(error) ?? "unknown OpenCode error";
      errors.push(redaction.redactText(message));
      continue;
    }
    const isPartEvent =
      type === "text" ||
      type === "reasoning" ||
      type === "tool_use" ||
      type === "tool" ||
      (type === "part" && partType !== undefined);
    if (isPartEvent && part) {
      const normalizedType =
        type === "tool_use" || type === "tool"
          ? "tool"
          : type === "text" || type === "reasoning"
            ? type
            : partType;
      if (normalizedType === "text" || normalizedType === "reasoning" || normalizedType === "tool") {
        recognizedEvents += 1;
        const turn = ensureTurn(eventTimestamp, currentTurn === undefined);
        const materialized: Record<string, unknown> = { ...part, type: normalizedType };
        if (eventTimestamp && !materialized.timestamp) materialized.timestamp = eventTimestamp;
        if (eventTimestamp && !materialized._eventTimestamp) materialized._eventTimestamp = eventTimestamp;
        turn.parts.push(materialized);
        continue;
      }
    }
    if (!unrecognizedTypes.has(type)) {
      unrecognizedTypes.add(type);
      warnings.push(`unrecognized OpenCode event type "${type}" ignored for trace coverage`);
    }
  }
  if (currentTurn) {
    const incomplete = currentTurn;
    warnings.push("OpenCode stream ended before step_finish; final step marked incomplete");
    turns.push({ ...incomplete, implicitBoundary: true });
    stepBoundariesInferred = true;
  }

  const userStepInputs: Array<{ text: string; timestamp?: string; runtime: boolean }> = [];
  if (userEvents.length > 0) {
    for (const event of userEvents) {
      userStepInputs.push({ ...event, runtime: true });
    }
  } else {
    for (const turn of options.task.turns) {
      if (turn.action === "cancel") continue;
      userStepInputs.push({ text: redaction.redactText(turn.content), runtime: false });
    }
  }

  const fallbackTime = options.capturedAt ?? new Date().toISOString();
  const transcript: CanonicalMessage[] = [];
  for (const user of userStepInputs) {
    transcript.push({ role: "user", content: user.text });
  }
  const toolCalls: ToolCallRecord[] = [];
  const agentSteps: AtifV2BuildStepInput[] = [];
  const legacyStepsBuilder: Array<Record<string, unknown>> = [];
  const sessionSteps: AtifV2BuildStepInput[] = [];
  for (const user of userStepInputs) {
    sessionSteps.push({
      source: "user",
      timestamp: user.timestamp ?? fallbackTime,
      text: user.text,
      extensions: {
        "com.kasitek.evals.opencode": {
          promptSource: user.runtime ? "runtime_event" : "harness_submitted_prompt",
        },
      },
    });
  }

  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalReasoning = 0;
  let totalCost = 0;
  let sawInput = false;
  let sawOutput = false;
  let sawCacheRead = false;
  let sawCacheWrite = false;
  let sawReasoning = false;
  let sawCost = false;
  let costSource: string | undefined;
  let finishedCalls = 0;
  let unfinishedSteps = 0;
  let lastAgentText = "";
  let callOrdinal = 0;

  for (const [turnIndex, turn] of turns.entries()) {
    callOrdinal += 1;
    const finished = turn.finish !== undefined;
    if (!finished) unfinishedSteps += 1;
    const texts: string[] = [];
    const reasoningParts: string[] = [];
    const actions: AtifV2BuildActionInput[] = [];
    const legacyToolCalls: JsonObject[] = [];
    const legacyObservationResults: JsonObject[] = [];
    const finishTime = turn.finish && isRecord(turn.finish.time) ? turn.finish.time : undefined;
    const finishStart = millisToIso(finishTime?.start);
    const finishEnd = millisToIso(finishTime?.end);
    const partTimestamps = turn.parts
      .map((part) => asString(part._eventTimestamp) ?? asString(part.timestamp))
      .filter((value): value is string => Boolean(value));
    const startTime = finishStart ?? turn.startTimestamp ?? partTimestamps[0] ?? fallbackTime;
    const endTime = finished
      ? finishEnd ??
        millisToIso((turn.finish as Record<string, unknown> | undefined)?.end_time) ??
        partTimestamps[partTimestamps.length - 1] ??
        startTime
      : partTimestamps[partTimestamps.length - 1] ?? startTime;

    for (const part of turn.parts) {
      const ptype = asString(part.type);
      if (ptype === "text") {
        const text = redaction.redactText(asString(part.text) ?? "");
        if (text) texts.push(text);
      } else if (ptype === "reasoning") {
        const text = redaction.redactText(asString(part.text) ?? "");
        if (text) reasoningParts.push(text);
      } else if (ptype === "tool") {
        const state = isRecord(part.state) ? part.state : {};
        const toolName = asString(part.tool) ?? asString(state.tool) ?? asString(part.name) ?? "tool";
        const callId =
          asString(part.callID) ??
          asString(part.callId) ??
          asString(part.id) ??
          `opencode-${turnIndex + 1}-call-${actions.length + 1}`;
        const rawInput = state.input ?? part.input ?? {};
        const input = redaction.redactJson(jsonObject(rawInput)) as JsonObject;
        const rawOutput = state.output ?? part.output;
        const output = rawOutput !== undefined ? jsonValue(redaction.redactJson(rawOutput)) : undefined;
        const rawError = state.error ?? part.error;
        const errorMessage = rawError !== undefined ? redaction.redactText(String(rawError)) : undefined;
        const stateStatus = asString(state.status);
        const errored =
          errorMessage !== undefined ||
          stateStatus === "error" ||
          stateStatus === "failed" ||
          stateStatus === "errored";
        const pending = !finished || stateStatus === "pending" || stateStatus === "running";
        const status: ToolCallRecord["status"] = errored ? "error" : pending ? "pending" : "ok";
        const time = isRecord(state.time) ? state.time : undefined;
        const actionStart = millisToIso(time?.start) ?? millisToIso(part._eventTimestamp);
        const actionEnd = millisToIso(time?.end);
        actions.push({
          actionId: callId,
          name: toolName,
          arguments: input,
          type: "tool",
          ...(output !== undefined ? { output } : {}),
          errored,
          ...(errored
            ? {
                error: {
                  code: stateStatus ? String(stateStatus).toUpperCase() : "TOOL_ERROR",
                  message: errorMessage ?? `tool ${toolName} failed`,
                },
              }
            : {}),
          ...(actionStart ? { startTime: actionStart } : {}),
          ...(actionEnd ? { endTime: actionEnd } : {}),
        });
        const callRecord: ToolCallRecord = {
          id: callId,
          name: toolName,
          arguments: input,
          ...(output !== undefined ? { result: output } : {}),
          status,
        };
        toolCalls.push(callRecord);
        legacyToolCalls.push({
          tool_call_id: callId,
          function_name: toolName,
          arguments: input,
        });
        if (output !== undefined || errorMessage !== undefined) {
          legacyObservationResults.push({
            source_call_id: callId,
            content: output !== undefined ? (typeof output === "string" ? output : JSON.stringify(output)) : errorMessage ?? "",
            extra: { status, ...(errorMessage ? { error: errorMessage } : {}) },
          });
        }
      }
    }

    const finish = turn.finish ?? {};
    const rawTokens = isRecord(finish.tokens) ? finish.tokens : {};
    const cache = isRecord(rawTokens.cache) ? rawTokens.cache : {};
    const rawInputTokens = asNumber(rawTokens.input);
    const rawOutputTokens = asNumber(rawTokens.output);
    const rawReasoningTokens = asNumber(rawTokens.reasoning);
    const rawCacheRead = asNumber(cache.read);
    const rawCacheWrite = asNumber(cache.write);
    const rawCost = asNumber(finish.cost);
    const finishCostSource = asString(finish.costSource) ?? asString(finish.cost_source);
    const hasInputTokens = rawInputTokens !== undefined || rawCacheRead !== undefined || rawCacheWrite !== undefined;
    const hasOutputTokens = rawOutputTokens !== undefined || rawReasoningTokens !== undefined;
    const inputTokens = hasInputTokens
      ? (rawInputTokens ?? 0) + (rawCacheRead ?? 0) + (rawCacheWrite ?? 0)
      : undefined;
    const outputTokens = hasOutputTokens ? (rawOutputTokens ?? 0) + (rawReasoningTokens ?? 0) : undefined;
    const toolWaitMs = (() => {
      const timePairs = turn.parts
        .filter((part) => part.type === "tool" && isRecord(part.state) && isRecord((part.state as Record<string, unknown>).time))
        .map((part) => (part.state as Record<string, unknown>).time as Record<string, unknown>)
        .map((time) => {
          const start = asNumber(time.start);
          const end = asNumber(time.end);
          return start !== undefined && end !== undefined && end >= start ? end - start : undefined;
        })
        .filter((value): value is number => value !== undefined);
      return timePairs.length > 0 ? timePairs.reduce((sum, value) => sum + value, 0) : undefined;
    })();
    const startMs = Date.parse(startTime);
    const endMs = Date.parse(endTime);
    const stepDurationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : undefined;
    const ttft = (() => {
      const time = isRecord(finish.time) ? finish.time : undefined;
      if (time) {
        const first = asNumber(time.firstToken ?? time.first_token ?? time.firstTokenMs);
        const start = asNumber(time.start);
        if (first !== undefined && start !== undefined && first >= start) return first - start;
        if (first !== undefined && first >= 0) return first;
      }
      const direct = asNumber(finish.timeToFirstTokenMs ?? finish.time_to_first_token_ms ?? finish.ttftMs);
      return direct;
    })();

    if (finished) {
      finishedCalls += 1;
      if (hasInputTokens) {
        totalInput += inputTokens!;
        sawInput = true;
      }
      if (hasOutputTokens) {
        totalOutput += outputTokens!;
        sawOutput = true;
      }
      if (rawCacheRead !== undefined) {
        totalCacheRead += rawCacheRead;
        sawCacheRead = true;
      }
      if (rawCacheWrite !== undefined) {
        totalCacheWrite += rawCacheWrite;
        sawCacheWrite = true;
      }
      if (rawReasoningTokens !== undefined) {
        totalReasoning += rawReasoningTokens;
        sawReasoning = true;
      }
      if (rawCost !== undefined) {
        totalCost += rawCost;
        sawCost = true;
      }
      if (finishCostSource) costSource = finishCostSource;
    }

    const messageText = texts.length > 0 ? texts.join("\n") : "";
    if (messageText) lastAgentText = messageText;
    const reasoning = reasoningParts.length > 0 ? reasoningParts.join("\n\n") : undefined;
    const modelName =
      asString(finish.model) ?? asString(finish.modelID) ?? detectedModel ?? options.modelName;
    const provider = asString(finish.provider) ?? asString(finish.providerID);
    const buildStep: AtifV2BuildStepInput = {
      source: "agent",
      timestamp: startTime,
      endTime,
      ...(messageText ? { text: messageText } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(modelName || provider
        ? { model: { ...(modelName ? { name: modelName } : {}), ...(provider ? { provider } : {}) } }
        : {}),
      ...(finished
        ? {
            stopReason: textFromStopReason(finish.reason ?? finish.stopReason),
            ...(messageText || reasoning || actions.length > 0
              ? {
                  metrics: {
                    ...(hasInputTokens ? { inputTokens, cacheReadTokens: rawCacheRead, cacheWriteTokens: rawCacheWrite } : {}),
                    ...(hasOutputTokens ? { outputTokens, reasoningTokens: rawReasoningTokens } : {}),
                    ...(rawCost !== undefined ? { costUsd: rawCost, costSource: finishCostSource ?? "reported" } : {}),
                    ...(stepDurationMs !== undefined ? { durationMs: stepDurationMs } : {}),
                    ...(ttft !== undefined ? { timeToFirstTokenMs: ttft } : {}),
                    ...(asString(finish.messageID) ? { responseId: asString(finish.messageID) } : {}),
                  },
                }
              : {}),
          }
        : {}),
      ...(actions.length > 0 ? { actions } : {}),
      modelCalls: finished ? 1 : 0,
      ...(finished ? {} : { incomplete: true }),
      ...(turn.implicitBoundary
        ? { extensions: { "com.kasitek.evals.opencode": { inferredBoundary: true } } }
        : {}),
    };
    agentSteps.push(buildStep);
    sessionSteps.push(buildStep);
    transcript.push({ role: "assistant", content: messageText || (finished ? "" : "(incomplete step)") });
    legacyStepsBuilder.push({
      step_id: sessionSteps.length + turnIndex * 0,
      source: "agent",
      start_time: startTime,
      end_time: endTime,
      message: messageText,
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(modelName ? { model_name: modelName } : {}),
      ...(legacyToolCalls.length > 0 ? { tool_calls: legacyToolCalls } : {}),
      ...(legacyObservationResults.length > 0
        ? { observation: { results: legacyObservationResults } }
        : {}),
      ...(finished && (messageText || reasoning || actions.length > 0)
        ? {
            metrics: {
              ...(hasInputTokens ? { prompt_tokens: inputTokens } : {}),
              ...(hasOutputTokens ? { completion_tokens: outputTokens } : {}),
              ...(rawCacheRead !== undefined ? { cached_tokens: rawCacheRead } : {}),
              ...(rawCost !== undefined ? { cost_usd: rawCost } : {}),
              ...(rawReasoningTokens !== undefined || rawCacheWrite !== undefined
                ? {
                    extra: {
                      ...(rawReasoningTokens !== undefined ? { reasoning_tokens: rawReasoningTokens } : {}),
                      ...(rawCacheWrite !== undefined ? { cache_write_tokens: rawCacheWrite } : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(toolWaitMs !== undefined
        ? { extra: { tool_wait_ms: toolWaitMs, ...(turn.implicitBoundary ? { inferred_boundary: true } : {}) } }
        : turn.implicitBoundary
          ? { extra: { inferred_boundary: true } }
          : {}),
    });
  }

  // Preserve the final output if OpenCode emitted text after the last step (uncommon).
  if (!lastAgentText && transcript.length === 0) {
    lastAgentText = "";
  }
  const metrics: TrialMetrics = {
    latencyMs: options.durationMs ?? 0,
    turns: options.task.turns.length,
    ...(finishedCalls > 0 || turns.length > 0 ? { modelCalls: finishedCalls } : {}),
    toolCalls: toolCalls.length,
    ...(sawInput ? { inputTokens: totalInput } : {}),
    ...(sawOutput ? { outputTokens: totalOutput } : {}),
    ...(sawCacheRead ? { cacheReadTokens: totalCacheRead } : {}),
    ...(sawCacheWrite ? { cacheWriteTokens: totalCacheWrite } : {}),
    ...(sawReasoning ? { reasoningTokens: totalReasoning } : {}),
    ...(sawInput || sawOutput ? { totalTokens: totalInput + totalOutput } : {}),
    ...(sawCost ? { costUsd: totalCost } : {}),
    ...(costSource ? { costSource } : {}),
  };
  const warningsFinal = [
    ...warnings,
    ...errors.map((message) => `OpenCode error: ${message}`),
  ];
  const incomplete = unfinishedSteps > 0 || stepBoundariesInferred || unknownEventsWarning(warnings);
  const promptFromHarness = userStepInputs.length > 0 && userStepInputs.every((entry) => !entry.runtime);
  const coverage: Record<string, AtifV2CoverageState> = {
    trajectory: events.length === 0 ? "unavailable" : incomplete ? "partial" : "reported",
    events: events.length === 0 ? "unavailable" : incomplete ? "partial" : "reported",
    model_calls: finishedCalls > 0 ? "reported" : "unavailable",
    tools: toolCalls.length > 0 ? "reported" : "measured",
    tokens: sawInput || sawOutput ? (unfinishedSteps > 0 ? "partial" : "reported") : "unavailable",
    cost: sawCost ? "reported" : "unavailable",
    messages: promptFromHarness ? "measured" : "reported",
  };
  const finalSessionId = sessionId ?? options.sessionIdFallback ?? "opencode-session";
  const session: AtifV2BuildSessionInput = {
    sessionId: finalSessionId,
    trajectoryId: finalSessionId,
    createdTime: fallbackTime,
    agent: {
      name: "opencode",
      version: options.version ?? "unknown",
      ...(detectedModel ?? options.modelName
        ? { model: { name: detectedModel ?? options.modelName } }
        : {}),
    },
    status: errors.length > 0 ? "failed" : unfinishedSteps > 0 ? "incomplete" : "completed",
    steps: sessionSteps,
    finalMetrics: {
      ...(sawInput ? { inputTokens: totalInput } : {}),
      ...(sawOutput ? { outputTokens: totalOutput } : {}),
      ...(sawCacheRead ? { cacheReadTokens: totalCacheRead } : {}),
      ...(sawCacheWrite ? { cacheWriteTokens: totalCacheWrite } : {}),
      ...(sawReasoning ? { reasoningTokens: totalReasoning } : {}),
      ...(sawCost ? { costUsd: totalCost } : {}),
      ...(costSource ? { costSource } : {}),
      modelCalls: finishedCalls,
      durationMs: options.durationMs,
    },
    extensions: {
      "com.kasitek.evals.opencode": {
        parserVersion: OPENCODE_NATIVE_PARSER_VERSION,
        promptSource: promptFromHarness ? "harness" : "runtime",
        ...(stepBoundariesInferred ? { inferredBoundaries: true } : {}),
      },
    },
  };
  return {
    finalOutput: lastAgentText,
    transcript,
    toolCalls,
    approvals: [],
    metrics,
    errors,
    warnings: [...new Set(warningsFinal)],
    coverage,
    session,
    sessionId: finalSessionId,
    eventCount: events.length,
    recognizedEvents,
    stepBoundariesInferred,
    promptSource: promptFromHarness ? "harness" : "runtime",
    unfinishedSteps,
  };
}

function unknownEventsWarning(warnings: readonly string[]): boolean {
  return warnings.some((warning) => /unrecognized OpenCode event|malformed JSON|incomplete trailing/.test(warning));
}

function textFromStopReason(value: unknown): string | undefined {
  const reason = asString(value);
  if (!reason) return undefined;
  return reason;
}

export function openCodeEvidenceFromParse(
  parsed: OpenCodeNativeParseResult,
  input: {
    producer: string;
    runId?: string;
    capturedAt?: string;
    warnings?: readonly string[];
    losses?: readonly string[];
  },
): AtifV2Evidence {
  const { evidence } = buildAtifV2EvidenceFromSession(parsed.session, {
    producer: input.producer,
    ...(input.runId ? { runId: input.runId } : {}),
    sessionId: parsed.sessionId,
    capturedAt: input.capturedAt ?? parsed.session.createdTime,
    captureMode: "post_run",
    warnings: [...parsed.warnings, ...(input.warnings ?? [])],
    losses: input.losses,
    coverage: parsed.coverage,
  });
  return evidence;
}
