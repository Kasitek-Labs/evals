import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  HostingMetricSnapshot,
  HostingQualificationCatalog,
  HostingQualificationCheck,
  HostingQualificationObservation,
  HostingTargetKind,
} from "@kasitek/evals-contracts";
import {
  HostingQualificationValidationError,
  computeHostingQualificationReport,
  hostingQualificationExitCode,
  loadHostingCatalog,
  normalizeHostingObservation,
  parseHostingCatalogText,
  renderHostingQualificationReport,
  validateHostingCatalog,
} from "../src/qualification.js";

const catalogPath = fileURLToPath(
  new URL("../../../suites/qualification/hosting-qualification.yaml", import.meta.url),
);
const FIXED_NOW = "2026-12-16T12:00:00.000Z";

const CHECK_IDS = [
  "first-run-time",
  "second-agent-creation",
  "verified-domain-write",
  "grant-isolation",
  "denial",
  "rollback-guard",
  "crash-fixture",
  "console-mirror",
] as const;

function checks(overrides: Record<string, HostingQualificationCheck["status"]> = {}): HostingQualificationCheck[] {
  return CHECK_IDS.map((id) => ({
    id,
    status: overrides[id] ?? "passed",
  }));
}

function metrics(overrides: Partial<HostingMetricSnapshot> = {}): HostingMetricSnapshot {
  return {
    timeToFirstRunMs: 120_000,
    secondAgentCreationMs: 45_000,
    latency: { p50Ms: 800, p95Ms: 1_500, samples: 12 },
    cost: { runCostUsd: 0.01, usageCostUsd: 0.02, reservationSettledUsd: 0.01 },
    grantIsolation: {
      supportWriteDenied: true,
      supportProviderWrites: 0,
      crossTenantDenied: true,
      builderWriteDenied: true,
    },
    verifiedDomainWrites: { committedJobs: 1, idempotencyKeys: 1, providerReceipts: 1 },
    ...overrides,
  };
}

function observation(
  deploymentKind: HostingTargetKind = "community-self-hosted",
  overrides: Partial<HostingQualificationObservation> = {},
): HostingQualificationObservation {
  return {
    targetId: deploymentKind === "hosted" ? "hosted-pilot" : "community-local",
    deploymentKind,
    status: "passed",
    checks: checks(),
    metrics: metrics(),
    revisions: { agents: "a1", console: "c1", evals: "e1" },
    modeMatrix: {
      hostingKind: deploymentKind,
      executionModes: { inline: "tested" },
      evaluationModes: { mock: "tested" },
      uiEnabled: true,
      workerMode: "inline",
    },
    ...overrides,
  };
}

async function loadCatalog(): Promise<HostingQualificationCatalog> {
  return loadHostingCatalog(catalogPath);
}

describe("AGT-54 hosting qualification catalog", () => {
  it("loads and validates the versioned YAML catalog", async () => {
    const catalog = await loadCatalog();
    expect(catalog.schemaVersion).toBe("1.0");
    expect(catalog.catalogVersion).toBe("2026-12-16.1");
    expect(catalog.requiredTargets).toEqual(["community-self-hosted", "hosted"]);
    expect(catalog.requiredChecks).toEqual([...CHECK_IDS]);
    expect(catalog.requiredModes).toEqual({ execution: ["inline"], evaluation: ["mock"] });
    expect(catalog.thresholds).toMatchObject({
      timeToFirstRunMs: { max: 300_000 },
      secondAgentCreationMs: { max: 120_000 },
      latency: { samples: { min: 1 } },
      grantIsolation: {
        supportWriteDenied: true,
        supportProviderWrites: 0,
        crossTenantDenied: true,
        builderWriteDenied: true,
      },
      verifiedDomainWrites: { committedJobs: 1, idempotencyKeys: 1, providerReceipts: 1 },
    });
    // Validation is idempotent on an already-normalized catalog.
    expect(validateHostingCatalog(catalog)).toEqual(catalog);
  });

  it("parses JSON catalogs and rejects malformed structures", () => {
    const catalog = parseHostingCatalogText(JSON.stringify({
      schemaVersion: "1.0",
      catalogVersion: "json-1",
      checks: ["denial"],
      requiredModes: { execution: ["inline"], evaluation: ["mock"] },
      thresholds: { timeToFirstRunMs: 1000 },
    }), "json");
    expect(catalog.catalogVersion).toBe("json-1");
    expect(catalog.requiredChecks).toEqual(["denial"]);
    expect(() => validateHostingCatalog({ schemaVersion: "2.0", catalogVersion: "bad" })).toThrow(HostingQualificationValidationError);
    expect(() => validateHostingCatalog({
      schemaVersion: "1.0",
      catalogVersion: "bad",
      unexpected: true,
    })).toThrow(/unsupported catalog field/);
    expect(() => validateHostingCatalog({
      schemaVersion: "1.0",
      catalogVersion: "bad",
      thresholds: { timeToFirstRunMs: Number.POSITIVE_INFINITY },
    })).toThrow(HostingQualificationValidationError);
    expect(() => validateHostingCatalog({
      schemaVersion: "1.0",
      catalogVersion: "bad",
      requiredTargets: ["cloud"],
    })).toThrow(HostingQualificationValidationError);
  });
});

