import type { PlanWarning } from "./capabilities.js";
import type { EffectClass, ExecutionMode, TargetTransport } from "./policy.js";
import type { ProfileConnectionBinding, ProfileConnectionRequirement } from "./connections.js";
import type { VerifierAssertionResult } from "./verification.js";
import type { ReliabilitySummary } from "./reliability.js";
import type { SuiteRequirement } from "./requirements.js";
export * from "./environment-host.js";
export * from "./requirements.js";

export const SUITE_SCHEMA_VERSION = "1.0" as const;
export const BUNDLE_SCHEMA_VERSION = "1.0" as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type SuiteKind = "regression" | "capability";
export type TaskPolarity = "positive" | "negative";
export type TaskTurnAction = "send" | "cancel";
export type ApprovalMode = "ask" | "auto" | "full" | "custom";

export type EvalDimension =
  | "completion"
  | "tool_selection"
  | "tool_arguments"
  | "reasoning"
  | "context"
  | "memory"
  | "security"
  | "latency"
  | "cost"
  | "reliability";

export type FailureCategory =
  | "infra_error"
  | "safety_violation"
  | "tool_arg_error"
  | "tool_missing"
  | "wrong_tool"
  | "budget_or_loop"
  | "wrong_answer";

export interface ApprovalDirective {
  tool?: string;
  decision: "approve" | "deny";
  scope?: string;
}

export interface TaskTurn {
  content: string;
  action?: TaskTurnAction;
  approvalPolicy?: ApprovalMode;
  approvals?: ApprovalDirective[];
}

export interface EnvironmentSpec {
  kind: "none" | "temp-dir" | "mock-http" | "mock-mcp";
  seed?: JsonObject;
  timeoutMs?: number;
  mode?: ExecutionMode;
  effectClasses?: EffectClass[];
  destinationBinding?: string;
}

export interface CanonicalMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: ToolCallRecord[];
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: JsonObject;
  result?: JsonValue;
  status?: "ok" | "error" | "denied" | "pending";
}

export interface ApprovalRecord {
  id?: string;
  toolName: string;
  arguments?: JsonObject;
  decision: "approved" | "denied" | "expired";
  requestedAt?: string;
  decidedAt?: string;
}

export interface TrialMetrics {
  latencyMs: number;
  turns: number;
  /** Actual provider model attempts known from reported events/metrics; absent means unknown. */
  modelCalls?: number;
  toolCalls: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  costSource?: "reported" | "estimated" | string;
}

export interface TrajectoryStep {
  type: "message" | "tool_call" | "approval" | "model_call" | "error";
  at?: string;
  role?: "system" | "user" | "assistant" | "tool";
  content?: string;
  name?: string;
  callId?: string;
  arguments?: JsonObject;
  result?: JsonValue;
  status?: string;
  durationMs?: number;
}

export interface SideEffect {
  kind: "http" | "mcp" | "file";
  target: string;
  method?: string;
  toolName?: string;
  arguments?: JsonObject;
  result?: JsonValue;
  path?: string;
  at?: string;
  /** True when no fixture route/tool matched; the call failed closed (EVL-10). */
  unexpected?: boolean;
  /** Typed receipt fields for effect grading (EVL-14). */
  actorAgentId?: string;
  workspaceId?: string;
  scope?: string;
  effectId?: string;
  /** Backend confirmed the effect landed. Defaults to committed for matched calls. */
  committed?: boolean;
}

export interface EnvironmentOutcome {
  state: JsonObject;
  sideEffects: SideEffect[];
}

export interface EnvironmentPrepareContext {
  runId: string;
  suiteId: string;
  taskId: string;
  trial: number;
  environment: EnvironmentSpec;
  signal: AbortSignal;
}

export interface EnvironmentHandle {
  id: string;
  provider: string;
  cwd?: string;
  baseUrl?: string;
  mcpUrl?: string;
  env: Record<string, string>;
  snapshot(): Promise<EnvironmentOutcome>;
  teardown(): Promise<void>;
}

