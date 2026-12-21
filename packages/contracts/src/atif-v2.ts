import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import type { JsonObject, JsonValue } from "./index.js";
import { ATIF_V2_SCHEMA_SOURCES } from "./atif-v2-schemas.js";

export const ATIF_V2_SCHEMA_VERSION = "ATIF-v2.0" as const;
export const ATIF_V2_MEDIA_TYPE = "application/x-ndjson" as const;

let compiled: ValidateFunction | undefined;

function compiledValidator(): ValidateFunction {
  if (compiled) return compiled;
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: true });
  ajv.addFormat("date-time", (value: string) =>
    /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/.test(value) &&
    !Number.isNaN(Date.parse(value)),
  );
  ajv.addSchema(ATIF_V2_SCHEMA_SOURCES.commonDefs);
  ajv.addSchema(ATIF_V2_SCHEMA_SOURCES.canonicalActions);
  ajv.addSchema(ATIF_V2_SCHEMA_SOURCES.record);
  const validator = ajv.getSchema(
    "https://atif.dev/schema/v2.0/atif-record.schema.json",
  );
  if (!validator) throw new Error("pinned ATIF v2 schema failed to compile");
  compiled = validator;
  return validator;
}

function schemaIssuesFor(
  errors: ErrorObject[] | null | undefined,
): Array<{ path: string; message: string }> {
  return (errors ?? []).map((error) => ({
    path: error.instancePath || "$",
    message: `${error.message ?? "schema violation"}${
      error.params && "additionalProperty" in error.params
        ? ` (${String((error.params as { additionalProperty?: unknown }).additionalProperty)})`
        : ""
    }`,
  }));
}

/** Validate a single ATIF v2 record against the pinned official JSON Schema. */
export function validateAtifV2Record(
  record: unknown,
): Array<{ path: string; message: string }> {
  const validate = compiledValidator();
  if (validate(record)) return [];
  return schemaIssuesFor(validate.errors);
}

export type AtifV2Timestamp = string;
export type AtifV2Extensions = Record<string, Record<string, unknown>>;

export interface AtifV2DocumentMeta {
  schema_version: typeof ATIF_V2_SCHEMA_VERSION;
  document_type: "events" | "trajectories";
  create_time?: AtifV2Timestamp;
  manifest?: Record<string, unknown>;
  extensions?: AtifV2Extensions;
}

export interface AtifV2MetaRecord {
  type: "meta";
  meta: AtifV2DocumentMeta;
}

export interface AtifV2TrajectoryEvent {
  event_id: string;
  timestamp: AtifV2Timestamp;
  seq?: number;
  response_id?: string;
  branch?: Record<string, unknown>;
  session?: Record<string, unknown>;
  trajectory?: Record<string, unknown>;
  step?: Record<string, unknown>;
  action?: Record<string, unknown>;
  extensions?: AtifV2Extensions;
}

export interface AtifV2EventRecord {
  type: "event";
  session_id?: string;
  trajectory_id?: string;
  event: AtifV2TrajectoryEvent;
}

export interface AtifV2SessionRecord {
  type: "session";
  session_id: string;
  session: Record<string, unknown>;
}

export interface AtifV2TrajectoryRecord {
  type: "trajectory";
  session_id?: string;
  trajectory_id: string;
  trajectory: Record<string, unknown>;
}

export interface AtifV2StepRecord {
  type: "step";
  session_id?: string;
  trajectory_id: string;
  step: Record<string, unknown>;
}

export interface AtifV2ExtensionRecord {
  type: "extension";
  session_id?: string;
  trajectory_id?: string;
  extension: {
    namespace: string;
    data: Record<string, unknown>;
  };
}

export type AtifV2Record =
  | AtifV2MetaRecord
  | AtifV2EventRecord
  | AtifV2SessionRecord
  | AtifV2TrajectoryRecord
  | AtifV2StepRecord
  | AtifV2ExtensionRecord;

export interface AtifV2ParseIssue {
  line: number;
  message: string;
}

export interface AtifV2SchemaIssue extends AtifV2ParseIssue {
  path: string;
}

