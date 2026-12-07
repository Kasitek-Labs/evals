import type { Pool } from "pg";
import type { EvalsConfig } from "./config.js";
import type { AgentTrace, ProductChatMessage } from "./chat-types.js";
import { runAgentTurn } from "./agent-execution.js";
import { failedGrades, gradeDeterministic, gradeJudged, type OutcomeRecord } from "./eval-graders.js";
import {
  claimAttempts,
  completeAttempt,
  getAttemptContext,
  insertGrades,
  recoverRunningAttempts,
} from "./eval-store.js";
import { getAgentRef, getSandbox } from "./store.js";
import { recoverAndExport, settleRunArtifacts } from "./eval-settlement.js";
import { collectAttemptArtifacts } from "./eval-artifact-collector.js";

let timer: NodeJS.Timeout | undefined;
const activeAttempts = new Set<string>();
let tickRunning = false;
let stopping = false;

async function finishAndExport(config: EvalsConfig, pool: Pool, runId: string): Promise<void> {
  await settleRunArtifacts(config, pool, runId);
}

export function startEvalRunner(config: EvalsConfig, pool: Pool): void {
  if (timer) return;
  stopping = false;
  timer = setInterval(() => {
    void processEvalQueue(config, pool).catch(() => undefined);
  }, 1_500);
  timer.unref();
  void recoverRunningAttempts(pool)
    .then(() => recoverAndExport(config, pool))
    .catch(() => undefined)
    .finally(() => void processEvalQueue(config, pool).catch(() => undefined));
}

