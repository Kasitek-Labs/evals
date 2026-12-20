import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  EvaluationEnvironmentDefinition,
  EvaluationEnvironmentHostBinding,
  EvaluationHostCapability,
  RegressionPlan,
  SuiteSpec,
  TaskSpec,
} from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import {
  EvaluationEnvironmentError,
  archiveEvaluationEnvironment,
  evaluationEnvironmentContentHash,
  loadHostBindings,
  loadHostCapabilities,
  normalizeEvaluationEnvironmentDefinition,
  normalizeHostBinding,
  normalizeHostCapabilities,
  saveEvaluationEnvironment,
} from "../src/evaluation-environments.js";
import {
  normalizeBuildInfo,
} from "../src/manifest.js";
import { createProfile, publishProfile, saveProfileDraft } from "../src/profile-lifecycle.js";
import {
  normalizeGateRules,
  normalizeRegressionPlan,
  planContentHash,
  previewRegressionPlan,
  saveRegressionPlan,
} from "../src/regression-plans.js";
import { runPlanExecution } from "../src/plan-execution.js";
import { createWorkspaceConnection, testWorkspaceConnection } from "../src/workspace-connections.js";
import type { StoredAgentProfile } from "@kasitek/evals-contracts";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function freshStore(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-envv-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

function buildInfo(buildId: string) {
  return normalizeBuildInfo({
    buildId,
    agentsVersion: "1.0.0",
    runtimeVersion: "1.0.0",
    components: { agents: "1.0.0", runtime: "1.0.0" },
  });
}

function task(id: string): TaskSpec {
  return {
    id,
    title: id,
    tags: ["smoke"],
    turns: [{ content: `run ${id}` }],
    graders: [{ type: "text", op: "contains", value: "ok" }],
  } as TaskSpec;
}

function suite(id = "suite-a", taskIds = ["case-a", "case-b"]): SuiteSpec {
  return {
    schemaVersion: "1.0",
    id,
    title: id,
    suiteKind: "regression",
    tasks: taskIds.map(task),
  };
}

function profileInput(id: string, instructions = "Be helpful.", toolRefs?: string[]) {
  return {
    schemaVersion: "1.0",
    id,
    title: id,
    agent: {
      name: id,
      instructions,
      model: { model: "test/model" },
    },
    ...(toolRefs?.length ? { requires: { toolRefs } } : {}),
  };
}

async function seedProfile(store: SqliteEvalStore, id = "agent-a", toolRefs?: string[]): Promise<StoredAgentProfile> {
  const created = await createProfile(store, profileInput(id, "Be helpful.", toolRefs), {
    actor: "tester",
    now: "2026-01-01T00:00:00.000Z",
  });
  return created.profile!;
}

function baseDefinition(overrides: Partial<EvaluationEnvironmentDefinition> & Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "1.0",
    id: "env-ephemeral",
    name: "Ephemeral evaluation environment",
    workspaceId: "ws-test",
    lifecycle: "ephemeral",
    adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
    runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
    runtimeDigest: "sha256:1111111111111111",
    reset: { mode: "fresh" },
    retention: { mode: "destroy-on-completion" },
    resourceLimits: { cpu: 1, memoryMb: 512, diskMb: 1024, pids: 128, timeoutSeconds: 300, maxCostUsd: 5 },
    policy: {
      network: "approved-only",
      allowedDestinations: ["api.example.test"],
      isolation: "container",
      tools: [
        {
          name: "crm",
          mode: "real",
          required: true,
          connectionRef: "conn-crm-test",
          allowedTools: ["lookup"],
          effect: "read",
        },
        {
          name: "tickets",
          mode: "replay",
          required: true,
          fixtureRef: "fixtures/tickets.json",
        },
        {
          name: "search",
          mode: "mock",
          fixtureRef: "fixtures/search.json",
        },
        {
          name: "email",
          mode: "simulation",
        },
        {
          name: "billing",
          mode: "disabled",
        },
      ],
    },
    tags: ["nightly", "regression"],
    metadata: { owner: "evals" },
    ...overrides,
  };
}

function connectedDefinition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "1.0",
    id: "env-connected",
    name: "Connected evaluation environment",
    workspaceId: "ws-test",
    lifecycle: "connected",
    adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
    connectionRef: "conn-agent-test",
    reset: { mode: "none" },
    ...overrides,
  };
}

function persistentDefinition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "1.0",
    id: "env-persistent",
    name: "Persistent evaluation server",
    workspaceId: "ws-test",
    lifecycle: "persistent",
    adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
    runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
    runtimeDigest: "sha256:1111111111111111",
    testOnly: true,
    reset: { mode: "verified-reset" },
    ...overrides,
  };
}

function capability(overrides: Partial<EvaluationHostCapability> = {}): EvaluationHostCapability {
  return {
    runnerId: "runner-local",
    placement: "local",
    workspaceId: "ws-test",
    lifecycles: ["connected", "ephemeral", "persistent"],
    adapters: ["nexus-agent-server"],
    capabilities: ["streaming", "tool-calls"],
    available: true,
    resetModes: ["none", "fresh", "verified-reset"],
    approvedImages: ["sha256:1111111111111111"],
    approvedRuntimeRefs: ["ghcr.io/kasitek/evals-runtime:agent"],
    approvedConnections: ["conn-crm-test", "conn-agent-test"],
    availableSecretRefs: ["vault:test-api-key"],
    maxConcurrency: 4,
    estimatedCostPerExecutionUsd: 0.02,
    ...overrides,
  };
}

function binding(overrides: Partial<EvaluationEnvironmentHostBinding> = {}): EvaluationEnvironmentHostBinding {
  return {
    schemaVersion: "1.0",
    environmentId: "env-ephemeral",
    environmentRevision: 1,
    runnerId: "runner-local",
    adapter: "nexus-agent-server",
    imageDigest: "sha256:1111111111111111",
    secretRefs: ["vault:test-api-key"],
    approved: true,
    ...overrides,
  };
}

async function seedEnvironment(
  store: SqliteEvalStore,
  definition: Record<string, unknown> = baseDefinition(),
  options: Parameters<typeof saveEvaluationEnvironment>[2] = {},
) {
  return saveEvaluationEnvironment(store, definition, {
    workspaceId: "ws-test",
    actor: "tester",
    now: "2026-01-01T00:00:00.000Z",
    ...options,
  });
}

