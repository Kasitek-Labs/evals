import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  EvaluationEnvironmentDefinition,
  EvaluationHostCapability,
  RegressionPlan,
  SuiteSpec,
  TaskSpec,
} from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import { decryptSecret } from "../src/secrets.js";
import {
  createWorkspaceConnection,
  deleteWorkspaceConnection,
  findWorkspaceConnectionDependencies,
  parseProfileConnectionRequirements,
  publicWorkspaceConnection,
  reauthorizeWorkspaceConnection,
  resolveWorkspaceConnectionForExecution,
  revokeWorkspaceConnection,
  rotateWorkspaceConnectionSecret,
  testWorkspaceConnection,
  updateWorkspaceConnection,
  WorkspaceConnectionError,
} from "../src/workspace-connections.js";
import {
  normalizeEvaluationEnvironmentDefinition,
} from "../src/evaluation-environments.js";
import {
  previewRegressionPlan,
  normalizeGateRules,
  planContentHash,
  saveRegressionPlan,
} from "../src/regression-plans.js";
import { createProfile } from "../src/profile-lifecycle.js";
import { saveEvaluationEnvironment } from "../src/evaluation-environments.js";
import { normalizeBuildInfo } from "../src/manifest.js";

const dirs: string[] = [];
const previousKey = process.env.EVALS_SECRETS_KEY;