export interface AtifV2ParseResult {
  records: AtifV2Record[];
  issues: AtifV2ParseIssue[];
  schemaVersion?: string;
  documentType?: "events" | "trajectories";
}

export interface AtifV2ValidationResult {
  valid: boolean;
  schemaVersion: typeof ATIF_V2_SCHEMA_VERSION;
  documentType?: "events" | "trajectories";
  records: AtifV2Record[];
  schemaIssues: AtifV2SchemaIssue[];
  semanticIssues: AtifV2ParseIssue[];
  warnings: AtifV2ParseIssue[];
  issues: Array<AtifV2ParseIssue | AtifV2SchemaIssue>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);
  return `{${entries.join(",")}}`;
}

const DOCUMENT_TYPES = new Set(["events", "trajectories"]);
const EVENTS_TYPES = new Set(["meta", "event", "extension"]);
const TRAJECTORIES_TYPES = new Set(["meta", "session", "trajectory", "step", "extension"]);

/**
 * Parses an ATIF v2 NDJSON document and validates structural/envelope
 * semantics without applying the JSON Schema. Unknown optional fields are
 * tolerated here, matching ATIF's lenient-reader rules.
 */
export function parseAtifV2Ndjson(text: string): AtifV2ParseResult {
  const records: AtifV2Record[] = [];
  const issues: AtifV2ParseIssue[] = [];
  let schemaVersion: string | undefined;
  let documentType: "events" | "trajectories" | undefined;
  const lines = text.split(/\r?\n/);
  let seenRecord = false;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!.trim();
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      issues.push({
        line: index + 1,
        message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      issues.push({ line: index + 1, message: "record must be an object with a string type" });
      continue;
    }
    if (!seenRecord) {
      seenRecord = true;
      if (parsed.type !== "meta" || !isRecord(parsed.meta)) {
        issues.push({ line: index + 1, message: "line 1 must be a meta record" });
      } else {
        if (parsed.meta.schema_version !== ATIF_V2_SCHEMA_VERSION) {
          issues.push({
            line: index + 1,
            message: `unsupported ATIF schema_version ${String(parsed.meta.schema_version)}`,
          });
        }
        schemaVersion = typeof parsed.meta.schema_version === "string" ? parsed.meta.schema_version : undefined;
        if (parsed.meta.document_type === "events" || parsed.meta.document_type === "trajectories") {
          documentType = parsed.meta.document_type;
        } else {
          issues.push({
            line: index + 1,
            message: `invalid document_type ${String(parsed.meta.document_type)}`,
          });
        }
      }
    } else if (parsed.type === "meta") {
      issues.push({ line: index + 1, message: "only line 1 may be a meta record" });
    }
    records.push(parsed as unknown as AtifV2Record);
  }
  if (!seenRecord) {
    issues.push({ line: 1, message: "document is empty" });
  }
  if (documentType) {
    const allowed = documentType === "events" ? EVENTS_TYPES : TRAJECTORIES_TYPES;
    for (const record of records) {
      if (!allowed.has(record.type)) {
        issues.push({
          line: 1,
          message: `record type ${record.type} is not valid in ${documentType === "events" ? "an" : "a"} ${documentType} document`,
        });
      }
    }
  }
  return {
    records,
    issues,
    ...(schemaVersion ? { schemaVersion } : {}),
    ...(documentType ? { documentType } : {}),
  };
}

export interface AtifV2ValidateOptions {
  /**
   * Accept `ATIF-v2.x` minor versions and unknown optional envelope fields.
   * Defaults to true for lenient reading. When false, the pinned v2.0 schema
   * is enforced exactly. Major versions and document invariants are always
   * enforced.
   */
  lenient?: boolean;
}

interface ParsedLine {
  line: number;
  value: unknown;
}

/**
 * Validate an ATIF v2 NDJSON document against envelope semantics and the
 * pinned official ATIF v2.0 JSON Schema (2020-12). JSON Schema compilation is
 * provided by `@kasitek/evals-contracts` runtime dependency `ajv`.
 */