async function seedPlan(store: SqliteEvalStore, overrides: Partial<RegressionPlan> & Record<string, unknown> = {}) {
  const plan = {
    schemaVersion: "1.0",
    id: "plan-env",
    name: "Environment regression plan",
    comparisonMode: "platform-release",
    profiles: [{ profileId: "agent-a", profileRevision: 1, suites: ["suite-a"] }],
    baselineSource: { mode: "none" },
    target: {
      targetId: "fixture",
      build: buildInfo("build-new"),
      baselineBuild: buildInfo("build-old"),
    },
    environment: { id: "env-ephemeral", revision: 1 },
    gateRules: normalizeGateRules(),
    concurrency: 1,
    repetitions: 1,
    ...overrides,
  };
  return saveRegressionPlan(store, plan, { workspaceId: "ws-test", actor: "tester" });
}

function blockerCodes(preview: Awaited<ReturnType<typeof previewRegressionPlan>>): string[] {
  return preview.missingSetup.map((blocker) => blocker.code);
}

async function seedTestConnection(
  store: SqliteEvalStore,
  id: string,
  kind: "tool" | "agent-server" | "model-provider",
  overrides: Record<string, unknown> = {},
) {
  const destination = kind === "tool" ? "https://crm.api.example.test" : kind === "model-provider" ? "https://api.provider.example.test" : "https://agents.api.example.test";
  const created = await createWorkspaceConnection(store, {
    workspaceId: "ws-test",
    id,
    name: id,
    kind,
    service: kind === "tool" ? "crm" : kind === "model-provider" ? "openai" : "kasitek-agents",
    destination,
    authType: "none",
    ...(kind === "tool" ? { allowedTools: ["lookup"] } : {}),
    owner: "tester",
    ...overrides,
  }, { actor: "tester" });
  await testWorkspaceConnection(store, created.record.id, {
    actor: { workspaceId: "ws-test", actor: "tester" },
    probe: async () => ({
      checks: [{ name: "probe", ok: true, detail: "non-mutating test probe" }],
      observed: { destination: created.record.destination },
    }),
  });
  return created.record;
}

async function fullFixture() {
  const store = await freshStore();
  await seedProfile(store, "agent-a", ["crm", "tickets"]);
  await seedTestConnection(store, "conn-crm-test", "tool");
  await seedEnvironment(store);
  return store;
}

