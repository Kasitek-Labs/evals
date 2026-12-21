import { describe, expect, it } from "vitest";
import {
  compileHostedPlan,
  compareHostedRuns,
  createSpectraEvidenceV1,
  evidenceChecksum,
  executeHostedTrial,
  hostedSuiteToCanonical,
  hostedTrialOutcome,
  isSpectraEvidenceV1,
  isSpectraEvidenceV2,
  migrateSpectraEvidenceV1ToV2,
  readSpectraEvidence,
  readSpectraEvidenceV1,
  sha256Json,
  suiteHash,
  type HostNetworkAdapter,
  type HostRuntimeOptions,
  type HostedTarget,
} from "../src/index.js";
import { evaluationEngine } from "@kasitek/evals-core/engine";

const publicLookup = async () => [{ address: "203.0.113.10", family: 4 }];

function fixtureTarget(variant: "good" | "broken" = "good"): HostedTarget {
  return { id: `fixture-${variant}`, name: `Fixture ${variant}`, kind: "fixture", config: { variant } };
}

function sampleSuite() {
  return {
    id: "suite-1",
    name: "Sample",
    version: 1,
    cases: [
      { id: "greeting", title: "Greeting", input: "hello", expected: "ok" },
      { id: "trimmed", title: "Trimmed", input: "trim", expected: "  ok  ", grader: { type: "equals" as const } },
      { id: "contains", title: "Contains", input: "contains", expected: "fine", grader: { type: "contains" as const } },
      { id: "regex", title: "Regex", input: "regex", expected: "^he.*o$", grader: { type: "regex" as const } },
    ],
  };
}

function runtime(overrides: Partial<HostRuntimeOptions> = {}): HostRuntimeOptions {
  const network: HostNetworkAdapter = {
    policy: { allowHttpTargets: false, allowPrivateTargets: false, timeoutMs: 1000 },
    fetch: fetch,
    lookup: publicLookup,
  };
  return {
    storage: { recordTrial() {} },
    network,
    credentials: { async resolve() { return null; } },
    ...overrides,
  };
}

