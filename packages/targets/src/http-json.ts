import {
  isAtifTrajectory,
  type ApprovalRecord,
  type CanonicalMessage,
  type EnvironmentOutcome,
  type HealthCheckResult,
  type JsonObject,
  type JsonValue,
  type TargetAdapter,
  type TargetCapabilities,
  type TargetConfig,
  type TaskSpec,
  type ToolCallRecord,
  type TrialContext,
  type TrialExecution,
} from "@kasitek/evals-contracts";
import { asString, getPath, interpolateTemplate, jsonObject } from "./template.js";
import { buildAtifTrajectory } from "./trajectory.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: false,
  cost: true,
  outcomeState: true,
};

function messagesFrom(value: unknown, finalOutput: string, task: TaskSpec): CanonicalMessage[] {
  if (!Array.isArray(value)) {
    return [
      ...task.turns.map((turn) => ({ role: "user" as const, content: turn.content })),
      { role: "assistant" as const, content: finalOutput },
    ];
  }
  return value.map((item) => {
    if (typeof item === "string") return { role: "assistant" as const, content: item };
    const message = jsonObject(item);
    const role = message.role === "user" || message.role === "assistant" || message.role === "system" || message.role === "tool"
      ? message.role
      : "assistant";
    return { role, content: asString(message.content) };
  });
}

function approvalsFrom(value: unknown): ApprovalRecord[] {
  if (!Array.isArray(value)) return [];
  return value.map((item, index) => {
    const approval = jsonObject(item);
    const decision = approval.decision === "denied" || approval.decision === "expired" ? approval.decision : "approved";
    return {
      id: asString(approval.id) || `approval-${index + 1}`,
      toolName: asString(approval.toolName) || asString(approval.tool) || "unknown",
      ...(approval.arguments !== undefined ? { arguments: jsonObject(approval.arguments) } : {}),
      decision,
      ...(typeof approval.requestedAt === "string" ? { requestedAt: approval.requestedAt } : {}),
      ...(typeof approval.decidedAt === "string" ? { decidedAt: approval.decidedAt } : {}),
    };
  });
}

function outcomeFrom(value: unknown): EnvironmentOutcome | undefined {
  if (value === undefined || value === null) return undefined;
  const outcome = jsonObject(value);
  if (!outcome || typeof outcome !== "object") return undefined;
  const state = jsonObject(outcome.state ?? {});
  const sideEffects = Array.isArray(outcome.sideEffects)
    ? outcome.sideEffects.map((item) => jsonObject(item)).filter((item): item is JsonObject => Boolean(item))
    : [];
  return { state, sideEffects: sideEffects as unknown as EnvironmentOutcome["sideEffects"] };
}

function toolCallsFrom(value: unknown): ToolCallRecord[] {
  if (!Array.isArray(value)) return [];
  return value.map((item, index) => {
    const call = jsonObject(item);
    return {
      id: asString(call.id) || `call-${index + 1}`,
      name: asString(call.name) || "unknown",
      arguments: jsonObject(call.arguments),
      ...(call.result !== undefined ? { result: call.result as JsonValue } : {}),
      ...(call.status === "ok" || call.status === "error" || call.status === "denied" || call.status === "pending"
        ? { status: call.status }
        : { status: "ok" as const }),
    };
  });
}