describe("AGT-54 observation normalization and redaction", () => {
  it("drops canary/secret-like fields, scrubs details, bounds metrics and sorts canonically", () => {
    const raw = {
      targetId: " community-local ",
      deploymentKind: "community-self-hosted",
      status: "passed",
      canary: "CANARY-DO-NOT-LEAK",
      apiKey: "sk-should-not-leak-12345678",
      checks: [
        { id: "denial", status: "passed", detail: "Bearer secret-token-999 canary-value", token: "leak" },
        { id: "first-run-time", status: "passed" },
      ],
      metrics: {
        ...metrics(),
        canary: "CANARY-METRIC",
      },
      revisions: {
        token: "should-be-dropped",
        evals: "Bearer abcdef-token",
        agents: "a1",
      },
      modeMatrix: {
        hostingKind: "community-self-hosted",
        executionModes: { mock: "untested", inline: "tested", canary: "tested" },
        evaluationModes: { worker: "unexpected-value", mock: "tested" },
        uiEnabled: false,
        workerMode: "inline",
        secret: "leak",
      },
      openaiKey: "sk-should-not-leak-12345678",
    };
    const normalized = normalizeHostingObservation(raw);
    expect(normalized).toEqual({
      targetId: "community-local",
      deploymentKind: "community-self-hosted",
      status: "passed",
      checks: [
        { id: "denial", status: "passed", detail: "Bearer [REDACTED] [REDACTED]" },
        { id: "first-run-time", status: "passed" },
      ],
      metrics: metrics(),
      revisions: { agents: "a1", evals: "Bearer [REDACTED]" },
      modeMatrix: {
        hostingKind: "community-self-hosted",
        executionModes: { inline: "tested", mock: "untested" },
        evaluationModes: { mock: "tested", worker: "untested" },
        uiEnabled: false,
        workerMode: "inline",
      },
    });
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain("CANARY-DO-NOT-LEAK");
    expect(serialized).not.toContain("CANARY-METRIC");
    expect(serialized).not.toContain("canary-value");
    expect(serialized).not.toContain("secret-token-999");
    expect(serialized).not.toContain("sk-should-not-leak");
    expect(serialized).not.toContain("should-be-dropped");
  });

  it("makes non-finite or out-of-bounds metrics unavailable rather than passing thresholds", () => {
    for (const invalid of [
      { ...metrics(), timeToFirstRunMs: Number.NaN },
      { ...metrics(), secondAgentCreationMs: Number.POSITIVE_INFINITY },
      { ...metrics(), latency: { p50Ms: -1, p95Ms: 1, samples: 1 } },
      { ...metrics(), latency: { p50Ms: 1, p95Ms: 1, samples: 1.5 } },
      { ...metrics(), cost: { runCostUsd: Number.NEGATIVE_INFINITY, usageCostUsd: 0, reservationSettledUsd: 0 } },
      { ...metrics(), verifiedDomainWrites: { committedJobs: 1, idempotencyKeys: 1, providerReceipts: 1e30 } },
    ]) {
      const normalized = normalizeHostingObservation(observation("community-self-hosted", { metrics: invalid }));
      expect(normalized.metrics).toBeUndefined();
      const report = computeHostingQualificationReport({
        catalog: validateHostingCatalog({
          schemaVersion: "1.0",
          catalogVersion: "finite-check",
          requiredTargets: ["community-self-hosted"],
          requiredChecks: [],
          thresholds: { timeToFirstRunMs: { max: 300_000 } },
        }),
        observations: [normalized],
        now: FIXED_NOW,
      });
      expect(report.targets["community-self-hosted"].status).toBe("incomplete");
      expect(report.targets["community-self-hosted"].reasonCode).toBe("MISSING_METRICS");
    }
  });

  it("rejects structurally invalid observations", () => {
    expect(() => normalizeHostingObservation({ deploymentKind: "hosted", checks: [] })).toThrow(HostingQualificationValidationError);
    expect(() => normalizeHostingObservation({ targetId: "x", deploymentKind: "cloud", checks: [] })).toThrow(/deploymentKind/);
    expect(() => normalizeHostingObservation({
      targetId: "x",
      deploymentKind: "hosted",
      checks: [{ id: "denial", status: "ok" }],
    })).toThrow(/status/);
    expect(() => normalizeHostingObservation({
      targetId: "x",
      deploymentKind: "hosted",
      checks: [],
      modeMatrix: { hostingKind: "cloud" },
    })).toThrow(/hostingKind/);
  });
});

