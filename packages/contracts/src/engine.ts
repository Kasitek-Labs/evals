import type {
  CoveragePolicy,
  ControlledComparison,
  DatasetRow,
  EvalDimension,
  ResultCoverage,
  ExecutionMode,
  HostPolicy,
  EnvironmentHandle,
  EnvironmentPrepareContext,
  GraderResult,
  GraderSpec,
  PlanWarning,
  RunSummary,
  SuiteSpec,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TrialExecution,
  TrialResult,
} from "./index.js";

/** Scoped, tool-free request handed to an injected rubric judge (EVL-16). */
export interface RubricJudgeRequest {
  rubric: string;
  rubricId?: string;
  rubricRevision?: string;
  /** Redacted target output, quoted as untrusted data. */
  output: string;
  transcriptDigest: string;
  signal?: AbortSignal;
}

export interface RubricJudgeResponse {
  score: number;
  label?: string;
  reason?: string;
  costUsd?: number;
  model?: string;
}

/** Injected async judge provider. Never given tools or host credentials. */
export interface RubricJudgeProvider {
  id: string;
  model: string;
  judge(request: RubricJudgeRequest): Promise<RubricJudgeResponse>;
}

export interface JudgeOptions {
  /** Bounded retries on provider failure. Default 0, max 2. */
  retries?: number;
  /** Per-attempt timeout. Default 30s. */
  timeoutMs?: number;
}

export interface RubricCalibrationCase {
  id: string;
  output: string;
  expectedLabel: "pass" | "fail";
}

export interface RubricQualificationPolicy {
  minCases?: number;
  minAgreementRate?: number;
  maxFalsePassRate?: number;
  maxScoreSpread?: number;
}

export interface RubricCaseJudgment {
  status: "passed" | "failed" | "error";
  score: number;
  costUsd: number;
}

export interface RubricCaseResult {
  id: string;
  expectedLabel: "pass" | "fail";
  judgments: RubricCaseJudgment[];
  agreed: boolean;
  falsePass: boolean;
  scoreSpread: number;
}

export interface RubricCalibrationReport {
  schemaVersion: "1.0";
  rubricId?: string;
  rubricRevision?: string;
  rubricDigest: string;
  judgeProviderId: string;
  judgeModel: string;
  generatedAt: string;
  repeats: number;
  cases: RubricCaseResult[];
  summary: {
    total: number;
    agreed: number;
    agreementRate: number;
    falsePassCases: number;
    falsePassJudgments: number;
    falsePassRate: number;
    meanScoreSpread: number;
    errorJudgments: number;
    totalCostUsd: number;
  };
  policy: Required<RubricQualificationPolicy>;
  qualified: boolean;
  reasons: string[];
  digest: string;
  qualification: RubricQualificationRecord;
}

export interface RubricQualificationRecord {
  schemaVersion: "1.0";
  rubricId?: string;
  rubricRevision?: string;
  rubricDigest: string;
  judgeProviderId: string;
  judgeModel: string;
  qualified: boolean;
  calibratedAt: string;
  reportDigest: string;
  policy: Required<RubricQualificationPolicy>;
}

/**
 * Host-supplied snapshot of a validated suite. The engine compiles a frozen
 * plan from this snapshot without touching a workspace, filesystem or database.
 */
export interface SuiteSnapshot {
  suite: SuiteSpec;
  suiteHash: string;
  capturedAt?: string;
}

export interface TrialKey {
  taskId: string;
  trial: number;
}

export interface PlanSelection {
  taskIds?: string[];
  tags?: string[];
  /** Restrict dataset-row expansion to these stable row ids (EVL-06). */
  rowIds?: string[];
}

/** A versioned dataset revision supplied to plan compilation (EVL-06). */
export interface DatasetAssetInput {
  name: string;
  version: string;
  digest?: string;
  rows: DatasetRow[];
}

/** An externally versioned grader supplied to plan compilation (EVL-06). */
export interface GraderRegistryEntry {
  id: string;
  revision?: string;
  digest?: string;
  spec: GraderSpec;
}

/** One expected logical trial in a frozen plan manifest (EVL-06). */
export interface PlanTrialEntry {
  trialId: string;
  taskId: string;
  baseTaskId: string;
  trial: number;
  datasetName?: string;
  datasetVersion?: string;
  datasetDigest?: string;
  rowId?: string;
  rowDigest?: string;
  graderDigests: string[];
}

export interface ResolvedDatasetRef {
  name: string;
  version: string;
  digest?: string;
  rowIds: string[];
}

export interface ResolvedGraderRef {
  id: string;
  revision?: string;
  digest: string;
}

export interface PlanBudget {
  maxCostUsd?: number;
  concurrency?: number;
  infraRetries?: number;
}

export interface PlanBlocker {
  path: string;
  code: string;
  message: string;
  remedy?: string;
}

