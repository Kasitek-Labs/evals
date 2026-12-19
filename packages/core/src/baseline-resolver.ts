import type {
  ApproveBaselineInput,
  BaselineApprovalResult,
  BaselineEvent,
  BaselineRecord,
  BaselineResolution,
  BaselineScope,
  GateRules,
  GateVerdict,
  RollbackBaselineInput,
  RunControlManifest,
  RunSummary,
  StoredRunRecord,
  TrialResult,
} from "@kasitek/evals-contracts";
import { baselineScopeForControl, baselineScopeKey, controlMatchesScope, validateControlManifest } from "./manifest.js";
import type { EvalStore } from "./store/types.js";

export type BaselineErrorCode =
  | "BASELINE_NOT_FOUND"
  | "BASELINE_INCOMPATIBLE"
  | "BASELINE_CHECKS_FAILED"
  | "BASELINE_CONFLICT"
  | "BASELINE_INVALID_SCOPE";

export class BaselineApprovalError extends Error {
  readonly code: BaselineErrorCode;
  readonly blockers: string[];
  constructor(code: BaselineErrorCode, message: string, blockers: string[] = []) {
    super(message);
    this.name = "BaselineApprovalError";
    this.code = code;
    this.blockers = blockers;
  }
}

export interface BaselineCheckOptions {
  requirePassingChecks?: boolean;
  gateVerdict?: GateVerdict;
}

export function baselineRunBlockers(
  run: StoredRunRecord,
  trials: readonly TrialResult[],
  summary: RunSummary | undefined,
  options: BaselineCheckOptions = {},
): string[] {
  const blockers: string[] = [];
  if (run.status !== "completed") blockers.push(`baseline run status is ${run.status}, not completed`);
  if (!summary) {
    blockers.push("baseline run is missing a summary");
    return blockers;
  }
  if (summary.status !== "completed") blockers.push(`baseline run summary status is ${summary.status}`);
  if (!trials.length) blockers.push("baseline run has no recorded trials");
  if ((summary.infraErrorCount ?? 0) > 0) blockers.push(`${summary.infraErrorCount} infrastructure error(s) present`);
  if ((summary.hardGateViolations ?? 0) > 0) blockers.push(`${summary.hardGateViolations} hard-gate violation(s) present`);
  if (summary.coverage) {
    if (summary.coverage.missing > 0) blockers.push(`${summary.coverage.missing} required case(s) missing`);
    if (summary.coverage.errored > 0) blockers.push(`${summary.coverage.errored} case(s) unavailable due to errors`);
    if (summary.coverage.expected > 0 && summary.coverage.gradable < summary.coverage.expected) {
      blockers.push(`gradable coverage ${summary.coverage.gradable}/${summary.coverage.expected} is incomplete`);
    }
  }
  if (summary.eligibility?.verdict === "failed") blockers.push("run eligibility assessment failed");
  if (summary.eligibility?.verdict === "incomplete") blockers.push("run eligibility assessment is incomplete");
  const controlCaseIds = run.manifest.control?.caseIds ?? [];
  if (controlCaseIds.length > 0) {
    const covered = new Set(trials.map((trial) => trial.taskId));
    const missingCases = controlCaseIds.filter((caseId) => !covered.has(caseId));
    if (missingCases.length > 0) {
      blockers.push(`baseline run covers ${covered.size}/${controlCaseIds.length} controlled case(s); missing ${missingCases.join(", ")}`);
    }
  }
  if (options.gateVerdict && options.gateVerdict.verdict !== "pass") {
    blockers.push(`gate verdict is ${options.gateVerdict.verdict}`);
  }
  if (options.requirePassingChecks !== false) {
    if (summary.passAt1 < 1) blockers.push(`baseline run is not green (pass@1 ${(summary.passAt1 * 100).toFixed(1)}%)`);
    const failedTrials = trials.filter((trial) => !trial.passed && trial.failureCategory !== "infra_error");
    if (failedTrials.length > 0) {
      const taskIds = [...new Set(failedTrials.map((trial) => trial.taskId))].sort();
      blockers.push(`failing cases: ${taskIds.join(", ")}`);
    }
  }
  return blockers;
}

export interface ResolveBaselineOptions {
  candidateRunId?: string;
  maxSuggestions?: number;
  legacyScopeKeys?: string[];
}