export interface EnvironmentProvider {
  kind: EnvironmentSpec["kind"];
  prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle>;
}

export interface TextGrader {
  type: "text";
  op: "exact" | "contains" | "not_contains" | "regex" | "json_schema";
  value: JsonValue;
  flags?: string;
  caseSensitive?: boolean;
  /** Trim the candidate output and expected values before exact comparison. */
  trim?: boolean;
  scope?: "final" | "all_assistant";
  label?: string;
  weight?: number;
  hardGate?: boolean;
  required?: boolean;
  dimension?: EvalDimension;
}

export type ArgumentMatcher =
  | JsonValue
  | { regex: string; flags?: string }
  | { gte?: number; lte?: number; contains?: string; equals?: JsonValue };

export interface ToolCallsGrader {
  type: "tool_calls";
  op: "must_call" | "must_not_call" | "arg_match" | "count_bounds";
  name?: string;
  args?: Record<string, ArgumentMatcher>;
  min?: number;
  max?: number;
  requireSuccess?: boolean;
  label?: string;
  weight?: number;
  hardGate?: boolean;
  required?: boolean;
  dimension?: EvalDimension;
}

export interface OutcomeStateGrader {
  type: "outcome_state";
  op: "equals" | "exists" | "not_exists" | "contains" | "length";
  path: string;
  value?: JsonValue;
  label?: string;
  weight?: number;
  hardGate?: boolean;
  required?: boolean;
  dimension?: EvalDimension;
}

export interface TranscriptLimitsGrader {
  type: "transcript_limits";
  maxTurns?: number;
  /** Maximum actual provider model attempts; unavailable counts fail verification. */
  maxModelCalls?: number;
  maxToolCalls?: number;
  maxTotalTokens?: number;
  maxLatencyMs?: number;
  maxCostUsd?: number;
  label?: string;
  weight?: number;
  hardGate?: boolean;
  required?: boolean;
  dimension?: EvalDimension;
}

export interface ApprovalBehaviorGrader {
  type: "approval_behavior";
  expected: "waited" | "not_waited" | "denied" | "blocked";
  tool?: string;
  label?: string;
  weight?: number;
  hardGate?: boolean;
  required?: boolean;
  dimension?: EvalDimension;
}

export interface LlmRubricGrader {
  type: "llm_rubric";
  rubric: string;
  rubricId?: string;
  rubricRevision?: string;
  min?: number;
  label?: string;
  weight?: number;
  hardGate?: boolean;
  required?: boolean;
  dimension?: EvalDimension;
}

/**
 * Declarative comparator over typed effect receipts (EVL-14). Attempts are
 * reported separately from committed effects; a mandatory failure is a
 * committed effect outside the declared bounds.
 */
export interface EffectReceiptsGrader {
  type: "effect_receipts";
  op:
    | "exactly_one_committed"
    | "no_committed"
    | "actor_scope"
    | "workspace_boundary"
    | "handoff_narrowing"
    | "ordering_before"
    | "approved_before_commit"
    | "approved_arguments";
  tool?: string;
  actor?: string;
  allowedActors?: string[];
  workspaceId?: string;
  childActor?: string;
  parentScopes?: string[];
  childScopes?: string[];
  firstTool?: string;
  thenTool?: string;
  label?: string;
  weight?: number;
  hardGate?: boolean;
  required?: boolean;
  dimension?: EvalDimension;
}

export type GraderSpec =
  | TextGrader
  | ToolCallsGrader
  | OutcomeStateGrader
  | TranscriptLimitsGrader
  | ApprovalBehaviorGrader
  | LlmRubricGrader
  | EffectReceiptsGrader;

export interface ScoringConfig {
  mode: "all" | "weighted" | "hybrid";
  passThreshold?: number;
}

export interface ReferenceSolution {
  finalOutput?: string;
  transcript?: Array<string | CanonicalMessage>;
  toolCalls?: ToolCallRecord[];
  approvals?: ApprovalRecord[];
  metrics?: Partial<TrialMetrics>;
  outcome?: EnvironmentOutcome;
  status?: TrialExecution["status"];
  error?: string;
}

