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
import { importBundle, importBundles } from "../src/import.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";

const suite: SuiteSpec = {
  schemaVersion: "1.0",
  id: "import-suite",
  title: "Import suite",
  suiteKind: "regression",
  tasks: [
    {
      id: "one",
      title: "One",
      turns: [{ content: "one" }],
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

const adapter: TargetAdapter = {
  id: "fake",
  capabilities: { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true },
  async healthCheck() { return { ok: true, message: "ok" }; },
  async runTrial() { return execution("ok"); },
};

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

async function createBundle(root: string): Promise<string> {
  const outDir = join(root, "bundle");
  await new EvalRunner().run({
    suite,
    suitePath: "memory.yaml",
    target,
    targetAdapter: adapter,
    environmentResolver,
    k: 1,
    outDir,
  });
  return outDir;
}

describe("bundle import", () => {
  it("imports a run bundle idempotently", async () => {
    const root = await mkdtemp(join(tmpdir(), "evals-import-"));
    const bundle = await createBundle(root);
    const store = new SqliteEvalStore({ path: join(root, "evals.db") });
    try {
      const record = await importBundle(store, bundle);
      expect(record.suiteId).toBe("import-suite");
      expect(record.suiteHash).toHaveLength(64);
      expect((await store.listRuns())).toHaveLength(1);
      expect(await store.listTrials(record.runId)).toHaveLength(1);
      expect((await store.getSummary(record.runId))?.passAt1).toBe(1);

      await importBundle(store, bundle);
      expect(await store.listRuns()).toHaveLength(1);
      expect(await store.listTrials(record.runId)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("imports every bundle under a results directory and skips junk", async () => {
    const root = await mkdtemp(join(tmpdir(), "evals-import-root-"));
    await new EvalRunner().run({
      suite: { ...suite, id: "import-suite-a" },
      suitePath: "memory.yaml",
      target,
      targetAdapter: adapter,
      environmentResolver,
      k: 1,
      outDir: join(root, "run-a"),
    });
    await new EvalRunner().run({
      suite: { ...suite, id: "import-suite-b" },
      suitePath: "memory.yaml",
      target,
      targetAdapter: adapter,
      environmentResolver,
      k: 1,
      outDir: join(root, "run-b"),
    });
    await mkdtemp(join(root, "not-a-bundle-"));
    const store = new SqliteEvalStore({ path: join(root, "evals.db") });
    try {
      const result = await importBundles({ store, root });
      expect(result.imported).toBe(2);
      expect(result.skipped).toBeGreaterThanOrEqual(1);
      expect(await store.listRuns()).toHaveLength(2);
    } finally {
      store.close();
    }
  });
});
