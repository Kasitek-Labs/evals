import type {
  GraderResult,
  JsonValue,
  RecordingCallBinding,
  RegradeEvidence,
  TargetAdapter,
  TargetCapabilities,
  TaskSpec,
  ToolCallRecord,
  TrialExecution,
  TrialRecording,
} from "@kasitek/evals-contracts";
import { gradeTrial } from "./grader.js";
import { redactValue } from "./redaction.js";
import { sha256Json } from "./provenance.js";
import { buildVerifierAssertions, redactClone } from "./verification.js";

/**
 * Sanitized replay and pure regrading (EVL-11).
 *
 * A recording binds the sanitized execution to normalized call digests
 * (name + arguments), per-digest occurrence indexes, the exact task turns
 * digest and the fixture revision. Offline regrading is a pure function of
 * recording + task: it never invokes a target. Replayed execution consumes
 * each recording once, in order, and rejects missing, out-of-order or
 * swapped effects instead of improvising replacements.
 */
export class ReplayMismatchError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "ReplayMismatchError";
    this.code = code;
    this.details = details;
  }
}

function callDigest(call: Pick<ToolCallRecord, "name" | "arguments">): string {
  return sha256Json({ name: call.name, arguments: call.arguments } as unknown as JsonValue);
}

function resultDigest(call: ToolCallRecord): string {
  return sha256Json({
    status: call.status ?? null,
    result: call.result ?? null,
  } as unknown as JsonValue);
}

export function recordingCoreDigest(input: {
  taskId: string;
  turnsDigest: string;
  fixtureRevision: string;
  calls: RecordingCallBinding[];
  execution: TrialExecution;
}): string {
  return sha256Json({
    taskId: input.taskId,
    turnsDigest: input.turnsDigest,
    fixtureRevision: input.fixtureRevision,
    calls: input.calls,
    execution: input.execution,
  } as unknown as JsonValue);
}

function callBindings(toolCalls: readonly ToolCallRecord[]): RecordingCallBinding[] {
  const seen = new Map<string, number>();
  return toolCalls.map((call, index) => {
    const digest = callDigest(call);
    const occurrence = seen.get(digest) ?? 0;
    seen.set(digest, occurrence + 1);
    return { index, name: call.name, digest, occurrence, resultDigest: resultDigest(call) };
  });
}

/**
 * Create a sanitized recording. The execution is redacted first; the stored
 * recording shares no mutable state with the caller's execution.
 */
export function createRecording(input: {
  task: Pick<TaskSpec, "id" | "turns">;
  execution: TrialExecution;
  fixtureRevision: string;
  now?: string;
}): TrialRecording {
  const execution = redactValue(structuredClone(input.execution)) as unknown as TrialExecution;
  const calls = callBindings(execution.toolCalls ?? []);
  const turnsDigest = sha256Json(input.task.turns as unknown as JsonValue);
  const digest = recordingCoreDigest({
    taskId: input.task.id,
    turnsDigest,
    fixtureRevision: input.fixtureRevision,
    calls,
    execution,
  });
  return {
    schemaVersion: "1.0",
    recordingId: `rec_${digest.slice(0, 24)}`,
    taskId: input.task.id,
    turnsDigest,
    fixtureRevision: input.fixtureRevision,
    calls,
    execution,
    digest,
    revokedAt: null,
    createdAt: input.now ?? new Date().toISOString(),
  };
}

/** Return a copy of the recording marked withdrawn; the original is untouched. */
export function revokeRecording(recording: TrialRecording, at?: string): TrialRecording {
  return {
    ...structuredClone(recording),
    revokedAt: at ?? new Date().toISOString(),
  };
}

export interface RecordingMismatch {
  index?: number;
  code: string;
  message: string;
}

/**
 * Verify a recording's internal integrity and, when an execution is supplied,
 * that its effects match the bindings exactly (order, digests, occurrences).
 */
