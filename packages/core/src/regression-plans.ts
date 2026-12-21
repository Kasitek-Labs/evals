import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  ComparisonAxis,
  GateRules,
  JsonObject,
  JsonValue,
  PlanMatrixJob,
  PlanPreview,
  PlanPreviewBlocker,
  RegressionPlan,
  RegressionPlanPreset,
  RegressionPlanProfileEntry,
  RegressionPlanRecord,
  RegressionPlanTarget,
  StoredAgentProfile,
  SuiteCaseDiff,
  SuiteSpec,
} from "@kasitek/evals-contracts";
import {
  baselineScopeForControl,
  baselineScopeKey,
  buildControlManifest,
  defaultWorkspaceId,
  normalizeBuildInfo,
  suiteCaseDiff,
  suiteCaseHashes,
  suiteCaseIds,
} from "./manifest.js";
import { sha256Json, suiteHash as hashSuite } from "./provenance.js";
import {
  normalizeRegressionPlanEnvironmentRef,
  resolveEvaluationEnvironmentPreview,
} from "./evaluation-environments.js";
import type { EvalStore } from "./store/types.js";

export const DEFAULT_GATE_RULES: GateRules = {
  schemaVersion: "1.0",
  version: "1.0",
  mandatoryCases: [],
  mandatoryTags: [],
  criticalTags: ["critical"],
  minGradableCoverage: 1,
  maxPassRateDropPp: 0,
  maxScoreDrop: 0.05,
  maxLatencyP50IncreasePct: 100,
  maxCostUsdIncreasePct: 100,
  requireControlled: true,
  requireConfirmationForFlaky: true,
  confirmationTrials: 3,
};

export function normalizeGateRules(input: Partial<GateRules> | undefined = {}): GateRules {
  const merged: GateRules = {
    ...DEFAULT_GATE_RULES,
    ...(input ?? {}),
    schemaVersion: "1.0",
    version: input?.version?.trim() || DEFAULT_GATE_RULES.version,
    mandatoryCases: [...new Set((input?.mandatoryCases ?? DEFAULT_GATE_RULES.mandatoryCases).map(String).filter(Boolean))].sort(),
    mandatoryTags: [...new Set((input?.mandatoryTags ?? DEFAULT_GATE_RULES.mandatoryTags).map(String).filter(Boolean))].sort(),
    criticalTags: [...new Set((input?.criticalTags ?? DEFAULT_GATE_RULES.criticalTags).map(String).filter(Boolean))].sort(),
  };
  if (!(merged.minGradableCoverage >= 0 && merged.minGradableCoverage <= 1)) {
    throw new Error("gateRules.minGradableCoverage must be between 0 and 1");
  }
  if (!(merged.maxPassRateDropPp >= 0)) throw new Error("gateRules.maxPassRateDropPp must be >= 0");
  if (!(merged.maxScoreDrop >= 0)) throw new Error("gateRules.maxScoreDrop must be >= 0");
  if (merged.confirmationTrials !== undefined && (!Number.isInteger(merged.confirmationTrials) || merged.confirmationTrials < 1)) {
    throw new Error("gateRules.confirmationTrials must be a positive integer");
  }
  for (const key of [
    "maxLatencyP50Ms",
    "maxLatencyP50IncreasePct",
    "maxCostUsd",
    "maxCostUsdIncreasePct",
    "maxModelCalls",
    "maxModelCallsIncreasePct",
    "maxToolCalls",
    "maxTotalTokens",
    "maxTotalTokensIncreasePct",
  ] as const) {
    const value = merged[key];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new Error(`gateRules.${key} must be a non-negative number`);
    }
  }
  if (
    merged.minTrialsPerCase !== undefined &&
    (!Number.isInteger(merged.minTrialsPerCase) || merged.minTrialsPerCase < 1)
  ) {
    throw new Error("gateRules.minTrialsPerCase must be a positive integer");
  }
  if (merged.requiredTraceFields !== undefined) {
    const allowed = new Set(["trajectory", "events", "model_calls", "tools", "tokens", "cost"]);
    if (!Array.isArray(merged.requiredTraceFields)) {
      throw new Error("gateRules.requiredTraceFields must be an array");
    }
    for (const field of merged.requiredTraceFields) {
      if (!allowed.has(String(field))) {
        throw new Error(`gateRules.requiredTraceFields contains unsupported field ${String(field)}`);
      }
    }
    merged.requiredTraceFields = [...new Set(merged.requiredTraceFields.map(String))] as GateRules["requiredTraceFields"];
  }
  return merged;
}

function normalizeTarget(raw: Partial<RegressionPlanTarget> | undefined): RegressionPlanTarget {
  const target = raw ?? {};
  return {
    ...(target.targetId ? { targetId: String(target.targetId) } : {}),
    ...(target.targetPath ? { targetPath: String(target.targetPath) } : {}),
    ...(target.connectionId ? { connectionId: String(target.connectionId) } : {}),
    ...(target.adapter ? { adapter: String(target.adapter) } : {}),
    ...(target.build ? { build: normalizeBuildInfo(target.build) } : {}),
    ...(target.baselineBuild ? { baselineBuild: normalizeBuildInfo(target.baselineBuild) } : {}),
  };
}

