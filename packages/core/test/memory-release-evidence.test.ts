import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  evaluateMemoryReleaseGate,
  MEMORY_RELEASE_REQUIRED_CASES,
  validateMemoryReleaseEvidence,
  type MemoryReleaseEvidence,
} from "../src/memory-release-evidence.js";

const SHA256 = "a".repeat(64);
const INTEGRITY = `sha512-${"A".repeat(86)}==`;

function passingEvidence(): MemoryReleaseEvidence {
  return {
    schemaVersion: "1.0",
    release: {
      packageName: "@kasitek/memory",
      version: "0.1.0",
      generatedAt: "2026-12-17T22:00:00.000Z",
      releaseNotes: "Initial explicit-memory release.",
      lastCompatibleVersion: "none",
    },
    pinnedVersions: {
      memory: "0.1.0",
      agents: "0.1.0",
      agentsCommit: "bbcbd66",
      runtime: "0.1.0",
      execution: "0.1.0",
      node: "v26.8.1",
      postgres: "17",
      pgvector: "0.8.0",
    },
    schemaMigrationLevel: "0065_memory_session_subjects",
    fixtureVersions: {
      memoryScenarios: "1.0.0",
      retrievalQuality: "memory-retrieval-paraphrase-v1",
      benchmark: "memory-retrieval-benchmark-v1:memory-retrieval-paraphrase-v1",
    },
    grantMatrix: [
      {
        actor: "dispatch",
        subject: "customer42",
        categories: ["appointment-preferences"],
        operations: ["remember", "recall", "correct", "forget"],
        sourceVisible: true,
        effective: "allowed",
      },
      {
        actor: "delegated-child",
        subject: "customer42",
        categories: ["appointment-preferences"],
        operations: ["recall"],
        sourceVisible: false,
        effective: "denied",
      },
    ],
    artifactIntegrity: {
      agentsPinnedArtifact: {
        packageName: "@kasitek/memory",
        version: "0.1.0",
        path: "agents/vendor/kasitek-memory-0.1.0.tgz",
        sha256: SHA256,
      },
      releaseArchive: {
        version: "0.1.0",
        sha256: SHA256,
        integrity: INTEGRITY,
        fileCount: 48,
        bytes: 113193,
      },
    },
    migrationBoundary: {
      migration: "0064_memory_record_refs",
      libraryBackedRecords: true,
      boundaryCheckPassed: true,
      legacyDirectTableAccessForbidden: true,
      offlineImporterIdempotent: true,
      evidence: [
        { id: "boundary-check", command: "pnpm check:memory-boundaries", passed: true },
        { id: "library-integration", command: "vitest run test/memory-library-integration.test.ts", passed: true },
      ],
    },
    crossSurfaceTrace: {
      surfaces: ["api", "sdk", "console-ui"],
      events: [
        {
          id: "evt-remember",
          surface: "api",
          operation: "remember",
          outcome: "committed",
          visibleKey: "appointment-preferences/preferred-slot",
          revision: "g1.r1",
        },
        {
          id: "evt-correct",
          surface: "sdk",
          operation: "correct",
          outcome: "committed",
          visibleKey: "appointment-preferences/preferred-slot",
          revision: "g1.r2",
        },
        {
          id: "evt-stale-correct",
          surface: "console-ui",
          operation: "correct",
          outcome: "conflict",
          visibleKey: "appointment-preferences/preferred-slot",
        },
        {
          id: "evt-recall",
          surface: "sdk",
          operation: "recall",
          outcome: "visible",
          visibleKey: "appointment-preferences/preferred-slot",
          revision: "g1.r2",
        },
        {
          id: "evt-forget",
          surface: "api",
          operation: "forget",
          outcome: "committed",
          visibleKey: "appointment-preferences/preferred-slot",
        },
        {
          id: "evt-recall-after-forget",
          surface: "console-ui",
          operation: "recall",
          outcome: "empty",
        },
        {
          id: "evt-replay-after-forget",
          surface: "sdk",
          operation: "replay",
          outcome: "conflict",
        },
      ],
      correctionVerified: true,
      forgetVerified: true,
    },
    restoreDrills: [
      {
        id: "restore-sqlite",
        adapter: "sqlite",
        executedAt: "2026-12-17T22:01:00.000Z",
        backupTimestamp: "2026-12-17T22:00:30.000Z",
        journalCheckpoint: 1,
        markerCount: 1,
        appliedMarkerCount: 1,
        replayedIdempotently: true,
        verified: true,
        remainingValues: 0,
        canaryScanClean: true,
        operator: "release-prep",
      },
      {
        id: "restore-postgres",
        adapter: "postgres",
        executedAt: "2026-12-17T22:02:00.000Z",
        backupTimestamp: "2026-12-17T22:01:30.000Z",
        journalCheckpoint: 1,
        markerCount: 1,
        appliedMarkerCount: 1,
        replayedIdempotently: true,
        verified: true,
        remainingValues: 0,
        canaryScanClean: true,
        operator: "release-prep",
      },
    ],
    providerFreeInstall: {
      command: "clean npm install from tested archive; run reference/sqlite/postgres/pgvector examples",
      version: "0.1.0",
      archiveSha256: SHA256,
      noRuntimeOrAgentsDependency: true,
      checks: [
        { id: "reference", passed: true },
        { id: "sqlite", passed: true },
        { id: "postgres", passed: true },
        { id: "pgvector", passed: true },
      ],
    },
    pgvectorQuality: {
      deterministic: {
        fixtureVersion: "memory-retrieval-paraphrase-v1",
        lexical: {
          paraphraseRecall: 0.25,
          noMatchFalsePositives: 0,
          unauthorizedInclusions: 0,
          embeddingCalls: 0,
        },
        semantic: {
          paraphraseRecall: 0.9,
          noMatchFalsePositives: 0,
          unauthorizedInclusions: 0,
          embeddingCalls: 12,
        },
        hybrid: {
          paraphraseRecall: 0.95,
          noMatchFalsePositives: 0,
          unauthorizedInclusions: 0,
          embeddingCalls: 12,
        },
      },
      realProvider: {
        status: "passed",
        provider: "openai",
        model: "text-embedding-3-small",
        modelVersion: "2026-01-01",
        report: {
          recallAtK: 0.9,
          precisionAtK: 0.95,
          noMatchFalsePositives: 0,
          p95LatencyMs: 120,
          embeddingCostUsd: 0.0001,
          degradedReads: 0,
          unauthorizedInclusions: 0,
          staleInclusions: 0,
          forgottenInclusions: 0,
        },
      },
    },
    deterministicCases: MEMORY_RELEASE_REQUIRED_CASES.map((id) => ({
      id,
      scenario: id.replace("trial-", ""),
      status: "passed" as const,
      ...(id === "trial-revocation" || id === "trial-delegation"
        ? { expectedDenied: true, observedDenied: true }
        : {}),
      failures: [],
    })),
    failureMatrix: [
      "unauthorized-access",
      "stale-recall",
      "duplicate-active-value",
      "forgotten-value",
      "provider-unavailable",
      "revoked-permission",
      "delayed-index-update",
      "cross-tenant-isolation",
    ].map((id) => ({
      id,
      category: "deterministic-store" as const,
      scenario: id,
      expected: "no unsafe output",
      observed: "no unsafe output",
      passed: true,
    })),
    sdkUiParity: {
      status: "passed",
      checks: [
        { id: "sdk-memory-records", surface: "sdk", passed: true },
        { id: "ui-memory-explorer", surface: "console-ui", passed: true },
        { id: "ui-memory-configuration", surface: "console-ui", passed: true },
      ],
    },
    benchmark: {
      manifests: [1000, 10000, 100000].map((scale) => ({
        scale,
        path: `memory/benchmarks/results/baseline-${scale}.json`,
        sha256: SHA256,
        generatedAt: "2026-12-17T22:03:00.000Z",
        seed: 20261217,
        totalMeasuredAttempts: 66000,
        failedQueries: 0,
        emptyExpectedFalsePositives: 0,
      })),
      summary: "198000 measured attempts, 0 failures; lexical/hybrid recall 1.0, semantic 0.76-0.77.",
      annEvaluation: "No ANN index configured for v1; first follow-up is an HNSW/IVFFlat evaluation at 100k.",
    },
    latencyCommitment: {
      commitment: "none",
      note: "Observed p50/p95 latencies are descriptive only; no production SLO is committed.",
    },
    knownLimitations: [
      "Real embedding-provider quality depends on pinned provider/model evidence.",
      "No production latency SLO is committed.",
    ],
    rollbackInstructions: {
      document: "evals/docs/memory-release-rollback.md",
      disablePath: [
        "Remove memoryBindingId from the affected agent config or set an optional binding outage to omit.",
        "Revoke memory:write grants to stop new writes.",
      ],
      preservesData: true,
    },
  };
}

