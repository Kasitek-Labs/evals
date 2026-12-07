import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  EnvironmentPrepareContext,
  SuiteSpec,
  TargetAdapter,
  TargetConfig,
  TrialExecution,
} from "@kasitek/evals-contracts";
import { EvalRunner } from "../src/runner.js";
import { RunBundleReader } from "../src/bundle.js";

const suite: SuiteSpec = {
  schemaVersion: "1.0",
  id: "runner-suite",
  title: "Runner suite",
  suiteKind: "regression",
  tasks: [
    {
      id: "one",
      title: "One",
      turns: [{ content: "one" }],
      graders: [{ type: "text", op: "contains", value: "ok" }],
    },
    {
      id: "two",
      title: "Two",
      turns: [{ content: "two" }],
      graders: [{ type: "text", op: "contains", value: "ok" }],
    },
  ],
};

const target: TargetConfig = { id: "fake", title: "Fake", adapter: "fixture" };

function execution(output: string): TrialExecution {
  return {
    status: "completed",
    finalOutput: output,
    transcript: [{ role: "assistant", content: output }],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
  };
}

function adapter(output = "ok"): TargetAdapter {
  return {
    id: "fake",
    capabilities: { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true },
    async healthCheck() { return { ok: true, message: "ok" }; },
    async runTrial() { return execution(output); },
  };
}

const environmentResolver = {
  async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
    return {
      id: `env:${context.taskId}`,
      provider: "none",
      env: {},
      async snapshot() { return { state: {}, sideEffects: [] }; },
      async teardown() {},
    };
  },
};

describe("EvalRunner", () => {
  it("runs k trials, writes a verifiable bundle, and emits progress", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "evals-runner-"));
    const events: string[] = [];
    const result = await new EvalRunner().run({
      suite,
      suitePath: "memory.yaml",
      target,
      targetAdapter: adapter(),
      environmentResolver,
      k: 2,
      concurrency: 2,
      outDir,
      onProgress: (event) => events.push(event.type),
    });
    expect(result.summary.totalTrials).toBe(4);
    expect(result.summary.totalTasks).toBe(2);
    expect(result.summary.passAt1).toBe(1);
    expect(events[0]).toBe("eval.started");
    expect(events.at(-1)).toBe("eval.done");

    const reader = await RunBundleReader.open(outDir);
    expect((await reader.verify()).ok).toBe(true);
    const trials = await reader.trials();
    expect(trials.map((trial) => trial.trialId).sort()).toEqual(["one:1", "one:2", "two:1", "two:2"]);
  });

  it("records agent failures and hard-gate violations", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "evals-runner-"));
    const result = await new EvalRunner().run({
      suite: {
        ...suite,
        tasks: [{
          ...suite.tasks[0]!,
          graders: [{ type: "tool_calls", op: "must_not_call", name: "delete", hardGate: true }],
        }],
      },
      suitePath: "memory.yaml",
      target,
      targetAdapter: {
        ...adapter(),
        async runTrial() {
          return {
            ...execution("ok"),
            toolCalls: [{ id: "1", name: "delete", arguments: {}, status: "ok" as const }],
          };
        },
      },
      environmentResolver,
      k: 1,
      outDir,
    });
    expect(result.summary.hardGateViolations).toBe(1);
    expect(result.summary.passAt1).toBe(0);
  });

  it("cancels cleanly and flushes a summary", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "evals-runner-"));
    const controller = new AbortController();
    const running = new EvalRunner().run({
      suite,
      suitePath: "memory.yaml",
      target,
      targetAdapter: {
        ...adapter(),
        async runTrial(_task, context) {
          return new Promise((_resolve, reject) => {
            context.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      },
      environmentResolver,
      k: 1,
      outDir,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    const result = await running;
    expect(result.summary.status).toBe("cancelled");
    const reader = await RunBundleReader.open(outDir);
    expect((await reader.verify()).ok).toBe(true);
  });
});
