import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SuiteSpec, TargetConfig } from "@kasitek/evals-contracts";
import { EVALUATOR_VERSION, provenanceFor, sha256Json, suiteHash } from "../src/provenance.js";

function suite(overrides: Partial<SuiteSpec> = {}): SuiteSpec {
  return {
    schemaVersion: "1.0",
    id: "suite",
    title: "Suite",
    suiteKind: "regression",
    tasks: [
      {
        id: "one",
        title: "One",
        turns: [{ content: "hi" }],
        graders: [{ type: "text", op: "contains", value: "ok" }],
      },
    ],
    ...overrides,
  };
}

const target: TargetConfig = { id: "agent", title: "Agent", adapter: "agent-server" };

describe("provenance", () => {
  it("hashes JSON canonically regardless of key order", () => {
    expect(sha256Json({ a: 1, b: 2 })).toBe(sha256Json({ b: 2, a: 1 }));
    expect(sha256Json({ a: [1, { c: 3, b: 2 }] })).toBe(sha256Json({ a: [1, { b: 2, c: 3 }] }));
    expect(sha256Json({ a: 1 })).not.toBe(sha256Json({ a: 2 }));
  });

  it("hashes suites deterministically", () => {
    const first = suite();
    const source = suite();
    const second: SuiteSpec = {
      tasks: source.tasks,
      suiteKind: source.suiteKind,
      title: source.title,
      id: source.id,
      schemaVersion: source.schemaVersion,
    };
    expect(suiteHash(first)).toBe(suiteHash(second));
    expect(suiteHash(first)).toHaveLength(64);
    expect(suiteHash(suite({ title: "Other" }))).not.toBe(suiteHash(first));
  });

  it("captures prompt, tool, and evaluator provenance", () => {
    const provenance = provenanceFor(suite(), {
      ...target,
      options: {
        instructions: "be careful",
        toolDefinitions: [{ name: "write", description: "write a file" }],
      },
    });
    expect(provenance.suiteHash).toBe(suiteHash(suite()));
    expect(provenance.evaluatorVersion).toBe(EVALUATOR_VERSION);
    expect(provenance.promptHash).toBe(createHash("sha256").update("be careful").digest("hex"));
    expect(provenance.toolsHash).toHaveLength(64);
    expect(provenanceFor(suite(), target)).toEqual({
      suiteHash: suiteHash(suite()),
      evaluatorVersion: EVALUATOR_VERSION,
    });
  });
});
