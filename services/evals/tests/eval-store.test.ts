import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { Pool } from "pg";
import { createPool } from "../src/db.js";
import { compareRuns, summarizeRun } from "../src/eval-summary.js";
import {
  EvalStoreError,
  cancelRun,
  claimAttempts,
  completeAttempt,
  createCase,
  createCaseFromAttempt,
  createDataset,
  createDatasetVersion,
  createRun,
  deleteCase,
  finishRunIfDone,
  getAttemptContext,
  getDataset,
  getJudgeCalibration,
  getRun,
  getRunDetail,
  insertGrades,
  listDatasets,
  markBaseline,
  recoverRunningAttempts,
  updateCase,
  upsertJudgeReview,
  type EvalAttempt,
  type GraderSpec,
} from "../src/eval-store.js";
import { migrate } from "../src/migrate.js";

const databaseUrl = process.env.EVALS_TEST_DATABASE_URL;
const skip = databaseUrl
  ? false
  : "Set EVALS_TEST_DATABASE_URL to a disposable PostgreSQL database";

let pool: Pool | undefined;
let sandboxId = "";
let agentA = "";
let agentB = "";

function db(): Pool {
  assert.ok(pool, "database pool is initialized");
  return pool;
}

function caseInput(
  key: string,
  graders: GraderSpec[] = [{ type: "contains", value: ["hello"] }],
) {
  return {
    key,
    name: key.replace(/-/g, " "),
    turns: ["Say hello"],
    graders,
    tags: ["smoke"],
    severity: "medium" as const,
  };
}

function runInput(versionId: string, agentRefId: string, k = 1) {
  return {
    datasetVersionId: versionId,
    sandboxId,
    agentRefId,
    k,
    manifest: { suite: "eval-store-test" },
    judgeModel: "test/judge",
  };
}

async function createHarnessDataset(
  name: string,
  keys: string[],
): Promise<{ datasetId: string; versionId: string; caseIds: string[] }> {
  const dataset = await createDataset(db(), { name, product: "agents" });
  const version = dataset.versions[0]!;
  const caseIds: string[] = [];
  for (const key of keys) {
    caseIds.push((await createCase(db(), version.id, caseInput(key))).id);
  }
  return { datasetId: dataset.id, versionId: version.id, caseIds };
}

async function completeWithGrade(
  attempt: EvalAttempt,
  passed: boolean,
  options: { judgeScore?: number; transcript?: Array<Record<string, unknown>> } = {},
): Promise<void> {
  await completeAttempt(db(), attempt.id, {
    status: "completed",
    latencyMs: 1_000,
    tokens: 10,
    transcript: options.transcript ?? [
      { role: "user", text: "Say hello" },
      { role: "assistant", text: passed ? "hello" : "no" },
    ],
  });
  await insertGrades(db(), attempt.id, [
    {
      graderKey: "contains",
      criterion: "contains hello",
      passed,
      evidence: { expected: "hello" },
    },
    ...(options.judgeScore == null
      ? []
      : [{
          graderKey: "judge",
          criterion: "judge quality",
          graderType: "judge",
          passed,
          score: options.judgeScore,
          evidence: {
            quote: passed ? "hello" : "no",
            model: "test/judge",
          },
        }]),
  ]);
}

before(async () => {
  if (!databaseUrl) return;
  await migrate(databaseUrl);
  pool = createPool(databaseUrl);
  await db().query(
    `TRUNCATE evals.eval_judge_reviews, evals.eval_grades, evals.eval_attempts,
       evals.eval_runs, evals.eval_cases, evals.eval_dataset_versions,
       evals.eval_datasets, evals.agent_refs, evals.workspace_refs, evals.sandboxes
     CASCADE`,
  );
  sandboxId = randomUUID();
  const workspaceRefId = randomUUID();
  agentA = randomUUID();
  agentB = randomUUID();
  await db().query("INSERT INTO evals.sandboxes(id, product) VALUES($1, 'agents')", [sandboxId]);
  await db().query(
    `INSERT INTO evals.workspace_refs(id, sandbox_id, product_workspace_id)
     VALUES($1, $2, 'workspace-eval-store-test')`,
    [workspaceRefId, sandboxId],
  );
  for (const [agentRefId, productAgentId] of [[agentA, "agent-a"], [agentB, "agent-b"]]) {
    await db().query(
      `INSERT INTO evals.agent_refs(
         id, sandbox_id, workspace_ref_id, product_agent_id, product_version_id,
         composition_digest, model_routes_digest
       ) VALUES($1, $2, $3, $4, 'version-1', $5, $6)`,
      [
        agentRefId,
        sandboxId,
        workspaceRefId,
        productAgentId,
        "a".repeat(64),
        "b".repeat(64),
      ],
    );
  }
});

