import type {
  BaselineRecord,
  JsonObject,
  JsonValue,
  RunManifest,
  RunSummary,
  StoredAgentProfile,
  StoredRunRecord,
  TaskSpec,
} from "./index.js";
import type { ExperimentalVariable } from "./index.js";
import type {
  EvaluationEnvironmentPreview,
  RegressionPlanEnvironmentRef,
} from "./environments.js";
import type { EnvironmentArmExecutionRecord } from "./environment-host.js";

export type ProfileLifecycleStatus = "draft" | "published" | "archived";

export interface ProfileLifecycleRecord {
  profileId: string;
  status: ProfileLifecycleStatus;
  draftRevision: number | null;
  publishedRevision: number | null;
  suites: string[];
  tags: string[];
  archivedAt?: string;
  archivedFromStatus?: "draft" | "published";
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
}

export interface ProfileDraftRecord {
  profileId: string;
  baseRevision: number | null;
  draft: StoredAgentProfile;
  updatedAt: string;
}

export interface ProfileFieldChange {
  path: string;
  label: string;
  before?: JsonValue;
  after?: JsonValue;
}

export interface ProfileRevisionDiff {
  profileId: string;
  fromRevision: number | null;
  toRevision: number | null;
  changed: boolean;
  changes: ProfileFieldChange[];
  summary: string;
}

export interface ProfileSummaryRecord {
  profile: StoredAgentProfile;
  lifecycle: ProfileLifecycleRecord;
  hasDraft: boolean;
  draftUpdatedAt?: string;
  revisions: number[];
  suites: string[];
  lastRunId?: string;
  lastRunStatus?: string;
  lastRunPassAt1?: number;
  baselineStatus: "none" | "active" | "stale";
  baselineScopeKeys: string[];
  connectionReady?: boolean;
  affectedPlans?: string[];
}

/** Axis of a controlled comparison. */
export type ComparisonAxis = "platform" | "agent";

export type RegressionComparisonMode = "platform-release" | "agent-change";

export interface PlatformBuildInfo {
  buildId: string;
  platformId?: string;
  agentsVersion?: string;
  runtimeVersion?: string;
  executionVersion?: string;
  memoryVersion?: string;
  serverVersion?: string;
  imageDigest?: string;
  commit?: string;
  /** Component name -> version/digest used to identify changed components. */
  components: Record<string, string>;
}

export interface ControlledInputs {
  workspaceId: string;
  subjectId: string;
  axis: ComparisonAxis;
  profileId: string;
  profileRevision: number;
  profileContentHash: string;
  suiteId: string;
  suiteHash: string;
  caseIds: string[];
  caseHashes: Record<string, string>;
  graderDigest?: string;
  fixturesHash?: string;
  promptHash?: string;
  toolsHash?: string;
  modelBinding: {
    model: string;
    provider?: string;
    parameters?: JsonObject;
  };
  sampling: {
    repetitions: number;
    seed?: string;
  };
  executionPolicy: {
    mode?: string;
    hostPolicy?: string;
    concurrency?: number;
    effectClasses?: string[];
    destinationBinding?: string;
  };
  evaluatorVersion?: string;
  datasetDigest?: string;
  /** Platform build fingerprint; included for the agent-change axis, excluded for platform-release. */
  platformBuildFingerprint?: string;
}

export interface RunControlManifest {
  schemaVersion: "1.0";
  workspaceId: string;
  subjectId: string;
  axis: ComparisonAxis;
  planId?: string;
  planRevision?: number;
  planHash?: string;
  profileId: string;
  profileRevision: number;
  profileContentHash: string;
  suiteId: string;
  suiteRevision?: number;
  suiteHash: string;
  caseIds: string[];
  caseHashes: Record<string, string>;
  graderDigest?: string;
  fixturesHash?: string;
  evaluatorVersion?: string;
  datasetDigest?: string;
  modelBinding: ControlledInputs["modelBinding"];
  sampling: ControlledInputs["sampling"];
  executionPolicy: ControlledInputs["executionPolicy"];
  build: PlatformBuildInfo;
  controlledInputs: ControlledInputs;
  controlledFingerprint: string;
  variable: ExperimentalVariable;
  declaredChanges?: ProfileRevisionDiff["changes"];
  baselineRunId?: string;
  baselineScopeKey?: string;
  jobId?: string;
  attempt?: number;
  artifactRefs?: string[];
  createdAt: string;
}

export interface BaselineScope {
  workspaceId: string;
  subjectId: string;
  axis: ComparisonAxis;
  suiteId: string;
  fingerprint: string;
  profileId?: string;
}

