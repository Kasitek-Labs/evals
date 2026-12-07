export interface GradedAttemptLike {
  status: string;
  grades: Array<{ passed: boolean }>;
}

/** Skipped trials are excluded from pass-rate denominators. */
export function attemptIsGraded(attempt: GradedAttemptLike): boolean {
  return attempt.status !== "skipped" && attempt.grades.length > 0;
}

/** Only a completed trial with at least one grade and every grade passing counts as a pass. */
export function attemptPassed(attempt: GradedAttemptLike): boolean {
  return attempt.status === "completed" &&
    attempt.grades.length > 0 &&
    attempt.grades.every((grade) => grade.passed);
}
