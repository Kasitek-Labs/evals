import { randomUUID } from "node:crypto";
import type {
  CanonicalMessage,
  HealthCheckResult,
  JsonObject,
  JsonValue,
  TargetAdapter,
  TargetCapabilities,
  TaskSpec,
  ToolCallRecord,
  TrialContext,
  TrialExecution,
} from "@kasitek/evals-contracts";

export class AgnoAgentOSError extends Error {
  constructor(
    message: string,
    readonly code = "AGNO_AGENTOS_ERROR",
    readonly status?: number,
  ) {
    super(message);
    this.name = "AgnoAgentOSError";
  }
}

export interface AgnoAgentOSClientOptions {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface AgnoAgentOSDeployAgentInput {
  agentId: string;
  name: string;
  description?: string;
  config: Record<string, unknown>;
  stage?: "draft" | "published";
}

export interface AgnoAgentOSDeployResult {
  agentId: string;
  version?: number;
  deploymentId?: string;
  created: boolean;
  changed: boolean;
  protocol: "components" | "agents";
}

export interface AgnoAgentOSRunInput {
  agentId: string;
  message: string;
  sessionId?: string;
  userId?: string;
  version?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AgnoAgentOSRunResult {
  runId?: string;
  agentId?: string;
  sessionId?: string;
  content: string;
  status: string;
  metrics: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  raw: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

function boundedText(text: string, max = 300): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function redactDeep<T>(value: T, secrets: string[]): T {
  const active = secrets.filter((secret) => secret.length >= 4);
  if (active.length === 0) return value;
  const redact = (input: string): string => active.reduce((out, secret) => out.split(secret).join("[REDACTED]"), input);
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, active)) as T;
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactDeep(entry, active)])) as T;
  }
  return value;
}

function parseJsonRecord(value: unknown): JsonObject {
  if (isRecord(value)) return redactDeep(JSON.parse(JSON.stringify(value)) as JsonObject, []);
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isRecord(parsed)) return parsed as JsonObject;
    } catch {
      // Plain text tool args/results stay as an empty object or raw result.
    }
  }
  return {};
}

function parseToolResult(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as JsonValue;
    } catch {
      return value;
    }
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value) || isRecord(value)) return JSON.parse(JSON.stringify(value)) as JsonValue;
  return String(value);
}

function normalizeRole(role: unknown): CanonicalMessage["role"] {
  return role === "system" || role === "user" || role === "tool" ? role : "assistant";
}

