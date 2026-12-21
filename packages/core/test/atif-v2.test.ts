import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AtifV2Evidence,
  RunManifest,
  RunSummary,
  SuiteSpec,
  TrialResult,
} from "@kasitek/evals-contracts";
import { validateAtifV2Ndjson } from "@kasitek/evals-contracts";
import { RunBundleReader, RunBundleWriter, atifV2CaptureFileName } from "../src/bundle.js";

const examples = join(
  import.meta.dirname,
  "../../contracts/schemas/atif/v2.0/examples",
);

describe("ATIF v2 bundle persistence", () => {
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
      },
    ],
  };
  const manifest: RunManifest = {
    schemaVersion: "1.0",
    runId: "run-1",
    startedAt: "2026-01-01T00:00:00.000Z",
    harnessVersion: "0.2.0",
    target: { id: "nexus", title: "Nexus", adapter: "agent-server" },
    suite: { id: "smoke", title: "Smoke", schemaVersion: "1.0" },
    cliArgs: [],
    environment: { node: process.version, platform: process.platform },
    redaction: { applied: true, envKeys: [] },
  };
  const summary: RunSummary = {
    schemaVersion: "1.0",
    runId: "run-1",
    targetId: "nexus",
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
    modelCalls: 2,
    toolCalls: 1,
    totalTokens: 30,
    costUsd: 0.01,
    costPerPassedTask: 0.01,
    tasks: [],
  };

  it("writes native ATIF v2 documents, capture metadata, and verifies checksums", async () => {
    const eventsNdjson = readFileSync(join(examples, "session.atif-e.jsonl"), "utf8");
    const trajectoriesNdjson = readFileSync(join(examples, "session.atif.jsonl"), "utf8");
    expect(validateAtifV2Ndjson(eventsNdjson).valid).toBe(true);
    expect(validateAtifV2Ndjson(trajectoriesNdjson).valid).toBe(true);
    const atifV2: AtifV2Evidence = {
      schemaVersion: "ATIF-v2.0",
      source: "native",
      producer: "nexus-agent-server",
      capturedAt: "2026-01-01T00:00:01.000Z",
      coverage: {
        trajectory: "reported",
        model_calls: "reported",
        tools: "reported",
        tokens: "reported",
        cost: "reported",
      },
      warnings: [],
      runs: [
        {
          runId: "run-1",
          sessionId: "sess-1",
          documents: [
            { format: "events", schemaVersion: "ATIF-v2.0", ndjson: eventsNdjson, recordCount: 10 },
            { format: "trajectories", schemaVersion: "ATIF-v2.0", ndjson: trajectoriesNdjson, recordCount: 7 },
          ],
          warnings: [],
          metrics: { modelCalls: 2, toolCalls: 2, inputTokens: 100, outputTokens: 20 },
        },
      ],
    };
    const trial: TrialResult = {
      runId: "run-1",
      taskId: "hello",
      taskTitle: "Hello",
      trial: 1,
      trialId: "hello:1",
      targetId: "nexus",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
      status: "completed",
      execution: {
        status: "completed",
        finalOutput: "hello",
        transcript: [{ role: "assistant", content: "hello" }],
        toolCalls: [{ id: "c1", name: "echo", arguments: {}, status: "ok" }],
        approvals: [],
        metrics: { latencyMs: 1000, turns: 1, modelCalls: 2, toolCalls: 1, totalTokens: 120 },
        atifV2,
      },
      grades: [],
      score: 1,
      passed: true,
      hardGateViolations: 0,
    };
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-atif-v2-"));
    const writer = await RunBundleWriter.create({ dir, manifest, suite });
    await writer.appendTrial(trial);
    await writer.writeSummary(summary);
    const capturePath = join(dir, atifV2CaptureFileName("hello", 1));
    const pendingCapture = JSON.parse(await readFile(capturePath, "utf8"));
    expect(pendingCapture.finalizationState).toBe("pending");
    expect(pendingCapture.runs[0].documents[0].ndjson).toBeUndefined();
    await writer.finalize();

    const eventsFile = await readFile(join(dir, "trajectories/hello-trial-1-run-1.atif-e.jsonl"), "utf8");
    const trajectoryFile = await readFile(join(dir, "trajectories/hello-trial-1-run-1.atif.jsonl"), "utf8");
    expect(eventsFile).toBe(eventsNdjson);
    expect(trajectoryFile).toBe(trajectoriesNdjson);
    const capture = JSON.parse(await readFile(capturePath, "utf8"));
    expect(capture.manifestVersion).toBe("1.0");
    expect(capture.finalizationState).toBe("finalized");
    expect(capture.source).toBe("native");
    expect(capture.captureMode).toBe("post_run");
    expect(capture.trial).toMatchObject({
      runId: "run-1",
      taskId: "hello",
      taskTitle: "Hello",
      trial: 1,
      trialId: "hello:1",
      targetId: "nexus",
    });
    expect(capture.redaction).toEqual({ applied: true, envKeys: [] });
    expect(capture.runs[0].documents).toHaveLength(2);
    expect(capture.runs[0].metrics).toMatchObject({ modelCalls: 2, toolCalls: 2 });
    expect(capture.runs[0].documents[0]).toMatchObject({
      format: "events",
      schemaVersion: "ATIF-v2.0",
      file: "trajectories/hello-trial-1-run-1.atif-e.jsonl",
      bytes: Buffer.byteLength(eventsNdjson, "utf8"),
      sha256: createHash("sha256").update(eventsNdjson).digest("hex"),
    });

    const reader = await RunBundleReader.open(dir);
    expect((await reader.verify()).ok).toBe(true);
    expect((await reader.trials())[0]?.execution.atifV2?.source).toBe("native");
  });
});
