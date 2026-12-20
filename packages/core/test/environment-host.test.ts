import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  EnvironmentHostAdapter,
  EnvironmentHostCapabilityReport,
  EnvironmentLeaseRecord,
  EnvironmentObservedIdentity,
  EnvironmentPreparationRequest,
  EnvironmentResourceRecord,
  EvaluationEnvironmentRecord,
  JsonObject,
} from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import {
  EnvironmentHostError,
  EnvironmentHostManager,
  EnvironmentLeaseFencedError,
  verifyConnectedInvocation,
} from "../src/environment-host.js";
import { deriveEnvironmentScope } from "../src/environment-scope.js";
import { saveEvaluationEnvironment } from "../src/evaluation-environments.js";
import { createWorkspaceConnection, testWorkspaceConnection } from "../src/workspace-connections.js";

const dirs: string[] = [];
const previousKey = process.env.EVALS_SECRETS_KEY;
const DIGEST = "sha256:1111111111111111";

beforeAll(() => {
  process.env.EVALS_SECRETS_KEY = "test-vault-key-for-environment-host";
});
afterAll(() => {
  if (previousKey === undefined) delete process.env.EVALS_SECRETS_KEY;
  else process.env.EVALS_SECRETS_KEY = previousKey;
});
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function freshStore(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-host-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

function scope(overrides: Partial<Parameters<typeof deriveEnvironmentScope>[0]> = {}) {
  return deriveEnvironmentScope({
    workspaceId: "ws-test",
    environmentId: "env-ephemeral",
    environmentRevision: 1,
    executionId: "exec-1",
    arm: "baseline",
    profileId: "profile-1",
    suiteId: "suite-1",
    caseId: "case-1",
    repetition: 1,
    ...overrides,
  });
}

const baseDefinition = {
  schemaVersion: "1.0",
  id: "env-ephemeral",
  name: "Ephemeral test environment",
  workspaceId: "ws-test",
  lifecycle: "ephemeral",
  adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
  runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
  runtimeDigest: DIGEST,
  reset: { mode: "fresh" },
  retention: { mode: "destroy-on-completion" },
  resourceLimits: { cpu: 1, memoryMb: 512, diskMb: 1024, pids: 128, timeoutSeconds: 300, maxCostUsd: 5 },
  policy: {
    network: "approved-only",
    allowedDestinations: ["api.example.test"],
    isolation: "container",
    tools: [],
  },
};

async function saveEnv(store: SqliteEvalStore, raw: Record<string, unknown> = baseDefinition): Promise<EvaluationEnvironmentRecord> {
  const saved = await saveEvaluationEnvironment(store, raw, { actor: "tester", now: "2026-01-01T00:00:00.000Z" });
  return saved.record;
}

interface FakeAdapterOptions {
  available?: boolean;
  lifecycles?: EnvironmentHostCapabilityReport["lifecycles"];
  approvedImages?: string[];
  buildDigest?: string;
  cleanupFailures?: string[];
  prepareFailAfterResources?: string;
  readinessFailure?: string;
  maxConcurrency?: number;
}

class FakeHostAdapter implements EnvironmentHostAdapter {
  readonly id = "fake-host";
  readonly provider = "fake-host";
  prepareCalls = 0;
  cleanupCalls = 0;
  cleanupArgs: EnvironmentResourceRecord[][] = [];
  cleanupShouldFail = false;
  cleanupFailureMessage = "cleanup command exploded";
  options: FakeAdapterOptions;
  leases = new Map<string, EnvironmentLeaseRecord>();

  constructor(options: FakeAdapterOptions = {}) {
    this.options = options;
  }

  async discover(): Promise<EnvironmentHostCapabilityReport> {
    return {
      runnerId: "fake-runner",
      placement: "local",
      workspaceId: "ws-test",
      adapters: ["nexus-agent-server"],
      lifecycles: this.options.lifecycles ?? ["ephemeral", "connected", "persistent"],
      capabilities: ["container", "loopback-ports", "network-isolation"],
      available: this.options.available ?? true,
      resetModes: ["fresh", "verified-reset", "none"],
      approvedImages: this.options.approvedImages ?? [DIGEST],
      approvedRuntimeRefs: ["ghcr.io/kasitek/evals-runtime:agent"],
      maxConcurrency: this.options.maxConcurrency ?? 4,
      ...(this.options.available === false ? { reason: "daemon unavailable" } : {}),
    };
  }

  async prepare(request: EnvironmentPreparationRequest) {
    this.prepareCalls += 1;
    const resources: EnvironmentResourceRecord[] = [{
      id: `res-${request.lease.id}`,
      kind: "container",
      provider: this.provider,
      resourceId: `container-${request.scope.scopeId.slice(0, 8)}`,
      scopeId: request.scope.scopeId,
      owned: true,
      labels: { "evals.lease": request.lease.id, "evals.owned": "true" },
      createdAt: "2026-01-01T00:00:00.000Z",
      cleanupStatus: "pending",
    }, {
      id: `net-${request.lease.id}`,
      kind: "network",
      provider: this.provider,
      resourceId: `network-${request.scope.scopeId.slice(0, 8)}`,
      scopeId: request.scope.scopeId,
      owned: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      cleanupStatus: "pending",
    }, {
      id: `unowned-${request.lease.id}`,
      kind: "namespace",
      provider: this.provider,
      resourceId: `external-${request.scope.scopeId.slice(0, 8)}`,
      scopeId: request.scope.scopeId,
      owned: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      cleanupStatus: "not_owned",
    }];
    if (this.options.prepareFailAfterResources) {
      const error = new Error(this.options.prepareFailAfterResources) as Error & { resources?: EnvironmentResourceRecord[] };
      error.resources = resources;
      throw error;
    }
    return {
      endpoint: { baseUrl: "http://127.0.0.1:43111", hostPort: 43111 },
      resources,
      identity: { buildDigest: this.options.buildDigest ?? request.runtimeDigest },
    };
  }

  async checkReadiness(input: { lease: EnvironmentLeaseRecord; expectedBuildDigest?: string }): Promise<EnvironmentObservedIdentity> {
    if (this.options.readinessFailure) throw new Error(this.options.readinessFailure);
    return {
      buildDigest: this.options.buildDigest ?? input.expectedBuildDigest ?? DIGEST,
      buildId: "build-1",
      serverVersion: "1.0.0",
      unverified: [],
    };
  }

  async collectEvidence(input: { lease: EnvironmentLeaseRecord }): Promise<JsonObject> {
    return {
      provider: this.provider,
      endpoint: input.lease.endpoint?.baseUrl ?? null,
      authorization: "Bearer super-secret-token",
      nested: { apiKey: "sk-should-not-leak", safe: "ok" },
      buildDigest: input.lease.identity?.buildDigest ?? null,
    };
  }

  async cleanup(input: { lease: EnvironmentLeaseRecord; resources: EnvironmentResourceRecord[] }) {
    this.cleanupCalls += 1;
    this.cleanupArgs.push(input.resources.map((resource) => ({ ...resource })));
    if (this.cleanupShouldFail) {
      return {
        cleanupStatus: "failed" as const,
        resources: input.resources.map((resource) => ({
          ...resource,
          cleanupStatus: resource.owned ? "failed" as const : "not_owned" as const,
          lastError: resource.owned ? this.cleanupFailureMessage : undefined,
          cleanupAttempts: (resource.cleanupAttempts ?? 0) + 1,
        })),
        failures: [this.cleanupFailureMessage],
      };
    }
    return {
      cleanupStatus: "cleaned" as const,
      resources: input.resources.map((resource) => ({
        ...resource,
        cleanupStatus: resource.owned ? "cleaned" as const : "not_owned" as const,
        cleanupAttempts: (resource.cleanupAttempts ?? 0) + 1,
      })),
      failures: [],
    };
  }
}

function managerFor(store: SqliteEvalStore, adapter: EnvironmentHostAdapter, now?: () => string) {
  return new EnvironmentHostManager({
    store,
    adapters: [adapter],
    workspaceId: "ws-test",
    owner: "runner-1",
    now,
    leaseTtlMs: 60_000,
  });
}

async function reserveInput(store: SqliteEvalStore, overrides: {
  environment?: EvaluationEnvironmentRecord;
  scopeOverrides?: Partial<Parameters<typeof deriveEnvironmentScope>[0]>;
  executionId?: string;
  jobId?: string;
  attempt?: number;
} = {}) {
  const environment = overrides.environment ?? await saveEnv(store);
  return {
    environment,
    scope: scope({
      environmentId: environment.id,
      environmentRevision: environment.revision,
      executionId: overrides.executionId ?? "exec-1",
      ...(overrides.scopeOverrides ?? {}),
    }),
    executionId: overrides.executionId ?? "exec-1",
    jobId: overrides.jobId ?? "job-1",
    arm: overrides.scopeOverrides?.arm ?? "baseline" as const,
    attempt: overrides.attempt ?? 1,
  };
}

describe("environment host lifecycle", () => {
  it("discovers capabilities and runs reserve -> prepare -> readiness -> invoke -> evidence -> release", async () => {
    const store = await freshStore();
    const adapter = new FakeHostAdapter();
    const manager = managerFor(store, adapter, () => "2026-02-01T00:00:00.000Z");
    const capabilities = await manager.discoverCapabilities();
    expect(capabilities).toHaveLength(1);
    expect(capabilities[0]).toMatchObject({ available: true, runnerId: "fake-runner", placement: "local" });

    const environment = await saveEnv(store);
    const input = await reserveInput(store, { environment });
    const lease = await manager.reserve(input);
    expect(lease.phase).toBe("reserved");
    expect(await manager.reserve(input)).toMatchObject({ id: lease.id });

    const prepared = await manager.prepare({
      leaseId: lease.id,
      owner: "runner-1",
      epoch: lease.leaseEpoch,
      environment,
      scope: input.scope,
    });
    expect(prepared.phase).toBe("ready");
    expect(prepared.identity?.buildDigest).toBe(DIGEST);
    expect(prepared.identity?.serverVersion).toBe("1.0.0");
    expect(prepared.resources.filter((resource) => resource.owned)).toHaveLength(2);
    // Idempotent prepare returns the ready lease without re-provisioning.
    await manager.prepare({ leaseId: lease.id, owner: "runner-1", epoch: lease.leaseEpoch, environment, scope: input.scope });
    expect(adapter.prepareCalls).toBe(1);

    const result = await manager.invoke({
      leaseId: lease.id,
      owner: "runner-1",
      epoch: lease.leaseEpoch,
      invoke: async (current) => {
        expect(current.phase).toBe("invoking");
        return "agent-output";
      },
    });
    expect(result).toBe("agent-output");
    expect((await manager.getLease(lease.id))?.phase).toBe("evidence");

    const evidence = await manager.snapshotEvidence({ leaseId: lease.id });
    expect(evidence.redacted).toBe(true);
    expect(JSON.stringify(evidence)).not.toContain("super-secret-token");
    expect(JSON.stringify(evidence)).not.toContain("sk-should-not-leak");
    expect(evidence.details.provider).toBe("fake-host");
    expect(evidence.lifecycle).toBe("ephemeral");

    const released = await manager.release({ leaseId: lease.id, owner: "runner-1", epoch: lease.leaseEpoch });
    expect(released.lease.phase).toBe("released");
    expect(released.lease.cleanupStatus).toBe("cleaned");
    expect(released.evidence?.scopeId).toBe(input.scope.scopeId);
    // Cleanup touches only owned resources and preserves unowned ones.
    for (const resource of released.lease.resources) {
      if (resource.owned) expect(resource.cleanupStatus).toBe("cleaned");
      else expect(resource.cleanupStatus).toBe("not_owned");
    }
    expect(released.lease.resources.find((resource) => resource.kind === "namespace")?.cleanupStatus).toBe("not_owned");
    expect(adapter.cleanupArgs.at(-1)?.some((resource) => resource.owned)).toBe(true);
    const inventory = await manager.inventory();
    expect(inventory.activeLeases).toBe(0);
    expect(inventory.leakedResources).toEqual([]);
  });

  it("rejects drafts, archived, unapproved digests, missing digests and unavailable adapters", async () => {
    const store = await freshStore();
    const adapter = new FakeHostAdapter({ approvedImages: [DIGEST] });
    const manager = managerFor(store, adapter);

    const draft = await saveEvaluationEnvironment(store, { ...baseDefinition, id: "env-draft" }, { status: "draft" });
    await expect(manager.reserve(await reserveInput(store, { environment: draft.record })))
      .rejects.toMatchObject({ code: "ENVIRONMENT_DRAFT" });

    const archived = await saveEvaluationEnvironment(store, { ...baseDefinition, id: "env-archived" }, { status: "archived" });
    await expect(manager.reserve(await reserveInput(store, { environment: archived.record })))
      .rejects.toMatchObject({ code: "ENVIRONMENT_ARCHIVED" });

    const unapproved = await saveEnv(store, { ...baseDefinition, id: "env-unapproved", runtimeDigest: "sha256:2222222222222222" });
    await expect(manager.reserve(await reserveInput(store, { environment: unapproved })))
      .rejects.toMatchObject({ code: "ENV_HOST_DIGEST_UNAPPROVED" });

    // No digest at all fails validation before host reservation.
    await expect(saveEvaluationEnvironment(store, { ...baseDefinition, id: "env-nodigest", runtimeDigest: undefined }))
      .rejects.toBeTruthy();

    const unavailableStore = await freshStore();
    const unavailable = managerFor(unavailableStore, new FakeHostAdapter({ available: false }));
    const env = await saveEnv(unavailableStore);
    await expect(unavailable.reserve(await reserveInput(unavailableStore, { environment: env })))
      .rejects.toMatchObject({ code: "ENV_HOST_UNAVAILABLE" });
  });

  it("fences stale owners after expiry reassignment and rejects stale evidence commits", async () => {
    const store = await freshStore();
    const adapter = new FakeHostAdapter();
    let now = "2026-02-01T00:00:00.000Z";
    const manager = managerFor(store, adapter, () => now);
    const environment = await saveEnv(store);
    const input = await reserveInput(store, { environment });
    const lease = await manager.reserve({ ...input, ttlMs: 1_000 });

    now = "2026-02-01T00:00:05.000Z";
    const reassigned = await manager.reassignExpired({ leaseId: lease.id, newOwner: "runner-2", ttlMs: 60_000 });
    expect(reassigned.leaseEpoch).toBe(2);
    expect(reassigned.owner).toBe("runner-2");

    await expect(manager.heartbeat({ leaseId: lease.id, owner: "runner-1", epoch: 1 }))
      .rejects.toBeInstanceOf(EnvironmentLeaseFencedError);
    await expect(manager.prepare({
      leaseId: lease.id,
      owner: "runner-1",
      epoch: 1,
      environment,
      scope: input.scope,
    })).rejects.toBeInstanceOf(EnvironmentLeaseFencedError);

    // New owner prepares, then a delayed stale fence check rejects commit.
    await manager.prepare({ leaseId: lease.id, owner: "runner-2", epoch: 2, environment, scope: input.scope });
    await expect(manager.invoke({
      leaseId: lease.id,
      owner: "runner-1",
      epoch: 1,
      invoke: async () => "stale",
    })).rejects.toBeInstanceOf(EnvironmentLeaseFencedError);

    // Simulate concurrent fencing while invocation is in flight.
    await expect(manager.invoke({
      leaseId: lease.id,
      owner: "runner-2",
      epoch: 2,
      invoke: async () => {
        const stored = await store.getEnvironmentLease(lease.id);
        stored!.owner = "runner-3";
        stored!.leaseEpoch = 3;
        await store.saveEnvironmentLease(stored!);
        return "late-result";
      },
    })).rejects.toBeInstanceOf(EnvironmentLeaseFencedError);
    expect((await manager.getLease(lease.id))?.phase).toBe("invoking");
  });

  it("cleans partial startup resources on prepare failure and quarantines unverified cleanup", async () => {
    const store = await freshStore();
    const adapter = new FakeHostAdapter({ prepareFailAfterResources: "readiness failed during startup" });
    const manager = managerFor(store, adapter);
    const environment = await saveEnv(store);
    const input = await reserveInput(store, { environment });
    const lease = await manager.reserve(input);
    await expect(manager.prepare({
      leaseId: lease.id,
      owner: "runner-1",
      epoch: lease.leaseEpoch,
      environment,
      scope: input.scope,
    })).rejects.toThrow("readiness failed during startup");
    const failed = await manager.getLease(lease.id);
    expect(failed?.phase).toBe("failed");
    expect(failed?.cleanupStatus).toBe("cleaned");
    expect(adapter.cleanupCalls).toBe(1);
    expect(failed?.resources.filter((resource) => resource.owned).every((resource) => resource.cleanupStatus === "cleaned")).toBe(true);

    // Cleanup failure leads to quarantine and blocks allocation for the same scope.
    const store2 = await freshStore();
    const adapter2 = new FakeHostAdapter({ prepareFailAfterResources: "startup failed" });
    adapter2.cleanupShouldFail = true;
    const manager2 = managerFor(store2, adapter2);
    const environment2 = await saveEnv(store2, { ...baseDefinition, id: "env-q" });
    const input2 = await reserveInput(store2, { environment: environment2 });
    const lease2 = await manager2.reserve(input2);
    await expect(manager2.prepare({
      leaseId: lease2.id,
      owner: "runner-1",
      epoch: lease2.leaseEpoch,
      environment: environment2,
      scope: input2.scope,
    })).rejects.toThrow("startup failed");
    const quarantinedLease = await manager2.getLease(lease2.id);
    expect(quarantinedLease?.cleanupStatus).toBe("failed");
    expect(quarantinedLease?.quarantineId).toBeTruthy();
    const inventory = await manager2.inventory();
    expect(inventory.quarantines).toHaveLength(1);
    expect(inventory.leakedResources.length).toBeGreaterThan(0);

    await expect(manager2.reserve({ ...input2, jobId: "job-2" }))
      .rejects.toMatchObject({ code: "ENVIRONMENT_QUARANTINED" });

    // Cleanup retry succeeds and clears the quarantine.
    adapter2.cleanupShouldFail = false;
    const retried = await manager2.retryCleanup({ leaseId: lease2.id, actor: "operator" });
    expect(retried.released).toBe(true);
    expect(retried.lease.phase).toBe("released");
    expect((await manager2.inventory()).quarantines).toEqual([]);
  });

  it("detects observed build digest / id mismatch and cleans up resources", async () => {
    const store = await freshStore();
    const adapter = new FakeHostAdapter({ buildDigest: "sha256:9999999999999999" });
    const manager = managerFor(store, adapter);
    const environment = await saveEnv(store);
    const input = await reserveInput(store, { environment });
    const lease = await manager.reserve(input);
    await expect(manager.prepare({
      leaseId: lease.id,
      owner: "runner-1",
      epoch: lease.leaseEpoch,
      environment,
      scope: input.scope,
    })).rejects.toMatchObject({ code: "ENVIRONMENT_BUILD_MISMATCH" });
    expect((await manager.getLease(lease.id))?.phase).toBe("failed");
    expect(adapter.cleanupCalls).toBe(1);

    const store2 = await freshStore();
    const adapter2 = new FakeHostAdapter({ buildDigest: undefined });
    // Fake adapter reports requested digest if configured undefined; instead force empty observed digest.
    const original = adapter2.checkReadiness.bind(adapter2);
    adapter2.checkReadiness = async (req) => ({ ...(await original(req)), buildDigest: undefined });
    const manager2 = managerFor(store2, adapter2);
    const environment2 = await saveEnv(store2, { ...baseDefinition, id: "env-unverified" });
    const input2 = await reserveInput(store2, { environment: environment2 });
    const lease2 = await manager2.reserve(input2);
    await expect(manager2.prepare({
      leaseId: lease2.id,
      owner: "runner-1",
      epoch: lease2.leaseEpoch,
      environment: environment2,
      scope: input2.scope,
    })).rejects.toMatchObject({ code: "ENVIRONMENT_BUILD_UNVERIFIED" });
  });

  it("captures evidence before teardown and fails closed when cleanup fails, then reconciles leases", async () => {
    const store = await freshStore();
    const adapter = new FakeHostAdapter();
    let now = "2026-02-01T00:00:00.000Z";
    const manager = managerFor(store, adapter, () => now);
    const environment = await saveEnv(store);
    const input = await reserveInput(store, { environment });
    const lease = await manager.reserve(input);
    await manager.prepare({ leaseId: lease.id, owner: "runner-1", epoch: lease.leaseEpoch, environment, scope: input.scope });

    adapter.cleanupShouldFail = true;
    await expect(manager.release({ leaseId: lease.id, owner: "runner-1", epoch: lease.leaseEpoch }))
      .rejects.toBeInstanceOf(EnvironmentHostError);
    const failed = await manager.getLease(lease.id);
    expect(failed?.phase).toBe("failed");
    expect(failed?.quarantineId).toBeTruthy();
    expect(adapter.cleanupCalls).toBe(1);

    // New lease, expired without release -> reconcile cleans it and releases.
    const other = await manager.reserve(await reserveInput(store, {
      environment,
      scopeOverrides: { repetition: 2 },
      jobId: "job-2",
    }));
    await manager.prepare({ leaseId: other.id, owner: "runner-1", epoch: other.leaseEpoch, environment, scope: scope({
      environmentId: environment.id,
      environmentRevision: environment.revision,
      repetition: 2,
    }) });
    adapter.cleanupShouldFail = false;
    now = "2026-02-01T00:02:00.000Z";
    const reconciled = await manager.reconcile();
    expect(reconciled.releasedLeaseIds).toContain(other.id);
    expect((await manager.getLease(other.id))?.phase).toBe("released");
    // First failed lease is still quarantined until cleanup succeeds.
    const inventoryAfter = await manager.inventory();
    expect(inventoryAfter.quarantines.some((entry) => entry.leaseId === lease.id)).toBe(true);
    const cloneCheck = await manager.retryCleanup({ leaseId: lease.id, actor: "operator" });
    expect(cloneCheck.released).toBe(true);
    expect((await manager.inventory()).quarantines).toEqual([]);
  });

  it("cancels leases from a controller with evidence and cleanup", async () => {
    const store = await freshStore();
    const adapter = new FakeHostAdapter();
    const manager = managerFor(store, adapter);
    const environment = await saveEnv(store);
    const input = await reserveInput(store, { environment });
    const lease = await manager.reserve(input);
    await manager.prepare({ leaseId: lease.id, owner: "runner-1", epoch: lease.leaseEpoch, environment, scope: input.scope });
    await expect(manager.cancelLease({ leaseId: lease.id, epoch: 99 })).rejects.toBeInstanceOf(EnvironmentLeaseFencedError);
    const cancelled = await manager.cancelLease({ leaseId: lease.id, epoch: 1, reason: "controller cancelled" });
    expect(cancelled.lease.phase).toBe("released");
    expect(cancelled.lease.cleanupStatus).toBe("cleaned");
    expect(cancelled.evidence?.leaseId).toBe(lease.id);
  });
});

describe("connected mode", () => {
  const actor = { workspaceId: "ws-test", actor: "owner-user" };

  function json(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }

  async function seedAgentConnection(store: SqliteEvalStore) {
    await createWorkspaceConnection(store, {
      id: "conn-agent",
      workspaceId: "ws-test",
      name: "Nexus agent server",
      kind: "agent-server",
      destination: "https://nexus.example.test",
      authType: "none",
      accountId: "principal-1",
      tenantId: "tenant-1",
      scopes: ["agents:read"],
      allowedTools: ["chat"],
      owner: "owner-user",
    });
    const tested = await testWorkspaceConnection(store, "conn-agent", {
      actor,
      fetchImpl: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname;
        if (path === "/health") return json({ ok: true, serverVersion: "1.2.3" });
        if (path === "/v1/auth/me") return json({ tenantId: "tenant-1", principalId: "principal-1", serverVersion: "1.2.3", grants: ["agents:read"] });
        if (path === "/v1/agents") return json({ agents: [] });
        return json({}, 404);
      }) as unknown as typeof fetch,
    });
    expect(tested.ok).toBe(true);
  }

  it("verifies an agent through read-only requests with zero mutations", async () => {
    const store = await freshStore();
    await seedAgentConnection(store);
    const methods: string[] = [];
    const paths: string[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      methods.push(String(init?.method ?? "GET"));
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === "/health") return json({ ok: true, serverVersion: "1.2.3" });
      if (path === "/v1/auth/me") return json({ tenantId: "tenant-1", principalId: "principal-1", serverVersion: "1.2.3", grants: ["agents:read"] });
      if (path === "/v1/agents/agent-1") return json({ agent: { latestVersion: 4, deploymentId: "dep-1" } });
      return json({}, 404);
    }) as unknown as typeof fetch;
    const evidence = await verifyConnectedInvocation({
      store,
      connectionId: "conn-agent",
      agentId: "agent-1",
      actor,
      fetchImpl,
    });
    expect(evidence.ok).toBe(true);
    expect(evidence.mutationsPerformed).toBe(0);
    expect(evidence.profileDeployments).toBe(0);
    expect(evidence.resetsPerformed).toBe(0);
    expect(evidence.observed.agentFound).toBe(true);
    expect(evidence.observed.agentVersion).toBe(4);
    expect(evidence.observed.tenantId).toBe("tenant-1");
    expect(methods.every((method) => method === "GET")).toBe(true);
    expect(paths).toEqual(["/health", "/v1/auth/me", "/v1/agents/agent-1"]);
    expect(evidence.unverified.length).toBeGreaterThan(0);
    expect(evidence.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(evidence)).not.toContain("Bearer");
  });

  it("reports blockers for tenant mismatch, missing scopes and absent agents without mutating", async () => {
    const store = await freshStore();
    await seedAgentConnection(store);
    const fetchImpl = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === "/health") return json({ ok: true });
      if (path === "/v1/auth/me") return json({ tenantId: "other-tenant", principalId: "other-principal", grants: [] });
      if (path === "/v1/agents/missing") return json({}, 404);
      return json({}, 404);
    }) as unknown as typeof fetch;
    const evidence = await verifyConnectedInvocation({
      store,
      connectionId: "conn-agent",
      agentId: "missing",
      actor,
      fetchImpl,
    });
    expect(evidence.ok).toBe(false);
    expect(evidence.blockers).toEqual([
      "connected_agent_not_found",
      "connection_account_mismatch",
      "connection_scope_missing",
      "connection_tenant_mismatch",
    ]);
    expect(evidence.mutationsPerformed).toBe(0);
    expect(evidence.unverified).toContain("server session isolation and business data effects are not controlled in connected mode");
  });
});
