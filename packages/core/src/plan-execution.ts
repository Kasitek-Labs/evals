import { randomUUID } from "node:crypto";
import type {
  BaselineResolution,
  EnvironmentArmExecutionRecord,
  EvaluationEnvironmentPreview,
  GateCaseResult,
  GateConfirmation,
  GateExpectedCase,
  GateVerdict,
  PlanExecutionRecord,
  PlanJobAttempt,
  PlanJobRecord,
  PlanMatrixJob,
  PlatformBuildInfo,
  RegressionPlan,
  RegressionPlanRecord,
  RunControlManifest,
  RunSummary,
  StoredAgentProfile,
  StoredRunRecord,
  SuiteSpec,
  TrialResult,
} from "@kasitek/evals-contracts";
import {
  baselineScopeForControl,
  baselineScopeKey,
  buildControlManifest,
  controlMatchesScope,
  normalizeBuildInfo,
} from "./manifest.js";
import { evaluateGate, gateSummaryLine } from "./gates.js";
import { planAxis, planContentHash, previewRegressionPlan, normalizeRegressionPlan } from "./regression-plans.js";
import { resolveBaseline } from "./baseline-resolver.js";
import { summarizeRun } from "./stats.js";
import type { EvalStore } from "./store/types.js";

export interface PlanJobRunResult {
  runId: string;
  bundleDir?: string;
  summary?: RunSummary;
  /** Fresh baseline arm run executed by an environment-backed controlled comparison. */
  baselineRunId?: string;
  /** Redacted host-managed arm records (leases, deployment, evidence, cleanup). */
  environmentExecutions?: EnvironmentArmExecutionRecord[];
}

export interface PlanJobContext {
  executionId: string;
  workspaceId: string;
  actor: string;
  plan: RegressionPlan;
  planRevision: number;
  planHash: string;
  job: PlanMatrixJob;
  attempt: number;
  profile: StoredAgentProfile;
  suite: SuiteSpec;
  control: RunControlManifest;
  baseline?: {
    runId?: string;
    baselineId?: string;
    scopeKey?: string;
    status: BaselineResolution["status"];
  };
  /** Resolved environment snapshot for environment-backed plans (never credentials). */
  environment?: EvaluationEnvironmentPreview;
  signal?: AbortSignal;
}

export type PlanJobRunner = (context: PlanJobContext) => Promise<PlanJobRunResult>;

export interface RunPlanExecutionOptions {
  store: EvalStore;
  plan: RegressionPlanRecord | RegressionPlan | string;
  actor?: string;
  workspaceId?: string;
  idempotencyKey?: string;
  suites: Map<string, SuiteSpec> | Record<string, SuiteSpec>;
  runJob: PlanJobRunner;
  targetBuild?: Partial<PlatformBuildInfo>;
  maxCostUsd?: number;
  signal?: AbortSignal;
  /** Retry failed attempts when the failure is an infrastructure error. */
  infraRetries?: number;
  now?: () => string;
  onProgress?: (execution: PlanExecutionRecord) => void;
  /** Optional caller-supplied execution id (used by the API to return immediately). */
  executionId?: string;
  /** Declared host capabilities used to resolve an environment reference offline before launch. */
  hostCapabilities?: import("@kasitek/evals-contracts").EvaluationHostCapability[];
  /** Host-only environment bindings used to resolve an environment reference offline before launch. */
  hostBindings?: import("@kasitek/evals-contracts").EvaluationEnvironmentHostBinding[];
}

export interface RerunPlanExecutionOptions extends Omit<RunPlanExecutionOptions, "idempotencyKey" | "plan"> {
  executionId: string;
  jobIds?: string[];
  idempotencyKey?: string;
  /** Optional caller-supplied child execution id (used by the API to return immediately). */
  newExecutionId?: string;
}

function nowIso(clock?: () => string): string {
  return (clock ?? (() => new Date().toISOString()))();
}

function suiteMap(input: Map<string, SuiteSpec> | Record<string, SuiteSpec>): Map<string, SuiteSpec> {
  return input instanceof Map ? input : new Map(Object.entries(input));
}

