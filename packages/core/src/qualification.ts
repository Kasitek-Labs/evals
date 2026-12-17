import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { parseDocument } from "yaml";
import {
  HOSTING_QUALIFICATION_SCHEMA_VERSION,
  HOSTING_TARGET_KINDS,
  isJsonObject,
  type HostingCheckStatus,
  type HostingMetricSnapshot,
  type HostingModeMatrix,
  type HostingModeStatus,
  type HostingObservationStatus,
  type HostingQualificationCatalog,
  type HostingQualificationCheck,
  type HostingQualificationObservation,
  type HostingQualificationReport,
  type HostingQualificationRolloutGate,
  type HostingQualificationTargetReport,
  type HostingQualificationThresholds,
  type HostingQualificationStatus,
  type HostingQualificationRenderFormat,
  type HostingRequiredRevisionSpec,
  type HostingRevisionMatrix,
  type HostingTargetKind,
} from "@kasitek/evals-contracts";
import { redactText } from "./redaction.js";

const MAX_CATALOG_BYTES = 1_000_000;
const MAX_METRIC_VALUE = 1_000_000_000_000;
const MAX_REPORT_DETAIL = 2_000;
const CANARY_PATTERN = /\bcanary(?:[-_.A-Za-z0-9]*)?/gi;
const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|access[_-]?key|secret|token|password|passwd|credential|authorization|cookie|canary|private[_-]?key|bearer)/i;

const HOSTING_KIND_ORDER: readonly HostingTargetKind[] = HOSTING_TARGET_KINDS;
const OBSERVATION_STATUSES: readonly HostingObservationStatus[] = [
  "passed",
  "failed",
  "incomplete",
  "untested",
  "completed",
  "cancelled",
  "error",
];
const CHECK_STATUSES: readonly HostingCheckStatus[] = ["passed", "failed", "skipped"];

export interface HostingQualificationIssue {
  path: string;
  message: string;
}

export class HostingQualificationValidationError extends Error {
  constructor(message: string, readonly issues: HostingQualificationIssue[] = []) {
    super(message);
    this.name = "HostingQualificationValidationError";
  }
}

export interface HostingQualificationComputeInput {
  catalog: HostingQualificationCatalog;
  observations: readonly HostingQualificationObservation[];
  requiredTargets?: readonly HostingTargetKind[];
  thresholds?: HostingQualificationThresholds;
  now?: string;
}

export interface HostingQualificationExitOptions {
  gate?: boolean;
}

function fail(message: string, path: string): never {
  throw new HostingQualificationValidationError(message, [{ path, message }]);
}

function scrubText(value: string): string {
  return redactText(value).replace(CANARY_PATTERN, "[REDACTED]");
}

function isHostingKind(value: unknown): value is HostingTargetKind {
  return typeof value === "string" && (HOSTING_TARGET_KINDS as readonly string[]).includes(value);
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function boundedNumber(value: unknown, options: { integer?: boolean } = {}): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > MAX_METRIC_VALUE) return undefined;
  if (options.integer && !Number.isInteger(value)) return undefined;
  return value === 0 ? 0 : value;
}

function stringList(value: unknown, path: string, options: { allowEmpty?: boolean } = {}): string[] {
  if (!Array.isArray(value)) fail(`${path} must be an array of strings`, path);
  const out: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || !entry.trim()) fail(`${path}/${index} must be a non-empty string`, `${path}/${index}`);
    out.push(scrubText(entry.trim()));
  }
  if (!options.allowEmpty && out.length === 0) fail(`${path} must contain at least one entry`, path);
  return [...new Set(out)];
}

function validateNumberConstraint(
  value: unknown,
  path: string,
  allowed: readonly string[],
): number | Record<string, number> {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) fail(`${path} must be a finite non-negative number`, path);
    return value;
  }
  if (!isJsonObject(value)) fail(`${path} must be a number or constraint object`, path);
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!allowed.includes(key)) fail(`${path}/${key} is not a supported threshold field`, `${path}/${key}`);
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) {
      fail(`${path}/${key} must be a finite non-negative number`, `${path}/${key}`);
    }
    out[key] = entry;
  }
  return out;
}

function validateBooleanConstraint(value: unknown, path: string): boolean | { equals: boolean } {
  if (typeof value === "boolean") return value;
  if (!isJsonObject(value)) fail(`${path} must be a boolean or { equals: boolean }`, path);
  for (const key of Object.keys(value)) {
    if (key !== "equals") fail(`${path}/${key} is not a supported threshold field`, `${path}/${key}`);
  }
  if (typeof value.equals !== "boolean") fail(`${path}/equals must be a boolean`, `${path}/equals`);
  return { equals: value.equals };
}