function suggestionLabel(record: StoredRunRecord): string {
  const control = record.manifest.control;
  const parts = [record.suiteId];
  if (control) {
    parts.push(`profile ${control.profileId}@${control.profileRevision}`);
    parts.push(`build ${control.build.buildId}`);
  } else {
    parts.push(record.targetId);
  }
  return parts.join(" · ");
}

export async function resolveBaseline(
  store: EvalStore,
  controlOrRun: RunControlManifest | StoredRunRecord,
  options: ResolveBaselineOptions = {},
): Promise<BaselineResolution> {
  const control = "manifest" in controlOrRun ? controlOrRun.manifest.control : controlOrRun;
  if (!control) {
    throw new BaselineApprovalError("BASELINE_INVALID_SCOPE", "run has no controlled manifest; cannot resolve a controlled baseline");
  }
  const validated = validateControlManifest(control);
  const scope = baselineScopeForControl(validated);
  const scopeKey = baselineScopeKey(scope);
  const active = await store.getActiveBaseline(scopeKey);
  if (active) {
    const run = await store.getRun(active.runId);
    if (!run) {
      return {
        status: "incompatible",
        scopeKey,
        scope,
        baseline: active,
        reason: `active baseline run ${active.runId} is missing from the store`,
        blockers: [`active baseline run ${active.runId} is missing from the store`],
      };
    }
    const runControl = run.manifest.control;
    if (!runControl || !controlMatchesScope(runControl, scope)) {
      return {
        status: "incompatible",
        scopeKey,
        scope,
        baseline: active,
        baselineRun: run,
        reason: "active baseline manifest does not match the controlled-input fingerprint",
        blockers: ["active baseline manifest does not match the controlled-input fingerprint"],
      };
    }
    if (run.status !== "completed") {
      return {
        status: "incompatible",
        scopeKey,
        scope,
        baseline: active,
        baselineRun: run,
        reason: `active baseline run status is ${run.status}`,
        blockers: [`active baseline run status is ${run.status}`],
      };
    }
    return {
      status: "resolved",
      scopeKey,
      scope,
      baseline: active,
      baselineRun: run,
      blockers: [],
    };
  }
  const runs = await store.listRuns({ limit: 1000 });
  const suggestions = runs
    .filter((run) => {
      if (options.candidateRunId && run.runId === options.candidateRunId) return false;
      if (run.status !== "completed") return false;
      const candidateControl = run.manifest.control;
      return Boolean(candidateControl && controlMatchesScope(candidateControl, scope));
    })
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, options.maxSuggestions ?? 5)
    .map((run) => ({
      runId: run.runId,
      startedAt: run.startedAt,
      label: suggestionLabel(run),
      status: run.status,
      ...(run.summary ? { passAt1: run.summary.passAt1 } : {}),
    }));
  const legacy = options.legacyScopeKeys?.length
    ? await Promise.all(options.legacyScopeKeys.map(async (key) => ({ key, baseline: await store.getActiveBaseline(key) })))
    : [];
  const legacyHits = legacy.filter((entry) => entry.baseline);
  const reason = legacyHits.length > 0
    ? "only a legacy suite/profile baseline exists; approve a baseline for this controlled-input fingerprint"
    : "no approved baseline exists for this controlled-input fingerprint";
  return {
    status: "missing",
    scopeKey,
    scope,
    reason,
    blockers: [reason],
    suggestions,
  };
}

function actorName(actor: string | undefined): string {
  return actor?.trim() || process.env.EVALS_ACTOR?.trim() || "local-owner";
}

