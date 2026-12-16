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
} from "@kasitek/evals-contracts";
import { compilePlan } from "../src/index.js";
import { BudgetExceededError } from "../src/engine.js";
import {
  BudgetLedger,
  ReservingBudgetCheck,
  UnknownPricingError,
  type CostEstimator,
} from "../src/reservations.js";
import { LocalWorkerAdapter } from "../src/worker.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
};

const target: TargetConfig = { id: "mock", title: "Mock", adapter: "fixture" };

function execution(costUsd = 0): TrialExecution {
  return {
    status: "completed",
    finalOutput: "ok",
    transcript: [{ role: "assistant", content: "ok" }],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs: 1, turns: 1, toolCalls: 0, costUsd },
  };
}

function planFor(tasks: TaskSpec[]): FrozenPlan {
  const suite = {
    schemaVersion: "1.0" as const,
    id: "reservation-suite",
    title: "Reservation suite",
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
  { id: "three", title: "Three", turns: [{ content: "three" }], graders: [{ type: "text", op: "contains", value: "ok" }] },
];

function makeHost(options: {
  budget?: TrialHost["budget"];
  measuredCost?: number;
  barrierParties?: number;
  failFirstAttemptForTask?: string;
} = {}) {
  const calls = { runTrial: 0 };
  let entered = 0;
  let releaseBarrier: () => void = () => undefined;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  const failedOnce = new Set<string>();
  const adapterImpl: TargetAdapter = {
    id: "mock",
    capabilities,
    async healthCheck() {
      return { ok: true, message: "ok" };
    },
    async runTrial(task) {
      calls.runTrial += 1;
      if (options.barrierParties) {
        entered += 1;
        if (entered >= options.barrierParties) releaseBarrier();
        await barrier;
      }
      if (options.failFirstAttemptForTask === task.id && !failedOnce.has(task.id)) {
        failedOnce.add(task.id);
        throw new Error("transient infra failure");
      }
      return execution(options.measuredCost ?? 0);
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
    evidenceSink: { recordTrial: () => undefined },
    clock: { now: () => new Date().toISOString() },
    ...(options.budget ? { budget: options.budget } : {}),
  };
  return { host, calls };
}

describe("EVL-23 cost reservations", () => {
  it("bounds concurrent admissions so trials cannot share the same remaining budget (barrier)", async () => {
    const ledger = new BudgetLedger({ limitUsd: 1.0 });
    const estimate: CostEstimator = ({ kind }) => (kind === "target" ? 0.4 : kind === "grader" ? 0.1 : 0);
    const budget = new ReservingBudgetCheck(ledger, estimate, { strict: true });
    const { host, calls } = makeHost({ budget, measuredCost: 0.5, barrierParties: 2 });
    const worker = new LocalWorkerAdapter(host);
    const plan = planFor(tasks);

    const outcomes = await Promise.allSettled([
      worker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } }),
      worker.executeAssignment({ plan, key: { taskId: "two", trial: 1 } }),
      worker.executeAssignment({ plan, key: { taskId: "three", trial: 1 } }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    // Two reservations of $0.50 fit the $1.00 limit; the third is refused
    // before execution despite all three being released together.
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(calls.runTrial).toBe(2);
    const snapshot = ledger.snapshot();
    expect(snapshot.settledUsd).toBeCloseTo(1.0);
    expect(snapshot.estimatedTotalUsd).toBeCloseTo(1.0);
    expect(snapshot.measuredTotalUsd).toBeCloseTo(1.0);
    expect(snapshot.outstandingReservations).toBe(0);
  });

  it("blocks strict-budget execution when pricing is unknown, and allows non-strict with visible settlement", async () => {
    const strictLedger = new BudgetLedger({ limitUsd: 10 });
    const strict = new ReservingBudgetCheck(strictLedger, () => undefined, { strict: true });
    const strictSetup = makeHost({ budget: strict });
    const strictWorker = new LocalWorkerAdapter(strictSetup.host);
    const plan = planFor(tasks);
    await expect(strictWorker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } })).rejects.toBeInstanceOf(
      UnknownPricingError,
    );
    expect(strictSetup.calls.runTrial).toBe(0);

    const laxLedger = new BudgetLedger({ limitUsd: 10 });
    const lax = new ReservingBudgetCheck(laxLedger, () => undefined, {});
    const laxSetup = makeHost({ budget: lax, measuredCost: 0.25 });
    const laxWorker = new LocalWorkerAdapter(laxSetup.host);
    const outcome = await laxWorker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } });
    expect(outcome.trial.status).toBe("completed");
    expect(laxLedger.snapshot().settledUsd).toBeCloseTo(0.25);
  });

  it("keeps incurred cost on cancellation while releasing unused capacity", async () => {
    const ledger = new BudgetLedger({ limitUsd: 1.0 });
    const budget = new ReservingBudgetCheck(ledger, ({ kind }) => (kind === "target" ? 0.4 : 0), { strict: true });
    expect(budget.allow({ planId: "p", trial: { taskId: "one", trial: 1 } })).toBe(true);
    expect(budget.allow({ planId: "p", trial: { taskId: "two", trial: 1 } })).toBe(true);
    expect(() => budget.allow({ planId: "p", trial: { taskId: "three", trial: 1 } })).toThrow(BudgetExceededError);

    // Settle the first at a partial measured cost, then cancel: the second
    // reservation is released but the settled $0.30 remains incurred.
    budget.record({
      trialId: "one:1",
      execution: execution(0.3),
    } as never);
    expect(ledger.snapshot()).toMatchObject({ settledUsd: 0.3, reservedUsd: 0.4 });
    budget.releaseAll();
    const after = ledger.snapshot();
    expect(after.reservedUsd).toBe(0);
    expect(after.settledUsd).toBeCloseTo(0.3);
    expect(budget.allow({ planId: "p", trial: { taskId: "three", trial: 1 } })).toBe(true);
  });

  it("records provider overruns visibly and stops later admissions", async () => {
    const ledger = new BudgetLedger({ limitUsd: 0.5 });
    const budget = new ReservingBudgetCheck(ledger, () => 0.2, { strict: true });
    const { host } = makeHost({ budget, measuredCost: 0.6 });
    const worker = new LocalWorkerAdapter(host);
    const plan = planFor(tasks);
    const first = await worker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } });
    expect(first.trial.status).toBe("completed");
    const snapshot = ledger.snapshot();
    expect(snapshot.overruns).toBe(1);
    expect(snapshot.lastOverrunUsd).toBeCloseTo(0.2);
    expect(snapshot.settledUsd).toBeCloseTo(0.6);
    await expect(worker.executeAssignment({ plan, key: { taskId: "two", trial: 1 } })).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
  });

  it("settles delayed usage once across infra retries", async () => {
    const ledger = new BudgetLedger({ limitUsd: 5 });
    const budget = new ReservingBudgetCheck(
      ledger,
      ({ kind }) => (kind === "target" ? 0.3 : 0),
      {
        strict: true,
        retryAllowanceUsd: 0.3,
      },
    );
    const { host } = makeHost({ budget, measuredCost: 0.3, failFirstAttemptForTask: "one" });
    host.infraRetries = 1;
    const worker = new LocalWorkerAdapter(host);
    const plan = planFor(tasks);
    const outcome = await worker.executeAssignment({ plan, key: { taskId: "one", trial: 1 } });
    expect(outcome.trial.status).toBe("completed");
    const snapshot = ledger.snapshot();
    expect(snapshot.settledUsd).toBeCloseTo(0.3);
    expect(snapshot.estimatedTotalUsd).toBeCloseTo(0.6);
    expect(snapshot.outstandingReservations).toBe(0);
  });
});
