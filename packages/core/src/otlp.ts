import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  ATIF_V2_SCHEMA_VERSION,
  buildAtifV2EvidenceFromSession,
  nativeAtifV2Metrics,
  validateAtifV2Ndjson,
  type AtifV2CoverageState,
  type AtifV2BuildActionInput,
  type AtifV2BuildStepInput,
  type AtifV2Evidence,
  type AtifV2RunEvidence,
  type JsonObject,
  type JsonValue,
} from "@kasitek/evals-contracts";
import { redactObject, redactText, type RedactionOptions } from "./redaction.js";

export const OTLP_MAPPING_VERSION = "1.0.0" as const;
export const OTLP_TOKEN_PREFIX = "evals_otlp_v1" as const;
export const OTLP_DEFAULT_TTL_MS = 15 * 60 * 1000;
export const OTLP_MAX_TTL_MS = 60 * 60 * 1000;
export const OTLP_DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const OTLP_DEFAULT_MAX_SPANS = 20_000;

export class OtlpIngestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = "OtlpIngestError";
  }
}

export interface OtlpScopeClaims {
  workspaceId: string;
  trialKey?: string;
  runId?: string;
  taskId?: string;
  trial?: number;
  profileId?: string;
  suiteId?: string;
  issuedAt: number;
  expiresAt: number;
  nonce?: string;
}

export interface OtlpScopeTokenInput {
  workspaceId: string;
  trialKey?: string;
  runId?: string;
  taskId?: string;
  trial?: number;
  profileId?: string;
  suiteId?: string;
  ttlMs?: number;
  now?: number;
  nonce?: string;
}

export interface IssuedOtlpScopeToken {
  token: string;
  claims: OtlpScopeClaims;
  issuedAt: string;
  expiresAt: string;
  endpoint: string;
  authorizationHeader: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function signPayload(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function issueOtlpScopeToken(
  secret: string,
  input: OtlpScopeTokenInput,
): IssuedOtlpScopeToken {
  if (!secret || secret.length < 8) {
    throw new OtlpIngestError("OTLP token signing secret is not configured", "OTLP_SECRET_UNCONFIGURED", 500);
  }
  const workspaceId = String(input.workspaceId ?? "").trim();
  if (!workspaceId) {
    throw new OtlpIngestError("workspaceId is required for an OTLP scope token", "OTLP_SCOPE_INVALID", 400);
  }
  const now = input.now ?? Date.now();
  const ttlMs = input.ttlMs ?? OTLP_DEFAULT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new OtlpIngestError("ttlMs must be a positive number", "OTLP_SCOPE_INVALID", 400);
  }
  if (ttlMs > OTLP_MAX_TTL_MS) {
    throw new OtlpIngestError(`ttlMs must not exceed ${OTLP_MAX_TTL_MS}ms`, "OTLP_SCOPE_INVALID", 400);
  }
  if (input.trial !== undefined && (!Number.isInteger(input.trial) || input.trial < 1)) {
    throw new OtlpIngestError("trial must be a positive integer", "OTLP_SCOPE_INVALID", 400);
  }
  const claims: OtlpScopeClaims = {
    workspaceId,
    ...(input.trialKey ? { trialKey: String(input.trialKey) } : {}),
    ...(input.runId ? { runId: String(input.runId) } : {}),
    ...(input.taskId ? { taskId: String(input.taskId) } : {}),
    ...(input.trial !== undefined ? { trial: input.trial } : {}),
    ...(input.profileId ? { profileId: String(input.profileId) } : {}),
    ...(input.suiteId ? { suiteId: String(input.suiteId) } : {}),
    issuedAt: now,
    expiresAt: now + ttlMs,
    ...(input.nonce ? { nonce: String(input.nonce) } : {}),
  };
  const payload = b64url(JSON.stringify(claims));
  const signature = signPayload(secret, payload);
  const token = `${OTLP_TOKEN_PREFIX}.${payload}.${signature}`;
  return {
    token,
    claims,
    issuedAt: new Date(claims.issuedAt).toISOString(),
    expiresAt: new Date(claims.expiresAt).toISOString(),
    endpoint: "/api/otlp/v1/traces",
    authorizationHeader: `Bearer ${token}`,
  };
}

export function verifyOtlpScopeToken(
  secret: string,
  token: string,
  now = Date.now(),
): OtlpScopeClaims {
  if (!secret || secret.length < 8) {
    throw new OtlpIngestError("OTLP token signing secret is not configured", "OTLP_SECRET_UNCONFIGURED", 500);
  }
  const raw = token.trim().replace(/^Bearer\s+/i, "");
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== OTLP_TOKEN_PREFIX) {
    throw new OtlpIngestError("invalid OTLP scope token", "OTLP_TOKEN_INVALID", 401);
  }
  const [, payload, signature] = parts;
  const expected = signPayload(secret, payload!);
  if (!constantTimeEqual(signature!, expected)) {
    throw new OtlpIngestError("invalid OTLP scope token signature", "OTLP_TOKEN_INVALID", 401);
  }
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
  } catch {
    throw new OtlpIngestError("invalid OTLP scope token payload", "OTLP_TOKEN_INVALID", 401);
  }
  if (!isRecord(claims) || typeof claims.workspaceId !== "string" || !claims.workspaceId.trim()) {
    throw new OtlpIngestError("OTLP scope token missing workspace scope", "OTLP_TOKEN_INVALID", 401);
  }
  if (!Number.isFinite(claims.issuedAt) || !Number.isFinite(claims.expiresAt)) {
    throw new OtlpIngestError("OTLP scope token missing validity window", "OTLP_TOKEN_INVALID", 401);
  }
  if (now > Number(claims.expiresAt)) {
    throw new OtlpIngestError("OTLP scope token has expired", "OTLP_TOKEN_EXPIRED", 401);
  }
  if (now < Number(claims.issuedAt) - 60_000) {
    throw new OtlpIngestError("OTLP scope token is not valid yet", "OTLP_TOKEN_INVALID", 401);
  }
  return claims as unknown as OtlpScopeClaims;
}

export function extractOtlpBearerToken(input: { authorization?: string; token?: string }): string {
  if (input.token?.trim()) return input.token.trim();
  const authorization = input.authorization?.trim();
  if (!authorization) {
    throw new OtlpIngestError("missing OTLP scope token", "OTLP_TOKEN_MISSING", 401);
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) {
    throw new OtlpIngestError("Authorization must use a Bearer scope token", "OTLP_TOKEN_MISSING", 401);
  }
  return match[1]!.trim();
}

function decodeAnyValue(value: unknown): unknown {
  if (!isRecord(value)) return value;
  if ("stringValue" in value) return String(value.stringValue ?? "");
  if ("intValue" in value) {
    const numeric = Number(value.intValue);
    return Number.isFinite(numeric) ? numeric : value.intValue;
  }
  if ("doubleValue" in value) {
    const numeric = Number(value.doubleValue);
    return Number.isFinite(numeric) ? numeric : value.doubleValue;
  }
  if ("boolValue" in value) return Boolean(value.boolValue);
  if ("bytesValue" in value) return String(value.bytesValue ?? "");
  if ("arrayValue" in value) {
    const list = isRecord(value.arrayValue) && Array.isArray(value.arrayValue.values)
      ? value.arrayValue.values
      : [];
    return list.map((entry) => decodeAnyValue(entry));
  }
  if ("kvlistValue" in value) {
    const values = isRecord(value.kvlistValue) && Array.isArray(value.kvlistValue.values)
      ? value.kvlistValue.values
      : [];
    return attributesToMap(values);
  }
  return value;
}

function attributesToMap(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(value)) return out;
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.key !== "string") continue;
    out[entry.key] = decodeAnyValue(entry.value);
  }
  return out;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);
  return `{${entries.join(",")}}`;
}

export interface OtlpSpanEvent {
  name: string;
  time?: string;
  attributes: Record<string, unknown>;
}

