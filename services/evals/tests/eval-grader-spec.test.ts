import assert from "node:assert/strict";
import { test } from "node:test";
import { GraderSpecError, validateGraderSpec, validateGraderSpecs } from "../src/eval-grader-spec.js";

function rejects(raw: unknown, pattern: RegExp): void {
  assert.throws(
    () => validateGraderSpec(raw),
    (error: unknown) => error instanceof GraderSpecError && pattern.test(error.message),
  );
}

test("accepts the seeded and Phase 3 grader types", () => {
  const specs = validateGraderSpecs([
    { type: "contains", value: ["Sandton"] },
    { type: "not_contains", value: "Cape Town", scope: "all_assistant" },
    { type: "contains_any", value: ["a", "b"], caseSensitive: true },
    { type: "regex", value: "branch\\s+\\d+" },
    { type: "equals", value: "hello" },
    { type: "tool_called", value: "knowledge.search" },
    { type: "tool_not_called", value: ["disallowed"] },
    { type: "tool_sequence", value: ["a", "b"], requireSuccess: false },
    { type: "no_failed_tools" },
    { type: "max_latency_ms", value: 5000 },
    { type: "max_tokens", max: 1000 },
    { type: "outcome_saved", kind: "enquiry", status: "submitted" },
    { type: "judge", rubric: "Grounded", min: 0.7 },
    { type: "llm_judge", rubric: "Clear", min: 0.5 },
    { type: "web_source_cited", domain: "example.com", minCount: 2, requireCitedInOutput: true },
    { type: "artifact_created", name: "analysis.json", contentType: "application/json", minBytes: 1 },
    { type: "child_delegated", name: "Research", state: "completed", minCount: 1 },
  ]);
  assert.equal(specs.length, 17);
  assert.equal(specs[0]?.type, "contains");
});

test("rejects unsupported and malformed grader specs", () => {
  rejects({ type: "unknown" }, /unsupported/);
  rejects({ type: "contains" }, /value/);
  rejects({ type: "contains", value: [] }, /value/);
  rejects({ type: "regex", value: "[" }, /not a valid regular expression/);
  rejects({ type: "max_latency_ms" }, /value/);
  rejects({ type: "max_tokens", value: 0 }, /positive number/);
  rejects({ type: "judge" }, /rubric/);
  rejects({ type: "judge", rubric: "Grounded", min: 2 }, /between 0 and 1/);
  rejects({ type: "artifact_created", namePattern: "[" }, /namePattern is invalid/);
  rejects({ type: "contains", value: "hello", scope: "somewhere" }, /scope/);
  rejects({ type: "tool_called", value: "search", requireSuccess: "yes" }, /requireSuccess/);
  assert.throws(() => validateGraderSpecs("not-an-array"), GraderSpecError);
  assert.throws(() => validateGraderSpecs(Array.from({ length: 51 }, () => ({ type: "no_failed_tools" }))), GraderSpecError);
});
