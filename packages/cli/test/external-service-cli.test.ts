import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteEvalStore } from "@kasitek/evals-core";
import { main } from "../src/cli.js";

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
  services: process.env.EVALS_EXTERNAL_SERVICES,
  servicesFile: process.env.EVALS_EXTERNAL_SERVICES_FILE,
  runSecret: process.env.TICKETS_RUN_TOKEN,
  cleanupSecret: process.env.TICKETS_CLEANUP_TOKEN,
};

afterEach(async () => {
  logs.length = 0;
  errors.length = 0;
  for (const [key, value] of Object.entries({
    EVALS_WORKSPACE_ID: previous.workspace,
    EVALS_ACTOR: previous.actor,
    EVALS_RESULTS_DIR: previous.results,
    EVALS_EXTERNAL_SERVICES: previous.services,
    EVALS_EXTERNAL_SERVICES_FILE: previous.servicesFile,
    TICKETS_RUN_TOKEN: previous.runSecret,
    TICKETS_CLEANUP_TOKEN: previous.cleanupSecret,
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

describe("external service quarantine retry-reset CLI", () => {
  it("reconciles run-owned external records with the cleanup identity and releases the account quarantine", async () => {
    const deleted: string[] = [];
    let present = true;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const send = (status: number, payload: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "DELETE" && url.pathname === "/tickets/ticket-42") {
        if (request.headers.authorization !== "Bearer cleanup-secret-value") return send(401, { error: "bad cleanup credential" });
        deleted.push("ticket-42");
        present = false;
        return send(200, { removed: true });
      }
      if (request.method === "GET" && url.pathname === "/tickets/find") {
        if (request.headers.authorization !== "Bearer run-secret-value") return send(401, { error: "bad run credential" });
        return present ? send(200, { found: true, id: "ticket-42" }) : send(404, { found: false });
      }
      return send(404, { error: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const dir = await mkdtemp(join(tmpdir(), "evals-external-cli-"));
    dirs.push(dir);
    const dbPath = join(dir, "evals.db");
    const workspaceId = "ws-external-cli";
    const store = new SqliteEvalStore({ path: dbPath });
    await store.init();
    await store.saveExternalOperationReceipt({
      id: "receipt-1",
      workspaceId,
      scopeId: "scope-support-1",
      service: "tickets",
      idempotencyKey: "create-ticket-1",
      operation: "create-ticket",
      objectId: "ticket-42",
      status: "verified",
      effect: "write",
      cleanupStatus: "failed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await store.saveEnvironmentQuarantine({
      id: "external-quarantine-1",
      workspaceId,
      provider: "tickets",
      resourceId: "tickets-test-account",
      scopeId: "scope-support-1",
      reason: "cleanup failed for external objects: ticket-42",
      status: "active",
      cleanupVerified: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await store.close?.();

    process.env.EVALS_WORKSPACE_ID = workspaceId;
    process.env.EVALS_ACTOR = "operator";
    process.env.EVALS_EXTERNAL_SERVICES_FILE = join(dir, "missing-external-services.json");
    process.env.EVALS_EXTERNAL_SERVICES = JSON.stringify({
      schemaVersion: "1.0",
      services: [{
        service: "tickets",
        baseUrl,
        allowedDestinations: ["127.0.0.1"],
        environmentIds: ["env-support"],
        accountId: "tickets-test-account",
        operations: {
          "create-ticket": {
            create: { path: "/tickets", body: "payload" },
            find: { path: "/tickets/find", query: { scopeId: "{scopeId}", idempotencyKey: "{idempotencyKey}", objectId: "{objectId}" } },
            cleanup: { path: "/tickets/{objectId}", method: "DELETE" },
          },
        },
        runAuth: { header: "authorization", prefix: "Bearer ", secretRef: "env:TICKETS_RUN_TOKEN" },
        cleanupAuth: { header: "authorization", prefix: "Bearer ", secretRef: "env:TICKETS_CLEANUP_TOKEN" },
      }],
    });
    process.env.TICKETS_RUN_TOKEN = "run-secret-value";
    process.env.TICKETS_CLEANUP_TOKEN = "cleanup-secret-value";

    const code = await main(["environment", "quarantine", "retry-reset", "external-quarantine-1", "--db", dbPath, "--json"]);
    expect(code).toBe(0);
    expect(deleted).toEqual(["ticket-42"]);
    const output = lastJson<{ ok: boolean; data: { released: boolean; cleanup: { cleaned: string[]; failed: string[] } } }>();
    expect(output.ok).toBe(true);
    expect(output.data.released).toBe(true);
    expect(output.data.cleanup.cleaned).toEqual(["ticket-42"]);
    expect(output.data.cleanup.failed).toEqual([]);
    expect(logs.join("\n")).not.toMatch(/run-secret-value|cleanup-secret-value/);

    const verifyStore = new SqliteEvalStore({ path: dbPath });
    await verifyStore.init();
    const quarantine = await verifyStore.getEnvironmentQuarantine("external-quarantine-1");
    const [receipt] = await verifyStore.listExternalOperationReceipts({ workspaceId, scopeId: "scope-support-1" });
    await verifyStore.close?.();
    expect(quarantine).toMatchObject({ status: "released", cleanupVerified: true });
    expect(receipt).toMatchObject({ status: "cleaned", cleanupStatus: "cleaned" });
  });
});
