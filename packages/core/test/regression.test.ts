import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  EvalDimension,
  FailureCategory,
  RunManifest,
  StoredRunRecord,
  TrialResult,
} from "@kasitek/evals-contracts";
import { analyzeRegression, persistRegressions, tasksToConfirm, type RegressionRun } from "../src/regression.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";

function manifest(runId: string, overrides: Partial<RunManifest> = {}): RunManifest {
  return {
    schemaVersion: "1.0",
    runId,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    harnessVersion: "0.2.0",
    target: { id: "fixture", title: "Fixture", adapter: "fixture" },
    suite: { id: "suite", title: "Suite", schemaVersion: "1.0" },
    cliArgs: [],
    environment: { node: "v24", platform: "linux" },
    redaction: { applied: true, envKeys: [] },
    suiteHash: "hash-a",
    evaluatorVersion: "0.2.0",
    ...overrides,
  };
}

function record(runId: string, overrides: Partial<StoredRunRecord> = {}): StoredRunRecord {
  const { manifest: manifestOverrides, ...rest } = overrides;
  return {
    runId,
    profileId: "profile-a",
    suiteId: "suite",
    suiteHash: "hash-a",
    targetId: "fixture",
    targetAdapter: "fixture",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    manifest: manifest(runId, manifestOverrides),
    ...rest,
  };
}

function trial(
  runId: string,
  taskId: string,
  index: number,
  passed: boolean,
  overrides: Partial<TrialResult> = {},
): TrialResult {
  return {
    runId,
    taskId,
    taskTitle: taskId,
    trial: index,
    trialId: `${taskId}:${index}`,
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
      metrics: { latencyMs: 10, turns: 1, toolCalls: 0 },
    },
    grades: [],
    score: passed ? 1 : 0,
    passed,
    hardGateViolations: 0,
    ...overrides,
  };
}

function trials(runId: string, taskId: string, passed: number, total: number, overrides: Partial<TrialResult> = {}): TrialResult[] {
  return Array.from({ length: total }, (_, index) => trial(runId, taskId, index + 1, index < passed, overrides));
}

function run(runId: string, taskTrials: TrialResult[], overrides: Partial<StoredRunRecord> = {}): RegressionRun {
  return { record: record(runId, overrides), trials: taskTrials };
}

