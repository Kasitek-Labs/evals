import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createToolConfig,
  materializeToolForServer,
  publicToolConfig,
  resolveToolConfigCredentials,
  substituteToolCredentials,
  updateToolConfig,
} from "../src/tool-configs.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";

async function storeFor() {
  const dir = await mkdtemp(join(tmpdir(), "evals-tool-vault-"));
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

function withSecretsKey<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.EVALS_SECRETS_KEY;
  process.env.EVALS_SECRETS_KEY = "tool-vault-test-secret";
  return run().finally(() => {
    if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
    else process.env.EVALS_SECRETS_KEY = previous;
  });
}

describe("tool credential vault", () => {
  it("creates, masks, updates, and deletes tool configs", async () => {
    await withSecretsKey(async () => {
      const store = await storeFor();
      try {
        const created = await createToolConfig(store, {
          name: "web_search_api",
          kind: "http",
          description: "Search the web",
          url: "https://search.example.com/query",
          inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          config: { method: "POST", headers: { Authorization: "Bearer {{credentials.apiKey}}" } },
          requiredGrants: ["tools:search"],
          credentials: { apiKey: "sk-tool-9876", region: "eu" },
        });
        const pub = publicToolConfig(created);
        expect(pub.name).toBe("web_search_api");
        expect(pub.kind).toBe("http");
        expect(pub.credentialNames).toEqual(["apiKey", "region"]);
        expect(pub.maskedCredentials.apiKey).toBe("••••9876");
        expect(pub.hasCredentials).toBe(true);
        expect(JSON.stringify(pub)).not.toContain("sk-tool-9876");
        expect(JSON.stringify(created)).not.toContain("sk-tool-9876");

        await expect(createToolConfig(store, { name: "web_search_api" })).rejects.toThrow(/already exists/);
        await expect(createToolConfig(store, { name: "bad name!" })).rejects.toThrow(/tool name/);
        await expect(createToolConfig(store, { name: "ok_name", kind: "bogus" })).rejects.toThrow(/tool kind/);

        const resolved = await resolveToolConfigCredentials(store, created.id);
        expect(resolved?.credentials).toEqual({ apiKey: "sk-tool-9876", region: "eu" });

        const body = materializeToolForServer(resolved!);
        expect(body.name).toBe("web_search_api");
        expect(body.kind).toBe("http");
        const config = body.config as { headers: Record<string, string>; url?: string; description?: string };
        expect(config.headers.Authorization).toBe("Bearer sk-tool-9876");
        expect(config.url).toBe("https://search.example.com/query");
        expect(config.description).toBe("Search the web");

        // Merge update keeps untouched credentials; removed ones disappear.
        const updated = await updateToolConfig(store, created.id, {
          description: "Search the web (v2)",
          credentials: { apiKey: "" },
          removedCredentials: ["region"],
        });
        expect(updated.description).toBe("Search the web (v2)");
        expect((await resolveToolConfigCredentials(store, created.id))?.credentials).toEqual({ apiKey: "sk-tool-9876" });

        const rotated = await updateToolConfig(store, created.id, { credentials: { apiKey: "sk-new-4321" } });
        expect(publicToolConfig(rotated).maskedCredentials.apiKey).toBe("••••4321");

        expect(await store.deleteToolConfig(created.id)).toBe(true);
        expect(await store.getToolConfig(created.id)).toBeUndefined();
        expect(await store.deleteToolConfig(created.id)).toBe(false);
      } finally {
        store.close();
      }
    });
  });

  it("fails materialization when a referenced credential is missing", async () => {
    await withSecretsKey(async () => {
      const store = await storeFor();
      try {
        expect(() =>
          substituteToolCredentials({ auth: "{{credentials.missing}}" }, {}, "my_tool"),
        ).toThrow(/my_tool requires credential missing/);

        const created = await createToolConfig(store, {
          name: "needs_key",
          config: { headers: { Authorization: "Bearer {{credentials.apiKey}}" } },
        });
        const resolved = await resolveToolConfigCredentials(store, created.id);
        expect(() => materializeToolForServer(resolved!)).toThrow(/requires credential apiKey/);
      } finally {
        store.close();
      }
    });
  });

  it("refuses to save credentials when EVALS_SECRETS_KEY is unset", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    delete process.env.EVALS_SECRETS_KEY;
    const store = await storeFor();
    try {
      await expect(createToolConfig(store, {
        name: "secret_tool",
        credentials: { apiKey: "sk-x" },
      })).rejects.toThrow(/EVALS_SECRETS_KEY/);
    } finally {
      store.close();
      if (previous !== undefined) process.env.EVALS_SECRETS_KEY = previous;
    }
  });
});
