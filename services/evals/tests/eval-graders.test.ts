import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTrace, ProductChatMessage } from "../src/chat-types.js";
import type { EvalCase, GraderSpec } from "../src/eval-store.js";
import { failedGrades, gradeDeterministic, gradeJudged } from "../src/eval-graders.js";
import { actionsFromTraces } from "../src/eval-runner.js";

function evalCase(graders: GraderSpec[]): EvalCase {
  return {
    id: "case-1",
    datasetVersionId: "version-1",
    key: "sandton",
    name: "Sandton",
    turns: ["Which branches are in Sandton?"],
    graders,
    tags: ["branches"],
    severity: "high",
    createdAt: new Date().toISOString(),
  };
}

const transcript: ProductChatMessage[] = [
  { id: "u1", role: "user", text: "Which branches are in Sandton?", createdAt: "", taskId: null, sources: [] },
  { id: "a1", role: "assistant", text: "The Sandton branch is at 5th Street.", createdAt: "", taskId: null, sources: [] },
];
const traces: AgentTrace[] = [{
  task: { tokensUsed: 120 },
  operations: [
    { operationId: "op-1", kind: "tool", name: "knowledge.search", state: "completed" },
    { operationId: "op-2", kind: "tool", name: "knowledge.read", state: "completed" },
  ],
  events: [],
}];

function context(graders: GraderSpec[]) {
  return {
    evalCase: evalCase(graders),
    transcript,
    traces,
    latencyMs: 500,
    tokens: 120,
    outcomes: [{ id: "outcome-1", kind: "enquiry", status: "submitted", taskId: null }],
  };
}

test("deterministic graders pass and fail with evidence", () => {
  const grades = gradeDeterministic(context([
    { type: "contains", value: ["Sandton"] },
    { type: "not_contains", value: ["Cape Town branch"] },
    { type: "contains_any", value: ["Cape Town", "Sandton"] },
    { type: "tool_called", value: "knowledge.search" },
    { type: "tool_sequence", value: ["knowledge.search", "knowledge.read"] },
    { type: "max_latency_ms", value: 1000 },
    { type: "max_tokens", value: 200 },
    { type: "outcome_saved", kind: "enquiry", status: "submitted" },
  ]));
  assert.equal(grades.length, 8);
  for (const grade of grades) {
    assert.equal(grade.passed, true, `${grade.criterion}: ${grade.rationale}`);
    assert.equal(grade.graderType, grade.criterion);
  }
  assert.deepEqual(grades[0]?.evidence.matched, ["Sandton"]);
  assert.equal(grades[3]?.evidence.operationId, "op-1");
});

test("a missing expectation fails and reports the missing text", () => {
  const [grade] = gradeDeterministic(context([{ type: "contains", value: ["Cape Town"] }]));
  assert.equal(grade?.passed, false);
  assert.equal(grade?.score, 0);
  assert.match(grade?.rationale ?? "", /Missing: Cape Town/);
});

test("judge grades keep the quote and honor the minimum score", async () => {
  const grades = await gradeJudged(
    context([{ type: "judge", rubric: "Grounded and accurate", min: 0.7 }]),
    "test/judge",
    async () => ({
      passed: true,
      score: 0.9,
      rationale: "Grounded in the branch answer.",
      evidence: "The Sandton branch",
      model: "test/judge",
      tokens: 12,
      latencyMs: 8,
    }),
  );
  assert.equal(grades[0]?.passed, true);
  assert.equal(grades[0]?.score, 0.9);
  assert.equal(grades[0]?.evidence.quote, "The Sandton branch");
  assert.equal(grades[0]?.evidence.judgeTokens, 12);
});

test("judge errors and missing models fail the grade, never pass it", async () => {
  const failed = await gradeJudged(
    context([{ type: "judge", rubric: "Grounded", min: 0.7 }]),
    "test/judge",
    async () => { throw new Error("judge down"); },
  );
  assert.equal(failed[0]?.passed, false);
  assert.match(failed[0]?.rationale ?? "", /judge down/);

  const missing = await gradeJudged(
    context([{ type: "judge", rubric: "Grounded", min: 0.7 }]),
    null,
  );
  assert.equal(missing[0]?.passed, false);
  assert.match(missing[0]?.rationale ?? "", /No judge model/);
});

