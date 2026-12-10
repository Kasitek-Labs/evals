import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createMcpConnectionConfig,
  publicMcpConnectionConfig,
  probeMcpConnection,
  resolveMcpConnectionCredentials,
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
        await expect(createMcpConnectionConfig(store, {
          name: "OAuth one",
          serverUrl: "https://mcp.example.com/mcp",
          authType: "oauth",
        })).rejects.toThrow(/OAuth connections are managed on the agent server/);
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
