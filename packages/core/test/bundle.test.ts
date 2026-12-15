import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunManifest, RunSummary, SuiteSpec, TrialResult } from "@kasitek/evals-contracts";
import { RunBundleReader, RunBundleWriter } from "../src/bundle.js";

const suite: SuiteSpec = {
  schemaVersion: "1.0",
  id: "smoke",
  title: "Smoke",
  suiteKind: "regression",
  tasks: [
    {
      id: "hello",
      title: "Hello",
      turns: [{ content: "hello" }],
      graders: [{ type: "text", op: "contains", value: "hello" }],
      referenceSolution: { finalOutput: "hello" },
    },
  ],
};

const manifest: RunManifest = {
  schemaVersion: "1.0",
  runId: "run-1",
  startedAt: "2026-01-01T00:00:00.000Z",
  harnessVersion: "0.1.0",
  target: { id: "fixture", title: "Fixture", adapter: "fixture" },
  suite: { id: "smoke", title: "Smoke", schemaVersion: "1.0" },
  cliArgs: [],
  environment: { node: process.version, platform: process.platform },
  redaction: { applied: true, envKeys: [] },
};

const trial: TrialResult = {
  runId: "run-1",
  taskId: "hello",
  taskTitle: "Hello",
  trial: 1,
  targetId: "fixture",
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:00:01.000Z",
  status: "completed",
  execution: {
    status: "completed",
    finalOutput: "hello",
    transcript: [{ role: "assistant", content: "hello" }],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs: 1000, turns: 1, toolCalls: 0 },
  },
  grades: [],
  score: 1,
  passed: true,
  hardGateViolations: 0,
};

const summary: RunSummary = {
  schemaVersion: "1.0",
  runId: "run-1",
  targetId: "fixture",
  suiteId: "smoke",
  status: "completed",
  startedAt: manifest.startedAt,
  completedAt: "2026-01-01T00:00:01.000Z",
  totalTasks: 1,
  totalTrials: 1,
  passAt1: 1,
  passAtK: 1,
  passPowerK: 1,
  meanScore: 1,
  hardGateViolations: 0,
  latencyP50Ms: 1000,
  latencyP95Ms: 1000,
  totalTokens: 0,
  costUsd: 0,
  costPerPassedTask: 0,
  tasks: [],
};

describe("Run Bundle I/O", () => {
  it("round-trips a bundle and detects tampering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-"));
    const writer = await RunBundleWriter.create({ dir, manifest, suite });
    await writer.appendTrial(trial);
    await writer.writeSummary(summary);
    await writer.finalize();
    const reader = await RunBundleReader.open(dir);
    expect((await reader.trials())[0]?.taskId).toBe("hello");
    expect((await reader.verify()).ok).toBe(true);

    await writeFile(join(dir, "summary.json"), "{\"tampered\":true}\n");
    await expect(reader.verify()).rejects.toThrow(/Checksum mismatch/);
  });

  it("rejects bundles without checksums", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-"));
    const writer = await RunBundleWriter.create({ dir, manifest, suite });
    await writer.appendTrial(trial);
    await writer.writeSummary(summary);
    const reader = await RunBundleReader.open(dir);
    await expect(reader.verify()).rejects.toThrow(/checksums/);
    expect(await readFile(join(dir, "manifest.json"), "utf8")).toContain("run-1");
  });

  it("writes standalone Harbor-compatible ATIF trajectory files and verifies checksums", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-atif-"));
    const writer = await RunBundleWriter.create({ dir, manifest, suite });
    await writer.appendTrial({
      ...trial,
      trialId: "hello:1",
      execution: {
        ...trial.execution,
        trajectory: {
          schema_version: "ATIF-v1.8",
          session_id: "sess-1",
          trajectory_id: "run-1:hello:1",
          agent: { name: "fixture", version: "0.1.0" },
          steps: [
            { step_id: 1, source: "user", message: "hello" },
            { step_id: 2, source: "agent", message: "hello" },
          ],
          final_metrics: { total_steps: 2 },
        },
      },
    });
    await writer.writeSummary(summary);
    await writer.finalize();
    const reader = await RunBundleReader.open(dir);
    expect((await reader.verify()).ok).toBe(true);
    const saved = await reader.trajectory("hello", 1);
    expect(saved?.schema_version).toBe("ATIF-v1.8");
    expect(saved?.steps).toHaveLength(2);
  });
});

