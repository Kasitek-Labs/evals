import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MEMORY_EVALUATION_SCENARIOS,
  gradeMemoryScenarioTrial,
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
