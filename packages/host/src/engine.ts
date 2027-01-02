import type {
  FrozenPlan,
  GraderResult,
  GraderSpec,
  JsonValue,
  RunSummary,
  SuiteSpec,
  TargetCapabilities,
  TrialHost,
  TrialResult,
} from "@kasitek/evals-contracts";
import {
  evaluationEngine,
  gradeTrial as canonicalGradeTrial,
  sha256Json,
  suiteHash as canonicalSuiteHash,
} from "@kasitek/evals-core/engine";
import { redactValue } from "@kasitek/evals-core";
import {
  canonicalTargetForHostedTarget,
  capabilitiesForHostedTarget,
  defaultHostExecutionAdapter,
} from "./adapters.js";
import type {
  CompileHostedPlanInput,
  ExecuteHostedTrialInput,
  HostedCaseComparison,
  HostedComparisonInput,
  HostedGrader,
  HostedGraderSpecMapping,
  HostedRunComparison,
  HostedRunSnapshot,
  HostedSuite,
  HostedSuiteCase,
  HostedTarget,
  HostedTrialOutcome,
  HostedTrialRecord,
  HostRuntimeOptions,
} from "./types.js";
import { HOST_ENGINE_VERSION } from "./types.js";

export function hostedGraderToCanonical(
  grader: HostedGrader | undefined,
  expected: string,
  caseId?: string,
): HostedGraderSpecMapping {
  const type = grader?.type ?? "equals";
  const ignoreCase = grader?.ignoreCase ?? true;
  const value = grader?.value ?? expected;
  const label = caseId ? `${caseId}:${type}` : type;
  if (type === "equals") {
    return {
      label,
      spec: { type: "text", op: "exact", value, caseSensitive: !ignoreCase, trim: true, label },
    };
  }
  if (type === "contains") {
    return {
      label,
      spec: { type: "text", op: "contains", value, caseSensitive: !ignoreCase, label },
    };
  }
  return {
    label,
    spec: {
      type: "text",
      op: "regex",
      value,
      ...(ignoreCase ? { flags: "i" } : {}),
      label,
    },
  };
}


/**
 * Grade a single hosted output via the canonical grader. Used by direct
 * callers that only have an output string (tests and legacy helpers).
 */
export function gradeHostedOutput(
  grader: HostedGrader | undefined,
  actual: string,
  expected: string,
  caseId = "case",
): { passed: boolean; message: string; grades: Array<{ passed: boolean; message: string }> } {
  const mapping = hostedGraderToCanonical(grader, expected, caseId);
  const task = {
    id: caseId,
    title: caseId,
    turns: [{ content: "" }],
    graders: [mapping.spec],
  };
  const summary = canonicalGradeTrial({
    task,
    execution: {
      status: "completed",
      finalOutput: actual,
      transcript: [{ role: "assistant", content: actual }],
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: 0, turns: 1, toolCalls: 0, costUsd: 0 },
    },
    capabilities: {
      transcript: true,
      toolCalls: false,
      multiTurn: false,
      mcpEndpoint: false,
      approvals: false,
      cost: false,
    },
  });
  const first = summary.results[0];
  return {
    passed: summary.passed,
    message: first?.message ?? "",
    grades: [{ passed: summary.passed, message: first?.message ?? "" }],
  };
}


/**
 * Host-independent semantic fingerprint of a canonical trial result. Excludes
 * volatile run ids, timestamps and host-local target ids so CLI, direct,
 * managed and private runs on identical fixtures can be compared.
 */
export function canonicalTrialFingerprint(trial: TrialResult): string {
  const payload = {
    taskId: trial.taskId,
    taskTitle: trial.taskTitle,
    trial: trial.trial,
    status: trial.status,
    executionStatus: trial.execution.status,
    finalOutput: trial.execution.finalOutput,
    error: trial.execution.error ?? null,
    grades: trial.grades.map((grade) => ({
      type: grade.type,
      label: grade.label,
      status: grade.status,
      score: grade.score,
      weight: grade.weight,
      hardGate: grade.hardGate,
      required: grade.required ?? false,
      message: grade.message,
      evidence: grade.evidence,
    })),
    score: trial.score,
    passed: trial.passed,
    hardGateViolations: trial.hardGateViolations,
    failureCategory: trial.failureCategory ?? null,
  } as unknown as JsonValue;
  return sha256Json(payload);
}

