import type {
  BaselineRecord,
  BaselineScope,
  ComparisonAxis,
  ControlledComparison,
  ControlledInputs,
  ExperimentalVariable,
  JsonObject,
  JsonValue,
  PlatformBuildInfo,
  ProfileRevisionDiff,
  RunControlManifest,
  RunManifest,
  RunRuntimeMetadata,
  StoredAgentProfile,
  StoredRunRecord,
  SuiteCaseDiff,
  SuiteSpec,
  TargetConfig,
  TaskSpec,
} from "@kasitek/evals-contracts";
import { sha256Json, suiteHash as hashSuite } from "./provenance.js";

export const DEFAULT_WORKSPACE_ID = "local";
export const DEFAULT_PLATFORM_SUBJECT_ID = "agents-platform";

export function defaultSubjectId(axis: ComparisonAxis, profileId: string): string {
  return axis === "agent" ? profileId : DEFAULT_PLATFORM_SUBJECT_ID;
}

export function defaultWorkspaceId(): string {
  return process.env.EVALS_WORKSPACE_ID?.trim() || DEFAULT_WORKSPACE_ID;
}

export function caseHash(task: TaskSpec): string {
  return sha256Json(task as unknown as JsonValue);
}

export function suiteCaseHashes(suite: SuiteSpec): Record<string, string> {
  const out: Record<string, string> = {};
  for (const task of [...suite.tasks].sort((a, b) => a.id.localeCompare(b.id))) {
    out[task.id] = caseHash(task);
  }
  return out;
}

export function suiteCaseIds(suite: SuiteSpec): string[] {
  return [...new Set(suite.tasks.map((task) => task.id))].sort();
}

export function suiteCaseDiff(baseline: SuiteSpec, candidate: SuiteSpec): SuiteCaseDiff {
  const before = suiteCaseHashes(baseline);
  const after = suiteCaseHashes(candidate);
  const common: string[] = [];
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const details: SuiteCaseDiff["details"] = [];
  for (const caseId of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const baselineHash = before[caseId];
    const candidateHash = after[caseId];
    if (baselineHash && candidateHash) {
      if (baselineHash === candidateHash) {
        common.push(caseId);
        details.push({ caseId, status: "common", baselineHash, candidateHash });
      } else {
        changed.push(caseId);
        details.push({ caseId, status: "changed", baselineHash, candidateHash });
      }
    } else if (candidateHash) {
      added.push(caseId);
      details.push({ caseId, status: "added", candidateHash });
    } else if (baselineHash) {
      removed.push(caseId);
      details.push({ caseId, status: "removed", baselineHash });
    }
  }
  return { common, changed, added, removed, details };
}

export function normalizeBuildInfo(input: Partial<PlatformBuildInfo> | undefined, fallbackId = "unknown"): PlatformBuildInfo {
  const raw = input ?? {};
  const components: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.components ?? {})) {
    if (value !== undefined && value !== null && String(value).trim()) components[key] = String(value);
  }
  const optional = (value: unknown): string | undefined =>
    value !== undefined && value !== null && String(value).trim() ? String(value) : undefined;
  const buildId = optional(raw.buildId) ?? optional(raw.imageDigest) ?? optional(raw.commit) ?? fallbackId;
  return {
    buildId,
    ...(optional(raw.platformId) ? { platformId: optional(raw.platformId)! } : {}),
    ...(optional(raw.agentsVersion) ? { agentsVersion: optional(raw.agentsVersion)! } : {}),
    ...(optional(raw.runtimeVersion) ? { runtimeVersion: optional(raw.runtimeVersion)! } : {}),
    ...(optional(raw.executionVersion) ? { executionVersion: optional(raw.executionVersion)! } : {}),
    ...(optional(raw.memoryVersion) ? { memoryVersion: optional(raw.memoryVersion)! } : {}),
    ...(optional(raw.serverVersion) ? { serverVersion: optional(raw.serverVersion)! } : {}),
    ...(optional(raw.imageDigest) ? { imageDigest: optional(raw.imageDigest)! } : {}),
    ...(optional(raw.commit) ? { commit: optional(raw.commit)! } : {}),
    components,
  };
}