async function loadPlanRecord(
  store: EvalStore,
  plan: RegressionPlanRecord | RegressionPlan | string,
): Promise<{ record: RegressionPlanRecord; plan: RegressionPlan }> {
  if (typeof plan === "string") {
    const record = await store.getRegressionPlan(plan);
    if (!record) throw new Error(`regression plan not found: ${plan}`);
    return { record, plan: record.plan };
  }
  if ("revision" in plan && "plan" in plan) return { record: plan as RegressionPlanRecord, plan: (plan as RegressionPlanRecord).plan };
  const normalized = normalizeRegressionPlan(plan);
  const existing = await store.getRegressionPlan(normalized.id);
  const record: RegressionPlanRecord = {
    id: normalized.id,
    revision: existing ? existing.revision + 1 : 1,
    contentHash: planContentHash(normalized),
    status: "published",
    plan: normalized,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  return { record, plan: normalized };
}

function jobStatusForAttempt(attempt: PlanJobAttempt): PlanJobRecord["status"] {
  return attempt.status;
}

function isInfraFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|network|503|502|504|infra|target unavailable/i.test(message);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function buildForPlan(plan: RegressionPlan, override?: Partial<PlatformBuildInfo>): PlatformBuildInfo {
  // Default to the plan id, matching `evals plan baseline`, so a plan run without
  // an explicit build compares against the baseline produced by the same plan.
  const base = override ?? plan.target.build ?? {};
  return normalizeBuildInfo({
    ...(plan.target.build ?? {}),
    ...base,
    components: { ...(plan.target.build?.components ?? {}), ...(base.components ?? {}) },
  }, plan.id);
}

function scopeFor(profileId: string, suiteId: string): string {
  return `${profileId}::${suiteId}`;
}

function expectedCasesForJobs(jobs: readonly PlanMatrixJob[]): GateExpectedCase[] {
  const map = new Map<string, GateExpectedCase>();
  for (const job of jobs) {
    const existing = map.get(job.caseId);
    if (!existing) {
      map.set(job.caseId, {
        taskId: job.caseId,
        profileId: job.profileId,
        suiteId: job.suiteId,
        mandatory: job.mandatory,
        critical: job.critical,
        tags: job.tags,
      });
    } else {
      map.set(job.caseId, {
        ...existing,
        mandatory: existing.mandatory || job.mandatory,
        critical: existing.critical || job.critical,
        tags: [...new Set([...(existing.tags ?? []), ...job.tags])].sort(),
      });
    }
  }
  return [...map.values()].sort((a, b) => a.taskId.localeCompare(b.taskId));
}

function mergeGateVerdicts(input: {
  verdicts: GateVerdict[];
  plan: RegressionPlan;
  planExecutionId: string;
  baselineRunId?: string;
  candidateRunId?: string;
  now: string;
}): GateVerdict {
  const { verdicts, plan, planExecutionId, now } = input;
  if (verdicts.length === 0) {
    return evaluateGate({
      plan,
      planExecutionId,
      expectedExecutions: 0,
      now,
      ...(input.baselineRunId ? {} : {}),
    });
  }
  if (verdicts.length === 1) {
    const only = verdicts[0]!;
    return {
      ...only,
      id: randomUUID(),
      planExecutionId,
      ...(input.baselineRunId ? { baselineRunId: input.baselineRunId } : {}),
      ...(input.candidateRunId ? { candidateRunId: input.candidateRunId } : {}),
      evaluatedAt: now,
    };
  }
  const verdict: GateVerdict["verdict"] = verdicts.some((entry) => entry.verdict === "fail")
    ? "fail"
    : verdicts.some((entry) => entry.verdict === "inconclusive")
      ? "inconclusive"
      : "pass";
  const sum = (pick: (entry: GateVerdict) => number) => verdicts.reduce((total, entry) => total + pick(entry), 0);
  const expected = sum((entry) => entry.coverage.expected);
  const gradable = sum((entry) => entry.coverage.gradable);
  const dedupe = <T>(values: T[], key: (value: T) => string = (value) => JSON.stringify(value)): T[] => {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const value of values) {
      const id = key(value);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(value);
    }
    return out;
  };
  const cases: GateCaseResult[] = dedupe(verdicts.flatMap((entry) => entry.cases), (entry) => `${entry.profileId}:${entry.suiteId}:${entry.caseId}`);
  const reasons = dedupe(verdicts.flatMap((entry) => entry.reasons), (entry) => `${entry.code}:${entry.message}`);
  const confirmations = dedupe(verdicts.flatMap((entry) => entry.confirmations), (entry) => entry.taskId);
  const flaky = dedupe(verdicts.flatMap((entry) => entry.flaky), (entry) => `${entry.taskId}:${entry.confirmed ?? false}`);
  const unavailable = dedupe(verdicts.flatMap((entry) => entry.unavailable), (entry) => `${entry.kind}:${entry.taskId ?? ""}:${entry.message}`);
  return {
    schemaVersion: "1.0",
    id: randomUUID(),
    verdict,
    blockRelease: verdict !== "pass",
    reasons,
    rules: verdicts[0]!.rules,
    coverage: {
      expected,
      attempted: sum((entry) => entry.coverage.attempted),
      gradable,
      skipped: sum((entry) => entry.coverage.skipped),
      errored: sum((entry) => entry.coverage.errored),
      missing: sum((entry) => entry.coverage.missing),
      coverageRate: expected > 0 ? gradable / expected : null,
    },
    expected,
    attempted: sum((entry) => entry.attempted),
    gradable,
    behavioralFailures: verdicts.flatMap((entry) => entry.behavioralFailures),
    unavailable,
    skipped: [...new Set(verdicts.flatMap((entry) => entry.skipped))].sort(),
    flaky,
    newFailures: [...new Set(verdicts.flatMap((entry) => entry.newFailures))].sort(),
    persistentFailures: [...new Set(verdicts.flatMap((entry) => entry.persistentFailures))].sort(),
    improvements: [...new Set(verdicts.flatMap((entry) => entry.improvements))].sort(),
    unchanged: [...new Set(verdicts.flatMap((entry) => entry.unchanged))].sort(),
    confirmations,
    cases,
    ...(verdicts.find((entry) => entry.suiteDiff)?.suiteDiff ? { suiteDiff: verdicts.find((entry) => entry.suiteDiff)!.suiteDiff } : {}),
    evaluatedAt: now,
    planExecutionId,
    ...(input.baselineRunId ? { baselineRunId: input.baselineRunId } : {}),
    ...(input.candidateRunId ? { candidateRunId: input.candidateRunId } : {}),
  };
}

interface ScopeEvidence {
  candidateRun?: StoredRunRecord;
  candidateTrials: TrialResult[];
  baselineRun?: StoredRunRecord;
  baselineTrials: TrialResult[];
  candidateSummary?: RunSummary;
  expectedCases: GateExpectedCase[];
  expectedExecutions: number;
  baselinePin?: PlanExecutionRecord["baselinePins"][number];
  suite?: SuiteSpec;
  baselineSuite?: SuiteSpec;
}