export function hostedSuiteToCanonical(suite: HostedSuite): SuiteSpec {
  return {
    schemaVersion: "1.0",
    id: suite.id,
    title: suite.name,
    ...(suite.description ? { description: suite.description } : {}),
    suiteKind: "regression",
    tasks: suite.cases.map((entry) => ({
      id: entry.id,
      title: entry.title || entry.id,
      turns: [{ content: entry.input }],
      graders: [hostedGraderToCanonical(entry.grader, entry.expected, entry.id).spec],
    })),
  };
}

export function canonicalSuiteHashForHostedSuite(suite: HostedSuite): string {
  return canonicalSuiteHash(hostedSuiteToCanonical(suite));
}

export function compileHostedPlan(input: CompileHostedPlanInput) {
  const canonicalSuite = hostedSuiteToCanonical(input.suite);
  const capabilities: TargetCapabilities = input.capabilities ?? capabilitiesForHostedTarget(input.target);
  const target = canonicalTargetForHostedTarget(input.target);
  return evaluationEngine.compile(
    { suite: canonicalSuite, suiteHash: canonicalSuiteHash(canonicalSuite) },
    capabilities,
    {
      ...(input.planId ? { planId: input.planId } : {}),
      ...(input.k ? { k: input.k } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(input.budget ? { budget: input.budget } : {}),
      targetId: input.target.id,
      target,
    },
  );
}

export async function executeHostedTrial(
  runtime: HostRuntimeOptions,
  input: ExecuteHostedTrialInput,
): Promise<TrialResult> {
  const execution = input.execution ?? runtime.execution ?? defaultHostExecutionAdapter;
  const targetAdapter = execution.createTargetAdapter(input.target, {
    network: runtime.network,
    credentials: runtime.credentials,
  });
  const clock = input.now ?? (() => new Date().toISOString());
  const host: TrialHost = {
    runId: input.runId,
    target: canonicalTargetForHostedTarget(input.target),
    targetAdapter,
    environmentResolver: {
      async prepare() {
        return {
          id: `host-env-${input.runId}-${input.taskId}-${input.trial}`,
          provider: "host",
          env: {},
          async snapshot() {
            return { state: {}, sideEffects: [] };
          },
          async teardown() {},
        };
      },
    },
    evidenceSink: {
      async recordTrial(trial) {
        await runtime.storage.recordTrial(trial);
      },
    },
    clock: { now: clock },
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.redaction ? { redact: (value: unknown) => redactValue(value, input.redaction) } : {}),
    ...((input.rubricJudge ?? runtime.rubricJudge)
      ? { rubricJudge: input.rubricJudge ?? runtime.rubricJudge }
      : {}),
    ...((input.judgeOptions ?? runtime.judgeOptions)
      ? { judgeOptions: input.judgeOptions ?? runtime.judgeOptions }
      : {}),
  };
  return evaluationEngine.executeTrial(input.plan, { taskId: input.taskId, trial: input.trial }, host);
}

function hostedGradeResults(trial: TrialResult): Array<{ passed: boolean; message: string }> {
  return trial.grades.map((grade: GraderResult) => ({
    passed: grade.status === "passed",
    message: grade.message,
  }));
}

/**
 * Translate the canonical trial result into hosted persistence fields. Target
 * execution failures remain `error` trials with no partial actual output.
 */
export function hostedTrialOutcome(trial: TrialResult): HostedTrialOutcome {
  const executionFailed = trial.execution.status === "failed" || trial.execution.status === "cancelled";
  const status: HostedTrialOutcome["status"] = executionFailed
    ? "error"
    : trial.passed
      ? "passed"
      : "failed";
  const error = executionFailed
    ? trial.execution.error ?? trial.error ?? (trial.execution.status === "cancelled" ? "cancelled: trial cancelled" : "worker_error: Trial execution failed")
    : trial.error ?? null;
  return {
    status,
    actual: executionFailed ? null : trial.execution.finalOutput,
    grades: executionFailed ? [] : hostedGradeResults(trial),
    passed: !executionFailed && trial.passed,
    score: trial.score,
    latencyMs: Math.max(0, Math.round(trial.execution.metrics.latencyMs ?? 0)),
    costUsd: trial.execution.metrics.costUsd ?? 0,
    error,
    canonical: trial,
  };
}

