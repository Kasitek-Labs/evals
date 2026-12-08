import {
  ATIF_SCHEMA_VERSION,
  atifFinalMetricsFrom,
  normalizeToAtifTrajectory,
  type ApprovalRecord,
  type AtifAgent,
  type AtifTrajectory,
  type CanonicalMessage,
  type TargetConfig,
  type TaskSpec,
  type ToolCallRecord,
  type TrialContext,
  type TrialMetrics,
} from "@kasitek/evals-contracts";

export interface BuildAtifOptions {
  target: TargetConfig;
  task: TaskSpec;
  context: TrialContext;
  transcript: readonly CanonicalMessage[];
  toolCalls: readonly ToolCallRecord[];
  approvals?: readonly ApprovalRecord[];
  metrics?: Partial<TrialMetrics>;
  sessionId?: string;
  agent?: Partial<AtifAgent>;
}

export function buildAtifTrajectory(options: BuildAtifOptions): AtifTrajectory {
  const { target, task, context } = options;
  const hasUserMessage = options.transcript.some((message) => message.role === "user");
  const transcript: CanonicalMessage[] = hasUserMessage
    ? [...options.transcript]
    : [
        ...task.turns.map((turn) => ({ role: "user" as const, content: turn.content })),
        ...options.transcript,
      ];

  const agent: AtifAgent = {
    name: options.agent?.name || target.title || target.id,
    version: options.agent?.version || "0.1.0",
    ...(options.agent?.model_name ?? target.model
      ? { model_name: options.agent?.model_name ?? target.model }
      : {}),
    ...(options.agent?.tool_definitions ? { tool_definitions: options.agent.tool_definitions } : {}),
    extra: {
      target_id: target.id,
      adapter: target.adapter,
      ...(options.agent?.extra ?? {}),
    },
  };

  const trajectory = normalizeToAtifTrajectory(undefined, {
    agent,
    sessionId: options.sessionId ?? `${context.runId}:${task.id}:${context.trial}`,
    trajectoryId: `${context.runId}:${task.id}:${context.trial}`,
    transcript,
    toolCalls: options.toolCalls,
    approvals: options.approvals ?? [],
    ...(options.metrics ? { metrics: options.metrics } : {}),
  });

  return {
    ...trajectory,
    schema_version: ATIF_SCHEMA_VERSION,
    final_metrics: atifFinalMetricsFrom(trajectory.steps, options.metrics),
  };
}
