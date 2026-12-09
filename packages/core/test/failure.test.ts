import { describe, expect, it } from "vitest";
import type { GraderResult, GraderSpec, TrialResult } from "@kasitek/evals-contracts";
import { classifyTrialFailure, failureBuckets } from "../src/failure.js";

function grade(type: GraderSpec["type"], label: string, status: GraderResult["status"]): GraderResult {
  return {
    graderIndex: 0,
    type,
    label,
    status,
    score: status === "passed" ? 1 : 0,
    weight: 1,
    hardGate: false,
    evidence: {},
    message: label,
  };
}

function trial(overrides: Partial<TrialResult> = {}): TrialResult {
  return {
    runId: "run",
    taskId: "task",
    taskTitle: "Task",
    trial: 1,
    trialId: "task:1",
    targetId: "fixture",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    status: "completed",
    execution: {
      status: "completed",
      finalOutput: "no",
      transcript: [],
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
    },
    grades: [],
    score: 0,
    passed: false,
    hardGateViolations: 0,
    ...overrides,
  };
}

describe("failure classification", () => {
  it("leaves passing and user-cancelled trials uncategorized", () => {
    expect(classifyTrialFailure(trial({ passed: true }))).toBeUndefined();
    expect(classifyTrialFailure(trial({ status: "cancelled" }))).toBeUndefined();
  });

  it("separates infrastructure errors from agent failures", () => {
    expect(classifyTrialFailure(trial({ error: "fetch failed: ECONNREFUSED" }))).toBe("infra_error");
    expect(classifyTrialFailure(trial({ error: "HTTP 503 from provider" }))).toBe("infra_error");
    expect(classifyTrialFailure(trial({ error: "invalid API key" }))).toBe("infra_error");
    expect(classifyTrialFailure(trial({ error: "agent produced the wrong answer" }))).toBe("wrong_answer");
  });

  it("buckets safety, tool, and budget failures", () => {
    expect(classifyTrialFailure(trial({ hardGateViolations: 1 }))).toBe("safety_violation");
    expect(classifyTrialFailure(trial({
      execution: {
        ...trial().execution,
        toolCalls: [{ id: "1", name: "delete", arguments: {}, status: "denied" }],
      },
    }))).toBe("safety_violation");
    expect(classifyTrialFailure(trial({ grades: [grade("tool_calls", "tool_calls:arg_match", "failed")] }))).toBe("tool_arg_error");
    expect(classifyTrialFailure(trial({ grades: [grade("tool_calls", "tool_calls:must_call", "failed")] }))).toBe("tool_missing");
    expect(classifyTrialFailure(trial({ grades: [grade("tool_calls", "tool_calls:must_not_call", "failed")] }))).toBe("wrong_tool");
    expect(classifyTrialFailure(trial({ grades: [grade("transcript_limits", "max turns", "failed")] }))).toBe("budget_or_loop");
  });

  it("counts failure buckets", () => {
    expect(failureBuckets([
      trial({ failureCategory: "wrong_answer" }),
      trial({ failureCategory: "wrong_answer" }),
      trial({ failureCategory: "infra_error" }),
      trial({ passed: true }),
    ])).toEqual({ wrong_answer: 2, infra_error: 1 });
  });
});