describe("evaluation environment schema", () => {
  it("normalizes allowlisted fields, versions definitions, and hashes canonically", () => {
    const raw = baseDefinition();
    const normalized = normalizeEvaluationEnvironmentDefinition(raw, { workspaceId: "ws-test" });
    expect(normalized.schemaVersion).toBe("1.0");
    expect(normalized.tags).toEqual(["nightly", "regression"]);
    expect(normalized.policy?.tools?.map((tool) => tool.name)).toEqual(["billing", "crm", "email", "search", "tickets"]);
    expect(normalized.policy?.tools?.find((tool) => tool.name === "crm")).toMatchObject({
      mode: "real",
      required: true,
      connectionRef: "conn-crm-test",
      allowedTools: ["lookup"],
      effect: "read",
    });
    expect(normalized.adapter.capabilities).toEqual(["streaming", "tool-calls"]);
    const hash = evaluationEnvironmentContentHash(normalized);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);

    const reordered = {
      ...baseDefinition(),
      metadata: { owner: "evals" },
      tags: ["regression", "nightly"],
      policy: {
        ...(baseDefinition().policy as Record<string, unknown>),
        tools: [...(baseDefinition().policy as { tools: unknown[] }).tools].reverse(),
      },
    };
    expect(evaluationEnvironmentContentHash(normalizeEvaluationEnvironmentDefinition(reordered, { workspaceId: "ws-test" }))).toBe(hash);
    expect(() => normalizeEvaluationEnvironmentDefinition({ ...raw, schemaVersion: "2.0" }, { workspaceId: "ws-test" }))
      .toThrowError(EvaluationEnvironmentError);
  });

  it("rejects credentials, executable fields, inline secrets, and unknown fields", () => {
    for (const forbidden of [
      { command: "curl https://example.test" },
      { env: { API_KEY: "value" } },
      { apiKey: "not-allowed" },
      { secret: "not-allowed" },
      { metadata: { shell: "bash -c whoami" } },
      { metadata: { nested: { access_token: "abc" } } },
    ]) {
      expect(() => normalizeEvaluationEnvironmentDefinition({ ...baseDefinition(), ...forbidden }, { workspaceId: "ws-test" }))
        .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_UNSAFE_FIELD" }));
    }
    for (const unsafe of [
      { runtimeRef: "https://user:password@registry.example.test/runtime:latest" },
      { metadata: { note: "Bearer abcdefghijklmnopqrstuvwxyz" } },
      { metadata: { note: "-----BEGIN PRIVATE KEY-----" } },
      { metadata: { note: "ghp_1234567890abcdefghijklmnop" } },
    ]) {
      expect(() => normalizeEvaluationEnvironmentDefinition({ ...baseDefinition(), ...unsafe }, { workspaceId: "ws-test" }))
        .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_UNSAFE_VALUE" }));
    }
    expect(() => normalizeEvaluationEnvironmentDefinition({ ...baseDefinition(), unknownField: true }, { workspaceId: "ws-test" }))
      .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_INVALID" }));
  });

  it("enforces lifecycle rules for connected, ephemeral, and persistent environments", () => {
    expect(normalizeEvaluationEnvironmentDefinition(connectedDefinition(), { workspaceId: "ws-test" }).lifecycle).toBe("connected");
    expect(normalizeEvaluationEnvironmentDefinition(persistentDefinition(), { workspaceId: "ws-test" }).lifecycle).toBe("persistent");

    const invalid: Array<Record<string, unknown>> = [
      connectedDefinition({ connectionRef: undefined }),
      connectedDefinition({ runtimeRef: "runtime" }),
      connectedDefinition({ runtimeDigest: "sha256:1111" }),
      connectedDefinition({ reset: { mode: "verified-reset" } }),
      connectedDefinition({ testOnly: true }),
      baseDefinition({ runtimeRef: undefined }),
      baseDefinition({ runtimeDigest: undefined }),
      baseDefinition({ connectionRef: "conn-agent-test" }),
      baseDefinition({ testOnly: true }),
      baseDefinition({ reset: { mode: "verified-reset" } }),
      persistentDefinition({ testOnly: false }),
      persistentDefinition({ reset: { mode: "fresh" } }),
      persistentDefinition({ reset: undefined }),
      persistentDefinition({ runtimeRef: undefined, runtimeDigest: undefined, connectionRef: undefined }),
      persistentDefinition({ runtimeDigest: undefined }),
    ];
    for (const raw of invalid) {
      expect(() => normalizeEvaluationEnvironmentDefinition(raw, { workspaceId: "ws-test" }))
        .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_INVALID" }));
    }

    expect(() => normalizeEvaluationEnvironmentDefinition(
      baseDefinition({ retention: { mode: "destroy-after-ttl" } }),
      { workspaceId: "ws-test" },
    )).toThrowError(expect.objectContaining({ code: "ENVIRONMENT_INVALID" }));
    expect(normalizeEvaluationEnvironmentDefinition(
      baseDefinition({ retention: { mode: "destroy-after-ttl", ttlSeconds: 3600 } }),
      { workspaceId: "ws-test" },
    ).retention).toEqual({ mode: "destroy-after-ttl", ttlSeconds: 3600 });

    expect(() => normalizeEvaluationEnvironmentDefinition({ ...baseDefinition(), workspaceId: "ws-other" }, { workspaceId: "ws-test" }))
      .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_WORKSPACE_MISMATCH" }));
  });

  it("validates tool policy modes and explicit test approvals", () => {
    const withTools = (tools: unknown[]) => baseDefinition({
      policy: { tools },
    });
    for (const tools of [
      [{ name: "crm", mode: "real" }],
      [{ name: "crm", mode: "mock", connectionRef: "conn" }],
      [{ name: "crm", mode: "unknown" }],
      [{ name: "crm", mode: "disabled", required: true }, { name: "crm", mode: "mock" }],
      [{ name: "crm", mode: "real", connectionRef: "conn", effect: "write", approvedForTest: "yes" }],
      [{ name: "crm", mode: "real", connectionRef: "conn", unknown: true }],
    ]) {
      expect(() => normalizeEvaluationEnvironmentDefinition(withTools(tools), { workspaceId: "ws-test" }))
        .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_INVALID" }));
    }
    const normalized = normalizeEvaluationEnvironmentDefinition(withTools([
      { name: "crm", mode: "real", connectionRef: "conn-crm-test", effect: "write", approvedForTest: true },
      { name: "replay", mode: "replay", fixtureRef: "fixtures/replay.json" },
      { name: "mock", mode: "mock" },
      { name: "sim", mode: "simulation" },
      { name: "off", mode: "disabled" },
    ]), { workspaceId: "ws-test" });
    expect(normalized.policy?.tools?.map((tool) => [tool.name, tool.mode])).toEqual([
      ["crm", "real"],
      ["mock", "mock"],
      ["off", "disabled"],
      ["replay", "replay"],
      ["sim", "simulation"],
    ]);
    expect(normalized.policy?.tools?.find((tool) => tool.name === "crm")?.approvedForTest).toBe(true);
  });

  it("normalizes host bindings and capabilities and rejects secret values in bindings", () => {
    const normalized = normalizeHostBinding({
      environmentId: "env-ephemeral",
      runnerId: "runner-local",
      adapter: "nexus-agent-server",
      secretRefs: ["vault:test-api-key", "env:OTHER_KEY"],
      approved: true,
    });
    expect(normalized.schemaVersion).toBe("1.0");
    expect(normalized.secretRefs).toEqual(["env:OTHER_KEY", "vault:test-api-key"]);
    expect(() => normalizeHostBinding({ environmentId: "env-ephemeral", runnerId: "runner-local", apiKey: "secret" }))
      .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_UNSAFE_FIELD" }));
    expect(() => normalizeHostBinding({ environmentId: "env-ephemeral", runnerId: "runner-local", secretRefs: ["sk_live_1234567890abcdef"] }))
      .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_BINDING_UNSAFE" }));
    expect(() => normalizeHostBinding({ environmentId: "env-ephemeral", runnerId: "runner-local", secretRefs: ["vault://x?token=abc def"] }))
      .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_BINDING_UNSAFE" }));

    const extended = normalizeHostBinding({
      environmentId: "env-ephemeral",
      runnerId: "runner-local",
      credentialRefs: { "knowledge-token": "env:KNOWLEDGE_TOKEN", "other": "vault:other-key" },
      providerConnectionRef: "conn-provider-test",
      agentId: "agent-existing",
      persistentServerId: "server-test-1",
    });
    expect(extended.credentialRefs).toEqual({ "knowledge-token": "env:KNOWLEDGE_TOKEN", "other": "vault:other-key" });
    expect(extended.providerConnectionRef).toBe("conn-provider-test");
    expect(extended.agentId).toBe("agent-existing");
    expect(extended.persistentServerId).toBe("server-test-1");
    expect(() => normalizeHostBinding({
      environmentId: "env-ephemeral",
      runnerId: "runner-local",
      credentialRefs: { knowledge: "sk_live_1234567890abcdef" },
    })).toThrowError(expect.objectContaining({ code: "ENVIRONMENT_BINDING_UNSAFE" }));
    expect(() => normalizeHostBinding({
      environmentId: "env-ephemeral",
      runnerId: "runner-local",
      credentialRefs: { knowledge: "value with spaces" },
    })).toThrowError(expect.objectContaining({ code: "ENVIRONMENT_BINDING_UNSAFE" }));

    const capabilities = normalizeHostCapabilities([{
      runnerId: "runner-local",
      placement: "local",
      lifecycles: ["ephemeral"],
      adapters: ["nexus-agent-server"],
      available: true,
      approvedImages: ["sha256:b", "sha256:a"],
      availableSecretRefs: ["vault:b", "vault:a"],
      postgresImage: "postgres:16-alpine",
      postgresImageDigest: "sha256:cccccccccccccccc",
    }]);
    expect(capabilities).toHaveLength(1);
    expect(capabilities[0]?.approvedImages).toEqual(["sha256:a", "sha256:b"]);
    expect(capabilities[0]?.availableSecretRefs).toEqual(["vault:a", "vault:b"]);
    expect(capabilities[0]?.available).toBe(true);
    expect(capabilities[0]?.postgresImage).toBe("postgres:16-alpine");
    expect(capabilities[0]?.postgresImageDigest).toBe("sha256:cccccccccccccccc");
    expect(() => normalizeHostCapabilities([{
      runnerId: "runner-local",
      placement: "local",
      lifecycles: ["ephemeral"],
      adapters: ["nexus-agent-server"],
      postgresImageDigest: "latest",
    }])).toThrowError(expect.objectContaining({ code: "ENVIRONMENT_CAPABILITY_INVALID" }));
    expect(normalizeHostCapabilities([{ runnerId: "runner-local", placement: "local", lifecycles: ["ephemeral"], adapters: [] }])[0]?.available).toBe(false);
    expect(() => normalizeHostCapabilities([{ runnerId: "r", placement: "moon", lifecycles: [], adapters: [] }]))
      .toThrowError(expect.objectContaining({ code: "ENVIRONMENT_CAPABILITY_INVALID" }));
  });

  it("loads host capabilities and bindings from files and fails closed on missing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-host-"));
    dirs.push(dir);
    const capsPath = join(dir, "capabilities.json");
    const bindingsPath = join(dir, "bindings.json");
    await writeFile(capsPath, JSON.stringify({ capabilities: [capability()] }), "utf8");
    await writeFile(bindingsPath, JSON.stringify({ bindings: [binding()] }), "utf8");
    expect(await loadHostCapabilities(capsPath)).toHaveLength(1);
    expect(await loadHostBindings(bindingsPath)).toHaveLength(1);
    expect(await loadHostCapabilities(join(dir, "missing.json"))).toEqual([]);
    expect(await loadHostBindings(join(dir, "missing.json"))).toEqual([]);
  });
});

