import { randomUUID } from "node:crypto";
import type {
  EnvironmentArm,
  EnvironmentDerivedScope,
  EnvironmentLeaseRecord,
  EnvironmentQuarantineRecord,
  JsonObject,
} from "@kasitek/evals-contracts";
import type { EvalStore } from "./store/types.js";

export class PersistentServerError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "PersistentServerError";
  }
}

export interface PersistentServerRegistration {
  serverId: string;
  connectionRef?: string;
  runtimeRef?: string;
  runtimeDigest?: string;
  adapterId: string;
  testOnly: true;
  resetMode: "verified-reset";
  capabilities: string[];
  /** True only when the server can provably isolate each trial namespace. */
  isolatedNamespaces?: boolean;
  maxConcurrentLeases?: number;
}

export interface PersistentServerTarget {
  baseUrl: string;
  apiKey?: string;
  authType?: "bearer" | "api-key" | "none";
  agentId?: string;
  deploymentId?: string;
  tenantId?: string;
}

export interface PersistentServerDriver {
  capabilities?(serverId: string): Promise<string[]> | string[];
  verifyEmpty(input: { serverId: string; scopeId: string }): Promise<{ empty: boolean; detail?: string }>;
  seed(input: { serverId: string; scopeId: string; data: JsonObject }): Promise<void>;
  reset(input: { serverId: string; scopeId: string }): Promise<{ ok: boolean; detail?: string }>;
  probe?(input: { serverId: string; scopeId: string }): Promise<JsonObject>;
  /** Host-side target resolution for a leased namespace (credentials never persisted). */
  resolveTarget?(input: { serverId: string; scopeId: string; namespace: string }): Promise<PersistentServerTarget | undefined>;
}

export interface PersistentServerManagerOptions {
  store: EvalStore;
  workspaceId: string;
  now?: () => string;
  leaseTtlMs?: number;
}

/**
 * Explicitly registered evaluation-only persistent servers. Reuse requires an
 * exclusive or provably isolated lease, verified-empty state before seeding,
 * verified reset after each trial and quarantine on any failed reset.
 */
export class PersistentServerManager {
  private readonly registrations = new Map<string, PersistentServerRegistration>();
  private readonly clock: () => string;
  private readonly leaseTtlMs: number;

  constructor(private readonly options: PersistentServerManagerOptions) {
    this.clock = options.now ?? (() => new Date().toISOString());
    this.leaseTtlMs = options.leaseTtlMs ?? 120_000;
  }

  private serverKey(registration: Pick<PersistentServerRegistration, "serverId" | "connectionRef" | "runtimeRef">): string {
    return registration.connectionRef ?? registration.runtimeRef ?? registration.serverId;
  }

  private async activeQuarantinesForRegistration(registration: PersistentServerRegistration): Promise<EnvironmentQuarantineRecord[]> {
    const records = await this.options.store.listEnvironmentQuarantines({
      workspaceId: this.options.workspaceId,
      provider: `persistent:${registration.serverId}`,
      status: "active",
      limit: 50,
    });
    return records.filter((record) => record.resourceId === registration.serverId
      || record.resourceId === registration.connectionRef
      || record.resourceId === registration.runtimeRef);
  }

  async register(registration: PersistentServerRegistration, driver?: PersistentServerDriver, options: { allowQuarantined?: boolean } = {}): Promise<PersistentServerRegistration> {
    if (registration.testOnly !== true) {
      throw new PersistentServerError("persistent server must be explicitly registered as test-only", "PERSISTENT_NOT_TEST_ONLY");
    }
    if (registration.resetMode !== "verified-reset") {
      throw new PersistentServerError("persistent server requires verified-reset capability", "PERSISTENT_RESET_UNSUPPORTED");
    }
    if (!registration.serverId.trim() || (!registration.connectionRef && !registration.runtimeRef)) {
      throw new PersistentServerError("persistent registration requires serverId and an approved connection or runtime reference", "PERSISTENT_INVALID");
    }
    if (driver?.capabilities) {
      const reported = await driver.capabilities(registration.serverId);
      const missing = registration.capabilities.filter((capability) => !reported.includes(capability));
      if (missing.length) {
        throw new PersistentServerError(`persistent server missing capabilities: ${missing.join(", ")}`, "PERSISTENT_CAPABILITY_MISSING");
      }
    }
    if (options.allowQuarantined !== true) {
      const quarantines = await this.activeQuarantinesForRegistration(registration);
      if (quarantines.length > 0) {
        throw new PersistentServerError(`persistent server ${registration.serverId} is quarantined: ${quarantines[0]!.reason}`, "PERSISTENT_QUARANTINED");
      }
    }
    this.registrations.set(registration.serverId, registration);
    return registration;
  }