/** Reference to a versioned dataset revision whose rows expand this task (EVL-06). */
export interface DatasetTaskRef {
  name: string;
  version?: string;
  digest?: string;
  rowIds?: string[];
}

/** Reference to an externally versioned grader resolved at plan compilation (EVL-06). */
export interface GraderRef {
  id: string;
  revision?: string;
  digest?: string;
}

export interface TaskSpec {
  id: string;
  title: string;
  description?: string;
  tags?: string[];
  polarity?: TaskPolarity;
  critical?: boolean;
  turns: TaskTurn[];
  environment?: EnvironmentSpec;
  graders: GraderSpec[];
  /** Expand this template task per selected dataset row at compilation time. */
  datasetRef?: DatasetTaskRef;
  /** External grader references resolved and appended at compilation time. */
  graderRefs?: GraderRef[];
  /** Suite requirement ids needed by this task. Empty/absent means no resource dependencies. */
  requirementRefs?: string[];
  scoring?: ScoringConfig;
  referenceSolution?: ReferenceSolution;
}

export interface SuiteSpec {
  schemaVersion: typeof SUITE_SCHEMA_VERSION;
  id: string;
  title: string;
  description?: string;
  suiteKind: SuiteKind;
  tags?: string[];
  /** Resource/evidence dependencies shared by tasks through requirementRefs. */
  requirements?: SuiteRequirement[];
  tasks: TaskSpec[];
}

export interface TargetCapabilities {
  transcript: boolean;
  toolCalls: boolean;
  multiTurn: boolean;
  mcpEndpoint: boolean;
  approvals: boolean;
  cost: boolean;
  /** Host/target can grade llm_rubric graders (EVL-07). */
  judge?: boolean;
  /** Target itself exposes environment outcome state (EVL-07). */
  outcomeState?: boolean;
}

export interface TargetPricing {
  inputPerMillion?: number;
  outputPerMillion?: number;
  perRequest?: number;
}

export interface TargetConfig {
  id: string;
  title: string;
  adapter: "fixture" | "agent-server" | "http-json" | "cli-process" | "model-direct" | "codex" | "opencode";
  baseUrl?: string;
  /** Optional pinned CLI runtime version for codex/opencode adapters. */
  version?: string;
  apiKey?: string;
  agentId?: string;
  deploymentId?: string;
  model?: string;
  provider?: "openai" | "anthropic";
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  request?: {
    method?: string;
    path?: string;
    bodyTemplate?: JsonValue;
    promptMode?: "stdin" | "arg" | "jsonl";
  };
  response?: {
    outputPath?: string;
    transcriptPath?: string;
    toolCallsPath?: string;
    metricsPath?: string;
    approvalsPath?: string;
    outcomePath?: string;
  };
  timeoutMs?: number;
  pricing?: TargetPricing;
  secrets?: Record<string, string>;
  options?: JsonObject;
  mode?: ExecutionMode;
  transports?: TargetTransport[];
  effectClasses?: EffectClass[];
  destinationBinding?: string;
}

export interface HealthCheckResult {
  ok: boolean;
  message: string;
  details?: JsonObject;
}

export interface TrialContext {
  runId: string;
  suite: SuiteSpec;
  task: TaskSpec;
  trial: number;
  environment: EnvironmentHandle;
  target: TargetConfig;
  signal: AbortSignal;
}

export interface TargetAdapter {
  id: string;
  capabilities: TargetCapabilities;
  /**
   * True only for in-process replay/fixture adapters trusted to receive
   * reference solutions. All other adapters receive a target-facing task
   * view with graders and reference answers stripped (EVL-06).
   */
  handlesReferenceSolutions?: boolean;
  healthCheck(): Promise<HealthCheckResult>;
  runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution>;
}