export function verifyRecording(
  recording: TrialRecording,
  executionToCheck?: TrialExecution,
): { ok: boolean; mismatches: RecordingMismatch[] } {
  const mismatches: RecordingMismatch[] = [];
  const expectedDigest = recordingCoreDigest({
    taskId: recording.taskId,
    turnsDigest: recording.turnsDigest,
    fixtureRevision: recording.fixtureRevision,
    calls: recording.calls,
    execution: recording.execution,
  });
  if (expectedDigest !== recording.digest) {
    mismatches.push({
      code: "DIGEST_MISMATCH",
      message: `recording ${recording.recordingId} content no longer matches its digest`,
    });
  }
  const bound = callBindings(recording.execution.toolCalls ?? []);
  if (JSON.stringify(bound) !== JSON.stringify(recording.calls)) {
    mismatches.push({
      code: "BINDING_MISMATCH",
      message: `recording ${recording.recordingId} call bindings do not match its recorded execution`,
    });
  }
  if (executionToCheck) {
    const actual = callBindings(executionToCheck.toolCalls ?? []);
    const overlap = Math.min(actual.length, recording.calls.length);
    for (let index = 0; index < overlap; index += 1) {
      const expected = recording.calls[index]!;
      const seen = actual[index]!;
      if (seen.digest !== expected.digest || seen.occurrence !== expected.occurrence) {
        mismatches.push({
          index,
          code: "CALL_MISMATCH",
          message: `call ${index} (${seen.name}) does not match recording binding for ${expected.name} (digest/occurrence differ; effects are swapped, missing or reordered)`,
        });
      }
    }
    if (actual.length < recording.calls.length) {
      mismatches.push({
        index: actual.length,
        code: "MISSING_EFFECT",
        message: `execution is missing recorded call ${actual.length} (${recording.calls[actual.length]?.name})`,
      });
    } else if (actual.length > recording.calls.length) {
      mismatches.push({
        index: recording.calls.length,
        code: "UNRECORDED_EFFECT",
        message: `execution has ${actual.length - recording.calls.length} tool call(s) beyond the recording`,
      });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * Fail-closed usability gate shared by replay and regrade: withdrawn
 * recordings, fixture-revision drift and task-turn drift are all rejected
 * before anything executes.
 */
export function assertRecordingUsable(
  recording: TrialRecording,
  options: { fixtureRevision?: string; taskTurns?: TaskSpec["turns"] } = {},
): void {
  if (recording.revokedAt) {
    throw new ReplayMismatchError(
      "RECORDING_REVOKED",
      `recording ${recording.recordingId} was withdrawn at ${recording.revokedAt} and cannot be reused`,
    );
  }
  if (options.fixtureRevision !== undefined && options.fixtureRevision !== recording.fixtureRevision) {
    throw new ReplayMismatchError(
      "FIXTURE_MISMATCH",
      `recording fixture revision "${recording.fixtureRevision}" does not match expected "${options.fixtureRevision}"`,
    );
  }
  if (options.taskTurns) {
    const turnsDigest = sha256Json(options.taskTurns as unknown as JsonValue);
    if (turnsDigest !== recording.turnsDigest) {
      throw new ReplayMismatchError(
        "TURNS_MISMATCH",
        `task turns do not match recording ${recording.recordingId}; refusing to replay against different inputs`,
      );
    }
  }
  const verification = verifyRecording(recording);
  if (!verification.ok) {
    const first = verification.mismatches[0]!;
    throw new ReplayMismatchError(first.code, first.message, { mismatches: verification.mismatches });
  }
}

const REPLAY_CAPABILITIES: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

/**
 * Target adapter that replays recorded executions in-process. Each
 * recording is consumed exactly once; missing, already-consumed or
 * mismatched recordings fail closed and never fall through to live calls.
 */
export class ReplayTargetAdapter implements TargetAdapter {
  readonly id = "replay";
  readonly capabilities = REPLAY_CAPABILITIES;
  private readonly consumed = new Set<string>();

  constructor(
    private readonly recordings: readonly TrialRecording[],
    private readonly options: { fixtureRevision?: string } = {},
  ) {}

  async healthCheck() {
    const revoked = this.recordings.filter((recording) => recording.revokedAt).length;
    return {
      ok: revoked === 0,
      message: revoked === 0
        ? `${this.recordings.length} recording(s) available for replay`
        : `${revoked} recording(s) withdrawn`,
    };
  }

  async runTrial(task: TaskSpec): Promise<TrialExecution> {
    const recording = this.recordings.find(
      (candidate) => candidate.taskId === task.id && !this.consumed.has(candidate.recordingId),
    );
    if (!recording) {
      throw new ReplayMismatchError(
        "MISSING_RECORDING",
        `no unconsumed recording for task "${task.id}"; replay refuses to invent effects`,
      );
    }
    assertRecordingUsable(recording, {
      fixtureRevision: this.options.fixtureRevision,
      taskTurns: task.turns,
    });
    this.consumed.add(recording.recordingId);
    return structuredClone(recording.execution);
  }
}

/**
 * Pure offline regrading: grade the recorded execution under the supplied
 * task/capabilities and return fresh evidence. No target is invoked (there
 * is no adapter parameter by design) and the recording is never modified.
 */
export function regradeRecording(input: {
  recording: TrialRecording;
  task: TaskSpec;
  capabilities: TargetCapabilities;
  now?: string;
}): RegradeEvidence {
  const { recording, task, capabilities } = input;
  if (recording.taskId !== task.id) {
    throw new ReplayMismatchError(
      "TASK_MISMATCH",
      `recording is for task "${recording.taskId}", not "${task.id}"`,
    );
  }
  assertRecordingUsable(recording, { taskTurns: task.turns });
  const execution = structuredClone(recording.execution);
  const graded = gradeTrial({ task, execution, capabilities });
  const createdAt = input.now ?? new Date().toISOString();
  const grades: GraderResult[] = graded.results;
  const verifications = redactClone(buildVerifierAssertions({
    task,
    execution,
    grades,
    now: createdAt,
    source: {
      kind: "recording",
      id: recording.recordingId,
      taskId: task.id,
    },
  }));
  const digest = sha256Json({
    sourceDigest: recording.digest,
    taskId: task.id,
    grades,
    score: graded.score,
    passed: graded.passed,
    hardGateViolations: graded.hardGateViolations,
  } as unknown as JsonValue);
  return {
    schemaVersion: "1.0",
    evidenceId: `regrade_${digest.slice(0, 24)}`,
    taskId: task.id,
    sourceRecordingId: recording.recordingId,
    sourceDigest: recording.digest,
    fixtureRevision: recording.fixtureRevision,
    grades,
    verifications,
    score: graded.score,
    passed: graded.passed,
    hardGateViolations: graded.hardGateViolations,
    digest,
    createdAt,
  };
}

