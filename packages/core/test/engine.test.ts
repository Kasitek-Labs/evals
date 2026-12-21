import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  EnvironmentPrepareContext,
  FrozenPlan,
  SuiteSpec,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TrialExecution,
  TrialHost,
} from "@kasitek/evals-contracts";
import {
  BudgetExceededError,
  EvalRunner,
  compilePlan,
  createStandaloneHost,
  evaluationEngine,
  executeTrial,
  summarizePlan,
  TrialKeyError,
} from "../src/index.js";
import { RunBundleReader } from "../src/bundle.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
};

const suite: SuiteSpec = {
  schemaVersion: "1.0",
  id: "engine-suite",
  title: "Engine suite",
  suiteKind: "regression",
  tags: ["focused"],
  tasks: [
    {
      id: "one",
      title: "One",
      tags: ["fast"],
      turns: [{ content: "one" }],
      graders: [{ type: "text", op: "contains", value: "ok" }],
    },
    {
      id: "two",
      title: "Two",
      tags: ["slow"],
      turns: [{ content: "two" }],
      graders: [{ type: "text", op: "contains", value: "ok" }],
    },
  ],
};

const target: TargetConfig = { id: "mock", title: "Mock", adapter: "fixture" };

function execution(output = "ok"): TrialExecution {
  return {
    status: "completed",
    finalOutput: output,
    transcript: [{ role: "assistant", content: output }],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
  };
}

function adapter(overrides: Partial<TargetAdapter> = {}): TargetAdapter {
  return {
    id: "mock",
    capabilities,
    async healthCheck() { return { ok: true, message: "ok" }; },
    async runTrial() { return execution(); },
    ...overrides,
  };
}

function recordingEnvironment(options: {
  prepare?: (context: EnvironmentPrepareContext) => Promise<EnvironmentHandle>;
  snapshot?: () => Promise<{ state: Record<string, never>; sideEffects: [] }>;
} = {}) {
  const stats = { prepares: 0, teardowns: 0, snapshots: 0 };
  const resolver = {
    async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
      stats.prepares += 1;
      if (options.prepare) return options.prepare(context);
      return {
        id: `env:${context.taskId}:${context.trial}`,
        provider: "none",
        env: {},
        async snapshot() {
          stats.snapshots += 1;
          if (options.snapshot) return options.snapshot();
          return { state: {}, sideEffects: [] };
        },
        async teardown() {
          stats.teardowns += 1;
        },
      };
    },
  };
  return { resolver, stats };
}

function clock(start = 0) {
  let tick = start;
  return { now: () => `2026-01-01T00:00:0${tick++}.000Z` };
}

function makeHost(overrides: Partial<TrialHost> = {}) {
  const recorded: unknown[] = [];
  const resolver = recordingEnvironment();
  const progress: string[] = [];
  const host: TrialHost = {
    runId: "run-1",
    target,
    targetAdapter: adapter(),
    environmentResolver: resolver.resolver,
    evidenceSink: { recordTrial: (trial) => { recorded.push(trial); } },
    clock: clock(),
    onProgress: (event) => { progress.push(event.type); },
    ...overrides,
  };
  return { host, recorded, resolver, progress };
}

function planFor(tasks: TaskSpec[] = suite.tasks): FrozenPlan {
  const result = compilePlan({ suite: { ...suite, tasks }, suiteHash: "" }, capabilities, {
    now: "2026-12-15T00:00:00.000Z",
    targetId: target.id,
  });
  if (!result.ok || !result.plan) {
    throw new Error(result.blockers.map((blocker) => blocker.message).join("; "));
  }
  return result.plan;
}

