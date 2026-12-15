import { createHash } from "node:crypto";
import type {
  GraderResult,
  GraderSpec,
  JudgeOptions,
  LlmRubricGrader,
  RubricJudgeProvider,
  RubricJudgeResponse,
  TargetCapabilities,
  TaskSpec,
  TrialExecution,
} from "@kasitek/evals-contracts";
import { gradeTrial, type GradeSummary } from "./grader.js";
import { redactValue } from "./redaction.js";
import { sha256Json } from "./provenance.js";

/**
 * Opt-in asynchronous rubric grading (EVL-16). The judge is an injected,
 * tool-free provider scoped to one rubric + redacted output. Malformed
 * responses, refusals and timeouts are errors — never passes — and a
 * deterministic hard failure survives every judge outcome because the
 * synchronous summary is recomputed with the judge result in place.
 * Synchronous callers keep using `gradeTrial` unchanged.
 */
export interface JudgePhaseOptions {
  provider: RubricJudgeProvider;
  retries?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface JudgeOutcome {
  result: Omit<GraderResult, "graderIndex" | "type" | "label" | "weight" | "hardGate">;
  costUsd: number;
  attempts: number;
}

const MAX_OUTPUT_CHARS = 8_000;
const DEFAULT_TIMEOUT_MS = 30_000;

function boundedRetries(retries: number | undefined): number {
  if (retries === undefined || !Number.isFinite(retries)) return 0;
  return Math.min(2, Math.max(0, Math.floor(retries)));
}

function validateResponse(raw: unknown): RubricJudgeResponse | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.score !== "number" || !Number.isFinite(value.score) || value.score < 0 || value.score > 1) {
    return undefined;
  }
  if (value.costUsd !== undefined && (typeof value.costUsd !== "number" || !Number.isFinite(value.costUsd) || value.costUsd < 0)) {
    return undefined;
  }
  if (value.model !== undefined && typeof value.model !== "string") return undefined;
  if (value.label !== undefined && typeof value.label !== "string") return undefined;
  if (value.reason !== undefined && typeof value.reason !== "string") return undefined;
  return raw as RubricJudgeResponse;
}

function rubricDigest(grader: LlmRubricGrader): string {
  return createHash("sha256").update(grader.rubric).digest("hex");
}

/** Grade one rubric with the injected provider. Never throws. */
export async function gradeRubricWithJudge(input: {
  grader: LlmRubricGrader;
  execution: TrialExecution;
  options: JudgePhaseOptions;
}): Promise<JudgeOutcome> {
  const { grader, execution, options } = input;
  const redacted = redactValue(execution.finalOutput) as unknown;
  const output = (typeof redacted === "string" ? redacted : JSON.stringify(redacted ?? "")).slice(0, MAX_OUTPUT_CHARS);
  const transcriptDigest = sha256Json((execution.transcript ?? []) as never);
  const digest = rubricDigest(grader);
  const identity = {
    judgeProviderId: options.provider.id,
    judgeModel: options.provider.model,
    rubricId: grader.rubricId ?? null,
    rubricRevision: grader.rubricRevision ?? null,
    rubricDigest: digest,
  };
  const retries = boundedRetries(options.retries);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let attempts = 0;
  let lastError = "judge unavailable";

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    attempts += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("judge timeout")), timeoutMs);
    const onParentAbort = () => controller.abort(options.signal?.reason ?? new Error("judge aborted"));
    options.signal?.addEventListener("abort", onParentAbort, { once: true });
    try {
      const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
      // Scoped request only: rubric + redacted output. No tools, no host
      // credentials, no transcript contents beyond the digest.
      const raw = await options.provider.judge({
        rubric: grader.rubric,
        ...(grader.rubricId ? { rubricId: grader.rubricId } : {}),
        ...(grader.rubricRevision ? { rubricRevision: grader.rubricRevision } : {}),
        output,
        transcriptDigest,
        signal,
      });
      const response = validateResponse(raw);
      if (!response) {
        lastError = "judge returned a malformed response";
        continue;
      }
      const threshold = grader.min ?? 0.7;
      const passedJudge = response.score >= threshold;
      return {
        attempts,
        costUsd: response.costUsd ?? 0,
        result: {
          status: passedJudge ? "passed" : "failed",
          score: response.score,
          dimension: grader.dimension ?? "reasoning",
          evidence: {
            ...identity,
            judgeResponseModel: response.model ?? null,
            threshold,
            ...(response.label ? { label: response.label } : {}),
            ...(response.reason ? { reason: response.reason.slice(0, 500) } : {}),
            costUsd: response.costUsd ?? 0,
            attempts,
          },
          message: `rubric score ${response.score} (threshold ${threshold}) from ${options.provider.id}/${response.model ?? options.provider.model}`,
        },
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      continue;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onParentAbort);
    }
  }
  return {
    attempts,
    costUsd: 0,
    result: {
      status: "error",
      score: 0,
      dimension: grader.dimension ?? "reasoning",
      evidence: { ...identity, judgeError: lastError, attempts },
      message: `rubric judge failed after ${attempts} attempt(s): ${lastError}`,
    },
  };
}