export function buildFingerprint(build: PlatformBuildInfo): string {
  const normalized = normalizeBuildInfo(build);
  return sha256Json({
    buildId: normalized.buildId,
    ...(normalized.platformId ? { platformId: normalized.platformId } : {}),
    ...(normalized.agentsVersion ? { agentsVersion: normalized.agentsVersion } : {}),
    ...(normalized.runtimeVersion ? { runtimeVersion: normalized.runtimeVersion } : {}),
    ...(normalized.executionVersion ? { executionVersion: normalized.executionVersion } : {}),
    ...(normalized.memoryVersion ? { memoryVersion: normalized.memoryVersion } : {}),
    ...(normalized.serverVersion ? { serverVersion: normalized.serverVersion } : {}),
    ...(normalized.imageDigest ? { imageDigest: normalized.imageDigest } : {}),
    ...(normalized.commit ? { commit: normalized.commit } : {}),
    components: normalized.components,
  } as unknown as JsonValue);
}

export function changedBuildComponents(baseline: PlatformBuildInfo, candidate: PlatformBuildInfo): string[] {
  const keys = new Set<string>([
    ...Object.keys(baseline.components ?? {}),
    ...Object.keys(candidate.components ?? {}),
    "agentsVersion",
    "runtimeVersion",
    "executionVersion",
    "memoryVersion",
    "serverVersion",
    "imageDigest",
    "commit",
    "platformId",
  ]);
  const changed: string[] = [];
  for (const key of keys) {
    const before = key in (baseline.components ?? {}) ? baseline.components[key] : (baseline as unknown as Record<string, unknown>)[key];
    const after = key in (candidate.components ?? {}) ? candidate.components[key] : (candidate as unknown as Record<string, unknown>)[key];
    if (before === undefined && after === undefined) continue;
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) changed.push(key);
  }
  if (baseline.buildId !== candidate.buildId && changed.length === 0) changed.push("buildId");
  return changed.sort();
}

export function buildInfoFromRun(record: StoredRunRecord): PlatformBuildInfo {
  if (record.manifest.control?.build) return record.manifest.control.build;
  return buildInfoFromRuntime(record.manifest.runtime, record.manifest.target, record.manifest);
}

export function buildInfoFromRuntime(
  runtime: RunRuntimeMetadata | undefined,
  target: TargetConfig | undefined,
  manifest?: Partial<RunManifest>,
): PlatformBuildInfo {
  const options = (target?.options ?? {}) as Record<string, unknown>;
  const explicit = options.build ?? options.platformBuild;
  if (explicit && typeof explicit === "object" && !Array.isArray(explicit)) {
    return normalizeBuildInfo(explicit as Partial<PlatformBuildInfo>, target?.id ?? "unknown");
  }
  const components: Record<string, string> = {};
  if (runtime?.serverVersion) components.agents = String(runtime.serverVersion);
  if (runtime?.imageDigest) components.image = String(runtime.imageDigest);
  if (runtime?.executionMode) components.execution = String(runtime.executionMode);
  if (runtime?.stackProfile) components.stackProfile = String(runtime.stackProfile);
  if (runtime?.agent?.version !== undefined) components.agentVersion = String(runtime.agent.version);
  if (runtime?.agent?.profileHash) components.agentProfileHash = String(runtime.agent.profileHash);
  if (manifest?.gitSha) components.gitSha = manifest.gitSha;
  for (const key of ["agentsVersion", "runtimeVersion", "executionVersion", "memoryVersion", "serverVersion", "imageDigest", "commit", "buildId", "platformId"]) {
    const value = options[key];
    if (typeof value === "string" && value.trim()) components[key] = value;
  }
  const explicitBuildId = typeof options.buildId === "string" && options.buildId.trim()
    ? options.buildId.trim()
    : typeof options.serverVersion === "string" && options.serverVersion.trim()
      ? options.serverVersion.trim()
      : runtime?.imageDigest ?? runtime?.serverVersion ?? manifest?.gitSha ?? target?.id ?? "unknown";
  return normalizeBuildInfo({
    buildId: explicitBuildId,
    ...(runtime?.serverVersion ? { serverVersion: runtime.serverVersion } : {}),
    ...(runtime?.imageDigest ? { imageDigest: runtime.imageDigest } : {}),
    ...(typeof options.agentsVersion === "string" ? { agentsVersion: options.agentsVersion } : {}),
    ...(typeof options.runtimeVersion === "string" ? { runtimeVersion: options.runtimeVersion } : {}),
    ...(typeof options.executionVersion === "string" ? { executionVersion: options.executionVersion } : {}),
    ...(typeof options.memoryVersion === "string" ? { memoryVersion: options.memoryVersion } : {}),
    ...(typeof options.commit === "string" ? { commit: options.commit } : {}),
    ...(typeof options.platformId === "string" ? { platformId: options.platformId } : {}),
    components,
  }, target?.id ?? "unknown");
}

