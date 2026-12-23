import { randomUUID } from "node:crypto";
import type {
  EnvironmentCleanupStatus,
  EnvironmentHostAdapter,
  EnvironmentHostCapabilityReport,
  EnvironmentLeaseRecord,
  EnvironmentObservedIdentity,
  EnvironmentPreparationRequest,
  EnvironmentResourceRecord,
  JsonObject,
} from "@kasitek/evals-contracts";

export class DaytonaSandboxError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "DaytonaSandboxError";
  }
}

export interface DaytonaSandboxAdapterOptions {
  apiKey: string;
  apiBaseUrl?: string;
  toolboxBaseUrl?: string;
  organizationId?: string;
  snapshot?: string;
  runnerId?: string;
  provider?: string;
  /** Adapters this host can execute inside a Daytona sandbox. */
  adapters?: string[];
  lifecycleTimeoutMs?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  defaultCommandTimeoutSeconds?: number;
  maxCommandTimeoutSeconds?: number;
  maxCostUsd?: number;
  /** Default network policy when the environment definition does not specify one. */
  defaultNetwork?: "none" | "approved-only";
  defaultAllowedDomains?: string[];
  /**
   * Omit sandbox-level domainAllowList for approved-only requests so Daytona
   * Tier 1/2 accounts (which reject sandbox-level network overrides) can rely
   * on their organization tier network policy while keeping networkBlockAll.
   */
  useTierNetworkPolicy?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => string;
}

interface DaytonaSandbox {
  id: string;
  state?: string;
  desiredState?: string;
  toolboxProxyUrl?: string;
}

const DEFAULT_API_BASE = "https://app.daytona.io/api";
const DEFAULT_TOOLBOX_BASE = "https://proxy.app.daytona.io/toolbox";

/**
 * Adapters that execute inside a Daytona sandbox via file sync and toolbox commands.
 * Server-hosted runtimes (nexus-agent-server, agno) require an HTTP endpoint and are
 * intentionally excluded until a preview-URL/endpoint contract exists.
 */
export const DAYTONA_SUPPORTED_ADAPTERS = ["codex", "opencode"] as const;

function safeLabelValue(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
}

function isValidDigest(value: string | undefined): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{8,64}$/i.test(value);
}

/**
 * Cloud sandbox host adapter backed by Daytona's Sandboxes + Toolbox HTTP API.
 *
 * Supports ephemeral sandbox spin-up, workspace file sync, bounded command
 * execution with allowlisted network policy, timeout/cost caps, and verified
 * destroy (404/destroyed state) before cleanup is reported as complete.
 */
export class DaytonaSandboxHostAdapter implements EnvironmentHostAdapter {
  readonly id: string;
  readonly provider: string;
  private readonly apiBaseUrl: string;
  private readonly toolboxBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => string;
  private readonly defaultCommandTimeoutSeconds: number;
  private readonly maxCommandTimeoutSeconds: number;
  private readonly lifecycleTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly sandboxToolboxUrls = new Map<string, string>();

  constructor(private readonly options: DaytonaSandboxAdapterOptions) {
    if (!options.apiKey.trim()) throw new DaytonaSandboxError("Daytona apiKey is required", "DAYTONA_API_KEY_MISSING");
    this.id = "daytona-sandbox";
    this.provider = options.provider ?? "daytona";
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    this.toolboxBaseUrl = (options.toolboxBaseUrl ?? DEFAULT_TOOLBOX_BASE).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.defaultCommandTimeoutSeconds = options.defaultCommandTimeoutSeconds ?? 120;
    this.maxCommandTimeoutSeconds = options.maxCommandTimeoutSeconds ?? 600;
    this.lifecycleTimeoutMs = options.lifecycleTimeoutMs ?? 120_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  private headers(json = true): Record<string, string> {
    return {
      authorization: `Bearer ${this.options.apiKey}`,
      ...(json ? { "content-type": "application/json" } : {}),
      ...(this.options.organizationId ? { "x-daytona-organization-id": this.options.organizationId } : {}),
    };
  }

  private async request(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<{ status: number; ok: boolean; payload: JsonObject }> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
        ...init,
        headers: { ...this.headers(!(init.body instanceof FormData)), ...(init.headers as Record<string, string> | undefined) },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      throw new DaytonaSandboxError(
        `Daytona API ${path} unavailable: ${error instanceof Error ? error.message : String(error)}`,
        "DAYTONA_UNAVAILABLE",
      );
    }
    const text = await response.text();
    let payload: JsonObject = {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as JsonObject;
    } catch {
      payload = text ? { text } : {};
    }
    return { status: response.status, ok: response.ok, payload };
  }

