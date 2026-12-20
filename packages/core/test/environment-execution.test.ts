import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  EnvironmentArmExecutionRecord,
  EnvironmentHostAdapter,
  EnvironmentHostCapabilityReport,
  EnvironmentLeaseRecord,
  EnvironmentObservedIdentity,
  EnvironmentPreparationRequest,
  EnvironmentResourceRecord,
  EvaluationEnvironmentRecord,
  JsonObject,
  StoredAgentProfile,
} from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import { EnvironmentHostManager } from "../src/environment-host.js";
import { ConnectedEnvironmentHostAdapter } from "../src/connected-environment-adapter.js";
import { EnvironmentExecutionError, DefaultEnvironmentExecutionRuntime } from "../src/environment-execution.js";
import { PersistentServerManager, type PersistentServerDriver, type PersistentServerRegistration } from "../src/persistent-server.js";
import { createProfile } from "../src/profile-lifecycle.js";
import { saveEvaluationEnvironment } from "../src/evaluation-environments.js";
import { createWorkspaceConnection, testWorkspaceConnection } from "../src/workspace-connections.js";
import { deriveEnvironmentScope, type ExternalOperationTracker, type ExternalServiceAdapter } from "../src/environment-scope.js";
import { createToolConfig } from "../src/tool-configs.js";
import { createMcpConnectionConfig } from "../src/mcp-connections.js";

const dirs: string[] = [];
const previousKey = process.env.EVALS_SECRETS_KEY;
const DIGEST = "sha256:1111111111111111";