  getRegistration(serverId: string): PersistentServerRegistration | undefined {
    return this.registrations.get(serverId);
  }

  listRegistrations(): PersistentServerRegistration[] {
    return [...this.registrations.values()];
  }

  async activeQuarantines(serverId: string): Promise<EnvironmentQuarantineRecord[]> {
    const registration = this.registrations.get(serverId);
    if (!registration) throw new PersistentServerError(`persistent server not registered: ${serverId}`, "PERSISTENT_NOT_REGISTERED");
    return await this.activeQuarantinesForRegistration(registration);
  }

  async acquireLease(input: {
    serverId: string;
    scope: EnvironmentDerivedScope;
    executionId: string;
    jobId: string;
    arm: EnvironmentArm;
    attempt: number;
    owner: string;
    ttlMs?: number;
  }): Promise<EnvironmentLeaseRecord> {
    const registration = this.registrations.get(input.serverId);
    if (!registration) throw new PersistentServerError(`persistent server not registered: ${input.serverId}`, "PERSISTENT_NOT_REGISTERED");
    const quarantines = await this.activeQuarantines(input.serverId);
    if (quarantines.length > 0) {
      throw new PersistentServerError(`persistent server ${input.serverId} is quarantined: ${quarantines[0]!.reason}`, "PERSISTENT_QUARANTINED");
    }
    const now = this.clock();
    const nowMs = Date.parse(now);
    const all = await this.options.store.listEnvironmentLeases({
      workspaceId: this.options.workspaceId,
      provider: `persistent:${input.serverId}`,
      limit: 500,
    });
    const active = all.filter((lease) => lease.phase !== "released" && lease.phase !== "failed" && Date.parse(lease.expiresAt) > nowMs);
    if (active.length > 0) {
      const maxConcurrent = registration.maxConcurrentLeases ?? 1;
      const sameScope = active.every((lease) => lease.scopeId === input.scope.scopeId);
      if (!(registration.isolatedNamespaces === true && sameScope) && active.length >= maxConcurrent) {
        throw new PersistentServerError(`persistent server ${input.serverId} already has an active lease and isolation is not proven`, "PERSISTENT_BUSY");
      }
      if (!registration.isolatedNamespaces && active.length > 0) {
        throw new PersistentServerError(`persistent server ${input.serverId} is exclusively leased and isolation is not proven`, "PERSISTENT_BUSY");
      }
    }
    const existing = all.find((lease) => lease.executionId === input.executionId
      && lease.jobId === input.jobId
      && lease.attempt === input.attempt
      && lease.arm === input.arm
      && lease.scopeId === input.scope.scopeId
      && lease.phase !== "released"
      && lease.phase !== "failed");
    if (existing) return existing;
    const expiresAt = new Date(nowMs + (input.ttlMs ?? this.leaseTtlMs)).toISOString();
    const lease: EnvironmentLeaseRecord = {
      schemaVersion: "1.0",
      id: randomUUID(),
      workspaceId: this.options.workspaceId,
      environmentId: input.scope.environmentId,
      environmentRevision: input.scope.environmentRevision,
      executionId: input.executionId,
      jobId: input.jobId,
      arm: input.arm,
      attempt: input.attempt,
      leaseEpoch: 1,
      owner: input.owner,
      scopeId: input.scope.scopeId,
      provider: `persistent:${input.serverId}`,
      phase: "reserved",
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt,
      resources: [{
        id: randomUUID(),
        kind: "namespace",
        provider: `persistent:${input.serverId}`,
        resourceId: `${registration.serverId}:${input.scope.namespace}`,
        scopeId: input.scope.scopeId,
        owned: false,
        labels: input.scope.labels,
        createdAt: now,
        cleanupStatus: "not_owned",
      }],
      cleanupStatus: "not_owned",
      resetStatus: "not_applicable",
      createdAt: now,
      updatedAt: now,
    };
    await this.options.store.saveEnvironmentLease(lease);
    return lease;
  }

