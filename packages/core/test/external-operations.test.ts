import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEvalStore, type EvalStore } from "../src/store/index.js";
import { ExternalOperationTracker, deriveEnvironmentScope } from "../src/environment-scope.js";
import { ExternalServiceError, HttpExternalServiceAdapter } from "../src/external-operations.js";

interface TicketRecord {
  id: string;
  scopeId: string;
  idempotencyKey: string;
  subject: string;
}

class TicketService {
  readonly objects = new Map<string, TicketRecord>();
  readonly requests: Array<{ method: string; url: string; identity?: string }> = [];
  readonly createCountByKey = new Map<string, number>();
  failCleanup = false;
  private next = 1;

  constructor() {
    this.objects.set("ticket-unrelated", {
      id: "ticket-unrelated",
      scopeId: "other-scope",
      idempotencyKey: "unrelated-key",
      subject: "leave me alone",
    });
  }

  async close() {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const auth = request.headers.authorization;
    this.requests.push({
      method: request.method ?? "GET",
      url: `${url.pathname}${url.search}`,
      ...(typeof auth === "string" ? { identity: auth } : {}),
    });
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "POST" && url.pathname === "/tickets") {
      if (auth !== "Bearer run-token") return json(401, { error: "bad run credential" });
      const body = JSON.parse(await this.readBody(request)) as { subject?: string };
      const idempotencyKey = String(request.headers["idempotency-key"] ?? "");
      const scopeId = String(request.headers["x-evals-scope-id"] ?? "");
      this.createCountByKey.set(idempotencyKey, (this.createCountByKey.get(idempotencyKey) ?? 0) + 1);
      const id = `ticket-${this.next++}`;
      const record: TicketRecord = {
        id,
        scopeId,
        idempotencyKey,
        subject: String(body.subject ?? ""),
      };
      this.objects.set(id, record);
      return json(201, { id, detail: { subject: record.subject } });
    }
    if (request.method === "GET" && url.pathname === "/tickets/find") {
      if (auth !== "Bearer run-token") return json(401, { error: "bad run credential" });
      const scopeId = url.searchParams.get("scopeId");
      const key = url.searchParams.get("idempotencyKey");
      const found = [...this.objects.values()].find((entry) => entry.scopeId === scopeId && entry.idempotencyKey === key);
      if (!found) return json(404, { found: false });
      return json(200, { found: true, id: found.id, detail: { subject: found.subject } });
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/tickets/")) {
      if (auth !== "Bearer cleanup-token") return json(401, { error: "bad cleanup credential" });
      if (this.failCleanup) return json(500, { error: "service unavailable during cleanup" });
      const id = decodeURIComponent(url.pathname.slice("/tickets/".length));
      const removed = this.objects.delete(id);
      if (!removed) return json(404, { removed: false });
      return json(200, { removed: true });
    }
    json(404, { error: "not found" });
  }
}

let server: ReturnType<typeof createServer>;
let service: TicketService;
let store: EvalStore | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  await service?.close();
  await store?.close();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  store = undefined;
  tempDir = undefined;
});