describe("evaluation environment persistence", () => {
  it("stores immutable revisions, statuses, archives, and workspace isolation", async () => {
    const store = await freshStore();
    try {
      const first = await seedEnvironment(store);
      expect(first.createdRevision).toBe(true);
      expect(first.record.revision).toBe(1);
      expect(first.record.status).toBe("published");
      expect(first.record.contentHash).toBe(evaluationEnvironmentContentHash(first.record.definition));

      const unchanged = await seedEnvironment(store);
      expect(unchanged.createdRevision).toBe(false);
      expect(unchanged.record.revision).toBe(1);

      const second = await seedEnvironment(store, baseDefinition({ name: "Renamed environment" }), { expectedRevision: 1 });
      expect(second.createdRevision).toBe(true);
      expect(second.record.revision).toBe(2);
      expect((await store.getEvaluationEnvironment("env-ephemeral", 1))?.definition.name).toBe("Ephemeral evaluation environment");
      expect((await store.getEvaluationEnvironment("env-ephemeral", 2))?.definition.name).toBe("Renamed environment");
      expect((await store.getEvaluationEnvironment("env-ephemeral"))?.revision).toBe(2);

      await expect(seedEnvironment(store, baseDefinition({ name: "Stale update" }), { expectedRevision: 1 }))
        .rejects.toMatchObject({ code: "ENVIRONMENT_REVISION_CONFLICT" });

      const draft = await seedEnvironment(
        store,
        connectedDefinition({ id: "env-connected", name: "Draft connected" }),
        { status: "draft" },
      );
      expect(draft.record.status).toBe("draft");
      const draftAgain = await seedEnvironment(
        store,
        connectedDefinition({ id: "env-connected", name: "Draft connected" }),
      );
      expect(draftAgain.createdRevision).toBe(false);
      expect(draftAgain.record.status).toBe("draft");
      const published = await seedEnvironment(
        store,
        connectedDefinition({ id: "env-connected", name: "Draft connected" }),
        { status: "published" },
      );
      expect(published.record.revision).toBe(draft.record.revision + 1);
      expect(published.record.status).toBe("published");

      const archived = await archiveEvaluationEnvironment(store, "env-connected", { actor: "tester", reason: "retired" });
      expect(archived.status).toBe("archived");
      expect(archived.revision).toBe(published.record.revision + 1);
      await expect(seedEnvironment(store, connectedDefinition({ id: "env-connected", name: "Resurrected" })))
        .rejects.toMatchObject({ code: "ENVIRONMENT_ARCHIVED" });

      await expect(archiveEvaluationEnvironment(store, "env-ephemeral", { workspaceId: "ws-other" }))
        .rejects.toMatchObject({ code: "ENVIRONMENT_WORKSPACE_MISMATCH" });

      const revisions = await store.listEvaluationEnvironmentRevisions("env-connected");
      expect(revisions.map((record) => [record.revision, record.status])).toEqual([
        [1, "draft"],
        [2, "published"],
        [3, "archived"],
      ]);
      expect((await store.listEvaluationEnvironments({ workspaceId: "ws-test" })).map((record) => record.id)).toEqual(["env-ephemeral"]);
      expect((await store.listEvaluationEnvironments({ workspaceId: "ws-test", includeArchived: true })).map((record) => record.id)).toEqual(["env-connected", "env-ephemeral"]);

      await expect(seedEnvironment(store, connectedDefinition(), { workspaceId: "ws-other" }))
        .rejects.toMatchObject({ code: "ENVIRONMENT_WORKSPACE_MISMATCH" });
      const other = await seedEnvironment(store, connectedDefinition({ id: "env-other-ws", workspaceId: "ws-other" }), { workspaceId: "ws-other" });
      expect(other.record.workspaceId).toBe("ws-other");
      expect((await store.listEvaluationEnvironments({ workspaceId: "ws-test", includeArchived: true })).map((record) => record.id)).not.toContain("env-other-ws");
      expect((await store.listEvaluationEnvironments({ workspaceId: "ws-other" })).map((record) => record.id)).toEqual(["env-other-ws"]);

      const persistent = await seedEnvironment(store, persistentDefinition());
      expect(persistent.record.definition.lifecycle).toBe("persistent");
      expect(persistent.record.definition.testOnly).toBe(true);
      expect(persistent.record.definition.reset?.mode).toBe("verified-reset");
    } finally {
      await store.close();
    }
  });
});