  private assertLeaseCurrent(lease: EnvironmentLeaseRecord, owner: string, epoch: number): void {
    if (lease.owner !== owner || lease.leaseEpoch !== epoch) {
      throw new PersistentServerError(`stale persistent server lease ${lease.id}: epoch/owner mismatch`, "LEASE_FENCED");
    }
    if (lease.phase === "released" || lease.phase === "failed") {
      throw new PersistentServerError(`lease ${lease.id} is no longer active`, "LEASE_NOT_ACTIVE");
    }
  }

  async heartbeat(input: { leaseId: string; owner: string; epoch: number; ttlMs?: number }): Promise<EnvironmentLeaseRecord> {
    const lease = await this.options.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new PersistentServerError(`lease not found: ${input.leaseId}`, "LEASE_NOT_FOUND");
    this.assertLeaseCurrent(lease, input.owner, input.epoch);
    const now = this.clock();
    lease.heartbeatAt = now;
    lease.expiresAt = new Date(Date.parse(now) + (input.ttlMs ?? this.leaseTtlMs)).toISOString();
    lease.updatedAt = now;
    await this.options.store.saveEnvironmentLease(lease);
    return lease;
  }

  async prepareTrial(input: {
    leaseId: string;
    owner: string;
    epoch: number;
    driver: PersistentServerDriver;
    seed?: JsonObject;
  }): Promise<EnvironmentLeaseRecord> {
    const lease = await this.options.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new PersistentServerError(`lease not found: ${input.leaseId}`, "LEASE_NOT_FOUND");
    this.assertLeaseCurrent(lease, input.owner, input.epoch);
    const serverId = lease.provider.replace(/^persistent:/, "");
    const empty = await input.driver.verifyEmpty({ serverId, scopeId: lease.scopeId }).catch((error) => ({
      empty: false,
      detail: error instanceof Error ? error.message : String(error),
    }));
    if (!empty.empty) {
      lease.phase = "failed";
      lease.resetStatus = "failed";
      lease.cleanupStatus = "failed";
      lease.error = `persistent server state was not empty before trial: ${empty.detail ?? "dirty state observed"}`;
      lease.updatedAt = this.clock();
      const now = this.clock();
      const quarantine: EnvironmentQuarantineRecord = {
        id: randomUUID(),
        workspaceId: lease.workspaceId,
        provider: lease.provider,
        resourceId: serverId,
        scopeId: lease.scopeId,
        leaseId: lease.id,
        reason: lease.error,
        status: "active",
        cleanupVerified: false,
        createdAt: now,
        updatedAt: now,
      };
      lease.quarantineId = quarantine.id;
      await this.options.store.saveEnvironmentQuarantine(quarantine);
      await this.options.store.saveEnvironmentLease(lease);
      throw new PersistentServerError(lease.error, "PERSISTENT_NOT_EMPTY");
    }
    if (input.seed) await input.driver.seed({ serverId, scopeId: lease.scopeId, data: input.seed });
    lease.phase = "ready";
    lease.resetStatus = "seeded";
    lease.updatedAt = this.clock();
    await this.options.store.saveEnvironmentLease(lease);
    return lease;
  }