describe("EVL-02/03 evaluation engine", () => {
  it("compiles a frozen plan purely and reports precise blockers", () => {
    const snapshot = { suite, suiteHash: compilePlan({ suite, suiteHash: "" }, capabilities).plan!.suiteHash };
    const first = compilePlan(snapshot, capabilities, {
      now: "2026-12-15T00:00:00.000Z",
      targetId: "mock",
      selection: { tags: ["fast"] },
      k: 2,
      budget: { maxCostUsd: 1, concurrency: 2 },
    });
    expect(first.ok).toBe(true);
    expect(first.plan?.tasks.map((task) => task.id)).toEqual(["one"]);
    expect(first.plan?.k).toBe(2);
    expect(first.plan?.capabilities).toEqual(capabilities);
    const second = compilePlan(snapshot, capabilities, {
      now: "2026-12-15T00:00:00.000Z",
      targetId: "mock",
      selection: { tags: ["fast"] },
      k: 2,
      budget: { maxCostUsd: 1, concurrency: 2 },
    });
    expect(second.plan?.planId).toBe(first.plan?.planId);
    // Frozen plan is independent from later mutation of the input.
    suite.tasks[0]!.title = "Mutated";
    expect(first.plan?.tasks[0]!.title).toBe("One");
    suite.tasks[0]!.title = "One";

    const empty = compilePlan(snapshot, capabilities, { selection: { taskIds: ["missing"] } });
    expect(empty.ok).toBe(false);
    expect(empty.blockers).toContainEqual(expect.objectContaining({ code: "EMPTY_SELECTION" }));

    const badHash = compilePlan({ suite, suiteHash: "deadbeef" }, capabilities);
    expect(badHash.ok).toBe(false);
    expect(badHash.blockers).toContainEqual(expect.objectContaining({ code: "SUITE_HASH_MISMATCH" }));

    const badBudget = compilePlan({ suite, suiteHash: "" }, capabilities, { budget: { maxCostUsd: -1, concurrency: 0 } });
    expect(badBudget.ok).toBe(false);
    expect(badBudget.blockers.map((blocker) => blocker.code).sort()).toEqual(["INVALID_BUDGET", "INVALID_CONCURRENCY"]);
  });

  it("executes one trial through the host contract and records exactly one redacted trial", async () => {
    const plan = planFor();
    const { host, recorded, resolver, progress } = makeHost();
    const trial = await executeTrial(plan, { taskId: "one", trial: 1 }, host);
    expect(trial).toMatchObject({ taskId: "one", trial: 1, trialId: "one:1", passed: true, score: 1 });
    expect(trial.grades).toHaveLength(1);
    expect(trial.verifications).toHaveLength(1);
    expect(trial.verifications?.[0]).toMatchObject({
      status: "passed",
      schemaVersion: "1.0",
      source: { kind: "trial", trialId: "one:1", runId: "run-1" },
    });
    expect(trial.verificationSummary).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
      inconclusive: 0,
      skipped: 0,
      error: 0,
    });
    expect(recorded).toEqual([trial]);
    expect(resolver.stats).toEqual({ prepares: 1, teardowns: 1, snapshots: 1 });
    expect(progress).toEqual(["trial.started", "trial.done"]);
    expect(host.evidenceSink).toBeTruthy();
    await expect(executeTrial(plan, { taskId: "missing", trial: 1 }, host)).rejects.toBeInstanceOf(TrialKeyError);
  });

  it("matches the batch EvalRunner outcome for the same fixture", async () => {
    const plan = planFor([suite.tasks[0]!]);
    const directHost = makeHost();
    const direct = await executeTrial(plan, { taskId: "one", trial: 1 }, directHost.host);

    const cwd = await mkdtemp(join(tmpdir(), "evals-engine-parity-"));
    const host = createStandaloneHost({ cwd, now: () => "2026-12-15T00:00:00.000Z" });
    const writerEnv = recordingEnvironment();
    const result = await new EvalRunner().run({
      suite: { ...suite, tasks: [suite.tasks[0]!] },
      suitePath: "memory.yaml",
      target,
      targetAdapter: adapter(),
      environmentResolver: writerEnv.resolver,
      k: 1,
      concurrency: 1,
      outDir: join(cwd, "bundle"),
      host,
    });
    const batchTrial = (await (await RunBundleReader.open(result.bundleDir)).trials())[0]!;
    const normalize = (trial: typeof direct) => ({
      taskId: trial.taskId,
      trial: trial.trial,
      trialId: trial.trialId,
      targetId: trial.targetId,
      status: trial.status,
      execution: trial.execution,
      grades: trial.grades,
      score: trial.score,
      passed: trial.passed,
      hardGateViolations: trial.hardGateViolations,
      dimensions: trial.dimensions,
      failureCategory: trial.failureCategory,
    });
    expect(normalize(batchTrial)).toEqual(normalize(direct));
    expect(writerEnv.stats.teardowns).toBe(1);
    // The embedded path is host-only: it does not create workspace files.
    expect(await readdir(cwd)).toEqual(["bundle"]);

    // Cleanup ordering: environment snapshot happens before teardown and teardown
    // happens before the trial is recorded for evidence.
    const order: string[] = [];
    const orderedEnv = {
      async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
        order.push("prepare");
        return {
          id: `env:${context.taskId}:${context.trial}`,
          provider: "none",
          env: {},
          async snapshot() {
            order.push("snapshot");
            return { state: {}, sideEffects: [] };
          },
          async teardown() {
            order.push("teardown");
          },
        };
      },
    };
    await executeTrial(plan, { taskId: "one", trial: 1 }, {
      ...directHost.host,
      environmentResolver: orderedEnv,
      evidenceSink: { recordTrial: () => { order.push("evidence"); } },
    });
    expect(order).toEqual(["prepare", "snapshot", "teardown", "evidence"]);
  });

  it("cleans up exactly once and returns distinct safe results for failure classes", async () => {
    const plan = planFor([suite.tasks[0]!]);

    // Target failure.
    const failedEnv = recordingEnvironment();
    const failedHost = makeHost({
      targetAdapter: adapter({ async runTrial() { throw new Error("target exploded"); } }),
      environmentResolver: failedEnv.resolver,
    });
    const failed = await executeTrial(plan, { taskId: "one", trial: 1 }, failedHost.host);
    expect(failedEnv.stats).toEqual({ prepares: 1, teardowns: 1, snapshots: 0 });
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("target exploded");
    expect(failed.passed).toBe(false);
    expect(failedHost.recorded).toHaveLength(1);

    // Preparation failure: nothing to tear down, still a safe failed trial.
    const prepEnv = recordingEnvironment({
      async prepare() { throw new Error("cannot prepare workspace"); },
    });
    const prepHost = makeHost({ environmentResolver: prepEnv.resolver });
    const prep = await executeTrial(plan, { taskId: "one", trial: 1 }, prepHost.host);
    expect(prepEnv.stats).toEqual({ prepares: 1, teardowns: 0, snapshots: 0 });
    expect(prep.status).toBe("failed");
    expect(prep.error).toBe("cannot prepare workspace");
    expect(prep.passed).toBe(false);
    expect(prepHost.recorded).toHaveLength(1);

    // Snapshot failure: prepared handle is torn down once.
    const snapshotEnv = recordingEnvironment({
      async snapshot() { throw new Error("snapshot failed"); },
    });
    const snapshotHost = makeHost({ environmentResolver: snapshotEnv.resolver });
    const snapshotTrial = await executeTrial(plan, { taskId: "one", trial: 1 }, snapshotHost.host);
    expect(snapshotEnv.stats).toEqual({ prepares: 1, teardowns: 1, snapshots: 1 });
    expect(snapshotTrial.status).toBe("failed");
    expect(snapshotTrial.error).toBe("snapshot failed");

    // Cancellation during target invocation: one cleanup and cancelled status.
    const cancelEnv = recordingEnvironment();
    const controller = new AbortController();
    const cancelHost = makeHost({
      environmentResolver: cancelEnv.resolver,
      signal: controller.signal,
      targetAdapter: adapter({
        async runTrial(_task, context) {
          return new Promise<TrialExecution>((_resolve, reject) => {
            context.signal.addEventListener("abort", () => reject(new Error("aborted by user")), { once: true });
            setTimeout(() => controller.abort(), 5);
          });
        },
      }),
    });
    const cancelled = await executeTrial(plan, { taskId: "one", trial: 1 }, cancelHost.host);
    expect(cancelEnv.stats).toEqual({ prepares: 1, teardowns: 1, snapshots: 0 });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.passed).toBe(false);
    expect(cancelHost.recorded).toHaveLength(1);

    // Grader failure: execution and cleanup happened, result is explicitly failed and safe.
    const graderEnv = recordingEnvironment();
    const brokenTask: TaskSpec = {
      ...suite.tasks[0]!,
      id: "broken-grader",
      graders: [{ type: "text", op: "contains", value: "ok", get weight(): number { throw new Error("grader boom"); } }],
    };
    const brokenPlan: FrozenPlan = {
      ...plan,
      tasks: [brokenTask],
    };
    const graderHost = makeHost({ environmentResolver: graderEnv.resolver });
    const graderTrial = await executeTrial(brokenPlan, { taskId: "broken-grader", trial: 1 }, graderHost.host);
    expect(graderEnv.stats).toEqual({ prepares: 1, teardowns: 1, snapshots: 1 });
    expect(graderTrial.status).toBe("failed");
    expect(graderTrial.passed).toBe(false);
    expect(graderTrial.grades).toEqual([]);
    expect(graderTrial.error).toContain("grader failed: grader boom");
    expect(graderHost.recorded).toHaveLength(1);
  });