export interface OtlpSpanLink {
  traceId?: string;
  spanId?: string;
  attributes: Record<string, unknown>;
}

export interface NormalizedOtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: string | number;
  serviceName?: string;
  scopeName?: string;
  scopeVersion?: string;
  startTimeUnixNano?: string;
  endTimeUnixNano?: string;
  startTimeMs?: number;
  endTimeMs?: number;
  durationMs?: number;
  attributes: Record<string, unknown>;
  resourceAttributes: Record<string, unknown>;
  scopeAttributes: Record<string, unknown>;
  status: { code: "ok" | "error" | "unset"; message?: string };
  events: OtlpSpanEvent[];
  links: OtlpSpanLink[];
}

export interface ParsedOtlpTracePayload {
  spans: NormalizedOtlpSpan[];
  warnings: string[];
  invalidSpans: number;
  partialSuccess?: Record<string, unknown>;
}

function normalizeStatus(raw: unknown): { code: "ok" | "error" | "unset"; message?: string } {
  if (!isRecord(raw)) return { code: "unset" };
  const rawCode = raw.code;
  const normalized =
    rawCode === 2 || rawCode === "2" || (typeof rawCode === "string" && /error/i.test(rawCode))
      ? "error"
      : rawCode === 1 || rawCode === "1" || (typeof rawCode === "string" && rawCode.toUpperCase() === "STATUS_CODE_OK")
        ? "ok"
        : rawCode === "OK" || rawCode === "ok"
          ? "ok"
          : "unset";
  const message = typeof raw.message === "string" && raw.message ? raw.message : undefined;
  return { code: normalized, ...(message ? { message } : {}) };
}

function parseUnixNano(value: unknown): { text?: string; ms?: number } {
  if (typeof value === "string" && /^\d+$/.test(value)) {
    try {
      const ns = BigInt(value);
      const ms = Number(ns / 1_000_000n);
      return { text: value, ...(Number.isFinite(ms) ? { ms } : {}) };
    } catch {
      return { text: value };
    }
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value / 1_000_000;
    return { text: String(value), ms };
  }
  return {};
}

/**
 * Parse OTLP JSON trace export payload(s). Accepts the standard
 * `{resourceSpans:[...]}` JSON body, an array of payloads, or NDJSON lines.
 * Malformed spans are skipped with warnings; malformed JSON is rejected.
 */
export function parseOtlpTracePayload(
  input: unknown,
  options: { maxSpans?: number } = {},
): ParsedOtlpTracePayload {
  const maxSpans = options.maxSpans ?? OTLP_DEFAULT_MAX_SPANS;
  const warnings: string[] = [];
  let payloads: Record<string, unknown>[] = [];
  let partialSuccess: Record<string, unknown> | undefined;

  const collect = (parsed: unknown) => {
    if (Array.isArray(parsed)) {
      for (const entry of parsed) collect(entry);
      return;
    }
    if (!isRecord(parsed)) {
      throw new OtlpIngestError("OTLP payload must be a JSON object or array", "OTLP_PAYLOAD_INVALID", 400);
    }
    if (isRecord(parsed.partialSuccess)) partialSuccess = parsed.partialSuccess;
    if (isRecord(parsed.partial_success)) partialSuccess = parsed.partial_success;
    if (Array.isArray(parsed.resourceSpans)) {
      payloads.push(parsed);
    } else if (Array.isArray(parsed.resource_spans)) {
      payloads.push(parsed);
    } else if (!("resourceSpans" in parsed) && !("resource_spans" in parsed)) {
      throw new OtlpIngestError(
        "OTLP payload must contain a resourceSpans array",
        "OTLP_PAYLOAD_INVALID",
        400,
      );
    }
  };

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new OtlpIngestError("OTLP payload is empty", "OTLP_PAYLOAD_INVALID", 400);
    }
    try {
      collect(JSON.parse(trimmed));
    } catch (error) {
      if (error instanceof OtlpIngestError) throw error;
      const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (lines.length > 1) {
        for (const line of lines) {
          try {
            collect(JSON.parse(line));
          } catch {
            throw new OtlpIngestError(
              "OTLP payload is not valid JSON",
              "OTLP_PAYLOAD_INVALID",
              400,
            );
          }
        }
      } else {
        throw new OtlpIngestError("OTLP payload is not valid JSON", "OTLP_PAYLOAD_INVALID", 400);
      }
    }
  } else {
    collect(input);
  }

  const spans: NormalizedOtlpSpan[] = [];
  let invalidSpans = 0;
  for (const payload of payloads) {
    const resourceSpans = Array.isArray(payload.resourceSpans)
      ? payload.resourceSpans
      : Array.isArray(payload.resource_spans)
        ? payload.resource_spans
        : [];
    for (const rawResource of resourceSpans) {
      if (!isRecord(rawResource)) {
        invalidSpans += 1;
        warnings.push("ignored malformed resourceSpans entry");
        continue;
      }
      const resourceAttributes = attributesToMap(
        isRecord(rawResource.resource) ? rawResource.resource.attributes : undefined,
      );
      const serviceName =
        typeof resourceAttributes["service.name"] === "string"
          ? resourceAttributes["service.name"]
          : undefined;
      const scopeSpans = Array.isArray(rawResource.scopeSpans)
        ? rawResource.scopeSpans
        : Array.isArray(rawResource.scope_spans)
          ? rawResource.scope_spans
          : [];
      for (const rawScope of scopeSpans) {
        if (!isRecord(rawScope)) {
          invalidSpans += 1;
          warnings.push("ignored malformed scopeSpans entry");
          continue;
        }
        const scope = isRecord(rawScope.scope) ? rawScope.scope : undefined;
        const scopeName = scope && typeof scope.name === "string" ? scope.name : undefined;
        const scopeVersion = scope && typeof scope.version === "string" ? scope.version : undefined;
        const scopeAttributes = attributesToMap(scope?.attributes);
        const rawSpans = Array.isArray(rawScope.spans) ? rawScope.spans : [];
        for (const rawSpan of rawSpans) {
          if (!isRecord(rawSpan)) {
            invalidSpans += 1;
            warnings.push("ignored non-object OTLP span");
            continue;
          }
          const traceId = typeof rawSpan.traceId === "string"
            ? rawSpan.traceId
            : typeof rawSpan.trace_id === "string"
              ? rawSpan.trace_id
              : undefined;
          const spanId = typeof rawSpan.spanId === "string"
            ? rawSpan.spanId
            : typeof rawSpan.span_id === "string"
              ? rawSpan.span_id
              : undefined;
          const name = typeof rawSpan.name === "string" ? rawSpan.name : undefined;
          if (!traceId || !spanId || !name) {
            invalidSpans += 1;
            warnings.push("ignored OTLP span missing traceId, spanId or name");
            continue;
          }
          if (spans.length >= maxSpans) {
            throw new OtlpIngestError(
              `OTLP payload exceeds ${maxSpans} span limit`,
              "OTLP_TOO_MANY_SPANS",
              413,
            );
          }
          const parentSpanId =
            typeof rawSpan.parentSpanId === "string"
              ? rawSpan.parentSpanId
              : typeof rawSpan.parent_span_id === "string"
                ? rawSpan.parent_span_id
                : undefined;
          const start = parseUnixNano(rawSpan.startTimeUnixNano ?? rawSpan.start_time_unix_nano);
          const end = parseUnixNano(rawSpan.endTimeUnixNano ?? rawSpan.end_time_unix_nano);
          const durationMs =
            start.ms !== undefined && end.ms !== undefined && end.ms >= start.ms
              ? end.ms - start.ms
              : undefined;
          const events = (Array.isArray(rawSpan.events) ? rawSpan.events : [])
            .filter(isRecord)
            .map((event) => ({
              name: typeof event.name === "string" ? event.name : "(event)",
              ...(parseUnixNano(event.timeUnixNano ?? event.time_unix_nano).ms !== undefined
                ? { time: new Date(parseUnixNano(event.timeUnixNano ?? event.time_unix_nano).ms!).toISOString() }
                : {}),
              attributes: attributesToMap(event.attributes),
            }));
          const links = (Array.isArray(rawSpan.links) ? rawSpan.links : [])
            .filter(isRecord)
            .map((link) => ({
              ...(typeof link.traceId === "string"
                ? { traceId: link.traceId }
                : typeof link.trace_id === "string"
                  ? { traceId: link.trace_id }
                  : {}),
              ...(typeof link.spanId === "string"
                ? { spanId: link.spanId }
                : typeof link.span_id === "string"
                  ? { spanId: link.span_id }
                  : {}),
              attributes: attributesToMap(link.attributes),
            }));
          const kind = rawSpan.kind;
          spans.push({
            traceId,
            spanId,
            ...(parentSpanId ? { parentSpanId } : {}),
            name,
            ...(typeof kind === "string" || typeof kind === "number" ? { kind } : {}),
            ...(serviceName ? { serviceName } : {}),
            ...(scopeName ? { scopeName } : {}),
            ...(scopeVersion ? { scopeVersion } : {}),
            ...(start.text ? { startTimeUnixNano: start.text } : {}),
            ...(end.text ? { endTimeUnixNano: end.text } : {}),
            ...(start.ms !== undefined ? { startTimeMs: start.ms } : {}),
            ...(end.ms !== undefined ? { endTimeMs: end.ms } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            attributes: attributesToMap(rawSpan.attributes),
            resourceAttributes,
            scopeAttributes,
            status: normalizeStatus(rawSpan.status),
            events,
            links,
          });
        }
      }
    }
  }
  if (partialSuccess) {
    const rejected = Number(partialSuccess.rejectedSpans ?? partialSuccess.rejected_spans ?? 0);
    const message =
      typeof partialSuccess.errorMessage === "string"
        ? partialSuccess.errorMessage
        : typeof partialSuccess.error_message === "string"
          ? partialSuccess.error_message
          : undefined;
    warnings.push(
      `OTLP exporter reported partial success${Number.isFinite(rejected) ? ` (${rejected} rejected span(s))` : ""}${message ? `: ${message}` : ""}`,
    );
  }
  return {
    spans,
    warnings,
    invalidSpans,
    ...(partialSuccess ? { partialSuccess } : {}),
  };
}