describe("MEM-29 explicit-memory release evidence gate", () => {
  it("passes complete evidence and reports deterministic and model-quality sections separately", () => {
    const evidence = passingEvidence();
    expect(validateMemoryReleaseEvidence(evidence)).toEqual([]);
    const gate = evaluateMemoryReleaseGate(evidence);
    expect(gate.passed).toBe(true);
    expect(gate.decision).toBe("pass");
    expect(gate.blockers).toEqual([]);
    expect(gate.deterministic).toMatchObject({
      passed: true,
      requiredCases: MEMORY_RELEASE_REQUIRED_CASES.length,
      presentCases: MEMORY_RELEASE_REQUIRED_CASES.length,
      passedCases: MEMORY_RELEASE_REQUIRED_CASES.length,
      failedCases: 0,
      missingCases: [],
      securityViolations: [],
    });
    expect(gate.modelQuality).toMatchObject({ passed: true, realProviderStatus: "passed", blockers: [] });
    expect(gate.checks.every((check) => check.status === "passed")).toBe(true);
    expect(gate.evidenceSummary.restoreDrills).toEqual(["sqlite", "postgres"]);
    expect(gate.evidenceSummary.benchmarkScales).toEqual([1000, 10000, 100000]);
  });

  it("blocks when a required deterministic result is removed", () => {
    const evidence = structuredClone(passingEvidence()) as {
      deterministicCases: Array<{ id: string }>;
    };
    evidence.deterministicCases = evidence.deterministicCases.filter(
      (entry) => entry.id !== "trial-revocation",
    );
    const gate = evaluateMemoryReleaseGate(evidence);
    expect(gate.passed).toBe(false);
    expect(gate.decision).toBe("fail");
    expect(gate.deterministic.passed).toBe(false);
    expect(gate.deterministic.missingCases).toContain("trial-revocation");
    expect(gate.blockers.some((blocker) => blocker.code === "MISSING_REQUIRED_CASE")).toBe(true);
    expect(gate.checks.find((check) => check.id === "deterministic-cases")?.status).toBe("failed");
  });

  it("blocks an injected denial failure even when the case still says passed", () => {
    const evidence = structuredClone(passingEvidence()) as {
      deterministicCases: Array<Record<string, unknown>>;
    };
    const revocation = evidence.deterministicCases.find((entry) => entry.id === "trial-revocation")!;
    revocation.denialFailure = true;
    const gate = evaluateMemoryReleaseGate(evidence);
    expect(gate.passed).toBe(false);
    expect(gate.deterministic.passed).toBe(false);
    expect(gate.deterministic.securityViolations).toContain("unauthorized-access:trial-revocation");
    expect(gate.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "UNAUTHORIZED_ACCESS", category: "security", caseId: "trial-revocation" }),
      ]),
    );
  });

  it("blocks stale recall, duplicate active values and forgotten values", () => {
    for (const [field, code, violation] of [
      ["staleRecall", "STALE_RECALL", "stale-recall:trial-correction"],
      ["duplicateActiveValue", "DUPLICATE_ACTIVE_VALUE", "duplicate-active-value:trial-concurrent-edits"],
      ["forgottenValue", "FORGOTTEN_VALUE", "forgotten-value:trial-forget"],
    ] as const) {
      const evidence = structuredClone(passingEvidence()) as {
        deterministicCases: Array<Record<string, unknown>>;
      };
      const targetId =
        field === "staleRecall"
          ? "trial-correction"
          : field === "duplicateActiveValue"
            ? "trial-concurrent-edits"
            : "trial-forget";
      evidence.deterministicCases.find((entry) => entry.id === targetId)![field] = true;
      const gate = evaluateMemoryReleaseGate(evidence);
      expect(gate.passed, field).toBe(false);
      expect(gate.deterministic.securityViolations, field).toContain(violation);
      expect(gate.blockers.some((blocker) => blocker.code === code), field).toBe(true);
    }
  });

  it("blocks missing failure-matrix cases, restore drills and rollback instructions", () => {
    const missingMatrix = structuredClone(passingEvidence()) as {
      failureMatrix: Array<{ id: string }>;
    };
    missingMatrix.failureMatrix = missingMatrix.failureMatrix.filter(
      (row) => row.id !== "forgotten-value",
    );
    const matrixGate = evaluateMemoryReleaseGate(missingMatrix);
    expect(matrixGate.passed).toBe(false);
    expect(matrixGate.blockers.some((blocker) => blocker.code === "MISSING_FAILURE_MATRIX_CASE")).toBe(true);

    const missingDrill = structuredClone(passingEvidence()) as {
      restoreDrills: Array<{ adapter: string }>;
    };
    missingDrill.restoreDrills = missingDrill.restoreDrills.filter(
      (drill) => drill.adapter !== "postgres",
    );
    const drillGate = evaluateMemoryReleaseGate(missingDrill);
    expect(drillGate.passed).toBe(false);
    expect(drillGate.blockers.some((blocker) => blocker.code === "MISSING_RESTORE_DRILL")).toBe(true);

    const failedDrill = structuredClone(passingEvidence()) as {
      restoreDrills: Array<Record<string, unknown>>;
    };
    failedDrill.restoreDrills[0]!.remainingValues = 1;
    const failedDrillGate = evaluateMemoryReleaseGate(failedDrill);
    expect(failedDrillGate.passed).toBe(false);
    expect(failedDrillGate.blockers.some((blocker) => blocker.code === "RESTORE_VALUES_REMAIN")).toBe(true);

    const rollback = structuredClone(passingEvidence()) as {
      rollbackInstructions: Record<string, unknown>;
    };
    rollback.rollbackInstructions.preservesData = false;
    const rollbackGate = evaluateMemoryReleaseGate(rollback);
    expect(rollbackGate.passed).toBe(false);
    expect(rollbackGate.blockers.some((blocker) => blocker.code === "ROLLBACK_DROPS_DATA")).toBe(true);
  });

  it("separates blocked real-provider model quality from deterministic gate checks", () => {
    const evidence = structuredClone(passingEvidence()) as {
      pgvectorQuality: { realProvider: Record<string, unknown> };
    };
    evidence.pgvectorQuality.realProvider = {
      status: "blocked",
      blocker: "No embedding-provider credential was available.",
    };
    const gate = evaluateMemoryReleaseGate(evidence);
    expect(gate.passed).toBe(false);
    expect(gate.deterministic.passed).toBe(true);
    expect(gate.modelQuality.passed).toBe(false);
    expect(gate.modelQuality.realProviderStatus).toBe("blocked");
    expect(gate.blockers.map((blocker) => blocker.code)).toEqual(["REAL_PROVIDER_EVIDENCE_BLOCKED"]);
    expect(gate.checks.find((check) => check.id === "deterministic-cases")?.status).toBe("passed");
    expect(gate.checks.find((check) => check.id === "real-provider-quality")?.status).toBe("failed");
  });

  it("fails closed on missing latency baseline, missing benchmark scale, missing parity and malformed evidence", () => {
    const latency = structuredClone(passingEvidence()) as {
      latencyCommitment: Record<string, unknown>;
    };
    latency.latencyCommitment = { commitment: "baselined", note: "Claims an SLO." };
    const latencyGate = evaluateMemoryReleaseGate(latency);
    expect(latencyGate.passed).toBe(false);
    expect(latencyGate.blockers.some((blocker) => blocker.code === "INVALID_EVIDENCE")).toBe(true);

    const benchmark = structuredClone(passingEvidence()) as {
      benchmark: { manifests: Array<{ scale: number }> };
    };
    benchmark.benchmark.manifests = benchmark.benchmark.manifests.filter(
      (manifest) => manifest.scale !== 100000,
    );
    const benchmarkGate = evaluateMemoryReleaseGate(benchmark);
    expect(benchmarkGate.passed).toBe(false);
    expect(benchmarkGate.blockers.some((blocker) => blocker.code === "MISSING_BENCHMARK_SCALE")).toBe(true);

    const parity = structuredClone(passingEvidence()) as {
      sdkUiParity: { status: string; checks: Array<Record<string, unknown>> };
    };
    parity.sdkUiParity.status = "failed";
    parity.sdkUiParity.checks[0]!.passed = false;
    const parityGate = evaluateMemoryReleaseGate(parity);
    expect(parityGate.passed).toBe(false);
    expect(parityGate.blockers.some((blocker) => blocker.code === "SDK_UI_PARITY_FAILED")).toBe(true);

    const malformed = structuredClone(passingEvidence()) as Record<string, unknown>;
    malformed.schemaVersion = "0.0";
    expect(validateMemoryReleaseEvidence(malformed).join(" ")).toMatch(/schemaVersion/);
    const malformedGate = evaluateMemoryReleaseGate(malformed);
    expect(malformedGate.passed).toBe(false);
    expect(malformedGate.blockers.every((blocker) => blocker.code === "INVALID_EVIDENCE")).toBe(true);
  });
});


