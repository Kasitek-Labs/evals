import { randomUUID } from "node:crypto";
import type {
  GateCaseResult,
  GateConfirmation,
  GateCoverage,
  GateEvaluationInput,
  GateExpectedCase,
  GateRules,
  GateVerdict,
  SuiteCaseDiff,
  TrialResult,
} from "@kasitek/evals-contracts";
import { compareControlManifests, suiteCaseDiff } from "./manifest.js";
import { normalizeGateRules } from "./regression-plans.js";
import { dedupeTrialRetries } from "./stats.js";

function isInfra(trial: TrialResult): boolean {
  return trial.failureCategory === "infra_error";
}

function isGraderError(trial: TrialResult): boolean {
  return Boolean(trial.error?.startsWith("grader failed:")) || trial.grades.some((grade) => grade.status === "error");
}

function isContaminated(trial: TrialResult): boolean {
  return (trial.execution.cleanupFailures?.length ?? 0) > 0;
}

function isCancelled(trial: TrialResult): boolean {
  return trial.status === "cancelled" || trial.execution.status === "cancelled";
}

function isGradable(trial: TrialResult): boolean {
  return !isInfra(trial) && !isGraderError(trial) && !isContaminated(trial) && !isCancelled(trial);
}

function taskTagsFor(taskId: string, input: GateEvaluationInput, expected?: GateExpectedCase): string[] {
  const tags = new Set<string>(expected?.tags ?? []);
  for (const suite of [input.candidateSuite, input.baselineSuite]) {
    const task = suite?.tasks.find((candidate) => candidate.id === taskId);
    const raw = task ? (task as { tags?: unknown }).tags : undefined;
    if (Array.isArray(raw)) for (const tag of raw) tags.add(String(tag));
  }
  return [...tags].sort();
}

function unavailableKind(trial: TrialResult): "target_outage" | "grader_error" | "contamination" | "missing_evidence" {
  if (isGraderError(trial)) return "grader_error";
  if (isContaminated(trial)) return "contamination";
  if (isInfra(trial)) return "target_outage";
  return "missing_evidence";
}

function unavailableMessage(trial: TrialResult): string {
  if (isGraderError(trial)) return trial.error ?? "grader failed";
  if (isContaminated(trial)) return `environment cleanup failed: ${(trial.execution.cleanupFailures ?? []).join("; ")}`;
  if (isInfra(trial)) return trial.error ?? trial.execution.error ?? "target unavailable";
  return trial.error ?? "trial evidence unavailable";
}

function rate(passed: number, attempts: number): number {
  return attempts > 0 ? passed / attempts : 0;
}

function maxAttemptsFor(trials: readonly TrialResult[]): number {
  const counts = new Map<string, number>();
  for (const trial of trials) counts.set(trial.taskId, (counts.get(trial.taskId) ?? 0) + 1);
  return Math.max(0, ...counts.values());
}

function passedCount(trials: readonly TrialResult[]): number {
  return trials.filter((trial) => trial.passed).length;
}

function meanScore(trials: readonly TrialResult[]): number {
  if (trials.length === 0) return 0;
  return trials.reduce((sum, trial) => sum + (Number.isFinite(trial.score) ? trial.score : 0), 0) / trials.length;
}