function normalizeProfileEntry(raw: RegressionPlanProfileEntry): RegressionPlanProfileEntry {
  if (!raw || typeof raw !== "object") throw new Error("plan profile entry must be an object");
  const profileId = String(raw.profileId ?? "").trim();
  if (!profileId) throw new Error("plan profile entry requires profileId");
  const suites = [...new Set((Array.isArray(raw.suites) ? raw.suites : []).map(String).filter(Boolean))];
  if (suites.length === 0) throw new Error(`plan profile ${profileId} requires at least one suite`);
  const entry: RegressionPlanProfileEntry = {
    profileId,
    suites,
    ...(raw.profileRevision !== undefined ? { profileRevision: positiveInt(raw.profileRevision, "profileRevision") } : {}),
    ...(raw.baselineProfileRevision !== undefined ? { baselineProfileRevision: positiveInt(raw.baselineProfileRevision, "baselineProfileRevision") } : {}),
    ...(raw.suiteHashes ? { suiteHashes: Object.fromEntries(Object.entries(raw.suiteHashes).map(([key, value]) => [key, String(value)])) } : {}),
    ...(Array.isArray(raw.caseIds) && raw.caseIds.length ? { caseIds: [...new Set(raw.caseIds.map(String).filter(Boolean))] } : {}),
    ...(Array.isArray(raw.tags) && raw.tags.length ? { tags: [...new Set(raw.tags.map(String).filter(Boolean))] } : {}),
  };
  return entry;
}

function positiveInt(value: unknown, label: string): number {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1) throw new Error(`${label} must be a positive integer`);
  return num;
}

export function normalizeRegressionPlan(raw: unknown, options: { id?: string; now?: string } = {}): RegressionPlan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("regression plan must be an object");
  const value = raw as Partial<RegressionPlan>;
  if (value.schemaVersion !== undefined && value.schemaVersion !== "1.0") {
    throw new Error("regression plan schemaVersion must be \"1.0\"");
  }
  const id = String(value.id ?? options.id ?? "").trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/.test(id)) {
    throw new Error("regression plan id must use lowercase letters, digits, dots, dashes, or underscores");
  }
  const name = String(value.name ?? "").trim();
  if (!name) throw new Error("regression plan name is required");
  if (value.comparisonMode !== "platform-release" && value.comparisonMode !== "agent-change") {
    throw new Error("comparisonMode must be platform-release or agent-change");
  }
  const profiles = Array.isArray(value.profiles) ? value.profiles.map(normalizeProfileEntry) : [];
  if (profiles.length === 0) throw new Error("regression plan requires at least one profile");
  const baselineMode = value.baselineSource?.mode ?? "approved";
  if (!["approved", "known-good-run", "none"].includes(baselineMode)) {
    throw new Error("baselineSource.mode must be approved, known-good-run, or none");
  }
  if (baselineMode === "known-good-run" && !value.baselineSource?.knownGoodRunId) {
    throw new Error("baselineSource.knownGoodRunId is required for known-good-run mode");
  }
  const concurrency = Math.max(1, Math.min(32, Math.floor(Number(value.concurrency ?? 2) || 2)));
  const repetitions = Math.max(1, Math.min(50, Math.floor(Number(value.repetitions ?? 1) || 1)));
  const environment = normalizeRegressionPlanEnvironmentRef(value.environment);
  const plan: RegressionPlan = {
    schemaVersion: "1.0",
    id,
    name,
    ...(value.description ? { description: String(value.description) } : {}),
    comparisonMode: value.comparisonMode,
    profiles,
    baselineSource: {
      mode: baselineMode,
      ...(value.baselineSource?.knownGoodRunId ? { knownGoodRunId: String(value.baselineSource.knownGoodRunId) } : {}),
      ...(value.baselineSource?.knownGoodBuildId ? { knownGoodBuildId: String(value.baselineSource.knownGoodBuildId) } : {}),
    },
    target: normalizeTarget(value.target),
    ...(environment ? { environment } : {}),
    gateRules: normalizeGateRules(value.gateRules),
    concurrency,
    repetitions,
    ...(value.seed ? { seed: String(value.seed) } : {}),
    ...(value.maxCostUsd !== undefined ? { maxCostUsd: nonNegativeNumber(value.maxCostUsd, "maxCostUsd") } : {}),
    ...(Array.isArray(value.tags) && value.tags.length ? { tags: [...new Set(value.tags.map(String).filter(Boolean))] } : {}),
    ...(value.schedule ? { schedule: String(value.schedule) } : {}),
    ...(value.preset ? { preset: String(value.preset) } : {}),
    ...(value.metadata && typeof value.metadata === "object" && !Array.isArray(value.metadata) ? { metadata: value.metadata as JsonObject } : {}),
  };
  return plan;
}

