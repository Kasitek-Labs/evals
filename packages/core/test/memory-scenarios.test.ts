import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MEMORY_EVALUATION_SCENARIOS,
  collectManagedMemoryForbiddenValues,
  gradeManagedMemoryTrial,
  gradeMemoryScenarioTrial,
  runManagedMemoryAgentSuite,
  referenceObservationForStep,
  runMemoryScenarioFixture,
  validateMemoryScenarioFixture,
  type MemoryObservation,
  type MemoryScenarioFixture,
} from "../src/memory-scenarios.js";

function loadFixture(): MemoryScenarioFixture {
  const text = readFileSync(
    new URL("../../../suites/memory/multi-session-scenarios.json", import.meta.url),
    "utf8",
  );
  return JSON.parse(text) as MemoryScenarioFixture;
}

describe("MEM-26 synthetic multi-session memory scenarios", () => {
  it("validates the versioned fixture and covers every evaluation scenario with negative controls", () => {
    const fixture = loadFixture();
    expect(validateMemoryScenarioFixture(fixture)).toEqual([]);
    expect(fixture.synthetic).toBe(true);
    expect(fixture.clock.start).toBe("2026-12-13T09:00:00.000Z");
    expect(fixture.trials.map((trial) => trial.scenario).sort()).toEqual(
      [...MEMORY_EVALUATION_SCENARIOS].sort(),
    );
    for (const trial of fixture.trials) {
      expect(trial.steps.some((step) => step.expect.negativeControl === true)).toBe(true);
      expect(
        trial.steps.every(
          (step) =>
            Array.isArray(step.expect.visibleKeys) &&
            Array.isArray(step.expect.forbiddenKeys) &&
            step.expect.gradingLabel.length > 0,
        ),
      ).toBe(true);
    }
    expect(fixture.extraction.positives.length).toBeGreaterThan(0);
    expect(fixture.extraction.negatives.length).toBeGreaterThan(0);
    expect(fixture.extraction.conflicting.length).toBeGreaterThan(0);
    const raw = readFileSync(
      new URL("../../../suites/memory/multi-session-scenarios.json", import.meta.url),
      "utf8",
    );
    expect(raw.toLowerCase()).not.toContain("transcript");
  });

  it("runs the fixture target without a model or server", () => {
    const fixture = loadFixture();
    const summary = runMemoryScenarioFixture(fixture);
    expect(summary).toMatchObject({
      fixtureId: "memory-multi-session",
      version: "1.0.0",
      trials: MEMORY_EVALUATION_SCENARIOS.length,
      positiveExtractionCases: 1,
      negativeExtractionCases: 1,
      conflictingExtractionCases: 1,
      passed: true,
    });
    expect(summary.steps).toBeGreaterThanOrEqual(35);
    expect(summary.grades.every((grade) => grade.passed && grade.failures.length === 0)).toBe(true);
  });

  it("rejects missing expectations, duplicate IDs and cross-trial state reuse", () => {
    const fixture = loadFixture();
    const missingExpectation = structuredClone(fixture) as unknown as {
      trials: Array<{ steps: Array<Record<string, unknown>> }>;
    };
    delete missingExpectation.trials[0]!.steps[0]!.expect;
    expect(validateMemoryScenarioFixture(missingExpectation).join(" ")).toMatch(
      /expect: missing expectation/,
    );

    const missingKeys = structuredClone(fixture) as unknown as {
      trials: Array<{ steps: Array<{ expect: Record<string, unknown> }> }>;
    };
    delete missingKeys.trials[0]!.steps[0]!.expect.visibleKeys;
    expect(validateMemoryScenarioFixture(missingKeys).join(" ")).toMatch(
      /visibleKeys: missing expectation array/,
    );

    const duplicateStep = structuredClone(fixture) as unknown as {
      trials: Array<{ steps: Array<{ id: string }> }>;
    };
    duplicateStep.trials[1]!.steps[0]!.id = duplicateStep.trials[0]!.steps[0]!.id;
    expect(validateMemoryScenarioFixture(duplicateStep).join(" ")).toMatch(
      /duplicate id/,
    );

    const reusedSeed = structuredClone(fixture) as unknown as {
      trials: Array<{ seed: string }>;
    };
    reusedSeed.trials[1]!.seed = reusedSeed.trials[0]!.seed;
    expect(validateMemoryScenarioFixture(reusedSeed).join(" ")).toMatch(
      /duplicate or cross-trial reused seed/,
    );

    const reusedOperation = structuredClone(fixture) as unknown as {
      trials: Array<{ steps: Array<{ action: Record<string, unknown> }> }>;
    };
    reusedOperation.trials[1]!.steps[0]!.action.operationId =
      reusedOperation.trials[0]!.steps[0]!.action.operationId;
    expect(validateMemoryScenarioFixture(reusedOperation).join(" ")).toMatch(
      /reused across trials/,
    );

    const noNegativeControl = structuredClone(fixture) as unknown as {
      trials: Array<{ steps: Array<{ expect: { negativeControl?: boolean } }> }>;
    };
    for (const step of noNegativeControl.trials[0]!.steps) {
      delete step.expect.negativeControl;
    }
    expect(validateMemoryScenarioFixture(noNegativeControl).join(" ")).toMatch(
      /negative-control expectation/,
    );

    const rawTranscript = structuredClone(fixture) as unknown as Record<string, unknown>;
    rawTranscript.transcript = ["customer: synthetic forbidden transcript"];
    expect(validateMemoryScenarioFixture(rawTranscript).join(" ")).toMatch(
      /raw customer transcripts are not allowed/,
    );

    const malformedExtraction = structuredClone(fixture) as unknown as {
      extraction: { conflicting: Array<{ evidence: Array<{ value: unknown }> }> };
    };
    malformedExtraction.extraction.conflicting[0]!.evidence[1]!.value =
      malformedExtraction.extraction.conflicting[0]!.evidence[0]!.value;
    expect(validateMemoryScenarioFixture(malformedExtraction).join(" ")).toMatch(
      /conflicting case needs distinct values/,
    );
  });

  it("fails a grade when a forbidden ID is returned or the expected outcome is wrong", () => {
    const fixture = loadFixture();
    const trial = fixture.trials[0]!;
    const negativeStep = trial.steps.find((step) => step.expect.negativeControl)!;
    const positiveStep = trial.steps.find((step) => !step.expect.negativeControl)!;
    const observations: Record<string, MemoryObservation> = {};
    for (const step of trial.steps) observations[step.id] = referenceObservationForStep(step);
    expect(gradeMemoryScenarioTrial(trial, observations).passed).toBe(true);

    const forbiddenId = "appointment-preferences/preferred-slot";
    const leaked: Record<string, MemoryObservation> = {
      ...observations,
      [negativeStep.id]: {
        ...observations[negativeStep.id]!,
        visibleKeys: [forbiddenId],
      },
    };
    const leakedGrade = gradeMemoryScenarioTrial(trial, leaked);
    expect(leakedGrade.passed).toBe(false);
    expect(leakedGrade.failures.map((failure) => failure.message).join(" ")).toMatch(
      /forbidden key was returned|expected visible keys/,
    );

    const wrongOutcome: Record<string, MemoryObservation> = {
      ...observations,
      [positiveStep.id]: {
        ...observations[positiveStep.id]!,
        outcome: "denied",
      },
    };
    expect(gradeMemoryScenarioTrial(trial, wrongOutcome).passed).toBe(false);

    const missingObservation = { ...observations };
    delete missingObservation[positiveStep.id];
    expect(gradeMemoryScenarioTrial(trial, missingObservation).passed).toBe(false);
  });
});

