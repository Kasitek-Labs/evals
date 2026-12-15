import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { StoredAgentProfile } from "@kasitek/evals-contracts";
import type { AgentServerClient } from "../src/agent-server.js";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import { deployStoredProfile, preflightProfileDeploy } from "../src/profile-deploy.js";
import { inventoryToolProfiles } from "../src/profile-inventory.js";
import { rollbackToolBindings, switchVerifiedTools } from "../src/profile-migration.js";
import {
  exportProfileBundle,
  importProfileBundle,
  saveStoredProfileDraft,
  validateStoredProfileDraft,
} from "../src/profile-bundle.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import { createToolConfig } from "../src/tool-configs.js";
import { saveConnections } from "../src/connections.js";

process.env.EVALS_SECRETS_KEY ??= "test-vault-key";

const SCHEMA = { type: "object", properties: { q: { type: "string" } } };
const MARKER = "marker-secret-migration-999";

class FakeClient {
  createTool = vi.fn(async () => {
    throw new Error("switch/deploy must not create tools for bound profiles");
  });
  capturedConfigs: Array<Record<string, unknown>> = [];
  agentsList: Array<Record<string, unknown>> = [];

  constructor(private readonly rows: Array<Record<string, unknown>>) {}

  async health() {
    return { ok: true, status: "ok" };
  }
  async identity() {
    return { tenantId: "tenant-dest", principalId: "eval", role: "admin" as const, grants: [] };
  }
  async providerConfig() {
    return {
      provider: { provider: "openrouter", hasApiKey: true, model: "openrouter/free" },
      presets: [{ id: "openrouter", name: "OpenRouter" }],
    };
  }
  async tools() {
    return this.rows;
  }
  async agents() {
    return this.agentsList;
  }
  async agent(id: string) {
    const agent = this.agentsList.find((item) => item.id === id);
    return { versions: [{ id: "ver-1", version: 1, config: { metadata: {}, toolIds: [] } }], ...(agent ?? {}) };
  }
  async createAgent(name: string, config: Record<string, unknown>) {
    this.capturedConfigs.push(config);
    this.agentsList.push({ id: "agent-1", name, latestVersion: 1, latestVersionId: "ver-1", deploymentId: "dep-1" });
    return { id: "agent-1", versionId: "ver-1", version: 1 };
  }
  async createVersion(_agentId: string, config: Record<string, unknown>) {
    this.capturedConfigs.push(config);
    return { id: "ver-2", version: 2 };
  }
  async deploy() {
    return { id: "dep-new" };
  }
  async knowledgeBases() {
    return [];
  }
  async webSearch() {
    return { settings: { provider: "tavily", enabled: false }, providers: [] };
  }
  async mcpConnections() {
    return [];
  }
}

