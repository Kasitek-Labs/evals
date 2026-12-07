import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startOAuthConnection } from "../src/oauth.js";
import { loadConnections } from "../src/connections.js";

let server;
let dir;

afterEach(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  server = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("browser OAuth connection", () => {
  it("runs PKCE, exchanges the code, and stores an oauth connection", async () => {
    let tokenBody: Record<string, unknown> | undefined;
    server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/ui/oauth/authorize") {
        const redirect = new URL(url.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "test-code");
        redirect.searchParams.set("state", url.searchParams.get("state")!);
        response.writeHead(302, { location: redirect.toString() });
        response.end();
        return;
      }
      if (url.pathname === "/oauth/token") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        tokenBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ access_token: "oauth-token", token_type: "Bearer", expires_in: 3600, scope: "agents:read agents:write" }));
        return;
      }
      if (url.pathname === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (url.pathname === "/v1/auth/me") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ tenantId: "tenant-1", principalId: "principal-1", role: "user", grants: ["agents:read"], serverVersion: "test" }));
        return;
      }
      if (url.pathname === "/v1/agents") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ agents: [{ id: "agent-1", name: "Test Agent", latest_version: 1, deployment_id: "deployment-1", model: "test/model" }] }));
        return;
      }
      response.writeHead(404);
      response.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    dir = await mkdtemp(join(tmpdir(), "evals-oauth-"));
    const connectionsPath = join(dir, "connections.json");
    const flow = await startOAuthConnection({
      baseUrl: `http://127.0.0.1:${address.port}`,
      connectionsPath,
      openBrowser: false,
      timeoutMs: 5000,
    });
    const authorization = await fetch(flow.authUrl, { redirect: "manual" });
    expect(authorization.status).toBe(302);
    const callback = authorization.headers.get("location");
    expect(callback).toBeTruthy();
    const callbackResponse = await fetch(callback!);
    const callbackBody = await callbackResponse.text();
    expect(callbackResponse.status, callbackBody).toBe(200);
    const result = await flow.complete;
    expect(result.connection.authType).toBe("oauth");
    expect(result.connection.tenantId).toBe("tenant-1");
    expect(result.agents[0]?.name).toBe("Test Agent");
    expect(tokenBody).toMatchObject({ grant_type: "authorization_code", client_id: "kasitek-evals", code: "test-code" });
    const stored = await loadConnections(connectionsPath);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.apiKey).toBe("oauth-token");
    expect(stored[0]?.authType).toBe("oauth");
  });
});
