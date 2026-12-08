import type {
  ApprovalRecord,
  CanonicalMessage,
  JsonObject,
  JsonValue,
  ToolCallRecord,
  TrajectoryStep,
  TrialMetrics,
} from "./index.js";

export const ATIF_SCHEMA_VERSION = "ATIF-v1.8" as const;

export type AtifStepSource = "system" | "user" | "agent";

export interface AtifAgent {
  name: string;
  version?: string;
  model_name?: string;
  tool_definitions?: JsonObject[];
  extra?: JsonObject;
}

export interface AtifToolCall {
  tool_call_id: string;
  function_name: string;
  arguments: JsonObject;
  extra?: JsonObject;
}

export interface AtifSubagentTrajectoryRef {
  session_id: string;
  trajectory_id?: string;
  trajectory_path?: string;
  extra?: JsonObject;
}

export interface AtifObservationResult {
  source_call_id?: string;
  content: string | JsonValue;
  subagent_trajectory_ref?: AtifSubagentTrajectoryRef[];
  extra?: JsonObject;
}

export interface AtifObservation {
  results: AtifObservationResult[];
}

export interface AtifStepMetrics {
  prompt_tokens?: number;
  completion_tokens?: number;
  cached_tokens?: number;
  cost_usd?: number;
  extra?: JsonObject;
}

export interface AtifStep {
  step_id: number;
  source: AtifStepSource;
  timestamp?: string;
  message?: string;
  model_name?: string;
  reasoning_content?: string;
  reasoning_effort?: string | number;
  tool_calls?: AtifToolCall[];
  observation?: AtifObservation;
  metrics?: AtifStepMetrics;
  extra?: JsonObject;
}

export interface AtifFinalMetrics {
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  total_cached_tokens?: number;
  total_cost_usd?: number;
  total_steps?: number;
  extra?: JsonObject;
}

export interface AtifTrajectory {
  schema_version: typeof ATIF_SCHEMA_VERSION | `ATIF-v${string}`;
  session_id?: string;
  trajectory_id?: string;
  agent: AtifAgent;
  steps: AtifStep[];
  notes?: string;
  final_metrics?: AtifFinalMetrics;
  subagent_trajectories?: AtifTrajectory[];
  continued_trajectory_ref?: string;
  extra?: JsonObject;
}

export interface AtifValidationIssue {
  path: string;
  message: string;
}

export function isAtifTrajectory(value: unknown): value is AtifTrajectory {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.schema_version === "string" &&
    candidate.schema_version.startsWith("ATIF-v") &&
    Boolean(candidate.agent && typeof candidate.agent === "object" && !Array.isArray(candidate.agent)) &&
    Array.isArray(candidate.steps)
  );
}