beforeAll(() => {
  process.env.EVALS_SECRETS_KEY = "test-vault-key-for-workspace-connections";
});
afterAll(() => {
  if (previousKey === undefined) delete process.env.EVALS_SECRETS_KEY;
  else process.env.EVALS_SECRETS_KEY = previousKey;
});
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function freshStore(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-connections-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

const baseConnection = {
  workspaceId: "ws-test",
  name: "CRM test connection",
  kind: "tool",
  service: "crm",
  destination: "https://crm.example.test",
  authType: "bearer",
  accountId: "acct-test",
  tenantId: "tenant-test",
  scopes: ["crm:read"],
  allowedTools: ["lookup"],
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const actor = { workspaceId: "ws-test", actor: "owner-user" };

describe("workspace connections vault and lifecycle", () => {
  it("encrypts secrets, exposes redacted metadata, versions revisions, and audits lifecycle", async () => {
    const store = await freshStore();
    try {
      const created = await createWorkspaceConnection(store, {
        ...baseConnection,
        secret: "crm-secret-value-1",
        owner: "owner-user",
      }, { actor: "owner-user", now: "2026-01-01T00:00:00.000Z" });
      expect(created.record.hasSecret).toBe(true);
      expect(created.record.secretVersion).toBe(1);
      expect(created.record.secretRef).toBe(`vault:workspace/${created.record.id}`);
      expect(created.record.secretVersion).toBe(1);
      expect(created.record.maskedSecret).toMatch(/^••••/);
      expect(JSON.stringify(created.record)).not.toContain("crm-secret-value-1");
      expect(created.record).not.toHaveProperty("encryptedSecret");
      expect(created.audit.action).toBe("created");
      expect(created.record.configFingerprint).toMatch(/^[a-f0-9]{64}$/);
      const stored = await store.getWorkspaceConnection(created.record.id);
      expect(decryptSecret(stored!.encryptedSecret)).toBe("crm-secret-value-1");

      const updated = await updateWorkspaceConnection(store, created.record.id, {
        scopes: ["crm:read", "crm:write"],
        allowedTools: ["lookup", "update"],
        expiresAt: "2027-01-01T00:00:00.000Z",
      }, actor);
      expect(updated.record.revision).toBe(2);
      expect(updated.record.scopes).toEqual(["crm:read", "crm:write"]);
      expect(updated.record.configFingerprint).not.toBe(created.record.configFingerprint);
      expect(updated.audit.action).toBe("updated");
      expect(updated.audit.detail).toMatchObject({ fields: ["allowedTools", "expiresAt", "scopes"] });

      const rotated = await rotateWorkspaceConnectionSecret(store, created.record.id, {
        secret: "crm-secret-value-2",
        actor,
        now: "2026-01-02T00:00:00.000Z",
      });
      expect(rotated.record.secretVersion).toBe(2);
      expect(rotated.record.revision).toBe(3);
      expect(rotated.record.rotatedAt).toBe("2026-01-02T00:00:00.000Z");
      expect(rotated.audit.action).toBe("secret_rotated");
      expect(decryptSecret((await store.getWorkspaceConnection(created.record.id))!.encryptedSecret)).toBe("crm-secret-value-2");

      const reauthorized = await reauthorizeWorkspaceConnection(store, created.record.id, {
        actor,
        secret: "crm-secret-value-3",
        scopes: ["crm:read"],
        now: "2026-01-03T00:00:00.000Z",
      });
      expect(reauthorized.record.secretVersion).toBe(3);
      expect(reauthorized.record.scopes).toEqual(["crm:read"]);
      expect(reauthorized.audit.action).toBe("reauthorized");

      const revoked = await revokeWorkspaceConnection(store, created.record.id, {
        actor,
        reason: "test account retired",
        now: "2026-01-04T00:00:00.000Z",
      });
      expect(revoked.record.status).toBe("revoked");
      expect(revoked.record.hasSecret).toBe(false);
      expect(revoked.record.maskedSecret).toBeNull();
      expect((await store.getWorkspaceConnection(created.record.id))!.encryptedSecret).toBe("");
      expect(revoked.audit.action).toBe("revoked");
      expect(revoked.audit.detail).toMatchObject({ reason: "test account retired" });

      await expect(resolveWorkspaceConnectionForExecution(store, {
        connectionId: created.record.id,
        actor,
        requireTested: false,
      })).rejects.toMatchObject({ code: "CONNECTION_REVOKED" });

      const audits = await store.listWorkspaceConnectionAudits({ connectionId: created.record.id });
      expect(audits.map((event) => event.action)).toEqual(expect.arrayContaining([
        "created",
        "updated",
        "secret_rotated",
        "reauthorized",
        "revoked",
      ]));
      expect(JSON.stringify(audits)).not.toContain("crm-secret");
    } finally {
      await store.close();
    }
  });

  it("rejects inline credentials, unsafe metadata, duplicate names, missing secrets, and invalid fields", async () => {
    const store = await freshStore();
    try {
      await expect(createWorkspaceConnection(store, {
        ...baseConnection,
        destination: "https://user:pass@crm.example.test",
        secret: "value",
      })).rejects.toMatchObject({ code: "CONNECTION_UNSAFE" });
      await expect(createWorkspaceConnection(store, {
        ...baseConnection,
        secret: "value",
        metadata: { nested: { token: "abc" } },
      })).rejects.toMatchObject({ code: "CONNECTION_UNSAFE" });
      await expect(createWorkspaceConnection(store, {
        ...baseConnection,
        destination: "ftp://crm.example.test",
        secret: "value",
      })).rejects.toMatchObject({ code: "CONNECTION_INVALID" });
      await expect(createWorkspaceConnection(store, {
        ...baseConnection,
        secret: undefined,
      })).rejects.toMatchObject({ code: "CONNECTION_SECRET_REQUIRED" });
      await expect(createWorkspaceConnection(store, {
        ...baseConnection,
        secret: "value",
        unknown: true,
      })).rejects.toMatchObject({ code: "CONNECTION_INVALID" });
      await expect(createWorkspaceConnection(store, {
        ...baseConnection,
        secret: "value",
        secretRef: "https://token@example.test",
      })).rejects.toMatchObject({ code: "CONNECTION_UNSAFE" });

      const created = await createWorkspaceConnection(store, { ...baseConnection, secret: "value", owner: "owner-user" }, { actor: "owner-user" });
      await expect(createWorkspaceConnection(store, { ...baseConnection, id: "conn-other", secret: "value" }))
        .rejects.toMatchObject({ code: "CONNECTION_NAME_CONFLICT" });
      await expect(createWorkspaceConnection(store, { ...baseConnection, id: created.record.id, name: "Other", secret: "value" }))
        .rejects.toMatchObject({ code: "CONNECTION_EXISTS" });

      const noneAuth = await createWorkspaceConnection(store, {
        ...baseConnection,
        id: "conn-none",
        name: "No-auth test tool",
        authType: "none",
        secret: undefined,
      });
      expect(noneAuth.record.hasSecret).toBe(false);
      expect(noneAuth.record.secretVersion).toBe(0);
    } finally {
      await store.close();
    }
  });

  it("enforces workspace separation and manage/use permission separation with audit events", async () => {
    const store = await freshStore();
    try {
      const created = await createWorkspaceConnection(store, {
        ...baseConnection,
        secret: "secret-1",
        owner: "owner-user",
        metadata: { environment: "test" },
      }, { actor: "owner-user" });
      const id = created.record.id;

      await expect(rotateWorkspaceConnectionSecret(store, id, {
        secret: "secret-2",
        actor: { workspaceId: "ws-test", actor: "use-only-user", permissions: ["use"] },
      })).rejects.toMatchObject({ code: "CONNECTION_PERMISSION_DENIED" });
      await expect(updateWorkspaceConnection(store, id, { name: "Nope" }, {
        workspaceId: "ws-test",
        actor: "use-only-user",
        permissions: ["use"],
      })).rejects.toMatchObject({ code: "CONNECTION_PERMISSION_DENIED" });
      await expect(revokeWorkspaceConnection(store, id, {
        actor: { workspaceId: "ws-test", actor: "other-owner" },
      })).rejects.toMatchObject({ code: "CONNECTION_PERMISSION_DENIED" });
      await expect(deleteWorkspaceConnection(store, id, {
        actor: { workspaceId: "ws-test", actor: "other-owner" },
      })).rejects.toMatchObject({ code: "CONNECTION_PERMISSION_DENIED" });
      await expect(updateWorkspaceConnection(store, id, { name: "Wrong workspace" }, {
        workspaceId: "ws-other",
        actor: "owner-user",
      })).rejects.toMatchObject({ code: "CONNECTION_WORKSPACE_MISMATCH" });

      const audits = await store.listWorkspaceConnectionAudits({ connectionId: id, action: "access_denied" });
      expect(audits.length).toBeGreaterThanOrEqual(4);
      expect(audits.some((event) => event.actor === "use-only-user")).toBe(true);
      expect(audits.some((event) => event.actor === "other-owner")).toBe(true);
      expect(audits.some((event) => event.actor === "owner-user")).toBe(true);

      // Explicit manage permission allows an operator other than the owner.
      const rotated = await rotateWorkspaceConnectionSecret(store, id, {
        secret: "secret-3",
        actor: { workspaceId: "ws-test", actor: "operator", permissions: ["manage"] },
      });
      expect(rotated.record.secretVersion).toBe(2);
      expect(rotated.audit.actor).toBe("operator");
      expect(await store.listWorkspaceConnections({ workspaceId: "ws-other", includeAllStatuses: true })).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("persists across store restarts and computes stable fingerprints", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-connections-restart-"));
    dirs.push(dir);
    const path = join(dir, "evals.db");
    const first = new SqliteEvalStore({ path });
    await first.init();
    const created = await createWorkspaceConnection(first, { ...baseConnection, secret: "value" }, { actor: "owner-user" });
    await first.close();
    const second = new SqliteEvalStore({ path });
    await second.init();
    try {
      const loaded = await second.getWorkspaceConnection(created.record.id);
      expect(loaded?.configFingerprint).toBe(created.record.configFingerprint);
      expect(publicWorkspaceConnection(loaded!)).toEqual(created.record);
      expect(await second.listWorkspaceConnectionAudits({ connectionId: created.record.id })).toHaveLength(1);
    } finally {
      await second.close();
    }
  });
});

describe("workspace connection probes", () => {
  it("runs non-mutating agent-server probes, records redacted evidence, and resolves only verified connections", async () => {
    const store = await freshStore();
    try {
      const created = await createWorkspaceConnection(store, {
        workspaceId: "ws-test",
        id: "conn-agent-test",
        name: "Test agent server",
        kind: "agent-server",
        service: "kasitek-agents",
        destination: "https://agents.example.test",
        authType: "bearer",
        accountId: "principal-test",
        tenantId: "tenant-test",
        scopes: ["agents:read", "agents:invoke"],
        secret: "agent-secret",
        owner: "owner-user",
      }, { actor: "owner-user" });
      const calls: Array<{ url: string; method: string; auth?: string }> = [];
      const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") ?? undefined });
        if (url.endsWith("/health")) return jsonResponse({ ok: true });
        if (url.endsWith("/v1/auth/me")) {
          return jsonResponse({
            tenantId: "tenant-test",
            principalId: "principal-test",
            serverVersion: "0.2.0",
            grants: ["agents:read", "agents:invoke"],
          });
        }
        if (url.endsWith("/v1/agents")) return jsonResponse({ agents: [] });
        return jsonResponse({ error: "unexpected" }, 404);
      }) as typeof fetch;

      const result = await testWorkspaceConnection(store, created.record.id, {
        actor,
        fetchImpl: fakeFetch,
        allowedDestinations: ["example.test"],
        now: "2026-01-05T00:00:00.000Z",
      });
      expect(result.ok).toBe(true);
      expect(result.blockers).toEqual([]);
      expect(result.checks.map((check) => check.name)).toEqual(expect.arrayContaining([
        "destination",
        "secret",
        "health",
        "identity",
        "agents",
        "account",
        "tenant",
        "scopes",
      ]));
      expect(result.observed).toMatchObject({
        tenantId: "tenant-test",
        accountId: "principal-test",
        serverVersion: "0.2.0",
        destination: "https://agents.example.test",
      });
      expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(result)).not.toContain("agent-secret");
      expect(JSON.stringify(result)).not.toContain("Bearer");
      expect(calls.every((call) => call.method === "GET")).toBe(true);
      expect(calls.some((call) => call.method !== "GET" || call.method === "POST")).toBe(false);

      const updated = await store.getWorkspaceConnection(created.record.id);
      expect(updated?.health.status).toBe("ok");
      expect(updated?.lastTestedAt).toBe("2026-01-05T00:00:00.000Z");
      expect(updated?.status).toBe("active");

      const resolved = await resolveWorkspaceConnectionForExecution(store, {
        connectionId: created.record.id,
        actor,
        allowedDestinations: ["example.test"],
        scopes: ["agents:invoke"],
        now: "2026-01-05T01:00:00.000Z",
      });
      expect(resolved.secret).toBe("agent-secret");
      expect(resolved.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(resolved.connection)).not.toContain("agent-secret");
      const usedAudit = await store.listWorkspaceConnectionAudits({ connectionId: created.record.id, action: "used" });
      expect(usedAudit).toHaveLength(1);

      // The same fingerprint is stable for unchanged config and evidence inputs.
      const second = await testWorkspaceConnection(store, created.record.id, {
        actor,
        fetchImpl: fakeFetch,
        allowedDestinations: ["example.test"],
        now: "2026-01-05T00:00:00.000Z",
      });
      expect(second.fingerprint).toBe(result.fingerprint);
    } finally {
      await store.close();
    }
  });

  it("fails closed on account/tenant drift, missing scopes, revoked connections, and unapproved destinations", async () => {
    const store = await freshStore();
    try {
      const created = await createWorkspaceConnection(store, {
        workspaceId: "ws-test",
        name: "Agent server strict",
        kind: "agent-server",
        service: "kasitek-agents",
        destination: "https://agents.example.test",
        authType: "bearer",
        accountId: "principal-test",
        tenantId: "tenant-test",
        scopes: ["agents:read", "admin:all"],
        secret: "agent-secret",
        owner: "owner-user",
      }, { actor: "owner-user" });
      let probes = 0;
      const fetchFor = (principal: string, tenant: string, grants: string[]) => (async (input: string | URL | Request) => {
        probes += 1;
        const url = String(input);
        if (url.endsWith("/health")) return jsonResponse({ ok: true });
        if (url.endsWith("/v1/auth/me")) return jsonResponse({ tenantId: tenant, principalId: principal, grants });
        if (url.endsWith("/v1/agents")) return jsonResponse({ agents: [] });
        return jsonResponse({}, 404);
      }) as typeof fetch;

      const deniedDestination = await testWorkspaceConnection(store, created.record.id, {
        actor,
        fetchImpl: fetchFor("principal-test", "tenant-test", ["agents:read", "admin:all"]),
        allowedDestinations: ["other.example.test"],
      });
      expect(deniedDestination.ok).toBe(false);
      expect(deniedDestination.blockers).toEqual(expect.arrayContaining(["connection_destination_not_allowed"]));
      expect(probes).toBe(0);

      const mismatch = await testWorkspaceConnection(store, created.record.id, {
        actor,
        fetchImpl: fetchFor("principal-wrong", "tenant-wrong", ["agents:read"]),
        allowedDestinations: ["example.test"],
      });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.blockers).toEqual(expect.arrayContaining([
        "connection_account_mismatch",
        "connection_tenant_mismatch",
        "connection_scope_missing",
      ]));
      const failedRecord = await store.getWorkspaceConnection(created.record.id);
      expect(failedRecord?.status).toBe("error");
      expect(failedRecord?.health.status).toBe("error");
      await expect(resolveWorkspaceConnectionForExecution(store, { connectionId: created.record.id, actor }))
        .rejects.toMatchObject({ code: "CONNECTION_UNHEALTHY" });

      await revokeWorkspaceConnection(store, created.record.id, { actor });
      await expect(testWorkspaceConnection(store, created.record.id, {
        actor,
        fetchImpl: fetchFor("principal-test", "tenant-test", ["agents:read", "admin:all"]),
      })).rejects.toMatchObject({ code: "CONNECTION_REVOKED" });

      const expired = await createWorkspaceConnection(store, {
        ...baseConnection,
        id: "conn-expired",
        name: "Expired tool",
        expiresAt: "2020-01-01T00:00:00.000Z",
        secret: "old",
      }, { actor: "owner-user", now: "2019-01-01T00:00:00.000Z" });
      expect(expired.record.status).toBe("active");
      await expect(resolveWorkspaceConnectionForExecution(store, {
        connectionId: "conn-expired",
        actor,
        requireTested: false,
        now: "2026-01-01T00:00:00.000Z",
      })).rejects.toMatchObject({ code: "CONNECTION_EXPIRED" });
    } finally {
      await store.close();
    }
  });

  it("probes MCP tools/list without mutations, pins the schema digest, and verifies allowed tools", async () => {
    const store = await freshStore();
    try {
      const created = await createWorkspaceConnection(store, {
        workspaceId: "ws-test",
        name: "Test MCP server",
        kind: "mcp",
        service: "crm-mcp",
        destination: "https://mcp.example.test/rpc",
        authType: "bearer",
        allowedTools: ["lookup"],
        secret: "mcp-secret",
        owner: "owner-user",
      }, { actor: "owner-user" });
      const bodies: unknown[] = [];
      const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            tools: [
              { name: "lookup", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
              { name: "delete", inputSchema: { type: "object" } },
            ],
          },
        });
      }) as typeof fetch;
      const result = await testWorkspaceConnection(store, created.record.id, {
        actor,
        fetchImpl: fakeFetch,
        allowedDestinations: ["example.test"],
      });
      expect(result.ok).toBe(true);
      expect(bodies).toEqual([{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }]);
      expect(result.observed.tools?.map((tool) => tool.name)).toEqual(["lookup", "delete"]);
      expect(result.observed.toolSchemaDigest).toMatch(/^[a-f0-9]{64}$/);
      const saved = await store.getWorkspaceConnection(created.record.id);
      expect(saved?.toolSchemaDigest).toBe(result.observed.toolSchemaDigest);
      expect(result.checks.find((check) => check.name === "mcp_allowed_tools")?.ok).toBe(true);

      const missingTool = await createWorkspaceConnection(store, {
        workspaceId: "ws-test",
        name: "MCP missing tool",
        kind: "mcp",
        service: "crm-mcp",
        destination: "https://mcp.example.test/rpc",
        authType: "bearer",
        allowedTools: ["write"],
        secret: "mcp-secret",
      });
      const failed = await testWorkspaceConnection(store, missingTool.record.id, {
        actor,
        fetchImpl: fakeFetch,
        allowedDestinations: ["example.test"],
      });
      expect(failed.ok).toBe(false);
      expect(failed.blockers).toContain("connection_tool_missing");
    } finally {
      await store.close();
    }
  });

  it("probes model providers and web search with read-only requests", async () => {
    const store = await freshStore();
    try {
      const provider = await createWorkspaceConnection(store, {
        workspaceId: "ws-test",
        name: "Test model provider",
        kind: "model-provider",
        service: "openai",
        destination: "https://models.example.test/v1",
        authType: "bearer",
        secret: "provider-secret",
        owner: "owner-user",
      }, { actor: "owner-user" });
      const providerFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        expect(String(input)).toBe("https://models.example.test/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer provider-secret");
        return jsonResponse({ data: [{ id: "model-a" }, { id: "model-b" }] });
      }) as typeof fetch;
      const providerResult = await testWorkspaceConnection(store, provider.record.id, {
        actor,
        fetchImpl: providerFetch,
        allowedDestinations: ["example.test"],
      });
      expect(providerResult.ok).toBe(true);
      expect(providerResult.observed.modelCount).toBe(2);

      const search = await createWorkspaceConnection(store, {
        workspaceId: "ws-test",
        name: "Test web search",
        kind: "web-search",
        service: "brave",
        destination: "https://search.example.test",
        authType: "api-key",
        secret: "search-secret",
        owner: "owner-user",
      }, { actor: "owner-user" });
      const searchFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        expect(String(input)).toContain("/res/v1/web/search?q=Kasitek&count=1");
        expect(new Headers(init?.headers).get("x-subscription-token")).toBe("search-secret");
        return jsonResponse({ web: { results: [{ title: "Kasitek" }] } });
      }) as typeof fetch;
      const searchResult = await testWorkspaceConnection(store, search.record.id, {
        actor,
        fetchImpl: searchFetch,
        allowedDestinations: ["example.test"],
      });
      expect(searchResult.ok).toBe(true);
      expect(searchResult.checks.find((check) => check.name === "web_search_probe")?.detail).toContain("1 result");
    } finally {
      await store.close();
    }
  });
});

