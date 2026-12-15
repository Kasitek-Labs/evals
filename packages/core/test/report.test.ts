import { describe, expect, it } from "vitest";
import type { QualificationSummary, RunSummary, TrialResult } from "@kasitek/evals-contracts";
import {
  PORTABLE_REPORT_EXIT_CODES,
  buildPortableReport,
  renderPortableReport,
} from "../src/report.js";
import { reduceResults } from "../src/stats.js";

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    schemaVersion: "1.0",
    runId: "run-1",
    targetId: "fixture",
    suiteId: "smoke",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    totalTasks: 1,
    totalTrials: 1,
    passAt1: 1,
    passAtK: 1,
    passPowerK: 1,
    meanScore: 1,
    hardGateViolations: 0,
    latencyP50Ms: 10,
    latencyP95Ms: 10,
    modelCalls: 1,
    toolCalls: 0,
    totalTokens: 10,
    costUsd: 0.01,
    costPerPassedTask: 0.01,
    suiteHash: "hash-1",
    tasks: [],
    ...overrides,
  };
}

function trial(overrides: Partial<TrialResult> = {}): TrialResult {
  return {
    runId: "run-1",
    taskId: "hello",
    taskTitle: "Hello",
    trial: 1,
    trialId: "hello:1",
    targetId: "fixture",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    status: "completed",
    execution: {
      status: "completed",
      finalOutput: "hello",
      transcript: [],
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: 10, turns: 1, toolCalls: 0 },
    },
    grades: [],
    score: 1,
    passed: true,
    hardGateViolations: 0,
    ...overrides,
  };
}

describe("EVL-21 portable report and CI verdict", () => {
  it("maps verdicts to stable exit codes without parsing prose", () => {
    expect(PORTABLE_REPORT_EXIT_CODES).toEqual({
      passed: 0,
      failed: 1,
      invalid: 2,
      incomplete: 3,
      cancelled: 130,
    });
    const passed = buildPortableReport({ summary: summary() });
    expect(passed).toMatchObject({ verdict: "passed", exitCode: 0 });
    const failed = buildPortableReport({ summary: summary({ passAt1: 0, hardGateViolations: 1 }) });
    expect(failed).toMatchObject({ verdict: "failed", exitCode: 1 });
    const cancelled = buildPortableReport({ summary: summary({ status: "cancelled" }) });
    expect(cancelled).toMatchObject({ verdict: "cancelled", exitCode: 130 });
    const invalid = buildPortableReport({ summary: summary(), invalidReasons: ["uncommitted bundle"] });
    expect(invalid).toMatchObject({ verdict: "invalid", exitCode: 2 });
    const incomplete = buildPortableReport({
      summary: summary({
        eligibility: reduceResults({ expectedTrialIds: ["hello:1", "hello:2"], trials: [trial()] }),
      }),
    });
    expect(incomplete).toMatchObject({ verdict: "incomplete", exitCode: 3 });
  });

  it("does not let mandatory failures hide behind legacy aggregates", () => {
    const report = buildPortableReport({
      summary: summary({ passAt1: 1, hardGateViolations: 1 }),
      trials: [trial({ hardGateViolations: 1, error: "failed with Bearer secret-token-999 in error text" })],
    });
    expect(report.verdict).toBe("failed");
    expect(report.mandatoryFailures).toEqual([
      expect.objectContaining({ taskId: "hello", trialId: "hello:1", code: "CRITICAL_VIOLATION" }),
    ]);
    expect(JSON.stringify(report)).not.toContain("secret-token-999");
  });

  it("projects qualificationSummary through an allow-list and strips raw/private data", () => {
    const polluted = {
      schemaVersion: "1.0",
      runId: "run-1",
      suiteId: "smoke",
      testedAt: "2026-01-01T00:01:00.000Z",
      fixtureVersions: ["bundle:1.0"],
      exercisedPermissions: ["tool:search"],
      status: "completed",
      passAt1: 1,
      meanScore: 1,
      hardGateViolations: 0,
      totalTrials: 1,
      transcript: [{ role: "assistant", content: "tenant-acme-secret" }],
      tenant: "acme-secret-tenant",
    } as unknown as QualificationSummary;
    const report = buildPortableReport({ summary: summary(), qualification: polluted });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("tenant-acme-secret");
    expect(serialized).not.toContain("acme-secret-tenant");
    expect(report.qualificationSummary?.exercisedPermissions).toEqual(["tool:search"]);
    expect(renderPortableReport(report)).toContain("verdict: passed");
    expect(renderPortableReport(report)).not.toContain("tenant-acme-secret");
  });
});

describe("AGT-24 evidence submission producer", () => {
  it("builds a digest-bound submission from a portable report", async () => {
    const { evidenceSubmissionFromReport } = await import("../src/report.js");
    const qualification: QualificationSummary = {
      schemaVersion: "1.0",
      runId: "run-1",
      suiteId: "smoke",
      suiteHash: "hash-1",
      testedAt: "2026-01-01T00:01:00.000Z",
      fixtureVersions: ["bundle:1.0", "suite:1.0"],
      exercisedPermissions: ["tool:echo"],
      status: "completed",
      passAt1: 1,
      meanScore: 1,
      hardGateViolations: 0,
      totalTrials: 1,
    };
    const report = buildPortableReport({
      summary: summary({ suiteHash: "hash-1" }),
      qualification,
      commitDigest: "c".repeat(64),
    });
    const submission = evidenceSubmissionFromReport(report, {
      agentId: "agent-1",
      definitionDigest: "d".repeat(64),
    });
    expect(submission).toMatchObject({
      agentId: "agent-1",
      definitionDigest: "d".repeat(64),
      suiteId: "smoke",
      suiteHash: "hash-1",
      fixtureVersions: ["bundle:1.0", "suite:1.0"],
      testedAt: "2026-01-01T00:01:00.000Z",
      verdict: "passed",
      commitDigest: "c".repeat(64),
    });
    expect(submission.qualificationSummary?.exercisedPermissions).toEqual(["tool:echo"]);
    expect(() =>
      evidenceSubmissionFromReport(report, { agentId: "a", definitionDigest: "not-hex" }),
    ).toThrow(/sha256/);
    expect(() =>
      evidenceSubmissionFromReport(buildPortableReport({ summary: summary(), invalidReasons: ["uncommitted"] }), {
        agentId: "a",
        definitionDigest: "d".repeat(64),
      }),
    ).toThrow(/invalid/);
    expect(() =>
      evidenceSubmissionFromReport(buildPortableReport({ summary: summary() }), {
        agentId: "a",
        definitionDigest: "d".repeat(64),
      }),
    ).toThrow(/qualificationSummary/);
  });
});
