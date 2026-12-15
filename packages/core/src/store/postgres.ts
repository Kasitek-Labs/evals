import { randomUUID } from "node:crypto";
import pg from "pg";
import type {
  AnnotationRecord,
  BaselineRecord,
  DatasetRecord,
  ProfileDeploymentRecord,
  RegressionRecord,
  RunSummary,
  StoredAgentProfile,
  StoredRunRecord,
  SuiteSnapshotRecord,
  TaskHygieneReport,
  TrialResult,
} from "@kasitek/evals-contracts";
import type {
  AnnotationFilter,
  BaselineFilter,
  EvalStore,
  HygieneFilter,
  ProfileDeploymentFilter,
  RegressionFilter,
  RunFilter,
  SaveAnnotationInput,
  SetBaselineInput,
} from "./types.js";

import type { StoredProviderConfig, StoredWebSearchCredential } from "../secrets.js";
import type { StoredMcpConnectionConfig } from "../mcp-connections.js";
import type { StoredToolConfig } from "../tool-configs.js";

const { Pool } = pg;
const SCHEMA_VERSION = 5;

const SCHEMA = `
  create table if not exists schema_migrations (
    version integer primary key,
    applied_at text not null
  );
  create table if not exists eval_suite_snapshots (
    suite_hash text primary key,
    suite_id text not null,
    title text not null,
    suite_kind text not null,
    task_count integer not null,
    spec_json jsonb not null,
    created_at text not null
  );
  create table if not exists eval_runs (
    run_id text primary key,
    profile_id text,
    suite_id text not null,
    suite_hash text,
    target_id text not null,
    target_adapter text not null,
    status text not null,
    started_at text not null,
    completed_at text,
    manifest_json jsonb not null,
    summary_json jsonb,
    artifact_prefix text
  );
  create index if not exists eval_runs_started_idx on eval_runs(started_at desc);
  create table if not exists eval_results (
    result_id text primary key,
    run_id text not null,
    task_id text not null,
    task_title text not null,
    trial integer not null,
    passed integer not null,
    score double precision not null,
    status text not null,
    failure_category text,
    dimensions_json jsonb,
    grades_json jsonb,
    trial_json jsonb not null,
    created_at text not null
  );
  create index if not exists eval_results_run_idx on eval_results(run_id);
  create index if not exists eval_results_task_idx on eval_results(task_id);
  create table if not exists eval_traces (
    result_id text primary key,
    run_id text not null,
    task_id text not null,
    trial integer not null,
    schema_version text,
    step_count integer not null default 0,
    tool_sequence_json jsonb,
    tool_error_count integer not null default 0,
    approval_count integer not null default 0,
    trace_uri text
  );
  create table if not exists eval_baselines (
    id text primary key,
    scope_key text not null,
    profile_id text,
    suite_id text not null,
    run_id text not null,
    label text not null,
    note text,
    approved_by text,
    is_active integer not null default 1,
    created_at text not null
  );
  create index if not exists eval_baselines_scope_idx on eval_baselines(scope_key, is_active);
  create table if not exists eval_regressions (
    id text primary key,
    baseline_run_id text not null,
    candidate_run_id text not null,
    task_id text not null,
    dimension text not null,
    classification text not null,
    baseline_passed integer not null,
    baseline_attempts integer not null,
    candidate_passed integer not null,
    candidate_attempts integer not null,
    delta_pp double precision not null,
    p_value double precision,
    status text not null,
    note text,
    created_at text not null,
    updated_at text not null,
    unique(baseline_run_id, candidate_run_id, task_id, dimension)
  );
  create table if not exists eval_annotations (
    id text primary key,
    result_id text not null,
    run_id text not null,
    task_id text not null,
    trial integer not null,
    label text not null,
    failure_tag text,
    note text,
    reviewer text,
    created_at text not null,
    updated_at text not null
  );
  create table if not exists eval_datasets (
    id text primary key,
    name text not null,
    version text not null,
    content_hash text not null,
    artifact_uri text not null,
    format text not null,
    row_count integer not null,
    size_bytes integer not null,
    metadata_json jsonb,
    created_at text not null
  );
  create table if not exists eval_agent_profiles (
    profile_id text not null,
    revision integer not null,
    content_hash text not null,
    title text not null,
    spec_json jsonb not null,
    source text not null,
    created_at text not null,
    updated_at text not null,
    primary key (profile_id, revision)
  );
  create table if not exists eval_agent_profile_deployments (
    id text primary key,
    profile_id text not null,
    revision integer not null,
    content_hash text not null,
    connection_id text not null,
    agent_id text not null,
    version_id text,
    version integer,
    deployment_id text,
    knowledge_base_ids_json jsonb,
    status text not null,
    error text,
    deployed_at text not null
  );
  create index if not exists eval_agent_profile_deployments_idx on eval_agent_profile_deployments(profile_id, deployed_at desc);
  create table if not exists eval_provider_configs (
    id text primary key,
    name text not null,
    preset text not null,
    base_url text not null,
    model text not null,
    encrypted_key text not null,
    created_at text not null,
    updated_at text not null
  );
  create table if not exists eval_tool_configs (
    id text primary key,
    name text not null,
    kind text not null,
    description text not null,
    url text not null,
    input_schema_json jsonb not null,
    config_json jsonb not null,
    required_grants_json jsonb not null,
    requires_approval boolean not null,
    timeout_ms integer,
    encrypted_credentials_json jsonb not null,
    created_at text not null,
    updated_at text not null
  );
  create table if not exists eval_web_search_credentials (
    provider text primary key,
    encrypted_key text not null,
    base_url text not null,
    created_at text not null,
    updated_at text not null
  );
  create table if not exists eval_mcp_connection_configs (
    id text primary key,
    name text not null,
    server_url text not null,
    transport text not null,
    auth_type text not null,
    catalogue_id text not null,
    include_tools_json jsonb not null,
    risk text not null,
    encrypted_token text not null,
    created_at text not null,
    updated_at text not null
  );
`;

