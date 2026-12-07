import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EvalsConfig } from "../src/config.js";
import { pruneArtifacts } from "../src/eval-prune.js";

function config(jobDir: string, stagingDir: string): EvalsConfig {
  return {
    environment: "test",
    databaseUrl: "postgresql://unused",
    evalDatabaseUrl: "postgresql://unused",
    productDatabaseUrl: "postgresql://unused",
    host: "127.0.0.1",
    port: 4600,
    operatorToken: "evals-test-operator-token-000000",
    repoRoot: process.cwd(),
    jobDir,
    stagingDir,
    artifactMaxBytes: 1024,
    artifactMaxTotalBytes: 4096,
    jobRetentionDays: 30,
    maxConcurrentAttempts: 4,
    codeRevisionOverride: "test",
    imageDigest: "test",
    runtimeVersion: "test",
    modelId: "test",
    adapterVersions: { core: "1" },
    evalDatabase: { host: "127.0.0.1", port: 5432, database: "evals", role: "evals_admin" },
    productDatabase: { host: "127.0.0.1", port: 5432, database: "agents", role: "agents_admin" },
    billingEnforcement: "sandbox",
    modelMode: "deterministic",
    identityMode: "seed",
    networkPolicy: "loopback",
  };
}

test("prunes old job and staging directories with a dry run", async () => {
  const root = await mkdtemp(join(tmpdir(), "evals-prune-"));
  const jobDir = join(root, "jobs");
  const stagingDir = join(root, "staging");
  const old = join(jobDir, "old-job");
  const current = join(jobDir, "current-job");
  const oldStage = join(stagingDir, "old-attempt");
  await mkdir(old, { recursive: true });
  await mkdir(current, { recursive: true });
  await mkdir(oldStage, { recursive: true });
  await writeFile(join(old, "result.json"), "old");
  await writeFile(join(current, "result.json"), "new");
  await writeFile(join(oldStage, "manifest.json"), "old");
  const oldTime = new Date(Date.now() - 60 * 24 * 60 * 60 * 1_000);
  await utimes(old, oldTime, oldTime);
  await utimes(oldStage, oldTime, oldTime);

  const dry = await pruneArtifacts(config(jobDir, stagingDir), 30, true);
  assert.equal(dry.deleted.length, 2);
  assert.equal(dry.deleted.some((entry) => entry.path === old), true);
  assert.equal(dry.deleted.some((entry) => entry.path === oldStage), true);
  assert.deepEqual((await readdir(jobDir)).sort(), ["current-job", "old-job"]);

  const applied = await pruneArtifacts(config(jobDir, stagingDir), 30, false);
  assert.equal(applied.deleted.length, 2);
  assert.deepEqual(await readdir(jobDir), ["current-job"]);
  await assert.rejects(readdir(oldStage));
  await rm(root, { recursive: true, force: true });
});
