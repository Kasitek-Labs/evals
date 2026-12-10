import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  EvalDimension,
  GraderResult,
  RunManifest,
  RunSummary,
  TrialResult,
} from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function storeFor(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-store-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db"), now: () => "2026-01-01T00:00:00.000Z" });
  await store.init();
  return store;
}

function manifest(runId: string, suiteId = "suite"): RunManifest {
  return {
    schemaVersion: "1.0",
    runId,
    startedAt: "2026-01-01T00:00:00.000Z",
    harnessVersion: "0.1.0",
    target: { id: "fixture", title: "Fixture", adapter: "fixture" },
    suite: { id: suiteId, title: suiteId, schemaVersion: "1.0" },
    cliArgs: [],
    environment: { node: "v24", platform: "linux" },
    redaction: { applied: true, envKeys: [] },
  };
}

function grade(label: string, dimension: EvalDimension, status: GraderResult["status"] = "passed"): GraderResult {
  return {
    graderIndex: 0,
    type: "text",
    label,
    status,
    score: status === "passed" ? 1 : 0,
    weight: 1,
    hardGate: false,
    dimension,
    evidence: {},
    message: label,
  };
}

function trial(runId: string, taskId: string, index: number, passed: boolean): TrialResult {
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
      toolCalls: [
        { id: "call-1", name: "write_file", arguments: { path: "a.txt" }, status: "ok" },
      ],
      approvals: [],
      metrics: { latencyMs: 10, turns: 1, toolCalls: 1, totalTokens: 5, costUsd: 0.01 },
      trajectory: {
        schema_version: "ATIF-v1.8",
        agent: { name: "fixture" },
        steps: [
          {
            step_id: 0,
            source: "assistant",
            tool_calls: [{ tool_call_id: "call-1", function_name: "write_file", arguments: { path: "a.txt" } }],
            observation: { results: [{ source_call_id: "call-1", content: "ok", extra: { status: "ok" } }] },
          },
        ],
      },
    },
    grades: [grade("text", "completion", passed ? "passed" : "failed")],
    score: passed ? 1 : 0,
    passed,
    hardGateViolations: 0,
    dimensions: { completion: passed ? 1 : 0 },
    ...(passed ? {} : { failureCategory: "wrong_answer" as const }),
  };
}

function summary(runId: string, suiteId: string, passed: number, attempts: number): RunSummary {
  return {
    schemaVersion: "1.0",
    runId,
    targetId: "fixture",
    suiteId,
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:02.000Z",
    totalTasks: 1,
    totalTrials: attempts,
    passAt1: attempts > 0 ? passed / attempts : 0,
    passAtK: attempts > 0 ? passed / attempts : 0,
    passPowerK: 0,
    meanScore: attempts > 0 ? passed / attempts : 0,
    hardGateViolations: 0,
    latencyP50Ms: 10,
    latencyP95Ms: 10,
    modelCalls: attempts,
    toolCalls: attempts,
    totalTokens: attempts * 5,
    costUsd: attempts * 0.01,
    costPerPassedTask: passed > 0 ? (attempts * 0.01) / passed : 0,
    tasks: [],
  };
}