function now(): string {
  return new Date().toISOString();
}

function rowValue(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object") return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function jsonValue<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function datasetRevisionFields(metadata: Record<string, unknown>): Pick<DatasetRecord, "digest" | "rowIds" | "supersededRowIds"> {
  return {
    ...(typeof metadata.digest === "string" ? { digest: metadata.digest } : {}),
    ...(Array.isArray(metadata.rowIds)
      ? { rowIds: metadata.rowIds.filter((entry): entry is string => typeof entry === "string") }
      : {}),
    ...(Array.isArray(metadata.supersededRowIds)
      ? { supersededRowIds: metadata.supersededRowIds.filter((entry): entry is string => typeof entry === "string") }
      : {}),
  };
}

export interface PostgresEvalStoreOptions {
  connectionString?: string;
  ssl?: boolean | { rejectUnauthorized?: boolean };
  now?: () => string;
}

export class PostgresEvalStore implements EvalStore {
  readonly connectionString: string;
  private readonly clock: () => string;
  private pool?: InstanceType<typeof Pool>;

  constructor(options: PostgresEvalStoreOptions = {}) {
    this.connectionString = options.connectionString
      ?? process.env.EVALS_DATABASE_URL
      ?? process.env.DATABASE_URL
      ?? "postgres://localhost:5432/evals";
    const ssl = options.ssl
      ?? (process.env.EVALS_DATABASE_SSL === "require" || process.env.PGSSLMODE === "require"
        ? { rejectUnauthorized: false }
        : undefined);
    this.clock = options.now ?? now;
    this.ssl = ssl;
  }

  private readonly ssl?: boolean | { rejectUnauthorized?: boolean };

  async init(): Promise<void> {
    if (this.pool) return;
    this.pool = new Pool({ connectionString: this.connectionString, ssl: this.ssl });
    await this.pool.query(SCHEMA);
    await this.pool.query(
      "insert into schema_migrations(version, applied_at) values ($1, $2) on conflict(version) do nothing",
      [SCHEMA_VERSION, this.clock()],
    );
  }

  private requirePool(): InstanceType<typeof Pool> {
    if (!this.pool) throw new Error("PostgresEvalStore is not initialized; call init()");
    return this.pool;
  }

  private sql(text: string): string {
    let index = 0;
    return text.replace(/\?/g, () => `$${++index}`);
  }

  private async query(text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    const result = await this.requirePool().query(this.sql(text), params);
    return result.rows as Record<string, unknown>[];
  }

  async saveSuiteSnapshot(record: SuiteSnapshotRecord): Promise<void> {
    await this.query(`
      insert into eval_suite_snapshots(suite_hash, suite_id, title, suite_kind, task_count, spec_json, created_at)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict(suite_hash) do nothing
    `, [
      record.suiteHash,
      record.suiteId,
      record.title,
      record.suiteKind,
      record.taskCount,
      JSON.stringify(record.spec),
      record.createdAt,
    ]);
  }

  async getSuiteSnapshot(suiteHash: string): Promise<SuiteSnapshotRecord | undefined> {
    const rows = await this.query("select * from eval_suite_snapshots where suite_hash = ?", [suiteHash]);
    const value = rows[0];
    if (!value) return undefined;
    return {
      suiteHash: String(value.suite_hash),
      suiteId: String(value.suite_id),
      title: String(value.title),
      suiteKind: String(value.suite_kind) as SuiteSnapshotRecord["suiteKind"],
      taskCount: Number(value.task_count),
      spec: jsonValue(value.spec_json, {} as SuiteSnapshotRecord["spec"]),
      createdAt: String(value.created_at),
    };
  }