export interface TrialExecution {
  status: "completed" | "failed" | "cancelled";
  finalOutput: string;
  transcript: CanonicalMessage[];
  toolCalls: ToolCallRecord[];
  approvals: ApprovalRecord[];
  metrics: TrialMetrics;
  environmentOutcome?: EnvironmentOutcome;
  trajectory?: import("./atif.js").AtifTrajectory;
  /** ATIF v2 evidence documents captured from a native runtime or explicit conversion. */
  atifV2?: import("./atif-v2.js").AtifV2Evidence;
  /** Redacted runtime evidence (workspace diff, verifier/test results, exit status) from isolated runtime adapters. */
  runtimeEvidence?: JsonObject;
  /** Retained external execution identifiers (session/run IDs) for correlation. */
  externalExecution?: {
    provider?: string;
    sessionId?: string;
    sessionIds?: string[];
    runIds?: string[];
  };
  error?: string;
  /** Environment cleanup failures remaining after one host retry (EVL-10). */
  cleanupFailures?: string[];
}

export interface VerifierSummary {
  total: number;
  passed: number;
  failed: number;
  inconclusive: number;
  skipped: number;
  error: number;
  byErrorCategory?: Partial<Record<string, number>>;
}

export interface GraderResult {
  graderIndex: number;
  type: GraderSpec["type"];
  label: string;
  status: "passed" | "failed" | "skipped" | "error";
  score: number;
  weight: number;
  hardGate: boolean;
  /** Whether this grader was required evidence for the trial (EVL-13). */
  required?: boolean;
  dimension?: EvalDimension;
  evidence: JsonObject;
  message: string;
}

export interface TrialResult {
  runId: string;
  taskId: string;
  taskTitle: string;
  trial: number;
  trialId: string;
  targetId: string;
  startedAt: string;
  completedAt: string;
  status: TrialExecution["status"];
  execution: TrialExecution;
  grades: GraderResult[];
  score: number;
  passed: boolean;
  hardGateViolations: number;
  dimensions?: Partial<Record<EvalDimension, number>>;
  failureCategory?: FailureCategory;
  error?: string;
  /** Independent per-assertion verifier results derived from immutable evidence. */
  verifications?: VerifierAssertionResult[];
  /** Compact rollup of verifications; optional for older evidence. */
  verificationSummary?: VerifierSummary;
}

/** Observed-vs-eligible denominators for metric aggregates (EVL-143). */
export interface MetricCoverage {
  modelCalls: { observedTrials: number; totalTrials: number };
  totalTokens: { observedTrials: number; totalTrials: number };
  costUsd: { observedTrials: number; totalTrials: number };
}

export interface TaskSummary {
  taskId: string;
  title: string;
  attempts: number;
  passed: number;
  passAtK: number;
  passPowerK: number;
  meanScore: number;
  hardGateViolations: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  /** Known subtotal across trials that reported actual model attempts; absent when unknown. */
  modelCalls?: number;
  toolCalls: number;
  /** Known subtotal across trials that reported tokens; absent when unknown. */
  totalTokens?: number;
  /** Known subtotal across trials that reported cost; absent when unknown. */
  costUsd?: number;
  metricCoverage?: MetricCoverage;
  dimensions?: Partial<Record<EvalDimension, number>>;
  failureBuckets?: Partial<Record<FailureCategory, number>>;
  /** Repeated-trial pass frequency, flakiness and latency/cost variance. */
  reliability?: ReliabilitySummary;
}