export function validateAtifV2Ndjson(
  text: string,
  options: AtifV2ValidateOptions = {},
): AtifV2ValidationResult {
  const lenient = options.lenient ?? true;
  const lines = text.split(/\r?\n/);
  const records: AtifV2Record[] = [];
  const semanticIssues: AtifV2ParseIssue[] = [];
  const warnings: AtifV2ParseIssue[] = [];
  const schemaIssues: AtifV2SchemaIssue[] = [];
  const parsedLines: ParsedLine[] = [];
  let documentType: "events" | "trajectories" | undefined;
  let schemaVersion = ATIF_V2_SCHEMA_VERSION as string;
  let seenMeta = false;
  let physicalRecords = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!.trim();
    if (!raw) continue;
    const line = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      schemaIssues.push({
        line,
        path: "$",
        message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    physicalRecords += 1;
    parsedLines.push({ line, value: parsed });
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      schemaIssues.push({ line, path: "$", message: "record must be an object with a string type" });
      continue;
    }
    if (!seenMeta) {
      seenMeta = true;
      const meta = isRecord(parsed.meta) ? parsed.meta : undefined;
      if (parsed.type !== "meta" || !meta) {
        schemaIssues.push({ line, path: "$", message: "line 1 must be a meta record" });
      } else {
        if (typeof meta.schema_version !== "string") {
          schemaIssues.push({ line, path: "$.meta.schema_version", message: "schema_version is required" });
        } else {
          schemaVersion = meta.schema_version;
          const supported = lenient
            ? /^ATIF-v2\.\d+$/.test(meta.schema_version)
            : meta.schema_version === ATIF_V2_SCHEMA_VERSION;
          if (!supported) {
            semanticIssues.push({
              line,
              message: `unsupported ATIF schema_version ${meta.schema_version}`,
            });
          }
        }
        if (meta.document_type === "events" || meta.document_type === "trajectories") {
          documentType = meta.document_type;
        } else {
          semanticIssues.push({
            line,
            message: `invalid document_type ${String(meta.document_type)}`,
          });
        }
      }
    } else if (parsed.type === "meta") {
      semanticIssues.push({ line, message: "only line 1 may be a meta record" });
    }
    records.push(parsed as unknown as AtifV2Record);
  }
  if (physicalRecords === 0) {
    semanticIssues.push({ line: 1, message: "document is empty" });
  }

  const allowed = documentType === "events" ? EVENTS_TYPES : documentType === "trajectories" ? TRAJECTORIES_TYPES : undefined;
  if (allowed) {
    for (const record of records) {
      if (!allowed.has(record.type)) {
        semanticIssues.push({
          line: 1,
          message: `record type ${record.type} is not valid in ${documentType === "events" ? "an" : "a"} ${documentType} document`,
        });
      }
    }
  }

  // Enforce document-level ordering, identifier and accounting invariants.
  if (documentType === "events") {
    const seenEvents = new Map<string, { line: number; value: string }>();
    for (const record of records) {
      if (record.type !== "event") continue;
      const line = lineOf(parsedLines, record) ?? 1;
      const event = record.event;
      const scope = isRecord(event.session)
        ? `session:${record.session_id ?? ""}`
        : `trajectory:${record.trajectory_id ?? ""}`;
      const key = `${scope}\u0000${event.event_id}`;
      const signature = stableStringify(event);
      const prior = seenEvents.get(key);
      if (!prior) {
        seenEvents.set(key, { line, value: signature });
      } else if (prior.value === signature) {
        warnings.push({
          line,
          message: `duplicate identical event ${event.event_id} at line ${line} (first seen line ${prior.line})`,
        });
      } else {
        semanticIssues.push({
          line,
          message: `conflicting duplicate event_id ${event.event_id} in ${scope} (first seen line ${prior.line})`,
        });
      }
    }
  }
  if (documentType === "trajectories") {
    const sessions = new Map<string, number>();
    const trajectories = new Map<
      string,
      {
        line: number;
        sessionId?: string;
        parentId?: string;
        parentStepsExcluded?: boolean;
        firstStepId?: number;
        stepCount?: number;
        declaredStepCount?: number;
        expectedStepId?: number;
        actionIds: Set<string>;
      }
    >();
    for (const entry of parsedLines) {
      const record = entry.value;
      if (!isRecord(record)) continue;
      if (record.type === "session") {
        const sessionId = typeof record.session_id === "string" ? record.session_id : "";
        if (sessionId && sessions.has(sessionId)) {
          semanticIssues.push({
            line: entry.line,
            message: `duplicate session record for ${sessionId} (first seen line ${sessions.get(sessionId)})`,
          });
        } else if (sessionId) {
          sessions.set(sessionId, entry.line);
        }
      } else if (record.type === "trajectory") {
        const trajectoryId = typeof record.trajectory_id === "string" ? record.trajectory_id : "";
        const trajectory = isRecord(record.trajectory) ? record.trajectory : {};
        const sessionId = typeof record.session_id === "string" ? record.session_id : undefined;
        if (!trajectoryId) continue;
        if (trajectories.has(trajectoryId)) {
          semanticIssues.push({
            line: entry.line,
            message: `duplicate trajectory record for ${trajectoryId} (first seen line ${trajectories.get(trajectoryId)?.line})`,
          });
          continue;
        }
        if (sessionId && !sessions.has(sessionId)) {
          semanticIssues.push({
            line: entry.line,
            message: `trajectory ${trajectoryId} references session ${sessionId} before its session record`,
          });
        }
        const parentId =
          typeof trajectory.parent_trajectory_id === "string"
            ? trajectory.parent_trajectory_id
            : undefined;
        const parentStepsExcluded = trajectory.parent_steps_excluded === true;
        if (parentStepsExcluded) {
          if (!parentId || !trajectories.has(parentId)) {
            semanticIssues.push({
              line: entry.line,
              message: `delta trajectory ${trajectoryId} requires parent trajectory ${parentId ?? "(missing)"} earlier in the file`,
            });
          }
        }
        const declaredStepCount = asNumber(trajectory.step_count);
        const firstStepId = asNumber(trajectory.first_step_id);
        trajectories.set(trajectoryId, {
          line: entry.line,
          ...(sessionId ? { sessionId } : {}),
          ...(parentId ? { parentId } : {}),
          ...(parentStepsExcluded ? { parentStepsExcluded } : {}),
          ...(firstStepId !== undefined ? { firstStepId } : {}),
          ...(declaredStepCount !== undefined
            ? { declaredStepCount: Math.trunc(declaredStepCount) }
            : {}),
          stepCount: 0,
          expectedStepId: firstStepId !== undefined ? Math.trunc(firstStepId) : 1,
          actionIds: new Set<string>(),
        });
      } else if (record.type === "step") {
        const trajectoryId = typeof record.trajectory_id === "string" ? record.trajectory_id : "";
        const step = isRecord(record.step) ? record.step : {};
        const state = trajectories.get(trajectoryId);
        if (!state) {
          semanticIssues.push({
            line: entry.line,
            message: `step references trajectory ${trajectoryId || "(missing)"} before its trajectory record`,
          });
          continue;
        }
        if (
          state.sessionId &&
          typeof record.session_id === "string" &&
          record.session_id !== state.sessionId
        ) {
          semanticIssues.push({
            line: entry.line,
            message: `step session_id ${record.session_id} does not match trajectory session_id ${state.sessionId}`,
          });
        }
        const stepId = asNumber(step.step_id);
        if (stepId === undefined) {
          semanticIssues.push({ line: entry.line, message: "step_id is required" });
        } else if (stepId !== state.expectedStepId) {
          semanticIssues.push({
            line: entry.line,
            message: `step_id ${stepId} is not contiguous; expected ${state.expectedStepId} for trajectory ${trajectoryId}`,
          });
          state.expectedStepId = stepId;
        }
        if (stepId !== undefined) {
          state.expectedStepId = stepId + 1;
          state.stepCount = (state.stepCount ?? 0) + 1;
        }
        const actions = Array.isArray(step.actions) ? step.actions : [];
        const actionIdsInStep = new Set<string>();
        for (const rawAction of actions) {
          if (!isRecord(rawAction)) continue;
          const actionId = typeof rawAction.action_id === "string" ? rawAction.action_id : "";
          if (!actionId) continue;
          actionIdsInStep.add(actionId);
          if (state.actionIds.has(actionId)) {
            semanticIssues.push({
              line: entry.line,
              message: `duplicate action_id ${actionId} within trajectory ${trajectoryId}`,
            });
          }
          state.actionIds.add(actionId);
        }
        const content = Array.isArray(step.content) ? step.content : [];
        for (const part of content) {
          if (!isRecord(part) || part.type !== "action") continue;
          const actionId = typeof part.action_id === "string" ? part.action_id : "";
          if (actionId && !actionIdsInStep.has(actionId)) {
            semanticIssues.push({
              line: entry.line,
              message: `step content references action_id ${actionId} that is not declared in step.actions`,
            });
          }
        }
        if (isRecord(step.metrics)) {
          for (const issue of tokenMetricIssues(step.metrics, "step.metrics")) {
            semanticIssues.push({ line: entry.line, message: issue });
          }
        }
      }
    }
    for (const [trajectoryId, state] of trajectories) {
      if (state.declaredStepCount !== undefined && state.declaredStepCount !== state.stepCount) {
        semanticIssues.push({
          line: state.line,
          message: `trajectory ${trajectoryId} declares step_count ${state.declaredStepCount} but has ${state.stepCount} step record(s)`,
        });
      }
    }
  }

  // JSON Schema validation runs on each envelope record. In lenient mode a
  // v2.x minor version is normalized to v2.0 only for schema checks while
  // preserving the original document bytes in evidence.
  if (schemaVersion === ATIF_V2_SCHEMA_VERSION || (lenient && /^ATIF-v2\.\d+$/.test(schemaVersion))) {
    const validate = compiledValidator();
    for (const entry of parsedLines) {
      let candidate = entry.value;
      if (schemaVersion !== ATIF_V2_SCHEMA_VERSION && isRecord(candidate) && candidate.type === "meta") {
        const meta = isRecord(candidate.meta) ? candidate.meta : {};
        candidate = {
          ...candidate,
          meta: { ...meta, schema_version: ATIF_V2_SCHEMA_VERSION },
        };
      }
      if (!validate(candidate)) {
        for (const issue of schemaIssuesFor(validate.errors)) {
          schemaIssues.push({ line: entry.line, ...issue });
        }
      }
    }
  }

  const issues: Array<AtifV2ParseIssue | AtifV2SchemaIssue> = [
    ...semanticIssues,
    ...schemaIssues,
  ];
  return {
    valid: issues.length === 0,
    schemaVersion: schemaVersion as typeof ATIF_V2_SCHEMA_VERSION,
    ...(documentType ? { documentType } : {}),
    records,
    schemaIssues,
    semanticIssues,
    warnings,
    issues,
  };
}

