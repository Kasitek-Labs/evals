import { describe, expect, it } from "vitest";
import type { RunSummary } from "@kasitek/evals-contracts";
import { compareSummaries } from "../src/compare.js";

function summary(runId: string, overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    schemaVersion: "1.0",
    runId,
    targetId: "target-a",
    suiteId: "suite",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    totalTasks: 2,
    totalTrials: 4,
    passAt1: 0.75,
    passAtK: 0.75,
    passPowerK: 0.75,
    meanScore: 0.75,
    hardGateViolations: 0,
    latencyP50Ms: 100,
    latencyP95Ms: 120,
    modelCalls: 4,
    toolCalls: 0,
    totalTokens: 400,
    costUsd: 0.04,
    costPerPassedTask: 0.0133,
    suiteHash: "suite-hash-1",
    tasks: [
      { taskId: "a", title: "A", attempts: 2, passed: 2, passAtK: 1, passPowerK: 1, meanScore: 1, hardGateViolations: 0, latencyP50Ms: 100, latencyP95Ms: 100, modelCalls: 2, toolCalls: 0, totalTokens: 200, costUsd: 0.02 },
      { taskId: "b", title: "B", attempts: 2, passed: 1, passAtK: 0.5, passPowerK: 0.5, meanScore: 0.5, hardGateViolations: 0, latencyP50Ms: 100, latencyP95Ms: 100, modelCalls: 2, toolCalls: 0, totalTokens: 200, costUsd: 0.02 },
    ],
    ...overrides,
  };
}

describe("EVL-15 controlled comparison (summaries)", () => {
  it("marks identical arms controlled and carries coverage/cost/latency separately", () => {
    const comparison = compareSummaries([summary("r1"), summary("r2")]);
    expect(comparison.controlled).toMatchObject({ controlled: true, label: "identical", blockers: [] });
    expect(comparison.missingPairs).toEqual([]);
    expect(comparison.runs[0]).toMatchObject({ costUsd: 0.04, latencyP50Ms: 100, totalTrials: 4 });
  });

  it("labels a declared target change and blocks an undeclared one", () => {
    const candidate = summary("r2", { targetId: "target-b" });
    const undeclared = compareSummaries([summary("r1"), candidate]);
    expect(undeclared.controlled?.controlled).toBe(false);
    expect(undeclared.controlled?.blockers.join(" ")).toContain("target changed");
    const declared = compareSummaries([summary("r1"), candidate], { variable: "target" });
    expect(declared.controlled).toMatchObject({ controlled: true, variable: "target", label: "target-change" });
  });

  it("blocks dataset and grader/judge drift even with a declared variable", () => {
    const datasetDrift = compareSummaries(
      [summary("r1"), summary("r2", { targetId: "target-b", suiteHash: "suite-hash-2" })],
      { variable: "target" },
    );
    expect(datasetDrift.controlled?.controlled).toBe(false);
    expect(datasetDrift.controlled?.blockers.join(" ")).toContain("dataset");

    const judgeDrift = compareSummaries(
      [summary("r1", { graderDigest: "g1" }), summary("r2", { graderDigest: "g2" })],
      { variable: "target" },
    );
    expect(judgeDrift.controlled?.blockers.join(" ")).toContain("grader/judge");
  });

  it("identifies unpaired cases explicitly with missing flags", () => {
    const partial = summary("r2", {
      tasks: [summary("x").tasks[0]!],
      totalTasks: 1,
      totalTrials: 2,
    });
    const comparison = compareSummaries([summary("r1"), partial]);
    expect(comparison.missingPairs).toEqual(["b"]);
    expect(comparison.tasks.find((task) => task.taskId === "b")?.results[1]?.missing).toBe(true);
    expect(comparison.controlled?.controlled).toBe(false);
  });

  it("labels captured-incident remediation and lists changed dimensions", () => {
    const candidate = summary("r2", {
      targetId: "target-b",
      dimensions: { completion: 0.9, security: 1 },
    });
    const comparison = compareSummaries([summary("r1", { dimensions: { completion: 0.5, security: 1 } }), candidate], {
      variable: "target",
      incidentRef: "incident-42",
      sourceCaptureId: "capture-7",
    });
    expect(comparison.controlled).toMatchObject({
      controlled: true,
      label: "captured-incident-remediation",
      incidentRef: "incident-42",
      sourceCaptureId: "capture-7",
    });
    expect(comparison.changedDimensions).toEqual(["completion"]);
  });
});