  async finishTrial(input: {
    leaseId: string;
    owner: string;
    epoch: number;
    driver: PersistentServerDriver;
    marker?: { key: string; value: string };
  }): Promise<EnvironmentLeaseRecord> {
    const lease = await this.options.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new PersistentServerError(`lease not found: ${input.leaseId}`, "LEASE_NOT_FOUND");
    this.assertLeaseCurrent(lease, input.owner, input.epoch);
    const serverId = lease.provider.replace(/^persistent:/, "");
    lease.phase = "releasing";
    lease.updatedAt = this.clock();
    await this.options.store.saveEnvironmentLease(lease);
    let reset: { ok: boolean; detail?: string };
    try {
      reset = await input.driver.reset({ serverId, scopeId: lease.scopeId });
    } catch (error) {
      reset = { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    const empty = reset.ok ? await input.driver.verifyEmpty({ serverId, scopeId: lease.scopeId }) : { empty: false, detail: reset.detail };
    if (!reset.ok || !empty.empty) {
      const reason = reset.detail ?? empty.detail ?? "reset did not prove empty state";
      lease.phase = "failed";
      lease.resetStatus = "failed";
      lease.error = `verified reset failed: ${reason}`;
      lease.cleanupStatus = "failed";
      lease.updatedAt = this.clock();
      const quarantine: EnvironmentQuarantineRecord = {
        id: randomUUID(),
        workspaceId: lease.workspaceId,
        provider: lease.provider,
        resourceId: serverId,
        scopeId: lease.scopeId,
        leaseId: lease.id,
        reason: lease.error,
        status: "active",
        cleanupVerified: false,
        createdAt: this.clock(),
        updatedAt: this.clock(),
      };
      lease.quarantineId = quarantine.id;
      await this.options.store.saveEnvironmentQuarantine(quarantine);
      await this.options.store.saveEnvironmentLease(lease);
      throw new PersistentServerError(lease.error, "PERSISTENT_RESET_FAILED");
    }
    lease.phase = "released";
    lease.resetStatus = "reset";
    lease.cleanupStatus = "cleaned";
    lease.releasedAt = this.clock();
    lease.updatedAt = lease.releasedAt;
    await this.options.store.saveEnvironmentLease(lease);
    return lease;
  }

  /** Verify a quarantine can be released after a proven clean reset. */
  async retryReset(input: {
    quarantineId: string;
    driver: PersistentServerDriver;
    actor: string;
    scopeId?: string;
  }): Promise<{ released: boolean; quarantine: EnvironmentQuarantineRecord; detail?: string }> {
    const quarantine = await this.options.store.getEnvironmentQuarantine(input.quarantineId);
    if (!quarantine) throw new PersistentServerError(`quarantine not found: ${input.quarantineId}`, "QUARANTINE_NOT_FOUND");
    const serverId = quarantine.provider.replace(/^persistent:/, "");
    const registration = this.registrations.get(serverId);
    if (!registration) throw new PersistentServerError(`persistent server not registered: ${serverId}`, "PERSISTENT_NOT_REGISTERED");
    const scopeId = input.scopeId ?? quarantine.scopeId ?? `quarantine:${quarantine.id}`;
    let reset: { ok: boolean; detail?: string };
    try {
      reset = await input.driver.reset({ serverId, scopeId });
    } catch (error) {
      reset = { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    const empty = reset.ok ? await input.driver.verifyEmpty({ serverId, scopeId }) : { empty: false, detail: reset.detail };
    if (!reset.ok || !empty.empty) {
      quarantine.updatedAt = this.clock();
      quarantine.reason = `reset retry failed: ${reset.detail ?? empty.detail ?? "state not empty"}`;
      await this.options.store.saveEnvironmentQuarantine(quarantine);
      return { released: false, quarantine, detail: quarantine.reason };
    }
    quarantine.status = "released";
    quarantine.cleanupVerified = true;
    quarantine.updatedAt = this.clock();
    quarantine.releasedAt = quarantine.updatedAt;
    quarantine.resolution = `verified reset by ${input.actor}`;
    await this.options.store.saveEnvironmentQuarantine(quarantine);
    if (quarantine.leaseId) {
      const lease = await this.options.store.getEnvironmentLease(quarantine.leaseId);
      if (lease) {
        lease.cleanupStatus = "cleaned";
        lease.resetStatus = "reset";
        lease.updatedAt = this.clock();
        await this.options.store.saveEnvironmentLease(lease);
      }
    }
    return { released: true, quarantine };
  }

  async releaseLease(input: { leaseId: string; owner: string; epoch: number }): Promise<EnvironmentLeaseRecord> {
    const lease = await this.options.store.getEnvironmentLease(input.leaseId);
    if (!lease) throw new PersistentServerError(`lease not found: ${input.leaseId}`, "LEASE_NOT_FOUND");
    this.assertLeaseCurrent(lease, input.owner, input.epoch);
    if (lease.resetStatus === "failed" || lease.cleanupStatus === "failed") {
      throw new PersistentServerError("cannot release lease while cleanup/reset failed or quarantined", "PERSISTENT_QUARANTINED");
    }
    lease.phase = "released";
    lease.releasedAt = this.clock();
    lease.updatedAt = lease.releasedAt;
    await this.options.store.saveEnvironmentLease(lease);
    return lease;
  }

  async isReleaseEligible(serverId: string): Promise<{ eligible: boolean; reasons: string[] }> {
    const registration = this.registrations.get(serverId);
    if (!registration) return { eligible: false, reasons: ["persistent server not registered"] };
    const reasons: string[] = [];
    const quarantines = await this.activeQuarantines(serverId);
    if (quarantines.length > 0) reasons.push(`quarantined: ${quarantines[0]!.reason}`);
    const leases = await this.options.store.listEnvironmentLeases({
      workspaceId: this.options.workspaceId,
      provider: `persistent:${serverId}`,
      limit: 500,
    });
    for (const lease of leases) {
      if (lease.cleanupStatus === "failed" || lease.resetStatus === "failed") {
        reasons.push(`lease ${lease.id} has failed cleanup/reset`);
      }
    }
    return { eligible: reasons.length === 0, reasons };
  }

  async expireLeases(input: { driver: PersistentServerDriver; scopeForLease?: (lease: EnvironmentLeaseRecord) => string }): Promise<{ expired: number; quarantined: string[] }> {
    const now = this.clock();
    const leases = await this.options.store.listEnvironmentLeases({
      workspaceId: this.options.workspaceId,
      expiredBefore: now,
      limit: 500,
    });
    let expired = 0;
    const quarantined: string[] = [];
    for (const lease of leases) {
      if (!lease.provider.startsWith("persistent:")) continue;
      if (lease.phase === "released" || lease.phase === "failed") continue;
      lease.phase = "failed";
      lease.error = "lease expired before release";
      lease.cleanupStatus = "failed";
      lease.updatedAt = now;
      const serverId = lease.provider.replace(/^persistent:/, "");
      const scopeId = input.scopeForLease?.(lease) ?? lease.scopeId;
      const reset = await input.driver.reset({ serverId, scopeId }).catch((error) => ({ ok: false, detail: error instanceof Error ? error.message : String(error) }));
      const empty = reset.ok ? await input.driver.verifyEmpty({ serverId, scopeId }).catch(() => ({ empty: false, detail: "empty check failed" })) : { empty: false, detail: reset.detail };
      if (!reset.ok || !empty.empty) {
        const quarantine: EnvironmentQuarantineRecord = {
          id: randomUUID(),
          workspaceId: lease.workspaceId,
          provider: lease.provider,
          resourceId: serverId,
          scopeId,
          leaseId: lease.id,
          reason: `expired lease reset failed: ${reset.detail ?? empty.detail ?? "dirty state"}`,
          status: "active",
          cleanupVerified: false,
          createdAt: now,
          updatedAt: now,
        };
        lease.quarantineId = quarantine.id;
        await this.options.store.saveEnvironmentQuarantine(quarantine);
        quarantined.push(quarantine.id);
      } else {
        lease.cleanupStatus = "cleaned";
      }
      await this.options.store.saveEnvironmentLease(lease);
      expired += 1;
    }
    return { expired, quarantined };
  }
}