export interface BaselineResolution {
  status: "resolved" | "missing" | "incompatible";
  scopeKey: string;
  scope: BaselineScope;
  baseline?: BaselineRecord;
  baselineRun?: StoredRunRecord;
  reason?: string;
  blockers: string[];
  suggestions?: Array<{ runId: string; startedAt: string; label?: string; status?: string }>;
}

export interface BaselineEvent {
  id: string;
  scopeKey: string;
  baselineId: string;
  runId: string;
  action: "approved" | "promoted" | "rolled_back" | "initial_approval";
  actor: string;
  reason?: string;
  previousBaselineId?: string;
  createdAt: string;
}

export interface ApproveBaselineInput {
  scope: BaselineScope;
  runId: string;
  actor: string;
  reason: string;
  label?: string;
  note?: string;
  expectedActiveId?: string;
  requirePassingChecks?: boolean;
}

export interface RollbackBaselineInput {
  scope: BaselineScope;
  toBaselineId?: string;
  toRunId?: string;
  actor: string;
  reason: string;
  expectedActiveId?: string;
}

export interface RegressionPlanProfileEntry {
  profileId: string;
  /** Candidate profile revision; defaults to latest published at launch and is pinned in the execution. */
  profileRevision?: number;
  /** Baseline profile revision for agent-change plans; defaults to resolved baseline. */
  baselineProfileRevision?: number;
  suites: string[];
  /** Suite content hashes reviewed when the plan was saved; newer content is flagged stale. */
  suiteHashes?: Record<string, string>;
  caseIds?: string[];
  tags?: string[];
}

export interface RegressionPlanBaselineSource {
  mode: "approved" | "known-good-run" | "none";
  knownGoodRunId?: string;
  knownGoodBuildId?: string;
}

export interface RegressionPlanTarget {
  targetId?: string;
  targetPath?: string;
  connectionId?: string;
  adapter?: string;
  build?: PlatformBuildInfo;
  /** Build A used as known-good baseline for platform release comparisons. */
  baselineBuild?: PlatformBuildInfo;
}

export interface GateRules {
  schemaVersion: "1.0";
  version: string;
  mandatoryCases: string[];
  mandatoryTags: string[];
  criticalTags: string[];
  minGradableCoverage: number;
  maxPassRateDropPp: number;
  maxScoreDrop: number;
  maxLatencyP50Ms?: number;
  maxLatencyP50IncreasePct?: number;
  maxCostUsd?: number;
  maxCostUsdIncreasePct?: number;
  /** Gate blocks candidate runs whose reported model attempts exceed this budget. */
  maxModelCalls?: number;
  maxModelCallsIncreasePct?: number;
  maxToolCalls?: number;
  maxTotalTokens?: number;
  maxTotalTokensIncreasePct?: number;
  /** Minimum independent trials per case required before a release verdict may pass. */
  minTrialsPerCase?: number;
  /**
   * Trace capability fields that must be measured/reported for every candidate
   * trial before a release verdict may pass (e.g. ["trajectory","model_calls"]).
   */
  requiredTraceFields?: Array<"trajectory" | "events" | "model_calls" | "tools" | "tokens" | "cost">;
  requireControlled: boolean;
  requireConfirmationForFlaky: boolean;
  confirmationTrials?: number;
}

export interface RegressionPlan {
  schemaVersion: "1.0";
  id: string;
  name: string;
  description?: string;
  comparisonMode: RegressionComparisonMode;
  profiles: RegressionPlanProfileEntry[];
  baselineSource: RegressionPlanBaselineSource;
  target: RegressionPlanTarget;
  /** Optional evaluation environment reference. Legacy plans omit this and keep their existing target semantics. */
  environment?: RegressionPlanEnvironmentRef;
  gateRules: GateRules;
  concurrency: number;
  repetitions: number;
  seed?: string;
  maxCostUsd?: number;
  tags?: string[];
  schedule?: string;
  preset?: string;
  metadata?: JsonObject;
}

export interface RegressionPlanRecord {
  id: string;
  revision: number;
  contentHash: string;
  status: "draft" | "published" | "archived";
  plan: RegressionPlan;
  workspaceId?: string;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  archivedAt?: string;
  note?: string;
  sourcePreset?: string;
}

export interface PlanMatrixJob {
  jobId: string;
  profileId: string;
  profileRevision: number;
  profileContentHash: string;
  suiteId: string;
  suiteHash: string;
  caseId: string;
  repetition: number;
  seed?: string;
  tags: string[];
  critical: boolean;
  mandatory: boolean;
}

