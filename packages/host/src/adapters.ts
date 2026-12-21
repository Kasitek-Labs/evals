import { isIP } from "node:net";
import type {
  CanonicalMessage,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TrialContext,
  TrialExecution,
} from "@kasitek/evals-contracts";
import type {
  HostExecutionAdapter,
  HostExecutionDependencies,
  HostFetchLike,
  HostedHttpTargetConfig,
  HostedNexusTargetConfig,
  HostNetworkAdapter,
  HostNetworkPolicy,
  HostedFixtureTargetConfig,
  HostedTarget,
} from "./types.js";

export class HostTargetExecutionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HostTargetExecutionError";
    this.code = code;
  }
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (isIP(mapped) === 4) return isPrivateIpv4(mapped);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hex) {
      const hi = parseInt(hex[1]!, 16);
      const lo = parseInt(hex[2]!, 16);
      return isPrivateIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255].join("."));
    }
  }
  return false;
}

export function isHostPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateIpv4(address);
  if (version === 6) return isPrivateIpv6(address);
  return true;
}

export function validateHostTargetUrl(
  rawUrl: string,
  policy: Pick<HostNetworkPolicy, "allowHttpTargets" | "allowPrivateTargets">,
): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HostTargetExecutionError("invalid_url", "Target URL is not a valid URL");
  }
  if (url.username || url.password) {
    throw new HostTargetExecutionError("invalid_url", "Target URL must not contain embedded credentials");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && policy.allowHttpTargets)) {
    throw new HostTargetExecutionError("insecure_url", "Target URL must use HTTPS");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    if (!policy.allowPrivateTargets) {
      throw new HostTargetExecutionError("private_destination", "Target destination is not permitted");
    }
  }
  if (isIP(host) && isHostPrivateAddress(host) && !policy.allowPrivateTargets) {
    throw new HostTargetExecutionError("private_destination", "Target destination is not permitted");
  }
  return url;
}

export async function assertHostNetworkAllowed(
  url: URL,
  policy: Pick<HostNetworkPolicy, "allowPrivateTargets">,
  lookupImpl: HostNetworkAdapter["lookup"],
): Promise<void> {
  if (policy.allowPrivateTargets) return;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isHostPrivateAddress(host)) throw new HostTargetExecutionError("private_destination", "Target destination is not permitted");
    return;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookupImpl(host);
  } catch {
    throw new HostTargetExecutionError("dns_failed", "Target host could not be resolved");
  }
  if (addresses.length === 0) throw new HostTargetExecutionError("dns_failed", "Target host could not be resolved");
  for (const entry of addresses) {
    if (isHostPrivateAddress(entry.address)) {
      throw new HostTargetExecutionError("private_destination", "Target destination is not permitted");
    }
  }
}

export function renderHostedRequestTemplate(template: string | undefined, input: string): string {
  const base = template ?? '{"input":"{{input}}"}';
  const escaped = JSON.stringify(input).slice(1, -1);
  return base.replaceAll("{{input}}", escaped);
}

export function readHostedOutputPath(payload: unknown, path: string | undefined): string {
  const targetPath = (path ?? "reply").trim();
  let current: unknown = payload;
  if (targetPath) {
    for (const segment of targetPath.split(".").filter(Boolean)) {
      if (current === null || typeof current !== "object") return missingOutput(targetPath);
      current = (current as Record<string, unknown>)[segment];
      if (current === undefined) return missingOutput(targetPath);
    }
  }
  if (typeof current === "string") return current;
  if (current === null || current === undefined) return missingOutput(targetPath);
  return JSON.stringify(current);
}

function missingOutput(path: string): never {
  throw new HostTargetExecutionError("invalid_response", `Target response did not contain "${path}"`);
}

export interface HostedTargetRunResult {
  actual: string;
  latencyMs: number;
  costUsd: number;
}