export class AgnoAgentOSClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string>;

  constructor(options: AgnoAgentOSClientOptions) {
    const baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new AgnoAgentOSError("Agno AgentOS baseUrl is not a valid URL", "AGNO_URL_INVALID");
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new AgnoAgentOSError("Agno AgentOS baseUrl must not contain credentials, query or fragment", "AGNO_URL_INVALID");
    }
    this.baseUrl = baseUrl;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.headers = {
      accept: "application/json",
      ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
      ...(options.headers ?? {}),
    };
  }

  private async request(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      timeoutMs?: number;
      signal?: AbortSignal;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ status: number; ok: boolean; payload: unknown; text: string; response: Response }> {
    const timeout = AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    const headers: Record<string, string> = {
      ...this.headers,
      ...(init.body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    };
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, `${this.baseUrl}/`).toString(), {
        method: init.method ?? "GET",
        headers,
        ...(init.body !== undefined
          ? { body: isForm ? init.body as FormData : JSON.stringify(init.body) }
          : {}),
        signal,
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new AgnoAgentOSError(`Agno AgentOS ${path} timed out`, "AGNO_TIMEOUT");
      }
      throw new AgnoAgentOSError(
        `Agno AgentOS ${path} unavailable: ${error instanceof Error ? error.message : String(error)}`,
        "AGNO_UNAVAILABLE",
      );
    }
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      // Keep raw text for non-JSON responses.
    }
    return { status: response.status, ok: response.ok, payload, text, response };
  }

  async health(): Promise<{ ok: boolean; status?: string; instantiatedAt?: string; version?: string; agentCount?: number }> {
    try {
      const health = await this.request("/health");
      const payload = isRecord(health.payload) ? health.payload : {};
      const status = stringValue(payload.status);
      const ok = health.ok && (status === undefined || status === "ok" || status === "healthy");
      if (!ok) return { ok: false, ...(status ? { status } : {}) };
      let agentCount: number | undefined;
      let version = stringValue(payload.version);
      try {
        const agents = await this.listAgents();
        agentCount = agents.length;
        if (!version) {
          const legacyVersion = await this.request("/agents");
          if (isRecord(legacyVersion.payload)) version = stringValue(legacyVersion.payload.version);
        }
      } catch {
        // Health is still useful when listing is unavailable.
      }
      return {
        ok: true,
        ...(status ? { status } : {}),
        ...(stringValue(payload.instantiated_at) ? { instantiatedAt: stringValue(payload.instantiated_at)! } : {}),
        ...(version ? { version } : {}),
        ...(agentCount !== undefined ? { agentCount } : {}),
      };
    } catch {
      return { ok: false };
    }
  }

  async listAgents(): Promise<Array<Record<string, unknown>>> {
    const response = await this.request("/agents");
    if (!response.ok) {
      throw new AgnoAgentOSError(`Agno AgentOS /agents returned HTTP ${response.status}`, "AGNO_LIST_FAILED", response.status);
    }
    const payload = response.payload;
    if (Array.isArray(payload)) return payload.filter(isRecord);
    if (isRecord(payload)) {
      for (const key of ["agents", "data"]) {
        if (Array.isArray(payload[key])) return (payload[key] as unknown[]).filter(isRecord);
      }
    }
    return [];
  }

  async getComponent(agentId: string): Promise<Record<string, unknown> | null> {
    const response = await this.request(`/components/${encodeURIComponent(agentId)}`);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new AgnoAgentOSError(
        `Agno AgentOS GET /components/${agentId} returned HTTP ${response.status}: ${boundedText(response.text)}`,
        "AGNO_COMPONENT_READ_FAILED",
        response.status,
      );
    }
    return isRecord(response.payload) ? response.payload : null;
  }

  async getCurrentConfig(agentId: string): Promise<{ version: number; stage?: string; config: Record<string, unknown> } | null> {
    const response = await this.request(`/components/${encodeURIComponent(agentId)}/configs/current`);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new AgnoAgentOSError(
        `Agno AgentOS GET /components/${agentId}/configs/current returned HTTP ${response.status}: ${boundedText(response.text)}`,
        "AGNO_CONFIG_READ_FAILED",
        response.status,
      );
    }
    const payload = isRecord(response.payload) ? response.payload : {};
    const version = asNumber(payload.version);
    if (version === undefined || !isRecord(payload.config)) return null;
    return {
      version,
      ...(stringValue(payload.stage) ? { stage: stringValue(payload.stage)! } : {}),
      config: payload.config,
    };
  }

  private async deployLegacyAgent(input: AgnoAgentOSDeployAgentInput): Promise<AgnoAgentOSDeployResult> {
    const existingResponse = await this.request("/agents");
    const existingAgents = existingResponse.ok
      ? (() => {
          const payload = existingResponse.payload;
          if (Array.isArray(payload)) return payload.filter(isRecord);
          if (isRecord(payload) && Array.isArray(payload.agents)) return (payload.agents as unknown[]).filter(isRecord);
          return [];
        })()
      : [];
    const current = existingAgents.find((agent) => agent.id === input.agentId || agent.name === input.name);
    if (current) {
      const update = await this.request(`/agents/${encodeURIComponent(String(current.id ?? input.agentId))}`, {
        method: "PUT",
        body: { name: input.name, ...input.config },
      });
      if (!update.ok) {
        throw new AgnoAgentOSError(`Agno AgentOS PUT /agents failed with HTTP ${update.status}`, "AGNO_DEPLOY_FAILED", update.status);
      }
      const payload = isRecord(update.payload) ? update.payload : {};
      return {
        agentId: String(current.id ?? input.agentId),
        deploymentId: stringValue(payload.deployment_id) ?? stringValue(payload.deploymentId),
        created: false,
        changed: true,
        protocol: "agents",
      };
    }
    const created = await this.request("/agents", {
      method: "POST",
      body: { id: input.agentId, name: input.name, ...input.config },
    });
    if (!created.ok) {
      throw new AgnoAgentOSError(`Agno AgentOS POST /agents failed with HTTP ${created.status}`, "AGNO_DEPLOY_FAILED", created.status);
    }
    const payload = isRecord(created.payload) ? created.payload : {};
    const result = isRecord(payload.agent) ? payload.agent : payload;
    return {
      agentId: String(result.id ?? input.agentId),
      deploymentId: stringValue(result.deployment_id) ?? stringValue(result.deploymentId),
      created: true,
      changed: true,
      protocol: "agents",
    };
  }

  async deployAgent(input: AgnoAgentOSDeployAgentInput): Promise<AgnoAgentOSDeployResult> {
    const stage = input.stage ?? "published";
    const existing = await this.getComponent(input.agentId);
    if (!existing) {
      const created = await this.request("/components", {
        method: "POST",
        body: {
          component_id: input.agentId,
          component_type: "agent",
          name: input.name,
          ...(input.description ? { description: input.description } : {}),
          config: input.config,
          stage,
        },
      });
      if (created.ok) {
        const payload = isRecord(created.payload) ? created.payload : {};
        return {
          agentId: String(payload.component_id ?? input.agentId),
          ...(asNumber(payload.current_version) !== undefined ? { version: asNumber(payload.current_version)! } : {}),
          created: true,
          changed: true,
          protocol: "components",
        };
      }
      if (created.status === 404 || created.status === 405 || created.status === 501) {
        return await this.deployLegacyAgent(input);
      }
      throw new AgnoAgentOSError(
        `Agno AgentOS POST /components failed with HTTP ${created.status}: ${boundedText(created.text)}`,
        "AGNO_DEPLOY_FAILED",
        created.status,
      );
    }
    const current = await this.getCurrentConfig(input.agentId);
    const existingName = stringValue(existing.name);
    const existingDescription = typeof existing.description === "string" ? existing.description : "";
    const metadataChanged = (existingName !== undefined && existingName !== input.name)
      || existingDescription !== (input.description ?? "");
    const configChanged = !current || !sameJson(current.config, input.config);
    if (metadataChanged) {
      const patched = await this.request(`/components/${encodeURIComponent(input.agentId)}`, {
        method: "PATCH",
        body: {
          ...(existingName !== undefined && existingName !== input.name ? { name: input.name } : {}),
          ...(existingDescription !== (input.description ?? "") ? { description: input.description ?? "" } : {}),
        },
      });
      if (!patched.ok && patched.status !== 404 && patched.status !== 405) {
        throw new AgnoAgentOSError(
          `Agno AgentOS PATCH /components/${input.agentId} failed with HTTP ${patched.status}: ${boundedText(patched.text)}`,
          "AGNO_DEPLOY_FAILED",
          patched.status,
        );
      }
    }
    if (!configChanged) {
      return {
        agentId: input.agentId,
        ...(current ? { version: current.version } : {}),
        created: false,
        changed: metadataChanged,
        protocol: "components",
      };
    }
    const versioned = await this.request(`/components/${encodeURIComponent(input.agentId)}/configs`, {
      method: "POST",
      body: { config: input.config, stage },
    });
    if (!versioned.ok) {
      if (versioned.status === 404 || versioned.status === 405 || versioned.status === 501) {
        return await this.deployLegacyAgent(input);
      }
      throw new AgnoAgentOSError(
        `Agno AgentOS POST /components/${input.agentId}/configs failed with HTTP ${versioned.status}: ${boundedText(versioned.text)}`,
        "AGNO_DEPLOY_FAILED",
        versioned.status,
      );
    }
    const payload = isRecord(versioned.payload) ? versioned.payload : {};
    return {
      agentId: input.agentId,
      ...(asNumber(payload.version) !== undefined ? { version: asNumber(payload.version)! } : {}),
      created: false,
      changed: true,
      protocol: "components",
    };
  }

  async runAgent(input: AgnoAgentOSRunInput): Promise<AgnoAgentOSRunResult> {
    const form = new FormData();
    form.set("message", input.message);
    form.set("stream", "false");
    if (input.sessionId) form.set("session_id", input.sessionId);
    if (input.userId) form.set("user_id", input.userId);
    if (input.version !== undefined) form.set("version", String(input.version));
    const response = await this.request(`/agents/${encodeURIComponent(input.agentId)}/runs`, {
      method: "POST",
      body: form,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) {
      throw new AgnoAgentOSError(
        `Agno AgentOS run failed with HTTP ${response.status}: ${boundedText(response.text)}`,
        "AGNO_RUN_FAILED",
        response.status,
      );
    }
    const payload = isRecord(response.payload) ? response.payload : {};
    const content = typeof payload.content === "string"
      ? payload.content
      : payload.content === null || payload.content === undefined
        ? ""
        : JSON.stringify(payload.content);
    return {
      ...(stringValue(payload.run_id) ? { runId: stringValue(payload.run_id)! } : {}),
      ...(stringValue(payload.agent_id) ? { agentId: stringValue(payload.agent_id)! } : {}),
      ...(stringValue(payload.session_id) ? { sessionId: stringValue(payload.session_id)! } : {}),
      content,
      status: stringValue(payload.status) ?? "COMPLETED",
      metrics: isRecord(payload.metrics) ? payload.metrics : {},
      messages: Array.isArray(payload.messages) ? payload.messages.filter(isRecord) : [],
      tools: Array.isArray(payload.tools) ? payload.tools.filter(isRecord) : [],
      raw: payload,
    };
  }
}

export interface AgnoAgentOSTargetAdapterOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  agentId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  sessionIdPrefix?: string;
}

function toolCallsFromMessages(messages: Array<Record<string, unknown>>, secrets: string[]): ToolCallRecord[] {
  const results = new Map<string, { result?: unknown; error?: boolean }>();
  for (const message of messages) {
    if (normalizeRole(message.role) === "tool") {
      const id = stringValue(message.tool_call_id);
      if (id) results.set(id, { result: message.content, error: message.tool_call_error === true });
    }
  }
  const toolCalls: ToolCallRecord[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.tool_calls)) continue;
    for (const raw of message.tool_calls) {
      if (!isRecord(raw)) continue;
      const fn = isRecord(raw.function) ? raw.function : {};
      const id = stringValue(raw.id) ?? `call-${toolCalls.length + 1}`;
      const name = stringValue(fn.name) ?? stringValue(raw.name) ?? "unknown";
      const resultEntry = results.get(id);
      const parsedResult = parseToolResult(resultEntry?.result);
      toolCalls.push({
        id,
        name,
        arguments: redactDeep(parseJsonRecord(fn.arguments ?? raw.arguments), secrets),
        ...(parsedResult !== undefined ? { result: redactDeep(parsedResult, secrets) } : {}),
        status: resultEntry?.error || raw.error === true ? "error" : "ok",
      });
    }
  }
  return toolCalls;
}

