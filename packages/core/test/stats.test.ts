import { describe, expect, it } from "vitest";
import type { TrialResult } from "@kasitek/evals-contracts";
import { fishersExactPValue, passAtK, passPowerK, percentile, summarizeRun, wilsonInterval } from "../src/stats.js";

function trial(id: string, passed: boolean, latency = 100): TrialResult {
  return {
    runId: "run",
    taskId: id,
    taskTitle: id,
    trial: 1,
    targetId: "fixture",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    status: "completed",
    execution: {
      status: "completed",
      finalOutput: passed ? "ok" : "no",
      transcript: [],
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: latency, turns: 1, toolCalls: 0, totalTokens: 10, costUsd: 0.01 },
    },
    grades: [],
    score: passed ? 1 : 0,
    passed,
    hardGateViolations: 0,
  };
}

describe("statistics", () => {
  it("computes the unbiased pass@k estimator", () => {
    expect(passAtK(2, 5, 2)).toBeCloseTo(0.7);
    expect(passAtK(5, 5, 2)).toBe(1);
    expect(passAtK(0, 5, 2)).toBe(0);
    expect(passPowerK(2, 5, 2)).toBeCloseTo(0.16);
    expect(passPowerK(2, 2, 2)).toBe(1);
    expect(passPowerK(1, 2, 2)).toBe(0);
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(percentile([10, 20, 30, 40], 0.95)).toBeCloseTo(38.5);
  });

  it("computes Wilson confidence intervals", () => {
    const none = wilsonInterval(0, 10);
    expect(none.low).toBe(0);
    expect(none.high).toBeCloseTo(0.2775, 3);
    const all = wilsonInterval(10, 10);
    expect(all.low).toBeCloseTo(0.7225, 3);
    expect(all.high).toBe(1);
    const half = wilsonInterval(5, 10);
    expect(half.low).toBeCloseTo(0.2366, 3);
    expect(half.high).toBeCloseTo(0.7634, 3);
    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 0 });
  });

  it("computes two-sided Fisher exact p-values", () => {
    expect(fishersExactPValue(10, 0, 0, 10)).toBeCloseTo(0.0000108, 7);
    expect(fishersExactPValue(5, 5, 5, 5)).toBe(1);
    expect(fishersExactPValue(3, 1, 1, 3)).toBeCloseTo(0.4857, 3);
  });

  it("summarizes runs across tasks", () => {
    const summary = summarizeRun(
      [trial("a", true, 100), trial("a", false, 300), trial("b", true, 200)],
      {
        k: 2,
        targetId: "fixture",
        suiteId: "suite",
        runId: "run",
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:02.000Z",
      },
    );
    expect(summary.totalTasks).toBe(2);
    expect(summary.totalTrials).toBe(3);
    expect(summary.passAt1).toBeCloseTo(2 / 3);
    expect(summary.tasks.find((task) => task.taskId === "a")?.passed).toBe(1);
    expect(summary.latencyP50Ms).toBe(200);
    expect(summary.totalTokens).toBe(30);
    expect(summary.costUsd).toBeCloseTo(0.03);
    expect(summary.costPerPassedTask).toBeCloseTo(0.015);
  });
});