/** Immutable execution plan produced by `EvaluationEngine.compile`. */
export interface FrozenPlan {
  schemaVersion: "1.0";
  planId: string;
  suiteId: string;
  suiteHash: string;
  suite: SuiteSpec;
  tasks: TaskSpec[];
  k: number;
  capabilities: TargetCapabilities;
  budget: PlanBudget;
  createdAt: string;
  targetId?: string;
  selection?: PlanSelection;
  /** Canonical digest over the resolved selection, rows and graders (EVL-06). */
  digest?: string;
  /** Every expected logical trial, identified before dispatch (EVL-06). */
  manifest?: PlanTrialEntry[];
  datasets?: ResolvedDatasetRef[];
  graders?: ResolvedGraderRef[];
  seed?: string;
  warnings?: PlanWarning[];
  mode?: ExecutionMode;
  hostPolicyName?: string;
}

export interface CompileOptions {
  planId?: string;
  targetId?: string;
  selection?: PlanSelection;
  k?: number;
  budget?: PlanBudget;
  now?: string;
  /** Versioned dataset revisions available for `datasetRef` resolution. */
  datasets?: DatasetAssetInput[];
  /** External grader registry available for `graderRefs` resolution. */
  graderRegistry?: GraderRegistryEntry[] | Record<string, GraderRegistryEntry | GraderSpec>;
  seed?: string;
  /** Run capability negotiation at compile time (default true, EVL-07). */
  negotiate?: boolean;
  /** Imported target descriptor validated against the host policy (EVL-09). */
  target?: TargetConfig;
  hostPolicy?: HostPolicy;
  /** Explicit plan mode; changing it always creates a new plan digest. */
  mode?: ExecutionMode;
}

export interface PlanResult {
  ok: boolean;
  plan?: FrozenPlan;
  blockers: PlanBlocker[];
  warnings: PlanWarning[];
}

export interface HostClock {
  now(): string;
}

/** Host-owned budget check evaluated before a trial is dispatched. */
export interface TrialBudgetCheck {
  allow(input: { planId: string; trial: TrialKey }): boolean | Promise<boolean>;
  record?(trial: TrialResult): void | Promise<void>;
}

/** Injectable environment resolver; the engine never constructs one itself. */
export interface EnvironmentResolver {
  prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle>;
}

export type TrialProgressEvent =
  | { type: "trial.started"; planId: string; runId: string; trialId: string; taskId: string; trial: number }
  | { type: "trial.done"; planId: string; runId: string; trial: TrialResult };

/** Where a completed, redacted trial is recorded. */
export interface EvidenceSink {
  recordTrial(trial: TrialResult): Promise<void> | void;
}

export interface TrialHost {
  runId: string;
  target: TargetConfig;
  targetAdapter: TargetAdapter;
  environmentResolver: EnvironmentResolver;
  evidenceSink: EvidenceSink;
  clock?: HostClock;
  signal?: AbortSignal;
  budget?: TrialBudgetCheck;
  /** Host-supplied redactor; defaults to the engine's built-in redaction. */
  redact?: (value: unknown) => unknown;
  /** Opt-in async rubric judge; absent means required rubrics cannot pass. */
  rubricJudge?: RubricJudgeProvider;
  judgeOptions?: JudgeOptions;
  /** Qualification record gating rubric judges (EVL-17). */
  qualification?: RubricQualificationRecord;
  onProgress?: (event: TrialProgressEvent) => void;
  infraRetries?: number;
}

export interface SummaryOptions {
  coveragePolicy?: CoveragePolicy;
  runId?: string;
  targetId?: string;
  startedAt?: string;
  completedAt?: string;
  status?: RunSummary["status"];
}

export interface ComparisonRunSummary {
  runId: string;
  targetId: string;
  passAt1: number;
  passAtK: number;
  passPowerK: number;
  meanScore: number;
  coverage?: ResultCoverage;
  costUsd?: number;
  latencyP50Ms?: number;
  totalTrials?: number;
}

export interface ComparisonTaskResult {
  runId: string;
  passed: number;
  attempts: number;
  missing?: boolean;
  passAtK: number;
  passPowerK: number;
  hardGateViolations: number;
}

export interface ComparisonTask {
  taskId: string;
  title: string;
  results: ComparisonTaskResult[];
}

export interface Comparison {
  runs: ComparisonRunSummary[];
  tasks: ComparisonTask[];
  missingPairs?: string[];
  changedDimensions?: EvalDimension[];
  controlled?: ControlledComparison;
}

/** Narrow, host-injected evaluation engine contract. */
export interface EvaluationEngine {
  compile(input: SuiteSnapshot, capabilities: TargetCapabilities, options?: CompileOptions): PlanResult;
  executeTrial(plan: FrozenPlan, trial: TrialKey, host: TrialHost): Promise<TrialResult>;
  summarize(plan: FrozenPlan, trials: TrialResult[], options?: SummaryOptions): RunSummary;
  compare(baseline: RunSummary, candidate: RunSummary): Comparison;
}

/** Narrow trial result produced by the engine; identical shape to TrialResult. */
export type TrialOutcome = TrialResult;

export type { GraderResult, GraderSpec, TrialExecution };
