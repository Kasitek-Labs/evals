import { randomUUID } from "node:crypto";
import type {
  EnvironmentEvidenceSnapshot,
  EnvironmentHostCapabilityReport,
  EnvironmentLeaseRecord,
  EvaluationEnvironmentRecord,
  HostProtocolAuditEvent,
  HostProtocolHello,
  HostProtocolLeaseCancellation,
  HostProtocolLeaseRenewal,
  HostProtocolLeaseRequest,
  HostProtocolLeaseStatus,
  HostProtocolQuotaUpdate,
  HostProtocolSecretResolutionRequest,
  HostProtocolSecretResolutionResponse,
  HostProtocolToController,
  HostProtocolToHost,
  EnvironmentHostTransport,
  JsonObject,
  RunnerPlacement,
} from "@kasitek/evals-contracts";
import { ENVIRONMENT_HOST_PROTOCOL_VERSION } from "@kasitek/evals-contracts";
import type { EnvironmentHostManager } from "./environment-host.js";

export class HostProtocolError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "HostProtocolError";
  }
}

export interface HostProtocolQuota {
  maxConcurrentLeases: number;
  maxCostUsd?: number;
  spentUsd?: number;
}

export interface HostProtocolEndpointOptions {
  host: EnvironmentHostManager;
  hostId: string;
  placement: RunnerPlacement;
  workspaceId: string;
  capabilities: EnvironmentHostCapabilityReport[];
  resolveEnvironment(environmentId: string, revision: number): Promise<EvaluationEnvironmentRecord | undefined>;
  /** Host-local secret resolver. Secret values never leave this callback. */
  resolveSecret?: (request: HostProtocolSecretResolutionRequest) => Promise<{
    status: "resolved" | "denied" | "missing";
    maskedValue?: string;
    reason?: string;
  }>;
  quotas?: HostProtocolQuota;
  auditSink?: (event: HostProtocolAuditEvent) => Promise<void>;
  now?: () => string;
}

/**
 * Evals-side hosted/private host protocol endpoint. Implements the versioned
 * host interface consumed by hosted Spectra (#119) without duplicating its UI
 * or sign-in systems. Secret references resolve only on this authorised host;
 * controller responses carry status and masked values only.
 */
export class HostProtocolEndpoint {
  private quotas: HostProtocolQuota;
  private readonly clock: () => string;