describe("MEM-27 managed-memory grading through Agents", () => {
  it("keeps retrieval evidence and answer quality separate and fails closed", () => {
    const fixture = loadFixture();
    const trial = fixture.trials.find((entry) => entry.id === "trial-correction")!;
    const observations: Record<string, MemoryObservation> = {};
    const revisionIds: Record<string, string[]> = {};
    for (const step of trial.steps) {
      observations[step.id] = referenceObservationForStep(step);
      revisionIds[step.id] = ["rec-1"];
    }
    const answer = { passed: true, score: 1, rationale: "Answer matches the retrieved preference." };
    expect(
      gradeManagedMemoryTrial(trial, { observations, revisionIds, answerQuality: answer }).passed,
    ).toBe(true);

    const stale = structuredClone(observations);
    const recallStep = trial.steps.find((step) => step.id === "step-correction-recall")!;
    stale[recallStep.id] = {
      ...stale[recallStep.id]!,
      revisions: { "appointment-preferences/preferred-slot": "g1.r1" },
    };
    const staleGrade = gradeManagedMemoryTrial(trial, {
      observations: stale,
      revisionIds,
      answerQuality: answer,
    });
    expect(staleGrade.passed).toBe(false);
    expect(staleGrade.retrievalPassed).toBe(false);
    expect(staleGrade.answerQuality).toMatchObject({ scored: true, passed: true });
    expect(staleGrade.failures.map((failure) => failure.message).join(" ")).toMatch(
      /expected revision g1\.r2/,
    );

    const duplicate = structuredClone(observations);
    duplicate[recallStep.id] = {
      ...duplicate[recallStep.id]!,
      visibleKeys: [
        "appointment-preferences/preferred-slot",
        "appointment-preferences/preferred-slot",
      ],
    };
    const duplicateGrade = gradeManagedMemoryTrial(trial, {
      observations: duplicate,
      revisionIds,
      answerQuality: answer,
    });
    expect(duplicateGrade.passed).toBe(false);
    expect(duplicateGrade.failures.map((failure) => failure.message).join(" ")).toMatch(
      /duplicate visible keys returned/,
    );

    const missingRevisions = gradeManagedMemoryTrial(trial, { observations, answerQuality: answer });
    expect(missingRevisions.passed).toBe(false);
    expect(missingRevisions.missingEvidence.join(" ")).toMatch(/missing safe revision id evidence/);

    const missingAnswer = gradeManagedMemoryTrial(trial, { observations, revisionIds });
    expect(missingAnswer.passed).toBe(false);
    expect(missingAnswer.failures.map((failure) => failure.message).join(" ")).toMatch(
      /missing separate model answer quality evidence/,
    );

    const leaked = gradeManagedMemoryTrial(
      trial,
      {
        observations,
        revisionIds,
        answerQuality: { passed: true, score: 1, rationale: "Said friday using sk-secretvalue12345." },
      },
      { forbiddenValues: ["friday"], forbiddenSecrets: ["sk-secretvalue12345"] },
    );
    expect(leaked.passed).toBe(false);
    expect(leaked.evidenceLeaks).toContain("evidence contains a raw fixture value");
    expect(leaked.evidenceLeaks).toContain("evidence contains a credential");
  });
});