type SpanOperation = "agent" | "model" | "tool" | "unclassified";

interface ClassifiedSpan {
  span: NormalizedOtlpSpan;
  kind: SpanOperation;
  reason?: string;
  operation?: string;
  responseId?: string;
  toolCallId?: string;
  precedence: number;
}

function attr(span: NormalizedOtlpSpan, ...keys: string[]): unknown {
  for (const key of keys) {
    if (span.attributes[key] !== undefined) return span.attributes[key];
    if (span.scopeAttributes[key] !== undefined) return span.scopeAttributes[key];
    if (span.resourceAttributes[key] !== undefined) return span.resourceAttributes[key];
  }
  return undefined;
}

function attrString(span: NormalizedOtlpSpan, ...keys: string[]): string | undefined {
  const value = attr(span, ...keys);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function attrNumber(span: NormalizedOtlpSpan, ...keys: string[]): number | undefined {
  const value = attr(span, ...keys);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  return undefined;
}

function attrBool(span: NormalizedOtlpSpan, ...keys: string[]): boolean | undefined {
  const value = attr(span, ...keys);
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  return undefined;
}

function classifySpan(span: NormalizedOtlpSpan): ClassifiedSpan {
  const precedence =
    (span.scopeName && /(gen_ai|openai|anthropic|google|opentelemetry|openinference)/i.test(span.scopeName) ? 2 : 0) +
    (Object.keys(span.attributes).some((key) => key.startsWith("gen_ai.")) ? 2 : 0) +
    (Object.keys(span.attributes).some((key) => key.startsWith("openinference.") || key.startsWith("llm.")) ? 1 : 0);
  const responseId = attrString(span, "gen_ai.response.id", "llm.response.id", "response.id");
  const toolCallId = attrString(span, "gen_ai.tool.call.id", "tool.call.id", "tool_call_id");
  const operationName = (attrString(span, "gen_ai.operation.name") ?? "").toLowerCase();
  const openInferenceKind = (attrString(span, "openinference.span.kind") ?? "").toUpperCase();
  const base = { span, responseId, toolCallId, precedence, operation: operationName || undefined };

  if (openInferenceKind === "LLM" || ["chat", "text_completion", "generate_content", "embeddings"].includes(operationName)) {
    return { ...base, kind: "model" };
  }
  if (openInferenceKind === "TOOL" || operationName === "execute_tool" || operationName === "tool") {
    return { ...base, kind: "tool" };
  }
  if (openInferenceKind === "AGENT" || ["invoke_agent", "create_agent", "agent"].includes(operationName)) {
    return { ...base, kind: "agent" };
  }
  if (
    attrString(span, "gen_ai.tool.name", "tool.name", "openinference.tool.name") !== undefined &&
    attrString(span, "gen_ai.request.model", "gen_ai.response.model", "llm.model_name") === undefined
  ) {
    return { ...base, kind: "tool" };
  }
  if (
    attrString(span, "gen_ai.request.model", "gen_ai.response.model", "llm.model_name", "gen_ai.provider.name") !== undefined ||
    Object.keys(span.attributes).some((key) => key.startsWith("llm.token_count")) ||
    attrNumber(span, "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens") !== undefined
  ) {
    return { ...base, kind: "model" };
  }
  if (attrString(span, "gen_ai.agent.name", "agent.name", "openinference.agent.name") !== undefined) {
    return { ...base, kind: "agent" };
  }
  const loweredName = span.name.toLowerCase();
  if (/^(execute_tool|tool[.:/]|tool$)/.test(loweredName)) return { ...base, kind: "tool" };
  if (/^(invoke_agent|create_agent|agent[.:/])/.test(loweredName)) return { ...base, kind: "agent" };
  return {
    ...base,
    kind: "unclassified",
    reason: "no recognized gen_ai.* or openinference.* operation attributes",
  };
}

function spanHash(span: NormalizedOtlpSpan): string {
  return createHash("sha256")
    .update(stableStringify({
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      name: span.name,
      startTimeUnixNano: span.startTimeUnixNano,
      endTimeUnixNano: span.endTimeUnixNano,
      attributes: span.attributes,
      resourceAttributes: span.resourceAttributes,
      scopeAttributes: span.scopeAttributes,
      status: span.status,
      events: span.events,
      links: span.links,
    }))
    .digest("hex");
}

function asJson(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" || typeof value === "boolean" || value === null) return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

function parseContent(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts = value
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (!isRecord(entry)) return undefined;
        if (typeof entry.text === "string") return entry.text;
        return undefined;
      })
      .filter((entry): entry is string => Boolean(entry));
    if (texts.length > 0) return texts.join("\n");
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseJsonOrValue(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed) as JsonValue;
      } catch {
        return value;
      }
    }
    return value;
  }
  return asJson(value);
}

interface SpanUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  costSource?: string;
  timeToFirstTokenMs?: number;
}

