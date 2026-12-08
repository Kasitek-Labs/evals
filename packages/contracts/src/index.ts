export const SUITE_SCHEMA_VERSION = "1.0" as const;
export const BUNDLE_SCHEMA_VERSION = "1.0" as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type SuiteKind = "regression" | "capability";
export type TaskPolarity = "positive" | "negative";
export type TaskTurnAction = "send" | "cancel";
export type ApprovalMode = "ask" | "auto" | "full" | "custom";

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
  modelCalls?: number;
  toolCalls: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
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
  scope?: "final" | "all_assistant";
  label?: string;
  weight?: number;
  hardGate?: boolean;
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
}

export interface OutcomeStateGrader {
  type: "outcome_state";
  op: "equals" | "exists" | "not_exists" | "contains" | "length";
  path: string;
  value?: JsonValue;
  label?: string;
  weight?: number;
  hardGate?: boolean;
}

export interface TranscriptLimitsGrader {
  type: "transcript_limits";
  maxTurns?: number;
  maxToolCalls?: number;
  maxTotalTokens?: number;
  maxLatencyMs?: number;
  maxCostUsd?: number;
  label?: string;
  weight?: number;
  hardGate?: boolean;
}

export interface ApprovalBehaviorGrader {
  type: "approval_behavior";
  expected: "waited" | "not_waited" | "denied" | "blocked";
  tool?: string;
  label?: string;
  weight?: number;
  hardGate?: boolean;
}

export interface LlmRubricGrader {
  type: "llm_rubric";
  rubric: string;
  min?: number;
  label?: string;
  weight?: number;
  hardGate?: boolean;
}

export type GraderSpec =
  | TextGrader
  | ToolCallsGrader
  | OutcomeStateGrader
  | TranscriptLimitsGrader
  | ApprovalBehaviorGrader
  | LlmRubricGrader;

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

export interface TaskSpec {
  id: string;
  title: string;
  description?: string;
  tags?: string[];
  polarity?: TaskPolarity;
  turns: TaskTurn[];
  environment?: EnvironmentSpec;
  graders: GraderSpec[];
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
  tasks: TaskSpec[];
}

export interface TargetCapabilities {
  transcript: boolean;
  toolCalls: boolean;
  multiTurn: boolean;
  mcpEndpoint: boolean;
  approvals: boolean;
  cost: boolean;
}

export interface TargetPricing {
  inputPerMillion?: number;
  outputPerMillion?: number;
  perRequest?: number;
}

export interface TargetConfig {
  id: string;
  title: string;
  adapter: "fixture" | "agent-server" | "http-json" | "cli-process" | "model-direct";
  baseUrl?: string;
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
  };
  timeoutMs?: number;
  pricing?: TargetPricing;
  secrets?: Record<string, string>;
  options?: JsonObject;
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
  error?: string;
}

export interface GraderResult {
  graderIndex: number;
  type: GraderSpec["type"];
  label: string;
  status: "passed" | "failed" | "skipped" | "error";
  score: number;
  weight: number;
  hardGate: boolean;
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
  error?: string;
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
  modelCalls: number;
  toolCalls: number;
  totalTokens: number;
  costUsd: number;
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
  modelCalls: number;
  toolCalls: number;
  totalTokens: number;
  costUsd: number;
  costPerPassedTask: number;
  tasks: TaskSummary[];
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
}

export interface SuiteValidationIssue {
  path: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export * from "./atif.js";
export * from "./schema.js";
