import { randomUUID } from "node:crypto";
import type {
  EnvironmentArm,
  EnvironmentDerivedScope,
  EnvironmentEvidenceSnapshot,
  EnvironmentHostAdapter,
  EnvironmentHostCapabilityReport,
  EnvironmentLeaseRecord,
  EnvironmentPreparationRequest,
  EnvironmentQuarantineRecord,
  EnvironmentResourceRecord,
  EvaluationEnvironmentRecord,
  EvaluationHostCapability,
  JsonObject,
} from "@kasitek/evals-contracts";
import { sha256Json } from "./provenance.js";
import type { EvalStore } from "./store/types.js";
import { resolveWorkspaceConnectionForExecution, type WorkspaceConnectionActor } from "./workspace-connections.js";

export class EnvironmentHostError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "EnvironmentHostError";
  }
}

export class EnvironmentLeaseFencedError extends Error {
  readonly code = "ENVIRONMENT_LEASE_FENCED";
  constructor(leaseId: string, epoch: number, currentEpoch: number) {
    super(`environment lease ${leaseId} fenced: epoch ${epoch} is not current (current ${currentEpoch})`);
    this.name = "EnvironmentLeaseFencedError";
  }
}

export interface EnvironmentHostManagerOptions {
  store: EvalStore;
  adapters: EnvironmentHostAdapter[];
  workspaceId: string;
  owner: string;
  runnerId?: string;
  now?: () => string;
  leaseTtlMs?: number;
}

export interface ReserveEnvironmentLeaseInput {
  environment: EvaluationEnvironmentRecord;
  scope: EnvironmentDerivedScope;
  executionId: string;
  jobId: string;
  arm: EnvironmentArm;
  attempt: number;
  owner?: string;
  ttlMs?: number;
}

export interface EnvironmentHostInventory {
  activeLeases: number;
  totalLeases: number;
  resources: Array<EnvironmentResourceRecord & { leaseId: string; provider: string }>;
  leakedResources: Array<EnvironmentResourceRecord & { leaseId: string }>;
  quarantines: EnvironmentQuarantineRecord[];
}

/**
 * Host lifecycle orchestration: capability discovery, reservation, prepare,
 * readiness, invoke fences, evidence snapshot, release and reconciliation.
 * Persists lease owner/expiry/heartbeat/epoch/resources/cleanup status.
 */
export class EnvironmentHostManager {
  private readonly store: EvalStore;
  private readonly adapters: EnvironmentHostAdapter[];
  private readonly workspaceId: string;
  private readonly defaultOwner: string;
  private readonly clock: () => string;
  private readonly defaultTtlMs: number;
  private readonly runnerId: string;
  private readonly pinnedRunnerId?: string;

  constructor(options: EnvironmentHostManagerOptions) {
    this.store = options.store;
    this.adapters = options.adapters;
    this.workspaceId = options.workspaceId;
    this.defaultOwner = options.owner;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.defaultTtlMs = options.leaseTtlMs ?? 60_000;
    this.pinnedRunnerId = options.runnerId;
    this.runnerId = options.runnerId ?? "local-runner";
  }

  private adapterFor(provider: string, adapterId: string): EnvironmentHostAdapter {
    const explicit = this.adapters.find((entry) => entry.provider === provider || entry.id === provider);
    if (explicit) return explicit;
    const byRuntime = this.adapters.find((entry) => entry.id === adapterId || entry.provider === adapterId);
    if (byRuntime) return byRuntime;
    if (this.adapters.length === 1) return this.adapters[0]!;
    throw new EnvironmentHostError(`no environment host adapter for provider ${provider} / adapter ${adapterId}`, "ENV_HOST_ADAPTER_MISSING");
  }

  private async selectAdapter(
    requestedProvider: string | undefined,
    adapterId: string,
    lifecycle: "connected" | "ephemeral" | "persistent",
  ): Promise<{ adapter: EnvironmentHostAdapter; capabilities: EnvironmentHostCapabilityReport }> {
    if (requestedProvider) {
      const adapter = this.adapterFor(requestedProvider, adapterId);
      return { adapter, capabilities: await adapter.discover() };
    }
    const byId = this.adapters.find((entry) => entry.id === adapterId || entry.provider === adapterId);
    if (byId) return { adapter: byId, capabilities: await byId.discover() };
    if (this.adapters.length === 1) {
      const only = this.adapters[0]!;
      return { adapter: only, capabilities: await only.discover() };
    }
    // Multiple adapters (for example connected + local container): pick the
    // unique adapter that actually declares this lifecycle and runtime adapter.
    const reports = await Promise.all(this.adapters.map(async (adapter) => {
      try {
        return { adapter, capabilities: await adapter.discover() as EnvironmentHostCapabilityReport | undefined };
      } catch {
        return { adapter, capabilities: undefined };
      }
    }));
    const pinnedReports = this.pinnedRunnerId
      ? reports.filter((entry) => entry.capabilities?.runnerId === this.pinnedRunnerId)
      : [];
    const candidates = pinnedReports.length > 0 ? pinnedReports : reports;
    const compatible = candidates.filter((entry): entry is { adapter: EnvironmentHostAdapter; capabilities: EnvironmentHostCapabilityReport } =>
      Boolean(entry.capabilities)
      && entry.capabilities!.available
      && entry.capabilities!.lifecycles.includes(lifecycle)
      && entry.capabilities!.adapters.includes(adapterId));
    if (compatible.length === 1) return compatible[0]!;
    if (compatible.length > 1) {
      throw new EnvironmentHostError(`multiple host adapters support lifecycle ${lifecycle} and runtime adapter ${adapterId}; pin the provider label`, "ENV_HOST_ADAPTER_AMBIGUOUS");
    }
    const fallback = candidates.find((entry) => entry.capabilities?.adapters.includes(adapterId));
    if (fallback?.capabilities) return { adapter: fallback.adapter, capabilities: fallback.capabilities };
    throw new EnvironmentHostError(`no environment host adapter for lifecycle ${lifecycle} and runtime adapter ${adapterId}`, "ENV_HOST_ADAPTER_MISSING");
  }