function nonNegativeNumber(value: unknown, label: string): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) throw new Error(`${label} must be a non-negative number`);
  return num;
}

export function planContentHash(plan: RegressionPlan): string {
  const normalized = normalizeRegressionPlan(plan);
  return sha256Json(normalized as unknown as JsonValue);
}

export function planAxis(plan: Pick<RegressionPlan, "comparisonMode">): ComparisonAxis {
  return plan.comparisonMode === "platform-release" ? "platform" : "agent";
}

export interface SaveRegressionPlanOptions {
  actor?: string;
  note?: string;
  preset?: string;
  workspaceId?: string;
  now?: string;
  status?: RegressionPlanRecord["status"];
}

export async function saveRegressionPlan(
  store: EvalStore,
  rawPlan: unknown,
  options: SaveRegressionPlanOptions = {},
): Promise<{ record: RegressionPlanRecord; createdRevision: boolean }> {
  const plan = normalizeRegressionPlan(rawPlan);
  const contentHash = planContentHash(plan);
  const latest = await store.getRegressionPlan(plan.id);
  const now = options.now ?? new Date().toISOString();
  if (latest && latest.contentHash === contentHash) {
    return { record: latest, createdRevision: false };
  }
  const record: RegressionPlanRecord = {
    id: plan.id,
    revision: (latest?.revision ?? 0) + 1,
    contentHash,
    status: options.status ?? "published",
    plan,
    workspaceId: options.workspaceId ?? defaultWorkspaceId(),
    createdAt: latest?.createdAt ?? now,
    updatedAt: now,
    ...(options.actor ? { createdBy: options.actor } : {}),
    ...(options.note ? { note: options.note } : {}),
    ...(options.preset ?? plan.preset ? { sourcePreset: options.preset ?? plan.preset } : {}),
  };
  await store.saveRegressionPlan(record);
  return { record, createdRevision: true };
}

export async function duplicateRegressionPlan(
  store: EvalStore,
  sourceId: string,
  newId: string,
  options: { name?: string; actor?: string; now?: string; status?: RegressionPlanRecord["status"] } = {},
): Promise<{ record: RegressionPlanRecord; createdRevision: boolean }> {
  const source = await store.getRegressionPlan(sourceId);
  if (!source) throw new Error(`regression plan not found: ${sourceId}`);
  const existing = await store.getRegressionPlan(newId);
  if (existing) throw new Error(`regression plan already exists: ${newId}`);
  const copy: RegressionPlan = {
    ...source.plan,
    id: newId,
    name: options.name?.trim() || `${source.plan.name} (copy)`,
    metadata: {
      ...(source.plan.metadata ?? {}),
      duplicatedFrom: source.id,
      duplicatedFromRevision: source.revision,
    },
  };
  return saveRegressionPlan(store, copy, options);
}

export async function archiveRegressionPlan(
  store: EvalStore,
  planId: string,
  options: { actor?: string; now?: string } = {},
): Promise<RegressionPlanRecord> {
  const latest = await store.getRegressionPlan(planId);
  if (!latest) throw new Error(`regression plan not found: ${planId}`);
  const now = options.now ?? new Date().toISOString();
  const archived: RegressionPlanRecord = {
    ...latest,
    status: "archived",
    archivedAt: now,
    updatedAt: now,
    ...(options.actor && !latest.createdBy ? { createdBy: options.actor } : {}),
  };
  await store.saveRegressionPlan(archived);
  return archived;
}

export async function listRegressionPlansWithFreshness(
  store: EvalStore,
  options: { includeArchived?: boolean; workspaceId?: string } = {},
): Promise<Array<RegressionPlanRecord & { freshness: { staleProfiles: PlanPreview["staleProfiles"]; staleSuites: PlanPreview["staleSuites"] } }>> {
  const records = await store.listRegressionPlans({
    includeArchived: options.includeArchived ?? false,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    limit: 1000,
  });
  return Promise.all(records.map(async (record) => {
    const freshness = await planFreshness(store, record.plan);
    return { ...record, freshness };
  }));
}

