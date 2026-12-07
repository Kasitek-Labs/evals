import assert from "node:assert/strict";
import { test } from "node:test";
import { jobName, slug, trialName } from "../src/eval-artifact-names.js";
import { buildRunInsights, wilsonInterval } from "../src/eval-insights.js";
import { summarizeRun } from "../src/eval-summary.js";
import type { EvalRunDetail } from "../src/eval-store.js";

function grade(
  attemptId: string,
  criterion: string,
  graderType: string,
  passed: boolean,
  score: number,
  rationale: string | null = null,
) {
  return {
    id: `${attemptId}:${criterion}`,
    attemptId,
    graderKey: criterion,
    criterion,
    graderType,
    passed,
    score,
    evidence: { expected: criterion },
    rationale,
    review: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function attempt(
  id: string,
  caseId: string,
  caseKey: string,
  attemptNumber: number,
  passed: boolean,
  grades: ReturnType<typeof grade>[],
  toolState = "completed",
) {
  return {
    id,
    runId: "run-1",
    caseId,
    attempt: attemptNumber,
    status: "completed" as const,
    conversationId: null,
    taskId: `task-${id}`,
    state: "completed",
    latencyMs: 1_000 * attemptNumber,
    tokens: 100 * attemptNumber,
    transcript: [{ id: `${id}:user`, role: "user", text: "hello" }],
    trace: {
      turns: [{
        task: {
          id: `task-${id}`,
          state: "completed",
          elapsedMs: 900,
          modelCalls: 1,
          toolCalls: 1,
          tokensUsed: 100,
        },
        operations: [
          { operationId: `${id}:tool`, kind: "tool", name: "search", state: toolState, durationMs: 10 },
          { operationId: `${id}:model`, kind: "model", name: "generate", state: "completed", durationMs: 800 },
        ],
        events: [{ sequence: 1, kind: "tool.completed", payload: { ok: passed } }],
      }],
    },
    error: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    caseKey,
    caseName: caseKey === "a" ? "Case A" : "Case B",
    severity: "medium",
    tags: ["smoke"],
    turns: ["hello"],
    graders: [{ type: "contains" }],
    grades,
  };
}

const detail: EvalRunDetail = {
  id: "run-1",
  batchId: "batch-1",
  datasetVersionId: "version-1",
  sandboxId: "sandbox-1",
  agentRefId: "agent-1",
  k: 2,
  status: "completed",
  manifest: { agent: { name: "Support agent" } },
  baseline: false,
  judgeModel: "test/judge",
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:01:00.000Z",
  error: null,
  attempts: [
    attempt("attempt-a1", "case-a", "a", 1, true, [
      grade("attempt-a1", "contains", "contains", true, 1),
      grade("attempt-a1", "quality", "judge", true, 0.8),
    ]),
    attempt("attempt-a2", "case-a", "a", 2, false, [
      grade("attempt-a2", "quality", "judge", false, 0.2, "Missing policy"),
    ], "failed"),
    attempt("attempt-b1", "case-b", "b", 1, true, [
      grade("attempt-b1", "contains", "contains", true, 1),
    ]),
  ],
};

test("builds job and trial names from human labels", () => {
  assert.equal(slug("Sandwich Baron support", "dataset"), "sandwich-baron-support");
  assert.equal(slug("  Support / Agent  ", "agent"), "support-agent");
  assert.equal(
    jobName("Sandwich Baron support", { agent: { name: "Sandwich Baron assistant" } }, "39345110-7cf2-4526-9628-c7e48ec492d9"),
    "sandwich-baron-support__sandwich-baron-assistant__39345110",
  );
  assert.equal(
    trialName("delivery-soweto", { agent: { name: "Sandwich Baron assistant" } }, 2),
    "delivery-soweto__sandwich-baron-assistant__attempt-2",
  );
  assert.equal(
    jobName("Dataset", { agent: { productAgentId: "9c9db58f-2a11-4a8b-9f54-2d7f41c9f7aa" } }, "run"),
    "dataset__9c9db58f__run",
  );
});

test("computes a Wilson interval for binary pass rates", () => {
  assert.equal(wilsonInterval(0, 0), null);
  const allPass = wilsonInterval(10, 10);
  assert.ok(allPass);
  assert.equal(allPass.low > 0.7, true);
  assert.equal(allPass.high, 1);
  const half = wilsonInterval(5, 10);
  assert.ok(half);
  assert.equal(half.low < 0.5 && half.high > 0.5, true);
  const none = wilsonInterval(0, 1);
  assert.ok(none);
  assert.equal(none.low, 0);
  assert.equal(wilsonInterval(2, 1), null);
});

test("aggregates cases, verifiers, tools and failures", () => {
  const insights = buildRunInsights(detail);
  assert.equal(insights.summary.cases, 2);
  assert.equal(insights.summary.attempts, 3);
  assert.equal(insights.summary.passed, 2);
  assert.equal(insights.summary.passRate, 2 / 3);
  assert.equal(insights.summary.passAtK, 1);
  assert.equal(insights.summary.passPowerK, 0.5);
  assert.equal(insights.outcomes.casesPassed, 1);
  assert.equal(insights.outcomes.casesTotal, 2);
  assert.equal(insights.outcomes.attemptsPassed, 2);
  assert.equal(insights.outcomes.attemptsGraded, 3);
  assert.equal(insights.outcomes.averageScore, 0.75);
  assert.ok(insights.outcomes.passRateInterval);
  assert.equal(insights.outcomes.passRateInterval.low < 2 / 3, true);
  assert.equal(insights.outcomes.passRateInterval.high > 2 / 3, true);

  assert.deepEqual(
    insights.cases.map((item) => [item.caseKey, item.attempts, item.passed]),
    [["a", 2, 1], ["b", 1, 1]],
  );
  const judge = insights.graders.find((item) => item.graderType === "judge");
  assert.ok(judge);
  assert.equal(judge.passed, 1);
  assert.equal(judge.failed, 1);
  assert.equal(judge.representativeFailure, "Missing policy");
  assert.deepEqual(insights.tools, [{ name: "search", calls: 3, failed: 1 }]);
  assert.equal(insights.totals.turns, 3);
  assert.equal(insights.totals.toolCalls, 3);
  assert.equal(insights.totals.modelCalls, 3);
  assert.equal(insights.totals.failedOperations, 1);
  assert.equal(insights.failures.length, 1);
  assert.equal(insights.failures[0]!.criterion, "quality");
});


test("failed and skipped attempts never count as passes", () => {
  const failed = attempt("failed-1", "case-f", "f", 1, true, [
    grade("failed-1", "contains", "contains", true, 1),
  ]);
  failed.status = "failed" as unknown as "completed";
  const skipped = attempt("skipped-1", "case-f", "f", 2, true, [
    grade("skipped-1", "contains", "contains", true, 1),
  ]);
  skipped.status = "skipped" as unknown as "completed";
  const detailWithStatuses: EvalRunDetail = {
    ...detail,
    attempts: [failed, skipped],
  };
  const summary = summarizeRun(detailWithStatuses);
  assert.equal(summary.attempts, 2);
  assert.equal(summary.graded, 1, "skipped is excluded from the denominator");
  assert.equal(summary.skipped, 1);
  assert.equal(summary.passed, 0, "a failed attempt cannot pass");
  assert.equal(summary.passRate, 0);
  assert.equal(summary.passAtK, 0);
  assert.equal(summary.passPowerK, 0);

  const insights = buildRunInsights(detailWithStatuses);
  assert.equal(insights.outcomes.attemptsGraded, 1);
  assert.equal(insights.outcomes.attemptsPassed, 0);
  assert.equal(insights.cases[0]?.graded, 1);
  assert.equal(insights.cases[0]?.passed, 0);
  assert.equal(insights.failures.length, 0);
});
