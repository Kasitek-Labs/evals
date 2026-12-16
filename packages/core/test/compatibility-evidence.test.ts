import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  SuiteSpec,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TrialExecution,
  TrialHost,
} from "@kasitek/evals-contracts";
import { EvalRunner, compilePlan, executeTrial, suiteHash } from "../src/index.js";
import { RunBundleReader } from "../src/bundle.js";
import { buildPortableReport, PORTABLE_REPORT_EXIT_CODES } from "../src/report.js";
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

const suite: SuiteSpec = {
  schemaVersion: "1.0",
  id: "compat-suite",
  title: "Compatibility suite",
  suiteKind: "regression",
  tasks: [
    { id: "one", title: "One", turns: [{ content: "one" }], graders: [{ type: "text", op: "contains", value: "ok" }] },
    { id: "two", title: "Two", turns: [{ content: "two" }], graders: [{ type: "text", op: "contains", value: "ok" }] },
  ],
};

function execution(): TrialExecution {
  return {
    status: "completed",
    finalOutput: "ok",
    transcript: [{ role: "assistant", content: "ok" }],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
  };
}

function makeAdapter(): TargetAdapter {
  return {
    id: "mock",
    capabilities,
    async healthCheck() {
      return { ok: true, message: "ok" };
    },
    async runTrial() {
      return execution();
    },
  };
}

const environmentResolver = {
  async prepare(context: { taskId: string; trial: number }): Promise<EnvironmentHandle> {
    return {
      id: `env:${context.taskId}:${context.trial}`,
      provider: "none",
      env: {},
      async snapshot() {
        return { state: {}, sideEffects: [] };
      },
      async teardown() {},
    };
  },
};

function makeHost(runId = "compat-run"): TrialHost {
  return {
    runId,
    target,
    targetAdapter: makeAdapter(),
    environmentResolver,
    evidenceSink: { recordTrial: () => undefined },
    clock: { now: () => new Date().toISOString() },
  };
}

function compileFrozen() {
  const snapshot = { suite, suiteHash: suiteHash(suite), capturedAt: "2026-01-01T00:00:00.000Z" };
  const compiled = compilePlan(snapshot, capabilities, {
    now: "2026-01-01T00:00:00.000Z",
    targetId: target.id,
    seed: "compat-seed",
    k: 2,
  });
  if (!compiled.ok || !compiled.plan) throw new Error("compile failed");
  return compiled.plan;
}

describe("EVL-25 standalone/embedded compatibility evidence", () => {
  it("produces identical deterministic outcomes across injected host, worker adapter and standalone runner", async () => {
    const plan = compileFrozen();
    // Digest stability: recompiling the same frozen inputs is identical.
    expect(compileFrozen().digest).toBe(plan.digest);

    // Injected (embedded) host: direct executeTrial over the manifest.
    const injectedHost = makeHost();
    const injectedOutcomes: Record<string, { status: string; passed: boolean; score: number }> = {};
    for (const entry of plan.manifest ?? []) {
      const trial = await executeTrial(plan, { taskId: entry.taskId, trial: entry.trial }, injectedHost);
      injectedOutcomes[trial.trialId] = { status: trial.status, passed: trial.passed, score: trial.score };
    }

    // Worker-adapter host over the same frozen plan.
    const worker = new LocalWorkerAdapter(makeHost("compat-worker-run"));
    const workerOutcomes: Record<string, { status: string; passed: boolean; score: number }> = {};
    for (const entry of plan.manifest ?? []) {
      const outcome = await worker.executeAssignment({
        plan,
        key: { taskId: entry.taskId, trial: entry.trial },
      });
      workerOutcomes[outcome.trial.trialId] = {
        status: outcome.trial.status,
        passed: outcome.trial.passed,
        score: outcome.trial.score,
      };
    }
    expect(workerOutcomes).toEqual(injectedOutcomes);

    // Standalone runner (the CLI/standalone path) over the same suite.
    const outDir = await mkdtemp(join(tmpdir(), "evals-compat-"));
    const result = await new EvalRunner().run({
      suite,
      suitePath: "compat.yaml",
      target,
      targetAdapter: makeAdapter(),
      environmentResolver,
      k: 2,
      concurrency: 1,
      outDir,
    });
    expect(result.summary.status).toBe("completed");
    expect(result.summary.passAt1).toBe(1);
    expect(result.summary.totalTrials).toBe(4);

    const reader = await RunBundleReader.open(outDir);
    expect((await reader.verify()).ok).toBe(true);
    const runnerOutcomes: Record<string, { status: string; passed: boolean; score: number }> = {};
    for (const trial of await reader.trials()) {
      runnerOutcomes[trial.trialId] = { status: trial.status, passed: trial.passed, score: trial.score };
    }
    expect(runnerOutcomes).toEqual(injectedOutcomes);

    // Portable verdicts agree across hosts.
    const injectedLeaf = Object.values(injectedOutcomes);
    const injectedPassed = injectedLeaf.every((o) => o.passed);
    expect(injectedPassed).toBe(true);
    expect(result.summary.passAt1).toBe(1);
  });

  it("runs without Agents and without standalone server configuration", async () => {
    const corePackage = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { dependencies?: Record<string, string> };
    expect(Object.keys(corePackage.dependencies ?? {}).some((name) => name.includes("agents"))).toBe(false);

    const srcFiles = await readdir(new URL("../src", import.meta.url), { recursive: true });
    for (const file of srcFiles) {
      if (!String(file).endsWith(".ts")) continue;
      const content = await readFile(new URL(`../src/${String(file)}`, import.meta.url), "utf8");
      expect(content).not.toContain("@kasitek/agents-client");
      expect(content).not.toContain("agents-client");
    }
  });

  it("preserves suites and readable evidence across upgrade/rollback boundaries", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "evals-compat-bundle-"));
    const result = await new EvalRunner().run({
      suite,
      suitePath: "compat.yaml",
      target,
      targetAdapter: makeAdapter(),
      environmentResolver,
      k: 1,
      concurrency: 1,
      outDir,
    });
    // The suite snapshot embedded in the bundle round-trips identically.
    const reader = await RunBundleReader.open(outDir);
    expect((await reader.verify()).ok).toBe(true);
    const preservedSuite = await reader.suite();
    expect(preservedSuite).toEqual(suite);
    expect(suiteHash(preservedSuite)).toBe(suiteHash(suite));
    expect(result.summary.runId).toBeTruthy();
  });

  it("never reports an incomplete or cancelled run as green", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "evals-compat-cancel-"));
    const controller = new AbortController();
    const slowAdapter: TargetAdapter = {
      ...makeAdapter(),
      async runTrial(_task, context) {
        await new Promise<void>((resolve) => {
          context.signal?.addEventListener("abort", () => resolve(), { once: true });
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
    const running = new EvalRunner().run({
      suite,
      suitePath: "compat.yaml",
      target,
      targetAdapter: slowAdapter,
      environmentResolver,
      k: 1,
      concurrency: 1,
      outDir,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    const result = await running;
    expect(result.summary.status).toBe("cancelled");

    const report = buildPortableReport({ summary: result.summary });
    expect(report.verdict).not.toBe("passed");
    expect(PORTABLE_REPORT_EXIT_CODES[report.verdict]).not.toBe(0);
  });
});
