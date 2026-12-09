import { describe, expect, it } from "vitest";
import { PostgresEvalStore } from "../src/store/postgres.js";

const url = process.env.EVALS_TEST_DATABASE_URL;

describe.skipIf(!url)("PostgresEvalStore", () => {
  it("persists runs, baselines, regressions, annotations, and datasets", async () => {
    const store = new PostgresEvalStore({ connectionString: url });
    await store.init();
    const pool = (store as unknown as { pool: { query(sql: string): Promise<unknown> } }).pool;
    await pool.query("truncate eval_suite_snapshots, eval_runs, eval_results, eval_traces, eval_baselines, eval_regressions, eval_annotations, eval_datasets");
    try {
      await store.saveSuiteSnapshot({
        suiteHash: "hash",
        suiteId: "suite",
        title: "Suite",
        suiteKind: "regression",
        taskCount: 1,
        spec: {
          schemaVersion: "1.0",
          id: "suite",
          title: "Suite",
          suiteKind: "regression",
          tasks: [{
            id: "task",
            title: "Task",
            turns: [{ content: "hi" }],
            graders: [{ type: "text", op: "contains", value: "ok" }],
          }],
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await store.saveRun({
        runId: "run-1",
        profileId: "profile",
        suiteId: "suite",
        suiteHash: "hash",
        targetId: "fixture",
        targetAdapter: "fixture",
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
        manifest: {
          schemaVersion: "1.0",
          runId: "run-1",
          startedAt: "2026-01-01T00:00:00.000Z",
          harnessVersion: "0.2.0",
          target: { id: "fixture", title: "Fixture", adapter: "fixture" },
          suite: { id: "suite", title: "Suite", schemaVersion: "1.0" },
          cliArgs: [],
          environment: { node: "v24", platform: "linux" },
          redaction: { applied: true, envKeys: [] },
          experimentId: "exp",
        },
      });
      await store.saveTrial({
        runId: "run-1",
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
          finalOutput: "ok",
          transcript: [],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
        },
        grades: [],
        score: 1,
        passed: true,
        hardGateViolations: 0,
        dimensions: { completion: 1 },
      });
      expect((await store.listRuns({ experimentId: "exp" })).map((run) => run.runId)).toEqual(["run-1"]);
      expect(await store.listTrials("run-1")).toHaveLength(1);
      expect((await store.getSuiteSnapshot("hash"))?.suiteId).toBe("suite");

      await store.setBaseline({
        scopeKey: "profile:profile::suite:suite",
        profileId: "profile",
        suiteId: "suite",
        runId: "run-1",
        label: "v1",
      });
      expect((await store.getActiveBaseline("profile:profile::suite:suite"))?.label).toBe("v1");

      await store.saveRegression({
        id: "reg",
        baselineRunId: "run-1",
        candidateRunId: "run-1",
        taskId: "task",
        dimension: "overall",
        classification: "regressed",
        baselinePassed: 1,
        baselineAttempts: 1,
        candidatePassed: 0,
        candidateAttempts: 1,
        deltaPp: -100,
        status: "open",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(await store.listRegressions({ taskId: "task" })).toHaveLength(1);

      const annotation = await store.saveAnnotation({
        resultId: "run-1:task:1",
        runId: "run-1",
        taskId: "task",
        trial: 1,
        label: "pass",
      });
      expect(annotation.label).toBe("pass");

      await store.saveDataset({
        id: "dataset",
        name: "Dataset",
        version: "1",
        contentHash: "hash",
        artifactUri: "local:datasets/x",
        format: "jsonl",
        rowCount: 1,
        sizeBytes: 2,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      expect(await store.listDatasets()).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