export function validateAtifTrajectory(value: unknown): AtifValidationIssue[] {
  const issues: AtifValidationIssue[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [{ path: "$", message: "trajectory must be a JSON object" }];
  }
  const doc = value as Record<string, unknown>;
  if (typeof doc.schema_version !== "string" || !/^ATIF-v\d+\.\d+$/.test(doc.schema_version)) {
    issues.push({ path: "$.schema_version", message: "must match ATIF-v<major>.<minor>" });
  }
  const agent = doc.agent as Record<string, unknown> | undefined;
  if (!agent || typeof agent !== "object" || Array.isArray(agent) || typeof agent.name !== "string" || !agent.name.trim()) {
    issues.push({ path: "$.agent.name", message: "agent.name must be a non-empty string" });
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    issues.push({ path: "$.steps", message: "steps must be a non-empty array" });
    return issues;
  }
  const validSources = new Set(["system", "user", "agent"]);
  for (let index = 0; index < doc.steps.length; index += 1) {
    const step = doc.steps[index] as Record<string, unknown> | undefined;
    const prefix = `$.steps[${index}]`;
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      issues.push({ path: prefix, message: "step must be an object" });
      continue;
    }
    const expectedId = index + 1;
    if (step.step_id !== expectedId) {
      issues.push({ path: `${prefix}.step_id`, message: `expected sequential step_id ${expectedId}, got ${String(step.step_id)}` });
    }
    if (typeof step.source !== "string" || !validSources.has(step.source)) {
      issues.push({ path: `${prefix}.source`, message: "source must be system, user, or agent" });
    }
    if (step.source !== "agent") {
      if (step.tool_calls !== undefined) {
        issues.push({ path: `${prefix}.tool_calls`, message: "tool_calls is only valid on agent steps" });
      }
      if (step.reasoning_content !== undefined) {
        issues.push({ path: `${prefix}.reasoning_content`, message: "reasoning_content is only valid on agent steps" });
      }
    }
    const callIds = new Set<string>();
    if (step.tool_calls !== undefined) {
      if (!Array.isArray(step.tool_calls)) {
        issues.push({ path: `${prefix}.tool_calls`, message: "tool_calls must be an array" });
      } else {
        for (let callIndex = 0; callIndex < step.tool_calls.length; callIndex += 1) {
          const call = step.tool_calls[callIndex] as Record<string, unknown> | undefined;
          const callPrefix = `${prefix}.tool_calls[${callIndex}]`;
          if (!call || typeof call !== "object" || Array.isArray(call)) {
            issues.push({ path: callPrefix, message: "tool call must be an object" });
            continue;
          }
          if (typeof call.tool_call_id !== "string" || !call.tool_call_id) {
            issues.push({ path: `${callPrefix}.tool_call_id`, message: "tool_call_id must be a non-empty string" });
          } else {
            callIds.add(call.tool_call_id);
          }
          if (typeof call.function_name !== "string" || !call.function_name) {
            issues.push({ path: `${callPrefix}.function_name`, message: "function_name must be a non-empty string" });
          }
          if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
            issues.push({ path: `${callPrefix}.arguments`, message: "arguments must be a JSON object" });
          }
        }
      }
    }
    if (step.observation !== undefined) {
      const obs = step.observation as Record<string, unknown> | undefined;
      if (!obs || typeof obs !== "object" || Array.isArray(obs) || !Array.isArray(obs.results)) {
        issues.push({ path: `${prefix}.observation.results`, message: "observation.results must be an array" });
      } else {
        for (let resIndex = 0; resIndex < obs.results.length; resIndex += 1) {
          const res = obs.results[resIndex] as Record<string, unknown> | undefined;
          const resPrefix = `${prefix}.observation.results[${resIndex}]`;
          if (!res || typeof res !== "object" || Array.isArray(res)) {
            issues.push({ path: resPrefix, message: "observation result must be an object" });
            continue;
          }
          if (res.source_call_id !== undefined) {
            if (typeof res.source_call_id !== "string" || (callIds.size > 0 && !callIds.has(res.source_call_id))) {
              issues.push({ path: `${resPrefix}.source_call_id`, message: `source_call_id ${String(res.source_call_id)} does not match a tool_call_id in this step` });
            }
          }
        }
      }
    }
  }
  return issues;
}

