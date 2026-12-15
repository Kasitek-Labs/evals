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
  LeaseFencedError,
  LocalRemoteWorker,
  RemoteWorkerAdapter,
  UncertainOutcomeError,
  trialAttemptId,
  type WorkerSubmitInput,
  type WorkerTransport,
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
    id: "remote-suite",
    title: "Remote suite",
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

interface HarnessOptions {
  /** ms the target adapter waits on the first invocation only. */
  slowFirstRunMs?: number;
  onRunTrial?: (taskId: string) => void;
}

function makeRemoteHost(options: HarnessOptions = {}) {
  const calls = { runTrial: 0 };
  const recorded: TrialResult[] = [];
  const envIds: string[] = [];
  const adapterImpl: TargetAdapter = {
    id: "mock",
    capabilities,
    async healthCheck() {
      return { ok: true, message: "ok" };
    },
    async runTrial(task) {
      calls.runTrial += 1;
      options.onRunTrial?.(task.id);
      if (options.slowFirstRunMs && calls.runTrial === 1) {
        await new Promise((resolve) => setTimeout(resolve, options.slowFirstRunMs));
      }
      return execution();
    },
  };
  const resolver = {
    async prepare(context: { taskId: string; trial: number }): Promise<EnvironmentHandle> {
      const id = `env:${context.taskId}:${context.trial}`;
      envIds.push(id);
      return {
        id,
        provider: "none",
        env: {},
        async snapshot() {
          return { state: { envId: id }, sideEffects: [] };
        },
        async teardown() {},
      };
    },
  };
  const host: TrialHost = {
    runId: "run-remote",
    target,
    targetAdapter: adapterImpl,
    environmentResolver: resolver,
    evidenceSink: {
      recordTrial: (trial) => {
        recorded.push(trial);
      },
    },
    clock: { now: () => new Date().toISOString() },
  };
  return { host, calls, recorded, envIds };
}

/** Transport wrapper injecting response loss / worker downtime. */
class FlakyTransport implements WorkerTransport {
  down = false;
  dropSubmitResponses = 0;
  submitAttempts = 0;

  constructor(private readonly inner: WorkerTransport) {}

  async submit(input: WorkerSubmitInput) {
    this.submitAttempts += 1;
    if (this.down) throw new Error("worker unavailable");
    const assignment = await this.inner.submit(input);
    if (this.dropSubmitResponses > 0) {
      this.dropSubmitResponses -= 1;
      throw new Error("submit response lost");
    }
    return assignment;
  }

  async fetchResult(attemptId: string) {
    if (this.down) throw new Error("worker unavailable");
    return this.inner.fetchResult(attemptId);
  }