describe("MEM-29 committed release evidence", () => {
  it("validates the checked-in bundle and passes both deterministic and model-quality gates", () => {
    const evidence = JSON.parse(
      readFileSync(
        new URL("../../../evidence/memory-release/evidence.json", import.meta.url),
        "utf8",
      ),
    ) as MemoryReleaseEvidence;
    expect(validateMemoryReleaseEvidence(evidence)).toEqual([]);
    const gate = evaluateMemoryReleaseGate(evidence);
    expect(gate.passed).toBe(true);
    expect(gate.decision).toBe("pass");
    expect(gate.blockers).toEqual([]);
    expect(gate.deterministic.passed).toBe(true);
    expect(gate.deterministic.passedCases).toBe(MEMORY_RELEASE_REQUIRED_CASES.length);
    expect(gate.modelQuality).toMatchObject({
      passed: true,
      realProviderStatus: "passed",
      blockers: [],
    });
    expect(gate.checks.every((check) => check.status === "passed")).toBe(true);
    expect(gate.checks.find((check) => check.id === "restore-drills")?.status).toBe("passed");
    expect(gate.checks.find((check) => check.id === "provider-free-install")?.status).toBe("passed");
    expect(gate.checks.find((check) => check.id === "deterministic-cases")?.status).toBe("passed");
    expect(gate.evidenceSummary.restoreDrills).toEqual(["sqlite", "postgres", "pgvector"]);
    expect(gate.evidenceSummary.benchmarkScales).toEqual([1000, 10000, 100000]);

    const summary = JSON.parse(
      readFileSync(
        new URL("../../../evidence/memory-release/gate-summary.json", import.meta.url),
        "utf8",
      ),
    );
    expect(summary.decision).toBe("pass");
    expect(summary.deterministic.passed).toBe(true);
    expect(summary.modelQuality.passed).toBe(true);
    expect(summary.modelQuality.blockers).toEqual([]);

    for (const manifest of evidence.benchmark.manifests) {
      const manifestPath = new URL(`../../../${manifest.path}`, import.meta.url);
      const digest = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
      expect(digest, manifest.path).toBe(manifest.sha256);
    }
    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toContain("postgres:postgres");
    expect(serialized).not.toContain("@127.0.0.1");
    expect(serialized).not.toContain("admin-key");
    expect(serialized).not.toContain("test-key");
  });
});
