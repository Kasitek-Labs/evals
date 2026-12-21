import type {
  CanonicalMessage,
  HealthCheckResult,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TrialContext,
  TrialExecution,
} from "@kasitek/evals-contracts";
import { buildAtifTrajectory } from "./trajectory.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

function transcriptOf(task: TaskSpec, finalOutput: string): CanonicalMessage[] {
  const reference = task.referenceSolution;
  if (!reference?.transcript) return [{ role: "assistant", content: finalOutput }];
  return reference.transcript.map((message) =>
    typeof message === "string" ? { role: "assistant", content: message } : message,
  );
}

export class FixtureTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities = capabilities;
  // In-process replay double: its sole job is returning the reference
  // solution, so the engine passes it the full grading-side task (EVL-06).
  readonly handlesReferenceSolutions = true;

  constructor(private readonly config: TargetConfig) {
    this.id = config.id;
  }

  async healthCheck(): Promise<HealthCheckResult> {
    return { ok: true, message: "fixture target is always available" };
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const reference = task.referenceSolution;
    if (!reference) {
      throw new Error(`Task ${task.id} has no referenceSolution`);
    }
    const finalOutput = reference.finalOutput ??
      [...(reference.transcript ?? [])]
        .reverse()
        .map((message) => typeof message === "string" ? message : message.content)
        .find(Boolean) ?? "";
    const transcript = transcriptOf(task, finalOutput);
    const toolCalls = reference.toolCalls ?? [];
    const approvals = reference.approvals ?? [];
    const status = reference.status ?? "completed";
    const metrics = {
      latencyMs: 0,
      turns: task.turns.length,
      // Deterministic fixture replay performs zero real provider model calls,
      // consumes zero tokens and incurs zero inference spend unless the
      // reference solution declares explicit simulated metrics.
      modelCalls: 0,
      toolCalls: toolCalls.length,
      totalTokens: 0,
      costUsd: 0,
      ...reference.metrics,
    };
    return {
      status,
      finalOutput,
      transcript,
      toolCalls,
      approvals,
      metrics,
      environmentOutcome: reference.outcome ?? { state: {}, sideEffects: [] },
      trajectory: buildAtifTrajectory({
        target: this.config,
        task,
        context,
        transcript,
        toolCalls,
        approvals,
        metrics,
      }),
      ...(reference.error ? { error: reference.error } : {}),
    };
  }
}