function lineOf(entries: readonly ParsedLine[], record: unknown): number | undefined {
  return entries.find((entry) => entry.value === record)?.line;
}

function tokenMetricIssues(
  metrics: Record<string, unknown>,
  prefix: string,
  final = false,
): string[] {
  const inputKey = final ? "total_input_tokens" : "input_tokens";
  const outputKey = final ? "total_output_tokens" : "output_tokens";
  const cacheReadKey = final ? "total_cache_read_tokens" : "cache_read_tokens";
  const cacheWriteKey = final ? "total_cache_write_tokens" : "cache_write_tokens";
  const reasoningKey = final ? "total_reasoning_tokens" : "reasoning_tokens";
  const issues: string[] = [];
  const input = asNumber(metrics[inputKey]);
  const output = asNumber(metrics[outputKey]);
  const cacheRead = asNumber(metrics[cacheReadKey]) ?? 0;
  const cacheWrite = asNumber(metrics[cacheWriteKey]) ?? 0;
  const reasoning = asNumber(metrics[reasoningKey]) ?? 0;
  if (input !== undefined && input < cacheRead + cacheWrite) {
    issues.push(
      `${prefix}.${inputKey} (${input}) is smaller than cache read + write tokens (${cacheRead + cacheWrite})`,
    );
  }
  if (output !== undefined && output < reasoning) {
    issues.push(
      `${prefix}.${outputKey} (${output}) is smaller than reasoning tokens (${reasoning})`,
    );
  }
  if ((metrics[cacheReadKey] !== undefined || metrics[cacheWriteKey] !== undefined) && input === undefined) {
    issues.push(`${prefix}.${inputKey} is required when cache token fields are present`);
  }
  if (metrics[reasoningKey] !== undefined && output === undefined) {
    issues.push(`${prefix}.${outputKey} is required when reasoning tokens are present`);
  }
  return issues;
}

