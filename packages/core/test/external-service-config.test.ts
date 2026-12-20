import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createExternalServiceAdapterFromConfig,
  ExternalServiceConfigError,
  loadExternalServiceConfigs,
  matchExternalServiceForRun,
  seedConfiguredExternalOperations,
  type ConfiguredExternalService,
} from "../src/external-service-config.js";
import { ExternalOperationTracker, deriveEnvironmentScope } from "../src/environment-scope.js";
import { createEvalStore, type EvalStore } from "../src/store/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function writeConfigFile(content: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "evals-external-config-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "external-services.json");
  await writeFile(path, JSON.stringify(content, null, 2), "utf8");
  return path;
}

function baseConfig(baseUrl: string) {
  return {
    schemaVersion: "1.0",
    services: [
      {
        service: "tickets",
        baseUrl,
        allowedDestinations: ["127.0.0.1"],
        environmentIds: ["env-support"],
        profileIds: ["support-profile"],
        accountId: "tickets-test-account",
        operations: {
          "create-ticket": {
            create: { path: "/tickets", body: "payload" },
            find: {
              path: "/tickets/find",
              query: { scopeId: "{scopeId}", idempotencyKey: "{idempotencyKey}" },
            },
            cleanup: { path: "/tickets/{objectId}", method: "DELETE" },
          },
        },
        response: { detailPath: "detail" },
        runAuth: { header: "authorization", prefix: "Bearer ", secretRef: "env:TICKETS_RUN_TOKEN" },
        cleanupAuth: { header: "authorization", prefix: "Bearer ", secretRef: "connection:tickets-cleanup" },
        seed: [
          {
            operation: "create-ticket",
            idempotencyKey: "seed-ticket",
            payload: { subject: "seeded ticket" },
            effect: "write",
          },
        ],
        limits: { maxCalls: 10, maxCostUsd: 1, costPerCallUsd: 0.1 },
        timeoutMs: 5_000,
      },
    ],
  };
}

function scopedScope() {
  return deriveEnvironmentScope({
    workspaceId: "ws-config",
    environmentId: "env-support",
    environmentRevision: 1,
    executionId: "exec-config",
    arm: "candidate",
    profileId: "support-profile",
    suiteId: "support-suite",
    caseId: "create-ticket",
    repetition: 1,
  });
}