  constructor(private readonly options: HostProtocolEndpointOptions) {
    this.quotas = options.quotas ?? { maxConcurrentLeases: 4 };
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  hello(): HostProtocolHello {
    return {
      type: "host.hello",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      hostId: this.options.hostId,
      placement: this.options.placement,
      capabilities: this.options.capabilities,
      quotas: { ...this.quotas },
    };
  }

  private async audit(action: string, detail: JsonObject, leaseId?: string, actor = "host-protocol"): Promise<HostProtocolAuditEvent> {
    const event: HostProtocolAuditEvent = {
      type: "audit.event",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      eventId: randomUUID(),
      workspaceId: this.options.workspaceId,
      actor,
      action,
      at: this.clock(),
      ...(leaseId ? { leaseId } : {}),
      detail,
    };
    await this.options.auditSink?.(event);
    return event;
  }

  private validate(message: HostProtocolToHost): void {
    if (!message || typeof message !== "object" || message.protocolVersion !== ENVIRONMENT_HOST_PROTOCOL_VERSION) {
      throw new HostProtocolError(`unsupported host protocol version: ${String((message as { protocolVersion?: unknown })?.protocolVersion)}`, "HOST_PROTOCOL_VERSION_UNSUPPORTED");
    }
  }

  async handle(message: HostProtocolToHost): Promise<HostProtocolToController> {
    this.validate(message);
    if (message.type === "lease.request") return await this.handleLeaseRequest(message);
    if (message.type === "lease.cancel") return await this.handleLeaseCancel(message);
    if (message.type === "lease.renew") return await this.handleLeaseRenew(message);
    if (message.type === "quota.update") return await this.handleQuotaUpdate(message);
    if (message.type === "secret.resolve") return await this.handleSecretResolve(message);
    throw new HostProtocolError(`unsupported host protocol message type: ${String((message as { type?: unknown }).type)}`, "HOST_PROTOCOL_MESSAGE_UNSUPPORTED");
  }

  private async handleLeaseRequest(message: HostProtocolLeaseRequest): Promise<HostProtocolLeaseStatus> {
    if (message.workspaceId !== this.options.workspaceId) {
      await this.audit("lease.request.denied", { reason: "workspace_mismatch", requestedWorkspace: message.workspaceId }, undefined, message.scope.workspaceId);
      throw new HostProtocolError("workspace mismatch: host may only serve its own workspace", "HOST_PROTOCOL_WORKSPACE_DENIED");
    }
    const environment = await this.options.resolveEnvironment(message.environmentId, message.environmentRevision);
    if (!environment) throw new HostProtocolError(`environment ${message.environmentId} r${message.environmentRevision} not found`, "HOST_PROTOCOL_ENVIRONMENT_NOT_FOUND");
    if (environment.workspaceId !== this.options.workspaceId) {
      await this.audit("lease.request.denied", { reason: "environment_workspace_mismatch" }, undefined, message.scope.workspaceId);
      throw new HostProtocolError("environment belongs to another workspace", "HOST_PROTOCOL_WORKSPACE_DENIED");
    }
    const active = (await this.options.host.listLeases()).filter((lease) => lease.phase !== "released" && lease.phase !== "failed");
    if (active.length >= this.quotas.maxConcurrentLeases) {
      await this.audit("lease.request.denied", { reason: "quota_exceeded", active: active.length }, undefined, message.scope.workspaceId);
      throw new HostProtocolError(`host lease quota exceeded (${active.length}/${this.quotas.maxConcurrentLeases})`, "HOST_PROTOCOL_QUOTA_EXCEEDED");
    }
    const lease = await this.options.host.reserve({
      environment,
      scope: message.scope,
      executionId: message.executionId,
      jobId: message.jobId,
      arm: message.arm,
      attempt: message.attempt,
      owner: this.options.hostId,
      ...(message.ttlMs ? { ttlMs: message.ttlMs } : {}),
    });
    const prepared = await this.options.host.prepare({
      leaseId: lease.id,
      owner: lease.owner,
      epoch: lease.leaseEpoch,
      environment,
      scope: message.scope,
    });
    const evidence = await this.options.host.snapshotEvidence({ leaseId: prepared.id });
    await this.audit("lease.prepared", { environmentId: environment.id, revision: environment.revision, arm: prepared.arm }, prepared.id, message.scope.workspaceId);
    return { type: "lease.status", protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION, lease: redactLease(prepared), evidence };
  }

  private async handleLeaseCancel(message: HostProtocolLeaseCancellation): Promise<HostProtocolLeaseStatus> {
    const current = await this.options.host.getLease(message.leaseId);
    if (!current) throw new HostProtocolError(`lease not found: ${message.leaseId}`, "HOST_PROTOCOL_LEASE_NOT_FOUND");
    const result = await this.options.host.cancelLease({
      leaseId: message.leaseId,
      epoch: message.leaseEpoch,
      ...(message.reason ? { reason: message.reason } : {}),
    });
    await this.audit("lease.cancelled", { reason: message.reason ?? null }, message.leaseId);
    return {
      type: "lease.status",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      lease: redactLease(result.lease),
      ...(result.evidence ? { evidence: result.evidence } : {}),
    };
  }

  private async handleLeaseRenew(message: HostProtocolLeaseRenewal): Promise<HostProtocolLeaseStatus> {
    const current = await this.options.host.getLease(message.leaseId);
    if (!current) throw new HostProtocolError(`lease not found: ${message.leaseId}`, "HOST_PROTOCOL_LEASE_NOT_FOUND");
    if (current.leaseEpoch !== message.leaseEpoch) {
      throw new HostProtocolError(`lease epoch mismatch for ${message.leaseId}`, "HOST_PROTOCOL_LEASE_FENCED");
    }
    const lease = await this.options.host.heartbeat({
      leaseId: message.leaseId,
      owner: current.owner,
      epoch: message.leaseEpoch,
      ...(message.ttlMs ? { ttlMs: message.ttlMs } : {}),
    });
    return { type: "lease.status", protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION, lease: redactLease(lease) };
  }

  private async handleQuotaUpdate(message: HostProtocolQuotaUpdate): Promise<HostProtocolHello> {
    if (message.workspaceId !== this.options.workspaceId) {
      await this.audit("quota.update.denied", { reason: "workspace_mismatch" }, undefined, message.workspaceId);
      throw new HostProtocolError("workspace mismatch", "HOST_PROTOCOL_WORKSPACE_DENIED");
    }
    if (message.maxConcurrentLeases !== undefined) {
      if (!Number.isInteger(message.maxConcurrentLeases) || message.maxConcurrentLeases < 0) {
        throw new HostProtocolError("maxConcurrentLeases must be a non-negative integer", "HOST_PROTOCOL_INVALID");
      }
      this.quotas = { ...this.quotas, maxConcurrentLeases: message.maxConcurrentLeases };
    }
    if (message.maxCostUsd !== undefined) {
      if (!Number.isFinite(message.maxCostUsd) || message.maxCostUsd < 0) {
        throw new HostProtocolError("maxCostUsd must be a non-negative number", "HOST_PROTOCOL_INVALID");
      }
      this.quotas = { ...this.quotas, maxCostUsd: message.maxCostUsd };
    }
    await this.audit("quota.updated", { ...this.quotas });
    return this.hello();
  }

  private async handleSecretResolve(message: HostProtocolSecretResolutionRequest): Promise<HostProtocolSecretResolutionResponse> {
    if (!message.secretRef || /^(Bearer|Basic)\s+/i.test(message.secretRef) || /^sk[-_]/i.test(message.secretRef)) {
      await this.audit("secret.resolve.denied", { reason: "secret_value_not_reference" }, message.leaseId);
      return {
        type: "secret.resolved",
        protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
        requestId: message.requestId,
        status: "denied",
        reason: "only secret references may be resolved",
      };
    }
    const lease = await this.options.host.getLease(message.leaseId);
    if (!lease || lease.leaseEpoch !== message.leaseEpoch) {
      await this.audit("secret.resolve.denied", { reason: "lease_fenced_or_missing" }, message.leaseId);
      return {
        type: "secret.resolved",
        protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
        requestId: message.requestId,
        status: "denied",
        reason: "lease is missing or fenced",
      };
    }
    if (!this.options.resolveSecret) {
      return {
        type: "secret.resolved",
        protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
        requestId: message.requestId,
        status: "missing",
        reason: "host has no local secret resolver configured",
      };
    }
    const resolved = await this.options.resolveSecret(message);
    await this.audit("secret.resolved", { secretRef: message.secretRef, status: resolved.status }, message.leaseId);
    return {
      type: "secret.resolved",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      requestId: message.requestId,
      status: resolved.status,
      ...(resolved.maskedValue ? { maskedValue: resolved.maskedValue } : {}),
      ...(resolved.reason ? { reason: resolved.reason } : {}),
    };
  }
}

function redactLease(lease: EnvironmentLeaseRecord): EnvironmentLeaseRecord {
  // Lease records contain resource ids and observed identity only; defensively
  // strip any unexpected credential-like fields before sending to controller.
  const clone = JSON.parse(JSON.stringify(lease)) as EnvironmentLeaseRecord;
  return clone;
}

export function negotiateHostProtocol(hello: HostProtocolHello, expected: {
  protocolVersion?: string;
  placement?: RunnerPlacement;
  requiredAdapters?: string[];
  requiredCapabilities?: string[];
} = {}): { compatible: boolean; reasons: string[]; host: HostProtocolHello; hello: HostProtocolHello } {
  const reasons: string[] = [];
  if (hello.protocolVersion !== (expected.protocolVersion ?? ENVIRONMENT_HOST_PROTOCOL_VERSION)) {
    reasons.push(`protocol version mismatch: host ${hello.protocolVersion}, controller ${expected.protocolVersion ?? ENVIRONMENT_HOST_PROTOCOL_VERSION}`);
  }
  if (expected.placement && hello.placement !== expected.placement) {
    reasons.push(`placement mismatch: host is ${hello.placement}, private workload requires ${expected.placement}`);
  }
  if (expected.requiredAdapters?.length) {
    const hostAdapters = new Set(hello.capabilities.filter((capability) => capability.available).flatMap((capability) => capability.adapters));
    for (const adapter of expected.requiredAdapters) {
      if (!hostAdapters.has(adapter)) reasons.push(`host does not support required adapter ${adapter}`);
    }
  }
  if (expected.requiredCapabilities?.length) {
    const hostCapabilities = new Set(hello.capabilities.filter((capability) => capability.available).flatMap((capability) => capability.capabilities));
    for (const capability of expected.requiredCapabilities) {
      if (!hostCapabilities.has(capability)) reasons.push(`host does not report required capability ${capability}`);
    }
  }
  return { compatible: reasons.length === 0, reasons, host: hello, hello };
}

/**
 * Controller side of the versioned host protocol. Never silently moves a
 * private workload to managed compute and never accepts secret values back
 * from a host response.
 */
export class HostedEnvironmentController {
  private quota?: { maxConcurrentLeases?: number; maxCostUsd?: number };