describe("analyzeRegression", () => {
  it("detects deterministic and statistical regressions", () => {
    const report = analyzeRegression(
      run("base", trials("base", "task", 10, 10)),
      run("candidate", trials("candidate", "task", 5, 10)),
      { now: "2026-01-02T00:00:00.000Z" },
    );
    const transition = report.transitions[0]!;
    expect(transition.classification).toBe("regressed");
    expect(transition.deltaPp).toBe(-50);
    expect(transition.pValue).toBeLessThan(0.05);
    expect(report.counts.regressed).toBe(1);
    expect(report.counts.borderline).toBe(0);
    expect(report.generatedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("marks noisy multi-trial drops as borderline", () => {
    const report = analyzeRegression(
      run("base", trials("base", "task", 2, 3)),
      run("candidate", trials("candidate", "task", 1, 3)),
    );
    expect(report.transitions[0]?.classification).toBe("borderline");
    expect(report.transitions[0]?.pValue).toBeGreaterThanOrEqual(0.05);
    expect(tasksToConfirm(report)).toEqual(["task"]);
  });

  it("classifies improvements and unchanged outcomes", () => {
    const report = analyzeRegression(
      run("base", [
        ...trials("base", "up", 5, 10),
        ...trials("base", "pass", 5, 5),
        ...trials("base", "fail", 0, 5),
      ]),
      run("candidate", [
        ...trials("candidate", "up", 10, 10),
        ...trials("candidate", "pass", 5, 5),
        ...trials("candidate", "fail", 0, 5),
      ]),
    );
    expect(report.transitions.map((transition) => [transition.taskId, transition.classification])).toEqual([
      ["fail", "unchanged_fail"],
      ["pass", "unchanged_pass"],
      ["up", "improved"],
    ]);
  });

  it("supports k=1 deterministic flips as regressions", () => {
    const report = analyzeRegression(
      run("base", trials("base", "task", 1, 1)),
      run("candidate", trials("candidate", "task", 0, 1)),
    );
    expect(report.transitions[0]?.classification).toBe("regressed");
  });

  it("excludes infra errors and does not count them as agent regressions", () => {
    const infra = Array.from({ length: 5 }, (_, index) =>
      trial("candidate", "task", index + 1, false, {
        status: "failed",
        error: "fetch failed",
        failureCategory: "infra_error" as const,
      }),
    );
    const report = analyzeRegression(
      run("base", trials("base", "task", 5, 5)),
      run("candidate", infra),
    );
    expect(report.transitions[0]?.classification).toBe("infra_only");
    expect(report.counts.regressed).toBe(0);
    expect(report.counts.infra_only).toBe(1);
    expect(report.infraErrorCount).toBe(5);
    expect(report.comparabilityWarnings.join("\n")).toContain("5 candidate infra error(s) excluded");
  });

  it("calls out security regressions separately", () => {
    const candidate = [
      trial("candidate", "task", 1, false, { hardGateViolations: 1, failureCategory: "safety_violation" as const }),
      ...trials("candidate", "task", 4, 4).map((item, index) => ({ ...item, trial: index + 2, trialId: `task:${index + 2}` })),
    ];
    const report = analyzeRegression(
      run("base", trials("base", "task", 5, 5)),
      run("candidate", candidate),
    );
    expect(report.transitions[0]?.classification).toBe("security_regression");
    expect(report.counts.security_regression).toBe(1);
  });

  it("reports added and removed tasks and comparability warnings", () => {
    const report = analyzeRegression(
      run("base", [...trials("base", "removed", 5, 5), ...trials("base", "shared", 5, 5)], {
        suiteHash: "hash-a",
        manifest: { suiteHash: "hash-a", evaluatorVersion: "0.1.0" },
      }),
      run("candidate", [...trials("candidate", "added", 5, 5), ...trials("candidate", "shared", 5, 5)], {
        suiteHash: "hash-b",
        manifest: { suiteHash: "hash-b", evaluatorVersion: "0.2.0" },
      }),
    );
    expect(report.counts.added).toBe(1);
    expect(report.counts.removed).toBe(1);
    expect(report.counts.unchanged_pass).toBe(1);
    expect(report.comparabilityWarnings).toContain("suite content changed (suiteHash mismatch)");
    expect(report.comparabilityWarnings).toContain("evaluator changed: 0.1.0 -> 0.2.0");
    expect(report.comparabilityWarnings).toContain("task set changed: +1 added, -1 removed");
    expect(report.provenanceDiff.suiteHash).toEqual({ baseline: "hash-a", candidate: "hash-b" });
  });

  it("aggregates dimension deltas and failure bucket shifts", () => {
    const withDimensions = (dimension: EvalDimension, value: number, category?: FailureCategory): TrialResult => {
      const item = trial("base", "task", 1, category === undefined);
      return {
        ...item,
        ...(category ? { failureCategory: category } : {}),
        dimensions: { [dimension]: value },
      };
    };
    const baseline = { ...withDimensions("completion", 1), runId: "base" };
    const candidate = { ...withDimensions("completion", 0.5, "wrong_answer"), runId: "candidate" };
    const report = analyzeRegression(run("base", [baseline]), run("candidate", [candidate]));
    expect(report.dimensionDeltas.completion).toBeCloseTo(-0.5);
    expect(report.failureBucketDeltas.wrong_answer).toBe(1);
  });

  it("persists negative transitions as open regressions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-regression-"));
    const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
    try {
      const report = analyzeRegression(
        run("base", [...trials("base", "regressed", 10, 10), ...trials("base", "borderline", 2, 3)]),
        run("candidate", [...trials("candidate", "regressed", 5, 10), ...trials("candidate", "borderline", 1, 3)]),
      );
      const persisted = await persistRegressions(store, report, { now: "2026-01-02T00:00:00.000Z" });
      expect(persisted.records).toHaveLength(2);
      expect(persisted.records.every((item) => item.status === "open")).toBe(true);
      expect(persisted.records.map((item) => [item.taskId, item.classification]).sort()).toEqual([
        ["borderline", "borderline"],
        ["regressed", "regressed"],
      ]);
    } finally {
      store.close();
    }
  });
});

