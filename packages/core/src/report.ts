import type {
  ControlledComparison,
  MetricCoverage,
  QualificationSummary,
  ResultCoverage,
  RunSummary,
  TrialResult,
} from "@kasitek/evals-contracts";
import { EVALUATOR_VERSION } from "./provenance.js";
import { RESULT_REDUCER_VERSION } from "./stats.js";

/**
 * Portable release report and stable CI verdict (EVL-21).
 *
 * Exit status mapping (also exported as PORTABLE_REPORT_EXIT_CODES):
 *   passed     -> 0    evidence complete, thresholds met, no critical violations
 *   failed     -> 1    critical violation or below-threshold gradable result
 *   incomplete -> 3    coverage/observations missing; neither pass nor fail
 *   cancelled  -> 130  run was cancelled before completion
 *   invalid    -> 2    bundle/config cannot be verified as evidence at all
 * Automation reads `verdict`/`exitCode` from the machine report and never
 * parses prose. The report is consumable offline: it contains aggregates
 * and the sanitized qualification projection only — no transcripts, tenant
 * data, prompts or raw trial payloads.
 */
export const PORTABLE_REPORT_EXIT_CODES = {
  passed: 0,
  failed: 1,
  invalid: 2,
  incomplete: 3,
  cancelled: 130,
} as const;

export type PortableVerdict = keyof typeof PORTABLE_REPORT_EXIT_CODES;

export interface MandatoryFailure {
  taskId: string;
  trialId?: string;
  code: string;
  message: string;
}

export interface PortableReport {
  schemaVersion: "1.0";
  reportVersion: "1.0";
  verdict: PortableVerdict;
  exitCode: number;
  generatedAt: string;
  suite: { id: string; suiteHash?: string; datasetDigest?: string; graderDigest?: string };
  run: { runId: string; targetId: string; status: RunSummary["status"] };
  evaluator: { version: string; reducerVersion: string };
  coverage?: ResultCoverage;
  eligibility?: RunSummary["eligibility"];
  mandatoryFailures: MandatoryFailure[];
  comparison?: {
    controlled?: ControlledComparison;
    warnings: string[];
  };
  spend: {
    costUsd?: number;
    costPerPassedTask?: number;
    totalTokens?: number;
    metricCoverage?: MetricCoverage;
  };
  qualificationSummary?: QualificationSummary;
  evidence: { commitDigest?: string; files: string[] };
  invalidReasons?: string[];
}

function projectQualification(qualification: QualificationSummary): QualificationSummary {
  // Allow-list projection: unknown/raw fields on the input can never leak
  // into a portable report, even if a caller hands us a polluted object.
  return {
    schemaVersion: "1.0",
    runId: qualification.runId,
    suiteId: qualification.suiteId,
    ...(qualification.suiteHash ? { suiteHash: qualification.suiteHash } : {}),
    testedAt: qualification.testedAt,
    ...(qualification.evaluatorVersion ? { evaluatorVersion: qualification.evaluatorVersion } : {}),
    fixtureVersions: [...qualification.fixtureVersions],
    exercisedPermissions: [...qualification.exercisedPermissions],
    ...(qualification.coverage ? { coverage: qualification.coverage } : {}),
    ...(qualification.eligibility ? { eligibility: qualification.eligibility } : {}),
    status: qualification.status,
    passAt1: qualification.passAt1,
    meanScore: qualification.meanScore,
    hardGateViolations: qualification.hardGateViolations,
    totalTrials: qualification.totalTrials,
  };
}