/**
 * Fingerprint of the controlled inputs. The fingerprint deliberately excludes
 * the intended comparison variable: platform build for platform-release
 * comparisons, and profile revision/content for agent-change comparisons.
 */
export function controlledInputsFingerprint(inputs: ControlledInputs): string {
  const base: Record<string, unknown> = {
    profileId: inputs.profileId,
    suiteId: inputs.suiteId,
    suiteHash: inputs.suiteHash,
    caseIds: [...inputs.caseIds].sort(),
    caseHashes: inputs.caseHashes,
    sampling: inputs.sampling,
    executionPolicy: inputs.executionPolicy,
  };
  if (inputs.graderDigest) base.graderDigest = inputs.graderDigest;
  if (inputs.fixturesHash) base.fixturesHash = inputs.fixturesHash;
  if (inputs.evaluatorVersion) base.evaluatorVersion = inputs.evaluatorVersion;
  if (inputs.datasetDigest) base.datasetDigest = inputs.datasetDigest;
  if (inputs.axis === "platform") {
    base.profileRevision = inputs.profileRevision;
    base.profileContentHash = inputs.profileContentHash;
    base.promptHash = inputs.promptHash ?? null;
    base.toolsHash = inputs.toolsHash ?? null;
    base.modelBinding = inputs.modelBinding;
  }
  if (inputs.axis === "agent") {
    base.platformBuildFingerprint = inputs.platformBuildFingerprint ?? null;
  }
  return sha256Json(base as unknown as JsonValue);
}

export interface BuildControlManifestInput {
  workspaceId?: string;
  subjectId?: string;
  axis: ComparisonAxis;
  planId?: string;
  planRevision?: number;
  planHash?: string;
  profile: StoredAgentProfile;
  suite: SuiteSpec;
  suiteRevision?: number;
  build?: Partial<PlatformBuildInfo>;
  runtime?: RunRuntimeMetadata;
  target?: TargetConfig;
  sampling?: { repetitions?: number; seed?: string };
  executionPolicy?: ControlledInputs["executionPolicy"];
  evaluatorVersion?: string;
  fixturesHash?: string;
  datasetDigest?: string;
  graderDigest?: string;
  promptHash?: string;
  toolsHash?: string;
  variable?: ExperimentalVariable;
  declaredChanges?: ProfileRevisionDiff["changes"];
  baselineRunId?: string;
  baselineScopeKey?: string;
  jobId?: string;
  attempt?: number;
  artifactRefs?: string[];
  now?: string;
}