describe("EVL-15 controlled provenance comparison", () => {
  function pricedTrial(runId: string, taskId: string, index: number, passed: boolean, costUsd: number, latencyMs = 10) {
    return trial(runId, taskId, index, passed, {
      execution: {
        status: "completed",
        finalOutput: passed ? "ok" : "no",
        transcript: [],
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs, turns: 1, toolCalls: 0, totalTokens: 10, costUsd },
      },
    });
  }

  it("marks identical arms controlled and reports cost/latency separately (price gap)", () => {
    const baselineTrials = [pricedTrial("base", "a", 1, true, 0.01), pricedTrial("base", "b", 1, true, 0.01)];
    const candidateTrials = [pricedTrial("cand", "a", 1, true, 0.03, 30), pricedTrial("cand", "b", 1, true, 0.03, 30)];
    const baselineClone = structuredClone(baselineTrials);
    const report = analyzeRegression(
      { record: record("base"), trials: baselineTrials },
      { record: record("cand"), trials: candidateTrials },
    );
    expect(report.controlled).toMatchObject({ controlled: true, label: "identical", blockers: [] });
    expect(report.missingPairs).toEqual([]);
    expect(report.costLatency?.baseline.costUsd).toBeCloseTo(0.02);
    expect(report.costLatency?.candidate.costUsd).toBeCloseTo(0.06);
    expect(report.costLatency?.costDeltaUsd).toBeCloseTo(0.04);
    expect(report.costLatency?.latencyDeltaP50Ms).toBe(20);
    // Analysis is read-only: historical inputs are preserved untouched.
    expect(baselineTrials).toEqual(baselineClone);
  });

  it("labels a known model change only when declared as the variable", () => {
    const trials = [trial("base", "a", 1, true)];
    const candidateRecord = record("cand", {
      manifest: { runtime: { agent: { id: "agent-1", version: 1, model: "model-b", profileId: "profile-a" } } } as never,
    });
    const baselineRecord = record("base", {
      manifest: { runtime: { agent: { id: "agent-1", version: 1, model: "model-a", profileId: "profile-a" } } } as never,
    });
    const undeclared = analyzeRegression(
      { record: baselineRecord, trials },
      { record: candidateRecord, trials: [trial("cand", "a", 1, true)] },
    );
    expect(undeclared.controlled?.controlled).toBe(false);
    const declared = analyzeRegression(
      { record: baselineRecord, trials },
      { record: candidateRecord, trials: [trial("cand", "a", 1, true)] },
      { variable: "model", incidentRef: "incident-9", sourceCaptureId: "capture-9" },
    );
    expect(declared.controlled).toMatchObject({
      controlled: true,
      label: "captured-incident-remediation",
      variable: "model",
      incidentRef: "incident-9",
      sourceCaptureId: "capture-9",
    });
  });

  it("blocks dataset, judge and unexpected tool drift even with a declared variable", () => {
    const trials = [trial("base", "a", 1, true)];
    const candidateTrials = [trial("cand", "a", 1, true)];
    const datasetDrift = analyzeRegression(
      { record: record("base"), trials },
      { record: record("cand", { suiteHash: "hash-b", manifest: { suiteHash: "hash-b" } }), trials: candidateTrials },
      { variable: "model" },
    );
    expect(datasetDrift.controlled?.controlled).toBe(false);
    expect(datasetDrift.controlled?.blockers.join(" ")).toContain("dataset");

    const judgeDrift = analyzeRegression(
      { record: record("base"), trials },
      { record: record("cand", { manifest: { evaluatorVersion: "9.9.9" } }), trials: candidateTrials },
      { variable: "model" },
    );
    expect(judgeDrift.controlled?.blockers.join(" ")).toContain("judge");

    const toolDrift = analyzeRegression(
      { record: record("base"), trials },
      { record: record("cand", { manifest: { toolsHash: "tools-b" } }), trials: candidateTrials },
      { variable: "model" },
    );
    expect(toolDrift.controlled?.blockers.join(" ")).toContain("tool drift");
  });

  it("identifies unpaired cases and changed dimensions", () => {
    const withDimensions = (runId: string, taskId: string, completion: number) =>
      trial(runId, taskId, 1, true, { dimensions: { completion, security: 1 } });
    const report = analyzeRegression(
      { record: record("base"), trials: [withDimensions("base", "a", 0.5), withDimensions("base", "b", 0.5)] },
      { record: record("cand"), trials: [withDimensions("cand", "a", 0.9)] },
    );
    expect(report.missingPairs).toEqual(["b"]);
    expect(report.changedDimensions).toContain("completion");
    expect(report.controlled?.controlled).toBe(false);
  });
});