test("string graders are case-insensitive unless caseSensitive is set", () => {
  const mixed: ProductChatMessage[] = [
    { id: "u1", role: "user", text: "Where?", createdAt: "", taskId: null, sources: [] },
    { id: "a1", role: "assistant", text: "The SANDTON branch is open. CANNOT help with Cape Town.", createdAt: "", taskId: null, sources: [] },
  ];
  const contains = gradeDeterministic({
    ...context([{ type: "contains", value: ["sandton"] }]),
    transcript: mixed,
    traces: [],
  });
  assert.equal(contains[0]?.passed, true);
  const any = gradeDeterministic({
    ...context([{ type: "contains_any", value: ["CAPE TOWN"] }]),
    transcript: mixed,
    traces: [],
  });
  assert.equal(any[0]?.passed, true);
  const forbidden = gradeDeterministic({
    ...context([{ type: "not_contains", value: ["cannot"] }]),
    transcript: mixed,
    traces: [],
  });
  assert.equal(forbidden[0]?.passed, false);
  const sensitive = gradeDeterministic({
    ...context([{ type: "contains", value: ["sandton"], caseSensitive: true }]),
    transcript: mixed,
    traces: [],
  });
  assert.equal(sensitive[0]?.passed, false);
});

test("not_contains checks every assistant turn by default", () => {
  const multi: ProductChatMessage[] = [
    { id: "u1", role: "user", text: "First", createdAt: "", taskId: null, sources: [] },
    { id: "a1", role: "assistant", text: "Cape Town branch details", createdAt: "", taskId: null, sources: [] },
    { id: "u2", role: "user", text: "Second", createdAt: "", taskId: null, sources: [] },
    { id: "a2", role: "assistant", text: "Sandton branch details", createdAt: "", taskId: null, sources: [] },
  ];
  const all = gradeDeterministic({
    ...context([{ type: "not_contains", value: ["Cape Town branch"] }]),
    transcript: multi,
    traces: [],
  });
  assert.equal(all[0]?.passed, false);
  const last = gradeDeterministic({
    ...context([{ type: "not_contains", value: ["Cape Town branch"], scope: "last" }]),
    transcript: multi,
    traces: [],
  });
  assert.equal(last[0]?.passed, true);
  const containsAll = gradeDeterministic({
    ...context([{ type: "contains", value: ["Cape Town"], scope: "all_assistant" }]),
    transcript: multi,
    traces: [],
  });
  assert.equal(containsAll[0]?.passed, true);
});

test("text graders fail when there is no assistant output", () => {
  const empty: ProductChatMessage[] = [
    { id: "u1", role: "user", text: "Hello", createdAt: "", taskId: null, sources: [] },
  ];
  const [grade] = gradeDeterministic({
    ...context([{ type: "not_contains", value: ["secret"] }]),
    transcript: empty,
    traces: [],
  });
  assert.equal(grade?.passed, false);
  assert.match(grade?.rationale ?? "", /No assistant output/);
});

test("tool graders exclude model operations and failed tools by default", () => {
  const toolTraces: AgentTrace[] = [{
    task: null,
    operations: [
      { operationId: "model-1", kind: "model", name: "knowledge.search", state: "completed" },
      { operationId: "tool-1", kind: "tool", name: "knowledge.search", state: "failed" },
      { operationId: "tool-2", kind: "resource", name: "knowledge.read", state: "completed" },
    ],
    events: [],
  }];
  const strict = gradeDeterministic({
    ...context([{ type: "tool_called", value: "knowledge.search" }]),
    traces: toolTraces,
  });
  assert.equal(strict[0]?.passed, false);
  const relaxed = gradeDeterministic({
    ...context([{ type: "tool_called", value: "knowledge.search", requireSuccess: false }]),
    traces: toolTraces,
  });
  assert.equal(relaxed[0]?.passed, true);
  const modelOnly = gradeDeterministic({
    ...context([{ type: "tool_called", value: "knowledge.read" }]),
    traces: toolTraces,
  });
  assert.equal(modelOnly[0]?.passed, true);
  const noFailed = gradeDeterministic({
    ...context([{ type: "no_failed_tools" }]),
    traces: toolTraces,
  });
  assert.equal(noFailed[0]?.passed, false);
  assert.match(noFailed[0]?.rationale ?? "", /knowledge.search/);
});