  async discoverCapabilities(): Promise<EvaluationHostCapability[]> {
    const capabilities: EvaluationHostCapability[] = [];
    for (const adapter of this.adapters) {
      let report: EnvironmentHostCapabilityReport;
      try {
        report = await adapter.discover();
      } catch (error) {
        capabilities.push({
          runnerId: this.runnerId,
          placement: "local",
          workspaceId: this.workspaceId,
          lifecycles: [],
          adapters: [],
          available: false,
          approvedImages: [],
          approvedRuntimeRefs: [],
          approvedConnections: [],
          availableSecretRefs: [],
          capabilities: [`discovery_failed:${error instanceof Error ? error.message : String(error)}`],
        });
        continue;
      }
      capabilities.push({
        runnerId: report.runnerId || this.runnerId,
        placement: report.placement,
        ...(report.workspaceId ? { workspaceId: report.workspaceId } : { workspaceId: this.workspaceId }),
        lifecycles: report.lifecycles,
        adapters: report.adapters,
        capabilities: report.capabilities,
        available: report.available,
        resetModes: report.resetModes,
        approvedImages: report.approvedImages ?? [],
        approvedRuntimeRefs: report.approvedRuntimeRefs ?? [],
        approvedConnections: report.approvedConnections ?? [],
        availableSecretRefs: report.availableSecretRefs ?? [],
        maxConcurrency: report.maxConcurrency,
      });
    }
    return capabilities;
  }

  async reserve(input: ReserveEnvironmentLeaseInput): Promise<EnvironmentLeaseRecord> {
    const definition = input.environment.definition;
    if (input.environment.status === "archived") {
      throw new EnvironmentHostError(`environment ${input.environment.id} is archived and cannot allocate`, "ENVIRONMENT_ARCHIVED");
    }
    if (input.environment.status === "draft") {
      throw new EnvironmentHostError(`environment ${input.environment.id} is a draft and cannot allocate`, "ENVIRONMENT_DRAFT");
    }
    if (definition.lifecycle === "connected" && !definition.connectionRef) {
      throw new EnvironmentHostError("connected environment requires an approved connectionRef", "ENV_HOST_INVALID");
    }
    const { adapter, capabilities } = await this.selectAdapter(input.scope.labels["evals.provider"], definition.adapter.id, definition.lifecycle);
    if (!capabilities.available) {
      throw new EnvironmentHostError(`host adapter ${adapter.id} is unavailable: ${capabilities.reason ?? "unknown"}`, "ENV_HOST_UNAVAILABLE");
    }
    if (!capabilities.lifecycles.includes(definition.lifecycle)) {
      throw new EnvironmentHostError(`adapter ${adapter.id} does not support lifecycle ${definition.lifecycle}`, "ENV_HOST_LIFECYCLE_UNSUPPORTED");
    }
    const expectedAdapter = definition.adapter.id;
    if (!capabilities.adapters.includes(expectedAdapter)) {
      throw new EnvironmentHostError(`adapter ${adapter.id} does not support runtime adapter ${expectedAdapter}`, "ENV_HOST_ADAPTER_UNSUPPORTED");
    }
    if (definition.lifecycle === "ephemeral" && !definition.runtimeDigest) {
      throw new EnvironmentHostError("ephemeral environment requires an immutable runtimeDigest", "ENV_HOST_DIGEST_REQUIRED");
    }
    if (definition.runtimeDigest && capabilities.approvedImages?.length && !capabilities.approvedImages.includes(definition.runtimeDigest)) {
      throw new EnvironmentHostError(`runtime digest ${definition.runtimeDigest} is not approved for adapter ${adapter.id}`, "ENV_HOST_DIGEST_UNAPPROVED");
    }
    const now = this.clock();
    const existing = (await this.store.listEnvironmentLeases({
      workspaceId: this.workspaceId,
      executionId: input.executionId,
      limit: 500,
    })).find((lease) => lease.scopeId === input.scope.scopeId
      && lease.jobId === input.jobId
      && lease.arm === input.arm
      && lease.attempt === input.attempt
      && lease.phase !== "released"
      && lease.phase !== "failed");
    if (existing) return existing;

    const quarantines = await this.store.listEnvironmentQuarantines({
      workspaceId: this.workspaceId,
      provider: adapter.provider,
      status: "active",
      limit: 500,
    });
    const blocked = quarantines.find((entry) =>
      entry.scopeId === input.scope.scopeId
      || (definition.connectionRef && entry.resourceId === definition.connectionRef)
      || entry.resourceId === `${adapter.provider}:${input.scope.namespace}`);
    if (blocked) {
      throw new EnvironmentHostError(`environment resource is quarantined: ${blocked.reason}`, "ENVIRONMENT_QUARANTINED");
    }
    const activeLeases = await this.store.listEnvironmentLeases({
      workspaceId: this.workspaceId,
      provider: adapter.provider,
      limit: 1000,
    });
    const nowMs = Date.parse(now);
    const live = activeLeases.filter((lease) => lease.phase !== "released" && lease.phase !== "failed" && Date.parse(lease.expiresAt) > nowMs);
    const maxConcurrency = capabilities.maxConcurrency ?? 4;
    if (live.length >= maxConcurrency) {
      throw new EnvironmentHostError(`host adapter ${adapter.id} is at capacity (${live.length}/${maxConcurrency})`, "ENV_HOST_AT_CAPACITY");
    }
    const expiresAt = new Date(nowMs + (input.ttlMs ?? this.defaultTtlMs)).toISOString();
    const lease: EnvironmentLeaseRecord = {
      schemaVersion: "1.0",
      id: randomUUID(),
      workspaceId: this.workspaceId,
      environmentId: input.environment.id,
      environmentRevision: input.environment.revision,
      lifecycle: definition.lifecycle,
      executionId: input.executionId,
      jobId: input.jobId,
      arm: input.arm,
      attempt: input.attempt,
      leaseEpoch: 1,
      owner: input.owner ?? this.defaultOwner,
      scopeId: input.scope.scopeId,
      provider: adapter.provider,
      phase: "reserved",
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt,
      resources: [],
      cleanupStatus: "pending",
      createdAt: now,
      updatedAt: now,
    };
    await this.store.saveEnvironmentLease(lease);
    return lease;
  }

