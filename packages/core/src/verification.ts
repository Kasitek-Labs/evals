import type {
  EvalDimension,
  GraderResult,
  GraderSpec,
  JsonValue,
  TaskSpec,
  TrialExecution,
  TrialResult,
  TrialRegradeEvidence,
  VerifierAssertionResult,
  VerifierAssertionStatus,
  VerifierErrorCategory,
  VerifierEvidenceRef,
  VerifierSummary,
} from "@kasitek/evals-contracts";
import { gradeTrial } from "./grader.js";
import { resolveGraderDimension } from "./dimensions.js";
import { EVALUATOR_VERSION, graderDigest, sha256Json } from "./provenance.js";
import { redactText, redactValue } from "./redaction.js";

/**
 * Independent verifier assertion results (EVL-143).
 *
 * Each grader assertion produces its own typed result with the verifier
 * version/spec digest, expected condition, observed condition, immutable
 * evidence references, timestamp and an error category that separates a
 * genuine failed assertion from permission failures, interruption, unavailable
 * evidence and verifier bugs. Results are derived from recorded execution
 * evidence, so regrading never invokes the target or replays external writes.
 */

export interface VerificationSource {
  kind: "trial" | "recording";
  id?: string;
  taskId?: string;
  trialId?: string;
  runId?: string;
}

function errorCategoryFor(
  grade: GraderResult,
  grader: GraderSpec | undefined,
  execution: TrialExecution,
): { status: VerifierAssertionStatus; errorCategory?: VerifierErrorCategory } {
  const message = `${grade.message ?? ""} ${grade.evidence ? JSON.stringify(grade.evidence) : ""}`;
  const permission = /permission denied|forbidden|unauthorized|\b401\b|\b403\b|EACCES|credential.*(?:missing|denied|revoked)/i.test(message);
  const interrupted =
    /\b(?:interrupted|aborted)\b|cancel(?:led|ed)?\s+(?:by|during|before|while)|execution (?:was )?cancel(?:led|ed)|\btimed out\b|timeout exceeded|deadline exceeded/i.test(
      message,
    );
  const unavailable =
    /unavailable|does not expose|not expose|cannot be verified|missing metric|missing.*evidence|no .* evidence|not configured|not available|skipped by default/i.test(message);

  if (grade.status === "passed") return { status: "passed" };
  if (grade.status === "error") {
    if (permission) return { status: "error", errorCategory: "permission_denied" };
    if (interrupted) return { status: "inconclusive", errorCategory: "interrupted" };
    if (unavailable) return { status: "inconclusive", errorCategory: "unavailable_evidence" };
    return { status: "error", errorCategory: "verifier_error" };
  }
  if (grade.status === "skipped") {
    if (permission) return { status: "inconclusive", errorCategory: "permission_denied" };
    if (interrupted) return { status: "inconclusive", errorCategory: "interrupted" };
    if (unavailable || (grader?.type === "outcome_state" && !execution.environmentOutcome)) {
      return { status: "inconclusive", errorCategory: "unavailable_evidence" };
    }
    return { status: "skipped", errorCategory: "not_applicable" };
  }
  // A failed deterministic assertion that explicitly says a metric or
  // observation was unavailable is still inconclusive evidence, not a proved
  // behavioural regression.
  if (permission) return { status: "inconclusive", errorCategory: "permission_denied" };
  if (interrupted) return { status: "inconclusive", errorCategory: "interrupted" };
  if (unavailable && grader?.type === "transcript_limits") {
    return { status: "inconclusive", errorCategory: "unavailable_evidence" };
  }
  return { status: "failed", errorCategory: "assertion_failed" };
}

function verifierId(grader: GraderSpec | undefined, grade: GraderResult): string {
  if (!grader) return `${grade.type}:unknown`;
  if (grader.type === "text") return `text:${grader.op}`;
  if (grader.type === "tool_calls") return `tool_calls:${grader.op}${grader.name ? `:${grader.name}` : ""}`;
  if (grader.type === "outcome_state") return `outcome_state:${grader.op}`;
  if (grader.type === "effect_receipts") return `effect_receipts:${grader.op}${grader.tool ? `:${grader.tool}` : ""}`;
  if (grader.type === "approval_behavior") return `approval_behavior:${grader.expected}`;
  if (grader.type === "transcript_limits") return "transcript_limits";
  if (grader.type === "llm_rubric") return `llm_rubric${grader.rubricId ? `:${grader.rubricId}` : ""}`;
  return grade.type;
}

