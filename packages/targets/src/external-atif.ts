import {
  ATIF_V2_SCHEMA_VERSION,
  nativeAtifV2Metrics,
  validateAtifV2Ndjson,
  type AtifV2CoverageState,
  type AtifV2DocumentEvidence,
  type AtifV2Evidence,
  type AtifV2RunEvidence,
} from "@kasitek/evals-contracts";

const VALID_COVERAGE_STATES = new Set<AtifV2CoverageState>([
  "measured",
  "reported",
  "estimated",
  "unavailable",
  "redacted",
  "partial",
]);

const KNOWN_COVERAGE_KEYS = new Set([
  "trajectory",
  "events",
  "model_calls",
  "tools",
  "tokens",
  "cost",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface ExternalAtifV2Metrics {
  modelCalls?: number;
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  costSource?: string;
}

export interface NormalizedExternalAtifV2 {
  evidence: AtifV2Evidence;
  metrics?: ExternalAtifV2Metrics;
  warnings: string[];
  losses: string[];
}

function addMetric(
  current: number | undefined,
  value: number | undefined,
): number | undefined {
  return value === undefined ? current : (current ?? 0) + value;
}

/**
 * Validate and normalize external ATIF v2 evidence supplied in an HTTP target
 * response. Only documents that pass the pinned schema/semantic validator are
 * accepted; metrics are recomputed from validated trajectories rather than
 * trusting arbitrary endpoint claims.
 */
export function normalizeExternalAtifV2(
  raw: unknown,
  options: { capturedAt?: string } = {},
): NormalizedExternalAtifV2 | undefined {
  if (raw === undefined || raw === null) return undefined;
  const capturedAt = options.capturedAt ?? new Date().toISOString();
  const warnings: string[] = [];
  const losses: string[] = [];
  if (!isRecord(raw)) {
    return {
      evidence: {
        schemaVersion: ATIF_V2_SCHEMA_VERSION,
        source: "unavailable",
        captureMode: "response",
        capturedAt,
        runs: [],
        coverage: {
          trajectory: "unavailable",
          events: "unavailable",
          model_calls: "unavailable",
          tools: "unavailable",
          tokens: "unavailable",
          cost: "unavailable",
        },
        warnings: ["http-json response atifV2 field must be an object"],
        losses: ["response did not contain valid ATIF v2 evidence"],
      },
      warnings: ["http-json response atifV2 field must be an object"],
      losses: ["response did not contain valid ATIF v2 evidence"],
    };
  }
  for (const warning of Array.isArray(raw.warnings) ? raw.warnings : []) {
    if (typeof warning === "string" && warning) warnings.push(warning);
  }
  for (const loss of Array.isArray(raw.losses) ? raw.losses : []) {
    if (typeof loss === "string" && loss) losses.push(loss);
  }
  const rawRuns = Array.isArray(raw.runs) ? raw.runs : [];
  if (rawRuns.length === 0) {
    warnings.push("http-json response atifV2 contained no runs");
    losses.push("response ATIF v2 evidence had no runs/documents");
  }

  const normalizedRuns: AtifV2RunEvidence[] = [];
  let sawTrajectoriesDocument = false;
  let sawEventsDocument = false;
  let invalidTrajectoryDocuments = 0;
  let invalidEventDocuments = 0;
  const metrics: ExternalAtifV2Metrics = {};

  for (const rawRun of rawRuns) {
    if (!isRecord(rawRun)) {
      warnings.push("ignored non-object ATIF v2 run entry");
      continue;
    }
    const runWarnings = Array.isArray(rawRun.warnings)
      ? rawRun.warnings.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      : [];
    const documents: AtifV2DocumentEvidence[] = [];
    const rawDocuments = Array.isArray(rawRun.documents) ? rawRun.documents : [];
    let runMetrics: AtifV2RunEvidence["metrics"];
    if (rawDocuments.length === 0) {
      runWarnings.push("run contained no ATIF v2 documents");
    }
    for (const rawDocument of rawDocuments) {
      if (!isRecord(rawDocument)) {
        runWarnings.push("ignored non-object ATIF v2 document entry");
        continue;
      }
      const format = rawDocument.format;
      if (format !== "events" && format !== "trajectories") {
        runWarnings.push(`ignored ATIF v2 document with unsupported format ${String(format)}`);
        continue;
      }
      if (typeof rawDocument.ndjson !== "string") {
        runWarnings.push(`ignored ${format} ATIF v2 document without ndjson string`);
        if (format === "trajectories") invalidTrajectoryDocuments += 1;
        else invalidEventDocuments += 1;
        continue;
      }
      const parsed = validateAtifV2Ndjson(rawDocument.ndjson);
      if (!parsed.valid) {
        runWarnings.push(
          `${format} ATIF v2 document rejected: ${parsed.issues
            .slice(0, 3)
            .map((issue) => `line ${issue.line}: ${issue.message}`)
            .join("; ")}`,
        );
        if (format === "trajectories") invalidTrajectoryDocuments += 1;
        else invalidEventDocuments += 1;
        continue;
      }
      if (parsed.documentType !== format) {
        runWarnings.push(
          `${format} ATIF v2 document declared document_type ${parsed.documentType ?? "(missing)"}`,
        );
        if (format === "trajectories") invalidTrajectoryDocuments += 1;
        else invalidEventDocuments += 1;
        continue;
      }
      documents.push({
        format,
        schemaVersion: parsed.schemaVersion ?? ATIF_V2_SCHEMA_VERSION,
        ndjson: rawDocument.ndjson.endsWith("\n")
          ? rawDocument.ndjson
          : `${rawDocument.ndjson}\n`,
        recordCount: parsed.records.length,
      });
      if (format === "trajectories") {
        sawTrajectoriesDocument = true;
        const native = nativeAtifV2Metrics(parsed.records);
        if (native) {
          runMetrics = {
            ...(runMetrics ?? {}),
            ...(native.modelCalls !== undefined
              ? { modelCalls: addMetric(runMetrics?.modelCalls, native.modelCalls) }
              : {}),
            ...(native.toolCalls !== undefined
              ? { toolCalls: addMetric(runMetrics?.toolCalls, native.toolCalls) }
              : {}),
            ...(native.inputTokens !== undefined
              ? { inputTokens: addMetric(runMetrics?.inputTokens, native.inputTokens) }
              : {}),
            ...(native.outputTokens !== undefined
              ? { outputTokens: addMetric(runMetrics?.outputTokens, native.outputTokens) }
              : {}),
            ...(native.cacheReadTokens !== undefined
              ? { cacheReadTokens: addMetric(runMetrics?.cacheReadTokens, native.cacheReadTokens) }
              : {}),
            ...(native.cacheWriteTokens !== undefined
              ? { cacheWriteTokens: addMetric(runMetrics?.cacheWriteTokens, native.cacheWriteTokens) }
              : {}),
            ...(native.reasoningTokens !== undefined
              ? { reasoningTokens: addMetric(runMetrics?.reasoningTokens, native.reasoningTokens) }
              : {}),
            ...(native.costUsd !== undefined
              ? { costUsd: addMetric(runMetrics?.costUsd, native.costUsd) }
              : {}),
            ...(native.costSource ? { costSource: native.costSource } : {}),
          };
        }
      } else {
        sawEventsDocument = true;
      }
    }
    if (documents.length === 0) continue;
    for (const field of [
      "modelCalls",
      "toolCalls",
      "inputTokens",
      "outputTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
      "reasoningTokens",
      "costUsd",
    ] as const) {
      const value = runMetrics?.[field];
      if (value !== undefined) {
        (metrics as Record<string, unknown>)[field] = addMetric(metrics[field], value);
      }
    }
    if (runMetrics?.costSource) metrics.costSource = runMetrics.costSource;
    normalizedRuns.push({
      ...(asString(rawRun.runId) ? { runId: asString(rawRun.runId) } : {}),
      ...(asString(rawRun.sessionId) ? { sessionId: asString(rawRun.sessionId) } : {}),
      documents,
      warnings: [...new Set(runWarnings)],
      ...(runMetrics && Object.keys(runMetrics).length > 0 ? { metrics: runMetrics } : {}),
    });
    warnings.push(...runWarnings);
  }

  const hasValidDocuments = normalizedRuns.length > 0;
  if (!hasValidDocuments) {
    losses.push("response did not contain any schema-valid ATIF v2 documents");
  }
  if (invalidTrajectoryDocuments > 0) {
    losses.push(`${invalidTrajectoryDocuments} trajectory ATIF v2 document(s) were rejected`);
  }
  if (invalidEventDocuments > 0) {
    losses.push(`${invalidEventDocuments} events ATIF v2 document(s) were rejected`);
  }
  const hasTrajectory = sawTrajectoriesDocument;
  const hasEvents = sawEventsDocument;
  // Derive trusted coverage from validated documents/metrics; do not let a
  // caller mark unavailable capabilities as reported.
  const coverage: Record<string, AtifV2CoverageState> = {};
  if (isRecord(raw.coverage)) {
    for (const [key, value] of Object.entries(raw.coverage)) {
      if (
        typeof value === "string" &&
        VALID_COVERAGE_STATES.has(value as AtifV2CoverageState) &&
        !KNOWN_COVERAGE_KEYS.has(key)
      ) {
        coverage[key] = value as AtifV2CoverageState;
      }
    }
  }
  coverage.trajectory = hasTrajectory
    ? invalidTrajectoryDocuments > 0
      ? "partial"
      : "reported"
    : invalidTrajectoryDocuments > 0
      ? "partial"
      : "unavailable";
  coverage.events = hasEvents
    ? invalidEventDocuments > 0
      ? "partial"
      : "reported"
    : invalidEventDocuments > 0
      ? "partial"
      : "unavailable";
  coverage.model_calls = metrics.modelCalls !== undefined ? "reported" : "unavailable";
  coverage.tools = metrics.toolCalls !== undefined ? "reported" : "unavailable";
  coverage.tokens =
    metrics.inputTokens !== undefined || metrics.outputTokens !== undefined
      ? "reported"
      : "unavailable";
  coverage.cost = metrics.costUsd !== undefined ? "reported" : "unavailable";
  const source =
    raw.source === "native"
      ? "native"
      : hasValidDocuments
        ? "converted"
        : "unavailable";
  const producer = asString(raw.producer);
  const rawCapturedAt = asString(raw.capturedAt);
  const evidence: AtifV2Evidence = {
    schemaVersion: ATIF_V2_SCHEMA_VERSION,
    source,
    captureMode: "response",
    ...(producer ? { producer } : {}),
    capturedAt:
      rawCapturedAt && !Number.isNaN(Date.parse(rawCapturedAt))
        ? new Date(rawCapturedAt).toISOString()
        : capturedAt,
    runs: normalizedRuns,
    coverage,
    warnings: [...new Set(warnings)],
    ...(losses.length > 0 ? { losses: [...new Set(losses)] } : {}),
  };
  return {
    evidence,
    ...(Object.keys(metrics).length > 0 ? { metrics } : {}),
    warnings: [...new Set(warnings)],
    losses: [...new Set(losses)],
  };
}