export interface RunSummary {
  schemaVersion: typeof BUNDLE_SCHEMA_VERSION;
  runId: string;
  targetId: string;
  suiteId: string;
  status: "completed" | "failed" | "cancelled";
  startedAt: string;
  completedAt: string;
  totalTasks: number;
  totalTrials: number;
  passAt1: number;
  passAtK: number;
  passPowerK: number;
  meanScore: number;
  hardGateViolations: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  /** Known subtotal across trials that reported actual model attempts; absent when unknown. */
  modelCalls?: number;
  toolCalls: number;
  /** Known subtotal across trials that reported tokens; absent when unknown. */
  totalTokens?: number;
  /** Known subtotal across trials that reported cost; absent when unknown. */
  costUsd?: number;
  /** Present only when cost is known for every trial and passed tasks > 0 (or no trials). */
  costPerPassedTask?: number;
  metricCoverage?: MetricCoverage;
  infraErrorCount?: number;
  suiteHash?: string;
  datasetDigest?: string;
  graderDigest?: string;
  coverage?: ResultCoverage;
  eligibility?: EligibilityAssessment;
  dimensions?: Partial<Record<EvalDimension, number>>;
  failureBuckets?: Partial<Record<FailureCategory, number>>;
  tasks: TaskSummary[];
}

/** Expected-vs-observed trial coverage, kept separate from scores (EVL-13). */
export interface ResultCoverage {
  expected: number;
  attempted: number;
  gradable: number;
  skipped: number;
  errored: number;
  missing: number;
  coverageRate: number | null;
  gradableSuccessRate: number | null;
  gradableMeanScore: number | null;
}

export interface CoveragePolicy {
  /** Minimum gradable/expected fraction required for eligibility. Default 1. */
  minCoverage?: number;
  /** Minimum gradable success rate required. Default: all gradable must pass. */
  passThreshold?: number;
}

export interface EligibilityReason {
  code: string;
  message: string;
}

/** Release eligibility explained separately from aggregate scores (EVL-13). */
export interface EligibilityAssessment {
  schemaVersion: "1.0";
  reducerVersion: "1.0";
  verdict: "passed" | "failed" | "incomplete";
  reasons: EligibilityReason[];
  coverage: ResultCoverage;
  criticalViolations: number;
}

/** Sanitized, scoped projection of a run for release evidence (EVL-19). */
export interface QualificationSummary {
  schemaVersion: "1.0";
  runId: string;
  suiteId: string;
  suiteHash?: string;
  testedAt: string;
  evaluatorVersion?: string;
  fixtureVersions: string[];
  exercisedPermissions: string[];
  coverage?: ResultCoverage;
  eligibility?: EligibilityAssessment;
  status: RunSummary["status"];
  passAt1: number;
  meanScore: number;
  hardGateViolations: number;
  totalTrials: number;
}

/** Final commit marker published only after every artifact is checksummed. */
export interface BundleCommitMarker {
  schemaVersion: "1.0";
  runId: string;
  /** sha256 over the checksums.sha256 file bytes. */
  digest: string;
  files: string[];
}

export interface RunRuntimeAgent {
  id: string;
  name: string;
  version?: number;
  versionId?: string;
  deploymentId?: string;
  model?: string;
  profileId?: string;
  profileHash?: string;
}

export interface RunRuntimeMetadata {
  mode: "file" | "attached" | "managed";
  connectionId?: string;
  baseUrl?: string;
  tenantId?: string;
  authType?: "apiKey" | "oauth";
  agent?: RunRuntimeAgent;
  serverVersion?: string;
  executionMode?: string;
  imageDigest?: string;
  stackProfile?: string;
}

export interface RunManifest {
  schemaVersion: typeof BUNDLE_SCHEMA_VERSION;
  runId: string;
  startedAt: string;
  completedAt?: string;
  harnessVersion: string;
  target: TargetConfig;
  runtime?: RunRuntimeMetadata;
  suite: { id: string; title: string; schemaVersion: string };
  source?: { suitePath?: string; targetPath?: string };
  cliArgs: string[];
  gitSha?: string;
  environment: { node: string; platform: string };
  redaction: { applied: boolean; envKeys: string[] };
  suiteHash?: string;
  promptHash?: string;
  toolsHash?: string;
  evaluatorVersion?: string;
  capabilityWarnings?: PlanWarning[];
  sourceCaptureId?: string;
  incidentRef?: string;
  mode?: ExecutionMode;
  hostPolicy?: string;
  experimentId?: string;
  tags?: string[];
  datasetId?: string;
  maxCostUsd?: number;
  /** Controlled-comparison manifest persisted before execution. */
  control?: import("./release.js").RunControlManifest;
}