export async function planFreshness(
  store: EvalStore,
  plan: RegressionPlan,
  suites?: Map<string, SuiteSpec>,
): Promise<{ staleProfiles: Array<{ profileId: string; plannedRevision: number; latestRevision: number }>; staleSuites: Array<{ suiteId: string; plannedHash: string; currentHash: string }> }> {
  const staleProfiles: Array<{ profileId: string; plannedRevision: number; latestRevision: number }> = [];
  const staleSuites: Array<{ suiteId: string; plannedHash: string; currentHash: string }> = [];
  for (const entry of plan.profiles) {
    if (entry.profileRevision !== undefined) {
      const latest = await store.getAgentProfile(entry.profileId);
      if (latest && latest.revision > entry.profileRevision) {
        staleProfiles.push({ profileId: entry.profileId, plannedRevision: entry.profileRevision, latestRevision: latest.revision });
      }
    }
    if (entry.suiteHashes && suites) {
      for (const suiteId of entry.suites) {
        const plannedHash = entry.suiteHashes[suiteId];
        const suite = suites.get(suiteId);
        if (plannedHash && suite) {
          const currentHash = hashSuite(suite);
          if (currentHash !== plannedHash) staleSuites.push({ suiteId, plannedHash, currentHash });
        }
      }
    }
  }
  return { staleProfiles, staleSuites };
}

export interface PreviewPlanOptions {
  suites: Map<string, SuiteSpec> | Record<string, SuiteSpec>;
  baselineRuns?: Map<string, import("@kasitek/evals-contracts").StoredRunRecord>;
  targetId?: string;
  connections?: Array<{ id: string }>;
  costPerExecutionUsd?: number;
  workspaceId?: string;
  /** Override the build recorded in the preview (for example CLI build flags). */
  build?: Partial<import("@kasitek/evals-contracts").PlatformBuildInfo>;
  /** Allow baseline candidate runs (for example `plan baseline`) before an approved baseline exists. */
  allowMissingBaseline?: boolean;
  /** Declared host runner capabilities for offline environment resolution. Never triggers provisioning. */
  hostCapabilities?: import("@kasitek/evals-contracts").EvaluationHostCapability[];
  /** Host-only environment bindings for offline environment resolution. Never contains secret values. */
  hostBindings?: import("@kasitek/evals-contracts").EvaluationEnvironmentHostBinding[];
}

function suiteMap(input: PreviewPlanOptions["suites"]): Map<string, SuiteSpec> {
  return input instanceof Map ? input : new Map(Object.entries(input));
}

function caseMatchesTags(task: SuiteSpec["tasks"][number], tags: string[] | undefined): boolean {
  if (!tags?.length) return true;
  const taskTags = Array.isArray((task as { tags?: unknown }).tags) ? ((task as { tags?: unknown }).tags as unknown[]).map(String) : [];
  return tags.some((tag) => taskTags.includes(tag));
}

