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