beforeAll(() => {
  process.env.EVALS_SECRETS_KEY = "test-vault-key-for-environment-execution";
  process.env.EVALS_TEST_KNOWLEDGE_TOKEN = "shhh-test-token";
});
afterAll(() => {
  if (previousKey === undefined) delete process.env.EVALS_SECRETS_KEY;
  else process.env.EVALS_SECRETS_KEY = previousKey;
  delete process.env.EVALS_TEST_KNOWLEDGE_TOKEN;
});
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function freshStore(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-env-exec-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

function profileInput(id: string, instructions = "Use the knowledge tool.") {
  return {
    schemaVersion: "1.0" as const,
    id,
    title: id,
    agent: {
      name: id,
      instructions,
      model: { provider: "openai", model: "test/model" },
    },
    credentials: [{ name: "knowledge-token", label: "Knowledge token", target: "https://knowledge.example.test", required: true }],
  };
}

async function seedProfile(store: SqliteEvalStore, id = "agent-a", instructions = "Use the knowledge tool."): Promise<StoredAgentProfile> {
  const created = await createProfile(store, profileInput(id, instructions) as never, {
    actor: "tester",
    now: "2026-01-01T00:00:00.000Z",
  });
  return created.profile!;
}

async function seedEnvironment(
  store: SqliteEvalStore,
  raw: Record<string, unknown>,
): Promise<EvaluationEnvironmentRecord> {
  const saved = await saveEvaluationEnvironment(store, raw, {
    actor: "tester",
    now: "2026-01-01T00:00:00.000Z",
  });
  return saved.record;
}

const ephemeralDefinition = {
  schemaVersion: "1.0",
  id: "env-ephemeral",
  name: "Ephemeral runtime",
  workspaceId: "ws-test",
  lifecycle: "ephemeral",
  adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
  runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
  runtimeDigest: DIGEST,
  reset: { mode: "fresh" },
  retention: { mode: "destroy-on-completion" },
  policy: { network: "approved-only", allowedDestinations: ["api.example.test"], isolation: "container", tools: [] },
};

const connectedDefinition = {
  schemaVersion: "1.0",
  id: "env-connected",
  name: "Connected agent",
  workspaceId: "ws-test",
  lifecycle: "connected",
  adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
  connectionRef: "conn-agent",
  reset: { mode: "none" },
};

const persistentDefinition = {
  schemaVersion: "1.0",
  id: "env-persistent",
  name: "Persistent test server",
  workspaceId: "ws-test",
  lifecycle: "persistent",
  adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
  runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
  runtimeDigest: DIGEST,
  testOnly: true,
  reset: { mode: "verified-reset" },
};

class FakeEphemeralAdapter implements EnvironmentHostAdapter {
  readonly id = "ephemeral-fake";
  readonly provider = "ephemeral-fake";
  credentials = new Map<string, Record<string, string>>();
  cleanupCalls = 0;
  cleanupFailures: string[] = [];
  prepareFailure?: string;

  async discover(): Promise<EnvironmentHostCapabilityReport> {
    return {
      runnerId: "runner-local",
      placement: "local",
      workspaceId: "ws-test",
      adapters: ["nexus-agent-server"],
      lifecycles: ["ephemeral"],
      capabilities: ["container"],
      available: true,
      resetModes: ["fresh"],
      approvedImages: [DIGEST],
      approvedRuntimeRefs: ["ghcr.io/kasitek/evals-runtime:agent"],
      maxConcurrency: 4,
    };
  }

  async prepare(request: EnvironmentPreparationRequest) {
    if (this.prepareFailure) {
      const error = new Error(this.prepareFailure) as Error & { resources?: EnvironmentResourceRecord[] };
      error.resources = [{
        id: "res-failed",
        kind: "network",
        provider: this.provider,
        resourceId: "net-failed",
        scopeId: request.scope.scopeId,
        owned: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        cleanupStatus: "pending",
      }];
      throw error;
    }
    const resource: EnvironmentResourceRecord = {
      id: `res-${request.lease.id}`,
      kind: "container",
      provider: this.provider,
      resourceId: `container-${request.scope.namespace}`,
      scopeId: request.scope.scopeId,
      owned: true,
      labels: { "evals.lease": request.lease.id, "evals.owned": "true" },
      createdAt: "2026-01-01T00:00:00.000Z",
      cleanupStatus: "pending",
    };
    this.credentials.set(request.lease.id, {
      apiKey: "sk_ephemeral_secret_value",
      baseUrl: "http://127.0.0.1:43111",
      tenantId: "tenant-scope",
    });
    return {
      endpoint: { baseUrl: "http://127.0.0.1:43111", hostPort: 43111 },
      resources: [resource],
      identity: { buildDigest: request.runtimeDigest, tenantId: "tenant-scope" },
    };
  }

  async checkReadiness(input: { lease: EnvironmentLeaseRecord }): Promise<EnvironmentObservedIdentity> {
    return {
      buildDigest: input.lease.identity?.buildDigest ?? DIGEST,
      buildId: "build-1",
      serverVersion: "1.2.3",
      tenantId: "tenant-scope",
    };
  }

  async resolveCredentials(input: { lease: EnvironmentLeaseRecord }): Promise<Record<string, string>> {
    const credentials = this.credentials.get(input.lease.id);
    if (!credentials) throw Object.assign(new Error("credentials gone"), { code: "ENV_HOST_CREDENTIALS_UNAVAILABLE" });
    return { ...credentials };
  }

  async collectEvidence(input: { lease: EnvironmentLeaseRecord }): Promise<JsonObject> {
    return {
      provider: this.provider,
      endpoint: input.lease.endpoint?.baseUrl ?? null,
      apiKey: "sk_ephemeral_secret_value",
      nested: { authorization: "Bearer abcdef123456" },
    };
  }

  async cleanup(input: { lease: EnvironmentLeaseRecord; resources: EnvironmentResourceRecord[] }) {
    this.cleanupCalls += 1;
    if (this.cleanupFailures.length > 0) {
      return {
        cleanupStatus: "failed" as const,
        resources: input.resources.map((resource) => ({
          ...resource,
          cleanupStatus: resource.owned ? "failed" as const : "not_owned" as const,
          lastError: this.cleanupFailures.join("; "),
        })),
        failures: [...this.cleanupFailures],
      };
    }
    this.credentials.delete(input.lease.id);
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

class FakeExternalOperationService implements ExternalServiceAdapter {
  readonly service = "tickets";
  readonly objects = new Map<string, { scopeId: string; idempotencyKey: string; payload: JsonObject }>();
  failCleanup = false;
  private next = 1;

  async create(input: { scopeId: string; idempotencyKey: string; payload: JsonObject }): Promise<{ objectId: string }> {
    const objectId = `ticket-${this.next++}`;
    this.objects.set(objectId, { scopeId: input.scopeId, idempotencyKey: input.idempotencyKey, payload: input.payload });
    return { objectId };
  }
  async find(input: { scopeId: string; idempotencyKey: string; objectId?: string }) {
    if (input.objectId) {
      return this.objects.has(input.objectId) ? { objectId: input.objectId } : undefined;
    }
    const match = [...this.objects.entries()].find(([, entry]) => entry.scopeId === input.scopeId && entry.idempotencyKey === input.idempotencyKey);
    return match ? { objectId: match[0] } : undefined;
  }
  async cleanup(input: { objectId: string }) {
    if (this.failCleanup) return { removed: false };
    return { removed: this.objects.delete(input.objectId) };
  }
}

function hostFor(store: SqliteEvalStore, adapter: EnvironmentHostAdapter) {
  return new EnvironmentHostManager({
    store,
    adapters: [adapter],
    workspaceId: "ws-test",
    owner: "runner-local",
    leaseTtlMs: 60_000,
  });
}

function armInput(input: {
  environment: EvaluationEnvironmentRecord;
  profile: StoredAgentProfile;
  arm?: "baseline" | "candidate";
  binding?: import("@kasitek/evals-contracts").EvaluationEnvironmentHostBinding;
}) {
  return {
    executionId: "exec-1",
    workspaceId: "ws-test",
    actor: "owner-user",
    jobId: `job-${input.arm ?? "candidate"}`,
    attempt: 1,
    arm: input.arm ?? "candidate" as const,
    profile: input.profile,
    environment: input.environment,
    ...(input.binding ? { binding: input.binding } : {}),
    caseId: "case-a",
    suiteId: "suite-a",
    repetition: 1,
  };
}

describe("connected environment adapter", () => {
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

  function signedFetch(paths: string[], methods: string[]) {
    return (async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      methods.push(String(init?.method ?? "GET"));
      if (path === "/health") return json({ ok: true, serverVersion: "1.2.3" });
      if (path === "/v1/auth/me") return json({ tenantId: "tenant-1", principalId: "principal-1", serverVersion: "1.2.3", grants: ["agents:read"] });
      if (path === "/v1/agents/agent-1") return json({ agent: { latestVersion: 4, deploymentId: "dep-1" } });
      return json({}, 404);
    }) as unknown as typeof fetch;
  }

  it("verifies read-only and fails closed without an explicit agent binding or approved connection", async () => {
    const store = await freshStore();
    await seedAgentConnection(store);
    const profile = await seedProfile(store);
    const env = await seedEnvironment(store, connectedDefinition);

    const paths: string[] = [];
    const methods: string[] = [];
    const adapter = new ConnectedEnvironmentHostAdapter({
      store,
      workspaceId: "ws-test",
      actor,
      approvedConnections: ["conn-agent"],
      agentIds: { "env-connected": "agent-1" },
      fetchImpl: signedFetch(paths, methods),
    });
    const host = hostFor(store, adapter);
    const runtime = new DefaultEnvironmentExecutionRuntime({ store, host });
    let deployed = false;
    const session = await runtime.beginArm(armInput({
      environment: env,
      profile,
      binding: { schemaVersion: "1.0", environmentId: "env-connected", runnerId: "connected-runner", approved: true, agentId: "agent-1" },
    }));
    expect(session.lifecycle).toBe("connected");
    expect(session.targetConfig).toMatchObject({
      adapter: "agent-server",
      agentId: "agent-1",
      baseUrl: "https://nexus.example.test",
    });
    expect(session.deployment).toBeUndefined();
    expect(session.connectedVerification).toMatchObject({
      connectionId: "conn-agent",
      agentId: "agent-1",
      mutationsPerformed: 0,
      profileDeployments: 0,
      resetsPerformed: 0,
      controlledComparisonEligible: false,
    });
    expect(session.record.targetConnectionRef).toBe("conn-agent");
    await runtime.invokeArm(session, async () => {
      deployed = true;
      return "ok";
    });
    const completed = await runtime.endArm({ session, outcome: "completed" });
    expect(deployed).toBe(true);
    expect(completed.record.cleanupStatus).toBe("not_owned");
    expect(completed.record.deployment).toBeUndefined();
    expect(completed.record.evidence?.details).toMatchObject({
      readOnly: true,
      mutationsPerformed: 0,
      profileDeployments: 0,
      resetsPerformed: 0,
      controlledComparisonEligible: false,
    });
    const serialized = JSON.stringify(completed.record);
    expect(serialized).not.toContain("owner-user");
    expect(paths.every((path) => path === "/health" || path === "/v1/auth/me" || path.startsWith("/v1/agents"))).toBe(true);
    expect(methods.every((method) => method === "GET")).toBe(true);

    // Missing explicit agent id fails closed before any invocation.
    const noAgentAdapter = new ConnectedEnvironmentHostAdapter({
      store,
      workspaceId: "ws-test",
      actor,
      approvedConnections: ["conn-agent"],
      fetchImpl: signedFetch([], []),
    });
    const noAgentRuntime = new DefaultEnvironmentExecutionRuntime({ store, host: hostFor(store, noAgentAdapter) });
    const failed = await noAgentRuntime.beginArm(armInput({ environment: env, profile })).catch((error) => error as Error & { code?: string; environmentRecord?: EnvironmentArmExecutionRecord });
    expect(failed).toMatchObject({ code: "CONNECTED_AGENT_REQUIRED" });
    expect(failed.environmentRecord?.blockedReason).toBe("CONNECTED_AGENT_REQUIRED");
    const leases = await store.listEnvironmentLeases({ workspaceId: "ws-test", limit: 10 });
    expect(leases.every((lease) => lease.phase === "failed" || lease.phase === "released")).toBe(true);

    const unapproved = new ConnectedEnvironmentHostAdapter({
      store,
      workspaceId: "ws-test",
      actor,
      approvedConnections: [],
      agentIds: { "env-connected": "agent-1" },
      fetchImpl: signedFetch([], []),
    });
    const unapprovedRuntime = new DefaultEnvironmentExecutionRuntime({ store, host: hostFor(store, unapproved) });
    await expect(unapprovedRuntime.beginArm(armInput({ environment: env, profile })))
      .rejects.toMatchObject({ code: "CONNECTED_NOT_APPROVED" });
  });
});

describe("default environment execution runtime", () => {
  it("allocates isolated scopes, deploys into the lease scope, resolves host-only credentials, redacts evidence and cleans up", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, ephemeralDefinition);
    const profile = await seedProfile(store);
    const adapter = new FakeEphemeralAdapter();
    const host = hostFor(store, adapter);
    const deployments: Array<Record<string, unknown>> = [];
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host,
      now: () => "2026-01-02T00:00:00.000Z",
      deployProfile: async (input) => {
        deployments.push({
          profileId: input.profile.id,
          revision: input.profileRevision,
          connectionId: input.connection.id,
          baseUrl: input.connection.baseUrl,
          credentials: input.credentials,
          scopeId: input.scope.scopeId,
          namespace: input.scope.namespace,
          arm: input.arm,
        });
        return {
          profileId: input.profile.id,
          revision: input.profileRevision,
          contentHash: input.profile.contentHash,
          agentId: `agent-${input.arm}`,
          version: 1,
          deploymentId: `dep-${input.arm}`,
          createdAgent: true,
          createdVersion: true,
        };
      },
    });
    const session = await runtime.beginArm(armInput({
      environment,
      profile,
      binding: {
        schemaVersion: "1.0",
        environmentId: "env-ephemeral",
        environmentRevision: 1,
        runnerId: "runner-local",
        approved: true,
        credentialRefs: { "knowledge-token": "env:EVALS_TEST_KNOWLEDGE_TOKEN" },
      },
    }));
    expect(session.lifecycle).toBe("ephemeral");
    expect(session.scope.arm).toBe("candidate");
    expect(session.targetConfig).toMatchObject({
      adapter: "agent-server",
      agentId: "agent-candidate",
      baseUrl: "http://127.0.0.1:43111",
    });
    expect(JSON.stringify(session.targetConfig)).toContain("sk_ephemeral_secret_value");
    expect(deployments).toHaveLength(1);
    expect(deployments[0]).toMatchObject({
      profileId: "agent-a",
      revision: 1,
      connectionId: `lease:${session.leaseId}`,
      scopeId: session.scope.scopeId,
      arm: "candidate",
    });
    expect((deployments[0]!.credentials as Record<string, string>)["knowledge-token"]).toBe("shhh-test-token");
    // Lease and session record never persist credentials.
    const storedLease = await store.getEnvironmentLease(session.leaseId);
    expect(JSON.stringify(storedLease)).not.toContain("shhh-test-token");
    expect(JSON.stringify(storedLease)).not.toContain("sk_ephemeral_secret_value");
    expect(JSON.stringify(session.record)).not.toContain("shhh-test-token");

    const invocation = await runtime.invokeArm(session, async () => "agent answered");
    expect(invocation).toBe("agent answered");
    const completion = await runtime.endArm({ session, outcome: "completed" });
    expect(completion.record.phase).toBe("released");
    expect(completion.record.cleanupStatus).toBe("cleaned");
    expect(completion.record.deployment).toMatchObject({ revision: 1, agentId: "agent-candidate", deploymentId: "dep-candidate" });
    expect(completion.record.evidence?.redacted).toBe(true);
    const recordJson = JSON.stringify(completion.record);
    expect(recordJson).not.toContain("shhh-test-token");
    expect(recordJson).not.toContain("sk_ephemeral_secret_value");
    expect(recordJson).not.toContain("abcdef123456");
    expect(adapter.cleanupCalls).toBe(1);
    await expect(adapter.resolveCredentials({ lease: storedLease! })).rejects.toMatchObject({ code: "ENV_HOST_CREDENTIALS_UNAVAILABLE" });

    // Missing required credential mapping fails closed and cleans the partial lease.
    const cleanupBefore = adapter.cleanupCalls;
    const runtimeMissing = new DefaultEnvironmentExecutionRuntime({ store, host, deployProfile: async () => { throw new Error("should not deploy"); } });
    await expect(runtimeMissing.beginArm(armInput({ environment, profile })))
      .rejects.toMatchObject({ code: "ENV_CREDENTIAL_MISSING" });
    expect(adapter.cleanupCalls).toBe(cleanupBefore + 1);
    const leasesAfter = await store.listEnvironmentLeases({ workspaceId: "ws-test", limit: 10 });
    expect(leasesAfter.every((lease) => lease.phase === "released" || lease.phase === "failed")).toBe(true);
  });

  it("releases and redacts cleanup when invocation fails or cleanup fails", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, ephemeralDefinition);
    const profile = await seedProfile(store);
    const adapter = new FakeEphemeralAdapter();
    const host = hostFor(store, adapter);
    process.env.EVALS_TEST_KNOWLEDGE_TOKEN = "shhh-test-token";
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host,
      deployProfile: async (input) => ({
        profileId: input.profile.id,
        revision: input.profileRevision,
        agentId: "agent-1",
        version: 1,
      }),
    });
    const binding = {
      schemaVersion: "1.0" as const,
      environmentId: "env-ephemeral",
      runnerId: "runner-local",
      approved: true,
      credentialRefs: { "knowledge-token": "env:EVALS_TEST_KNOWLEDGE_TOKEN" },
    };
    const session = await runtime.beginArm(armInput({ environment, profile, binding }));
    // Invocation error includes the secret in its message; error must be redacted.
    const invocationError = await runtime.invokeArm(session, async () => {
      throw new Error("provider rejected key sk_ephemeral_secret_value and shhh-test-token");
    }).catch((error) => error as Error);
    const completed = await runtime.endArm({ session, outcome: "failed", error: invocationError.message });
    expect(completed.record.cleanupStatus).toBe("cleaned");
    expect(completed.record.error).not.toContain("sk_ephemeral_secret_value");
    expect(completed.record.error).not.toContain("shhh-test-token");
    expect(completed.record.error).toContain("[REDACTED]");

    // Cleanup failure propagates cleanly, quarantines the lease and keeps credentials until verified cleanup.
    const adapter2 = new FakeEphemeralAdapter();
    adapter2.cleanupFailures = ["container rm failed"];
    const host2 = hostFor(store, adapter2);
    const runtime2 = new DefaultEnvironmentExecutionRuntime({
      store,
      host: host2,
      deployProfile: async (input) => ({
        profileId: input.profile.id,
        revision: input.profileRevision,
        agentId: "agent-2",
        version: 1,
      }),
    });
    const session2 = await runtime2.beginArm(armInput({ environment, profile, binding, arm: "baseline" }));
    const failed = await runtime2.endArm({ session: session2, outcome: "completed" })
      .catch((error) => error as EnvironmentExecutionError & { environmentRecord?: EnvironmentArmExecutionRecord });
    expect(failed).toBeInstanceOf(EnvironmentExecutionError);
    expect(failed.code).toBe("ENVIRONMENT_CLEANUP_FAILED");
    expect(failed.environmentRecord?.cleanupStatus).toBe("failed");
    const quarantined = await host2.inventory();
    expect(quarantined.quarantines).toHaveLength(1);
    await expect(host2.reserve({
      environment,
      scope: session2.scope,
      executionId: session2.scope.executionId,
      jobId: "job-baseline-retry",
      arm: "baseline",
      attempt: 2,
    })).rejects.toMatchObject({ code: "ENVIRONMENT_QUARANTINED" });
  });

  it("cleans up partial startup failures when profile deployment fails", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, ephemeralDefinition);
    const profile = await seedProfile(store);
    const adapter = new FakeEphemeralAdapter();
    const host = hostFor(store, adapter);
    process.env.EVALS_TEST_KNOWLEDGE_TOKEN = "shhh-test-token";
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host,
      deployProfile: async () => {
        throw new Error("deploy rejected sk_ephemeral_secret_value");
      },
    });
    const failed = await runtime.beginArm(armInput({
      environment,
      profile,
      binding: {
        schemaVersion: "1.0",
        environmentId: "env-ephemeral",
        runnerId: "runner-local",
        approved: true,
        credentialRefs: { "knowledge-token": "env:EVALS_TEST_KNOWLEDGE_TOKEN" },
      },
    })).catch((error) => error as Error & { environmentRecord?: EnvironmentArmExecutionRecord });
    expect(failed.message).not.toContain("sk_ephemeral_secret_value");
    expect(failed.environmentRecord?.cleanupStatus).toBe("cleaned");
    expect(adapter.cleanupCalls).toBe(1);
    const leases = await store.listEnvironmentLeases({ workspaceId: "ws-test", limit: 10 });
    expect(leases.every((lease) => lease.phase === "released" || lease.phase === "failed")).toBe(true);
    expect(await host.inventory().then((inventory) => inventory.leakedResources)).toEqual([]);
    await expect(adapter.resolveCredentials({ lease: leases[0]! })).rejects.toMatchObject({ code: "ENV_HOST_CREDENTIALS_UNAVAILABLE" });
  });
});