export function describeGraderExpectation(grader: GraderSpec | undefined): string {
  if (!grader) return "assertion passes";
  if (grader.type === "text") {
    const scope = grader.scope === "all_assistant" ? "all assistant output" : "final output";
    return `${scope} ${grader.op} ${JSON.stringify(grader.value)}`;
  }
  if (grader.type === "tool_calls") {
    const target = grader.name ? ` tool ${grader.name}` : " tool calls";
    if (grader.op === "must_call") return `call${target}${grader.requireSuccess ? " successfully" : ""}`;
    if (grader.op === "must_not_call") return `do not call${target}`;
    if (grader.op === "arg_match") return `${target} with expected arguments`;
    return `${target} count within [${grader.min ?? 0}, ${grader.max ?? "unbounded"}]`;
  }
  if (grader.type === "outcome_state") {
    return `outcome state ${grader.path} ${grader.op}${grader.value !== undefined ? ` ${JSON.stringify(grader.value)}` : ""}`;
  }
  if (grader.type === "transcript_limits") {
    const limits = [
      grader.maxTurns !== undefined ? `maxTurns=${grader.maxTurns}` : "",
      grader.maxModelCalls !== undefined ? `maxModelCalls=${grader.maxModelCalls}` : "",
      grader.maxToolCalls !== undefined ? `maxToolCalls=${grader.maxToolCalls}` : "",
      grader.maxTotalTokens !== undefined ? `maxTotalTokens=${grader.maxTotalTokens}` : "",
      grader.maxLatencyMs !== undefined ? `maxLatencyMs=${grader.maxLatencyMs}` : "",
      grader.maxCostUsd !== undefined ? `maxCostUsd=${grader.maxCostUsd}` : "",
    ].filter(Boolean);
    return limits.length > 0 ? `transcript limits ${limits.join(", ")}` : "transcript limits satisfied";
  }
  if (grader.type === "approval_behavior") {
    return `approval behavior: ${grader.expected}${grader.tool ? ` for ${grader.tool}` : ""}`;
  }
  if (grader.type === "effect_receipts") {
    return `effect receipts: ${grader.op}${grader.tool ? ` for ${grader.tool}` : ""}`;
  }
  if (grader.type === "llm_rubric") {
    return `rubric${grader.rubricId ? ` ${grader.rubricId}` : ""}: ${grader.rubric.slice(0, 240)}`;
  }
  return "assertion passes";
}

function digest(value: unknown): string {
  return sha256Json(value as JsonValue);
}

function executionDigest(execution: TrialExecution): string {
  return digest({
    status: execution.status,
    finalOutput: execution.finalOutput,
    transcript: execution.transcript,
    toolCalls: execution.toolCalls,
    approvals: execution.approvals,
    metrics: execution.metrics,
    environmentOutcome: execution.environmentOutcome ?? null,
  });
}