function agentProfile(revision: number, contentHash: string) {
  return {
    id: "faq-agent",
    revision,
    contentHash,
    title: "FAQ Agent",
    description: "Support agent",
    agent: {
      name: "Eval · FAQ Agent",
      instructions: "Answer from the policy library.",
      model: { model: "openrouter/free" },
      knowledgeBases: [{
        name: "Eval FAQ policies",
        documents: [{
          name: "refund-policy.md",
          sha256: "a".repeat(64),
          sizeBytes: 42,
          mimeType: "text/markdown",
          artifactKey: `documents/${"a".repeat(64)}/refund-policy.md`,
        }],
      }],
    },
    credentials: [{ name: "support_api_key", label: "Support API key", required: false, target: "agent.tools[support].credentials.apiKey" }],
    requires: { features: ["knowledge_bases"] },
    source: "import" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

async function seedRun(
  store: SqliteEvalStore,
  runId: string,
  passed: boolean,
  suiteId = "suite",
  experimentId?: string,
): Promise<void> {
  await store.saveRun({
    runId,
    profileId: "profile-a",
    suiteId,
    suiteHash: "hash",
    targetId: "fixture",
    targetAdapter: "fixture",
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    manifest: {
      ...manifest(runId, suiteId),
      ...(experimentId ? { experimentId } : {}),
    },
    artifactPrefix: "local:runs/" + runId,
  });
  await store.saveTrial(trial(runId, "task-a", 1, passed));
  await store.finalizeRun(runId, summary(runId, suiteId, passed ? 1 : 0, 1));
}

describe("SqliteEvalStore", () => {
  it("persists runs, trials, and summaries", async () => {
    const store = await storeFor();
    try {
      await seedRun(store, "run-1", true);
      const run = await store.getRun("run-1");
      expect(run?.suiteId).toBe("suite");
      expect(run?.profileId).toBe("profile-a");
      expect(run?.status).toBe("completed");
      expect(run?.artifactPrefix).toBe("local:runs/run-1");
      const summary = await store.getSummary("run-1");
      expect(summary?.passAt1).toBe(1);
      const trials = await store.listTrials("run-1");
      expect(trials).toHaveLength(1);
      expect(trials[0]?.dimensions?.completion).toBe(1);
      expect(trials[0]?.execution.trajectory?.steps).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("upserts runs and trials idempotently", async () => {
    const store = await storeFor();
    try {
      await seedRun(store, "run-1", false);
      await seedRun(store, "run-1", true);
      expect(await store.listRuns()).toHaveLength(1);
      expect(await store.listTrials("run-1")).toHaveLength(1);
      expect((await store.getSummary("run-1"))?.passAt1).toBe(1);
    } finally {
      store.close();
    }
  });

  it("filters runs by profile, suite, target, experiment, and status", async () => {
    const store = await storeFor();
    try {
      await seedRun(store, "run-1", true, "suite-a", "experiment-a");
      await seedRun(store, "run-2", true, "suite-b", "experiment-b");
      expect((await store.listRuns({ suiteId: "suite-a" })).map((run) => run.runId)).toEqual(["run-1"]);
      expect(await store.listRuns({ status: "completed" })).toHaveLength(2);
      expect(await store.listRuns({ targetId: "other" })).toHaveLength(0);
      expect((await store.listRuns({ experimentId: "experiment-b" })).map((run) => run.runId)).toEqual(["run-2"]);
    } finally {
      store.close();
    }
  });

  it("stores and returns suite snapshots", async () => {
    const store = await storeFor();
    try {
      const spec = {
        schemaVersion: "1.0" as const,
        id: "suite",
        title: "Suite",
        suiteKind: "regression" as const,
        tasks: [{
          id: "task-a",
          title: "Task A",
          turns: [{ content: "hi" }],
          graders: [{ type: "text" as const, op: "contains" as const, value: "ok" }],
        }],
      };
      await store.saveSuiteSnapshot({
        suiteHash: "hash-a",
        suiteId: "suite",
        title: "Suite",
        suiteKind: "regression",
        taskCount: 1,
        spec,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const snapshot = await store.getSuiteSnapshot("hash-a");
      expect(snapshot?.suiteId).toBe("suite");
      expect(snapshot?.spec.tasks[0]?.id).toBe("task-a");
      expect(await store.getSuiteSnapshot("missing")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("activates one baseline per scope and keeps history", async () => {
    const store = await storeFor();
    try {
      await seedRun(store, "run-1", true);
      await seedRun(store, "run-2", true);
      const first = await store.setBaseline({
        scopeKey: "profile:profile-a::suite:suite",
        profileId: "profile-a",
        suiteId: "suite",
        runId: "run-1",
        label: "v1.0",
      });
      const second = await store.setBaseline({
        scopeKey: "profile:profile-a::suite:suite",
        profileId: "profile-a",
        suiteId: "suite",
        runId: "run-2",
        label: "v1.1",
        note: "promoted",
      });
      const active = await store.getActiveBaseline("profile:profile-a::suite:suite");
      expect(active?.id).toBe(second.id);
      expect(active?.isActive).toBe(true);
      const history = await store.listBaselines({ suiteId: "suite" });
      expect(history).toHaveLength(2);
      expect(history.find((record) => record.id === first.id)?.isActive).toBe(false);
    } finally {
      store.close();
    }
  });

  it("upserts regressions and updates triage status", async () => {
    const store = await storeFor();
    try {
      await seedRun(store, "base", true);
      await seedRun(store, "candidate", false);
      const record = {
        id: "regression-1",
        baselineRunId: "base",
        candidateRunId: "candidate",
        taskId: "task-a",
        dimension: "overall" as const,
        classification: "regressed" as const,
        baselinePassed: 5,
        baselineAttempts: 5,
        candidatePassed: 2,
        candidateAttempts: 5,
        deltaPp: -60,
        pValue: 0.04,
        status: "open" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      await store.saveRegression(record);
      await store.saveRegression({ ...record, id: "regression-2", status: "confirmed" });
      const regressions = await store.listRegressions({ candidateRunId: "candidate" });
      expect(regressions).toHaveLength(1);
      expect(regressions[0]?.status).toBe("confirmed");
      const updated = await store.updateRegression(regressions[0]!.id, "waived", "known flake");
      expect(updated?.status).toBe("waived");
      expect(updated?.note).toBe("known flake");
    } finally {
      store.close();
    }
  });

  it("imports legacy v0.1.0 array trajectories without failing", async () => {
    const store = await storeFor();
    try {
      const legacy = trial("legacy-run", "task-a", 1, true);
      (legacy.execution as unknown as { trajectory: unknown }).trajectory = [
        { type: "message", role: "user", content: "hi" },
      ];
      await store.saveTrial(legacy);
      expect(await store.listTrials("legacy-run")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("stores review annotations", async () => {
    const store = await storeFor();
    try {
      await seedRun(store, "run-1", true);
      const annotation = await store.saveAnnotation({
        resultId: "run-1:task-a:1",
        runId: "run-1",
        taskId: "task-a",
        trial: 1,
        label: "flaky",
        failureTag: "timing",
        reviewer: "enoch",
      });
      expect(annotation.label).toBe("flaky");
      expect(await store.listAnnotations({ runId: "run-1" })).toHaveLength(1);
      expect(await store.listAnnotations({ taskId: "other" })).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("reports flaky, chronically failing, and saturated tasks", async () => {
    const store = await storeFor();
    try {
      await seedRun(store, "run-1", true);
      await seedRun(store, "run-2", false);
      const report = await store.hygiene({ profileId: "profile-a", suiteId: "suite" });
      expect(report.flaky).toHaveLength(1);
      expect(report.flaky[0]?.taskId).toBe("task-a");
      expect(report.flaky[0]?.passRate).toBe(0.5);
      expect(report.saturated).toHaveLength(0);
      expect(report.chronicallyFailing).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("detects flakiness within a single multi-trial run", async () => {
    const store = await storeFor();
    try {
      await store.saveRun({
        runId: "run-1",
        profileId: "profile-a",
        suiteId: "suite",
        targetId: "fixture",
        targetAdapter: "fixture",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        manifest: manifest("run-1"),
      });
      await store.saveTrial(trial("run-1", "task-a", 1, true));
      await store.saveTrial(trial("run-1", "task-a", 2, false));
      const report = await store.hygiene({ suiteId: "suite" });
      expect(report.flaky).toHaveLength(1);
      expect(report.flaky[0]?.runs).toBe(1);
      expect(report.flaky[0]?.passRate).toBe(0.5);
    } finally {
      store.close();
    }
  });

  it("stores agent profile revisions and returns the latest by default", async () => {
    const store = await storeFor();
    try {
      await store.saveAgentProfile(agentProfile(1, "hash-1"));
      await store.saveAgentProfile(agentProfile(2, "hash-2"));
      await store.saveAgentProfile(agentProfile(2, "hash-2"));
      expect((await store.getAgentProfile("faq-agent"))?.revision).toBe(2);
      expect((await store.getAgentProfile("faq-agent"))?.contentHash).toBe("hash-2");
      expect((await store.getAgentProfile("faq-agent", 1))?.contentHash).toBe("hash-1");
      expect(await store.getAgentProfile("missing")).toBeUndefined();
      const listed = await store.listAgentProfiles();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.revision).toBe(2);
      expect(listed[0]?.agent.knowledgeBases?.[0]?.documents[0]?.sha256).toBe("a".repeat(64));
      expect(listed[0]?.credentials?.[0]?.name).toBe("support_api_key");
    } finally {
      store.close();
    }
  });

  it("persists profiles across reopening the same database file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-store-"));
    dirs.push(dir);
    const path = join(dir, "evals.db");
    const first = new SqliteEvalStore({ path });
    await first.init();
    await first.saveAgentProfile(agentProfile(1, "hash-1"));
    first.close();
    const reopened = new SqliteEvalStore({ path });
    try {
      await reopened.init();
      expect((await reopened.getAgentProfile("faq-agent"))?.contentHash).toBe("hash-1");
    } finally {
      reopened.close();
    }
  });

  it("stores deployment records and filters by profile, connection, and status", async () => {
    const store = await storeFor();
    try {
      await store.saveAgentProfile(agentProfile(1, "hash-1"));
      await store.saveProfileDeployment({
        id: "dep-1",
        profileId: "faq-agent",
        revision: 1,
        contentHash: "hash-1",
        connectionId: "conn-1",
        agentId: "agent-1",
        versionId: "version-1",
        version: 1,
        deploymentId: "deployment-1",
        knowledgeBaseIds: ["kb-1"],
        status: "deployed",
        deployedAt: "2026-01-01T00:00:00.000Z",
      });
      await store.saveProfileDeployment({
        id: "dep-2",
        profileId: "faq-agent",
        revision: 1,
        contentHash: "hash-1",
        connectionId: "conn-2",
        agentId: "agent-2",
        status: "failed",
        error: "boom",
        deployedAt: "2026-01-01T00:01:00.000Z",
      });
      expect(await store.listProfileDeployments({ profileId: "faq-agent" })).toHaveLength(2);
      const failed = await store.listProfileDeployments({ status: "failed" });
      expect(failed).toHaveLength(1);
      expect(failed[0]?.error).toBe("boom");
      const byConnection = await store.listProfileDeployments({ connectionId: "conn-1" });
      expect(byConnection[0]?.agentId).toBe("agent-1");
      expect(byConnection[0]?.knowledgeBaseIds).toEqual(["kb-1"]);
    } finally {
      store.close();
    }
  });
});
