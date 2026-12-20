import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@kasitek/evals-contracts";
import {
  PersistentServerManager,
  createNexusPersistentServers,
  loadNexusPersistentServerConfigs,
  normalizeNexusPersistentServerConfig,
  type PersistentServerEntry,
} from "../src/index.js";
import { createEvalStore, type EvalStore } from "../src/store/index.js";
import { deriveEnvironmentScope } from "../src/environment-scope.js";

const DIGEST = `sha256:${"c".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"d".repeat(64)}`;
const ADMIN_KEY = "sk_test_persistent_admin_123456";

interface FakeNexusState {
  buildDigest?: string;
  buildId?: string;
  serverVersion: string;
  capabilityVersion: number;
  disabled: boolean;
  role: "admin" | "user";
  tenantId: string;
  dirty: boolean;
  seed: JsonObject | null;
  generation: number;
  activeRuns: number;
  failReset: boolean;
  resetNoop: boolean;
  seenScopeIds: string[];
  requests: string[];
}

async function startFakeNexus(overrides: Partial<FakeNexusState> = {}): Promise<{
  baseUrl: string;
  state: FakeNexusState;
  close: () => Promise<void>;
}> {
  const state: FakeNexusState = {
    buildDigest: DIGEST,
    buildId: "nexus-build-c",
    serverVersion: "1.0.0-test",
    capabilityVersion: 1,
    disabled: false,
    role: "admin",
    tenantId: "tenant-eval",
    dirty: false,
    seed: null,
    generation: 0,
    activeRuns: 0,
    failReset: false,
    resetNoop: false,
    seenScopeIds: [],
    requests: [],
    ...overrides,
  };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      state.requests.push(`${request.method} ${path}`);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> : {};
      const send = (status: number, payload: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (path === "/ready") {
        return send(200, {
          status: "ready",
          serverVersion: state.serverVersion,
          ...(state.buildId ? { buildId: state.buildId } : {}),
          ...(state.buildDigest ? { buildDigest: state.buildDigest } : {}),
        });
      }
      if (request.headers.authorization !== `Bearer ${ADMIN_KEY}`) {
        return send(401, { error: { code: "UNAUTHORIZED", message: "A valid bearer API key is required" } });
      }
      if (path === "/v1/auth/me") {
        return send(200, {
          tenantId: state.tenantId,
          principalId: "principal-eval",
          role: state.role,
          grants: state.role === "admin" ? ["*"] : [],
          serverVersion: state.serverVersion,
        });
      }
      if (path === "/v1/eval/v1/capabilities") {
        if (state.disabled) {
          return send(403, {
            error: { code: "EVALUATION_TEST_CAPABILITY_DISABLED", message: "evaluation test scope capability is disabled on this server" },
          });
        }
        return send(200, {
          version: state.capabilityVersion,
          operations: ["state", "seed", "reset"],
          verifiedReset: true,
          serverVersion: state.serverVersion,
          ...(state.buildId ? { buildId: state.buildId } : {}),
          ...(state.buildDigest ? { buildDigest: state.buildDigest } : {}),
        });
      }
      const match = path.match(/^\/v1\/eval\/v1\/scopes\/([^/]+)\/(state|seed|reset)$/);
      if (!match) return send(404, { error: { code: "NOT_FOUND", message: "not found" } });
      if (state.disabled) {
        return send(403, {
          error: { code: "EVALUATION_TEST_CAPABILITY_DISABLED", message: "evaluation test scope capability is disabled on this server" },
        });
      }
      const scopeId = decodeURIComponent(match[1]!);
      const action = match[2];
      state.seenScopeIds.push(scopeId);
      const empty = !state.dirty && state.seed === null && state.activeRuns === 0;
      const statePayload = {
        capabilityVersion: state.capabilityVersion,
        scopeId,
        empty,
        counts: { agents: state.dirty ? 1 : 0 },
        nonzero: state.dirty ? [{ table: "agents", count: 1 }] : [],
        activeRuns: state.activeRuns,
        seededScopes: state.seed === null ? [] : [scopeId],
        generation: state.generation,
        seed: state.seed,
        serverVersion: state.serverVersion,
        ...(state.buildId ? { buildId: state.buildId } : {}),
        ...(state.buildDigest ? { buildDigest: state.buildDigest } : {}),
      };
      if (action === "state" && request.method === "GET") return send(200, statePayload);
      if (action === "seed" && request.method === "POST") {
        if (state.activeRuns > 0) return send(409, { error: { code: "ACTIVE_RUNS", message: "cannot seed while runs are active" } });
        if (!empty) return send(409, { error: { code: "SCOPE_NOT_EMPTY", message: "scope is not empty" } });
        if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
          return send(400, { error: { code: "INVALID_SEED", message: "data must be a JSON object" } });
        }
        state.dirty = true;
        state.seed = body.data as JsonObject;
        state.generation += 1;
        return send(200, {
          ok: true,
          scopeId,
          generation: state.generation,
          serverVersion: state.serverVersion,
          ...(state.buildId ? { buildId: state.buildId } : {}),
          ...(state.buildDigest ? { buildDigest: state.buildDigest } : {}),
        });
      }
      if (action === "reset" && request.method === "POST") {
        if (state.activeRuns > 0) return send(409, { error: { code: "ACTIVE_RUNS", message: "cannot reset persistent scope while runs are active" } });
        if (state.failReset) return send(500, { error: { code: "RESET_FAILED", message: "simulated reset failure" } });
        state.generation += 1;
        if (!state.resetNoop) {
          state.dirty = false;
          state.seed = null;
        }
        return send(200, {
          ok: true,
          scopeId,
          empty: true,
          deleted: {},
          generation: state.generation,
          serverVersion: state.serverVersion,
          ...(state.buildId ? { buildId: state.buildId } : {}),
          ...(state.buildDigest ? { buildDigest: state.buildDigest } : {}),
        });
      }
      return send(404, { error: { code: "NOT_FOUND", message: "not found" } });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake nexus address missing");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function baseConfig(baseUrl: string, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1.0",
    serverId: "nexus-persistent-a",
    baseUrl,
    credentialRef: "env:NEXUS_EVAL_TEST_ADMIN_KEY",
    connectionRef: "conn-nexus-eval",
    adapterId: "nexus-agent-server",
    testOnly: true,
    resetMode: "verified-reset",
    expectedBuildDigest: DIGEST,
    expectedServerVersion: "1.0.0-test",
    tenantId: "tenant-eval",
    ...overrides,
  };
}