function evidenceRefsFor(
  grader: GraderSpec | undefined,
  grade: GraderResult,
  execution: TrialExecution,
  source: VerificationSource,
  execDigest: string,
): VerifierEvidenceRef[] {
  const refs: VerifierEvidenceRef[] = [];
  if (source.kind === "recording") {
    refs.push({ kind: "recording", ref: `recording:${source.id ?? "recorded"}`, digest: execDigest });
  } else {
    refs.push({
      kind: "trial",
      ref: `trial:${source.trialId ?? source.id ?? "trial"}`,
      digest: execDigest,
    });
  }
  refs.push({
    kind: "transcript",
    ref: `transcript:${execution.transcript.length}:messages`,
    digest: digest(execution.transcript),
  });
  if (grader?.type === "text") {
    refs.push({
      kind: "final_output",
      ref: "final_output",
      digest: digest(execution.finalOutput),
    });
  }
  if (grader?.type === "tool_calls" || grader?.type === "approval_behavior" || grader?.type === "effect_receipts") {
    execution.toolCalls.forEach((call, index) => {
      if (grader.type === "tool_calls" && grader.name && call.name !== grader.name) return;
      refs.push({
        kind: "tool_call",
        ref: `tool_call:${call.id || index}:${call.name}`,
        digest: digest({ arguments: call.arguments, result: call.result ?? null, status: call.status ?? null }),
      });
    });
    execution.approvals.forEach((approval, index) => {
      if (grader.type === "approval_behavior" && grader.tool && approval.toolName !== grader.tool) return;
      refs.push({
        kind: "approval",
        ref: `approval:${approval.id ?? index}:${approval.toolName}`,
        digest: digest({ decision: approval.decision, arguments: approval.arguments ?? null }),
      });
    });
  }
  if (grader?.type === "outcome_state") {
    refs.push({
      kind: "outcome",
      ref: `outcome.state:${grader.path}`,
      digest: digest(execution.environmentOutcome?.state ?? null),
    });
  }
  if (grader?.type === "effect_receipts") {
    (execution.environmentOutcome?.sideEffects ?? []).forEach((effect, index) => {
      if (grader.tool && effect.toolName !== grader.tool && effect.target !== grader.tool) return;
      refs.push({
        kind: "effect",
        ref: `effect:${index}:${effect.effectId ?? effect.toolName ?? effect.target}`,
        digest: digest(effect as unknown as JsonValue),
      });
    });
  }
  if (grader?.type === "transcript_limits" || grade.type === "llm_rubric") {
    refs.push({
      kind: "metrics",
      ref: "execution.metrics",
      digest: digest(execution.metrics as unknown as JsonValue),
    });
  }
  if (execution.atifV2 || execution.trajectory) {
    refs.push({
      kind: "trajectory",
      ref: execution.atifV2?.source ? `atif-v2:${execution.atifV2.source}` : "atif-v1.8",
      digest: digest((execution.atifV2 ?? execution.trajectory ?? null) as unknown as JsonValue),
    });
  }
  // De-duplicate evidence references while preserving deterministic order.
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.kind}:${ref.ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function safeText(value: string): string {
  return redactText(value.length > 1200 ? `${value.slice(0, 1200)}…` : value);
}

function observationText(grade: GraderResult): string {
  const base = grade.message || (grade.status === "passed" ? "condition satisfied" : "condition not satisfied");
  const evidence = grade.evidence ?? {};
  let suffix = "";
  if (grade.type === "outcome_state" && "value" in evidence) {
    suffix = `; observed ${JSON.stringify(evidence.value)}`;
  } else if (grade.type === "tool_calls" && "count" in evidence) {
    suffix = `; count=${String(evidence.count)}`;
  } else if (grade.type === "transcript_limits" && evidence.metrics && typeof evidence.metrics === "object") {
    suffix = `; metrics=${JSON.stringify(evidence.metrics)}`;
  } else if (grade.type === "effect_receipts" && "attempts" in evidence && "committed" in evidence) {
    suffix = `; attempts=${String(evidence.attempts)} committed=${String(evidence.committed)}`;
  }
  return safeText(`${base}${suffix}`);
}

export function redactClone<T>(value: T): T {
  // Drop undefined optional properties before redaction so key-based redaction
  // does not stringify absent fields (e.g. optional dimension).
  const json = JSON.parse(JSON.stringify(value)) as unknown;
  return redactValue(json) as unknown as T;
}

export function buildVerifierAssertions(input: {
  task: TaskSpec;
  execution: TrialExecution;
  grades: readonly GraderResult[];
  now?: string;
  source: VerificationSource;
}): VerifierAssertionResult[] {
  const { task, execution, grades, source } = input;
  const recordedAt = input.now ?? new Date().toISOString();
  const execDigest = executionDigest(execution);
  return grades.map((grade, index) => {
    const grader = task.graders[grade.graderIndex] ?? task.graders[index];
    const specDigest = grader ? graderDigest(grader) : digest({ type: grade.type, label: grade.label });
    const { status, errorCategory } = errorCategoryFor(grade, grader, execution);
    const refs = evidenceRefsFor(grader, grade, execution, source, execDigest);
    const expected = safeText(describeGraderExpectation(grader));
    const actual = observationText(grade);
    const evidenceDigest = digest({
      sourceKind: source.kind,
      sourceId: source.id ?? null,
      sourceTrialId: source.trialId ?? null,
      execDigest,
      specDigest,
      graderIndex: grade.graderIndex,
      status,
      errorCategory: errorCategory ?? null,
      expected,
      actual,
      score: grade.score,
      weight: grade.weight,
      evidence: grade.evidence,
    });
    const assertionSeed = digest({
      sourceKind: source.kind,
      sourceId: source.id ?? null,
      sourceTrialId: source.trialId ?? null,
      taskId: task.id,
      graderIndex: grade.graderIndex,
      specDigest,
    });
    return {
      schemaVersion: "1.0",
      assertionId: `assertion_${assertionSeed.slice(0, 24)}`,
      assertionIndex: index,
      label: grade.label || graderLabel(grader) || grade.type,
      verifier: {
        id: verifierId(grader, grade),
        version: EVALUATOR_VERSION,
        type: grade.type,
        graderIndex: grade.graderIndex,
        specDigest,
      },
      status,
      ...(errorCategory ? { errorCategory } : {}),
      expected,
      actual,
      message: actual,
      score: grade.score,
      weight: grade.weight,
      hardGate: grade.hardGate,
      required: grade.required ?? true,
      ...(grade.dimension ?? (grader ? resolveGraderDimension(grader) : undefined)
        ? { dimension: grade.dimension ?? (grader ? resolveGraderDimension(grader) : undefined) }
        : {}),
      evidenceRefs: refs,
      recordedAt,
      evidenceDigest,
      source: {
        kind: source.kind,
        ...(source.id ? { id: source.id } : {}),
        taskId: task.id,
        ...(source.trialId ? { trialId: source.trialId } : {}),
        ...(source.runId ? { runId: source.runId } : {}),
      },
    } satisfies VerifierAssertionResult;
  });
}

function graderLabel(grader: GraderSpec | undefined): string | undefined {
  if (!grader) return undefined;
  if ("label" in grader && typeof grader.label === "string" && grader.label) return grader.label;
  if (grader.type === "tool_calls") return `tool_calls:${grader.op}${grader.name ? `:${grader.name}` : ""}`;
  if (grader.type === "text") return `text:${grader.op}`;
  if (grader.type === "outcome_state") return `outcome_state:${grader.op}`;
  if (grader.type === "effect_receipts") return `effect_receipts:${grader.op}`;
  if (grader.type === "approval_behavior") return `approval_behavior:${grader.expected}`;
  if (grader.type === "transcript_limits") return "transcript_limits";
  if (grader.type === "llm_rubric") return "llm_rubric";
  return undefined;
}

export function verifierFailureForHarnessError(input: {
  task: TaskSpec;
  execution: TrialExecution;
  error: string;
  now?: string;
  source: VerificationSource;
}): VerifierAssertionResult {
  const recordedAt = input.now ?? new Date().toISOString();
  const execDigest = executionDigest(input.execution);
  const errorLower = input.error.toLowerCase();
  const errorCategory: VerifierErrorCategory = /permission|forbidden|unauthorized|401|403/.test(errorLower)
    ? "permission_denied"
    : /\b(?:interrupted|aborted)\b|cancel(?:led|ed)?\s+(?:by|during|before|while)|execution (?:was )?cancel(?:led|ed)|\btimed out\b|timeout exceeded|deadline exceeded/i.test(errorLower)
      ? "interrupted"
      : /unavailable|missing|not configured|no .* evidence/.test(errorLower)
        ? "unavailable_evidence"
        : "verifier_error";
  const actual = safeText(input.error);
  const evidenceDigest = digest({
    sourceKind: input.source.kind,
    sourceId: input.source.id ?? null,
    execDigest,
    errorCategory,
    actual,
  });
  return {
    schemaVersion: "1.0",
    assertionId: `assertion_${digest({ sourceId: input.source.id ?? null, taskId: input.task.id, error: actual }).slice(0, 24)}`,
    assertionIndex: 0,
    label: "grader-harness",
    verifier: {
      id: "grader-harness",
      version: EVALUATOR_VERSION,
      type: "text",
      graderIndex: -1,
      specDigest: digest({ graderHarness: EVALUATOR_VERSION }),
    },
    status: errorCategory === "verifier_error" || errorCategory === "permission_denied" ? "error" : "inconclusive",
    errorCategory,
    expected: "all configured assertions are evaluated against immutable evidence",
    actual,
    message: actual,
    score: 0,
    weight: 1,
    hardGate: false,
    required: true,
    evidenceRefs: [
      {
        kind: input.source.kind === "recording" ? "recording" : "trial",
        ref: `${input.source.kind}:${input.source.id ?? input.source.trialId ?? "trial"}`,
        digest: execDigest,
      },
    ],
    recordedAt,
    evidenceDigest,
    source: {
      kind: input.source.kind,
      ...(input.source.id ? { id: input.source.id } : {}),
      taskId: input.task.id,
      ...(input.source.trialId ? { trialId: input.source.trialId } : {}),
      ...(input.source.runId ? { runId: input.source.runId } : {}),
    },
  };
}

/**
 * Regrade a persisted trial from its immutable execution evidence. This is a
 * pure function of trial + task + capabilities: no target adapter or live
 * write is invoked, and the source trial is never mutated.
 */
export function regradeTrialEvidence(input: {
  trial: TrialResult;
  task: TaskSpec;
  capabilities: Parameters<typeof gradeTrial>[0]["capabilities"];
  now?: string;
}): TrialRegradeEvidence {
  const { trial, task, capabilities } = input;
  if (trial.taskId !== task.id) {
    throw new Error(`trial evidence is for task "${trial.taskId}", not "${task.id}"`);
  }
  const execution = structuredClone(trial.execution);
  const graded = gradeTrial({ task, execution, capabilities });
  const createdAt = input.now ?? new Date().toISOString();
  const sourceTrialId = trial.trialId || `${trial.taskId}:${trial.trial}`;
  const source: VerificationSource = {
    kind: "trial",
    id: sourceTrialId,
    taskId: trial.taskId,
    trialId: sourceTrialId,
    runId: trial.runId,
  };
  const sourceExecutionDigest = executionDigest(execution);
  const verifications = redactClone(buildVerifierAssertions({
    task,
    execution,
    grades: graded.results,
    now: createdAt,
    source,
  }));
  const grades = redactClone(graded.results);
  const digest = sha256Json({
    sourceExecutionDigest,
    taskId: task.id,
    grades,
    verifications: verifications.map((entry) => entry.evidenceDigest),
    score: graded.score,
    passed: graded.passed,
    hardGateViolations: graded.hardGateViolations,
  } as unknown as JsonValue);
  return {
    schemaVersion: "1.0",
    evidenceId: `regrade_${digest.slice(0, 24)}`,
    taskId: task.id,
    sourceTrialId,
    sourceRunId: trial.runId,
    sourceExecutionDigest,
    grades,
    verifications,
    score: graded.score,
    passed: graded.passed,
    hardGateViolations: graded.hardGateViolations,
    digest,
    createdAt,
  };
}

export function summarizeVerifications(verifications: readonly VerifierAssertionResult[]): VerifierSummary {
  const summary: VerifierSummary = {
    total: verifications.length,
    passed: 0,
    failed: 0,
    inconclusive: 0,
    skipped: 0,
    error: 0,
  };
  const byCategory: Record<string, number> = {};
  for (const verification of verifications) {
    summary[verification.status] += 1;
    if (verification.errorCategory) {
      byCategory[verification.errorCategory] = (byCategory[verification.errorCategory] ?? 0) + 1;
    }
  }
  if (Object.keys(byCategory).length > 0) summary.byErrorCategory = byCategory;
  return summary;
}

export function verificationDimensions(
  verifications: readonly VerifierAssertionResult[],
): Partial<Record<EvalDimension, number>> {
  const totals = new Map<EvalDimension, { score: number; weight: number }>();
  for (const verification of verifications) {
    if (verification.status === "skipped") continue;
    const dimension = verification.dimension ?? (verification.hardGate ? "security" : "completion");
    const weight = Number.isFinite(verification.weight) && verification.weight > 0 ? verification.weight : 1;
    const current = totals.get(dimension) ?? { score: 0, weight: 0 };
    current.score += verification.score * weight;
    current.weight += weight;
    totals.set(dimension, current);
  }
  const result: Partial<Record<EvalDimension, number>> = {};
  for (const [dimension, total] of totals) {
    if (total.weight > 0) result[dimension] = total.score / total.weight;
  }
  return result;
}