describe("hosted canonical engine facade", () => {
  it("maps hosted suites/graders onto canonical specs and preserves hosted grading semantics", async () => {
    const suite = sampleSuite();
    const canonical = hostedSuiteToCanonical(suite);
    expect(canonical.tasks).toHaveLength(4);
    expect(suiteHash(canonical)).toBe(sha256Json(canonical as never));

    const compiled = compileHostedPlan({ suite, target: fixtureTarget("good"), now: "2026-12-15T00:00:00.000Z" });
    expect(compiled.ok).toBe(true);
    expect(compiled.plan?.mode).toBe("mock");

    const rt = runtime();
    const greeting = await executeHostedTrial(rt, {
      plan: compiled.plan!,
      runId: "run-good",
      suite,
      target: fixtureTarget("good"),
      taskId: "greeting",
      trial: 1,
      now: () => "2026-12-15T00:00:01.000Z",
    });
    const outcome = hostedTrialOutcome(greeting);
    expect(outcome.status).toBe("passed");
    expect(outcome.actual).toBe("ok");
    expect(outcome.grades).toEqual([{ passed: true, message: expect.stringContaining("expected exact output") }]);

    // Canonical engine grades the same fixture identically to the hosted facade.
    const directTrial = await evaluationEngine.executeTrial(compiled.plan!, { taskId: "greeting", trial: 1 }, {
      runId: "run-cli",
      target: { id: "fixture-good", title: "Fixture good", adapter: "fixture" },
      targetAdapter: {
        id: "fixture-good",
        capabilities: compiled.plan!.capabilities,
        async healthCheck() { return { ok: true, message: "ok" }; },
        async runTrial(task) {
          const input = task.turns.map((turn) => turn.content).join("\n");
          return {
            status: "completed",
            finalOutput: input === "hello" ? "ok" : "unexpected",
            transcript: [{ role: "user", content: input }, { role: "assistant", content: "ok" }],
            toolCalls: [],
            approvals: [],
            metrics: { latencyMs: 0, turns: 1, toolCalls: 0, costUsd: 0 },
          };
        },
      },
      environmentResolver: {
        async prepare() {
          return { id: "env", provider: "none", env: {}, async snapshot() { return { state: {}, sideEffects: [] }; }, async teardown() {} };
        },
      },
      evidenceSink: { recordTrial() {} },
    });
    expect(directTrial.passed).toBe(outcome.passed);
    expect(directTrial.score).toBe(outcome.score);
    expect(directTrial.grades.map((grade) => grade.status)).toEqual(["passed"]);

    // Trimmed case-insensitive equals matches old hosted semantics.
    const trimmed = await executeHostedTrial(rt, {
      plan: compiled.plan!, runId: "run-good", suite, target: fixtureTarget("good"), taskId: "trimmed", trial: 1,
    });
    expect(trimmed.passed).toBe(true);

    // contains/regex cases fail against fixture "ok" with canonical grader evidence.
    const contained = await executeHostedTrial(rt, {
      plan: compiled.plan!, runId: "run-good", suite, target: fixtureTarget("good"), taskId: "contains", trial: 1,
    });
    expect(contained.passed).toBe(false);
    expect(contained.grades[0]?.type).toBe("text");
  });

  it("executes HTTP targets through injected network and credential adapters", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string; redirect?: string }> = [];
    const target: HostedTarget = {
      id: "http-1",
      name: "HTTP agent",
      kind: "http-json",
      config: {
        url: "https://agent.example.com/respond",
        method: "POST",
        requestTemplate: '{"message":"{{input}}"}',
        outputPath: "data.answer",
        secretRef: "agent-key",
        authHeader: "authorization",
        authPrefix: "Bearer ",
      },
    };
    const suite = { id: "s", name: "s", version: 1, cases: [{ id: "c1", title: "c1", input: "hi", expected: "Hello" }] };
    const compiled = compileHostedPlan({ suite, target, now: "2026-12-15T00:00:00.000Z" });
    expect(compiled.ok).toBe(true);
    const rt = runtime({
      network: {
        policy: { allowHttpTargets: false, allowPrivateTargets: false, timeoutMs: 2000 },
        lookup: publicLookup,
        fetch: (async (input: any, init: any) => {
          calls.push({ url: String(input), headers: init.headers, body: String(init.body), redirect: init.redirect });
          return new Response(JSON.stringify({ data: { answer: "Hello" } }), { status: 200 });
        }) as typeof fetch,
      },
      credentials: { async resolve(ref) { return ref === "agent-key" ? "super-secret" : null; } },
    });
    const trial = await executeHostedTrial(rt, {
      plan: compiled.plan!, runId: "run-http", suite, target, taskId: "c1", trial: 1,
    });
    expect(trial.passed).toBe(true);
    expect(trial.execution.finalOutput).toBe("Hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.authorization).toBe("Bearer super-secret");
    expect(JSON.parse(calls[0]!.body)).toEqual({ message: "hi" });
    expect(calls[0]!.redirect).toBe("manual");
    // Credentials never appear in the compiled plan.
    expect(JSON.stringify(compiled.plan)).not.toContain("super-secret");

    const blocked = compileHostedPlan({
      suite,
      target: { ...target, config: { url: "https://127.0.0.1/respond" } },
    });
    const outcome = hostedTrialOutcome(await executeHostedTrial(rt, {
      plan: blocked.plan!, runId: "run-blocked", suite, target: { ...target, config: { url: "https://127.0.0.1/respond" } }, taskId: "c1", trial: 1,
    }));
    expect(outcome.status).toBe("error");
    expect(outcome.actual).toBeNull();
    expect(outcome.error).toMatch(/private_destination/);
  });

  it("compares hosted runs with canonical summaries and fingerprints", async () => {
    const suite = sampleSuite();
    const suiteV1 = { ...suite, version: 1 };
    const candidateTrials = [
      { caseId: "greeting", caseTitle: "Greeting", input: "hello", expected: "ok", status: "passed" as const, actual: "ok" },
      { caseId: "trimmed", caseTitle: "Trimmed", input: "trim", expected: "  ok  ", status: "failed" as const, actual: "nope" },
      { caseId: "contains", caseTitle: "Contains", input: "contains", expected: "fine", status: "passed" as const, actual: "fine" },
      { caseId: "regex", caseTitle: "Regex", input: "regex", expected: "^he.*o$", status: "passed" as const, actual: "hello" },
    ];
    const baselineTrials = candidateTrials.map((trial) =>
      trial.caseId === "trimmed"
        ? { ...trial, status: "passed" as const, actual: "ok" }
        : trial,
    );
    const candidateRun = {
      id: "run-candidate",
      suiteId: "suite-1",
      status: "completed" as const,
      suiteVersion: 1,
      passRate: 0.75,
      passedCases: 3,
      completedCases: 4,
      suiteSnapshot: { id: "suite-1", name: "Sample", version: 1, cases: suite.cases },
      targetSnapshot: fixtureTarget("broken"),
    };
    const baselineRun = { ...candidateRun, id: "run-baseline", passRate: 1, passedCases: 4, targetSnapshot: fixtureTarget("good") };

    const comparison = compareHostedRuns({
      candidateRun,
      candidateTrials,
      baselineRun,
      baselineTrials,
    });
    expect(comparison.compatible).toBe(true);
    expect(comparison.baselineRunId).toBe("run-baseline");
    expect(comparison.summary.regressed).toBe(1);
    expect(comparison.summary.unchangedPass).toBe(3);
    expect(comparison.summary.passed).toBe(3);
    expect(comparison.summary.failed).toBe(1);
    expect(comparison.cases.find((entry) => entry.caseId === "trimmed")?.classification).toBe("regressed");
    const regressed = comparison.cases.find((entry) => entry.caseId === "trimmed")!;
    expect(regressed.explanation).toMatch(/Regressed: Trimmed expected/);
    expect(regressed.baselineActual).toBe("ok");
    expect(regressed.candidateActual).toBe("nope");
    expect(comparison.canonical.engineVersion).toBe("0.2.0");
    expect(comparison.canonical.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(comparison.canonical.baselineSummary?.suiteHash).toBe(comparison.canonical.candidateSummary?.suiteHash);

    const repeat = compareHostedRuns({ candidateRun, candidateTrials, baselineRun, baselineTrials });
    expect(repeat.canonical.fingerprint).toBe(comparison.canonical.fingerprint);

    const noBaseline = compareHostedRuns({ candidateRun, candidateTrials, baselineRun: null, baselineTrials: [] });
    expect(noBaseline.compatible).toBe(false);
    expect(noBaseline.baselineRunId).toBeNull();
    expect(noBaseline.reasons).toContain("No baseline has been promoted for this suite.");
    expect(noBaseline.summary).toMatchObject({ total: 4, passed: 3, failed: 1, regressed: 0, added: 0, removed: 0 });
    expect(noBaseline.cases.every((entry) => entry.classification === "incompatible")).toBe(true);

    const versionMismatch = compareHostedRuns({
      candidateRun: { ...candidateRun, suiteVersion: 2 },
      candidateTrials,
      baselineRun,
      baselineTrials,
    });
    expect(versionMismatch.compatible).toBe(false);
    expect(versionMismatch.reasons.join(" ")).toMatch(/Suite versions differ/);
    expect(versionMismatch.cases.every((entry) => entry.classification === "incompatible" || entry.classification === "added")).toBe(true);

    const removed = compareHostedRuns({
      candidateRun,
      candidateTrials: candidateTrials.filter((trial) => trial.caseId !== "regex"),
      baselineRun,
      baselineTrials,
    });
    expect(removed.cases.some((entry) => entry.classification === "removed")).toBe(true);
  });
});

