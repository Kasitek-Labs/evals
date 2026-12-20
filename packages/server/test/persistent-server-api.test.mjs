import { createServer as createHttpServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as core from "@kasitek/evals-core";
import { createEvalsServer } from "../server.mjs";

const DIGEST = `sha256:${"e".repeat(64)}`;
const SECRET = "sk_test_api_persistent_admin_123456";
const dirs = [];
const servers = [];
const previous = {
  config: process.env.EVALS_PERSISTENT_SERVERS_FILE,
  secret: process.env.NEXUS_EVAL_TEST_ADMIN_KEY,
};

afterEach(async () => {
  for (const [key, value] of Object.entries({
    EVALS_PERSISTENT_SERVERS_FILE: previous.config,
    NEXUS_EVAL_TEST_ADMIN_KEY: previous.secret,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (servers.length) {
    const server = servers.pop();
    await new Promise((resolve) => server.close(() => resolve()));
  }
  while (dirs.length) await rm(dirs.pop(), { recursive: true, force: true });
});

async function startTestScopeServer() {
  let dirty = true;
  const requests = [];
  const server = createHttpServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      requests.push(`${request.method} ${path}`);
      const send = (status, payload) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (path === "/ready") return send(200, { status: "ready", serverVersion: "1.0.0-test", buildDigest: DIGEST });
      if (request.headers.authorization !== `Bearer ${SECRET}`) {
        return send(401, { error: { code: "UNAUTHORIZED", message: "missing key" } });
      }
      if (path === "/v1/auth/me") {
        return send(200, { tenantId: "tenant-api", principalId: "p", role: "admin", grants: ["*"], serverVersion: "1.0.0-test" });
      }
      if (path === "/v1/eval/v1/capabilities") {
        return send(200, {
          version: 1,
          operations: ["state", "seed", "reset"],
          verifiedReset: true,
          serverVersion: "1.0.0-test",
          buildDigest: DIGEST,
        });
      }
      const match = path.match(/^\/v1\/eval\/v1\/scopes\/([^/]+)\/(state|reset)$/);
      if (!match) return send(404, { error: { code: "NOT_FOUND", message: "not found" } });
      const scopeId = decodeURIComponent(match[1]);
      if (match[2] === "state") {
        return send(200, {
          capabilityVersion: 1,
          scopeId,
          empty: !dirty,
          counts: { agents: dirty ? 1 : 0 },
          nonzero: dirty ? [{ table: "agents", count: 1 }] : [],
          activeRuns: 0,
          seededScopes: [],
          generation: 1,
          seed: null,
          serverVersion: "1.0.0-test",
          buildDigest: DIGEST,
        });
      }
      dirty = false;
      return send(200, {
        ok: true,
        scopeId,
        empty: true,
        deleted: {},
        generation: 2,
        serverVersion: "1.0.0-test",
        buildDigest: DIGEST,
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

async function seedPersistentQuarantine(root, workspaceId, serverId) {
  const now = "2026-01-01T00:00:00.000Z";
  const store = await core.createEvalStore({ path: join(root, ".runtime", "evals.db"), forceLocal: true, databaseUrl: null });
  await store.init();
  await store.saveEnvironmentLease({
    schemaVersion: "1.0",
    id: "api-persistent-lease-1",
    workspaceId,
    environmentId: "env-persistent",
    environmentRevision: 1,
    lifecycle: "persistent",
    executionId: "api-persistent-exec",
    jobId: "api-persistent-job",
    arm: "baseline",
    attempt: 1,
    leaseEpoch: 1,
    owner: `persistent:${serverId}`,
    scopeId: "api-scope-persistent",
    provider: `persistent:${serverId}`,
    phase: "failed",
    acquiredAt: now,
    heartbeatAt: now,
    expiresAt: "2027-01-01T00:00:00.000Z",
    resources: [],
    cleanupStatus: "failed",
    resetStatus: "failed",
    error: "verified reset failed",
    createdAt: now,
    updatedAt: now,
  });
  await store.saveEnvironmentQuarantine({
    id: "api-persistent-quarantine-1",
    workspaceId,
    provider: `persistent:${serverId}`,
    resourceId: serverId,
    scopeId: "api-scope-persistent",
    leaseId: "api-persistent-lease-1",
    reason: "verified reset failed",
    status: "active",
    cleanupVerified: false,
    createdAt: now,
    updatedAt: now,
  });
  await store.close();
}

describe("environment-host persistent quarantine retry API", () => {
  it("registers the host-local test-only Nexus driver and releases a quarantine after a verified reset", async () => {
    const root = await mkdtemp(join(tmpdir(), "evals-api-persistent-"));
    dirs.push(root);
    await mkdir(join(root, ".runtime"), { recursive: true });
    const fake = await startTestScopeServer();
    const configPath = join(root, ".runtime", "persistent-servers.json");
    await writeFile(configPath, JSON.stringify({
      schemaVersion: "1.0",
      servers: [{
        schemaVersion: "1.0",
        serverId: "api-persistent-a",
        baseUrl: fake.baseUrl,
        credentialRef: "env:NEXUS_EVAL_TEST_ADMIN_KEY",
        runtimeRef: "ghcr.io/kasitek/nexus-eval:test",
        runtimeDigest: DIGEST,
        expectedBuildDigest: DIGEST,
        expectedServerVersion: "1.0.0-test",
        tenantId: "tenant-api",
        testOnly: true,
        resetMode: "verified-reset",
      }],
    }));
    process.env.EVALS_PERSISTENT_SERVERS_FILE = configPath;
    process.env.NEXUS_EVAL_TEST_ADMIN_KEY = SECRET;
    await seedPersistentQuarantine(root, "ws-api", "api-persistent-a");

    const server = createEvalsServer({ root });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${baseUrl}/api/environment-host/quarantines/api-persistent-quarantine-1/retry-reset?workspace=ws-api`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "api-tester" }),
    });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.released).toBe(true);
    expect(body.quarantine).toMatchObject({ status: "released", cleanupVerified: true });
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(fake.requests).toContain("GET /ready");
    expect(fake.requests).toContain("GET /v1/eval/v1/capabilities");
    expect(fake.requests.some((entry) => entry.endsWith("/reset"))).toBe(true);
    expect(fake.requests.some((entry) => entry.endsWith("/state"))).toBe(true);

    const store = await core.createEvalStore({ path: join(root, ".runtime", "evals.db"), forceLocal: true, databaseUrl: null });
    await store.init();
    const lease = await store.getEnvironmentLease("api-persistent-lease-1");
    const quarantine = await store.getEnvironmentQuarantine("api-persistent-quarantine-1");
    await store.close();
    expect(lease).toMatchObject({ cleanupStatus: "cleaned", resetStatus: "reset" });
    expect(quarantine).toMatchObject({ status: "released", cleanupVerified: true });
  });

  it("fails closed with 409 when the host-local persistent server config is absent", async () => {
    const root = await mkdtemp(join(tmpdir(), "evals-api-persistent-missing-"));
    dirs.push(root);
    await mkdir(join(root, ".runtime"), { recursive: true });
    process.env.EVALS_PERSISTENT_SERVERS_FILE = join(root, ".runtime", "missing.json");
    await seedPersistentQuarantine(root, "ws-api", "api-persistent-missing");
    const server = createEvalsServer({ root });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${baseUrl}/api/environment-host/quarantines/api-persistent-quarantine-1/retry-reset?workspace=ws-api`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "api-tester" }),
    });
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.code).toBe("PERSISTENT_DRIVER_REQUIRED");
  });
});
