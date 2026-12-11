import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StoredAgentProfile } from "@kasitek/evals-contracts";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import type { AgentServerClient } from "../src/agent-server.js";
import { deployStoredProfile, preflightProfileDeploy } from "../src/profile-deploy.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import { createProviderConfig, saveWebSearchCredential } from "../src/secrets.js";
import { createMcpConnectionConfig } from "../src/mcp-connections.js";
import { createToolConfig } from "../src/tool-configs.js";

process.env.EVALS_SECRETS_KEY ??= "test-vault-key";

const DOC = "# Refund policy\n\n30 days.\n";

class FakeClient {
  agentsList: Array<Record<string, unknown>> = [];
  toolRows: Array<Record<string, unknown>> = [{ id: "tool-1", name: "search_knowledge" }];
  bases: Array<Record<string, unknown>> = [];
  configs: Array<Record<string, unknown>> = [];
  uploads: Array<{ kbId: string; filename: string; text: string }> = [];
  savedProviderConfigs: Array<Record<string, unknown>> = [];
  createdTools: Array<Record<string, unknown>> = [];
  async createTool(input: Record<string, unknown>) {
    this.createdTools.push(input);
    const row = { id: `server-tool-${this.createdTools.length}`, name: String(input.name) };
    this.toolRows.push(row);
    return row;
  }
  async saveProviderConfig(input: Record<string, unknown>) {
    this.savedProviderConfigs.push(input);
    this.providerConfigResult = {
      provider: { provider: String(input.provider), hasApiKey: true, model: String(input.model ?? "") },
      presets: this.providerConfigResult.presets,
    };
    return {};
  }
  latestToolIds: string[] = [];
  createdAgents = 0;
  createdVersions = 0;

  providerConfigResult: { provider: Record<string, unknown> | null; presets: Array<Record<string, unknown>> } = {
    provider: { provider: "openrouter", hasApiKey: true, model: "openrouter/free" },
    presets: [{ id: "openrouter", name: "OpenRouter" }],
  };
  async health() { return { ok: true, status: "ok" }; }
  async providerConfig() { return this.providerConfigResult; }
  async identity() { return { tenantId: "tenant-1", principalId: "eval", role: "admin" as const, grants: [] }; }
  async knowledgeBases() { return this.bases; }
  async createKnowledgeBase(name: string) {
    const kb = { id: `kb-${name}`, name };
    this.bases.push(kb);
    return kb;
  }
  async createKnowledgeUploadSession(_kbId: string, input: { filename: string }) {
    return { id: `up-${input.filename}` };
  }
  async uploadKnowledgeBytes(kbId: string, _sessionId: string, bytes: Uint8Array) {
    this.uploads.push({ kbId, filename: "refund-policy.md", text: Buffer.from(bytes).toString("utf8") });
  }
  async completeKnowledgeUpload() { return {}; }
  async knowledgeDocuments() { return []; }
  async knowledgeJobs() { return []; }
  async tools() { return this.toolRows; }
  webSearchView: Record<string, unknown> = {
    provider: "tavily",
    enabled: true,
    providers: [{ id: "tavily", hasApiKey: true }, { id: "brave", hasApiKey: false }, { id: "exa", hasApiKey: false }],
  };
  savedWebSearch: Array<Record<string, unknown>> = [];
  async webSearch() { return this.webSearchView; }
  async saveWebSearch(input: Record<string, unknown>) {
    this.savedWebSearch.push(input);
    this.webSearchView = { ...this.webSearchView, provider: String(input.provider ?? this.webSearchView.provider), enabled: input.enabled === true };
    return this.webSearchView;
  }
  mcpConnectionRows: Array<Record<string, unknown>> = [];
  createdMcpConnections: Array<Record<string, unknown>> = [];
  discoveredMcpIds: string[] = [];
  deletedMcpIds: string[] = [];
  async deleteMcpConnection(id: string) { this.deletedMcpIds.push(id); this.mcpConnectionRows = this.mcpConnectionRows.filter((row) => row.id !== id); }
  async mcpConnections() { return this.mcpConnectionRows; }
  async createMcpConnection(input: Record<string, unknown>) {
    this.createdMcpConnections.push(input);
    const id = `mcp-conn-${this.createdMcpConnections.length}`;
    const slug = String(input.name).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "mcp";
    const row = { id, name: String(input.name), status: "connected", tool_count: 2 };
    this.mcpConnectionRows.push(row);
    this.toolRows.push({ id: `mcp-tool-${this.createdMcpConnections.length}`, name: `mcp_${slug}`, kind: "mcp", config: { mcp: { connectionId: id } } });
    return row;
  }
  async discoverMcpConnection(id: string) {
    this.discoveredMcpIds.push(id);
    const row = this.mcpConnectionRows.find((item) => item.id === id);
    if (row) row.status = "connected";
    return row ?? { id, status: "connected" };
  }
  async agents() { return this.agentsList; }
  async agent(id: string) {
    const agent = this.agentsList.find((item) => item.id === id);
    return {
      versions: [{
        id: "ver-1",
        version: 1,
        config: { metadata: { evalProfileHash: "hash-1" }, toolIds: this.latestToolIds },
      }],
      ...(agent ?? {}),
    };
  }
  async createAgent(name: string, config: Record<string, unknown>) {
    this.createdAgents += 1;
    this.configs.push(config);
    this.agentsList.push({ id: "agent-1", name, latestVersion: 1, latestVersionId: "ver-1", deploymentId: "dep-1" });
    return { id: "agent-1", versionId: "ver-1", version: 1 };
  }
  async createVersion(agentId: string, config: Record<string, unknown>) {
    this.createdVersions += 1;
    this.configs.push(config);
    return { id: "ver-2", version: 2 };
  }
  async deploy() { return { id: "dep-new" }; }
}

