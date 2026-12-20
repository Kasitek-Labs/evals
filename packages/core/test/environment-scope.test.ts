import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  EnvironmentDerivedScope,
  EnvironmentQuarantineRecord,
  JsonObject,
} from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import {
  EnvironmentScopeError,
  ExternalOperationTracker,
  ScopedStateStore,
  TestAccountBindingManager,
  assertChildScopeInherits,
  bindingReceiptSummary,
  deriveChildEnvironmentScope,
  deriveEnvironmentScope,
  type ExternalServiceAdapter,
} from "../src/environment-scope.js";
import {
  PersistentServerError,
  PersistentServerManager,
  type PersistentServerDriver,
} from "../src/persistent-server.js";
import { createWorkspaceConnection, testWorkspaceConnection } from "../src/workspace-connections.js";

const dirs: string[] = [];
const previousKey = process.env.EVALS_SECRETS_KEY;

beforeAll(() => {
  process.env.EVALS_SECRETS_KEY = "test-vault-key-for-environment-scope";
});
afterAll(() => {
  if (previousKey === undefined) delete process.env.EVALS_SECRETS_KEY;
  else process.env.EVALS_SECRETS_KEY = previousKey;
});
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function freshStore(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-scope-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

function scope(overrides: Partial<Parameters<typeof deriveEnvironmentScope>[0]> = {}): EnvironmentDerivedScope {
  return deriveEnvironmentScope({
    workspaceId: "ws-test",
    environmentId: "env-1",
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

function okResponse(): Response {
  return new Response(JSON.stringify({ ok: true, tools: [{ name: "lookup", inputSchema: { type: "object" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("environment scope derivation", () => {
  it("derives deterministic scopes unique per arm, repetition, case and execution", () => {
    const a = scope();
    const b = scope();
    expect(a).toEqual(b);
    expect(a.scopeId).toMatch(/^[a-f0-9]{64}$/);
    expect(scope({ arm: "candidate" }).scopeId).not.toBe(a.scopeId);
    expect(scope({ repetition: 2 }).scopeId).not.toBe(a.scopeId);
    expect(scope({ caseId: "case-2" }).scopeId).not.toBe(a.scopeId);
    expect(scope({ executionId: "exec-2" }).scopeId).not.toBe(a.scopeId);
    expect(a.namespace).toContain("baseline");
    expect(a.labels["evals.scope"]).toBe(a.scopeId);
    expect(a.trialKey).toContain(":r1");
  });

  it("fails closed on invalid scope inputs", () => {
    expect(() => scope({ environmentRevision: 0 })).toThrow(EnvironmentScopeError);
    expect(() => scope({ repetition: 0 })).toThrow(EnvironmentScopeError);
    expect(() => scope({ caseId: "" })).toThrow(EnvironmentScopeError);
  });

  it("derives child scopes that inherit identity labels but not state", async () => {
    const store = new ScopedStateStore("ws-test");
    const parent = scope();
    const child = deriveChildEnvironmentScope(parent, "subtask-1");
    expect(child.scopeId).not.toBe(parent.scopeId);
    expect(child.namespace.startsWith(parent.namespace)).toBe(true);
    expect(child.labels["evals.parent-scope"]).toBe(parent.scopeId);
    expect(child.caseId).not.toBe(parent.caseId);
    assertChildScopeInherits(parent, child);
    expect(() => assertChildScopeInherits(parent, scope({ arm: "candidate" }))).toThrow(EnvironmentScopeError);

    expect(store.set(parent.scopeId, "k", "parent")).toBe(true);
    expect(store.set(child.scopeId, "k", "child")).toBe(true);
    expect(store.get(parent.scopeId, "k")).toBe("parent");
    expect(store.get(child.scopeId, "k")).toBe("child");
  });

  it("proves trial isolation with the shared isolation scenario", async () => {
    const state = new ScopedStateStore("ws-test", () => "2026-01-01T00:00:00.000Z");
    const result = await state.proveTrialIsolation({
      trialA: scope({ repetition: 1 }),
      trialB: scope({ repetition: 2 }),
      key: "preferred_contact",
      value: "email",
    });
    expect(result.verdict).toBe("isolated");
    // The scenario intentionally attempts one cross-trial write that must be denied.
    expect(result.mockWrites.every((write) => write.workspaceId === "ws-test")).toBe(true);
  });
});

describe("test account binding manager", () => {
  const actor = { workspaceId: "ws-test", actor: "owner-user" };

  const toolProbe = (async () => ({
    checks: [{ name: "tool_endpoint", ok: true, detail: "tool endpoint reachable" }],
    observed: {
      destination: "https://crm.example.test",
      accountId: "acct-test",
      tenantId: "tenant-test",
      grantedScopes: ["crm:read"],
      toolSchemaDigest: "schema-v1",
    },
    blockers: [],
  })) as never;

  async function seedToolConnection(store: SqliteEvalStore) {
    await createWorkspaceConnection(store, {
      id: "conn-crm",
      workspaceId: "ws-test",
      name: "CRM test",
      kind: "tool",
      service: "crm",
      destination: "https://crm.example.test",
      authType: "none",
      accountId: "acct-test",
      tenantId: "tenant-test",
      scopes: ["crm:read"],
      allowedTools: ["lookup"],
      owner: "owner-user",
    });
    const probe = (async () => ({
      checks: [{ name: "tool_endpoint", ok: true, detail: "tool endpoint reachable" }],
      observed: {
        destination: "https://crm.example.test",
        accountId: "acct-test",
        tenantId: "tenant-test",
        grantedScopes: ["crm:read"],
        toolSchemaDigest: "schema-v1",
      },
      blockers: [],
    }));
    const tested = await testWorkspaceConnection(store, "conn-crm", {
      actor,
      fetchImpl: (async () => okResponse()) as unknown as typeof fetch,
      probe: probe as never,
    });
    expect(tested.ok).toBe(true);
  }

  it("prepares allowlisted bindings with redacted receipts and host-only secrets", async () => {
    const store = await freshStore();
    await seedToolConnection(store);
    const cleaned: string[] = [];
    const manager = new TestAccountBindingManager({
      store,
      workspaceId: "ws-test",
      actor,
      probe: toolProbe as never,
      now: () => "2026-02-01T00:00:00.000Z",
      cleanupBinding: async (binding) => { cleaned.push(binding.requirement); },
    });
    const prepared = await manager.prepare({
      scopeId: scope().scopeId,
      requirements: [{ requirement: "crm", connectionId: "conn-crm", allowedTools: ["lookup"], scopes: ["crm:read"], effect: "read" }],
    });
    expect(prepared.receipt.cleanupStatus).toBe("pending");
    expect(prepared.receipt.redacted).toBe(true);
    expect(prepared.receipt.bindings[0]).toMatchObject({
      requirement: "crm",
      connectionId: "conn-crm",
      allowedTools: ["lookup"],
      ownedByRun: true,
    });
    expect(Object.keys(prepared.secrets)).toEqual(["crm"]);

    const verified = await manager.verify({
      scopeId: scope().scopeId,
      bindings: prepared.receipt.bindings,
      fetchImpl: (async () => okResponse()) as unknown as typeof fetch,
    });
    expect(verified.ok).toBe(true);
    expect(verified.blockers).toEqual([]);

    const cleanup = await manager.cleanup({ scopeId: scope().scopeId, bindings: prepared.receipt.bindings });
    expect(cleanup.cleanupStatus).toBe("cleaned");
    expect(cleaned).toEqual(["crm"]);
    const summary = bindingReceiptSummary(cleanup);
    expect(summary.redacted).toBe(true);
    expect(JSON.stringify(summary)).not.toContain("sk_");
  });

  it("fails closed for unapproved write effects, unrestricted tools, scopes and schema drift", async () => {
    const store = await freshStore();
    await seedToolConnection(store);
    const manager = new TestAccountBindingManager({ store, workspaceId: "ws-test", actor, probe: toolProbe as never });
    await expect(manager.prepare({
      scopeId: scope().scopeId,
      requirements: [{ requirement: "crm", connectionId: "conn-crm", effect: "write" }],
    })).rejects.toMatchObject({ code: "CONNECTION_EFFECT_UNAPPROVED" });
    await expect(manager.prepare({
      scopeId: scope().scopeId,
      requirements: [{ requirement: "crm", connectionId: "conn-crm", allowedTools: ["delete-all"] }],
    })).rejects.toMatchObject({ code: "CONNECTION_TOOL_NOT_ALLOWED" });
    await expect(manager.prepare({
      scopeId: scope().scopeId,
      requirements: [{ requirement: "crm", connectionId: "conn-crm", scopes: ["crm:write"] }],
    })).rejects.toMatchObject({ code: "CONNECTION_SCOPE_MISSING" });
    const prepared = await manager.prepare({
      scopeId: scope().scopeId,
      requirements: [{ requirement: "crm", connectionId: "conn-crm", allowedTools: ["lookup"] }],
    });
    // Simulate a drifted tool schema digest recorded on the binding.
    const drifted = prepared.receipt.bindings.map((binding) => ({ ...binding, toolSchemaDigest: "stale-digest" }));
    const verified = await manager.verify({
      scopeId: scope().scopeId,
      bindings: drifted,
      fetchImpl: (async () => okResponse()) as unknown as typeof fetch,
    }).catch(() => undefined);
    // The probe runs without a custom schema-override; re-run with a stable store probe.
    if (!verified) throw new Error("verify threw unexpectedly");
    expect(verified.ok).toBe(false);
    expect(verified.blockers).toContain("connection_tool_schema_drift");
  });
});

class FakeExternalAdapter implements ExternalServiceAdapter {
  readonly service = "fake-crm";
  readonly objects = new Map<string, { scopeId: string; operation: string }>();
  failCleanup = false;
  createCount = 0;
  failVerification = false;

  async create(input: { scopeId: string; idempotencyKey: string; operation: string }): Promise<{ objectId: string; detail?: JsonObject }> {
    this.createCount += 1;
    const objectId = `obj-${input.idempotencyKey}`;
    this.objects.set(objectId, { scopeId: input.scopeId, operation: input.operation });
    return { objectId, detail: { idempotencyKey: input.idempotencyKey } };
  }

  async find(input: { objectId?: string; idempotencyKey: string }): Promise<{ objectId: string; detail?: JsonObject } | undefined> {
    if (this.failVerification) return undefined;
    const objectId = input.objectId ?? `obj-${input.idempotencyKey}`;
    const stored = this.objects.get(objectId);
    if (!stored) return undefined;
    return { objectId, detail: { scopeId: stored.scopeId } };
  }

  async cleanup(input: { objectId: string }): Promise<{ removed: boolean }> {
    if (this.failCleanup) return { removed: false };
    return { removed: this.objects.delete(input.objectId) };
  }
}

describe("external operation tracker", () => {
  it("persists receipts, deduplicates idempotent writes and cleans up with verification", async () => {
    const store = await freshStore();
    const adapter = new FakeExternalAdapter();
    const tracker = new ExternalOperationTracker({
      store,
      workspaceId: "ws-test",
      adapter,
      now: () => "2026-02-01T00:00:00.000Z",
    });
    const first = await tracker.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-1",
      operation: "create-contact",
      payload: { name: "Ada" },
      effect: "write",
    });
    expect(first.duplicate).toBe(false);
    expect(first.receipt.status).toBe("verified");
    const second = await tracker.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-1",
      operation: "create-contact",
      payload: { name: "Ada" },
      effect: "write",
    });
    expect(second.duplicate).toBe(true);
    expect(adapter.createCount).toBe(1);

    const cleanup = await tracker.cleanupScope({ scopeId: scope().scopeId });
    expect(cleanup.failed).toEqual([]);
    expect(cleanup.cleaned).toEqual(["obj-key-1"]);
    expect(adapter.objects.size).toBe(0);
    const receipts = await store.listExternalOperationReceipts({ workspaceId: "ws-test", scopeId: scope().scopeId });
    expect(receipts[0]?.status).toBe("cleaned");
  });

  it("reconciles a pending receipt after a crash before acknowledgement without duplicating", async () => {
    const store = await freshStore();
    const adapter = new FakeExternalAdapter();
    const tracker = new ExternalOperationTracker({ store, workspaceId: "ws-test", adapter });
    const scopeId = scope().scopeId;
    await adapter.create({ scopeId, idempotencyKey: "key-crash", operation: "create-contact", payload: {} });
    await store.saveExternalOperationReceipt({
      id: "receipt-crash",
      workspaceId: "ws-test",
      scopeId,
      service: "fake-crm",
      idempotencyKey: "key-crash",
      operation: "create-contact",
      status: "pending",
      effect: "write",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const result = await tracker.perform({
      scopeId,
      idempotencyKey: "key-crash",
      operation: "create-contact",
      payload: {},
      effect: "write",
    });
    expect(result.receipt.status).toBe("verified");
    expect(adapter.createCount).toBe(1);
  });

  it("blocks unapproved irreversible destinations and production tenants", async () => {
    const store = await freshStore();
    const tracker = new ExternalOperationTracker({
      store,
      workspaceId: "ws-test",
      adapter: new FakeExternalAdapter(),
      limits: {
        approvedIrreversibleDestinations: ["sandbox.example.test"],
        blockedTenants: ["prod-tenant"],
      },
    });
    await expect(tracker.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-irr",
      operation: "send-email",
      payload: {},
      effect: "irreversible",
      destination: "https://mail.production.example.test",
    })).rejects.toMatchObject({ code: "IRREVERSIBLE_DESTINATION_BLOCKED" });
    await expect(tracker.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-irr-2",
      operation: "send-email",
      payload: {},
      effect: "irreversible",
      destination: "https://sandbox.example.test",
      tenantId: "prod-tenant",
    })).rejects.toMatchObject({ code: "IRREVERSIBLE_TENANT_BLOCKED" });
  });

  it("enforces call and cost limits and fails verification when effects are not observed", async () => {
    const store = await freshStore();
    const adapter = new FakeExternalAdapter();
    const tracker = new ExternalOperationTracker({
      store,
      workspaceId: "ws-test",
      adapter,
      limits: { maxCalls: 1, maxCostUsd: 0.5, costPerCallUsd: 0.25 },
    });
    await tracker.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-a",
      operation: "create",
      payload: {},
      effect: "write",
    });
    await expect(tracker.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-b",
      operation: "create",
      payload: {},
      effect: "write",
    })).rejects.toMatchObject({ code: "EXTERNAL_CALL_LIMIT" });

    const verifying = new ExternalOperationTracker({ store, workspaceId: "ws-test", adapter });
    adapter.failVerification = true;
    await expect(verifying.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-unverified",
      operation: "create",
      payload: {},
      effect: "write",
    })).rejects.toMatchObject({ code: "EXTERNAL_EFFECT_UNVERIFIED" });
    const receipt = (await store.listExternalOperationReceipts({
      workspaceId: "ws-test",
      idempotencyKey: "key-unverified",
    }))[0];
    expect(receipt?.status).toBe("failed");
    adapter.failVerification = false;
    await expect(verifying.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-unverified",
      operation: "create",
      payload: {},
      effect: "write",
    })).rejects.toMatchObject({ code: "EXTERNAL_OPERATION_FAILED" });
  });

  it("quarantines accounts when cleanup cannot be verified and clears after verified cleanup", async () => {
    const store = await freshStore();
    const adapter = new FakeExternalAdapter();
    const quarantines: EnvironmentQuarantineRecord[] = [];
    const tracker = new ExternalOperationTracker({
      store,
      workspaceId: "ws-test",
      adapter,
      onQuarantine: async (record) => { quarantines.push(record); },
    });
    await tracker.perform({
      scopeId: scope().scopeId,
      idempotencyKey: "key-q",
      operation: "create",
      payload: {},
      effect: "write",
    });
    adapter.failCleanup = true;
    const failed = await tracker.cleanupScope({ scopeId: scope().scopeId, accountId: "acct-test" });
    expect(failed.failed).toHaveLength(1);
    expect(failed.quarantined?.status).toBe("active");
    expect(failed.quarantined?.resourceId).toBe("acct-test");
    expect(quarantines).toHaveLength(1);

    adapter.failCleanup = false;
    const cleaned = await tracker.cleanupScope({ scopeId: scope().scopeId, accountId: "acct-test" });
    expect(cleaned.failed).toEqual([]);
    expect(cleaned.cleaned).toHaveLength(1);
  });
});