function destinationRows() {
  return [
    { id: "dest-1", name: "echo_tool", kind: "echo", schema: SCHEMA },
    { id: "dest-2", name: "cred_tool", kind: "http", schema: SCHEMA, config: { secretRef: "dest-ref" } },
    { id: "dest-3", name: "http_tool", kind: "http", schema: SCHEMA, config: {} },
  ];
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "evals-migration-"));
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  const artifacts = new LocalArtifactStore(join(dir, "results"));
  const t1 = await createToolConfig(store, { name: "echo_tool", kind: "echo", inputSchema: SCHEMA });
  const t2 = await createToolConfig(store, {
    name: "cred_tool",
    kind: "http",
    url: "https://api.example.com/search",
    inputSchema: SCHEMA,
    credentials: { apiKey: MARKER },
  });
  const t3 = await createToolConfig(store, { name: "http_tool", kind: "http", inputSchema: SCHEMA });
  const profile: StoredAgentProfile = {
    id: "mig-agent",
    revision: 2,
    contentHash: "hash-mig-1",
    title: "Migration Agent",
    agent: {
      name: "Migration Agent",
      instructions: "Use tools.",
      model: { model: "openrouter/free", provider: "openrouter" },
      toolConfigIds: [t1.id, t2.id, t3.id],
    },
    source: "import",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  await store.saveAgentProfile(profile);
  const connection = {
    id: "conn-1",
    label: "Local",
    baseUrl: "http://127.0.0.1:35961/",
    apiKey: "bootstrap-key",
    authType: "apiKey" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const mappings = [
    { toolConfigId: t1.id, destinationToolId: "dest-1" },
    { toolConfigId: t2.id, destinationToolId: "dest-2" },
    { toolConfigId: t3.id, destinationToolId: "dest-3" },
  ];
  return { dir, store, artifacts, connection, ids: { t1: t1.id, t2: t2.id, t3: t3.id }, mappings };
}

describe("AGT-17 verified profile switching", () => {
  it("verifies all targets before writing, then resumes idempotently without creating tools", async () => {
    const { store, mappings } = await setup();
    try {
      const client = new FakeClient(destinationRows()) as unknown as AgentServerClient;
      const before = await store.getAgentProfile("mig-agent");

      await expect(
        switchVerifiedTools({
          store,
          client,
          profileId: "mig-agent",
          mappings: [...mappings.slice(0, 2), { toolConfigId: mappings[2]!.toolConfigId, destinationToolId: "missing-dest" }],
        }),
      ).rejects.toThrow(/set up the destination tool first/);
      const afterFailure = await store.getAgentProfile("mig-agent");
      expect(afterFailure?.revision).toBe(before?.revision);
      expect(afterFailure?.agent.toolBindings).toBeUndefined();

      const switched = await switchVerifiedTools({ store, client, profileId: "mig-agent", mappings });
      expect(switched.createdRevision).toBe(true);
      expect(switched.profile.revision).toBe((before?.revision ?? 0) + 1);
      expect(switched.bindings).toHaveLength(3);
      expect(switched.bindings.every((entry) => entry.state === "switched" && entry.destinationFingerprint)).toBe(true);
      expect((client as unknown as FakeClient).createTool).not.toHaveBeenCalled();

      const resumed = await switchVerifiedTools({ store, client, profileId: "mig-agent", mappings });
      expect(resumed.createdRevision).toBe(false);
      expect(resumed.profile.revision).toBe(switched.profile.revision);
      expect(resumed.bindings).toEqual(switched.bindings);
    } finally {
      store.close();
    }
  });

  it("deploys through bindings without provisioning tools and preflights the bound destinations", async () => {
    const { dir, store, artifacts, connection, mappings } = await setup();
    try {
      const client = new FakeClient(destinationRows()) as unknown as AgentServerClient;
      await switchVerifiedTools({ store, client, profileId: "mig-agent", mappings });

      const stored = (await store.getAgentProfile("mig-agent"))!;
      const preflight = await preflightProfileDeploy({ stored, connection, artifacts, client, store });
      expect(preflight.ok).toBe(true);
      expect(
        preflight.checks.filter((check) => check.detail.includes("server-owned tool bound")),
      ).toHaveLength(3);

      const connectionsPath = join(dir, "connections.json");
      await saveConnections([connection], connectionsPath);
      const deployed = await deployStoredProfile(store, artifacts, "mig-agent", {
        connectionId: connection.id,
        connectionsPath,
        client,
      });
      expect(deployed.deployment.status).toBe("deployed");
      expect((client as unknown as FakeClient).createTool).not.toHaveBeenCalled();
      const agentConfig = (client as unknown as FakeClient).capturedConfigs[0] as {
        toolIds?: string[];
      };
      expect([...(agentConfig.toolIds ?? [])].sort()).toEqual(["dest-1", "dest-2", "dest-3"]);
    } finally {
      store.close();
    }
  });

  it("rolls back only at the switched revision and refuses to overwrite newer edits", async () => {
    const { store, mappings } = await setup();
    try {
      const client = new FakeClient(destinationRows()) as unknown as AgentServerClient;
      const switched = await switchVerifiedTools({ store, client, profileId: "mig-agent", mappings });

      const rolled = await rollbackToolBindings({ store, profileId: "mig-agent" });
      expect(rolled.bindings).toEqual([]);
      expect(rolled.profile.revision).toBe(switched.profile.revision + 1);

      await switchVerifiedTools({ store, client, profileId: "mig-agent", mappings });
      const current = (await store.getAgentProfile("mig-agent"))!;
      await saveStoredProfileDraft(store, {
        id: current.id,
        title: "Renamed After Switch",
        ...(current.description ? { description: current.description } : {}),
        agent: current.agent,
        ...(current.credentials ? { credentials: current.credentials } : {}),
        ...(current.requires ? { requires: current.requires } : {}),
      });
      await expect(rollbackToolBindings({ store, profileId: "mig-agent" })).rejects.toThrow(
        /refusing rollback/,
      );
      const afterBlocked = await store.getAgentProfile("mig-agent");
      expect(afterBlocked?.agent.toolBindings).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it("preserves destination references through draft validation (settings forms)", async () => {
    const { ids } = await setup();
    const draft = validateStoredProfileDraft({
      id: "mig-agent",
      title: "Migration Agent",
      agent: {
        name: "Migration Agent",
        instructions: "Use tools.",
        model: { model: "openrouter/free", provider: "openrouter" },
        toolConfigIds: [ids.t1],
        toolBindings: [
          {
            toolConfigId: ids.t1,
            destinationToolId: "dest-1",
            destinationFingerprint: "abc123",
            state: "verified",
          },
        ],
      },
    });
    expect(draft.agent.toolBindings).toEqual([
      expect.objectContaining({ toolConfigId: ids.t1, destinationToolId: "dest-1", state: "verified" }),
    ]);
  });

  it("exports bindings without credentials and requires rebinding after import into a second environment", async () => {
    const { dir, store, artifacts, mappings } = await setup();
    try {
      const client = new FakeClient(destinationRows()) as unknown as AgentServerClient;
      await switchVerifiedTools({ store, client, profileId: "mig-agent", mappings });

      const target = join(dir, "bundle-out");
      await exportProfileBundle(store, artifacts, "mig-agent", target);
      const manifestText = await readFile(join(target, "manifest.json"), "utf8");
      expect(manifestText).toContain("dest-1");
      expect(manifestText).not.toContain(MARKER);
      const digest = createHash("sha256").update(manifestText).digest("hex");
      expect(digest).toMatch(/^[0-9a-f]{64}$/);

      const dir2 = await mkdtemp(join(tmpdir(), "evals-migration-env2-"));
      const store2 = new SqliteEvalStore({ path: join(dir2, "evals.db") });
      await store2.init();
      const artifacts2 = new LocalArtifactStore(join(dir2, "results"));
      try {
        await importProfileBundle(store2, artifacts2, target);
        const imported = await store2.getAgentProfile("mig-agent");
        expect(imported?.agent.toolBindings?.map((entry) => entry.destinationToolId).sort()).toEqual([
          "dest-1",
          "dest-2",
          "dest-3",
        ]);
        const env2Client = new FakeClient([]) as unknown as AgentServerClient;
        const report = await inventoryToolProfiles({ store: store2, client: env2Client, connectionId: "conn-2" });
        expect(report.summary.missing).toBe(report.summary.total);
      } finally {
        store2.close();
      }
    } finally {
      store.close();
    }
  });
});