describe("profile requirements and connection dependencies", () => {
  it("parses profile logical connection requirements and rejects unsafe/malformed declarations", async () => {
    const parsed = parseProfileConnectionRequirements({
      connections: [
        { name: "crm", kind: "tool", required: true, scopes: ["crm:read"], allowedTools: ["lookup"], effect: "read" },
      ],
      connectionBindings: [{ requirement: "crm", connectionId: "conn-crm-test" }],
    });
    expect(parsed.connections?.[0]).toMatchObject({ name: "crm", kind: "tool", required: true });
    expect(parsed.connectionBindings?.[0]).toMatchObject({ requirement: "crm", connectionId: "conn-crm-test" });

    for (const raw of [
      { connections: [{ name: "crm", kind: "unknown" }] },
      { connections: [{ name: "crm", kind: "tool", apiKey: "secret" }] },
      { connections: [{ name: "crm", kind: "tool" }, { name: "crm", kind: "tool" }] },
      { connectionBindings: [{ requirement: "crm", connectionId: "BAD ID" }] },
    ]) {
      expect(() => parseProfileConnectionRequirements(raw)).toThrow(WorkspaceConnectionError);
    }
  });

  it("blocks deletion while profiles, environments, or plans depend on a connection and implements host requirement resolution in previews", async () => {
    const store = await freshStore();
    try {
      const crm = await createWorkspaceConnection(store, {
        workspaceId: "ws-test",
        id: "conn-crm-test",
        name: "CRM",
        kind: "tool",
        service: "crm",
        destination: "https://crm.example.test",
        authType: "bearer",
        scopes: ["crm:read"],
        allowedTools: ["lookup"],
        secret: "crm-secret",
        owner: "owner-user",
      }, { actor: "owner-user" });
      const tested = await testWorkspaceConnection(store, crm.record.id, {
        actor,
        allowedDestinations: ["example.test"],
        probe: async () => ({
          checks: [
            { name: "tool_endpoint", ok: true, detail: "read-only tool probe ok" },
            { name: "scopes", ok: true, detail: "crm:read granted" },
          ],
          observed: {
            destination: "https://crm.example.test",
            scopes: ["crm:read"],
            tools: [{ name: "lookup", inputSchemaDigest: "abc" }],
          },
        }),
      });
      expect(tested.ok).toBe(true);

      const profile = await createProfile(store, {
        schemaVersion: "1.0",
        id: "agent-conn",
        title: "Connected agent profile",
        agent: { name: "agent-conn", instructions: "Use CRM carefully.", model: { model: "test/model" } },
        requires: {
          connections: [
            { name: "crm", kind: "tool", required: true, scopes: ["crm:read"], allowedTools: ["lookup"], effect: "read" },
          ],
        },
      }, { actor: "tester" });
      expect(profile.profile?.requires?.connections).toEqual([
        { name: "crm", kind: "tool", required: true, scopes: ["crm:read"], allowedTools: ["lookup"], effect: "read" },
      ]);

      const envDefinition: EvaluationEnvironmentDefinition = normalizeEvaluationEnvironmentDefinition({
        schemaVersion: "1.0",
        id: "env-tools",
        name: "Tool environment",
        workspaceId: "ws-test",
        lifecycle: "ephemeral",
        adapter: { id: "nexus-agent-server", capabilities: [] },
        runtimeRef: "runtime:test",
        runtimeDigest: "sha256:1111",
        policy: {
          allowedDestinations: ["example.test"],
          connections: [{ requirement: "crm", connectionRef: "conn-crm-test" }],
        },
      }, { workspaceId: "ws-test" });
      await saveEvaluationEnvironment(store, envDefinition, { workspaceId: "ws-test" });

      const plan: RegressionPlan = {
        schemaVersion: "1.0",
        id: "plan-conn",
        name: "Connection plan",
        comparisonMode: "platform-release",
        profiles: [{ profileId: "agent-conn", profileRevision: 1, suites: ["suite-a"] }],
        baselineSource: { mode: "none" },
        target: {
          targetId: "fixture",
          build: normalizeBuildInfo({ buildId: "new", agentsVersion: "1", runtimeVersion: "1", components: {} }),
          baselineBuild: normalizeBuildInfo({ buildId: "old", agentsVersion: "0", runtimeVersion: "1", components: {} }),
        },
        environment: { id: "env-tools", revision: 1 },
        gateRules: normalizeGateRules(),
        concurrency: 1,
        repetitions: 1,
      };
      const savedPlan = await saveRegressionPlan(store, plan, { workspaceId: "ws-test" });
      const suites = {
        "suite-a": {
          schemaVersion: "1.0",
          id: "suite-a",
          title: "suite-a",
          suiteKind: "regression",
          tasks: [{
            id: "task-a",
            title: "task-a",
            turns: [{ content: "hi" }],
            graders: [{ type: "text", op: "contains", value: "ok" }],
          } as TaskSpec],
        } as SuiteSpec,
      };
      const cap: EvaluationHostCapability = {
        runnerId: "runner-local",
        placement: "local",
        workspaceId: "ws-test",
        lifecycles: ["ephemeral"],
        adapters: ["nexus-agent-server"],
        available: true,
        approvedImages: ["sha256:1111"],
        approvedRuntimeRefs: ["runtime:test"],
        approvedConnections: ["conn-crm-test"],
      };
      const hostBindings = [{
        schemaVersion: "1.0" as const,
        environmentId: "env-tools",
        environmentRevision: 1,
        runnerId: "runner-local",
        connectionMappings: { crm: "conn-crm-test" },
        approved: true,
      }];
      const preview = await previewRegressionPlan(store, savedPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings,
      });
      expect(preview.missingSetup).toEqual([]);
      expect(preview.environment?.connections).toEqual([
        expect.objectContaining({
          connectionId: "conn-crm-test",
          requirement: "crm",
          kind: "tool",
          status: "active",
          compatible: true,
          destination: "https://crm.example.test",
          scopes: ["crm:read"],
          allowedTools: ["lookup"],
        }),
      ]);

      const dependencies = await findWorkspaceConnectionDependencies(store, "ws-test", "conn-crm-test");
      expect(dependencies.map((entry) => entry.type).sort()).toEqual(["environment", "plan", "profile"]);
      await expect(deleteWorkspaceConnection(store, "conn-crm-test", { actor }))
        .rejects.toMatchObject({ code: "CONNECTION_IN_USE" });
      const blockedAudit = await store.listWorkspaceConnectionAudits({ connectionId: "conn-crm-test", action: "deletion_blocked" });
      expect(blockedAudit).toHaveLength(1);

      // Fails closed when no environment policy or host mapping binds the requirement.
      const unboundDefinition = normalizeEvaluationEnvironmentDefinition({
        ...envDefinition,
        id: "env-tools-unbound",
        policy: { allowedDestinations: ["example.test"] },
      }, { workspaceId: "ws-test" });
      await saveEvaluationEnvironment(store, unboundDefinition, { workspaceId: "ws-test" });
      const unboundPlan = await saveRegressionPlan(store, {
        ...plan,
        id: "plan-conn-unbound",
        environment: { id: "env-tools-unbound", revision: 1 },
      }, { workspaceId: "ws-test" });
      const unboundPreview = await previewRegressionPlan(store, unboundPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings: [{
          ...hostBindings[0]!,
          environmentId: "env-tools-unbound",
          connectionMappings: undefined,
        }],
      });
      expect(unboundPreview.missingSetup.map((entry) => entry.code)).toEqual(expect.arrayContaining([
        "connection_unbound",
      ]));

      // Revoking the connection blocks preview and resolution.
      await revokeWorkspaceConnection(store, "conn-crm-test", { actor });
      const revokedPreview = await previewRegressionPlan(store, savedPlan.record, {
        suites,
        workspaceId: "ws-test",
        hostCapabilities: [cap],
        hostBindings,
      });
      expect(revokedPreview.missingSetup.map((entry) => entry.code)).toContain("connection_revoked");
      expect(revokedPreview.environment?.connections[0]).toMatchObject({ status: "revoked", compatible: false });

      // Force delete succeeds and records the explicit override.
      const forced = await deleteWorkspaceConnection(store, "conn-crm-test", { actor, force: true });
      expect(forced.deleted).toBe(true);
      expect(forced.dependencies.length).toBeGreaterThan(0);
      expect(await store.getWorkspaceConnection("conn-crm-test")).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});