  progress(attemptId: string) {
    return this.inner.progress(attemptId);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("EVL-24 remote worker contract", () => {
  it("executes remotely by opaque reference and dedupes recovery without re-invoking the target", async () => {
    const { host, calls } = makeRemoteHost();
    const plan = planFor(tasks);
    const remote = new LocalRemoteWorker(host, [plan]);
    const adapter = new RemoteWorkerAdapter({ transport: remote, runId: "run-remote" });

    const first = await adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } });
    expect(first.trial.status).toBe("completed");
    expect(first.receipt.finalCursor).not.toBeNull();

    // Recovering the completed trial never invokes the target again.
    const second = await adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } });
    expect(second.duplicate).toBe(true);
    expect(second.receipt.resultDigest).toBe(first.receipt.resultDigest);
    expect(calls.runTrial).toBe(1);
  });

  it("survives lost submit responses with a single execution", async () => {
    const { host, calls } = makeRemoteHost();
    const plan = planFor(tasks);
    const remote = new LocalRemoteWorker(host, [plan]);
    const flaky = new FlakyTransport(remote);
    flaky.dropSubmitResponses = 2;
    const adapter = new RemoteWorkerAdapter({
      transport: flaky,
      runId: "run-remote",
      maxSubmitAttempts: 5,
      submitBackoffMs: 1,
    });
    const outcome = await adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } });
    expect(outcome.trial.status).toBe("completed");
    expect(calls.runTrial).toBe(1);
    expect(flaky.submitAttempts).toBeGreaterThanOrEqual(3);
  });

  it("stops at the transport when the worker is down before dispatch, then recovers", async () => {
    const { host, calls } = makeRemoteHost();
    const plan = planFor(tasks);
    const remote = new LocalRemoteWorker(host, [plan]);
    const flaky = new FlakyTransport(remote);
    flaky.down = true;
    const adapter = new RemoteWorkerAdapter({
      transport: flaky,
      runId: "run-remote",
      maxSubmitAttempts: 2,
      submitBackoffMs: 1,
    });
    await expect(adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } })).rejects.toThrow(
      "worker unavailable",
    );
    expect(calls.runTrial).toBe(0);

    flaky.down = false;
    const outcome = await adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } });
    expect(outcome.trial.status).toBe("completed");
    expect(calls.runTrial).toBe(1);
  });

  it("recovers after termination before evidence commit without a second invocation", async () => {
    const { host, calls } = makeRemoteHost();
    const plan = planFor(tasks);
    const remote = new LocalRemoteWorker(host, [plan]);
    let terminateOnce = true;
    remote.beforeFinalize = () => {
      if (terminateOnce) {
        terminateOnce = false;
        throw new Error("worker terminated before evidence commit");
      }
    };
    const adapter = new RemoteWorkerAdapter({
      transport: remote,
      runId: "run-remote",
      maxSubmitAttempts: 3,
      submitBackoffMs: 1,
      pollTimeoutMs: 2000,
    });
    const outcome = await adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } });
    expect(outcome.trial.status).toBe("completed");
    expect(calls.runTrial).toBe(1);
  });

  it("reports an uncertain outcome instead of auto-re-executing when finalize never lands", async () => {
    const { host, calls } = makeRemoteHost();
    const plan = planFor(tasks);
    const remote = new LocalRemoteWorker(host, [plan]);
    remote.beforeFinalize = () => {
      throw new Error("worker terminated before evidence commit");
    };
    const adapter = new RemoteWorkerAdapter({
      transport: remote,
      runId: "run-remote",
      maxSubmitAttempts: 2,
      submitBackoffMs: 1,
      pollTimeoutMs: 300,
      pollIntervalMs: 20,
    });
    const attemptId = trialAttemptId(plan.planId, { taskId: "one", trial: 1 });
    await expect(adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } })).rejects.toBeInstanceOf(
      UncertainOutcomeError,
    );
    await expect(adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } })).rejects.toMatchObject({
      attemptId,
    });
    // The possibly-applied effect was never automatically executed twice.
    expect(calls.runTrial).toBe(1);
  });

  it("fences a late attempt so it cannot overwrite the accepted result", async () => {
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { host, calls } = makeRemoteHost({
      slowFirstRunMs: 250,
      onRunTrial: () => entered(),
    });
    const plan = planFor(tasks);
    const remote = new LocalRemoteWorker(host, [plan]);
    const adapter = new RemoteWorkerAdapter({
      transport: remote,
      runId: "run-remote",
      maxSubmitAttempts: 3,
      submitBackoffMs: 10,
      pollTimeoutMs: 5000,
      pollIntervalMs: 20,
    });
    const attemptId = trialAttemptId(plan.planId, { taskId: "one", trial: 1 });
    const running = adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } });
    await enteredPromise;
    // Lease expires mid-flight; the next claim fences the slow attempt.
    remote.leases.expire(attemptId);
    const reclaimed = remote.leases.claim({ planId: plan.planId, runId: "run-remote", key: { taskId: "one", trial: 1 } });
    expect(reclaimed.leaseEpoch).toBe(2);

    const outcome = await running;
    // Exactly one accepted result, owned by the reclaiming epoch.
    expect(outcome.receipt.leaseEpoch).toBe(2);
    const stored = remote.leases.get(attemptId);
    expect(stored?.receipt?.leaseEpoch).toBe(2);
    expect(() => remote.leases.finalize(attemptId, 1, outcome.trial)).toThrow(LeaseFencedError);
  });

  it("isolates simultaneous arms: separate environments, sessions and artifacts", async () => {
    const { host, recorded, envIds } = makeRemoteHost({ slowFirstRunMs: 50 });
    const plan = planFor(tasks);
    const remote = new LocalRemoteWorker(host, [plan]);
    const adapter = new RemoteWorkerAdapter({ transport: remote, runId: "run-remote" });
    const [a, b] = await Promise.all([
      adapter.executeAssignment({ planId: plan.planId, key: { taskId: "one", trial: 1 } }),
      adapter.executeAssignment({ planId: plan.planId, key: { taskId: "two", trial: 1 } }),
    ]);
    expect(a.trial.trialId).toBe("one:1");
    expect(b.trial.trialId).toBe("two:1");
    expect(new Set(envIds).size).toBe(2);
    expect(recorded).toHaveLength(2);
    const outcomes = recorded.map((trial) => (trial.execution.environmentOutcome?.state as { envId?: string })?.envId);
    expect(new Set(outcomes).size).toBe(2);
    await sleep(0);
  });
});
