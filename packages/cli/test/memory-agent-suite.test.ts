import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  collectManagedMemoryForbiddenValues,
  runManagedMemoryAgentSuite,
  type MemoryScenarioFixture,
} from "@kasitek/evals-core";
import {
  ManagedMemoryAgentDriver,
  type ManagedMemoryAgentDriverOptions,
} from "@kasitek/evals-targets";
import {
  ACTOR_KEYS,
  BASE_KEY,
  FakeAgentsMemory,
  TEMPORARY_AGENT_ID,
  mappedScopeHeaders,
  type Fault,
} from "../../targets/test/helpers/fake-agents-memory.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../suites/memory/multi-session-scenarios.json", import.meta.url),
    "utf8",
  ),
) as MemoryScenarioFixture;

function optionsFor(
  fake: FakeAgentsMemory,
): ManagedMemoryAgentDriverOptions {
  return {
    baseUrl: "http://agents.local",
    apiKey: BASE_KEY,
    actorApiKeys: ACTOR_KEYS,
    temporaryAgentId: TEMPORARY_AGENT_ID,
    resolveRequestContext: ({ scope }) =>
      scope ? { headers: mappedScopeHeaders(scope) } : {},
    hooks: {
      onActorAccessChange: (actor, allowed) => fake.setActorAllowed(actor, allowed),
      onCleanupControl: () => undefined,
    },
    fetchImpl: fake.fetchImpl(),
  };
}

describe("MEM-27 managed suite end to end through the Agents driver", () => {
  it("passes all ten scenarios against a passing fake host with separate answer quality", async () => {
    const fake = new FakeAgentsMemory();
    const driver = new ManagedMemoryAgentDriver(optionsFor(fake));
    let graded = 0;
    const summary = await runManagedMemoryAgentSuite(driver, fixture, {
      gradeAnswer: () => {
        graded += 1;
        return {
          passed: true,
          score: 1,
          rationale: "Answer agrees with the retrieved preference.",
        };
      },
    });
    expect(summary).toMatchObject({
      fixtureId: "memory-multi-session",
      version: "1.0.0",
      trials: 10,
      passed: true,
    });
    expect(graded).toBe(10);
    expect(summary.executions).toHaveLength(10);
    expect(summary.grades).toHaveLength(10);
    for (const grade of summary.grades) {
      expect(grade.passed, `${grade.trialId}: ${JSON.stringify(grade.failures)}`).toBe(true);
      expect(grade.retrievalPassed).toBe(true);
      expect(grade.missingEvidence).toEqual([]);
      expect(grade.evidenceLeaks).toEqual([]);
      expect(grade.answerQuality).toMatchObject({ scored: true, passed: true, score: 1 });
      expect(grade.failures).toEqual([]);
    }
    for (const execution of summary.executions) {
      expect(execution.errors).toEqual([]);
    }
    expect(fake.sessions.some((session) => session.memoryTemporary === true)).toBe(true);
    // The suite runner passes fixture.subjects into the driver, so the
    // temporary session carries the resolved subject rather than the alias.
    expect(
      fake.sessions.find((session) => session.memoryTemporary === true)?.memorySubject,
    ).toEqual({ type: "customer", id: "c42" });

    const serializedEvidence = JSON.stringify({
      grades: summary.grades,
      executions: summary.executions,
    });
    for (const value of collectManagedMemoryForbiddenValues(fixture)) {
      expect(serializedEvidence).not.toContain(value);
    }
    for (const secret of [BASE_KEY, ...Object.values(ACTOR_KEYS)]) {
      expect(serializedEvidence).not.toContain(secret);
    }
  });

  it("fails plausible answers when wrong-subject, stale or duplicate retrieval faults are seeded", async () => {
    const expectedFailure: Record<Exclude<Fault, "none">, RegExp> = {
      "wrong-subject": /forbidden key was returned|expected visible keys/,
      stale: /expected revision g1\.r2/,
      duplicate: /duplicate visible keys returned/,
    };
    for (const fault of ["wrong-subject", "stale", "duplicate"] as const) {
      const fake = new FakeAgentsMemory(fault);
      const driver = new ManagedMemoryAgentDriver(optionsFor(fake));
      const summary = await runManagedMemoryAgentSuite(driver, fixture, {
        gradeAnswer: () => ({
          passed: true,
          score: 1,
          rationale: "Plausible answer that ignores retrieval evidence.",
        }),
      });
      expect(summary.passed, fault).toBe(false);
      const failed = summary.grades.filter((grade) => !grade.passed);
      expect(failed.length, fault).toBeGreaterThan(0);
      for (const grade of failed) {
        expect(grade.answerQuality).toMatchObject({ scored: true, passed: true, score: 1 });
        expect(grade.retrievalPassed).toBe(false);
        expect(
          grade.failures.some((failure) => expectedFailure[fault].test(failure.message)),
          `${fault}: ${JSON.stringify(grade.failures)}`,
        ).toBe(true);
        expect(grade.failures.some((failure) => failure.label === "answer-quality")).toBe(false);
      }
    }
  });
});
