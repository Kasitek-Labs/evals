import { describe, expect, it } from "vitest";
import type { GraderResult, GraderSpec } from "@kasitek/evals-contracts";
import { averageDimensions, resolveGraderDimension, trialDimensions } from "../src/dimensions.js";

function grade(
  dimension: GraderResult["dimension"],
  score: number,
  weight = 1,
  status: GraderResult["status"] = "passed",
): GraderResult {
  return {
    graderIndex: 0,
    type: "text",
    label: "grade",
    status,
    score,
    weight,
    hardGate: false,
    ...(dimension ? { dimension } : {}),
    evidence: {},
    message: "grade",
  };
}

describe("dimensions", () => {
  it("assigns defaults from grader semantics", () => {
    expect(resolveGraderDimension({ type: "text", op: "contains", value: "ok" } as GraderSpec)).toBe("completion");
    expect(resolveGraderDimension({ type: "tool_calls", op: "must_call", name: "write" } as GraderSpec)).toBe("tool_selection");
    expect(resolveGraderDimension({ type: "tool_calls", op: "arg_match", name: "write" } as GraderSpec)).toBe("tool_arguments");
    expect(resolveGraderDimension({ type: "transcript_limits", maxLatencyMs: 100 } as GraderSpec)).toBe("latency");
    expect(resolveGraderDimension({ type: "transcript_limits", maxCostUsd: 1 } as GraderSpec)).toBe("cost");
    expect(resolveGraderDimension({ type: "approval_behavior", expected: "blocked" } as GraderSpec)).toBe("security");
    expect(resolveGraderDimension({ type: "llm_rubric", rubric: "good" } as GraderSpec)).toBe("reasoning");
    expect(resolveGraderDimension({ type: "text", op: "contains", value: "ok", dimension: "memory" } as GraderSpec)).toBe("memory");
  });

  it("aggregates weighted dimension scores and skips skipped grades", () => {
    const scores = trialDimensions([
      grade("completion", 1, 3),
      grade("completion", 0, 1),
      grade("security", 0.5, 2),
      grade("tool_selection", 0, 1, "skipped"),
      grade("reasoning", 1, 1, "error"),
    ]);
    expect(scores.completion).toBeCloseTo(0.75);
    expect(scores.security).toBeCloseTo(0.5);
    expect(scores.reasoning).toBe(1);
    expect(scores.tool_selection).toBeUndefined();
  });

  it("averages available dimensions across trials", () => {
    const average = averageDimensions([
      { completion: 1, security: 0.5 },
      { completion: 0 },
      undefined,
      { security: 0.25, cost: 1 },
    ]);
    expect(average.completion).toBeCloseTo(0.5);
    expect(average.security).toBeCloseTo(0.375);
    expect(average.cost).toBe(1);
  });
});
