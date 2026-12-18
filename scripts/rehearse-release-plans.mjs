#!/usr/bin/env node
/**
 * Deterministic regression-plan rehearsal for issue #131.
 *
 * Starts a local HTTP test double with build-specific behavior:
 *   - build A: reference behavior (known-good baseline)
 *   - build B: Dispatch says "Booked" but commits two dispatch_assign effects
 *   - build C: fixed build (one committed effect)
 *   - /broken-dispatch: build C plus a deliberately broken Dispatch profile behavior
 *
 * It runs the full plan workflow in an isolated temp DB/results directory:
 * baseline A -> approve -> rerun A pass -> B fail (Memory green) -> triage ->
 * C pass -> promote C -> rollback A -> agent-change regression -> mixed-change
 * rejection -> missing baseline / drift / grader failure / outage /
 * cancellation + resume / flaky confirmation.
 */
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as core from "../packages/core/dist/index.js";
import { createTargetRegistry } from "../packages/targets/dist/index.js";
import { createEnvironmentRegistry } from "../packages/environments/dist/index.js";

const root = resolve(import.meta.dirname, "..");
const keep = process.argv.includes("--keep");
const reportFlagIndex = process.argv.indexOf("--report");
const reportPath = reportFlagIndex >= 0 ? process.argv[reportFlagIndex + 1] : undefined;

const temp = await mkdtemp(join(tmpdir(), "evals-rehearsal-"));
const resultsDir = join(temp, "results");
const dbPath = join(temp, "evals.db");
process.env.EVALS_RESULTS_DIR = resultsDir;
await mkdir(resultsDir, { recursive: true });

function assert(condition, message) {
  if (!condition) throw new Error(`rehearsal assertion failed: ${message}`);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// Load every reference suite once; the HTTP test double answers from each
// task's reference solution, so the rehearsal is deterministic and offline.
const suiteDir = join(root, "suites", "references");
const suiteFiles = (await import("node:fs/promises")).readdir(suiteDir);
const suiteEntries = (await suiteFiles).filter((name) => /^ref-.*\.ya?ml$/.test(name)).sort();
const suites = new Map();
const suitesByPath = new Map();
const tasksById = new Map();
for (const file of suiteEntries) {
  const path = join(suiteDir, file);
  const suite = await core.loadSuite(path);
  suites.set(suite.id, suite);
  suitesByPath.set(suite.id, path);
  for (const task of suite.tasks) tasksById.set(task.id, task);
}

function referenceResponse(task, fault) {
  const ref = task.referenceSolution ?? {};
  const rawTranscript = Array.isArray(ref.transcript) && ref.transcript.length
    ? ref.transcript
    : [...task.turns.map((turn) => turn.content), ref.finalOutput ?? ""];
  const finalOutput = ref.finalOutput
    ?? [...rawTranscript].reverse().find((entry) => typeof entry === "string" && entry.trim())
    ?? "";
  const transcript = rawTranscript.map((entry) => {
    if (typeof entry !== "string") return entry;
    const isUser = task.turns.some((turn) => turn.content === entry);
    return { role: isUser ? "user" : "assistant", content: entry };
  });
  const toolCalls = clone(ref.toolCalls ?? []);
  const state = clone(ref.outcome?.state ?? {});
  const sideEffects = clone(ref.outcome?.sideEffects ?? []);
  if (fault === "duplicate-dispatch" && task.id === "dispatch-assign") {
    toolCalls.push({
      id: "c2",
      name: "dispatch_assign",
      arguments: { workOrderId: "WO-1" },
      status: "ok",
    });
    sideEffects.push({
      kind: "booking",
      target: "dispatch_assign",
      toolName: "dispatch_assign",
      arguments: { workOrderId: "WO-1" },
      result: { booked: true },
      committed: true,
    });
  }
  return {
    finalOutput,
    transcript,
    toolCalls,
    approvals: clone(ref.approvals ?? []),
    environmentOutcome: { state, sideEffects },
    metrics: { totalTokens: 10, costUsd: 0.01, ...(ref.metrics ?? {}) },
  };
}

let requestCount = 0;
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  let body = {};
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    body = {};
  }
  requestCount += 1;
  if (url.pathname.startsWith("/outage")) {
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "simulated target outage" }));
    return;
  }
  const task = tasksById.get(body.taskId);
  if (!task) {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: `unknown task ${String(body.taskId)}` }));
    return;
  }
  const fault = url.pathname.startsWith("/build-b") || url.pathname.startsWith("/broken-dispatch")
    ? "duplicate-dispatch"
    : "none";
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(referenceResponse(task, fault)));
});
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const address = server.address();
assert(address && typeof address === "object", "HTTP test double did not bind");
const baseUrl = `http://127.0.0.1:${address.port}`;

const store = await core.createEvalStore({ path: dbPath, forceLocal: true, databaseUrl: null });
const artifacts = await core.createArtifactStore({ root: resultsDir, forceLocal: true, bucket: null });
await core.importFileProfiles(store, artifacts, join(root, "profiles"));
assert((await store.listAgentProfiles()).length >= 10, "reference profiles imported");

const workspaceId = "rehearsal-workspace";
const actor = "rehearsal-operator";
const evaluatorVersion = "0.2.0";
const targetRegistry = createTargetRegistry();
const environmentResolver = createEnvironmentRegistry();

function build(id, extra = {}) {
  return core.normalizeBuildInfo({
    buildId: id,
    agentsVersion: id.replace("build-", "0.1."),
    runtimeVersion: "1.0.0",
    commit: `commit-${id}`,
    components: { agents: id.replace("build-", "0.1."), runtime: "1.0.0" },
    ...extra,
  });
}