  private requireWorkspace(lease: EnvironmentLeaseRecord): void {
    if (lease.workspaceId !== this.workspaceId) {
      throw new EnvironmentHostError(`environment lease ${lease.id} belongs to another workspace`, "ENVIRONMENT_WORKSPACE_MISMATCH");
    }
  }

  private requireCurrent(lease: EnvironmentLeaseRecord, owner: string, epoch: number): void {
    this.requireWorkspace(lease);
    if (lease.owner !== owner || lease.leaseEpoch !== epoch) {
      throw new EnvironmentLeaseFencedError(lease.id, epoch, lease.leaseEpoch);
    }
    if (lease.phase === "released" || lease.phase === "failed") {
      throw new EnvironmentHostError(`lease ${lease.id} is not active (${lease.phase})`, "ENVIRONMENT_LEASE_INACTIVE");
    }
  }

  async getLease(leaseId: string): Promise<EnvironmentLeaseRecord | undefined> {
    return await this.store.getEnvironmentLease(leaseId);
  }

  /**
   * Resolve host-only credentials for an active lease. Only the current lease
   * owner/epoch may resolve them; values stay in memory on the host adapter and
   * are never written to the store or returned in evidence.
   */
  async resolveLeaseCredentials(input: { leaseId: string; owner: string; epoch: number }): Promise<Record<string, string>> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    this.requireCurrent(lease, input.owner, input.epoch);
    const adapter = this.adapterFor(lease.provider, lease.lifecycle === "connected" ? "connected" : "nexus-agent-server");
    if (!adapter.resolveCredentials) {
      throw new EnvironmentHostError(`host adapter ${adapter.id} cannot resolve lease credentials`, "ENV_HOST_CREDENTIALS_UNAVAILABLE");
    }
    try {
      return await adapter.resolveCredentials({ lease });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new EnvironmentHostError(message, (error as { code?: string } | undefined)?.code ?? "ENV_HOST_CREDENTIALS_UNAVAILABLE");
    }
  }

  async heartbeat(input: { leaseId: string; owner: string; epoch: number; ttlMs?: number }): Promise<EnvironmentLeaseRecord> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    this.requireCurrent(lease, input.owner, input.epoch);
    const now = this.clock();
    lease.heartbeatAt = now;
    lease.expiresAt = new Date(Date.parse(now) + (input.ttlMs ?? this.defaultTtlMs)).toISOString();
    lease.updatedAt = now;
    await this.store.saveEnvironmentLease(lease);
    return lease;
  }

  /** Fence an expired lease and hand it to a new owner. Old owner writes are rejected. */
  async reassignExpired(input: { leaseId: string; newOwner: string; ttlMs?: number }): Promise<EnvironmentLeaseRecord> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    if (lease.phase === "released" || lease.phase === "failed") return lease;
    this.requireWorkspace(lease);
    const now = this.clock();
    if (Date.parse(lease.expiresAt) > Date.parse(now)) {
      throw new EnvironmentHostError(`lease ${lease.id} has not expired`, "ENVIRONMENT_LEASE_ACTIVE");
    }
    lease.leaseEpoch += 1;
    lease.owner = input.newOwner;
    lease.phase = "reserved";
    lease.heartbeatAt = now;
    lease.expiresAt = new Date(Date.parse(now) + (input.ttlMs ?? this.defaultTtlMs)).toISOString();
    lease.error = "lease reassigned after expiry";
    lease.updatedAt = now;
    await this.store.saveEnvironmentLease(lease);
    return lease;
  }

  async prepare(input: {
    leaseId: string;
    owner: string;
    epoch: number;
    environment: EvaluationEnvironmentRecord;
    scope: EnvironmentDerivedScope;
    expectedBuildDigest?: string;
    expectedBuildId?: string;
    /** Host-local runtime env for this lease (for example per-trial OTLP correlation). Never persisted. */
    runtimeEnv?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<EnvironmentLeaseRecord> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    this.requireCurrent(lease, input.owner, input.epoch);
    if (lease.phase === "ready" || lease.phase === "invoking" || lease.phase === "evidence") return lease;
    const definition = input.environment.definition;
    const adapter = this.adapterFor(lease.provider, definition.adapter.id);
    const adapterReport = await adapter.discover().catch(() => undefined);
    lease.phase = "preparing";
    lease.updatedAt = this.clock();
    await this.store.saveEnvironmentLease(lease);
    const request: EnvironmentPreparationRequest = {
      lease,
      environmentId: definition.id,
      environmentRevision: input.environment.revision,
      lifecycle: definition.lifecycle,
      adapterId: definition.adapter.id,
      ...(definition.runtimeRef ? { runtimeRef: definition.runtimeRef } : {}),
      ...(definition.runtimeDigest ? { runtimeDigest: definition.runtimeDigest } : {}),
      ...(definition.connectionRef ? { connectionRef: definition.connectionRef } : {}),
      resetMode: definition.reset?.mode ?? (definition.lifecycle === "connected" ? "none" : definition.lifecycle === "ephemeral" ? "fresh" : "verified-reset"),
      ...(definition.policy?.network ? { network: definition.policy.network } : {}),
      ...(definition.policy?.allowedDestinations ? { allowedDestinations: definition.policy.allowedDestinations } : {}),
      ...(definition.resourceLimits ? { resourceLimits: definition.resourceLimits } : {}),
      scope: input.scope,
      ...(input.runtimeEnv ? { runtimeEnv: { ...input.runtimeEnv } } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    };
    try {
      const prepared = await adapter.prepare(request);
      lease.resources = mergeResources(lease.resources, prepared.resources);
      if (prepared.endpoint) lease.endpoint = prepared.endpoint;
      if (prepared.identity) lease.identity = prepared.identity;
      lease.updatedAt = this.clock();
      await this.store.saveEnvironmentLease(lease);

      // Development-only local source builds record the actual built digest;
      // verify the running runtime against that recorded digest, not a static pin.
      const localSourceBuildDigest = adapterReport?.capabilities.includes("local-source-build")
        ? prepared.identity?.buildDigest
        : undefined;
      const expectedDigest = localSourceBuildDigest ?? input.expectedBuildDigest ?? definition.runtimeDigest;
      const observed = await adapter.checkReadiness({
        lease,
        ...(expectedDigest ? { expectedBuildDigest: expectedDigest } : {}),
        ...(input.expectedBuildId ? { expectedBuildId: input.expectedBuildId } : {}),
        ...(definition.connectionRef ? { connectionRef: definition.connectionRef } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (expectedDigest && observed.buildDigest && observed.buildDigest !== expectedDigest) {
        throw new EnvironmentHostError(`observed build digest ${observed.buildDigest} does not match requested pin ${expectedDigest}`, "ENVIRONMENT_BUILD_MISMATCH");
      }
      if (expectedDigest && definition.lifecycle !== "connected" && !observed.buildDigest) {
        throw new EnvironmentHostError("runtime did not report a verifiable build digest for the requested pin", "ENVIRONMENT_BUILD_UNVERIFIED");
      }
      if (input.expectedBuildId && observed.buildId && observed.buildId !== input.expectedBuildId) {
        throw new EnvironmentHostError(`observed build id ${observed.buildId} does not match requested build ${input.expectedBuildId}`, "ENVIRONMENT_BUILD_MISMATCH");
      }
      lease.identity = { ...lease.identity, ...observed };
      lease.phase = "ready";
      lease.updatedAt = this.clock();
      await this.store.saveEnvironmentLease(lease);
      return lease;
    } catch (error) {
      // Partial startup: clean up owned resources; quarantine when cleanup cannot be verified.
      const message = error instanceof Error ? error.message : String(error);
      const partialResources = (error as { resources?: EnvironmentResourceRecord[] } | undefined)?.resources;
      if (partialResources?.length) lease.resources = mergeResources(lease.resources, partialResources);
      let cleanupStatus: EnvironmentLeaseRecord["cleanupStatus"] = "cleaned";
      if (lease.resources.length > 0) {
        try {
          const cleanup = await adapter.cleanup({ lease, resources: lease.resources });
          lease.resources = cleanup.resources;
          cleanupStatus = cleanup.cleanupStatus;
          if (cleanup.failures.length > 0) await this.quarantine(lease, cleanup.failures.join("; "));
        } catch (cleanupError) {
          cleanupStatus = "failed";
          await this.quarantine(lease, cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
        }
      }
      lease.phase = "failed";
      lease.cleanupStatus = cleanupStatus;
      lease.error = message;
      lease.updatedAt = this.clock();
      await this.store.saveEnvironmentLease(lease);
      throw error;
    }
  }

  async invoke<T>(input: {
    leaseId: string;
    owner: string;
    epoch: number;
    invoke: (lease: EnvironmentLeaseRecord) => Promise<T>;
  }): Promise<T> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    this.requireCurrent(lease, input.owner, input.epoch);
    if (lease.phase !== "ready" && lease.phase !== "invoking" && lease.phase !== "evidence") {
      throw new EnvironmentHostError(`lease ${lease.id} is not ready for invocation (${lease.phase})`, "ENVIRONMENT_NOT_READY");
    }
    lease.phase = "invoking";
    lease.updatedAt = this.clock();
    await this.store.saveEnvironmentLease(lease);
    const result = await input.invoke(lease);
    // Re-check fencing after the external invocation so a stale worker cannot commit evidence.
    const latest = await this.store.getEnvironmentLease(input.leaseId);
    if (!latest) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    this.requireCurrent(latest, input.owner, input.epoch);
    latest.phase = "evidence";
    latest.updatedAt = this.clock();
    await this.store.saveEnvironmentLease(latest);
    return result;
  }

  async snapshotEvidence(input: {
    leaseId: string;
    owner?: string;
    epoch?: number;
    details?: JsonObject;
  }): Promise<EnvironmentEvidenceSnapshot> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    if (input.owner !== undefined && input.epoch !== undefined) this.requireCurrent(lease, input.owner, input.epoch);
    const adapter = this.adapters.find((entry) => entry.provider === lease.provider || entry.id === lease.provider);
    if (!adapter) throw new EnvironmentHostError(`no environment host adapter registered for lease provider ${lease.provider}`, "ENV_HOST_ADAPTER_MISSING");
    const captured = await adapter.collectEvidence({ lease });
    const details = { ...captured, ...(input.details ?? {}) };
    return {
      leaseId: lease.id,
      scopeId: lease.scopeId,
      arm: lease.arm,
      capturedAt: this.clock(),
      lifecycle: lease.environmentId ? lifecycleFor(lease) : "ephemeral",
      ...(lease.identity ? { identity: lease.identity } : {}),
      cleanup: { status: lease.cleanupStatus, failures: [] },
      redacted: true,
      details: sanitizeEvidence(details),
    };
  }

  async release(input: {
    leaseId: string;
    owner: string;
    epoch: number;
    details?: JsonObject;
  }): Promise<{ lease: EnvironmentLeaseRecord; evidence?: EnvironmentEvidenceSnapshot }> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    this.requireWorkspace(lease);
    this.requireCurrent(lease, input.owner, input.epoch);
    if (lease.phase === "released" && lease.cleanupStatus === "cleaned") {
      return { lease };
    }
    const adapter = this.adapterFor(lease.provider, lease.provider);
    const evidence = await this.snapshotEvidence({
      leaseId: lease.id,
      owner: input.owner,
      epoch: input.epoch,
      ...(input.details ? { details: input.details } : {}),
    }).catch(() => undefined);
    lease.phase = "releasing";
    lease.updatedAt = this.clock();
    await this.store.saveEnvironmentLease(lease);
    const cleanup = await adapter.cleanup({ lease, resources: lease.resources }).catch((error) => ({
      cleanupStatus: "failed" as const,
      resources: lease.resources.map((resource) => ({ ...resource, cleanupStatus: "failed" as const, lastError: error instanceof Error ? error.message : String(error) })),
      failures: [error instanceof Error ? error.message : String(error)],
    }));
    lease.resources = cleanup.resources;
    lease.cleanupStatus = cleanup.cleanupStatus;
    if (cleanup.failures.length > 0 || cleanup.cleanupStatus === "failed") {
      lease.phase = "failed";
      lease.error = `cleanup failed: ${cleanup.failures.join("; ")}`;
      lease.updatedAt = this.clock();
      await this.quarantine(lease, lease.error);
      await this.store.saveEnvironmentLease(lease);
      throw new EnvironmentHostError(lease.error, "ENVIRONMENT_CLEANUP_FAILED");
    }
    lease.phase = "released";
    lease.error = undefined;
    lease.releasedAt = this.clock();
    lease.updatedAt = lease.releasedAt;
    await this.store.saveEnvironmentLease(lease);
    if (evidence) evidence.cleanup = { status: lease.cleanupStatus, failures: [] };
    return { lease, ...(evidence ? { evidence } : {}) };
  }

  /** Cancel an active lease from an authorised controller/host operator. */
  async cancelLease(input: { leaseId: string; epoch?: number; reason?: string; actor?: string }): Promise<{ lease: EnvironmentLeaseRecord; evidence?: EnvironmentEvidenceSnapshot }> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    this.requireWorkspace(lease);
    if (input.epoch !== undefined && lease.leaseEpoch !== input.epoch) {
      throw new EnvironmentLeaseFencedError(lease.id, input.epoch, lease.leaseEpoch);
    }
    if (lease.phase === "released") return { lease };
    const adapter = this.adapterFor(lease.provider, lease.provider);
    const evidence = await this.snapshotEvidence({ leaseId: lease.id }).catch(() => undefined);
    lease.phase = "releasing";
    lease.error = input.reason ?? "cancelled";
    lease.updatedAt = this.clock();
    await this.store.saveEnvironmentLease(lease);
    const cleanup = await adapter.cleanup({ lease, resources: lease.resources }).catch((error) => ({
      cleanupStatus: "failed" as const,
      resources: lease.resources,
      failures: [error instanceof Error ? error.message : String(error)],
    }));
    lease.resources = cleanup.resources;
    lease.cleanupStatus = cleanup.cleanupStatus;
    if (cleanup.failures.length > 0 || cleanup.cleanupStatus === "failed") {
      lease.phase = "failed";
      lease.error = `cancellation cleanup failed: ${cleanup.failures.join("; ")}`;
      lease.updatedAt = this.clock();
      await this.quarantine(lease, lease.error);
      await this.store.saveEnvironmentLease(lease);
      throw new EnvironmentHostError(lease.error, "ENVIRONMENT_CLEANUP_FAILED");
    }
    lease.phase = "released";
    lease.releasedAt = this.clock();
    lease.updatedAt = lease.releasedAt;
    await this.store.saveEnvironmentLease(lease);
    if (evidence) evidence.cleanup = { status: lease.cleanupStatus, failures: [] };
    return { lease, ...(evidence ? { evidence } : {}) };
  }

  /** Retry cleanup for a failed lease; releases quarantine only after verified cleanup. */
  async retryCleanup(input: { leaseId: string; actor: string }): Promise<{ lease: EnvironmentLeaseRecord; released: boolean }> {
    const lease = await this.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new EnvironmentHostError(`environment lease not found: ${input.leaseId}`, "ENVIRONMENT_LEASE_NOT_FOUND");
    this.requireWorkspace(lease);
    const adapter = this.adapterFor(lease.provider, lease.provider);
    const cleanup = await adapter.cleanup({ lease, resources: lease.resources });
    lease.resources = cleanup.resources;
    lease.cleanupStatus = cleanup.cleanupStatus;
    lease.updatedAt = this.clock();
    if (cleanup.failures.length > 0 || cleanup.cleanupStatus === "failed") {
      lease.error = `cleanup retry failed: ${cleanup.failures.join("; ")}`;
      lease.updatedAt = this.clock();
      await this.store.saveEnvironmentLease(lease);
      return { lease, released: false };
    }
    lease.phase = "released";
    lease.releasedAt = this.clock();
    lease.updatedAt = lease.releasedAt;
    if (lease.quarantineId) {
      const quarantine = await this.store.getEnvironmentQuarantine(lease.quarantineId);
      if (quarantine) {
        quarantine.status = "released";
        quarantine.cleanupVerified = true;
        quarantine.updatedAt = this.clock();
        quarantine.releasedAt = quarantine.updatedAt;
        quarantine.resolution = `cleanup verified by ${input.actor}`;
        await this.store.saveEnvironmentQuarantine(quarantine);
      }
    }
    await this.store.saveEnvironmentLease(lease);
    return { lease, released: true };
  }

  private async quarantine(lease: EnvironmentLeaseRecord, reason: string): Promise<EnvironmentQuarantineRecord> {
    const now = this.clock();
    const record: EnvironmentQuarantineRecord = {
      id: randomUUID(),
      workspaceId: lease.workspaceId,
      provider: lease.provider,
      resourceId: `${lease.provider}:${lease.scopeId}`,
      scopeId: lease.scopeId,
      leaseId: lease.id,
      reason,
      status: "active",
      cleanupVerified: false,
      createdAt: now,
      updatedAt: now,
    };
    lease.quarantineId = record.id;
    await this.store.saveEnvironmentQuarantine(record);
    return record;
  }

  async listLeases(filter: { executionId?: string; phase?: EnvironmentLeaseRecord["phase"]; cleanupStatus?: EnvironmentLeaseRecord["cleanupStatus"] } = {}): Promise<EnvironmentLeaseRecord[]> {
    return await this.store.listEnvironmentLeases({
      workspaceId: this.workspaceId,
      ...filter,
      limit: 2000,
    });
  }

  async inventory(): Promise<EnvironmentHostInventory> {
    const leases = await this.listLeases();
    const nowMs = Date.parse(this.clock());
    const resources: EnvironmentHostInventory["resources"] = [];
    const leakedResources: EnvironmentHostInventory["leakedResources"] = [];
    for (const lease of leases) {
      for (const resource of lease.resources) {
        resources.push({ ...resource, leaseId: lease.id, provider: lease.provider });
        const pendingCleanup = resource.owned && resource.cleanupStatus !== "cleaned" && resource.cleanupStatus !== "not_owned";
        if (pendingCleanup && lease.phase !== "released" && lease.phase !== "ready" && lease.phase !== "preparing" && lease.phase !== "invoking" && lease.phase !== "evidence") {
          leakedResources.push({ ...resource, leaseId: lease.id });
        }
        if (pendingCleanup && lease.phase === "released") {
          leakedResources.push({ ...resource, leaseId: lease.id });
        }
      }
    }
    const quarantines = await this.store.listEnvironmentQuarantines({ workspaceId: this.workspaceId, status: "active", limit: 500 });
    return {
      activeLeases: leases.filter((lease) => lease.phase !== "released" && lease.phase !== "failed" && Date.parse(lease.expiresAt) > nowMs).length,
      totalLeases: leases.length,
      resources,
      leakedResources,
      quarantines,
    };
  }

  /**
   * Reconcile expired leases after process death or missed release: clean only
   * owned resources, quarantine failures and report any remaining inventory.
   */
  async reconcile(): Promise<{
    reconciledLeaseIds: string[];
    releasedLeaseIds: string[];
    quarantinedLeaseIds: string[];
    leakedResources: EnvironmentHostInventory["leakedResources"];
  }> {
    const leases = await this.listLeases();
    const nowMs = Date.parse(this.clock());
    const reconciledLeaseIds: string[] = [];
    const releasedLeaseIds: string[] = [];
    const quarantinedLeaseIds: string[] = [];
    for (const lease of leases) {
      if (lease.phase === "released") continue;
      const expired = Date.parse(lease.expiresAt) <= nowMs;
      const failed = lease.phase === "failed" || lease.cleanupStatus === "failed";
      const abandonedPrepared = lease.phase === "reserved" && expired && lease.resources.length > 0;
      if (!expired && !failed && !abandonedPrepared) continue;
      if (lease.phase !== "failed" && lease.phase !== "releasing") {
        reconciledLeaseIds.push(lease.id);
      }
      const adapter = this.adapters.find((entry) => entry.provider === lease.provider);
      if (!adapter) {
        lease.cleanupStatus = "failed";
        lease.error = `no adapter registered to reconcile expired lease provider ${lease.provider}`;
        lease.updatedAt = this.clock();
        await this.store.saveEnvironmentLease(lease);
        continue;
      }
      const cleanup = await adapter.cleanup({ lease, resources: lease.resources }).catch((error) => ({
        cleanupStatus: "failed" as const,
        resources: lease.resources,
        failures: [error instanceof Error ? error.message : String(error)],
      }));
      lease.resources = cleanup.resources;
      lease.cleanupStatus = cleanup.cleanupStatus;
      lease.updatedAt = this.clock();
      if (cleanup.failures.length > 0 || cleanup.cleanupStatus === "failed") {
        lease.phase = "failed";
        lease.error = `reconciliation cleanup failed: ${cleanup.failures.join("; ")}`;
        await this.quarantine(lease, lease.error);
        quarantinedLeaseIds.push(lease.id);
        await this.store.saveEnvironmentLease(lease);
      } else {
        lease.phase = "released";
        lease.releasedAt = lease.updatedAt;
        lease.error = "reconciled after expiry";
        releasedLeaseIds.push(lease.id);
        await this.store.saveEnvironmentLease(lease);
      }
    }
    for (const adapter of this.adapters) {
      if (!adapter.reconcile) continue;
      const providerLeases = (await this.listLeases()).filter((lease) => lease.provider === adapter.provider);
      await adapter.reconcile({ leases: providerLeases }).catch(() => undefined);
    }
    const inventory = await this.inventory();
    return {
      reconciledLeaseIds,
      releasedLeaseIds,
      quarantinedLeaseIds,
      leakedResources: inventory.leakedResources,
    };
  }
}

function mergeResources(existing: EnvironmentResourceRecord[], incoming: EnvironmentResourceRecord[]): EnvironmentResourceRecord[] {
  const map = new Map<string, EnvironmentResourceRecord>();
  for (const resource of existing) map.set(resource.id, resource);
  for (const resource of incoming) map.set(resource.id, resource);
  return [...map.values()];
}

function lifecycleFor(lease: EnvironmentLeaseRecord): "connected" | "ephemeral" | "persistent" {
  return lease.lifecycle ?? "ephemeral";
}

function sanitizeEvidence(value: JsonObject): JsonObject {
  const secretPattern = /(api[-_]?key|authorization|bearer|token|secret|password|cookie)/i;
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === "object") {
      return Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([key, entry]) => [
        key,
        secretPattern.test(key) ? "[REDACTED]" : walk(entry),
      ]));
    }
    if (typeof input === "string" && /^(Bearer|Basic)\s+/i.test(input)) return "[REDACTED]";
    return input;
  };
  return walk(value) as JsonObject;
}