it("retries environment cleanup once and records persistent cleanup failures visibly (EVL-10)", async () => {
    const plan = planFor([suite.tasks[0]!]);
    function cleanupHost(failuresBeforeSuccess: number) {
      let teardownCalls = 0;
      const resolver = {
        async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
          return {
            id: `env:${context.taskId}:${context.trial}`,
            provider: "none",
            env: {},
            async snapshot() { return { state: {}, sideEffects: [] }; },
            async teardown() {
              teardownCalls += 1;
              if (teardownCalls <= failuresBeforeSuccess) throw new Error("cleanup boom");
            },
          };
        },
      };
      const { host, recorded } = makeHost({ environmentResolver: resolver });
      return { host, recorded, teardownCalls: () => teardownCalls };
    }

    const recovered = cleanupHost(1);
    const recoveredTrial = await executeTrial(plan, { taskId: "one", trial: 1 }, recovered.host);
    expect(recoveredTrial.passed).toBe(true);
    expect(recovered.teardownCalls()).toBe(2);
    expect(recoveredTrial.execution.cleanupFailures).toBeUndefined();
    expect(recovered.recorded).toHaveLength(1);

    const persistent = cleanupHost(Number.POSITIVE_INFINITY);
    const persistentTrial = await executeTrial(plan, { taskId: "one", trial: 1 }, persistent.host);
    expect(persistent.teardownCalls()).toBe(2);
    expect(persistentTrial.execution.cleanupFailures).toEqual(["cleanup boom"]);
    expect(persistent.recorded).toHaveLength(1);
  });

  it("retries infrastructure failures with one teardown per attempt", async () => {
    const plan = planFor([suite.tasks[0]!]);
    const env = recordingEnvironment();
    let attempts = 0;
    const { host, recorded } = makeHost({
      environmentResolver: env.resolver,
      infraRetries: 1,
      targetAdapter: adapter({
        async runTrial() {
          attempts += 1;
          if (attempts === 1) throw new Error("transient failure");
          return execution("ok");
        },
      }),
    });
    const trial = await executeTrial(plan, { taskId: "one", trial: 1 }, host);
    expect(trial.passed).toBe(true);
    expect(env.stats).toEqual({ prepares: 2, teardowns: 2, snapshots: 1 });
    expect(recorded).toHaveLength(1);
  });

  it("consults the host budget check and never prepares an environment when blocked", async () => {
    const plan = planFor([suite.tasks[0]!]);
    const env = recordingEnvironment();
    let allowed = 0;
    let recordedBudget = 0;
    const { host, recorded } = makeHost({
      environmentResolver: env.resolver,
      budget: {
        allow() { allowed += 1; return false; },
        record() { recordedBudget += 1; },
      },
    });
    await expect(executeTrial(plan, { taskId: "one", trial: 1 }, host)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(allowed).toBe(1);
    expect(recordedBudget).toBe(0);
    expect(env.stats).toEqual({ prepares: 0, teardowns: 0, snapshots: 0 });
    expect(recorded).toHaveLength(0);
  });

  it("summarizes frozen trials and compares summaries through the engine entry point", async () => {
    const plan = planFor();
    const trials = [];
    for (const key of [{ taskId: "one", trial: 1 }, { taskId: "two", trial: 1 }]) {
      const { host } = makeHost();
      trials.push(await executeTrial(plan, key, host));
    }
    const summary = evaluationEngine.summarize(plan, trials, {
      runId: "run-1",
      startedAt: "2026-12-15T00:00:00.000Z",
      completedAt: "2026-12-15T00:00:02.000Z",
    });
    expect(summary.totalTrials).toBe(2);
    expect(summary.passAt1).toBe(1);
    expect(summary.suiteId).toBe("engine-suite");
    const candidate = { ...summary, runId: "run-2" };
    candidate.tasks = candidate.tasks.map((task) => (task.taskId === "two" ? { ...task, passed: 0, passAtK: 0, passPowerK: 0 } : task));
    candidate.passAtK = 0.5;
    const comparison = evaluationEngine.compare(summary, candidate);
    expect(comparison.runs.map((run) => run.runId)).toEqual(["run-1", "run-2"]);
    expect(comparison.tasks.find((task) => task.taskId === "two")?.results.map((result) => result.passed)).toEqual([1, 0]);
    expect(summarizePlan(plan, trials, { status: "cancelled" }).status).toBe("cancelled");
  });
});
