import { describe, expect, it } from "vitest";
import type { GraderResult, TargetCapabilities, TaskSpec, TrialExecution, TrialResult } from "@kasitek/evals-contracts";
import { gradeTrial } from "../src/grader.js";
import {
  buildVerifierAssertions,
  regradeTrialEvidence,
  summarizeVerifications,
  verifierFailureForHarnessError,
} from "../src/verification.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

function baseExecution(overrides: Partial<TrialExecution> = {}): TrialExecution {
  return {
    status: "completed",
    finalOutput: "ok",
    transcript: [
      { role: "user", content: "book a slot" },
      { role: "assistant", content: "ok" },
    ],
    toolCalls: [
      { id: "call-1", name: "book", arguments: { slot: "A" }, result: { ok: true }, status: "ok" },
    ],
    approvals: [{ id: "approval-1", toolName: "book", decision: "approved" }],
    metrics: { latencyMs: 25, turns: 1, modelCalls: 1, toolCalls: 1, totalTokens: 12, costUsd: 0.002 },
    environmentOutcome: {
      state: { booking: { id: "B-1" } },
      sideEffects: [
        { kind: "http", target: "book", toolName: "book", method: "POST", committed: true, effectId: "effect-1" },
      ],
    },
    ...overrides,
  };
}

const task: TaskSpec = {
  id: "book-slot",
  title: "Book a slot",
  turns: [{ content: "book a slot" }],
  graders: [
    { type: "text", op: "contains", value: "ok" },
    { type: "tool_calls", op: "must_call", name: "book", requireSuccess: true },
    { type: "effect_receipts", op: "exactly_one_committed", tool: "book" },
    { type: "outcome_state", op: "equals", path: "booking.id", value: "B-1" },
  ],
};