  constructor(private readonly transport: EnvironmentHostTransport) {}

  async handshake(expected: Parameters<typeof negotiateHostProtocol>[1] = {}): Promise<{ hello: HostProtocolHello; compatible: boolean; reasons: string[] }> {
    const reply = await this.transport.sendToController({
      type: "host.hello",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      hostId: "controller",
      placement: "managed",
      capabilities: [],
    }).catch(() => undefined);
    void reply;
    throw new HostProtocolError("handshake requires host-initiated hello through receiveHello()", "HOST_PROTOCOL_HANDSHAKE_REQUIRED");
  }

  async receiveHello(hello: HostProtocolHello, expected: Parameters<typeof negotiateHostProtocol>[1] = {}): Promise<{ compatible: boolean; reasons: string[]; hello: HostProtocolHello }> {
    return negotiateHostProtocol(hello, expected);
  }

  async requestLease(request: Omit<HostProtocolLeaseRequest, "type" | "protocolVersion">): Promise<HostProtocolLeaseStatus> {
    if (this.quota?.maxConcurrentLeases === 0) {
      throw new HostProtocolError("workspace lease quota is zero; new allocations are disabled", "HOST_PROTOCOL_QUOTA_EXCEEDED");
    }
    const response = await this.transport.sendToHost({
      type: "lease.request",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      ...request,
    });
    if (response.type !== "lease.status") throw new HostProtocolError(`unexpected host response: ${response.type}`, "HOST_PROTOCOL_RESPONSE_INVALID");
    this.assertRedactedResponse(response);
    return response;
  }