async function collectScopeEvidence(
  store: EvalStore,
  execution: PlanExecutionRecord,
  jobs: PlanMatrixJob[],
  parent?: PlanExecutionRecord,
): Promise<Map<string, ScopeEvidence>> {
  const scopes = new Map<string, ScopeEvidence>();
  const pinsByScope = new Map<string, PlanExecutionRecord["baselinePins"][number]>();
  for (const pin of execution.baselinePins) pinsByScope.set(scopeFor(pin.profileId, pin.suiteId), pin);
  if (parent) {
    for (const pin of parent.baselinePins) {
      const key = scopeFor(pin.profileId, pin.suiteId);
      if (!pinsByScope.has(key)) pinsByScope.set(key, pin);
    }
  }
  const scopeJobs = new Map<string, PlanMatrixJob[]>();
  for (const job of jobs) {
    const key = scopeFor(job.profileId, job.suiteId);
    const list = scopeJobs.get(key) ?? [];
    list.push(job);
    scopeJobs.set(key, list);
  }
  const findRunForJob = async (jobId: string): Promise<{ runId?: string; baselineRunId?: string }> => {
    const childJob = execution.jobs.find((entry) => entry.job.jobId === jobId);
    const parentJob = parent?.jobs.find((entry) => entry.job.jobId === jobId);
    const primary = childJob && (childJob.runId || childJob.status === "completed" || childJob.status === "failed") ? childJob : parentJob ?? childJob;
    return { runId: primary?.runId, baselineRunId: primary?.baselineRunId };
  };
  for (const [key, entries] of scopeJobs) {
    const [profileId, suiteId] = key.split("::") as [string, string];
    const evidence: ScopeEvidence = {
      candidateTrials: [],
      baselineTrials: [],
      expectedCases: expectedCasesForJobs(entries),
      expectedExecutions: entries.length,
      baselinePin: pinsByScope.get(key),
    };
    const candidateRunIds = new Set<string>();
    const baselineRunIds = new Set<string>();
    for (const job of entries) {
      const found = await findRunForJob(job.jobId);
      if (found.runId) candidateRunIds.add(found.runId);
      if (found.baselineRunId) baselineRunIds.add(found.baselineRunId);
    }
    const pin = evidence.baselinePin;
    if (pin?.runId) baselineRunIds.add(pin.runId);
    for (const runId of candidateRunIds) {
      const record = await store.getRun(runId);
      if (!record) continue;
      evidence.candidateRun ??= record;
      evidence.candidateTrials.push(...await store.listTrials(runId));
    }
    for (const runId of baselineRunIds) {
      const record = await store.getRun(runId);
      if (!record) continue;
      evidence.baselineRun ??= record;
      evidence.baselineTrials.push(...await store.listTrials(runId));
    }
    if (evidence.candidateTrials.length > 0) {
      const repetitions = Math.max(1, ...entries.map((job) => job.repetition));
      const starts = evidence.candidateTrials.map((trial) => trial.startedAt).filter(Boolean).sort();
      const ends = evidence.candidateTrials.map((trial) => trial.completedAt).filter(Boolean).sort();
      evidence.candidateSummary = summarizeRun(evidence.candidateTrials, {
        k: repetitions,
        targetId: evidence.candidateRun?.targetId ?? "unknown",
        suiteId,
        runId: execution.id,
        startedAt: starts[0] ?? execution.startedAt ?? execution.createdAt,
        completedAt: ends[ends.length - 1] ?? execution.completedAt ?? execution.createdAt,
        expectedTrialIds: entries.map((job) => `${job.caseId}:${job.repetition}`),
      });
    } else if (evidence.candidateRun) {
      evidence.candidateSummary = await store.getSummary(evidence.candidateRun.runId);
    }
    const candidateSuiteSnapshot = evidence.candidateRun?.suiteHash
      ? await store.getSuiteSnapshot(evidence.candidateRun.suiteHash)
      : undefined;
    evidence.suite = candidateSuiteSnapshot?.spec;
    const baselineSuiteSnapshot = evidence.baselineRun?.suiteHash
      ? await store.getSuiteSnapshot(evidence.baselineRun.suiteHash)
      : undefined;
    evidence.baselineSuite = baselineSuiteSnapshot?.spec;
    scopes.set(key, evidence);
  }
  return scopes;
}