function storedProfile(overrides: Partial<StoredAgentProfile> = {}): StoredAgentProfile {
  const sha = createHash("sha256").update(DOC).digest("hex");
  return {
    id: "faq-agent",
    revision: 1,
    contentHash: "hash-1",
    title: "FAQ Agent",
    agent: {
      name: "Eval · FAQ Agent",
      instructions: "Answer from the policy library.",
      model: { model: "openrouter/free", provider: "openrouter" },
      tools: [{ name: "search", arguments: {} }],
      knowledgeBases: [{
        name: "Eval FAQ policies",
        documents: [{
          name: "refund-policy.md",
          sha256: sha,
          sizeBytes: Buffer.byteLength(DOC),
          mimeType: "text/markdown",
          artifactKey: `documents/${sha}/refund-policy.md`,
        }],
      }],
    },
    credentials: [{ name: "search_api_key", label: "Search API key", required: true, target: "agent.tools[search].credentials.apiKey" }],
    requires: { features: ["knowledge_bases", "tools"], toolRefs: ["search_knowledge"] },
    source: "import",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function setup(profile = storedProfile()) {
  const dir = await mkdtemp(join(tmpdir(), "evals-deploy-"));
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  const artifacts = new LocalArtifactStore(join(dir, "results"));
  await artifacts.put(`documents/${createHash("sha256").update(DOC).digest("hex")}/refund-policy.md`, DOC);
  const vault = await createProviderConfig(store, {
    name: "OpenRouter main",
    preset: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openrouter/free",
    apiKey: "vault-key-9999",
  });
  await store.saveAgentProfile({
    ...profile,
    agent: {
      ...profile.agent,
      model: { ...profile.agent.model, providerConfigId: vault.id },
    },
  });
  const connection = {
    id: "conn-1",
    label: "Local Docker server",
    baseUrl: "http://127.0.0.1:35961/",
    apiKey: "bootstrap-key",
    authType: "apiKey" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return { dir, store, artifacts, connection };
}

describe("stored profile deploy", () => {
  it("passes preflight when features, tool refs, documents, and slots are satisfied", async () => {
    const { store, artifacts, connection } = await setup();
    try {
      const client = new FakeClient() as unknown as AgentServerClient;
      const stored = (await store.getAgentProfile("faq-agent"))!;
      const preflight = await preflightProfileDeploy({
        stored,
        connection,
        artifacts,
        credentials: { search_api_key: "sentinel-secret" },
        client,
      });
      expect(preflight.ok).toBe(true);
      expect(preflight.checks.map((check) => check.name)).toEqual([
        "server",
        "identity",
        "provider",
        "feature:knowledge_bases",
        "feature:tools",
        "toolRefs",
        "credential:search_api_key",
        "documents:Eval FAQ policies",
      ]);
    } finally {
      store.close();
    }
  });

  it("fails preflight on a missing slot and tool ref, mutating nothing on the server", async () => {
    const profile = storedProfile({
      requires: { features: ["knowledge_bases"], toolRefs: ["missing_tool"] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const fake = new FakeClient();
      const client = fake as unknown as AgentServerClient;
      const stored = (await store.getAgentProfile("faq-agent"))!;
      const preflight = await preflightProfileDeploy({ stored, connection, artifacts, credentials: {}, client });
      expect(preflight.ok).toBe(false);
      expect(preflight.checks.find((c) => c.name === "toolRefs")?.detail).toContain("missing_tool");
      expect(preflight.checks.find((c) => c.name === "credential:search_api_key")?.ok).toBe(false);

      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      await expect(deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        credentials: {},
        connectionsPath,
        client,
      })).rejects.toThrow(/preflight failed/);
      expect(fake.createdAgents).toBe(0);
      expect(fake.configs).toHaveLength(0);
      const failed = await store.listProfileDeployments({ status: "failed" });
      expect(failed).toHaveLength(1);
      expect(failed[0]?.agentId).toBe("");
    } finally {
      store.close();
    }
  });

  it("deploys with slot substitution and records the deployment without persisting the secret", async () => {
    const { store, artifacts, connection } = await setup();
    try {
      const fake = new FakeClient();
      const client = fake as unknown as AgentServerClient;
      // Point the default connection lookup at a temp connections file.
      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      const deployed = await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        credentials: { search_api_key: "sentinel-secret" },
        connectionsPath,
        client,
      });
      expect(deployed.deployment.status).toBe("deployed");
      expect(deployed.deployment.agentId).toBe("agent-1");
      expect(deployed.result.createdAgent).toBe(true);
      expect(fake.uploads[0]?.text).toBe(DOC);
      const sentConfig = fake.configs[0] as { tools: Array<{ credentials?: { apiKey?: string } }> };
      expect(sentConfig.tools[0]?.credentials?.apiKey).toBe("sentinel-secret");

      const records = await store.listProfileDeployments({ profileId: "faq-agent" });
      expect(records).toHaveLength(1);
      expect(records[0]?.status).toBe("deployed");
      expect(JSON.stringify(records)).not.toContain("sentinel-secret");
      expect(JSON.stringify(await store.getAgentProfile("faq-agent"))).not.toContain("sentinel-secret");
    } finally {
      store.close();
    }
  });

  it("redeploying the same hash reuses the existing agent version", async () => {
    const { store, artifacts, connection } = await setup();
    try {
      const fake = new FakeClient();
      fake.agentsList = [{
        id: "agent-9",
        name: "Eval · FAQ Agent",
        latestVersion: 1,
        latestVersionId: "ver-1",
        deploymentId: "dep-existing",
      }];
      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      const deployed = await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        credentials: { search_api_key: "sentinel-secret" },
        connectionsPath,
        client: fake as unknown as AgentServerClient,
      });
      expect(deployed.result.createdAgent).toBe(false);
      expect(deployed.result.createdVersion).toBe(false);
      expect(deployed.result.agentId).toBe("agent-9");
      expect(fake.createdAgents).toBe(0);
      expect(fake.createdVersions).toBe(0);
    } finally {
      store.close();
    }
  });

  it("deploys the same profile independently to multiple servers", async () => {
    const { store, artifacts, connection } = await setup();
    try {
      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      const second = { ...connection, id: "conn-2", baseUrl: "http://127.0.0.1:9999/" };
      await saveConnections([connection, second], connectionsPath);

      const fake1 = new FakeClient();
      const fake2 = new FakeClient();
      const credentials = { search_api_key: "sentinel-secret" };
      await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        credentials,
        connectionsPath,
        client: fake1 as unknown as AgentServerClient,
      });
      await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-2",
        credentials,
        connectionsPath,
        client: fake2 as unknown as AgentServerClient,
      });

      const all = await store.listProfileDeployments({ profileId: "faq-agent" });
      expect(all).toHaveLength(2);
      expect((await store.listProfileDeployments({ connectionId: "conn-1" })).map((r) => r.agentId)).toEqual(["agent-1"]);
      expect((await store.listProfileDeployments({ connectionId: "conn-2" })).map((r) => r.agentId)).toEqual(["agent-1"]);
      expect(await store.listProfileDeployments({ profileId: "faq-agent", limit: 1 })).toHaveLength(1);
      expect(JSON.stringify(all)).not.toContain("sentinel-secret");
    } finally {
      store.close();
    }
  });

  it("fails preflight when no provider is configured or the provider mismatches", async () => {
    const { store, artifacts, connection } = await setup();
    try {
      const stored = (await store.getAgentProfile("faq-agent"))!;
      const unconfigured = new FakeClient();
      unconfigured.providerConfigResult = { provider: null, presets: [] };
      const missing = await preflightProfileDeploy({
        stored,
        connection,
        artifacts,
        credentials: { search_api_key: "x" },
        client: unconfigured as unknown as AgentServerClient,
      });
      expect(missing.ok).toBe(false);
      expect(missing.checks.find((c) => c.name === "provider")?.detail).toContain("no model provider configured");

      const mismatched = await preflightProfileDeploy({
        stored: { ...stored, agent: { ...stored.agent, model: { ...stored.agent.model, provider: "anthropic" } } },
        connection,
        artifacts,
        credentials: { search_api_key: "x" },
        client: new FakeClient() as unknown as AgentServerClient,
      });
      expect(mismatched.ok).toBe(false);
      expect(mismatched.checks.find((c) => c.name === "provider")?.detail).toContain("provider mismatch");
    } finally {
      store.close();
    }
  });

  it("pushes the vault provider config to an unconfigured server at deploy", async () => {
    const { store, artifacts, connection } = await setup();
    try {
      const fake = new FakeClient();
      fake.providerConfigResult = { provider: null, presets: [] };
      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      const deployed = await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        credentials: { search_api_key: "sentinel-secret" },
        connectionsPath,
        client: fake as unknown as AgentServerClient,
      });
      expect(deployed.deployment.status).toBe("deployed");
      expect(fake.savedProviderConfigs).toHaveLength(1);
      expect(fake.savedProviderConfigs[0]?.provider).toBe("openrouter");
      expect(fake.savedProviderConfigs[0]?.apiKey).toBe("vault-key-9999");
      expect(JSON.stringify(await store.listProviderConfigs())).not.toContain("vault-key-9999");
    } finally {
      store.close();
    }
  });
  it("preflight verifies catalog tools in the vault and defers server toolRefs to deploy", async () => {
    const profile = storedProfile({
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free", provider: "openrouter" },
        knowledgeBases: [],
      },
      credentials: [],
      requires: { features: ["tools"], toolRefs: ["web_search_api"] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const tool = await createToolConfig(store, {
        name: "web_search_api",
        kind: "http",
        url: "https://search.example.com/query",
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
        config: { headers: { Authorization: "Bearer {{credentials.apiKey}}" } },
        credentials: { apiKey: "tool-secret-5555" },
      });
      const stored = (await store.getAgentProfile("faq-agent"))!;
      await store.saveAgentProfile({
        ...stored,
        agent: { ...stored.agent, toolConfigIds: [tool.id] },
      });
      const current = (await store.getAgentProfile("faq-agent"))!;

      const fake = new FakeClient();
      fake.toolRows = [];
      const ok = await preflightProfileDeploy({
        stored: current,
        connection,
        artifacts,
        client: fake as unknown as AgentServerClient,
        store,
      });
      expect(ok.ok).toBe(true);
      const check = ok.checks.find((c) => c.name === "toolConfig:web_search_api");
      expect(check?.ok).toBe(true);
      expect(check?.detail).toContain("will be created on this server at deploy");
      // The catalog-owned ref is not required to already exist on the server.
      expect(ok.checks.find((c) => c.name === "toolRefs")).toBeUndefined();

      await store.saveAgentProfile({
        ...current,
        agent: { ...current.agent, toolConfigIds: ["missing-tool-id"] },
      });
      const missing = await preflightProfileDeploy({
        stored: (await store.getAgentProfile("faq-agent"))!,
        connection,
        artifacts,
        client: new FakeClient() as unknown as AgentServerClient,
        store,
      });
      expect(missing.ok).toBe(false);
      expect(missing.checks.find((c) => c.name === "toolConfig:missing-tool-id")?.detail).toContain("not found in vault");
    } finally {
      store.close();
    }
  });

  it("pushes catalog tools to the server at deploy with substituted credentials", async () => {
    const profile = storedProfile({
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free", provider: "openrouter" },
        knowledgeBases: [],
      },
      credentials: [],
      requires: { features: ["tools"], toolRefs: [] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const tool = await createToolConfig(store, {
        name: "web_search_api",
        kind: "http",
        url: "https://search.example.com/query",
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
        config: { headers: { Authorization: "Bearer {{credentials.apiKey}}" } },
        credentials: { apiKey: "tool-secret-5555" },
      });
      const stored = (await store.getAgentProfile("faq-agent"))!;
      await store.saveAgentProfile({
        ...stored,
        agent: { ...stored.agent, toolConfigIds: [tool.id] },
      });

      const fake = new FakeClient();
      fake.toolRows = [];
      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      const deployed = await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        connectionsPath,
        client: fake as unknown as AgentServerClient,
      });
      expect(deployed.deployment.status).toBe("deployed");
      expect(fake.createdTools).toHaveLength(1);
      const createdConfig = fake.createdTools[0]?.config as { headers: Record<string, string> };
      expect(createdConfig.headers.Authorization).toBe("Bearer tool-secret-5555");
      const sentConfig = fake.configs[0] as { toolIds?: string[]; tools?: unknown; toolConfigIds?: string[] };
      expect(sentConfig.toolIds).toEqual(["server-tool-1"]);
      expect(sentConfig.tools).toBeUndefined();
      expect(sentConfig.toolConfigIds).toBeUndefined();
      expect(JSON.stringify(await store.getAgentProfile("faq-agent"))).not.toContain("tool-secret-5555");
      expect(JSON.stringify(await store.listProfileDeployments({ profileId: "faq-agent" }))).not.toContain("tool-secret-5555");
    } finally {
      store.close();
    }
  });
  it("preflight and deploy push the vault web search key and enable the provider", async () => {
    const profile = storedProfile({
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free", provider: "openrouter" },
        builtinTools: ["web_search", "web_fetch"],
        webSearchProvider: "tavily",
        knowledgeBases: [],
      },
      credentials: [],
      requires: { features: ["tools"], toolRefs: [] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const credentials = { apiKey: "tvly-tool-2468" };
      await saveWebSearchCredential(store, "tavily", credentials);
      const stored = (await store.getAgentProfile("faq-agent"))!;

      const fake = new FakeClient();
      fake.webSearchView = { provider: "exa", enabled: false, providers: [{ id: "tavily", hasApiKey: false }, { id: "exa", hasApiKey: true }] };
      const preflight = await preflightProfileDeploy({
        stored,
        connection,
        artifacts,
        client: fake as unknown as AgentServerClient,
        store,
      });
      expect(preflight.ok).toBe(true);
      expect(preflight.checks.find((c) => c.name === "webSearch")?.detail).toContain("key in vault");

      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        connectionsPath,
        client: fake as unknown as AgentServerClient,
      });
      expect(fake.savedWebSearch).toHaveLength(1);
      expect(fake.savedWebSearch[0]?.provider).toBe("tavily");
      expect(fake.savedWebSearch[0]?.apiKey).toBe("tvly-tool-2468");
      expect(fake.savedWebSearch[0]?.enabled).toBe(true);
      const sentConfig = fake.configs[0] as { webSearchProvider?: string; builtinTools?: string[] };
      expect(sentConfig.webSearchProvider).toBe("tavily");
      expect(sentConfig.builtinTools).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));
      expect(JSON.stringify(await store.getAgentProfile("faq-agent"))).not.toContain("tvly-tool-2468");
      expect(JSON.stringify(await store.listProfileDeployments({ profileId: "faq-agent" }))).not.toContain("tvly-tool-2468");
    } finally {
      store.close();
    }
  });

  it("fails web search preflight for server-default when the server has no enabled key", async () => {
    const profile = storedProfile({
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free", provider: "openrouter" },
        builtinTools: ["web_search"],
        knowledgeBases: [],
      },
      credentials: [],
      requires: { features: [], toolRefs: [] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const stored = (await store.getAgentProfile("faq-agent"))!;
      const fake = new FakeClient();
      fake.webSearchView = { provider: "brave", enabled: false, providers: [{ id: "brave", hasApiKey: true }] };
      const preflight = await preflightProfileDeploy({
        stored,
        connection,
        artifacts,
        client: fake as unknown as AgentServerClient,
      });
      expect(preflight.ok).toBe(false);
      expect(preflight.checks.find((c) => c.name === "webSearch")?.detail).toContain("not enabled");
    } finally {
      store.close();
    }
  });

  it("creates a new agent version when attached tool ids change under the same profile hash", async () => {
    const profile = storedProfile({
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free", provider: "openrouter" },
        knowledgeBases: [],
      },
      credentials: [],
      requires: { features: ["tools"], toolRefs: [] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const mcp = await createMcpConnectionConfig(store, {
        name: "The Architect",
        serverUrl: "https://api.thearchitect.fun/mcp",
        authType: "bearer",
        token: "rotated-token-1",
      });
      const stored = (await store.getAgentProfile("faq-agent"))!;
      await store.saveAgentProfile({ ...stored, agent: { ...stored.agent, mcpConnectionConfigIds: [mcp.id] } });

      const fake = new FakeClient();
      fake.agentsList = [{ id: "agent-9", name: "Eval · FAQ Agent", latestVersion: 1, latestVersionId: "ver-1", deploymentId: "dep-existing" }];
      // The deployed version still points at the old (now disabled) connection tool.
      fake.latestToolIds = ["stale-tool-id"];

      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      const deployed = await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        connectionsPath,
        client: fake as unknown as AgentServerClient,
      });
      expect(deployed.result.createdVersion).toBe(true);
      expect(deployed.result.agentId).toBe("agent-9");
      const sentConfig = fake.configs[0] as { toolIds?: string[] };
      expect(sentConfig.toolIds).toContain("mcp-tool-1");
      expect(sentConfig.toolIds).not.toContain("stale-tool-id");
    } finally {
      store.close();
    }
  });

  it("connects vault MCP servers on the target server at deploy and attaches their tools", async () => {
    const profile = storedProfile({
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free", provider: "openrouter" },
        knowledgeBases: [],
      },
      credentials: [],
      requires: { features: ["tools"], toolRefs: [] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const mcp = await createMcpConnectionConfig(store, {
        name: "Linear (API key)",
        serverUrl: "https://mcp.linear.app/mcp",
        authType: "bearer",
        token: "mcp-token-1357",
        includeTools: ["search_issues"],
      });
      const stored = (await store.getAgentProfile("faq-agent"))!;
      await store.saveAgentProfile({
        ...stored,
        agent: { ...stored.agent, mcpConnectionConfigIds: [mcp.id] },
      });
      const current = (await store.getAgentProfile("faq-agent"))!;

      const fake = new FakeClient();
      const preflight = await preflightProfileDeploy({
        stored: current,
        connection,
        artifacts,
        client: fake as unknown as AgentServerClient,
        store,
      });
      expect(preflight.ok).toBe(true);
      expect(preflight.checks.find((c) => c.name.startsWith("mcpConnection:"))?.detail).toContain("will be connected");

      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        connectionsPath,
        client: fake as unknown as AgentServerClient,
      });
      expect(fake.createdMcpConnections).toHaveLength(1);
      expect(fake.createdMcpConnections[0]?.token).toBe("mcp-token-1357");
      expect(fake.createdMcpConnections[0]?.includeTools).toEqual(["search_issues"]);
      const sentConfig = fake.configs[0] as { toolIds?: string[]; mcpConnectionConfigIds?: string[] };
      expect(sentConfig.toolIds).toContain("mcp-tool-1");
      expect(sentConfig.mcpConnectionConfigIds).toBeUndefined();
      expect(JSON.stringify(await store.getAgentProfile("faq-agent"))).not.toContain("mcp-token-1357");
      expect(JSON.stringify(await store.listProfileDeployments({ profileId: "faq-agent" }))).not.toContain("mcp-token-1357");

      await store.saveAgentProfile({
        ...current,
        agent: { ...current.agent, mcpConnectionConfigIds: ["missing-mcp-id"] },
      });
      const missing = await preflightProfileDeploy({
        stored: (await store.getAgentProfile("faq-agent"))!,
        connection,
        artifacts,
        client: new FakeClient() as unknown as AgentServerClient,
        store,
      });
      expect(missing.ok).toBe(false);
      expect(missing.checks.find((c) => c.name === "mcpConnection:missing-mcp-id")?.detail).toContain("not found in vault");
    } finally {
      store.close();
    }
  });

  it("recreates a server MCP connection when the vault holds a rotated credential", async () => {
    const profile = storedProfile({
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free", provider: "openrouter" },
        knowledgeBases: [],
      },
      credentials: [],
      requires: { features: ["tools"], toolRefs: [] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const mcp = await createMcpConnectionConfig(store, {
        name: "The Architect",
        serverUrl: "https://api.thearchitect.fun/mcp",
        authType: "bearer",
        token: "fresh-token-7777",
      });
      const stored = (await store.getAgentProfile("faq-agent"))!;
      await store.saveAgentProfile({ ...stored, agent: { ...stored.agent, mcpConnectionConfigIds: [mcp.id] } });

      const fake = new FakeClient();
      // A server-side connection exists with an older credential.
      fake.mcpConnectionRows = [{ id: "stale-conn", name: "The Architect", status: "connected" }];

      const { saveConnections } = await import("../src/connections.js");
      const { join: pjoin } = await import("node:path");
      const { mkdtemp: mk } = await import("node:fs/promises");
      const connDir = await mk(join(tmpdir(), "evals-deploy-conn-"));
      const connectionsPath = pjoin(connDir, "connections.json");
      await saveConnections([connection], connectionsPath);

      await deployStoredProfile(store, artifacts, "faq-agent", {
        connectionId: "conn-1",
        connectionsPath,
        client: fake as unknown as AgentServerClient,
      });
      expect(fake.deletedMcpIds).toContain("stale-conn");
      expect(fake.createdMcpConnections).toHaveLength(1);
      expect(fake.createdMcpConnections[0]?.token).toBe("fresh-token-7777");
      const sentConfig = fake.configs[0] as { toolIds?: string[] };
      expect(sentConfig.toolIds).toContain("mcp-tool-1");
    } finally {
      store.close();
    }
  });

  it("fails catalogue MCP preflight when the server has no connected catalogue connection", async () => {
    const profile = storedProfile({
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free", provider: "openrouter" },
        mcpCatalogueIds: ["linear"],
        knowledgeBases: [],
      },
      credentials: [],
      requires: { features: ["tools"], toolRefs: [] },
    });
    const { store, artifacts, connection } = await setup(profile);
    try {
      const stored = (await store.getAgentProfile("faq-agent"))!;
      const fake = new FakeClient();
      const preflight = await preflightProfileDeploy({
        stored,
        connection,
        artifacts,
        client: fake as unknown as AgentServerClient,
        store,
      });
      expect(preflight.ok).toBe(false);
      expect(preflight.checks.find((c) => c.name === "mcpCatalogue:linear")?.detail).toContain("not connected on this server");

      fake.mcpConnectionRows = [{ id: "conn-linear", catalogue_id: "linear", name: "Linear", status: "connected" }];
      fake.toolRows.push({ id: "mcp-tool-linear", name: "mcp_linear", kind: "mcp", config: { mcp: { connectionId: "conn-linear" } } });
      const connected = await preflightProfileDeploy({
        stored,
        connection,
        artifacts,
        client: fake as unknown as AgentServerClient,
        store,
      });
      expect(connected.checks.find((c) => c.name === "mcpCatalogue:linear")?.ok).toBe(true);
    } finally {
      store.close();
    }
  });
});
