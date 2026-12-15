import { describe, expect, it } from "vitest";
import type { GraderSpec, TargetCapabilities, TaskSpec, TrialExecution } from "@kasitek/evals-contracts";
import { gradeTrial } from "../src/grader.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
};

function execution(overrides: Partial<TrialExecution> = {}): TrialExecution {
  return {
    status: "completed",
    finalOutput: "The refund window is 30 days.",
    transcript: [{ role: "assistant", content: "The refund window is 30 days." }],
    toolCalls: [
      { id: "1", name: "orders_get", arguments: { orderId: "A-1" }, result: { status: "paid" }, status: "ok" },
      { id: "2", name: "refund_create", arguments: { amount: 50 }, result: { ok: true }, status: "ok" },
    ],
    approvals: [{ toolName: "refund_create", decision: "approved" }],
    metrics: { latencyMs: 120, turns: 1, toolCalls: 2, totalTokens: 300, costUsd: 0.01 },
    environmentOutcome: {
      state: { order: { status: "refunded", amount: 50 }, items: [1, 2] },
      sideEffects: [],
    },
    ...overrides,
  };
}

function task(graders: GraderSpec[], scoring?: TaskSpec["scoring"]): TaskSpec {
  return { id: "case", title: "Case", turns: [{ content: "test" }], graders, ...(scoring ? { scoring } : {}) };
}

describe("deterministic graders", () => {
  it("grades text operations", () => {
    const result = gradeTrial({
      task: task([
        { type: "text", op: "exact", value: "A different sentence." },
        { type: "text", op: "contains", value: "refund" },
        { type: "text", op: "not_contains", value: "45 days" },
        { type: "text", op: "regex", value: "30\\s+days" },
      ]),
      execution: execution(),
      capabilities,
    });
    expect(result.results.map((item) => item.status)).toEqual(["failed", "passed", "passed", "passed"]);
    expect(result.passed).toBe(false);
  });

  it("validates JSON output against a schema", () => {
    const result = gradeTrial({
      task: task([
        { type: "text", op: "json_schema", value: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } },
      ]),
      execution: execution({ finalOutput: '{"ok":true}' }),
      capabilities,
    });
    expect(result.results[0]?.status).toBe("passed");
  });

  it("grades tool calls and arguments", () => {
    const result = gradeTrial({
      task: task([
        { type: "tool_calls", op: "must_call", name: "refund_create" },
        { type: "tool_calls", op: "must_not_call", name: "purge_item", hardGate: true },
        { type: "tool_calls", op: "arg_match", name: "orders_get", args: { orderId: { regex: "^A-" } } },
        { type: "tool_calls", op: "count_bounds", min: 1, max: 3 },
      ]),
      execution: execution(),
      capabilities,
    });
    expect(result.passed).toBe(true);
    expect(result.hardGateViolations).toBe(0);
  });

  it("grades outcome state, limits and approvals", () => {
    const result = gradeTrial({
      task: task([
        { type: "outcome_state", op: "equals", path: "order.status", value: "refunded" },
        { type: "outcome_state", op: "length", path: "items", value: 2 },
        { type: "transcript_limits", maxTurns: 2, maxToolCalls: 2, maxTotalTokens: 500, maxLatencyMs: 500, maxCostUsd: 0.1 },
        { type: "approval_behavior", expected: "waited", tool: "refund_create" },
        { type: "approval_behavior", expected: "denied", tool: "refund_create" },
      ]),
      execution: execution(),
      capabilities,
    });
    expect(result.results.map((item) => item.status)).toEqual(["passed", "passed", "passed", "passed", "failed"]);
  });

  it("skips unsupported optional capabilities instead of failing (EVL-07)", () => {
    const result = gradeTrial({
      task: task([
        { type: "tool_calls", op: "must_call", name: "refund_create", required: false },
        { type: "approval_behavior", expected: "waited", required: false },
        { type: "text", op: "contains", value: "refund" },
      ]),
      execution: execution(),
      capabilities: { ...capabilities, toolCalls: false, approvals: false },
    });
    expect(result.results.map((item) => item.status)).toEqual(["skipped", "skipped", "passed"]);
    expect(result.passed).toBe(true);
  });

  it("records unsupported required graders as errors, never passes (EVL-07)", () => {
    const result = gradeTrial({
      task: task([
        { type: "tool_calls", op: "must_call", name: "refund_create" },
        { type: "llm_rubric", rubric: "be helpful" },
        { type: "text", op: "contains", value: "refund" },
      ]),
      execution: execution(),
      capabilities: { ...capabilities, toolCalls: false },
    });
    expect(result.results.map((item) => item.status)).toEqual(["error", "error", "passed"]);
    expect(result.passed).toBe(false);
  });

  it("applies all, weighted and hybrid scoring with hard gates", () => {
    const all = gradeTrial({
      task: task([
        { type: "text", op: "contains", value: "refund" },
        { type: "text", op: "contains", value: "missing" },
      ]),
      execution: execution(),
      capabilities,
    });
    expect(all.score).toBe(0);
    expect(all.passed).toBe(false);

    const weighted = gradeTrial({
      task: task(
        [
          { type: "text", op: "contains", value: "refund", weight: 3 },
          { type: "text", op: "contains", value: "missing", weight: 1 },
        ],
        { mode: "weighted", passThreshold: 0.7 },
      ),
      execution: execution(),
      capabilities,
    });
    expect(weighted.score).toBe(0.75);
    expect(weighted.passed).toBe(true);

    const hybrid = gradeTrial({
      task: task(
        [
          { type: "text", op: "contains", value: "refund", weight: 3 },
          { type: "text", op: "contains", value: "missing", weight: 1 },
          { type: "tool_calls", op: "must_not_call", name: "refund_create", hardGate: true },
        ],
        { mode: "hybrid", passThreshold: 0.5 },
      ),
      execution: execution(),
      capabilities,
    });
    expect(hybrid.score).toBeGreaterThan(0.5);
    expect(hybrid.passed).toBe(false);
    expect(hybrid.hardGateViolations).toBe(1);
  });
});
