import type {
  FrozenPlan,
  GraderResult,
  GraderSpec,
  JudgeOptions,
  RubricJudgeProvider,
  TargetAdapter,
  TargetCapabilities,
  TrialResult,
  RunSummary,
} from "@kasitek/evals-contracts";

export const HOST_ENGINE_VERSION = "0.2.0";

export interface HostedGrader {
  type: "contains" | "equals" | "regex";
  value?: string;
  ignoreCase?: boolean;
}

export interface HostedSuiteCase {
  id: string;
  title?: string;
  input: string;
  expected: string;
  grader?: HostedGrader;
}

export interface HostedSuite {
  id: string;
  name: string;
  version?: number;
  description?: string;
  cases: HostedSuiteCase[];
}

export interface HostedFixtureTargetConfig {
  variant: "good" | "broken";
  responses?: Record<string, string>;
}

export interface HostedHttpTargetConfig {
  url: string;
  method?: "POST" | "PUT";
  requestTemplate?: string;
  outputPath?: string;
  headers?: Record<string, string>;
  secretRef?: string;
  authHeader?: string;
  authPrefix?: string;
  timeoutMs?: number;
}

/**
 * Typed Nexus target binding: immutable agent revision pinned to a deployed
 * version. Credentials and the live server connection are resolved by the
 * host execution adapter from `connectionId`; no raw server key or mutable
 * "latest" alias is stored in the target snapshot.
 */
export interface HostedNexusTargetConfig {
  connectionId: string;
  agentId: string;
  versionId: string;
  deploymentId: string;
  model?: string;
  timeoutMs?: number;
  /** Optional safe snapshot of the connection base URL for display/private runners. */
  baseUrl?: string;
  agentName?: string;
  agentVersion?: number;
}

export interface HostedTarget {
  id: string;
  name: string;
  kind: "fixture" | "http-json" | "nexus";
  config: HostedFixtureTargetConfig | HostedHttpTargetConfig | HostedNexusTargetConfig;
}

export interface HostNetworkPolicy {
  allowHttpTargets: boolean;
  allowPrivateTargets: boolean;
  timeoutMs: number;
}

export type HostFetchLike = typeof fetch;
export type HostLookupLike = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

/** Network adapter injected into every outbound target execution. */
export interface HostNetworkAdapter {
  policy: HostNetworkPolicy;
  fetch: HostFetchLike;
  lookup: HostLookupLike;
}

/** Credential adapter injected into target execution; values never enter plans. */
export interface HostCredentialAdapter {
  resolve(reference: string): Promise<string | null>;
}

export interface HostEvidenceRecord {
  schemaVersion: "spectra.evidence.v1" | "spectra.evidence.v2";
  checksum?: string;
  engineVersion?: string;
  run?: unknown;
  trials?: unknown;
  [key: string]: unknown;
}

/** Storage adapter owns trial/evidence persistence outside the engine. */
export interface HostStorageAdapter {
  recordTrial(trial: TrialResult): Promise<void> | void;
  recordEvidence?(evidence: HostEvidenceRecord): Promise<void> | void;
  loadPlan?(planId: string): Promise<FrozenPlan | null> | FrozenPlan | null;
}

export interface HostExecutionDependencies {
  network: HostNetworkAdapter;
  credentials: HostCredentialAdapter;
}

/** Execution adapter creates the canonical TargetAdapter for a hosted target. */
export interface HostExecutionAdapter {
  createTargetAdapter(target: HostedTarget, deps: HostExecutionDependencies): TargetAdapter;
}

export interface HostRuntimeOptions {
  storage: HostStorageAdapter;
  network: HostNetworkAdapter;
  credentials: HostCredentialAdapter;
  execution?: HostExecutionAdapter;
  /** Optional host-supplied async rubric judge; providers are injected by the host. */
  rubricJudge?: RubricJudgeProvider;
  judgeOptions?: JudgeOptions;
}

export interface CompileHostedPlanInput {
  suite: HostedSuite;
  target: HostedTarget;
  planId?: string;
  k?: number;
  now?: string;
  budget?: { maxCostUsd?: number; concurrency?: number; infraRetries?: number };
  capabilities?: TargetCapabilities;
}

/** Additional redaction context for hosted execution evidence. */
export interface HostRedactionOptions {
  env?: Record<string, string | undefined>;
  extraSecrets?: string[];
}

export interface ExecuteHostedTrialInput {
  plan: FrozenPlan;
  runId: string;
  suite: HostedSuite;
  target: HostedTarget;
  taskId: string;
  trial: number;
  signal?: AbortSignal;
  now?: () => string;
  execution?: HostExecutionAdapter;
  /** Per-trial rubric judge override; falls back to runtime.rubricJudge. */
  rubricJudge?: RubricJudgeProvider;
  judgeOptions?: JudgeOptions;
  /** Resolved secrets to strip from persisted execution/trajectory/verifier evidence. */
  redaction?: HostRedactionOptions;
}

export interface HostedTrialOutcome {
  status: "passed" | "failed" | "error";
  actual: string | null;
  grades: Array<{ passed: boolean; message: string }>;
  passed: boolean;
  score: number;
  latencyMs: number;
  costUsd: number;
  error: string | null;
  canonical: TrialResult;
}

export interface HostedRunSnapshot {
  id: string;
  suiteId?: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  suiteVersion: number;
  passRate: number | null;
  passedCases?: number;
  completedCases?: number;
  suiteSnapshot: {
    id: string;
    name: string;
    version: number;
    cases: HostedSuiteCase[];
  };
  targetSnapshot: HostedTarget;
}

export interface HostedTrialRecord {
  caseId: string;
  caseTitle: string;
  input: string;
  expected: string;
  grader?: HostedGrader;
  status: "queued" | "running" | "passed" | "failed" | "error" | "cancelled";
  actual: string | null;
  error?: string | null;
}

export interface HostedComparisonInput {
  candidateRun: HostedRunSnapshot;
  candidateTrials: HostedTrialRecord[];
  baselineRun: HostedRunSnapshot | null;
  baselineTrials: HostedTrialRecord[];
}

export type HostedTrialStatus = "queued" | "running" | "passed" | "failed" | "error" | "cancelled";

export interface HostedCaseComparison {
  caseId: string;
  title: string;
  input: string;
  baselineStatus: HostedTrialStatus | "missing";
  candidateStatus: HostedTrialStatus | "missing";
  classification: "regressed" | "improved" | "unchanged_pass" | "unchanged_fail" | "added" | "removed" | "incompatible";
  explanation: string;
  expected: string;
  baselineActual: string | null;
  candidateActual: string | null;
}

export interface HostedRunComparison {
  runId: string;
  baselineRunId: string | null;
  suiteId: string;
  compatible: boolean;
  reasons: string[];
  summary: {
    total: number;
    passed: number;
    failed: number;
    regressed: number;
    improved: number;
    unchangedPass: number;
    unchangedFail: number;
    added: number;
    removed: number;
  };
  cases: HostedCaseComparison[];
  canonical: {
    engineVersion: string;
    fingerprint: string;
    baselineSummary: RunSummary | null;
    candidateSummary: RunSummary | null;
    controlled: boolean;
    blockers: string[];
  };
}

export interface HostedGraderSpecMapping {
  spec: GraderSpec;
  label: string;
}
