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
import { deriveEnvironmentScope } from "../src/environment-scope.js";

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
