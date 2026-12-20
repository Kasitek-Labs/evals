import type {
  EnvironmentArm,
  EnvironmentArmExecutionRecord,
  EvaluationEnvironmentHostBinding,
  EvaluationEnvironmentPreview,
  EvaluationEnvironmentRecord,
  PlatformBuildInfo,
  RunControlManifest,
  RunSummary,
  StoredAgentProfile,
  SuiteSpec,
} from "@kasitek/evals-contracts";
import { sha256Json } from "./provenance.js";
import {
  buildControlManifest,
  normalizeBuildInfo,
} from "./manifest.js";
import { planAxis } from "./regression-plans.js";
import type { EnvironmentArmSession, EnvironmentExecutionRuntime } from "./environment-execution.js";
import type { EvalStore } from "./store/types.js";
import type { PlanJobContext, PlanJobRunResult } from "./plan-execution.js";

export interface EnvironmentArmRunRequest {
  arm: EnvironmentArm;
  session: EnvironmentArmSession;
  profile: StoredAgentProfile;
  build: PlatformBuildInfo;
  control: RunControlManifest;
  suite: SuiteSpec;
  environment: EvaluationEnvironmentRecord;
  environmentPreview?: EvaluationEnvironmentPreview;
  binding?: EvaluationEnvironmentHostBinding;
  job: PlanJobContext["job"];
  attempt: number;
  executionId: string;
  workspaceId: string;
}

export type EnvironmentArmRunResult = {
  runId: string;
  bundleDir?: string;
  summary?: RunSummary;
};

export type EnvironmentArmRunner = (request: EnvironmentArmRunRequest) => Promise<EnvironmentArmRunResult>;

export interface RunEnvironmentPlanJobOptions {
  ctx: PlanJobContext;
  store: EvalStore;
  runtime: EnvironmentExecutionRuntime;
  environment: EvaluationEnvironmentRecord;
  binding?: EvaluationEnvironmentHostBinding;
  runArm: EnvironmentArmRunner;
  signal?: AbortSignal;
  /** Override baseline arm profile/build resolution for tests or custom comparison plans. */
  baselineProfile?: StoredAgentProfile;
  baselineBuild?: PlatformBuildInfo;
  /** Skip the baseline arm only when explicitly requested; controlled comparisons fail closed otherwise. */
  skipBaseline?: boolean;
}

export class PlanEnvironmentError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "PlanEnvironmentError";
  }
}

function attachEnvironmentExecutions(error: unknown, records: EnvironmentArmExecutionRecord[]): Error {
  const base = error instanceof Error ? error : new Error(String(error));
  const existing = (base as { environmentExecutions?: EnvironmentArmExecutionRecord[] }).environmentExecutions;
  const merged = existing?.length ? existing : records;
  (base as { environmentExecutions?: EnvironmentArmExecutionRecord[] }).environmentExecutions = [...merged];
  return base;
}

function recordForError(error: unknown): EnvironmentArmExecutionRecord[] {
  const record = (error as { environmentRecord?: EnvironmentArmExecutionRecord } | undefined)?.environmentRecord;
  return record ? [record] : [];
}

async function resolveBaselineArm(input: RunEnvironmentPlanJobOptions): Promise<{
  profile: StoredAgentProfile;
  build: PlatformBuildInfo;
}> {
  const { ctx, store } = input;
  const axis = planAxis(ctx.plan);
  if (axis === "agent") {
    const entry = ctx.plan.profiles.find((profile) => profile.profileId === ctx.job.profileId);
    const revision = entry?.baselineProfileRevision;
    if (revision === undefined) {
      throw new PlanEnvironmentError(
        `agent-change environment plan requires profile ${ctx.job.profileId} to pin baselineProfileRevision`,
        "BASELINE_PROFILE_PIN_MISSING",
      );
    }
    const profile = input.baselineProfile ?? await store.getAgentProfile(ctx.job.profileId, revision);
    if (!profile) {
      throw new PlanEnvironmentError(
        `baseline profile revision not found: ${ctx.job.profileId}@${revision}`,
        "BASELINE_PROFILE_MISSING",
      );
    }
    return { profile, build: input.baselineBuild ?? ctx.control.build };
  }
  const rawBaselineBuild = ctx.environment?.comparisons.baseline.build
    ?? ctx.plan.target.baselineBuild
    ?? ctx.control.build;
  const build = input.baselineBuild ?? normalizeBuildInfo(rawBaselineBuild, ctx.plan.id);
  return { profile: input.baselineProfile ?? ctx.profile, build };
}

