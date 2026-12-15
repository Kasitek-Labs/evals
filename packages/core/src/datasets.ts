import { createHash } from "node:crypto";
import type {
  DatasetExpectedObservation,
  DatasetImportDiagnostic,
  DatasetRecord,
  DatasetRow,
  JsonObject,
} from "@kasitek/evals-contracts";
import { parse as parseYaml } from "yaml";
import type { ArtifactStore } from "./artifacts/types.js";
import type { EvalStore } from "./store/types.js";

export type { DatasetImportDiagnostic, DatasetRow };

export interface RegisterDatasetInput {
  name: string;
  version: string;
  format: DatasetRecord["format"];
  content: string | Uint8Array;
  filename?: string;
  rowCount?: number;
  metadata?: JsonObject;
  digest?: string;
  rowIds?: string[];
  supersededRowIds?: string[];
  now?: string;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "dataset";
}

function countRows(content: string, format: DatasetRecord["format"]): number {
  if (format !== "jsonl") return 1;
  return content.split(/\r?\n/).filter((line) => line.trim()).length;
}

/**
 * Immutable, content-addressed dataset registration. The same payload gets the
 * same content hash and artifact key; a changed payload gets a new id.
 */
export async function registerDataset(
  store: EvalStore,
  artifacts: ArtifactStore,
  input: RegisterDatasetInput,
): Promise<DatasetRecord> {
  const bytes = typeof input.content === "string" ? Buffer.from(input.content, "utf8") : Buffer.from(input.content);
  const contentHash = createHash("sha256").update(bytes).digest("hex");
  const filename = input.filename ?? (input.format === "jsonl" ? "data.jsonl" : input.format === "yaml" ? "data.yaml" : "data");
  const key = `datasets/${slug(input.name)}/${contentHash}/${filename}`;
  const stored = await artifacts.put(key, bytes);
  const record: DatasetRecord = {
    id: `${slug(input.name)}@${input.version}#${contentHash.slice(0, 12)}`,
    name: input.name,
    version: input.version,
    contentHash,
    artifactUri: stored.uri,
    format: input.format,
    rowCount: input.rowCount ?? countRows(typeof input.content === "string" ? input.content : "", input.format),
    sizeBytes: bytes.byteLength,
    ...(input.digest ? { digest: input.digest } : {}),
    ...(input.rowIds ? { rowIds: input.rowIds } : {}),
    ...(input.supersededRowIds?.length ? { supersededRowIds: input.supersededRowIds } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
    createdAt: input.now ?? new Date().toISOString(),
  };
  await store.saveDataset(record);
  return record;
}

// ---------------------------------------------------------------------------
// Versioned dataset rows (EVL-05)
// ---------------------------------------------------------------------------

export interface DatasetPreview {
  valid: boolean;
  rows: DatasetRow[];
  diagnostics: DatasetImportDiagnostic[];
  digest?: string;
  rowIds: string[];
  supersededRowIds: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

export function datasetRowsDigest(rows: readonly DatasetRow[]): string {
  const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(canonical(sorted)).digest("hex");
}

const EXPECTED_KINDS = new Set(["text", "tool_calls", "json_schema", "outcome", "rubric"]);

function validateExpected(
  raw: unknown,
  rowNumber: number,
  rowId: string | undefined,
  diagnostics: DatasetImportDiagnostic[],
): DatasetExpectedObservation[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    diagnostics.push({
      row: rowNumber,
      ...(rowId ? { id: rowId } : {}),
      field: "expected",
      code: "INVALID_EXPECTED",
      message: "expected must be an array of typed observations",
    });
    return undefined;
  }
  const observations: DatasetExpectedObservation[] = [];
  raw.forEach((entry, index) => {
    const field = `expected[${index}]`;
    if (!isRecord(entry)) {
      diagnostics.push({ row: rowNumber, ...(rowId ? { id: rowId } : {}), field, code: "INVALID_EXPECTED", message: "observation must be an object" });
      return;
    }
    const kind = entry.kind;
    if (typeof kind !== "string" || !EXPECTED_KINDS.has(kind)) {
      diagnostics.push({ row: rowNumber, ...(rowId ? { id: rowId } : {}), field: `${field}.kind`, code: "INVALID_EXPECTED", message: "observation kind is not supported" });
      return;
    }
    const observation: DatasetExpectedObservation = { kind: kind as DatasetExpectedObservation["kind"] };
    if (kind === "text") {
      if (Array.isArray(entry.contains)) observation.contains = entry.contains.map(String);
      if (typeof entry.exact === "string") observation.exact = entry.exact;
      if (!observation.contains?.length && observation.exact === undefined) {
        diagnostics.push({ row: rowNumber, ...(rowId ? { id: rowId } : {}), field, code: "INVALID_EXPECTED", message: "text observation requires contains or exact" });
        return;
      }
    } else if (kind === "tool_calls") {
      if (Array.isArray(entry.mustCall)) observation.mustCall = entry.mustCall.map(String);
      if (Array.isArray(entry.mustNotCall)) observation.mustNotCall = entry.mustNotCall.map(String);
      if (!observation.mustCall?.length && !observation.mustNotCall?.length) {
        diagnostics.push({ row: rowNumber, ...(rowId ? { id: rowId } : {}), field, code: "INVALID_EXPECTED", message: "tool_calls observation requires mustCall or mustNotCall" });
        return;
      }
    } else if (kind === "json_schema") {
      if (!isRecord(entry.schema)) {
        diagnostics.push({ row: rowNumber, ...(rowId ? { id: rowId } : {}), field: `${field}.schema`, code: "INVALID_EXPECTED", message: "json_schema observation requires a schema object" });
        return;
      }
      observation.schema = entry.schema as JsonObject;
    } else if (kind === "outcome") {
      if (!isRecord(entry.state)) {
        diagnostics.push({ row: rowNumber, ...(rowId ? { id: rowId } : {}), field: `${field}.state`, code: "INVALID_EXPECTED", message: "outcome observation requires a state object" });
        return;
      }
      observation.state = entry.state as JsonObject;
    } else if (kind === "rubric") {
      if (typeof entry.criteria !== "string" || !entry.criteria.trim()) {
        diagnostics.push({ row: rowNumber, ...(rowId ? { id: rowId } : {}), field: `${field}.criteria`, code: "INVALID_EXPECTED", message: "rubric observation requires criteria" });
        return;
      }
      observation.criteria = entry.criteria;
    }
    observations.push(observation);
  });
  return observations.length ? observations : undefined;
}

function normalizeRow(
  raw: unknown,
  rowNumber: number,
  diagnostics: DatasetImportDiagnostic[],
): DatasetRow | undefined {
  if (!isRecord(raw)) {
    diagnostics.push({ row: rowNumber, field: "/", code: "INVALID_ROW", message: "row must be an object" });
    return undefined;
  }
  const idValue = raw.id;
  const id = typeof idValue === "string" || typeof idValue === "number" ? String(idValue).trim() : "";
  if (!id) {
    diagnostics.push({ row: rowNumber, field: "id", code: "MISSING_ID", message: "row id is required" });
    return undefined;
  }
  let input: JsonObject | undefined;
  if (isRecord(raw.input)) {
    input = raw.input as JsonObject;
  } else if (typeof raw.content === "string") {
    input = { content: raw.content };
  } else if (typeof raw.prompt === "string") {
    input = { content: raw.prompt };
  }
  if (!input) {
    diagnostics.push({ row: rowNumber, id, field: "input", code: "MISSING_INPUT", message: "row input is required (input object or content) " });
    return undefined;
  }
  const expected = validateExpected(raw.expected, rowNumber, id, diagnostics);
  return {
    id,
    input,
    ...(expected ? { expected } : {}),
    ...(typeof raw.supersedes === "string" && raw.supersedes.trim() ? { supersedes: raw.supersedes.trim() } : {}),
    ...(isRecord(raw.metadata) ? { metadata: raw.metadata as JsonObject } : {}),
  };
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field.length === 0) {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((entry) => entry.some((cell) => cell.trim() !== ""));
}

function csvRows(text: string, diagnostics: DatasetImportDiagnostic[]): unknown[] {
  const parsed = parseCsv(text);
  if (parsed.length === 0) {
    diagnostics.push({ row: 1, field: "/", code: "INVALID_CSV", message: "csv content is empty" });
    return [];
  }
  const headers = parsed[0]!.map((header) => header.trim());
  if (!headers.includes("id") || !headers.includes("content")) {
    diagnostics.push({ row: 1, field: "id/content", code: "INVALID_CSV", message: "csv headers must include id and content" });
  }
  return parsed.slice(1).map((cells, index) => {
    const record: Record<string, string> = {};
    headers.forEach((header, column) => {
      record[header] = cells[column] ?? "";
    });
    const contains = (record.expected_contains ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
    return {
      id: record.id,
      content: record.content,
      ...(contains.length ? { expected: [{ kind: "text", contains }] } : {}),
      ...(record.supersedes?.trim() ? { supersedes: record.supersedes.trim() } : {}),
    };
  });
}

/**
 * Parse and validate dataset content without writing anything. Diagnostics
 * identify row + field only; values are never echoed.
 */
export function previewDatasetImport(input: {
  content: string | Uint8Array;
  format: DatasetRecord["format"];
  previousRowIds?: readonly string[];
}): DatasetPreview {
  const text = typeof input.content === "string" ? input.content : Buffer.from(input.content).toString("utf8");
  const diagnostics: DatasetImportDiagnostic[] = [];
  let rawRows: unknown[] = [];

  if (input.format === "jsonl") {
    text.split(/\r?\n/).forEach((line, index) => {
      if (!line.trim()) return;
      try {
        rawRows.push(JSON.parse(line) as unknown);
      } catch {
        diagnostics.push({ row: index + 1, field: "/", code: "INVALID_JSON", message: "row is not valid JSON" });
      }
    });
  } else if (input.format === "json") {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) {
        diagnostics.push({ row: 1, field: "/", code: "INVALID_JSON", message: "json dataset must be an array of rows" });
      } else {
        rawRows = parsed;
      }
    } catch {
      diagnostics.push({ row: 1, field: "/", code: "INVALID_JSON", message: "content is not valid JSON" });
    }
  } else if (input.format === "yaml") {
    try {
      const parsed = parseYaml(text) as unknown;
      if (!Array.isArray(parsed)) {
        diagnostics.push({ row: 1, field: "/", code: "INVALID_YAML", message: "yaml dataset must be a list of rows" });
      } else {
        rawRows = parsed;
      }
    } catch {
      diagnostics.push({ row: 1, field: "/", code: "INVALID_YAML", message: "content is not valid YAML" });
    }
  } else if (input.format === "csv") {
    rawRows = csvRows(text, diagnostics);
  } else {
    diagnostics.push({ row: 1, field: "format", code: "UNSUPPORTED_FORMAT", message: "dataset format is not supported for versioned import" });
  }

  const rows: DatasetRow[] = [];
  const seen = new Map<string, number>();
  rawRows.forEach((raw, index) => {
    const row = normalizeRow(raw, index + 1, diagnostics);
    if (!row) return;
    const previous = seen.get(row.id);
    if (previous !== undefined) {
      diagnostics.push({
        row: index + 1,
        id: row.id,
        field: "id",
        code: "DUPLICATE_ID",
        message: `duplicate row id (first defined at row ${previous})`,
      });
      return;
    }
    seen.set(row.id, index + 1);
    rows.push(row);
  });

  if (input.previousRowIds?.length) {
    const known = new Set([...input.previousRowIds, ...rows.map((row) => row.id)]);
    rows.forEach((row, index) => {
      if (row.supersedes && !known.has(row.supersedes)) {
        diagnostics.push({
          row: index + 1,
          id: row.id,
          field: "supersedes",
          code: "UNKNOWN_SUPERSEDES",
          message: "superseded row id is not present in this or the previous revision",
        });
      }
    });
  }

  const supersededRowIds = [
    ...new Set(rows.flatMap((row) => (row.supersedes ? [row.supersedes] : []))),
  ].sort();
  const valid = diagnostics.length === 0;
  return {
    valid,
    rows: valid ? rows : [],
    diagnostics,
    ...(valid ? { digest: datasetRowsDigest(rows) } : {}),
    rowIds: rows.map((row) => row.id),
    supersededRowIds,
  };
}

