import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createMcpConnectionConfig,
  publicMcpConnectionConfig,
  buildMcpAuthorizationUrl,
  discoverMcpOAuth,
  exchangeMcpOAuthCode,
  probeMcpConnection,
  registerMcpOAuthClient,
  resolveMcpConnectionCredentials,
  saveMcpOAuthTokens,
  updateMcpConnectionConfig,
} from "../src/mcp-connections.js";
import {
  publicWebSearchCredential,
  resolveWebSearchCredential,
  saveWebSearchCredential,
  testWebSearchProvider,
} from "../src/secrets.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";

async function storeFor() {
  const dir = await mkdtemp(join(tmpdir(), "evals-web-mcp-vault-"));
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

function withSecretsKey<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.EVALS_SECRETS_KEY;
  process.env.EVALS_SECRETS_KEY = "web-mcp-vault-test-secret";
  return run().finally(() => {
    if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
    else process.env.EVALS_SECRETS_KEY = previous;
  });
}

describe("web search credential vault", () => {
  it("stores one masked key per provider, keeps it on blank updates, and deletes", async () => {
    await withSecretsKey(async () => {
      const store = await storeFor();
      try {
        const saved = await saveWebSearchCredential(store, "tavily", { apiKey: "tvly-live-9876" });
        const pub = publicWebSearchCredential(saved, "tavily");
        expect(pub.hasApiKey).toBe(true);
        expect(pub.maskedKey).toBe("••••9876");
        expect(JSON.stringify(pub)).not.toContain("tvly-live-9876");
        expect(JSON.stringify(saved)).not.toContain("tvly-live-9876");

        expect((await resolveWebSearchCredential(store, "tavily"))?.apiKey).toBe("tvly-live-9876");
        expect(await resolveWebSearchCredential(store, "exa")).toBeUndefined();

        const kept = await saveWebSearchCredential(store, "tavily", { baseUrl: "https://proxy.example.com" });
        expect((await resolveWebSearchCredential(store, "tavily"))?.apiKey).toBe("tvly-live-9876");
        expect(kept.baseUrl).toBe("https://proxy.example.com");

        await expect(saveWebSearchCredential(store, "brave", {})).rejects.toThrow(/API key is required/);
        await expect(saveWebSearchCredential(store, "duckduckgo", { apiKey: "x" })).rejects.toThrow(/unsupported web search provider/);

        expect(await store.deleteWebSearchCredential("tavily")).toBe(true);
        expect(await store.getWebSearchCredential("tavily")).toBeUndefined();
        expect(await store.deleteWebSearchCredential("tavily")).toBe(false);
      } finally {
        store.close();
      }
    });
  });
});

describe("MCP connection vault", () => {
  it("creates, masks, updates, and deletes MCP connection configs", async () => {
    await withSecretsKey(async () => {
      const store = await storeFor();
      try {
        const created = await createMcpConnectionConfig(store, {
          name: "Linear (API key)",
          serverUrl: "https://mcp.linear.app/mcp",
          transport: "streamable_http",
          authType: "bearer",
          includeTools: ["search_issues", "get_issue"],
          risk: "medium",
          token: "lin-token-4321",
        });
        const pub = publicMcpConnectionConfig(created);
        expect(pub.hasToken).toBe(true);
        expect(pub.maskedToken).toBe("••••4321");
        expect(JSON.stringify(pub)).not.toContain("lin-token-4321");
        expect(JSON.stringify(created)).not.toContain("lin-token-4321");

        await expect(createMcpConnectionConfig(store, {
          name: "Linear (API key)",
          serverUrl: "https://mcp.linear.app/mcp",
        })).rejects.toThrow(/already exists/);
        const oauthPending = await createMcpConnectionConfig(store, {
          name: "OAuth one",
          serverUrl: "https://mcp.example.com/mcp",
          authType: "oauth",
        });
        await expect(resolveMcpConnectionCredentials(store, oauthPending.id)).rejects.toThrow(/OAuth sign-in not completed/);
        await store.deleteMcpConnectionConfig(oauthPending.id);
        await expect(createMcpConnectionConfig(store, {
          name: "Bad URL",
          serverUrl: "not-a-url",
        })).rejects.toThrow(/valid http/);

        expect((await resolveMcpConnectionCredentials(store, created.id))?.token).toBe("lin-token-4321");

        const updated = await updateMcpConnectionConfig(store, created.id, { includeTools: ["search_issues"] });
        expect(updated.includeTools).toEqual(["search_issues"]);
        expect((await resolveMcpConnectionCredentials(store, created.id))?.token).toBe("lin-token-4321");

        const cleared = await updateMcpConnectionConfig(store, created.id, { clearToken: true, authType: "none" });
        expect(cleared.encryptedToken).toBe("");
        expect(publicMcpConnectionConfig(cleared).hasToken).toBe(false);

        // Switching auth method drops the stale credential of the old type.
        const rekeyed = await updateMcpConnectionConfig(store, created.id, { authType: "bearer", token: "lin-token-9999" });
        expect(rekeyed.encryptedToken).not.toBe("");
        const switched = await updateMcpConnectionConfig(store, created.id, { authType: "none" });
        expect(switched.encryptedToken).toBe("");
        expect((await resolveMcpConnectionCredentials(store, created.id))?.token).toBe("");

        const sse = await createMcpConnectionConfig(store, { name: "SSE one", serverUrl: "https://example.com/mcp/sse" });
        expect(sse.transport).toBe("sse");
        await store.deleteMcpConnectionConfig(sse.id);

        expect(await store.deleteMcpConnectionConfig(created.id)).toBe(true);
        expect(await store.getMcpConnectionConfig(created.id)).toBeUndefined();
      } finally {
        store.close();
      }
    });
  });
});

