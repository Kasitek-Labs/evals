#!/usr/bin/env node
// Trajectory counting + release gate example (Kasitek-Labs/evals#143).
//
// Both baseline and candidate return the same passing answer. The candidate
// uses 9 provider model calls (baseline: 3) and is blocked by a 5-call gate
// budget. The same task grader also shows the precise failed assertion.
//
// Run after building the workspace:
//   pnpm --filter @kasitek/evals-core build && node examples/trajectory-gates.mjs
import { gradeTrial, summarizeRun, evaluateGate } from "../packages/core/dist/index.js";

const capabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: false,
  approvals: false,
  cost: true,
};

const task = {
  id: "refund-call-budget",
  title: "Refund with call budget",
  turns: [{ content: "Approve the refund" }],
  graders: [
    { type: "text", op: "contains", value: "refund approved", label: "answer-quality" },
    { type: "transcript_limits", maxModelCalls: 5, label: "model-call-limit" },
  ],
};

function execution(modelCalls, totalTokens) {
  return {
    status: "completed",
    finalOutput: "Refund approved",
    transcript: [
      { role: "user", content: "Approve the refund" },
      { role: "assistant", content: "Refund approved" },
    ],
    toolCalls: [],
    approvals: [],
    metrics: {
      latencyMs: 200,
      turns: 1,
      modelCalls,
      toolCalls: 0,
      inputTokens: totalTokens - 20,
      outputTokens: 20,
      totalTokens,
      costUsd: 0.01,
    },
  };
}

function trial(runId, modelCalls, totalTokens) {
  const exec = execution(modelCalls, totalTokens);
  const graded = gradeTrial({ task, execution: exec, capabilities });
  return {
    runId,
    taskId: task.id,
    taskTitle: task.title,
    trial: 1,
    trialId: `${task.id}:1`,
    targetId: "fixture",
    startedAt: "2026-12-21T00:00:00.000Z",
    completedAt: "2026-12-21T00:00:01.000Z",
    status: "completed",
    execution: exec,
    grades: graded.results,
    score: graded.score,
    passed: graded.passed,
    hardGateViolations: graded.hardGateViolations,
  };
}

const baselineTrials = [trial("baseline", 3, 100)];
const candidateTrials = [trial("candidate", 9, 500)];
const summarize = (runId, trials) =>
  summarizeRun(trials, {
    targetId: "fixture",
    suiteId: "refund-call-budget",
    runId,
    startedAt: "2026-12-21T00:00:00.000Z",
    completedAt: "2026-12-21T00:00:01.000Z",
  });
const baselineSummary = summarize("baseline", baselineTrials);
const candidateSummary = summarize("candidate", candidateTrials);
const storedRun = (runId, summary) => ({
  runId,
  profileId: "fixture",
  suiteId: "refund-call-budget",
  suiteHash: "example",
  targetId: "fixture",
  targetAdapter: "fixture",
  status: "completed",
  startedAt: summary.startedAt,
  completedAt: summary.completedAt,
  manifest: {
    schemaVersion: "1.0",
    runId,
    startedAt: summary.startedAt,
    completedAt: summary.completedAt,
    harnessVersion: "0.2.0",
    target: { id: "fixture", title: "Fixture", adapter: "fixture" },
    suite: { id: "refund-call-budget", title: "Refund call budget", schemaVersion: "1.0" },
    cliArgs: [],
    environment: { node: process.version, platform: process.platform },
    redaction: { applied: true, envKeys: [] },
  },
  summary,
});

const verdict = evaluateGate({
  rules: {
    requireControlled: false,
    maxModelCalls: 5,
    maxCostUsd: 0.05,
  },
  baselineRun: storedRun("baseline", baselineSummary),
  baselineTrials,
  candidateRun: storedRun("candidate", candidateSummary),
  candidateTrials,
  expectedCaseIds: [task.id],
  expectedExecutions: 1,
});

const candidateGrade = candidateTrials[0].grades.find((grade) => grade.label === "model-call-limit");
console.log(
  JSON.stringify(
    {
      baseline: {
        answer: baselineTrials[0].execution.finalOutput,
        passed: baselineTrials[0].passed,
        modelCalls: baselineSummary.modelCalls,
      },
      candidate: {
        answer: candidateTrials[0].execution.finalOutput,
        passed: candidateTrials[0].passed,
        modelCalls: candidateSummary.modelCalls,
        textGrader: candidateTrials[0].grades.find((grade) => grade.label === "answer-quality")?.status,
        limitGrader: candidateGrade && {
          status: candidateGrade.status,
          message: candidateGrade.message,
          evidence: candidateGrade.evidence,
        },
      },
      gate: {
        verdict: verdict.verdict,
        blockRelease: verdict.blockRelease,
        reasons: verdict.reasons,
      },
    },
    null,
    2,
  ),
);