after(async () => {
  await pool?.end();
});

test("versions datasets and rejects changes to an in-use version", { skip }, async () => {
  const dataset = await createDataset(db(), {
    name: "Dataset lifecycle",
    product: "agents",
    description: "store test",
  });
  const v1 = dataset.versions[0]!;
  assert.equal(v1.version, 1);
  assert.deepEqual(v1.cases, []);

  const first = await createCase(db(), v1.id, caseInput("first-case"));
  const second = await createCase(db(), v1.id, caseInput("second-case"));
  assert.equal(first.key, "first-case");
  assert.deepEqual(first.turns, ["Say hello"]);

  const listed = await listDatasets(db());
  const entry = listed.find((item) => item.id === dataset.id)!;
  assert.equal(entry.latestVersion, 1);
  assert.equal(entry.caseCount, 2);

  const run = await createRun(db(), runInput(v1.id, agentA));
  assert.equal(run.status, "pending");
  assert.equal((await getRunDetail(db(), run.id))!.attempts.length, 2);
  await cancelRun(db(), run.id);

  const inUse = (error: unknown): boolean =>
    error instanceof EvalStoreError &&
    error.statusCode === 409 &&
    error.code === "dataset_version_in_use";
  await assert.rejects(
    () => updateCase(db(), first.id, caseInput("first-case")),
    inUse,
  );
  await assert.rejects(
    () => deleteCase(db(), second.id),
    inUse,
  );
  await assert.rejects(
    () => createCase(db(), v1.id, caseInput("third-case")),
    inUse,
  );

  const versioned = await createDatasetVersion(db(), dataset.id, v1.id);
  const v2 = versioned.dataset.versions.find((item) => item.version === 2)!;
  assert.equal(v2.cases.length, 2);
  assert.ok(v2.cases.every((item) => item.id !== first.id && item.id !== second.id));

  const copied = v2.cases.find((item) => item.key === "first-case")!;
  const updated = await updateCase(db(), copied.id, {
    ...caseInput("first-case", [{ type: "contains", value: ["goodbye"] }]),
    turns: ["Say goodbye"],
  });
  assert.deepEqual(updated.turns, ["Say goodbye"]);

  await deleteCase(db(), v2.cases.find((item) => item.key === "second-case")!.id);
  const afterDelete = await getDataset(db(), dataset.id);
  assert.equal(afterDelete!.versions.find((item) => item.version === 1)!.cases.length, 2);
  assert.equal(afterDelete!.versions.find((item) => item.version === 2)!.cases.length, 1);
});

test("claims one attempt per agent and resumes after a restart", { skip }, async () => {
  const { versionId } = await createHarnessDataset("Claim scheduling", [
    "case-one",
    "case-two",
  ]);
  const runA = await createRun(db(), runInput(versionId, agentA, 2));
  const runB = await createRun(db(), runInput(versionId, agentB, 1));

  const first = await claimAttempts(db(), 5);
  assert.equal(first.length, 2);
  assert.deepEqual(
    new Set(first.map((attempt) => attempt.runId)),
    new Set([runA.id, runB.id]),
  );
  const aFirst = first.find((attempt) => attempt.runId === runA.id)!;
  const bFirst = first.find((attempt) => attempt.runId === runB.id)!;

  assert.equal((await claimAttempts(db(), 5)).length, 0, "both agents are busy");
  assert.equal((await getRun(db(), runA.id))!.status, "running");

  await completeWithGrade(aFirst, aFirst.attempt === 1);
  await finishRunIfDone(db(), runA.id);
  assert.equal((await getRun(db(), runA.id))!.status, "running", "three attempts remain");

  let completed = 1;
  while (completed < 4) {
    const next = await claimAttempts(db(), 5);
    assert.equal(next.length, 1, "only the free agent is claimable");
    assert.equal(next[0]!.runId, runA.id);
    await completeWithGrade(next[0]!, next[0]!.attempt === 1);
    completed += 1;
  }

  const detail = await getRunDetail(db(), runA.id)!;
  assert.equal(detail.attempts.length, 4);
  assert.ok(detail.attempts.every((attempt) => attempt.status === "completed"));
  const summary = summarizeRun(detail);
  assert.equal(summary.cases, 2);
  assert.equal(summary.attempts, 4);
  assert.equal(summary.completed, 4);
  assert.equal(summary.graded, 4);
  assert.equal(summary.passed, 2, "attempt 1 passes and attempt 2 fails in each case");
  assert.equal(summary.passRate, 0.5);
  assert.equal(summary.passAtK, 1);
  assert.equal(summary.passPowerK, 0);
  assert.equal(summary.tokens, 40);
  assert.equal(summary.latencyP50, 1_000);

  const context = await getAttemptContext(db(), aFirst.id);
  assert.ok(context);
  assert.deepEqual(context.evalCase.turns, ["Say hello"]);
  assert.equal(context.run.judgeModel, "test/judge");
  assert.deepEqual(context.run.manifest, { suite: "eval-store-test" });

  assert.equal(await recoverRunningAttempts(db()), 1);
  const recovered = (await getRunDetail(db(), runB.id))!.attempts.find(
    (attempt) => attempt.id === bFirst.id,
  )!;
  assert.equal(recovered.status, "pending");
  assert.equal(recovered.error, "Runner restarted before completion");

  const resumed = await claimAttempts(db(), 5);
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0]!.runId, runB.id);

  const cancelled = await cancelRun(db(), runB.id);
  assert.equal(cancelled!.status, "cancelled");
  await completeWithGrade(resumed[0]!, true);
  await finishRunIfDone(db(), runB.id);
  assert.equal((await getRun(db(), runB.id))!.status, "cancelled");
  const bDetail = await getRunDetail(db(), runB.id)!;
  assert.equal(bDetail.attempts.filter((attempt) => attempt.status === "skipped").length, 1);
});

