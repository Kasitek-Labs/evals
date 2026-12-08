import { describe, expect, it } from "vitest";
import {
  ATIF_SCHEMA_VERSION,
  isAtifTrajectory,
  normalizeToAtifTrajectory,
  validateAtifTrajectory,
  type TrajectoryStep,
} from "@kasitek/evals-contracts";

describe("ATIF-v1.8 trajectory contracts", () => {
  it("normalizes legacy flat trajectory steps into grouped ATIF-v1.8 steps", () => {
    const legacy: TrajectoryStep[] = [
      { type: "message", role: "user", content: "What is the warranty period?" },
      { type: "model_call", status: "completed", name: "model" },
      {
        type: "tool_call",
        callId: "call_1",
        name: "search_knowledge",
        arguments: { query: "warranty", limit: 5 },
        status: "ok",
        result: { outcome: "no_evidence", snippets: [] },
      },
      { type: "model_call", status: "completed", name: "model" },
      {
        type: "tool_call",
        callId: "call_2",
        name: "search_knowledge",
        arguments: { query: "warranty", limit: 10 },
        status: "error",
        result: { error: "Invalid tool arguments" },
      },
      { type: "message", role: "assistant", content: "I don't have warranty policy information." },
    ];

    const atif = normalizeToAtifTrajectory(legacy, {
      agent: { name: "faq-agent", model_name: "deepseek-chat" },
      sessionId: "sess-1",
      trajectoryId: "run-1:unknown-policy:1",
      metrics: { latencyMs: 1200, turns: 1, modelCalls: 2, toolCalls: 2, totalTokens: 500 },
    });

    expect(isAtifTrajectory(atif)).toBe(true);
    expect(atif.schema_version).toBe(ATIF_SCHEMA_VERSION);
    expect(validateAtifTrajectory(atif)).toEqual([]);
    expect(atif.steps).toHaveLength(4);
    expect(atif.steps[0]).toMatchObject({ step_id: 1, source: "user", message: "What is the warranty period?" });
    expect(atif.steps[1]).toMatchObject({
      step_id: 2,
      source: "agent",
      tool_calls: [{ tool_call_id: "call_1", function_name: "search_knowledge" }],
    });
    expect(atif.steps[1]?.observation?.results[0]?.source_call_id).toBe("call_1");
    expect(atif.steps[2]?.observation?.results[0]?.extra?.status).toBe("error");
    expect(atif.steps[3]).toMatchObject({
      step_id: 4,
      source: "agent",
      message: "I don't have warranty policy information.",
    });
    expect(atif.final_metrics?.total_steps).toBe(4);
  });

  it("flags invalid ATIF trajectories", () => {
    const issues = validateAtifTrajectory({
      schema_version: "ATIF-v1.8",
      agent: { name: "test" },
      steps: [
        { step_id: 2, source: "user", tool_calls: [{ tool_call_id: "c1", function_name: "x", arguments: {} }] },
      ],
    });
    expect(issues.some((issue) => issue.path.includes("step_id"))).toBe(true);
    expect(issues.some((issue) => issue.path.includes("tool_calls"))).toBe(true);
  });
});
