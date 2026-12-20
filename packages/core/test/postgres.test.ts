import { describe, expect, it } from "vitest";
import { PostgresEvalStore } from "../src/store/postgres.js";

const url = process.env.EVALS_TEST_DATABASE_URL;

describe.skipIf(!url)("PostgresEvalStore", () => {
  it("persists runs, baselines, regressions, annotations, and datasets", async () => {
    const store = new PostgresEvalStore({ connectionString: url });
    await store.init();
    const pool = (store as unknown as { pool: { query(sql: string): Promise<unknown> } }).pool;
    await pool.query("truncate eval_suite_snapshots, eval_runs, eval_results, eval_traces, eval_baselines, eval_regressions, eval_annotations, eval_datasets, eval_agent_profiles, eval_agent_profile_deployments, eval_environments");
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

      const profile = {
        id: "faq-agent",
        revision: 1,
        contentHash: "hash-pg",
        title: "FAQ Agent",
        agent: {
          name: "Eval · FAQ Agent",
          instructions: "Answer from the policy library.",
          model: { model: "openrouter/free" },
          knowledgeBases: [{
            name: "Eval FAQ policies",
            documents: [{
              name: "refund-policy.md",
              sha256: "b".repeat(64),
              sizeBytes: 10,
              mimeType: "text/markdown",
              artifactKey: `documents/${"b".repeat(64)}/refund-policy.md`,
            }],
          }],
        },
        credentials: [{ name: "support_api_key", label: "Support API key", required: false, target: "agent.tools[support].credentials.apiKey" }],
        source: "import" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      await store.saveAgentProfile(profile);
      await store.saveAgentProfile({ ...profile, revision: 2, contentHash: "hash-pg-2" });
      expect((await store.getAgentProfile("faq-agent"))?.revision).toBe(2);
      expect((await store.getAgentProfile("faq-agent", 1))?.contentHash).toBe("hash-pg");
      expect(await store.listAgentProfiles()).toHaveLength(1);

      await store.saveProfileDeployment({
        id: "dep-1",
        profileId: "faq-agent",
        revision: 2,
        contentHash: "hash-pg-2",
        connectionId: "conn-1",
        agentId: "agent-1",
        version: 1,
        status: "deployed",
        deployedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(await store.listProfileDeployments({ profileId: "faq-agent" })).toHaveLength(1);
      expect((await store.listProfileDeployments({ connectionId: "conn-1" }))[0]?.agentId).toBe("agent-1");

      const environmentDefinition = {
        schemaVersion: "1.0" as const,
        id: "env-pg",
        name: "Postgres environment",
        workspaceId: "ws-pg",
        lifecycle: "ephemeral" as const,
        adapter: { id: "nexus-agent-server" },
        runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
        runtimeDigest: "sha256:pg",
      };
      const environmentRecord = {
        id: "env-pg",
        revision: 1,
        contentHash: "env-hash-pg",
        status: "published" as const,
        workspaceId: "ws-pg",
        definition: environmentDefinition,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      await store.saveEvaluationEnvironment(environmentRecord);
      await store.saveEvaluationEnvironment({
        ...environmentRecord,
        revision: 2,
        contentHash: "env-hash-pg-2",
        status: "archived",
        archivedAt: "2026-01-02T00:00:00.000Z",
      });
      expect((await store.getEvaluationEnvironment("env-pg"))?.revision).toBe(2);
      expect((await store.getEvaluationEnvironment("env-pg", 1))?.contentHash).toBe("env-hash-pg");
      expect((await store.listEvaluationEnvironments({ workspaceId: "ws-pg" }))).toHaveLength(0);
      expect((await store.listEvaluationEnvironments({ workspaceId: "ws-pg", includeArchived: true }))[0]?.status).toBe("archived");
      expect((await store.listEvaluationEnvironmentRevisions("env-pg")).map((record) => record.revision)).toEqual([1, 2]);
    } finally {
      store.close();
    }
  });
});