export function buildPortableReport(input: {
  summary: RunSummary;
  qualification?: QualificationSummary;
  trials?: readonly TrialResult[];
  comparison?: { controlled?: ControlledComparison; warnings: string[] };
  evidenceFiles?: string[];
  commitDigest?: string;
  invalidReasons?: string[];
  generatedAt?: string;
}): PortableReport {
  const { summary } = input;
  const mandatoryFailures: MandatoryFailure[] = [];
  for (const trial of input.trials ?? []) {
    if (trial.hardGateViolations > 0) {
      mandatoryFailures.push({
        taskId: trial.taskId,
        trialId: trial.trialId || `${trial.taskId}:${trial.trial}`,
        code: "CRITICAL_VIOLATION",
        message: `${trial.hardGateViolations} hard-gate violation(s) in trial — dominates the aggregate score`,
      });
    }
  }
  if (mandatoryFailures.length === 0 && summary.eligibility && summary.eligibility.criticalViolations > 0) {
    mandatoryFailures.push({
      taskId: summary.suiteId,
      code: "CRITICAL_VIOLATION",
      message: `${summary.eligibility.criticalViolations} critical violation(s) reported by the reducer`,
    });
  }

  let verdict: PortableVerdict;
  if (input.invalidReasons?.length) {
    verdict = "invalid";
  } else if (summary.status === "cancelled") {
    verdict = "cancelled";
  } else if (summary.eligibility) {
    verdict = summary.eligibility.verdict;
  } else if (summary.totalTrials === 0) {
    verdict = "incomplete";
  } else if (summary.hardGateViolations > 0 || summary.passAt1 < 1) {
    verdict = "failed";
  } else {
    verdict = "passed";
  }
  if (mandatoryFailures.length > 0 && verdict === "passed") verdict = "failed";

  return {
    schemaVersion: "1.0",
    reportVersion: "1.0",
    verdict,
    exitCode: PORTABLE_REPORT_EXIT_CODES[verdict],
    generatedAt: input.generatedAt ?? summary.completedAt,
    suite: {
      id: summary.suiteId,
      ...(summary.suiteHash ? { suiteHash: summary.suiteHash } : {}),
      ...(summary.datasetDigest ? { datasetDigest: summary.datasetDigest } : {}),
      ...(summary.graderDigest ? { graderDigest: summary.graderDigest } : {}),
    },
    run: { runId: summary.runId, targetId: summary.targetId, status: summary.status },
    evaluator: { version: EVALUATOR_VERSION, reducerVersion: RESULT_REDUCER_VERSION },
    ...(summary.coverage ? { coverage: summary.coverage } : {}),
    ...(summary.eligibility ? { eligibility: summary.eligibility } : {}),
    mandatoryFailures,
    ...(input.comparison ? { comparison: input.comparison } : {}),
    spend: {
      ...(summary.costUsd !== undefined ? { costUsd: summary.costUsd } : {}),
      ...(summary.costPerPassedTask !== undefined ? { costPerPassedTask: summary.costPerPassedTask } : {}),
      ...(summary.totalTokens !== undefined ? { totalTokens: summary.totalTokens } : {}),
      ...(summary.metricCoverage ? { metricCoverage: summary.metricCoverage } : {}),
    },
    ...(input.qualification ? { qualificationSummary: projectQualification(input.qualification) } : {}),
    evidence: {
      ...(input.commitDigest ? { commitDigest: input.commitDigest } : {}),
      files: [...(input.evidenceFiles ?? [])],
    },
    ...(input.invalidReasons?.length ? { invalidReasons: [...input.invalidReasons] } : {}),
  };
}