async function evaluateExecutionGate(input: {
  store: EvalStore;
  execution: PlanExecutionRecord;
  plan: RegressionPlan;
  jobs: PlanMatrixJob[];
  parent?: PlanExecutionRecord;
  spendLimitExceeded?: boolean;
  cancelled?: boolean;
  partial?: boolean;
  now: string;
}): Promise<GateVerdict> {
  const { store, execution, plan, jobs, parent, now } = input;
  const scopes = await collectScopeEvidence(store, execution, jobs, parent);
  const verdicts: GateVerdict[] = [];
  const annotations = await store.listAnnotations({ limit: 1000 });
  const badGrader = new Set(annotations.filter((entry) => entry.label === "bad_grader").map((entry) => entry.taskId));
  for (const [key, evidence] of scopes) {
    const [profileId, suiteId] = key.split("::") as [string, string];
    const scopeJobRecords = execution.jobs.filter((entry) => entry.job.profileId === profileId && entry.job.suiteId === suiteId);
    const failedJobs = scopeJobRecords.filter((entry) => entry.status === "failed" || entry.status === "cancelled" || entry.status === "skipped");
    const skippedCaseIds = failedJobs
      .filter((entry) => entry.status === "skipped" && !entry.runId)
      .map((entry) => entry.job.caseId);
    const unavailableReasons = failedJobs
      .filter((entry) => entry.status === "failed")
      .map((entry) => ({
        taskId: entry.job.caseId,
        kind: "target_outage" as const,
        message: entry.error ?? `job ${entry.job.jobId} failed before producing evidence`,
      }));
    const verdict = evaluateGate({
      plan,
      planExecutionId: execution.id,
      baselineRun: evidence.baselineRun,
      baselineTrials: evidence.baselineTrials,
      candidateRun: evidence.candidateRun,
      candidateTrials: evidence.candidateTrials,
      candidateSummary: evidence.candidateSummary,
      expectedCases: evidence.expectedCases,
      expectedExecutions: evidence.expectedExecutions,
      skippedCaseIds: [...new Set(skippedCaseIds)],
      unavailableReasons,
      annotations: annotations.filter((entry) => badGrader.has(entry.taskId)),
      baselineSuite: evidence.baselineSuite,
      candidateSuite: evidence.suite,
      ...(plan.baselineSource.mode !== "none" && evidence.baselinePin && evidence.baselinePin.status !== "resolved"
        ? {
            baselineMissing: {
              status: evidence.baselinePin.status === "incompatible" ? "incompatible" as const : "missing" as const,
              ...(evidence.baselinePin.reason ? { reason: evidence.baselinePin.reason } : {}),
            },
          }
        : {}),
      profileId,
      suiteId,
      spendLimitExceeded: input.spendLimitExceeded,
      cancelled: input.cancelled,
      partial: input.partial,
      now,
    });
    verdicts.push(verdict);
  }
  const scopeList = [...scopes.values()];
  const baselineRunIds = [...new Set(scopeList.map((entry) => entry.baselineRun?.runId).filter((id): id is string => Boolean(id)))];
  const candidateRunIds = [...new Set(scopeList.map((entry) => entry.candidateRun?.runId).filter((id): id is string => Boolean(id)))];
  return mergeGateVerdicts({
    verdicts,
    plan,
    planExecutionId: execution.id,
    ...(baselineRunIds.length === 1 ? { baselineRunId: baselineRunIds[0] } : {}),
    ...(candidateRunIds.length === 1 ? { candidateRunId: candidateRunIds[0] } : {}),
    now,
  });
}

async function resolveBaselinePins(input: {
  store: EvalStore;
  plan: RegressionPlan;
  planRecord: RegressionPlanRecord;
  workspaceId: string;
  matrix: PlanMatrixJob[];
  profiles: Map<string, StoredAgentProfile>;
  suites: Map<string, SuiteSpec>;
  build: PlatformBuildInfo;
}): Promise<PlanExecutionRecord["baselinePins"]> {
  const { store, plan, planRecord, workspaceId, matrix, profiles, suites, build } = input;
  const pins: PlanExecutionRecord["baselinePins"] = [];
  const seen = new Set<string>();
  const axis = planAxis(plan);
  for (const job of matrix) {
    const key = scopeFor(job.profileId, job.suiteId);
    if (seen.has(key)) continue;
    seen.add(key);
    const profile = profiles.get(`${job.profileId}@${job.profileRevision}`);
    const suite = suites.get(job.suiteId);
    if (!profile || !suite) continue;
    const control = buildControlManifest({
      workspaceId,
      axis,
      planId: plan.id,
      planRevision: planRecord.revision,
      planHash: planRecord.contentHash,
      profile,
      suite,
      build,
      sampling: { repetitions: plan.repetitions, ...(plan.seed ? { seed: plan.seed } : {}) },
      evaluatorVersion: "0.2.0",
    });
    const scope = baselineScopeForControl(control);
    const scopeKey = baselineScopeKey(scope);
    if (plan.baselineSource.mode === "approved") {
      const resolution = await resolveBaseline(store, control, { maxSuggestions: 3 });
      pins.push({
        profileId: job.profileId,
        suiteId: job.suiteId,
        scopeKey,
        ...(resolution.baseline?.id ? { baselineId: resolution.baseline.id } : {}),
        ...(resolution.baseline?.runId ? { runId: resolution.baseline.runId } : {}),
        status: resolution.status,
        ...(resolution.reason ? { reason: resolution.reason } : {}),
      });
    } else if (plan.baselineSource.mode === "known-good-run") {
      const runId = plan.baselineSource.knownGoodRunId!;
      const run = await store.getRun(runId);
      const runControl = run?.manifest.control;
      if (!run) {
        pins.push({ profileId: job.profileId, suiteId: job.suiteId, scopeKey, status: "missing", runId, reason: `known-good run not found: ${runId}` });
      } else if (!runControl) {
        pins.push({ profileId: job.profileId, suiteId: job.suiteId, scopeKey, status: "incompatible", runId, reason: "known-good run has no controlled manifest" });
      } else if (!controlMatchesScope(runControl, scope)) {
        pins.push({ profileId: job.profileId, suiteId: job.suiteId, scopeKey, status: "incompatible", runId, reason: "known-good run does not match the controlled-input fingerprint" });
      } else {
        pins.push({ profileId: job.profileId, suiteId: job.suiteId, scopeKey, status: "resolved", runId });
      }
    } else {
      pins.push({ profileId: job.profileId, suiteId: job.suiteId, scopeKey, status: "missing", reason: "plan baselineSource is none" });
    }
  }
  return pins;
}