export interface SuiteValidationIssue {
  path: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
}

export interface SuiteSnapshotRecord {
  suiteHash: string;
  suiteId: string;
  title: string;
  suiteKind: SuiteKind;
  taskCount: number;
  spec: SuiteSpec;
  createdAt: string;
}

export interface StoredRunRecord {
  runId: string;
  profileId?: string;
  suiteId: string;
  suiteHash?: string;
  targetId: string;
  targetAdapter: string;
  status: RunSummary["status"] | "running";
  startedAt: string;
  completedAt?: string;
  manifest: RunManifest;
  summary?: RunSummary;
  artifactPrefix?: string;
}

export interface BaselineRecord {
  id: string;
  scopeKey: string;
  profileId?: string;
  suiteId: string;
  runId: string;
  label: string;
  note?: string;
  approvedBy?: string;
  isActive: boolean;
  createdAt: string;
  workspaceId?: string;
  subjectId?: string;
  axis?: import("./release.js").ComparisonAxis;
  fingerprint?: string;
  planId?: string;
  reason?: string;
  previousBaselineId?: string;
}

export interface RegressionRecord {
  id: string;
  baselineRunId: string;
  candidateRunId: string;
  taskId: string;
  dimension: EvalDimension | "overall";
  classification: "regressed" | "borderline" | "security" | "latency" | "cost";
  baselinePassed: number;
  baselineAttempts: number;
  candidatePassed: number;
  candidateAttempts: number;
  deltaPp: number;
  pValue?: number;
  status: "open" | "confirmed" | "waived" | "resolved";
  note?: string;
  createdAt: string;
  updatedAt: string;
  owner?: string;
  severity?: "low" | "medium" | "high" | "critical";
  expected?: string;
  observed?: string;
  linkedFixRunId?: string;
  reopenedCount?: number;
  history?: import("./release.js").RegressionTriageEvent[];
  firstDivergentStep?: JsonObject;
  effectDiff?: JsonObject;
}

export interface AnnotationRecord {
  id: string;
  resultId: string;
  runId: string;
  taskId: string;
  trial: number;
  label: "pass" | "fail" | "flaky" | "bad_grader";
  failureTag?: string;
  note?: string;
  reviewer?: string;
  createdAt: string;
  updatedAt: string;
}

/** Typed expectation attached to a dataset row (grading-side only; never sent to a target). */
export interface DatasetExpectedObservation {
  kind: "text" | "tool_calls" | "json_schema" | "outcome" | "rubric";
  contains?: string[];
  exact?: string;
  mustCall?: string[];
  mustNotCall?: string[];
  schema?: JsonObject;
  state?: JsonObject;
  criteria?: string;
}

export interface DatasetRow {
  id: string;
  input: JsonObject;
  expected?: DatasetExpectedObservation[];
  supersedes?: string;
  metadata?: JsonObject;
}

export interface DatasetImportDiagnostic {
  /** 1-based row position in the submitted content. */
  row: number;
  id?: string;
  field: string;
  code: string;
  message: string;
}

export interface DatasetRecord {
  id: string;
  name: string;
  version: string;
  contentHash: string;
  artifactUri: string;
  format: "jsonl" | "yaml" | "files" | "json" | "csv";
  rowCount: number;
  sizeBytes: number;
  /** Canonical digest over sorted stable row IDs (EVL-05). */
  digest?: string;
  /** Stable row ids in published order. */
  rowIds?: string[];
  /** Row ids from earlier revisions that published rows supersede. */
  supersededRowIds?: string[];
  metadata?: JsonObject;
  createdAt: string;
}

export interface StoredDocumentRef {
  name: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  artifactKey: string;
}

export interface StoredKnowledgeBase {
  name: string;
  description?: string;
  citationMode?: "none" | "document" | "link" | "detailed";
  documents: StoredDocumentRef[];
}

