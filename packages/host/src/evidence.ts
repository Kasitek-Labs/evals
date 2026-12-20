import { createHash } from "node:crypto";
import { HOST_ENGINE_VERSION } from "./types.js";

export const SPECTRA_EVIDENCE_V1 = "spectra.evidence.v1" as const;
export const SPECTRA_EVIDENCE_V2 = "spectra.evidence.v2" as const;

export type EvidenceSchemaVersion = typeof SPECTRA_EVIDENCE_V1 | typeof SPECTRA_EVIDENCE_V2;

export interface SpectraEvidenceV1 {
  schemaVersion: typeof SPECTRA_EVIDENCE_V1;
  exportedAt: string;
  run: unknown;
  trials: unknown[];
  events: unknown[];
  comparison: unknown;
  engine?: { name: string; version: string };
}

export interface SpectraEvidenceV2 {
  schemaVersion: typeof SPECTRA_EVIDENCE_V2;
  exportedAt: string;
  migratedAt: string;
  sourceSchemaVersion: typeof SPECTRA_EVIDENCE_V1;
  sourceChecksum: string | null;
  engine: { name: string; version: string };
  run: unknown;
  trials: unknown[];
  events: unknown[];
  comparison: unknown;
  canonical: {
    comparisonFingerprint: string | null;
    trialFingerprints: string[];
  };
}