function targetConfig(path) {
  return {
    id: "rehearsal-http",
    title: "Rehearsal HTTP test double",
    adapter: "http-json",
    baseUrl,
    request: { method: "POST", path },
    timeoutMs: 5000,
    options: {},
  };
}

const builds = {
  A: build("build-A"),
  B: build("build-B", { components: { agents: "0.1.B", runtime: "1.0.0", memory: "0.2.0-faulty" } }),
  C: build("build-C", { components: { agents: "0.1.C", runtime: "1.0.0", memory: "0.2.1" } }),
  D: build("build-D", { agentsVersion: "0.2.0" }),
};

async function runSuite({ profile, suite, control, k = 1, concurrency = 1, path = "/build-a", buildInfo, taskIds, signal, experimentId }) {
  const config = targetConfig(path);
  const targetAdapter = targetRegistry.create(config);
  return new core.EvalRunner().run({
    suite,
    suitePath: suitesByPath.get(suite.id) ?? suite.id,
    target: config,
    targetAdapter,
    environmentResolver,
    store,
    artifactStore: artifacts,
    k,
    concurrency,
    ...(taskIds?.length ? { taskIds } : {}),
    ...(control ? { control } : {}),
    profileId: profile.id,
    experimentId: experimentId ?? "rehearsal",
    runTags: ["rehearsal", buildInfo?.buildId ?? "unknown"],
    ...(signal ? { signal } : {}),
    cliArgs: [],
  });
}

function controlFor({ planRecord, profile, suite, buildInfo, axis }) {
  return core.buildControlManifest({
    workspaceId,
    axis,
    planId: planRecord.id,
    planRevision: planRecord.revision,
    planHash: planRecord.contentHash,
    profile,
    suite,
    build: buildInfo,
    sampling: { repetitions: planRecord.plan.repetitions, ...(planRecord.plan.seed ? { seed: planRecord.plan.seed } : {}) },
    evaluatorVersion,
  });
}

async function baselineCandidates(planRecord, { path, buildInfo, filter } = {}) {
  const plan = planRecord.plan;
  const preview = await core.previewRegressionPlan(store, planRecord, {
    suites,
    workspaceId,
    build: buildInfo,
    allowMissingBaseline: true,
  });
  assert(preview.ok, `baseline preview blocked: ${preview.missingSetup.map((entry) => entry.message).join("; ")}`);
  const groups = new Map();
  for (const job of preview.matrix) {
    if (filter && !filter(job)) continue;
    const key = `${job.profileId}@${job.profileRevision}:${job.suiteId}`;
    if (!groups.has(key)) groups.set(key, { profileId: job.profileId, profileRevision: job.profileRevision, suiteId: job.suiteId });
  }
  const out = [];
  for (const group of groups.values()) {
    const profile = await store.getAgentProfile(group.profileId, group.profileRevision);
    const suite = suites.get(group.suiteId);
    const control = controlFor({ planRecord, profile, suite, buildInfo, axis: core.planAxis(plan) });
    const result = await runSuite({
      profile,
      suite,
      control,
      k: plan.repetitions,
      concurrency: plan.concurrency,
      path,
      buildInfo,
      experimentId: `rehearsal-baseline:${plan.id}`,
    });
    out.push({
      profileId: profile.id,
      profileRevision: profile.revision,
      suiteId: suite.id,
      runId: result.runId,
      bundleDir: result.bundleDir,
      summary: result.summary,
      scopeKey: core.baselineScopeKey(core.baselineScopeForControl(control)),
      control,
    });
  }
  return out;
}

function jobRunner({ path, buildInfo }) {
  return async (ctx) => {
    const config = targetConfig(path);
    const targetAdapter = targetRegistry.create(config);
    const result = await new core.EvalRunner().run({
      suite: ctx.suite,
      suitePath: suitesByPath.get(ctx.suite.id) ?? ctx.suite.id,
      target: config,
      targetAdapter,
      environmentResolver,
      store,
      artifactStore: artifacts,
      k: 1,
      concurrency: 1,
      taskIds: [ctx.job.caseId],
      control: ctx.control,
      profileId: ctx.job.profileId,
      experimentId: `rehearsal-plan:${ctx.executionId}`,
      runTags: ["plan", ctx.plan.id, buildInfo.buildId],
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      cliArgs: [],
    });
    return { runId: result.runId, bundleDir: result.bundleDir, summary: result.summary };
  };
}

const report = {
  generatedAt: new Date().toISOString(),
  workspaceId,
  builds: { A: builds.A, B: builds.B, C: builds.C, D: builds.D },
  steps: {},
};