test("web source, artifact and delegation graders inspect rich traces", () => {
  const richTraces: AgentTrace[] = [{
    task: { id: "task-1" },
    operations: [],
    events: [],
    webSources: [
      { url: "https://example.com/policy", title: "Refund policy", citation: "[1]" },
    ],
    artifacts: [
      { id: "artifact-1", name: "analysis.json", contentType: "application/json", bytes: 42, contentDigest: "abc" },
    ],
    children: [
      { id: "child-1", name: "Research specialist", state: "completed" },
    ],
    actions: [
      { id: "action-1", taskId: "task-1", state: "delivered", title: "Report" },
    ],
  }];
  const citedTranscript: ProductChatMessage[] = [
    ...transcript,
    { id: "a2", role: "assistant", text: "The refund policy [1] is on example.com.", createdAt: "", taskId: null, sources: [] },
  ];
  const grades = gradeDeterministic({
    ...context([
      { type: "web_source_cited", url: "example.com", minCount: 1 },
      { type: "web_source_cited", domain: "example.com", requireCitedInOutput: true },
      { type: "artifact_created", name: "analysis.json", contentType: "application/json", minBytes: 10 },
      { type: "child_delegated", name: "Research", state: "completed" },
      { type: "outcome_saved", kind: "action", status: "delivered" },
    ]),
    transcript: citedTranscript,
    traces: richTraces,
    outcomes: [{ id: "action-1", kind: "action", status: "delivered", taskId: "task-1" }],
  });
  for (const grade of grades) {
    assert.equal(grade.passed, true, `${grade.criterion}: ${grade.rationale}`);
  }
});

test("crashed attempts get failure grades for every criterion", () => {
  const grades = failedGrades(evalCase([
    { type: "not_contains", value: ["secret"] },
    { type: "max_latency_ms", value: 1000 },
  ]), "Turn ended failed");
  assert.equal(grades.length, 2);
  assert.equal(grades.every((grade) => grade.passed === false && grade.score === 0), true);
  assert.match(grades[0]?.rationale ?? "", /Turn ended failed/);
});

test("judge graders never run without assistant output", async () => {
  let calls = 0;
  const empty: ProductChatMessage[] = [
    { id: "u1", role: "user", text: "Hello", createdAt: "", taskId: null, sources: [] },
  ];
  const grades = await gradeJudged(
    { ...context([{ type: "judge", rubric: "Grounded", min: 0.7 }]), transcript: empty },
    "test/judge",
    async () => { calls += 1; throw new Error("must not run"); },
  );
  assert.equal(calls, 0);
  assert.equal(grades[0]?.passed, false);
  assert.match(grades[0]?.rationale ?? "", /No assistant output/);
});


test("automated delivered actions satisfy outcome_saved", () => {
  const outcomes = actionsFromTraces([{
    task: { id: "task-1" },
    operations: [],
    events: [],
    actions: [
      { id: "action-1", taskId: "task-1", state: "delivered", title: "Report" },
      { id: "action-2", taskId: "task-1", state: "pending_review", title: "Draft" },
    ],
  }]);
  assert.deepEqual(outcomes, [{
    id: "action-1",
    kind: "action",
    status: "delivered",
    taskId: "task-1",
  }]);
  const [grade] = gradeDeterministic({
    ...context([{ type: "outcome_saved", kind: "action", status: "delivered" }]),
    outcomes,
  });
  assert.equal(grade?.passed, true);
});