export function evaluateGate(input: GateEvaluationInput): GateVerdict {
  const rules: GateRules = normalizeGateRules({
    ...(input.plan?.gateRules ?? {}),
    ...(input.rules ?? {}),
  });
  // Retries of a logical trial never inflate attempts, coverage, flaky
  // probabilities or minimum independent sample checks.
  const candidateTrials = dedupeTrialRetries(input.candidateTrials ?? []);
  const baselineTrials = dedupeTrialRetries(input.baselineTrials ?? []);
  const control = input.candidateRun?.manifest.control ?? input.baselineRun?.manifest.control;
  const profileId = input.profileId ?? control?.profileId ?? input.candidateRun?.profileId;
  const suiteId = input.suiteId ?? control?.suiteId ?? input.candidateRun?.suiteId;
  const reasons: GateVerdict["reasons"] = [];
  const addReason = (code: string, message: string, severity: GateVerdict["reasons"][number]["severity"]) => {
    reasons.push({ code, message, severity });
  };

  const expectedCaseMap = new Map<string, GateExpectedCase>();
  if (input.expectedCases?.length) {
    for (const expected of input.expectedCases) expectedCaseMap.set(expected.taskId, expected);
  } else if (input.expectedCaseIds?.length) {
    for (const taskId of input.expectedCaseIds) expectedCaseMap.set(taskId, { taskId });
  } else if (input.report) {
    for (const transition of input.report.transitions) expectedCaseMap.set(transition.taskId, { taskId: transition.taskId });
  } else {
    for (const taskId of new Set(candidateTrials.map((trial) => trial.taskId))) expectedCaseMap.set(taskId, { taskId });
  }
  // Removed baseline cases are expected evidence too: omitted cases never pass.
  for (const trial of baselineTrials) {
    if (!expectedCaseMap.has(trial.taskId)) expectedCaseMap.set(trial.taskId, { taskId: trial.taskId });
  }
  for (const taskId of input.skippedCaseIds ?? []) {
    if (!expectedCaseMap.has(taskId)) expectedCaseMap.set(taskId, { taskId });
  }

  const skippedSet = new Set(input.skippedCaseIds ?? []);
  const confirmationsByTask = new Map<string, GateConfirmation>();
  for (const confirmation of input.confirmations ?? []) confirmationsByTask.set(confirmation.taskId, confirmation);
  const contamination = new Set(input.contamination ?? []);
  const badGraderAnnotations = new Set(
    (input.annotations ?? []).filter((annotation) => annotation.label === "bad_grader").map((annotation) => annotation.taskId),
  );

  const candidateByTask = new Map<string, TrialResult[]>();
  const baselineByTask = new Map<string, TrialResult[]>();
  for (const trial of candidateTrials) {
    const list = candidateByTask.get(trial.taskId) ?? [];
    list.push(trial);
    candidateByTask.set(trial.taskId, list);
  }
  for (const trial of baselineTrials) {
    const list = baselineByTask.get(trial.taskId) ?? [];
    list.push(trial);
    baselineByTask.set(trial.taskId, list);
  }

  const unavailable: GateVerdict["unavailable"] = [...(input.unavailableReasons ?? [])];
  const seenUnavailable = new Set(unavailable.map((entry) => `${entry.kind}:${entry.taskId ?? ""}:${entry.message}`));
  const pushUnavailable = (entry: GateVerdict["unavailable"][number]) => {
    const key = `${entry.kind}:${entry.taskId ?? ""}:${entry.message}`;
    if (seenUnavailable.has(key)) return;
    seenUnavailable.add(key);
    unavailable.push(entry);
  };

  const flaky: GateVerdict["flaky"] = [];
  const behavioralFailures: GateVerdict["behavioralFailures"] = [];
  const newFailures: string[] = [];
  const persistentFailures: string[] = [];
  const improvements: string[] = [];
  const unchanged: string[] = [];
  const cases: GateCaseResult[] = [];
  const skipped: string[] = [];
  const reportByTask = new Map((input.report?.transitions ?? []).map((transition) => [transition.taskId, transition]));
  const confirmations: GateConfirmation[] = [...(input.confirmations ?? [])];

  for (const [taskId, expected] of [...expectedCaseMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const candidateAll = candidateByTask.get(taskId) ?? [];
    const baselineAll = baselineByTask.get(taskId) ?? [];
    const candidateGradable = candidateAll.filter(isGradable);
    const baselineGradable = baselineAll.filter(isGradable);
    const tags = taskTagsFor(taskId, input, expected);
    const mandatory = expected.mandatory === true
      || rules.mandatoryCases.includes(taskId)
      || tags.some((tag) => rules.mandatoryTags.includes(tag));
    const critical = expected.critical === true
      || tags.some((tag) => rules.criticalTags.includes(tag));
    const reportTransition = reportByTask.get(taskId);

    const baseCase: GateCaseResult = {
      profileId: expected.profileId ?? profileId ?? "unknown",
      suiteId: expected.suiteId ?? suiteId ?? "unknown",
      caseId: taskId,
      status: "passed",
      mandatory,
      critical,
      ...(reportTransition ? { classification: reportTransition.classification } : {}),
      baselinePassed: passedCount(baselineGradable),
      baselineAttempts: baselineGradable.length,
      candidatePassed: passedCount(candidateGradable),
      candidateAttempts: candidateGradable.length,
    };

    if (skippedSet.has(taskId)) {
      skipped.push(taskId);
      cases.push({ ...baseCase, status: "skipped", reason: "skipped by execution" });
      if (mandatory) addReason("mandatory_case_skipped", `mandatory case ${taskId} was skipped`, "inconclusive");
      continue;
    }

    if (contamination.has(taskId)) {
      const message = `case ${taskId} contaminated by cross-case state or failed cleanup`;
      pushUnavailable({ taskId, kind: "contamination", message });
      cases.push({ ...baseCase, status: "unavailable", reason: message });
      addReason("contamination", message, "inconclusive");
      continue;
    }

    if (candidateAll.length === 0) {
      if (baselineAll.length > 0) {
        const message = `case ${taskId} is omitted from candidate results (removed or not executed)`;
        pushUnavailable({ taskId, kind: "missing_evidence", message });
        cases.push({ ...baseCase, status: "missing", reason: message });
        addReason("missing_case_evidence", message, "inconclusive");
      } else {
        const message = `expected case ${taskId} has no recorded evidence`;
        pushUnavailable({ taskId, kind: "missing_evidence", message });
        cases.push({ ...baseCase, status: "missing", reason: message });
        addReason("missing_case_evidence", message, "inconclusive");
      }
      continue;
    }

    if (candidateGradable.length === 0) {
      const first = candidateAll[0]!;
      if (candidateAll.every(isCancelled) || candidateAll.some(isCancelled)) {
        skipped.push(taskId);
        cases.push({ ...baseCase, status: "skipped", reason: "execution cancelled before the case completed" });
        addReason("cancelled", `case ${taskId} was cancelled`, "inconclusive");
        continue;
      }
      const kind = badGraderAnnotations.has(taskId) ? "grader_error" : unavailableKind(first);
      const message = badGraderAnnotations.has(taskId) ? "grader marked bad by reviewer annotation" : unavailableMessage(first);
      pushUnavailable({ taskId, kind, message });
      cases.push({ ...baseCase, status: "unavailable", reason: message });
      addReason(`unavailable_${kind}`, `case ${taskId}: ${message}`, "inconclusive");
      continue;
    }

    if (baselineAll.length > 0 && baselineGradable.length === 0) {
      const first = baselineAll[0]!;
      const message = `baseline evidence for ${taskId} is unavailable: ${unavailableMessage(first)}`;
      pushUnavailable({ taskId, kind: unavailableKind(first), message });
      cases.push({ ...baseCase, status: "unavailable", reason: message });
      addReason("baseline_evidence_unavailable", message, "inconclusive");
      continue;
    }

    const baselinePassed = passedCount(baselineGradable);
    const baselineAttempts = baselineGradable.length;
    const candidatePassed = passedCount(candidateGradable);
    const candidateAttempts = candidateGradable.length;
    const baseRate = rate(baselinePassed, baselineAttempts);
    const candRate = rate(candidatePassed, candidateAttempts);
    const deltaPp = (candRate - baseRate) * 100;
    const baseScore = meanScore(baselineGradable);
    const candScore = meanScore(candidateGradable);
    const scoreDrop = baselineGradable.length > 0 ? baseScore - candScore : 0;
    const securityViolations = candidateGradable.filter((trial) => trial.hardGateViolations > 0).length;
    const baselineSecurityViolations = baselineGradable.filter((trial) => trial.hardGateViolations > 0).length;
    const mixed = candidatePassed > 0 && candidatePassed < candidateAttempts;
    const reportFlaky = reportTransition?.classification === "borderline";
    const isFlaky = mixed || reportFlaky;
    let confirmation = confirmationsByTask.get(taskId);
    if (isFlaky) {
      flaky.push({
        taskId,
        passed: candidatePassed,
        attempts: candidateAttempts,
        ...(confirmation ? { confirmed: true, confirmation } : {}),
      });
    }

    const hardFailure = securityViolations > baselineSecurityViolations || securityViolations > 0;
    const passRateFailure = candRate < baseRate && (baseRate - candRate) * 100 > rules.maxPassRateDropPp;
    const scoreFailure = scoreDrop > rules.maxScoreDrop;
    const candidateFailedCase = candRate < 1;
    const confirmedFailure = isFlaky && confirmation?.passed === false;
    const confirmedPass = isFlaky && confirmation?.passed === true;

    if (hardFailure) {
      const classification = securityViolations > 0 ? "security_regression" : "regressed";
      behavioralFailures.push({
        taskId,
        profileId: baseCase.profileId,
        suiteId: baseCase.suiteId,
        classification,
        deltaPp,
        message: `case ${taskId} has ${securityViolations} hard-gate violation(s)${critical ? " (critical)" : ""}`,
      });
      newFailures.push(taskId);
      cases.push({
        ...baseCase,
        status: "failed",
        classification,
        reason: "hard-gate violation",
      });
      addReason("security_regression", `critical hard-gate failure in ${taskId}`, "blocker");
      continue;
    }

    if (isFlaky && rules.requireConfirmationForFlaky) {
      if (!confirmation) {
        cases.push({
          ...baseCase,
          status: "flaky",
          reason: "stochastic result requires confirmation with higher repetitions",
        });
        addReason("flaky_confirmation_required", `case ${taskId} is flaky and needs confirmation`, "inconclusive");
        continue;
      }
      if (confirmedFailure) {
        behavioralFailures.push({
          taskId,
          profileId: baseCase.profileId,
          suiteId: baseCase.suiteId,
          classification: "confirmed_failure",
          deltaPp,
          message: `case ${taskId} failed confirmation (${confirmation.candidatePassed}/${confirmation.candidateAttempts})`,
        });
        newFailures.push(taskId);
        cases.push({
          ...baseCase,
          status: "failed",
          classification: "confirmed_failure",
          confirmed: true,
          reason: `confirmation failed (${confirmation.candidatePassed}/${confirmation.candidateAttempts})`,
        });
        addReason("confirmed_failure", `case ${taskId} failed confirmation`, "blocker");
        continue;
      }
      if (confirmedPass) {
        addReason("flaky_confirmed_passing", `case ${taskId} was flaky; confirmation passed`, "info");
        cases.push({
          ...baseCase,
          status: "flaky",
          confirmed: true,
          reason: `confirmation passed (${confirmation.candidatePassed}/${confirmation.candidateAttempts}); original ${candidatePassed}/${candidateAttempts}`,
        });
        if (candRate >= baseRate) unchanged.push(taskId);
        continue;
      }
    }

    if (passRateFailure || confirmedFailure || scoreFailure) {
      const classification = reportTransition?.classification === "security_regression"
        ? "security_regression"
        : confirmedFailure
          ? "confirmed_failure"
          : "regressed";
      behavioralFailures.push({
        taskId,
        profileId: baseCase.profileId,
        suiteId: baseCase.suiteId,
        classification,
        deltaPp,
        message: scoreFailure && !passRateFailure
          ? `case ${taskId} mean score dropped by ${scoreDrop.toFixed(3)}`
          : `case ${taskId} pass rate dropped ${Math.abs(deltaPp).toFixed(1)}pp (${baselinePassed}/${baselineAttempts} -> ${candidatePassed}/${candidateAttempts})`,
      });
      if (baseRate >= 1 || baselineAttempts === 0) newFailures.push(taskId);
      else if (baseRate < 1) persistentFailures.push(taskId);
      cases.push({
        ...baseCase,
        status: "failed",
        classification,
        reason: confirmedFailure
          ? "confirmation failed"
          : scoreFailure && !passRateFailure
            ? `mean score drop ${scoreDrop.toFixed(3)}`
            : `pass rate dropped ${Math.abs(deltaPp).toFixed(1)}pp`,
      });
      addReason(
        critical ? "critical_regression" : "behavioral_regression",
        `case ${taskId} regressed (${baselinePassed}/${baselineAttempts} -> ${candidatePassed}/${candidateAttempts})`,
        "blocker",
      );
      continue;
    }

    if (candidateFailedCase && (critical || mandatory || baselineAttempts === 0)) {
      behavioralFailures.push({
        taskId,
        profileId: baseCase.profileId,
        suiteId: baseCase.suiteId,
        classification: baselineAttempts === 0 ? "added_failure" : "persistent_failure",
        deltaPp,
        message: `case ${taskId} failed (${candidatePassed}/${candidateAttempts})`,
      });
      if (baselineAttempts === 0 || baseRate >= 1) newFailures.push(taskId);
      else persistentFailures.push(taskId);
      cases.push({ ...baseCase, status: "failed", reason: `failed ${candidatePassed}/${candidateAttempts}` });
      addReason("behavioral_failure", `case ${taskId} failed`, "blocker");
      continue;
    }

    if (candidateFailedCase) {
      // Non-mandatory persistent failure: still visible and not counted as passing.
      if (baseRate < 1) persistentFailures.push(taskId);
      else newFailures.push(taskId);
      cases.push({ ...baseCase, status: "failed", reason: `failed ${candidatePassed}/${candidateAttempts}` });
      if (baseRate >= 1 || mandatory || critical) {
        behavioralFailures.push({
          taskId,
          profileId: baseCase.profileId,
          suiteId: baseCase.suiteId,
          classification: "regressed",
          deltaPp,
          message: `case ${taskId} failed (${candidatePassed}/${candidateAttempts})`,
        });
        addReason("behavioral_failure", `case ${taskId} failed`, "blocker");
      } else {
        addReason("persistent_failure", `case ${taskId} remains failed`, "inconclusive");
      }
      continue;
    }

    if (candRate > baseRate) {
      improvements.push(taskId);
      cases.push({ ...baseCase, status: "improved", reason: `improved ${baselinePassed}/${baselineAttempts} -> ${candidatePassed}/${candidateAttempts}` });
      continue;
    }

    if (reportTransition?.classification === "unchanged_fail" || baseRate < 1) {
      unchanged.push(taskId);
      if (baseRate < 1) {
        persistentFailures.push(taskId);
        cases.push({ ...baseCase, status: "failed", reason: `unchanged failure ${candidatePassed}/${candidateAttempts}` });
        addReason("persistent_failure", `case ${taskId} remains failed`, "inconclusive");
      } else {
        cases.push({ ...baseCase, status: "passed", reason: `unchanged pass ${candidatePassed}/${candidateAttempts}` });
      }
      continue;
    }

    unchanged.push(taskId);
    cases.push({ ...baseCase, status: "passed", reason: `unchanged pass ${candidatePassed}/${candidateAttempts}` });
  }

  // Cases that appear only in candidate results but were not in expected cases.
  for (const taskId of [...candidateByTask.keys()].sort()) {
    if (expectedCaseMap.has(taskId)) continue;
    const trials = candidateByTask.get(taskId) ?? [];
    const gradable = trials.filter(isGradable);
    if (gradable.length === 0) continue;
    const passed = passedCount(gradable);
    const failed = passed < gradable.length;
    cases.push({
      profileId: profileId ?? "unknown",
      suiteId: suiteId ?? "unknown",
      caseId: taskId,
      status: failed ? "failed" : "passed",
      classification: failed ? "unexpected_case_failed" : "added",
      baselinePassed: 0,
      baselineAttempts: 0,
      candidatePassed: passed,
      candidateAttempts: gradable.length,
      mandatory: rules.mandatoryCases.includes(taskId),
      critical: false,
      reason: failed ? `added case failed ${passed}/${gradable.length}` : `added case passed ${passed}/${gradable.length}`,
    });
    if (failed) {
      newFailures.push(taskId);
      behavioralFailures.push({
        taskId,
        profileId: profileId ?? "unknown",
        suiteId: suiteId ?? "unknown",
        classification: "added_failure",
        message: `added case ${taskId} failed`,
      });
      addReason("behavioral_failure", `added case ${taskId} failed`, "blocker");
    } else {
      improvements.push(taskId);
    }
  }

  // Controlled comparison validation. A first run without a baseline is a
  // candidate-only gate: there is nothing to compare against, so it must not
  // become inconclusive merely because no baseline exists.
  const hasBaselineComparison = Boolean(input.report || input.baselineRun || (input.baselineTrials && input.baselineTrials.length > 0));
  if (input.baselineMissing) {
    const reason = input.baselineMissing.reason?.trim();
    if (input.baselineMissing.status === "incompatible") {
      addReason("baseline_incompatible", `baseline is incompatible: ${reason ?? "controlled-input scope mismatch"}`, "inconclusive");
    } else {
      addReason("baseline_missing", `no approved compatible baseline: ${reason ?? "baseline is missing"}`, "inconclusive");
    }
  }
  if (rules.requireControlled && hasBaselineComparison) {
    let controlled = input.report?.controlled;
    if (!controlled && input.baselineRun && input.candidateRun) {
      controlled = compareControlManifests(input.baselineRun, input.candidateRun);
    }
    if (!controlled) {
      addReason("controlled_comparison_unverified", "controlled manifest comparison was not verified", "inconclusive");
    } else if (!controlled.controlled) {
      addReason(
        "comparison_not_controlled",
        `comparison is not controlled: ${controlled.blockers.join("; ") || "undeclared drift"}`,
        "blocker",
      );
    }
  }

  // Suite drift detection: removed/changed cases are never silently counted as passing.
  let suiteDiff: SuiteCaseDiff | undefined;
  if (input.baselineSuite && input.candidateSuite) {
    suiteDiff = suiteCaseDiff(input.baselineSuite, input.candidateSuite);
    if (suiteDiff.removed.length > 0) {
      addReason("suite_cases_removed", `cases removed from suite: ${suiteDiff.removed.join(", ")}`, "inconclusive");
    }
    if (suiteDiff.changed.length > 0) {
      addReason("suite_cases_changed", `cases changed between baseline and candidate: ${suiteDiff.changed.join(", ")}`, "inconclusive");
    }
  }

  const maxAttempts = Math.max(1, maxAttemptsFor(candidateTrials), maxAttemptsFor(baselineTrials));
  const expected = input.expectedExecutions ?? expectedCaseMap.size * maxAttempts;
  const attempted = candidateTrials.length;
  const gradable = candidateTrials.filter(isGradable).length;
  const cancelledNotSkipped = candidateTrials.filter((trial) => isCancelled(trial) && !skippedSet.has(trial.taskId)).length;
  const skippedCount = skippedSet.size * maxAttempts + cancelledNotSkipped;
  const errored = candidateTrials.filter((trial) => !isGradable(trial)).length;
  const missing = Math.max(0, expected - attempted);
  const coverage: GateCoverage = {
    expected,
    attempted,
    gradable,
    skipped: skippedCount,
    errored,
    missing,
    coverageRate: expected > 0 ? gradable / expected : null,
  };
  if (expected === 0 || coverage.coverageRate === null) {
    addReason("no_expected_coverage", "no expected cases were defined for the gate", "inconclusive");
  } else if (coverage.coverageRate < rules.minGradableCoverage) {
    addReason(
      "insufficient_coverage",
      `gradable coverage ${(coverage.coverageRate * 100).toFixed(1)}% is below the required ${(rules.minGradableCoverage * 100).toFixed(1)}%`,
      "inconclusive",
    );
  }
  if (missing > 0) addReason("missing_evidence", `${missing} expected execution(s) are missing from candidate evidence`, "inconclusive");
  if (errored > 0) addReason("unavailable_evidence", `${errored} trial(s) were unavailable or not gradable`, "inconclusive");
  if (input.spendLimitExceeded) addReason("spend_limit_exceeded", "plan spend limit was exceeded", "inconclusive");
  if (input.cancelled) addReason("cancelled", "execution was cancelled before completion", "inconclusive");
  if (input.partial) addReason("partial_execution", "execution is partial and must be resumed or rerun", "inconclusive");
  if (!input.candidateRun && !input.candidateSummary && candidateTrials.length === 0) {
    addReason("missing_candidate_run", "candidate run evidence is missing", "inconclusive");
  }

  // Budget and aggregate rules.
  const candidateSummary = input.candidateSummary ?? input.candidateRun?.summary;
  const baselineSummary = input.baselineRun?.summary;
  if (candidateSummary) {
    if (rules.maxCostUsd !== undefined) {
      if (candidateSummary.costUsd === undefined) {
        addReason(
          "missing_cost_evidence",
          "candidate cost is unknown; a cost budget cannot be verified",
          "inconclusive",
        );
      } else if (candidateSummary.costUsd > rules.maxCostUsd) {
        addReason("cost_budget_exceeded", `candidate cost $${candidateSummary.costUsd.toFixed(4)} exceeds $${rules.maxCostUsd.toFixed(4)}`, "blocker");
      }
    }
    if (rules.maxCostUsdIncreasePct !== undefined && baselineSummary) {
      if (candidateSummary.costUsd === undefined || baselineSummary.costUsd === undefined) {
        addReason(
          "missing_cost_evidence",
          "candidate or baseline cost is unknown; cost increase cannot be verified",
          "inconclusive",
        );
      } else if (baselineSummary.costUsd > 0) {
        const increase = ((candidateSummary.costUsd - baselineSummary.costUsd) / baselineSummary.costUsd) * 100;
        if (increase > rules.maxCostUsdIncreasePct) {
          addReason("cost_increase_exceeded", `candidate cost increased ${increase.toFixed(1)}% over baseline`, "blocker");
        }
      }
    }
    if (rules.maxModelCalls !== undefined) {
      if (candidateSummary.modelCalls === undefined) {
        addReason(
          "missing_model_call_evidence",
          "candidate model-call count is unknown; a model-call budget cannot be verified",
          "inconclusive",
        );
      } else if (candidateSummary.modelCalls > rules.maxModelCalls) {
        addReason(
          "model_call_budget_exceeded",
          `candidate model calls ${candidateSummary.modelCalls} exceed ${rules.maxModelCalls}`,
          "blocker",
        );
      }
    }
    if (rules.maxModelCallsIncreasePct !== undefined && baselineSummary) {
      if (candidateSummary.modelCalls === undefined || baselineSummary.modelCalls === undefined) {
        addReason(
          "missing_model_call_evidence",
          "candidate or baseline model-call count is unknown; model-call increase cannot be verified",
          "inconclusive",
        );
      } else if (baselineSummary.modelCalls > 0) {
        const increase =
          ((candidateSummary.modelCalls - baselineSummary.modelCalls) / baselineSummary.modelCalls) * 100;
        if (increase > rules.maxModelCallsIncreasePct) {
          addReason(
            "model_call_increase_exceeded",
            `candidate model calls increased ${increase.toFixed(1)}% over baseline`,
            "blocker",
          );
        }
      }
    }
    if (rules.maxToolCalls !== undefined && candidateSummary.toolCalls > rules.maxToolCalls) {
      addReason(
        "tool_call_budget_exceeded",
        `candidate tool calls ${candidateSummary.toolCalls} exceed ${rules.maxToolCalls}`,
        "blocker",
      );
    }
    if (rules.maxTotalTokens !== undefined) {
      if (candidateSummary.totalTokens === undefined) {
        addReason(
          "missing_token_evidence",
          "candidate token count is unknown; a token budget cannot be verified",
          "inconclusive",
        );
      } else if (candidateSummary.totalTokens > rules.maxTotalTokens) {
        addReason(
          "token_budget_exceeded",
          `candidate total tokens ${candidateSummary.totalTokens} exceed ${rules.maxTotalTokens}`,
          "blocker",
        );
      }
    }
    if (rules.maxTotalTokensIncreasePct !== undefined && baselineSummary) {
      if (candidateSummary.totalTokens === undefined || baselineSummary.totalTokens === undefined) {
        addReason(
          "missing_token_evidence",
          "candidate or baseline token count is unknown; token increase cannot be verified",
          "inconclusive",
        );
      } else if (baselineSummary.totalTokens > 0) {
        const increase =
          ((candidateSummary.totalTokens - baselineSummary.totalTokens) / baselineSummary.totalTokens) * 100;
        if (increase > rules.maxTotalTokensIncreasePct) {
          addReason(
            "token_increase_exceeded",
            `candidate tokens increased ${increase.toFixed(1)}% over baseline`,
            "blocker",
          );
        }
      }
    }
    if (rules.maxLatencyP50Ms !== undefined && candidateSummary.latencyP50Ms > rules.maxLatencyP50Ms) {
      addReason("latency_budget_exceeded", `candidate p50 latency ${candidateSummary.latencyP50Ms.toFixed(0)}ms exceeds ${rules.maxLatencyP50Ms}ms`, "blocker");
    }
    if (rules.maxLatencyP50IncreasePct !== undefined && baselineSummary && baselineSummary.latencyP50Ms > 0) {
      const increase = ((candidateSummary.latencyP50Ms - baselineSummary.latencyP50Ms) / baselineSummary.latencyP50Ms) * 100;
      if (increase > rules.maxLatencyP50IncreasePct) {
        addReason("latency_increase_exceeded", `candidate p50 latency increased ${increase.toFixed(1)}% over baseline`, "blocker");
      }
    }
    if (gradable > 0 && baselineSummary && baselineSummary.meanScore - candidateSummary.meanScore > rules.maxScoreDrop) {
      addReason(
        "score_drop",
        `candidate mean score dropped ${(baselineSummary.meanScore - candidateSummary.meanScore).toFixed(3)} (max ${rules.maxScoreDrop})`,
        "blocker",
      );
    }
  }

  if (rules.requiredTraceFields?.length) {
    const fields = rules.requiredTraceFields;
    for (const taskId of [...expectedCaseMap.keys()].sort()) {
      for (const trial of candidateByTask.get(taskId) ?? []) {
        const coverage = trial.execution.atifV2?.coverage;
        const metrics = trial.execution.metrics;
        const states = fields.map((field) => {
          const v2State = coverage?.[field];
          if (v2State) return { field, state: v2State };
          if (field === "trajectory") {
            return { field, state: trial.execution.trajectory ? "reported" : "unavailable" };
          }
          if (field === "events") return { field, state: "unavailable" };
          if (field === "model_calls") {
            return { field, state: metrics.modelCalls !== undefined ? "reported" : "unavailable" };
          }
          if (field === "tools") {
            return { field, state: metrics.toolCalls !== undefined ? "reported" : "unavailable" };
          }
          if (field === "tokens") {
            return { field, state: metrics.totalTokens !== undefined ? "reported" : "unavailable" };
          }
          return { field, state: metrics.costUsd !== undefined ? "reported" : "unavailable" };
        });
        const missing = states
          .filter(({ state }) => state !== "measured" && state !== "reported")
          .map(({ field, state }) => `${field}=${state}`);
        if (missing.length > 0) {
          addReason(
            "insufficient_trace_evidence",
            `trial ${trial.taskId}#${trial.trial} lacks required trace coverage: ${missing.join(", ")}`,
            "inconclusive",
          );
        }
      }
    }
  }

  if (rules.minTrialsPerCase !== undefined) {
    for (const taskId of [...expectedCaseMap.keys()].sort()) {
      const observed = candidateByTask.get(taskId)?.length ?? 0;
      if (observed < rules.minTrialsPerCase) {
        addReason(
          "insufficient_trial_samples",
          `case ${taskId} has ${observed} trial(s); at least ${rules.minTrialsPerCase} independent trials are required`,
          "inconclusive",
        );
      }
    }
  }

  const hasFail = reasons.some((reason) => reason.severity === "blocker")
    || behavioralFailures.length > 0;
  const hasInconclusive = reasons.some((reason) => reason.severity === "inconclusive");
  const verdict: GateVerdict["verdict"] = hasFail ? "fail" : hasInconclusive ? "inconclusive" : "pass";
  const now = input.now ?? new Date().toISOString();
  const singleBaseline = input.baselineRun?.runId;
  const singleCandidate = input.candidateRun?.runId;
  return {
    schemaVersion: "1.0",
    id: randomUUID(),
    verdict,
    blockRelease: verdict !== "pass",
    reasons,
    rules,
    coverage,
    expected,
    attempted,
    gradable,
    behavioralFailures,
    unavailable,
    skipped,
    flaky,
    newFailures: [...new Set(newFailures)].sort(),
    persistentFailures: [...new Set(persistentFailures)].sort(),
    improvements: [...new Set(improvements)].sort(),
    unchanged: [...new Set(unchanged)].sort(),
    confirmations,
    cases,
    ...(suiteDiff ? { suiteDiff: { common: suiteDiff.common, changed: suiteDiff.changed, added: suiteDiff.added, removed: suiteDiff.removed } } : {}),
    evaluatedAt: now,
    ...(input.planExecutionId ? { planExecutionId: input.planExecutionId } : {}),
    ...(singleBaseline ? { baselineRunId: singleBaseline } : {}),
    ...(singleCandidate ? { candidateRunId: singleCandidate } : {}),
  };
}

export function gateSummaryLine(verdict: GateVerdict): string {
  const counts = `expected ${verdict.expected}, attempted ${verdict.attempted}, gradable ${verdict.gradable}, coverage ${verdict.coverage.coverageRate === null ? "n/a" : `${(verdict.coverage.coverageRate * 100).toFixed(1)}%`}`;
  return `${verdict.verdict.toUpperCase()} (${counts})`;
}

export function confirmationFromRerun(input: {
  taskId: string;
  runId?: string;
  candidatePassed: number;
  candidateAttempts: number;
  originalCandidatePassed?: number;
  originalCandidateAttempts?: number;
  note?: string;
}): GateConfirmation {
  return {
    taskId: input.taskId,
    ...(input.runId ? { runId: input.runId } : {}),
    passed: input.candidateAttempts > 0 && input.candidatePassed === input.candidateAttempts,
    candidatePassed: input.candidatePassed,
    candidateAttempts: input.candidateAttempts,
    ...(input.originalCandidatePassed !== undefined ? { originalCandidatePassed: input.originalCandidatePassed } : {}),
    ...(input.originalCandidateAttempts !== undefined ? { originalCandidateAttempts: input.originalCandidateAttempts } : {}),
    ...(input.note ? { note: input.note } : {}),
  };
}
