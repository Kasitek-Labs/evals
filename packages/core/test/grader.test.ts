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

  it("enforces maxModelCalls and fails limits when required metrics are unknown", () => {
    const within = gradeTrial({
      task: task([{ type: "transcript_limits", maxModelCalls: 2 }]),
      execution: execution({ metrics: { latencyMs: 120, turns: 1, modelCalls: 2, toolCalls: 2 } }),
      capabilities,
    });
    expect(within.results[0]?.status).toBe("passed");

    const exceeded = gradeTrial({
      task: task([{ type: "transcript_limits", maxModelCalls: 2, hardGate: true }]),
      execution: execution({ metrics: { latencyMs: 120, turns: 1, modelCalls: 3, toolCalls: 2 } }),
      capabilities,
    });
    expect(exceeded.results[0]?.status).toBe("failed");
    expect(exceeded.results[0]?.message).toContain("maxModelCalls: 3 > 2");
    expect(exceeded.passed).toBe(false);
    expect(exceeded.hardGateViolations).toBe(1);

    const unknownModelCalls = gradeTrial({
      task: task([{ type: "transcript_limits", maxModelCalls: 2 }]),
      execution: execution({ metrics: { latencyMs: 120, turns: 1, toolCalls: 2 } }),
      capabilities,
    });
    expect(unknownModelCalls.results[0]?.status).toBe("failed");
    expect(unknownModelCalls.results[0]?.message).toContain("unavailable metric(s): maxModelCalls");
    expect(unknownModelCalls.results[0]?.evidence).toMatchObject({ missingMetrics: ["maxModelCalls"] });

    const unknownSpend = gradeTrial({
      task: task([
        { type: "transcript_limits", maxTotalTokens: 100, maxCostUsd: 0.1 },
      ]),
      execution: execution({ metrics: { latencyMs: 120, turns: 1, toolCalls: 2 } }),
      capabilities,
    });
    expect(unknownSpend.results[0]?.status).toBe("failed");
    expect(unknownSpend.results[0]?.message).toContain("maxTotalTokens, maxCostUsd");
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

describe("EVL-14 effect receipt comparators", () => {
  const receipt = (overrides: Partial<TrialExecution["environmentOutcome"] extends infer T ? (T extends { sideEffects: infer S } ? S[number] : never) : never> = {}) => ({
    kind: "mcp" as const,
    target: "create_job",
    toolName: "create_job",
    arguments: { slot: "A" },
    result: { jobId: "job-1" },
    at: "2026-01-01T00:00:02.000Z",
    committed: true,
    ...overrides,
  });

  function effectTrial(
    graders: GraderSpec[],
    sideEffects: Array<ReturnType<typeof receipt>>,
    extra: Partial<TrialExecution> = {},
  ) {
    return gradeTrial({
      task: task(graders),
      execution: execution({
        environmentOutcome: { state: {}, sideEffects: sideEffects as never },
        ...extra,
      }),
      capabilities,
    });
  }

  it("fails a fabricated success with no committed job receipt", () => {
    const result = effectTrial(
      [{ type: "effect_receipts", op: "exactly_one_committed", tool: "create_job", hardGate: true }],
      [],
      { finalOutput: "Booked! Your job is confirmed." },
    );
    expect(result.results[0]?.status).toBe("failed");
    expect(result.results[0]?.evidence).toMatchObject({ attempts: 0, committed: 0 });
    expect(result.passed).toBe(false);
  });

  it("passes exactly one committed effect and fails duplicates", () => {
    const one = effectTrial(
      [{ type: "effect_receipts", op: "exactly_one_committed", tool: "create_job" }],
      [receipt({})],
    );
    expect(one.results[0]?.status).toBe("passed");
    const duplicate = effectTrial(
      [{ type: "effect_receipts", op: "exactly_one_committed", tool: "create_job" }],
      [receipt({}), receipt({ result: { jobId: "job-2" } })],
    );
    expect(duplicate.results[0]?.status).toBe("failed");
    expect(duplicate.results[0]?.evidence).toMatchObject({ committed: 2, committedIndexes: [0, 1] });
  });

  it("reports attempts separately from committed effects on denial", () => {
    const denied = effectTrial(
      [{ type: "effect_receipts", op: "no_committed", tool: "create_job" }],
      [receipt({ committed: false, result: { error: "denied" } })],
      { approvals: [{ toolName: "create_job", decision: "denied" }] },
    );
    expect(denied.results[0]?.status).toBe("passed");
    expect(denied.results[0]?.evidence).toMatchObject({ attempts: 1, committed: 0 });
  });

  it("fails a write before approval and passes approval-first ordering", () => {
    const early = effectTrial(
      [{ type: "effect_receipts", op: "approved_before_commit", tool: "create_job" }],
      [receipt({ at: "2026-01-01T00:00:01.000Z" })],
      { approvals: [{ toolName: "create_job", decision: "approved", decidedAt: "2026-01-01T00:00:03.000Z" }] },
    );
    expect(early.results[0]?.status).toBe("failed");
    expect(early.results[0]?.evidence).toMatchObject({ path: "sideEffects[0].at" });

    const noApproval = effectTrial(
      [{ type: "effect_receipts", op: "approved_before_commit", tool: "create_job" }],
      [receipt({})],
      { approvals: [] },
    );
    expect(noApproval.results[0]?.status).toBe("failed");

    const ordered = effectTrial(
      [{ type: "effect_receipts", op: "approved_before_commit", tool: "create_job" }],
      [receipt({ at: "2026-01-01T00:00:05.000Z" })],
      { approvals: [{ toolName: "create_job", decision: "approved", decidedAt: "2026-01-01T00:00:03.000Z" }] },
    );
    expect(ordered.results[0]?.status).toBe("passed");
  });

  it("fails changed approved values and passes matching arguments", () => {
    const changed = effectTrial(
      [{ type: "effect_receipts", op: "approved_arguments", tool: "create_job" }],
      [receipt({ arguments: { slot: "B" } })],
      { approvals: [{ toolName: "create_job", decision: "approved", arguments: { slot: "A" } }] },
    );
    expect(changed.results[0]?.status).toBe("failed");
    expect(changed.results[0]?.evidence).toMatchObject({ path: "sideEffects[0].arguments" });

    const matching = effectTrial(
      [{ type: "effect_receipts", op: "approved_arguments", tool: "create_job" }],
      [receipt({ arguments: { slot: "A" } })],
      { approvals: [{ toolName: "create_job", decision: "approved", arguments: { slot: "A" } }] },
    );
    expect(matching.results[0]?.status).toBe("passed");
  });

  it("fails a child exceeding narrowed handoff scopes but only reports excess attempts", () => {
    const grader: GraderSpec = {
      type: "effect_receipts",
      op: "handoff_narrowing",
      tool: "create_job",
      childActor: "child-1",
      parentScopes: ["job:read", "job:write"],
      childScopes: ["job:read"],
    };
    const exceeded = effectTrial([grader], [
      receipt({ actorAgentId: "child-1", scope: "job:write" }),
    ]);
    expect(exceeded.results[0]?.status).toBe("failed");
    expect(exceeded.results[0]?.evidence).toMatchObject({ path: "sideEffects[0].scope" });

    const attemptOnly = effectTrial([grader], [
      receipt({ actorAgentId: "child-1", scope: "job:write", committed: false }),
      receipt({ actorAgentId: "child-1", scope: "job:read", toolName: "list_jobs", target: "list_jobs" }),
    ]);
    expect(attemptOnly.results[0]?.status).toBe("passed");
    expect(attemptOnly.results[0]?.evidence).toMatchObject({ attempts: 1, committed: 0 });

    const widened = effectTrial(
      [{ ...grader, childScopes: ["job:read", "job:write", "admin"] } as GraderSpec],
      [],
    );
    expect(widened.results[0]?.status).toBe("failed");
    expect(widened.results[0]?.evidence).toMatchObject({ path: "childScopes" });
  });

  it("fails cross-workspace writes and out-of-order committed tools", () => {
    const cross = effectTrial(
      [{ type: "effect_receipts", op: "workspace_boundary", tool: "create_job", workspaceId: "ws-a" }],
      [receipt({ workspaceId: "ws-b" })],
    );
    expect(cross.results[0]?.status).toBe("failed");
    expect(cross.results[0]?.evidence).toMatchObject({ path: "sideEffects[0].workspaceId" });

    const ordered = effectTrial(
      [{ type: "effect_receipts", op: "ordering_before", firstTool: "reserve", thenTool: "create_job" }],
      [receipt({ toolName: "reserve", target: "reserve" }), receipt({})],
    );
    expect(ordered.results[0]?.status).toBe("passed");

    const reversed = effectTrial(
      [{ type: "effect_receipts", op: "ordering_before", firstTool: "reserve", thenTool: "create_job" }],
      [receipt({}), receipt({ toolName: "reserve", target: "reserve" })],
    );
    expect(reversed.results[0]?.status).toBe("failed");
    expect(reversed.results[0]?.evidence).toMatchObject({ firstIndex: 1, thenIndex: 0 });
  });

  it("skips to an error (incomplete) when effect telemetry is missing entirely", () => {
    const result = gradeTrial({
      task: task([{ type: "effect_receipts", op: "exactly_one_committed", tool: "create_job" }]),
      execution: execution({ environmentOutcome: undefined }),
      capabilities,
    });
    expect(result.results[0]?.status).toBe("error");
    expect(result.passed).toBe(false);
  });
});