describe("spectra evidence v1 compatibility", () => {
  const legacy = {
    schemaVersion: "spectra.evidence.v1" as const,
    exportedAt: "2026-12-15T00:00:00.000Z",
    run: { id: "run-1" },
    trials: [{ id: "trial-1", status: "passed" }],
    events: [{ type: "run.completed" }],
    comparison: { canonical: { fingerprint: "abc" } },
  };

  it("reads legacy v1 records with checksum verification", () => {
    const body = JSON.stringify(legacy);
    const checksum = evidenceChecksum(body);
    const read = readSpectraEvidenceV1(body, { expectedSha256: checksum });
    expect(isSpectraEvidenceV1(read.document)).toBe(true);
    expect(read.checksumVerified).toBe(true);
    expect(read.sha256).toBe(checksum);
    expect(() => readSpectraEvidenceV1(body, { expectedSha256: "0".repeat(64) })).toThrowError(/checksum/);
    expect(() => readSpectraEvidenceV1({ ...legacy, trials: "nope" })).toThrowError(/spectra\.evidence\.v1/);
    expect(() => readSpectraEvidence("not json")).toThrowError(/not valid JSON/);
    expect(() => readSpectraEvidence({ schemaVersion: "spectra.evidence.v9" })).toThrowError(/Unsupported/);
  });

  it("migrates v1 to v2 losslessly and reads both versions", () => {
    const body = JSON.stringify(legacy);
    const sourceChecksum = evidenceChecksum(body);
    const migrated = migrateSpectraEvidenceV1ToV2(body, { sourceChecksum, migratedAt: "2026-12-16T00:00:00.000Z" });
    expect(isSpectraEvidenceV2(migrated)).toBe(true);
    expect(migrated.sourceSchemaVersion).toBe("spectra.evidence.v1");
    expect(migrated.sourceChecksum).toBe(sourceChecksum);
    expect(migrated.run).toEqual(legacy.run);
    expect(migrated.trials).toEqual(legacy.trials);
    expect(migrated.events).toEqual(legacy.events);
    expect(migrated.comparison).toEqual(legacy.comparison);
    expect(migrated.canonical.comparisonFingerprint).toBe("abc");
    expect(migrated.canonical.trialFingerprints).toHaveLength(1);
    expect(isSpectraEvidenceV1(readSpectraEvidence(body).document)).toBe(true);
    const v2 = readSpectraEvidence(JSON.stringify(migrated));
    expect(v2.schemaVersion).toBe("spectra.evidence.v2");
    expect(isSpectraEvidenceV2(v2.document)).toBe(true);
  });

  it("creates v1-compatible evidence with engine metadata", () => {
    const created = createSpectraEvidenceV1({
      exportedAt: legacy.exportedAt,
      run: legacy.run,
      trials: legacy.trials,
      events: legacy.events,
      comparison: legacy.comparison,
    });
    expect(created.schemaVersion).toBe("spectra.evidence.v1");
    expect(created.engine).toEqual({ name: "@kasitek/evals-host", version: "0.2.0" });
    expect(isSpectraEvidenceV1(created)).toBe(true);
  });
});