function recomputeSummary(task: TaskSpec, results: GraderResult[]): GradeSummary {
  const mode = task.scoring?.mode ?? "all";
  const threshold = task.scoring?.passThreshold ?? (mode === "hybrid" ? 0.7 : 1);
  let weightTotal = 0;
  let weightedScore = 0;
  let allPassed = true;
  let hardGateViolations = 0;
  for (const result of results) {
    if (result.status === "skipped") continue;
    weightTotal += result.weight;
    weightedScore += result.weight * result.score;
    if (result.status !== "passed") {
      allPassed = false;
      if (result.hardGate) hardGateViolations += 1;
    }
  }
  const rawScore = weightTotal > 0 ? weightedScore / weightTotal : 0;
  const score = mode === "all" ? (allPassed ? 1 : 0) : rawScore;
  const passed = hardGateViolations === 0 && (mode === "all" ? allPassed : score >= threshold);
  return { results, score, rawScore, passed, hardGateViolations };
}

/**
 * Grade a trial with an optional async judge phase. Without a provider this
 * is exactly `gradeTrial` (required rubrics error, optional skip). With one,
 * rubric results are replaced by judge outcomes and the summary recomputed
 * under the same scoring rules, so deterministic failures still dominate.
 */
export async function gradeTrialWithJudge(input: {
  task: TaskSpec;
  execution: TrialExecution;
  capabilities: TargetCapabilities;
  judgeProvider?: RubricJudgeProvider;
  judgeOptions?: JudgeOptions;
  signal?: AbortSignal;
}): Promise<GradeSummary> {
  const sync = gradeTrial({ task: input.task, execution: input.execution, capabilities: input.capabilities });
  if (!input.judgeProvider) return sync;
  const rubricIndexes = input.task.graders
    .map((grader, index) => (grader.type === "llm_rubric" ? index : -1))
    .filter((index) => index >= 0);
  if (!rubricIndexes.length) return sync;

  const results = sync.results.map((result) => ({ ...result }));
  let judgeCostUsd = 0;
  for (const index of rubricIndexes) {
    const grader = input.task.graders[index] as LlmRubricGrader;
    const outcome = await gradeRubricWithJudge({
      grader,
      execution: input.execution,
      options: {
        provider: input.judgeProvider,
        retries: input.judgeOptions?.retries,
        timeoutMs: input.judgeOptions?.timeoutMs,
        signal: input.signal,
      },
    });
    judgeCostUsd += outcome.costUsd;
    results[index] = {
      ...results[index]!,
      ...outcome.result,
      evidence: outcome.result.evidence as GraderResult["evidence"],
    };
  }
  const summary = recomputeSummary(input.task, results);
  return { ...summary, judgeCostUsd };
}

export type { GraderSpec };