function validateThresholds(raw: unknown, path = "/thresholds"): HostingQualificationThresholds {
  if (raw === undefined) return {};
  if (!isJsonObject(raw)) fail(`${path} must be an object`, path);
  const allowedTop = new Set([
    "timeToFirstRunMs",
    "secondAgentCreationMs",
    "latency",
    "cost",
    "grantIsolation",
    "verifiedDomainWrites",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedTop.has(key)) fail(`${path}/${key} is not a supported threshold group`, `${path}/${key}`);
  }
  const out: HostingQualificationThresholds = {};
  if (raw.timeToFirstRunMs !== undefined) {
    out.timeToFirstRunMs = validateNumberConstraint(raw.timeToFirstRunMs, `${path}/timeToFirstRunMs`, ["max"]);
  }
  if (raw.secondAgentCreationMs !== undefined) {
    out.secondAgentCreationMs = validateNumberConstraint(raw.secondAgentCreationMs, `${path}/secondAgentCreationMs`, ["max"]);
  }
  if (raw.latency !== undefined) {
    if (!isJsonObject(raw.latency)) fail(`${path}/latency must be an object`, `${path}/latency`);
    const latency: NonNullable<HostingQualificationThresholds["latency"]> = {};
    for (const key of Object.keys(raw.latency)) {
      if (!["p50Ms", "p95Ms", "samples"].includes(key)) {
        fail(`${path}/latency/${key} is not a supported threshold field`, `${path}/latency/${key}`);
      }
    }
    if (raw.latency.p50Ms !== undefined) latency.p50Ms = validateNumberConstraint(raw.latency.p50Ms, `${path}/latency/p50Ms`, ["max"]);
    if (raw.latency.p95Ms !== undefined) latency.p95Ms = validateNumberConstraint(raw.latency.p95Ms, `${path}/latency/p95Ms`, ["max"]);
    if (raw.latency.samples !== undefined) {
      const entry = raw.latency.samples;
      if (typeof entry === "number") {
        if (!Number.isInteger(entry) || entry < 0) fail(`${path}/latency/samples must be a non-negative integer`, `${path}/latency/samples`);
        latency.samples = entry;
      } else if (isJsonObject(entry)) {
        const parsed: { min?: number; max?: number } = {};
        for (const [key, value] of Object.entries(entry)) {
          if (key !== "min" && key !== "max") fail(`${path}/latency/samples/${key} is not supported`, `${path}/latency/samples/${key}`);
          if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
            fail(`${path}/latency/samples/${key} must be a non-negative integer`, `${path}/latency/samples/${key}`);
          }
          parsed[key] = value;
        }
        latency.samples = parsed;
      } else {
        fail(`${path}/latency/samples must be an integer or { min, max }`, `${path}/latency/samples`);
      }
    }
    out.latency = latency;
  }
  if (raw.cost !== undefined) {
    if (!isJsonObject(raw.cost)) fail(`${path}/cost must be an object`, `${path}/cost`);
    const cost: NonNullable<HostingQualificationThresholds["cost"]> = {};
    for (const key of Object.keys(raw.cost)) {
      if (!["runCostUsd", "usageCostUsd", "reservationSettledUsd"].includes(key)) {
        fail(`${path}/cost/${key} is not a supported threshold field`, `${path}/cost/${key}`);
      }
    }
    if (raw.cost.runCostUsd !== undefined) cost.runCostUsd = validateNumberConstraint(raw.cost.runCostUsd, `${path}/cost/runCostUsd`, ["max"]);
    if (raw.cost.usageCostUsd !== undefined) cost.usageCostUsd = validateNumberConstraint(raw.cost.usageCostUsd, `${path}/cost/usageCostUsd`, ["max"]);
    if (raw.cost.reservationSettledUsd !== undefined) {
      cost.reservationSettledUsd = validateNumberConstraint(raw.cost.reservationSettledUsd, `${path}/cost/reservationSettledUsd`, ["max"]);
    }
    out.cost = cost;
  }
  if (raw.grantIsolation !== undefined) {
    if (!isJsonObject(raw.grantIsolation)) fail(`${path}/grantIsolation must be an object`, `${path}/grantIsolation`);
    const grant: NonNullable<HostingQualificationThresholds["grantIsolation"]> = {};
    for (const key of Object.keys(raw.grantIsolation)) {
      if (!["supportWriteDenied", "supportProviderWrites", "crossTenantDenied", "builderWriteDenied"].includes(key)) {
        fail(`${path}/grantIsolation/${key} is not a supported threshold field`, `${path}/grantIsolation/${key}`);
      }
    }
    if (raw.grantIsolation.supportWriteDenied !== undefined) {
      grant.supportWriteDenied = validateBooleanConstraint(raw.grantIsolation.supportWriteDenied, `${path}/grantIsolation/supportWriteDenied`);
    }
    if (raw.grantIsolation.supportProviderWrites !== undefined) {
      grant.supportProviderWrites = validateNumberConstraint(raw.grantIsolation.supportProviderWrites, `${path}/grantIsolation/supportProviderWrites`, ["max", "equals"]);
    }
    if (raw.grantIsolation.crossTenantDenied !== undefined) {
      grant.crossTenantDenied = validateBooleanConstraint(raw.grantIsolation.crossTenantDenied, `${path}/grantIsolation/crossTenantDenied`);
    }
    if (raw.grantIsolation.builderWriteDenied !== undefined) {
      grant.builderWriteDenied = validateBooleanConstraint(raw.grantIsolation.builderWriteDenied, `${path}/grantIsolation/builderWriteDenied`);
    }
    out.grantIsolation = grant;
  }
  if (raw.verifiedDomainWrites !== undefined) {
    if (!isJsonObject(raw.verifiedDomainWrites)) fail(`${path}/verifiedDomainWrites must be an object`, `${path}/verifiedDomainWrites`);
    const writes: NonNullable<HostingQualificationThresholds["verifiedDomainWrites"]> = {};
    for (const key of Object.keys(raw.verifiedDomainWrites)) {
      if (!["committedJobs", "idempotencyKeys", "providerReceipts"].includes(key)) {
        fail(`${path}/verifiedDomainWrites/${key} is not a supported threshold field`, `${path}/verifiedDomainWrites/${key}`);
      }
    }
    if (raw.verifiedDomainWrites.committedJobs !== undefined) {
      writes.committedJobs = validateNumberConstraint(raw.verifiedDomainWrites.committedJobs, `${path}/verifiedDomainWrites/committedJobs`, ["equals", "min", "max"]);
    }
    if (raw.verifiedDomainWrites.idempotencyKeys !== undefined) {
      writes.idempotencyKeys = validateNumberConstraint(raw.verifiedDomainWrites.idempotencyKeys, `${path}/verifiedDomainWrites/idempotencyKeys`, ["equals", "min", "max"]);
    }
    if (raw.verifiedDomainWrites.providerReceipts !== undefined) {
      writes.providerReceipts = validateNumberConstraint(raw.verifiedDomainWrites.providerReceipts, `${path}/verifiedDomainWrites/providerReceipts`, ["equals", "min", "max"]);
    }
    out.verifiedDomainWrites = writes;
  }
  return out;
}

function stringRecord(value: unknown, path: string): Record<string, string> {
  if (!isJsonObject(value)) fail(`${path} must be an object of component revisions`, path);
  const out: Record<string, string> = {};
  for (const key of Object.keys(value).sort((a, b) => compareText(a, b))) {
    const entry = value[key];
    if (typeof entry !== "string" && typeof entry !== "number") {
      fail(`${path}/${key} must be a string or number revision`, `${path}/${key}`);
    }
    const text = scrubText(String(entry).trim());
    if (!key.trim() || !text) fail(`${path}/${key} must be non-empty`, `${path}/${key}`);
    if (key.length > 120 || text.length > 200) fail(`${path}/${key} exceeds bounds`, `${path}/${key}`);
    out[scrubText(key.trim())] = text;
  }
  return out;
}

