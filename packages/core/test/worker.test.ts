import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  FrozenPlan,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TrialExecution,
  TrialHost,
  TrialResult,
} from "@kasitek/evals-contracts";
import { compilePlan } from "../src/index.js";
import {
  AdmissionClosedError,
  LeaseFencedError,
  LeaseRegistry,
  LocalWorkerAdapter,
  trialAttemptId,
} from "../src/worker.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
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

function planFor(tasks: TaskSpec[]): FrozenPlan {
  const suite = {
    schemaVersion: "1.0" as const,
    id: "worker-suite",
    title: "Worker suite",
    suiteKind: "regression" as const,
    tasks,
  };
  const result = compilePlan({ suite, suiteHash: "" }, capabilities, {
    now: "2026-12-15T00:00:00.000Z",
    targetId: target.id,
  });
  if (!result.ok || !result.plan) throw new Error("plan failed");
  return result.plan;
}

const tasks: TaskSpec[] = [
  { id: "one", title: "One", turns: [{ content: "one" }], graders: [{ type: "text", op: "contains", value: "ok" }] },
  { id: "two", title: "Two", turns: [{ content: "two" }], graders: [{ type: "text", op: "contains", value: "ok" }] },
];

function fakeTrial(overrides: Partial<TrialResult> = {}): TrialResult {
  return {
    runId: "run-1",
    taskId: "one",
    taskTitle: "One",
    trial: 1,
    trialId: "one:1",
    targetId: "mock",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    status: "completed",
    execution: execution(),
    grades: [],
    score: 1,
    passed: true,
    hardGateViolations: 0,
    ...overrides,
  } as TrialResult;
}

function makeHost(overrides: Partial<TrialHost> = {}) {
  const recorded: TrialResult[] = [];
  const calls = { runTrial: 0 };
  const adapterImpl: TargetAdapter = {
    id: "mock",
    capabilities,
    async healthCheck() {
      return { ok: true, message: "ok" };
    },
    async runTrial() {
      calls.runTrial += 1;
      return execution();
    },
  };
  const resolver = {
    async prepare(): Promise<EnvironmentHandle> {
      return {
        id: "env-1",
        provider: "none",
        env: {},
        async snapshot() {
          return { state: {}, sideEffects: [] };
        },
        async teardown() {},
      };
    },
  };
  const host: TrialHost = {
    runId: "run-1",
    target,
    targetAdapter: adapterImpl,
    environmentResolver: resolver,
    evidenceSink: {
      recordTrial: (trial) => {
        recorded.push(trial);
      },
    },
    clock: { now: () => new Date().toISOString() },
    ...overrides,
  };
  return { host, recorded, calls };
}

describe("EVL-22 worker protocol", () => {
  it("deduplicates identical attempt delivery without incrementing the logical trial", async () => {
    const { host, calls } = makeHost();
    const worker = new LocalWorkerAdapter(host);
    const plan = planFor(tasks);
    const first = await worker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } });
    const second = await worker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } });
    expect(calls.runTrial).toBe(1);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.receipt.resultDigest).toBe(first.receipt.resultDigest);
    expect(second.receipt.attemptId).toBe(trialAttemptId(plan.planId, { taskId: "one", trial: 1 }));
    expect(second.trial.trialId).toBe(first.trial.trialId);

    const other = await worker.executeAssignment({ plan, key: { taskId: "one", trial: 2 } });
    expect(other.duplicate).toBe(false);
    expect(calls.runTrial).toBe(2);
  });

  it("fences expired lease owners from finalizing", () => {
    const registry = new LeaseRegistry({ leaseTtlMs: 1000, clock: () => "2026-01-01T00:00:00.000Z" });
    const key = { taskId: "one", trial: 1 };
    const first = registry.claim({ planId: "p1", runId: "run-1", key });
    expect(first.leaseEpoch).toBe(1);
    const redelivered = registry.claim({ planId: "p1", runId: "run-1", key });
    expect(redelivered.leaseEpoch).toBe(1);

    registry.expire(first.attemptId);
    const reclaimed = registry.claim({ planId: "p1", runId: "run-1", key });
    expect(reclaimed.leaseEpoch).toBe(2);

    expect(() => registry.finalize(first.attemptId, 1, fakeTrial())).toThrow(LeaseFencedError);
    const receipt = registry.finalize(first.attemptId, 2, fakeTrial());
    expect(receipt.leaseEpoch).toBe(2);
    expect(receipt.duplicate).toBe(false);
    const duplicate = registry.finalize(first.attemptId, 2, fakeTrial());
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.resultDigest).toBe(receipt.resultDigest);
  });

  it("records cleanup outcomes and a monotonic progress cursor on the receipt", async () => {
    const { host } = makeHost({
      environmentResolver: {
        async prepare(): Promise<EnvironmentHandle> {
          return {
            id: "env-1",
            provider: "none",
            env: {},
            async snapshot() {
              return { state: {}, sideEffects: [] };
            },
            async teardown() {
              throw new Error("teardown boom");
            },
          };
        },
      },
    });
    const worker = new LocalWorkerAdapter(host);
    const plan = planFor(tasks);
    const outcome = await worker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } });
    expect(outcome.receipt.cleanup.status).toBe("failed");
    expect(outcome.receipt.cleanup.failures).toEqual(["teardown boom"]);
    expect(outcome.receipt.finalCursor).not.toBeNull();
    expect(outcome.receipt.finalCursor!.sequence).toBeGreaterThanOrEqual(2);
    expect(outcome.receipt.finalCursor!.attemptId).toBe(outcome.receipt.attemptId);
    expect(outcome.trial.execution.cleanupFailures).toEqual(["teardown boom"]);
  });

  it("cancels in-flight work, stops admissions, and reports trial buckets separately", async () => {
    let prepareEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      prepareEntered = resolve;
    });
    const { host } = makeHost();
    host.environmentResolver = {
      async prepare(context): Promise<EnvironmentHandle> {
        prepareEntered();
        await new Promise<void>((resolve, reject) => {
          if (context.signal.aborted) reject(new Error("aborted"));
          context.signal.addEventListener("abort", () => reject(new Error("aborted during prepare")), { once: true });
          setTimeout(resolve, 5000);
        });
        return {
          id: "env-1",
          provider: "none",
          env: {},
          async snapshot() {
            return { state: {}, sideEffects: [] };
          },
          async teardown() {},
        };
      },
    };
    const worker = new LocalWorkerAdapter(host);
    const plan = planFor(tasks);
    const running = worker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } });
    await entered;
    worker.cancel();
    const outcome = await running;
    expect(outcome.trial.status).toBe("cancelled");
    expect(outcome.receipt.status).toBe("cancelled");

    await expect(worker.executeAssignment({ plan, key: { taskId: "two", trial: 1 } })).rejects.toBeInstanceOf(
      AdmissionClosedError,
    );
    expect(worker.summary(4)).toEqual({ started: 1, completed: 0, cancelled: 1, neverStarted: 3 });
  });
});