describe("hosted execution redaction", () => {
  it("strips resolved secrets from persisted execution, ATIF documents, grades and verifier assertions", async () => {
    const secret = "runner-secret-canary-value-1234";
    const suite = {
      id: "redaction-suite",
      name: "Redaction",
      version: 1,
      cases: [{ id: "leak", title: "Leak", input: "show canary", expected: "ok" }],
    };
    const target = fixtureTarget("good");
    const compiled = compileHostedPlan({ suite, target, now: "2026-12-15T00:00:00.000Z" });
    expect(compiled.ok).toBe(true);
    const trial = await executeHostedTrial(runtime(), {
      plan: compiled.plan!,
      runId: "run-redact",
      suite,
      target,
      taskId: "leak",
      trial: 1,
      now: () => "2026-12-15T00:00:01.000Z",
      redaction: { extraSecrets: [secret] },
      execution: {
        createTargetAdapter(hostedTarget) {
          return {
            id: hostedTarget.id,
            capabilities: compiled.plan!.capabilities,
            async healthCheck() {
              return { ok: true, message: "ok" };
            },
            async runTrial() {
              return {
                status: "completed",
                finalOutput: "ok",
                transcript: [
                  { role: "user", content: "show canary" },
                  { role: "assistant", content: `hidden ${secret}` },
                ],
                toolCalls: [
                  { id: "call-1", name: "lookup", arguments: { token: secret }, result: { note: secret }, status: "ok" },
                ],
                approvals: [],
                metrics: { latencyMs: 10, turns: 1, modelCalls: 1, toolCalls: 1, totalTokens: 12, costUsd: 0.001 },
                atifV2: {
                  schemaVersion: "ATIF-v2.0",
                  source: "native",
                  producer: "test",
                  capturedAt: "2026-12-15T00:00:01.000Z",
                  runs: [
                    {
                      runId: "run-1",
                      sessionId: "session-1",
                      warnings: [],
                      metrics: {},
                      documents: [
                        {
                          format: "trajectories",
                          schemaVersion: "ATIF-v2.0",
                          recordCount: 1,
                          ndjson: `${JSON.stringify({ type: "meta", meta: { secret } })}\n`,
                        },
                      ],
                    },
                  ],
                  coverage: { trajectory: "reported", tools: "reported" },
                  warnings: [],
                },
              };
            },
          };
        },
      },
    });
    expect(trial.passed).toBe(true);
    expect(JSON.stringify(trial)).not.toContain(secret);
    expect(trial.execution.transcript[1]?.content).toContain("[REDACTED]");
    expect(String(trial.execution.atifV2?.runs[0]?.documents[0]?.ndjson)).toContain("[REDACTED]");
    expect(trial.verifications?.[0]?.status).toBe("passed");
  });

  it("redacts failing grade messages and unstructured secret patterns", async () => {
    const suite = {
      id: "redaction-fail-suite",
      name: "Redaction fail",
      version: 1,
      cases: [{ id: "fail", title: "Fail", input: "fail", expected: "ok" }],
    };
    const target = fixtureTarget("good");
    const compiled = compileHostedPlan({ suite, target, now: "2026-12-15T00:00:00.000Z" });
    const trial = await executeHostedTrial(runtime(), {
      plan: compiled.plan!,
      runId: "run-redact-fail",
      suite,
      target,
      taskId: "fail",
      trial: 1,
      now: () => "2026-12-15T00:00:01.000Z",
      execution: {
        createTargetAdapter(hostedTarget) {
          return {
            id: hostedTarget.id,
            capabilities: compiled.plan!.capabilities,
            async healthCheck() {
              return { ok: true, message: "ok" };
            },
            async runTrial() {
              return {
                status: "completed",
                finalOutput: "Bearer sk-secret1234567890",
                transcript: [],
                toolCalls: [],
                approvals: [],
                metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
              };
            },
          };
        },
      },
    });
    expect(trial.passed).toBe(false);
    expect(JSON.stringify(trial)).not.toContain("sk-secret1234567890");
    expect(trial.grades[0]?.message).toContain("[REDACTED]");
    expect(trial.verifications?.[0]?.errorCategory).toBe("assertion_failed");
  });
});