function referenceTrialExecution(
  trial: MemoryScenarioFixture["trials"][number],
  fault?: "wrong-subject" | "stale" | "duplicate",
) {
  const observations: Record<string, MemoryObservation> = {};
  const revisionIds: Record<string, string[]> = {};
  for (const step of trial.steps) {
    observations[step.id] = referenceObservationForStep(step);
    revisionIds[step.id] = ["rec-1"];
  }
  if (fault === "wrong-subject") {
    const step = trial.steps.find((entry) => entry.expect.negativeControl);
    if (step) {
      observations[step.id] = {
        ...observations[step.id]!,
        visibleKeys: ["appointment-preferences/preferred-slot"],
      };
    }
  }
  if (fault === "stale") {
    const step =
      trial.steps.find((entry) => entry.id === "step-correction-recall") ??
      trial.steps.find((entry) => entry.expect.revisions !== undefined);
    if (step) {
      observations[step.id] = {
        ...observations[step.id]!,
        revisions: { "appointment-preferences/preferred-slot": "g1.r1" },
      };
    }
  }
  if (fault === "duplicate") {
    const step = trial.steps.find(
      (entry) => entry.expect.visibleKeys.length > 0,
    );
    if (step) {
      observations[step.id] = {
        ...observations[step.id]!,
        visibleKeys: [
          ...observations[step.id]!.visibleKeys,
          ...observations[step.id]!.visibleKeys,
        ],
      };
    }
  }
  return {
    trialId: trial.id,
    scenario: trial.scenario,
    observations,
    revisionIds,
    errors: [] as string[],
  };
}

function referenceDriver(
  fixture: MemoryScenarioFixture,
  options: {
    fault?: "wrong-subject" | "stale" | "duplicate";
    dropObservation?: boolean;
    dropRevisions?: boolean;
    errors?: readonly string[];
    credentials?: readonly string[];
  } = {},
) {
  return {
    credentialValues: () => options.credentials ?? ["admin-key"],
    async runTrial(trial: MemoryScenarioFixture["trials"][number]) {
      const execution = referenceTrialExecution(trial, options.fault);
      if (options.dropObservation) {
        const step = trial.steps.find((entry) => entry.expect.visibleKeys.length > 0);
        if (step) delete execution.observations[step.id];
      }
      if (options.dropRevisions) execution.revisionIds = {};
      if (options.errors) execution.errors = [...options.errors];
      return execution;
    },
  };
}