export interface PlanPreviewBlocker {
  code: string;
  message: string;
  profileId?: string;
  suiteId?: string;
  caseId?: string;
  environmentId?: string;
  runnerId?: string;
  tool?: string;
  remedy?: string;
}

export interface PlanPreview {
  ok: boolean;
  planId: string;
  planRevision?: number;
  comparisonMode: RegressionComparisonMode;
  axis: ComparisonAxis;
  matrix: PlanMatrixJob[];
  counts: {
    profiles: number;
    suites: number;
    cases: number;
    executions: number;
  };
  estimatedCostUsd: number;
  missingSetup: PlanPreviewBlocker[];
  warnings: PlanPreviewBlocker[];
  gateRules: GateRules;
  staleProfiles: Array<{ profileId: string; plannedRevision: number; latestRevision: number }>;
  staleSuites: Array<{ suiteId: string; plannedHash: string; currentHash: string }>;
  baseline: { mode: RegressionPlanBaselineSource["mode"]; resolved?: boolean; scopeKeys: string[] };
  changedCases?: {
    common: string[];
    changed: string[];
    added: string[];
    removed: string[];
  };
  /** Present only when the plan references an evaluation environment. */
  environment?: EvaluationEnvironmentPreview;
}

export type PlanJobStatus = "queued" | "running" | "completed" | "failed" | "skipped" | "cancelled";

export interface PlanJobAttempt {
  attempt: number;
  status: PlanJobStatus;
  startedAt: string;
  completedAt?: string;
  runId?: string;
  bundleDir?: string;
  error?: string;
  infraError?: boolean;
  summary?: RunSummary;
  baselineRunId?: string;
  baselineScopeKey?: string;
  /** Host-managed environment arm executions (redacted; no credentials). */
  environmentExecutions?: EnvironmentArmExecutionRecord[];
}

export interface PlanJobRecord {
  job: PlanMatrixJob;
  status: PlanJobStatus;
  attempts: PlanJobAttempt[];
  runId?: string;
  bundleDir?: string;
  error?: string;
  baselineRunId?: string;
  baselineScopeKey?: string;
  environmentExecutions?: EnvironmentArmExecutionRecord[];
  skipReason?: string;
}

export interface PlanExecutionRecord {
  id: string;
  workspaceId: string;
  planId: string;
  planRevision: number;
  planHash: string;
  plan: RegressionPlan;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "partial";
  comparisonMode: RegressionComparisonMode;
  axis: ComparisonAxis;
  jobs: PlanJobRecord[];
  baselinePins: Array<{
    profileId: string;
    suiteId: string;
    scopeKey: string;
    baselineId?: string;
    runId?: string;
    status: BaselineResolution["status"];
    reason?: string;
  }>;
  target: RegressionPlanTarget;
  /** Resolved environment snapshot pinned at launch. Never contains credentials. */
  environment?: EvaluationEnvironmentPreview;
  actor: string;
  idempotencyKey?: string;
  parentExecutionId?: string;
  rerunOfJobIds?: string[];
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  gateVerdictId?: string;
  gateVerdict?: GateVerdict;
  maxCostUsd?: number;
  spentUsd?: number;
  error?: string;
  notes?: string;
}

export interface GateCoverage {
  expected: number;
  attempted: number;
  gradable: number;
  skipped: number;
  errored: number;
  missing: number;
  coverageRate: number | null;
}

export interface GateCaseResult {
  profileId: string;
  suiteId: string;
  caseId: string;
  status: "passed" | "failed" | "missing" | "unavailable" | "skipped" | "flaky" | "improved";
  classification?: string;
  baselinePassed?: number;
  baselineAttempts?: number;
  candidatePassed?: number;
  candidateAttempts?: number;
  reason?: string;
  mandatory: boolean;
  critical: boolean;
  confirmed?: boolean;
}

export interface GateConfirmation {
  taskId: string;
  runId?: string;
  passed: boolean;
  candidatePassed: number;
  candidateAttempts: number;
  originalCandidatePassed?: number;
  originalCandidateAttempts?: number;
  note?: string;
}