export class HttpJsonTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities = capabilities;

  constructor(private readonly config: TargetConfig) {
    this.id = config.id;
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
      ...(this.config.headers ?? {}),
    };
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const started = Date.now();
    try {
      const response = await fetch(this.config.baseUrl!, {
        method: "GET",
        headers: this.headers(),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
      });
      return {
        ok: response.ok,
        message: response.ok ? "HTTP target reachable" : `HTTP target returned ${response.status}`,
        details: { status: response.status, latencyMs: Date.now() - started },
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const started = Date.now();
    const vars: Record<string, string> = {
      taskId: task.id,
      trial: String(context.trial),
      prompt: task.turns.map((turn) => turn.content).join("\n"),
      turns: JSON.stringify(task.turns.map((turn) => turn.content)),
      baseUrl: context.environment.baseUrl ?? "",
      mcpUrl: context.environment.mcpUrl ?? "",
      cwd: context.environment.cwd ?? "",
    };
    const url = new URL(this.config.request?.path ?? "/", this.config.baseUrl).toString();
    const body = interpolateTemplate(
      this.config.request?.bodyTemplate ?? {
        taskId: task.id,
        trial: context.trial,
        turns: task.turns.map((turn) => turn.content),
        environment: {
          baseUrl: context.environment.baseUrl ?? "",
          mcpUrl: context.environment.mcpUrl ?? "",
          cwd: context.environment.cwd ?? "",
        },
      },
      vars,
    );
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(this.config.timeoutMs ?? 120_000),
    ]);
    const response = await fetch(url, {
      method: this.config.request?.method ?? "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      // Keep plain text.
    }
    const finalOutput = asString(
      getPath(payload, this.config.response?.outputPath) ??
      getPath(payload, "finalOutput") ??
      getPath(payload, "output") ??
      getPath(payload, "content") ??
      text,
    );
    const transcript = messagesFrom(
      getPath(payload, this.config.response?.transcriptPath ?? "transcript") ?? getPath(payload, "messages"),
      finalOutput,
      task,
    );
    const toolCalls = toolCallsFrom(
      getPath(payload, this.config.response?.toolCallsPath ?? "toolCalls") ?? getPath(payload, "tool_calls"),
    );
    const approvals = approvalsFrom(
      getPath(payload, this.config.response?.approvalsPath ?? "approvals") ?? getPath(payload, "approvals"),
    );
    const environmentOutcome = outcomeFrom(
      getPath(payload, this.config.response?.outcomePath ?? "environmentOutcome") ??
      getPath(payload, "environmentOutcome") ??
      getPath(payload, "outcome"),
    );
    const metrics = jsonObject(getPath(payload, this.config.response?.metricsPath) ?? getPath(payload, "metrics") ?? getPath(payload, "usage"));
    const rawTrajectory = getPath(payload, "trajectory");
    const executionMetrics = {
      latencyMs: Date.now() - started,
      turns: task.turns.length,
      // Opaque HTTP endpoints do not expose internal model calls; only trust
      // an explicitly reported metric and otherwise leave it unavailable.
      ...(typeof metrics.modelCalls === "number" ? { modelCalls: metrics.modelCalls } : {}),
      toolCalls: toolCalls.length,
      ...(typeof metrics.totalTokens === "number" ? { totalTokens: metrics.totalTokens } : {}),
      ...(typeof metrics.inputTokens === "number" ? { inputTokens: metrics.inputTokens } : {}),
      ...(typeof metrics.outputTokens === "number" ? { outputTokens: metrics.outputTokens } : {}),
      ...(typeof metrics.cacheReadTokens === "number" ? { cacheReadTokens: metrics.cacheReadTokens } : {}),
      ...(typeof metrics.cacheWriteTokens === "number" ? { cacheWriteTokens: metrics.cacheWriteTokens } : {}),
      ...(typeof metrics.reasoningTokens === "number" ? { reasoningTokens: metrics.reasoningTokens } : {}),
      ...(typeof metrics.costUsd === "number" ? { costUsd: metrics.costUsd } : {}),
      ...(asString(metrics.costSource) ? { costSource: asString(metrics.costSource) } : {}),
    };
    return {
      status: response.ok ? "completed" : "failed",
      finalOutput,
      transcript,
      toolCalls,
      approvals,
      metrics: executionMetrics,
      ...(environmentOutcome ? { environmentOutcome } : {}),
      trajectory: isAtifTrajectory(rawTrajectory)
        ? rawTrajectory
        : buildAtifTrajectory({
            target: this.config,
            task,
            context,
            transcript,
            toolCalls,
            metrics: executionMetrics,
          }),
      ...(!response.ok ? { error: `HTTP target returned ${response.status}` } : {}),
    };
  }
}
