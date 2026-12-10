import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProviderConfig,
  decryptSecret,
  encryptSecret,
  fetchVaultProviderModels,
  publicProviderConfig,
  resolveProviderCredentials,
  secretsConfigured,
  updateProviderConfig,
} from "../src/secrets.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

async function storeFor() {
  const dir = await mkdtemp(join(tmpdir(), "evals-vault-"));
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

describe("provider credential vault", () => {
  it("encrypts and decrypts secrets with the env key", () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    process.env.EVALS_SECRETS_KEY = "vault-test-secret";
    try {
      expect(secretsConfigured()).toBe(true);
      const encrypted = encryptSecret("sk-live-1234");
      expect(encrypted).not.toContain("sk-live-1234");
      expect(decryptSecret(encrypted)).toBe("sk-live-1234");
      process.env.EVALS_SECRETS_KEY = "wrong-secret";
      expect(() => decryptSecret(encrypted)).toThrow();
    } finally {
      if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
      else process.env.EVALS_SECRETS_KEY = previous;
    }
  });

  it("refuses to save when EVALS_SECRETS_KEY is unset", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    delete process.env.EVALS_SECRETS_KEY;
    const store = await storeFor();
    try {
      expect(secretsConfigured()).toBe(false);
      await expect(createProviderConfig(store, {
        name: "OpenRouter main",
        preset: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-x",
      })).rejects.toThrow(/EVALS_SECRETS_KEY/);
    } finally {
      store.close();
      if (previous !== undefined) process.env.EVALS_SECRETS_KEY = previous;
    }
  });

  it("creates, masks, updates, and deletes provider configs", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    process.env.EVALS_SECRETS_KEY = "vault-test-secret";
    const store = await storeFor();
    try {
      const created = await createProviderConfig(store, {
        name: "OpenRouter main",
        preset: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "openrouter/free",
        apiKey: "sk-live-9876",
      });
      const pub = publicProviderConfig(created);
      expect(pub.hasApiKey).toBe(true);
      expect(pub.maskedKey).toBe("••••9876");
      expect(JSON.stringify(pub)).not.toContain("sk-live-9876");
      expect(JSON.stringify(created)).not.toContain("sk-live-9876");

      await expect(createProviderConfig(store, {
        name: "OpenRouter main",
        preset: "openrouter",
      })).rejects.toThrow(/already exists/);

      const resolved = await resolveProviderCredentials(store, created.id);
      expect(resolved?.apiKey).toBe("sk-live-9876");

      const updated = await updateProviderConfig(store, created.id, { model: "openrouter/auto" });
      expect(updated.model).toBe("openrouter/auto");
      expect((await resolveProviderCredentials(store, created.id))?.apiKey).toBe("sk-live-9876");

      const rotated = await updateProviderConfig(store, created.id, { apiKey: "sk-new-4321" });
      expect(publicProviderConfig(rotated).maskedKey).toBe("••••4321");

      expect(await store.deleteProviderConfig(created.id)).toBe(true);
      expect(await store.getProviderConfig(created.id)).toBeUndefined();
      expect(await store.deleteProviderConfig(created.id)).toBe(false);
    } finally {
      store.close();
      if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
      else process.env.EVALS_SECRETS_KEY = previous;
    }
  });

  it("lists live models for a vault provider config", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    process.env.EVALS_SECRETS_KEY = "vault-test-secret";
    const seenAuth: Array<string | undefined> = [];
    const stub = createServer((request, response) => {
      seenAuth.push(request.headers.authorization);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        data: [
          { id: "model-a" },
          { id: "text-embedding-3-small" },
          { id: "model-b", name: "Model B" },
        ],
      }));
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    servers.push(stub);
    const store = await storeFor();
    try {
      const address = stub.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const created = await createProviderConfig(store, {
        name: "Local OpenAI-compatible",
        preset: "openai",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "sk-models-1",
      });
      const result = await fetchVaultProviderModels(store, created.id);
      expect(result.provider).toBe("openai");
      expect(result.models.map((m) => m.id)).toEqual(["model-a", "model-b"]);
      expect(seenAuth[0]).toBe("Bearer sk-models-1");
    } finally {
      store.close();
      if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
      else process.env.EVALS_SECRETS_KEY = previous;
    }
  });
});