export class EvidenceFormatError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EvidenceFormatError";
    this.code = code;
  }
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function serializedInput(input: string | Buffer | unknown): { value: unknown; raw: string | null } {
  if (typeof input === "string") {
    return { value: parse(input), raw: input };
  }
  if (Buffer.isBuffer(input)) {
    const raw = input.toString("utf8");
    return { value: parse(raw), raw };
  }
  if (input && typeof input === "object") {
    return { value: input, raw: null };
  }
  throw new EvidenceFormatError("invalid_evidence", "Evidence must be a JSON object, string or Buffer");
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new EvidenceFormatError("invalid_json", "Evidence document is not valid JSON");
  }
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new EvidenceFormatError("invalid_evidence", `${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function isSpectraEvidenceV1(value: unknown): value is SpectraEvidenceV1 {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === SPECTRA_EVIDENCE_V1 &&
    typeof record.exportedAt === "string" &&
    "run" in record &&
    Array.isArray(record.trials) &&
    Array.isArray(record.events) &&
    "comparison" in record
  );
}

export function isSpectraEvidenceV2(value: unknown): value is SpectraEvidenceV2 {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === SPECTRA_EVIDENCE_V2 &&
    typeof record.exportedAt === "string" &&
    typeof record.migratedAt === "string" &&
    record.sourceSchemaVersion === SPECTRA_EVIDENCE_V1 &&
    "canonical" in record &&
    Array.isArray(record.trials)
  );
}

export interface ReadEvidenceOptions {
  /** Expected sha256 of the serialized artifact bytes. */
  expectedSha256?: string;
}

export interface ReadSpectraEvidenceV1Result {
  schemaVersion: typeof SPECTRA_EVIDENCE_V1;
  document: SpectraEvidenceV1;
  sha256: string | null;
  checksumVerified: boolean;
}

export function readSpectraEvidenceV1(
  input: string | Buffer | unknown,
  options: ReadEvidenceOptions = {},
): ReadSpectraEvidenceV1Result {
  const { value, raw } = serializedInput(input);
  const record = asRecord(value, "Evidence document");
  if (record.schemaVersion !== SPECTRA_EVIDENCE_V1) {
    throw new EvidenceFormatError(
      "unsupported_version",
      `Expected ${SPECTRA_EVIDENCE_V1}, received ${String(record.schemaVersion ?? "none")}`,
    );
  }
  if (!isSpectraEvidenceV1(record)) {
    throw new EvidenceFormatError(
      "invalid_evidence",
      "spectra.evidence.v1 requires exportedAt, run, trials[], events[] and comparison",
    );
  }
  const sha256 = raw === null ? null : sha256Hex(raw);
  const checksumVerified = options.expectedSha256 ? sha256 !== null && sha256 === options.expectedSha256.toLowerCase() : false;
  if (options.expectedSha256 && !checksumVerified) {
    throw new EvidenceFormatError("checksum_mismatch", "Evidence checksum does not match the expected sha256");
  }
  return {
    schemaVersion: SPECTRA_EVIDENCE_V1,
    document: record as unknown as SpectraEvidenceV1,
    sha256,
    checksumVerified,
  };
}

export interface ReadSpectraEvidenceResult {
  schemaVersion: EvidenceSchemaVersion;
  document: SpectraEvidenceV1 | SpectraEvidenceV2;
  sha256: string | null;
  checksumVerified: boolean;
}

/** Versioned reader: reads legacy spectra.evidence.v1 and migrated v2 records. */
export function readSpectraEvidence(
  input: string | Buffer | unknown,
  options: ReadEvidenceOptions = {},
): ReadSpectraEvidenceResult {
  const { value, raw } = serializedInput(input);
  const record = asRecord(value, "Evidence document");
  if (record.schemaVersion === SPECTRA_EVIDENCE_V1) {
    const result = readSpectraEvidenceV1(input, options);
    return {
      schemaVersion: SPECTRA_EVIDENCE_V1,
      document: result.document,
      sha256: result.sha256,
      checksumVerified: result.checksumVerified,
    };
  }
  if (record.schemaVersion === SPECTRA_EVIDENCE_V2) {
    if (!isSpectraEvidenceV2(record)) {
      throw new EvidenceFormatError("invalid_evidence", "spectra.evidence.v2 is missing required fields");
    }
    const sha256 = raw === null ? null : sha256Hex(raw);
    const checksumVerified = options.expectedSha256 ? sha256 !== null && sha256 === options.expectedSha256.toLowerCase() : false;
    if (options.expectedSha256 && !checksumVerified) {
      throw new EvidenceFormatError("checksum_mismatch", "Evidence checksum does not match the expected sha256");
    }
    return {
      schemaVersion: SPECTRA_EVIDENCE_V2,
      document: record as unknown as SpectraEvidenceV2,
      sha256,
      checksumVerified,
    };
  }
  throw new EvidenceFormatError(
    "unsupported_version",
    `Unsupported evidence schema version: ${String(record.schemaVersion ?? "none")}`,
  );
}

export function createSpectraEvidenceV1(input: {
  exportedAt: string;
  run: unknown;
  trials: unknown[];
  events: unknown[];
  comparison: unknown;
}): SpectraEvidenceV1 {
  return {
    schemaVersion: SPECTRA_EVIDENCE_V1,
    exportedAt: input.exportedAt,
    run: input.run,
    trials: input.trials,
    events: input.events,
    comparison: input.comparison,
    engine: { name: "@kasitek/evals-host", version: HOST_ENGINE_VERSION },
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/** Lossless migration to spectra.evidence.v2 keeping the original payload. */
export function migrateSpectraEvidenceV1ToV2(
  input: string | Buffer | SpectraEvidenceV1,
  options: { sourceChecksum?: string | null; migratedAt?: string } = {},
): SpectraEvidenceV2 {
  const parsed = typeof input === "string" || Buffer.isBuffer(input)
    ? readSpectraEvidenceV1(input, { ...(options.sourceChecksum ? { expectedSha256: options.sourceChecksum } : {}) })
    : { document: readSpectraEvidenceV1(input).document, sha256: options.sourceChecksum ?? null };
  const v1 = parsed.document;
  const comparisonRecord = v1.comparison && typeof v1.comparison === "object"
    ? (v1.comparison as Record<string, unknown>)
    : null;
  const canonicalBlock = comparisonRecord?.canonical && typeof comparisonRecord.canonical === "object"
    ? (comparisonRecord.canonical as Record<string, unknown>)
    : null;
  const comparisonFingerprint = typeof canonicalBlock?.fingerprint === "string" ? canonicalBlock.fingerprint : null;
  const trialFingerprints = v1.trials.map((trial) => sha256Hex(canonicalJson(trial)));
  return {
    schemaVersion: SPECTRA_EVIDENCE_V2,
    exportedAt: v1.exportedAt,
    migratedAt: options.migratedAt ?? new Date().toISOString(),
    sourceSchemaVersion: SPECTRA_EVIDENCE_V1,
    sourceChecksum: parsed.sha256,
    engine: { name: "@kasitek/evals-host", version: HOST_ENGINE_VERSION },
    run: v1.run,
    trials: v1.trials,
    events: v1.events,
    comparison: v1.comparison,
    canonical: { comparisonFingerprint, trialFingerprints },
  };
}

export function evidenceChecksum(input: string | Buffer): string {
  return sha256Hex(input);
}
