#!/usr/bin/env node
// Embeddable SDK example (EVL-27).
//
// An independently installed consumer (no workspace internals, no server)
// compiles a frozen plan, executes a custom in-process trial with a
// host-authorized grader resolved from the host's registry, observes a
// custom environment outcome, cancels a second trial, and persists results
// to a memory-backed artifact sink.
//
// Run after building the workspace:
//   pnpm --filter @kasitek/evals-core build && node examples/embeddable-sdk.mjs
import { compilePlan, executeTrial } from "../packages/core/dist/index.js";

const capabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

const suite = {
  schemaVersion: "1.0",
  id: "embeddable-example",
  title: "Embeddable example",
  suiteKind: "regression",
  tasks: [
    {
      id: "weather",
      title: "Weather outcome",
      turns: [{ content: "What is the weather?" }],
      graders: [],
      // The suite references the grader by ID only; the spec lives in the
      // host-supplied registry below. Unknown IDs fail compilation closed.
      graderRefs: [{ id: "host/weather", revision: "1" }],
    },
  ],
};

const compiled = compilePlan(
  { suite, suiteHash: "" },
  capabilities,
  {
    targetId: "in-process",
    graderRegistry: [
      {
        id: "host/weather",
        revision: "1",
        spec: { type: "outcome_state", op: "equals", path: "weather", value: "sunny" },
      },
    ],
  },
);
if (!compiled.ok || !compiled.plan) {
  throw new Error(`plan blocked: ${compiled.blockers.map((b) => `${b.code}: ${b.message}`).join("; ")}`);
}
const plan = compiled.plan;

// Unknown plugin IDs are validation failures, never code loads.
const rogue = compilePlan(
  {
    suite: {
      ...suite,
      tasks: [{ ...suite.tasks[0], graderRefs: [{ id: "evil/plugin" }] }],
    },
    suiteHash: "",
  },
  capabilities,
  { targetId: "in-process", graderRegistry: [] },
);

// Memory-backed artifact sink + evidence sink (host-owned storage).
const artifacts = new Map();
const evidenceSink = {
  async recordTrial(trial) {
    artifacts.set(`trials/${trial.trialId}.json`, JSON.stringify(trial));
  },
};

function makeHost(signal) {
  return {
    runId: "embed-run-1",
    target: { id: "in-process", title: "In-process", adapter: "fixture" },
    targetAdapter: {
      id: "in-process",
      capabilities,
      async healthCheck() {
        return { ok: true, message: "ok" };
      },
      async runTrial(task, context) {
        if (context.signal?.aborted) {
          return {
            status: "cancelled",
            finalOutput: "",
            transcript: [],
            toolCalls: [],
            approvals: [],
            metrics: { latencyMs: 0, turns: 0, toolCalls: 0 },
          };
        }
        return {
          status: "completed",
          finalOutput: "It is sunny.",
          transcript: [{ role: "assistant", content: "It is sunny." }],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
        };
      },
    },
    environmentResolver: {
      async prepare() {
        return {
          id: "env-embed",
          provider: "none",
          env: {},
          async snapshot() {
            // Custom outcome observation supplied by the host environment.
            return { state: { weather: "sunny" }, sideEffects: [] };
          },
          async teardown() {},
        };
      },
    },
    evidenceSink,
    clock: { now: () => new Date().toISOString() },
    ...(signal ? { signal } : {}),
  };
}

const trial = await executeTrial(plan, { taskId: "weather", trial: 1 }, makeHost());

const canceller = new AbortController();
const slowHost = makeHost(canceller.signal);
slowHost.targetAdapter = {
  ...slowHost.targetAdapter,
  async runTrial(_task, context) {
    await new Promise((resolve) => {
      context.signal?.addEventListener("abort", resolve, { once: true });
      setTimeout(resolve, 5000);
    });
    return {
      status: "cancelled",
      finalOutput: "",
      transcript: [],
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: 0, turns: 0, toolCalls: 0 },
    };
  },
};
const cancelledRun = executeTrial(plan, { taskId: "weather", trial: 2 }, slowHost);
setTimeout(() => canceller.abort(), 50);
const cancelledTrial = await cancelledRun;

console.log(
  JSON.stringify(
    {
      ok: trial.status === "completed" && trial.passed && cancelledTrial.status === "cancelled",
      planDigest: plan.digest?.slice(0, 16),
      trialId: trial.trialId,
      passed: trial.passed,
      score: trial.score,
      cancelledTrialId: cancelledTrial.trialId,
      cancelledStatus: cancelledTrial.status,
      unknownPluginBlocked: !rogue.ok && rogue.blockers.some((b) => b.code === "DANGLING_GRADER_REF"),
      artifacts: [...artifacts.keys()],
    },
    null,
    2,
  ),
);