describe("EVL-19 immutable scoped evidence", () => {
  const secretTrial: TrialResult = {
    ...trial,
    execution: {
      ...trial.execution,
      finalOutput: "hello from tenant-acme-secret",
      transcript: [{ role: "assistant", content: "hello from tenant-acme-secret" }],
      toolCalls: [{ id: "c1", name: "search_knowledge", arguments: { query: "tenant-acme-secret" }, status: "ok" }],
    },
  };

  async function writerWithTrial(dir: string, options: { expectedTrialIds?: string[] } = {}) {
    const writer = await RunBundleWriter.create({ dir, manifest, suite, expectedTrialIds: options.expectedTrialIds });
    await writer.appendTrial(secretTrial);
    await writer.writeSummary(summary);
    return writer;
  }

  it("publishes a sanitized qualification summary with no tenant markers or transcripts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-ev19-"));
    const writer = await writerWithTrial(dir, { expectedTrialIds: ["hello:1"] });
    await writer.finalize();
    const reader = await RunBundleReader.open(dir);
    const qualification = await reader.qualificationSummary();
    expect(qualification).toMatchObject({
      runId: "run-1",
      suiteId: "smoke",
      status: "completed",
      passAt1: 1,
      totalTrials: 1,
    });
    expect(qualification?.exercisedPermissions).toContain("tool:search_knowledge");
    const raw = JSON.stringify(qualification);
    expect(raw).not.toContain("tenant-acme-secret");
    expect(raw).not.toContain("hello from");
    const committed = await reader.verifyCommitted();
    expect(committed.ok).toBe(true);
    expect(committed.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects conflicting duplicate trials and idempotently ignores identical ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-dup-"));
    const writer = await RunBundleWriter.create({ dir, manifest, suite });
    await writer.appendTrial(trial);
    await writer.appendTrial(structuredClone(trial));
    await expect(writer.appendTrial({ ...trial, score: 0 })).rejects.toThrow(/conflicting duplicate/);
    await writer.writeSummary(summary);
    const files = await writer.finalize();
    expect(files).toContain("commit.json");
    const lines = (await readFile(join(dir, "trials.jsonl"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
  });

  it("refuses completion when planned trials are missing, and detects tampering", async () => {
    const missingDir = await mkdtemp(join(tmpdir(), "evals-bundle-missing-"));
    const missingWriter = await writerWithTrial(missingDir, { expectedTrialIds: ["hello:1", "hello:2"] });
    await expect(missingWriter.finalize()).rejects.toThrow(/does not match the frozen plan/);

    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-tamper-"));
    const writer = await writerWithTrial(dir, { expectedTrialIds: ["hello:1"] });
    await writer.finalize();
    await writeFile(join(dir, "trials.jsonl"), "{}\n");
    const reader = await RunBundleReader.open(dir);
    await expect(reader.verify()).rejects.toThrow(/Checksum mismatch/);
    await expect(reader.verifyCommitted()).rejects.toThrow(/Checksum mismatch|digest/);
  });

  it("resumes a partial sink upload and refuses conflicting bytes or a premature marker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-sink-"));
    const store = new Map<string, Buffer>();
    let failAt: string | undefined = "summary.json";
    const sink = {
      async put(path: string, bytes: Buffer | string) {
        if (path === failAt) throw new Error("upload interrupted");
        store.set(path, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "utf8"));
      },
      async get(path: string) {
        return store.get(path);
      },
    };
    const writer = await writerWithTrial(dir, { expectedTrialIds: ["hello:1"] });
    await expect(writer.finalizeWithSink(sink)).rejects.toThrow(/interrupted/);
    expect(store.has("commit.json")).toBe(false);
    failAt = undefined;
    const first = await writer.finalizeWithSink(sink);
    expect(store.has("commit.json")).toBe(true);
    const second = await writer.finalizeWithSink(sink);
    expect(second.digest).toBe(first.digest);

    const conflictDir = await mkdtemp(join(tmpdir(), "evals-bundle-conflict-"));
    const conflictWriter = await writerWithTrial(conflictDir, { expectedTrialIds: ["hello:1"] });
    store.set("trials.jsonl", Buffer.from("conflicting bytes"));
    await expect(conflictWriter.finalizeWithSink(sink)).rejects.toThrow(/conflicting bytes/);
  });

  it("keeps older bundles readable without a commit marker but refuses them as committed evidence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-legacy-"));
    const writer = await RunBundleWriter.create({ dir, manifest, suite });
    await writer.appendTrial(trial);
    await writer.writeSummary(summary);
    const files = await writer.finalize();
    expect(files).toContain("commit.json");
    const { rm } = await import("node:fs/promises");
    await rm(join(dir, "commit.json"));
    await rm(join(dir, "qualification-summary.json"));
    const legacyChecksums = (await readFile(join(dir, "checksums.sha256"), "utf8"))
      .split("\n")
      .filter((line) => line.trim() && !line.includes("qualification-summary.json"))
      .join("\n");
    await writeFile(join(dir, "checksums.sha256"), `${legacyChecksums}\n`);
    const reader = await RunBundleReader.open(dir);
    expect((await reader.trials()).length).toBe(1);
    expect((await reader.verify()).ok).toBe(true);
    await expect(reader.verifyCommitted()).rejects.toThrow(/no commit marker/);
  });
});
