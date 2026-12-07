import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { buildApi } from "../src/api.js";
import type { EvalsConfig } from "../src/config.js";
import { createPool } from "../src/db.js";
import {
  claimAttempts,
  completeAttempt,
  createCase,
  createDataset,
  createRun,
  finishRunIfDone,
  insertGrades,
  setRunError,
} from "../src/eval-store.js";
import { migrate } from "../src/migrate.js";

const databaseUrl = process.env.EVALS_TEST_DATABASE_URL;
const skip = databaseUrl
  ? false
  : "Set EVALS_TEST_DATABASE_URL to a disposable PostgreSQL database";
const operatorToken = "evals-api-test-operator-token-000000";

let app: FastifyInstance | undefined;
let pool: Pool | undefined;
let jobDir = "";
let sandboxId = "";
let agentRefId = "";

const auth = { authorization: `Bearer ${operatorToken}` };

function db(): Pool {
  assert.ok(pool, "database pool is initialized");
  return pool;
}

function config(): EvalsConfig {
  return {
    environment: "test",
    databaseUrl: databaseUrl!,
    evalDatabaseUrl: databaseUrl!,
    productDatabaseUrl: databaseUrl!,
    host: "127.0.0.1",
    port: 4600,
    operatorToken,
    repoRoot: process.cwd(),
    jobDir,
    stagingDir: join(jobDir, "staging"),
    artifactMaxBytes: 10_485_760,
    artifactMaxTotalBytes: 52_428_800,
    jobRetentionDays: 30,
    maxConcurrentAttempts: 4,
    codeRevisionOverride: "test-revision",
    imageDigest: "test-image",
    runtimeVersion: "1.7.13",
    modelId: "test-model",
    adapterVersions: { core: "1" },
    evalDatabase: { host: "127.0.0.1", port: 5432, database: "evals", role: "evals_admin" },
    productDatabase: { host: "127.0.0.1", port: 5432, database: "agents", role: "agents_admin" },
    billingEnforcement: "sandbox",
    modelMode: "deterministic",
    identityMode: "seed",
    networkPolicy: "loopback",
  };
}

before(async () => {
  if (!databaseUrl) return;
  jobDir = await mkdtemp(join(tmpdir(), "evals-api-job-"));
  await migrate(databaseUrl);
  pool = createPool(databaseUrl);
  app = buildApi(pool, config(), { logger: false });
  await db().query(
    `TRUNCATE evals.eval_judge_reviews, evals.eval_grades, evals.eval_attempts,
       evals.eval_runs, evals.eval_cases, evals.eval_dataset_versions,
       evals.eval_datasets, evals.agent_refs, evals.workspace_refs, evals.sandboxes
     CASCADE`,
  );
  sandboxId = randomUUID();
  const workspaceRefId = randomUUID();
  agentRefId = randomUUID();
  await db().query("INSERT INTO evals.sandboxes(id, product) VALUES($1, 'agents')", [sandboxId]);
  await db().query(
    `INSERT INTO evals.workspace_refs(id, sandbox_id, product_workspace_id)
     VALUES($1, $2, 'workspace-api-test')`,
    [workspaceRefId, sandboxId],
  );
  await db().query(
    `INSERT INTO evals.agent_refs(
       id, sandbox_id, workspace_ref_id, product_agent_id, product_version_id,
       composition_digest, model_routes_digest
     ) VALUES($1, $2, $3, 'product-agent', 'version-1', $4, $5)`,
    [agentRefId, sandboxId, workspaceRefId, "a".repeat(64), "b".repeat(64)],
  );
});

after(async () => {
  await app?.close();
  await pool?.end();
  if (jobDir) await rm(jobDir, { recursive: true, force: true });
});