export async function stopEvalRunner(timeoutMs = 30_000): Promise<void> {
  stopping = true;
  if (timer) clearInterval(timer);
  timer = undefined;
  const deadline = Date.now() + timeoutMs;
  while (activeAttempts.size && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (activeAttempts.size) {
    console.error(`eval runner stopped with ${activeAttempts.size} active attempt(s)`);
  }
}

export function actionsFromTraces(traces: AgentTrace[]): OutcomeRecord[] {
  const outcomes: OutcomeRecord[] = [];
  for (const trace of traces) {
    const taskId = trace.task?.id == null ? null : String(trace.task.id);
    for (const action of trace.actions ?? []) {
      const status = String(action.state ?? "").toLowerCase();
      if (!["approved", "delivered"].includes(status)) continue;
      const id = String(action.id ?? action.actionId ?? "");
      if (!id) continue;
      outcomes.push({
        id,
        kind: "action",
        status,
        taskId: action.taskId == null ? taskId : String(action.taskId),
      });
    }
  }
  return outcomes;
}

async function outcomesFor(
  pool: Pool,
  sandboxId: string,
  agentRefId: string,
  taskIds: string[],
  traces: AgentTrace[],
): Promise<OutcomeRecord[]> {
  const result = taskIds.length
    ? await pool.query(
        `SELECT id, kind, status, task_id FROM evals.outcome_refs
         WHERE sandbox_id=$1 AND agent_ref_id=$2 AND task_id = ANY($3::text[])`,
        [sandboxId, agentRefId, taskIds],
      )
    : { rows: [] };
  const outcomes = new Map<string, OutcomeRecord>();
  for (const row of result.rows) {
    outcomes.set(String(row.id), {
      id: String(row.id),
      kind: String(row.kind),
      status: String(row.status),
      taskId: row.task_id == null ? null : String(row.task_id),
    });
  }
  for (const outcome of actionsFromTraces(traces)) {
    if (!outcomes.has(outcome.id)) outcomes.set(outcome.id, outcome);
  }
  return [...outcomes.values()];
}

export type AgentTurnExecutor = typeof runAgentTurn;

export async function executeEvalAttempt(
  config: EvalsConfig,
  pool: Pool,
  attemptId: string,
  executor: AgentTurnExecutor = runAgentTurn,
): Promise<void> {
  const context = await getAttemptContext(pool, attemptId);
  if (!context) return;
  if (context.run.status === "cancelled") {
    await completeAttempt(pool, attemptId, {
      status: "skipped",
      error: "Run cancelled",
    });
    await finishAndExport(config, pool, context.run.id);
    return;
  }

  const sandbox = await getSandbox(pool, context.run.sandboxId);
  const agentRef = await getAgentRef(pool, context.run.sandboxId, context.run.agentRefId);
  if (!sandbox || !agentRef) {
    await completeAttempt(pool, attemptId, {
      status: "failed",
      error: !sandbox ? "Environment not found" : "Agent reference not found",
    });
    await finishAndExport(config, pool, context.run.id);
    return;
  }

  const apiEnvironment = (sandbox.sandbox.runtime as Record<string, unknown>).kind === "api";
  let transcript: ProductChatMessage[] = [];
  const traces: AgentTrace[] = [];
  const taskIds: string[] = [];
  let conversationId: string | undefined;
  let latencyMs = 0;
  let tokens = 0;
  let state = "unknown";
  let status: "completed" | "failed" = "completed";
  let error: string | null = null;

  try {
    for (const message of context.evalCase.turns) {
      const turn = await executor(config, pool, {
        sandboxId: context.run.sandboxId,
        agentRef,
        message,
        ...(conversationId ? { conversationId } : {}),
      });
      conversationId = turn.conversationId;
      taskIds.push(turn.taskId);
      latencyMs += turn.latencyMs;
      tokens += turn.tokens ?? 0;
      state = turn.state;
      if (turn.trace) traces.push(turn.trace);
      if (apiEnvironment) {
        const seen = new Set(transcript.map((item) => item.id));
        transcript = [...transcript, ...turn.messages.filter((item) => !seen.has(item.id))];
      } else {
        transcript = turn.messages;
      }
      if (turn.state !== "completed") {
        status = "failed";
        error = `Turn ended ${turn.state}`;
        break;
      }
    }
  } catch (value) {
    status = "failed";
    error = value instanceof Error ? value.message : String(value);
  }

  await collectAttemptArtifacts(config, attemptId, sandbox, traces, taskIds).catch((value) => {
    console.error(`artifact collection failed for ${attemptId}`, value);
  });

  if (status !== "completed") {
    const message = error ?? `Attempt ended ${state}`;
    await completeAttempt(pool, attemptId, {
      status: "failed",
      conversationId: conversationId ?? null,
      taskId: taskIds[taskIds.length - 1] ?? null,
      state,
      latencyMs,
      tokens: tokens > 0 ? tokens : null,
      transcript: transcript as unknown as Array<Record<string, unknown>>,
      trace: { turns: traces },
      error: message,
    });
    await insertGrades(pool, attemptId, failedGrades(context.evalCase, message));
    await finishAndExport(config, pool, context.run.id);
    return;
  }

  try {
    const outcomes = await outcomesFor(
      pool,
      context.run.sandboxId,
      context.run.agentRefId,
      taskIds,
      traces,
    );
    const deterministicCase = {
      ...context.evalCase,
      graders: context.evalCase.graders.filter((grader) => grader.type !== "judge"),
    };
    const grades = gradeDeterministic({
      evalCase: deterministicCase,
      transcript,
      traces,
      latencyMs,
      tokens: tokens > 0 ? tokens : null,
      outcomes,
    });
    grades.push(...await gradeJudged({
      evalCase: context.evalCase,
      transcript,
      traces,
      latencyMs,
      tokens: tokens > 0 ? tokens : null,
      outcomes,
    }, context.run.judgeModel));
    await completeAttempt(pool, attemptId, {
      status,
      conversationId: conversationId ?? null,
      taskId: taskIds[taskIds.length - 1] ?? null,
      state,
      latencyMs,
      tokens: tokens > 0 ? tokens : null,
      transcript: transcript as unknown as Array<Record<string, unknown>>,
      trace: { turns: traces },
      error,
    });
    await insertGrades(pool, attemptId, grades);
  } catch (value) {
    const message = value instanceof Error ? value.message : String(value);
    await completeAttempt(pool, attemptId, {
      status: "failed",
      conversationId: conversationId ?? null,
      taskId: taskIds[taskIds.length - 1] ?? null,
      state,
      latencyMs,
      tokens: tokens > 0 ? tokens : null,
      transcript: transcript as unknown as Array<Record<string, unknown>>,
      trace: { turns: traces },
      error: message,
    });
    await insertGrades(pool, attemptId, failedGrades(context.evalCase, message)).catch(() => undefined);
  }
  await finishAndExport(config, pool, context.run.id);
}

export async function processEvalQueue(
  config: EvalsConfig,
  pool: Pool,
  limit = config.maxConcurrentAttempts,
): Promise<number> {
  if (tickRunning || stopping) return 0;
  tickRunning = true;
  try {
    const capacity = Math.max(0, config.maxConcurrentAttempts - activeAttempts.size);
    if (!capacity) return 0;
    const attempts = await claimAttempts(pool, Math.min(limit, capacity));
    for (const attempt of attempts) {
      activeAttempts.add(attempt.id);
      void executeEvalAttempt(config, pool, attempt.id)
        .catch(async (value) => {
          const message = value instanceof Error ? value.message : String(value);
          await completeAttempt(pool, attempt.id, { status: "failed", error: message }).catch(() => undefined);
          await finishAndExport(config, pool, attempt.runId).catch(() => undefined);
        })
        .finally(() => activeAttempts.delete(attempt.id));
    }
    return attempts.length;
  } catch {
    return 0;
  } finally {
    tickRunning = false;
  }
}