function spanUsage(span: NormalizedOtlpSpan): SpanUsage {
  const input =
    attrNumber(span, "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt") ??
    attrNumber(span, "usage.input_tokens");
  const output =
    attrNumber(span, "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion") ??
    attrNumber(span, "usage.output_tokens");
  const cacheRead =
    attrNumber(
      span,
      "gen_ai.usage.cache_read.input_tokens",
      "gen_ai.usage.cache_read_input_tokens",
      "llm.token_count.prompt_details.cache_read",
      "gen_ai.usage.cached_input_tokens",
    ) ?? attrNumber(span, "usage.cache_read_tokens");
  const cacheWrite =
    attrNumber(
      span,
      "gen_ai.usage.cache_creation.input_tokens",
      "gen_ai.usage.cache_write.input_tokens",
      "gen_ai.usage.cache_write_input_tokens",
      "llm.token_count.prompt_details.cache_write",
    ) ?? attrNumber(span, "usage.cache_write_tokens");
  const reasoning =
    attrNumber(
      span,
      "gen_ai.usage.reasoning.output_tokens",
      "gen_ai.usage.reasoning_tokens",
      "llm.token_count.completion_details.reasoning",
    ) ?? attrNumber(span, "usage.reasoning_tokens");
  const total =
    attrNumber(span, "llm.token_count.total", "gen_ai.usage.total_tokens") ?? attrNumber(span, "usage.total_tokens");
  const cost = attrNumber(span, "gen_ai.usage.cost", "gen_ai.usage.cost_usd", "evals.cost_usd");
  const costSource = attrString(span, "gen_ai.usage.cost_source", "evals.cost_source");
  const ttft = attrNumber(span, "gen_ai.response.time_to_first_token_ms", "evals.time_to_first_token_ms");
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
    ...(costSource ? { costSource } : {}),
    ...(ttft !== undefined ? { timeToFirstTokenMs: ttft } : {}),
  };
}

function errorMessageOf(span: NormalizedOtlpSpan): string | undefined {
  if (span.status.message) return span.status.message;
  const exception = span.events.find((event) => /exception/i.test(event.name));
  if (exception) {
    const message = exception.attributes["exception.message"];
    if (typeof message === "string" && message) return message;
  }
  const direct = attrString(span, "error.message", "exception.message");
  return direct;
}

function isErrorSpan(span: NormalizedOtlpSpan): boolean {
  if (span.status.code === "error") return true;
  if (span.status.code === "ok") return false;
  return (
    attrString(span, "error.type") !== undefined ||
    span.events.some((event) => /exception/i.test(event.name))
  );
}

const SCOPE_ATTRIBUTE_KEYS: Array<{ keys: string[]; claim: "workspaceId" | "trialKey" | "runId" }> = [
  {
    keys: [
      "evals.workspace_id",
      "evals.workspace.id",
      "spectra.workspace_id",
      "spectra.workspace.id",
      "workspace.id",
      "workspace_id",
    ],
    claim: "workspaceId",
  },
  {
    keys: ["evals.trial_key", "spectra.trial_key", "trial_key", "evals.trial.key"],
    claim: "trialKey",
  },
  {
    keys: ["evals.run_id", "spectra.run_id", "run_id", "evals.run.id"],
    claim: "runId",
  },
];

function assertSpanScope(span: NormalizedOtlpSpan, claims: OtlpScopeClaims): void {
  const maps = [span.attributes, span.scopeAttributes, span.resourceAttributes];
  for (const { keys, claim } of SCOPE_ATTRIBUTE_KEYS) {
    const expected = claims[claim];
    if (!expected) continue;
    for (const map of maps) {
      for (const key of keys) {
        if (map[key] === undefined) continue;
        if (String(map[key]) !== expected) {
          throw new OtlpIngestError(
            `span ${span.traceId}:${span.spanId} ${key}=${String(map[key])} does not match token scope ${claim}`,
            "OTLP_SCOPE_MISMATCH",
            403,
          );
        }
      }
    }
  }
}

const COVERAGE_ORDER: Record<AtifV2CoverageState, number> = {
  measured: 0,
  reported: 1,
  estimated: 2,
  redacted: 3,
  partial: 4,
  unavailable: 5,
};

function combineCoverageStates(states: AtifV2CoverageState[]): AtifV2CoverageState {
  if (states.length === 0) return "unavailable";
  const unique = [...new Set(states)];
  if (unique.length === 1) return unique[0]!;
  if (unique.every((state) => state === "measured" || state === "reported")) return "reported";
  if (unique.includes("unavailable")) {
    return unique.every((state) => state === "unavailable") ? "unavailable" : "partial";
  }
  return unique.sort((a, b) => COVERAGE_ORDER[b]! - COVERAGE_ORDER[a]!)[0]!;
}

export interface OtlpMappedMetrics {
  modelAttempts: number;
  modelFailures: number;
  toolCalls: number;
  toolFailures: number;
  agentSpans: number;
  unclassifiedSpans: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  costSource?: string;
  durationMs?: number;
}

export interface OtlpMappedSpanSummary {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanOperation;
  operation?: string;
  reason?: string;
}

export interface OtlpIngestResult {
  accepted: boolean;
  duplicateBatch: boolean;
  scope: OtlpScopeClaims;
  mappingVersion: typeof OTLP_MAPPING_VERSION;
  producer: string;
  spanCount: number;
  acceptedSpans: number;
  duplicateSpans: number;
  overlappingDeduplicated: number;
  rejectedSpans: number;
  traceIds: string[];
  warnings: string[];
  losses: string[];
  coverage: Record<string, AtifV2CoverageState>;
  metrics: OtlpMappedMetrics;
  mappedSpans: OtlpMappedSpanSummary[];
  evidence?: AtifV2Evidence;
}

export interface OtlpTraceIngestorOptions {
  secret: string;
  now?: () => number;
  maxBytes?: number;
  maxSpans?: number;
  producer?: string;
  redaction?: RedactionOptions;
}

/**
 * Stateful OTLP trace ingestion helper: issues short-lived signed
 * workspace/trial scope tokens, validates/rejects cross-trial writes, bounds
 * payloads, deduplicates replayed/overlapping spans by stable IDs and maps
 * trace trees to validated ATIF v2 evidence.
 */
export class OtlpTraceIngestor {
  private readonly secret: string;
  private readonly now: () => number;
  private readonly maxBytes: number;
  private readonly maxSpans: number;
  private readonly producer: string;
  private readonly redaction: RedactionOptions;
  private readonly seen = new Map<string, Map<string, string>>();

  constructor(options: OtlpTraceIngestorOptions) {
    if (!options.secret || options.secret.length < 8) {
      throw new OtlpIngestError("OTLP token signing secret is not configured", "OTLP_SECRET_UNCONFIGURED", 500);
    }
    this.secret = options.secret;
    this.now = options.now ?? (() => Date.now());
    this.maxBytes = options.maxBytes ?? OTLP_DEFAULT_MAX_BYTES;
    this.maxSpans = options.maxSpans ?? OTLP_DEFAULT_MAX_SPANS;
    this.producer = options.producer ?? `spectra-otlp-mapper@${OTLP_MAPPING_VERSION}`;
    this.redaction = options.redaction ?? { env: process.env };
  }

  issueScopeToken(input: OtlpScopeTokenInput): IssuedOtlpScopeToken {
    return issueOtlpScopeToken(this.secret, { ...input, now: input.now ?? this.now() });
  }

  verifyToken(token: string): OtlpScopeClaims {
    return verifyOtlpScopeToken(this.secret, token, this.now());
  }

  private scopeKey(claims: OtlpScopeClaims): string {
    return [
      claims.workspaceId,
      claims.trialKey ?? "",
      claims.runId ?? "",
      claims.taskId ?? "",
      claims.trial ?? "",
    ].join("|");
  }