export interface AtifV2DocumentEvidence {
  format: "events" | "trajectories";
  schemaVersion: typeof ATIF_V2_SCHEMA_VERSION | string;
  ndjson: string;
  recordCount: number;
}

export interface AtifV2RunEvidence {
  runId?: string;
  sessionId?: string;
  documents: AtifV2DocumentEvidence[];
  warnings: string[];
  /** Fields captured from the native consolidated trajectory, when present. */
  metrics?: {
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
  };
}

/**
 * Durable native/converted ATIF v2 evidence attached to a trial. ATIF v1.8
 * `TrialExecution.trajectory` remains available for legacy readers and diffing;
 * this field carries v2 source documents and their provenance.
 */
export type AtifV2CaptureMode = "live" | "post_run" | "response" | "import" | "unavailable";
export type AtifV2CoverageState =
  | "measured"
  | "reported"
  | "estimated"
  | "unavailable"
  | "redacted"
  | "partial";

export interface AtifV2Evidence {
  schemaVersion: typeof ATIF_V2_SCHEMA_VERSION;
  source: "native" | "converted" | "unavailable";
  captureMode?: AtifV2CaptureMode;
  producer?: string;
  capturedAt: string;
  runs: AtifV2RunEvidence[];
  coverage: Record<string, AtifV2CoverageState>;
  warnings: string[];
  losses?: string[];
}