describe("persistent server lifecycle", () => {
  function driverFor(options: {
    empty?: boolean;
    resetOk?: boolean;
    probe?: () => Promise<JsonObject>;
  } = {}): PersistentServerDriver & { resets: number; seeds: number; verifyCalls: number } {
    let dirty = options.empty === false ? true : false;
    const state = { resets: 0, seeds: 0, verifyCalls: 0 };
    return {
      get resets() { return state.resets; },
      get seeds() { return state.seeds; },
      get verifyCalls() { return state.verifyCalls; },
      capabilities: () => ["seed", "reset", "verify-empty"],
      verifyEmpty: async () => {
        state.verifyCalls += 1;
        return { empty: !dirty, detail: dirty ? "dirty data present" : "clean" };
      },
      seed: async () => {
        state.seeds += 1;
        dirty = true;
      },
      reset: async () => {
        state.resets += 1;
        if (options.resetOk === false) return { ok: false, detail: "reset endpoint failed" };
        dirty = false;
        return { ok: true };
      },
      ...(options.probe ? { probe: options.probe } : {}),
    };
  }

  const registration: PersistentServerRegistration = {
    serverId: "server-1",
    connectionRef: "conn-agent",
    adapterId: "nexus-agent-server",
    testOnly: true,
    resetMode: "verified-reset",
    capabilities: ["seed", "reset", "verify-empty"],
  };

  it("seeds, verifies empty state, resets after each trial and quarantines failed resets until retry", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, persistentDefinition);
    const profile = await seedProfile(store);

    // Seed a reusable agent-server connection for target credentials.
    const actor = { workspaceId: "ws-test", actor: "owner-user" };
    await createWorkspaceConnection(store, {
      id: "conn-agent",
      workspaceId: "ws-test",
      name: "Persistent test server",
      kind: "agent-server",
      destination: "https://persistent.example.test",
      authType: "none",
      owner: "owner-user",
    });
    await testWorkspaceConnection(store, "conn-agent", {
      actor,
      fetchImpl: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname;
        if (path === "/health") return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (path === "/v1/auth/me") return new Response(JSON.stringify({ tenantId: "t", principalId: "p", grants: [] }), { status: 200 });
        if (path === "/v1/agents") return new Response(JSON.stringify({ agents: [{ id: "agent-persist" }] }), { status: 200 });
        return new Response("{}", { status: 404 });
      }) as unknown as typeof fetch,
    });

    const driver = driverFor({ probe: async () => ({ memoryRecall: "ok" }) });
    const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
    const host = hostFor(store, new FakeEphemeralAdapter()); // unused for persistent
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host,
      persistent: {
        manager,
        servers: [{ registration, driver }],
        seedFor: () => ({ records: [{ id: "seed-1" }] }),
      },
      deployProfile: async (input) => {
        expect(input.lease.provider).toBe("persistent:server-1");
        return {
          profileId: input.profile.id,
          revision: input.profileRevision,
          agentId: "agent-persist",
          version: 3,
          deploymentId: "dep-persist",
        };
      },
    });
    const binding = {
      schemaVersion: "1.0" as const,
      environmentId: "env-persistent",
      runnerId: "runner-local",
      approved: true,
      persistentServerId: "server-1",
      agentId: "agent-persist",
      credentialRefs: { "knowledge-token": "env:EVALS_TEST_KNOWLEDGE_TOKEN" },
    };
    const session = await runtime.beginArm(armInput({ environment, profile, binding, arm: "baseline" }));
    expect(session.lifecycle).toBe("persistent");
    expect(session.record.resetStatus).toBe("seeded");
    expect(session.targetConfig).toMatchObject({ agentId: "agent-persist", baseUrl: "https://persistent.example.test" });
    await runtime.invokeArm(session, async () => "ok");
    const completed = await runtime.endArm({ session, outcome: "completed" });
    expect(completed.record.phase).toBe("released");
    expect(completed.record.resetStatus).toBe("reset");
    expect(completed.record.cleanupStatus).toBe("cleaned");
    expect(driver.seeds).toBe(1);
    expect(driver.resets).toBe(1);
    expect(completed.record.evidence?.details).toMatchObject({ serverId: "server-1", resetStatus: "reset" });
    expect((await manager.isReleaseEligible("server-1")).eligible).toBe(true);

    // Force reset failure: lease fails, quarantine blocks reuse and release eligibility.
    const failingDriver = driverFor({ resetOk: false });
    const runtime2 = new DefaultEnvironmentExecutionRuntime({
      store,
      host,
      persistent: {
        manager,
        servers: [{ registration, driver: failingDriver }],
      },
      deployProfile: async (input) => ({
        profileId: input.profile.id,
        revision: input.profileRevision,
        agentId: "agent-persist",
        version: 3,
      }),
    });
    const session2 = await runtime2.beginArm(armInput({ environment, profile, binding, arm: "candidate" }));
    const failed = await runtime2.endArm({ session: session2, outcome: "completed" })
      .catch((error) => error as EnvironmentExecutionError & { environmentRecord?: EnvironmentArmExecutionRecord });
    expect(failed).toBeInstanceOf(EnvironmentExecutionError);
    expect(failed.code).toBe("PERSISTENT_RESET_FAILED");
    expect(failed.environmentRecord?.resetStatus).toBe("failed");
    expect(failed.environmentRecord?.cleanupStatus).toBe("failed");
    const quarantines = await manager.activeQuarantines("server-1");
    expect(quarantines).toHaveLength(1);
    await expect(manager.acquireLease({
      serverId: "server-1",
      scope: deriveEnvironmentScope({
        workspaceId: "ws-test",
        environmentId: environment.id,
        environmentRevision: environment.revision,
        executionId: "exec-2",
        arm: "candidate",
        profileId: profile.id,
        suiteId: "suite-a",
        caseId: "case-a",
        repetition: 1,
      }),
      executionId: "exec-2",
      jobId: "job-candidate",
      arm: "candidate",
      attempt: 1,
      owner: "persistent:server-1",
    })).rejects.toMatchObject({ code: "PERSISTENT_QUARANTINED" });
    expect((await manager.isReleaseEligible("server-1")).eligible).toBe(false);

    // Verified retry reset releases the quarantine and restores eligibility.
    const retryDriver = driverFor();
    const retried = await manager.retryReset({
      quarantineId: quarantines[0]!.id,
      driver: retryDriver,
      actor: "operator",
    });
    expect(retried.released).toBe(true);
    expect((await manager.isReleaseEligible("server-1")).eligible).toBe(true);
  });

  it("quarantines dirty persistent state before a trial and accepts driver-resolved host targets", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, persistentDefinition);
    const profile = await seedProfile(store);
    const driver = driverFor({ empty: false });
    const manager = new PersistentServerManager({ store, workspaceId: "ws-test" });
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host: hostFor(store, new FakeEphemeralAdapter()),
      persistent: { manager, servers: [{ registration, driver }] },
      deployProfile: async (input) => ({
        profileId: input.profile.id,
        revision: input.profileRevision,
        agentId: "agent-resolved",
        version: 1,
      }),
    });
    const failed = await runtime.beginArm(armInput({
      environment,
      profile,
      binding: {
        schemaVersion: "1.0",
        environmentId: "env-persistent",
        runnerId: "runner-local",
        approved: true,
        persistentServerId: "server-1",
      },
    })).catch((error) => error as EnvironmentExecutionError & { environmentRecord?: EnvironmentArmExecutionRecord });
    expect(failed.code).toBe("PERSISTENT_NOT_EMPTY");
    expect(failed.environmentRecord?.cleanupStatus).toBe("failed");
    expect(await manager.activeQuarantines("server-1")).toHaveLength(1);
  });
});