describe("host-local external service configuration", () => {
  it("loads explicit host-local config and matches only declared environment/profile pairs", async () => {
    const path = await writeConfigFile(baseConfig("http://127.0.0.1:9999"));
    const configs = await loadExternalServiceConfigs(path);
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      service: "tickets",
      accountId: "tickets-test-account",
      environmentIds: ["env-support"],
      profileIds: ["support-profile"],
      limits: { maxCalls: 10, maxCostUsd: 1, costPerCallUsd: 0.1 },
    });
    expect(matchExternalServiceForRun(configs, { environmentId: "env-support", profileId: "support-profile" })?.service).toBe("tickets");
    expect(matchExternalServiceForRun(configs, { environmentId: "other-env", profileId: "support-profile" })).toBeUndefined();
    expect(matchExternalServiceForRun(configs, { environmentId: "env-support", profileId: "other-profile" })).toBeUndefined();
  });

  it("fails closed on malformed config, unknown fields, raw secrets, credential headers and ambiguous matches", async () => {
    const rawSecret = await writeConfigFile({
      schemaVersion: "1.0",
      services: [{ ...baseConfig("http://127.0.0.1:9").services[0], credentialRef: "sk-live-secret" }],
    });
    await expect(loadExternalServiceConfigs(rawSecret)).rejects.toMatchObject({ code: "EXTERNAL_SERVICE_CONFIG_INVALID" });

    const unknown = await writeConfigFile({
      schemaVersion: "1.0",
      services: [{ ...baseConfig("http://127.0.0.1:9").services[0], environmentIds: ["env-support"], shell: "rm -rf /" }],
    });
    await expect(loadExternalServiceConfigs(unknown)).rejects.toMatchObject({ code: "EXTERNAL_SERVICE_CONFIG_INVALID" });

    const rawAuth = await writeConfigFile({
      schemaVersion: "1.0",
      services: [{
        ...baseConfig("http://127.0.0.1:9").services[0],
        runAuth: { header: "authorization", secretRef: "Bearer sk-live-secret" },
      }],
    });
    await expect(loadExternalServiceConfigs(rawAuth)).rejects.toMatchObject({ code: "EXTERNAL_SERVICE_CONFIG_INVALID" });

    const credentialHeader = await writeConfigFile({
      schemaVersion: "1.0",
      services: [{
        ...baseConfig("http://127.0.0.1:9").services[0],
        operations: {
          "create-ticket": {
            create: { path: "/tickets", headers: { authorization: "Bearer abc" } },
            find: { path: "/tickets/find" },
            cleanup: { path: "/tickets/{objectId}" },
          },
        },
      }],
    });
    await expect(loadExternalServiceConfigs(credentialHeader)).rejects.toMatchObject({ code: "EXTERNAL_SERVICE_CONFIG_INVALID" });

    const missingSecret = await writeConfigFile({
      schemaVersion: "1.0",
      services: [{
        ...baseConfig("http://127.0.0.1:9").services[0],
        runAuth: undefined,
      }],
    });
    await expect(loadExternalServiceConfigs(missingSecret)).rejects.toMatchObject({ code: "EXTERNAL_SERVICE_CONFIG_INVALID" });

    const valid = await writeConfigFile(baseConfig("http://127.0.0.1:9"));
    const configs = await loadExternalServiceConfigs(valid);
    expect(() => matchExternalServiceForRun([configs[0]!, { ...configs[0]!, service: "billing" }], {
      environmentId: "env-support",
      profileId: "support-profile",
    })).toThrowError(ExternalServiceConfigError);
  });

  it("executes configured real HTTP operations with host-resolved identities, seeding, redaction and cleanup", async () => {
    const objects = new Map<string, { scopeId: string; idempotencyKey: string; subject: string }>();
    const identities: Array<{ method: string; auth?: string }> = [];
    let next = 1;
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const auth = typeof request.headers.authorization === "string" ? request.headers.authorization : undefined;
      identities.push({ method: request.method ?? "GET", ...(auth ? { auth } : {}) });
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.method === "POST" && url.pathname === "/tickets") {
        if (auth !== "Bearer run-secret-value") return json(401, { error: "bad run credential" });
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { subject?: string };
        const id = `ticket-${next++}`;
        const scopeId = String(request.headers["x-evals-scope-id"] ?? "");
        const idempotencyKey = String(request.headers["idempotency-key"] ?? "");
        objects.set(id, { scopeId, idempotencyKey, subject: String(body.subject ?? "") });
        return json(201, { id, detail: { subject: String(body.subject ?? "") } });
      }
      if (request.method === "GET" && url.pathname === "/tickets/find") {
        if (auth !== "Bearer run-secret-value") return json(401, { error: "bad run credential" });
        const found = [...objects.entries()].find(([, entry]) =>
          entry.scopeId === url.searchParams.get("scopeId") && entry.idempotencyKey === url.searchParams.get("idempotencyKey"));
        if (!found) return json(404, { found: false });
        return json(200, { found: true, id: found[0], detail: { subject: found[1].subject } });
      }
      if (request.method === "DELETE" && url.pathname.startsWith("/tickets/")) {
        if (auth !== "Bearer cleanup-secret-value") return json(401, { error: "bad cleanup credential" });
        const id = decodeURIComponent(url.pathname.slice("/tickets/".length));
        return json(objects.delete(id) ? 200 : 404, { removed: objects.has(id) === false });
      }
      json(404, { error: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const path = await writeConfigFile(baseConfig(baseUrl));
    const config = (await loadExternalServiceConfigs(path))[0]!;
    const adapter = await createExternalServiceAdapterFromConfig(config, (ref) => {
      if (ref === "env:TICKETS_RUN_TOKEN") return "run-secret-value";
      if (ref === "connection:tickets-cleanup") return "cleanup-secret-value";
      return undefined;
    });
    const dir = await mkdtemp(join(tmpdir(), "evals-external-config-store-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store: EvalStore = await createEvalStore({ path: join(dir, "evals.db"), forceLocal: true, databaseUrl: null });
    cleanups.push(() => store.close());
    const scope = scopedScope();
    const tracker = new ExternalOperationTracker({
      store,
      workspaceId: "ws-config",
      adapter,
      ...(config.limits ? { limits: config.limits } : {}),
    });
    await seedConfiguredExternalOperations({ config, tracker, scopeId: scope.scopeId });
    await tracker.perform({
      scopeId: scope.scopeId,
      idempotencyKey: "run-ticket",
      operation: "create-ticket",
      payload: { subject: "created during run" },
      effect: "write",
    });
    expect(objects.size).toBe(2);
    const cleanup = await tracker.cleanupScope({ scopeId: scope.scopeId, accountId: config.accountId });
    expect(cleanup.failed).toEqual([]);
    expect(cleanup.cleaned).toHaveLength(2);
    expect(objects.size).toBe(0);
    expect(identities.some((entry) => entry.method === "DELETE" && entry.auth === "Bearer cleanup-secret-value")).toBe(true);
    const receipts = await store.listExternalOperationReceipts({ workspaceId: "ws-config", scopeId: scope.scopeId });
    expect(receipts.every((receipt) => receipt.status === "cleaned")).toBe(true);
    expect(JSON.stringify(receipts)).not.toMatch(/run-secret-value|cleanup-secret-value/);

    const unresolved = await createExternalServiceAdapterFromConfig(config, () => undefined);
    await expect(unresolved.create({
      scopeId: scope.scopeId,
      idempotencyKey: "missing-secret",
      operation: "create-ticket",
      payload: {},
      identity: "run",
    })).rejects.toMatchObject({ code: "EXTERNAL_SERVICE_CREDENTIAL_MISSING" });
  });
});