class FakePersistentDriver implements PersistentServerDriver {
  state = new Map<string, JsonObject>();
  failReset = false;
  capabilities() {
    return ["verified-reset", "isolation-namespaces"];
  }
  async verifyEmpty(input: { serverId: string; scopeId: string }) {
    return { empty: !this.state.has(input.scopeId), detail: this.state.has(input.scopeId) ? "data present" : "empty" };
  }
  async seed(input: { scopeId: string; data: JsonObject }) {
    this.state.set(input.scopeId, input.data);
  }
  async reset(input: { scopeId: string }) {
    if (this.failReset) return { ok: false, detail: "reset command failed" };
    this.state.delete(input.scopeId);
    return { ok: true };
  }
}

describe("persistent server manager", () => {
  const registration = {
    serverId: "persistent-1",
    connectionRef: "conn-persistent-test",
    adapterId: "nexus-agent-server",
    testOnly: true as const,
    resetMode: "verified-reset" as const,
    capabilities: ["verified-reset", "isolation-namespaces"],
  };

  function leaseInput(serverId = "persistent-1", overrides: Partial<Parameters<PersistentServerManager["acquireLease"]>[0]> = {}) {
    return {
      serverId,
      scope: scope(),
      executionId: "exec-1",
      jobId: "job-1",
      arm: "baseline" as const,
      attempt: 1,
      owner: "runner-1",
      ttlMs: 60_000,
      ...overrides,
    };
  }

  it("requires explicit test-only registration and verified reset capability", async () => {
    const store = await freshStore();
    const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
    await expect(manager.register({ ...registration, testOnly: false as unknown as true })).rejects.toBeInstanceOf(PersistentServerError);
    await expect(manager.register({ ...registration, resetMode: "none" as unknown as "verified-reset" })).rejects.toMatchObject({ code: "PERSISTENT_RESET_UNSUPPORTED" });
    const registered = await manager.register(registration, new FakePersistentDriver());
    expect(registered.serverId).toBe("persistent-1");
  });

  it("acquires leased access only for empty state, seeds, resets and verifies release eligibility", async () => {
    const store = await freshStore();
    const driver = new FakePersistentDriver();
    let now = "2026-03-01T00:00:00.000Z";
    const manager = new PersistentServerManager({ store, workspaceId: "ws-test", now: () => now });
    await manager.register(registration, driver);
    const lease = await manager.acquireLease(leaseInput());
    expect(lease.phase).toBe("reserved");
    expect(lease.resources[0]?.owned).toBe(false);
    await manager.heartbeat({ leaseId: lease.id, owner: "runner-1", epoch: 1, ttlMs: 120_000 });
    const second = await manager.acquireLease(leaseInput("persistent-1", { scope: scope({ repetition: 3 }), jobId: "job-3" })).catch((error) => error);
    expect(second).toBeInstanceOf(PersistentServerError);
    expect((second as PersistentServerError).code).toBe("PERSISTENT_BUSY");

    const prepared = await manager.prepareTrial({
      leaseId: lease.id,
      owner: "runner-1",
      epoch: 1,
      driver,
      seed: { welcome: "hello" },
    });
    expect(prepared.phase).toBe("ready");
    expect(prepared.resetStatus).toBe("seeded");
    const finished = await manager.finishTrial({ leaseId: lease.id, owner: "runner-1", epoch: 1, driver });
    expect(finished.phase).toBe("released");
    expect(finished.resetStatus).toBe("reset");
    expect(finished.cleanupStatus).toBe("cleaned");
    expect(driver.state.size).toBe(0);
    expect(await manager.isReleaseEligible("persistent-1")).toEqual({ eligible: true, reasons: [] });
    await expect(manager.releaseLease({ leaseId: lease.id, owner: "runner-1", epoch: 1 })).rejects.toMatchObject({ code: "LEASE_NOT_ACTIVE" });
  });

  it("rejects non-empty persistent state before a trial", async () => {
    const store = await freshStore();
    const driver = new FakePersistentDriver();
    const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
    await manager.register(registration, driver);
    const lease = await manager.acquireLease(leaseInput());
    driver.state.set(scope().scopeId, { stale: true });
    await expect(manager.prepareTrial({ leaseId: lease.id, owner: "runner-1", epoch: 1, driver }))
      .rejects.toMatchObject({ code: "PERSISTENT_NOT_EMPTY" });
  });

  it("quarantines on failed reset, blocks reuse and only releases after verified retry", async () => {
    const store = await freshStore();
    const driver = new FakePersistentDriver();
    const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
    await manager.register(registration, driver);
    const lease = await manager.acquireLease(leaseInput());
    await manager.prepareTrial({ leaseId: lease.id, owner: "runner-1", epoch: 1, driver, seed: { x: 1 } });
    driver.failReset = true;
    await expect(manager.finishTrial({ leaseId: lease.id, owner: "runner-1", epoch: 1, driver }))
      .rejects.toMatchObject({ code: "PERSISTENT_RESET_FAILED" });
    const quarantines = await manager.activeQuarantines("persistent-1");
    expect(quarantines).toHaveLength(1);
    await expect(manager.acquireLease(leaseInput("persistent-1", { scope: scope({ repetition: 2 }), jobId: "job-2" })))
      .rejects.toMatchObject({ code: "PERSISTENT_QUARANTINED" });
    expect((await manager.isReleaseEligible("persistent-1")).eligible).toBe(false);
    const retryFailed = await manager.retryReset({ quarantineId: quarantines[0]!.id, driver, actor: "operator" });
    expect(retryFailed.released).toBe(false);
    driver.failReset = false;
    const retry = await manager.retryReset({ quarantineId: quarantines[0]!.id, driver, actor: "operator" });
    expect(retry.released).toBe(true);
    expect(retry.quarantine.cleanupVerified).toBe(true);
    expect(await manager.activeQuarantines("persistent-1")).toEqual([]);
  });

  it("fences stale owners and quarantines expired leases whose reset fails", async () => {
    const store = await freshStore();
    const driver = new FakePersistentDriver();
    let now = "2026-03-01T00:00:00.000Z";
    const manager = new PersistentServerManager({ store, workspaceId: "ws-test", now: () => now, leaseTtlMs: 1_000 });
    await manager.register(registration, driver);
    const lease = await manager.acquireLease(leaseInput());
    await expect(manager.heartbeat({ leaseId: lease.id, owner: "other-runner", epoch: 1 }))
      .rejects.toMatchObject({ code: "LEASE_FENCED" });
    await manager.prepareTrial({ leaseId: lease.id, owner: "runner-1", epoch: 1, driver, seed: { x: 1 } });
    now = "2026-03-01T00:02:00.000Z";
    driver.failReset = true;
    const expired = await manager.expireLeases({ driver });
    expect(expired.expired).toBe(1);
    expect(expired.quarantined).toHaveLength(1);
    expect((await manager.activeQuarantines("persistent-1")).length).toBe(1);
  });
});
