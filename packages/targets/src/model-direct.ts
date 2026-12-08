import type {
  CanonicalMessage,
  HealthCheckResult,
  JsonObject,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TrialContext,
  TrialExecution,
} from "@kasitek/evals-contracts";
import { asString, getPath, jsonObject } from "./template.js";
import { buildAtifTrajectory } from "./trajectory.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: false,
  multiTurn: true,
  mcpEndpoint: false,
  approvals: false,
  cost: true,
};

export class ModelDirectTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities = capabilities;

  constructor(private readonly config: TargetConfig) {
    this.id = config.id;
  }

  private endpoint(path: string): string {
    const base = this.config.baseUrl!.endsWith("/") ? this.config.baseUrl! : `${this.config.baseUrl!}/`;
    return new URL(path, base).toString();
  }

  private headers(): Record<string, string> {
    if (this.config.provider === "anthropic") {
      return {
        "content-type": "application/json",
        "x-api-key": this.config.apiKey ?? "",
        "anthropic-version": "2023-06-01",
        ...(this.config.headers ?? {}),
      };
    }
    return {
      "content-type": "application/json",
      ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
      ...(this.config.headers ?? {}),
    };
  }

  async healthCheck(): Promise<HealthCheckResult> {
    try {
      const response = await fetch(this.endpoint("models"), {
        headers: this.headers(),
        signal: AbortSignal.timeout(10_000),
      });
      return { ok: response.ok, message: response.ok ? "model provider reachable" : `provider returned ${response.status}` };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const started = Date.now();
    const messages = task.turns.map((turn) => ({ role: "user" as const, content: turn.content }));
    const anthropic = this.config.provider === "anthropic";
    const endpoint = this.endpoint(anthropic ? "messages" : "chat/completions");
    const body = anthropic
      ? { model: this.config.model, max_tokens: 4096, messages }
      : { model: this.config.model, messages };
    const response = await fetch(endpoint, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(this.config.timeoutMs ?? 120_000)]),
    });
    const payload = jsonObject(await response.json().catch(() => ({})));
    if (!response.ok) {
      return {
        status: "failed",
        finalOutput: "",
        transcript: messages.map((message) => ({ role: message.role, content: message.content })),
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs: Date.now() - started, turns: task.turns.length, toolCalls: 0 },
        error: asString(getPath(payload, "error.message")) || `provider returned ${response.status}`,
      };
    }
    const content = anthropic
      ? Array.isArray(payload.content)
        ? (payload.content as JsonObject[]).map((block) => asString(block.text)).join("")
        : asString(payload.content)
      : asString(getPath(payload, "choices.0.message.content"));
    const inputTokens = anthropic ? Number((payload.usage && (payload.usage as JsonObject).input_tokens) ?? 0) : Number(getPath(payload, "usage.prompt_tokens") ?? 0);
    const outputTokens = anthropic ? Number((payload.usage && (payload.usage as JsonObject).output_tokens) ?? 0) : Number(getPath(payload, "usage.completion_tokens") ?? 0);
    const cost = (inputTokens / 1_000_000) * (this.config.pricing?.inputPerMillion ?? 0) +
      (outputTokens / 1_000_000) * (this.config.pricing?.outputPerMillion ?? 0) +
      (this.config.pricing?.perRequest ?? 0);
    const transcript: CanonicalMessage[] = [
      ...messages.map((message) => ({ role: message.role, content: message.content })),
      { role: "assistant", content },
    ];
    const metrics = {
      latencyMs: Date.now() - started,
      turns: task.turns.length,
      modelCalls: 1,
      toolCalls: 0,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd: cost,
    };
    return {
      status: "completed",
      finalOutput: content,
      transcript,
      toolCalls: [],
      approvals: [],
      metrics,
      environmentOutcome: { state: {}, sideEffects: [] },
      trajectory: buildAtifTrajectory({
        target: this.config,
        task,
        context,
        transcript,
        toolCalls: [],
        metrics,
      }),
    };
  }
}