export function serializeObservationContent(value: JsonValue | undefined): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export function atifFinalMetricsFrom(
  steps: readonly AtifStep[],
  metrics?: Partial<TrialMetrics>,
): AtifFinalMetrics {
  let prompt = 0;
  let completion = 0;
  let cached = 0;
  let cost = 0;
  let sawPrompt = false;
  let sawCompletion = false;
  let sawCached = false;
  let sawCost = false;
  for (const step of steps) {
    if (!step.metrics) continue;
    if (typeof step.metrics.prompt_tokens === "number") {
      prompt += step.metrics.prompt_tokens;
      sawPrompt = true;
    }
    if (typeof step.metrics.completion_tokens === "number") {
      completion += step.metrics.completion_tokens;
      sawCompletion = true;
    }
    if (typeof step.metrics.cached_tokens === "number") {
      cached += step.metrics.cached_tokens;
      sawCached = true;
    }
    if (typeof step.metrics.cost_usd === "number") {
      cost += step.metrics.cost_usd;
      sawCost = true;
    }
  }
  const totalPrompt = sawPrompt ? prompt : metrics?.inputTokens;
  const totalCompletion = sawCompletion ? completion : metrics?.outputTokens;
  const totalCost = sawCost ? cost : metrics?.costUsd;
  const extra: JsonObject = {};
  if (typeof metrics?.latencyMs === "number") extra.latency_ms = metrics.latencyMs;
  if (typeof metrics?.totalTokens === "number") extra.total_tokens = metrics.totalTokens;
  if (typeof metrics?.modelCalls === "number") extra.model_calls = metrics.modelCalls;
  if (typeof metrics?.toolCalls === "number") extra.tool_calls = metrics.toolCalls;
  return {
    ...(typeof totalPrompt === "number" ? { total_prompt_tokens: totalPrompt } : {}),
    ...(typeof totalCompletion === "number" ? { total_completion_tokens: totalCompletion } : {}),
    ...(sawCached ? { total_cached_tokens: cached } : {}),
    ...(typeof totalCost === "number" ? { total_cost_usd: totalCost } : {}),
    total_steps: steps.length,
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

export interface NormalizeAtifOptions {
  agent?: Partial<AtifAgent>;
  sessionId?: string;
  trajectoryId?: string;
  transcript?: readonly CanonicalMessage[];
  toolCalls?: readonly ToolCallRecord[];
  approvals?: readonly ApprovalRecord[];
  metrics?: Partial<TrialMetrics>;
  legacySteps?: readonly TrajectoryStep[];
}

export function normalizeToAtifTrajectory(
  trajectory: AtifTrajectory | readonly TrajectoryStep[] | undefined,
  options: NormalizeAtifOptions = {},
): AtifTrajectory {
  if (isAtifTrajectory(trajectory)) return trajectory;

  const agent: AtifAgent = {
    name: options.agent?.name || "agent",
    ...(options.agent?.version ? { version: options.agent.version } : {}),
    ...(options.agent?.model_name ? { model_name: options.agent.model_name } : {}),
    ...(options.agent?.tool_definitions ? { tool_definitions: options.agent.tool_definitions } : {}),
    ...(options.agent?.extra ? { extra: options.agent.extra } : {}),
  };

  const legacy = Array.isArray(trajectory) ? trajectory : options.legacySteps;
  const steps: AtifStep[] = [];

  if (legacy && legacy.length > 0) {
    let currentAgent: AtifStep | null = null;
    const flushAgent = () => {
      if (!currentAgent) return;
      if (
        currentAgent.message ||
        currentAgent.tool_calls?.length ||
        currentAgent.observation?.results.length ||
        currentAgent.reasoning_content ||
        currentAgent.extra
      ) {
        steps.push(currentAgent);
      }
      currentAgent = null;
    };
    const ensureAgent = (timestamp?: string): AtifStep => {
      if (!currentAgent) {
        currentAgent = {
          step_id: 0,
          source: "agent",
          ...(timestamp ? { timestamp } : {}),
          ...(agent.model_name ? { model_name: agent.model_name } : {}),
        };
      }
      return currentAgent;
    };

    for (const item of legacy) {
      if (item.type === "message") {
        if (item.role === "user" || item.role === "system") {
          flushAgent();
          steps.push({
            step_id: 0,
            source: item.role,
            ...(item.at ? { timestamp: item.at } : {}),
            message: item.content ?? "",
          });
        } else if (item.role === "assistant") {
          const active = currentAgent as AtifStep | null;
          if (active && (active.tool_calls?.length || active.message)) {
            flushAgent();
          }
          const step = ensureAgent(item.at);
          step.message = item.content ?? "";
          flushAgent();
        } else if (item.role === "tool") {
          const step = ensureAgent(item.at);
          step.observation ??= { results: [] };
          step.observation.results.push({
            ...(item.callId ? { source_call_id: item.callId } : {}),
            content: item.content ?? "",
          });
        }
      } else if (item.type === "model_call") {
        flushAgent();
        ensureAgent(item.at);
      } else if (item.type === "tool_call") {
        const step = ensureAgent(item.at);
        const callId = item.callId || `call_${(step.tool_calls?.length ?? 0) + 1}`;
        step.tool_calls ??= [];
        step.tool_calls.push({
          tool_call_id: callId,
          function_name: item.name || "tool",
          arguments: item.arguments ?? {},
        });
        if (item.result !== undefined || item.status) {
          step.observation ??= { results: [] };
          step.observation.results.push({
            source_call_id: callId,
            content: item.result !== undefined ? serializeObservationContent(item.result) : "",
            ...(item.status ? { extra: { status: item.status } } : {}),
          });
        }
      } else if (item.type === "approval") {
        const step = ensureAgent(item.at);
        step.observation ??= { results: [] };
        step.observation.results.push({
          content: `Approval ${item.status ?? "event"} for ${item.name ?? "tool"}`,
          extra: {
            kind: "approval",
            tool_name: item.name ?? "tool",
            ...(item.status ? { decision: item.status } : {}),
            ...(item.arguments ? { arguments: item.arguments } : {}),
          },
        });
      } else if (item.type === "error") {
        const step = ensureAgent(item.at);
        step.observation ??= { results: [] };
        step.observation.results.push({
          content: item.content ?? "error",
          extra: { status: "error" },
        });
      }
    }
    flushAgent();
  } else {
    const transcript = options.transcript ?? [];
    const toolCalls = options.toolCalls ?? [];
    const approvals = options.approvals ?? [];
    const attachedCallIds = new Set<string>();

    for (const message of transcript) {
      if (message.role === "system" || message.role === "user") {
        steps.push({
          step_id: 0,
          source: message.role,
          message: message.content,
        });
      } else if (message.role === "assistant") {
        const calls = message.toolCalls ?? [];
        const step: AtifStep = {
          step_id: 0,
          source: "agent",
          ...(agent.model_name ? { model_name: agent.model_name } : {}),
          ...(message.content ? { message: message.content } : {}),
        };
        if (calls.length > 0) {
          step.tool_calls = calls.map((call) => {
            attachedCallIds.add(call.id);
            return {
              tool_call_id: call.id,
              function_name: call.name,
              arguments: call.arguments,
            };
          });
          step.observation = {
            results: calls.map((call) => ({
              source_call_id: call.id,
              content: call.result !== undefined ? serializeObservationContent(call.result) : "",
              ...(call.status ? { extra: { status: call.status } } : {}),
            })),
          };
        }
        steps.push(step);
      }
    }

    const remainingCalls = toolCalls.filter((call) => !attachedCallIds.has(call.id));
    if (remainingCalls.length > 0) {
      const insertAt = steps.length > 0 && steps[steps.length - 1]?.source === "agent"
        ? steps.length - 1
        : steps.length;
      const toolStep: AtifStep = {
        step_id: 0,
        source: "agent",
        ...(agent.model_name ? { model_name: agent.model_name } : {}),
        tool_calls: remainingCalls.map((call) => ({
          tool_call_id: call.id,
          function_name: call.name,
          arguments: call.arguments,
        })),
        observation: {
          results: remainingCalls.map((call) => ({
            source_call_id: call.id,
            content: call.result !== undefined ? serializeObservationContent(call.result) : "",
            ...(call.status ? { extra: { status: call.status } } : {}),
          })),
        },
      };
      steps.splice(insertAt, 0, toolStep);
    }

    if (approvals.length > 0) {
      const lastAgent = [...steps].reverse().find((step) => step.source === "agent");
      const targetStep: AtifStep = lastAgent ?? {
        step_id: 0,
        source: "agent",
        ...(agent.model_name ? { model_name: agent.model_name } : {}),
      };
      targetStep.observation ??= { results: [] };
      for (const approval of approvals) {
        targetStep.observation.results.push({
          content: `Approval ${approval.decision} for ${approval.toolName}`,
          extra: {
            kind: "approval",
            tool_name: approval.toolName,
            decision: approval.decision,
            ...(approval.id ? { approval_id: approval.id } : {}),
            ...(approval.arguments ? { arguments: approval.arguments } : {}),
          },
        });
      }
      if (!lastAgent) steps.push(targetStep);
    }
  }

  if (steps.length === 0) {
    steps.push({
      step_id: 1,
      source: "agent",
      ...(agent.model_name ? { model_name: agent.model_name } : {}),
      message: "",
    });
  } else {
    steps.forEach((step, index) => {
      step.step_id = index + 1;
    });
  }

  return {
    schema_version: ATIF_SCHEMA_VERSION,
    ...(options.sessionId ? { session_id: options.sessionId } : {}),
    ...(options.trajectoryId ? { trajectory_id: options.trajectoryId } : {}),
    agent,
    steps,
    final_metrics: atifFinalMetricsFrom(steps, options.metrics),
  };
}