function entryFor(baseUrl: string, overrides: Record<string, unknown> = {}): PersistentServerEntry {
  const config = normalizeNexusPersistentServerConfig(baseConfig(baseUrl, overrides));
  const [entry] = createNexusPersistentServers({
    configs: [config],
    resolveSecret: () => ADMIN_KEY,
  });
  if (!entry) throw new Error("entry missing");
  return entry;
}

function leaseInput(serverId: string, scopeId: string, executionId = "exec-1", jobId = "job-1") {
  const workspaceId = "ws-test";
  const environmentId = "env-persistent";
  return {
    serverId,
    scope: deriveEnvironmentScope({
      workspaceId,
      environmentId,
      environmentRevision: 1,
      executionId,
      arm: "baseline" as const,
      profileId: "profile-a",
      suiteId: "suite-a",
      caseId: "case-a",
      repetition: 1,
    }),
    executionId,
    jobId,
    arm: "baseline" as const,
    attempt: 1,
    owner: `persistent:${serverId}`,
  };
}

const tempDirs: string[] = [];
const stores: EvalStore[] = [];

async function freshStore(): Promise<EvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-persistent-driver-test-"));
  tempDirs.push(dir);
  const store = await createEvalStore({ path: join(dir, "evals.db"), forceLocal: true, databaseUrl: null });
  stores.push(store);
  return store;
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Nexus persistent server configuration and driver", () => {
  it("validates explicit test-only registration and refuses raw secrets or unverified build pins", () => {
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000"), 0)).not.toThrow();
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000", { testOnly: false }), 0))
      .toThrow(/testOnly/);
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000", { resetMode: "none" }), 0))
      .toThrow(/verified-reset/);
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000", { credentialRef: "sk-live-secret" }), 0))
      .toThrow(/host-local secret reference/);
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000", { expectedBuildDigest: undefined }), 0))
      .toThrow(/expectedBuildDigest/);
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000", { isolatedNamespaces: true }), 0))
      .toThrow(/isolatedNamespaces/);
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000", { maxConcurrentLeases: 2, isolatedNamespaces: false }), 0))
      .toThrow(/isolatedNamespaces/);
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000", { connectionRef: undefined, runtimeRef: undefined }), 0))
      .toThrow(/connectionRef or runtimeRef/);
    expect(() => normalizeNexusPersistentServerConfig(baseConfig("http://127.0.0.1:4000", { extra: true }), 0))
      .toThrow(/unknown field/);
  });

  it("loads host-local configuration fail-closed when malformed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-persistent-config-test-"));
    tempDirs.push(dir);
    expect(await loadNexusPersistentServerConfigs(join(dir, "missing.json"))).toEqual([]);
    const valid = join(dir, "valid.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(valid, JSON.stringify({ schemaVersion: "1.0", servers: [baseConfig("http://127.0.0.1:4005")] }));
    const loaded = await loadNexusPersistentServerConfigs(valid);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.serverId).toBe("nexus-persistent-a");
    const invalid = join(dir, "invalid.json");
    await writeFile(invalid, JSON.stringify({ schemaVersion: "2.0", servers: [] }));
    await expect(loadNexusPersistentServerConfigs(invalid)).rejects.toThrow(/schemaVersion/);
  });

  it("verifies observed build identity, seed/reset and quarantine recovery against a versioned test-scope server", async () => {
    const fake = await startFakeNexus();
    try {
      const store = await freshStore();
      const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
      const entry = entryFor(fake.baseUrl);
      await manager.register(entry.registration, entry.driver);
      const lease = await manager.acquireLease(leaseInput(entry.registration.serverId, "scope-1"));
      expect(lease.provider).toBe("persistent:nexus-persistent-a");
      const prepared = await manager.prepareTrial({
        leaseId: lease.id,
        owner: lease.owner,
        epoch: lease.leaseEpoch,
        driver: entry.driver,
        seed: { memory: [{ id: "seed-1", text: "remember order 42" }] },
      });
      expect(prepared.phase).toBe("ready");
      expect(prepared.resetStatus).toBe("seeded");
      expect(fake.state.seed).toEqual({ memory: [{ id: "seed-1", text: "remember order 42" }] });

      const probe = await entry.driver.probe!({ serverId: entry.registration.serverId, scopeId: "scope-1" });
      expect(probe).toMatchObject({
        capabilityVersion: 1,
        scopeId: "scope-1",
        empty: false,
        buildDigest: DIGEST,
        serverVersion: "1.0.0-test",
      });

      const finished = await manager.finishTrial({
        leaseId: lease.id,
        owner: lease.owner,
        epoch: lease.leaseEpoch,
        driver: entry.driver,
      });
      expect(finished.phase).toBe("released");
      expect(finished.resetStatus).toBe("reset");
      expect(finished.cleanupStatus).toBe("cleaned");
      expect(fake.state.dirty).toBe(false);
      expect(fake.state.seed).toBeNull();
      expect((await entry.driver.verifyEmpty({ serverId: entry.registration.serverId, scopeId: "scope-1" })).empty).toBe(true);

      // A second lease must verify empty state before reuse and isolate by server id.
      const lease2 = await manager.acquireLease(leaseInput(entry.registration.serverId, "scope-2", "exec-2", "job-2"));
      expect(lease2.scopeId).not.toBe("scope-1");

      // Dirty pre-trial state is quarantined; retry only releases after a verified reset.
      fake.state.dirty = true;
      const dirtyLease = await manager.acquireLease(leaseInput(entry.registration.serverId, "scope-3", "exec-3", "job-3")).catch((error) => error);
      expect((dirtyLease as { code?: string }).code).toBe("PERSISTENT_BUSY");
      await manager.finishTrial({
        leaseId: lease2.id,
        owner: lease2.owner,
        epoch: lease2.leaseEpoch,
        driver: entry.driver,
      }).catch(() => undefined);
      // Reset scope-2 again now that the server is clean enough for retry; then
      // inject dirty state directly just before a fresh trial to force quarantine.
      fake.state.dirty = false;
      const lease3 = await manager.acquireLease(leaseInput(entry.registration.serverId, "scope-4", "exec-4", "job-4"));
      fake.state.dirty = true;
      const failedPrepare = await manager.prepareTrial({
        leaseId: lease3.id,
        owner: lease3.owner,
        epoch: lease3.leaseEpoch,
        driver: entry.driver,
      }).catch((error) => error as { code?: string });
      expect(failedPrepare.code).toBe("PERSISTENT_NOT_EMPTY");
      const quarantines = await manager.activeQuarantines(entry.registration.serverId);
      expect(quarantines).toHaveLength(1);
      await expect(manager.acquireLease(leaseInput(entry.registration.serverId, "scope-5", "exec-5", "job-5")))
        .rejects.toMatchObject({ code: "PERSISTENT_QUARANTINED" });
      // The quarantined server can be re-registered only explicitly for retry.
      const retryEntry = entryFor(fake.baseUrl);
      const retryManager = new PersistentServerManager({ store, workspaceId: "ws-test" });
      await retryManager.register(retryEntry.registration, retryEntry.driver, { allowQuarantined: true });
      fake.state.dirty = true;
      const blockedRetry = await retryManager.retryReset({
        quarantineId: quarantines[0]!.id,
        driver: retryEntry.driver,
        actor: "operator",
      });
      expect(blockedRetry.released).toBe(true);
      expect(fake.state.dirty).toBe(false);
      expect(await retryManager.activeQuarantines(entry.registration.serverId)).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it("quarantines when reset reports success but read-back still proves dirty state", async () => {
    const fake = await startFakeNexus();
    try {
      const store = await freshStore();
      const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
      const entry = entryFor(fake.baseUrl);
      await manager.register(entry.registration, entry.driver);
      const lease = await manager.acquireLease(leaseInput(entry.registration.serverId, "scope-noop"));
      await manager.prepareTrial({
        leaseId: lease.id,
        owner: lease.owner,
        epoch: lease.leaseEpoch,
        driver: entry.driver,
        seed: { records: [1] },
      });
      fake.state.resetNoop = true;
      const failed = await manager.finishTrial({
        leaseId: lease.id,
        owner: lease.owner,
        epoch: lease.leaseEpoch,
        driver: entry.driver,
      }).catch((error) => error as { code?: string; message?: string });
      expect(failed.code).toBe("PERSISTENT_RESET_FAILED");
      expect(failed.message).toMatch(/not empty after reset/);
      expect((await manager.activeQuarantines(entry.registration.serverId)).length).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it("fails closed on missing/mismatched build identity, disabled capability and tenant drift", async () => {
    const missing = await startFakeNexus({ buildDigest: undefined });
    try {
      const store = await freshStore();
      const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
      const entry = entryFor(missing.baseUrl);
      await expect(manager.register(entry.registration, entry.driver)).rejects.toMatchObject({ code: "PERSISTENT_BUILD_UNVERIFIED" });
    } finally {
      await missing.close();
    }

    const mismatch = await startFakeNexus({ buildDigest: OTHER_DIGEST });
    try {
      const store = await freshStore();
      const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
      const entry = entryFor(mismatch.baseUrl);
      await expect(manager.register(entry.registration, entry.driver)).rejects.toMatchObject({ code: "PERSISTENT_BUILD_MISMATCH" });
    } finally {
      await mismatch.close();
    }

    const disabled = await startFakeNexus({ disabled: true });
    try {
      const store = await freshStore();
      const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
      const entry = entryFor(disabled.baseUrl);
      await expect(manager.register(entry.registration, entry.driver)).rejects.toMatchObject({ code: "PERSISTENT_CAPABILITY_MISSING" });
    } finally {
      await disabled.close();
    }

    const wrongTenant = await startFakeNexus({ tenantId: "tenant-production" });
    try {
      const store = await freshStore();
      const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
      const entry = entryFor(wrongTenant.baseUrl);
      await expect(manager.register(entry.registration, entry.driver)).rejects.toMatchObject({ code: "PERSISTENT_TENANT_MISMATCH" });
    } finally {
      await wrongTenant.close();
    }
  });

  it("maintains exclusive leases per server and supports isolated namespace registration through generic drivers", async () => {
    const fake = await startFakeNexus();
    try {
      const store = await freshStore();
      const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
      const entry = entryFor(fake.baseUrl);
      await manager.register(entry.registration, entry.driver);
      const first = await manager.acquireLease(leaseInput(entry.registration.serverId, "tenant-a:scope", "exec-a", "job-a"));
      expect(first.provider).toBe("persistent:nexus-persistent-a");
      await expect(manager.acquireLease(leaseInput(entry.registration.serverId, "tenant-b:scope", "exec-b", "job-b")))
        .rejects.toMatchObject({ code: "PERSISTENT_BUSY" });

      // Isolation is opt-in on the generic registration contract and is not
      // claimed by the tenant-wide Nexus test-scope capability.
      await manager.register({
        serverId: "generic-isolated",
        runtimeRef: "ghcr.io/example/isolated-runtime:test",
        adapterId: "nexus-agent-server",
        testOnly: true,
        resetMode: "verified-reset",
        capabilities: ["seed", "reset", "verify-empty"],
        isolatedNamespaces: true,
        maxConcurrentLeases: 2,
      });
      const iso1 = await manager.acquireLease(leaseInput("generic-isolated", "tenant-a:scope", "exec-iso-a", "job-iso-a"));
      const iso2 = await manager.acquireLease(leaseInput("generic-isolated", "tenant-b:scope", "exec-iso-b", "job-iso-b"));
      expect(iso1.id).not.toBe(iso2.id);
      expect(iso1.provider).toBe("persistent:generic-isolated");
      expect((await manager.isReleaseEligible("generic-isolated")).eligible).toBe(true);
    } finally {
      await fake.close();
    }
  });
});