  async saveRun(record: StoredRunRecord): Promise<void> {
    await this.query(`
      insert into eval_runs(run_id, profile_id, suite_id, suite_hash, target_id, target_adapter, status, started_at, completed_at, manifest_json, summary_json, artifact_prefix)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(run_id) do update set
        profile_id = excluded.profile_id,
        suite_id = excluded.suite_id,
        suite_hash = excluded.suite_hash,
        target_id = excluded.target_id,
        target_adapter = excluded.target_adapter,
        status = excluded.status,
        started_at = excluded.started_at,
        completed_at = excluded.completed_at,
        manifest_json = excluded.manifest_json,
        summary_json = excluded.summary_json,
        artifact_prefix = excluded.artifact_prefix
    `, [
      record.runId,
      record.profileId ?? null,
      record.suiteId,
      record.suiteHash ?? null,
      record.targetId,
      record.targetAdapter,
      record.status,
      record.startedAt,
      record.completedAt ?? null,
      JSON.stringify(record.manifest),
      record.summary ? JSON.stringify(record.summary) : null,
      record.artifactPrefix ?? null,
    ]);
  }

  async saveTrial(trial: TrialResult): Promise<void> {
    const resultId = `${trial.runId}:${trial.taskId}:${trial.trial}`;
    await this.query(`
      insert into eval_results(result_id, run_id, task_id, task_title, trial, passed, score, status, failure_category, dimensions_json, grades_json, trial_json, created_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(result_id) do update set
        passed = excluded.passed,
        score = excluded.score,
        status = excluded.status,
        failure_category = excluded.failure_category,
        dimensions_json = excluded.dimensions_json,
        grades_json = excluded.grades_json,
        trial_json = excluded.trial_json
    `, [
      resultId,
      trial.runId,
      trial.taskId,
      trial.taskTitle,
      trial.trial,
      trial.passed ? 1 : 0,
      trial.score,
      trial.status,
      trial.failureCategory ?? null,
      trial.dimensions ? JSON.stringify(trial.dimensions) : null,
      JSON.stringify(trial.grades ?? []),
      JSON.stringify(trial),
      this.clock(),
    ]);
    const trajectory = trial.execution.trajectory;
    if (trajectory && !Array.isArray(trajectory) && Array.isArray(trajectory.steps)) {
      const toolSequence = trajectory.steps.flatMap((step) => (step.tool_calls ?? []).map((call) => call.function_name));
      const toolErrors = trajectory.steps.reduce((count, step) => count + (step.observation?.results ?? []).filter((result) => {
        const extra = rowValue(result.extra);
        return extra.status === "error" || extra.status === "denied";
      }).length, 0);
      const approvals = trajectory.steps.reduce((count, step) => count + (step.observation?.results ?? []).filter((result) => rowValue(rowValue(result.extra)).kind === "approval").length, 0);
      await this.query(`
        insert into eval_traces(result_id, run_id, task_id, trial, schema_version, step_count, tool_sequence_json, tool_error_count, approval_count, trace_uri)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(result_id) do update set
          schema_version = excluded.schema_version,
          step_count = excluded.step_count,
          tool_sequence_json = excluded.tool_sequence_json,
          tool_error_count = excluded.tool_error_count,
          approval_count = excluded.approval_count,
          trace_uri = excluded.trace_uri
      `, [
        resultId,
        trial.runId,
        trial.taskId,
        trial.trial,
        trajectory.schema_version,
        trajectory.steps.length,
        JSON.stringify(toolSequence),
        toolErrors,
        approvals,
        null,
      ]);
    }
  }

  async finalizeRun(runId: string, summary: RunSummary): Promise<void> {
    await this.query(
      "update eval_runs set status = ?, completed_at = ?, summary_json = ? where run_id = ?",
      [summary.status, summary.completedAt, JSON.stringify(summary), runId],
    );
  }

  async getRun(runId: string): Promise<StoredRunRecord | undefined> {
    const rows = await this.query("select * from eval_runs where run_id = ?", [runId]);
    return rows[0] ? this.runFromRow(rows[0]) : undefined;
  }