export class AgnoAgentOSTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities: TargetCapabilities = {
    transcript: true,
    toolCalls: true,
    multiTurn: true,
    mcpEndpoint: false,
    approvals: false,
    cost: true,
    outcomeState: false,
  };
  readonly client: AgnoAgentOSClient;
  private readonly agentId: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly sessionIdPrefix?: string;

  constructor(private readonly options: AgnoAgentOSTargetAdapterOptions) {
    this.id = options.id;
    this.agentId = options.agentId;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.sessionIdPrefix = options.sessionIdPrefix;
    this.client = new AgnoAgentOSClient({
      baseUrl: options.baseUrl,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      timeoutMs: options.timeoutMs ?? 120_000,
    });
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const health = await this.client.health();
    if (!health.ok) return { ok: false, message: "Agno AgentOS health check failed" };
    try {
      const component = await this.client.getComponent(this.agentId);
      if (!component) return { ok: false, message: `Agno agent component ${this.agentId} is not deployed` };
      return {
        ok: true,
        message: "Agno AgentOS and agent component are reachable",
        details: { agentId: this.agentId, ...(health.status ? { status: health.status } : {}) },
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const started = Date.now();
    const input = task.turns.map((turn) => turn.content).join("\n");
    const sessionId = this.sessionIdPrefix
      ? `${this.sessionIdPrefix}:${task.id}:${context.trial}`.slice(0, 160)
      : randomUUID();
    const secrets = this.apiKey ? [this.apiKey] : [];
    try {
      const result = await this.client.runAgent({
        agentId: this.agentId,
        message: input,
        sessionId,
        timeoutMs: this.timeoutMs,
        signal: context.signal,
      });
      const metricsRaw = result.metrics;
      const durationSeconds = asNumber(metricsRaw.duration);
      const latencyMs = durationSeconds !== undefined && durationSeconds >= 0
        ? Math.round(durationSeconds * 1000)
        : Math.max(0, Date.now() - started);
      const transcript: CanonicalMessage[] = result.messages.map((message) => {
        const rawContent = message.content;
        const content = typeof rawContent === "string"
          ? rawContent
          : rawContent === null || rawContent === undefined
            ? ""
            : JSON.stringify(rawContent);
        const name = stringValue(message.name) ?? stringValue(message.tool_name);
        const toolCallId = stringValue(message.tool_call_id);
        return {
          role: normalizeRole(message.role),
          content: redactDeep(content, secrets),
          ...(name ? { name } : {}),
          ...(toolCallId ? { toolCallId } : {}),
        };
      });
      if (!transcript.some((entry) => entry.role === "user")) transcript.unshift({ role: "user", content: input });
      const finalOutput = redactDeep(result.content, secrets);
      if (!transcript.some((entry) => entry.role === "assistant" && entry.content === finalOutput)) {
        transcript.push({ role: "assistant", content: finalOutput });
      }
      const payloadTools = result.tools.length > 0
        ? result.tools.map((entry, index) => {
            const id = stringValue(entry.tool_call_id) ?? `call-${index + 1}`;
            const name = stringValue(entry.tool_name) ?? stringValue(entry.name) ?? "unknown";
            const parsedResult = parseToolResult(entry.result);
            return {
              id,
              name,
              arguments: redactDeep(parseJsonRecord(entry.tool_args ?? entry.arguments), secrets),
              ...(parsedResult !== undefined ? { result: redactDeep(parsedResult, secrets) } : {}),
              status: entry.tool_call_error === true ? "error" as const : "ok" as const,
            };
          })
        : toolCallsFromMessages(result.messages, secrets);
      const toolCalls = payloadTools;
      const modelCallsFromDetail = isRecord(metricsRaw.details) && Array.isArray(metricsRaw.details.model)
        ? metricsRaw.details.model.length
        : undefined;
      const modelCalls = modelCallsFromDetail
        ?? result.messages.filter((message) => normalizeRole(message.role) === "assistant" && isRecord(message.metrics)).length;
      const inputTokens = asNumber(metricsRaw.input_tokens);
      const outputTokens = asNumber(metricsRaw.output_tokens);
      const totalTokens = asNumber(metricsRaw.total_tokens)
        ?? (inputTokens !== undefined || outputTokens !== undefined
          ? (inputTokens ?? 0) + (outputTokens ?? 0)
          : undefined);
      const costUsd = asNumber(metricsRaw.cost);
      const statusUpper = result.status.toUpperCase();
      const cancelled = statusUpper === "CANCELLED" || statusUpper === "CANCELED";
      const completed = statusUpper === "COMPLETED" || statusUpper === "SUCCESS";
      const failed = !completed && !cancelled;
      const userTurns = Math.max(1, result.messages.filter((message) => normalizeRole(message.role) === "user").length);
      return {
        status: cancelled ? "cancelled" : failed ? "failed" : "completed",
        finalOutput,
        transcript,
        toolCalls,
        approvals: [],
        metrics: {
          latencyMs,
          turns: userTurns,
          ...(modelCalls > 0 ? { modelCalls } : {}),
          toolCalls: toolCalls.length,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(costUsd !== undefined ? { costUsd, costSource: "reported" } : {}),
        },
        environmentOutcome: {
          state: {
            agentId: result.agentId ?? this.agentId,
            ...(result.runId ? { runId: result.runId } : {}),
            ...(result.sessionId ?? sessionId ? { sessionId: result.sessionId ?? sessionId } : {}),
            status: result.status,
          },
          sideEffects: [],
        },
        runtimeEvidence: {
          redacted: true,
          provider: "agno-agentos",
          ...(result.runId ? { runId: result.runId } : {}),
          status: result.status,
          toolCalls: toolCalls.length,
        },
        externalExecution: {
          provider: "agno",
          ...(result.sessionId ?? sessionId ? { sessionId: result.sessionId ?? sessionId } : {}),
          ...(result.runId ? { runIds: [result.runId] } : {}),
        },
        ...(failed ? { error: `Agno run ended with status ${result.status}` } : {}),
        ...(cancelled ? { error: "Agno run cancelled" } : {}),
      };
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - started);
      const aborted = context.signal.aborted;
      const timedOut = error instanceof AgnoAgentOSError && error.code === "AGNO_TIMEOUT";
      const message = aborted
        ? "Agno AgentOS invocation cancelled"
        : timedOut
          ? "Agno AgentOS request timed out"
          : `Agno AgentOS invocation failed: ${redactDeep(error instanceof Error ? error.message : String(error), secrets)}`;
      return {
        status: aborted ? "cancelled" : "failed",
        finalOutput: "",
        transcript: [{ role: "user", content: input }],
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs, turns: 1, toolCalls: 0 },
        environmentOutcome: { state: { agentId: this.agentId }, sideEffects: [] },
        error: message,
      };
    }
  }
}
