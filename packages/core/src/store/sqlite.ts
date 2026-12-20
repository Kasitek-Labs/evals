import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AnnotationRecord,
  BaselineEvent,
  BaselineRecord,
  DatasetRecord,
  EvaluationEnvironmentFilter,
  EvaluationEnvironmentRecord,
  EnvironmentLeaseRecord,
  EnvironmentQuarantineRecord,
  ExternalOperationReceipt,
  GateVerdict,
  PlanExecutionRecord,
  ProfileDeploymentRecord,
  ProfileDraftRecord,
  ProfileLifecycleRecord,
  RegressionPlanRecord,
  RegressionRecord,
  RegressionTriageRecord,
  RegressionTriageUpdate,
  RunSummary,
  StoredAgentProfile,
  StoredRunRecord,
  SuiteSnapshotRecord,
  TaskHygieneReport,
  TrialResult,
  WorkspaceConnectionAuditEvent,
  WorkspaceConnectionRecord,
} from "@kasitek/evals-contracts";
import {
  resultIdFor,
  type AnnotationFilter,
  type BaselineFilter,
  type EvalStore,
  type GateVerdictFilter,
  type HygieneFilter,
  type PlanExecutionFilter,
  type PlanRecordFilter,
  type ProfileDeploymentFilter,
  type RegressionFilter,
  type RunFilter,
  type SaveAnnotationInput,
  type SetBaselineInput,
  type WorkspaceConnectionAuditFilter,
  type WorkspaceConnectionFilter,
  type EnvironmentLeaseFilter,
  type EnvironmentQuarantineFilter,
  type ExternalOperationReceiptFilter,
} from "./types.js";
import type { StoredToolConfig } from "../tool-configs.js";
import type { StoredProviderConfig, StoredWebSearchCredential } from "../secrets.js";
import type { StoredMcpConnectionConfig } from "../mcp-connections.js";
import type { StoredWorkspaceConnection } from "../workspace-connections.js";

const SCHEMA_VERSION = 9;

