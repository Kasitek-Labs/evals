export interface ProvisioningStep {
  name: string;
  status: "pending" | "running" | "complete" | "failed";
  message?: string;
  at?: string;
}

export interface Sandbox {
  id: string;
  product: string;
  status: string;
  profile: string;
  provisioningError: string | null;
  provisioningSteps: ProvisioningStep[];
  provisionedAt: string | null;
  runtime: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SandboxVersion {
  id: string;
  sandboxId: string;
  codeRevision: string;
  imageDigest: string;
  schemaVersion: string;
  migrationChecksum: string;
  configDigest: string;
  runtimeVersion: string;
  modelRoutesDigest: string;
  adapterVersions: Record<string, string>;
  createdAt: string;
  activatedAt: string;
  retiredAt: string | null;
}

export interface MountedSyncResult {
  version: SandboxVersion;
  schema: { version: string; latestMigration: string | null };
  agents: { active: number; retired: number };
  session: { organizationId: string; valid: true };
  models: { refreshed: number; warnings: string[] };
}

export interface ApiAgent {
  id: string;
  name: string;
  draftRevision: number;
  version: { id: string; number: number; createdAt: string } | null;
  agentRefId: string | null;
}

export interface WorkspaceRef {
  id: string;
  sandboxId: string;
  productWorkspaceId: string;
  label: string | null;
  createdAt: string;
}

export interface AgentRef {
  id: string;
  sandboxId: string;
  workspaceRefId: string;
  productAgentId: string;
  productVersionId: string;
  sourceIds: string[];
  compositionDigest: string;
  modelRoutesDigest: string;
  retiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type InteractiveSessionState =
  | "active"
  | "waiting_review"
  | "completed"
  | "failed"
  | "cancelled";

export interface InteractiveSession {
  id: string;
  sandboxId: string;
  workspaceRefId: string;
  agentRefId: string;
  productConversationId: string;
  firstTaskId: string;
  latestTaskId: string;
  state: InteractiveSessionState;
  turnCount: number;
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface InteractiveTurn {
  id: string;
  sessionId: string;
  productTaskId: string;
  sequence: number;
  inputDigest: string;
  outputDigest: string | null;
  state: InteractiveSessionState;
  createdAt: string;
  updatedAt: string;
}

export type OutcomeKind = "enquiry" | "booking" | "record";
export type OutcomeStatus = "submitted" | "completed" | "unknown";

export interface OutcomeRef {
  id: string;
  sandboxId: string;
  workspaceRefId: string;
  agentRefId: string;
  kind: OutcomeKind;
  productOutcomeId: string;
  productRecordId: string | null;
  status: OutcomeStatus;
  taskId: string | null;
  requestDigest: string;
  responseDigest: string;
  createdAt: string;
  updatedAt: string;
}

export interface SandboxSummary {
  sandbox: Sandbox;
  version: SandboxVersion | null;
  workspaceRefs: WorkspaceRef[];
  counts: {
    agents: number;
    sessions: number;
    outcomes: number;
  };
}

export interface SandboxPair {
  id: string;
  growthSandboxId: string;
  agentsSandboxId: string;
  createdAt: string;
}

export interface SandboxDetail extends SandboxSummary {
  agents: AgentRef[];
  sessions: InteractiveSession[];
  outcomes: OutcomeRef[];
  pair: SandboxPair | null;
}

export interface SessionSummary extends InteractiveSession {
  sandboxProduct: string;
}

export interface OutcomeSummary extends OutcomeRef {
  sandboxProduct: string;
}

export interface SessionDetail {
  session: InteractiveSession;
  turns: InteractiveTurn[];
}

export interface ServiceHealth {
  ok: boolean;
  service: string;
  version: string;
  controlPlane: {
    url: string;
    configured: boolean;
    reachable: boolean;
    status: string;
  };
}

export interface ProductAgent {
  refId: string;
  product: "agents" | "growth";
  productAgentId: string;
  productVersionId: string;
  workspaceRefId: string;
  name: string;
  description: string | null;
  avatar: string | null;
  ready: boolean;
  revision: string | null;
  model: { label: string; provider?: string; modelId?: string } | null;
  specialists: Array<{ id: string; name: string; state: string }>;
  source: "growth-feature" | "agents-agent";
}

export interface ProductChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  taskId: string | null;
  sources: Array<Record<string, unknown>>;
}

export interface ProductChatResult {
  session: InteractiveSession;
  turn: InteractiveTurn;
  messages: ProductChatMessage[];
  productTaskState: string;
}

export interface ProductActivityTask {
  id: string;
  state: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  elapsedMs?: number | null;
  workElapsedMs?: number | null;
  modelCalls?: number | null;
  toolCalls?: number | null;
  tokensUsed?: number | null;
  errorCode?: string | null;
  versionId?: string | null;
}

export interface ProductActivityOperation {
  operationId: string;
  kind: string;
  name: string;
  label?: string;
  category?: string;
  state: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  errorCode: string | null;
  accountedTokens: number | null;
  transport?: string | null;
  providerOperation?: string | null;
}

export interface ProductActivityEvent {
  sequence: string;
  kind: string;
  createdAt: string | null;
  payload?: Record<string, unknown>;
}

export interface ProductActivity {
  task: ProductActivityTask | null;
  operations: ProductActivityOperation[];
  events: ProductActivityEvent[];
  operationsNextCursor?: string | null;
  eventsNextCursor?: string | null;
}

export interface AgentModelOption {
  connectionId: string;
  connectionLabel?: string;
  modelId: string;
  label: string;
  provider: string;
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
  pricing: {
    currency: "USD";
    inputMicrosPerMillionTokens: number | null;
    outputMicrosPerMillionTokens: number | null;
  } | null;
}

export interface AgentModelCatalogue {
  current: { connectionId: string; modelId: string } | null;
  defaultModel: AgentModelOption | null;
  inherited: boolean;
  revision: number;
  models: AgentModelOption[];
}

export type AgentTargetType = "platform_assistant" | "business_agent";

export interface AgentProfileSpec {
  targetType: AgentTargetType;
  agentName: string;
  offering?: "customer-service";
  avatar?: string;
  model?: {
    providerId: string;
    connectionName: string;
    modelId: string;
  };
  configuration?: Record<string, unknown>;
  setup?: Record<string, unknown>;
  instructions: string;
  knowledge: {
    title: string;
    content: string;
    visibility?: "private" | "public";
  };
  responsibilities: Array<
    "answer-questions" | "customer-support" | "bookings" | "enquiries"
  >;
  website?: {
    allowedOrigins: string[];
  };
}

export interface AgentSetupStep {
  name: string;
  status: "pending" | "running" | "complete" | "failed";
  message?: string;
  at?: string;
}

export interface AgentSetupRun {
  id: string;
  sandboxId: string;
  profileVersionId: string;
  idempotencyKey: string;
  status: "pending" | "running" | "ready" | "failed";
  steps: AgentSetupStep[];
  result: Record<string, unknown>;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentProfile {
  id: string;
  sandboxId: string;
  workspaceRefId: string;
  name: string;
  targetType: AgentTargetType;
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentProfileVersion {
  id: string;
  profileId: string;
  version: number;
  spec: AgentProfileSpec;
  specDigest: string;
  createdAt: string;
}

export interface AgentProfileDetail extends AgentProfile {
  version: AgentProfileVersion;
  latestRun: AgentSetupRun | null;
}

export interface AgentTemplate {
  key: string;
  name: string;
  description: string;
  spec: AgentProfileSpec;
}

export interface EvalAgent {
  environmentId: string;
  environmentName: string;
  kind: "sandbox" | "api";
  product: string;
  agentRefId: string;
  name: string;
  versionId: string | null;
  versionNumber: number | null;
  ready: boolean;
}

export interface EvalGraderSpec {
  type: string;
  criterion?: string;
  value?: unknown;
  [key: string]: unknown;
}

export interface EvalCase {
  id: string;
  datasetVersionId: string;
  key: string;
  name: string;
  turns: string[];
  graders: EvalGraderSpec[];
  tags: string[];
  severity: "low" | "medium" | "high";
  createdAt: string;
}

export interface EvalDatasetVersion {
  id: string;
  datasetId: string;
  version: number;
  createdAt: string;
  cases: EvalCase[];
}

export interface EvalDataset {
  id: string;
  name: string;
  product: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  latestVersionId?: string | null;
  latestVersion?: number | null;
  caseCount?: number;
}

export interface EvalDatasetDetail extends EvalDataset {
  versions: EvalDatasetVersion[];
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

export interface EvalAttempt {
  id: string;
  runId: string;
  caseId: string;
  attempt: number;
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  conversationId: string | null;
  taskId: string | null;
  state: string | null;
  latencyMs: number | null;
  tokens: number | null;
  transcript: Array<{ id: string; role: "user" | "assistant"; text: string; createdAt: string; taskId: string | null }>;
  trace: { turns?: Array<{ task: Record<string, unknown> | null; operations: Array<Record<string, unknown>>; events: Array<Record<string, unknown>> }> } | null;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  caseKey: string;
  caseName: string;
  severity: string;
  tags: string[];
  turns: string[];
  graders: Array<{ type: string; [key: string]: unknown }>;
  grades: EvalGrade[];
}

export interface EvalRunSummary {
  cases: number;
  attempts: number;
  completed: number;
  failed: number;
  skipped: number;
  graded: number;
  passed: number;
  passRate: number | null;
  passAtK: number | null;
  passPowerK: number | null;
  latencyP50: number | null;
  latencyP95: number | null;
  tokens: number;
}

export interface EvalRun {
  id: string;
  batchId: string;
  datasetVersionId: string;
  sandboxId: string;
  agentRefId: string;
  k: number;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  manifest: Record<string, unknown>;
  baseline: boolean;
  judgeModel: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

export interface EvalRunDetail extends EvalRun {
  attempts: EvalAttempt[];
  summary: EvalRunSummary;
}

export interface EvalComparison {
  baselineRunId: string;
  candidateRunId: string;
  baseline: EvalRunSummary;
  candidate: EvalRunSummary;
  cases: Array<{
    caseKey: string;
    caseName: string;
    baseline: string;
    candidate: string;
    baselineJudgeScore: number | null;
    candidateJudgeScore: number | null;
    judgeDelta: number | null;
    status: "fixed" | "regressed" | "unchanged" | "new" | "missing";
  }>;
  fixed: number;
  regressed: number;
  unchanged: number;
  newCases: number;
  missingCases: number;
}

export interface JudgeModel {
  id: string;
  name: string;
  contextLength: number | null;
  promptPrice: string | null;
  completionPrice: string | null;
}

export interface JudgeCalibration {
  judgeGrades: Array<{
    gradeId: string;
    passed: boolean;
    score: number | null;
    review: EvalGradeReview | null;
  }>;
  reviewed: number;
  agreed: number;
  agreement: number | null;
}

export interface EvalPassRateInterval {
  low: number;
  high: number;
  confidence: 0.95;
}

export interface EvalCaseInsight {
  caseKey: string;
  caseName: string;
  severity: string;
  tags: string[];
  attempts: number;
  graded: number;
  passed: number;
  failed: number;
  passRate: number | null;
  passAtK: boolean | null;
  passPowerK: boolean | null;
  averageScore: number | null;
  averageLatencyMs: number | null;
  tokens: number;
  turns: number;
  toolCalls: number;
}

export interface EvalGraderInsight {
  criterion: string;
  graderType: string;
  passed: number;
  failed: number;
  averageScore: number | null;
  representativeFailure: string | null;
}

export interface EvalToolInsight {
  name: string;
  calls: number;
  failed: number;
}

export interface EvalFailureInsight {
  caseKey: string;
  caseName: string;
  attempt: number;
  attemptId: string;
  criterion: string;
  graderType: string;
  score: number | null;
  rationale: string | null;
  evidence: Record<string, unknown>;
}

export interface EvalRunInsights {
  summary: EvalRunSummary;
  outcomes: {
    casesPassed: number;
    casesTotal: number;
    attemptsPassed: number;
    attemptsGraded: number;
    averageScore: number | null;
    passRateInterval: EvalPassRateInterval | null;
  };
  totals: {
    turns: number;
    operations: number;
    toolCalls: number;
    modelCalls: number;
    failedOperations: number;
    events: number;
  };
  cases: EvalCaseInsight[];
  graders: EvalGraderInsight[];
  tools: EvalToolInsight[];
  failures: EvalFailureInsight[];
}

export interface EvalJobHistoryEntry {
  runId: string;
  batchId: string;
  status: string;
  k: number;
  createdAt: string;
  cases: number;
  attempts: number;
  passRate: number | null;
  passAtK: number | null;
  passPowerK: number | null;
}

export interface EvalJobHistory {
  total: number;
  jobs: EvalJobHistoryEntry[];
}

export interface EvalArtifactFile {
  path: string;
  size: number;
}

export interface EvalArtifactIndex {
  runId: string;
  jobName: string;
  directory: string;
  generatedAt: string | null;
  files: EvalArtifactFile[];
}