test("concurrent claims never take the same attempt", { skip }, async () => {
  const { versionId } = await createHarnessDataset("Concurrent claims", ["single-case"]);
  const run = await createRun(db(), runInput(versionId, agentB));
  const claims = await Promise.all(
    Array.from({ length: 4 }, () => claimAttempts(db(), 1)),
  );
  const claimed = claims.flat();
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0]!.runId, run.id);
  await completeWithGrade(claimed[0]!, true);
  await finishRunIfDone(db(), run.id);
  assert.equal((await getRun(db(), run.id))!.status, "completed");
});

test("records grades and judge calibration reviews", { skip }, async () => {
  const { versionId } = await createHarnessDataset("Calibration", ["judge-case"]);
  const run = await createRun(db(), runInput(versionId, agentA));
  const [attempt] = await claimAttempts(db(), 1);
  assert.ok(attempt);

  await completeWithGrade(attempt, true, { judgeScore: 0.8 });
  const detail = await getRunDetail(db(), run.id)!;
  assert.equal(detail.attempts[0]!.grades.length, 2);
  const deterministic = detail.attempts[0]!.grades.find((grade) => grade.graderType === "deterministic")!;
  const judge = detail.attempts[0]!.grades.find((grade) => grade.graderType === "judge")!;
  assert.equal(judge.score, 0.8);
  assert.deepEqual(judge.evidence, { quote: "hello", model: "test/judge" });

  await assert.rejects(
    () => upsertJudgeReview(db(), deterministic.id, "owner", true),
    (error: unknown) =>
      error instanceof EvalStoreError &&
      error.statusCode === 409 &&
      error.code === "not_judge_grade",
  );

  await upsertJudgeReview(db(), judge.id, "owner", true, "matches");
  let calibration = await getJudgeCalibration(db(), run.id);
  assert.equal(calibration.judgeGrades.length, 1);
  assert.equal(calibration.reviewed, 1);
  assert.equal(calibration.agreed, 1);
  assert.equal(calibration.agreement, 1);

  await upsertJudgeReview(db(), judge.id, "owner", false, "changed my mind");
  calibration = await getJudgeCalibration(db(), run.id);
  assert.equal(calibration.reviewed, 1);
  assert.equal(calibration.agreed, 0);
  assert.equal(calibration.agreement, 0);
  assert.equal(calibration.judgeGrades[0]!.review?.note, "changed my mind");

  await upsertJudgeReview(db(), judge.id, "second", true);
  calibration = await getJudgeCalibration(db(), run.id);
  assert.equal(calibration.reviewed, 2);
  assert.equal(calibration.agreed, 1);
  assert.equal(calibration.agreement, 0.5);

  const reviewed = (await getRunDetail(db(), run.id))!.attempts[0]!.grades.find(
    (grade) => grade.id === judge.id,
  )!;
  assert.equal(reviewed.review?.reviewer, "second");
});