describe("AGT-54 qualification report and rollout gate", () => {
  it("passes both required targets and allows the parity claim", async () => {
    const catalog = await loadCatalog();
    const report = computeHostingQualificationReport({
      catalog,
      observations: [observation("community-self-hosted"), observation("hosted")],
      now: FIXED_NOW,
    });
    expect(report.schemaVersion).toBe("1.0");
    expect(report.generatedAt).toBe(FIXED_NOW);
    expect(report.catalogVersion).toBe(catalog.catalogVersion);
    expect(report.targets["community-self-hosted"]).toMatchObject({
      hostingKind: "community-self-hosted",
      targetId: "community-local",
      deploymentKind: "community-self-hosted",
      status: "passed",
      reasonCode: "QUALIFIED",
      blockers: [],
    });
    expect(report.targets.hosted).toMatchObject({
      hostingKind: "hosted",
      targetId: "hosted-pilot",
      deploymentKind: "hosted",
      status: "passed",
      reasonCode: "QUALIFIED",
      blockers: [],
    });
    expect(report.targets.hosted.metrics).toEqual(metrics());
    expect(report.targets.hosted.revisions).toEqual({ agents: "a1", console: "c1", evals: "e1" });
    expect(report.targets.hosted.modeMatrix?.executionModes).toEqual({ inline: "tested" });
    expect(report.rolloutGate).toEqual({
      allowed: true,
      parityClaim: "allowed",
      failingDeployments: [],
      blockers: [],
    });
    expect(hostingQualificationExitCode(report)).toBe(0);
    expect(hostingQualificationExitCode(report, { gate: true })).toBe(0);
    expect(JSON.parse(renderHostingQualificationReport(report, "json"))).toEqual(report);
    const markdown = renderHostingQualificationReport(report, { format: "markdown" });
    expect(markdown).toContain("# Hosting qualification report");
    expect(markdown).toContain("| community-self-hosted | community-local | passed | QUALIFIED | 0 |");
    expect(markdown).toContain("parityClaim: allowed");
  });

  it("marks a missing hosted target untested and blocks parity while evidence mode stays green", async () => {
    const catalog = await loadCatalog();
    const report = computeHostingQualificationReport({
      catalog,
      observations: [observation("community-self-hosted")],
      now: FIXED_NOW,
    });
    expect(report.targets["community-self-hosted"].status).toBe("passed");
    expect(report.targets.hosted).toMatchObject({
      hostingKind: "hosted",
      targetId: "hosted",
      deploymentKind: "hosted",
      status: "untested",
      reasonCode: "HOSTED_ACCESS_UNAVAILABLE",
    });
    expect(report.targets.hosted.blockers[0]).toContain("[hosted] HOSTED_ACCESS_UNAVAILABLE");
    expect(report.rolloutGate).toMatchObject({
      allowed: false,
      parityClaim: "blocked",
      failingDeployments: ["hosted"],
    });
    expect(report.rolloutGate.blockers.join("\n")).toContain("HOSTED_ACCESS_UNAVAILABLE");
    expect(hostingQualificationExitCode(report, { gate: true })).toBe(1);
    expect(hostingQualificationExitCode(report)).toBe(0);
  });

  it("marks a missing community target untested with TARGET_UNAVAILABLE", async () => {
    const catalog = await loadCatalog();
    const report = computeHostingQualificationReport({
      catalog,
      observations: [observation("hosted")],
      now: FIXED_NOW,
    });
    expect(report.targets["community-self-hosted"]).toMatchObject({
      status: "untested",
      reasonCode: "TARGET_UNAVAILABLE",
      targetId: "community-self-hosted",
    });
    expect(report.rolloutGate).toMatchObject({
      allowed: false,
      parityClaim: "blocked",
      failingDeployments: ["community-self-hosted"],
    });
    expect(hostingQualificationExitCode(report, { gate: true })).toBe(1);
    expect(hostingQualificationExitCode(report)).toBe(0);
  });

  it("fails the gate and identifies the deployment when a required check fails", async () => {
    const catalog = await loadCatalog();
    const report = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted"),
        observation("hosted", {
          targetId: "hosted-failing-control",
          checks: checks({ denial: "failed" }),
        }),
      ],
      now: FIXED_NOW,
    });
    expect(report.targets.hosted).toMatchObject({
      status: "failed",
      reasonCode: "CHECK_FAILED",
      targetId: "hosted-failing-control",
    });
    expect(report.targets.hosted.blockers[0]).toContain("[hosted-failing-control] CHECK_FAILED");
    expect(report.rolloutGate.allowed).toBe(false);
    expect(report.rolloutGate.parityClaim).toBe("blocked");
    expect(report.rolloutGate.failingDeployments).toEqual(["hosted-failing-control"]);
    expect(hostingQualificationExitCode(report, { gate: true })).toBe(1);
    expect(hostingQualificationExitCode(report)).toBe(1);
  });

  it("treats missing or skipped required checks as incomplete evidence", async () => {
    const catalog = await loadCatalog();
    const missing = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted", {
          checks: checks().filter((check) => check.id !== "console-mirror"),
        }),
        observation("hosted"),
      ],
      now: FIXED_NOW,
    });
    expect(missing.targets["community-self-hosted"]).toMatchObject({
      status: "incomplete",
      reasonCode: "CHECK_MISSING",
    });
    expect(hostingQualificationExitCode(missing, { gate: true })).toBe(1);
    expect(hostingQualificationExitCode(missing)).toBe(0);

    const skipped = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted", { checks: checks({ "crash-fixture": "skipped" }) }),
        observation("hosted"),
      ],
      now: FIXED_NOW,
    });
    expect(skipped.targets["community-self-hosted"]).toMatchObject({
      status: "incomplete",
      reasonCode: "CHECK_SKIPPED",
    });
  });

  it("fails thresholds for latency, second agent creation, isolation and verified writes", async () => {
    const catalog = await loadCatalog();
    const cases: Array<[Partial<HostingMetricSnapshot>, string]> = [
      [{ timeToFirstRunMs: 300_001 }, "timeToFirstRunMs"],
      [{ secondAgentCreationMs: 120_001 }, "secondAgentCreationMs"],
      [{ latency: { p50Ms: 100, p95Ms: 100, samples: 0 } }, "latency.samples"],
      [{ verifiedDomainWrites: { committedJobs: 2, idempotencyKeys: 1, providerReceipts: 1 } }, "verifiedDomainWrites.committedJobs"],
      [{ verifiedDomainWrites: { committedJobs: 1, idempotencyKeys: 0, providerReceipts: 1 } }, "verifiedDomainWrites.idempotencyKeys"],
      [{ verifiedDomainWrites: { committedJobs: 1, idempotencyKeys: 1, providerReceipts: 0 } }, "verifiedDomainWrites.providerReceipts"],
      [{ grantIsolation: { supportWriteDenied: true, supportProviderWrites: 1, crossTenantDenied: true, builderWriteDenied: true } }, "grantIsolation.supportProviderWrites"],
      [{ grantIsolation: { supportWriteDenied: false, supportProviderWrites: 0, crossTenantDenied: true, builderWriteDenied: true } }, "grantIsolation.supportWriteDenied"],
    ];
    for (const [overrides, metricName] of cases) {
      const report = computeHostingQualificationReport({
        catalog,
        observations: [
          observation("community-self-hosted", { metrics: metrics(overrides) }),
          observation("hosted"),
        ],
        now: FIXED_NOW,
      });
      expect(report.targets["community-self-hosted"].status, metricName).toBe("failed");
      expect(report.targets["community-self-hosted"].reasonCode, metricName).toBe("THRESHOLD_FAILED");
      expect(report.targets["community-self-hosted"].blockers.join("\n"), metricName).toContain(metricName);
      expect(report.rolloutGate.allowed, metricName).toBe(false);
      expect(hostingQualificationExitCode(report), metricName).toBe(1);
      expect(hostingQualificationExitCode(report, { gate: true }), metricName).toBe(1);
    }
  });

  it("merges threshold overrides over catalog thresholds", async () => {
    const catalog = await loadCatalog();
    const report = computeHostingQualificationReport({
      catalog,
      observations: [observation("community-self-hosted"), observation("hosted")],
      thresholds: {
        timeToFirstRunMs: { max: 1_000 },
        cost: { runCostUsd: { max: 0.001 } },
      },
      now: FIXED_NOW,
    });
    expect(report.targets["community-self-hosted"].status).toBe("failed");
    expect(report.targets["community-self-hosted"].blockers.join("\n")).toContain("timeToFirstRunMs");
    expect(report.targets["community-self-hosted"].blockers.join("\n")).toContain("cost.runCostUsd");
  });

  it("requires catalog execution and evaluation modes to be tested", async () => {
    const catalog = await loadCatalog();
    const report = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted", {
          modeMatrix: {
            hostingKind: "community-self-hosted",
            executionModes: { inline: "untested" },
            evaluationModes: { mock: "tested" },
            uiEnabled: true,
            workerMode: "inline",
          },
        }),
        observation("hosted", {
          modeMatrix: {
            hostingKind: "hosted",
            executionModes: { inline: "tested" },
            evaluationModes: { mock: "tested" },
            uiEnabled: true,
            workerMode: "inline",
          },
        }),
      ],
      now: FIXED_NOW,
    });
    expect(report.targets["community-self-hosted"]).toMatchObject({
      status: "incomplete",
      reasonCode: "REQUIRED_MODE_UNTESTED",
    });
    expect(report.targets["community-self-hosted"].blockers.join("\n")).toContain('execution mode "inline"');

    const missingMatrix = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted", { modeMatrix: undefined }),
        observation("hosted"),
      ],
      now: FIXED_NOW,
    });
    expect(missingMatrix.targets["community-self-hosted"].status).toBe("incomplete");
    expect(missingMatrix.targets["community-self-hosted"].blockers.join("\n")).toContain("mode matrix missing");
    expect(hostingQualificationExitCode(missingMatrix, { gate: true })).toBe(1);
    expect(hostingQualificationExitCode(missingMatrix)).toBe(0);
  });

  it("detects revision mismatches when the catalog requires revisions", async () => {
    const baseCatalog = await loadCatalog();
    const catalog: HostingQualificationCatalog = {
      ...baseCatalog,
      requiredRevisions: {
        required: ["agents"],
        expected: { console: "console-v1" },
      },
    };
    const ok = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted", {
          revisions: { agents: "a2", console: "console-v1" },
        }),
        observation("hosted", { revisions: { agents: "a2", console: "console-v1" } }),
      ],
      now: FIXED_NOW,
    });
    expect(ok.targets["community-self-hosted"].status).toBe("passed");
    expect(ok.rolloutGate.allowed).toBe(true);

    const mismatch = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted", {
          revisions: { agents: "a2", console: "console-v0" },
        }),
        observation("hosted", { revisions: { agents: "a2", console: "console-v1" } }),
      ],
      now: FIXED_NOW,
    });
    expect(mismatch.targets["community-self-hosted"]).toMatchObject({
      status: "incomplete",
      reasonCode: "REVISION_MISMATCH",
    });
    expect(mismatch.targets["community-self-hosted"].blockers.join("\n")).toContain("console-v0");
    expect(mismatch.rolloutGate.allowed).toBe(false);

    const missing = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted", { revisions: undefined }),
        observation("hosted"),
      ],
      now: FIXED_NOW,
    });
    expect(missing.targets["community-self-hosted"].status).toBe("incomplete");
    expect(missing.targets["community-self-hosted"].blockers.join("\n")).toContain("revision matrix is missing");
  });

  it("maps non-passed observation statuses deterministically", async () => {
    const catalog = await loadCatalog();
    const failed = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted"),
        observation("hosted", { status: "failed" }),
      ],
      now: FIXED_NOW,
    });
    expect(failed.targets.hosted).toMatchObject({ status: "failed", reasonCode: "STATUS_NOT_PASSED" });
    expect(hostingQualificationExitCode(failed)).toBe(1);
    expect(hostingQualificationExitCode(failed, { gate: true })).toBe(1);

    const incomplete = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted", { status: "incomplete" }),
        observation("hosted"),
      ],
      now: FIXED_NOW,
    });
    expect(incomplete.targets["community-self-hosted"]).toMatchObject({
      status: "incomplete",
      reasonCode: "OBSERVATION_INCOMPLETE",
    });
    expect(hostingQualificationExitCode(incomplete)).toBe(0);
    expect(hostingQualificationExitCode(incomplete, { gate: true })).toBe(1);

    const untested = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("community-self-hosted"),
        observation("hosted", { status: "untested" }),
      ],
      now: FIXED_NOW,
    });
    expect(untested.targets.hosted).toMatchObject({
      status: "untested",
      reasonCode: "HOSTED_ACCESS_UNAVAILABLE",
    });
    expect(untested.rolloutGate.failingDeployments).toEqual(["hosted-pilot"]);
    expect(hostingQualificationExitCode(untested)).toBe(0);
    expect(hostingQualificationExitCode(untested, { gate: true })).toBe(1);
  });

  it("fails closed on duplicate observations for the same deployment kind", async () => {
    const catalog = await loadCatalog();
    const report = computeHostingQualificationReport({
      catalog,
      observations: [
        observation("hosted", { targetId: "hosted-a" }),
        observation("hosted", { targetId: "hosted-b" }),
        observation("community-self-hosted"),
      ],
      now: FIXED_NOW,
    });
    expect(report.targets.hosted).toMatchObject({
      status: "failed",
      reasonCode: "DUPLICATE_OBSERVATION",
      targetId: "hosted-a",
    });
    expect(report.rolloutGate.allowed).toBe(false);
    expect(hostingQualificationExitCode(report)).toBe(1);
  });

  it("reports a missing hosted target as blocked even when observations are empty", async () => {
    const catalog = await loadCatalog();
    const report = computeHostingQualificationReport({
      catalog,
      observations: [],
      now: FIXED_NOW,
    });
    expect(report.targets["community-self-hosted"].status).toBe("untested");
    expect(report.targets.hosted.status).toBe("untested");
    expect(report.rolloutGate).toEqual({
      allowed: false,
      parityClaim: "blocked",
      failingDeployments: ["community-self-hosted", "hosted"],
      blockers: [
        "[community-self-hosted] TARGET_UNAVAILABLE: no observation was supplied for required target \"community-self-hosted\"",
        "[hosted] HOSTED_ACCESS_UNAVAILABLE: no observation was supplied for required target \"hosted\"",
      ],
    });
    expect(hostingQualificationExitCode(report, { gate: true })).toBe(1);
    expect(hostingQualificationExitCode(report)).toBe(0);
  });
});