async function prepareExecution(input: {
  store: EvalStore;
  plan: RegressionPlan;
  planRecord: RegressionPlanRecord;
  workspaceId: string;
  suites: Map<string, SuiteSpec>;
  build: PlatformBuildInfo;
  actor: string;
  idempotencyKey?: string;
  parentExecutionId?: string;
  rerunOfJobIds?: string[];
  onlyJobIds?: Set<string>;
  maxCostUsd?: number;
  now: string;
  executionId?: string;
  hostCapabilities?: import("@kasitek/evals-contracts").EvaluationHostCapability[];
  hostBindings?: import("@kasitek/evals-contracts").EvaluationEnvironmentHostBinding[];
}): Promise<{ execution: PlanExecutionRecord; profiles: Map<string, StoredAgentProfile> }> {
  const { store, plan, planRecord, workspaceId, suites, build, actor, now } = input;
  const preview = await previewRegressionPlan(store, planRecord, {
    suites,
    workspaceId,
    build,
    ...(input.hostCapabilities ? { hostCapabilities: input.hostCapabilities } : {}),
    ...(input.hostBindings ? { hostBindings: input.hostBindings } : {}),
  });
  if (!preview.ok) {
    const messages = preview.missingSetup.map((blocker) => `${blocker.code}: ${blocker.message}`).join("; ");
    throw Object.assign(new Error(`plan is not ready to execute: ${messages}`), {
      code: "PLAN_NOT_READY",
      blockers: preview.missingSetup,
      preview,
    });
  }
  const matrix = input.onlyJobIds
    ? preview.matrix.filter((job) => input.onlyJobIds!.has(job.jobId))
    : preview.matrix;
  if (matrix.length === 0) {
    throw Object.assign(new Error("no matching matrix jobs to execute"), { code: "PLAN_NO_JOBS" });
  }
  const profiles = new Map<string, StoredAgentProfile>();
  for (const job of matrix) {
    const key = `${job.profileId}@${job.profileRevision}`;
    if (profiles.has(key)) continue;
    const profile = await store.getAgentProfile(job.profileId, job.profileRevision);
    if (!profile) throw Object.assign(new Error(`profile revision not found: ${key}`), { code: "PLAN_NOT_READY" });
    profiles.set(key, profile);
  }
  const baselinePins = await resolveBaselinePins({
    store,
    plan,
    planRecord,
    workspaceId,
    matrix,
    profiles,
    suites,
    build,
  });
  const jobs: PlanJobRecord[] = matrix.map((job) => ({ job, status: "queued", attempts: [] }));
  const execution: PlanExecutionRecord = {
    id: input.executionId ?? randomUUID(),
    workspaceId,
    planId: plan.id,
    planRevision: planRecord.revision,
    planHash: planRecord.contentHash,
    plan,
    status: "queued",
    comparisonMode: plan.comparisonMode,
    axis: planAxis(plan),
    jobs,
    baselinePins,
    target: plan.target,
    ...(preview.environment ? { environment: preview.environment } : {}),
    actor,
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.parentExecutionId ? { parentExecutionId: input.parentExecutionId } : {}),
    ...(input.rerunOfJobIds?.length ? { rerunOfJobIds: input.rerunOfJobIds } : {}),
    createdAt: now,
    ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
    spentUsd: 0,
  };
  await store.savePlanExecution(execution);
  return { execution, profiles };
}