export async function previewRegressionPlan(
  store: EvalStore,
  planInput: RegressionPlan | RegressionPlanRecord,
  options: PreviewPlanOptions,
): Promise<PlanPreview> {
  const plan = "plan" in planInput && "revision" in planInput ? planInput.plan : planInput as RegressionPlan;
  const record = "revision" in planInput && "plan" in planInput ? planInput as RegressionPlanRecord : undefined;
  const suites = suiteMap(options.suites);
  const axis = planAxis(plan);
  const matrix: PlanMatrixJob[] = [];
  const missingSetup: PlanPreviewBlocker[] = [];
  const warnings: PlanPreviewBlocker[] = [];
  const staleProfiles: PlanPreview["staleProfiles"] = [];
  const staleSuites: PlanPreview["staleSuites"] = [];
  const scopeKeys: string[] = [];
  let resolvedBaselines = 0;
  let anyBaselineExpected = false;
  const suiteDiffs: SuiteCaseDiff[] = [];
  const resolvedEntries: Array<{ entry: RegressionPlanProfileEntry; profile: StoredAgentProfile }> = [];
  const workspaceId = options.workspaceId ?? defaultWorkspaceId();
  const target = plan.target;
  if (!plan.environment && !target.targetId && !target.targetPath && !target.connectionId) {
    missingSetup.push({ code: "target_missing", message: "plan has no target, target path, or connection", remedy: "Select a target or Agents connection in the plan target settings." });
  }
  if (target.connectionId && options.connections && !options.connections.some((connection) => connection.id === target.connectionId)) {
    missingSetup.push({ code: "connection_missing", message: `connection not found: ${target.connectionId}`, remedy: "Connect the Agents test target or pick an existing connection." });
  }
  const build = normalizeBuildInfo(
    options.build
      ? { ...(target.build ?? {}), ...options.build, components: { ...(target.build?.components ?? {}), ...(options.build.components ?? {}) } }
      : target.build,
    target.targetId ?? "unknown",
  );
  const buildPinned = Boolean(options.build?.buildId || target.build?.buildId);
  const baselineBuild = target.baselineBuild?.buildId ? normalizeBuildInfo(target.baselineBuild) : undefined;
  const criticalTags = new Set(plan.gateRules.criticalTags);
  const mandatoryTags = new Set(plan.gateRules.mandatoryTags);
  const mandatoryCases = new Set(plan.gateRules.mandatoryCases);

  for (const entry of plan.profiles) {
    let profile: StoredAgentProfile | undefined;
    if (entry.profileRevision !== undefined) {
      profile = await store.getAgentProfile(entry.profileId, entry.profileRevision);
      if (!profile) {
        missingSetup.push({
          code: "profile_revision_missing",
          message: `profile ${entry.profileId} revision ${entry.profileRevision} not found`,
          profileId: entry.profileId,
          remedy: "Publish the profile revision or update the plan to an existing revision.",
        });
        continue;
      }
    } else {
      profile = await store.getAgentProfile(entry.profileId);
      if (!profile) {
        missingSetup.push({
          code: "profile_missing",
          message: `profile not found: ${entry.profileId}`,
          profileId: entry.profileId,
          remedy: "Create or import the profile, or remove it from the plan.",
        });
        continue;
      }
    }
    const lifecycle = await store.getProfileLifecycle(entry.profileId);
    if (lifecycle?.status === "archived") {
      missingSetup.push({
        code: "profile_archived",
        message: `profile ${entry.profileId} is archived`,
        profileId: entry.profileId,
        remedy: "Restore the profile or replace it in the plan.",
      });
    }
    resolvedEntries.push({ entry, profile });
    const latest = await store.getAgentProfile(entry.profileId);
    if (entry.profileRevision !== undefined && latest && latest.revision > entry.profileRevision) {
      staleProfiles.push({ profileId: entry.profileId, plannedRevision: entry.profileRevision, latestRevision: latest.revision });
      warnings.push({
        code: "profile_stale",
        message: `profile ${entry.profileId} has newer revision ${latest.revision} than planned revision ${entry.profileRevision}`,
        profileId: entry.profileId,
        remedy: "Review the diff and update the plan revision before launch.",
      });
    }
    for (const suiteId of entry.suites) {
      const suite = suites.get(suiteId);
      if (!suite) {
        missingSetup.push({
          code: "suite_missing",
          message: `suite not found: ${suiteId}`,
          profileId: entry.profileId,
          suiteId,
          remedy: "Add the suite to the workspace or update the plan.",
        });
        continue;
      }
      const currentHash = hashSuite(suite);
      const plannedHash = entry.suiteHashes?.[suiteId];
      if (plannedHash && plannedHash !== currentHash) {
        staleSuites.push({ suiteId, plannedHash, currentHash });
        warnings.push({
          code: "suite_stale",
          message: `suite ${suiteId} changed since the plan was saved`,
          profileId: entry.profileId,
          suiteId,
          remedy: "Review the suite diff and update the plan revision before launch.",
        });
      }
      let tasks = suite.tasks.filter((task) => caseMatchesTags(task, entry.tags));
      if (entry.caseIds?.length) {
        const selected = new Set(entry.caseIds);
        for (const caseId of entry.caseIds) {
          if (!suite.tasks.some((task) => task.id === caseId)) {
            missingSetup.push({
              code: "case_missing",
              message: `case ${caseId} not found in suite ${suiteId}`,
              profileId: entry.profileId,
              suiteId,
              caseId,
              remedy: "Update the plan case filter or restore the case to the suite.",
            });
          }
        }
        tasks = tasks.filter((task) => selected.has(task.id));
      }
      if (tasks.length === 0) {
        missingSetup.push({
          code: "no_cases_selected",
          message: `no cases selected for profile ${entry.profileId} in suite ${suiteId}`,
          profileId: entry.profileId,
          suiteId,
          remedy: "Adjust caseIds/tags filters.",
        });
      }
      const control = buildControlManifest({
        workspaceId,
        axis,
        planId: plan.id,
        ...(record ? { planRevision: record.revision, planHash: record.contentHash } : {}),
        profile,
        suite,
        build,
        sampling: { repetitions: plan.repetitions, ...(plan.seed ? { seed: plan.seed } : {}) },
        evaluatorVersion: "0.2.0",
      });
      const scope = baselineScopeForControl(control);
      const scopeKey = baselineScopeKey(scope);
      scopeKeys.push(scopeKey);
      if (plan.baselineSource.mode === "approved") {
        anyBaselineExpected = true;
        const active = await store.getActiveBaseline(scopeKey);
        if (!active) {
          const blocker = {
            code: "baseline_missing",
            message: `no approved baseline for ${entry.profileId} · ${suiteId} controlled-input fingerprint`,
            profileId: entry.profileId,
            suiteId,
            remedy: "Run baseline candidates for a known-good build, approve an initial baseline, or set baselineSource to known-good-run.",
          };
          warnings.push(blocker);
        } else {
          resolvedBaselines += 1;
          const baselineRun = await store.getRun(active.runId);
          if (!baselineRun) {
            missingSetup.push({ code: "baseline_run_missing", message: `approved baseline run ${active.runId} is missing`, profileId: entry.profileId, suiteId });
          } else if (baselineRun.suiteHash) {
            const snapshot = await store.getSuiteSnapshot(baselineRun.suiteHash);
            if (snapshot) suiteDiffs.push(suiteCaseDiff(snapshot.spec, suite));
          }
        }
      } else if (plan.baselineSource.mode === "known-good-run") {
        anyBaselineExpected = true;
        const run = await store.getRun(plan.baselineSource.knownGoodRunId!);
        if (!run) {
          missingSetup.push({
            code: "baseline_run_missing",
            message: `known-good baseline run not found: ${plan.baselineSource.knownGoodRunId}`,
            remedy: "Select an existing completed run or approve a baseline first.",
          });
        } else {
          const runControl = run.manifest.control;
          if (!runControl) {
            missingSetup.push({ code: "baseline_incompatible", message: `known-good run ${run.runId} has no controlled manifest`, profileId: entry.profileId, suiteId });
          } else {
            const comparable = buildControlManifest({
              workspaceId: runControl.workspaceId,
              subjectId: runControl.subjectId,
              axis: runControl.axis,
              profile: { ...profile, revision: runControl.profileRevision, contentHash: runControl.profileContentHash },
              suite,
              build: runControl.build,
              sampling: runControl.sampling,
              executionPolicy: runControl.executionPolicy,
              evaluatorVersion: runControl.evaluatorVersion,
            });
            const sameControlled = axis === "platform"
              ? comparable.controlledFingerprint === control.controlledFingerprint
              : runControl.controlledFingerprint === control.controlledFingerprint;
            if (!sameControlled) {
              missingSetup.push({
                code: "baseline_incompatible",
                message: `known-good run ${run.runId} does not match the controlled inputs for ${entry.profileId} · ${suiteId}`,
                profileId: entry.profileId,
                suiteId,
                remedy: "Choose a compatible run or run the known-good build first.",
              });
            } else {
              resolvedBaselines += 1;
              if (run.suiteHash) {
                const snapshot = await store.getSuiteSnapshot(run.suiteHash);
                if (snapshot) suiteDiffs.push(suiteCaseDiff(snapshot.spec, suite));
              }
            }
          }
        }
      }
      for (const task of tasks) {
        const taskTags = Array.isArray((task as { tags?: unknown }).tags) ? ((task as { tags?: unknown }).tags as unknown[]).map(String) : [];
        const critical = taskTags.some((tag) => criticalTags.has(tag));
        const mandatory = mandatoryCases.has(task.id) || taskTags.some((tag) => mandatoryTags.has(tag));
        for (let repetition = 1; repetition <= plan.repetitions; repetition += 1) {
          matrix.push({
            jobId: `${entry.profileId}@${profile.revision}:${suiteId}:${task.id}:r${repetition}`,
            profileId: entry.profileId,
            profileRevision: profile.revision,
            profileContentHash: profile.contentHash,
            suiteId,
            suiteHash: currentHash,
            caseId: task.id,
            repetition,
            ...(plan.seed ? { seed: `${plan.seed}:${repetition}` } : {}),
            tags: taskTags,
            critical,
            mandatory,
          });
        }
      }
    }
  }
  const counts = {
    profiles: new Set(matrix.map((job) => job.profileId)).size,
    suites: new Set(matrix.map((job) => `${job.profileId}:${job.suiteId}`)).size,
    cases: new Set(matrix.map((job) => `${job.profileId}:${job.suiteId}:${job.caseId}`)).size,
    executions: matrix.length,
  };
  const changedCases = suiteDiffs.length > 0
    ? suiteDiffs.reduce<NonNullable<PlanPreview["changedCases"]>>((acc, diff) => {
        for (const key of ["common", "changed", "added", "removed"] as const) {
          acc[key] = [...new Set([...acc[key], ...diff[key]])].sort();
        }
        return acc;
      }, { common: [], changed: [], added: [], removed: [] })
    : undefined;
  let environmentPreview: PlanPreview["environment"];
  if (plan.environment) {
    const resolved = await resolveEvaluationEnvironmentPreview({
      store,
      plan,
      workspaceId,
      build,
      buildPinned,
      ...(baselineBuild ? { baselineBuild } : {}),
      entries: resolvedEntries,
      expectedTrials: matrix.length,
      ...(options.hostCapabilities ? { hostCapabilities: options.hostCapabilities } : {}),
      ...(options.hostBindings ? { hostBindings: options.hostBindings } : {}),
      ...(options.costPerExecutionUsd !== undefined ? { costPerExecutionUsd: options.costPerExecutionUsd } : {}),
    });
    environmentPreview = resolved.preview;
    missingSetup.push(...resolved.blockers);
    warnings.push(...resolved.warnings);
  }
  const estimatedCostUsd = plan.environment
    ? (environmentPreview?.estimatedCostUsd ?? matrix.length * (options.costPerExecutionUsd ?? 0))
    : matrix.length * (options.costPerExecutionUsd ?? 0);
  if (plan.maxCostUsd !== undefined && estimatedCostUsd > plan.maxCostUsd && !plan.environment) {
    warnings.push({
      code: "cost_limit_exceeded",
      message: `estimated cost $${estimatedCostUsd.toFixed(4)} exceeds plan limit $${plan.maxCostUsd.toFixed(4)}`,
      remedy: "Raise maxCostUsd or reduce cases/repetitions.",
    });
  }
  return {
    ok: missingSetup.length === 0,
    planId: plan.id,
    ...(record ? { planRevision: record.revision } : {}),
    comparisonMode: plan.comparisonMode,
    axis,
    matrix,
    counts,
    estimatedCostUsd,
    missingSetup,
    warnings,
    gateRules: plan.gateRules,
    staleProfiles,
    staleSuites,
    baseline: {
      mode: plan.baselineSource.mode,
      ...(anyBaselineExpected ? { resolved: resolvedBaselines > 0 } : {}),
      scopeKeys: [...new Set(scopeKeys)],
    },
    ...(changedCases ? { changedCases } : {}),
    ...(environmentPreview ? { environment: environmentPreview } : {}),
  };
}