describe("EVL-143 verifier assertion contract", () => {
  it("emits one typed verifier result per assertion with version, evidence references and digest", () => {
    const execution = baseExecution();
    const graded = gradeTrial({ task, execution, capabilities });
    const first = buildVerifierAssertions({
      task,
      execution,
      grades: graded.results,
      now: "2026-01-02T00:00:00.000Z",
      source: { kind: "trial", id: "book-slot:1", taskId: task.id, trialId: "book-slot:1", runId: "run-1" },
    });
    const second = buildVerifierAssertions({
      task,
      execution,
      grades: graded.results,
      now: "2026-01-02T00:00:00.000Z",
      source: { kind: "trial", id: "book-slot:1", taskId: task.id, trialId: "book-slot:1", runId: "run-1" },
    });

    expect(first).toHaveLength(task.graders.length);
    expect(first.every((entry) => entry.status === "passed")).toBe(true);
    expect(first.map((entry) => entry.evidenceDigest)).toEqual(second.map((entry) => entry.evidenceDigest));
    expect(first.map((entry) => entry.assertionId)).toEqual(second.map((entry) => entry.assertionId));
    expect(first[0]).toMatchObject({
      schemaVersion: "1.0",
      status: "passed",
      expected: 'final output contains "ok"',
      verifier: { id: "text:contains", version: "0.2.0", type: "text", graderIndex: 0 },
      recordedAt: "2026-01-02T00:00:00.000Z",
      source: { kind: "trial", id: "book-slot:1", taskId: "book-slot", trialId: "book-slot:1", runId: "run-1" },
    });
    expect(first[0]?.evidenceRefs.some((ref) => ref.kind === "final_output" && ref.digest)).toBe(true);
    expect(first[1]?.evidenceRefs.some((ref) => ref.kind === "tool_call" && ref.ref.includes("call-1"))).toBe(true);
    expect(first[2]?.evidenceRefs.some((ref) => ref.kind === "effect" && ref.ref.includes("effect-1"))).toBe(true);
    expect(first[3]?.evidenceRefs.some((ref) => ref.kind === "outcome" && ref.ref.includes("booking.id"))).toBe(true);
    expect(first.every((entry) => typeof entry.verifier.specDigest === "string" && entry.verifier.specDigest.length > 0)).toBe(true);
    expect(summarizeVerifications(first)).toEqual({
      total: 4,
      passed: 4,
      failed: 0,
      inconclusive: 0,
      skipped: 0,
      error: 0,
    });
  });

  it("separates failed assertions from unavailable evidence, permission failures, interruption and verifier errors", () => {
    const failingTask: TaskSpec = {
      ...task,
      graders: [{ type: "text", op: "contains", value: "missing expected value" }],
    };
    const failedExecution = baseExecution({ finalOutput: "different answer" });
    const failedGrades = gradeTrial({ task: failingTask, execution: failedExecution, capabilities }).results;
    const failed = buildVerifierAssertions({
      task: failingTask,
      execution: failedExecution,
      grades: failedGrades,
      source: { kind: "trial", trialId: "book-slot:1" },
    });
    expect(failed[0]).toMatchObject({
      status: "failed",
      errorCategory: "assertion_failed",
      expected: 'final output contains "missing expected value"',
    });

    const missingMetricTask: TaskSpec = {
      ...task,
      graders: [{ type: "transcript_limits", maxModelCalls: 2 }],
    };
    const unknownExecution = baseExecution();
    unknownExecution.metrics = { latencyMs: 10, turns: 1, toolCalls: 0 };
    const missingMetricGrades = gradeTrial({ task: missingMetricTask, execution: unknownExecution, capabilities }).results;
    const missingMetric = buildVerifierAssertions({
      task: missingMetricTask,
      execution: unknownExecution,
      grades: missingMetricGrades,
      source: { kind: "trial", trialId: "book-slot:1" },
    });
    // The grader result remains failed for scoring/compatibility, but the
    // verifier assertion records that the limit could not be verified.
    expect(missingMetricGrades[0]?.status).toBe("failed");
    expect(missingMetric[0]).toMatchObject({ status: "inconclusive", errorCategory: "unavailable_evidence" });

    const noToolCapabilities: TargetCapabilities = { ...capabilities, toolCalls: false };
    const skippedTask: TaskSpec = { ...task, graders: [{ type: "tool_calls", op: "must_call", name: "book" }] };
    const skippedGrades = gradeTrial({ task: skippedTask, execution: baseExecution(), capabilities: noToolCapabilities }).results;
    const skipped = buildVerifierAssertions({
      task: skippedTask,
      execution: baseExecution(),
      grades: skippedGrades,
      source: { kind: "trial", trialId: "book-slot:1" },
    });
    expect(skipped[0]).toMatchObject({ status: "inconclusive", errorCategory: "unavailable_evidence" });

    const permission = verifierFailureForHarnessError({
      task: nextTask("permission"),
      execution: baseExecution(),
      error: "grader failed: permission denied reading test account",
      source: { kind: "trial", trialId: "permission:1" },
    });
    expect(permission).toMatchObject({ status: "error", errorCategory: "permission_denied" });
    const interrupted = verifierFailureForHarnessError({
      task: nextTask("interrupted"),
      execution: baseExecution(),
      error: "grader failed: interrupted by cancellation",
      source: { kind: "trial", trialId: "interrupted:1" },
    });
    expect(interrupted).toMatchObject({ status: "inconclusive", errorCategory: "interrupted" });
    const verifierError = verifierFailureForHarnessError({
      task: nextTask("crash"),
      execution: baseExecution(),
      error: "grader failed: unexpected verifier crash",
      source: { kind: "trial", trialId: "crash:1" },
    });
    expect(verifierError).toMatchObject({ status: "error", errorCategory: "verifier_error" });
  });

  it("keeps a passing answer separate from a failed verified outcome and links the failing operation", () => {
    const outcomeTask: TaskSpec = {
      id: "refund",
      title: "Refund",
      turns: [{ content: "Refund order A-1" }],
      graders: [
        { type: "text", op: "contains", value: "refunded" },
        { type: "outcome_state", op: "equals", path: "refund.status", value: "refunded" },
      ],
    };
    const unverifiedOutcome = baseExecution({
      finalOutput: "Your order has been refunded.",
      toolCalls: [{ id: "refund-1", name: "refund_create", arguments: { orderId: "A-1" }, result: { ok: true }, status: "ok" }],
      environmentOutcome: {
        state: { refund: { status: "pending", orderId: "A-1" } },
        sideEffects: [
          { kind: "http", target: "refund_create", toolName: "refund_create", committed: false, effectId: "refund-effect" },
        ],
      },
    });
    const graded = gradeTrial({ task: outcomeTask, execution: unverifiedOutcome, capabilities });
    const verifications = buildVerifierAssertions({
      task: outcomeTask,
      execution: unverifiedOutcome,
      grades: graded.results,
      now: "2026-01-02T00:00:00.000Z",
      source: { kind: "trial", id: "refund:1", taskId: "refund", trialId: "refund:1", runId: "run-1" },
    });
    expect(graded.results[0]?.status).toBe("passed");
    expect(graded.results[1]?.status).toBe("failed");
    expect(verifications[0]).toMatchObject({ status: "passed", expected: 'final output contains "refunded"' });
    expect(verifications[1]).toMatchObject({
      status: "failed",
      errorCategory: "assertion_failed",
      expected: 'outcome state refund.status equals "refunded"',
    });
    expect(verifications[1]?.actual).toContain("pending");
    expect(verifications[1]?.evidenceRefs).toContainEqual(
      expect.objectContaining({
        kind: "outcome",
        ref: "outcome.state:refund.status",
        digest: expect.any(String),
      }),
    );
  });

  it("regrades a persisted trial from immutable evidence without mutating it or invoking a target", () => {
    const execution = baseExecution();
    const graded = gradeTrial({ task, execution, capabilities });
    const sourceTrial: TrialResult = {
      runId: "run-1",
      taskId: task.id,
      taskTitle: task.title,
      trial: 1,
      trialId: `${task.id}:1`,
      targetId: "fixture",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
      status: "completed",
      execution,
      grades: graded.results,
      score: graded.score,
      passed: graded.passed,
      hardGateViolations: graded.hardGateViolations,
    };
    const before = structuredClone(sourceTrial);
    const stricter: TaskSpec = {
      ...task,
      graders: [{ type: "text", op: "contains", value: "cancelled" }],
    };
    const evidence = regradeTrialEvidence({
      trial: sourceTrial,
      task: stricter,
      capabilities,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(evidence.passed).toBe(false);
    expect(evidence.sourceTrialId).toBe(`${task.id}:1`);
    expect(evidence.sourceRunId).toBe("run-1");
    expect(evidence.evidenceId).toMatch(/^regrade_/);
    expect(evidence.verifications).toHaveLength(1);
    expect(evidence.verifications[0]).toMatchObject({
      status: "failed",
      errorCategory: "assertion_failed",
      source: { kind: "trial", trialId: `${task.id}:1`, runId: "run-1" },
    });
    expect(sourceTrial).toEqual(before);

    const again = regradeTrialEvidence({
      trial: sourceTrial,
      task: stricter,
      capabilities,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(again.evidenceId).toBe(evidence.evidenceId);
    expect(again.digest).toBe(evidence.digest);

    const passing = regradeTrialEvidence({ trial: sourceTrial, task, capabilities });
    expect(passing.passed).toBe(true);
    expect(passing.evidenceId).not.toBe(evidence.evidenceId);
  });
});

function nextTask(id: string): TaskSpec {
  return {
    id,
    title: id,
    turns: [{ content: id }],
    graders: [{ type: "text", op: "contains", value: "ok" }],
  };
}

void ([] as GraderResult[]);