  ingest(input: {
    authorization?: string;
    token?: string;
    payload: unknown;
  }): OtlpIngestResult {
    const token = extractOtlpBearerToken(input);
    const claims = this.verifyToken(token);
    const now = this.now();
    const capturedAt = new Date(now).toISOString();
    let payloadBytes = 0;
    if (typeof input.payload === "string") {
      payloadBytes = Buffer.byteLength(input.payload, "utf8");
    } else {
      try {
        payloadBytes = Buffer.byteLength(JSON.stringify(input.payload ?? null), "utf8");
      } catch {
        throw new OtlpIngestError("OTLP payload could not be serialized", "OTLP_PAYLOAD_INVALID", 400);
      }
    }
    if (payloadBytes > this.maxBytes) {
      throw new OtlpIngestError(
        `OTLP payload of ${payloadBytes} bytes exceeds limit ${this.maxBytes}`,
        "OTLP_PAYLOAD_TOO_LARGE",
        413,
      );
    }
    const parsed = parseOtlpTracePayload(input.payload, { maxSpans: this.maxSpans });
    const warnings: string[] = [...parsed.warnings];
    const scopeSeen = this.seen.get(this.scopeKey(claims)) ?? new Map<string, string>();
    this.seen.set(this.scopeKey(claims), scopeSeen);
    const fresh: NormalizedOtlpSpan[] = [];
    let duplicateSpans = 0;
    let conflictingSpans = 0;
    for (const span of parsed.spans) {
      assertSpanScope(span, claims);
      const key = `${span.traceId}:${span.spanId}`;
      const hash = spanHash(span);
      const prior = scopeSeen.get(key);
      if (prior === undefined) {
        scopeSeen.set(key, hash);
        fresh.push(span);
      } else if (prior === hash) {
        duplicateSpans += 1;
      } else {
        conflictingSpans += 1;
        warnings.push(`conflicting duplicate span ${key} ignored`);
      }
    }
    const parsedSpanCount = parsed.spans.length;
    const rejectedSpans = parsed.invalidSpans + conflictingSpans;
    const allDuplicate = parsedSpanCount > 0 && duplicateSpans === parsedSpanCount;
    const emptyMetrics: OtlpMappedMetrics = {
      modelAttempts: 0,
      modelFailures: 0,
      toolCalls: 0,
      toolFailures: 0,
      agentSpans: 0,
      unclassifiedSpans: 0,
    };
    if (fresh.length === 0) {
      if (duplicateSpans > 0) warnings.push("all spans in batch were already ingested; replay ignored");
      if (parsed.spans.length === 0) warnings.push("no spans received (sampled out or empty export)");
      return {
        accepted: false,
        duplicateBatch: allDuplicate,
        scope: claims,
        mappingVersion: OTLP_MAPPING_VERSION,
        producer: this.producer,
        spanCount: parsedSpanCount,
        acceptedSpans: 0,
        duplicateSpans,
        overlappingDeduplicated: 0,
        rejectedSpans,
        traceIds: [],
        warnings: [...new Set(warnings)],
        losses: ["no new OTLP spans were accepted; no ATIF v2 evidence was produced"],
        coverage: {
          trajectory: "unavailable",
          events: "unavailable",
          model_calls: "unavailable",
          tools: "unavailable",
          tokens: "unavailable",
          cost: "unavailable",
        },
        metrics: emptyMetrics,
        mappedSpans: [],
      };
    }

    const classified = fresh.map((span) => classifySpan(span));
    const unclassified = classified.filter((entry) => entry.kind === "unclassified");
    for (const entry of unclassified) {
      warnings.push(
        `span ${entry.span.traceId}:${entry.span.spanId} (${entry.span.name}) left unclassified: ${entry.reason}`,
      );
    }

    // Deduplicate overlapping instrumentation by stable provider IDs. Provider
    // semantic-convention spans take precedence over framework duplicates.
    const overlapDropped = new Set<string>();
    const dedupeGroup = (
      entries: ClassifiedSpan[],
      idOf: (entry: ClassifiedSpan) => string | undefined,
      kindLabel: string,
    ): ClassifiedSpan[] => {
      const best = new Map<string, ClassifiedSpan>();
      const dropped = new Set<string>();
      for (const entry of entries) {
        const id = idOf(entry);
        if (!id) continue;
        const current = best.get(id);
        if (!current) {
          best.set(id, entry);
          continue;
        }
        const better =
          entry.precedence > current.precedence ||
          (entry.precedence === current.precedence &&
            (entry.span.startTimeMs ?? 0) < (current.span.startTimeMs ?? 0));
        const loser = better ? current : entry;
        const loserKey = `${loser.span.traceId}:${loser.span.spanId}`;
        dropped.add(loserKey);
        overlapDropped.add(loserKey);
        warnings.push(
          `deduplicated overlapping ${kindLabel} instrumentation for id ${id} (kept span ${(better ? entry : current).span.spanId})`,
        );
        if (better) best.set(id, entry);
      }
      return entries.filter((entry) => {
        const id = idOf(entry);
        const key = `${entry.span.traceId}:${entry.span.spanId}`;
        if (dropped.has(key)) return false;
        if (!id) return true;
        return best.get(id) === entry;
      });
    };
    const modelEntries = dedupeGroup(
      classified.filter((entry) => entry.kind === "model"),
      (entry) => entry.responseId,
      "model",
    );
    const toolEntries = dedupeGroup(
      classified.filter((entry) => entry.kind === "tool"),
      (entry) => entry.toolCallId,
      "tool",
    );
    const agentEntries = classified.filter((entry) => entry.kind === "agent");
    const used = [...modelEntries, ...toolEntries, ...agentEntries];
    const overlappingDeduplicated = overlapDropped.size;
    const acceptedSpans = used.length;
    const traceIds = [...new Set(used.map((entry) => entry.span.traceId))].sort();
    const mappedSpans: OtlpMappedSpanSummary[] = used
      .map((entry) => ({
        traceId: entry.span.traceId,
        spanId: entry.span.spanId,
        ...(entry.span.parentSpanId ? { parentSpanId: entry.span.parentSpanId } : {}),
        name: entry.span.name,
        kind: entry.kind,
        ...(entry.operation ? { operation: entry.operation } : {}),
      }))
      .concat(
        unclassified.map((entry) => ({
          traceId: entry.span.traceId,
          spanId: entry.span.spanId,
          ...(entry.span.parentSpanId ? { parentSpanId: entry.span.parentSpanId } : {}),
          name: entry.span.name,
          kind: "unclassified" as const,
          ...(entry.reason ? { reason: entry.reason } : {}),
        })),
      )
      .sort((a, b) => a.traceId.localeCompare(b.traceId) || a.spanId.localeCompare(b.spanId));

    // Incomplete parent references are visible coverage warnings, not guesses.
    const allSpanIdsByTrace = new Map<string, Set<string>>();
    for (const entry of classified) {
      const set = allSpanIdsByTrace.get(entry.span.traceId) ?? new Set<string>();
      set.add(entry.span.spanId);
      allSpanIdsByTrace.set(entry.span.traceId, set);
    }
    let incompleteParentRefs = 0;
    for (const entry of used) {
      if (!entry.span.parentSpanId) continue;
      if (!allSpanIdsByTrace.get(entry.span.traceId)?.has(entry.span.parentSpanId)) {
        incompleteParentRefs += 1;
      }
    }
    if (incompleteParentRefs > 0) {
      warnings.push(`${incompleteParentRefs} span(s) reference a parent span missing from the batch`);
    }

    let anyContent = false;
    let contentMissing = 0;
    for (const entry of [...modelEntries, ...toolEntries]) {
      const text = contentOf(entry.span, entry.kind);
      if (text !== undefined) anyContent = true;
      else contentMissing += 1;
    }
    if (!anyContent) {
      warnings.push("span content capture is disabled or absent; message fields are unavailable");
    } else if (contentMissing > 0) {
      warnings.push(`${contentMissing} span(s) omitted content attributes while others included them`);
    }

    const modelFailures = modelEntries.filter((entry) => isErrorSpan(entry.span)).length;
    const toolFailures = toolEntries.filter((entry) => isErrorSpan(entry.span)).length;
    const usageByModel = new Map<string, SpanUsage>();
    for (const entry of modelEntries) {
      usageByModel.set(`${entry.span.traceId}:${entry.span.spanId}`, spanUsage(entry.span));
    }
    const modelsWithUsage = modelEntries.filter((entry) => {
      const usage = usageByModel.get(`${entry.span.traceId}:${entry.span.spanId}`)!;
      return usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.totalTokens !== undefined;
    });
    const allModelsHaveUsage = modelEntries.length === 0 || modelsWithUsage.length === modelEntries.length;
    const sum = (values: Array<number | undefined>): number | undefined => {
      let total = 0;
      let seen = false;
      for (const value of values) {
        if (value !== undefined) {
          total += value;
          seen = true;
        }
      }
      return seen ? total : undefined;
    };
    const usageList = modelEntries.map((entry) => usageByModel.get(`${entry.span.traceId}:${entry.span.spanId}`)!);
    const inputTokens = sum(usageList.map((usage) => usage.inputTokens));
    const outputTokens = sum(usageList.map((usage) => usage.outputTokens));
    const cacheReadTokens = sum(usageList.map((usage) => usage.cacheReadTokens));
    const cacheWriteTokens = sum(usageList.map((usage) => usage.cacheWriteTokens));
    const reasoningTokens = sum(usageList.map((usage) => usage.reasoningTokens));
    const totalTokens = inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : sum(usageList.map((usage) => usage.totalTokens));
    const costUsd = sum(usageList.map((usage) => usage.costUsd));
    const costSources = [...new Set(usageList.map((usage) => usage.costSource).filter((value): value is string => Boolean(value)))];
    const costAllPresent = modelEntries.length > 0 && usageList.every((usage) => usage.costUsd !== undefined);
    let traceStartMs: number | undefined;
    let traceEndMs: number | undefined;
    for (const entry of used) {
      if (entry.span.startTimeMs !== undefined) {
        traceStartMs = traceStartMs === undefined ? entry.span.startTimeMs : Math.min(traceStartMs, entry.span.startTimeMs);
      }
      if (entry.span.endTimeMs !== undefined) {
        traceEndMs = traceEndMs === undefined ? entry.span.endTimeMs : Math.max(traceEndMs, entry.span.endTimeMs);
      }
    }
    const metrics: OtlpMappedMetrics = {
      modelAttempts: modelEntries.length,
      modelFailures,
      toolCalls: toolEntries.length,
      toolFailures,
      agentSpans: agentEntries.length,
      unclassifiedSpans: unclassified.length,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(costUsd !== undefined && costAllPresent ? { costUsd } : {}),
      ...(costAllPresent && costSources.length === 1 ? { costSource: costSources[0] } : {}),
      ...(traceStartMs !== undefined && traceEndMs !== undefined && traceEndMs >= traceStartMs
        ? { durationMs: traceEndMs - traceStartMs }
        : {}),
    };

    const coverage: Record<string, AtifV2CoverageState> = {
      trajectory: parsedSpanCount > 0 ? (incompleteParentRefs > 0 || unclassified.length > 0 ? "partial" : "reported") : "unavailable",
      events: parsedSpanCount > 0 ? (incompleteParentRefs > 0 || unclassified.length > 0 ? "partial" : "reported") : "unavailable",
      model_calls: modelEntries.length > 0 ? "reported" : "unavailable",
      tools: toolEntries.length > 0 ? "reported" : "measured",
      tokens: modelEntries.length === 0 ? "unavailable" : allModelsHaveUsage ? "reported" : "partial",
      cost: costAllPresent ? "reported" : costUsd !== undefined ? "partial" : "unavailable",
      messages: anyContent ? (contentMissing > 0 ? "partial" : "reported") : "unavailable",
    };
    if (incompleteParentRefs > 0) coverage.parents = "partial";

    const evidenceRuns: AtifV2RunEvidence[] = [];
    const identityStates: AtifV2CoverageState[] = [];
    const warningsForEvidence = [...new Set(warnings)];
    for (const traceId of traceIds) {
      const traceModels = modelEntries
        .filter((entry) => entry.span.traceId === traceId)
        .sort((a, b) => (a.span.startTimeMs ?? 0) - (b.span.startTimeMs ?? 0) || a.span.spanId.localeCompare(b.span.spanId));
      const traceTools = toolEntries
        .filter((entry) => entry.span.traceId === traceId)
        .sort((a, b) => (a.span.startTimeMs ?? 0) - (b.span.startTimeMs ?? 0) || a.span.spanId.localeCompare(b.span.spanId));
      const traceAgents = agentEntries
        .filter((entry) => entry.span.traceId === traceId)
        .sort((a, b) => (a.span.startTimeMs ?? 0) - (b.span.startTimeMs ?? 0) || a.span.spanId.localeCompare(b.span.spanId));
      const rootAgent =
        traceAgents.find((entry) => !entry.span.parentSpanId) ?? traceAgents[0];
      const agentNameAttr = rootAgent
        ? attrString(rootAgent.span, "gen_ai.agent.name", "agent.name", "openinference.agent.name")
        : undefined;
      const serviceName = rootAgent?.span.serviceName ?? traceModels[0]?.span.serviceName;
      const agentName = agentNameAttr ?? serviceName ?? "unknown-agent";
      if (!agentNameAttr) {
        warningsForEvidence.push(
          `trace ${traceId}: agent identity attribute unavailable; ${serviceName ? `using telemetry service.name ${serviceName}` : "using unknown-agent"}`,
        );
      }
      const agentVersion = rootAgent
        ? attrString(rootAgent.span, "gen_ai.agent.version", "agent.version", "service.version")
        : undefined;
      const modelName =
        traceModels.map((entry) => attrString(entry.span, "gen_ai.response.model", "gen_ai.request.model", "llm.model_name")).find(Boolean) ??
        undefined;
      const modelProvider =
        traceModels.map((entry) => attrString(entry.span, "gen_ai.provider.name", "gen_ai.system", "llm.provider")).find(Boolean) ??
        undefined;
      const rootError = rootAgent && isErrorSpan(rootAgent.span);
      const traceToolsByParent = new Map<string, ClassifiedSpan[]>();
      for (const tool of traceTools) {
        if (!tool.span.parentSpanId) continue;
        const list = traceToolsByParent.get(tool.span.parentSpanId) ?? [];
        list.push(tool);
        traceToolsByParent.set(tool.span.parentSpanId, list);
      }
      const attachedToolIds = new Set<string>();
      const steps: AtifV2BuildStepInput[] = [];
      const promptText = (() => {
        const candidates: string[] = [];
        for (const entry of [...traceAgents, ...traceModels]) {
          const raw = attr(entry.span, "gen_ai.input.messages", "gen_ai.prompt", "llm.input_messages", "input.value", "evals.input");
          const text = parseContent(raw);
          if (text) candidates.push(redactText(text, this.redaction));
        }
        return candidates[0];
      })();
      if (promptText) {
        steps.push({
          source: "user",
          ...(traceStartMs !== undefined ? { timestamp: new Date(traceStartMs).toISOString() } : {}),
          text: promptText,
          extensions: {
            "com.evals.otlp": {
              traceId,
              role: "input",
            },
          },
        });
      }
      const toAction = (tool: ClassifiedSpan): AtifV2BuildActionInput => {
        attachedToolIds.add(`${tool.span.traceId}:${tool.span.spanId}`);
        const callId = tool.toolCallId ?? tool.span.spanId;
        const rawArgs = attr(tool.span, "gen_ai.tool.arguments", "tool.parameters", "tool.input", "input.value", "evals.tool.arguments");
        const parsedArgs = parseJsonOrValue(rawArgs);
        const args = redactObject(isRecord(parsedArgs) ? parsedArgs : parsedArgs !== undefined ? { value: parsedArgs } : {}, this.redaction) as JsonObject;
        const rawOutput = attr(tool.span, "gen_ai.tool.output", "tool.output", "output.value", "evals.tool.output");
        const parsedOutput = parseJsonOrValue(rawOutput);
        const output = parsedOutput !== undefined
          ? (redactObject(parsedOutput, this.redaction) as JsonValue)
          : undefined;
        const outputText = typeof output === "string" ? output : output !== undefined ? JSON.stringify(output) : undefined;
        const errored = isErrorSpan(tool.span) || attrBool(tool.span, "evals.tool.denied", "gen_ai.tool.denied") === true;
        const denied = attrBool(tool.span, "evals.tool.denied", "gen_ai.tool.denied") === true;
        const message = errorMessageOf(tool.span) ?? (denied ? "tool call denied" : undefined);
        return {
          actionId: callId,
          name: attrString(tool.span, "gen_ai.tool.name", "tool.name", "openinference.tool.name") ?? tool.span.name,
          type: "tool",
          arguments: args,
          ...(output !== undefined ? { output } : {}),
          errored,
          ...(errored
            ? {
                error: {
                  code: denied ? "TOOL_DENIED" : "TOOL_ERROR",
                  message: redactText(message ?? `tool ${tool.span.name} failed`, this.redaction),
                },
              }
            : {}),
          ...(tool.span.startTimeMs !== undefined ? { startTime: new Date(tool.span.startTimeMs).toISOString() } : {}),
          ...(tool.span.endTimeMs !== undefined ? { endTime: new Date(tool.span.endTimeMs).toISOString() } : {}),
          extensions: {
            "com.evals.otlp": {
              traceId: tool.span.traceId,
              spanId: tool.span.spanId,
              ...(tool.span.parentSpanId ? { parentSpanId: tool.span.parentSpanId } : {}),
              ...(tool.span.scopeName ? { scopeName: tool.span.scopeName } : {}),
              ...(tool.span.links.length > 0
                ? { links: tool.span.links as unknown as JsonObject[] }
                : {}),
              ...(outputText && output === undefined ? { outputText: redactText(outputText, this.redaction) } : {}),
            },
          },
        };
      };
      const buildModelStep = (entry: ClassifiedSpan): AtifV2BuildStepInput => {
        const usage = usageByModel.get(`${entry.span.traceId}:${entry.span.spanId}`) ?? {};
        const actionEntries = (traceToolsByParent.get(entry.span.spanId) ?? []).filter(
          (tool) => !attachedToolIds.has(`${tool.span.traceId}:${tool.span.spanId}`),
        );
        const actions = actionEntries.map(toAction);
        const rawOutput = attr(entry.span, "gen_ai.output.messages", "gen_ai.completion", "llm.output_messages", "output.value", "evals.output");
        const text = parseContent(rawOutput);
        const errored = isErrorSpan(entry.span);
        const error = errorMessageOf(entry.span);
        const spanModel = attrString(entry.span, "gen_ai.response.model", "gen_ai.request.model", "llm.model_name");
        const spanProvider = attrString(entry.span, "gen_ai.provider.name", "gen_ai.system", "llm.provider");
        return {
          source: "agent",
          ...(entry.span.startTimeMs !== undefined ? { timestamp: new Date(entry.span.startTimeMs).toISOString() } : {}),
          ...(entry.span.endTimeMs !== undefined ? { endTime: new Date(entry.span.endTimeMs).toISOString() } : {}),
          ...(text ? { text: redactText(text, this.redaction) } : {}),
          ...(spanModel || spanProvider
            ? { model: { ...(spanModel ? { name: spanModel } : {}), ...(spanProvider ? { provider: spanProvider } : {}) } }
            : {}),
          ...(actions.length > 0 ? { actions } : {}),
          metrics: {
            ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
            ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
            ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
            ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
            ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
            ...(usage.costUsd !== undefined
              ? { costUsd: usage.costUsd, costSource: usage.costSource ?? "reported" }
              : {}),
            ...(usage.timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs: usage.timeToFirstTokenMs } : {}),
            ...(entry.span.durationMs !== undefined ? { durationMs: entry.span.durationMs } : {}),
            ...(entry.responseId ? { responseId: entry.responseId } : {}),
          },
          ...(errored ? { error: { code: "MODEL_ERROR", message: redactText(error ?? "model span failed", this.redaction) }, stopReason: "errored" } : { stopReason: actions.length > 0 ? "tools" : "completed" }),
          modelCalls: 1,
          extensions: {
            "com.evals.otlp": {
              traceId: entry.span.traceId,
              spanId: entry.span.spanId,
              ...(entry.span.parentSpanId ? { parentSpanId: entry.span.parentSpanId } : {}),
              ...(entry.span.scopeName ? { scopeName: entry.span.scopeName } : {}),
              ...(entry.operation ? { operation: entry.operation } : {}),
              ...(entry.span.links.length > 0
                ? { links: entry.span.links as unknown as JsonObject[] }
                : {}),
              usageSource: "span_attributes",
            },
          },
        };
      };
      const modelStepEntries = new Map<string, AtifV2BuildStepInput>();
      for (const entry of traceModels) {
        const step = buildModelStep(entry);
        modelStepEntries.set(`${entry.span.traceId}:${entry.span.spanId}`, step);
        steps.push(step);
      }
      // Orphan tool spans (parent is an agent span or absent) become tool-only
      // steps and never fabricate a model call.
      for (const tool of traceTools) {
        if (attachedToolIds.has(`${tool.span.traceId}:${tool.span.spanId}`)) continue;
        if (tool.span.parentSpanId && modelStepEntries.has(`${tool.span.traceId}:${tool.span.parentSpanId}`)) {
          continue;
        }
        const action = toAction(tool);
        steps.push({
          source: "agent",
          ...(tool.span.startTimeMs !== undefined ? { timestamp: new Date(tool.span.startTimeMs).toISOString() } : {}),
          ...(tool.span.endTimeMs !== undefined ? { endTime: new Date(tool.span.endTimeMs).toISOString() } : {}),
          actions: [action],
          modelCalls: 0,
          stopReason: "tools",
          extensions: {
            "com.evals.otlp": {
              traceId: tool.span.traceId,
              spanId: tool.span.spanId,
              ...(tool.span.parentSpanId ? { parentSpanId: tool.span.parentSpanId } : {}),
              toolOnlyStep: true,
            },
          },
        });
      }
      if (traceAgents.length > 1) {
        // Nested/child agent spans are preserved as visible step extensions
        // rather than guessed as separate model calls.
        for (const agent of traceAgents) {
          if (agent === rootAgent) continue;
          steps.push({
            source: "agent",
            ...(agent.span.startTimeMs !== undefined ? { timestamp: new Date(agent.span.startTimeMs).toISOString() } : {}),
            ...(agent.span.endTimeMs !== undefined ? { endTime: new Date(agent.span.endTimeMs).toISOString() } : {}),
            modelCalls: 0,
            extensions: {
              "com.evals.otlp.agent": {
                traceId: agent.span.traceId,
                spanId: agent.span.spanId,
                ...(agent.span.parentSpanId ? { parentSpanId: agent.span.parentSpanId } : {}),
                ...(attrString(agent.span, "gen_ai.agent.name", "agent.name")
                  ? { name: attrString(agent.span, "gen_ai.agent.name", "agent.name") }
                  : {}),
              },
            },
          });
        }
      }
      steps.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? "") || (a.extensions?.["com.evals.otlp"]?.spanId as string ?? "").localeCompare(b.extensions?.["com.evals.otlp"]?.spanId as string ?? ""));
      const traceStepMetrics = traceModels.map((entry) => usageByModel.get(`${entry.span.traceId}:${entry.span.spanId}`)!);
      const traceSum = (pick: (usage: SpanUsage) => number | undefined) => sum(traceStepMetrics.map(pick));
      const traceInput = traceSum((usage) => usage.inputTokens);
      const traceOutput = traceSum((usage) => usage.outputTokens);
      const traceCacheRead = traceSum((usage) => usage.cacheReadTokens);
      const traceCacheWrite = traceSum((usage) => usage.cacheWriteTokens);
      const traceReasoning = traceSum((usage) => usage.reasoningTokens);
      const traceCost = traceSum((usage) => usage.costUsd);
      const traceAllCost = traceModels.length > 0 && traceStepMetrics.every((usage) => usage.costUsd !== undefined);
      const traceStart = [...traceModels, ...traceTools, ...traceAgents]
        .map((entry) => entry.span.startTimeMs)
        .filter((value): value is number => value !== undefined)
        .sort((a, b) => a - b)[0];
      const traceEnd = [...traceModels, ...traceTools, ...traceAgents]
        .map((entry) => entry.span.endTimeMs)
        .filter((value): value is number => value !== undefined)
        .sort((a, b) => b - a)[0];
      const traceDuration = traceStart !== undefined && traceEnd !== undefined && traceEnd >= traceStart
        ? traceEnd - traceStart
        : undefined;
      const traceTokensCoverage: AtifV2CoverageState =
        traceModels.length === 0
          ? "unavailable"
          : traceModels.every((entry) => {
              const usage = usageByModel.get(`${entry.span.traceId}:${entry.span.spanId}`)!;
              return usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.totalTokens !== undefined;
            })
            ? "reported"
            : "partial";
      const traceContentCount = [...traceModels, ...traceTools].filter((entry) => contentOf(entry.span, entry.kind) !== undefined).length;
      const traceCoverage: Partial<Record<string, AtifV2CoverageState>> = {
        trajectory: incompleteParentRefs > 0 || unclassified.length > 0 ? "partial" : "reported",
        events: incompleteParentRefs > 0 || unclassified.length > 0 ? "partial" : "reported",
        model_calls: traceModels.length > 0 ? "reported" : "unavailable",
        tools: traceTools.length > 0 ? "reported" : "measured",
        tokens: traceTokensCoverage,
        cost: traceAllCost ? "reported" : traceCost !== undefined ? "partial" : "unavailable",
        messages: traceContentCount > 0
          ? traceContentCount === traceModels.length + traceTools.length
            ? "reported"
            : "partial"
          : "unavailable",
        identity: agentNameAttr ? "reported" : serviceName ? "partial" : "unavailable",
      };
      identityStates.push(agentNameAttr ? "reported" : serviceName ? "partial" : "unavailable");
      const traceProducer = this.producer;
      const traceEvidence = buildAtifV2EvidenceFromSession(
        {
          sessionId: traceId,
          trajectoryId: traceId,
          createdTime: capturedAt,
          agent: {
            name: agentName,
            ...(agentVersion ? { version: agentVersion } : {}),
            ...(modelName || modelProvider
              ? { model: { ...(modelName ? { name: modelName } : {}), ...(modelProvider ? { provider: modelProvider } : {}) } }
              : {}),
          },
          status: rootError ? "failed" : "completed",
          ...(traceStart !== undefined ? { startTime: new Date(traceStart).toISOString() } : {}),
          ...(traceEnd !== undefined ? { endTime: new Date(traceEnd).toISOString() } : {}),
          steps,
          finalMetrics: {
            modelCalls: traceModels.length,
            ...(traceInput !== undefined ? { inputTokens: traceInput } : {}),
            ...(traceOutput !== undefined ? { outputTokens: traceOutput } : {}),
            ...(traceCacheRead !== undefined ? { cacheReadTokens: traceCacheRead } : {}),
            ...(traceCacheWrite !== undefined ? { cacheWriteTokens: traceCacheWrite } : {}),
            ...(traceReasoning !== undefined ? { reasoningTokens: traceReasoning } : {}),
            ...(traceCost !== undefined && traceAllCost ? { costUsd: traceCost } : {}),
            ...(traceAllCost && costSources.length === 1 ? { costSource: costSources[0] } : {}),
            ...(traceDuration !== undefined ? { durationMs: traceDuration } : {}),
          },
          extensions: {
            "com.evals.otlp": {
              mappingVersion: OTLP_MAPPING_VERSION,
              traceId,
              ...(rootAgent ? { rootSpanId: rootAgent.span.spanId } : {}),
              ...(rootAgent?.span.links.length
                ? { rootLinks: rootAgent.span.links as unknown as JsonObject[] }
                : {}),
              ...(modelEntries.length > 0 ? { modelSpanIds: modelEntries.map((entry) => entry.span.spanId) } : {}),
              ...(toolEntries.length > 0 ? { toolSpanIds: toolEntries.map((entry) => entry.span.spanId) } : {}),
              unclassifiedSpanIds: unclassified.map((entry) => entry.span.spanId),
            },
          },
        },
        {
          producer: traceProducer,
          runId: traceId,
          sessionId: traceId,
          capturedAt,
          captureMode: "import",
          warnings: warningsForEvidence,
          losses: lossesForEvidence({
            unclassified: unclassified.length,
            incompleteParentRefs,
            contentMissing,
            allModelsHaveUsage,
            costAllPresent,
          }),
          coverage: traceCoverage,
        },
      );
      for (const document of traceEvidence.evidence.runs[0]?.documents ?? []) {
        const validation = validateAtifV2Ndjson(document.ndjson);
        if (!validation.valid) {
          throw new OtlpIngestError(
            `OTLP ATIF v2 mapping produced invalid ${document.format} document: ${validation.issues
              .slice(0, 2)
              .map((issue) => `line ${issue.line}: ${issue.message}`)
              .join("; ")}`,
            "OTLP_MAPPING_INVALID",
            500,
          );
        }
      }
      evidenceRuns.push({
        ...traceEvidence.evidence.runs[0]!,
        warnings: warningsForEvidence,
      });
    }

    const losses = lossesForEvidence({
      unclassified: unclassified.length,
      incompleteParentRefs,
      contentMissing,
      allModelsHaveUsage,
      costAllPresent,
    });
    const mergedCoverage: Record<string, AtifV2CoverageState> = {
      ...coverage,
      ...(identityStates.length > 0 ? { identity: combineCoverageStates(identityStates) } : {}),
    };
    const evidence: AtifV2Evidence = {
      schemaVersion: ATIF_V2_SCHEMA_VERSION,
      source: "converted",
      captureMode: "import",
      producer: this.producer,
      capturedAt,
      runs: evidenceRuns,
      coverage: mergedCoverage,
      warnings: [...new Set(warnings)],
      ...(losses.length > 0 ? { losses } : {}),
    };
    return {
      accepted: true,
      duplicateBatch: false,
      scope: claims,
      mappingVersion: OTLP_MAPPING_VERSION,
      producer: this.producer,
      spanCount: parsedSpanCount,
      acceptedSpans,
      duplicateSpans,
      overlappingDeduplicated,
      rejectedSpans,
      traceIds,
      warnings: [...new Set(warnings)],
      losses,
      coverage: mergedCoverage,
      metrics,
      mappedSpans,
      evidence,
    };
  }
}