function validateRequiredRevisions(raw: unknown, path: string): HostingRequiredRevisionSpec | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return stringList(raw, path, { allowEmpty: true });
  if (!isJsonObject(raw)) fail(`${path} must be an array, component map, or revision requirement object`, path);
  const reserved = new Set(["required", "expected", "byTarget", "expectedByTarget"]);
  const keys = Object.keys(raw);
  if (keys.length === 0) return [];
  const hasReserved = keys.some((key) => reserved.has(key));
  if (!hasReserved) {
    const scalarEntries = keys.every((key) => typeof raw[key] === "string" || typeof raw[key] === "number");
    if (scalarEntries) return stringRecord(raw, path);
    const targetEntries = keys.every((key) => isHostingKind(key) && isJsonObject(raw[key]));
    if (targetEntries) {
      const byTarget: Partial<Record<HostingTargetKind, Record<string, string>>> = {};
      for (const key of keys) {
        if (!isHostingKind(key)) fail(`${path}/${key} must be a hosting target kind`, `${path}/${key}`);
        byTarget[key] = stringRecord(raw[key], `${path}/${key}`);
      }
      return { byTarget };
    }
    fail(`${path} must be a component revision map or target revision map`, path);
  }
  for (const key of keys) {
    if (!reserved.has(key)) fail(`${path}/${key} is not a supported revision requirement field`, `${path}/${key}`);
  }
  const normalized: Exclude<HostingRequiredRevisionSpec, string[] | Record<string, string>> = {};
  if (raw.required !== undefined) normalized.required = stringList(raw.required, `${path}/required`, { allowEmpty: true });
  const mergeExpected = (input: unknown, targetPath: string): void => {
    if (!isJsonObject(input)) fail(`${targetPath} must be an object`, targetPath);
    const entries = Object.keys(input);
    const targetMaps = entries.length > 0 && entries.every((key) => isHostingKind(key) && isJsonObject(input[key]));
    if (targetMaps) {
      normalized.byTarget ??= {};
      for (const entryKey of entries) {
        if (!isHostingKind(entryKey)) fail(`${targetPath}/${entryKey} must be a hosting target kind`, `${targetPath}/${entryKey}`);
        normalized.byTarget[entryKey] = stringRecord(input[entryKey], `${targetPath}/${entryKey}`);
      }
      return;
    }
    normalized.expected = stringRecord(input, targetPath);
  };
  if (raw.expected !== undefined) mergeExpected(raw.expected, `${path}/expected`);
  if (raw.byTarget !== undefined) {
    if (!isJsonObject(raw.byTarget)) fail(`${path}/byTarget must be an object`, `${path}/byTarget`);
    normalized.byTarget ??= {};
    for (const key of Object.keys(raw.byTarget)) {
      if (!isHostingKind(key)) fail(`${path}/byTarget/${key} must be a hosting target kind`, `${path}/byTarget/${key}`);
      normalized.byTarget[key] = stringRecord(raw.byTarget[key], `${path}/byTarget/${key}`);
    }
  }
  if (raw.expectedByTarget !== undefined) {
    if (!isJsonObject(raw.expectedByTarget)) fail(`${path}/expectedByTarget must be an object`, `${path}/expectedByTarget`);
    normalized.byTarget ??= {};
    for (const key of Object.keys(raw.expectedByTarget)) {
      if (!isHostingKind(key)) fail(`${path}/expectedByTarget/${key} must be a hosting target kind`, `${path}/expectedByTarget/${key}`);
      normalized.byTarget[key] = stringRecord(raw.expectedByTarget[key], `${path}/expectedByTarget/${key}`);
    }
  }
  return normalized;
}

/**
 * Validate and normalize a qualification catalog parsed from YAML/JSON.
 * Unknown fields fail closed so typos cannot silently weaken the gate.
 */
export function validateHostingCatalog(raw: unknown): HostingQualificationCatalog {
  if (!isJsonObject(raw)) fail("qualification catalog must be an object", "/");
  const allowed = new Set([
    "schemaVersion",
    "catalogVersion",
    "title",
    "description",
    "requiredTargets",
    "requiredChecks",
    "checks",
    "requiredScenarios",
    "scenarios",
    "requiredModes",
    "executionModes",
    "evaluationModes",
    "requiredRevisions",
    "revisions",
    "thresholds",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) fail(`unsupported catalog field "${key}"`, `/${key}`);
  }
  if (raw.schemaVersion !== HOSTING_QUALIFICATION_SCHEMA_VERSION) {
    fail(`schemaVersion must be "${HOSTING_QUALIFICATION_SCHEMA_VERSION}"`, "/schemaVersion");
  }
  if (typeof raw.catalogVersion !== "string" || !raw.catalogVersion.trim()) {
    fail("catalogVersion must be a non-empty string", "/catalogVersion");
  }
  const catalogVersion = scrubText(raw.catalogVersion.trim());
  let title: string | undefined;
  if (raw.title !== undefined) {
    if (typeof raw.title !== "string" || !raw.title.trim()) fail("title must be a non-empty string", "/title");
    title = scrubText(raw.title.trim()).slice(0, 200);
  }
  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string" || !raw.description.trim()) fail("description must be a non-empty string", "/description");
    description = scrubText(raw.description.trim()).slice(0, 5_000);
  }
  let requiredTargets: HostingTargetKind[] = [...HOSTING_KIND_ORDER];
  if (raw.requiredTargets !== undefined) {
    if (!Array.isArray(raw.requiredTargets)) fail("requiredTargets must be an array", "/requiredTargets");
    const seen = new Set<HostingTargetKind>();
    for (const [index, entry] of raw.requiredTargets.entries()) {
      if (!isHostingKind(entry)) {
        fail(`requiredTargets/${index} must be one of ${HOSTING_TARGET_KINDS.join(", ")}`, `/requiredTargets/${index}`);
      }
      seen.add(entry);
    }
    if (seen.size === 0) fail("requiredTargets must contain at least one target kind", "/requiredTargets");
    requiredTargets = HOSTING_KIND_ORDER.filter((kind) => seen.has(kind));
  }
  const checkIds = new Set<string>();
  const checkAliases = ["requiredChecks", "checks", "requiredScenarios", "scenarios"] as const;
  for (const alias of checkAliases) {
    if (raw[alias] === undefined) continue;
    for (const id of stringList(raw[alias], `/${alias}`, { allowEmpty: true })) checkIds.add(id);
  }
  const requiredChecks = [...checkIds];
  const executionModes = new Set<string>();
  const evaluationModes = new Set<string>();
  if (raw.requiredModes !== undefined) {
    if (!isJsonObject(raw.requiredModes)) fail("requiredModes must be an object", "/requiredModes");
    for (const key of Object.keys(raw.requiredModes)) {
      if (key !== "execution" && key !== "evaluation") {
        fail(`unsupported requiredModes field "${key}"`, `/requiredModes/${key}`);
      }
    }
    if (raw.requiredModes.execution !== undefined) {
      for (const mode of stringList(raw.requiredModes.execution, "/requiredModes/execution", { allowEmpty: true })) {
        executionModes.add(mode);
      }
    }
    if (raw.requiredModes.evaluation !== undefined) {
      for (const mode of stringList(raw.requiredModes.evaluation, "/requiredModes/evaluation", { allowEmpty: true })) {
        evaluationModes.add(mode);
      }
    }
  }
  if (raw.executionModes !== undefined) {
    for (const mode of stringList(raw.executionModes, "/executionModes", { allowEmpty: true })) executionModes.add(mode);
  }
  if (raw.evaluationModes !== undefined) {
    for (const mode of stringList(raw.evaluationModes, "/evaluationModes", { allowEmpty: true })) evaluationModes.add(mode);
  }
  const revisionRaw = raw.requiredRevisions !== undefined ? raw.requiredRevisions : raw.revisions;
  const requiredRevisions = validateRequiredRevisions(revisionRaw, raw.requiredRevisions !== undefined ? "/requiredRevisions" : "/revisions");
  const thresholds = validateThresholds(raw.thresholds, "/thresholds");
  return {
    schemaVersion: HOSTING_QUALIFICATION_SCHEMA_VERSION,
    catalogVersion,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    requiredTargets,
    requiredChecks,
    requiredModes: {
      execution: [...executionModes],
      evaluation: [...evaluationModes],
    },
    ...(requiredRevisions !== undefined ? { requiredRevisions } : {}),
    thresholds,
  };
}

