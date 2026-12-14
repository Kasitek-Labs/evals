import type {
  EnvironmentHandle,
  EnvironmentPrepareContext,
  GraderResult,
  GraderSpec,
  RunSummary,
  SuiteSpec,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TrialExecution,
  TrialResult,
} from "./index.js";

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
}

export interface CompileOptions {
  planId?: string;
  targetId?: string;
  selection?: PlanSelection;
  k?: number;
  budget?: PlanBudget;
  now?: string;
}

export interface PlanResult {
  ok: boolean;
  plan?: FrozenPlan;
  blockers: PlanBlocker[];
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
  onProgress?: (event: TrialProgressEvent) => void;
  infraRetries?: number;
}

export interface SummaryOptions {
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
}

export interface ComparisonTaskResult {
  runId: string;
  passed: number;
  attempts: number;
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