export function buildControlManifest(input: BuildControlManifestInput): RunControlManifest {
  const workspaceId = input.workspaceId?.trim() || defaultWorkspaceId();
  const subjectId = input.subjectId?.trim() || defaultSubjectId(input.axis, input.profile.id);
  const hashes = suiteCaseHashes(input.suite);
  const caseIds = Object.keys(hashes).sort();
  const build = input.build
    ? normalizeBuildInfo(input.build, input.profile.id)
    : buildInfoFromRuntime(input.runtime, input.target);
  const model = input.profile.agent.model;
  const modelBinding: ControlledInputs["modelBinding"] = {
    model: model.model,
    ...(model.provider ? { provider: model.provider } : {}),
  };
  const sampling = {
    repetitions: Math.max(1, Math.floor(input.sampling?.repetitions ?? 1)),
    ...(input.sampling?.seed ? { seed: input.sampling.seed } : {}),
  };
  const executionPolicy = input.executionPolicy ?? {};
  const controlledInputs: ControlledInputs = {
    workspaceId,
    subjectId,
    axis: input.axis,
    profileId: input.profile.id,
    profileRevision: input.profile.revision,
    profileContentHash: input.profile.contentHash,
    suiteId: input.suite.id,
    suiteHash: hashSuite(input.suite),
    caseIds,
    caseHashes: hashes,
    ...(input.graderDigest ? { graderDigest: input.graderDigest } : {}),
    ...(input.fixturesHash ? { fixturesHash: input.fixturesHash } : {}),
    ...(input.promptHash ? { promptHash: input.promptHash } : {}),
    ...(input.toolsHash ? { toolsHash: input.toolsHash } : {}),
    modelBinding,
    sampling,
    executionPolicy,
    ...(input.evaluatorVersion ? { evaluatorVersion: input.evaluatorVersion } : {}),
    ...(input.datasetDigest ? { datasetDigest: input.datasetDigest } : {}),
    ...(input.axis === "agent" ? { platformBuildFingerprint: buildFingerprint(build) } : {}),
  };
  const controlledFingerprint = controlledInputsFingerprint(controlledInputs);
  const now = input.now ?? new Date().toISOString();
  return {
    schemaVersion: "1.0",
    workspaceId,
    subjectId,
    axis: input.axis,
    ...(input.planId ? { planId: input.planId } : {}),
    ...(input.planRevision !== undefined ? { planRevision: input.planRevision } : {}),
    ...(input.planHash ? { planHash: input.planHash } : {}),
    profileId: input.profile.id,
    profileRevision: input.profile.revision,
    profileContentHash: input.profile.contentHash,
    suiteId: input.suite.id,
    ...(input.suiteRevision !== undefined ? { suiteRevision: input.suiteRevision } : {}),
    suiteHash: hashSuite(input.suite),
    caseIds,
    caseHashes: hashes,
    ...(input.graderDigest ? { graderDigest: input.graderDigest } : {}),
    ...(input.fixturesHash ? { fixturesHash: input.fixturesHash } : {}),
    ...(input.evaluatorVersion ? { evaluatorVersion: input.evaluatorVersion } : {}),
    ...(input.datasetDigest ? { datasetDigest: input.datasetDigest } : {}),
    modelBinding,
    sampling,
    executionPolicy,
    build,
    controlledInputs,
    controlledFingerprint,
    variable: input.variable ?? (input.axis === "platform" ? "platform" : "agent"),
    ...(input.declaredChanges?.length ? { declaredChanges: input.declaredChanges } : {}),
    ...(input.baselineRunId ? { baselineRunId: input.baselineRunId } : {}),
    ...(input.baselineScopeKey ? { baselineScopeKey: input.baselineScopeKey } : {}),
    ...(input.jobId ? { jobId: input.jobId } : {}),
    ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
    ...(input.artifactRefs?.length ? { artifactRefs: input.artifactRefs } : {}),
    createdAt: now,
  };
}