test("serves insights, history and guarded job artifacts", { skip }, async () => {
  const dataset = await createDataset(db(), { name: "API job", product: "agents" });
  const version = dataset.versions[0]!;
  await createCase(db(), version.id, {
    key: "api-case",
    name: "API case",
    turns: ["Say hello"],
    graders: [{ type: "contains", value: ["hello"] }],
  });
  const invalidType = await app!.inject({
    method: "POST",
    url: `/v1/eval-dataset-versions/${version.id}/cases`,
    headers: auth,
    payload: { key: "invalid-type", name: "Invalid type", turns: ["hi"], graders: [{ type: "unknown" }] },
  });
  assert.equal(invalidType.statusCode, 400);
  assert.equal(invalidType.json().code, "invalid_grader");

  const invalidRegex = await app!.inject({
    method: "POST",
    url: `/v1/eval-dataset-versions/${version.id}/cases`,
    headers: auth,
    payload: { key: "invalid-regex", name: "Invalid regex", turns: ["hi"], graders: [{ type: "regex", value: "[" }] },
  });
  assert.equal(invalidRegex.statusCode, 400);
  assert.equal(invalidRegex.json().code, "invalid_grader");

  const run = await createRun(db(), {
    datasetVersionId: version.id,
    sandboxId,
    agentRefId,
    k: 1,
    manifest: {
      agent: { name: "API agent" },
      environment: { kind: "api" },
    },
    judgeModel: "test/judge",
  });

  const unauth = await app!.inject({
    method: "GET",
    url: `/v1/eval-runs/${run.id}/insights`,
  });
  assert.equal(unauth.statusCode, 401);

  const missing = randomUUID();
  for (const path of ["insights", "history", "artifacts"]) {
    const response = await app!.inject({
      method: "GET",
      url: `/v1/eval-runs/${missing}/${path}`,
      headers: auth,
    });
    assert.equal(response.statusCode, 404);
  }

  const inProgress = await app!.inject({
    method: "POST",
    url: `/v1/eval-runs/${run.id}/artifacts`,
    headers: auth,
  });
  assert.equal(inProgress.statusCode, 409);
  assert.equal(inProgress.json().code, "run_in_progress");

  const [attempt] = await claimAttempts(db(), 1);
  assert.ok(attempt);
  await completeAttempt(db(), attempt.id, {
    status: "completed",
    latencyMs: 100,
    tokens: 10,
    transcript: [{ id: "user", role: "user", text: "Say hello" }],
    trace: { turns: [{ task: { state: "completed" }, operations: [], events: [] }] },
  });
  await insertGrades(db(), attempt.id, [{
    graderKey: "contains",
    criterion: "contains hello",
    passed: true,
    score: 1,
    evidence: { expected: "hello" },
  }]);
  assert.equal(await finishRunIfDone(db(), run.id), true);

  const generated = await app!.inject({
    method: "POST",
    url: `/v1/eval-runs/${run.id}/artifacts`,
    headers: auth,
  });
  assert.equal(generated.statusCode, 201);
  const index = generated.json().artifacts as { jobName: string; files: Array<{ path: string }> };
  assert.equal(index.jobName.includes("api-agent"), true);
  assert.equal(index.files.some((file) => file.path === "summary.md"), true);

  const listed = await app!.inject({
    method: "GET",
    url: `/v1/eval-runs/${run.id}/artifacts`,
    headers: auth,
  });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.json().artifacts.files.length, index.files.length);

  const download = await app!.inject({
    method: "GET",
    url: `/v1/eval-runs/${run.id}/artifacts/file?path=summary.md`,
    headers: auth,
  });
  assert.equal(download.statusCode, 200);
  assert.equal(String(download.headers["content-type"]).startsWith("text/markdown"), true);
  assert.equal(String(download.headers["content-disposition"]).includes("summary.md"), true);
  assert.equal(download.body.includes("Pass rate"), true);

  const traversal = await app!.inject({
    method: "GET",
    url: `/v1/eval-runs/${run.id}/artifacts/file?path=..%2Fconfig.json`,
    headers: auth,
  });
  assert.equal(traversal.statusCode, 404);

  const insights = await app!.inject({
    method: "GET",
    url: `/v1/eval-runs/${run.id}/insights`,
    headers: auth,
  });
  assert.equal(insights.statusCode, 200);
  assert.ok(insights.json().insights.outcomes.passRateInterval);

  const history = await app!.inject({
    method: "GET",
    url: `/v1/eval-runs/${run.id}/history`,
    headers: auth,
  });
  assert.equal(history.statusCode, 200);
  assert.equal(history.json().history.total, 1);

  const cancelled = await createRun(db(), {
    datasetVersionId: version.id,
    sandboxId,
    agentRefId,
    k: 1,
    manifest: { agent: { name: "API agent" }, environment: { kind: "api" } },
  });
  const cancelledResponse = await app!.inject({
    method: "POST",
    url: `/v1/eval-runs/${cancelled.id}/cancel`,
    headers: auth,
  });
  assert.equal(cancelledResponse.statusCode, 200);
  const cancelledArtifacts = await app!.inject({
    method: "GET",
    url: `/v1/eval-runs/${cancelled.id}/artifacts`,
    headers: auth,
  });
  assert.equal(cancelledArtifacts.statusCode, 200);
  assert.equal(
    cancelledArtifacts.json().artifacts.files.some((file: { path: string }) =>
      file.path === "result.json"),
    true,
    "cancelling a run should export partial artifacts",
  );

  const failed = await createRun(db(), {
    datasetVersionId: version.id,
    sandboxId,
    agentRefId,
    k: 1,
    manifest: { agent: { name: "API agent" }, environment: { kind: "api" } },
  });
  await setRunError(db(), failed.id, "test failure");
  const failedArtifacts = await app!.inject({
    method: "POST",
    url: `/v1/eval-runs/${failed.id}/artifacts`,
    headers: auth,
  });
  assert.equal(failedArtifacts.statusCode, 201);
  assert.equal(
    failedArtifacts.json().artifacts.files.some((file: { path: string }) =>
      file.path === "summary.md"),
    true,
  );
});
