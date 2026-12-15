import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { StoredAgentProfile } from "@kasitek/evals-contracts";
import type { AgentServerClient } from "../src/agent-server.js";
import { inventoryToolProfiles } from "../src/profile-inventory.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import { createToolConfig } from "../src/tool-configs.js";

process.env.EVALS_SECRETS_KEY ??= "test-vault-key";

function profile(id: string, toolConfigIds: string[]): StoredAgentProfile {
  return {
    id,
    revision: 2,
    contentHash: `hash-${id}`,
    title: id,
    agent: {
      name: id,
      instructions: "Test profile.",
      model: { model: "openrouter/free", provider: "openrouter" },
      toolConfigIds,
    },
    source: "import",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

class FakeClient {
  createTool = vi.fn(async () => {
    throw new Error("inventory must not create tools");
  });

  constructor(
    private readonly rows: Array<Record<string, unknown>>,
    private readonly tenantId = "tenant-dest",
    private readonly failTools = false,
  ) {}

  async identity() {
    return { tenantId: this.tenantId, principalId: "eval", role: "admin" as const, grants: [] };
  }

  async tools() {
    if (this.failTools) throw new Error("destination unavailable");
    return this.rows;
  }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "evals-inventory-"));
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  const schema = { type: "object", properties: { q: { type: "string" } } };
  const matched = await createToolConfig(store, { name: "matched_tool", kind: "http", inputSchema: schema });
  const missing = await createToolConfig(store, { name: "missing_tool", kind: "echo", inputSchema: schema });
  const schemaTool = await createToolConfig(store, { name: "schema_tool", kind: "http", inputSchema: schema });
  const credTool = await createToolConfig(store, {
    name: "cred_tool",
    kind: "http",
    url: "https://api.example.com/search?token=marker-secret-999",
    inputSchema: schema,
    credentials: { apiKey: "marker-secret-999" },
  });
  const ambiguous = await createToolConfig(store, { name: "ambiguous_tool", kind: "echo", inputSchema: schema });
  await store.saveAgentProfile(profile("inv-agent", [matched.id, missing.id, schemaTool.id, credTool.id, ambiguous.id]));
  return { store, ids: { matched: matched.id, missing: missing.id, schemaTool: schemaTool.id, credTool: credTool.id, ambiguous: ambiguous.id }, schema };
}

function destinationRows(schema: unknown) {
  return [
    { id: "dest-1", name: "matched_tool", kind: "http", schema },
    { id: "dest-2", name: "schema_tool", kind: "http", schema: { type: "object", required: ["q"], properties: { q: { type: "string" } } } },
    { id: "dest-3", name: "cred_tool", kind: "http", schema, config: {} },
    { id: "dest-4a", name: "ambiguous_tool", kind: "echo", schema },
    { id: "dest-4b", name: "ambiguous_tool", kind: "echo", schema },
  ];
}

describe("AGT-16 legacy tool profile inventory", () => {
  it("classifies matched, missing, incompatible and ambiguous entries without decrypting or creating", async () => {
    const { store, schema } = await setup();
    try {
      const before = await store.getAgentProfile("inv-agent");
      const client = new FakeClient(destinationRows(schema)) as unknown as AgentServerClient;
      const report = await inventoryToolProfiles({ store, client, connectionId: "conn-1" });

      expect(report.destinationAvailable).toBe(true);
      expect(report.destinationTenantId).toBe("tenant-dest");
      expect(report.summary).toEqual({ total: 5, matched: 1, missing: 1, incompatible: 2, ambiguous: 1 });
      const byName = new Map(report.entries.map((entry) => [entry.toolName, entry]));
      expect(byName.get("matched_tool")).toMatchObject({ state: "matched", destinationToolId: "dest-1" });
      expect(byName.get("missing_tool")?.state).toBe("missing");
      expect(byName.get("schema_tool")).toMatchObject({ state: "incompatible", reason: "destination schema differs" });
      expect(byName.get("cred_tool")).toMatchObject({ state: "incompatible", reason: "credential binding differs" });
      expect(byName.get("ambiguous_tool")?.state).toBe("ambiguous");

      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain("marker-secret-999");
      expect(serialized).not.toContain("api.example.com/search?token");
      expect((client as unknown as FakeClient).createTool).not.toHaveBeenCalled();

      const after = await store.getAgentProfile("inv-agent");
      expect(after?.contentHash).toBe(before?.contentHash);
      expect(after?.revision).toBe(before?.revision);
    } finally {
      store.close();
    }
  });

  it("produces a deterministic resumable report digest", async () => {
    const { store, schema } = await setup();
    try {
      const client = new FakeClient(destinationRows(schema)) as unknown as AgentServerClient;
      const first = await inventoryToolProfiles({ store, client, connectionId: "conn-1" });
      const second = await inventoryToolProfiles({ store, client, connectionId: "conn-1" });
      expect(second.reportDigest).toBe(first.reportDigest);
      expect(second.entries).toEqual(first.entries);
    } finally {
      store.close();
    }
  });

  it("marks every entry incompatible when the destination tenant mismatches", async () => {
    const { store, schema } = await setup();
    try {
      const client = new FakeClient(destinationRows(schema), "tenant-other") as unknown as AgentServerClient;
      const report = await inventoryToolProfiles({
        store,
        client,
        connectionId: "conn-1",
        expectedTenantId: "tenant-dest",
      });
      expect(report.summary.matched).toBe(0);
      expect(report.entries.every((entry) => entry.reason === "destination tenant mismatch")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("leaves profiles untouched and reports unavailability when the destination cannot be listed", async () => {
    const { store } = await setup();
    try {
      const before = await store.getAgentProfile("inv-agent");
      const client = new FakeClient([], "tenant-dest", true) as unknown as AgentServerClient;
      const report = await inventoryToolProfiles({ store, client, connectionId: "conn-1" });
      expect(report.destinationAvailable).toBe(false);
      expect(report.entries.every((entry) => entry.state === "incompatible" && entry.reason === "destination unavailable")).toBe(true);
      expect((client as unknown as FakeClient).createTool).not.toHaveBeenCalled();
      const after = await store.getAgentProfile("inv-agent");
      expect(after?.contentHash).toBe(before?.contentHash);
      expect(after?.revision).toBe(before?.revision);
    } finally {
      store.close();
    }
  });
});