async function executeHttpTarget(
  config: HostedHttpTargetConfig,
  input: string,
  deps: HostExecutionDependencies,
  secret?: string,
  signal?: AbortSignal,
): Promise<HostedTargetRunResult> {
  const policy = deps.network.policy;
  const url = validateHostTargetUrl(config.url, policy);
  await assertHostNetworkAllowed(url, policy, deps.network.lookup);
  const method = config.method ?? "POST";
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    ...(config.headers ?? {}),
  };
  if (config.secretRef) {
    const resolved = secret !== undefined ? secret : await deps.credentials.resolve(config.secretRef);
    if (resolved === null) {
      throw new HostTargetExecutionError("secret_unavailable", `Workspace secret "${config.secretRef}" is missing`);
    }
    headers[config.authHeader ?? "authorization"] = `${config.authPrefix ?? "Bearer "}${resolved}`;
  }
  const timeoutMs = Math.min(Math.max(config.timeoutMs ?? 15_000, 500), policy.timeoutMs);
  const started = Date.now();
  let response: Response;
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    response = await deps.network.fetch(url, {
      method,
      headers,
      body: renderHostedRequestTemplate(config.requestTemplate, input),
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
  } catch (error) {
    // Caller-driven cancellation is surfaced verbatim so the trial records the
    // canonical abort error text instead of a timeout/unreachable error.
    if (signal?.aborted) throw error;
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new HostTargetExecutionError("target_timeout", "Target request timed out");
    }
    throw new HostTargetExecutionError("target_unreachable", "Target request failed");
  }
  const latencyMs = Math.max(0, Date.now() - started);
  if (response.status >= 300 && response.status < 400) {
    throw new HostTargetExecutionError("redirect_blocked", "Target redirects are not followed");
  }
  if (!response.ok) {
    throw new HostTargetExecutionError("target_http_error", `HTTP target returned ${response.status}`);
  }
  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    if (config.outputPath) throw new HostTargetExecutionError("invalid_response", "Target response was not valid JSON");
    return { actual: text.slice(0, 10_000), latencyMs, costUsd: 0.001 };
  }
  return { actual: readHostedOutputPath(payload, config.outputPath), latencyMs, costUsd: 0.001 };
}

export async function runHostedTarget(
  target: HostedTarget,
  input: string,
  deps: HostExecutionDependencies,
): Promise<HostedTargetRunResult> {
  if (target.kind === "fixture") return executeFixture(target.config as HostedFixtureTargetConfig, input);
  if (target.kind === "nexus") {
    throw new HostTargetExecutionError(
      "nexus_execution_adapter_required",
      "Nexus targets require a host execution adapter that resolves the authorized connection",
    );
  }
  return executeHttpTarget(target.config as HostedHttpTargetConfig, input, deps);
}

function executeFixture(config: HostedFixtureTargetConfig, input: string): HostedTargetRunResult {
  const configured = config.responses?.[input];
  let actual: string;
  if (typeof configured === "string") actual = configured;
  else if (config.variant === "broken") actual = "This fixture variant intentionally returns an incorrect answer.";
  else actual = "ok";
  return { actual, latencyMs: 0, costUsd: 0 };
}

function capabilitiesForTarget(target: HostedTarget): TargetCapabilities {
  if (target.kind === "fixture") {
    return {
      transcript: true,
      toolCalls: true,
      multiTurn: true,
      mcpEndpoint: true,
      approvals: true,
      cost: true,
      outcomeState: true,
    };
  }
  if (target.kind === "nexus") {
    return {
      transcript: true,
      toolCalls: true,
      multiTurn: true,
      mcpEndpoint: true,
      approvals: true,
      cost: true,
      outcomeState: false,
    };
  }
  return {
    transcript: true,
    toolCalls: true,
    multiTurn: true,
    mcpEndpoint: true,
    approvals: false,
    cost: true,
    outcomeState: false,
  };
}

export function capabilitiesForHostedTarget(target: HostedTarget): TargetCapabilities {
  return capabilitiesForTarget(target);
}

function canonicalTargetConfig(target: HostedTarget): TargetConfig {
  if (target.kind === "fixture") {
    return { id: target.id, title: target.name, adapter: "fixture" };
  }
  if (target.kind === "nexus") {
    const config = target.config as HostedNexusTargetConfig;
    return {
      id: target.id,
      title: target.name,
      adapter: "agent-server",
      baseUrl: config.baseUrl ?? `https://nexus.invalid/${encodeURIComponent(config.connectionId)}`,
      agentId: config.agentId,
      deploymentId: config.deploymentId,
      ...(config.model ? { model: config.model } : {}),
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      options: {
        nexusConnectionId: config.connectionId,
        nexusVersionId: config.versionId,
      },
    };
  }
  const config = target.config as HostedHttpTargetConfig;
  return {
    id: target.id,
    title: target.name,
    adapter: "http-json",
    ...(config.url ? { baseUrl: config.url } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  };
}

export function canonicalTargetForHostedTarget(target: HostedTarget): TargetConfig {
  return canonicalTargetConfig(target);
}

function failedExecution(message: string, latencyMs = 0, status: "failed" | "cancelled" = "failed"): TrialExecution {
  return {
    status,
    finalOutput: "",
    transcript: [],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs, turns: 1, toolCalls: 0, costUsd: 0 },
    error: message,
  };
}

class HostedFixtureTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities: TargetCapabilities;
  constructor(private readonly target: HostedTarget) {
    this.id = target.id;
    this.capabilities = capabilitiesForTarget(target);
  }

  async healthCheck() {
    return { ok: true, message: "fixture target is always available" };
  }

  async runTrial(task: TaskSpec): Promise<TrialExecution> {
    const input = task.turns.map((turn) => turn.content).join("\n");
    const result = executeFixture(this.target.config as HostedFixtureTargetConfig, input);
    const transcript: CanonicalMessage[] = [
      { role: "user", content: input },
      { role: "assistant", content: result.actual },
    ];
    return {
      status: "completed",
      finalOutput: result.actual,
      transcript,
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: 0, turns: task.turns.length, modelCalls: 0, toolCalls: 0, totalTokens: 0, costUsd: 0 },
      environmentOutcome: { state: {}, sideEffects: [] },
    };
  }
}

class HostedHttpTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities: TargetCapabilities;
  constructor(
    private readonly target: HostedTarget,
    private readonly deps: HostExecutionDependencies,
  ) {
    this.id = target.id;
    this.capabilities = capabilitiesForTarget(target);
  }

  async healthCheck() {
    return { ok: true, message: "HTTP target adapter uses the run path for health checks" };
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const input = task.turns.map((turn) => turn.content).join("\n");
    const started = Date.now();
    try {
      const result = await executeHttpTarget(
        this.target.config as HostedHttpTargetConfig,
        input,
        this.deps,
        undefined,
        context.signal,
      );
      const transcript: CanonicalMessage[] = [
        { role: "user", content: input },
        { role: "assistant", content: result.actual },
      ];
      return {
        status: "completed",
        finalOutput: result.actual,
        transcript,
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs: result.latencyMs, turns: task.turns.length, toolCalls: 0, costUsd: result.costUsd },
        environmentOutcome: { state: {}, sideEffects: [] },
      };
    } catch (error) {
      if (context.signal.aborted) {
        return failedExecution(
          error instanceof Error ? error.message : "cancelled",
          Math.max(0, Date.now() - started),
          "cancelled",
        );
      }
      if (error instanceof HostTargetExecutionError) {
        // Match the canonical http-json target's execution error text for HTTP
        // failures so cross-host trial fingerprints stay identical.
        const message = error.code === "target_http_error" ? error.message : `${error.code}: ${error.message}`;
        return failedExecution(message, Math.max(0, Date.now() - started));
      }
      return failedExecution("target_unreachable: Target request failed", Math.max(0, Date.now() - started));
    }
  }
}

export function createHostedTargetAdapter(
  target: HostedTarget,
  deps: HostExecutionDependencies,
): TargetAdapter {
  if (target.kind === "fixture") return new HostedFixtureTargetAdapter(target);
  if (target.kind === "nexus") {
    throw new HostTargetExecutionError(
      "nexus_execution_adapter_required",
      "Nexus targets require a host execution adapter that resolves the authorized connection",
    );
  }
  return new HostedHttpTargetAdapter(target, deps);
}

export const defaultHostExecutionAdapter: HostExecutionAdapter = {
  createTargetAdapter(target, deps) {
    return createHostedTargetAdapter(target, deps);
  },
};

/** Adapter over injected fetch/lookup used by tests and host compositions. */
export function createHostNetworkAdapter(options: {
  policy: HostNetworkPolicy;
  fetch: HostFetchLike;
  lookup: HostNetworkAdapter["lookup"];
}): HostNetworkAdapter {
  return { policy: options.policy, fetch: options.fetch, lookup: options.lookup };
}
