import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.js";
import { GraderSpecError, validateGraderSpecs } from "./eval-grader-spec.js";

type Row = Record<string, unknown>;

export type EvalRunStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type EvalAttemptStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface GraderSpec {
  type: string;
  [key: string]: unknown;
}

export interface EvalDataset {
  id: string;
  name: string;
  product: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EvalDatasetVersion {
  id: string;
  datasetId: string;
  version: number;
  createdAt: string;
}

export interface EvalCase {
  id: string;
  datasetVersionId: string;
  key: string;
  name: string;
  turns: string[];
  graders: GraderSpec[];
  tags: string[];
  severity: "low" | "medium" | "high";
  createdAt: string;
}

export interface EvalDatasetDetail extends EvalDataset {
  versions: Array<EvalDatasetVersion & { cases: EvalCase[] }>;
}

export interface EvalRun {
  id: string;
  batchId: string;
  datasetVersionId: string;
  sandboxId: string;
  agentRefId: string;
  k: number;
  status: EvalRunStatus;
  manifest: Record<string, unknown>;
  baseline: boolean;
  judgeModel: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

export interface EvalAttempt {
  id: string;
  runId: string;
  caseId: string;
  attempt: number;
  status: EvalAttemptStatus;
  conversationId: string | null;
  taskId: string | null;
  state: string | null;
  latencyMs: number | null;
  tokens: number | null;
  transcript: Array<Record<string, unknown>>;
  trace: unknown;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface EvalGradeReview {
  reviewer: string;
  agrees: boolean;
  note: string | null;
  createdAt: string;
}

export interface EvalGrade {
  id: string;
  attemptId: string;
  graderKey: string;
  criterion: string;
  graderType: string;
  passed: boolean;
  score: number | null;
  evidence: Record<string, unknown>;
  rationale: string | null;
  review: EvalGradeReview | null;
  createdAt: string;
}

export interface EvalAttemptResult {
  status: EvalAttemptStatus;
  conversationId?: string | null;
  taskId?: string | null;
  state?: string | null;
  latencyMs?: number | null;
  tokens?: number | null;
  transcript?: Array<Record<string, unknown>>;
  trace?: unknown;
  error?: string | null;
}

export interface EvalAttemptContext {
  attempt: EvalAttempt;
  run: EvalRun;
  evalCase: EvalCase;
}

export class EvalStoreError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "EvalStoreError";
  }
}

function fail(statusCode: number, code: string, message: string): never {
  throw new EvalStoreError(statusCode, code, message);
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function optionalIso(value: unknown): string | null {
  return value == null ? null : iso(value);
}

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    fail(400, "invalid_field", `${name} must be a non-empty string of at most ${max} characters`);
  }
  return value.trim();
}