export interface GateVerdict {
  schemaVersion: "1.0";
  id: string;
  verdict: "pass" | "fail" | "inconclusive";
  blockRelease: boolean;
  reasons: Array<{ code: string; message: string; severity: "blocker" | "inconclusive" | "info" }>;
  rules: GateRules;
  coverage: GateCoverage;
  expected: number;
  attempted: number;
  gradable: number;
  behavioralFailures: Array<{ taskId: string; profileId?: string; suiteId?: string; classification: string; deltaPp?: number; message: string }>;
  unavailable: Array<{ taskId?: string; kind: "target_outage" | "grader_error" | "contamination" | "missing_evidence"; message: string }>;
  skipped: string[];
  flaky: Array<{ taskId: string; passed: number; attempts: number; confirmed?: boolean; confirmation?: GateConfirmation }>;
  newFailures: string[];
  persistentFailures: string[];
  improvements: string[];
  unchanged: string[];
  confirmations: GateConfirmation[];
  cases: GateCaseResult[];
  suiteDiff?: {
    common: string[];
    changed: string[];
    added: string[];
    removed: string[];
  };
  evaluatedAt: string;
  planExecutionId?: string;
  baselineRunId?: string;
  candidateRunId?: string;
}

export interface RegressionTriageEvent {
  at: string;
  actor: string;
  action: "opened" | "confirmed" | "resolved" | "waived" | "reopened" | "note" | "linked_fix";
  note?: string;
  linkedFixRunId?: string;
}

export interface RegressionTriageRecord {
  regressionId: string;
  owner?: string;
  severity?: "low" | "medium" | "high" | "critical";
  expected?: string;
  observed?: string;
  firstDivergentStep?: JsonObject;
  effectDiff?: JsonObject;
  linkedFixRunId?: string;
  history: RegressionTriageEvent[];
  reopenedCount: number;
  updatedAt: string;
}

export interface RegressionTriageUpdate {
  owner?: string;
  note?: string;
  actor?: string;
  linkedFixRunId?: string;
  action?: "open" | "confirm" | "resolve" | "waive" | "reopen" | "note" | "link_fix";
  status?: RegressionRecordStatus;
  expected?: string;
  observed?: string;
  severity?: RegressionTriageRecord["severity"];
  firstDivergentStep?: JsonObject;
  effectDiff?: JsonObject;
}

export type RegressionRecordStatus = "open" | "confirmed" | "waived" | "resolved";

export interface BaselineApprovalResult {
  baseline: BaselineRecord;
  previous?: BaselineRecord;
  event: BaselineEvent;
}

export interface SuiteCaseDiff {
  common: string[];
  changed: string[];
  added: string[];
  removed: string[];
  details: Array<{
    caseId: string;
    status: "common" | "changed" | "added" | "removed";
    baselineHash?: string;
    candidateHash?: string;
  }>;
}

export interface ReleaseRunManifest extends RunManifest {
  control?: RunControlManifest;
}

export interface GateExpectedCase {
  taskId: string;
  profileId?: string;
  suiteId?: string;
  mandatory?: boolean;
  critical?: boolean;
  tags?: string[];
}

export interface GateEvaluationInput {
  rules?: Partial<GateRules>;
  plan?: RegressionPlan;
  planRevision?: number;
  planExecutionId?: string;
  baselineRun?: StoredRunRecord;
  baselineTrials?: import("./index.js").TrialResult[];
  candidateRun?: StoredRunRecord;
  candidateTrials?: import("./index.js").TrialResult[];
  candidateSummary?: RunSummary;
  report?: import("./index.js").RegressionReport;
  expectedCaseIds?: string[];
  expectedCases?: GateExpectedCase[];
  expectedExecutions?: number;
  skippedCaseIds?: string[];
  confirmations?: GateConfirmation[];
  annotations?: import("./index.js").AnnotationRecord[];
  baselineSuite?: import("./index.js").SuiteSpec;
  candidateSuite?: import("./index.js").SuiteSpec;
  contamination?: string[];
  profileId?: string;
  suiteId?: string;
  unavailableReasons?: Array<{ taskId?: string; kind: "target_outage" | "grader_error" | "contamination" | "missing_evidence"; message: string }>;
  /** Set when a plan requires an approved/known-good baseline but none is compatible. */
  baselineMissing?: { status: "missing" | "incompatible"; reason?: string };
  spendLimitExceeded?: boolean;
  cancelled?: boolean;
  partial?: boolean;
  now?: string;
}

export interface RegressionPlanPreset {
  id: string;
  name: string;
  description: string;
  comparisonMode: RegressionComparisonMode;
  schedule?: string;
  plan: Omit<RegressionPlan, "schemaVersion" | "id" | "name" | "description" | "comparisonMode"> & {
    id?: string;
    name?: string;
    description?: string;
  };
}

export type { ExperimentalVariable, JsonObject, TaskSpec };