export function regressionPlanPresets(): RegressionPlanPreset[] {
  const baseGate = normalizeGateRules();
  return [
    {
      id: "quick-smoke",
      name: "Quick smoke",
      description: "Fast dispatch and memory smoke check for every PR.",
      comparisonMode: "platform-release",
      schedule: "on every pull request",
      plan: {
        profiles: [
          { profileId: "ref-dispatch", suites: ["ref-dispatch"] },
          { profileId: "ref-memory", suites: ["ref-memory"] },
        ],
        baselineSource: { mode: "approved" },
        target: { targetId: "fixture" },
        gateRules: { ...baseGate, mandatoryTags: ["smoke"], requireConfirmationForFlaky: true },
        concurrency: 2,
        repetitions: 1,
        preset: "quick-smoke",
        tags: ["smoke", "pr"],
      },
    },
    {
      id: "full-release",
      name: "Full release",
      description: "All synthetic reference profiles and suites before an Agents platform release.",
      comparisonMode: "platform-release",
      plan: {
        profiles: [
          { profileId: "ref-assistant", suites: ["ref-assistant"] },
          { profileId: "ref-memory", suites: ["ref-memory"] },
          { profileId: "ref-research", suites: ["ref-research"] },
          { profileId: "ref-knowledge", suites: ["ref-knowledge"] },
          { profileId: "ref-tools", suites: ["ref-tools"] },
          { profileId: "ref-support", suites: ["ref-support"] },
          { profileId: "ref-dispatch", suites: ["ref-dispatch"] },
          { profileId: "ref-workflow", suites: ["ref-workflow"] },
          { profileId: "ref-long-context", suites: ["ref-long-context"] },
          { profileId: "ref-restricted-tools", suites: ["ref-restricted-tools"] },
        ],
        baselineSource: { mode: "approved" },
        target: { targetId: "fixture" },
        gateRules: { ...baseGate, mandatoryTags: ["critical"], requireConfirmationForFlaky: true, confirmationTrials: 3 },
        concurrency: 4,
        repetitions: 1,
        preset: "full-release",
        tags: ["release", "full"],
      },
    },
    {
      id: "memory-runtime-tools",
      name: "Memory, runtime and tools",
      description: "Focused regression plan for memory, workflow recovery, tools and restricted-tool denial.",
      comparisonMode: "platform-release",
      plan: {
        profiles: [
          { profileId: "ref-memory", suites: ["ref-memory"] },
          { profileId: "ref-workflow", suites: ["ref-workflow"] },
          { profileId: "ref-tools", suites: ["ref-tools"] },
          { profileId: "ref-restricted-tools", suites: ["ref-restricted-tools"] },
        ],
        baselineSource: { mode: "approved" },
        target: { targetId: "fixture" },
        gateRules: { ...baseGate, mandatoryTags: ["critical"] },
        concurrency: 3,
        repetitions: 1,
        preset: "memory-runtime-tools",
        tags: ["memory", "runtime", "tools"],
      },
    },
    {
      id: "model-change",
      name: "Model change",
      description: "Compare one logical agent across profile revisions while holding the platform build fixed.",
      comparisonMode: "agent-change",
      plan: {
        profiles: [
          { profileId: "ref-assistant", suites: ["ref-assistant"] },
        ],
        baselineSource: { mode: "approved" },
        target: { targetId: "fixture" },
        gateRules: { ...baseGate, requireControlled: true, mandatoryTags: ["critical"] },
        concurrency: 2,
        repetitions: 1,
        preset: "model-change",
        tags: ["agent-change", "model"],
      },
    },
    {
      id: "nightly",
      name: "Nightly full regression",
      description: "Nightly full release regression with a saved schedule example.",
      comparisonMode: "platform-release",
      schedule: "0 2 * * *",
      plan: {
        profiles: [
          { profileId: "ref-assistant", suites: ["ref-assistant"] },
          { profileId: "ref-memory", suites: ["ref-memory"] },
          { profileId: "ref-research", suites: ["ref-research"] },
          { profileId: "ref-knowledge", suites: ["ref-knowledge"] },
          { profileId: "ref-tools", suites: ["ref-tools"] },
          { profileId: "ref-support", suites: ["ref-support"] },
          { profileId: "ref-dispatch", suites: ["ref-dispatch"] },
          { profileId: "ref-workflow", suites: ["ref-workflow"] },
          { profileId: "ref-long-context", suites: ["ref-long-context"] },
          { profileId: "ref-restricted-tools", suites: ["ref-restricted-tools"] },
        ],
        baselineSource: { mode: "approved" },
        target: { targetId: "fixture" },
        gateRules: { ...baseGate, mandatoryTags: ["critical"], confirmationTrials: 3 },
        concurrency: 4,
        repetitions: 1,
        schedule: "0 2 * * *",
        preset: "nightly",
        tags: ["nightly", "full"],
      },
    },
  ];
}

