import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectAgentServer, listConnectedAgents, loadConnections, publicConnection, removeConnection, resolveAgentTarget } from "../src/connections.js";
import { validateAgentProfile, profileHash } from "../src/profiles.js";

let server;
let dir;

afterEach(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  server = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function mockAgentServer() {
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (url.pathname === "/v1/auth/me") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ tenantId: "tenant-test", principalId: "principal-test", role: "admin", grants: ["agents:read"], serverVersion: "test" }));
      return;
    }
    if (url.pathname === "/v1/agents") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ agents: [{ id: "agent-1", name: "Test Agent", latest_version: 3, latest_version_id: "version-3", deployment_id: "deployment-1", model: "test/model" }] }));
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return `http://127.0.0.1:${address.port}`;
}

describe("agent-server connections", () => {
  it("connects, stores the key privately, and resolves an agent target", async () => {
    const baseUrl = await mockAgentServer();
    dir = await mkdtemp(join(tmpdir(), "evals-connections-"));
    const path = join(dir, "connections.json");
    const result = await connectAgentServer({ baseUrl, apiKey: "secret-key", label: "Test server", path });
    expect(result.connection.tenantId).toBe("tenant-test");
    expect(result.connection.authType).toBe("apiKey");
    expect(result.agents).toHaveLength(1);
    expect(publicConnection(result.connection)).not.toHaveProperty("apiKey");
    expect(publicConnection(result.connection).hasApiKey).toBe(true);
    const stored = JSON.parse(await readFile(path, "utf8"));
    expect(stored.connections[0].apiKey).toBe("secret-key");
    const resolved = await resolveAgentTarget(result.connection.id, "agent-1", path);
    expect(resolved.target).toMatchObject({ adapter: "kasitek-server", agentId: "agent-1", deploymentId: "deployment-1" });
    expect(await listConnectedAgents(result.connection)).toHaveLength(1);
    expect(await removeConnection(result.connection.id, path)).toBe(true);
    expect(await loadConnections(path)).toHaveLength(0);
  });

  it("validates an agent profile and hashes it deterministically", () => {
    const profile = validateAgentProfile({
      schemaVersion: "1.0",
      id: "faq-agent",
      title: "FAQ Agent",
      agent: {
        name: "Eval FAQ",
        instructions: "Answer from policy.",
        model: { model: "openrouter/free" },
        knowledgeBases: [{ name: "FAQ", documents: ["fixtures/faq/*.md"] }],
      },
    });
    expect(profile.agent.name).toBe("Eval FAQ");
    expect(profile.agent.knowledgeBases?.[0]?.name).toBe("FAQ");
    expect(profileHash(profile)).toBe(profileHash(profile));
    expect(() => validateAgentProfile({ schemaVersion: "1.0", id: "bad", title: "Bad", agent: { name: "x" } })).toThrow(/instructions/);
  });
});