  async listRuns(filter: RunFilter = {}): Promise<StoredRunRecord[]> {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter.profileId) { clauses.push("profile_id = ?"); args.push(filter.profileId); }
    if (filter.suiteId) { clauses.push("suite_id = ?"); args.push(filter.suiteId); }
    if (filter.targetId) { clauses.push("target_id = ?"); args.push(filter.targetId); }
    if (filter.experimentId) { clauses.push("(manifest_json->>'experimentId') = ?"); args.push(filter.experimentId); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 100));
    const rows = await this.query(`select * from eval_runs ${where} order by started_at desc limit ?`, [...args, limit]);
    return rows.map((value) => this.runFromRow(value));
  }

  async getSummary(runId: string): Promise<RunSummary | undefined> {
    const rows = await this.query("select summary_json from eval_runs where run_id = ?", [runId]);
    return rows[0] ? jsonValue<RunSummary | undefined>(rows[0].summary_json, undefined) : undefined;
  }

  async listTrials(runId: string): Promise<TrialResult[]> {
    const rows = await this.query("select trial_json from eval_results where run_id = ? order by task_id, trial", [runId]);
    return rows.map((value) => jsonValue<TrialResult>(value.trial_json, {} as TrialResult));
  }

  async setBaseline(input: SetBaselineInput): Promise<BaselineRecord> {
    const pool = this.requirePool();
    const client = await pool.connect();
    const record: BaselineRecord = {
      id: randomUUID(),
      scopeKey: input.scopeKey,
      ...(input.profileId ? { profileId: input.profileId } : {}),
      suiteId: input.suiteId,
      runId: input.runId,
      label: input.label,
      ...(input.note ? { note: input.note } : {}),
      ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
      isActive: true,
      createdAt: this.clock(),
    };
    try {
      await client.query("begin");
      await client.query(this.sql("update eval_baselines set is_active = 0 where scope_key = ?"), [input.scopeKey]);
      await client.query(this.sql(`
        insert into eval_baselines(id, scope_key, profile_id, suite_id, run_id, label, note, approved_by, is_active, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `), [record.id, record.scopeKey, record.profileId ?? null, record.suiteId, record.runId, record.label, record.note ?? null, record.approvedBy ?? null, 1, record.createdAt]);
      await client.query("commit");
      return record;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async getActiveBaseline(scopeKey: string): Promise<BaselineRecord | undefined> {
    const rows = await this.query("select * from eval_baselines where scope_key = ? and is_active = 1 order by created_at desc limit 1", [scopeKey]);
    return rows[0] ? this.baselineFromRow(rows[0]) : undefined;
  }

  async listBaselines(filter: BaselineFilter = {}): Promise<BaselineRecord[]> {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter.profileId) { clauses.push("profile_id = ?"); args.push(filter.profileId); }
    if (filter.suiteId) { clauses.push("suite_id = ?"); args.push(filter.suiteId); }
    if (filter.activeOnly) clauses.push("is_active = 1");
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const rows = await this.query(`select * from eval_baselines ${where} order by created_at desc limit ?`, [...args, filter.limit ?? 100]);
    return rows.map((value) => this.baselineFromRow(value));
  }

  async saveRegression(record: RegressionRecord): Promise<void> {
    await this.query(`
      insert into eval_regressions(id, baseline_run_id, candidate_run_id, task_id, dimension, classification, baseline_passed, baseline_attempts, candidate_passed, candidate_attempts, delta_pp, p_value, status, note, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(baseline_run_id, candidate_run_id, task_id, dimension) do update set
        classification = excluded.classification,
        baseline_passed = excluded.baseline_passed,
        baseline_attempts = excluded.baseline_attempts,
        candidate_passed = excluded.candidate_passed,
        candidate_attempts = excluded.candidate_attempts,
        delta_pp = excluded.delta_pp,
        p_value = excluded.p_value,
        status = excluded.status,
        note = excluded.note,
        updated_at = excluded.updated_at
    `, [
      record.id,
      record.baselineRunId,
      record.candidateRunId,
      record.taskId,
      record.dimension,
      record.classification,
      record.baselinePassed,
      record.baselineAttempts,
      record.candidatePassed,
      record.candidateAttempts,
      record.deltaPp,
      record.pValue ?? null,
      record.status,
      record.note ?? null,
      record.createdAt,
      record.updatedAt,
    ]);
  }

  async listRegressions(filter: RegressionFilter = {}): Promise<RegressionRecord[]> {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter.baselineRunId) { clauses.push("baseline_run_id = ?"); args.push(filter.baselineRunId); }
    if (filter.candidateRunId) { clauses.push("candidate_run_id = ?"); args.push(filter.candidateRunId); }
    if (filter.taskId) { clauses.push("task_id = ?"); args.push(filter.taskId); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const rows = await this.query(`select * from eval_regressions ${where} order by created_at desc limit ?`, [...args, filter.limit ?? 200]);
    return rows.map((value) => this.regressionFromRow(value));
  }

  async updateRegression(id: string, status: RegressionRecord["status"], note?: string): Promise<RegressionRecord | undefined> {
    await this.query("update eval_regressions set status = ?, note = coalesce(?, note), updated_at = ? where id = ?", [status, note ?? null, this.clock(), id]);
    const rows = await this.query("select * from eval_regressions where id = ?", [id]);
    return rows[0] ? this.regressionFromRow(rows[0]) : undefined;
  }

  async saveAnnotation(input: SaveAnnotationInput): Promise<AnnotationRecord> {
    const record: AnnotationRecord = {
      id: randomUUID(),
      resultId: input.resultId,
      runId: input.runId,
      taskId: input.taskId,
      trial: input.trial,
      label: input.label,
      ...(input.failureTag ? { failureTag: input.failureTag } : {}),
      ...(input.note ? { note: input.note } : {}),
      ...(input.reviewer ? { reviewer: input.reviewer } : {}),
      createdAt: this.clock(),
      updatedAt: this.clock(),
    };
    await this.query(`
      insert into eval_annotations(id, result_id, run_id, task_id, trial, label, failure_tag, note, reviewer, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [record.id, record.resultId, record.runId, record.taskId, record.trial, record.label, record.failureTag ?? null, record.note ?? null, record.reviewer ?? null, record.createdAt, record.updatedAt]);
    return record;
  }

  async listAnnotations(filter: AnnotationFilter = {}): Promise<AnnotationRecord[]> {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter.runId) { clauses.push("run_id = ?"); args.push(filter.runId); }
    if (filter.taskId) { clauses.push("task_id = ?"); args.push(filter.taskId); }
    if (filter.trial !== undefined) { clauses.push("trial = ?"); args.push(filter.trial); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const rows = await this.query(`select * from eval_annotations ${where} order by created_at desc limit ?`, [...args, filter.limit ?? 200]);
    return rows.map((value) => this.annotationFromRow(value));
  }

  async hygiene(filter: HygieneFilter = {}): Promise<TaskHygieneReport> {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter.profileId) { clauses.push("r.profile_id = ?"); args.push(filter.profileId); }
    if (filter.suiteId) { clauses.push("r.suite_id = ?"); args.push(filter.suiteId); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const rows = await this.query(`
      select e.task_id, e.run_id, count(*) as total, sum(e.passed) as passed
      from eval_results e join eval_runs r on r.run_id = e.run_id
      ${where}
      group by e.task_id, e.run_id
    `, args);
    const tasks = new Map<string, { runRates: number[]; passed: number; total: number }>();
    for (const value of rows) {
      const taskId = String(value.task_id);
      const total = Number(value.total);
      const passed = Number(value.passed);
      const current = tasks.get(taskId) ?? { runRates: [], passed: 0, total: 0 };
      current.runRates.push(total > 0 ? passed / total : 0);
      current.total += total;
      current.passed += passed;
      tasks.set(taskId, current);
    }
    const flaky: TaskHygieneReport["flaky"] = [];
    const chronicallyFailing: TaskHygieneReport["chronicallyFailing"] = [];
    const saturated: TaskHygieneReport["saturated"] = [];
    for (const [taskId, item] of tasks) {
      const runs = item.runRates.length;
      if (runs < 1 || item.total < 2) continue;
      const passRate = item.total > 0 ? item.passed / item.total : 0;
      const mean = runs > 0 ? item.runRates.reduce((sum, rate) => sum + rate, 0) / runs : passRate;
      const variance = runs > 1
        ? item.runRates.reduce((sum, rate) => sum + (rate - mean) ** 2, 0) / runs
        : passRate * (1 - passRate);
      const oscillates = item.passed > 0 && item.passed < item.total;
      if (oscillates || variance > 0.0001) flaky.push({ taskId, runs, passRate, variance });
      if (passRate <= 0.2) chronicallyFailing.push({ taskId, runs, passRate });
      if (passRate >= 0.95) saturated.push({ taskId, runs, passRate });
    }
    return {
      ...(filter.profileId ? { profileId: filter.profileId } : {}),
      ...(filter.suiteId ? { suiteId: filter.suiteId } : {}),
      flaky: flaky.sort((a, b) => b.variance - a.variance),
      chronicallyFailing: chronicallyFailing.sort((a, b) => a.passRate - b.passRate),
      saturated: saturated.sort((a, b) => a.passRate - b.passRate),
    };
  }

  async saveDataset(record: DatasetRecord): Promise<void> {
    await this.query(`
      insert into eval_datasets(id, name, version, content_hash, artifact_uri, format, row_count, size_bytes, metadata_json, created_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do nothing
    `, [
      record.id,
      record.name,
      record.version,
      record.contentHash,
      record.artifactUri,
      record.format,
      record.rowCount,
      record.sizeBytes,
      record.metadata || record.digest || record.rowIds || record.supersededRowIds
        ? JSON.stringify({
            ...(record.metadata ?? {}),
            ...(record.digest ? { digest: record.digest } : {}),
            ...(record.rowIds ? { rowIds: record.rowIds } : {}),
            ...(record.supersededRowIds?.length ? { supersededRowIds: record.supersededRowIds } : {}),
          })
        : null,
      record.createdAt,
    ]);
  }

  async listDatasets(): Promise<DatasetRecord[]> {
    const rows = await this.query("select * from eval_datasets order by created_at desc");
    return rows.map((value) => ({
      id: String(value.id),
      name: String(value.name),
      version: String(value.version),
      contentHash: String(value.content_hash),
      artifactUri: String(value.artifact_uri),
      format: String(value.format) as DatasetRecord["format"],
      rowCount: Number(value.row_count),
      sizeBytes: Number(value.size_bytes),
      ...(value.metadata_json ? { metadata: jsonValue(value.metadata_json, {}) } : {}),
      ...datasetRevisionFields(
        value.metadata_json ? jsonValue<Record<string, unknown>>(value.metadata_json, {}) : {},
      ),
      createdAt: String(value.created_at),
    }));
  }

  async saveAgentProfile(record: StoredAgentProfile): Promise<void> {
    await this.query(`
      insert into eval_agent_profiles(profile_id, revision, content_hash, title, spec_json, source, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(profile_id, revision) do update set
        content_hash = excluded.content_hash,
        title = excluded.title,
        spec_json = excluded.spec_json,
        source = excluded.source,
        updated_at = excluded.updated_at
    `, [
      record.id,
      record.revision,
      record.contentHash,
      record.title,
      JSON.stringify(record),
      record.source,
      record.createdAt,
      record.updatedAt,
    ]);
  }

  async getAgentProfile(profileId: string, revision?: number): Promise<StoredAgentProfile | undefined> {
    const rows = revision !== undefined
      ? await this.query("select spec_json from eval_agent_profiles where profile_id = ? and revision = ?", [profileId, revision])
      : await this.query("select spec_json from eval_agent_profiles where profile_id = ? order by revision desc limit 1", [profileId]);
    return rows[0] ? jsonValue<StoredAgentProfile>(rows[0].spec_json, undefined as unknown as StoredAgentProfile) : undefined;
  }

  async listAgentProfiles(): Promise<StoredAgentProfile[]> {
    const rows = await this.query("select spec_json from eval_agent_profiles order by profile_id, revision desc");
    const latest = new Map<string, StoredAgentProfile>();
    for (const value of rows) {
      const record = jsonValue<StoredAgentProfile>(value.spec_json, undefined as unknown as StoredAgentProfile);
      if (record?.id && !latest.has(record.id)) latest.set(record.id, record);
    }
    return [...latest.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async saveProfileDeployment(record: ProfileDeploymentRecord): Promise<void> {
    await this.query(`
      insert into eval_agent_profile_deployments(id, profile_id, revision, content_hash, connection_id, agent_id, version_id, version, deployment_id, knowledge_base_ids_json, status, error, deployed_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do nothing
    `, [
      record.id,
      record.profileId,
      record.revision,
      record.contentHash,
      record.connectionId,
      record.agentId,
      record.versionId ?? null,
      record.version ?? null,
      record.deploymentId ?? null,
      record.knowledgeBaseIds ? JSON.stringify(record.knowledgeBaseIds) : null,
      record.status,
      record.error ?? null,
      record.deployedAt,
    ]);
  }

  async listProfileDeployments(filter: ProfileDeploymentFilter = {}): Promise<ProfileDeploymentRecord[]> {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter.profileId) { clauses.push("profile_id = ?"); args.push(filter.profileId); }
    if (filter.connectionId) { clauses.push("connection_id = ?"); args.push(filter.connectionId); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const rows = await this.query(`select * from eval_agent_profile_deployments ${where} order by deployed_at desc limit ?`, [...args, limit]);
    return rows.map((value) => this.deploymentFromRow(value));
  }

  private deploymentFromRow(value: Record<string, unknown>): ProfileDeploymentRecord {
    return {
      id: String(value.id),
      profileId: String(value.profile_id),
      revision: Number(value.revision),
      contentHash: String(value.content_hash),
      connectionId: String(value.connection_id),
      agentId: String(value.agent_id),
      ...(value.version_id ? { versionId: String(value.version_id) } : {}),
      ...(value.version !== null && value.version !== undefined ? { version: Number(value.version) } : {}),
      ...(value.deployment_id ? { deploymentId: String(value.deployment_id) } : {}),
      ...(value.knowledge_base_ids_json ? { knowledgeBaseIds: jsonValue<string[]>(value.knowledge_base_ids_json, []) } : {}),
      status: String(value.status) as ProfileDeploymentRecord["status"],
      ...(value.error ? { error: String(value.error) } : {}),
      deployedAt: String(value.deployed_at),
    };
  }

  async saveProviderConfig(record: StoredProviderConfig): Promise<void> {
    await this.query(`
      insert into eval_provider_configs(id, name, preset, base_url, model, encrypted_key, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        name = excluded.name,
        preset = excluded.preset,
        base_url = excluded.base_url,
        model = excluded.model,
        encrypted_key = excluded.encrypted_key,
        updated_at = excluded.updated_at
    `, [record.id, record.name, record.preset, record.baseUrl, record.model, record.encryptedKey, record.createdAt, record.updatedAt]);
  }

  async getProviderConfig(id: string): Promise<StoredProviderConfig | undefined> {
    const rows = await this.query("select * from eval_provider_configs where id = ?", [id]);
    return rows[0] ? this.providerConfigFromRow(rows[0]) : undefined;
  }

  async listProviderConfigs(): Promise<StoredProviderConfig[]> {
    const rows = await this.query("select * from eval_provider_configs order by name");
    return rows.map((value) => this.providerConfigFromRow(value));
  }

  async deleteProviderConfig(id: string): Promise<boolean> {
    const rows = await this.query("delete from eval_provider_configs where id = ? returning id", [id]);
    return rows.length > 0;
  }

  private providerConfigFromRow(value: Record<string, unknown>): StoredProviderConfig {
    return {
      id: String(value.id),
      name: String(value.name),
      preset: String(value.preset),
      baseUrl: String(value.base_url),
      model: String(value.model),
      encryptedKey: String(value.encrypted_key),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
    };
  }

  async saveToolConfig(record: StoredToolConfig): Promise<void> {
    await this.query(`
      insert into eval_tool_configs(id, name, kind, description, url, input_schema_json, config_json, required_grants_json, requires_approval, timeout_ms, encrypted_credentials_json, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        name = excluded.name,
        kind = excluded.kind,
        description = excluded.description,
        url = excluded.url,
        input_schema_json = excluded.input_schema_json,
        config_json = excluded.config_json,
        required_grants_json = excluded.required_grants_json,
        requires_approval = excluded.requires_approval,
        timeout_ms = excluded.timeout_ms,
        encrypted_credentials_json = excluded.encrypted_credentials_json,
        updated_at = excluded.updated_at
    `, [
      record.id,
      record.name,
      record.kind,
      record.description,
      record.url,
      JSON.stringify(record.inputSchema),
      JSON.stringify(record.config),
      JSON.stringify(record.requiredGrants),
      record.requiresApproval,
      record.timeoutMs ?? null,
      JSON.stringify(record.encryptedCredentials),
      record.createdAt,
      record.updatedAt,
    ]);
  }

  async getToolConfig(id: string): Promise<StoredToolConfig | undefined> {
    const rows = await this.query("select * from eval_tool_configs where id = ?", [id]);
    return rows[0] ? this.toolConfigFromRow(rows[0]) : undefined;
  }

  async listToolConfigs(): Promise<StoredToolConfig[]> {
    const rows = await this.query("select * from eval_tool_configs order by name");
    return rows.map((value) => this.toolConfigFromRow(value));
  }

  async deleteToolConfig(id: string): Promise<boolean> {
    const rows = await this.query("delete from eval_tool_configs where id = ? returning id", [id]);
    return rows.length > 0;
  }

  private toolConfigFromRow(value: Record<string, unknown>): StoredToolConfig {
    return {
      id: String(value.id),
      name: String(value.name),
      kind: String(value.kind) as StoredToolConfig["kind"],
      description: String(value.description ?? ""),
      url: String(value.url ?? ""),
      inputSchema: jsonValue(value.input_schema_json, {}),
      config: jsonValue(value.config_json, {}),
      requiredGrants: jsonValue<string[]>(value.required_grants_json, []),
      requiresApproval: value.requires_approval === true,
      ...(value.timeout_ms !== null && value.timeout_ms !== undefined ? { timeoutMs: Number(value.timeout_ms) } : {}),
      encryptedCredentials: jsonValue<Record<string, string>>(value.encrypted_credentials_json, {}),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
    };
  }

  async saveWebSearchCredential(record: StoredWebSearchCredential): Promise<void> {
    await this.query(`
      insert into eval_web_search_credentials(provider, encrypted_key, base_url, created_at, updated_at)
      values (?, ?, ?, ?, ?)
      on conflict(provider) do update set
        encrypted_key = excluded.encrypted_key,
        base_url = excluded.base_url,
        updated_at = excluded.updated_at
    `, [record.provider, record.encryptedKey, record.baseUrl, record.createdAt, record.updatedAt]);
  }

  async getWebSearchCredential(provider: string): Promise<StoredWebSearchCredential | undefined> {
    const rows = await this.query("select * from eval_web_search_credentials where provider = ?", [provider]);
    return rows[0] ? this.webSearchCredentialFromRow(rows[0]) : undefined;
  }

  async listWebSearchCredentials(): Promise<StoredWebSearchCredential[]> {
    const rows = await this.query("select * from eval_web_search_credentials order by provider");
    return rows.map((value) => this.webSearchCredentialFromRow(value));
  }

  async deleteWebSearchCredential(provider: string): Promise<boolean> {
    const rows = await this.query("delete from eval_web_search_credentials where provider = ? returning provider", [provider]);
    return rows.length > 0;
  }

  private webSearchCredentialFromRow(value: Record<string, unknown>): StoredWebSearchCredential {
    return {
      provider: String(value.provider) as StoredWebSearchCredential["provider"],
      encryptedKey: String(value.encrypted_key),
      baseUrl: String(value.base_url ?? ""),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
    };
  }

  async saveMcpConnectionConfig(record: StoredMcpConnectionConfig): Promise<void> {
    await this.query(`
      insert into eval_mcp_connection_configs(id, name, server_url, transport, auth_type, catalogue_id, include_tools_json, risk, encrypted_token, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        name = excluded.name,
        server_url = excluded.server_url,
        transport = excluded.transport,
        auth_type = excluded.auth_type,
        catalogue_id = excluded.catalogue_id,
        include_tools_json = excluded.include_tools_json,
        risk = excluded.risk,
        encrypted_token = excluded.encrypted_token,
        updated_at = excluded.updated_at
    `, [
      record.id,
      record.name,
      record.serverUrl,
      record.transport,
      record.authType,
      record.catalogueId,
      JSON.stringify(record.includeTools),
      record.risk,
      record.encryptedToken,
      record.createdAt,
      record.updatedAt,
    ]);
  }

  async getMcpConnectionConfig(id: string): Promise<StoredMcpConnectionConfig | undefined> {
    const rows = await this.query("select * from eval_mcp_connection_configs where id = ?", [id]);
    return rows[0] ? this.mcpConnectionConfigFromRow(rows[0]) : undefined;
  }

  async listMcpConnectionConfigs(): Promise<StoredMcpConnectionConfig[]> {
    const rows = await this.query("select * from eval_mcp_connection_configs order by name");
    return rows.map((value) => this.mcpConnectionConfigFromRow(value));
  }

  async deleteMcpConnectionConfig(id: string): Promise<boolean> {
    const rows = await this.query("delete from eval_mcp_connection_configs where id = ? returning id", [id]);
    return rows.length > 0;
  }

  private mcpConnectionConfigFromRow(value: Record<string, unknown>): StoredMcpConnectionConfig {
    return {
      id: String(value.id),
      name: String(value.name),
      serverUrl: String(value.server_url),
      transport: String(value.transport),
      authType: String(value.auth_type),
      catalogueId: String(value.catalogue_id ?? ""),
      includeTools: jsonValue<string[]>(value.include_tools_json, []),
      risk: String(value.risk ?? ""),
      encryptedToken: String(value.encrypted_token ?? ""),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
    };
  }

  close(): void {
    const pool = this.pool;
    this.pool = undefined;
    void pool?.end();
  }

  private runFromRow(value: Record<string, unknown>): StoredRunRecord {
    return {
      runId: String(value.run_id),
      ...(value.profile_id ? { profileId: String(value.profile_id) } : {}),
      suiteId: String(value.suite_id),
      ...(value.suite_hash ? { suiteHash: String(value.suite_hash) } : {}),
      targetId: String(value.target_id),
      targetAdapter: String(value.target_adapter),
      status: String(value.status) as StoredRunRecord["status"],
      startedAt: String(value.started_at),
      ...(value.completed_at ? { completedAt: String(value.completed_at) } : {}),
      manifest: jsonValue(value.manifest_json, {} as StoredRunRecord["manifest"]),
      ...(value.summary_json ? { summary: jsonValue(value.summary_json, undefined as unknown as RunSummary) } : {}),
      ...(value.artifact_prefix ? { artifactPrefix: String(value.artifact_prefix) } : {}),
    };
  }

  private baselineFromRow(value: Record<string, unknown>): BaselineRecord {
    return {
      id: String(value.id),
      scopeKey: String(value.scope_key),
      ...(value.profile_id ? { profileId: String(value.profile_id) } : {}),
      suiteId: String(value.suite_id),
      runId: String(value.run_id),
      label: String(value.label),
      ...(value.note ? { note: String(value.note) } : {}),
      ...(value.approved_by ? { approvedBy: String(value.approved_by) } : {}),
      isActive: Number(value.is_active) > 0,
      createdAt: String(value.created_at),
    };
  }

  private regressionFromRow(value: Record<string, unknown>): RegressionRecord {
    return {
      id: String(value.id),
      baselineRunId: String(value.baseline_run_id),
      candidateRunId: String(value.candidate_run_id),
      taskId: String(value.task_id),
      dimension: String(value.dimension) as RegressionRecord["dimension"],
      classification: String(value.classification) as RegressionRecord["classification"],
      baselinePassed: Number(value.baseline_passed),
      baselineAttempts: Number(value.baseline_attempts),
      candidatePassed: Number(value.candidate_passed),
      candidateAttempts: Number(value.candidate_attempts),
      deltaPp: Number(value.delta_pp),
      ...(value.p_value !== null && value.p_value !== undefined ? { pValue: Number(value.p_value) } : {}),
      status: String(value.status) as RegressionRecord["status"],
      ...(value.note ? { note: String(value.note) } : {}),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
    };
  }

  private annotationFromRow(value: Record<string, unknown>): AnnotationRecord {
    return {
      id: String(value.id),
      resultId: String(value.result_id),
      runId: String(value.run_id),
      taskId: String(value.task_id),
      trial: Number(value.trial),
      label: String(value.label) as AnnotationRecord["label"],
      ...(value.failure_tag ? { failureTag: String(value.failure_tag) } : {}),
      ...(value.note ? { note: String(value.note) } : {}),
      ...(value.reviewer ? { reviewer: String(value.reviewer) } : {}),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
    };
  }
}