async function executeArm(input: {
  options: RunEnvironmentPlanJobOptions;
  arm: EnvironmentArm;
  profile: StoredAgentProfile;
  build: PlatformBuildInfo;
  control: RunControlManifest;
  records: EnvironmentArmExecutionRecord[];
}): Promise<EnvironmentArmRunResult> {
  const { options, arm, profile, build, control, records } = input;
  const { ctx, runtime, environment, binding } = options;
  const jobId = arm === "baseline" ? `${ctx.job.jobId}:baseline` : ctx.job.jobId;
  let session: EnvironmentArmSession;
  try {
    session = await runtime.beginArm({
      executionId: ctx.executionId,
      workspaceId: ctx.workspaceId,
      actor: ctx.actor || "local-owner",
      jobId,
      attempt: ctx.attempt,
      arm,
      profile,
      environment,
      ...(binding ? { binding } : {}),
      build,
      caseId: ctx.job.caseId,
      suiteId: ctx.job.suiteId,
      repetition: ctx.job.repetition,
      ...(options.signal ?? ctx.signal ? { signal: options.signal ?? ctx.signal } : {}),
    });
  } catch (error) {
    records.push(...recordForError(error));
    throw attachEnvironmentExecutions(error, records);
  }
  let result: EnvironmentArmRunResult;
  try {
    result = await runtime.invokeArm(session, () => options.runArm({
      arm,
      session,
      profile,
      build,
      control,
      suite: ctx.suite,
      environment,
      ...(ctx.environment ? { environmentPreview: ctx.environment } : {}),
      ...(binding ? { binding } : {}),
      job: ctx.job,
      attempt: ctx.attempt,
      executionId: ctx.executionId,
      workspaceId: ctx.workspaceId,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const outcome = error instanceof Error && error.name === "AbortError" ? "cancelled" : "failed";
    try {
      const completion = await runtime.endArm({ session, outcome, error: message });
      records.push(completion.record);
    } catch (cleanupError) {
      records.push(...recordForError(cleanupError));
      if (cleanupError instanceof Error && cleanupError.message !== message) {
        cleanupError.message = `${message}; cleanup failed: ${cleanupError.message}`;
      }
      throw attachEnvironmentExecutions(cleanupError, records);
    }
    throw attachEnvironmentExecutions(error, records);
  }
  try {
    const completion = await runtime.endArm({ session, outcome: "completed" });
    records.push(completion.record);
    return result;
  } catch (error) {
    // endArm failed while releasing/cleaning up. Do not call endArm again: a
    // second release can only fence or duplicate cleanup. The error already
    // carries the failed arm record for job evidence and quarantine follow-up.
    records.push(...recordForError(error));
    throw attachEnvironmentExecutions(error, records);
  }
}

/**
 * Execute one environment-backed plan matrix job with both controlled arms.
 * Baseline and candidate run in independent derived scopes/leases (or the same
 * read-only connected agent), deploy their own profile revision/build pins and
 * attach redacted arm/evidence records to the job result. Any arm failure or
 * cleanup failure fails the job closed; the gate compares the fresh baseline
 * arm run to the candidate arm run.
 */
export async function runEnvironmentPlanJob(options: RunEnvironmentPlanJobOptions): Promise<PlanJobRunResult> {
  const { ctx } = options;
  const records: EnvironmentArmExecutionRecord[] = [];
  if (options.environment.definition.lifecycle === "connected") {
    if (planAxis(ctx.plan) === "agent") {
      throw new PlanEnvironmentError(
        "connected environments cannot execute agent-change comparisons: profiles are never deployed to a connected agent",
        "CONNECTED_AGENT_CHANGE_UNSUPPORTED",
      );
    }
    throw new PlanEnvironmentError(
      "connected environments cannot execute a controlled platform-release comparison: build pins and per-arm isolation cannot be proven on an existing agent",
      "CONNECTED_CONTROLLED_COMPARISON_UNSUPPORTED",
    );
  }
  const baseline = options.skipBaseline ? undefined : await resolveBaselineArm(options);
  try {
    let baselineResult: EnvironmentArmRunResult | undefined;
    if (baseline) {
      const baselineControl = buildControlManifest({
        workspaceId: ctx.workspaceId,
        axis: planAxis(ctx.plan),
        planId: ctx.plan.id,
        planRevision: ctx.planRevision,
        planHash: ctx.planHash,
        profile: baseline.profile,
        suite: ctx.suite,
        build: baseline.build,
        sampling: { repetitions: ctx.plan.repetitions, ...(ctx.plan.seed ? { seed: ctx.plan.seed } : {}) },
        evaluatorVersion: "0.2.0",
        jobId: ctx.job.jobId,
        attempt: ctx.attempt,
        ...(ctx.baseline?.scopeKey ? { baselineScopeKey: ctx.baseline.scopeKey } : {}),
      });
      baselineResult = await executeArm({
        options,
        arm: "baseline",
        profile: baseline.profile,
        build: baseline.build,
        control: baselineControl,
        records,
      });
    }
    const candidateResult = await executeArm({
      options,
      arm: "candidate",
      profile: ctx.profile,
      build: ctx.control.build,
      control: ctx.control,
      records,
    });
    return {
      runId: candidateResult.runId,
      ...(candidateResult.bundleDir ? { bundleDir: candidateResult.bundleDir } : {}),
      ...(candidateResult.summary ? { summary: candidateResult.summary } : {}),
      ...(baselineResult ? { baselineRunId: baselineResult.runId } : {}),
      environmentExecutions: records,
    };
  } catch (error) {
    throw attachEnvironmentExecutions(error, records);
  }
}

/** Stable digest over environment evidence/deployment records for audit comparisons. */
export function environmentExecutionDigest(records: readonly EnvironmentArmExecutionRecord[]): string {
  return sha256Json(records.map((record) => ({
    arm: record.arm,
    environmentId: record.environmentId,
    environmentRevision: record.environmentRevision,
    lifecycle: record.lifecycle,
    scopeId: record.scopeId,
    leaseId: record.leaseId ?? null,
    provider: record.provider ?? null,
    phase: record.phase ?? null,
    cleanupStatus: record.cleanupStatus ?? null,
    resetStatus: record.resetStatus ?? null,
    deployment: record.deployment ?? null,
    evidence: record.evidence ?? null,
  })) as unknown as import("@kasitek/evals-contracts").JsonValue);
}