async function setup() {
  service = new TicketService();
  server = createServer((request, response) => {
    void service.handle(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  tempDir = await mkdtemp(join(tmpdir(), "evals-external-http-"));
  store = await createEvalStore({ path: join(tempDir, "evals.db"), forceLocal: true, databaseUrl: null });
  const adapter = new HttpExternalServiceAdapter({
    service: "tickets",
    baseUrl,
    allowedDestinations: ["127.0.0.1"],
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
    headersFor: (identity) => ({
      authorization: identity === "cleanup" ? "Bearer cleanup-token" : "Bearer run-token",
    }),
    response: { detailPath: "detail" },
  });
  return { adapter, baseUrl };
}

const scope = deriveEnvironmentScope({
  workspaceId: "ws-http",
  environmentId: "env-http",
  environmentRevision: 1,
  executionId: "exec-http",
  arm: "single",
  profileId: "support-profile",
  suiteId: "support-suite",
  caseId: "create-ticket",
  repetition: 1,
});

describe("real HTTP external operation adapter", () => {
  it("fails closed on unapproved destinations and missing endpoint mappings", async () => {
    expect(() => new HttpExternalServiceAdapter({
      service: "tickets",
      baseUrl: "https://api.production.example.test",
      allowedDestinations: ["sandbox.example.test"],
      operations: {},
    })).toThrowError(ExternalServiceError);

    const { baseUrl } = await setup();
    expect(() => new HttpExternalServiceAdapter({
      service: "tickets",
      baseUrl,
      allowedDestinations: [],
      operations: {},
    })).toThrowError(/approved destination/);
  });

  it("performs real HTTP creates, observes effects, deduplicates and cleans only owned objects", async () => {
    const { adapter } = await setup();
    const tracker = new ExternalOperationTracker({ store: store!, workspaceId: "ws-http", adapter });
    const first = await tracker.perform({
      scopeId: scope.scopeId,
      idempotencyKey: "key-one",
      operation: "create-ticket",
      payload: { subject: "printer is on fire" },
      effect: "write",
    });
    expect(first.duplicate).toBe(false);
    expect(first.receipt.status).toBe("verified");
    expect(first.receipt.objectId).toMatch(/^ticket-/);
    expect(first.receipt.detail).toMatchObject({ subject: "printer is on fire" });
    expect(service.createCountByKey.get("key-one")).toBe(1);
    expect(service.requests.some((entry) => entry.method === "POST" && entry.url === "/tickets")).toBe(true);

    const duplicate = await tracker.perform({
      scopeId: scope.scopeId,
      idempotencyKey: "key-one",
      operation: "create-ticket",
      payload: { subject: "printer is on fire" },
      effect: "write",
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.receipt.objectId).toBe(first.receipt.objectId);
    expect(service.createCountByKey.get("key-one")).toBe(1);

    const persisted = JSON.stringify(await store!.listExternalOperationReceipts({ workspaceId: "ws-http", scopeId: scope.scopeId }));
    expect(persisted).not.toMatch(/run-token|cleanup-token|Authorization/i);

    const cleanup = await tracker.cleanupScope({ scopeId: scope.scopeId, accountId: "tickets-test-account" });
    expect(cleanup.failed).toEqual([]);
    expect(cleanup.cleaned).toEqual([first.receipt.objectId]);
    expect(service.objects.has(first.receipt.objectId!)).toBe(false);
    expect(service.objects.has("ticket-unrelated")).toBe(true);
    const cleanupRequests = service.requests.filter((entry) => entry.method === "DELETE");
    expect(cleanupRequests).toHaveLength(1);
    expect(cleanupRequests[0]?.identity).toBe("Bearer cleanup-token");
    const receipts = await store!.listExternalOperationReceipts({ workspaceId: "ws-http", scopeId: scope.scopeId });
    expect(receipts[0]?.status).toBe("cleaned");
    expect(JSON.stringify(receipts)).not.toMatch(/run-token|cleanup-token/i);
  });

  it("reconciles a pending receipt after a write succeeded but acknowledgement was lost", async () => {
    const { adapter } = await setup();
    // Simulate the service write succeeding while the local process crashed
    // before saving the committed receipt.
    const created = await adapter.create({
      scopeId: scope.scopeId,
      idempotencyKey: "key-interrupted",
      operation: "create-ticket",
      payload: { subject: "written before crash" },
      identity: "run",
    });
    await store!.saveExternalOperationReceipt({
      id: "receipt-interrupted",
      workspaceId: "ws-http",
      scopeId: scope.scopeId,
      service: "tickets",
      idempotencyKey: "key-interrupted",
      operation: "create-ticket",
      status: "pending",
      effect: "write",
      createdAt: "2026-02-01T00:00:00.000Z",
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    const requestsBefore = service.requests.length;
    const tracker = new ExternalOperationTracker({ store: store!, workspaceId: "ws-http", adapter });
    const reconciled = await tracker.perform({
      scopeId: scope.scopeId,
      idempotencyKey: "key-interrupted",
      operation: "create-ticket",
      payload: { subject: "written before crash" },
      effect: "write",
    });
    expect(reconciled.receipt.status).toBe("verified");
    expect(reconciled.receipt.objectId).toBe(created.objectId);
    expect(service.createCountByKey.get("key-interrupted")).toBe(1);
    const newRequests = service.requests.slice(requestsBefore);
    expect(newRequests.some((entry) => entry.method === "POST")).toBe(false);
    expect(newRequests.some((entry) => entry.method === "GET" && entry.url.startsWith("/tickets/find"))).toBe(true);
  });

  it("quarantines a dirty account on cleanup failure and releases it after verified retry", async () => {
    const { adapter } = await setup();
    const tracker = new ExternalOperationTracker({ store: store!, workspaceId: "ws-http", adapter });
    await tracker.perform({
      scopeId: scope.scopeId,
      idempotencyKey: "key-quarantine",
      operation: "create-ticket",
      payload: { subject: "cleanup will fail" },
      effect: "write",
    });
    service.failCleanup = true;
    const failed = await tracker.cleanupScope({ scopeId: scope.scopeId, accountId: "tickets-test-account" });
    expect(failed.failed).toHaveLength(1);
    expect(failed.quarantined?.status).toBe("active");
    expect(failed.quarantined?.resourceId).toBe("tickets-test-account");
    const active = await store!.listEnvironmentQuarantines({ workspaceId: "ws-http", status: "active" });
    expect(active).toHaveLength(1);

    service.failCleanup = false;
    const retry = await tracker.cleanupScope({ scopeId: scope.scopeId, accountId: "tickets-test-account" });
    expect(retry.failed).toEqual([]);
    expect(retry.cleaned).toHaveLength(1);
    expect(retry.releasedQuarantines).toEqual([failed.quarantined!.id]);
    const after = await store!.getEnvironmentQuarantine(failed.quarantined!.id);
    expect(after?.status).toBe("released");
    expect(after?.cleanupVerified).toBe(true);
    expect(service.objects.has("ticket-unrelated")).toBe(true);
  });
});