describe("testWebSearchProvider (direct provider test)", () => {
  it("tests Tavily, Brave, and Exa keys directly against stub provider APIs", async () => {
    const seen: Array<{ provider: string; auth?: string; token?: string }> = [];
    const stub = createServer((request, response) => {
      const url = request.url ?? "";
      response.writeHead(200, { "content-type": "application/json" });
      if (url.startsWith("/brave")) {
        seen.push({ provider: "brave", token: String(request.headers["x-subscription-token"] ?? "") });
        response.end(JSON.stringify({ web: { results: [{ title: "Kasitek" }] } }));
      } else if (url.startsWith("/exa")) {
        seen.push({ provider: "exa", auth: String(request.headers.authorization ?? "") });
        response.end(JSON.stringify({ results: [{ title: "Kasitek" }] }));
      } else {
        seen.push({ provider: "tavily", auth: String(request.headers.authorization ?? "") });
        response.end(JSON.stringify({ results: [{ title: "Kasitek" }] }));
      }
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    try {
      const address = stub.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const tavily = await testWebSearchProvider("tavily", "tvly-test-1", `http://127.0.0.1:${port}/tavily`);
      expect(tavily).toMatchObject({ ok: true, provider: "tavily", resultCount: 1 });
      const brave = await testWebSearchProvider("brave", "brave-test-1", `http://127.0.0.1:${port}/brave`);
      expect(brave).toMatchObject({ ok: true, provider: "brave", resultCount: 1 });
      const exa = await testWebSearchProvider("exa", "exa-test-1", `http://127.0.0.1:${port}/exa`);
      expect(exa).toMatchObject({ ok: true, provider: "exa", resultCount: 1 });
      expect(seen).toEqual([
        { provider: "tavily", auth: "Bearer tvly-test-1" },
        { provider: "brave", token: "brave-test-1" },
        { provider: "exa", auth: "Bearer exa-test-1" },
      ]);
      await expect(testWebSearchProvider("exa", "", `http://127.0.0.1:${port}/exa`)).rejects.toThrow(/API key is required/);
      await expect(testWebSearchProvider("bogus", "x")).rejects.toThrow(/unsupported web search provider/);
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
    }
  });

  it("surfaces provider rejections without leaking the key", async () => {
    const stub = createServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Unauthorized" }));
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    try {
      const address = stub.address();
      const port = typeof address === "object" && address ? address.port : 0;
      await expect(testWebSearchProvider("tavily", "bad-key-9999", `http://127.0.0.1:${port}`))
        .rejects.toThrow(/Tavily rejected the test request \(HTTP 401\)/);
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
    }
  });
});

describe("probeMcpConnection (direct, no agent server)", () => {
  it("initializes and lists tools against a stub MCP server", async () => {
    const seenSessions: Array<string | undefined> = [];
    const seenAuth: Array<string | undefined> = [];
    const stub = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: number; method?: string };
        seenAuth.push(request.headers.authorization);
        seenSessions.push(request.headers["mcp-session-id"] as string | undefined);
        if (body.method === "initialize") {
          response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-1" });
          response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "stub", version: "1" } } }));
        } else if (body.method === "notifications/initialized") {
          response.writeHead(202);
          response.end();
        } else if (body.method === "tools/list") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "search" }, { name: "fetch" }] } }));
        } else {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "unknown method" }));
        }
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    try {
      const address = stub.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const result = await probeMcpConnection({ serverUrl: `http://127.0.0.1:${port}/mcp`, token: "probe-key-1" });
      expect(result).toEqual({ ok: true, toolCount: 2, tools: ["search", "fetch"] });
      expect(seenAuth[0]).toBe("Bearer probe-key-1");
      expect(seenSessions.at(-1)).toBe("session-1");
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
    }
  });

  it("surfaces HTTP rejections (e.g. missing API key) without container DNS involvement", async () => {
    const stub = createServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "UNAUTHORIZED", message: "An agent key is required" }));
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    try {
      const address = stub.address();
      const port = typeof address === "object" && address ? address.port : 0;
      await expect(probeMcpConnection({ serverUrl: `http://127.0.0.1:${port}/mcp`, token: "" }))
        .rejects.toThrow(/returned HTTP 401/);
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
    }
  });
});