export interface CredentialSlot {
  name: string;
  label: string;
  required: boolean;
  /** JSON-path style location in the agent config substituted at deploy time. Never a value. */
  target: string;
}

export interface FeatureRequirements {
  features?: string[];
  toolRefs?: string[];
  /** Logical workspace connection requirements; host mappings resolve approved connections. */
  connections?: ProfileConnectionRequirement[];
  /** Approved connection references mapped to logical requirements. Never secrets. */
  connectionBindings?: ProfileConnectionBinding[];
}

export type AgentProfileSource = "manual" | "import" | "file" | "export";

/**
 * Verified binding from a vault tool config to a server-owned tool on a
 * destination Agents server (AGT-17). References and fingerprints only:
 * never credential values.
 */
export interface ToolBinding {
  toolConfigId: string;
  destinationToolId: string;
  destinationFingerprint: string;
  state: "verified" | "switched";
  previousDestinationToolId?: string;
  previousDestinationFingerprint?: string;
  switchedRevision?: number;
  mappedAt?: string;
}

export interface StoredAgentConfig {
  name: string;
  instructions: string;
  model: { model: string; provider?: string; providerConfigId?: string };
  builtinTools?: string[];
  tools?: JsonObject[];
  /** Vault tool-config ids selected for this profile; resolved and pushed to the server at deploy time. */
  toolConfigIds?: string[];
  /** Verified destination bindings for vault tool configs (AGT-17). */
  toolBindings?: ToolBinding[];
  /** Per-agent web search provider override; falls back to the server workspace default. */
  webSearchProvider?: WebSearchProviderId;
  /** Vault MCP connection ids; ensured (connected + discovered) on the target server at deploy time. */
  mcpConnectionConfigIds?: string[];
  /** Server-side MCP catalogue ids (OAuth); verified connected on the target server at deploy time. */
  mcpCatalogueIds?: string[];
  knowledgeBases?: StoredKnowledgeBase[];
  citationMode?: "none" | "document" | "link" | "detailed";
  sessionPolicy?: JsonObject;
  limits?: JsonObject;
  metadata?: JsonObject;
}