function runSnapshotSuite(run: HostedRunSnapshot): HostedSuite {
  const cases: HostedSuiteCase[] = run.suiteSnapshot.cases.map((entry) => ({
    id: entry.id,
    title: entry.title,
    input: entry.input,
    expected: entry.expected,
    ...(entry.grader ? { grader: entry.grader } : {}),
  }));
  return {
    id: run.suiteSnapshot.id,
    name: run.suiteSnapshot.name,
    version: run.suiteSnapshot.version,
    cases,
  };
}

const FIXED_START = "1970-01-01T00:00:00.000Z";

function canonicalTrialResult(
  run: HostedRunSnapshot,
  trial: HostedTrialRecord,
  _index: number,
  grader: GraderSpec,
): TrialResult {
  const passed = trial.status === "passed";
  const executionFailed = trial.status === "error" || trial.status === "cancelled";
  const executionStatus: TrialResult["execution"]["status"] =
    trial.status === "cancelled" ? "cancelled" : executionFailed ? "failed" : "completed";
  const execution = {
    status: executionStatus,
    finalOutput: executionFailed ? "" : trial.actual ?? "",
    transcript: executionFailed
      ? []
      : [
          { role: "user" as const, content: trial.input },
          { role: "assistant" as const, content: trial.actual ?? "" },
        ],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs: 0, turns: 1, toolCalls: 0, costUsd: 0 },
    ...(executionFailed ? { error: trial.error ?? "trial did not complete" } : {}),
  };
  const grade: GraderResult = {
    graderIndex: 0,
    type: grader.type,
    label: trial.caseId,
    status: executionFailed ? "error" : passed ? "passed" : "failed",
    score: passed ? 1 : 0,
    weight: 1,
    hardGate: false,
    required: true,
    evidence: {},
    message: trial.error ?? (passed ? "passed" : "failed"),
  };
  return {
    runId: run.id,
    taskId: trial.caseId,
    taskTitle: trial.caseTitle || trial.caseId,
    trial: 1,
    trialId: `${trial.caseId}:1`,
    targetId: run.targetSnapshot.id,
    startedAt: FIXED_START,
    completedAt: FIXED_START,
    status: executionStatus,
    execution,
    grades: [grade],
    score: passed ? 1 : 0,
    passed,
    hardGateViolations: 0,
    ...(executionFailed ? { error: trial.error ?? "trial did not complete" } : {}),
  };
}

function canonicalRunSummary(
  run: HostedRunSnapshot,
  trials: HostedTrialRecord[],
): { summary: RunSummary | null; plan: FrozenPlan | null; blockers: string[] } {
  const suite = runSnapshotSuite(run);
  const compiled = compileHostedPlan({
    suite,
    target: run.targetSnapshot,
    now: FIXED_START,
  });
  if (!compiled.ok || !compiled.plan) {
    return { summary: null, plan: null, blockers: compiled.blockers.map((blocker) => `${blocker.code}: ${blocker.message}`) };
  }
  const plan = compiled.plan;
  const hostedByTask = new Map(trials.map((trial) => [trial.caseId, trial]));
  const canonicalTrials: TrialResult[] = plan.tasks.map((task, index) => {
    const hosted = hostedByTask.get(task.id);
    const grader = task.graders[0] ?? {
      type: "text" as const,
      op: "exact" as const,
      value: "",
    };
    if (!hosted) {
      return canonicalTrialResult(
        run,
        {
          caseId: task.id,
          caseTitle: task.title,
          input: task.turns[0]?.content ?? "",
          expected: "",
          status: "error",
          actual: null,
          error: "missing trial",
        },
        index,
        grader,
      );
    }
    return canonicalTrialResult(run, hosted, index, grader);
  });
  const status = run.status === "failed" ? "failed" : run.status === "cancelled" ? "cancelled" : "completed";
  const summary = evaluationEngine.summarize(plan, canonicalTrials, {
    runId: run.id,
    targetId: run.targetSnapshot.id,
    startedAt: FIXED_START,
    completedAt: FIXED_START,
    status,
  });
  return { summary, plan, blockers: [] };
}

