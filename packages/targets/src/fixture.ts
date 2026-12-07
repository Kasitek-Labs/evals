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

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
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
    const toolCalls = reference.toolCalls ?? [];
    const approvals = reference.approvals ?? [];
    const status = reference.status ?? "completed";
    return {
      status,
      finalOutput,
      transcript: transcriptOf(task, finalOutput),
      toolCalls,
      approvals,
      metrics: {
        latencyMs: 0,
        turns: task.turns.length,
        toolCalls: toolCalls.length,
        ...reference.metrics,
      },
      environmentOutcome: reference.outcome ?? { state: {}, sideEffects: [] },
      ...(reference.error ? { error: reference.error } : {}),
    };
  }
}