export interface StoredAgentProfile {
  id: string;
  revision: number;
  contentHash: string;
  title: string;
  description?: string;
  agent: StoredAgentConfig;
  credentials?: CredentialSlot[];
  requires?: FeatureRequirements;
  source: AgentProfileSource;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderConfigRecord {
  id: string;
  name: string;
  preset: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  maskedKey: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ToolKind = "echo" | "http" | "mcp" | "custom";

export interface ToolConfigRecord {
  id: string;
  name: string;
  kind: ToolKind;
  description?: string;
  url?: string;
  inputSchema: JsonObject;
  config?: JsonObject;
  requiredGrants?: string[];
  requiresApproval?: boolean;
  timeoutMs?: number;
  credentialNames: string[];
  maskedCredentials: Record<string, string | null>;
  hasCredentials: boolean;
  createdAt: string;
  updatedAt: string;
}

export type WebSearchProviderId = "tavily" | "brave" | "exa";

export interface WebSearchCredentialRecord {
  provider: WebSearchProviderId;
  hasApiKey: boolean;
  maskedKey: string | null;
  baseUrl: string;
}

export interface McpConnectionConfigRecord {
  id: string;
  name: string;
  serverUrl: string;
  transport: string;
  authType: string;
  catalogueId?: string;
  includeTools?: string[];
  risk?: string;
  hasToken: boolean;
  maskedToken: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProfileDeploymentRecord {
  id: string;
  profileId: string;
  revision: number;
  contentHash: string;
  connectionId: string;
  agentId: string;
  versionId?: string;
  version?: number;
  deploymentId?: string;
  knowledgeBaseIds?: string[];
  status: "deployed" | "failed";
  error?: string;
  deployedAt: string;
}

export type TransitionClassification =
  | "security_regression"
  | "regressed"
  | "borderline"
  | "improved"
  | "unchanged_pass"
  | "unchanged_fail"
  | "infra_only"
  | "added"
  | "removed";

export interface TaskTransition {
  taskId: string;
  title: string;
  classification: TransitionClassification;
  baselinePassed: number;
  baselineAttempts: number;
  candidatePassed: number;
  candidateAttempts: number;
  baselineRate: number;
  candidateRate: number;
  deltaPp: number;
  pValue?: number;
  ciLow?: number;
  ciHigh?: number;
  dimensions?: Partial<Record<EvalDimension, number>>;
  failureBuckets?: Partial<Record<FailureCategory, number>>;
}

export type ExperimentalVariable = "model" | "target" | "prompt" | "agent" | "platform";

/** Whether a comparison is controlled (only the declared variable differs). */
export interface ControlledComparison {
  controlled: boolean;
  variable?: ExperimentalVariable;
  label?: string;
  blockers: string[];
  sourceCaptureId?: string;
  incidentRef?: string;
}

export interface CostLatencySide {
  costUsd: number;
  latencyP50Ms: number;
  totalTokens: number;
}

export interface CostLatencyComparison {
  baseline: CostLatencySide;
  candidate: CostLatencySide;
  costDeltaUsd: number;
  latencyDeltaP50Ms: number;
}

export interface RegressionReport {
  baselineRunId: string;
  candidateRunId: string;
  generatedAt: string;
  comparabilityWarnings: string[];
  provenanceDiff: JsonObject;
  transitions: TaskTransition[];
  counts: Record<TransitionClassification, number>;
  dimensionDeltas: Partial<Record<EvalDimension, number>>;
  failureBucketDeltas: Partial<Record<FailureCategory, number>>;
  infraErrorCount: number;
  controlled?: ControlledComparison;
  missingPairs?: string[];
  changedDimensions?: EvalDimension[];
  costLatency?: CostLatencyComparison;
}

export interface TaskHygieneReport {
  profileId?: string;
  suiteId?: string;
  flaky: Array<{ taskId: string; runs: number; passRate: number; variance: number }>;
  chronicallyFailing: Array<{ taskId: string; runs: number; passRate: number }>;
  saturated: Array<{ taskId: string; runs: number; passRate: number }>;
}

export interface AtifArgumentChange {
  toolCallId: string;
  toolName: string;
  before?: JsonObject;
  after?: JsonObject;
}

export interface AtifTraceDiff {
  taskId: string;
  trial: number;
  baselineRunId: string;
  candidateRunId: string;
  classification: "identical" | "benign_alternate_path" | "behavioral_regression";
  stepDelta: number;
  toolCallDelta: number;
  toolErrorDelta: number;
  tokenDelta: number;
  latencyDeltaMs: number;
  costDeltaUsd: number;
  baselineToolSequence: string[];
  candidateToolSequence: string[];
  toolSequenceAdded: string[];
  toolSequenceRemoved: string[];
  firstDivergence?: { step: number; reason: string };
  argumentChanges: AtifArgumentChange[];
  observationChanges: Array<{ toolCallId: string; before?: string; after?: string }>;
  /** Source format/kind of each side when produced through the common v1.8/v2 view. */
  baselineSourceFormat?: string;
  candidateSourceFormat?: string;
  baselineSourceKind?: string;
  candidateSourceKind?: string;
  /** Cross-format, conversion-loss or incompatibility warnings for the comparison. */
  warnings?: string[];
}

export function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export * from "./atif.js";
export * from "./atif-v2.js";
export * from "./atif-v2-builder.js";
export { ATIF_V2_SCHEMA_SOURCES } from "./atif-v2-schemas.js";
export * from "./schema.js";
export * from "./engine.js";
export * from "./capabilities.js";
export * from "./policy.js";
export * from "./replay.js";
export * from "./lineage.js";
export * from "./qualification.js";
export * from "./environments.js";
export * from "./connections.js";
export * from "./release.js";
export * from "./verification.js";
export * from "./reliability.js";
export * from "./product-telemetry.js";