function comparisonFingerprint(input: {
  baselineRunId: string | null;
  candidateRunId: string;
  baselinePlanDigest: string | null;
  candidatePlanDigest: string | null;
  compatible: boolean;
  controlled: boolean;
  cases: HostedCaseComparison[];
}): string {
  const payload = {
    engineVersion: HOST_ENGINE_VERSION,
    baselineRunId: input.baselineRunId,
    candidateRunId: input.candidateRunId,
    baselinePlanDigest: input.baselinePlanDigest,
    candidatePlanDigest: input.candidatePlanDigest,
    compatible: input.compatible,
    controlled: input.controlled,
    cases: input.cases.map((entry) => ({
      caseId: entry.caseId,
      baselineStatus: entry.baselineStatus,
      candidateStatus: entry.candidateStatus,
      classification: entry.classification,
    })),
  } as unknown as JsonValue;
  return sha256Json(payload);
}

export function compareHostedRuns(input: HostedComparisonInput): HostedRunComparison {
  const candidateRun = input.candidateRun;
  const baselineRun = input.baselineRun;
  const candidateEvaluation = canonicalRunSummary(candidateRun, input.candidateTrials);
  const baselineEvaluation = baselineRun ? canonicalRunSummary(baselineRun, input.baselineTrials) : null;
  const canonicalComparison = baselineEvaluation?.summary && candidateEvaluation.summary
    ? evaluationEngine.compare(baselineEvaluation.summary, candidateEvaluation.summary)
    : null;
  const canonicalBlockers = canonicalComparison?.controlled?.blockers ?? [];
  const candidatePassed = candidateRun.passedCases ?? input.candidateTrials.filter((trial) => trial.status === "passed").length;
  const candidateFailed = candidateRun.completedCases !== undefined
    ? candidateRun.completedCases - candidateRun.passedCases!
    : input.candidateTrials.filter((trial) => trial.status === "failed" || trial.status === "error").length;
  const suiteId = candidateRun.suiteId ?? candidateRun.suiteSnapshot.id;
  const reasons: string[] = [];
  if (!baselineRun) {
    reasons.push("No baseline has been promoted for this suite.");
    const cases: HostedCaseComparison[] = input.candidateTrials.map((trial) => ({
      caseId: trial.caseId,
      title: trial.caseTitle,
      input: trial.input,
      baselineStatus: "missing",
      candidateStatus: trial.status,
      classification: "incompatible",
      explanation: "No baseline run is available for comparison.",
      expected: trial.expected,
      baselineActual: null,
      candidateActual: trial.actual,
    }));
    const fingerprint = comparisonFingerprint({
      baselineRunId: null,
      candidateRunId: candidateRun.id,
      baselinePlanDigest: null,
      candidatePlanDigest: candidateEvaluation.plan?.digest ?? null,
      compatible: false,
      controlled: false,
      cases,
    });
    return {
      runId: candidateRun.id,
      baselineRunId: null,
      suiteId,
      compatible: false,
      reasons,
      summary: {
        total: input.candidateTrials.length,
        passed: candidatePassed,
        failed: candidateFailed,
        regressed: 0,
        improved: 0,
        unchangedPass: 0,
        unchangedFail: 0,
        added: 0,
        removed: 0,
      },
      cases,
      canonical: {
        engineVersion: HOST_ENGINE_VERSION,
        fingerprint,
        baselineSummary: baselineEvaluation?.summary ?? null,
        candidateSummary: candidateEvaluation.summary,
        controlled: false,
        blockers: canonicalBlockers,
      },
    };
  }
  if (candidateRun.status !== "completed") reasons.push(`Candidate run is ${candidateRun.status}, not completed.`);
  if (baselineRun.status !== "completed") reasons.push(`Baseline run is ${baselineRun.status}, not completed.`);
  if (candidateRun.suiteVersion !== baselineRun.suiteVersion) {
    reasons.push(`Suite versions differ (baseline v${baselineRun.suiteVersion}, candidate v${candidateRun.suiteVersion}).`);
  }
  reasons.push(...candidateEvaluation.blockers, ...(baselineEvaluation?.blockers ?? []));
  const incompatible = reasons.length > 0;
  const baselineByCase = new Map(input.baselineTrials.map((trial) => [trial.caseId, trial]));
  const candidateByCase = new Map(input.candidateTrials.map((trial) => [trial.caseId, trial]));
  const cases: HostedCaseComparison[] = [];
  let regressed = 0;
  let improved = 0;
  let unchangedPass = 0;
  let unchangedFail = 0;
  let added = 0;
  let removed = 0;
  for (const trial of input.candidateTrials) {
    const base = baselineByCase.get(trial.caseId);
    const candidatePassed = trial.status === "passed";
    if (!base) {
      added += 1;
      cases.push({
        caseId: trial.caseId,
        title: trial.caseTitle,
        input: trial.input,
        baselineStatus: "missing",
        candidateStatus: trial.status,
        classification: incompatible ? "incompatible" : "added",
        explanation: "This case was added after the baseline run.",
        expected: trial.expected,
        baselineActual: null,
        candidateActual: trial.actual,
      });
      continue;
    }
    const baselinePassed = base.status === "passed";
    let classification: HostedCaseComparison["classification"];
    let explanation: string;
    if (incompatible) {
      classification = "incompatible";
      explanation = reasons.join(" ");
    } else if (baselinePassed && !candidatePassed) {
      classification = "regressed";
      regressed += 1;
      explanation = trial.status === "error"
        ? `Regressed: ${trial.caseTitle} errored with "${trial.error ?? "unknown error"}" (baseline passed with ${JSON.stringify(base.actual)}).`
        : `Regressed: ${trial.caseTitle} expected ${JSON.stringify(trial.expected)} but received ${JSON.stringify(trial.actual)} (baseline received ${JSON.stringify(base.actual)}).`;
    } else if (!baselinePassed && candidatePassed) {
      classification = "improved";
      improved += 1;
      explanation = `Improved: previously failed with ${JSON.stringify(base.actual)}, now passes.`;
    } else if (candidatePassed) {
      classification = "unchanged_pass";
      unchangedPass += 1;
      explanation = "Continues to pass.";
    } else {
      classification = "unchanged_fail";
      unchangedFail += 1;
      explanation = `Still failing: expected ${JSON.stringify(trial.expected)} but received ${JSON.stringify(trial.actual)}.`;
    }
    cases.push({
      caseId: trial.caseId,
      title: trial.caseTitle,
      input: trial.input,
      baselineStatus: base.status,
      candidateStatus: trial.status,
      classification,
      explanation,
      expected: trial.expected,
      baselineActual: base.actual,
      candidateActual: trial.actual,
    });
  }
  for (const base of input.baselineTrials) {
    if (candidateByCase.has(base.caseId)) continue;
    removed += 1;
    cases.push({
      caseId: base.caseId,
      title: base.caseTitle,
      input: base.input,
      baselineStatus: base.status,
      candidateStatus: "missing",
      classification: incompatible ? "incompatible" : "removed",
      explanation: "This case existed in the baseline run but not in the candidate.",
      expected: base.expected,
      baselineActual: base.actual,
      candidateActual: null,
    });
  }
  const fingerprint = comparisonFingerprint({
    baselineRunId: baselineRun.id,
    candidateRunId: candidateRun.id,
    baselinePlanDigest: baselineEvaluation?.plan?.digest ?? null,
    candidatePlanDigest: candidateEvaluation.plan?.digest ?? null,
    compatible: !incompatible,
    controlled: canonicalComparison?.controlled?.controlled ?? false,
    cases,
  });
  return {
    runId: candidateRun.id,
    baselineRunId: baselineRun.id,
    suiteId,
    compatible: !incompatible,
    reasons,
    summary: {
      total: cases.length,
      passed: candidatePassed,
      failed: candidateFailed,
      regressed,
      improved,
      unchangedPass,
      unchangedFail,
      added,
      removed,
    },
    cases,
    canonical: {
      engineVersion: HOST_ENGINE_VERSION,
      fingerprint,
      baselineSummary: baselineEvaluation?.summary ?? null,
      candidateSummary: candidateEvaluation.summary,
      controlled: canonicalComparison?.controlled?.controlled ?? false,
      blockers: canonicalBlockers,
    },
  };
}
