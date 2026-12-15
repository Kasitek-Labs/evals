import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DerivationLineage } from "@kasitek/evals-contracts";
import {
  FileLineageRegistry,
  InMemoryLineageRegistry,
  WithdrawnArtifactError,
  assertEligible,
  checkEligibility,
  derivationForBundle,
  derivationForRecording,
  derivationForRegrade,
  purgeArtifactsForSubject,
} from "../src/lineage.js";
import { createRecording } from "../src/replay.js";

function derivation(resultId: string, dependsOn: string[], extra: Partial<DerivationLineage> = {}): DerivationLineage {
  return {
    schemaVersion: "1.0",
    resultId,
    kind: "bundle",
    dependsOn,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

describe("EVL-20 derivation lineage and withdrawal", () => {
  it("makes transitive dependents ineligible when a fixture is withdrawn", async () => {
    const registry = new InMemoryLineageRegistry();
    await registry.record(derivation("res-b", ["fx-1"]));
    await registry.record(derivation("res-a", ["res-b"]));
    await registry.record(derivation("res-clean", ["fx-2"]));
    expect((await checkEligibility(registry, "res-a")).eligible).toBe(true);

    await registry.withdraw("fx-1", { reason: "fixture recalled", at: "2026-01-02T00:00:00.000Z" });
    const verdict = await checkEligibility(registry, "res-a");
    expect(verdict.eligible).toBe(false);
    expect(verdict.withdrawnDependencies).toEqual(["fx-1"]);
    expect((await checkEligibility(registry, "res-clean")).eligible).toBe(true);
    expect(await registry.dependentsOf("fx-1")).toEqual(["res-a", "res-b"]);
    await expect(assertEligible(registry, "res-a")).rejects.toBeInstanceOf(WithdrawnArtifactError);
  });

  it("purges tombstone-first with retryable partial failures and no resurrection", async () => {
    const registry = new InMemoryLineageRegistry();
    await registry.record(derivation("subject-1", [], { artifactPaths: ["a.json", "b.json", "c.json"] }));
    await registry.record(derivation("dependent-1", ["subject-1"]));
    const calls: string[] = [];
    let failB = true;
    const purger = {
      async purge(path: string) {
        calls.push(path);
        if (path === "b.json" && failB) throw new Error("delete failed");
      },
    };
    const first = await purgeArtifactsForSubject(registry, purger, "subject-1", { reason: "recall" });
    expect(first.purged).toEqual(["a.json", "c.json"]);
    expect(first.failures).toEqual([{ path: "b.json", message: "delete failed" }]);
    expect(first.invalidatedResults).toEqual(["dependent-1"]);
    // Withdrawal landed before deletion finished: reads already denied.
    expect(await registry.isWithdrawn("subject-1")).toBe(true);
    expect((await registry.derivationFor("subject-1"))?.artifactPaths).toEqual(["b.json"]);

    failB = false;
    const retry = await purgeArtifactsForSubject(registry, purger, "subject-1");
    expect(retry.purged).toEqual(["b.json"]);
    expect(retry.failures).toEqual([]);
    expect((await registry.derivationFor("subject-1"))?.artifactPaths).toEqual([]);
    // Retry only re-attempted the remaining path; nothing was restored.
    expect(calls).toEqual(["a.json", "b.json", "c.json", "b.json"]);
    await expect(registry.record(derivation("subject-1", []))).rejects.toBeInstanceOf(WithdrawnArtifactError);
  });

  it("persists withdrawal across registry instances so stale copies stay denied", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-lineage-"));
    const registryPath = join(dir, "lineage.json");
    const staleReport = join(dir, "cached-report.json");
    await writeFile(staleReport, JSON.stringify({ runId: "run-1", passAt1: 1 }));

    const first = new FileLineageRegistry(registryPath);
    await first.record(derivation("run-1", ["fx-9"]));
    await first.withdraw("fx-9", { reason: "fixture recalled" });

    const reopened = new FileLineageRegistry(registryPath);
    expect(await readFile(staleReport, "utf8")).toContain("run-1");
    await expect(assertEligible(reopened, "run-1")).rejects.toThrow(/withdrawn/);
    expect((await checkEligibility(reopened, "run-1")).withdrawnDependencies).toEqual(["fx-9"]);
  });

  it("builds opaque derivation records for bundles, recordings and regrades", async () => {
    const recording = createRecording({
      task: { id: "book", turns: [{ content: "book it" }] },
      execution: {
        status: "completed",
        finalOutput: "booked",
        transcript: [],
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
      },
      fixtureRevision: "fx-42",
      now: "2026-01-01T00:00:00.000Z",
    });
    const recordingDerivation = derivationForRecording(recording, ["recording.json"]);
    expect(recordingDerivation).toMatchObject({
      resultId: recording.recordingId,
      fixtureRevision: "fx-42",
      dependsOn: ["fx-42"],
      artifactPaths: ["recording.json"],
    });
    const bundleDerivation = derivationForBundle({ runId: "run-1", sourceCaptureId: "capture-1" });
    expect(bundleDerivation.dependsOn).toEqual(["capture-1"]);
    const regradeDerivation = derivationForRegrade(
      {
        schemaVersion: "1.0",
        evidenceId: "regrade_x",
        taskId: "book",
        sourceRecordingId: recording.recordingId,
        sourceDigest: recording.digest,
        fixtureRevision: "fx-42",
        grades: [],
        score: 1,
        passed: true,
        hardGateViolations: 0,
        digest: "d",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      recording,
    );
    expect(regradeDerivation.regradeOf).toBe(recording.recordingId);
    expect(regradeDerivation.dependsOn).toEqual([recording.recordingId, "fx-42"]);
  });
});