describe("custom MCP OAuth (discovery, registration, exchange, refresh)", () => {
  it("discovers metadata, registers, exchanges, stores, and refreshes tokens", async () => {
    await withSecretsKey(async () => {
      const store = await storeFor();
      let origin = "";
      const stub = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const send = (status: number, value: unknown, headers: Record<string, string> = {}) => {
          response.writeHead(status, { "content-type": "application/json", ...headers });
          response.end(JSON.stringify(value));
        };
        if (url.pathname === "/mcp" && request.method === "POST") {
          const chunks: Buffer[] = [];
          request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          request.on("end", () => {
            if (request.headers.authorization === "Bearer access-2") {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: number; method?: string };
              if (body.method === "initialize") return send(200, { jsonrpc: "2.0", id: body.id, result: {} }, { "mcp-session-id": "s1" });
              if (body.method === "notifications/initialized") { response.writeHead(202); return response.end(); }
              if (body.method === "tools/list") return send(200, { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "list_courses" }] } });
            }
            return send(401, { error: "UNAUTHORIZED", message: "An agent key is required" }, {
              "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="courses:read courses:write"`,
            });
          });
          return;
        }
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return send(200, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["courses:read", "courses:write"] });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          return send(200, {
            issuer: origin,
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
            scopes_supported: ["courses:read", "courses:write"],
          });
        }
        if (url.pathname === "/oauth/register" && request.method === "POST") {
          const chunks: Buffer[] = [];
          request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          request.on("end", () => send(201, { client_id: "client-1" }));
          return;
        }
        if (url.pathname === "/oauth/token" && request.method === "POST") {
          const chunks: Buffer[] = [];
          request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          request.on("end", () => {
            const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
            if (form.get("grant_type") === "authorization_code") {
              expect(form.get("code")).toBe("code-1");
              expect(form.get("code_verifier")).toBe("verifier-1");
              return send(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, token_type: "Bearer" });
            }
            if (form.get("grant_type") === "refresh_token") {
              expect(form.get("refresh_token")).toBe("refresh-1");
              expect(form.get("resource")).toBe(`${origin}/mcp`);
              return send(200, { access_token: "access-2", expires_in: 3600, token_type: "Bearer" });
            }
            return send(400, { error: "unsupported_grant_type" });
          });
          return;
        }
        return send(404, { error: "not found" });
      });
      await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
      try {
        const address = stub.address();
        const port = typeof address === "object" && address ? address.port : 0;
        origin = `http://127.0.0.1:${port}`;
        const discovery = await discoverMcpOAuth(`${origin}/mcp`);
        expect(discovery.resource).toBe(`${origin}/mcp`);
        expect(discovery.scopes).toEqual(["courses:read", "courses:write"]);
        expect(discovery.registrationEndpoint).toBe(`${origin}/oauth/register`);

        const clientId = await registerMcpOAuthClient(discovery, "http://127.0.0.1:4320/api/settings/mcp-connections/oauth/callback", "TheArchitect");
        expect(clientId).toBe("client-1");

        const authUrl = buildMcpAuthorizationUrl(discovery, {
          clientId,
          redirectUri: "http://127.0.0.1:4320/api/settings/mcp-connections/oauth/callback",
          state: "state-1",
          codeChallenge: "challenge-1",
        });
        const parsed = new URL(authUrl);
        expect(parsed.searchParams.get("code_challenge")).toBe("challenge-1");
        expect(parsed.searchParams.get("resource")).toBe(`${origin}/mcp`);

        const record = await createMcpConnectionConfig(store, { name: "TheArchitect", serverUrl: `${origin}/mcp`, authType: "oauth" });
        const tokens = await exchangeMcpOAuthCode({
          tokenEndpoint: discovery.tokenEndpoint,
          code: "code-1",
          codeVerifier: "verifier-1",
          clientId,
          redirectUri: "http://127.0.0.1:4320/api/settings/mcp-connections/oauth/callback",
          resource: discovery.resource,
        });
        expect(tokens.access_token).toBe("access-1");
        await saveMcpOAuthTokens(store, record.id, { ...tokens, expires_at: Date.now() - 1000 });
        expect(JSON.stringify(await store.getMcpConnectionConfig(record.id))).not.toContain("access-1");

        const resolved = await resolveMcpConnectionCredentials(store, record.id);
        expect(resolved?.token).toBe("access-2");

        const probe = await probeMcpConnection({ serverUrl: `${origin}/mcp`, token: resolved!.token });
        expect(probe).toEqual({ ok: true, toolCount: 1, tools: ["list_courses"] });
      } finally {
        store.close();
        await new Promise((resolve) => stub.close(() => resolve()));
      }
    });
  });
});
