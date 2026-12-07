import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectAgentServer } from "../src/connections.js";
import { applyAgentProfile } from "../src/profiles.js";

let server;
let dir;

afterEach(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  server = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("agent profile apply", () => {
  it("creates a knowledge base, uploads fixtures, creates an agent, and deploys it", async () => {
    let agentBody: Record<string, unknown> | undefined;
    let deployed = false;
    server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const send = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (url.pathname === "/health") return send(200, { status: "ok" });
      if (url.pathname === "/v1/auth/me") return send(200, { tenantId: "tenant", principalId: "principal", role: "admin", grants: [] });
      if (url.pathname === "/v1/agents" && request.method === "GET") return send(200, { agents: [] });
      if (url.pathname === "/v1/agents" && request.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        agentBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        return send(200, { id: "agent-1", versionId: "version-1", version: 1 });
      }
      if (url.pathname === "/v1/agents/agent-1/deploy" && request.method === "POST") {
        deployed = true;
        return send(200, { id: "deployment-1", agentId: "agent-1", versionId: "version-1" });
      }
      if (url.pathname === "/v1/knowledge-bases" && request.method === "GET") return send(200, { knowledgeBases: [] });
      if (url.pathname === "/v1/knowledge-bases" && request.method === "POST") return send(201, { knowledgeBase: { id: "kb-1", name: "FAQ" } });
      if (url.pathname === "/v1/knowledge-bases/kb-1/upload-sessions" && request.method === "POST") return send(201, { uploadSession: { id: "upload-1" } });
      if (url.pathname === "/v1/knowledge-bases/kb-1/upload-sessions/upload-1" && request.method === "PUT") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (url.pathname === "/v1/knowledge-bases/kb-1/upload-sessions/upload-1/complete" && request.method === "POST") {
        return send(201, { job: { id: "job-1", status: "done" }, document: { id: "doc-1", status: "ready" } });
      }
      if (url.pathname === "/v1/knowledge-bases/kb-1/documents") return send(200, { documents: [{ id: "doc-1", status: "ready" }] });
      if (url.pathname === "/v1/knowledge-bases/kb-1/jobs") return send(200, { jobs: [{ id: "job-1", status: "done" }] });
      send(404, { error: { message: "not found" } });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    dir = await mkdtemp(join(tmpdir(), "evals-profile-"));
    const connectionsPath = join(dir, "connections.json");
    const profileDir = join(dir, "profiles");
    await mkdir(join(profileDir, "fixtures"), { recursive: true });
    await writeFile(join(profileDir, "fixtures", "faq.md"), "# FAQ\n\nRefunds take 30 days.\n", "utf8");
    const profilePath = join(profileDir, "faq.json");
    await writeFile(profilePath, JSON.stringify({
      schemaVersion: "1.0",
      id: "faq-agent",
      title: "FAQ Agent",
      agent: {
        name: "Eval FAQ",
        instructions: "Answer from policy.",
        model: { model: "test/model" },
        knowledgeBases: [{ name: "FAQ", documents: ["fixtures/*.md"] }],
      },
    }), "utf8");
    const connection = await connectAgentServer({
      baseUrl: `http://127.0.0.1:${address.port}`,
      apiKey: "test-key",
      path: connectionsPath,
    });
    const result = await applyAgentProfile({
      connectionId: connection.connection.id,
      profilePath,
      connectionsPath,
    });
    expect(result.agentId).toBe("agent-1");
    expect(result.deploymentId).toBe("deployment-1");
    expect(result.knowledgeBaseIds).toEqual(["kb-1"]);
    expect(result.createdAgent).toBe(true);
    expect(deployed).toBe(true);
    expect(agentBody).toMatchObject({
      name: "Eval FAQ",
      config: {
        instructions: "Answer from policy.",
        model: { model: "test/model" },
        knowledgeBaseIds: ["kb-1"],
        metadata: { evalProfileId: "faq-agent" },
      },
    });
  });
});
