import { describe, expect, it } from "vitest";
import type { AtifStep, AtifTrajectory } from "@kasitek/evals-contracts";
import { diffAtifTrajectories } from "../src/trace-diff.js";

function call(id: string, name: string, args: Record<string, string> = {}) {
  return { tool_call_id: id, function_name: name, arguments: args };
}

function step(
  id: number,
  calls: ReturnType<typeof call>[],
  observations: Array<{ id: string; status?: "ok" | "error" | "denied"; content?: string }>,
): AtifStep {
  return {
    step_id: id,
    source: "assistant",
    ...(calls.length > 0 ? { tool_calls: calls } : {}),
    ...(observations.length > 0
      ? {
        observation: {
          results: observations.map((observation) => ({
            source_call_id: observation.id,
            content: observation.content ?? "ok",
            ...(observation.status ? { extra: { status: observation.status } } : {}),
          })),
        },
      }
      : {}),
  };
}

function trajectory(steps: AtifStep[], tokens = 100, cost = 0.01): AtifTrajectory {
  return {
    schema_version: "ATIF-v1.8",
    agent: { name: "fixture" },
    steps,
    final_metrics: {
      total_prompt_tokens: tokens / 2,
      total_completion_tokens: tokens / 2,
      total_cost_usd: cost,
    },
  };
}

const options = {
  taskId: "task",
  trial: 1,
  baselineRunId: "base",
  candidateRunId: "candidate",
};

describe("diffAtifTrajectories", () => {
  it("reports identical trajectories", () => {
    const baseline = trajectory([step(0, [call("1", "read")], [{ id: "1", content: "contents" }])]);
    const candidate = trajectory([step(0, [call("1", "read")], [{ id: "1", content: "contents" }])]);
    const diff = diffAtifTrajectories(baseline, candidate, options);
    expect(diff.classification).toBe("identical");
    expect(diff.stepDelta).toBe(0);
    expect(diff.toolCallDelta).toBe(0);
    expect(diff.toolErrorDelta).toBe(0);
    expect(diff.tokenDelta).toBe(0);
    expect(diff.firstDivergence).toBeUndefined();
    expect(diff.argumentChanges).toHaveLength(0);
    expect(diff.observationChanges).toHaveLength(0);
  });

  it("treats a passing alternate path as benign", () => {
    const baseline = trajectory([
      step(0, [call("1", "search")], [{ id: "1", content: "result" }]),
      step(1, [call("2", "read")], [{ id: "2", content: "contents" }]),
    ]);
    const candidate = trajectory([
      step(0, [call("1", "search")], [{ id: "1", content: "result" }]),
      step(1, [call("2", "lookup")], [{ id: "2", content: "index" }]),
      step(2, [call("3", "read")], [{ id: "3", content: "contents" }]),
    ]);
    const diff = diffAtifTrajectories(baseline, candidate, {
      ...options,
      baselinePassed: true,
      candidatePassed: true,
    });
    expect(diff.classification).toBe("benign_alternate_path");
    expect(diff.toolSequenceAdded).toEqual(["lookup"]);
    expect(diff.toolSequenceRemoved).toEqual([]);
    expect(diff.stepDelta).toBe(1);
    expect(diff.firstDivergence).toEqual({ step: 1, reason: "tool call sequence changed" });
  });

  it("marks failed observations and failed candidates as behavioral regressions", () => {
    const baseline = trajectory([step(0, [call("1", "read")], [{ id: "1", content: "contents" }])]);
    const candidate = trajectory([step(0, [call("1", "read")], [{ id: "1", status: "error", content: "permission denied" }])]);
    const diff = diffAtifTrajectories(baseline, candidate, {
      ...options,
      baselinePassed: true,
      candidatePassed: false,
    });
    expect(diff.classification).toBe("behavioral_regression");
    expect(diff.toolErrorDelta).toBe(1);
    expect(diff.observationChanges).toEqual([{
      toolCallId: "1",
      before: "ok: contents",
      after: "error: permission denied",
    }]);
    expect(diff.firstDivergence).toEqual({ step: 0, reason: "observation changed" });
  });

  it("detects argument changes without failing the run", () => {
    const baseline = trajectory([step(0, [call("1", "read", { path: "a.txt" })], [{ id: "1", content: "a" }])]);
    const candidate = trajectory([step(0, [call("1", "read", { path: "b.txt" })], [{ id: "1", content: "b" }])]);
    const diff = diffAtifTrajectories(baseline, candidate, {
      ...options,
      baselinePassed: true,
      candidatePassed: true,
    });
    expect(diff.classification).toBe("benign_alternate_path");
    expect(diff.argumentChanges).toHaveLength(1);
    expect(diff.argumentChanges[0]?.before).toEqual({ path: "a.txt" });
    expect(diff.argumentChanges[0]?.after).toEqual({ path: "b.txt" });
    expect(diff.firstDivergence).toEqual({ step: 0, reason: "tool call arguments changed" });
  });

  it("uses provided trial metrics for token, latency, and cost deltas", () => {
    const baseline = trajectory([], 100, 0.01);
    const candidate = trajectory([], 250, 0.03);
    const diff = diffAtifTrajectories(baseline, candidate, {
      ...options,
      baselineMetrics: { latencyMs: 100, totalTokens: 100, costUsd: 0.01 },
      candidateMetrics: { latencyMs: 250, totalTokens: 250, costUsd: 0.03 },
    });
    expect(diff.tokenDelta).toBe(150);
    expect(diff.latencyDeltaMs).toBe(150);
    expect(diff.costDeltaUsd).toBeCloseTo(0.02);
  });
});