function optionalText(value: unknown, max: number): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || value.length > max) {
    fail(400, "invalid_field", `Text must be at most ${max} characters`);
  }
  return value.trim() || null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function mapDataset(row: Row): EvalDataset {
  return {
    id: String(row.id),
    name: String(row.name),
    product: String(row.product),
    description: row.description == null ? null : String(row.description),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapVersion(row: Row): EvalDatasetVersion {
  return {
    id: String(row.id),
    datasetId: String(row.dataset_id),
    version: Number(row.version),
    createdAt: iso(row.created_at),
  };
}

function mapCase(row: Row): EvalCase {
  return {
    id: String(row.id),
    datasetVersionId: String(row.dataset_version_id),
    key: String(row.key),
    name: String(row.name),
    turns: array(row.turns).filter((item): item is string => typeof item === "string"),
    graders: array(row.graders).filter((item): item is GraderSpec =>
      Boolean(item) && typeof item === "object" && typeof (item as Row).type === "string"),
    tags: array(row.tags).filter((item): item is string => typeof item === "string"),
    severity: (["low", "medium", "high"].includes(String(row.severity))
      ? String(row.severity)
      : "medium") as EvalCase["severity"],
    createdAt: iso(row.created_at),
  };
}

function mapRun(row: Row): EvalRun {
  return {
    id: String(row.id),
    batchId: String(row.batch_id),
    datasetVersionId: String(row.dataset_version_id),
    sandboxId: String(row.sandbox_id),
    agentRefId: String(row.agent_ref_id),
    k: Number(row.k),
    status: String(row.status) as EvalRunStatus,
    manifest: record(row.manifest),
    baseline: Boolean(row.baseline),
    judgeModel: row.judge_model == null ? null : String(row.judge_model),
    createdAt: iso(row.created_at),
    startedAt: optionalIso(row.started_at),
    completedAt: optionalIso(row.completed_at),
    error: row.error == null ? null : String(row.error),
  };
}

function mapAttempt(row: Row): EvalAttempt {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    caseId: String(row.case_id),
    attempt: Number(row.attempt),
    status: String(row.status) as EvalAttemptStatus,
    conversationId: row.conversation_id == null ? null : String(row.conversation_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    state: row.state == null ? null : String(row.state),
    latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
    tokens: row.tokens == null ? null : Number(row.tokens),
    transcript: array(row.transcript).filter((item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === "object"),
    trace: row.trace ?? null,
    error: row.error == null ? null : String(row.error),
    startedAt: optionalIso(row.started_at),
    completedAt: optionalIso(row.completed_at),
  };
}

function mapGrade(row: Row): EvalGrade {
  return {
    id: String(row.id),
    attemptId: String(row.attempt_id),
    graderKey: String(row.grader_key),
    criterion: String(row.criterion),
    graderType: String(row.grader_type ?? "deterministic"),
    passed: Boolean(row.passed),
    score: row.score == null ? null : Number(row.score),
    evidence: record(row.evidence),
    rationale: row.rationale == null ? null : String(row.rationale),
    review: null,
    createdAt: iso(row.created_at),
  };
}

export interface EvalCaseInput {
  key: string;
  name: string;
  turns: string[];
  graders?: GraderSpec[];
  tags?: string[];
  severity?: "low" | "medium" | "high";
}

export function parseEvalCase(raw: unknown): EvalCaseInput {
  const input = record(raw);
  const key = text(input.key, "key", 120);
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(key)) {
    fail(400, "invalid_field", "key must use letters, digits, dots, dashes or underscores");
  }
  const name = text(input.name, "name", 200);
  const turns = array(input.turns).map((turn) => text(turn, "turn", 8_000));
  if (!turns.length || turns.length > 10) {
    fail(400, "invalid_field", "turns must contain between 1 and 10 messages");
  }
  let graders: GraderSpec[];
  try {
    graders = input.graders == null ? [] : validateGraderSpecs(input.graders);
  } catch (error) {
    if (error instanceof GraderSpecError) fail(400, "invalid_grader", error.message);
    throw error;
  }
  const tags = array(input.tags).map((tag) => text(tag, "tag", 64));
  const severity = input.severity == null ? "medium" : String(input.severity);
  if (!["low", "medium", "high"].includes(severity)) {
    fail(400, "invalid_field", "severity must be low, medium or high");
  }
  return { key, name, turns, graders, tags, severity: severity as EvalCaseInput["severity"] };
}

export async function createDataset(
  pool: Pool,
  input: { name: string; product: string; description?: string | null },
): Promise<EvalDatasetDetail> {
  const name = text(input.name, "name", 200);
  if (!["agents", "growth", "agency"].includes(input.product)) {
    fail(400, "invalid_field", "product must be agents, growth or agency");
  }
  const datasetId = randomUUID();
  const versionId = randomUUID();
  await transaction(pool, async (client) => {
    await client.query(
      `INSERT INTO evals.eval_datasets(id, name, product, description)
       VALUES($1,$2,$3,$4)`,
      [datasetId, name, input.product, input.description ?? null],
    );
    await client.query(
      `INSERT INTO evals.eval_dataset_versions(id, dataset_id, version)
       VALUES($1,$2,1)`,
      [versionId, datasetId],
    );
  });
  return (await getDataset(pool, datasetId))!;
}

export async function listDatasets(pool: Pool): Promise<Array<EvalDataset & {
  latestVersionId: string | null;
  latestVersion: number | null;
  caseCount: number;
}>> {
  const result = await pool.query(
    `SELECT d.*,
       v.id AS latest_version_id, v.version AS latest_version,
       COALESCE(c.count, 0)::int AS case_count
     FROM evals.eval_datasets d
     LEFT JOIN LATERAL (
       SELECT id, version FROM evals.eval_dataset_versions
       WHERE dataset_id=d.id ORDER BY version DESC LIMIT 1
     ) v ON true
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS count FROM evals.eval_cases
       WHERE dataset_version_id=v.id
     ) c ON true
     ORDER BY d.created_at DESC, d.id`,
  );
  return result.rows.map((row) => ({
    ...mapDataset(row as Row),
    latestVersionId: row.latest_version_id == null ? null : String(row.latest_version_id),
    latestVersion: row.latest_version == null ? null : Number(row.latest_version),
    caseCount: Number(row.case_count ?? 0),
  }));
}

export async function getDataset(pool: Pool, datasetId: string): Promise<EvalDatasetDetail | null> {
  const dataset = (await pool.query("SELECT * FROM evals.eval_datasets WHERE id=$1", [datasetId])).rows[0];
  if (!dataset) return null;
  const versions = await pool.query(
    `SELECT * FROM evals.eval_dataset_versions
     WHERE dataset_id=$1 ORDER BY version DESC`,
    [datasetId],
  );
  const cases = await pool.query(
    `SELECT c.* FROM evals.eval_cases c
     JOIN evals.eval_dataset_versions v ON v.id=c.dataset_version_id
     WHERE v.dataset_id=$1 ORDER BY c.key`,
    [datasetId],
  );
  const byVersion = new Map<string, EvalCase[]>();
  for (const row of cases.rows) {
    const item = mapCase(row as Row);
    byVersion.set(item.datasetVersionId, [...(byVersion.get(item.datasetVersionId) ?? []), item]);
  }
  return {
    ...mapDataset(dataset as Row),
    versions: versions.rows.map((row) => ({
      ...mapVersion(row as Row),
      cases: byVersion.get(String(row.id)) ?? [],
    })),
  };
}

export interface CreatedDatasetVersion {
  dataset: EvalDatasetDetail;
  versionId: string;
  version: number;
}

export async function createDatasetVersion(
  pool: Pool,
  datasetId: string,
  copyFromVersionId?: string,
): Promise<CreatedDatasetVersion> {
  const dataset = (await pool.query("SELECT id FROM evals.eval_datasets WHERE id=$1", [datasetId])).rows[0];
  if (!dataset) fail(404, "not_found", "Dataset not found");
  const latest = (await pool.query(
    "SELECT COALESCE(max(version), 0)::int AS version FROM evals.eval_dataset_versions WHERE dataset_id=$1",
    [datasetId],
  )).rows[0]!;
  const source = copyFromVersionId ?? (await pool.query(
    "SELECT id FROM evals.eval_dataset_versions WHERE dataset_id=$1 ORDER BY version DESC LIMIT 1",
    [datasetId],
  )).rows[0]?.id;
  const versionId = randomUUID();
  const version = Number(latest.version) + 1;
  await transaction(pool, async (client) => {
    await client.query(
      "INSERT INTO evals.eval_dataset_versions(id, dataset_id, version) VALUES($1,$2,$3)",
      [versionId, datasetId, version],
    );
    if (source) {
      const cases = await client.query("SELECT * FROM evals.eval_cases WHERE dataset_version_id=$1", [source]);
      for (const row of cases.rows) {
        await client.query(
          `INSERT INTO evals.eval_cases(id, dataset_version_id, key, name, turns, graders, tags, severity)
           VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8)`,
          [
            randomUUID(),
            versionId,
            row.key,
            row.name,
            JSON.stringify(row.turns),
            JSON.stringify(row.graders),
            row.tags,
            row.severity,
          ],
        );
      }
    }
  });
  return {
    dataset: (await getDataset(pool, datasetId))!,
    versionId,
    version,
  };
}

async function assertVersionMutable(client: PoolClient, datasetVersionId: string): Promise<void> {
  const runs = await client.query(
    "SELECT 1 FROM evals.eval_runs WHERE dataset_version_id=$1 LIMIT 1",
    [datasetVersionId],
  );
  if (runs.rows[0]) {
    fail(409, "dataset_version_in_use", "Create a new dataset version before changing cases");
  }
}

export async function createCase(
  pool: Pool,
  datasetVersionId: string,
  raw: unknown,
): Promise<EvalCase> {
  const input = parseEvalCase(raw);
  return transaction(pool, async (client) => {
    const version = await client.query(
      "SELECT id FROM evals.eval_dataset_versions WHERE id=$1",
      [datasetVersionId],
    );
    if (!version.rows[0]) fail(404, "not_found", "Dataset version not found");
    await assertVersionMutable(client, datasetVersionId);
    const result = await client.query(
      `INSERT INTO evals.eval_cases(id, dataset_version_id, key, name, turns, graders, tags, severity)
       VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8) RETURNING *`,
      [
        randomUUID(),
        datasetVersionId,
        input.key,
        input.name,
        JSON.stringify(input.turns),
        JSON.stringify(input.graders ?? []),
        input.tags ?? [],
        input.severity ?? "medium",
      ],
    );
    return mapCase(result.rows[0] as Row);
  });
}

export async function updateCase(
  pool: Pool,
  caseId: string,
  raw: unknown,
): Promise<EvalCase> {
  const input = parseEvalCase(raw);
  return transaction(pool, async (client) => {
    const existing = await client.query("SELECT * FROM evals.eval_cases WHERE id=$1", [caseId]);
    if (!existing.rows[0]) fail(404, "not_found", "Case not found");
    await assertVersionMutable(client, String(existing.rows[0].dataset_version_id));
    const result = await client.query(
      `UPDATE evals.eval_cases SET key=$2, name=$3, turns=$4::jsonb,
         graders=$5::jsonb, tags=$6, severity=$7 WHERE id=$1 RETURNING *`,
      [
        caseId,
        input.key,
        input.name,
        JSON.stringify(input.turns),
        JSON.stringify(input.graders ?? []),
        input.tags ?? [],
        input.severity ?? "medium",
      ],
    );
    return mapCase(result.rows[0] as Row);
  });
}

export async function deleteCase(pool: Pool, caseId: string): Promise<void> {
  await transaction(pool, async (client) => {
    const existing = await client.query("SELECT * FROM evals.eval_cases WHERE id=$1", [caseId]);
    if (!existing.rows[0]) fail(404, "not_found", "Case not found");
    await assertVersionMutable(client, String(existing.rows[0].dataset_version_id));
    await client.query("DELETE FROM evals.eval_cases WHERE id=$1", [caseId]);
  });
}

export async function createRun(
  pool: Pool,
  input: {
    datasetVersionId: string;
    sandboxId: string;
    agentRefId: string;
    k: number;
    manifest: Record<string, unknown>;
    judgeModel?: string | null;
    batchId?: string;
  },
): Promise<EvalRun> {
  if (!Number.isInteger(input.k) || input.k < 1 || input.k > 10) {
    fail(400, "invalid_field", "k must be between 1 and 10");
  }
  return transaction(pool, async (client) => {
    const version = await client.query(
      "SELECT id FROM evals.eval_dataset_versions WHERE id=$1",
      [input.datasetVersionId],
    );
    if (!version.rows[0]) fail(404, "not_found", "Dataset version not found");
    const cases = await client.query(
      "SELECT id FROM evals.eval_cases WHERE dataset_version_id=$1 ORDER BY key",
      [input.datasetVersionId],
    );
    if (!cases.rows.length) fail(409, "dataset_empty", "The dataset has no cases");
    const runId = randomUUID();
    const result = await client.query(
      `INSERT INTO evals.eval_runs(
         id, batch_id, dataset_version_id, sandbox_id, agent_ref_id,
         k, manifest, judge_model
       ) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) RETURNING *`,
      [
        runId,
        input.batchId ?? randomUUID(),
        input.datasetVersionId,
        input.sandboxId,
        input.agentRefId,
        input.k,
        JSON.stringify(input.manifest),
        input.judgeModel ?? null,
      ],
    );
    for (const row of cases.rows) {
      for (let attempt = 1; attempt <= input.k; attempt += 1) {
        await client.query(
          `INSERT INTO evals.eval_attempts(id, run_id, case_id, attempt)
           VALUES($1,$2,$3,$4)`,
          [randomUUID(), runId, String(row.id), attempt],
        );
      }
    }
    return mapRun(result.rows[0] as Row);
  });
}

export async function listRuns(pool: Pool, limit = 50): Promise<EvalRun[]> {
  const result = await pool.query(
    "SELECT * FROM evals.eval_runs ORDER BY created_at DESC, id DESC LIMIT $1",
    [limit],
  );
  return result.rows.map((row) => mapRun(row as Row));
}

export async function getRun(pool: Pool, runId: string): Promise<EvalRun | null> {
  const result = await pool.query("SELECT * FROM evals.eval_runs WHERE id=$1", [runId]);
  return result.rows[0] ? mapRun(result.rows[0] as Row) : null;
}

export interface EvalRunDetail extends EvalRun {
  attempts: Array<EvalAttempt & {
    caseKey: string;
    caseName: string;
    severity: string;
    tags: string[];
    turns: string[];
    graders: GraderSpec[];
    grades: EvalGrade[];
  }>;
}

export async function getRunDetail(pool: Pool, runId: string): Promise<EvalRunDetail | null> {
  const run = await getRun(pool, runId);
  if (!run) return null;
  const attempts = await pool.query(
    `SELECT a.*, c.key AS case_key, c.name AS case_name, c.severity, c.tags,
       c.turns, c.graders
     FROM evals.eval_attempts a
     JOIN evals.eval_cases c ON c.id=a.case_id
     WHERE a.run_id=$1
     ORDER BY c.key, a.attempt`,
    [runId],
  );
  const grades = await pool.query(
    `SELECT g.* FROM evals.eval_grades g
     JOIN evals.eval_attempts a ON a.id=g.attempt_id
     WHERE a.run_id=$1 ORDER BY g.created_at, g.id`,
    [runId],
  );
  const reviews = await pool.query(
    `SELECT r.*, g.id AS grade_id FROM evals.eval_judge_reviews r
     JOIN evals.eval_grades g ON g.id=r.grade_id
     JOIN evals.eval_attempts a ON a.id=g.attempt_id
     WHERE a.run_id=$1`,
    [runId],
  );
  const reviewByGrade = new Map<string, EvalGradeReview>();
  for (const row of reviews.rows) {
    reviewByGrade.set(String(row.grade_id), {
      reviewer: String(row.reviewer),
      agrees: Boolean(row.agrees),
      note: row.note == null ? null : String(row.note),
      createdAt: iso(row.created_at),
    });
  }
  const byAttempt = new Map<string, EvalGrade[]>();
  for (const row of grades.rows) {
    const grade = mapGrade(row as Row);
    grade.review = reviewByGrade.get(grade.id) ?? null;
    byAttempt.set(grade.attemptId, [...(byAttempt.get(grade.attemptId) ?? []), grade]);
  }
  return {
    ...run,
    attempts: attempts.rows.map((row) => ({
      ...mapAttempt(row as Row),
      caseKey: String(row.case_key),
      caseName: String(row.case_name),
      severity: String(row.severity),
      tags: array(row.tags).filter((item): item is string => typeof item === "string"),
      turns: array(row.turns).filter((item): item is string => typeof item === "string"),
      graders: array(row.graders).filter((item): item is GraderSpec =>
        Boolean(item) && typeof item === "object" && typeof (item as Row).type === "string"),
      grades: byAttempt.get(String(row.id)) ?? [],
    })),
  };
}

export async function getAttemptContext(
  pool: Pool,
  attemptId: string,
): Promise<EvalAttemptContext | null> {
  const result = await pool.query(
    `SELECT a.*, r.batch_id, r.dataset_version_id, r.sandbox_id, r.agent_ref_id,
       r.k, r.status AS run_status, r.manifest, r.baseline, r.judge_model,
       r.created_at AS run_created_at, r.started_at AS run_started_at,
       r.completed_at AS run_completed_at, r.error AS run_error,
       c.key AS case_key, c.name AS case_name, c.turns, c.graders,
       c.tags, c.severity, c.created_at AS case_created_at
     FROM evals.eval_attempts a
     JOIN evals.eval_runs r ON r.id=a.run_id
     JOIN evals.eval_cases c ON c.id=a.case_id
     WHERE a.id=$1`,
    [attemptId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const run: EvalRun = {
    id: String(row.run_id),
    batchId: String(row.batch_id),
    datasetVersionId: String(row.dataset_version_id),
    sandboxId: String(row.sandbox_id),
    agentRefId: String(row.agent_ref_id),
    k: Number(row.k),
    status: String(row.run_status) as EvalRunStatus,
    manifest: record(row.manifest),
    baseline: Boolean(row.baseline),
    judgeModel: row.judge_model == null ? null : String(row.judge_model),
    createdAt: iso(row.run_created_at),
    startedAt: optionalIso(row.run_started_at),
    completedAt: optionalIso(row.run_completed_at),
    error: row.run_error == null ? null : String(row.run_error),
  };
  const evalCase: EvalCase = {
    id: String(row.case_id),
    datasetVersionId: String(row.dataset_version_id),
    key: String(row.case_key),
    name: String(row.case_name),
    turns: array(row.turns).filter((item): item is string => typeof item === "string"),
    graders: array(row.graders).filter((item): item is GraderSpec =>
      Boolean(item) && typeof item === "object" && typeof (item as Row).type === "string"),
    tags: array(row.tags).filter((item): item is string => typeof item === "string"),
    severity: (["low", "medium", "high"].includes(String(row.severity))
      ? String(row.severity)
      : "medium") as EvalCase["severity"],
    createdAt: iso(row.case_created_at),
  };
  return { attempt: mapAttempt(row as Row), run, evalCase };
}

export async function claimAttempts(pool: Pool, limit = 2): Promise<EvalAttempt[]> {
  return transaction(pool, async (client) => {
    const claimed = await client.query(
      `WITH ranked AS (
         SELECT a.id, r.agent_ref_id,
           row_number() OVER (
             PARTITION BY r.agent_ref_id
             ORDER BY a.started_at NULLS FIRST, a.id
           ) AS position
         FROM evals.eval_attempts a
         JOIN evals.eval_runs r ON r.id=a.run_id
         WHERE a.status='pending' AND r.status IN ('pending','running')
           AND NOT EXISTS (
             SELECT 1 FROM evals.eval_attempts busy
             JOIN evals.eval_runs br ON br.id=busy.run_id
             WHERE busy.status='running'
               AND br.agent_ref_id=r.agent_ref_id
               AND busy.started_at > now() - interval '10 minutes'
           )
       ), due AS (
         SELECT id FROM ranked WHERE position=1 ORDER BY id LIMIT $1
       )
       UPDATE evals.eval_attempts a
       SET status='running', started_at=now()
       FROM due WHERE a.id=due.id AND a.status='pending'
       RETURNING a.*`,
      [limit],
    );
    for (const row of claimed.rows) {
      await client.query(
        `UPDATE evals.eval_runs
         SET status='running', started_at=COALESCE(started_at, now())
         WHERE id=$1 AND status='pending'`,
        [String(row.run_id)],
      );
    }
    return claimed.rows.map((row) => mapAttempt(row as Row));
  });
}

export async function completeAttempt(
  pool: Pool,
  attemptId: string,
  result: EvalAttemptResult,
): Promise<void> {
  await transaction(pool, async (client) => {
    await client.query(
      `UPDATE evals.eval_attempts
       SET status=$2, conversation_id=$3, task_id=$4, state=$5,
         latency_ms=$6, tokens=$7, transcript=$8::jsonb, trace=$9::jsonb,
         error=$10, completed_at=now()
       WHERE id=$1`,
      [
        attemptId,
        result.status,
        result.conversationId ?? null,
        result.taskId ?? null,
        result.state ?? null,
        result.latencyMs ?? null,
        result.tokens ?? null,
        JSON.stringify(result.transcript ?? []),
        result.trace === undefined ? null : JSON.stringify(result.trace),
        result.error ?? null,
      ],
    );
  });
}

export async function insertGrades(
  pool: Pool,
  attemptId: string,
  grades: Array<{
    graderKey: string;
    criterion: string;
    graderType?: string;
    passed: boolean;
    score?: number | null;
    evidence?: Record<string, unknown>;
    rationale?: string | null;
  }>,
): Promise<void> {
  if (!grades.length) return;
  await transaction(pool, async (client) => {
    for (const grade of grades) {
      await client.query(
        `INSERT INTO evals.eval_grades(
           id, attempt_id, grader_key, criterion, grader_type, passed, score, evidence, rationale
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
        [
          randomUUID(),
          attemptId,
          grade.graderKey,
          grade.criterion,
          grade.graderType ?? "deterministic",
          grade.passed,
          grade.score ?? null,
          JSON.stringify(grade.evidence ?? {}),
          grade.rationale ?? null,
        ],
      );
    }
  });
}

export async function finishRunIfDone(pool: Pool, runId: string): Promise<boolean> {
  return transaction(pool, async (client) => {
    const run = await client.query(
      "SELECT status FROM evals.eval_runs WHERE id=$1 FOR UPDATE",
      [runId],
    );
    if (!run.rows[0] || run.rows[0].status === "cancelled") return false;
    const pending = await client.query(
      "SELECT count(*)::int AS count FROM evals.eval_attempts WHERE run_id=$1 AND status IN ('pending','running')",
      [runId],
    );
    if (Number(pending.rows[0]?.count ?? 0) > 0) return false;
    const counts = await client.query(
      `SELECT
         count(*) FILTER (WHERE status='completed')::int AS completed,
         count(*) FILTER (WHERE status='failed')::int AS failed,
         count(*) FILTER (WHERE status='skipped')::int AS skipped
       FROM evals.eval_attempts WHERE run_id=$1`,
      [runId],
    );
    const completed = Number(counts.rows[0]?.completed ?? 0);
    const failed = Number(counts.rows[0]?.failed ?? 0);
    const nextStatus = completed === 0 && failed > 0 ? "failed" : "completed";
    const nextError = nextStatus === "failed" ? `All ${failed} attempts failed` : null;
    const result = await client.query(
      `UPDATE evals.eval_runs
       SET status=$2, completed_at=now(), error=COALESCE(error,$3)
       WHERE id=$1 AND status IN ('pending','running','completed','failed')
       RETURNING id`,
      [runId, nextStatus, nextError],
    );
    return (result.rowCount ?? 0) > 0;
  });
}

export async function cancelRun(pool: Pool, runId: string): Promise<EvalRun | null> {
  return transaction(pool, async (client) => {
    const result = await client.query(
      `UPDATE evals.eval_runs SET status='cancelled', completed_at=now()
       WHERE id=$1 AND status IN ('pending','running') RETURNING *`,
      [runId],
    );
    if (!result.rows[0]) return null;
    await client.query(
      `UPDATE evals.eval_attempts SET status='skipped', error='Run cancelled', completed_at=now()
       WHERE run_id=$1 AND status='pending'`,
      [runId],
    );
    return mapRun(result.rows[0] as Row);
  });
}

export async function markBaseline(pool: Pool, runId: string): Promise<EvalRun | null> {
  return transaction(pool, async (client) => {
    const run = await client.query(
      "SELECT dataset_version_id, agent_ref_id FROM evals.eval_runs WHERE id=$1 FOR UPDATE",
      [runId],
    );
    if (!run.rows[0]) return null;
    await client.query(
      "UPDATE evals.eval_runs SET baseline=false WHERE dataset_version_id=$1 AND agent_ref_id=$2",
      [String(run.rows[0].dataset_version_id), String(run.rows[0].agent_ref_id)],
    );
    const result = await client.query(
      "UPDATE evals.eval_runs SET baseline=true WHERE id=$1 RETURNING *",
      [runId],
    );
    return mapRun(result.rows[0] as Row);
  });
}

export async function setRunError(pool: Pool, runId: string, error: string): Promise<void> {
  await pool.query(
    `UPDATE evals.eval_runs
     SET status=CASE WHEN status='cancelled' THEN status ELSE 'failed' END,
       error=$2, completed_at=now()
     WHERE id=$1`,
    [runId, error.slice(0, 2000)],
  );
}

export interface EvalAgentTarget {
  agentRefId: string;
  sandboxId: string;
  productAgentId: string;
  productVersionId: string;
  compositionDigest: string;
  modelRoutesDigest: string;
}

export async function findEvalAgentTarget(
  pool: Pool,
  agentRefId: string,
): Promise<EvalAgentTarget | null> {
  const result = await pool.query(
    "SELECT * FROM evals.agent_refs WHERE id=$1",
    [agentRefId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    agentRefId: String(row.id),
    sandboxId: String(row.sandbox_id),
    productAgentId: String(row.product_agent_id),
    productVersionId: String(row.product_version_id),
    compositionDigest: String(row.composition_digest),
    modelRoutesDigest: String(row.model_routes_digest),
  };
}

export async function getDatasetVersion(
  pool: Pool,
  versionId: string,
): Promise<{ version: EvalDatasetVersion; dataset: EvalDataset; cases: EvalCase[] } | null> {
  const result = await pool.query(
    `SELECT v.*, d.id AS dataset_id, d.name AS dataset_name, d.product AS dataset_product,
       d.description AS dataset_description, d.created_at AS dataset_created_at,
       d.updated_at AS dataset_updated_at
     FROM evals.eval_dataset_versions v
     JOIN evals.eval_datasets d ON d.id=v.dataset_id
     WHERE v.id=$1`,
    [versionId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const cases = await pool.query(
    "SELECT * FROM evals.eval_cases WHERE dataset_version_id=$1 ORDER BY key",
    [versionId],
  );
  return {
    version: mapVersion(row as Row),
    dataset: {
      id: String(row.dataset_id),
      name: String(row.dataset_name),
      product: String(row.dataset_product),
      description: row.dataset_description == null ? null : String(row.dataset_description),
      createdAt: iso(row.dataset_created_at),
      updatedAt: iso(row.dataset_updated_at),
    },
    cases: cases.rows.map((item) => mapCase(item as Row)),
  };
}

export async function upsertJudgeReview(
  pool: Pool,
  gradeId: string,
  reviewer: string,
  agrees: boolean,
  note?: string | null,
): Promise<EvalGradeReview> {
  const grade = (await pool.query(
    "SELECT id, grader_type FROM evals.eval_grades WHERE id=$1",
    [gradeId],
  )).rows[0];
  if (!grade) fail(404, "not_found", "Grade not found");
  if (grade.grader_type !== "judge") fail(409, "not_judge_grade", "Only judge grades can be reviewed");
  const result = await pool.query(
    `INSERT INTO evals.eval_judge_reviews(id, grade_id, reviewer, agrees, note)
     VALUES($1,$2,$3,$4,$5)
     ON CONFLICT (grade_id, reviewer)
     DO UPDATE SET agrees=EXCLUDED.agrees, note=EXCLUDED.note, created_at=now()
     RETURNING *`,
    [randomUUID(), gradeId, reviewer, agrees, note ?? null],
  );
  const row = result.rows[0] as Row;
  return {
    reviewer: String(row.reviewer),
    agrees: Boolean(row.agrees),
    note: row.note == null ? null : String(row.note),
    createdAt: iso(row.created_at),
  };
}

export async function getJudgeCalibration(
  pool: Pool,
  runId: string,
): Promise<{
  judgeGrades: Array<{ gradeId: string; passed: boolean; score: number | null; review: EvalGradeReview | null }>;
  reviewed: number;
  agreed: number;
  agreement: number | null;
}> {
  const result = await pool.query(
    `SELECT g.id, g.passed, g.score, r.reviewer, r.agrees, r.note, r.created_at AS review_created_at
     FROM evals.eval_grades g
     JOIN evals.eval_attempts a ON a.id=g.attempt_id
     LEFT JOIN evals.eval_judge_reviews r ON r.grade_id=g.id
     WHERE a.run_id=$1 AND g.grader_type='judge'
     ORDER BY g.created_at, g.id`,
    [runId],
  );
  const judgeGrades = result.rows.map((row) => ({
    gradeId: String(row.id),
    passed: Boolean(row.passed),
    score: row.score == null ? null : Number(row.score),
    review: row.reviewer == null ? null : {
      reviewer: String(row.reviewer),
      agrees: Boolean(row.agrees),
      note: row.note == null ? null : String(row.note),
      createdAt: iso(row.review_created_at),
    },
  }));
  const reviewed = judgeGrades.filter((grade) => grade.review !== null).length;
  const agreed = judgeGrades.filter((grade) => grade.review?.agrees === true).length;
  return {
    judgeGrades,
    reviewed,
    agreed,
    agreement: reviewed ? agreed / reviewed : null,
  };
}

export async function createCaseFromAttempt(
  pool: Pool,
  attemptId: string,
): Promise<{ dataset: EvalDatasetDetail; versionId: string; case: EvalCase }> {
  const context = await getAttemptContext(pool, attemptId);
  if (!context) fail(404, "not_found", "Attempt not found");
  const version = await getDatasetVersion(pool, context.run.datasetVersionId);
  if (!version) fail(404, "not_found", "Dataset version not found");
  const turns = context.attempt.transcript
    .filter((message) => message.role === "user")
    .map((message) => String(message.text ?? ""))
    .filter(Boolean);
  if (!turns.length) fail(409, "empty_transcript", "The attempt has no user turns");
  const created = await createDatasetVersion(pool, version.dataset.id, version.version.id);
  const evalCase = await createCase(pool, created.versionId, {
    key: `from-${context.evalCase.key}-${Date.now().toString(36)}`.slice(0, 120),
    name: `From ${context.evalCase.name}`,
    turns,
    graders: context.evalCase.graders,
    tags: [...context.evalCase.tags, "from-trace"],
    severity: context.evalCase.severity,
  });
  return { dataset: created.dataset, versionId: created.versionId, case: evalCase };
}

/** Finalize runs whose attempts all settled but whose run row was left open by a crash. */
export async function recoverStuckRuns(pool: Pool): Promise<string[]> {
  const rows = await pool.query(
    `SELECT r.id FROM evals.eval_runs r
     WHERE r.status IN ('pending','running')
       AND NOT EXISTS (
         SELECT 1 FROM evals.eval_attempts a
         WHERE a.run_id=r.id AND a.status IN ('pending','running')
       )
     ORDER BY r.created_at, r.id`,
  );
  const finalized: string[] = [];
  for (const row of rows.rows) {
    const id = String(row.id);
    if (await finishRunIfDone(pool, id)) finalized.push(id);
  }
  return finalized;
}

/** Reset attempts left running by a stopped runner so they can be claimed again. */
export async function recoverRunningAttempts(pool: Pool): Promise<number> {
  const result = await pool.query(
    `UPDATE evals.eval_attempts
     SET status='pending', started_at=NULL, error='Runner restarted before completion'
     WHERE status='running'`,
  );
  return result.rowCount ?? 0;
}