async function executeJobs(input: {
  store: EvalStore;
  execution: PlanExecutionRecord;
  planRecord: RegressionPlanRecord;
  profiles: Map<string, StoredAgentProfile>;
  suites: Map<string, SuiteSpec>;
  build: PlatformBuildInfo;
  runJob: PlanJobRunner;
  maxCostUsd?: number;
  signal?: AbortSignal;
  infraRetries: number;
  now: () => string;
  onProgress?: (execution: PlanExecutionRecord) => void;
  resume: boolean;
}): Promise<PlanExecutionRecord> {
  const { store, execution, profiles, suites, build, runJob, now } = input;
  const plan = execution.plan;
  const axis = planAxis(plan);
  const concurrency = Math.max(1, Math.floor(plan.concurrency || 1));
  const clock = input.now;
  execution.status = "running";
  execution.startedAt = execution.startedAt ?? clock();
  await store.savePlanExecution(execution);
  input.onProgress?.(execution);

  const pending = execution.jobs.filter((job) => input.resume
    ? job.status === "queued" || job.status === "running" || job.status === "failed" || job.status === "cancelled" || job.status === "skipped"
    : job.status === "queued");
  for (const job of input.resume ? pending : []) {
    if (job.status === "running" || job.status === "cancelled" || job.status === "skipped") {
      job.status = "queued";
      job.error = undefined;
      job.skipReason = undefined;
    }
  }
  let cursor = 0;
  let aborted = false;
  let spendExceeded = false;
  const spent = () => execution.jobs.reduce((sum, job) => {
    const last = job.attempts[job.attempts.length - 1];
    return sum + (last?.summary?.costUsd ?? 0);
  }, 0);

  const persist = async () => {
    execution.spentUsd = Math.round(spent() * 1e6) / 1e6;
    await store.savePlanExecution(clone(execution));
    input.onProgress?.(execution);
  };

  const shouldStop = async (): Promise<boolean> => {
    if (input.signal?.aborted) return true;
    const latest = await store.getPlanExecution(execution.id);
    if (latest?.status === "cancelled") return true;
    return false;
  };

  const runOne = async (jobRecord: PlanJobRecord): Promise<void> => {
    const job = jobRecord.job;
    const profile = profiles.get(`${job.profileId}@${job.profileRevision}`);
    const suite = suites.get(job.suiteId);
    if (!profile || !suite) {
      jobRecord.status = "skipped";
      jobRecord.skipReason = "profile revision or suite is no longer available";
      jobRecord.error = jobRecord.skipReason;
      await persist();
      return;
    }
    const pin = execution.baselinePins.find((entry) => entry.profileId === job.profileId && entry.suiteId === job.suiteId);
    const maxAttempts = 1 + Math.max(0, input.infraRetries);
    for (let index = 0; index < maxAttempts; index += 1) {
      if (await shouldStop()) {
        jobRecord.status = "cancelled";
        jobRecord.error = "execution cancelled";
        jobRecord.attempts.push({
          attempt: jobRecord.attempts.length + 1,
          status: "cancelled",
          startedAt: clock(),
          completedAt: clock(),
          error: "execution cancelled",
        });
        await persist();
        return;
      }
      const attemptNumber = jobRecord.attempts.length + 1;
      const control = buildControlManifest({
        workspaceId: execution.workspaceId,
        axis,
        planId: plan.id,
        planRevision: execution.planRevision,
        planHash: execution.planHash,
        profile,
        suite,
        build,
        sampling: { repetitions: plan.repetitions, ...(plan.seed ? { seed: plan.seed } : {}) },
        evaluatorVersion: "0.2.0",
        ...(pin?.runId && pin.status === "resolved" ? { baselineRunId: pin.runId } : {}),
        ...(pin?.scopeKey ? { baselineScopeKey: pin.scopeKey } : {}),
        jobId: job.jobId,
        attempt: attemptNumber,
      });
      const attempt: PlanJobAttempt = {
        attempt: attemptNumber,
        status: "running",
        startedAt: clock(),
        ...(pin?.runId ? { baselineRunId: pin.runId } : {}),
        ...(pin?.scopeKey ? { baselineScopeKey: pin.scopeKey } : {}),
      };
      jobRecord.status = "running";
      jobRecord.attempts.push(attempt);
      await persist();
      try {
        const result = await runJob({
          executionId: execution.id,
          workspaceId: execution.workspaceId,
          actor: execution.actor,
          plan,
          planRevision: execution.planRevision,
          planHash: execution.planHash,
          job,
          attempt: attemptNumber,
          profile,
          suite,
          control,
          ...(pin ? {
            baseline: {
              ...(pin.runId ? { runId: pin.runId } : {}),
              ...(pin.baselineId ? { baselineId: pin.baselineId } : {}),
              ...(pin.scopeKey ? { scopeKey: pin.scopeKey } : {}),
              status: pin.status,
            },
          } : {}),
          ...(execution.environment ? { environment: execution.environment } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        const summary = result.summary ?? await store.getSummary(result.runId);
        attempt.status = "completed";
        attempt.completedAt = clock();
        attempt.runId = result.runId;
        if (result.bundleDir) attempt.bundleDir = result.bundleDir;
        if (summary) attempt.summary = summary;
        if (result.baselineRunId) {
          attempt.baselineRunId = result.baselineRunId;
          jobRecord.baselineRunId = result.baselineRunId;
          if (pin) {
            pin.status = "resolved";
            pin.runId = result.baselineRunId;
            delete pin.baselineId;
            delete pin.reason;
          }
        }
        if (result.environmentExecutions?.length) {
          attempt.environmentExecutions = result.environmentExecutions;
          jobRecord.environmentExecutions = result.environmentExecutions;
        }
        jobRecord.status = "completed";
        jobRecord.runId = result.runId;
        if (result.bundleDir) jobRecord.bundleDir = result.bundleDir;
        if (!result.baselineRunId && pin?.runId) jobRecord.baselineRunId = pin.runId;
        if (pin?.scopeKey) jobRecord.baselineScopeKey = pin.scopeKey;
        jobRecord.error = undefined;
        await persist();
        if (input.maxCostUsd !== undefined && spent() >= input.maxCostUsd) {
          spendExceeded = true;
          aborted = true;
        }
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const infra = isInfraFailure(error);
        attempt.status = "failed";
        attempt.completedAt = clock();
        attempt.error = message;
        attempt.infraError = infra;
        const environmentExecutions = (error as { environmentExecutions?: EnvironmentArmExecutionRecord[] } | undefined)?.environmentExecutions;
        if (environmentExecutions?.length) {
          attempt.environmentExecutions = environmentExecutions;
          jobRecord.environmentExecutions = environmentExecutions;
        }
        jobRecord.error = message;
        await persist();
        if (input.signal?.aborted) {
          attempt.status = "cancelled";
          jobRecord.status = "cancelled";
          await persist();
          return;
        }
        if (infra && index < maxAttempts - 1) continue;
        jobRecord.status = "failed";
        await persist();
        return;
      }
    }
  };

  const worker = async () => {
    while (!aborted) {
      if (await shouldStop()) {
        aborted = true;
        return;
      }
      const index = cursor;
      cursor += 1;
      const jobRecord = pending[index];
      if (!jobRecord) return;
      if (jobRecord.status === "completed") continue;
      await runOne(jobRecord);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
  if (await shouldStop()) aborted = true;

  // Anything never started because of cancellation or budget is marked explicitly.
  for (const job of execution.jobs) {
    if (job.status === "queued") {
      job.status = "skipped";
      job.skipReason = spendExceeded ? "plan spend limit reached" : "execution cancelled before the job started";
      if (spendExceeded) job.error = job.skipReason;
    } else if (job.status === "running") {
      job.status = "cancelled";
      job.error = "execution cancelled";
    }
  }
  const cancelled = aborted && !spendExceeded;
  const anyFailed = execution.jobs.some((job) => job.status === "failed");
  const anyIncomplete = execution.jobs.some((job) => job.status === "cancelled" || job.status === "skipped" || job.status === "queued");
  execution.status = cancelled ? "cancelled" : anyIncomplete || anyFailed ? "partial" : "completed";
  if (spendExceeded) execution.error = `plan spend limit exceeded ($${execution.spentUsd?.toFixed(4)} of $${input.maxCostUsd?.toFixed(4)})`;
  execution.completedAt = clock();

  // Evaluate the gate verdict before persisting the terminal state so pollers
  // never observe a completed execution without its verdict.
  try {
    const parent = execution.parentExecutionId ? await store.getPlanExecution(execution.parentExecutionId) : undefined;
    const parentPreviewJobs = parent
      ? parent.jobs.map((entry) => entry.job)
      : [];
    const mergedJobs = parent
      ? [
          ...parentPreviewJobs.filter((job) => !execution.jobs.some((entry) => entry.job.jobId === job.jobId)),
          ...execution.jobs.map((entry) => entry.job),
        ]
      : execution.jobs.map((entry) => entry.job);
    const verdict = await evaluateExecutionGate({
      store,
      execution,
      plan,
      jobs: mergedJobs.length ? mergedJobs : execution.jobs.map((entry) => entry.job),
      ...(parent ? { parent } : {}),
      spendLimitExceeded: spendExceeded,
      cancelled,
      partial: execution.status === "partial",
      now: clock(),
    });
    await store.saveGateVerdict(verdict);
    execution.gateVerdictId = verdict.id;
    execution.gateVerdict = verdict;
  } catch (error) {
    execution.status = "partial";
    execution.error = `gate evaluation failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  await persist();
  input.onProgress?.(execution);
  return execution;
}

export async function runPlanExecution(options: RunPlanExecutionOptions): Promise<PlanExecutionRecord> {
  await options.store.init();
  const clock = options.now ?? (() => new Date().toISOString());
  const workspaceId = options.workspaceId ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local";
  const actor = options.actor?.trim() || process.env.EVALS_ACTOR?.trim() || "local-owner";
  const { record, plan } = await loadPlanRecord(options.store, options.plan);
  if (options.idempotencyKey) {
    const existing = await options.store.listPlanExecutions({ workspaceId, idempotencyKey: options.idempotencyKey, limit: 5 });
    const match = existing.find((entry) => entry.planId === plan.id && entry.planRevision === record.revision);
    if (match) return match;
  }
  const suites = suiteMap(options.suites);
  const build = buildForPlan(plan, options.targetBuild);
  const maxCostUsd = options.maxCostUsd ?? plan.maxCostUsd;
  const { execution, profiles } = await prepareExecution({
    store: options.store,
    plan,
    planRecord: record,
    workspaceId,
    suites,
    build,
    actor,
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(options.executionId ? { executionId: options.executionId } : {}),
    ...(options.hostCapabilities ? { hostCapabilities: options.hostCapabilities } : {}),
    ...(options.hostBindings ? { hostBindings: options.hostBindings } : {}),
    now: nowIso(clock),
  });
  return executeJobs({
    store: options.store,
    execution,
    planRecord: record,
    profiles,
    suites,
    build,
    runJob: options.runJob,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    infraRetries: Math.max(0, Math.floor(options.infraRetries ?? 1)),
    now: clock,
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    resume: false,
  });
}

/** Resume an interrupted/cancelled/partial execution, keeping completed jobs intact. */
export async function resumePlanExecution(
  options: Omit<RunPlanExecutionOptions, "idempotencyKey" | "plan"> & { executionId: string },
): Promise<PlanExecutionRecord> {
  await options.store.init();
  const clock = options.now ?? (() => new Date().toISOString());
  const execution = await options.store.getPlanExecution(options.executionId);
  if (!execution) throw new Error(`plan execution not found: ${options.executionId}`);
  if (execution.status === "completed") return execution;
  const suites = suiteMap(options.suites);
  const build = buildForPlan(execution.plan, options.targetBuild);
  const profiles = new Map<string, StoredAgentProfile>();
  for (const job of execution.jobs) {
    const key = `${job.job.profileId}@${job.job.profileRevision}`;
    if (profiles.has(key)) continue;
    const profile = await options.store.getAgentProfile(job.job.profileId, job.job.profileRevision);
    if (profile) profiles.set(key, profile);
  }
  const planRecord: RegressionPlanRecord = {
    id: execution.planId,
    revision: execution.planRevision,
    contentHash: execution.planHash,
    status: "published",
    plan: execution.plan,
    createdAt: execution.createdAt,
    updatedAt: execution.createdAt,
  };
  const maxCostUsd = options.maxCostUsd ?? execution.maxCostUsd ?? execution.plan.maxCostUsd;
  return executeJobs({
    store: options.store,
    execution,
    planRecord,
    profiles,
    suites,
    build,
    runJob: options.runJob,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    infraRetries: Math.max(0, Math.floor(options.infraRetries ?? 1)),
    now: clock,
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    resume: true,
  });
}

/** Rerun only the selected jobs as a child execution, retaining parent evidence for the gate. */
export async function rerunPlanExecution(options: RerunPlanExecutionOptions): Promise<PlanExecutionRecord> {
  await options.store.init();
  const clock = options.now ?? (() => new Date().toISOString());
  const parent = await options.store.getPlanExecution(options.executionId);
  if (!parent) throw new Error(`plan execution not found: ${options.executionId}`);
  const workspaceId = options.workspaceId ?? parent.workspaceId;
  const actor = options.actor?.trim() || process.env.EVALS_ACTOR?.trim() || "local-owner";
  const suites = suiteMap(options.suites);
  const build = buildForPlan(parent.plan, options.targetBuild);
  const requested = options.jobIds?.length
    ? new Set(options.jobIds)
    : new Set(parent.jobs.filter((job) => job.status === "failed" || job.status === "cancelled" || job.status === "skipped").map((job) => job.job.jobId));
  if (requested.size === 0) throw Object.assign(new Error("no failed jobs to rerun; select jobIds explicitly"), { code: "PLAN_NO_JOBS" });
  const known = new Set(parent.jobs.map((job) => job.job.jobId));
  for (const id of requested) {
    if (!known.has(id)) throw new Error(`job not found in execution ${parent.id}: ${id}`);
  }
  if (options.idempotencyKey) {
    const existing = await options.store.listPlanExecutions({ workspaceId, idempotencyKey: options.idempotencyKey, limit: 5 });
    const match = existing.find((entry) => entry.parentExecutionId === parent.id);
    if (match) return match;
  }
  const planRecord: RegressionPlanRecord = {
    id: parent.planId,
    revision: parent.planRevision,
    contentHash: parent.planHash,
    status: "published",
    plan: parent.plan,
    createdAt: parent.createdAt,
    updatedAt: parent.createdAt,
  };
  const maxCostUsd = options.maxCostUsd ?? parent.maxCostUsd ?? parent.plan.maxCostUsd;
  const { execution, profiles } = await prepareExecution({
    store: options.store,
    plan: parent.plan,
    planRecord,
    workspaceId,
    suites,
    build,
    actor,
    parentExecutionId: parent.id,
    rerunOfJobIds: [...requested],
    onlyJobIds: requested,
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(options.newExecutionId ? { executionId: options.newExecutionId } : {}),
    ...(options.hostCapabilities ? { hostCapabilities: options.hostCapabilities } : {}),
    ...(options.hostBindings ? { hostBindings: options.hostBindings } : {}),
    now: nowIso(clock),
  });
  // Reuse parent baseline pins where the fresh resolution is missing/incompatible for known-good.
  for (const pin of execution.baselinePins) {
    if (pin.status === "resolved") continue;
    const parentPin = parent.baselinePins.find((entry) => entry.profileId === pin.profileId && entry.suiteId === pin.suiteId);
    if (parentPin?.status === "resolved") {
      pin.status = parentPin.status;
      if (parentPin.baselineId) pin.baselineId = parentPin.baselineId;
      if (parentPin.runId) pin.runId = parentPin.runId;
      delete pin.reason;
    }
  }
  return executeJobs({
    store: options.store,
    execution,
    planRecord,
    profiles,
    suites,
    build,
    runJob: options.runJob,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    infraRetries: Math.max(0, Math.floor(options.infraRetries ?? 1)),
    now: clock,
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    resume: false,
  });
}

/** Mark an execution and its unfinished jobs cancelled; a live executor also observes this via the store. */
export async function cancelPlanExecution(
  store: EvalStore,
  executionId: string,
  options: { actor?: string; reason?: string; now?: string } = {},
): Promise<PlanExecutionRecord> {
  const execution = await store.getPlanExecution(executionId);
  if (!execution) throw new Error(`plan execution not found: ${executionId}`);
  if (execution.status === "completed") throw new Error("cannot cancel a completed execution");
  const now = options.now ?? new Date().toISOString();
  const reason = options.reason?.trim() || `cancelled by ${options.actor?.trim() || process.env.EVALS_ACTOR?.trim() || "local-owner"}`;
  for (const job of execution.jobs) {
    if (job.status === "queued") {
      job.status = "cancelled";
      job.error = reason;
    } else if (job.status === "running") {
      job.status = "cancelled";
      job.error = reason;
      const attempt = job.attempts[job.attempts.length - 1];
      if (attempt && attempt.status === "running") {
        attempt.status = "cancelled";
        attempt.completedAt = now;
        attempt.error = reason;
      }
    }
  }
  execution.status = "cancelled";
  execution.error = reason;
  execution.completedAt = execution.completedAt ?? now;
  await store.savePlanExecution(execution);
  return execution;
}

/** Attach confirmation rerun evidence for a flaky case and re-evaluate a verdict. */
export function confirmFlakyCase(input: {
  taskId: string;
  runId?: string;
  trials: readonly TrialResult[];
  note?: string;
  original?: GateConfirmation;
}): GateConfirmation {
  const passed = input.trials.filter((trial) => trial.passed).length;
  const attempts = input.trials.length;
  return {
    taskId: input.taskId,
    ...(input.runId ? { runId: input.runId } : {}),
    passed: attempts > 0 && passed === attempts,
    candidatePassed: passed,
    candidateAttempts: attempts,
    ...(input.original?.candidatePassed !== undefined ? { originalCandidatePassed: input.original.candidatePassed } : {}),
    ...(input.original?.candidateAttempts !== undefined ? { originalCandidateAttempts: input.original.candidateAttempts } : {}),
    ...(input.note ? { note: input.note } : {}),
  };
}

export function executionSummaryLine(execution: PlanExecutionRecord): string {
  const verdict = execution.gateVerdict ? ` · ${gateSummaryLine(execution.gateVerdict)}` : "";
  const completed = execution.jobs.filter((job) => job.status === "completed").length;
  return `${execution.id.slice(0, 8)} ${execution.planId}@${execution.planRevision} ${execution.status} (${completed}/${execution.jobs.length} jobs)${verdict}`;
}