export async function approveBaseline(
  store: EvalStore,
  input: ApproveBaselineInput,
  options: { action?: BaselineEvent["action"]; gateVerdict?: GateVerdict; gateRules?: Partial<GateRules> } = {},
): Promise<BaselineApprovalResult> {
  const scope = input.scope;
  const scopeKey = baselineScopeKey(scope);
  const run = await store.getRun(input.runId);
  if (!run) throw new BaselineApprovalError("BASELINE_NOT_FOUND", `run not found: ${input.runId}`);
  const control = run.manifest.control;
  if (!control) {
    throw new BaselineApprovalError(
      "BASELINE_INCOMPATIBLE",
      "run has no controlled manifest; cannot approve it for a controlled baseline scope",
      ["run has no controlled manifest"],
    );
  }
  validateControlManifest(control);
  if (!controlMatchesScope(control, scope)) {
    const blockers = ["run controlled-input fingerprint does not match the baseline scope"];
    throw new BaselineApprovalError("BASELINE_INCOMPATIBLE", blockers[0]!, blockers);
  }
  if (!input.actor?.trim()) throw new BaselineApprovalError("BASELINE_INVALID_SCOPE", "actor is required for baseline changes");
  if (!input.reason?.trim()) throw new BaselineApprovalError("BASELINE_INVALID_SCOPE", "reason is required for baseline changes");
  const [trials, summary] = await Promise.all([store.listTrials(run.runId), store.getSummary(run.runId)]);
  const blockers = baselineRunBlockers(run, trials, summary, {
    requirePassingChecks: input.requirePassingChecks !== false,
    ...(options.gateVerdict ? { gateVerdict: options.gateVerdict } : {}),
  });
  if (blockers.length > 0) {
    throw new BaselineApprovalError("BASELINE_CHECKS_FAILED", `baseline checks failed: ${blockers.join("; ")}`, blockers);
  }
  const active = await store.getActiveBaseline(scopeKey);
  if (input.expectedActiveId !== undefined && (active?.id ?? null) !== input.expectedActiveId) {
    throw new BaselineApprovalError(
      "BASELINE_CONFLICT",
      `baseline scope changed concurrently (expected ${input.expectedActiveId ?? "none"}, found ${active?.id ?? "none"})`,
      ["baseline scope changed concurrently"],
    );
  }
  try {
    const baseline = await store.setBaseline({
      scopeKey,
      suiteId: scope.suiteId,
      runId: run.runId,
      label: input.label?.trim() || `${run.runId.slice(0, 8)} · build ${control.build.buildId}`,
      ...(scope.profileId ?? control.profileId ? { profileId: scope.profileId ?? control.profileId } : {}),
      ...(input.note ? { note: input.note } : {}),
      approvedBy: actorName(input.actor),
      actor: actorName(input.actor),
      workspaceId: scope.workspaceId,
      subjectId: scope.subjectId,
      axis: scope.axis,
      fingerprint: scope.fingerprint,
      ...(control.planId ? { planId: control.planId } : {}),
      reason: input.reason,
      ...(active ? { previousBaselineId: active.id } : {}),
      expectedActiveId: input.expectedActiveId !== undefined ? input.expectedActiveId : (active?.id ?? null),
      eventAction: options.action ?? (active ? "promoted" : "initial_approval"),
    });
    const events = await store.listBaselineEvents(scopeKey);
    const event = events.find((entry) => entry.baselineId === baseline.id);
    if (!event) {
      throw new BaselineApprovalError("BASELINE_NOT_FOUND", "baseline event was not persisted");
    }
    return { baseline, ...(active ? { previous: active } : {}), event };
  } catch (error) {
    if (error instanceof BaselineApprovalError) throw error;
    if ((error as { code?: string })?.code === "BASELINE_CONFLICT") {
      throw new BaselineApprovalError("BASELINE_CONFLICT", (error as Error).message, ["baseline scope changed concurrently"]);
    }
    throw error;
  }
}

export async function promoteBaseline(
  store: EvalStore,
  input: ApproveBaselineInput,
): Promise<BaselineApprovalResult> {
  const active = await store.getActiveBaseline(baselineScopeKey(input.scope));
  const expectedActiveId = input.expectedActiveId !== undefined ? input.expectedActiveId : active?.id;
  return approveBaseline(store, { ...input, ...(expectedActiveId !== undefined ? { expectedActiveId } : {}) }, { action: "promoted" });
}