export function validateControlManifest(control: unknown): RunControlManifest {
  if (!control || typeof control !== "object" || Array.isArray(control)) {
    throw new Error("run control manifest must be an object");
  }
  const value = control as Partial<RunControlManifest>;
  if (value.schemaVersion !== "1.0") throw new Error("run control manifest schemaVersion must be \"1.0\"");
  if (!value.workspaceId) throw new Error("run control manifest requires workspaceId");
  if (!value.subjectId) throw new Error("run control manifest requires subjectId");
  if (value.axis !== "platform" && value.axis !== "agent") throw new Error("run control manifest axis must be platform or agent");
  if (!value.profileId) throw new Error("run control manifest requires profileId");
  if (typeof value.profileRevision !== "number" || !Number.isInteger(value.profileRevision) || value.profileRevision < 1) {
    throw new Error("run control manifest requires a positive integer profileRevision");
  }
  if (!value.profileContentHash) throw new Error("run control manifest requires profileContentHash");
  if (!value.suiteId) throw new Error("run control manifest requires suiteId");
  if (!value.suiteHash) throw new Error("run control manifest requires suiteHash");
  if (!Array.isArray(value.caseIds) || !value.caseHashes || typeof value.caseHashes !== "object") {
    throw new Error("run control manifest requires caseIds and caseHashes");
  }
  if (!value.controlledInputs) throw new Error("run control manifest requires controlledInputs");
  if (!value.build?.buildId) throw new Error("run control manifest requires build.buildId");
  if (!value.controlledFingerprint) throw new Error("run control manifest requires controlledFingerprint");
  const expected = controlledInputsFingerprint(value.controlledInputs);
  if (expected !== value.controlledFingerprint) {
    throw new Error("run control manifest fingerprint does not match its controlled inputs");
  }
  const inputs = value.controlledInputs;
  if (
    inputs.profileId !== value.profileId
    || inputs.profileRevision !== value.profileRevision
    || inputs.profileContentHash !== value.profileContentHash
    || inputs.suiteId !== value.suiteId
    || inputs.suiteHash !== value.suiteHash
    || inputs.axis !== value.axis
    || inputs.workspaceId !== value.workspaceId
    || inputs.subjectId !== value.subjectId
  ) {
    throw new Error("run control manifest fields do not match its controlled inputs");
  }
  if (JSON.stringify(inputs.caseIds) !== JSON.stringify(value.caseIds) || JSON.stringify(inputs.caseHashes) !== JSON.stringify(value.caseHashes)) {
    throw new Error("run control manifest cases do not match its controlled inputs");
  }
  if (JSON.stringify(inputs.sampling) !== JSON.stringify(value.sampling)) {
    throw new Error("run control manifest sampling does not match its controlled inputs");
  }
  return value as RunControlManifest;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Controlled comparison for runs carrying a persisted control manifest.
 * Returns undefined when neither run has a control manifest (legacy path).
 */
export function compareControlManifests(
  baseline: StoredRunRecord,
  candidate: StoredRunRecord,
): ControlledComparison | undefined {
  const before = baseline.manifest.control;
  const after = candidate.manifest.control;
  if (!before && !after) return undefined;
  const blockers: string[] = [];
  if (!before || !after) {
    return {
      controlled: false,
      blockers: ["controlled manifest missing from one of the runs; re-run with a saved plan or declare the variable"],
    };
  }
  const axis = after.axis;
  const variable: ExperimentalVariable = axis === "platform" ? "platform" : "agent";
  if (before.axis !== after.axis) blockers.push(`comparison axis changed: ${before.axis} -> ${after.axis}`);
  if (before.workspaceId !== after.workspaceId) blockers.push(`workspace changed: ${before.workspaceId} -> ${after.workspaceId}`);
  if (before.subjectId !== after.subjectId) blockers.push(`subject changed: ${before.subjectId} -> ${after.subjectId}`);
  if (before.profileId !== after.profileId) blockers.push(`unrelated profile: ${before.profileId} -> ${after.profileId}`);
  if (before.suiteId !== after.suiteId) blockers.push(`suite changed: ${before.suiteId} -> ${after.suiteId}`);
  if (before.suiteHash !== after.suiteHash) blockers.push("dataset/suite drift (suiteHash) prevents a controlled comparison");
  if (!sameValue(before.caseHashes, after.caseHashes)) blockers.push("case content drift prevents a controlled comparison");
  if (!sameValue(before.modelBinding, after.modelBinding) && axis !== "agent") {
    blockers.push("model binding drift prevents a controlled comparison");
  }
  if (!sameValue(before.sampling, after.sampling)) blockers.push("sampling/repetition drift prevents a controlled comparison");
  if (!sameValue(before.executionPolicy, after.executionPolicy)) blockers.push("execution policy drift prevents a controlled comparison");
  if (!sameValue(before.evaluatorVersion, after.evaluatorVersion)) blockers.push("judge/evaluator drift prevents a controlled comparison");
  if (!sameValue(before.graderDigest, after.graderDigest)) blockers.push("grader drift prevents a controlled comparison");
  if (!sameValue(before.fixturesHash, after.fixturesHash)) blockers.push("fixture drift prevents a controlled comparison");
  if (!sameValue(before.datasetDigest, after.datasetDigest)) blockers.push("dataset revision drift prevents a controlled comparison");
  if (axis === "platform") {
    if (before.profileRevision !== after.profileRevision || before.profileContentHash !== after.profileContentHash) {
      blockers.push("profile revision drift prevents a platform-release comparison");
    }
    if (!sameValue(before.controlledInputs.promptHash, after.controlledInputs.promptHash)) {
      blockers.push("prompt drift prevents a platform-release comparison");
    }
    if (!sameValue(before.controlledInputs.toolsHash, after.controlledInputs.toolsHash)) {
      blockers.push("tool definitions drift prevents a platform-release comparison");
    }
  }
  if (axis === "agent") {
    if (buildFingerprint(before.build) !== buildFingerprint(after.build)) {
      blockers.push("platform build drift prevents an agent-change comparison");
    }
    if (before.profileRevision === after.profileRevision && before.profileContentHash === after.profileContentHash) {
      // Same profile revision is allowed but is not a change.
    }
  }
  if (before.controlledFingerprint !== after.controlledFingerprint && blockers.length === 0) {
    blockers.push("controlled-input fingerprint mismatch prevents a controlled comparison");
  }
  const controlled = blockers.length === 0;
  const buildChanged = buildFingerprint(before.build) !== buildFingerprint(after.build);
  const profileChanged = before.profileRevision !== after.profileRevision || before.profileContentHash !== after.profileContentHash;
  const label = controlled
    ? axis === "platform"
      ? buildChanged ? "platform-release" : "identical"
      : profileChanged ? "agent-change" : "identical"
    : undefined;
  return {
    controlled,
    variable,
    ...(label ? { label } : {}),
    blockers,
  };
}

export function baselineScopeForControl(control: RunControlManifest): BaselineScope {
  return {
    workspaceId: control.workspaceId,
    subjectId: control.subjectId,
    axis: control.axis,
    suiteId: control.suiteId,
    fingerprint: control.controlledFingerprint,
    profileId: control.profileId,
  };
}

export function baselineScopeKey(scope: BaselineScope): string {
  return `ws:${scope.workspaceId}::subject:${scope.subjectId}::axis:${scope.axis}::suite:${scope.suiteId}::fp:${scope.fingerprint}`;
}

export function baselineScopeFromRecord(record: BaselineRecord): BaselineScope | undefined {
  if (!record.workspaceId || !record.subjectId || !record.axis || !record.fingerprint) return undefined;
  return {
    workspaceId: record.workspaceId,
    subjectId: record.subjectId,
    axis: record.axis,
    suiteId: record.suiteId,
    fingerprint: record.fingerprint,
    ...(record.profileId ? { profileId: record.profileId } : {}),
  };
}

export function controlMatchesScope(control: RunControlManifest, scope: BaselineScope): boolean {
  return control.workspaceId === scope.workspaceId
    && control.subjectId === scope.subjectId
    && control.axis === scope.axis
    && control.suiteId === scope.suiteId
    && control.controlledFingerprint === scope.fingerprint;
}

export function controlledManifestSummary(control: RunControlManifest | undefined): JsonObject | undefined {
  if (!control) return undefined;
  return {
    workspaceId: control.workspaceId,
    subjectId: control.subjectId,
    axis: control.axis,
    profileId: control.profileId,
    profileRevision: control.profileRevision,
    suiteId: control.suiteId,
    suiteHash: control.suiteHash,
    controlledFingerprint: control.controlledFingerprint,
    buildId: control.build.buildId,
    ...(control.planId ? { planId: control.planId } : {}),
    ...(control.planRevision !== undefined ? { planRevision: control.planRevision } : {}),
  };
}