class BaselineConflictError extends Error {
  readonly code = "BASELINE_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "BaselineConflictError";
  }
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function now(): string {
  return new Date().toISOString();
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

function row(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export interface SqliteEvalStoreOptions {
  path?: string;
  now?: () => string;
}

export class SqliteEvalStore implements EvalStore {
  readonly path: string;
  private readonly clock: () => string;
  private db?: DatabaseSync;

  constructor(options: SqliteEvalStoreOptions = {}) {
    const path = options.path ?? process.env.EVALS_DB_PATH ?? join(process.cwd(), ".runtime", "evals.db");
    this.path = path === ":memory:" ? path : resolve(path);
    this.clock = options.now ?? now;
  }

  async init(): Promise<void> {
    if (this.db) return;
    if (this.path !== ":memory:") await mkdir(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path);
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = OFF;");
    this.migrate(db);
    this.db = db;
  }

  private migrate(db: DatabaseSync): void {
    db.exec(`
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
        spec_json text not null,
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
        manifest_json text not null,
        summary_json text,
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
        score real not null,
        status text not null,
        failure_category text,
        dimensions_json text,
        grades_json text,
        trial_json text not null,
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
        tool_sequence_json text,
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
        delta_pp real not null,
        p_value real,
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
        metadata_json text,
        created_at text not null
      );
      create table if not exists eval_agent_profiles (
        profile_id text not null,
        revision integer not null,
        content_hash text not null,
        title text not null,
        spec_json text not null,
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
        knowledge_base_ids_json text,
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
        input_schema_json text not null,
        config_json text not null,
        required_grants_json text not null,
        requires_approval integer not null,
        timeout_ms integer,
        encrypted_credentials_json text not null,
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
        include_tools_json text not null,
        risk text not null,
        encrypted_token text not null,
        created_at text not null,
        updated_at text not null
      );
      create table if not exists eval_profile_lifecycle (
        profile_id text primary key,
        status text not null,
        draft_revision integer,
        published_revision integer,
        suites_json text not null,
        tags_json text not null,
        archived_at text,
        archived_from_status text,
        created_at text not null,
        updated_at text not null,
        created_by text
      );
      create table if not exists eval_profile_drafts (
        profile_id text primary key,
        base_revision integer,
        draft_json text not null,
        updated_at text not null
      );
      create table if not exists eval_baseline_meta (
        baseline_id text primary key,
        workspace_id text,
        subject_id text,
        axis text,
        fingerprint text,
        plan_id text,
        reason text,
        previous_baseline_id text
      );
      create table if not exists eval_baseline_events (
        id text primary key,
        scope_key text not null,
        baseline_id text not null,
        run_id text not null,
        action text not null,
        actor text not null,
        reason text,
        previous_baseline_id text,
        created_at text not null
      );
      create index if not exists eval_baseline_events_scope_idx on eval_baseline_events(scope_key, created_at desc);
      create table if not exists eval_regression_triage (
        regression_id text primary key,
        owner text,
        severity text,
        expected text,
        observed text,
        first_divergent_step_json text,
        effect_diff_json text,
        linked_fix_run_id text,
        history_json text not null,
        reopened_count integer not null default 0,
        updated_at text not null
      );
      create table if not exists eval_regression_plans (
        plan_id text not null,
        revision integer not null,
        content_hash text not null,
        status text not null,
        spec_json text not null,
        workspace_id text,
        created_at text not null,
        updated_at text not null,
        created_by text,
        archived_at text,
        note text,
        source_preset text,
        primary key (plan_id, revision)
      );
      create index if not exists eval_regression_plans_plan_idx on eval_regression_plans(plan_id, revision desc);
      create table if not exists eval_environments (
        environment_id text not null,
        revision integer not null,
        content_hash text not null,
        status text not null,
        workspace_id text not null,
        spec_json text not null,
        created_at text not null,
        updated_at text not null,
        created_by text,
        archived_at text,
        note text,
        primary key (environment_id, revision)
      );
      create index if not exists eval_environments_environment_idx on eval_environments(environment_id, revision desc);
      create table if not exists eval_workspace_connections (
        id text primary key,
        workspace_id text not null,
        name text not null,
        kind text not null,
        status text not null,
        record_json text not null,
        updated_at text not null
      );
      create index if not exists eval_workspace_connections_workspace_idx on eval_workspace_connections(workspace_id, kind);
      create table if not exists eval_workspace_connection_audits (
        id text primary key,
        workspace_id text not null,
        connection_id text not null,
        action text not null,
        actor text not null,
        at text not null,
        record_json text not null
      );
      create index if not exists eval_workspace_connection_audits_connection_idx on eval_workspace_connection_audits(connection_id, at desc);
      create table if not exists eval_environment_leases (
        lease_id text primary key,
        workspace_id text not null,
        execution_id text not null,
        job_id text not null,
        provider text not null,
        phase text not null,
        cleanup_status text not null,
        expires_at text not null,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists eval_environment_leases_exec_idx on eval_environment_leases(execution_id, created_at);
      create index if not exists eval_environment_leases_workspace_idx on eval_environment_leases(workspace_id, phase);
      create table if not exists eval_environment_quarantines (
        id text primary key,
        workspace_id text not null,
        provider text not null,
        resource_id text not null,
        status text not null,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists eval_environment_quarantines_resource_idx on eval_environment_quarantines(provider, resource_id, status);
      create table if not exists eval_external_operation_receipts (
        id text primary key,
        workspace_id text not null,
        scope_id text not null,
        service text not null,
        idempotency_key text not null,
        status text not null,
        record_json text not null,
        created_at text not null,
        updated_at text not null,
        unique(workspace_id, service, idempotency_key)
      );
      create index if not exists eval_external_operation_receipts_scope_idx on eval_external_operation_receipts(scope_id, service);
      create table if not exists eval_plan_executions (
        execution_id text primary key,
        plan_id text not null,
        plan_revision integer not null,
        workspace_id text not null,
        status text not null,
        idempotency_key text,
        parent_execution_id text,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists eval_plan_executions_plan_idx on eval_plan_executions(plan_id, created_at desc);
      create table if not exists eval_gate_verdicts (
        id text primary key,
        plan_execution_id text,
        baseline_run_id text,
        candidate_run_id text,
        verdict text not null,
        record_json text not null,
        created_at text not null
      );
      create index if not exists eval_gate_verdicts_exec_idx on eval_gate_verdicts(plan_execution_id);
    `);
    const existing = db.prepare("select version from schema_migrations where version = ?").get(SCHEMA_VERSION);
    if (!existing) {
      db.prepare("insert into schema_migrations(version, applied_at) values (?, ?)").run(SCHEMA_VERSION, this.clock());
    }
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new Error("EvalStore is not initialized; call init()");
    return this.db;
  }

  async saveSuiteSnapshot(record: SuiteSnapshotRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_suite_snapshots(suite_hash, suite_id, title, suite_kind, task_count, spec_json, created_at)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict(suite_hash) do nothing
    `).run(
      record.suiteHash,
      record.suiteId,
      record.title,
      record.suiteKind,
      record.taskCount,
      JSON.stringify(record.spec),
      record.createdAt,
    );
  }

  async getSuiteSnapshot(suiteHash: string): Promise<SuiteSnapshotRecord | undefined> {
    const value = this.requireDb().prepare("select * from eval_suite_snapshots where suite_hash = ?").get(suiteHash);
    if (!value) return undefined;
    const item = row(value);
    return {
      suiteHash: String(item.suite_hash),
      suiteId: String(item.suite_id),
      title: String(item.title),
      suiteKind: String(item.suite_kind) as SuiteSnapshotRecord["suiteKind"],
      taskCount: Number(item.task_count),
      spec: parseJson(item.spec_json, {} as SuiteSnapshotRecord["spec"]),
      createdAt: String(item.created_at),
    };
  }

  async saveRun(record: StoredRunRecord): Promise<void> {
    this.requireDb().prepare(`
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
    `).run(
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
    );
  }

  async saveTrial(trial: TrialResult): Promise<void> {
    const db = this.requireDb();
    const resultId = resultIdFor(trial.runId, trial.taskId, trial.trial);
    db.prepare(`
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
    `).run(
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
    );
    const trajectory = trial.execution.trajectory;
    if (trajectory && !Array.isArray(trajectory) && Array.isArray(trajectory.steps)) {
      const toolSequence = trajectory.steps.flatMap((step) => (step.tool_calls ?? []).map((call) => call.function_name));
      const toolErrors = trajectory.steps.reduce((count, step) => count + (step.observation?.results ?? []).filter((res) => {
        const extra = row(res.extra);
        return extra.status === "error" || extra.status === "denied";
      }).length, 0);
      const approvals = trajectory.steps.reduce((count, step) => count + (step.observation?.results ?? []).filter((res) => row(row(res.extra)).kind === "approval").length, 0);
      db.prepare(`
        insert into eval_traces(result_id, run_id, task_id, trial, schema_version, step_count, tool_sequence_json, tool_error_count, approval_count, trace_uri)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(result_id) do update set
          schema_version = excluded.schema_version,
          step_count = excluded.step_count,
          tool_sequence_json = excluded.tool_sequence_json,
          tool_error_count = excluded.tool_error_count,
          approval_count = excluded.approval_count,
          trace_uri = excluded.trace_uri
      `).run(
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
      );
    }
  }

  async finalizeRun(runId: string, summary: RunSummary): Promise<void> {
    this.requireDb().prepare(`
      update eval_runs set status = ?, completed_at = ?, summary_json = ? where run_id = ?
    `).run(summary.status, summary.completedAt, JSON.stringify(summary), runId);
  }

  async getRun(runId: string): Promise<StoredRunRecord | undefined> {
    const value = this.requireDb().prepare("select * from eval_runs where run_id = ?").get(runId);
    return value ? this.runFromRow(row(value)) : undefined;
  }

  async listRuns(filter: RunFilter = {}): Promise<StoredRunRecord[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.profileId) { clauses.push("profile_id = ?"); args.push(filter.profileId); }
    if (filter.suiteId) { clauses.push("suite_id = ?"); args.push(filter.suiteId); }
    if (filter.targetId) { clauses.push("target_id = ?"); args.push(filter.targetId); }
    if (filter.experimentId) { clauses.push("json_extract(manifest_json, '$.experimentId') = ?"); args.push(filter.experimentId); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 100));
    const values = this.requireDb().prepare(`select * from eval_runs ${where} order by started_at desc limit ?`).all(...args, limit);
    return values.map((value) => this.runFromRow(row(value)));
  }

  async getSummary(runId: string): Promise<RunSummary | undefined> {
    const value = this.requireDb().prepare("select summary_json from eval_runs where run_id = ?").get(runId);
    return parseJson<RunSummary | undefined>(row(value).summary_json, undefined);
  }

  async listTrials(runId: string): Promise<TrialResult[]> {
    const values = this.requireDb().prepare("select trial_json from eval_results where run_id = ? order by task_id, trial").all(runId);
    return values.map((value) => parseJson<TrialResult>(row(value).trial_json, {} as TrialResult));
  }

  async setBaseline(input: SetBaselineInput): Promise<BaselineRecord> {
    const db = this.requireDb();
    const createdAt = this.clock();
    db.exec("begin");
    try {
      const activeValue = db.prepare("select * from eval_baselines where scope_key = ? and is_active = 1 order by created_at desc limit 1").get(input.scopeKey);
      const active = activeValue ? this.baselineFromRow(row(activeValue)) : undefined;
      if (input.expectedActiveId !== undefined && (active?.id ?? null) !== input.expectedActiveId) {
        throw new BaselineConflictError(
          `baseline scope changed concurrently (expected ${input.expectedActiveId ?? "none"}, found ${active?.id ?? "none"})`,
        );
      }
      const previousBaselineId = input.previousBaselineId ?? active?.id;
      db.prepare("update eval_baselines set is_active = 0 where scope_key = ?").run(input.scopeKey);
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
        createdAt,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.subjectId ? { subjectId: input.subjectId } : {}),
        ...(input.axis ? { axis: input.axis } : {}),
        ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
        ...(input.planId ? { planId: input.planId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(previousBaselineId ? { previousBaselineId } : {}),
      };
      db.prepare(`
        insert into eval_baselines(id, scope_key, profile_id, suite_id, run_id, label, note, approved_by, is_active, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(record.id, record.scopeKey, record.profileId ?? null, record.suiteId, record.runId, record.label, record.note ?? null, record.approvedBy ?? null, 1, record.createdAt);
      db.prepare(`
        insert into eval_baseline_meta(baseline_id, workspace_id, subject_id, axis, fingerprint, plan_id, reason, previous_baseline_id)
        values (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.id,
        input.workspaceId ?? null,
        input.subjectId ?? null,
        input.axis ?? null,
        input.fingerprint ?? null,
        input.planId ?? null,
        input.reason ?? null,
        previousBaselineId ?? null,
      );
      const event: BaselineEvent = {
        id: randomUUID(),
        scopeKey: input.scopeKey,
        baselineId: record.id,
        runId: record.runId,
        action: input.eventAction ?? (active ? "promoted" : "initial_approval"),
        actor: input.approvedBy ?? input.actor ?? "local-owner",
        ...(input.reason ? { reason: input.reason } : {}),
        ...(previousBaselineId ? { previousBaselineId } : {}),
        createdAt,
      };
      db.prepare(`
        insert into eval_baseline_events(id, scope_key, baseline_id, run_id, action, actor, reason, previous_baseline_id, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(event.id, event.scopeKey, event.baselineId, event.runId, event.action, event.actor, event.reason ?? null, event.previousBaselineId ?? null, event.createdAt);
      db.exec("commit");
      return record;
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  async getActiveBaseline(scopeKey: string): Promise<BaselineRecord | undefined> {
    const value = this.requireDb().prepare(`
      select b.*, m.workspace_id as meta_workspace_id, m.subject_id as meta_subject_id, m.axis as meta_axis,
             m.fingerprint as meta_fingerprint, m.plan_id as meta_plan_id, m.reason as meta_reason,
             m.previous_baseline_id as meta_previous_baseline_id
      from eval_baselines b left join eval_baseline_meta m on m.baseline_id = b.id
      where b.scope_key = ? and b.is_active = 1 order by b.created_at desc limit 1
    `).get(scopeKey);
    return value ? this.baselineFromRow(row(value)) : undefined;
  }

  async listBaselines(filter: BaselineFilter = {}): Promise<BaselineRecord[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.profileId) { clauses.push("b.profile_id = ?"); args.push(filter.profileId); }
    if (filter.suiteId) { clauses.push("b.suite_id = ?"); args.push(filter.suiteId); }
    if (filter.scopeKey) { clauses.push("b.scope_key = ?"); args.push(filter.scopeKey); }
    if (filter.workspaceId) { clauses.push("m.workspace_id = ?"); args.push(filter.workspaceId); }
    if (filter.subjectId) { clauses.push("m.subject_id = ?"); args.push(filter.subjectId); }
    if (filter.axis) { clauses.push("m.axis = ?"); args.push(filter.axis); }
    if (filter.fingerprint) { clauses.push("m.fingerprint = ?"); args.push(filter.fingerprint); }
    if (filter.activeOnly) clauses.push("b.is_active = 1");
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const values = this.requireDb().prepare(`
      select b.*, m.workspace_id as meta_workspace_id, m.subject_id as meta_subject_id, m.axis as meta_axis,
             m.fingerprint as meta_fingerprint, m.plan_id as meta_plan_id, m.reason as meta_reason,
             m.previous_baseline_id as meta_previous_baseline_id
      from eval_baselines b left join eval_baseline_meta m on m.baseline_id = b.id
      ${where} order by b.created_at desc limit ?
    `).all(...args, filter.limit ?? 100);
    return values.map((value) => this.baselineFromRow(row(value)));
  }

  async listBaselineEvents(scopeKey?: string): Promise<BaselineEvent[]> {
    const values = scopeKey
      ? this.requireDb().prepare("select * from eval_baseline_events where scope_key = ? order by created_at desc limit 500").all(scopeKey)
      : this.requireDb().prepare("select * from eval_baseline_events order by created_at desc limit 500").all();
    return values.map((value) => {
      const item = row(value);
      return {
        id: String(item.id),
        scopeKey: String(item.scope_key),
        baselineId: String(item.baseline_id),
        runId: String(item.run_id),
        action: String(item.action) as BaselineEvent["action"],
        actor: String(item.actor),
        ...(item.reason ? { reason: String(item.reason) } : {}),
        ...(item.previous_baseline_id ? { previousBaselineId: String(item.previous_baseline_id) } : {}),
        createdAt: String(item.created_at),
      };
    });
  }

  async saveRegression(record: RegressionRecord): Promise<void> {
    this.requireDb().prepare(`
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
    `).run(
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
    );
  }

  async listRegressions(filter: RegressionFilter = {}): Promise<RegressionRecord[]> {
    const clauses: string[] = [];
    const args: string[] = [];
    if (filter.baselineRunId) { clauses.push("r.baseline_run_id = ?"); args.push(filter.baselineRunId); }
    if (filter.candidateRunId) { clauses.push("r.candidate_run_id = ?"); args.push(filter.candidateRunId); }
    if (filter.taskId) { clauses.push("r.task_id = ?"); args.push(filter.taskId); }
    if (filter.status) { clauses.push("r.status = ?"); args.push(filter.status); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const values = this.requireDb().prepare(`
      select r.*, t.owner as t_owner, t.severity as t_severity, t.expected as t_expected, t.observed as t_observed,
             t.first_divergent_step_json as t_first_divergent_step, t.effect_diff_json as t_effect_diff,
             t.linked_fix_run_id as t_linked_fix_run_id, t.history_json as t_history, t.reopened_count as t_reopened_count
      from eval_regressions r left join eval_regression_triage t on t.regression_id = r.id
      ${where} order by r.created_at desc limit ?
    `).all(...args, filter.limit ?? 200);
    return values.map((value) => this.regressionFromRow(row(value)));
  }

  async updateRegression(id: string, status: RegressionRecord["status"], note?: string): Promise<RegressionRecord | undefined> {
    const db = this.requireDb();
    const now = this.clock();
    db.prepare("update eval_regressions set status = ?, note = coalesce(?, note), updated_at = ? where id = ?").run(status, note ?? null, now, id);
    const current = db.prepare("select * from eval_regressions where id = ?").get(id);
    if (!current) return undefined;
    const existingTriage = await this.getRegressionTriage(id);
    const action: RegressionTriageRecord["history"][number]["action"] =
      status === "confirmed" ? "confirmed" : status === "resolved" ? "resolved" : status === "waived" ? "waived" : "opened";
    const triage: RegressionTriageRecord = {
      regressionId: id,
      ...(existingTriage ?? {}),
      history: [
        ...(existingTriage?.history ?? []),
        {
          at: now,
          actor: "local-owner",
          action,
          ...(note ? { note } : {}),
        },
      ],
      reopenedCount: existingTriage?.reopenedCount ?? 0,
      updatedAt: now,
    };
    await this.saveRegressionTriage(triage);
    const value = db.prepare("select * from eval_regressions where id = ?").get(id);
    return value ? this.regressionWithTriage(this.regressionFromRow(row(value)), triage) : undefined;
  }

  async saveRegressionTriage(record: RegressionTriageRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_regression_triage(regression_id, owner, severity, expected, observed, first_divergent_step_json, effect_diff_json, linked_fix_run_id, history_json, reopened_count, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(regression_id) do update set
        owner = excluded.owner,
        severity = excluded.severity,
        expected = excluded.expected,
        observed = excluded.observed,
        first_divergent_step_json = excluded.first_divergent_step_json,
        effect_diff_json = excluded.effect_diff_json,
        linked_fix_run_id = excluded.linked_fix_run_id,
        history_json = excluded.history_json,
        reopened_count = excluded.reopened_count,
        updated_at = excluded.updated_at
    `).run(
      record.regressionId,
      record.owner ?? null,
      record.severity ?? null,
      record.expected ?? null,
      record.observed ?? null,
      record.firstDivergentStep ? JSON.stringify(record.firstDivergentStep) : null,
      record.effectDiff ? JSON.stringify(record.effectDiff) : null,
      record.linkedFixRunId ?? null,
      JSON.stringify(record.history),
      record.reopenedCount,
      record.updatedAt,
    );
  }

  async getRegressionTriage(regressionId: string): Promise<RegressionTriageRecord | undefined> {
    const value = this.requireDb().prepare("select * from eval_regression_triage where regression_id = ?").get(regressionId);
    if (!value) return undefined;
    const item = row(value);
    return {
      regressionId: String(item.regression_id),
      ...(item.owner ? { owner: String(item.owner) } : {}),
      ...(item.severity ? { severity: String(item.severity) as RegressionTriageRecord["severity"] } : {}),
      ...(item.expected ? { expected: String(item.expected) } : {}),
      ...(item.observed ? { observed: String(item.observed) } : {}),
      ...(item.first_divergent_step_json ? { firstDivergentStep: parseJson<Record<string, import("@kasitek/evals-contracts").JsonValue>>(item.first_divergent_step_json, {}) } : {}),
      ...(item.effect_diff_json ? { effectDiff: parseJson<Record<string, import("@kasitek/evals-contracts").JsonValue>>(item.effect_diff_json, {}) } : {}),
      ...(item.linked_fix_run_id ? { linkedFixRunId: String(item.linked_fix_run_id) } : {}),
      history: parseJson<RegressionTriageRecord["history"]>(item.history_json, []),
      reopenedCount: Number(item.reopened_count ?? 0),
      updatedAt: String(item.updated_at),
    };
  }

  async updateRegressionTriage(id: string, update: RegressionTriageUpdate): Promise<RegressionRecord | undefined> {
    const db = this.requireDb();
    const baseValue = db.prepare("select * from eval_regressions where id = ?").get(id);
    if (!baseValue) return undefined;
    const base = this.regressionFromRow(row(baseValue));
    const now = this.clock();
    const actor = update.actor ?? "local-owner";
    const existing = await this.getRegressionTriage(id);
    const action = update.action
      ?? (update.status === "confirmed" ? "confirm" : update.status === "resolved" ? "resolve" : update.status === "waived" ? "waive" : update.status === "open" ? "reopen" : update.linkedFixRunId ? "link_fix" : "note");
    let status: RegressionRecord["status"] = update.status ?? base.status;
    if (action === "confirm") status = "confirmed";
    else if (action === "resolve") status = "resolved";
    else if (action === "waive") status = "waived";
    else if (action === "reopen" || action === "open") status = "open";
    const reopened = action === "reopen" || (existing?.reopenedCount !== undefined && existing.reopenedCount > 0 && update.action === "reopen");
    const historyAction: RegressionTriageRecord["history"][number]["action"] =
      action === "confirm" ? "confirmed" : action === "resolve" ? "resolved" : action === "waive" ? "waived"
        : action === "reopen" ? "reopened" : action === "link_fix" ? "linked_fix" : "note";
    const note = update.note;
    const history = [
      ...(existing?.history ?? []),
      {
        at: now,
        actor,
        action: historyAction,
        ...(note ? { note } : {}),
        ...(update.linkedFixRunId ? { linkedFixRunId: update.linkedFixRunId } : {}),
      },
    ];
    const triage: RegressionTriageRecord = {
      regressionId: id,
      ...(existing ?? {}),
      ...(update.owner !== undefined ? { owner: update.owner } : {}),
      ...(update.severity !== undefined ? { severity: update.severity } : {}),
      ...(update.expected !== undefined ? { expected: update.expected } : {}),
      ...(update.observed !== undefined ? { observed: update.observed } : {}),
      ...(update.firstDivergentStep !== undefined ? { firstDivergentStep: update.firstDivergentStep } : {}),
      ...(update.effectDiff !== undefined ? { effectDiff: update.effectDiff } : {}),
      ...(update.linkedFixRunId !== undefined ? { linkedFixRunId: update.linkedFixRunId } : {}),
      history,
      reopenedCount: (existing?.reopenedCount ?? 0) + (reopened ? 1 : 0),
      updatedAt: now,
    };
    await this.saveRegressionTriage(triage);
    db.prepare("update eval_regressions set status = ?, note = coalesce(?, note), updated_at = ? where id = ?").run(status, note ?? null, now, id);
    const value = db.prepare("select * from eval_regressions where id = ?").get(id);
    return value ? this.regressionWithTriage(this.regressionFromRow(row(value)), triage) : undefined;
  }

  private regressionWithTriage(record: RegressionRecord, triage?: RegressionTriageRecord): RegressionRecord {
    if (!triage) return record;
    return {
      ...record,
      ...(triage.owner ? { owner: triage.owner } : {}),
      ...(triage.severity ? { severity: triage.severity } : {}),
      ...(triage.expected ? { expected: triage.expected } : {}),
      ...(triage.observed ? { observed: triage.observed } : {}),
      ...(triage.linkedFixRunId ? { linkedFixRunId: triage.linkedFixRunId } : {}),
      ...(triage.firstDivergentStep ? { firstDivergentStep: triage.firstDivergentStep } : {}),
      ...(triage.effectDiff ? { effectDiff: triage.effectDiff } : {}),
      history: triage.history,
      reopenedCount: triage.reopenedCount,
    };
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
    this.requireDb().prepare(`
      insert into eval_annotations(id, result_id, run_id, task_id, trial, label, failure_tag, note, reviewer, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.id, record.resultId, record.runId, record.taskId, record.trial, record.label, record.failureTag ?? null, record.note ?? null, record.reviewer ?? null, record.createdAt, record.updatedAt);
    return record;
  }

  async listAnnotations(filter: AnnotationFilter = {}): Promise<AnnotationRecord[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.runId) { clauses.push("run_id = ?"); args.push(filter.runId); }
    if (filter.taskId) { clauses.push("task_id = ?"); args.push(filter.taskId); }
    if (filter.trial !== undefined) { clauses.push("trial = ?"); args.push(filter.trial); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const values = this.requireDb().prepare(`select * from eval_annotations ${where} order by created_at desc limit ?`).all(...args, filter.limit ?? 200);
    return values.map((value) => this.annotationFromRow(row(value)));
  }

  async hygiene(filter: HygieneFilter = {}): Promise<TaskHygieneReport> {
    const clauses: string[] = [];
    const args: string[] = [];
    if (filter.profileId) { clauses.push("r.profile_id = ?"); args.push(filter.profileId); }
    if (filter.suiteId) { clauses.push("r.suite_id = ?"); args.push(filter.suiteId); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const values = this.requireDb().prepare(`
      select e.task_id, e.run_id, count(*) as total, sum(e.passed) as passed
      from eval_results e join eval_runs r on r.run_id = e.run_id
      ${where}
      group by e.task_id, e.run_id
    `).all(...args);
    const tasks = new Map<string, { runRates: number[]; passed: number; total: number }>();
    for (const value of values) {
      const item = row(value);
      const taskId = String(item.task_id);
      const total = Number(item.total);
      const passed = Number(item.passed);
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
    this.requireDb().prepare(`
      insert into eval_datasets(id, name, version, content_hash, artifact_uri, format, row_count, size_bytes, metadata_json, created_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do nothing
    `).run(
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
    );
  }

  async listDatasets(): Promise<DatasetRecord[]> {
    const values = this.requireDb().prepare("select * from eval_datasets order by created_at desc").all();
    return values.map((value) => {
      const item = row(value);
      return {
        id: String(item.id),
        name: String(item.name),
        version: String(item.version),
        contentHash: String(item.content_hash),
        artifactUri: String(item.artifact_uri),
        format: String(item.format) as DatasetRecord["format"],
        rowCount: Number(item.row_count),
        sizeBytes: Number(item.size_bytes),
        ...(item.metadata_json ? { metadata: parseJson<DatasetRecord["metadata"]>(item.metadata_json, {}) } : {}),
        ...datasetRevisionFields(item.metadata_json ? parseJson<Record<string, unknown>>(item.metadata_json, {}) : {}),
        createdAt: String(item.created_at),
      };
    });
  }

  async saveAgentProfile(record: StoredAgentProfile): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_agent_profiles(profile_id, revision, content_hash, title, spec_json, source, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(profile_id, revision) do update set
        content_hash = excluded.content_hash,
        title = excluded.title,
        spec_json = excluded.spec_json,
        source = excluded.source,
        updated_at = excluded.updated_at
    `).run(
      record.id,
      record.revision,
      record.contentHash,
      record.title,
      JSON.stringify(record),
      record.source,
      record.createdAt,
      record.updatedAt,
    );
  }

  async getAgentProfile(profileId: string, revision?: number): Promise<StoredAgentProfile | undefined> {
    const value = revision !== undefined
      ? this.requireDb().prepare("select spec_json from eval_agent_profiles where profile_id = ? and revision = ?").get(profileId, revision)
      : this.requireDb().prepare("select spec_json from eval_agent_profiles where profile_id = ? order by revision desc limit 1").get(profileId);
    return value ? parseJson<StoredAgentProfile>(row(value).spec_json, undefined as unknown as StoredAgentProfile) : undefined;
  }

  async listAgentProfiles(): Promise<StoredAgentProfile[]> {
    const values = this.requireDb().prepare("select spec_json from eval_agent_profiles order by profile_id, revision desc").all();
    const latest = new Map<string, StoredAgentProfile>();
    for (const value of values) {
      const record = parseJson<StoredAgentProfile>(row(value).spec_json, undefined as unknown as StoredAgentProfile);
      if (record?.id && !latest.has(record.id)) latest.set(record.id, record);
    }
    return [...latest.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async listAgentProfileRevisions(profileId: string): Promise<StoredAgentProfile[]> {
    const values = this.requireDb().prepare("select spec_json from eval_agent_profiles where profile_id = ? order by revision asc").all(profileId);
    return values
      .map((value) => parseJson<StoredAgentProfile>(row(value).spec_json, undefined as unknown as StoredAgentProfile))
      .filter((record): record is StoredAgentProfile => Boolean(record?.id));
  }

  async saveProfileDraft(record: ProfileDraftRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_profile_drafts(profile_id, base_revision, draft_json, updated_at)
      values (?, ?, ?, ?)
      on conflict(profile_id) do update set
        base_revision = excluded.base_revision,
        draft_json = excluded.draft_json,
        updated_at = excluded.updated_at
    `).run(record.profileId, record.baseRevision ?? null, JSON.stringify(record.draft), record.updatedAt);
  }

  async getProfileDraft(profileId: string): Promise<ProfileDraftRecord | undefined> {
    const value = this.requireDb().prepare("select * from eval_profile_drafts where profile_id = ?").get(profileId);
    if (!value) return undefined;
    const item = row(value);
    return {
      profileId: String(item.profile_id),
      baseRevision: item.base_revision === null || item.base_revision === undefined ? null : Number(item.base_revision),
      draft: parseJson<ProfileDraftRecord["draft"]>(item.draft_json, undefined as unknown as ProfileDraftRecord["draft"]),
      updatedAt: String(item.updated_at),
    };
  }

  async deleteProfileDraft(profileId: string): Promise<boolean> {
    const result = this.requireDb().prepare("delete from eval_profile_drafts where profile_id = ?").run(profileId);
    return Number((result as { changes?: number }).changes ?? 0) > 0;
  }

  async saveProfileLifecycle(record: ProfileLifecycleRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_profile_lifecycle(profile_id, status, draft_revision, published_revision, suites_json, tags_json, archived_at, archived_from_status, created_at, updated_at, created_by)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(profile_id) do update set
        status = excluded.status,
        draft_revision = excluded.draft_revision,
        published_revision = excluded.published_revision,
        suites_json = excluded.suites_json,
        tags_json = excluded.tags_json,
        archived_at = excluded.archived_at,
        archived_from_status = excluded.archived_from_status,
        updated_at = excluded.updated_at,
        created_by = excluded.created_by
    `).run(
      record.profileId,
      record.status,
      record.draftRevision ?? null,
      record.publishedRevision ?? null,
      JSON.stringify(record.suites),
      JSON.stringify(record.tags),
      record.archivedAt ?? null,
      record.archivedFromStatus ?? null,
      record.createdAt,
      record.updatedAt,
      record.createdBy ?? null,
    );
  }

  async getProfileLifecycle(profileId: string): Promise<ProfileLifecycleRecord | undefined> {
    const value = this.requireDb().prepare("select * from eval_profile_lifecycle where profile_id = ?").get(profileId);
    return value ? this.profileLifecycleFromRow(row(value)) : undefined;
  }

  async listProfileLifecycles(): Promise<ProfileLifecycleRecord[]> {
    const values = this.requireDb().prepare("select * from eval_profile_lifecycle order by profile_id").all();
    return values.map((value) => this.profileLifecycleFromRow(row(value)));
  }

  private profileLifecycleFromRow(value: Record<string, unknown>): ProfileLifecycleRecord {
    return {
      profileId: String(value.profile_id),
      status: String(value.status) as ProfileLifecycleRecord["status"],
      draftRevision: value.draft_revision === null || value.draft_revision === undefined ? null : Number(value.draft_revision),
      publishedRevision: value.published_revision === null || value.published_revision === undefined ? null : Number(value.published_revision),
      suites: parseJson<string[]>(value.suites_json, []),
      tags: parseJson<string[]>(value.tags_json, []),
      ...(value.archived_at ? { archivedAt: String(value.archived_at) } : {}),
      ...(value.archived_from_status ? { archivedFromStatus: String(value.archived_from_status) as ProfileLifecycleRecord["archivedFromStatus"] } : {}),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
      ...(value.created_by ? { createdBy: String(value.created_by) } : {}),
    };
  }

  async saveRegressionPlan(record: RegressionPlanRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_regression_plans(plan_id, revision, content_hash, status, spec_json, workspace_id, created_at, updated_at, created_by, archived_at, note, source_preset)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(plan_id, revision) do update set
        content_hash = excluded.content_hash,
        status = excluded.status,
        spec_json = excluded.spec_json,
        workspace_id = excluded.workspace_id,
        updated_at = excluded.updated_at,
        created_by = excluded.created_by,
        archived_at = excluded.archived_at,
        note = excluded.note,
        source_preset = excluded.source_preset
    `).run(
      record.id,
      record.revision,
      record.contentHash,
      record.status,
      JSON.stringify(record.plan),
      record.workspaceId ?? null,
      record.createdAt,
      record.updatedAt,
      record.createdBy ?? null,
      record.archivedAt ?? null,
      record.note ?? null,
      record.sourcePreset ?? null,
    );
  }

  async getRegressionPlan(planId: string, revision?: number): Promise<RegressionPlanRecord | undefined> {
    const value = revision !== undefined
      ? this.requireDb().prepare("select * from eval_regression_plans where plan_id = ? and revision = ?").get(planId, revision)
      : this.requireDb().prepare("select * from eval_regression_plans where plan_id = ? order by revision desc limit 1").get(planId);
    return value ? this.regressionPlanFromRow(row(value)) : undefined;
  }

  async listRegressionPlans(filter: PlanRecordFilter = {}): Promise<RegressionPlanRecord[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    if (!filter.includeArchived && !filter.status) clauses.push("status != 'archived'");
    if (filter.workspaceId) { clauses.push("workspace_id = ?"); args.push(filter.workspaceId); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const values = this.requireDb().prepare(`select * from eval_regression_plans ${where} order by plan_id, revision desc limit ?`).all(...args, limit);
    const latest = new Map<string, RegressionPlanRecord>();
    for (const value of values) {
      const record = this.regressionPlanFromRow(row(value));
      if (!latest.has(record.id)) latest.set(record.id, record);
    }
    return [...latest.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async listRegressionPlanRevisions(planId: string): Promise<RegressionPlanRecord[]> {
    const values = this.requireDb().prepare("select * from eval_regression_plans where plan_id = ? order by revision asc").all(planId);
    return values.map((value) => this.regressionPlanFromRow(row(value)));
  }

  private regressionPlanFromRow(value: Record<string, unknown>): RegressionPlanRecord {
    return {
      id: String(value.plan_id),
      revision: Number(value.revision),
      contentHash: String(value.content_hash),
      status: String(value.status) as RegressionPlanRecord["status"],
      plan: parseJson<RegressionPlanRecord["plan"]>(value.spec_json, undefined as unknown as RegressionPlanRecord["plan"]),
      ...(value.workspace_id ? { workspaceId: String(value.workspace_id) } : {}),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
      ...(value.created_by ? { createdBy: String(value.created_by) } : {}),
      ...(value.archived_at ? { archivedAt: String(value.archived_at) } : {}),
      ...(value.note ? { note: String(value.note) } : {}),
      ...(value.source_preset ? { sourcePreset: String(value.source_preset) } : {}),
    };
  }

  async saveEvaluationEnvironment(record: EvaluationEnvironmentRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_environments(environment_id, revision, content_hash, status, workspace_id, spec_json, created_at, updated_at, created_by, archived_at, note)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(environment_id, revision) do update set
        content_hash = excluded.content_hash,
        status = excluded.status,
        workspace_id = excluded.workspace_id,
        spec_json = excluded.spec_json,
        updated_at = excluded.updated_at,
        created_by = excluded.created_by,
        archived_at = excluded.archived_at,
        note = excluded.note
    `).run(
      record.id,
      record.revision,
      record.contentHash,
      record.status,
      record.workspaceId,
      JSON.stringify(record),
      record.createdAt,
      record.updatedAt,
      record.createdBy ?? null,
      record.archivedAt ?? null,
      record.note ?? null,
    );
  }

  async getEvaluationEnvironment(environmentId: string, revision?: number): Promise<EvaluationEnvironmentRecord | undefined> {
    const value = revision !== undefined
      ? this.requireDb().prepare("select spec_json from eval_environments where environment_id = ? and revision = ?").get(environmentId, revision)
      : this.requireDb().prepare("select spec_json from eval_environments where environment_id = ? order by revision desc limit 1").get(environmentId);
    return value ? parseJson<EvaluationEnvironmentRecord>(row(value).spec_json, undefined as unknown as EvaluationEnvironmentRecord) : undefined;
  }

  async listEvaluationEnvironments(filter: EvaluationEnvironmentFilter = {}): Promise<EvaluationEnvironmentRecord[]> {
    const args: Array<string | number> = [];
    let where = "";
    if (filter.workspaceId) {
      where = "where workspace_id = ?";
      args.push(filter.workspaceId);
    }
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const values = this.requireDb().prepare(`select spec_json from eval_environments ${where} order by environment_id, revision desc`).all(...args);
    const latest = new Map<string, EvaluationEnvironmentRecord>();
    for (const value of values) {
      const record = parseJson<EvaluationEnvironmentRecord>(row(value).spec_json, undefined as unknown as EvaluationEnvironmentRecord);
      if (record?.id && !latest.has(record.id)) latest.set(record.id, record);
    }
    return [...latest.values()]
      .filter((record) => {
        if (filter.status) return record.status === filter.status;
        return filter.includeArchived === true || record.status !== "archived";
      })
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  async listEvaluationEnvironmentRevisions(environmentId: string): Promise<EvaluationEnvironmentRecord[]> {
    const values = this.requireDb().prepare("select spec_json from eval_environments where environment_id = ? order by revision asc").all(environmentId);
    return values
      .map((value) => parseJson<EvaluationEnvironmentRecord>(row(value).spec_json, undefined as unknown as EvaluationEnvironmentRecord))
      .filter((record): record is EvaluationEnvironmentRecord => Boolean(record?.id));
  }


  async saveWorkspaceConnection(record: StoredWorkspaceConnection): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_workspace_connections(id, workspace_id, name, kind, status, record_json, updated_at)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        workspace_id = excluded.workspace_id,
        name = excluded.name,
        kind = excluded.kind,
        status = excluded.status,
        record_json = excluded.record_json,
        updated_at = excluded.updated_at
    `).run(record.id, record.workspaceId, record.name, record.kind, record.status, JSON.stringify(record), record.updatedAt);
  }

  async getWorkspaceConnection(id: string): Promise<StoredWorkspaceConnection | undefined> {
    const value = this.requireDb().prepare("select record_json from eval_workspace_connections where id = ?").get(id);
    return value ? parseJson<StoredWorkspaceConnection>(row(value).record_json, undefined as unknown as StoredWorkspaceConnection) : undefined;
  }

  async listWorkspaceConnections(filter: WorkspaceConnectionFilter = {}): Promise<StoredWorkspaceConnection[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.workspaceId) { clauses.push("workspace_id = ?"); args.push(filter.workspaceId); }
    if (filter.kind) { clauses.push("kind = ?"); args.push(filter.kind); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    else if (!filter.includeAllStatuses) clauses.push("status != 'revoked'");
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const values = this.requireDb().prepare(`select record_json from eval_workspace_connections ${where} order by name, id limit ?`).all(...args, limit);
    return values.map((value) => parseJson<StoredWorkspaceConnection>(row(value).record_json, undefined as unknown as StoredWorkspaceConnection)).filter(Boolean);
  }

  async deleteWorkspaceConnection(id: string): Promise<boolean> {
    const result = this.requireDb().prepare("delete from eval_workspace_connections where id = ?").run(id);
    return Number((result as { changes?: number }).changes ?? 0) > 0;
  }

  async saveWorkspaceConnectionAudit(event: WorkspaceConnectionAuditEvent): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_workspace_connection_audits(id, workspace_id, connection_id, action, actor, at, record_json)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set record_json = excluded.record_json
    `).run(event.id, event.workspaceId, event.connectionId, event.action, event.actor, event.at, JSON.stringify(event));
  }

  async listWorkspaceConnectionAudits(filter: WorkspaceConnectionAuditFilter = {}): Promise<WorkspaceConnectionAuditEvent[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.workspaceId) { clauses.push("workspace_id = ?"); args.push(filter.workspaceId); }
    if (filter.connectionId) { clauses.push("connection_id = ?"); args.push(filter.connectionId); }
    if (filter.action) { clauses.push("action = ?"); args.push(filter.action); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const values = this.requireDb().prepare(`select record_json from eval_workspace_connection_audits ${where} order by at desc, id desc limit ?`).all(...args, limit);
    return values.map((value) => parseJson<WorkspaceConnectionAuditEvent>(row(value).record_json, undefined as unknown as WorkspaceConnectionAuditEvent)).filter(Boolean);
  }

  async saveEnvironmentLease(record: EnvironmentLeaseRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_environment_leases(lease_id, workspace_id, execution_id, job_id, provider, phase, cleanup_status, expires_at, record_json, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(lease_id) do update set
        phase = excluded.phase,
        cleanup_status = excluded.cleanup_status,
        expires_at = excluded.expires_at,
        record_json = excluded.record_json,
        updated_at = excluded.updated_at
    `).run(record.id, record.workspaceId, record.executionId, record.jobId, record.provider, record.phase, record.cleanupStatus, record.expiresAt, JSON.stringify(record), record.createdAt, record.updatedAt);
  }

  async getEnvironmentLease(leaseId: string): Promise<EnvironmentLeaseRecord | undefined> {
    const value = this.requireDb().prepare("select record_json from eval_environment_leases where lease_id = ?").get(leaseId);
    return value ? parseJson<EnvironmentLeaseRecord>(row(value).record_json, undefined as unknown as EnvironmentLeaseRecord) : undefined;
  }

  async listEnvironmentLeases(filter: EnvironmentLeaseFilter = {}): Promise<EnvironmentLeaseRecord[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.workspaceId) { clauses.push("workspace_id = ?"); args.push(filter.workspaceId); }
    if (filter.executionId) { clauses.push("execution_id = ?"); args.push(filter.executionId); }
    if (filter.leaseId) { clauses.push("lease_id = ?"); args.push(filter.leaseId); }
    if (filter.jobId) { clauses.push("job_id = ?"); args.push(filter.jobId); }
    if (filter.provider) { clauses.push("provider = ?"); args.push(filter.provider); }
    if (filter.phase) { clauses.push("phase = ?"); args.push(filter.phase); }
    if (filter.cleanupStatus) { clauses.push("cleanup_status = ?"); args.push(filter.cleanupStatus); }
    if (filter.expiredBefore) { clauses.push("expires_at < ?"); args.push(filter.expiredBefore); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(2000, filter.limit ?? 500));
    const values = this.requireDb().prepare(`select record_json from eval_environment_leases ${where} order by created_at asc limit ?`).all(...args, limit);
    return values.map((value) => parseJson<EnvironmentLeaseRecord>(row(value).record_json, undefined as unknown as EnvironmentLeaseRecord)).filter(Boolean);
  }

  async saveEnvironmentQuarantine(record: EnvironmentQuarantineRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_environment_quarantines(id, workspace_id, provider, resource_id, status, record_json, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set status = excluded.status, record_json = excluded.record_json, updated_at = excluded.updated_at
    `).run(record.id, record.workspaceId, record.provider, record.resourceId, record.status, JSON.stringify(record), record.createdAt, record.updatedAt);
  }

  async getEnvironmentQuarantine(id: string): Promise<EnvironmentQuarantineRecord | undefined> {
    const value = this.requireDb().prepare("select record_json from eval_environment_quarantines where id = ?").get(id);
    return value ? parseJson<EnvironmentQuarantineRecord>(row(value).record_json, undefined as unknown as EnvironmentQuarantineRecord) : undefined;
  }

  async listEnvironmentQuarantines(filter: EnvironmentQuarantineFilter = {}): Promise<EnvironmentQuarantineRecord[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.workspaceId) { clauses.push("workspace_id = ?"); args.push(filter.workspaceId); }
    if (filter.provider) { clauses.push("provider = ?"); args.push(filter.provider); }
    if (filter.resourceId) { clauses.push("resource_id = ?"); args.push(filter.resourceId); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(2000, filter.limit ?? 500));
    const values = this.requireDb().prepare(`select record_json from eval_environment_quarantines ${where} order by created_at desc limit ?`).all(...args, limit);
    return values.map((value) => parseJson<EnvironmentQuarantineRecord>(row(value).record_json, undefined as unknown as EnvironmentQuarantineRecord)).filter(Boolean);
  }

  async saveExternalOperationReceipt(record: ExternalOperationReceipt): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_external_operation_receipts(id, workspace_id, scope_id, service, idempotency_key, status, record_json, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(workspace_id, service, idempotency_key) do update set
        status = excluded.status,
        record_json = excluded.record_json,
        updated_at = excluded.updated_at
    `).run(record.id, record.workspaceId, record.scopeId, record.service, record.idempotencyKey, record.status, JSON.stringify(record), record.createdAt, record.updatedAt);
  }

  async listExternalOperationReceipts(filter: ExternalOperationReceiptFilter = {}): Promise<ExternalOperationReceipt[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.workspaceId) { clauses.push("workspace_id = ?"); args.push(filter.workspaceId); }
    if (filter.scopeId) { clauses.push("scope_id = ?"); args.push(filter.scopeId); }
    if (filter.service) { clauses.push("service = ?"); args.push(filter.service); }
    if (filter.idempotencyKey) { clauses.push("idempotency_key = ?"); args.push(filter.idempotencyKey); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(2000, filter.limit ?? 500));
    const values = this.requireDb().prepare(`select record_json from eval_external_operation_receipts ${where} order by updated_at desc limit ?`).all(...args, limit);
    return values.map((value) => parseJson<ExternalOperationReceipt>(row(value).record_json, undefined as unknown as ExternalOperationReceipt)).filter(Boolean);
  }

  async savePlanExecution(record: PlanExecutionRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_plan_executions(execution_id, plan_id, plan_revision, workspace_id, status, idempotency_key, parent_execution_id, record_json, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(execution_id) do update set
        status = excluded.status,
        idempotency_key = excluded.idempotency_key,
        parent_execution_id = excluded.parent_execution_id,
        record_json = excluded.record_json,
        updated_at = excluded.updated_at
    `).run(
      record.id,
      record.planId,
      record.planRevision,
      record.workspaceId,
      record.status,
      record.idempotencyKey ?? null,
      record.parentExecutionId ?? null,
      JSON.stringify(record),
      record.createdAt,
      record.completedAt ?? record.startedAt ?? record.createdAt,
    );
  }

  async getPlanExecution(id: string): Promise<PlanExecutionRecord | undefined> {
    const value = this.requireDb().prepare("select record_json from eval_plan_executions where execution_id = ?").get(id);
    return value ? parseJson<PlanExecutionRecord>(row(value).record_json, undefined as unknown as PlanExecutionRecord) : undefined;
  }

  async listPlanExecutions(filter: PlanExecutionFilter = {}): Promise<PlanExecutionRecord[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.planId) { clauses.push("plan_id = ?"); args.push(filter.planId); }
    if (filter.workspaceId) { clauses.push("workspace_id = ?"); args.push(filter.workspaceId); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    if (filter.idempotencyKey) { clauses.push("idempotency_key = ?"); args.push(filter.idempotencyKey); }
    if (filter.parentExecutionId) { clauses.push("parent_execution_id = ?"); args.push(filter.parentExecutionId); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const values = this.requireDb().prepare(`select record_json from eval_plan_executions ${where} order by created_at desc limit ?`).all(...args, limit);
    return values.map((value) => parseJson<PlanExecutionRecord>(row(value).record_json, undefined as unknown as PlanExecutionRecord));
  }

  async saveGateVerdict(verdict: GateVerdict): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_gate_verdicts(id, plan_execution_id, baseline_run_id, candidate_run_id, verdict, record_json, created_at)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        plan_execution_id = excluded.plan_execution_id,
        baseline_run_id = excluded.baseline_run_id,
        candidate_run_id = excluded.candidate_run_id,
        verdict = excluded.verdict,
        record_json = excluded.record_json,
        created_at = excluded.created_at
    `).run(
      verdict.id,
      verdict.planExecutionId ?? null,
      verdict.baselineRunId ?? null,
      verdict.candidateRunId ?? null,
      verdict.verdict,
      JSON.stringify(verdict),
      verdict.evaluatedAt,
    );
  }

  async getGateVerdict(id: string): Promise<GateVerdict | undefined> {
    const value = this.requireDb().prepare("select record_json from eval_gate_verdicts where id = ?").get(id);
    return value ? parseJson<GateVerdict>(row(value).record_json, undefined as unknown as GateVerdict) : undefined;
  }

  async listGateVerdicts(filter: GateVerdictFilter = {}): Promise<GateVerdict[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.planExecutionId) { clauses.push("plan_execution_id = ?"); args.push(filter.planExecutionId); }
    if (filter.baselineRunId) { clauses.push("baseline_run_id = ?"); args.push(filter.baselineRunId); }
    if (filter.candidateRunId) { clauses.push("candidate_run_id = ?"); args.push(filter.candidateRunId); }
    if (filter.verdict) { clauses.push("verdict = ?"); args.push(filter.verdict); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const values = this.requireDb().prepare(`select record_json from eval_gate_verdicts ${where} order by created_at desc limit ?`).all(...args, limit);
    return values.map((value) => parseJson<GateVerdict>(row(value).record_json, undefined as unknown as GateVerdict));
  }

  async saveProfileDeployment(record: ProfileDeploymentRecord): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_agent_profile_deployments(id, profile_id, revision, content_hash, connection_id, agent_id, version_id, version, deployment_id, knowledge_base_ids_json, status, error, deployed_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do nothing
    `).run(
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
    );
  }

  async listProfileDeployments(filter: ProfileDeploymentFilter = {}): Promise<ProfileDeploymentRecord[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.profileId) { clauses.push("profile_id = ?"); args.push(filter.profileId); }
    if (filter.connectionId) { clauses.push("connection_id = ?"); args.push(filter.connectionId); }
    if (filter.status) { clauses.push("status = ?"); args.push(filter.status); }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const values = this.requireDb().prepare(`select * from eval_agent_profile_deployments ${where} order by deployed_at desc limit ?`).all(...args, limit);
    return values.map((value) => this.deploymentFromRow(row(value)));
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
      ...(value.knowledge_base_ids_json ? { knowledgeBaseIds: parseJson<string[]>(value.knowledge_base_ids_json, []) } : {}),
      status: String(value.status) as ProfileDeploymentRecord["status"],
      ...(value.error ? { error: String(value.error) } : {}),
      deployedAt: String(value.deployed_at),
    };
  }

  async saveProviderConfig(record: StoredProviderConfig): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_provider_configs(id, name, preset, base_url, model, encrypted_key, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        name = excluded.name,
        preset = excluded.preset,
        base_url = excluded.base_url,
        model = excluded.model,
        encrypted_key = excluded.encrypted_key,
        updated_at = excluded.updated_at
    `).run(record.id, record.name, record.preset, record.baseUrl, record.model, record.encryptedKey, record.createdAt, record.updatedAt);
  }

  async getProviderConfig(id: string): Promise<StoredProviderConfig | undefined> {
    const value = this.requireDb().prepare("select * from eval_provider_configs where id = ?").get(id);
    return value ? this.providerConfigFromRow(row(value)) : undefined;
  }

  async listProviderConfigs(): Promise<StoredProviderConfig[]> {
    const values = this.requireDb().prepare("select * from eval_provider_configs order by name").all();
    return values.map((value) => this.providerConfigFromRow(row(value)));
  }

  async deleteProviderConfig(id: string): Promise<boolean> {
    const result = this.requireDb().prepare("delete from eval_provider_configs where id = ?").run(id);
    return Number((result as { changes?: number }).changes ?? 0) > 0;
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
    this.requireDb().prepare(`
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
    `).run(
      record.id,
      record.name,
      record.kind,
      record.description,
      record.url,
      JSON.stringify(record.inputSchema),
      JSON.stringify(record.config),
      JSON.stringify(record.requiredGrants),
      record.requiresApproval ? 1 : 0,
      record.timeoutMs ?? null,
      JSON.stringify(record.encryptedCredentials),
      record.createdAt,
      record.updatedAt,
    );
  }

  async getToolConfig(id: string): Promise<StoredToolConfig | undefined> {
    const value = this.requireDb().prepare("select * from eval_tool_configs where id = ?").get(id);
    return value ? this.toolConfigFromRow(row(value)) : undefined;
  }

  async listToolConfigs(): Promise<StoredToolConfig[]> {
    const values = this.requireDb().prepare("select * from eval_tool_configs order by name").all();
    return values.map((value) => this.toolConfigFromRow(row(value)));
  }

  async deleteToolConfig(id: string): Promise<boolean> {
    const result = this.requireDb().prepare("delete from eval_tool_configs where id = ?").run(id);
    return Number((result as { changes?: number }).changes ?? 0) > 0;
  }

  private toolConfigFromRow(value: Record<string, unknown>): StoredToolConfig {
    return {
      id: String(value.id),
      name: String(value.name),
      kind: String(value.kind) as StoredToolConfig["kind"],
      description: String(value.description ?? ""),
      url: String(value.url ?? ""),
      inputSchema: parseJson(value.input_schema_json, {}),
      config: parseJson(value.config_json, {}),
      requiredGrants: parseJson<string[]>(value.required_grants_json, []),
      requiresApproval: Number(value.requires_approval ?? 0) !== 0,
      ...(value.timeout_ms !== null && value.timeout_ms !== undefined ? { timeoutMs: Number(value.timeout_ms) } : {}),
      encryptedCredentials: parseJson<Record<string, string>>(value.encrypted_credentials_json, {}),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
    };
  }

  async saveWebSearchCredential(record: StoredWebSearchCredential): Promise<void> {
    this.requireDb().prepare(`
      insert into eval_web_search_credentials(provider, encrypted_key, base_url, created_at, updated_at)
      values (?, ?, ?, ?, ?)
      on conflict(provider) do update set
        encrypted_key = excluded.encrypted_key,
        base_url = excluded.base_url,
        updated_at = excluded.updated_at
    `).run(record.provider, record.encryptedKey, record.baseUrl, record.createdAt, record.updatedAt);
  }

  async getWebSearchCredential(provider: string): Promise<StoredWebSearchCredential | undefined> {
    const value = this.requireDb().prepare("select * from eval_web_search_credentials where provider = ?").get(provider);
    return value ? this.webSearchCredentialFromRow(row(value)) : undefined;
  }

  async listWebSearchCredentials(): Promise<StoredWebSearchCredential[]> {
    const values = this.requireDb().prepare("select * from eval_web_search_credentials order by provider").all();
    return values.map((value) => this.webSearchCredentialFromRow(row(value)));
  }

  async deleteWebSearchCredential(provider: string): Promise<boolean> {
    const result = this.requireDb().prepare("delete from eval_web_search_credentials where provider = ?").run(provider);
    return Number((result as { changes?: number }).changes ?? 0) > 0;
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
    this.requireDb().prepare(`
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
    `).run(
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
    );
  }

  async getMcpConnectionConfig(id: string): Promise<StoredMcpConnectionConfig | undefined> {
    const value = this.requireDb().prepare("select * from eval_mcp_connection_configs where id = ?").get(id);
    return value ? this.mcpConnectionConfigFromRow(row(value)) : undefined;
  }

  async listMcpConnectionConfigs(): Promise<StoredMcpConnectionConfig[]> {
    const values = this.requireDb().prepare("select * from eval_mcp_connection_configs order by name").all();
    return values.map((value) => this.mcpConnectionConfigFromRow(row(value)));
  }

  async deleteMcpConnectionConfig(id: string): Promise<boolean> {
    const result = this.requireDb().prepare("delete from eval_mcp_connection_configs where id = ?").run(id);
    return Number((result as { changes?: number }).changes ?? 0) > 0;
  }

  private mcpConnectionConfigFromRow(value: Record<string, unknown>): StoredMcpConnectionConfig {
    return {
      id: String(value.id),
      name: String(value.name),
      serverUrl: String(value.server_url),
      transport: String(value.transport),
      authType: String(value.auth_type),
      catalogueId: String(value.catalogue_id ?? ""),
      includeTools: parseJson<string[]>(value.include_tools_json, []),
      risk: String(value.risk ?? ""),
      encryptedToken: String(value.encrypted_token ?? ""),
      createdAt: String(value.created_at),
      updatedAt: String(value.updated_at),
    };
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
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
      manifest: parseJson(value.manifest_json, {} as StoredRunRecord["manifest"]),
      ...(value.summary_json ? { summary: parseJson(value.summary_json, undefined as unknown as RunSummary) } : {}),
      ...(value.artifact_prefix ? { artifactPrefix: String(value.artifact_prefix) } : {}),
    };
  }

  private baselineFromRow(value: Record<string, unknown>): BaselineRecord {
    const metaWorkspace = value.meta_workspace_id ?? value.workspace_id;
    const metaSubject = value.meta_subject_id ?? value.subject_id;
    const metaAxis = value.meta_axis ?? value.axis;
    const metaFingerprint = value.meta_fingerprint ?? value.fingerprint;
    const metaPlan = value.meta_plan_id ?? value.plan_id;
    const metaReason = value.meta_reason ?? value.reason;
    const metaPrevious = value.meta_previous_baseline_id ?? value.previous_baseline_id;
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
      ...(metaWorkspace ? { workspaceId: String(metaWorkspace) } : {}),
      ...(metaSubject ? { subjectId: String(metaSubject) } : {}),
      ...(metaAxis ? { axis: String(metaAxis) as BaselineRecord["axis"] } : {}),
      ...(metaFingerprint ? { fingerprint: String(metaFingerprint) } : {}),
      ...(metaPlan ? { planId: String(metaPlan) } : {}),
      ...(metaReason ? { reason: String(metaReason) } : {}),
      ...(metaPrevious ? { previousBaselineId: String(metaPrevious) } : {}),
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
      ...(value.t_owner ?? value.owner ? { owner: String(value.t_owner ?? value.owner) } : {}),
      ...(value.t_severity ?? value.severity ? { severity: String(value.t_severity ?? value.severity) as RegressionRecord["severity"] } : {}),
      ...(value.t_expected ?? value.expected ? { expected: String(value.t_expected ?? value.expected) } : {}),
      ...(value.t_observed ?? value.observed ? { observed: String(value.t_observed ?? value.observed) } : {}),
      ...(value.t_linked_fix_run_id ?? value.linked_fix_run_id ? { linkedFixRunId: String(value.t_linked_fix_run_id ?? value.linked_fix_run_id) } : {}),
      ...(value.t_first_divergent_step ?? value.first_divergent_step_json
        ? { firstDivergentStep: parseJson<Record<string, import("@kasitek/evals-contracts").JsonValue>>(value.t_first_divergent_step ?? value.first_divergent_step_json, {}) }
        : {}),
      ...(value.t_effect_diff ?? value.effect_diff_json
        ? { effectDiff: parseJson<Record<string, import("@kasitek/evals-contracts").JsonValue>>(value.t_effect_diff ?? value.effect_diff_json, {}) }
        : {}),
      ...(value.t_history ?? value.history_json
        ? { history: parseJson<RegressionRecord["history"]>(value.t_history ?? value.history_json, []) }
        : {}),
      ...(value.t_reopened_count !== undefined && value.t_reopened_count !== null
        ? { reopenedCount: Number(value.t_reopened_count) }
        : {}),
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

export function defaultEvalStore(path?: string): SqliteEvalStore {
  return new SqliteEvalStore({ path });
}