export function parseHostingCatalogText(
  text: string,
  format: "json" | "yaml",
  source = "catalog",
): HostingQualificationCatalog {
  if (Buffer.byteLength(text, "utf8") > MAX_CATALOG_BYTES) {
    fail(`catalog is larger than ${MAX_CATALOG_BYTES} bytes`, source);
  }
  const clean = text.replace(/^\uFEFF/, "");
  if (format === "json") {
    let raw: unknown;
    try {
      raw = JSON.parse(clean);
    } catch (error) {
      fail(`catalog is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, source);
    }
    return validateHostingCatalog(raw);
  }
  let doc;
  try {
    doc = parseDocument(clean, { uniqueKeys: true, prettyErrors: true });
  } catch (error) {
    fail(`catalog is not valid YAML: ${error instanceof Error ? error.message : String(error)}`, source);
  }
  if (doc.errors.length > 0) {
    const first = doc.errors[0]!;
    fail(`catalog is not valid YAML: ${first.message}`, source);
  }
  const unresolved = doc.warnings.filter((warning) => /unresolved tag|custom tag/i.test(warning.message));
  if (unresolved.length > 0) fail("catalog YAML custom tags are not allowed", source);
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 100 });
  } catch (error) {
    fail(`catalog is not valid YAML: ${error instanceof Error ? error.message : String(error)}`, source);
  }
  return validateHostingCatalog(raw);
}

export async function loadHostingCatalog(path: string): Promise<HostingQualificationCatalog> {
  const info = await stat(path);
  if (info.size > MAX_CATALOG_BYTES) {
    fail(`catalog is larger than ${MAX_CATALOG_BYTES} bytes`, path);
  }
  const extension = extname(path).toLowerCase();
  const format = extension === ".json" ? "json" : extension === ".yaml" || extension === ".yml" ? "yaml" : undefined;
  if (!format) fail("unsupported catalog file extension (expected .json, .yaml, or .yml)", path);
  return parseHostingCatalogText(await readFile(path, "utf8"), format, path);
}

function normalizeCheckList(raw: unknown, path: string): HostingQualificationCheck[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail(`${path} must be an array`, path);
  const parsed: HostingQualificationCheck[] = [];
  for (const [index, entry] of raw.entries()) {
    const entryPath = `${path}/${index}`;
    if (!isJsonObject(entry)) fail(`${entryPath} must be an object`, entryPath);
    if (typeof entry.id !== "string" || !entry.id.trim()) fail(`${entryPath}/id must be a non-empty string`, `${entryPath}/id`);
    if (entry.id.length > 200) fail(`${entryPath}/id exceeds 200 characters`, `${entryPath}/id`);
    if (typeof entry.status !== "string" || !(CHECK_STATUSES as readonly string[]).includes(entry.status)) {
      fail(`${entryPath}/status must be passed, failed, or skipped`, `${entryPath}/status`);
    }
    let detail: string | undefined;
    if (entry.detail !== undefined) {
      if (typeof entry.detail !== "string") fail(`${entryPath}/detail must be a string`, `${entryPath}/detail`);
      detail = scrubText(entry.detail).slice(0, MAX_REPORT_DETAIL);
    }
    parsed.push({
      id: scrubText(entry.id.trim()),
      status: entry.status as HostingCheckStatus,
      ...(detail !== undefined ? { detail } : {}),
    });
  }
  const severity: Record<HostingCheckStatus, number> = { passed: 0, skipped: 1, failed: 2 };
  parsed.sort((a, b) => {
    const id = compareText(a.id, b.id);
    if (id !== 0) return id;
    const status = severity[a.status] - severity[b.status];
    if (status !== 0) return status;
    return compareText(a.detail ?? "", b.detail ?? "");
  });
  const deduped = new Map<string, HostingQualificationCheck>();
  for (const check of parsed) {
    const existing = deduped.get(check.id);
    if (!existing) {
      deduped.set(check.id, check);
      continue;
    }
    if (severity[check.status] > severity[existing.status]) {
      deduped.set(check.id, check);
    } else if (severity[check.status] === severity[existing.status]) {
      const existingDetail = existing.detail ?? "";
      const candidateDetail = check.detail ?? "";
      if (candidateDetail < existingDetail) deduped.set(check.id, check);
    }
  }
  return [...deduped.values()].sort((a, b) => compareText(a.id, b.id));
}

function normalizeMetrics(raw: unknown): HostingMetricSnapshot | undefined {
  if (!isJsonObject(raw)) return undefined;
  const timeToFirstRunMs = boundedNumber(raw.timeToFirstRunMs);
  const secondAgentCreationMs = boundedNumber(raw.secondAgentCreationMs);
  if (timeToFirstRunMs === undefined || secondAgentCreationMs === undefined) return undefined;
  if (!isJsonObject(raw.latency)) return undefined;
  const p50Ms = boundedNumber(raw.latency.p50Ms);
  const p95Ms = boundedNumber(raw.latency.p95Ms);
  const samples = boundedNumber(raw.latency.samples, { integer: true });
  if (p50Ms === undefined || p95Ms === undefined || samples === undefined) return undefined;
  if (!isJsonObject(raw.cost)) return undefined;
  const runCostUsd = boundedNumber(raw.cost.runCostUsd);
  const usageCostUsd = boundedNumber(raw.cost.usageCostUsd);
  const reservationSettledUsd = boundedNumber(raw.cost.reservationSettledUsd);
  if (runCostUsd === undefined || usageCostUsd === undefined || reservationSettledUsd === undefined) return undefined;
  if (!isJsonObject(raw.grantIsolation)) return undefined;
  const {
    supportWriteDenied,
    supportProviderWrites,
    crossTenantDenied,
    builderWriteDenied,
  } = raw.grantIsolation;
  if (typeof supportWriteDenied !== "boolean" || typeof crossTenantDenied !== "boolean" || typeof builderWriteDenied !== "boolean") {
    return undefined;
  }
  const supportProviderWritesCount = boundedNumber(supportProviderWrites, { integer: true });
  if (supportProviderWritesCount === undefined) return undefined;
  if (!isJsonObject(raw.verifiedDomainWrites)) return undefined;
  const committedJobs = boundedNumber(raw.verifiedDomainWrites.committedJobs, { integer: true });
  const idempotencyKeys = boundedNumber(raw.verifiedDomainWrites.idempotencyKeys, { integer: true });
  const providerReceipts = boundedNumber(raw.verifiedDomainWrites.providerReceipts, { integer: true });
  if (committedJobs === undefined || idempotencyKeys === undefined || providerReceipts === undefined) return undefined;
  return {
    timeToFirstRunMs,
    secondAgentCreationMs,
    latency: { p50Ms, p95Ms, samples },
    cost: { runCostUsd, usageCostUsd, reservationSettledUsd },
    grantIsolation: {
      supportWriteDenied,
      supportProviderWrites: supportProviderWritesCount,
      crossTenantDenied,
      builderWriteDenied,
    },
    verifiedDomainWrites: { committedJobs, idempotencyKeys, providerReceipts },
  };
}

function normalizeRevisions(raw: unknown, path: string): HostingRevisionMatrix | undefined {
  if (raw === undefined) return undefined;
  if (!isJsonObject(raw)) fail(`${path} must be an object`, path);
  const out: HostingRevisionMatrix = {};
  for (const key of Object.keys(raw).sort((a, b) => compareText(a, b))) {
    if (!key.trim() || isSensitiveKey(key)) continue;
    const value = raw[key];
    if (typeof value !== "string" && typeof value !== "number") continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    const text = scrubText(String(value).trim());
    if (!text) continue;
    const cleanKey = scrubText(key.trim());
    if (cleanKey.length > 120 || text.length > 200) continue;
    out[cleanKey] = text;
  }
  return out;
}

function normalizeModeMap(raw: unknown, path: string): Record<string, HostingModeStatus> {
  if (raw === undefined) return {};
  if (!isJsonObject(raw)) fail(`${path} must be an object`, path);
  const out: Record<string, HostingModeStatus> = {};
  for (const key of Object.keys(raw).sort((a, b) => compareText(a, b))) {
    if (!key.trim() || isSensitiveKey(key)) continue;
    const cleanKey = scrubText(key.trim()).slice(0, 120);
    if (!cleanKey) continue;
    out[cleanKey] = raw[key] === "tested" ? "tested" : "untested";
  }
  return out;
}

function normalizeModeMatrix(raw: unknown, deploymentKind: HostingTargetKind, path: string): HostingModeMatrix | undefined {
  if (raw === undefined) return undefined;
  if (!isJsonObject(raw)) fail(`${path} must be an object`, path);
  let hostingKind = deploymentKind;
  if (raw.hostingKind !== undefined) {
    if (!isHostingKind(raw.hostingKind)) fail(`${path}/hostingKind must be a hosting target kind`, `${path}/hostingKind`);
    hostingKind = raw.hostingKind;
  }
  if (raw.uiEnabled !== undefined && typeof raw.uiEnabled !== "boolean") {
    fail(`${path}/uiEnabled must be a boolean`, `${path}/uiEnabled`);
  }
  let workerMode = "unknown";
  if (raw.workerMode !== undefined) {
    if (typeof raw.workerMode !== "string") fail(`${path}/workerMode must be a string`, `${path}/workerMode`);
    const clean = scrubText(raw.workerMode.trim()).slice(0, 120);
    if (clean) workerMode = clean;
  }
  return {
    hostingKind,
    executionModes: normalizeModeMap(raw.executionModes, `${path}/executionModes`),
    evaluationModes: normalizeModeMap(raw.evaluationModes, `${path}/evaluationModes`),
    uiEnabled: raw.uiEnabled === true,
    workerMode,
  };
}

/**
 * Validate, redact and canonically normalize one deployment observation.
 * Only allow-listed fields survive; secret/canary-like keys are dropped and
 * non-finite/out-of-bounds metrics make the metric snapshot unavailable so a
 * malformed value can never satisfy a threshold.
 */
export function normalizeHostingObservation(raw: unknown): HostingQualificationObservation {
  if (!isJsonObject(raw)) fail("qualification observation must be an object", "/");
  if (typeof raw.targetId !== "string" || !raw.targetId.trim()) fail("targetId must be a non-empty string", "/targetId");
  if (raw.targetId.length > 200) fail("targetId exceeds 200 characters", "/targetId");
  if (!isHostingKind(raw.deploymentKind)) {
    fail(`deploymentKind must be one of ${HOSTING_TARGET_KINDS.join(", ")}`, "/deploymentKind");
  }
  const deploymentKind = raw.deploymentKind;
  let status: HostingObservationStatus | undefined;
  if (raw.status !== undefined) {
    if (typeof raw.status !== "string" || !(OBSERVATION_STATUSES as readonly string[]).includes(raw.status)) {
      fail(`status must be one of ${OBSERVATION_STATUSES.join(", ")}`, "/status");
    }
    status = raw.status as HostingObservationStatus;
  }
  const checks = normalizeCheckList(raw.checks, "/checks");
  const metrics = raw.metrics === undefined ? undefined : normalizeMetrics(raw.metrics);
  const revisions = normalizeRevisions(raw.revisions, "/revisions");
  const modeMatrix = normalizeModeMatrix(raw.modeMatrix, deploymentKind, "/modeMatrix");
  return {
    targetId: scrubText(raw.targetId.trim()).slice(0, 200),
    deploymentKind,
    ...(status !== undefined ? { status } : {}),
    checks,
    ...(metrics !== undefined ? { metrics } : {}),
    ...(revisions !== undefined ? { revisions } : {}),
    ...(modeMatrix !== undefined ? { modeMatrix } : {}),
  };
}

function mergeThresholds(
  base: HostingQualificationThresholds,
  override: HostingQualificationThresholds | undefined,
): HostingQualificationThresholds {
  if (!override) return base;
  const mergeValue = (left: unknown, right: unknown): unknown => {
    if (right === undefined) return left;
    if (isJsonObject(left) && isJsonObject(right)) {
      const out: Record<string, unknown> = { ...left };
      for (const [key, value] of Object.entries(right)) {
        out[key] = mergeValue(out[key], value);
      }
      return out;
    }
    return right;
  };
  return mergeValue(base, override) as HostingQualificationThresholds;
}

function hasDefinedLeaf(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.some(hasDefinedLeaf);
  if (isJsonObject(value)) return Object.values(value).some(hasDefinedLeaf);
  return true;
}

interface InternalBlocker {
  severity: "failed" | "incomplete" | "untested";
  code: string;
  message: string;
  checkId?: string;
}

function blockerLine(deployment: string, blocker: InternalBlocker): string {
  return `[${deployment}] ${blocker.code}: ${blocker.message}`;
}

function evaluateMetrics(
  metrics: HostingMetricSnapshot,
  thresholds: HostingQualificationThresholds,
  blockers: InternalBlocker[],
): void {
  const failMetric = (path: string, actual: number | boolean, expected: string) => {
    blockers.push({
      severity: "failed",
      code: "THRESHOLD_FAILED",
      message: `metric ${path} is ${String(actual)}; required ${expected}`,
    });
  };
  const checkMaxMetric = (path: string, actual: number, constraint: number | { max?: number } | undefined): void => {
    if (constraint === undefined) return;
    const max = typeof constraint === "number" ? constraint : constraint.max;
    if (max !== undefined && actual > max) failMetric(path, actual, `<= ${max}`);
  };
  const checkNumberExactOrBounds = (
    path: string,
    actual: number,
    constraint: number | { equals?: number; min?: number; max?: number } | undefined,
    numberMode: "equals" | "max" | "min",
  ): void => {
    if (constraint === undefined) return;
    if (typeof constraint === "number") {
      if (numberMode === "equals" && actual !== constraint) failMetric(path, actual, `= ${constraint}`);
      if (numberMode === "max" && actual > constraint) failMetric(path, actual, `<= ${constraint}`);
      if (numberMode === "min" && actual < constraint) failMetric(path, actual, `>= ${constraint}`);
      return;
    }
    if (constraint.equals !== undefined && actual !== constraint.equals) failMetric(path, actual, `= ${constraint.equals}`);
    if (constraint.min !== undefined && actual < constraint.min) failMetric(path, actual, `>= ${constraint.min}`);
    if (constraint.max !== undefined && actual > constraint.max) failMetric(path, actual, `<= ${constraint.max}`);
  };
  const checkBooleanMetric = (path: string, actual: boolean, constraint: boolean | { equals?: boolean } | undefined): void => {
    if (constraint === undefined) return;
    const expected = typeof constraint === "boolean" ? constraint : constraint.equals;
    if (expected !== undefined && actual !== expected) failMetric(path, actual, `= ${String(expected)}`);
  };

  checkMaxMetric("timeToFirstRunMs", metrics.timeToFirstRunMs, thresholds.timeToFirstRunMs);
  checkMaxMetric("secondAgentCreationMs", metrics.secondAgentCreationMs, thresholds.secondAgentCreationMs);
  const latency = thresholds.latency;
  if (latency) {
    checkMaxMetric("latency.p50Ms", metrics.latency.p50Ms, latency.p50Ms);
    checkMaxMetric("latency.p95Ms", metrics.latency.p95Ms, latency.p95Ms);
    if (latency.samples !== undefined) {
      if (typeof latency.samples === "number") {
        if (metrics.latency.samples < latency.samples) failMetric("latency.samples", metrics.latency.samples, `>= ${latency.samples}`);
      } else {
        if (latency.samples.min !== undefined && metrics.latency.samples < latency.samples.min) {
          failMetric("latency.samples", metrics.latency.samples, `>= ${latency.samples.min}`);
        }
        if (latency.samples.max !== undefined && metrics.latency.samples > latency.samples.max) {
          failMetric("latency.samples", metrics.latency.samples, `<= ${latency.samples.max}`);
        }
      }
    }
  }
  const cost = thresholds.cost;
  if (cost) {
    checkMaxMetric("cost.runCostUsd", metrics.cost.runCostUsd, cost.runCostUsd);
    checkMaxMetric("cost.usageCostUsd", metrics.cost.usageCostUsd, cost.usageCostUsd);
    checkMaxMetric("cost.reservationSettledUsd", metrics.cost.reservationSettledUsd, cost.reservationSettledUsd);
  }
  const grant = thresholds.grantIsolation;
  if (grant) {
    checkBooleanMetric("grantIsolation.supportWriteDenied", metrics.grantIsolation.supportWriteDenied, grant.supportWriteDenied);
    if (grant.supportProviderWrites !== undefined) {
      const spec = grant.supportProviderWrites;
      if (typeof spec === "number") checkNumberExactOrBounds("grantIsolation.supportProviderWrites", metrics.grantIsolation.supportProviderWrites, spec, "max");
      else {
        if (spec.equals !== undefined && metrics.grantIsolation.supportProviderWrites !== spec.equals) {
          failMetric("grantIsolation.supportProviderWrites", metrics.grantIsolation.supportProviderWrites, `= ${spec.equals}`);
        }
        if (spec.max !== undefined && metrics.grantIsolation.supportProviderWrites > spec.max) {
          failMetric("grantIsolation.supportProviderWrites", metrics.grantIsolation.supportProviderWrites, `<= ${spec.max}`);
        }
      }
    }
    checkBooleanMetric("grantIsolation.crossTenantDenied", metrics.grantIsolation.crossTenantDenied, grant.crossTenantDenied);
    checkBooleanMetric("grantIsolation.builderWriteDenied", metrics.grantIsolation.builderWriteDenied, grant.builderWriteDenied);
  }
  const writes = thresholds.verifiedDomainWrites;
  if (writes) {
    checkNumberExactOrBounds("verifiedDomainWrites.committedJobs", metrics.verifiedDomainWrites.committedJobs, writes.committedJobs, "equals");
    checkNumberExactOrBounds("verifiedDomainWrites.idempotencyKeys", metrics.verifiedDomainWrites.idempotencyKeys, writes.idempotencyKeys, "equals");
    checkNumberExactOrBounds("verifiedDomainWrites.providerReceipts", metrics.verifiedDomainWrites.providerReceipts, writes.providerReceipts, "equals");
  }
}

interface RevisionRequirement {
  required: string[];
  expected: Record<string, string>;
}

function revisionRequirementFor(spec: HostingRequiredRevisionSpec | undefined, kind: HostingTargetKind): RevisionRequirement {
  if (!spec) return { required: [], expected: {} };
  if (Array.isArray(spec)) return { required: [...spec], expected: {} };
  const required = new Set<string>();
  const expected: Record<string, string> = {};
  const assignExpected = (source: unknown): void => {
    if (!isJsonObject(source)) return;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === "string") expected[key] = value;
    }
  };
  const keys = Object.keys(spec);
  const reserved = new Set(["required", "expected", "byTarget", "expectedByTarget"]);
  const isReservedShape = keys.some((key) => reserved.has(key));
  if (!isReservedShape) {
    const targetMaps = keys.length > 0 && keys.every((key) => isHostingKind(key) && isJsonObject((spec as Record<string, unknown>)[key]));
    if (targetMaps) assignExpected((spec as Record<string, unknown>)[kind]);
    else assignExpected(spec);
    return { required: [...required].sort((a, b) => compareText(a, b)), expected };
  }
  const requirement = spec as { required?: string[]; expected?: unknown; byTarget?: unknown; expectedByTarget?: unknown };
  for (const component of requirement.required ?? []) required.add(component);
  const expectedValue = requirement.expected;
  if (isJsonObject(expectedValue)) {
    const entries = Object.keys(expectedValue);
    const targetMaps = entries.length > 0 && entries.every((key) => isHostingKind(key) && isJsonObject(expectedValue[key]));
    if (targetMaps) assignExpected((expectedValue as Record<string, unknown>)[kind]);
    else assignExpected(expectedValue);
  }
  for (const targetMap of [requirement.byTarget, requirement.expectedByTarget]) {
    if (isJsonObject(targetMap)) assignExpected(targetMap[kind]);
  }
  return { required: [...required].sort((a, b) => compareText(a, b)), expected };
}

function evaluateModes(
  observation: HostingQualificationObservation,
  catalog: HostingQualificationCatalog,
  blockers: InternalBlocker[],
): void {
  const matrix = observation.modeMatrix;
  if (matrix && matrix.hostingKind !== observation.deploymentKind) {
    blockers.push({
      severity: "failed",
      code: "MODE_MATRIX_MISMATCH",
      message: `mode matrix hostingKind "${matrix.hostingKind}" does not match deploymentKind "${observation.deploymentKind}"`,
    });
  }
  const checkGroup = (kind: "execution" | "evaluation", requiredModes: readonly string[]) => {
    for (const mode of requiredModes) {
      if (!matrix) {
        blockers.push({
          severity: "incomplete",
          code: "REQUIRED_MODE_UNTESTED",
          message: `${kind} mode "${mode}" is untested (mode matrix missing)`,
        });
        continue;
      }
      const modes = kind === "execution" ? matrix.executionModes : matrix.evaluationModes;
      const actual = modes[mode];
      if (actual !== "tested") {
        blockers.push({
          severity: "incomplete",
          code: "REQUIRED_MODE_UNTESTED",
          message: `${kind} mode "${mode}" is ${actual ?? "untested"}; required tested`,
        });
      }
    }
  };
  checkGroup("execution", catalog.requiredModes.execution);
  checkGroup("evaluation", catalog.requiredModes.evaluation);
}

function evaluateRevisions(
  observation: HostingQualificationObservation,
  catalog: HostingQualificationCatalog,
  blockers: InternalBlocker[],
): void {
  const requirement = revisionRequirementFor(catalog.requiredRevisions, observation.deploymentKind);
  const expectedKeys = Object.keys(requirement.expected).sort((a, b) => compareText(a, b));
  if (requirement.required.length === 0 && expectedKeys.length === 0) return;
  if (!observation.revisions) {
    blockers.push({
      severity: "incomplete",
      code: "REVISION_MISMATCH",
      message: `revision matrix is missing; required revisions: ${[...new Set([...requirement.required, ...expectedKeys])].join(", ") || "none"}`,
    });
    return;
  }
  for (const component of requirement.required) {
    const actual = observation.revisions[component];
    if (actual === undefined || actual === "") {
      blockers.push({
        severity: "incomplete",
        code: "REVISION_MISMATCH",
        message: `required revision "${component}" is missing`,
      });
    }
  }
  for (const component of expectedKeys) {
    const expected = requirement.expected[component]!;
    const actual = observation.revisions[component];
    if (actual !== expected) {
      blockers.push({
        severity: "incomplete",
        code: "REVISION_MISMATCH",
        message: `revision "${component}" is ${actual === undefined ? "missing" : `"${actual}"`}; expected "${expected}"`,
      });
    }
  }
}

function targetReasonForAvailability(kind: HostingTargetKind): string {
  return kind === "hosted" ? "HOSTED_ACCESS_UNAVAILABLE" : "TARGET_UNAVAILABLE";
}

function evaluateTarget(input: {
  kind: HostingTargetKind;
  observation: HostingQualificationObservation | undefined;
  duplicateCount: number;
  required: boolean;
  catalog: HostingQualificationCatalog;
  thresholds: HostingQualificationThresholds;
}): HostingQualificationTargetReport {
  const { kind, observation, duplicateCount, required, catalog, thresholds } = input;
  if (duplicateCount > 1) {
    const targetId = observation?.targetId ?? kind;
    const message = `${duplicateCount} observations supplied for hosting target "${kind}"; expected exactly one`;
    return {
      hostingKind: kind,
      targetId,
      deploymentKind: observation?.deploymentKind ?? kind,
      status: "failed",
      reasonCode: "DUPLICATE_OBSERVATION",
      checks: [],
      blockers: [`[${targetId}] DUPLICATE_OBSERVATION: ${message}`],
    };
  }
  if (!observation) {
    const targetId = kind;
    const reasonCode = targetReasonForAvailability(kind);
    const blockers = required
      ? [`[${targetId}] ${reasonCode}: no observation was supplied for required target "${kind}"`]
      : [];
    return {
      hostingKind: kind,
      targetId,
      deploymentKind: kind,
      status: "untested",
      reasonCode,
      checks: [],
      blockers,
    };
  }
  const deployment = observation.targetId;
  const internal: InternalBlocker[] = [];
  if (observation.status === "untested") {
    const reasonCode = targetReasonForAvailability(kind);
    const blocker: InternalBlocker = {
      severity: "untested",
      code: reasonCode,
      message: `observation reports target "${kind}" as untested`,
    };
    return {
      hostingKind: kind,
      targetId: deployment,
      deploymentKind: observation.deploymentKind,
      status: "untested",
      reasonCode,
      checks: observation.checks,
      ...(observation.metrics ? { metrics: observation.metrics } : {}),
      ...(observation.revisions ? { revisions: observation.revisions } : {}),
      ...(observation.modeMatrix ? { modeMatrix: observation.modeMatrix } : {}),
      blockers: [blockerLine(deployment, blocker)],
    };
  }
  if (observation.status === "incomplete") {
    internal.push({
      severity: "incomplete",
      code: "OBSERVATION_INCOMPLETE",
      message: 'observation status is "incomplete"',
    });
  } else if (observation.status !== undefined && observation.status !== "passed") {
    internal.push({
      severity: "failed",
      code: "STATUS_NOT_PASSED",
      message: `observation status is "${observation.status}"; expected "passed"`,
    });
  }

  const requiredChecks = new Set(catalog.requiredChecks);
  const checkById = new Map(observation.checks.map((check) => [check.id, check]));
  for (const id of catalog.requiredChecks) {
    const check = checkById.get(id);
    if (!check) {
      internal.push({
        severity: "incomplete",
        code: "CHECK_MISSING",
        message: `required check "${id}" was not reported`,
        checkId: id,
      });
    } else if (check.status === "failed") {
      internal.push({
        severity: "failed",
        code: "CHECK_FAILED",
        message: `required check "${id}" failed${check.detail ? `: ${check.detail}` : ""}`,
        checkId: id,
      });
    } else if (check.status === "skipped") {
      internal.push({
        severity: "incomplete",
        code: "CHECK_SKIPPED",
        message: `required check "${id}" was skipped`,
        checkId: id,
      });
    }
  }
  for (const check of observation.checks) {
    if (requiredChecks.has(check.id)) continue;
    if (check.status === "failed") {
      internal.push({
        severity: "failed",
        code: "CHECK_FAILED",
        message: `check "${check.id}" failed${check.detail ? `: ${check.detail}` : ""}`,
        checkId: check.id,
      });
    }
  }

  if (hasDefinedLeaf(thresholds)) {
    if (!observation.metrics) {
      internal.push({
        severity: "incomplete",
        code: "MISSING_METRICS",
        message: "bounded metric snapshot is missing or invalid",
      });
    } else {
      evaluateMetrics(observation.metrics, thresholds, internal);
    }
  }
  evaluateModes(observation, catalog, internal);
  evaluateRevisions(observation, catalog, internal);

  const status: HostingQualificationStatus = internal.some((blocker) => blocker.severity === "failed")
    ? "failed"
    : internal.some((blocker) => blocker.severity === "incomplete")
      ? "incomplete"
      : "passed";
  const reasonBucket = status === "failed"
    ? internal.filter((blocker) => blocker.severity === "failed")
    : status === "incomplete"
      ? internal.filter((blocker) => blocker.severity === "incomplete")
      : [];
  const reasonCode = status === "passed" ? "QUALIFIED" : reasonBucket[0]?.code ?? "UNKNOWN_BLOCKER";
  return {
    hostingKind: kind,
    targetId: deployment,
    deploymentKind: observation.deploymentKind,
    status,
    reasonCode,
    checks: observation.checks,
    ...(observation.metrics ? { metrics: observation.metrics } : {}),
    ...(observation.revisions ? { revisions: observation.revisions } : {}),
    ...(observation.modeMatrix ? { modeMatrix: observation.modeMatrix } : {}),
    blockers: internal.map((blocker) => blockerLine(deployment, blocker)),
  };
}

function resolveRequiredTargets(
  requested: readonly HostingTargetKind[] | undefined,
  catalog: HostingQualificationCatalog,
): HostingTargetKind[] {
  if (requested === undefined) return [...catalog.requiredTargets];
  if (!Array.isArray(requested) || requested.length === 0) {
    fail("requiredTargets must contain at least one hosting target kind", "/requiredTargets");
  }
  const seen = new Set<HostingTargetKind>();
  for (const [index, kind] of requested.entries()) {
    if (!isHostingKind(kind)) {
      fail(`requiredTargets/${index} must be one of ${HOSTING_TARGET_KINDS.join(", ")}`, `/requiredTargets/${index}`);
    }
    seen.add(kind);
  }
  return HOSTING_KIND_ORDER.filter((kind) => seen.has(kind));
}

/**
 * Pure qualification reducer: validates catalog and observations, applies
 * required checks/modes/revisions and thresholds, and computes the rollout
 * gate. Missing required targets become untested with an availability reason.
 */
export function computeHostingQualificationReport(input: HostingQualificationComputeInput): HostingQualificationReport {
  const catalog = validateHostingCatalog(input.catalog);
  const overrideThresholds = input.thresholds === undefined ? undefined : validateThresholds(input.thresholds, "/thresholds");
  const thresholds = mergeThresholds(catalog.thresholds, overrideThresholds);
  const requiredTargets = resolveRequiredTargets(input.requiredTargets, catalog);
  if (!Array.isArray(input.observations)) fail("observations must be an array", "/observations");
  const normalized = input.observations.map((observation, index) => {
    try {
      return normalizeHostingObservation(observation);
    } catch (error) {
      if (error instanceof HostingQualificationValidationError) {
        throw new HostingQualificationValidationError(error.message, error.issues.map((issue) => ({
          path: `/observations/${index}${issue.path === "/" ? "" : issue.path}`,
          message: issue.message,
        })));
      }
      throw error;
    }
  });
  normalized.sort((a, b) => {
    const kind = HOSTING_KIND_ORDER.indexOf(a.deploymentKind) - HOSTING_KIND_ORDER.indexOf(b.deploymentKind);
    if (kind !== 0) return kind;
    return compareText(a.targetId, b.targetId);
  });
  const groups = new Map<HostingTargetKind, HostingQualificationObservation[]>();
  for (const observation of normalized) {
    const entries = groups.get(observation.deploymentKind) ?? [];
    entries.push(observation);
    groups.set(observation.deploymentKind, entries);
  }
  const targets = {} as Record<HostingTargetKind, HostingQualificationTargetReport>;
  for (const kind of HOSTING_KIND_ORDER) {
    const entries = groups.get(kind) ?? [];
    targets[kind] = evaluateTarget({
      kind,
      observation: entries[0],
      duplicateCount: entries.length,
      required: requiredTargets.includes(kind),
      catalog,
      thresholds,
    });
  }
  const failingDeployments: string[] = [];
  const allBlockers: string[] = [];
  for (const kind of HOSTING_KIND_ORDER) {
    const target = targets[kind];
    for (const blocker of target.blockers) allBlockers.push(blocker);
    const blocksGate = requiredTargets.includes(kind) || target.blockers.length > 0;
    if (target.status !== "passed" && blocksGate && !failingDeployments.includes(target.targetId)) {
      failingDeployments.push(target.targetId);
    }
  }
  const allowed = requiredTargets.every((kind) => targets[kind].status === "passed") && allBlockers.length === 0;
  const rolloutGate: HostingQualificationRolloutGate = {
    allowed,
    parityClaim: allowed ? "allowed" : "blocked",
    failingDeployments,
    blockers: allBlockers,
  };
  const generatedAt = input.now !== undefined ? String(input.now) : new Date().toISOString();
  return {
    schemaVersion: HOSTING_QUALIFICATION_SCHEMA_VERSION,
    generatedAt,
    catalogVersion: catalog.catalogVersion,
    targets,
    rolloutGate,
  };
}

/**
 * Deterministic exit-code mapping.
 * - gate mode: 1 when the rollout gate is blocked, any blocker exists, or any
 *   target is not passed (including untested/incomplete/failed).
 * - evidence mode (default): 1 only when an executed target unexpectedly
 *   failed (report status "failed"); passed, incompletely observed or untested
 *   targets do not fail evidence collection.
 */
export function hostingQualificationExitCode(
  report: HostingQualificationReport,
  options: HostingQualificationExitOptions = {},
): number {
  if (options.gate) {
    const anyTargetNotPassed = HOSTING_KIND_ORDER.some((kind) => report.targets[kind].status !== "passed");
    return report.rolloutGate.allowed && report.rolloutGate.blockers.length === 0 && !anyTargetNotPassed ? 0 : 1;
  }
  const unexpectedFailure = HOSTING_KIND_ORDER.some((kind) => report.targets[kind].status === "failed");
  return unexpectedFailure ? 1 : 0;
}

/** Render the normalized qualification report as JSON or a stable markdown summary. */
export function renderHostingQualificationReport(
  report: HostingQualificationReport,
  options: HostingQualificationRenderFormat | { format?: HostingQualificationRenderFormat } = {},
): string {
  const format: HostingQualificationRenderFormat =
    typeof options === "string" ? options : options.format ?? "markdown";
  if (format === "json") return JSON.stringify(report, null, 2);
  const lines = [
    "# Hosting qualification report",
    "",
    `- schemaVersion: ${report.schemaVersion}`,
    `- generatedAt: ${report.generatedAt}`,
    `- catalogVersion: ${report.catalogVersion}`,
    `- rolloutGate: ${report.rolloutGate.allowed ? "allowed" : "blocked"}`,
    `- parityClaim: ${report.rolloutGate.parityClaim}`,
    `- failingDeployments: ${report.rolloutGate.failingDeployments.join(", ") || "none"}`,
    "",
    "| Target | Deployment | Status | Reason | Blockers |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const kind of HOSTING_KIND_ORDER) {
    const target = report.targets[kind];
    lines.push(`| ${kind} | ${target.targetId} | ${target.status} | ${target.reasonCode} | ${target.blockers.length} |`);
  }
  for (const kind of HOSTING_KIND_ORDER) {
    const target = report.targets[kind];
    if (target.checks.length > 0) {
      lines.push("", `## ${kind} checks`);
      for (const check of target.checks) {
        lines.push(`- ${check.id}: ${check.status}${check.detail ? ` — ${check.detail}` : ""}`);
      }
    }
    if (target.blockers.length > 0) {
      lines.push("", `## ${kind} blockers`);
      for (const blocker of target.blockers) lines.push(`- ${blocker}`);
    }
  }
  if (report.rolloutGate.blockers.length > 0) {
    lines.push("", "## Rollout gate blockers");
    for (const blocker of report.rolloutGate.blockers) lines.push(`- ${blocker}`);
  }
  return lines.join("\n");
}