describe("evaluation environment plan previews", () => {
  it("keeps legacy plans unchanged and validates optional environment references", async () => {
    const store = await freshStore();
    try {
      await seedProfile(store, "agent-a");
      const legacy = await seedPlan(store, { id: "legacy-plan", environment: undefined });
      expect("environment" in legacy.record.plan).toBe(false);
      const normalized = normalizeRegressionPlan({ ...legacy.record.plan });
      expect("environment" in normalized).toBe(false);
      expect(planContentHash(normalized)).toBe(legacy.record.contentHash);

      const legacyPreview = await previewRegressionPlan(store, legacy.record, {
        suites: { "suite-a": suite() },
        workspaceId: "ws-test",
        costPerExecutionUsd: 0.1,
      });
      expect(legacyPreview.ok).toBe(true);
      expect(legacyPreview.environment).toBeUndefined();
      expect(legacyPreview.matrix).toHaveLength(2);
      expect(legacyPreview.warnings.map((warning) => warning.code)).toEqual([]);

      const legacyBudget = await seedPlan(store, { id: "legacy-budget", environment: undefined, maxCostUsd: 0.01 });
      const legacyBudgetPreview = await previewRegressionPlan(store, legacyBudget.record, {
        suites: { "suite-a": suite() },
        workspaceId: "ws-test",
        costPerExecutionUsd: 0.1,
      });
      expect(legacyBudgetPreview.ok).toBe(true);
      expect(legacyBudgetPreview.warnings.map((warning) => warning.code)).toContain("cost_limit_exceeded");

      const withEnv = await seedPlan(store, { id: "env-plan", environment: { id: "env-ephemeral", revision: 1, runnerId: "runner-local" } });
      expect(withEnv.record.plan.environment).toEqual({ id: "env-ephemeral", revision: 1, runnerId: "runner-local" });
      expect(withEnv.record.contentHash).not.toBe(planContentHash(normalizeRegressionPlan({ ...withEnv.record.plan, environment: undefined })));
      expect(normalizeRegressionPlan(withEnv.record.plan).environment).toEqual({ id: "env-ephemeral", revision: 1, runnerId: "runner-local" });

      expect(() => normalizeRegressionPlan({ ...legacy.record.plan, id: "bad-env", environment: { id: "env", unknown: true } }))
        .toThrowError(EvaluationEnvironmentError);
      expect(() => normalizeRegressionPlan({ ...legacy.record.plan, id: "bad-rev", environment: { id: "env", revision: 0 } }))
        .toThrowError(EvaluationEnvironmentError);
    } finally {
      await store.close();
    }
  });

  it("previews one published profile against two pinned builds without provisioning or network calls", async () => {
    const store = await fullFixture();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("preview must not perform network calls");
    }) as typeof fetch;
    try {
      const plan = await seedPlan(store);
      const cap = capability();
      const bind = binding();
      const preview = await previewRegressionPlan(store, plan.record, {
        suites: { "suite-a": suite() },
        workspaceId: "ws-test",
        connections: [{ id: "conn-agent-test" }, { id: "conn-crm-test" }],
        hostCapabilities: [cap],
        hostBindings: [bind],
      });

      expect(blockerCodes(preview)).toEqual([]);
      expect(preview.ok).toBe(true);
      expect(preview.matrix).toHaveLength(2);
      expect(preview.environment).toBeDefined();
      const env = preview.environment!;
      expect(env.provisioning).toBe(false);
      expect(env.environmentId).toBe("env-ephemeral");
      expect(env.environmentRevision).toBe(1);
      expect(env.status).toBe("published");
      expect(env.lifecycle).toBe("ephemeral");
      expect(env.runner).toEqual({ runnerId: "runner-local", placement: "local" });
      expect(env.runtime).toEqual({
        runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
        runtimeDigest: "sha256:1111111111111111",
        boundDigest: "sha256:1111111111111111",
      });
      expect(env.expectedTrials).toBe(2);
      expect(env.estimatedCostUsd).toBeCloseTo(0.04);
      expect(preview.estimatedCostUsd).toBeCloseTo(0.04);
      expect(env.comparisons.baseline.build?.buildId).toBe("build-old");
      expect(env.comparisons.candidate.build?.buildId).toBe("build-new");
      expect(env.comparisons.baseline.profiles).toEqual([{ profileId: "agent-a", revision: 1, contentHash: expect.any(String) }]);
      expect(env.comparisons.candidate.profiles).toEqual([{ profileId: "agent-a", revision: 1, contentHash: expect.any(String) }]);

      const tools = Object.fromEntries(env.toolPolicy.map((tool) => [tool.name, tool]));
      expect(tools.crm).toMatchObject({
        mode: "real",
        required: true,
        status: "ready",
        connectionRef: "conn-crm-test",
        allowedTools: ["lookup"],
        effect: "read",
      });
      expect(tools.tickets).toMatchObject({ mode: "replay", required: true, status: "ready", fixtureRef: "fixtures/tickets.json" });
      expect(tools.search).toMatchObject({ mode: "mock", status: "ready", fixtureRef: "fixtures/search.json" });
      expect(tools.email).toMatchObject({ mode: "simulation", status: "ready" });
      expect(tools.billing).toMatchObject({ mode: "disabled", status: "disabled", required: false });
    } finally {
      globalThis.fetch = originalFetch;
      await store.close();
    }
  });

  it("blocks missing, unreferenced, cross-workspace, draft, archived, and conflicting environments", async () => {
    const store = await freshStore();
    try {
      await seedProfile(store, "agent-a");
      const suites = { "suite-a": suite() };
      const envOptions = { suites, workspaceId: "ws-test", hostCapabilities: [capability()], hostBindings: [binding()] };

      const missing = await seedPlan(store, { id: "missing-env", environment: { id: "env-missing" } });
      const missingPreview = await previewRegressionPlan(store, missing.record, envOptions);
      expect(blockerCodes(missingPreview)).toContain("environment_not_found");
      expect(missingPreview.ok).toBe(false);

      await seedEnvironment(store);
      const wrongRevision = await seedPlan(store, { id: "wrong-rev", environment: { id: "env-ephemeral", revision: 99 } });
      expect(blockerCodes(await previewRegressionPlan(store, wrongRevision.record, envOptions))).toContain("environment_revision_missing");

      const crossWorkspace = await previewRegressionPlan(store, (await seedPlan(store, { id: "cross-ws" })).record, {
        ...envOptions,
        workspaceId: "ws-other",
      });
      expect(blockerCodes(crossWorkspace)).toContain("environment_workspace_mismatch");

      const conflicting = await seedPlan(store, { id: "conflict-target", target: { connectionId: "conn-agent-test", build: buildInfo("build-new"), baselineBuild: buildInfo("build-old") } });
      expect(blockerCodes(await previewRegressionPlan(store, conflicting.record, envOptions))).toContain("target_environment_conflict");

      await seedEnvironment(store, baseDefinition({ id: "env-draft" }), { status: "draft" });
      const draftPlan = await seedPlan(store, { id: "draft-plan", environment: { id: "env-draft", revision: 1 } });
      expect(blockerCodes(await previewRegressionPlan(store, draftPlan.record, { ...envOptions, hostBindings: [binding({ environmentId: "env-draft" })] })))
        .toContain("environment_not_published");

      await archiveEvaluationEnvironment(store, "env-ephemeral", { actor: "tester" });
      const archivedPlan = await seedPlan(store, { id: "archived-plan" });
      const archivedPreview = await previewRegressionPlan(store, archivedPlan.record, envOptions);
      expect(blockerCodes(archivedPreview)).toContain("environment_archived");
      expect(archivedPreview.ok).toBe(false);
    } finally {
      await store.close();
    }
  });

  it("blocks unavailable or ambiguous runners and incompatible adapters without substituting one", async () => {
    const store = await fullFixture();
    try {
      const suites = { "suite-a": suite() };
      const plan = await seedPlan(store);
      const preview = (hostCapabilities: EvaluationHostCapability[], hostBindings = [binding()]) => previewRegressionPlan(store, plan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities,
        hostBindings,
      });

      expect(blockerCodes(await preview([], []))).toContain("host_capabilities_missing");

      const missingRunnerPlan = await seedPlan(store, { id: "missing-runner", environment: { id: "env-ephemeral", revision: 1, runnerId: "runner-missing" } });
      expect(blockerCodes(await previewRegressionPlan(store, missingRunnerPlan.record, { suites, workspaceId: "ws-test", hostCapabilities: [capability()] })))
        .toContain("runner_not_found");

      const pinnedPrivate = await preview(
        [
          capability({ runnerId: "runner-private", placement: "private", available: false }),
          capability({ runnerId: "runner-local", placement: "local", available: true }),
        ],
        [binding({ runnerId: "runner-private" })],
      );
      expect(blockerCodes(pinnedPrivate)).toContain("runner_unavailable");
      expect(pinnedPrivate.environment?.runner).toBeNull();

      const unpinnedPlan = await seedPlan(store, { id: "unpinned-plan", environment: { id: "env-ephemeral", revision: 1 } });
      const singleUnavailable = await previewRegressionPlan(store, unpinnedPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability({ runnerId: "runner-private", placement: "private", available: false })],
      });
      expect(blockerCodes(singleUnavailable)).toContain("runner_unavailable");
      expect(singleUnavailable.environment?.runner).toBeNull();

      const ambiguous = await previewRegressionPlan(store, unpinnedPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [
          capability({ runnerId: "runner-a" }),
          capability({ runnerId: "runner-b", placement: "private", available: false }),
        ],
      });
      expect(blockerCodes(ambiguous)).toContain("runner_ambiguous");
      expect(ambiguous.environment?.runner).toBeNull();

      expect(blockerCodes(await preview([capability({ adapters: ["other-adapter"] })]))).toContain("adapter_incompatible");
      expect(blockerCodes(await preview([capability({ capabilities: [] })]))).toContain("capability_unsupported");
      expect(blockerCodes(await preview([capability({ lifecycles: ["connected"] })]))).toContain("lifecycle_unsupported");
      expect(blockerCodes(await preview([capability({ approvedImages: ["sha256:other"] })]))).toContain("image_not_approved");
      expect(blockerCodes(await preview([capability({ approvedRuntimeRefs: [] })]))).toContain("runtime_not_approved");
    } finally {
      await store.close();
    }
  });

  it("blocks host binding mismatches, ambiguous bindings, and missing secrets", async () => {
    const store = await fullFixture();
    try {
      const suites = { "suite-a": suite() };
      const plan = await seedPlan(store);
      const run = (hostBindings: EvaluationEnvironmentHostBinding[], hostCapabilities = [capability()]) => previewRegressionPlan(store, plan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities,
        hostBindings,
      });

      expect(blockerCodes(await run([binding({ environmentRevision: 2 })]))).toContain("host_binding_revision_mismatch");
      expect(blockerCodes(await run([binding(), binding({ runnerId: "runner-a" })]))).toContain("host_binding_ambiguous");
      expect(blockerCodes(await run([binding({ adapter: "different" })]))).toContain("host_binding_adapter_mismatch");
      expect(blockerCodes(await run([binding({ imageDigest: "sha256:other" })]))).toContain("runtime_pin_mismatch");
      expect(blockerCodes(await run([binding({ approved: false })]))).toContain("host_binding_not_approved");
      const runnerPinnedPlan = await seedPlan(store, {
        id: "binding-runner-plan",
        environment: { id: "env-ephemeral", revision: 1, runnerId: "runner-local" },
      });
      const mismatchedRunner = await previewRegressionPlan(store, runnerPinnedPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability()],
        hostBindings: [binding({ runnerId: "runner-other" })],
      });
      expect(blockerCodes(mismatchedRunner)).toContain("host_binding_runner_mismatch");
      expect(blockerCodes(await run([binding({ secretRefs: ["vault:test-api-key", "vault:missing"] })]))).toContain("secret_missing");
    } finally {
      await store.close();
    }
  });

  it("blocks unapproved provider connections and missing credential slot secret refs in host bindings", async () => {
    const store = await fullFixture();
    try {
      const suites = { "suite-a": suite() };
      const plan = await seedPlan(store);
      const preview = (hostBindings: EvaluationEnvironmentHostBinding[], hostCapabilities = [capability()]) => previewRegressionPlan(store, plan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities,
        hostBindings,
      });
      const missingSlotSecret = await preview([binding({ credentialRefs: { "knowledge-token": "vault:missing-slot-secret" } })]);
      expect(blockerCodes(missingSlotSecret)).toContain("secret_missing");
      expect(missingSlotSecret.missingSetup.some((entry) => entry.message.includes("vault:missing-slot-secret"))).toBe(true);

      const unapprovedProvider = await preview([binding({ providerConnectionRef: "conn-provider-unapproved" })]);
      expect(blockerCodes(unapprovedProvider)).toContain("connection_not_approved");
      expect(blockerCodes(unapprovedProvider)).toContain("provider_connection_missing");
      expect(unapprovedProvider.missingSetup.some((entry) => entry.message.includes("conn-provider-unapproved"))).toBe(true);

      await seedTestConnection(store, "conn-provider-test", "model-provider");
      const capabilityWithProvider = capability({ approvedConnections: ["conn-crm-test", "conn-agent-test", "conn-provider-test"] });
      const approved = await preview([binding({
        credentialRefs: { "knowledge-token": "vault:test-api-key" },
        providerConnectionRef: "conn-provider-test",
      })], [capabilityWithProvider]);
      expect(blockerCodes(approved)).toEqual([]);

      // A tool connection is not a model provider; untested or revoked providers are blocked.
      const wrongKind = await preview([binding({ providerConnectionRef: "conn-crm-test" })]);
      expect(blockerCodes(wrongKind)).toContain("provider_connection_incompatible");
      const untested = await createWorkspaceConnection(store, {
        workspaceId: "ws-test",
        id: "conn-provider-untested",
        name: "Provider untested",
        kind: "model-provider",
        service: "openai",
        destination: "https://api.openai.example.test",
        authType: "none",
        owner: "tester",
      }, { actor: "tester" });
      expect(untested.record.health.status).toBe("unknown");
      const untestedCapability = capability({ approvedConnections: ["conn-provider-untested"] });
      const untestedPreview = await preview([binding({ providerConnectionRef: "conn-provider-untested" })], [untestedCapability]);
      expect(blockerCodes(untestedPreview)).toContain("provider_connection_untested");
    } finally {
      await store.close();
    }
  });

  it("blocks connected and persistent lifecycle mismatches, targets, reset, and connections", async () => {
    const store = await freshStore();
    try {
      await seedProfile(store, "agent-a");
      const suites = { "suite-a": suite() };
      await seedTestConnection(store, "conn-agent-test", "agent-server");
      await seedEnvironment(store, connectedDefinition());
      await seedEnvironment(store, persistentDefinition());

      const connectedBase = {
        id: "connected-plan",
        target: { connectionId: "conn-agent-test", build: buildInfo("build-new"), baselineBuild: buildInfo("build-old") },
        environment: { id: "env-connected", revision: 1 },
      };
      const connectedPlan = await seedPlan(store, connectedBase);
      const okConnected = await previewRegressionPlan(store, connectedPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability()],
        hostBindings: [binding({ environmentId: "env-connected", imageDigest: undefined, adapter: undefined })],
        connections: [{ id: "conn-agent-test" }],
      });
      expect(blockerCodes(okConnected)).toEqual(["connected_controlled_comparison_unverified"]);
      expect(okConnected.environment?.lifecycle).toBe("connected");
      expect(okConnected.environment?.connectionRef).toBe("conn-agent-test");

      const missingTargetConnection = await seedPlan(store, { ...connectedBase, id: "connected-no-target", target: { targetId: "fixture", build: buildInfo("build-new"), baselineBuild: buildInfo("build-old") } });
      expect(blockerCodes(await previewRegressionPlan(store, missingTargetConnection.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability()],
        hostBindings: [binding({ environmentId: "env-connected", imageDigest: undefined, adapter: undefined })],
      }))).toContain("connected_connection_mismatch");

      const ambiguousTarget = await seedPlan(store, {
        ...connectedBase,
        id: "connected-ambiguous",
        target: { connectionId: "conn-agent-test", targetPath: "targets/agent.yaml", build: buildInfo("build-new"), baselineBuild: buildInfo("build-old") },
      });
      expect(blockerCodes(await previewRegressionPlan(store, ambiguousTarget.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability()],
        hostBindings: [binding({ environmentId: "env-connected", imageDigest: undefined, adapter: undefined })],
      }))).toContain("target_ambiguous");

      const unapprovedConnection = await previewRegressionPlan(store, connectedPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability({ approvedConnections: [] })],
        hostBindings: [binding({ environmentId: "env-connected", imageDigest: undefined, adapter: undefined })],
      });
      expect(blockerCodes(unapprovedConnection)).toContain("connection_not_approved");

      const persistentPlan = await seedPlan(store, {
        id: "persistent-plan",
        profiles: [{ profileId: "agent-a", profileRevision: 1, suites: ["suite-a"] }],
        environment: { id: "env-persistent", revision: 1 },
        target: { targetId: "fixture", build: buildInfo("build-new"), baselineBuild: buildInfo("build-old") },
      });
      const persistentEnvBinding = binding({ environmentId: "env-persistent" });
      const resetUnsupported = await previewRegressionPlan(store, persistentPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability({ resetModes: ["none"] })],
        hostBindings: [persistentEnvBinding],
      });
      expect(blockerCodes(resetUnsupported)).toContain("reset_unsupported");

      const okPersistent = await previewRegressionPlan(store, persistentPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability()],
        hostBindings: [persistentEnvBinding],
      });
      expect(blockerCodes(okPersistent)).toEqual([]);
      expect(okPersistent.environment?.lifecycle).toBe("persistent");
      expect(okPersistent.environment?.reset).toEqual({ mode: "verified-reset" });
    } finally {
      await store.close();
    }
  });

  it("honors saved tool policy modes and blocks missing required bindings", async () => {
    const store = await freshStore();
    try {
      const suites = { "suite-a": suite() };
      await seedTestConnection(store, "conn-crm-test", "tool");
      await seedProfile(store, "agent-a", ["crm", "missing-tool"]);
      const plan = await seedPlan(store);
      const envDef = baseDefinition({
        id: "env-tools",
        policy: {
          tools: [
            { name: "crm", mode: "real", required: true, connectionRef: "conn-crm-test", effect: "write" },
            { name: "disabled-required", mode: "disabled", required: true },
            { name: "replay", mode: "replay", required: true },
            { name: "mock", mode: "mock", fixtureRef: "fixtures/mock.json" },
            { name: "sim", mode: "simulation" },
          ],
        },
      });
      await seedEnvironment(store, envDef);
      const toolPlan = await seedPlan(store, { id: "tool-plan", environment: { id: "env-tools", revision: 1 } });
      const preview = await previewRegressionPlan(store, toolPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability()],
        hostBindings: [binding({ environmentId: "env-tools" })],
      });
      const codes = blockerCodes(preview);
      expect(codes).toEqual(expect.arrayContaining([
        "tool_effect_not_approved",
        "required_tool_disabled",
        "tool_fixture_missing",
        "required_tool_unbound",
      ]));
      const tools = Object.fromEntries((preview.environment?.toolPolicy ?? []).map((tool) => [tool.name, tool]));
      expect(tools.crm).toMatchObject({ mode: "real", status: "blocked" });
      expect(tools["disabled-required"]).toMatchObject({ mode: "disabled", required: true, status: "blocked" });
      expect(tools.replay).toMatchObject({ mode: "replay", status: "blocked" });
      expect(tools.mock).toMatchObject({ mode: "mock", status: "ready" });
      expect(tools.sim).toMatchObject({ mode: "simulation", status: "ready" });
      expect(tools["missing-tool"]).toMatchObject({ mode: "disabled", required: true, status: "blocked" });

      const approvedEnv = baseDefinition({
        id: "env-tools-approved",
        policy: {
          tools: [
            { name: "crm", mode: "real", required: true, connectionRef: "conn-crm-test", effect: "write", approvedForTest: true },
            { name: "tickets", mode: "replay", required: true, fixtureRef: "fixtures/tickets.json" },
            { name: "search", mode: "mock", fixtureRef: "fixtures/search.json" },
          ],
        },
      });
      await seedEnvironment(store, approvedEnv);
      await seedProfile(store, "agent-tools", ["crm", "tickets"]);
      await seedProfile(store, "agent-missing", ["unbound-tool"]);
      const approvedPlan = await seedPlan(store, {
        id: "tool-approved-plan",
        profiles: [{ profileId: "agent-tools", profileRevision: 1, suites: ["suite-a"] }],
        environment: { id: "env-tools-approved", revision: 1 },
      });
      const approvedPreview = await previewRegressionPlan(store, approvedPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability()],
        hostBindings: [binding({ environmentId: "env-tools-approved" })],
      });
      expect(blockerCodes(approvedPreview)).toEqual([]);
      const approvedTools = Object.fromEntries((approvedPreview.environment?.toolPolicy ?? []).map((tool) => [tool.name, tool]));
      expect(approvedTools.crm).toMatchObject({ mode: "real", status: "ready" });
      expect(approvedTools.search).toMatchObject({ mode: "mock", status: "ready" });

      const missingProfilePlan = await seedPlan(store, {
        id: "missing-tool-plan",
        profiles: [{ profileId: "agent-missing", profileRevision: 1, suites: ["suite-a"] }],
        environment: { id: "env-tools-approved", revision: 1 },
      });
      expect(blockerCodes(await previewRegressionPlan(store, missingProfilePlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [capability()],
        hostBindings: [binding({ environmentId: "env-tools-approved" })],
      }))).toContain("required_tool_unbound");
    } finally {
      await store.close();
    }
  });

  it("blocks build pin ambiguity, agent-change drift, and budget violations", async () => {
    const store = await freshStore();
    try {
      const suites = { "suite-a": suite() };
      const cap = capability();
      const bind = binding();

      await seedProfile(store, "agent-a");
      await seedTestConnection(store, "conn-crm-test", "tool");
      await seedEnvironment(store);
      const basePreview = (planOverrides: Partial<RegressionPlan> & Record<string, unknown>) => seedPlan(store, planOverrides).then((plan) =>
        previewRegressionPlan(store, plan.record, {
          suites,
          workspaceId: "ws-test",
          hostCapabilities: [cap],
          hostBindings: [bind],
        }),
      );

      expect(blockerCodes(await basePreview({
        id: "missing-baseline-build",
        target: { targetId: "fixture", build: buildInfo("build-new") },
      }))).toContain("build_pin_missing");
      expect(blockerCodes(await basePreview({
        id: "missing-candidate-build",
        target: { targetId: "fixture", baselineBuild: buildInfo("build-old") },
      }))).toContain("build_pin_missing");
      expect(blockerCodes(await basePreview({
        id: "identical-builds",
        target: { targetId: "fixture", build: buildInfo("build-same"), baselineBuild: buildInfo("build-same") },
      }))).toContain("comparison_build_not_distinct");

      // Publish a second profile revision so agent-change can pin distinct arms.
      await saveProfileDraft(store, "agent-a", profileInput("agent-a", "Changed behavior."), { baseRevision: 1, actor: "tester" });
      await publishProfile(store, "agent-a", { actor: "tester" });
      await seedEnvironment(store, baseDefinition({ id: "env-baseline-profile" }));
      const agentChangePlan = (id: string, overrides: Record<string, unknown> = {}) => seedPlan(store, {
        id,
        comparisonMode: "agent-change",
        profiles: [{ profileId: "agent-a", profileRevision: 2, baselineProfileRevision: 1, suites: ["suite-a"] }],
        environment: { id: "env-ephemeral", revision: 1 },
        target: { targetId: "fixture", build: buildInfo("build-a"), baselineBuild: buildInfo("build-a") },
        ...overrides,
      });

      const agentOk = await previewRegressionPlan(store, (await agentChangePlan("agent-change-ok")).record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings: [bind],
      });
      expect(blockerCodes(agentOk)).toEqual([]);
      expect(agentOk.environment?.comparisons.baseline.profiles[0]).toMatchObject({ profileId: "agent-a", revision: 1 });
      expect(agentOk.environment?.comparisons.candidate.profiles[0]).toMatchObject({ profileId: "agent-a", revision: 2 });

      const drift = await previewRegressionPlan(store, (await agentChangePlan("agent-change-drift", {
        target: { targetId: "fixture", build: buildInfo("build-a"), baselineBuild: buildInfo("build-b") },
      })).record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings: [bind],
      });
      expect(blockerCodes(drift)).toContain("comparison_build_drift");

      const missingBaselineProfile = await previewRegressionPlan(store, (await agentChangePlan("agent-change-missing", {
        profiles: [{ profileId: "agent-a", profileRevision: 2, baselineProfileRevision: 99, suites: ["suite-a"] }],
      })).record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings: [bind],
      });
      expect(blockerCodes(missingBaselineProfile)).toContain("baseline_profile_missing");

      const sameProfile = await previewRegressionPlan(store, (await agentChangePlan("agent-change-same", {
        profiles: [{ profileId: "agent-a", profileRevision: 2, baselineProfileRevision: 2, suites: ["suite-a"] }],
      })).record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings: [bind],
      });
      expect(blockerCodes(sameProfile)).toContain("profile_change_missing");

      const missingPin = await previewRegressionPlan(store, (await agentChangePlan("agent-change-no-pin", {
        profiles: [{ profileId: "agent-a", profileRevision: 2, suites: ["suite-a"] }],
      })).record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings: [bind],
      });
      expect(blockerCodes(missingPin)).toContain("baseline_profile_pin_missing");

      await seedEnvironment(store, baseDefinition({
        id: "env-budget",
        resourceLimits: { maxCostUsd: 0.03 },
      }));
      const budgetPlan = await seedPlan(store, {
        id: "budget-plan",
        environment: { id: "env-budget", revision: 1 },
        maxCostUsd: 0.03,
      });
      const budgetPreview = await previewRegressionPlan(store, budgetPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings: [binding({ environmentId: "env-budget" })],
      });
      expect(blockerCodes(budgetPreview)).toEqual(expect.arrayContaining(["environment_budget_exceeded", "plan_budget_exceeded"]));
      expect(budgetPreview.estimatedCostUsd).toBeCloseTo(0.04);
    } finally {
      await store.close();
    }
  });

  it("blocks plan execution for unresolved environments and snapshots the resolved environment on launch", async () => {
    const store = await fullFixture();
    try {
      await seedEnvironment(store, connectedDefinition());
      await seedEnvironment(store, persistentDefinition());
      const plan = await seedPlan(store, { id: "exec-env-plan" });
      const suites = { "suite-a": suite() };

      await expect(runPlanExecution({
        store,
        plan: plan.record,
        workspaceId: "ws-test",
        actor: "tester",
        suites,
        runJob: async () => ({ runId: "unused" }),
      })).rejects.toMatchObject({
        code: "PLAN_NOT_READY",
        blockers: expect.arrayContaining([expect.objectContaining({ code: "host_capabilities_missing" })]),
      });
      expect(await store.getPlanExecution("unused")).toBeUndefined();

      let counter = 0;
      const execution = await runPlanExecution({
        store,
        plan: plan.record,
        workspaceId: "ws-test",
        actor: "tester",
        suites,
        hostCapabilities: [capability()],
        hostBindings: [binding()],
        runJob: async (ctx) => {
          counter += 1;
          return { runId: `${ctx.executionId}-run-${counter}` };
        },
      });
      expect(execution.status).toBe("completed");
      expect(execution.environment).toBeDefined();
      expect(execution.environment?.provisioning).toBe(false);
      expect(execution.environment?.runner).toEqual({ runnerId: "runner-local", placement: "local" });
      expect(execution.environment?.environmentRevision).toBe(1);
      expect(JSON.stringify(execution.environment)).not.toContain("vault:test-api-key");
      const stored = await store.getPlanExecution(execution.id);
      expect(stored?.environment?.environmentId).toBe("env-ephemeral");
      expect(stored?.environment?.comparisons.baseline.build?.buildId).toBe("build-old");
      expect(stored?.environment?.comparisons.candidate.build?.buildId).toBe("build-new");
    } finally {
      await store.close();
    }
  });
});