export interface ConnectedInvocationEvidence {
  ok: boolean;
  agentId: string;
  connectionId: string;
  destination: string;
  observed: {
    serverVersion?: string;
    tenantId?: string;
    principalId?: string;
    agentFound: boolean;
    agentVersion?: number;
    deploymentId?: string;
  };
  mutationsPerformed: 0;
  profileDeployments: 0;
  resetsPerformed: 0;
  controlledComparisonEligible: false;
  unverified: string[];
  blockers: string[];
  checkedAt: string;
  fingerprint: string;
}

/**
 * Connected mode: verify the selected agent through read-only requests only.
 * Never deploys a profile, changes configuration, resets the server or writes
 * business data; unverifiable conditions are disclosed instead of assumed.
 */
export async function verifyConnectedInvocation(input: {
  store: EvalStore;
  connectionId: string;
  agentId: string;
  actor: WorkspaceConnectionActor;
  allowedDestinations?: string[];
  fetchImpl?: typeof fetch;
  now?: string;
}): Promise<ConnectedInvocationEvidence> {
  const now = input.now ?? new Date().toISOString();
  const resolved = await resolveWorkspaceConnectionForExecution(input.store, {
    connectionId: input.connectionId,
    actor: input.actor,
    ...(input.allowedDestinations?.length ? { allowedDestinations: input.allowedDestinations } : {}),
    now,
  });
  if (resolved.connection.kind !== "agent-server") {
    throw new EnvironmentHostError(`connection ${input.connectionId} is not an agent-server connection`, "CONNECTED_KIND_MISMATCH");
  }
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new EnvironmentHostError("no fetch implementation available", "CONNECTED_PROBE_FAILED");
  const headers: Record<string, string> = { accept: "application/json" };
  if (resolved.connection.authType !== "none") {
    headers[resolved.connection.authType === "api-key" ? "x-api-key" : "authorization"] = resolved.connection.authType === "api-key"
      ? resolved.secret
      : `Bearer ${resolved.secret}`;
  }
  const request = async (path: string): Promise<Response> => fetchImpl(new URL(path, resolved.connection.destination), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  const blockers: string[] = [];
  const unverified: string[] = [];
  const health = await request("/health");
  if (!health.ok) blockers.push("connected_health_failed");
  const me = await request("/v1/auth/me");
  let identity: Record<string, unknown> = {};
  if (me.ok) {
    identity = await me.json().catch(() => ({})) as Record<string, unknown>;
    if (resolved.connection.tenantId && identity.tenantId && identity.tenantId !== resolved.connection.tenantId) blockers.push("connection_tenant_mismatch");
    if (resolved.connection.accountId && identity.principalId && identity.principalId !== resolved.connection.accountId) blockers.push("connection_account_mismatch");
    if (Array.isArray(identity.grants)) {
      const missing = (resolved.connection.scopes ?? []).filter((scope) => !(identity.grants as string[]).includes(scope));
      if (missing.length) blockers.push("connection_scope_missing");
    } else if (resolved.connection.scopes?.length) {
      unverified.push("granted scopes were not asserted by the server");
    }
  } else {
    unverified.push("server identity endpoint unavailable or unauthorized");
  }
  const agentsResponse = await request(`/v1/agents/${encodeURIComponent(input.agentId)}`);
  let agentFound = false;
  let agent: Record<string, unknown> = {};
  if (agentsResponse.ok) {
    agentFound = true;
    const payload = await agentsResponse.json().catch(() => ({})) as Record<string, unknown>;
    agent = payload.agent && typeof payload.agent === "object" ? payload.agent as Record<string, unknown> : payload;
  } else if (agentsResponse.status === 404) {
    blockers.push("connected_agent_not_found");
  } else {
    blockers.push("connected_agent_probe_failed");
  }
  if (!identity.serverVersion && !agent.latestVersion) unverified.push("build identity not asserted by the server");
  unverified.push("server session isolation and business data effects are not controlled in connected mode");
  const observed = {
    ...(typeof identity.serverVersion === "string" ? { serverVersion: identity.serverVersion } : {}),
    ...(typeof identity.tenantId === "string" ? { tenantId: identity.tenantId } : {}),
    ...(typeof identity.principalId === "string" ? { principalId: identity.principalId } : {}),
    agentFound,
    ...(typeof agent.latestVersion === "number" ? { agentVersion: agent.latestVersion } : {}),
    ...(typeof agent.deploymentId === "string" ? { deploymentId: agent.deploymentId } : {}),
  };
  const fingerprint = sha256Json({
    agentId: input.agentId,
    connectionId: resolved.connection.id,
    configFingerprint: resolved.connection.configFingerprint,
    destination: resolved.connection.destination,
    observed,
    unverified,
  } as unknown as JsonObject);
  return {
    ok: blockers.length === 0,
    agentId: input.agentId,
    connectionId: resolved.connection.id,
    destination: resolved.connection.destination,
    observed,
    mutationsPerformed: 0,
    profileDeployments: 0,
    resetsPerformed: 0,
    controlledComparisonEligible: false,
    unverified: [...new Set(unverified)].sort(),
    blockers: [...new Set(blockers)].sort(),
    checkedAt: now,
    fingerprint,
  };
}
