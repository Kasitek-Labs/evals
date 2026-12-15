#!/usr/bin/env node
// External host example for the remote worker contract (EVL-24).
//
// Demonstrates the supported Execution primitives end to end without any
// engine service: the host compiles a frozen plan, hands opaque assignment
// references (planId + trial key + attempt ID) to a remote worker, and
// collects completion receipts. The "remote" side here is an in-process
// LocalRemoteWorker; a real deployment would put the same transport calls
// over HTTP between the same adapter and worker implementations.
//
// Run after building the workspace:
//   pnpm --filter @kasitek/evals-core build && node examples/remote-worker-host.mjs
import { compilePlan } from "../packages/core/dist/index.js";
import { LocalRemoteWorker, RemoteWorkerAdapter } from "../packages/core/dist/worker.js";

const suite = {
  schemaVersion: "1.0",
  id: "remote-host-example",
  title: "Remote host example",
  suiteKind: "regression",
  tasks: [
    {
      id: "greeting",
      title: "Greeting",
      turns: [{ content: "say ok" }],
      graders: [{ type: "text", op: "contains", value: "ok" }],
    },
  ],
};
const capabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
};

const compiled = compilePlan({ suite, suiteHash: "" }, capabilities, { targetId: "fixture" });
if (!compiled.ok || !compiled.plan) {
  throw new Error(`plan blocked: ${compiled.blockers.map((b) => b.message).join("; ")}`);
}
const plan = compiled.plan;

// Minimal TrialHost: a fixture target adapter plus a no-op environment.
// No engine service is involved — the standalone engine runs in-process.
const host = {
  runId: "run-example",
  target: { id: "fixture-target", title: "Fixture", adapter: "fixture" },
  targetAdapter: {
    id: "fixture",
    capabilities,
    async healthCheck() {
      return { ok: true, message: "ok" };
    },
    async runTrial() {
      return {
        status: "completed",
        finalOutput: "ok",
        transcript: [{ role: "assistant", content: "ok" }],
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
      };
    },
  },
  environmentResolver: {
    async prepare() {
      return {
        id: "env-example",
        provider: "none",
        env: {},
        async snapshot() {
          return { state: {}, sideEffects: [] };
        },
        async teardown() {},
      };
    },
  },
  evidenceSink: { recordTrial: () => undefined },
  clock: { now: () => new Date().toISOString() },
};

// Remote side: resolves planId from its own registry, leases steps, fences
// stale owners, and finalizes receipts.
const remote = new LocalRemoteWorker(host, [plan]);
const adapter = new RemoteWorkerAdapter({ transport: remote, runId: "run-example" });

const outcome = await adapter.executeAssignment({ planId: plan.planId, key: { taskId: "greeting", trial: 1 } });
console.log(
  JSON.stringify(
    {
      ok: outcome.trial.status === "completed",
      trialId: outcome.trial.trialId,
      attemptId: outcome.receipt.attemptId,
      leaseEpoch: outcome.receipt.leaseEpoch,
      resultDigest: outcome.receipt.resultDigest,
      cleanup: outcome.receipt.cleanup,
      finalCursorSequence: outcome.receipt.finalCursor?.sequence ?? null,
    },
    null,
    2,
  ),
);

// Recovering the completed trial never re-invokes the target.
const recovered = await adapter.executeAssignment({ planId: plan.planId, key: { taskId: "greeting", trial: 1 } });
console.log(
  JSON.stringify({
    duplicate: recovered.duplicate,
    sameDigest: recovered.receipt.resultDigest === outcome.receipt.resultDigest,
  }),
);
