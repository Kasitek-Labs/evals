import type { EvalDimension, GraderResult } from "./index.js";

/**
 * Status of one independent verifier assertion. A verifier result is kept
 * separate from the agent execution: a passing final answer never implies a
 * passing assertion, and an unavailable check is never coerced to failure or
 * success.
 */
export type VerifierAssertionStatus = "passed" | "failed" | "inconclusive" | "skipped" | "error";

export type VerifierErrorCategory =
  | "assertion_failed"
  | "permission_denied"
  | "interrupted"
  | "unavailable_evidence"
  | "verifier_error"
  | "not_applicable";

export interface VerifierEvidenceRef {
  kind:
    | "trial"
    | "recording"
    | "transcript"
    | "final_output"
    | "tool_call"
    | "approval"
    | "effect"
    | "outcome"
    | "metrics"
    | "trajectory"
    | "artifact";
  /** Stable reference within the immutable evidence, e.g. `tool_call:c1:book`. */
  ref: string;
  /** Optional sha256 digest of the referenced observation. */
  digest?: string;
}

export interface VerifierAssertionResult {
  schemaVersion: "1.0";
  /** Stable identifier derived from the source evidence and grader spec. */
  assertionId: string;
  assertionIndex: number;
  label: string;
  verifier: {
    id: string;
    version: string;
    type: GraderResult["type"];
    graderIndex: number;
    /** Digest of the immutable grader definition used for this verdict. */
    specDigest: string;
  };
  status: VerifierAssertionStatus;
  /** Present for non-passing checks so failures are distinguishable from outages. */
  errorCategory?: VerifierErrorCategory;
  /** Expected condition from the grader definition. */
  expected: string;
  /** Observed value/condition from the immutable execution evidence. */
  actual: string;
  message: string;
  score: number;
  weight: number;
  hardGate: boolean;
  required: boolean;
  dimension?: EvalDimension;
  evidenceRefs: VerifierEvidenceRef[];
  /** Timestamp when this assertion result was produced (not execution time). */
  recordedAt: string;
  /** sha256 digest binding the spec, source evidence and observed condition. */
  evidenceDigest: string;
  source: {
    kind: "trial" | "recording";
    id?: string;
    taskId?: string;
    trialId?: string;
    runId?: string;
  };
}

/** Pure regrade result for a persisted trial; never mutates the source trial. */
export interface TrialRegradeEvidence {
  schemaVersion: "1.0";
  evidenceId: string;
  taskId: string;
  sourceTrialId: string;
  sourceRunId: string;
  sourceExecutionDigest: string;
  grades: GraderResult[];
  verifications: VerifierAssertionResult[];
  score: number;
  passed: boolean;
  hardGateViolations: number;
  digest: string;
  createdAt: string;
}