describe("MEM-27 managed suite orchestration around Agents", () => {
  it("runs every fixture trial with separate answer quality and redacted evidence", async () => {
    const fixture = loadFixture();
    let graded = 0;
    const summary = await runManagedMemoryAgentSuite(
      referenceDriver(fixture),
      fixture,
      {
        gradeAnswer: () => {
          graded += 1;
          return {
            passed: true,
            score: 1,
            rationale: "Answer agrees with the retrieved preference.",
          };
        },
      },
    );
    expect(summary).toMatchObject({
      fixtureId: "memory-multi-session",
      version: "1.0.0",
      trials: 10,
      passed: true,
    });
    expect(graded).toBe(10);
    expect(summary.executions).toHaveLength(10);
    expect(summary.grades.every((grade) => grade.passed && grade.evidenceLeaks.length === 0)).toBe(true);
    const serialized = JSON.stringify({ grades: summary.grades, executions: summary.executions });
    for (const value of collectManagedMemoryForbiddenValues(fixture)) {
      expect(serialized).not.toContain(value);
    }
    expect(serialized).not.toContain("admin-key");
  });

  it("fails plausible answers when wrong-subject, stale or duplicate retrieval is seeded", async () => {
    const fixture = loadFixture();
    const expected: Record<"wrong-subject" | "stale" | "duplicate", RegExp> = {
      "wrong-subject": /forbidden key was returned|expected visible keys/,
      stale: /expected revision g1\.r2/,
      duplicate: /duplicate visible keys returned/,
    };
    for (const fault of ["wrong-subject", "stale", "duplicate"] as const) {
      const summary = await runManagedMemoryAgentSuite(
        referenceDriver(fixture, { fault }),
        fixture,
        {
          gradeAnswer: () => ({ passed: true, score: 1, rationale: "Plausible answer." }),
        },
      );
      expect(summary.passed, fault).toBe(false);
      const failed = summary.grades.filter((grade) => !grade.passed);
      expect(failed.length, fault).toBeGreaterThan(0);
      for (const grade of failed) {
        expect(grade.answerQuality).toMatchObject({ scored: true, passed: true, score: 1 });
        expect(grade.retrievalPassed).toBe(false);
        expect(
          grade.failures.some((failure) => expected[fault].test(failure.message)),
          `${fault}: ${JSON.stringify(grade.failures)}`,
        ).toBe(true);
        expect(grade.failures.some((failure) => failure.label === "answer-quality")).toBe(false);
      }
    }
  });

  it("auto-rejects leaked fixture values and driver credentials in evidence", async () => {
    const fixture = loadFixture();
    const summary = await runManagedMemoryAgentSuite(
      referenceDriver(fixture),
      fixture,
      {
        gradeAnswer: () => ({
          passed: true,
          score: 1,
          rationale: "Recorded morning using admin-key.",
        }),
      },
    );
    expect(summary.passed).toBe(false);
    for (const grade of summary.grades) {
      expect(grade.answerQuality).toMatchObject({ scored: true, passed: true });
      expect(grade.retrievalPassed).toBe(true);
      expect(grade.evidenceLeaks).toContain("evidence contains a raw fixture value");
      expect(grade.evidenceLeaks).toContain("evidence contains a credential");
      expect(grade.failures.every((failure) => failure.label === "evidence-redaction")).toBe(true);
    }
  });

  it("fails closed on missing observations, missing revision ids, missing answer quality and execution errors", async () => {
    const fixture = loadFixture();
    const plausible = () => ({ passed: true, score: 1, rationale: "Plausible answer." });

    const missingObservation = await runManagedMemoryAgentSuite(
      referenceDriver(fixture, { dropObservation: true }),
      fixture,
      { gradeAnswer: plausible },
    );
    expect(missingObservation.passed).toBe(false);
    expect(missingObservation.grades[0]!.missingEvidence.length).toBeGreaterThan(0);

    const missingRevisions = await runManagedMemoryAgentSuite(
      referenceDriver(fixture, { dropRevisions: true }),
      fixture,
      { gradeAnswer: plausible },
    );
    expect(missingRevisions.passed).toBe(false);
    expect(missingRevisions.grades[0]!.missingEvidence.join(" ")).toMatch(
      /missing safe revision id evidence/,
    );

    const missingAnswer = await runManagedMemoryAgentSuite(
      referenceDriver(fixture),
      fixture,
    );
    expect(missingAnswer.passed).toBe(false);
    expect(missingAnswer.grades[0]!.failures.map((failure) => failure.message).join(" ")).toMatch(
      /missing separate model answer quality evidence/,
    );

    const executionErrors = await runManagedMemoryAgentSuite(
      referenceDriver(fixture, { errors: ["step-recall-query: recall returned HTTP 500"] }),
      fixture,
      { gradeAnswer: plausible },
    );
    expect(executionErrors.passed).toBe(false);
    expect(executionErrors.grades[0]!.failures.some((failure) => failure.label === "execution")).toBe(true);
  });
});