  private async toolboxRequest(
    sandbox: DaytonaSandbox,
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<{ status: number; ok: boolean; payload: JsonObject }> {
    const timeout = AbortSignal.timeout(timeoutMs ?? this.requestTimeoutMs);
    const base = this.sandboxToolboxUrls.get(sandbox.id) ?? sandbox.toolboxProxyUrl ?? this.toolboxBaseUrl;
    let response: Response;
    try {
      response = await this.fetchImpl(`${base.replace(/\/+$/, "")}/${encodeURIComponent(sandbox.id)}${path}`, {
        ...init,
        headers: { ...this.headers(!(init.body instanceof FormData)), ...(init.headers as Record<string, string> | undefined) },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      throw new DaytonaSandboxError(
        `Daytona toolbox ${path} unavailable: ${error instanceof Error ? error.message : String(error)}`,
        "DAYTONA_TOOLBOX_UNAVAILABLE",
      );
    }
    const text = await response.text();
    let payload: JsonObject = {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as JsonObject;
    } catch {
      payload = text ? { result: text } : {};
    }
    return { status: response.status, ok: response.ok, payload };
  }

  async discover(): Promise<EnvironmentHostCapabilityReport> {
    return {
      runnerId: this.options.runnerId ?? "daytona-cloud",
      placement: "managed",
      adapters: this.options.adapters ?? [...DAYTONA_SUPPORTED_ADAPTERS],
      lifecycles: ["ephemeral"],
      capabilities: ["container", "file-sync", "network-allowlist", "timeout-cap", "cost-cap", "verified-destroy"],
      available: true,
      resetModes: ["fresh"],
      ...(this.options.snapshot ? { approvedRuntimeRefs: [this.options.snapshot] } : {}),
      maxConcurrency: 4,
      ...(this.options.maxCostUsd !== undefined ? { estimatedCostPerExecutionUsd: this.options.maxCostUsd } : {}),
    };
  }

  /** Ephemeral only: create one Daytona sandbox scoped by lease/scope labels. */
  async prepare(request: EnvironmentPreparationRequest): Promise<{
    endpoint?: { workdir?: string };
    resources: EnvironmentResourceRecord[];
    identity?: EnvironmentObservedIdentity;
  }> {
    if (request.lifecycle !== "ephemeral") {
      throw new DaytonaSandboxError(`Daytona sandbox adapter only provisions ephemeral sandboxes, got ${request.lifecycle}`, "DAYTONA_LIFECYCLE_UNSUPPORTED");
    }
    if (request.runtimeDigest && !isValidDigest(request.runtimeDigest)) {
      throw new DaytonaSandboxError("requested runtimeDigest is not an immutable sha256 digest", "DAYTONA_DIGEST_INVALID");
    }
    const hasExplicitResources =
      request.resourceLimits?.cpu !== undefined ||
      request.resourceLimits?.memoryMb !== undefined ||
      request.resourceLimits?.diskMb !== undefined;
    const snapshot = this.options.snapshot ?? request.runtimeRef ?? (hasExplicitResources ? undefined : "daytona-small");
    if (this.options.snapshot && request.runtimeRef && request.runtimeRef !== this.options.snapshot) {
      throw new DaytonaSandboxError(`requested runtime ${request.runtimeRef} does not match approved Daytona snapshot ${this.options.snapshot}`, "DAYTONA_SNAPSHOT_UNAPPROVED");
    }
    const network = request.network ?? this.options.defaultNetwork ?? "none";
    const allowedDestinations = request.allowedDestinations ?? this.options.defaultAllowedDomains ?? [];
    if (network === "approved-only" && allowedDestinations.length === 0) {
      throw new DaytonaSandboxError("approved-only network mode requires at least one allowed destination", "DAYTONA_NETWORK_ALLOWLIST_REQUIRED");
    }
    const timeoutSeconds = Math.min(
      Math.max(1, request.resourceLimits?.timeoutSeconds ?? Math.round(this.lifecycleTimeoutMs / 1000)),
      86_400,
    );
    const created = await this.request("/sandbox", {
      method: "POST",
      body: JSON.stringify({
        name: `evals-${safeLabelValue(request.scope.scopeId).slice(0, 24)}-${randomUUID().slice(0, 8)}`,
        ...(snapshot ? { snapshot } : {}),
        public: false,
        networkBlockAll: network === "none",
        ...(network === "approved-only" && !this.options.useTierNetworkPolicy
          ? { domainAllowList: allowedDestinations.join(",") }
          : {}),
        labels: {
          "evals.provider": this.provider,
          "evals.workspace": safeLabelValue(request.scope.workspaceId),
          "evals.environment": safeLabelValue(request.scope.environmentId),
          "evals.scope": safeLabelValue(request.scope.scopeId),
          "evals.lease": safeLabelValue(request.lease.id),
        },
        env: {
          EVALS_SCOPE_ID: request.scope.scopeId,
          EVALS_WORKSPACE_ID: request.scope.workspaceId,
          EVALS_ENVIRONMENT_ID: request.scope.environmentId,
          ...(request.runtimeEnv ? { EVALS_RUNTIME_ENV_KEYS: Object.keys(request.runtimeEnv).sort().join(",") } : {}),
          ...(request.runtimeEnv ? request.runtimeEnv : {}),
        },
        autoStopInterval: Math.max(1, Math.ceil(timeoutSeconds / 60)),
        autoDeleteInterval: Math.max(1, Math.ceil(timeoutSeconds / 60)),
        // Daytona rejects explicit resource sizing together with a snapshot.
        ...(!snapshot
          ? {
              ...(request.resourceLimits?.cpu !== undefined ? { cpu: request.resourceLimits.cpu } : {}),
              ...(request.resourceLimits?.memoryMb !== undefined ? { memory: Math.max(1, Math.ceil(request.resourceLimits.memoryMb / 1024)) } : {}),
              ...(request.resourceLimits?.diskMb !== undefined ? { disk: Math.max(1, Math.ceil(request.resourceLimits.diskMb / 1024)) } : {}),
            }
          : {}),
      }),
    }, request.signal);
    if (!created.ok) {
      const detail = JSON.stringify(created.payload).slice(0, 300);
      const hint =
        created.status === 400 && /domainAllowList/i.test(detail)
          ? " (for Daytona Tier 1/2 accounts, set useTierNetworkPolicy: true / DAYTONA_USE_TIER_NETWORK_POLICY=true)"
          : "";
      throw new DaytonaSandboxError(
        `Daytona sandbox creation failed (HTTP ${created.status}): ${detail}${hint}`,
        "DAYTONA_CREATE_FAILED",
      );
    }
    const sandbox = this.parseSandbox(created.payload);
    if (!sandbox.id) throw new DaytonaSandboxError("Daytona did not return a sandbox id", "DAYTONA_RESPONSE_INVALID");
    if (sandbox.toolboxProxyUrl) this.sandboxToolboxUrls.set(sandbox.id, sandbox.toolboxProxyUrl);
    const ready = await this.waitReady(sandbox.id, request.signal);
    if (ready.toolboxProxyUrl) this.sandboxToolboxUrls.set(ready.id, ready.toolboxProxyUrl);
    const workdir = "/home/daytona/workspace";
    const folder = await this.toolboxRequest(
      ready,
      `/files/folder?path=${encodeURIComponent(workdir)}&mode=0755`,
      { method: "POST" },
      request.signal,
    );
    if (!folder.ok && folder.status !== 409) {
      throw new DaytonaSandboxError(
        `Daytona workspace directory creation failed (HTTP ${folder.status}): ${JSON.stringify(folder.payload).slice(0, 300)}`,
        "DAYTONA_WORKDIR_CREATE_FAILED",
      );
    }
    const labels = { "evals.role": "api", ...request.scope.labels };
    const resources: EnvironmentResourceRecord[] = [{
      id: randomUUID(),
      kind: "container",
      provider: this.provider,
      resourceId: ready.id,
      scopeId: request.scope.scopeId,
      owned: true,
      labels,
      createdAt: this.clock(),
      cleanupStatus: "pending",
    }];
    return {
      endpoint: { workdir },
      resources,
      identity: {
        ...(request.runtimeDigest ? { buildDigest: request.runtimeDigest } : {}),
        ...(ready.state ? { buildId: ready.state } : {}),
        unverified: ["sandbox snapshot digest is not asserted by Daytona in this response"],
      },
    };
  }

  private parseSandbox(payload: JsonObject): DaytonaSandbox {
    const nested = payload.sandbox && typeof payload.sandbox === "object" ? payload.sandbox as Record<string, unknown> : payload;
    return {
      id: String(nested.id ?? ""),
      ...(typeof nested.state === "string" ? { state: nested.state } : {}),
      ...(typeof nested.desiredState === "string" ? { desiredState: nested.desiredState } : {}),
      ...(typeof nested.toolboxProxyUrl === "string" ? { toolboxProxyUrl: nested.toolboxProxyUrl } : {}),
    };
  }

  private async waitReady(sandboxId: string, signal?: AbortSignal): Promise<DaytonaSandbox> {
    const started = Date.now();
    let lastState = "unknown";
    while (Date.now() - started <= this.lifecycleTimeoutMs) {
      if (signal?.aborted) throw new DaytonaSandboxError("Daytona readiness wait cancelled", "DAYTONA_CANCELLED");
      const response = await this.request(`/sandbox/${encodeURIComponent(sandboxId)}`, {}, signal);
      if (response.ok) {
        const sandbox = this.parseSandbox(response.payload);
        if (sandbox.state) lastState = sandbox.state;
        if (["started", "running", "ready"].includes((sandbox.state ?? "").toLowerCase())) return { ...sandbox, id: sandboxId };
        if (["error", "failed", "destroyed", "deleted"].includes((sandbox.state ?? "").toLowerCase())) {
          throw new DaytonaSandboxError(`Daytona sandbox entered ${sandbox.state} before readiness`, "DAYTONA_NOT_READY");
        }
      } else if (response.status !== 404) {
        throw new DaytonaSandboxError(`Daytona readiness check failed with HTTP ${response.status}`, "DAYTONA_NOT_READY");
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
    throw new DaytonaSandboxError(`Daytona sandbox ${sandboxId} did not become ready (last state ${lastState})`, "DAYTONA_READY_TIMEOUT");
  }

  async checkReadiness(input: { lease: EnvironmentLeaseRecord; expectedBuildDigest?: string; expectedBuildId?: string; connectionRef?: string; signal?: AbortSignal }): Promise<EnvironmentObservedIdentity> {
    const resource = input.lease.resources.find((entry) => entry.kind === "container" && entry.owned);
    if (!resource) throw new DaytonaSandboxError("lease has no Daytona sandbox resource", "DAYTONA_RESOURCE_MISSING");
    const ready = await this.waitReady(resource.resourceId, input.signal);
    if (ready.toolboxProxyUrl) this.sandboxToolboxUrls.set(ready.id, ready.toolboxProxyUrl);
    return {
      ...(input.expectedBuildDigest ? { buildDigest: input.expectedBuildDigest } : {}),
      ...(ready.state ? { buildId: ready.state } : {}),
      unverified: ["sandbox snapshot digest is not asserted by Daytona in this response"],
    };
  }

  /** Upload a workspace file tree into the sandbox with directory traversal rejected. */
  async syncFiles(input: { sandboxId: string; files: Record<string, string | Uint8Array>; root?: string; signal?: AbortSignal }): Promise<{ uploaded: string[] }> {
    const root = (input.root ?? "/home/daytona/workspace").replace(/\/+$/, "");
    const uploaded: string[] = [];
    for (const [relative, content] of Object.entries(input.files)) {
      if (!relative.trim() || relative.startsWith("/") || relative.includes("..") || relative.includes("\0")) {
        throw new DaytonaSandboxError(`sandbox file path is unsafe: ${relative}`, "DAYTONA_FILE_PATH_UNSAFE");
      }
      const destination = `${root}/${relative}`;
      const form = new FormData();
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      form.append("file", new Blob([bytes], { type: "application/octet-stream" }), relative.split("/").pop() || "file");
      const response = await this.toolboxRequest({ id: input.sandboxId }, `/files/upload-v2?path=${encodeURIComponent(destination)}`, {
        method: "POST",
        body: form,
      }, input.signal);
      if (!response.ok) {
        throw new DaytonaSandboxError(`Daytona file upload failed for ${relative} (HTTP ${response.status})`, "DAYTONA_FILE_UPLOAD_FAILED");
      }
      uploaded.push(relative);
    }
    return { uploaded };
  }

  /** Execute a bounded command in the sandbox and return stdout/stderr/exit code. */
  async execute(input: {
    sandboxId: string;
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    timeoutSeconds?: number;
    signal?: AbortSignal;
  }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
    if (!input.command.trim()) throw new DaytonaSandboxError("command is required", "DAYTONA_COMMAND_INVALID");
    const timeoutSeconds = Math.min(
      Math.max(1, input.timeoutSeconds ?? this.defaultCommandTimeoutSeconds),
      this.maxCommandTimeoutSeconds,
    );
    const response = await this.toolboxRequest(
      { id: input.sandboxId },
      "/process/execute",
      {
        method: "POST",
        body: JSON.stringify({
          command: input.command,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.env ? { envs: input.env } : {}),
          timeout: timeoutSeconds,
        }),
      },
      input.signal,
      Math.max(this.requestTimeoutMs, (timeoutSeconds + 15) * 1000),
    );
    if (response.status === 408 || /timeout/i.test(String(response.payload.error ?? response.payload.code ?? ""))) {
      return { exitCode: 124, stdout: String(response.payload.result ?? ""), stderr: String(response.payload.error ?? "command timed out"), timedOut: true };
    }
    if (!response.ok) {
      throw new DaytonaSandboxError(
        `Daytona command execution failed (HTTP ${response.status}): ${JSON.stringify(response.payload).slice(0, 300)}`,
        "DAYTONA_COMMAND_FAILED",
      );
    }
    const exitCode = Number(response.payload.exitCode ?? response.payload.exit_code ?? 0);
    const stdout = String(response.payload.result ?? response.payload.stdout ?? "");
    const stderr = String(response.payload.stderr ?? "");
    return { exitCode: Number.isFinite(exitCode) ? exitCode : 1, stdout, stderr, timedOut: false };
  }

  async collectEvidence(input: { lease: EnvironmentLeaseRecord }): Promise<JsonObject> {
    const resource = input.lease.resources.find((entry) => entry.kind === "container" && entry.owned);
    let state: string | undefined;
    if (resource) {
      const response = await this.request(`/sandbox/${encodeURIComponent(resource.resourceId)}`).catch(() => null);
      state = response?.ok ? this.parseSandbox(response.payload).state : response?.status === 404 ? "destroyed" : undefined;
    }
    return {
      provider: this.provider,
      runnerId: this.options.runnerId ?? "daytona-cloud",
      sandboxId: resource?.resourceId ?? null,
      state: state ?? null,
      networkPolicy: input.lease.resources.length > 0 ? "recorded-at-create" : "none",
      redacted: true,
    };
  }

  async cleanup(input: { lease: EnvironmentLeaseRecord; resources: EnvironmentResourceRecord[] }): Promise<{
    cleanupStatus: EnvironmentCleanupStatus;
    resources: EnvironmentResourceRecord[];
    failures: string[];
  }> {
    const failures: string[] = [];
    const resources = input.resources.map((resource) => ({ ...resource }));
    for (const resource of resources) {
      if (!resource.owned) {
        resource.cleanupStatus = "not_owned";
        continue;
      }
      if (resource.kind !== "container") {
        resource.cleanupStatus = "cleaned";
        continue;
      }
      let deleted = false;
      try {
        const response = await this.request(`/sandbox/${encodeURIComponent(resource.resourceId)}`, { method: "DELETE" });
        deleted = response.ok || response.status === 404;
        if (!deleted) failures.push(`sandbox ${resource.resourceId} delete failed with HTTP ${response.status}`);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
      // Verify destroy: sandbox must return 404 or a destroyed/deleted desiredState.
      let verified = false;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          const verify = await this.request(`/sandbox/${encodeURIComponent(resource.resourceId)}`);
          if (verify.status === 404) {
            verified = true;
            break;
          }
          const sandbox = this.parseSandbox(verify.payload);
          if (["destroyed", "deleted"].includes((sandbox.desiredState ?? sandbox.state ?? "").toLowerCase())) {
            verified = true;
            break;
          }
        } catch {
          // Retry verification briefly before failing closed.
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(this.pollIntervalMs, 100)));
      }
      if (!verified) failures.push(`sandbox ${resource.resourceId} destroy could not be verified`);
      resource.cleanupStatus = deleted && verified ? "cleaned" : "failed";
      if (!verified) resource.lastError = `sandbox ${resource.resourceId} destroy could not be verified`;
      resource.cleanupAttempts = (resource.cleanupAttempts ?? 0) + 1;
      if (resource.cleanupStatus === "cleaned") this.sandboxToolboxUrls.delete(resource.resourceId);
    }
    return {
      cleanupStatus: failures.length > 0 ? "failed" : "cleaned",
      resources,
      failures,
    };
  }

  async resolveCredentials(input: { lease: EnvironmentLeaseRecord }): Promise<Record<string, string>> {
    return {
      sandboxId: input.lease.resources.find((entry) => entry.kind === "container")?.resourceId ?? "",
    };
  }
}

export function createDaytonaSandboxAdapter(options: DaytonaSandboxAdapterOptions): DaytonaSandboxHostAdapter {
  return new DaytonaSandboxHostAdapter(options);
}
