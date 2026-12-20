import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteEvalStore } from "@kasitek/evals-core";
import { main } from "../src/cli.js";

const DIGEST = `sha256:${"c".repeat(64)}`;
const SECRET = "sk_test_cli_persistent_admin_123456";
const logs: string[] = [];
const errors: string[] = [];
vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });

const dirs: string[] = [];
const servers: Server[] = [];
const previous = {
  workspace: process.env.EVALS_WORKSPACE_ID,
  actor: process.env.EVALS_ACTOR,
  results: process.env.EVALS_RESULTS_DIR,
  config: process.env.EVALS_PERSISTENT_SERVERS_FILE,
  secret: process.env.NEXUS_EVAL_TEST_ADMIN_KEY,
};

afterEach(async () => {
  logs.length = 0;
  errors.length = 0;
  for (const [key, value] of Object.entries({
    EVALS_WORKSPACE_ID: previous.workspace,
    EVALS_ACTOR: previous.actor,
    EVALS_RESULTS_DIR: previous.results,
    EVALS_PERSISTENT_SERVERS_FILE: previous.config,
    NEXUS_EVAL_TEST_ADMIN_KEY: previous.secret,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise((resolve) => server.close(() => resolve()));
  }
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

function lastJson<T = unknown>(): T {
  const line = [...logs].reverse().find((entry) => entry.trim().startsWith("{"));
  if (!line) throw new Error(`no JSON output; logs=${logs.join("\n")} errors=${errors.join("\n")}`);
  return JSON.parse(line) as T;
}

async function startTestScopeServer(options: { dirtyInitially?: boolean; failReset?: () => boolean } = {}) {
  let dirty = options.dirtyInitially ?? false;
  let failReset = false;
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      requests.push(`${request.method} ${path}`);
      const send = (status: number, payload: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (path === "/ready") {
        return send(200, { status: "ready", serverVersion: "1.0.0-test", buildDigest: DIGEST });
      }
      if (request.headers.authorization !== `Bearer ${SECRET}`) {
        return send(401, { error: { code: "UNAUTHORIZED", message: "missing key" } });
      }
      if (path === "/v1/auth/me") {
        return send(200, { tenantId: "tenant-eval", principalId: "p", role: "admin", grants: ["*"], serverVersion: "1.0.0-test" });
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
      const scopeId = decodeURIComponent(match[1]!);
      const action = match[2];
      if (action === "state") {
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
      if (action === "reset") {
        failReset = options.failReset ? options.failReset() : false;
        if (failReset) return send(500, { error: { code: "RESET_FAILED", message: "simulated reset failure" } });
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
      }
      return send(404, { error: { code: "NOT_FOUND", message: "not found" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("address missing");
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, setDirty: (value: boolean) => { dirty = value; } };
}

async function seedQuarantine(db: string, workspaceId: string, serverId: string) {
  const now = "2026-01-01T00:00:00.000Z";
  const store = new SqliteEvalStore({ path: db });
  await store.init();
  await store.saveEnvironmentLease({
    schemaVersion: "1.0",
    id: "persistent-lease-1",
    workspaceId,
    environmentId: "env-persistent",
    environmentRevision: 1,
    lifecycle: "persistent",
    executionId: "exec-persistent",
    jobId: "job-persistent",
    arm: "baseline",
    attempt: 1,
    leaseEpoch: 1,
    owner: `persistent:${serverId}`,
    scopeId: "scope-persistent",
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
    id: "persistent-quarantine-1",
    workspaceId,
    provider: `persistent:${serverId}`,
    resourceId: serverId,
    scopeId: "scope-persistent",
    leaseId: "persistent-lease-1",
    reason: "verified reset failed",
    status: "active",
    cleanupVerified: false,
    createdAt: now,
    updatedAt: now,
  });
  await store.close();
}

describe("evals CLI persistent server driver", () => {
  it("registers a host-local test-only Nexus driver and clears a persistent quarantine after a verified reset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-cli-persistent-"));
    dirs.push(dir);
    const db = join(dir, "evals.db");
    process.env.EVALS_WORKSPACE_ID = "ws-test";
    process.env.EVALS_ACTOR = "cli-tester";
    process.env.EVALS_RESULTS_DIR = join(dir, "results");
    process.env.NEXUS_EVAL_TEST_ADMIN_KEY = SECRET;
    const fake = await startTestScopeServer({ dirtyInitially: true });
    const configPath = join(dir, "persistent-servers.json");
    process.env.EVALS_PERSISTENT_SERVERS_FILE = configPath;
    await writeFile(configPath, JSON.stringify({
      schemaVersion: "1.0",
      servers: [{
        schemaVersion: "1.0",
        serverId: "cli-persistent-a",
        baseUrl: fake.baseUrl,
        credentialRef: "env:NEXUS_EVAL_TEST_ADMIN_KEY",
        runtimeRef: "ghcr.io/kasitek/nexus-eval:test",
        runtimeDigest: DIGEST,
        expectedBuildDigest: DIGEST,
        expectedServerVersion: "1.0.0-test",
        tenantId: "tenant-eval",
        testOnly: true,
        resetMode: "verified-reset",
      }],
    }));
    await seedQuarantine(db, "ws-test", "cli-persistent-a");

    expect(await main(["environment", "quarantine", "retry-reset", "persistent-quarantine-1", "--db", db, "--json"])).toBe(0);
    const result = lastJson<{ ok: boolean; data: { released: boolean; quarantine: { status: string; cleanupVerified: boolean } } }>();
    expect(result.ok).toBe(true);
    expect(result.data.released).toBe(true);
    expect(result.data.quarantine).toMatchObject({ status: "released", cleanupVerified: true });
    const leaseStore = new SqliteEvalStore({ path: db });
    await leaseStore.init();
    const storedLease = await leaseStore.getEnvironmentLease("persistent-lease-1");
    await leaseStore.close();
    expect(storedLease).toMatchObject({ id: "persistent-lease-1", cleanupStatus: "cleaned", resetStatus: "reset" });
    expect(fake.requests).toContain("GET /ready");
    expect(fake.requests).toContain("GET /v1/eval/v1/capabilities");
    expect(fake.requests.some((entry) => entry.endsWith("/state"))).toBe(true);
    expect(fake.requests.some((entry) => entry.endsWith("/reset"))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("fails closed when host-local persistent configuration is missing, unsafe or reset cannot be verified", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-cli-persistent-invalid-"));
    dirs.push(dir);
    const db = join(dir, "evals.db");
    process.env.EVALS_WORKSPACE_ID = "ws-test";
    process.env.EVALS_ACTOR = "cli-tester";
    process.env.EVALS_RESULTS_DIR = join(dir, "results");
    process.env.NEXUS_EVAL_TEST_ADMIN_KEY = SECRET;
    const fake = await startTestScopeServer();
    process.env.EVALS_PERSISTENT_SERVERS_FILE = join(dir, "missing.json");
    await seedQuarantine(db, "ws-test", "cli-persistent-a");
    await expect(main(["environment", "quarantine", "retry-reset", "persistent-quarantine-1", "--db", db, "--json"]))
      .rejects.toThrow("host-injected persistent-server driver");

    const configPath = join(dir, "persistent-servers.json");
    process.env.EVALS_PERSISTENT_SERVERS_FILE = configPath;
    await writeFile(configPath, JSON.stringify({
      schemaVersion: "1.0",
      servers: [{
        serverId: "cli-persistent-a",
        baseUrl: fake.baseUrl,
        credentialRef: "env:NEXUS_EVAL_TEST_ADMIN_KEY",
        runtimeRef: "ghcr.io/kasitek/nexus-eval:test",
        expectedBuildDigest: DIGEST,
        testOnly: false,
        resetMode: "verified-reset",
      }],
    }));
    await expect(main(["environment", "quarantine", "retry-reset", "persistent-quarantine-1", "--db", db, "--json"]))
      .rejects.toThrow(/testOnly/);

    // Reset returns a failure: quarantine stays active and exit code is 1.
    const failingServer = await startTestScopeServer({ failReset: () => true });
    await writeFile(configPath, JSON.stringify({
      schemaVersion: "1.0",
      servers: [{
        serverId: "cli-persistent-a",
        baseUrl: failingServer.baseUrl,
        credentialRef: "env:NEXUS_EVAL_TEST_ADMIN_KEY",
        runtimeRef: "ghcr.io/kasitek/nexus-eval:test",
        runtimeDigest: DIGEST,
        expectedBuildDigest: DIGEST,
        testOnly: true,
        resetMode: "verified-reset",
      }],
    }));
    expect(await main(["environment", "quarantine", "retry-reset", "persistent-quarantine-1", "--db", db, "--json"])).toBe(1);
    const failed = lastJson<{ ok: boolean; data: { released: boolean } }>();
    expect(failed.data.released).toBe(false);
  });
});