export class DatasetImportError extends Error {
  readonly diagnostics: DatasetImportDiagnostic[];
  constructor(diagnostics: DatasetImportDiagnostic[]) {
    super(`dataset import failed: ${diagnostics.map((d) => `row ${d.row} ${d.field}`).join("; ")}`);
    this.name = "DatasetImportError";
    this.diagnostics = diagnostics;
  }
}

/**
 * Publish an immutable dataset revision. Validation completes (preview)
 * before any artifact or store write, so a failed publish leaves nothing
 * behind and cannot alter earlier revisions.
 */
export async function publishDatasetRevision(
  store: EvalStore,
  artifacts: ArtifactStore,
  input: RegisterDatasetInput & { previousRowIds?: readonly string[] },
): Promise<DatasetRecord> {
  let previousRowIds = input.previousRowIds;
  if (!previousRowIds) {
    // History = every row id known from *other* revisions of this dataset:
    // their published rowIds plus rows they superseded. Excluding the
    // version being published makes idempotent re-publish validate against
    // earlier revisions (e.g. v2 superseding q1 from v1) instead of against
    // v2 itself, whose rowIds no longer contain q1.
    const history = (await store.listDatasets()).filter(
      (record) => record.name === input.name && record.version !== input.version,
    );
    const known = [
      ...new Set(
        history.flatMap((record) => [
          ...(record.rowIds ?? []),
          ...(record.supersededRowIds ?? []),
        ]),
      ),
    ];
    previousRowIds = known.length ? known : undefined;
  }
  const preview = previewDatasetImport({
    content: input.content,
    format: input.format,
    previousRowIds,
  });
  if (!preview.valid) throw new DatasetImportError(preview.diagnostics);
  const metadata: JsonObject = {
    ...((input.metadata ?? {}) as JsonObject),
    digest: preview.digest!,
    schemaVersion: "1.0",
  };
  return registerDataset(store, artifacts, {
    ...input,
    rowCount: preview.rows.length,
    metadata,
    digest: preview.digest,
    rowIds: preview.rowIds,
    supersededRowIds: preview.supersededRowIds,
  });
}
