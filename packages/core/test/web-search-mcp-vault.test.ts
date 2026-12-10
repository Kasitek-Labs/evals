import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createMcpConnectionConfig,
  publicMcpConnectionConfig,
  resolveMcpConnectionCredentials,
  updateMcpConnectionConfig,
} from "../src/mcp-connections.js";
import {
  publicWebSearchCredential,
  resolveWebSearchCredential,
  saveWebSearchCredential,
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

        expect(await store.deleteMcpConnectionConfig(created.id)).toBe(true);
        expect(await store.getMcpConnectionConfig(created.id)).toBeUndefined();
      } finally {
        store.close();
      }
    });
  });
});
