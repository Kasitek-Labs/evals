import type { GraderResult, TrialExecution } from "./index.js";
import type { VerifierAssertionResult } from "./verification.js";

/** One recorded tool call bound by normalized name+argument digest (EVL-11). */
export interface RecordingCallBinding {
  index: number;
  name: string;
  /** sha256 of canonical {name, arguments}. */
  digest: string;
  /** Occurrence count of this exact call digest before this index. */
  occurrence: number;
  /** sha256 of canonical {status, result} for the recorded outcome. */
  resultDigest: string;
}

/**
 * Sanitized recording of one trial, bound to the exact task turns and
 * fixture revision it was captured under. Revocation is lifecycle state
 * outside the content digest: a revoked recording can never be reused.
 */
export interface TrialRecording {
  schemaVersion: "1.0";
  recordingId: string;
  taskId: string;
  turnsDigest: string;
  fixtureRevision: string;
  calls: RecordingCallBinding[];
  execution: TrialExecution;
  digest: string;
  revokedAt?: string | null;
  createdAt: string;
}

/** New evidence produced by pure offline regrading; never mutates its source. */
export interface RegradeEvidence {
  schemaVersion: "1.0";
  evidenceId: string;
  taskId: string;
  sourceRecordingId: string;
  sourceDigest: string;
  fixtureRevision: string;
  grades: GraderResult[];
  /** Independent per-assertion verifier results from the recorded evidence. */
  verifications: VerifierAssertionResult[];
  score: number;
  passed: boolean;
  hardGateViolations: number;
  digest: string;
  createdAt: string;
}
