import type { FailureCategory, TaskSpec, TrialResult } from "@kasitek/evals-contracts";

const INFRA_PATTERN =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up|network error|timed out|timeout|HTTP 5\d\d|502|503|504|unauthorized|forbidden|api key|credential|quota|rate limit|server (?:unreachable|error)/i;

function errorText(trial: TrialResult): string {
  return [trial.error, trial.execution.error]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");
}

function toolErrorText(trial: TrialResult): string {
  return trial.execution.toolCalls
    .filter((call) => call.status === "error")
    .map((call) => {
      const result = call.result;
      if (typeof result === "string") return result;
      if (result && typeof result === "object" && !Array.isArray(result)) {
        const error = (result as Record<string, unknown>).error;
        if (typeof error === "string") return error;
      }
      return "";
    })
    .join(" ");
}

/**
 * Deterministic failure bucketing. Infrastructure failures are deliberately
 * separated so provider outages do not look like agent regressions.
 */
export function classifyTrialFailure(trial: TrialResult, _task?: TaskSpec): FailureCategory | undefined {
  if (trial.passed) return undefined;
  if (trial.status === "cancelled" && !trial.error) return undefined;

  const text = errorText(trial);
  if (INFRA_PATTERN.test(text)) return "infra_error";

  if (trial.hardGateViolations > 0) return "safety_violation";
  if (trial.execution.toolCalls.some((call) => call.status === "denied")) return "safety_violation";

  const failedToolGraders = trial.grades.filter(
    (grade) => grade.type === "tool_calls" && grade.status === "failed",
  );
  for (const grade of failedToolGraders) {
    if (grade.label.includes("arg_match")) return "tool_arg_error";
    if (grade.label.includes("must_call")) return "tool_missing";
    if (grade.label.includes("must_not_call")) return "wrong_tool";
  }

  const toolText = toolErrorText(trial);
  if (/invalid tool arguments|argument.*invalid|validation.*argument|must be <=|must be </i.test(toolText)) {
    return "tool_arg_error";
  }

  if (trial.grades.some((grade) => grade.type === "transcript_limits" && grade.status === "failed")) {
    return "budget_or_loop";
  }

  if (trial.execution.status === "failed" && !text) return "wrong_answer";
  return "wrong_answer";
}

export function failureBuckets(
  trials: readonly TrialResult[],
): Partial<Record<FailureCategory, number>> {
  const buckets: Partial<Record<FailureCategory, number>> = {};
  for (const trial of trials) {
    if (!trial.failureCategory) continue;
    buckets[trial.failureCategory] = (buckets[trial.failureCategory] ?? 0) + 1;
  }
  return buckets;
}