/** Per-document artifact reference stored in the bundle capture manifest. */
export interface AtifV2CaptureDocument extends Omit<AtifV2DocumentEvidence, "ndjson"> {
  file: string;
  bytes: number;
  sha256: string;
}

export interface AtifV2CaptureRun extends Omit<AtifV2RunEvidence, "documents"> {
  documents: AtifV2CaptureDocument[];
}

/**
 * Versioned Spectra manifest separate from standard ATIF records. It links a
 * trial to its immutable sanitized ATIF v2 documents with checksums, byte
 * counts, coverage, redaction context and finalization state.
 */
export interface AtifV2CaptureManifest {
  manifestVersion: "1.0";
  schemaVersion: typeof ATIF_V2_SCHEMA_VERSION;
  trial: {
    runId: string;
    taskId: string;
    taskTitle: string;
    trial: number;
    trialId: string;
    targetId: string;
  };
  source: AtifV2Evidence["source"];
  captureMode: AtifV2CaptureMode;
  producer?: string;
  capturedAt: string;
  redaction: { applied: boolean; envKeys: string[] };
  finalizationState: "pending" | "finalized";
  coverage: Record<string, AtifV2CoverageState>;
  warnings: string[];
  losses?: string[];
  runs: AtifV2CaptureRun[];
}

/** Converted ATIF v2 step/action fields into the legacy reference shape. */
export interface AtifV2TrajectoryProjection {
  trajectoryId?: string;
  sessionId?: string;
  parentTrajectoryId?: string;
  parentReason?: string;
  status?: string;
  agentName?: string;
  agentVersion?: string;
  modelName?: string;
  modelProvider?: string;
  startTime?: string;
  endTime?: string;
  steps: Array<{
    stepId: number;
    source: "system" | "user" | "agent";
    timestamp?: string;
    text: string;
    reasoning?: string;
    modelName?: string;
    eventIds?: string[];
    actions: Array<{
      actionId: string;
      name: string;
      type?: string;
      arguments: JsonObject;
      output?: JsonValue;
      status: "ok" | "error";
      denied?: boolean;
      eventIds?: string[];
      startTime?: string;
      endTime?: string;
      canonical?: Record<string, unknown>;
    }>;
    metrics?: Record<string, unknown>;
    extensions?: Record<string, unknown>;
  }>;
  finalMetrics?: Record<string, unknown>;
}