test("compares a changed expectation as a regression", { skip }, async () => {
  const { datasetId, versionId } = await createHarnessDataset("Comparison", ["hello-case"]);
  const baseline = await createRun(db(), runInput(versionId, agentA));
  const [baselineAttempt] = await claimAttempts(db(), 1);
  assert.ok(baselineAttempt);
  await completeWithGrade(baselineAttempt, true, { judgeScore: 0.9 });
  await finishRunIfDone(db(), baseline.id);
  assert.equal((await getRun(db(), baseline.id))!.status, "completed");

  const versioned = await createDatasetVersion(db(), datasetId, versionId);
  const v2 = versioned.dataset.versions.find((item) => item.version === 2)!;
  const copied = v2.cases[0]!;
  await updateCase(db(), copied.id, caseInput("hello-case", [
    { type: "contains", value: ["goodbye"] },
  ]));

  const candidate = await createRun(db(), runInput(v2.id, agentA));
  const [candidateAttempt] = await claimAttempts(db(), 1);
  assert.ok(candidateAttempt);
  await completeWithGrade(candidateAttempt, false, { judgeScore: 0.4 });
  await finishRunIfDone(db(), candidate.id);

  const comparison = compareRuns(
    (await getRunDetail(db(), baseline.id))!,
    (await getRunDetail(db(), candidate.id))!,
  );
  assert.equal(comparison.regressed, 1);
  assert.equal(comparison.fixed, 0);
  assert.equal(comparison.cases[0]!.status, "regressed");
  assert.equal(comparison.baseline.passRate, 1);
  assert.equal(comparison.candidate.passRate, 0);
  assert.ok(Math.abs((comparison.cases[0]!.judgeDelta ?? 0) + 0.5) < 1e-9);

  const marked = await markBaseline(db(), baseline.id);
  assert.equal(marked!.baseline, true);
  const third = await createRun(db(), runInput(versionId, agentA));
  await markBaseline(db(), third.id);
  assert.equal((await getRun(db(), baseline.id))!.baseline, false);
  assert.equal((await getRun(db(), third.id))!.baseline, true);

  const otherAgent = await createRun(db(), runInput(versionId, agentB));
  await markBaseline(db(), otherAgent.id);
  assert.equal((await getRun(db(), third.id))!.baseline, true, "another agent must keep its baseline");
  assert.equal((await getRun(db(), otherAgent.id))!.baseline, true);
  await cancelRun(db(), third.id);
  await cancelRun(db(), otherAgent.id);
});

test("creates a new dataset version and case from an attempt trace", { skip }, async () => {
  const { datasetId, versionId } = await createHarnessDataset("From trace", ["trace-case"]);
  const run = await createRun(db(), runInput(versionId, agentA, 2));
  const [first] = await claimAttempts(db(), 1);
  assert.ok(first);
  await completeWithGrade(first, true, {
    transcript: [
      { role: "user", text: "Say hello" },
      { role: "assistant", text: "Hello" },
      { role: "user", text: "Again" },
      { role: "assistant", text: "Hello again" },
    ],
  });
  const [second] = await claimAttempts(db(), 1);
  assert.ok(second);
  await completeWithGrade(second, true, {
    transcript: [{ role: "assistant", text: "I spoke first" }],
  });

  await assert.rejects(
    () => createCaseFromAttempt(db(), second.id),
    (error: unknown) =>
      error instanceof EvalStoreError &&
      error.statusCode === 409 &&
      error.code === "empty_transcript",
  );

  const secondVersion = await createDatasetVersion(db(), datasetId, versionId);
  const v2 = secondVersion.dataset.versions.find((item) => item.version === 2)!;
  const secondRun = await createRun(db(), runInput(v2.id, agentA, 1));
  const [secondRunAttempt] = await claimAttempts(db(), 1);
  assert.ok(secondRunAttempt);
  await completeWithGrade(secondRunAttempt, true);
  await finishRunIfDone(db(), secondRun.id);
  assert.equal((await getRun(db(), secondRun.id))!.status, "completed");

  const created = await createCaseFromAttempt(db(), first.id);
  assert.equal(created.dataset.id, datasetId);
  assert.equal(created.dataset.versions.length, 3);
  assert.equal(created.dataset.versions[0]!.version, 3);
  assert.ok(created.case.key.startsWith("from-trace-case-"));
  assert.equal(created.case.name, "From trace case");
  assert.deepEqual(created.case.turns, ["Say hello", "Again"]);
  assert.deepEqual(created.case.graders, [{ type: "contains", value: ["hello"] }]);
  assert.deepEqual(created.case.tags, ["smoke", "from-trace"]);
  assert.equal(created.case.severity, "medium");

  const stored = (await getDataset(db(), datasetId))!;
  const versionThree = stored.versions.find((item) => item.version === 3)!;
  assert.equal(versionThree.cases.length, 2);
  const versionTwo = stored.versions.find((item) => item.version === 2)!;
  assert.equal(versionTwo.cases.length, 1);
  const original = stored.versions.find((item) => item.version === 1)!;
  assert.equal(original.cases.length, 1);
  assert.equal(original.cases[0]!.turns.length, 1);
});