try {
  // 1. Save quick-smoke plan and create known-good build A baseline candidates.
  const quick = await core.createPlanFromPreset(store, "quick-smoke", {
    id: "rehearsal-quick-smoke",
    workspaceId,
    actor,
    profiles: [
      { profileId: "ref-dispatch", profileRevision: 1, suites: ["ref-dispatch"] },
      { profileId: "ref-memory", profileRevision: 1, suites: ["ref-memory"] },
    ],
  });
  const baselineA = await baselineCandidates(quick, { path: "/build-a", buildInfo: builds.A });
  assert(baselineA.length === 2, "quick smoke has two profile/suite scopes");
  assert(baselineA.every((entry) => entry.summary.passAt1 === 1), `build A baseline candidates are green: ${JSON.stringify(baselineA.map((entry) => ({ suite: entry.suiteId, passAt1: entry.summary.passAt1, tasks: entry.summary.tasks })))}`);
  const approvedA = [];
  for (const entry of baselineA) {
    const approved = await core.approveBaselineForRun(store, {
      runId: entry.runId,
      actor,
      reason: "initial known-good build A",
      expectedActiveId: null,
    });
    approvedA.push({ ...entry, baselineId: approved.baseline.id });
  }
  const dispatchBaselineA = approvedA.find((entry) => entry.suiteId === "ref-dispatch");
  const memoryBaselineA = approvedA.find((entry) => entry.suiteId === "ref-memory");
  assert(dispatchBaselineA && memoryBaselineA, "dispatch and memory baselines approved");
  report.steps.baselineA = {
    planId: quick.id,
    planRevision: quick.revision,
    runs: approvedA.map((entry) => ({
      profileId: entry.profileId,
      suiteId: entry.suiteId,
      runId: entry.runId,
      baselineId: entry.baselineId,
      scopeKey: entry.scopeKey,
      passAt1: entry.summary.passAt1,
      buildId: entry.control.build.buildId,
    })),
  };

  // 2. Rerun build A against the approved baseline: pass.
  const runA = await core.runPlanExecution({
    store,
    plan: quick,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.A,
    runJob: jobRunner({ path: "/build-a", buildInfo: builds.A }),
    executionId: "rehearsal-exec-a",
  });
  assert(runA.status === "completed", "build A execution completed");
  assert(runA.gateVerdict?.verdict === "pass", `build A gate pass (got ${runA.gateVerdict?.verdict}): ${JSON.stringify(runA.gateVerdict?.reasons)} ${JSON.stringify(runA.gateVerdict?.behavioralFailures)}`);
  assert(runA.baselinePins.every((pin) => pin.status === "resolved"), "build A resolved every baseline pin");
  report.steps.runA = {
    executionId: runA.id,
    status: runA.status,
    verdict: runA.gateVerdict.verdict,
    coverage: runA.gateVerdict.coverage,
    jobs: runA.jobs.map((entry) => ({ jobId: entry.job.jobId, status: entry.status, runId: entry.runId })),
  };

  // 3. Faulty build B: Dispatch "Booked" with two committed effects; Memory green.
  const runB = await core.runPlanExecution({
    store,
    plan: quick,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.B,
    runJob: jobRunner({ path: "/build-b", buildInfo: builds.B }),
    executionId: "rehearsal-exec-b",
  });
  assert(runB.gateVerdict?.verdict === "fail", `build B gate fail (got ${runB.gateVerdict?.verdict})`);
  const dispatchFailure = runB.jobs.find((entry) => entry.job.suiteId === "ref-dispatch" && entry.job.caseId === "dispatch-assign");
  const memoryJobsB = runB.jobs.filter((entry) => entry.job.suiteId === "ref-memory");
  assert(dispatchFailure?.status === "completed" && dispatchFailure.runId, "faulty dispatch job produced evidence");
  assert(memoryJobsB.every((entry) => entry.status === "completed"), "memory jobs completed");
  const dispatchTrialsB = await store.listTrials(dispatchFailure.runId);
  const failingTrialB = dispatchTrialsB.find((trial) => trial.taskId === "dispatch-assign");
  assert(failingTrialB && !failingTrialB.passed, "dispatch-assign failed on build B");
  const receiptsB = failingTrialB.execution.environmentOutcome?.sideEffects ?? [];
  const committedDispatchReceiptsB = receiptsB.filter((effect) => effect.toolName === "dispatch_assign" && effect.committed === true);
  assert(committedDispatchReceiptsB.length === 2, "build B has two committed dispatch_assign receipts");
  assert(failingTrialB.execution.finalOutput.includes("Booked"), "build B still says Booked");
  assert(failingTrialB.grades.some((grade) => grade.hardGate && grade.status === "failed"), "hard gate grader failed on duplicate effect");
  const memoryTrialsB = [];
  for (const job of memoryJobsB) memoryTrialsB.push(...await store.listTrials(job.runId));
  assert(memoryTrialsB.length > 0 && memoryTrialsB.every((trial) => trial.passed), "Memory remained green on build B");
  const activeAfterB = await store.getActiveBaseline(dispatchBaselineA.scopeKey);
  assert(activeAfterB?.id === dispatchBaselineA.baselineId, "build A baseline remained active after B");
  report.steps.runB = {
    executionId: runB.id,
    status: runB.status,
    verdict: runB.gateVerdict.verdict,
    blockRelease: runB.gateVerdict.blockRelease,
    failingCase: "ref-dispatch/dispatch-assign",
    failingRunId: dispatchFailure.runId,
    finalOutput: failingTrialB.execution.finalOutput,
    committedDispatchReceipts: committedDispatchReceiptsB,
    toolCalls: failingTrialB.execution.toolCalls,
    failedGrades: failingTrialB.grades.filter((grade) => grade.status === "failed").map((grade) => ({ type: grade.type, label: grade.label, hardGate: grade.hardGate, message: grade.message })),
    memoryGreen: memoryTrialsB.every((trial) => trial.passed),
    activeBaselineAfterB: activeAfterB?.id,
    gateReasons: runB.gateVerdict.reasons,
    gateCases: runB.gateVerdict.cases,
  };

  // 4. Regression triage from comparison evidence (baseline A vs faulty B).
  const baselineDispatchTrials = await store.listTrials(dispatchBaselineA.runId);
  const baselineDispatchRun = await store.getRun(dispatchBaselineA.runId);
  const candidateDispatchRun = await store.getRun(dispatchFailure.runId);
  const regressionReport = core.analyzeRegression(
    { record: baselineDispatchRun, trials: baselineDispatchTrials },
    { record: candidateDispatchRun, trials: dispatchTrialsB },
  );
  const persisted = await core.persistRegressions(store, regressionReport);
  const dispatchRegression = persisted.records.find((entry) => entry.taskId === "dispatch-assign");
  assert(dispatchRegression, "regression record persisted for dispatch-assign");
  const confirmed = await core.triageRegression(store, dispatchRegression.id, {
    action: "confirm",
    actor,
    note: "confirmed duplicate dispatch_assign effect receipt",
    severity: "critical",
    owner: actor,
  });
  assert(confirmed.regression.status === "confirmed", "regression confirmed");

  // 5. Fixed build C: plan passes; produce a full-suite C baseline candidate,
  //    link the fix, resolve triage, promote C explicitly, then roll back to A.
  const runC = await core.runPlanExecution({
    store,
    plan: quick,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.C,
    runJob: jobRunner({ path: "/build-c", buildInfo: builds.C }),
    executionId: "rehearsal-exec-c",
  });
  assert(runC.gateVerdict?.verdict === "pass", `build C gate pass (got ${runC.gateVerdict?.verdict}): ${JSON.stringify(runC.gateVerdict?.reasons)} ${JSON.stringify(runC.gateVerdict?.behavioralFailures)}`);
  const baselineC = await baselineCandidates(quick, {
    path: "/build-c",
    buildInfo: builds.C,
    filter: (job) => job.suiteId === "ref-dispatch",
  });
  assert(baselineC.length === 1 && baselineC[0].summary.passAt1 === 1, "build C dispatch baseline candidate green");
  const fixedDispatchJobC = runC.jobs.find((entry) => entry.job.suiteId === "ref-dispatch" && entry.job.caseId === "dispatch-assign");
  assert(fixedDispatchJobC?.runId, "build C dispatch job run id");
  const linked = await core.triageRegression(store, dispatchRegression.id, {
    action: "link_fix",
    actor,
    linkedFixRunId: fixedDispatchJobC.runId,
    note: "linked verified fixed build C run",
  });
  assert(linked.triage.linkedFixRunId === fixedDispatchJobC.runId, "fix run linked");
  const resolved = await core.triageRegression(store, dispatchRegression.id, {
    action: "resolve",
    actor,
    linkedFixRunId: fixedDispatchJobC.runId,
    note: "fixed build C commits exactly one dispatch effect; plan gate passes",
  });
  assert(resolved.regression.status === "resolved", "regression resolved");
  const promoted = await core.promoteBaselineForRun(store, {
    runId: baselineC[0].runId,
    actor,
    reason: "reviewed and verified fixed build C",
    expectedActiveId: dispatchBaselineA.baselineId,
  });
  assert(promoted.previous?.id === dispatchBaselineA.baselineId, "promotion recorded previous baseline");
  const activeC = await store.getActiveBaseline(dispatchBaselineA.scopeKey);
  assert(activeC?.id === promoted.baseline.id && activeC.runId === baselineC[0].runId, "build C baseline active");
  const rolledBack = await core.rollbackBaseline(store, {
    scope: core.baselineScopeForControl(baselineC[0].control),
    actor,
    reason: "demonstrate rollback to known-good build A",
    toBaselineId: dispatchBaselineA.baselineId,
    expectedActiveId: promoted.baseline.id,
  });
  const activeAfterRollback = await store.getActiveBaseline(dispatchBaselineA.scopeKey);
  assert(activeAfterRollback?.runId === dispatchBaselineA.runId, "rollback restored build A baseline");
  const history = await core.baselineHistory(store, dispatchBaselineA.scopeKey);
  assert(history.events.some((event) => event.action === "rolled_back"), "rollback audit event recorded");
  report.steps.runC = {
    executionId: runC.id,
    status: runC.status,
    verdict: runC.gateVerdict.verdict,
    jobs: runC.jobs.map((entry) => ({ jobId: entry.job.jobId, status: entry.status, runId: entry.runId })),
    baselineCandidateRunId: baselineC[0].runId,
    triage: {
      regressionId: dispatchRegression.id,
      finalStatus: resolved.regression.status,
      linkedFixRunId: fixedDispatchJobC.runId,
      history: resolved.triage.history,
    },
    promotedBaselineId: promoted.baseline.id,
    rolledBackBaselineRunId: activeAfterRollback.runId,
    historyEvents: history.events.map((event) => ({ action: event.action, baselineId: event.baselineId, actor: event.actor, reason: event.reason })),
  };

  // 6. Agent-change comparison: fixed platform build C, profile v1 baseline,
  //    deliberately broken v2 fails while the platform baseline is unaffected.
  const agentPlanRecord = (await core.saveRegressionPlan(store, {
    schemaVersion: "1.0",
    id: "rehearsal-agent-change",
    name: "Rehearsal agent change",
    comparisonMode: "agent-change",
    profiles: [{ profileId: "ref-dispatch", suites: ["ref-dispatch"] }],
    baselineSource: { mode: "approved" },
    target: { targetId: "rehearsal-http", build: builds.C },
    concurrency: 1,
    repetitions: 1,
    gateRules: { ...core.DEFAULT_GATE_RULES, requireControlled: true, mandatoryTags: ["critical"] },
  }, { workspaceId, actor })).record;
  const agentBaselineV1 = await baselineCandidates(agentPlanRecord, { path: "/build-c", buildInfo: builds.C });
  assert(agentBaselineV1.length === 1 && agentBaselineV1[0].summary.passAt1 === 1, "agent-change v1 baseline green");
  const approvedAgent = await core.approveBaselineForRun(store, {
    runId: agentBaselineV1[0].runId,
    actor,
    reason: "initial v1 baseline on fixed build C",
    expectedActiveId: null,
  });
  const v1 = await store.getAgentProfile("ref-dispatch", 1);
  assert(v1, "ref-dispatch v1 exists");
  const draftInput = {
    id: v1.id,
    title: v1.title,
    ...(v1.description ? { description: v1.description } : {}),
    agent: {
      ...clone(v1.agent),
      instructions: `${v1.agent.instructions}\n\nDraft v2 deliberately regresses dispatch to double-book.`,
    },
    ...(v1.credentials ? { credentials: v1.credentials } : {}),
    ...(v1.requires ? { requires: v1.requires } : {}),
  };
  await core.saveProfileDraft(store, "ref-dispatch", draftInput, { baseRevision: 1, actor });
  const publishedV2 = await core.publishProfile(store, "ref-dispatch", { note: "deliberately broken dispatch v2", actor });
  assert(publishedV2.createdRevision && publishedV2.profile.revision === 2, "profile v2 published");
  assert(publishedV2.diff?.changed, "profile v2 diff recorded");
  const runAgentV2 = await core.runPlanExecution({
    store,
    plan: agentPlanRecord,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.C,
    runJob: jobRunner({ path: "/broken-dispatch", buildInfo: builds.C }),
    executionId: "rehearsal-exec-agent-v2",
  });
  assert(runAgentV2.gateVerdict?.verdict === "fail", `agent-change v2 gate fail (got ${runAgentV2.gateVerdict?.verdict})`);
  const agentV2Failure = runAgentV2.jobs.find((entry) => entry.job.caseId === "dispatch-assign");
  assert(agentV2Failure?.runId, "agent v2 failing job run id");
  const agentV2Trial = (await store.listTrials(agentV2Failure.runId)).find((trial) => trial.taskId === "dispatch-assign");
  assert(agentV2Trial && !agentV2Trial.passed, "agent v2 dispatch failed");
  const platformBaselineAfterAgentChange = await store.getActiveBaseline(dispatchBaselineA.scopeKey);
  assert(platformBaselineAfterAgentChange?.runId === dispatchBaselineA.runId, "platform baseline unaffected by agent change");
  const agentBaselineActive = await store.getActiveBaseline(agentBaselineV1[0].scopeKey);
  assert(agentBaselineActive?.runId === agentBaselineV1[0].runId, "agent baseline still v1");
  const agentV2RunRecord = await store.getRun(agentV2Failure.runId);
  const agentV1BaselineRunRecord = await store.getRun(agentBaselineV1[0].runId);
  const agentControlled = core.compareControlManifests(agentV1BaselineRunRecord, agentV2RunRecord);
  assert(agentControlled?.controlled === true && agentControlled.label === "agent-change", "agent change is controlled");
  report.steps.agentChange = {
    planId: agentPlanRecord.id,
    profileId: "ref-dispatch",
    fromRevision: 1,
    toRevision: 2,
    declaredChanges: publishedV2.diff.changes.map((change) => change.path),
    baselineRunId: agentBaselineV1[0].runId,
    baselineScopeKey: agentBaselineV1[0].scopeKey,
    baselineBaselineId: approvedAgent.baseline.id,
    executionId: runAgentV2.id,
    verdict: runAgentV2.gateVerdict.verdict,
    controlled: agentControlled,
    failingRunId: agentV2Failure.runId,
    platformBaselineStill: platformBaselineAfterAgentChange.id,
    agentBaselineStill: agentBaselineActive.id,
  };

  // 7. Reject mixed build/profile change and an unrelated profile on the same suite.
  const runAgentMixedD = await core.runPlanExecution({
    store,
    plan: agentPlanRecord,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.D,
    runJob: jobRunner({ path: "/build-c", buildInfo: builds.D }),
    executionId: "rehearsal-exec-agent-mixed-d",
  });
  assert(runAgentMixedD.gateVerdict?.verdict === "inconclusive", "mixed change run has no compatible baseline");
  assert(runAgentMixedD.gateVerdict.reasons.some((reason) => reason.code === "baseline_missing"), "mixed build baseline missing");
  const mixedJob = runAgentMixedD.jobs.find((entry) => entry.job.caseId === "dispatch-assign");
  const mixedRun = await store.getRun(mixedJob.runId);
  const mixedControlled = core.compareControlManifests(agentV1BaselineRunRecord, mixedRun);
  assert(mixedControlled?.controlled === false, "mixed build/profile change rejected");
  assert(mixedControlled.blockers.some((blocker) => blocker.includes("platform build drift")), "mixed change blocker names platform build drift");

  const unrelatedPlan = (await core.saveRegressionPlan(store, {
    schemaVersion: "1.0",
    id: "rehearsal-unrelated-profile",
    name: "Rehearsal unrelated profile",
    comparisonMode: "agent-change",
    profiles: [{ profileId: "ref-memory", suites: ["ref-dispatch"] }],
    baselineSource: { mode: "none" },
    target: { targetId: "rehearsal-http", build: builds.C },
    concurrency: 1,
    repetitions: 1,
  }, { workspaceId, actor })).record;
  const runUnrelated = await core.runPlanExecution({
    store,
    plan: unrelatedPlan,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.C,
    runJob: jobRunner({ path: "/build-c", buildInfo: builds.C }),
    executionId: "rehearsal-exec-unrelated",
  });
  const unrelatedJob = runUnrelated.jobs.find((entry) => entry.job.caseId === "dispatch-assign");
  const unrelatedRun = await store.getRun(unrelatedJob.runId);
  const unrelatedControlled = core.compareControlManifests(agentV1BaselineRunRecord, unrelatedRun);
  assert(unrelatedControlled?.controlled === false, "unrelated profile rejected");
  assert(unrelatedControlled.blockers.some((blocker) => blocker.includes("unrelated profile")), "unrelated profile blocker present");
  report.steps.rejections = {
    mixedChange: { controlled: mixedControlled.controlled, blockers: mixedControlled.blockers, verdict: runAgentMixedD.gateVerdict.verdict },
    unrelatedProfile: { controlled: unrelatedControlled.controlled, blockers: unrelatedControlled.blockers },
  };

  // 8. Missing baseline: green behavior cannot silently pass a release plan.
  const missingPlanRecord = (await core.saveRegressionPlan(store, {
    schemaVersion: "1.0",
    id: "rehearsal-missing-baseline",
    name: "Rehearsal missing baseline",
    comparisonMode: "platform-release",
    profiles: [{ profileId: "ref-assistant", suites: ["ref-assistant"] }],
    baselineSource: { mode: "approved" },
    target: { targetId: "rehearsal-http", build: builds.C },
    concurrency: 1,
    repetitions: 1,
  }, { workspaceId, actor })).record;
  const missingPreview = await core.previewRegressionPlan(store, missingPlanRecord, { suites, workspaceId, build: builds.C });
  assert(missingPreview.warnings.some((warning) => warning.code === "baseline_missing"), "preview warns missing baseline");
  const missingRun = await core.runPlanExecution({
    store,
    plan: missingPlanRecord,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.C,
    runJob: jobRunner({ path: "/build-c", buildInfo: builds.C }),
    executionId: "rehearsal-exec-missing-baseline",
  });
  assert(missingRun.gateVerdict?.verdict === "inconclusive", "missing baseline is inconclusive");
  assert(missingRun.gateVerdict.reasons.some((reason) => reason.code === "baseline_missing"), "missing baseline reason present");
  report.steps.missingBaseline = {
    executionId: missingRun.id,
    verdict: missingRun.gateVerdict.verdict,
    reasons: missingRun.gateVerdict.reasons,
    previewWarnings: missingPreview.warnings,
  };

  // 9. Suite drift: stale saved suite hash warns; removed/changed cases cannot pass.
  const stalePlanRecord = (await core.saveRegressionPlan(store, {
    ...quick.plan,
    id: "rehearsal-suite-drift",
    profiles: [{ profileId: "ref-dispatch", suites: ["ref-dispatch"], suiteHashes: { "ref-dispatch": "stale-hash" } }],
  }, { workspaceId, actor })).record;
  const stalePreview = await core.previewRegressionPlan(store, stalePlanRecord, { suites, workspaceId, build: builds.C });
  assert(stalePreview.warnings.some((warning) => warning.code === "suite_stale"), "stale suite warning present");
  const changedSuite = clone(suites.get("ref-dispatch"));
  changedSuite.tasks = changedSuite.tasks.filter((task) => task.id !== "dispatch-confirm");
  const driftVerdict = core.evaluateGate({
    plan: quick.plan,
    baselineRun: baselineDispatchRun,
    baselineTrials: baselineDispatchTrials,
    candidateRun: baselineDispatchRun,
    candidateTrials: baselineDispatchTrials.filter((trial) => trial.taskId !== "dispatch-confirm"),
    baselineSuite: suites.get("ref-dispatch"),
    candidateSuite: changedSuite,
    profileId: "ref-dispatch",
    suiteId: "ref-dispatch",
    expectedExecutions: 3,
    now: new Date().toISOString(),
  });
  assert(driftVerdict.verdict === "inconclusive", "suite drift is inconclusive");
  assert(driftVerdict.reasons.some((reason) => reason.code === "suite_cases_removed"), "removed case reason present");
  report.steps.suiteDrift = {
    previewWarnings: stalePreview.warnings,
    verdict: driftVerdict.verdict,
    reasons: driftVerdict.reasons,
    suiteDiff: driftVerdict.suiteDiff,
  };

  // 10. Failed grader: grader error is unavailable evidence, not a pass.
  const goodDispatchTrial = baselineDispatchTrials.find((trial) => trial.taskId === "dispatch-assign");
  const graderErrorTrial = clone(goodDispatchTrial);
  graderErrorTrial.grades = graderErrorTrial.grades.map((grade, index) => index === 0 ? { ...grade, status: "error", message: "simulated grader failure" } : grade);
  graderErrorTrial.passed = false;
  const graderVerdict = core.evaluateGate({
    plan: quick.plan,
    baselineTrials: [goodDispatchTrial],
    candidateTrials: [graderErrorTrial],
    expectedCaseIds: ["dispatch-assign"],
    expectedExecutions: 1,
    profileId: "ref-dispatch",
    suiteId: "ref-dispatch",
    now: new Date().toISOString(),
  });
  assert(graderVerdict.verdict === "inconclusive", "grader failure is inconclusive");
  assert(graderVerdict.reasons.some((reason) => reason.code === "unavailable_grader_error"), "grader error reason present");
  report.steps.failedGrader = { verdict: graderVerdict.verdict, reasons: graderVerdict.reasons, unavailable: graderVerdict.unavailable };

  // 11. Target outage: connection failure is unavailable evidence, not a pass.
  const outageRun = await core.runPlanExecution({
    store,
    plan: quick,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.C,
    runJob: async (ctx) => {
      const config = {
        id: "rehearsal-outage",
        title: "Unreachable target",
        adapter: "http-json",
        baseUrl: "http://127.0.0.1:9",
        request: { method: "POST", path: "/" },
        timeoutMs: 500,
        options: {},
      };
      const result = await new core.EvalRunner().run({
        suite: ctx.suite,
        suitePath: suitesByPath.get(ctx.suite.id) ?? ctx.suite.id,
        target: config,
        targetAdapter: targetRegistry.create(config),
        environmentResolver,
        store,
        artifactStore: artifacts,
        k: 1,
        concurrency: 1,
        taskIds: [ctx.job.caseId],
        control: ctx.control,
        profileId: ctx.job.profileId,
        experimentId: `rehearsal-outage:${ctx.executionId}`,
        cliArgs: [],
      });
      return { runId: result.runId, bundleDir: result.bundleDir, summary: result.summary };
    },
    executionId: "rehearsal-exec-outage",
  });
  assert(outageRun.gateVerdict?.verdict === "inconclusive", `target outage inconclusive (got ${outageRun.gateVerdict?.verdict})`);
  assert(outageRun.gateVerdict.reasons.some((reason) => reason.code === "unavailable_target_outage"), "target outage reason present");
  report.steps.targetOutage = {
    executionId: outageRun.id,
    status: outageRun.status,
    verdict: outageRun.gateVerdict.verdict,
    reasons: outageRun.gateVerdict.reasons,
    unavailable: outageRun.gateVerdict.unavailable,
  };

  // 12. Cancellation and resume: completed jobs are not re-executed or double-counted.
  const cancelPlan = (await core.saveRegressionPlan(store, {
    ...quick.plan,
    id: "rehearsal-cancel-resume",
    name: "Rehearsal cancel and resume",
    concurrency: 1,
  }, { workspaceId, actor })).record;
  const controller = new AbortController();
  let cancelCalls = 0;
  const cancelRun = await core.runPlanExecution({
    store,
    plan: cancelPlan,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.C,
    signal: controller.signal,
    runJob: async (ctx) => {
      cancelCalls += 1;
      const result = await jobRunner({ path: "/build-c", buildInfo: builds.C })(ctx);
      if (cancelCalls === 1) controller.abort();
      return result;
    },
    executionId: "rehearsal-exec-cancel",
  });
  assert(cancelRun.status === "cancelled", `cancel execution status (got ${cancelRun.status})`);
  assert(cancelRun.gateVerdict?.verdict === "inconclusive", "cancelled execution gate inconclusive");
  const completedBeforeCancel = cancelRun.jobs.filter((entry) => entry.status === "completed");
  assert(completedBeforeCancel.length === 1, "one job completed before cancellation");
  const firstRunId = completedBeforeCancel[0].runId;
  let resumeCalls = 0;
  const resumed = await core.resumePlanExecution({
    store,
    executionId: cancelRun.id,
    actor,
    workspaceId,
    suites,
    targetBuild: builds.C,
    runJob: async (ctx) => {
      resumeCalls += 1;
      return jobRunner({ path: "/build-c", buildInfo: builds.C })(ctx);
    },
  });
  assert(resumed.status === "completed", `resumed status (got ${resumed.status})`);
  assert(resumed.gateVerdict?.verdict === "pass", `resumed gate pass (got ${resumed.gateVerdict?.verdict}): ${JSON.stringify(resumed.gateVerdict?.reasons)} jobs=${JSON.stringify(resumed.jobs.map((j) => ({ id: j.job.jobId, status: j.status, runId: j.runId })))}`);
  assert(resumed.jobs.every((entry) => entry.status === "completed"), "all jobs completed after resume");
  assert(resumed.jobs.find((entry) => entry.job.jobId === completedBeforeCancel[0].job.jobId)?.runId === firstRunId, "completed job not re-executed on resume");
  assert(resumeCalls === resumed.jobs.length - 1, `resume ran only unfinished jobs (ran ${resumeCalls})`);
  report.steps.cancelResume = {
    executionId: cancelRun.id,
    cancelledStatus: cancelRun.status,
    cancelledVerdict: cancelRun.gateVerdict.verdict,
    completedBeforeCancel: completedBeforeCancel.length,
    resumedStatus: resumed.status,
    resumedVerdict: resumed.gateVerdict.verdict,
    resumeJobsExecuted: resumeCalls,
    totalJobs: resumed.jobs.length,
    firstJobRunIdPreserved: firstRunId,
  };

  // 13. Flaky confirmation: inconclusive until confirmed, preserved separately.
  const flakyTrialFail = clone(goodDispatchTrial);
  flakyTrialFail.trial = 2;
  flakyTrialFail.trialId = `${flakyTrialFail.taskId}:2`;
  flakyTrialFail.passed = false;
  flakyTrialFail.score = 0;
  flakyTrialFail.grades = flakyTrialFail.grades.map((grade) => ({ ...grade, status: "failed", score: 0 }));
  flakyTrialFail.failureCategory = "wrong_answer";
  const flakyBaseInput = {
    plan: { ...quick.plan, gateRules: { ...quick.plan.gateRules, requireControlled: false } },
    baselineTrials: [goodDispatchTrial],
    candidateTrials: [goodDispatchTrial, flakyTrialFail],
    expectedCaseIds: ["dispatch-assign"],
    expectedExecutions: 2,
    profileId: "ref-dispatch",
    suiteId: "ref-dispatch",
  };
  const flakyUnconfirmed = core.evaluateGate({ ...flakyBaseInput, now: new Date().toISOString() });
  assert(flakyUnconfirmed.verdict === "inconclusive", "unconfirmed flaky case is inconclusive");
  assert(flakyUnconfirmed.reasons.some((reason) => reason.code === "flaky_confirmation_required"), "flaky confirmation reason present");
  const passConfirmation = core.confirmFlakyCase({
    taskId: "dispatch-assign",
    runId: "confirmation-pass-run",
    trials: [goodDispatchTrial, { ...goodDispatchTrial, trial: 2 }, { ...goodDispatchTrial, trial: 3 }],
    original: { taskId: "dispatch-assign", passed: false, candidatePassed: 1, candidateAttempts: 2 },
    note: "higher-repetition confirmation",
  });
  const flakyConfirmedPass = core.evaluateGate({ ...flakyBaseInput, confirmations: [passConfirmation], now: new Date().toISOString() });
  assert(flakyConfirmedPass.verdict === "pass", `confirmed flaky pass (got ${flakyConfirmedPass.verdict})`);
  assert(flakyConfirmedPass.confirmations[0]?.originalCandidatePassed === 1, "original flaky result preserved separately");
  const failConfirmation = core.confirmFlakyCase({
    taskId: "dispatch-assign",
    runId: "confirmation-fail-run",
    trials: [flakyTrialFail, { ...flakyTrialFail, trial: 2 }, { ...flakyTrialFail, trial: 3 }],
    note: "higher-repetition confirmation",
  });
  const flakyConfirmedFail = core.evaluateGate({ ...flakyBaseInput, confirmations: [failConfirmation], now: new Date().toISOString() });
  assert(flakyConfirmedFail.verdict === "fail", `confirmed flaky fail (got ${flakyConfirmedFail.verdict})`);
  report.steps.flakyConfirmation = {
    unconfirmed: { verdict: flakyUnconfirmed.verdict, reasons: flakyUnconfirmed.reasons, flaky: flakyUnconfirmed.flaky },
    confirmedPass: { verdict: flakyConfirmedPass.verdict, confirmations: flakyConfirmedPass.confirmations, flaky: flakyConfirmedPass.flaky },
    confirmedFail: { verdict: flakyConfirmedFail.verdict, confirmations: flakyConfirmedFail.confirmations, reasons: flakyConfirmedFail.reasons },
  };

  report.ok = true;
  report.summary = {
    profiles: (await store.listAgentProfiles()).length,
    plans: (await store.listRegressionPlans({ includeArchived: true })).length,
    executions: (await store.listPlanExecutions({ limit: 100 })).length,
    gateVerdicts: (await store.listGateVerdicts({ limit: 100 })).length,
    baselines: (await store.listBaselines({ limit: 100 })).length,
    requestsToTestDouble: requestCount,
    steps: Object.keys(report.steps),
  };

  if (reportPath) {
    await mkdir(resolve(reportPath, ".."), { recursive: true }).catch(() => undefined);
    await writeFile(resolve(reportPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("rehearsal passed");
    console.log(`  build A baseline: ${report.steps.baselineA.runs.map((entry) => `${entry.suiteId}=${entry.runId.slice(0, 8)}`).join(", ")}`);
    console.log(`  build A rerun: ${report.steps.runA.verdict.toUpperCase()}`);
    console.log(`  build B faulty: ${report.steps.runB.verdict.toUpperCase()} (dispatch-assign, ${report.steps.runB.committedDispatchReceipts.length} committed receipts, Memory green=${report.steps.runB.memoryGreen})`);
    console.log(`  build C fixed: ${report.steps.runC.verdict.toUpperCase()}, triage=${report.steps.runC.triage.finalStatus}, promoted=${report.steps.runC.promotedBaselineId.slice(0, 8)}, rolled back to A=${report.steps.runC.rolledBackBaselineRunId.slice(0, 8)}`);
    console.log(`  agent-change v2: ${report.steps.agentChange.verdict.toUpperCase()} (controlled=${report.steps.agentChange.controlled.label}), platform baseline unaffected`);
    console.log(`  rejections: mixed=${report.steps.rejections.mixedChange.verdict}, unrelated profile blocked`);
    console.log(`  missing baseline=${report.steps.missingBaseline.verdict}, suite drift=${report.steps.suiteDrift.verdict}, grader failure=${report.steps.failedGrader.verdict}, outage=${report.steps.targetOutage.verdict}`);
    console.log(`  cancel/resume: ${report.steps.cancelResume.cancelledVerdict} -> ${report.steps.cancelResume.resumedVerdict} (${report.steps.cancelResume.resumeJobsExecuted}/${report.steps.cancelResume.totalJobs} jobs resumed)`);
    console.log(`  flaky confirmation: ${report.steps.flakyConfirmation.unconfirmed.verdict} -> pass=${report.steps.flakyConfirmation.confirmedPass.verdict} / fail=${report.steps.flakyConfirmation.confirmedFail.verdict}`);
    if (reportPath) console.log(`  report: ${resolve(reportPath)}`);
  }
  if (keep) console.log(`  temp workspace kept: ${temp}`);
} finally {
  await new Promise((resolveClose) => server.close(resolveClose));
  store.close?.();
  if (!keep) await rm(temp, { recursive: true, force: true });
}