export function projectAtifV2Trajectory(
  records: readonly AtifV2Record[],
): AtifV2TrajectoryProjection[] {
  const trajectories = new Map<string, AtifV2TrajectoryProjection>();
  const ensure = (trajectoryId: string, sessionId?: string): AtifV2TrajectoryProjection => {
    let existing = trajectories.get(trajectoryId);
    if (!existing) {
      existing = {
        ...(sessionId ? { sessionId } : {}),
        trajectoryId,
        steps: [],
      };
      trajectories.set(trajectoryId, existing);
    }
    return existing;
  };
  for (const record of records) {
    if (record.type === "trajectory") {
      const trajectory = ensure(record.trajectory_id, record.session_id);
      const data = record.trajectory;
      if (typeof data.status === "string") trajectory.status = data.status;
      if (typeof data.parent_trajectory_id === "string") trajectory.parentTrajectoryId = data.parent_trajectory_id;
      if (typeof data.parent_reason === "string") trajectory.parentReason = data.parent_reason;
      if (typeof data.start_time === "string") trajectory.startTime = data.start_time;
      if (typeof data.end_time === "string") trajectory.endTime = data.end_time;
      const agent = isRecord(data.agent) ? data.agent : undefined;
      if (agent) {
        if (typeof agent.name === "string") trajectory.agentName = agent.name;
        if (typeof agent.version === "string") trajectory.agentVersion = agent.version;
        const model = isRecord(agent.model) ? agent.model : undefined;
        if (model && typeof model.name === "string") trajectory.modelName = model.name;
        if (model && typeof model.provider === "string") trajectory.modelProvider = model.provider;
      }
      if (isRecord(data.final_metrics)) trajectory.finalMetrics = data.final_metrics;
    } else if (record.type === "step") {
      const trajectory = ensure(record.trajectory_id, record.session_id);
      const step = record.step;
      const content = Array.isArray(step.content) ? step.content : [];
      const text = content
        .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
        .filter(Boolean)
        .join("");
      const reasoning = content
        .map((part) => {
          if (!isRecord(part)) return "";
          if (part.type === "reasoning" && isRecord(part.reasoning) && typeof part.reasoning.text === "string") {
            return part.reasoning.text;
          }
          return "";
        })
        .filter(Boolean)
        .join("\n\n");
      const stepModel = isRecord(step.model) ? step.model : undefined;
      const actions = (Array.isArray(step.actions) ? step.actions : []).map((rawAction) => {
        const action = isRecord(rawAction) ? rawAction : {};
        const actionId = typeof action.action_id === "string" ? action.action_id : "action";
        const outputParts = Array.isArray(action.output) ? action.output : [];
        let output: JsonValue | undefined;
        if (outputParts.length > 0) {
          const texts = outputParts
            .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
            .filter(Boolean);
          const data = outputParts
            .map((part) => (isRecord(part) && isRecord(part.data) ? part.data : undefined))
            .find((value): value is Record<string, unknown> => Boolean(value));
          output = data ? (data as JsonObject) : texts.join("");
        }
        const extensions = isRecord(action.extensions) ? action.extensions : undefined;
        const nexus = extensions && isRecord(extensions["com.kasitek.nexus.run-event"])
          ? extensions["com.kasitek.nexus.run-event"] as Record<string, unknown>
          : undefined;
        const denied = nexus?.denied === true || (isRecord(action.error) && action.error.code === "TOOL_DENIED");
        return {
          actionId,
          name: typeof action.name === "string" ? action.name : "tool",
          ...(typeof action.type === "string" ? { type: action.type } : {}),
          arguments: isRecord(action.arguments) ? (action.arguments as JsonObject) : {},
          ...(output !== undefined ? { output } : {}),
          status: action.errored === true ? ("error" as const) : ("ok" as const),
          ...(denied ? { denied: true } : {}),
          ...(Array.isArray(action.event_ids)
            ? { eventIds: action.event_ids.filter((entry): entry is string => typeof entry === "string") }
            : {}),
          ...(typeof action.start_time === "string" ? { startTime: action.start_time } : {}),
          ...(typeof action.end_time === "string" ? { endTime: action.end_time } : {}),
          ...(isRecord(action.canonical) ? { canonical: action.canonical } : {}),
        };
      });
      trajectory.steps.push({
        stepId: typeof step.step_id === "number" ? step.step_id : trajectory.steps.length + 1,
        source: step.source === "system" || step.source === "user" ? step.source : "agent",
        ...(typeof step.start_time === "string" ? { timestamp: step.start_time } : {}),
        text,
        ...(reasoning ? { reasoning } : {}),
        ...(stepModel && typeof stepModel.name === "string" ? { modelName: stepModel.name } : {}),
        ...(Array.isArray(step.event_ids)
          ? { eventIds: step.event_ids.filter((entry): entry is string => typeof entry === "string") }
          : {}),
        actions,
        ...(isRecord(step.metrics) ? { metrics: step.metrics } : {}),
        ...(isRecord(step.extensions) ? { extensions: step.extensions } : {}),
      });
    }
  }
  return [...trajectories.values()];
}

