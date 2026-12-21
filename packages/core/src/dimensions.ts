import type { EvalDimension, GraderResult, GraderSpec } from "@kasitek/evals-contracts";

/** Default dimension for a grader when the suite does not declare one. */
export function resolveGraderDimension(grader: GraderSpec): EvalDimension {
  if (grader.dimension) return grader.dimension;
  if (grader.type === "approval_behavior") return "security";
  if (grader.hardGate) return "security";
  if (grader.type === "tool_calls") {
    return grader.op === "arg_match" ? "tool_arguments" : "tool_selection";
  }
  if (grader.type === "transcript_limits") {
    if (grader.maxLatencyMs !== undefined) return "latency";
    if (grader.maxCostUsd !== undefined || grader.maxTotalTokens !== undefined || grader.maxToolCalls !== undefined || grader.maxModelCalls !== undefined) return "cost";
    return "reasoning";
  }
  if (grader.type === "effect_receipts") return "security";
  if (grader.type === "llm_rubric") return "reasoning";
  return "completion";
}

export function trialDimensions(grades: readonly GraderResult[]): Partial<Record<EvalDimension, number>> {
  const totals = new Map<EvalDimension, { score: number; weight: number }>();
  for (const grade of grades) {
    if (grade.status === "skipped") continue;
    const dimension = grade.dimension
      ?? (grade.hardGate ? "security" : grade.type === "tool_calls" ? "tool_selection" : "completion");
    const weight = Number.isFinite(grade.weight) && grade.weight > 0 ? grade.weight : 1;
    const current = totals.get(dimension) ?? { score: 0, weight: 0 };
    current.score += grade.score * weight;
    current.weight += weight;
    totals.set(dimension, current);
  }
  const result: Partial<Record<EvalDimension, number>> = {};
  for (const [dimension, total] of totals) {
    if (total.weight > 0) result[dimension] = total.score / total.weight;
  }
  return result;
}

export function averageDimensions(
  values: ReadonlyArray<Partial<Record<EvalDimension, number>> | undefined>,
): Partial<Record<EvalDimension, number>> {
  const totals = new Map<EvalDimension, { sum: number; count: number }>();
  for (const value of values) {
    if (!value) continue;
    for (const [dimension, score] of Object.entries(value) as Array<[EvalDimension, number]>) {
      const current = totals.get(dimension) ?? { sum: 0, count: 0 };
      current.sum += score;
      current.count += 1;
      totals.set(dimension, current);
    }
  }
  const result: Partial<Record<EvalDimension, number>> = {};
  for (const [dimension, total] of totals) {
    if (total.count > 0) result[dimension] = total.sum / total.count;
  }
  return result;
}
