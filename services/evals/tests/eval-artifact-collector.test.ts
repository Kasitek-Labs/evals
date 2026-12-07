import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EvalsConfig } from "../src/config.js";
import type { SandboxDetail } from "../src/store.js";
import {
  collectAttemptArtifacts,
  readStagedArtifacts,
  removeStagedArtifacts,
} from "../src/eval-artifact-collector.js";
import type { AgentTrace } from "../src/chat-types.js";

const content = Buffer.from("report body", "utf8");
const digest = createHash("sha256").update(content).digest("hex");

function config(stagingDir: string): EvalsConfig {
  return {
    environment: "test",
    databaseUrl: "postgresql://unused",
    evalDatabaseUrl: "postgresql://unused",
    productDatabaseUrl: "postgresql://unused",
    host: "127.0.0.1",
    port: 4600,
    operatorToken: "evals-test-operator-token-000000",
    repoRoot: process.cwd(),
    jobDir: join(stagingDir, "jobs"),
    stagingDir,
    artifactMaxBytes: 64,
    artifactMaxTotalBytes: 128,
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

function sandbox(sessionFile: string, kind = "sandbox"): SandboxDetail {
  return {
    sandbox: {
      id: "sandbox-1",
      product: "agents",
      status: "ready",
      profile: "local",
      provisioningError: null,
      provisioningSteps: [],
      provisionedAt: null,
      runtime: { kind, sessionFile },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    version: null,
    workspaceRefs: [],
    pair: null,
  } as SandboxDetail;
}

test("collects, verifies, caps and stages artifacts with native export", async () => {
  const root = await mkdtemp(join(tmpdir(), "evals-collector-"));
  const sessionFile = join(root, "session.json");
  await writeFile(sessionFile, JSON.stringify({
    origin: "http://127.0.0.1:4100",
    organizationId: "org-1",
    session: "session-value",
  }));
  const traces: AgentTrace[] = [{
    task: { id: "task-1" },
    operations: [],
    events: [],
    artifacts: [
      {
        id: "artifact-good",
        taskId: "task-1",
        name: "report.md",
        contentType: "text/markdown",
        bytes: content.byteLength,
        contentDigest: digest,
        downloadPath: "/api/artifacts/good",
      },
      {
        id: "artifact-bad",
        taskId: "task-1",
        name: "bad.md",
        contentType: "text/markdown",
        contentDigest: "0".repeat(64),
        downloadPath: "/api/artifacts/bad",
      },
      {
        id: "artifact-large",
        taskId: "task-1",
        name: "large.bin",
        contentType: "application/octet-stream",
        downloadPath: "/api/artifacts/large",
      },
    ],
  }];
  const manifest = await collectAttemptArtifacts(
    config(root),
    "attempt-1",
    sandbox(sessionFile),
    traces,
    ["task-1"],
    {
      download: async (path) => {
        if (path.endsWith("/large")) {
          return { content: new Uint8Array(65), contentType: "application/octet-stream" };
        }
        return { content: new Uint8Array(content), contentType: "text/markdown" };
      },
      historyExport: async () => ({ schemaVersion: "execution-export.v1", task: "task-1" }),
    },
  );
  assert.equal(manifest.status, "partial");
  assert.equal(manifest.entries.filter((entry) => entry.status === "ok").length, 1);
  assert.equal(manifest.entries.find((entry) => entry.id === "artifact-good")?.verified, true);
  assert.match(
    manifest.entries.find((entry) => entry.id === "artifact-bad")?.reason ?? "",
    /SHA-256/,
  );
  assert.match(
    manifest.entries.find((entry) => entry.id === "artifact-large")?.reason ?? "",
    /exceeds 64 bytes/,
  );
  assert.equal(manifest.nativeExport.status, "complete");

  const staged = await readStagedArtifacts(config(root), "attempt-1");
  assert.ok(staged);
  assert.equal(staged.files.length, 1);
  assert.equal(staged.files[0]!.content.toString(), content.toString());
  assert.ok(staged.nativeExport?.toString().includes("execution-export.v1"));

  await writeFile(join(root, "attempt-1", "manifest.json"), JSON.stringify({
    ...manifest,
    entries: [{
      ...manifest.entries.find((entry) => entry.id === "artifact-good"),
      path: "../escape.txt",
    }],
  }));
  const escaped = await readStagedArtifacts(config(root), "attempt-1");
  assert.ok(escaped);
  assert.equal(escaped.files.length, 0);

  await removeStagedArtifacts(config(root), "attempt-1");
  assert.equal(await readStagedArtifacts(config(root), "attempt-1"), null);
  await rm(root, { recursive: true, force: true });
});

test("records unavailable artifact export for API environments", async () => {
  const root = await mkdtemp(join(tmpdir(), "evals-collector-api-"));
  const manifest = await collectAttemptArtifacts(
    config(root),
    "attempt-api",
    sandbox(join(root, "missing-session.json"), "api"),
    [{ task: { id: "task-api" }, operations: [], events: [], artifacts: [] }],
    ["task-api"],
  );
  assert.equal(manifest.status, "unavailable");
  assert.match(manifest.reason ?? "", /Application API does not expose artifact export/);
  assert.equal(manifest.nativeExport.status, "unavailable");
  await rm(root, { recursive: true, force: true });
});