/** Summarize native ATIF v2 consolidated trajectory metrics for adapter accounting. */
export function nativeAtifV2Metrics(
  records: readonly AtifV2Record[],
): AtifV2RunEvidence["metrics"] | undefined {
  const trajectories = records.filter(
    (record): record is AtifV2TrajectoryRecord => record.type === "trajectory",
  );
  if (trajectories.length === 0) return undefined;

  // A Session record's final_metrics is the spec-defined native-step rollup
  // scoped to matching trajectories. When exactly one session is present, it
  // is authoritative over summing individual trajectory records (which could
  // otherwise double-count copied/child work).
  const sessions = records.filter(
    (record): record is AtifV2SessionRecord =>
      record.type === "session" && isRecord(record.session.final_metrics),
  );
  const authoritative =
    sessions.length === 1 && isRecord(sessions[0]!.session.final_metrics)
      ? [sessions[0]!.session.final_metrics as Record<string, unknown>]
      : trajectories.map((record) => record.trajectory.final_metrics).filter(isRecord);

  let modelCalls: number | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let reasoningTokens: number | undefined;
  let costUsd: number | undefined;
  let costSource: string | undefined;
  let durationMs: number | undefined;
  let sawCostMissing = false;
  const addNum = (current: number | undefined, value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value)
      ? (current ?? 0) + value
      : current;
  for (const metrics of authoritative) {
    modelCalls = addNum(modelCalls, metrics.total_llm_calls);
    inputTokens = addNum(inputTokens, metrics.total_input_tokens);
    outputTokens = addNum(outputTokens, metrics.total_output_tokens);
    cacheReadTokens = addNum(cacheReadTokens, metrics.total_cache_read_tokens);
    cacheWriteTokens = addNum(cacheWriteTokens, metrics.total_cache_write_tokens);
    reasoningTokens = addNum(reasoningTokens, metrics.total_reasoning_tokens);
    durationMs = addNum(durationMs, metrics.total_duration_ms);
    if (typeof metrics.total_cost_usd === "number") {
      costUsd = (costUsd ?? 0) + metrics.total_cost_usd;
    } else {
      sawCostMissing = true;
    }
    if (typeof metrics.cost_source === "string") costSource = metrics.cost_source;
  }

  // Count unique executed tool actions. Steps marked original_trajectory_id
  // are copied prefix history and must not be counted twice; informational
  // non-tool actions (policy/internal) are excluded from tool calls.
  const countedActions = new Set<string>();
  let toolCalls = 0;
  for (const record of records) {
    if (record.type !== "step") continue;
    const step = record.step;
    if (typeof step.original_trajectory_id === "string" && step.original_trajectory_id) continue;
    if (!Array.isArray(step.actions)) continue;
    for (const rawAction of step.actions) {
      if (!isRecord(rawAction)) continue;
      const actionType = typeof rawAction.type === "string" ? rawAction.type : "tool";
      if (actionType !== "tool") continue;
      const actionId = typeof rawAction.action_id === "string" ? rawAction.action_id : undefined;
      if (actionId) {
        const key = `${record.trajectory_id}\u0000${actionId}`;
        if (countedActions.has(key)) continue;
        countedActions.add(key);
      }
      toolCalls += 1;
    }
  }

  return {
    ...(modelCalls !== undefined ? { modelCalls } : {}),
    toolCalls,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(costUsd !== undefined && !sawCostMissing ? { costUsd } : {}),
    ...(costSource ? { costSource } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}