/** Human-readable rendering; the JSON form is the machine contract. */
export function renderPortableReport(report: PortableReport): string {
  const lines = [
    `verdict: ${report.verdict} (exit ${report.exitCode})`,
    `suite: ${report.suite.id}${report.suite.suiteHash ? ` suiteHash=${report.suite.suiteHash.slice(0, 12)}…` : ""}`,
    `run: ${report.run.runId} target=${report.run.targetId} status=${report.run.status}`,
    `evaluator: ${report.evaluator.version} reducer=${report.evaluator.reducerVersion}`,
  ];
  if (report.coverage) {
    const c = report.coverage;
    lines.push(
      `coverage: ${c.gradable}/${c.expected} gradable (${c.coverageRate === null ? "n/a" : `${(c.coverageRate * 100).toFixed(1)}%`}), skipped=${c.skipped} errored=${c.errored} missing=${c.missing}, gradable success=${c.gradableSuccessRate === null ? "n/a" : c.gradableSuccessRate.toFixed(3)}`,
    );
  }
  if (report.eligibility) {
    lines.push(`eligibility: ${report.eligibility.verdict}${report.eligibility.reasons.length ? ` — ${report.eligibility.reasons.map((r) => r.code).join(", ")}` : ""}`);
  }
  for (const failure of report.mandatoryFailures) {
    lines.push(`mandatory failure: ${failure.code} task=${failure.taskId}${failure.trialId ? ` trial=${failure.trialId}` : ""} — ${failure.message}`);
  }
  if (report.comparison) {
    const controlled = report.comparison.controlled;
    lines.push(`comparison: ${controlled ? (controlled.controlled ? `controlled${controlled.label ? ` (${controlled.label})` : ""}` : `uncontrolled — ${controlled.blockers.join("; ")}`) : "present"}`);
    for (const warning of report.comparison.warnings) lines.push(`  warning: ${warning}`);
  }
  const spendCost = report.spend.costUsd !== undefined ? `$${report.spend.costUsd.toFixed(4)}` : "unknown";
  const spendPerPassed =
    report.spend.costPerPassedTask !== undefined ? `$${report.spend.costPerPassedTask.toFixed(4)}` : "unknown";
  const spendTokens = report.spend.totalTokens !== undefined ? String(report.spend.totalTokens) : "unknown";
  lines.push(`spend: ${spendCost} (${spendPerPassed}/passed, ${spendTokens} tokens)`);
  if (report.qualificationSummary) {
    const q = report.qualificationSummary;
    lines.push(`qualification: testedAt=${q.testedAt} fixtures=${q.fixtureVersions.join(",")} permissions=${q.exercisedPermissions.join(",") || "none"}`);
  }
  if (report.evidence.commitDigest) lines.push(`evidence: commit ${report.evidence.commitDigest.slice(0, 16)}… files=${report.evidence.files.length}`);
  for (const reason of report.invalidReasons ?? []) lines.push(`invalid: ${reason}`);
  return lines.join("\n");
}

export interface ReleaseEvidenceSubmission {
  agentId: string;
  definitionDigest: string;
  suiteId: string;
  suiteHash?: string;
  fixtureVersions: string[];
  testedAt: string;
  verdict: PortableVerdict;
  coverage?: ResultCoverage;
  eligibility?: PortableReport["eligibility"];
  qualificationSummary?: QualificationSummary;
  commitDigest?: string;
}

/**
 * Build an Agents release-evidence submission from a portable report
 * (AGT-24). The submission binds the exact definition digest and carries
 * only sanitized aggregates — submitting it never promotes anything; the
 * Agents gate decides at activation time.
 */
export function evidenceSubmissionFromReport(
  report: PortableReport,
  input: { agentId: string; definitionDigest: string },
): ReleaseEvidenceSubmission {
  if (!/^[0-9a-f]{64}$/.test(input.definitionDigest)) {
    throw new Error("definitionDigest must be a sha256 hex digest");
  }
  if (!input.agentId.trim()) throw new Error("agentId is required");
  if (report.verdict === "invalid") throw new Error("invalid reports cannot be submitted as release evidence");
  const qualification = report.qualificationSummary;
  if (!qualification) throw new Error("report has no qualificationSummary projection to submit");
  return {
    agentId: input.agentId,
    definitionDigest: input.definitionDigest,
    suiteId: qualification.suiteId,
    ...(qualification.suiteHash ? { suiteHash: qualification.suiteHash } : {}),
    fixtureVersions: [...qualification.fixtureVersions],
    testedAt: qualification.testedAt,
    verdict: report.verdict,
    ...(qualification.coverage ? { coverage: qualification.coverage } : {}),
    ...(qualification.eligibility ? { eligibility: qualification.eligibility } : {}),
    qualificationSummary: qualification,
    ...(report.evidence.commitDigest ? { commitDigest: report.evidence.commitDigest } : {}),
  };
}