export async function createPlanFromPreset(
  store: EvalStore,
  presetId: string,
  overrides: {
    id?: string;
    name?: string;
    description?: string;
    profiles?: RegressionPlanProfileEntry[];
    target?: RegressionPlanTarget;
    baselineSource?: RegressionPlan["baselineSource"];
    gateRules?: Partial<GateRules>;
    schedule?: string;
    workspaceId?: string;
    actor?: string;
    now?: string;
  } = {},
): Promise<RegressionPlanRecord> {
  const preset = regressionPlanPresets().find((item) => item.id === presetId);
  if (!preset) throw new Error(`unknown regression plan preset: ${presetId}`);
  const id = overrides.id?.trim() || `plan-${presetId}-${randomUUID().slice(0, 6)}`;
  const raw: RegressionPlan = normalizeRegressionPlan({
    ...preset.plan,
    schemaVersion: "1.0",
    id,
    name: overrides.name?.trim() || preset.name,
    description: overrides.description ?? preset.description,
    comparisonMode: preset.comparisonMode,
    ...(overrides.profiles ? { profiles: overrides.profiles } : {}),
    ...(overrides.target ? { target: overrides.target } : {}),
    ...(overrides.baselineSource ? { baselineSource: overrides.baselineSource } : {}),
    ...(overrides.gateRules ? { gateRules: { ...preset.plan.gateRules, ...overrides.gateRules } } : {}),
    ...(overrides.schedule !== undefined ? { schedule: overrides.schedule } : preset.schedule ? { schedule: preset.schedule } : {}),
    preset: preset.id,
  });
  const saved = await saveRegressionPlan(store, raw, {
    preset: preset.id,
    ...(overrides.workspaceId ? { workspaceId: overrides.workspaceId } : {}),
    ...(overrides.actor ? { actor: overrides.actor } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  return saved.record;
}

export interface PlanExport {
  schemaVersion: "1.0";
  exportedAt: string;
  plan: RegressionPlan;
  sourcePreset?: string;
  note?: string;
}

export async function exportRegressionPlan(
  store: EvalStore,
  planId: string,
  revision: number | undefined,
  targetPath: string,
  options: { now?: string } = {},
): Promise<{ path: string; export: PlanExport }> {
  const record = await store.getRegressionPlan(planId, revision);
  if (!record) throw new Error(`regression plan not found: ${planId}${revision !== undefined ? ` revision ${revision}` : ""}`);
  const exported: PlanExport = {
    schemaVersion: "1.0",
    exportedAt: options.now ?? new Date().toISOString(),
    plan: record.plan,
    ...(record.sourcePreset ? { sourcePreset: record.sourcePreset } : {}),
    ...(record.note ? { note: record.note } : {}),
  };
  const path = resolve(targetPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(exported, null, 2)}\n`, "utf8");
  return { path, export: exported };
}

export async function importRegressionPlan(
  store: EvalStore,
  input: string | unknown,
  options: { actor?: string; now?: string; workspaceId?: string; status?: RegressionPlanRecord["status"] } = {},
): Promise<{ record: RegressionPlanRecord; createdRevision: boolean }> {
  const raw = typeof input === "string"
    ? JSON.parse(await readFile(resolve(input), "utf8"))
    : input;
  const value: { plan: unknown; sourcePreset?: string; note?: string } = raw && typeof raw === "object" && !Array.isArray(raw) && "plan" in raw
    ? (raw as { plan: unknown; sourcePreset?: string; note?: string })
    : { plan: raw };
  return saveRegressionPlan(store, value.plan, {
    ...(value.sourcePreset ? { preset: value.sourcePreset } : {}),
    ...(value.note ? { note: value.note } : {}),
    ...(options.actor ? { actor: options.actor } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.status ? { status: options.status } : {}),
  });
}

export function planMatrixCaseHashes(jobs: readonly PlanMatrixJob[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const job of jobs) out[job.caseId] = out[job.caseId] ?? job.suiteHash;
  return out;
}

export { suiteCaseHashes, suiteCaseIds };