describe("test-account binding preparation in environment execution", () => {
  function bindingProfile(id: string, toolConfigId: string, mcpConfigId: string) {
    return {
      schemaVersion: "1.0" as const,
      id,
      title: id,
      agent: {
        name: id,
        instructions: "Use the bound tools.",
        model: { provider: "openai", model: "test/model" },
        builtinTools: ["web_search"],
        toolConfigIds: [toolConfigId],
        mcpConnectionConfigIds: [mcpConfigId],
      },
      requires: {
        connections: [
          { name: "model", kind: "model-provider", required: true, connectionRef: "conn-model" },
          { name: "search", kind: "web-search", required: true, connectionRef: "conn-search" },
          { name: "tickets", kind: "tool", required: true, connectionRef: "conn-tool", allowedTools: ["ticket_lookup"] },
          { name: "crm", kind: "mcp", required: true, connectionRef: "conn-mcp", allowedTools: ["lookup_ticket"] },
        ],
        toolRefs: ["ticket_tool"],
      },
    };
  }

  async function seedVerifiedConnection(
    store: SqliteEvalStore,
    input: Parameters<typeof createWorkspaceConnection>[1],
    probeToolNames?: string[],
  ) {
    await createWorkspaceConnection(store, input);
    const tested = await testWorkspaceConnection(store, input.id, {
      actor: { workspaceId: "ws-test", actor: "owner-user" },
      probe: (async ({ connection, secret }) => ({
        checks: [{ name: "probe", ok: true, detail: "ok" }],
        observed: {
          destination: connection.destination,
          ...(connection.kind === "mcp" && probeToolNames
            ? {
                tools: probeToolNames.map((name) => ({ name })),
              }
            : {}),
          ...(connection.kind === "model-provider" ? { modelCount: 2 } : {}),
        },
      })) as never,
    });
    expect(tested.ok).toBe(true);
  }

  function fakeClient() {
    const calls = {
      providers: [] as Array<Record<string, unknown>>,
      webSearch: [] as Array<Record<string, unknown>>,
      tools: [] as Array<Record<string, unknown>>,
      mcpCreated: [] as Array<Record<string, unknown>>,
      mcpDiscover: [] as string[],
    };
    const tools: Array<Record<string, unknown>> = [];
    const mcpConnections: Array<Record<string, unknown>> = [];
    return {
      calls,
      tools,
      mcpConnections,
      client: {
        providerConfig: async () => ({ provider: null, presets: [] }),
        saveProviderConfig: async (input: Record<string, unknown>) => {
          calls.providers.push(input);
          return { provider: input.provider };
        },
        saveWebSearch: async (input: Record<string, unknown>) => {
          calls.webSearch.push(input);
          return input;
        },
        tools: async () => [...tools],
        createTool: async (input: Record<string, unknown>) => {
          calls.tools.push(input);
          const created = { id: `tool-${String(input.name)}`, name: input.name, config: input.config };
          tools.push(created);
          return created;
        },
        mcpConnections: async () => [...mcpConnections],
        createMcpConnection: async (input: Record<string, unknown>) => {
          calls.mcpCreated.push(input);
          const created = { id: "mcp-server-1", name: input.name, status: "pending" };
          mcpConnections.push(created);
          const config = input.config && typeof input.config === "object" ? input.config as Record<string, unknown> : {};
          tools.push({
            id: "tool-mcp-1",
            name: `mcp_${String(input.name).toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
            config: { mcp: { connectionId: "mcp-server-1" } },
            ...config,
          });
          return created;
        },
        deleteMcpConnection: async () => undefined,
        discoverMcpConnection: async (id: string) => {
          calls.mcpDiscover.push(id);
          const row = mcpConnections.find((entry) => entry.id === id);
          if (row) row.status = "connected";
          return row;
        },
        mcpConnectionTools: async () => [{ name: "lookup_ticket" }],
      },
    };
  }

  it("prepares, verifies and provisions provider, web search, API tool and MCP bindings before deployment", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, {
      ...ephemeralDefinition,
      policy: {
        ...ephemeralDefinition.policy,
        allowedDestinations: ["api.example.test", "search.example.test", "tickets.example.test", "mcp.example.test"],
      },
    });
    process.env.EVALS_TEST_TOOL_SECRET = "tool-secret-value-123";
    const toolConfig = await createToolConfig(store, {
      name: "ticket_tool",
      kind: "http",
      url: "https://tickets.example.test/api",
      inputSchema: { type: "object", properties: {} },
      config: { apiKey: "{{credentials.apiKey}}" },
      credentials: { apiKey: "tool-secret-value-123" },
    });
    const mcpConfig = await createMcpConnectionConfig(store, {
      name: "crm-mcp",
      serverUrl: "https://mcp.example.test/mcp",
      transport: "streamable_http",
      authType: "bearer",
      token: "mcp-token-secret-456",
    });
    await seedVerifiedConnection(store, {
      id: "conn-model", workspaceId: "ws-test", name: "Model", kind: "model-provider",
      service: "openai", destination: "https://api.example.test", authType: "api-key",
      secret: "model-secret-key-123", owner: "owner-user",
    });
    await seedVerifiedConnection(store, {
      id: "conn-search", workspaceId: "ws-test", name: "Search", kind: "web-search",
      service: "tavily", destination: "https://search.example.test", authType: "api-key",
      secret: "search-secret-key-123", owner: "owner-user",
    });
    await seedVerifiedConnection(store, {
      id: "conn-tool", workspaceId: "ws-test", name: "Tickets", kind: "tool",
      service: "ticket_tool", destination: "https://tickets.example.test", authType: "api-key",
      allowedTools: ["ticket_lookup"], secret: "tool-conn-secret-789",
      metadata: { toolConfigId: toolConfig.id }, owner: "owner-user",
    });
    const mcpProbe = ["lookup_ticket", "delete_ticket"];
    await seedVerifiedConnection(store, {
      id: "conn-mcp", workspaceId: "ws-test", name: "CRM MCP", kind: "mcp",
      service: "crm-mcp", destination: "https://mcp.example.test/mcp", authType: "bearer",
      allowedTools: ["lookup_ticket"], secret: "mcp-token-secret-456",
      metadata: { mcpConnectionConfigId: mcpConfig.id, transport: "streamable_http" }, owner: "owner-user",
    }, mcpProbe);

    const stored = (await createProfile(store, bindingProfile("agent-bindings", toolConfig.id, mcpConfig.id) as never, {
      actor: "tester",
      now: "2026-01-01T00:00:00.000Z",
    })).profile!;

    const adapter = new FakeEphemeralAdapter();
    const host = hostFor(store, adapter);
    const fake = fakeClient();
    const deployments: Array<Record<string, unknown>> = [];
    const cleaned: Array<Record<string, unknown>> = [];
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host,
      createClient: (() => fake.client) as never,
      testAccounts: {
        probe: (async ({ connection }) => ({
          checks: [{ name: "probe", ok: true, detail: "ok" }],
          observed: {
            destination: connection.destination,
            ...(connection.kind === "mcp" ? { tools: mcpProbe.map((name) => ({ name })) } : {}),
            ...(connection.kind === "model-provider" ? { modelCount: 2 } : {}),
          },
        })) as never,
        cleanupBinding: async (binding) => { cleaned.push({ requirement: binding.requirement, connectionId: binding.connectionId }); },
      },
      deployProfile: async (input) => {
        deployments.push({
          profileId: input.profile.id,
          preparedToolIds: input.preparedToolIds,
          preparedMcpToolIds: input.preparedMcpToolIds,
          extraToolIds: input.extraToolIds,
          accountBindings: input.profile.requires?.connections?.length,
        });
        return {
          profileId: input.profile.id,
          revision: input.profileRevision,
          agentId: "agent-bound",
          version: 1,
        };
      },
    });

    const session = await runtime.beginArm(armInput({ environment, profile: stored!, arm: "baseline" }));
    expect(fake.calls.providers).toEqual([expect.objectContaining({
      provider: "openai", baseUrl: "https://api.example.test", model: "test/model", apiKey: "model-secret-key-123",
    })]);
    expect(fake.calls.webSearch).toEqual([expect.objectContaining({
      provider: "tavily", baseUrl: "https://search.example.test", apiKey: "search-secret-key-123", enabled: true,
    })]);
    expect(fake.calls.tools).toHaveLength(1);
    expect(fake.calls.tools[0]).toMatchObject({ name: "ticket_tool" });
    expect((fake.calls.tools[0]!.config as Record<string, unknown>).apiKey).toBe("tool-secret-value-123");
    expect(fake.calls.mcpCreated).toHaveLength(1);
    expect(fake.calls.mcpCreated[0]).toMatchObject({
      serverUrl: "https://mcp.example.test/mcp",
      authType: "bearer",
      token: "mcp-token-secret-456",
      includeTools: ["lookup_ticket"],
    });
    expect(fake.calls.mcpDiscover).toEqual(["mcp-server-1"]);
    expect(deployments).toHaveLength(1);
    expect(deployments[0]).toMatchObject({
      preparedToolIds: { [toolConfig.id]: "tool-ticket_tool" },
      preparedMcpToolIds: { [mcpConfig.id]: "tool-mcp-1" },
      extraToolIds: expect.arrayContaining(["tool-ticket_tool", "tool-mcp-1"]),
    });
    expect(session.record.accountBindings).toMatchObject({ cleanupStatus: "pending", redacted: true });
    expect(JSON.stringify(session.record)).not.toContain("model-secret-key-123");
    expect(JSON.stringify(session.record)).not.toContain("search-secret-key-123");
    expect(JSON.stringify(session.record)).not.toContain("mcp-token-secret-456");
    expect(JSON.stringify(session.record)).not.toContain("tool-secret-value-123");

    const completion = await runtime.endArm({ session, outcome: "completed" });
    expect(completion.record.cleanupStatus).toBe("cleaned");
    expect(completion.record.accountBindings).toMatchObject({ cleanupStatus: "cleaned", redacted: true });
    expect(cleaned.map((entry) => entry.requirement).sort()).toEqual(["crm", "model", "search", "tickets"]);
    const serialized = JSON.stringify(completion.record);
    for (const secret of ["model-secret-key-123", "search-secret-key-123", "mcp-token-secret-456", "tool-secret-value-123", "tool-conn-secret-789"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("fails closed before deployment when account verification fails and cleans up the lease and bindings", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, {
      ...ephemeralDefinition,
      policy: {
        ...ephemeralDefinition.policy,
        allowedDestinations: ["api.example.test", "search.example.test", "tickets.example.test", "mcp.example.test"],
      },
    });
    const toolConfig = await createToolConfig(store, {
      name: "ticket_tool", kind: "http", url: "https://tickets.example.test", inputSchema: { type: "object", properties: {} },
    });
    const mcpConfig = await createMcpConnectionConfig(store, {
      name: "crm-mcp", serverUrl: "https://mcp.example.test/mcp", transport: "streamable_http", authType: "bearer", token: "t",
    });
    await seedVerifiedConnection(store, {
      id: "conn-model", workspaceId: "ws-test", name: "Model", kind: "model-provider",
      service: "openai", destination: "https://api.example.test", authType: "api-key", secret: "model-secret-key-123", owner: "owner-user",
    });
    await seedVerifiedConnection(store, {
      id: "conn-search", workspaceId: "ws-test", name: "Search", kind: "web-search",
      service: "tavily", destination: "https://search.example.test", authType: "api-key", secret: "search-secret-key-123", owner: "owner-user",
    });
    await seedVerifiedConnection(store, {
      id: "conn-tool", workspaceId: "ws-test", name: "Tickets", kind: "tool",
      service: "ticket_tool", destination: "https://tickets.example.test", authType: "none",
      allowedTools: ["ticket_lookup"], metadata: { toolConfigId: toolConfig.id }, owner: "owner-user",
    });
    await seedVerifiedConnection(store, {
      id: "conn-mcp", workspaceId: "ws-test", name: "CRM MCP", kind: "mcp",
      service: "crm-mcp", destination: "https://mcp.example.test/mcp", authType: "none",
      allowedTools: ["lookup_ticket"], metadata: { mcpConnectionConfigId: mcpConfig.id }, owner: "owner-user",
    }, ["lookup_ticket"]);
    const stored = (await createProfile(store, bindingProfile("agent-bindings-fail", toolConfig.id, mcpConfig.id) as never, {
      actor: "tester",
      now: "2026-01-01T00:00:00.000Z",
    })).profile!;

    const adapter = new FakeEphemeralAdapter();
    const host = hostFor(store, adapter);
    const fake = fakeClient();
    let deployed = false;
    const cleaned: string[] = [];
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host,
      createClient: (() => fake.client) as never,
      testAccounts: {
        // Probe reports the wrong destination for the search connection.
        probe: (async ({ connection }) => ({
          checks: [{ name: "probe", ok: true, detail: "ok" }],
          observed: {
            destination: connection.id === "conn-search" ? "https://unapproved.example.test" : connection.destination,
            ...(connection.kind === "mcp" ? { tools: [{ name: "lookup_ticket" }] } : {}),
          },
        })) as never,
        cleanupBinding: async (binding) => { cleaned.push(binding.requirement); },
      },
      deployProfile: async () => {
        deployed = true;
        throw new Error("must not deploy");
      },
    });
    const failed = await runtime.beginArm(armInput({ environment, profile: stored! }))
      .catch((error) => error as Error & { code?: string; environmentRecord?: EnvironmentArmExecutionRecord });
    expect(failed).toMatchObject({ code: "ENV_TEST_ACCOUNT_UNVERIFIED" });
    expect(deployed).toBe(false);
    expect(fake.calls.tools).toHaveLength(0);
    expect(cleaned.length).toBeGreaterThan(0);
    expect(failed.environmentRecord?.cleanupStatus).toBe("cleaned");
    expect(failed.environmentRecord?.accountBindings).toMatchObject({ cleanupStatus: "cleaned" });
    expect(await host.inventory().then((inventory) => inventory.leakedResources)).toEqual([]);
  });

  it("seeds and cleans real external operations through the tracker for each trial", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, ephemeralDefinition);
    const profile = await seedProfile(store);
    const adapter = new FakeEphemeralAdapter();
    const external = new FakeExternalOperationService();
    let tracker: ExternalOperationTracker | undefined;
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host: hostFor(store, adapter),
      deployProfile: async () => ({ profileId: profile.id, revision: 1, agentId: "agent-ext" }),
      externalOperations: {
        accountId: "support-test-account",
        adapterFor: () => external,
        seed: async (input) => {
          tracker = input.tracker;
          await input.tracker.perform({
            scopeId: input.scope.scopeId,
            idempotencyKey: "seed-ticket",
            operation: "create-ticket",
            payload: { subject: "seed" },
            effect: "write",
          });
        },
      },
    });
    const session = await runtime.beginArm(armInput({
      environment,
      profile,
      binding: {
        schemaVersion: "1.0",
        environmentId: environment.id,
        environmentRevision: environment.revision,
        runnerId: "runner-local",
        approved: true,
        credentialRefs: { "knowledge-token": "env:EVALS_TEST_KNOWLEDGE_TOKEN" },
      },
    }));
    expect(tracker).toBeDefined();
    const scopeId = session.scope.scopeId;
    await tracker!.perform({
      scopeId,
      idempotencyKey: "run-ticket",
      operation: "create-ticket",
      payload: { subject: "run" },
      effect: "write",
    });
    expect(external.objects.size).toBe(2);
    const completion = await runtime.endArm({ session, outcome: "completed" });
    expect(completion.record.cleanupStatus).toBe("cleaned");
    expect(completion.record.externalOperations).toMatchObject({ cleanupStatus: "cleaned", redacted: true });
    expect((completion.record.externalOperations?.cleaned as string[]).length).toBe(2);
    expect(external.objects.size).toBe(0);
    expect(completion.record.evidence?.details.externalOperations).toMatchObject({ cleanupStatus: "cleaned" });
    expect(JSON.stringify(completion.record)).not.toContain("service-secret-token");
  });

  it("fails the arm and quarantines the account when external cleanup cannot be verified", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, ephemeralDefinition);
    const profile = await seedProfile(store);
    const adapter = new FakeEphemeralAdapter();
    const external = new FakeExternalOperationService();
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host: hostFor(store, adapter),
      deployProfile: async () => ({ profileId: profile.id, revision: 1, agentId: "agent-ext" }),
      externalOperations: {
        accountId: "support-test-account",
        adapterFor: () => external,
        seed: async (input) => {
          await input.tracker.perform({
            scopeId: input.scope.scopeId,
            idempotencyKey: "seed-ticket",
            operation: "create-ticket",
            payload: { subject: "seed" },
            effect: "write",
          });
        },
      },
    });
    const session = await runtime.beginArm(armInput({
      environment,
      profile,
      binding: {
        schemaVersion: "1.0",
        environmentId: environment.id,
        environmentRevision: environment.revision,
        runnerId: "runner-local",
        approved: true,
        credentialRefs: { "knowledge-token": "env:EVALS_TEST_KNOWLEDGE_TOKEN" },
      },
    }));
    external.failCleanup = true;
    const failed = await runtime.endArm({ session, outcome: "completed" })
      .catch((error) => error as EnvironmentExecutionError & { environmentRecord?: EnvironmentArmExecutionRecord });
    expect(failed.code).toBe("ENV_EXTERNAL_CLEANUP_FAILED");
    expect(failed.environmentRecord?.cleanupStatus).toBe("failed");
    expect(failed.environmentRecord?.externalOperations).toMatchObject({ cleanupStatus: "failed" });
    const quarantines = await store.listEnvironmentQuarantines({ workspaceId: "ws-test", status: "active" });
    expect(quarantines).toHaveLength(1);
    expect(quarantines[0]).toMatchObject({ provider: "tickets", resourceId: "support-test-account", cleanupVerified: false });
    expect(external.objects.size).toBe(1);
    const blocked = await runtime.beginArm(armInput({
      environment,
      profile,
      binding: {
        schemaVersion: "1.0",
        environmentId: environment.id,
        environmentRevision: environment.revision,
        runnerId: "runner-local",
        approved: true,
        credentialRefs: { "knowledge-token": "env:EVALS_TEST_KNOWLEDGE_TOKEN" },
      },
    })).catch((error) => error as Error & { code?: string });
    expect(blocked).toMatchObject({ code: "ENV_EXTERNAL_ACCOUNT_QUARANTINED" });
  });

  it("does not prepare or mutate bindings for connected agents", async () => {
    const store = await freshStore();
    const environment = await seedEnvironment(store, connectedDefinition);
    const profile = await seedProfile(store);
    const actor = { workspaceId: "ws-test", actor: "owner-user" };
    await createWorkspaceConnection(store, {
      id: "conn-agent", workspaceId: "ws-test", name: "Nexus agent server", kind: "agent-server",
      destination: "https://nexus.example.test", authType: "none", accountId: "principal-1",
      tenantId: "tenant-1", scopes: ["agents:read"], allowedTools: ["chat"], owner: "owner-user",
    });
    await testWorkspaceConnection(store, "conn-agent", {
      actor,
      fetchImpl: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname;
        if (path === "/health") return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (path === "/v1/auth/me") return new Response(JSON.stringify({ tenantId: "tenant-1", principalId: "principal-1", grants: ["agents:read"] }), { status: 200 });
        return new Response(JSON.stringify({ agents: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const connectedStored = await store.getAgentProfile(profile.id);
    await store.saveAgentProfile({
      ...connectedStored!,
      requires: { connections: [{ name: "model", kind: "model-provider", required: true, connectionRef: "conn-missing" }] },
    } as never);
    const adapter = new ConnectedEnvironmentHostAdapter({
      store,
      workspaceId: "ws-test",
      actor,
      approvedConnections: ["conn-agent"],
      agentIds: { "env-connected": "agent-1" },
      fetchImpl: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname;
        if (path === "/health") return new Response(JSON.stringify({ ok: true, serverVersion: "1.2.3" }), { status: 200 });
        if (path === "/v1/auth/me") return new Response(JSON.stringify({ tenantId: "tenant-1", principalId: "principal-1", serverVersion: "1.2.3", grants: ["agents:read"] }), { status: 200 });
        if (path === "/v1/agents/agent-1") return new Response(JSON.stringify({ agent: { latestVersion: 1, deploymentId: "dep-1" } }), { status: 200 });
        return new Response("{}", { status: 404 });
      }) as unknown as typeof fetch,
    });
    let managerUsed = false;
    const runtime = new DefaultEnvironmentExecutionRuntime({
      store,
      host: hostFor(store, adapter),
      testAccounts: {
        requirements: () => { managerUsed = true; return []; },
      },
    });
    const session = await runtime.beginArm(armInput({
      environment,
      profile: (await store.getAgentProfile(profile.id))!,
      binding: { schemaVersion: "1.0", environmentId: "env-connected", runnerId: "connected-runner", approved: true, agentId: "agent-1" },
    }));
    expect(managerUsed).toBe(false);
    expect(session.deployment).toBeUndefined();
    expect(session.record.accountBindings).toBeUndefined();
    const completion = await runtime.endArm({ session, outcome: "completed" });
    expect(completion.record.accountBindings).toBeUndefined();
    expect(completion.record.evidence?.details).toMatchObject({
      mutationsPerformed: 0,
      profileDeployments: 0,
      resetsPerformed: 0,
      controlledComparisonEligible: false,
    });
  });
});