export async function rollbackBaseline(
  store: EvalStore,
  input: RollbackBaselineInput,
): Promise<BaselineApprovalResult> {
  const scope = input.scope;
  const scopeKey = baselineScopeKey(scope);
  if (!input.actor?.trim()) throw new BaselineApprovalError("BASELINE_INVALID_SCOPE", "actor is required for baseline changes");
  if (!input.reason?.trim()) throw new BaselineApprovalError("BASELINE_INVALID_SCOPE", "reason is required for baseline changes");
  const active = await store.getActiveBaseline(scopeKey);
  if (!active) throw new BaselineApprovalError("BASELINE_NOT_FOUND", "no active baseline exists for this scope");
  if (input.expectedActiveId !== undefined && active.id !== input.expectedActiveId) {
    throw new BaselineApprovalError(
      "BASELINE_CONFLICT",
      `baseline scope changed concurrently (expected ${input.expectedActiveId}, found ${active.id})`,
      ["baseline scope changed concurrently"],
    );
  }
  const history = await store.listBaselines({ scopeKey, limit: 1000 });
  const target = input.toBaselineId
    ? history.find((entry) => entry.id === input.toBaselineId)
    : input.toRunId
      ? history.find((entry) => entry.runId === input.toRunId)
      : history.find((entry) => entry.id !== active.id && entry.isActive === false && entry.createdAt <= active.createdAt);
  if (!target) {
    throw new BaselineApprovalError("BASELINE_NOT_FOUND", "rollback target baseline not found in this scope");
  }
  if (target.id === active.id || (target.runId === active.runId && target.label === active.label)) {
    throw new BaselineApprovalError("BASELINE_CONFLICT", "rollback target is already the active baseline");
  }
  const run = await store.getRun(target.runId);
  if (!run) throw new BaselineApprovalError("BASELINE_NOT_FOUND", `rollback target run not found: ${target.runId}`);
  const control = run.manifest.control;
  if (!control || !controlMatchesScope(validateControlManifest(control), scope)) {
    throw new BaselineApprovalError("BASELINE_INCOMPATIBLE", "rollback target run does not match the baseline scope");
  }
  const baseline = await store.setBaseline({
    scopeKey,
    suiteId: scope.suiteId,
    runId: target.runId,
    ...(scope.profileId ?? target.profileId ? { profileId: scope.profileId ?? target.profileId } : {}),
    label: target.label,
    ...(target.note ? { note: target.note } : {}),
    approvedBy: actorName(input.actor),
    actor: actorName(input.actor),
    workspaceId: scope.workspaceId,
    subjectId: scope.subjectId,
    axis: scope.axis,
    fingerprint: scope.fingerprint,
    ...(target.planId ? { planId: target.planId } : {}),
    reason: input.reason,
    previousBaselineId: active.id,
    expectedActiveId: active.id,
    eventAction: "rolled_back",
  });
  const events = await store.listBaselineEvents(scopeKey);
  const event = events.find((entry) => entry.baselineId === baseline.id);
  if (!event) throw new BaselineApprovalError("BASELINE_NOT_FOUND", "baseline event was not persisted");
  return { baseline, previous: active, event };
}

export async function baselineHistory(
  store: EvalStore,
  scopeKey: string,
): Promise<{ scopeKey: string; active: BaselineRecord | null; baselines: BaselineRecord[]; events: BaselineEvent[] }> {
  const [active, baselines, events] = await Promise.all([
    store.getActiveBaseline(scopeKey),
    store.listBaselines({ scopeKey, limit: 1000 }),
    store.listBaselineEvents(scopeKey),
  ]);
  return { scopeKey, active: active ?? null, baselines, events };
}

export async function resolveBaselineForRun(
  store: EvalStore,
  run: StoredRunRecord,
  options: ResolveBaselineOptions = {},
): Promise<BaselineResolution> {
  if (!run.manifest.control) {
    throw new BaselineApprovalError("BASELINE_INVALID_SCOPE", "run has no controlled manifest; cannot resolve a controlled baseline");
  }
  return resolveBaseline(store, run.manifest.control, { ...options, candidateRunId: run.runId });
}

export async function approveBaselineForRun(
  store: EvalStore,
  input: Omit<ApproveBaselineInput, "scope"> & { runId: string },
): Promise<BaselineApprovalResult> {
  const run = await store.getRun(input.runId);
  if (!run) throw new BaselineApprovalError("BASELINE_NOT_FOUND", `run not found: ${input.runId}`);
  if (!run.manifest.control) {
    throw new BaselineApprovalError("BASELINE_INCOMPATIBLE", "run has no controlled manifest");
  }
  const scope = baselineScopeForControl(run.manifest.control);
  return approveBaseline(store, { ...input, scope });
}

export async function promoteBaselineForRun(
  store: EvalStore,
  input: Omit<ApproveBaselineInput, "scope"> & { runId: string },
): Promise<BaselineApprovalResult> {
  const run = await store.getRun(input.runId);
  if (!run) throw new BaselineApprovalError("BASELINE_NOT_FOUND", `run not found: ${input.runId}`);
  if (!run.manifest.control) {
    throw new BaselineApprovalError("BASELINE_INCOMPATIBLE", "run has no controlled manifest");
  }
  const scope = baselineScopeForControl(run.manifest.control);
  return promoteBaseline(store, { ...input, scope });
}
