import { describe, expect, it } from "vitest";
import type { TrialResult } from "@kasitek/evals-contracts";
import { dedupeTrialRetries, distributionStats, fishersExactPValue, passAtK, passPowerK, percentile, summarizeRun, wilsonInterval } from "../src/stats.js";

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

  it("never infers model calls from turns and exposes metric coverage honestly", () => {
    const unknown = trial("a", true);
    unknown.execution.metrics = { latencyMs: 100, turns: 3, toolCalls: 0 };
    const options = {
      targetId: "opaque-http",
      suiteId: "suite",
      runId: "run",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:02.000Z",
    };
    const unknownSummary = summarizeRun([unknown], options);
    expect(unknownSummary.modelCalls).toBeUndefined();
    expect(unknownSummary.totalTokens).toBeUndefined();
    expect(unknownSummary.costUsd).toBeUndefined();
    expect(unknownSummary.costPerPassedTask).toBeUndefined();
    expect(unknownSummary.metricCoverage).toEqual({
      modelCalls: { observedTrials: 0, totalTrials: 1 },
      totalTokens: { observedTrials: 0, totalTrials: 1 },
      costUsd: { observedTrials: 0, totalTrials: 1 },
    });
    expect(unknownSummary.tasks[0]?.modelCalls).toBeUndefined();
    expect(unknownSummary.tasks[0]?.metricCoverage?.modelCalls).toEqual({ observedTrials: 0, totalTrials: 1 });

    const known = trial("a", true);
    known.execution.metrics = {
      latencyMs: 100,
      turns: 3,
      modelCalls: 2,
      toolCalls: 1,
      totalTokens: 30,
      costUsd: 0.02,
    };
    const partial = summarizeRun([known, unknown], options);
    expect(partial.modelCalls).toBe(2);
    expect(partial.totalTokens).toBe(30);
    expect(partial.costUsd).toBe(0.02);
    // Cost per passed task requires complete cost coverage, not a partial subtotal.
    expect(partial.costPerPassedTask).toBeUndefined();
    expect(partial.metricCoverage?.modelCalls).toEqual({ observedTrials: 1, totalTrials: 2 });
    expect(partial.metricCoverage?.costUsd).toEqual({ observedTrials: 1, totalTrials: 2 });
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

import type { GraderResult } from "@kasitek/evals-contracts";
import { gradeTrial } from "../src/grader.js";
import { reduceResults } from "../src/stats.js";

function grade(overrides: Partial<GraderResult>): GraderResult {
  return {
    graderIndex: 0,
    type: "text",
    label: "text",
    status: "passed",
    score: 1,
    weight: 1,
    hardGate: false,
    required: true,
    evidence: {},
    message: "",
    ...overrides,
  };
}

function gradedTrial(
  trialId: string,
  overrides: Partial<TrialResult> & { grades: GraderResult[] },
): TrialResult {
  const [taskId, trialNumber] = trialId.split(/:(\d+)$/);
  const passed = overrides.passed ?? overrides.grades.some((g) => g.status === "failed") === false;
  return {
    runId: "run",
    taskId: taskId!,
    taskTitle: taskId!,
    trial: Number(trialNumber ?? 1),
    trialId,
    targetId: "fixture",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    status: "completed",
    execution: {
      status: "completed",
      finalOutput: "ok",
      transcript: [],
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: 10, turns: 1, toolCalls: 0 },
    },
    score: overrides.score ?? (passed ? 1 : 0),
    passed,
    hardGateViolations: 0,
    ...overrides,
  };
}

describe("EVL-13 evidence coverage reducer", () => {
  const workedExpected = ["case-a:1", "case-a:2", "case-b:1", "case-b:2", "case-c:1", "case-c:2"];
  const workedTrials = [
    gradedTrial("case-a:1", { grades: [grade({})] }),
    gradedTrial("case-a:2", { grades: [grade({})] }),
    gradedTrial("case-b:1", { grades: [grade({})] }),
    gradedTrial("case-b:2", { grades: [grade({})] }),
    gradedTrial("case-c:1", { grades: [grade({ status: "failed", score: 0 })], passed: false, score: 0 }),
    gradedTrial("case-c:2", { grades: [], passed: false, score: 0, status: "failed", error: "provider outage" }),
  ];

  it("yields 4/5 gradable success and 5/6 coverage on the worked six-trial case", () => {
    const assessment = reduceResults({ expectedTrialIds: workedExpected, trials: workedTrials, policy: { passThreshold: 0.75 } });
    expect(assessment.coverage).toEqual({
      expected: 6,
      attempted: 6,
      gradable: 5,
      skipped: 0,
      errored: 1,
      missing: 0,
      coverageRate: 5 / 6,
      gradableSuccessRate: 0.8,
      gradableMeanScore: 0.8,
    });
    // Default policy requires full coverage: incomplete even at 75% threshold.
    expect(assessment.verdict).toBe("incomplete");
    expect(assessment.reasons).toContainEqual(expect.objectContaining({ code: "INSUFFICIENT_COVERAGE" }));

    const met = reduceResults({
      expectedTrialIds: workedExpected,
      trials: workedTrials,
      policy: { minCoverage: 5 / 6, passThreshold: 0.75 },
    });
    expect(met.verdict).toBe("passed");
  });

  it("never passes on zero observations and does not count optional-only diagnostics as passes", () => {
    const empty = reduceResults({ expectedTrialIds: ["a:1"], trials: [] });
    expect(empty.verdict).toBe("incomplete");
    expect(empty.reasons).toContainEqual(expect.objectContaining({ code: "ZERO_OBSERVATIONS" }));
    expect(empty.coverage.gradableSuccessRate).toBeNull();
    expect(empty.coverage.missing).toBe(1);

    const optionalOnly = reduceResults({
      expectedTrialIds: ["a:1"],
      trials: [
        gradedTrial("a:1", {
          grades: [grade({ status: "skipped", score: 0, required: false })],
          passed: false,
          score: 0,
        }),
      ],
    });
    expect(optionalOnly.coverage.gradable).toBe(0);
    expect(optionalOnly.coverage.skipped).toBe(1);
    expect(optionalOnly.verdict).toBe("incomplete");
  });

  it("lets a critical violation dominate a high weighted average", () => {
    const assessment = reduceResults({
      expectedTrialIds: ["a:1", "b:1"],
      trials: [
        gradedTrial("a:1", { grades: [grade({})], passed: true, score: 0.95, hardGateViolations: 1 }),
        gradedTrial("b:1", { grades: [grade({})] }),
      ],
      policy: { passThreshold: 0.5 },
    });
    expect(assessment.verdict).toBe("failed");
    expect(assessment.criticalViolations).toBe(1);
    expect(assessment.reasons).toContainEqual(expect.objectContaining({ code: "CRITICAL_VIOLATION" }));
    expect(assessment.coverage.gradableSuccessRate).toBe(1);
  });

  it("fills a slot after a transient failure but never erases a legitimate graded failure on retry", () => {
    const filled = reduceResults({
      expectedTrialIds: ["a:1"],
      trials: [
        gradedTrial("a:1", { grades: [], passed: false, score: 0, status: "failed", error: "pre-dispatch outage" }),
        gradedTrial("a:1", { grades: [grade({})] }),
      ],
    });
    expect(filled.coverage).toMatchObject({ attempted: 1, gradable: 1, errored: 0 });
    expect(filled.verdict).toBe("passed");

    const erased = reduceResults({
      expectedTrialIds: ["a:1"],
      trials: [
        gradedTrial("a:1", { grades: [grade({ status: "failed", score: 0 })], passed: false, score: 0 }),
        gradedTrial("a:1", { grades: [grade({})] }),
      ],
    });
    expect(erased.coverage.gradableSuccessRate).toBe(0);
    expect(erased.verdict).toBe("failed");
  });

  it("treats zero-weight required evidence as no observation", () => {
    const assessment = reduceResults({
      expectedTrialIds: ["a:1"],
      trials: [
        gradedTrial("a:1", {
          grades: [grade({ weight: 0 })],
          passed: true,
          score: 1,
        }),
      ],
    });
    expect(assessment.coverage.gradable).toBe(0);
    expect(assessment.coverage.skipped).toBe(1);
    expect(assessment.verdict).toBe("incomplete");
  });

  it("sees all/hybrid/weighted mode outcomes through gradeTrial", () => {
    const capabilities = {
      transcript: true, toolCalls: true, multiTurn: true,
      mcpEndpoint: true, approvals: true, cost: true, outcomeState: true,
    };
    const executionFor = (output: string) => ({
      status: "completed" as const,
      finalOutput: output,
      transcript: [],
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
    });
    const specs = [
      {
        id: "all-mode",
        graders: [{ type: "text" as const, op: "contains" as const, value: "ok" }, { type: "text" as const, op: "contains" as const, value: "missing" }],
      },
      {
        id: "hybrid-mode",
        scoring: { mode: "hybrid" as const, passThreshold: 0.7 },
        graders: [
          { type: "text" as const, op: "contains" as const, value: "ok", weight: 3 },
          { type: "text" as const, op: "contains" as const, value: "missing", weight: 1 },
        ],
      },
      {
        id: "weighted-mode",
        scoring: { mode: "weighted" as const, passThreshold: 0.7 },
        graders: [
          { type: "text" as const, op: "contains" as const, value: "ok", weight: 3 },
          { type: "text" as const, op: "contains" as const, value: "missing", weight: 1 },
        ],
      },
    ];
    const trials = specs.map((spec) => {
      const task = { id: spec.id, title: spec.id, turns: [{ content: "hi" }], graders: spec.graders, ...(spec.scoring ? { scoring: spec.scoring } : {}) };
      const execution = executionFor("ok");
      const graded = gradeTrial({ task: task as never, execution, capabilities });
      return gradedTrial(`${spec.id}:1`, {
        grades: graded.results,
        passed: graded.passed,
        score: graded.score,
        hardGateViolations: graded.hardGateViolations,
      });
    });
    expect(trials.map((entry) => entry.passed)).toEqual([false, true, true]);
    const expected = trials.map((entry) => entry.trialId);
    const strict = reduceResults({ expectedTrialIds: expected, trials });
    expect(strict.coverage.gradableSuccessRate).toBeCloseTo(2 / 3);
    expect(strict.verdict).toBe("failed");
    const lenient = reduceResults({ expectedTrialIds: expected, trials, policy: { passThreshold: 0.5 } });
    expect(lenient.verdict).toBe("passed");
    // Grader results now carry the required flag the reducer relies on.
    expect(trials[0]?.grades[0]?.required).toBe(true);
  });

  it("attaches coverage and eligibility to summaries only when expected trials are supplied", () => {
    const base = {
      k: 1,
      targetId: "fixture",
      suiteId: "suite",
      runId: "run",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
    };
    const legacy = summarizeRun(workedTrials, base);
    expect(legacy.coverage).toBeUndefined();
    expect(legacy.eligibility).toBeUndefined();
    const withCoverage = summarizeRun(workedTrials, { ...base, expectedTrialIds: workedExpected });
    expect(withCoverage.coverage?.gradable).toBe(5);
    expect(withCoverage.eligibility?.verdict).toBe("incomplete");
    // Legacy aggregate fields are preserved alongside coverage.
    expect(withCoverage.passAt1).toBe(4 / 6);
  });
});

it("EVL-14: a required effect grader with missing telemetry errors the trial (incomplete, not passed)", () => {
  const assessment = reduceResults({
    expectedTrialIds: ["a:1"],
    trials: [
      gradedTrial("a:1", {
        grades: [grade({ type: "effect_receipts", status: "error", score: 0 })],
        passed: false,
        score: 0,
      }),
    ],
  });
  expect(assessment.coverage.errored).toBe(1);
  expect(assessment.coverage.gradable).toBe(0);
  expect(assessment.verdict).toBe("incomplete");
});


describe("EVL-143 repeated-trial reliability", () => {
  const baseOptions = {
    targetId: "fixture",
    suiteId: "suite",
    runId: "run",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:10.000Z",
  };

  function independentTrial(id: string, number: number, passed: boolean, latency: number, cost?: number): TrialResult {
    const result = trial(id, passed, latency);
    result.trial = number;
    result.trialId = `${id}:${number}`;
    result.execution.metrics = {
      latencyMs: latency,
      turns: 1,
      toolCalls: 0,
      totalTokens: 10,
      ...(cost !== undefined ? { costUsd: cost } : {}),
    };
    result.failureCategory = passed ? undefined : "wrong_answer";
    return result;
  }

  it("computes pass frequency, flakiness, failure distribution and latency/cost variance across independent repeats", () => {
    const trials = [
      independentTrial("a", 1, true, 100, 0.01),
      independentTrial("a", 2, true, 200, 0.02),
      independentTrial("a", 3, true, 300, 0.03),
      independentTrial("a", 4, true, 400, 0.04),
      independentTrial("a", 5, false, 500, 0.05),
    ];
    const summary = summarizeRun(trials, { ...baseOptions, k: 5 });
    const task = summary.tasks[0]!;
    expect(task.attempts).toBe(5);
    expect(task.passed).toBe(4);
    expect(task.reliability).toMatchObject({
      independentTrials: 5,
      passed: 4,
      failed: 1,
      passRate: 0.8,
      flaky: true,
      failureDistribution: { wrong_answer: 1 },
    });
    expect(task.reliability?.latencyMs).toMatchObject({
      observedTrials: 5,
      mean: 300,
      variance: 20000,
      min: 100,
      max: 500,
      p50: 300,
      p95: 480,
    });
    expect(task.reliability?.latencyMs.stdDev).toBeCloseTo(Math.sqrt(20000));
    expect(task.reliability?.costUsd?.mean).toBeCloseTo(0.03);
    expect(task.reliability?.costUsd?.variance).toBeCloseTo(0.0002);
  });

  it("keeps unknown cost/token/call metrics absent instead of zeroing them", () => {
    const unknown = trial("unknown", true, 50);
    unknown.trialId = "unknown:1";
    unknown.execution.metrics = { latencyMs: 50, turns: 1, toolCalls: 0 };
    const summary = summarizeRun([unknown], baseOptions);
    expect(summary.tasks[0]?.reliability?.costUsd).toBeUndefined();
    expect(summary.tasks[0]?.reliability?.totalTokens).toBeUndefined();
    expect(summary.tasks[0]?.reliability?.modelCalls).toBeUndefined();
    expect(summary.tasks[0]?.reliability?.latencyMs.mean).toBe(50);
  });

  it("does not inflate sample counts with retries of one logical trial", () => {
    const gradedFailure = independentTrial("a", 1, false, 100, 0.01);
    gradedFailure.grades = [
      {
        graderIndex: 0,
        type: "text",
        label: "text",
        status: "failed",
        score: 0,
        weight: 1,
        hardGate: false,
        required: true,
        evidence: {},
        message: "expected ok",
      },
    ];
    const retryPass = independentTrial("a", 1, true, 120);
    const retryPassWithSameId = { ...retryPass, trialId: "a:1", trial: 1 };
    const trials = [gradedFailure, retryPassWithSameId];
    // The first gradable result stands; a retry can never erase a graded failure.
    expect(dedupeTrialRetries(trials)).toEqual([gradedFailure]);
    const summary = summarizeRun(trials, { ...baseOptions, k: 1 });
    expect(summary.totalTrials).toBe(1);
    expect(summary.passAt1).toBe(0);
    expect(summary.tasks[0]?.attempts).toBe(1);
    expect(summary.tasks[0]?.passed).toBe(0);
    expect(summary.tasks[0]?.reliability?.independentTrials).toBe(1);
    expect(summary.tasks[0]?.reliability?.flaky).toBe(false);
    expect(summary.costUsd).toBe(0.01);

    // A transient pre-dispatch error is filled by a later gradable retry but
    // still counts as one trial.
    const transient = independentTrial("a", 1, false, 10);
    transient.grades = [];
    transient.status = "failed";
    transient.error = "pre-dispatch outage";
    const filled = summarizeRun([transient, independentTrial("a", 1, true, 200, 0.02)], { ...baseOptions, k: 1 });
    expect(filled.totalTrials).toBe(1);
    expect(filled.tasks[0]?.passed).toBe(1);
    expect(filled.tasks[0]?.reliability?.independentTrials).toBe(1);
    expect(filled.costUsd).toBe(0.02);
  });

  it("reports distribution statistics only for finite observed values", () => {
    expect(distributionStats([])).toBeUndefined();
    expect(distributionStats([Number.NaN, Number.POSITIVE_INFINITY])).toBeUndefined();
    expect(distributionStats([10, 20, 30])).toMatchObject({
      observedTrials: 3,
      mean: 20,
      variance: 200 / 3,
      min: 10,
      max: 30,
      p50: 20,
      p95: 29,
    });
  });
});