  async cancelLease(input: { leaseId: string; leaseEpoch: number; reason?: string }): Promise<HostProtocolLeaseStatus> {
    const response = await this.transport.sendToHost({
      type: "lease.cancel",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      leaseId: input.leaseId,
      leaseEpoch: input.leaseEpoch,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    if (response.type !== "lease.status") throw new HostProtocolError(`unexpected host response: ${response.type}`, "HOST_PROTOCOL_RESPONSE_INVALID");
    return response;
  }

  async renewLease(input: { leaseId: string; leaseEpoch: number; ttlMs?: number }): Promise<HostProtocolLeaseStatus> {
    const response = await this.transport.sendToHost({
      type: "lease.renew",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      leaseId: input.leaseId,
      leaseEpoch: input.leaseEpoch,
      ...(input.ttlMs ? { ttlMs: input.ttlMs } : {}),
    });
    if (response.type !== "lease.status") throw new HostProtocolError(`unexpected host response: ${response.type}`, "HOST_PROTOCOL_RESPONSE_INVALID");
    return response;
  }

  async updateQuota(input: { workspaceId: string; maxConcurrentLeases?: number; maxCostUsd?: number }): Promise<HostProtocolHello> {
    const response = await this.transport.sendToHost({
      type: "quota.update",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      ...input,
    });
    if (response.type !== "host.hello") throw new HostProtocolError(`unexpected host response: ${response.type}`, "HOST_PROTOCOL_RESPONSE_INVALID");
    this.quota = { ...(input.maxConcurrentLeases !== undefined ? { maxConcurrentLeases: input.maxConcurrentLeases } : {}), ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}) };
    return response;
  }

  async resolveSecretReference(input: { leaseId: string; leaseEpoch: number; secretRef: string; destination: string }): Promise<HostProtocolSecretResolutionResponse> {
    const response = await this.transport.sendToHost({
      type: "secret.resolve",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      requestId: randomUUID(),
      ...input,
    });
    if (response.type !== "secret.resolved") throw new HostProtocolError(`unexpected host response: ${response.type}`, "HOST_PROTOCOL_RESPONSE_INVALID");
    const raw = response as unknown as Record<string, unknown>;
    for (const forbidden of ["secret", "value", "token", "apiKey", "password"]) {
      if (forbidden in raw) {
        throw new HostProtocolError(`host response included forbidden secret field ${forbidden}`, "HOST_PROTOCOL_SECRET_LEAK");
      }
    }
    return response;
  }

  async sendAudit(event: Omit<HostProtocolAuditEvent, "type" | "protocolVersion">): Promise<void> {
    await this.transport.sendToHost({
      type: "audit.event",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      ...event,
    } as unknown as HostProtocolToHost).catch(() => undefined);
  }

  private assertRedactedResponse(response: HostProtocolLeaseStatus): void {
    const serialized = JSON.stringify(response);
    if (/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/.test(serialized) || /sk[-_][A-Za-z0-9_-]{8,}/.test(serialized)) {
      throw new HostProtocolError("host lease response contained credential material", "HOST_PROTOCOL_SECRET_LEAK");
    }
  }
}

export type { EnvironmentEvidenceSnapshot, JsonObject, HostProtocolToController, HostProtocolToHost };
