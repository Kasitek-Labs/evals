import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  EnvironmentPrepareContext,
  SuiteSpec,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TrialExecution,
} from "@kasitek/evals-contracts";
import {
  EvalRunner,
  RunBundleReader,
  compilePlan,
  createStandaloneHost,
  executeTrial,
} from "../src/index.js";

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
  id: "host-suite",
  title: "Host suite",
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

const target: TargetConfig = { id: "mock", title: "Mock", adapter: "fixture" };

function adapter(): TargetAdapter {
  return {
    id: "mock",
    capabilities,
    async healthCheck() { return { ok: true, message: "ok" }; },
    async runTrial(): Promise<TrialExecution> {
      return {
        status: "completed",
        finalOutput: "ok",
        transcript: [{ role: "assistant", content: "ok" }],
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
      };
    },
  };
}

const environmentResolver = {
  async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
    return {
      id: `env:${context.taskId}:${context.trial}`,
      provider: "none",
      env: {},
      async snapshot() { return { state: {}, sideEffects: [] }; },
      async teardown() {},
    };
  },
};

async function sha(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

describe("EVL-04 standalone host adapters", () => {
  it("resolves workspace paths and explicit store selections without touching global configuration", async () => {
    const root = await mkdtemp(join(tmpdir(), "evals-host-paths-"));
    const env = {
      EVALS_RESULTS_DIR: join(root, "custom-results"),
      EVALS_DB_PATH: join(root, "data", "evals.db"),
      EVALS_CONNECTIONS_FILE: join(root, "data", "connections.json"),
      EVALS_DATABASE_URL: "postgres://evals:secret@db.example.test/evals",
      EVALS_S3_BUCKET: "bucket",
      EVALS_S3_REGION: "us-east-1",
      EVALS_S3_ACCESS_KEY_ID: "key",
      EVALS_S3_SECRET_ACCESS_KEY: "secret",
    };
    const host = createStandaloneHost({ cwd: root, env, now: () => "2026-12-15T00:00:00.000Z" });
    expect(host.paths).toMatchObject({
      workspaceRoot: root,
      resultsDir: env.EVALS_RESULTS_DIR,
      databasePath: env.EVALS_DB_PATH,
      connectionsFile: env.EVALS_CONNECTIONS_FILE,
      profilesDir: join(root, "profiles"),
    });
    expect(host.now()).toBe("2026-12-15T00:00:00.000Z");
    expect(host.resultsRoot()).toBe(env.EVALS_RESULTS_DIR);
    expect(host.resultsRoot(join(root, "override"))).toBe(join(root, "override"));
    expect(host.processMetadata()).toEqual({ node: process.version, platform: process.platform });
    expect(host.runMetadata()).toMatchObject({
      environment: { node: process.version, platform: process.platform },
      now: host.now,
    });

    expect(host.storeSelection()).toEqual({
      path: env.EVALS_DB_PATH,
      forceLocal: false,
      databaseUrl: env.EVALS_DATABASE_URL,
    });
    expect(host.storeSelection({ noDb: true })).toEqual({
      path: ":memory:",
      forceLocal: true,
      databaseUrl: env.EVALS_DATABASE_URL,
    });
    expect(host.storeSelection({ dbPath: join(root, "other.db") })).toMatchObject({
      path: join(root, "other.db"),
    });

    // Hosted object-store selection comes from the host's environment.
    const s3 = await host.createArtifactStore();
    expect(s3.uri("runs/run-1/summary.json")).toBe("s3://bucket/runs/run-1/summary.json");

    // Explicit local selection works without an Agents account or hosted services.
    const localEnv = {
      EVALS_RESULTS_DIR: join(root, "local-results"),
      EVALS_DB_PATH: join(root, "local.db"),
      EVALS_S3_BUCKET: "",
      DATABASE_URL: "",
    };
    const local = createStandaloneHost({ cwd: root, env: localEnv });
    const store = await local.createStore();
    try {
      expect(Array.isArray(await store.listRuns())).toBe(true);
    } finally {
      store.close();
    }
    const artifacts = await local.createArtifactStore();
    await artifacts.put("probe.txt", "hello");
    expect(new TextDecoder().decode(await artifacts.get("probe.txt"))).toBe("hello");

    // A host with an empty env must not fall back to the process's EVALS_* variables.
    const previousDatabase = process.env.EVALS_DATABASE_URL;
    const previousBucket = process.env.EVALS_S3_BUCKET;
    process.env.EVALS_DATABASE_URL = "postgres://should-not-leak.test/db";
    process.env.EVALS_S3_BUCKET = "should-not-leak-bucket";
    try {
      const isolated = createStandaloneHost({ cwd: root, env: { EVALS_DB_PATH: join(root, "isolated.db") } });
      expect(isolated.storeSelection()).toMatchObject({ path: join(root, "isolated.db"), databaseUrl: null });
      expect(isolated.storeSelection().forceLocal).toBe(false);
      const isolatedArtifacts = await isolated.createArtifactStore();
      expect(isolatedArtifacts.uri("x")).toContain("local:");
    } finally {
      if (previousDatabase === undefined) delete process.env.EVALS_DATABASE_URL;
      else process.env.EVALS_DATABASE_URL = previousDatabase;
      if (previousBucket === undefined) delete process.env.EVALS_S3_BUCKET;
      else process.env.EVALS_S3_BUCKET = previousBucket;
    }
  });

  it("runs local and embedded fixtures in the same process with conflicting config and identical grades", async () => {
    const rootA = await mkdtemp(join(tmpdir(), "evals-host-local-"));
    const rootB = await mkdtemp(join(tmpdir(), "evals-host-embedded-"));
    await mkdir(join(rootA, ".runtime"), { recursive: true });
    await mkdir(join(rootB, ".runtime"), { recursive: true });
    const connectionsA = join(rootA, ".runtime", "connections.json");
    const connectionsB = join(rootB, ".runtime", "connections.json");
    await writeFile(connectionsA, '{"connections":[{"id":"local-a","baseUrl":"http://127.0.0.1:3100","apiKey":"secret-a"}]}\n');
    await writeFile(connectionsB, '{"connections":[{"id":"local-b","baseUrl":"http://127.0.0.1:4100","apiKey":"secret-b"}]}\n');
    const sentinelHashA = await sha(connectionsA);
    const sentinelHashB = await sha(connectionsB);

    const hostA = createStandaloneHost({
      cwd: rootA,
      env: {
        EVALS_RESULTS_DIR: join(rootA, "results"),
        EVALS_DB_PATH: join(rootA, "custom", "evals.db"),
        EVALS_CONNECTIONS_FILE: connectionsA,
        EVALS_CONNECTIONS_FILE_CONFLICT: connectionsB,
        DATABASE_URL: "",
      },
      now: () => "2026-12-15T00:00:00.000Z",
    });
    const hostB = createStandaloneHost({
      cwd: rootB,
      env: {
        EVALS_RESULTS_DIR: join(rootB, "results"),
        EVALS_DB_PATH: join(rootB, "custom", "evals.db"),
        EVALS_CONNECTIONS_FILE: connectionsB,
        DATABASE_URL: "",
      },
      now: () => "2026-12-15T00:00:00.000Z",
    });
    expect(hostA.paths.connectionsFile).toBe(connectionsA);
    expect(hostB.paths.connectionsFile).toBe(connectionsB);

    // Local fixture through EvalRunner + standalone stores.
    const store = await hostA.createStore();
    let batchTrial;
    try {
      const result = await new EvalRunner().run({
        suite,
        suitePath: "suite.yaml",
        target,
        targetAdapter: adapter(),
        environmentResolver,
        store,
        artifactStore: await hostA.createArtifactStore(),
        k: 1,
        concurrency: 1,
        host: hostA,
      });
      expect(result.bundleDir.startsWith(rootA)).toBe(true);
      batchTrial = (await (await RunBundleReader.open(result.bundleDir)).trials())[0]!;
      const stored = await store.getRun(result.runId);
      expect(stored?.runId).toBe(result.runId);
    } finally {
      store.close();
    }

    // Embedded fixture in the same process with conflicting host config.
    const compiled = compilePlan({ suite, suiteHash: "" }, capabilities, { now: "2026-12-15T00:00:00.000Z", targetId: target.id });
    expect(compiled.ok).toBe(true);
    let embeddedTrial;
    const embeddedProgress: string[] = [];
    embeddedTrial = await executeTrial(compiled.plan!, { taskId: "one", trial: 1 }, {
      runId: "embedded-run",
      target,
      targetAdapter: adapter(),
      environmentResolver,
      evidenceSink: { recordTrial(trial) { embeddedTrial = trial; } },
      clock: { now: () => "2026-12-15T00:00:00.000Z" },
      onProgress: (event) => embeddedProgress.push(event.type),
    });
    expect(embeddedTrial).toBeDefined();
    expect(embeddedProgress).toEqual(["trial.started", "trial.done"]);

    const comparable = (trial: NonNullable<typeof batchTrial>) => ({
      taskId: trial.taskId,
      trial: trial.trial,
      status: trial.status,
      grades: trial.grades,
      score: trial.score,
      passed: trial.passed,
      hardGateViolations: trial.hardGateViolations,
      dimensions: trial.dimensions,
      failureCategory: trial.failureCategory,
      execution: trial.execution,
    });
    expect(comparable(batchTrial!)).toEqual(comparable(embeddedTrial!));

    // The embedded invocation left the other workspace and both connection registries untouched.
    expect(await sha(connectionsA)).toBe(sentinelHashA);
    expect(await sha(connectionsB)).toBe(sentinelHashB);
    expect(await readdir(join(rootB, "results")).catch(() => [])).toEqual([]);
    expect(await readdir(join(rootB, "custom")).catch(() => [])).toEqual([]);
    expect(await readdir(join(rootB, "bundle")).catch(() => [])).toEqual([]);
  });
});