// Helper placeholder methods kept below for readability of the ingest flow.
function lossesForEvidence(input: {
  unclassified: number;
  incompleteParentRefs: number;
  contentMissing: number;
  allModelsHaveUsage: boolean;
  costAllPresent: boolean;
}): string[] {
  const losses: string[] = [];
  if (input.unclassified > 0) {
    losses.push(`${input.unclassified} span(s) had no recognized operation attributes and were preserved as unclassified`);
  }
  if (input.incompleteParentRefs > 0) {
    losses.push(`${input.incompleteParentRefs} span parent reference(s) pointed outside the batch`);
  }
  if (input.contentMissing > 0) {
    losses.push(`${input.contentMissing} span(s) omitted content capture`);
  }
  if (!input.allModelsHaveUsage) {
    losses.push("some model spans lacked token usage attributes; token totals are partial");
  }
  if (!input.costAllPresent) {
    losses.push("cost was absent on one or more model spans; cost is unavailable as a complete total");
  }
  return losses;
}

function contentOf(span: NormalizedOtlpSpan, kind: SpanOperation): string | undefined {
  if (kind === "tool") {
    const raw = attr(span, "gen_ai.tool.arguments", "tool.parameters", "tool.input", "input.value", "gen_ai.tool.output", "tool.output", "output.value", "evals.tool.arguments", "evals.tool.output");
    return parseContent(raw);
  }
  const raw = attr(span, "gen_ai.output.messages", "gen_ai.completion", "llm.output_messages", "output.value", "evals.output", "gen_ai.input.messages", "gen_ai.prompt", "input.value", "evals.input");
  return parseContent(raw);
}

