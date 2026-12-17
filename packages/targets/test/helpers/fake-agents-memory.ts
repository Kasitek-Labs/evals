import type {
  ManagedMemoryScope,
  ManagedMemorySubject,
} from "../../src/agent-memory.js";

export const BASE_KEY = "admin-key";
export const ACTOR_KEYS = {
  dispatch: "dispatch-key",
  child: "child-key",
  support: "support-key",
  unrelated: "unrelated-key",
} as const;
export const TEMPORARY_AGENT_ID = "agent-temp";

export type Fault = "none" | "wrong-subject" | "stale" | "duplicate";

interface FakeRecord {
  readonly id: string;
  readonly scopeKey: string;
  readonly storeId: string;
  readonly subject: ManagedMemorySubject;
  readonly categoryId: string;
  readonly key: string;
  value: unknown;
  generation: number;
  revision: number;
  forgotten: boolean;
}

interface FakeOperation {
  readonly hash: string;
  readonly status: number;
  readonly body: Record<string, unknown>;
}

interface FakeResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

interface FakeRequestLog {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
}

function getHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function jsonResponse(status: number, body: Record<string, unknown>): FakeResponse {
  return { status, body };
}

function errorResponse(status: number, code: string): FakeResponse {
  return { status, body: { error: { code, message: "synthetic host denial" } } };
}

export function mappedScopeHeaders(scope: ManagedMemoryScope): Record<string, string> {
  return {
    "x-workspace-tenant-id": `tenant-${scope.tenantId}`,
    "x-project-id": `project-${scope.projectId}`,
    "x-environment-id": `env-${scope.environment}`,
  };
}

/**
 * In-memory emulation of the public Agents memory/control-plane/session HTTP
 * routes. It intentionally owns no driver logic: every call arrives through
 * the injected fetch exactly as it would over HTTP.
 */
export class FakeAgentsMemory {
  readonly requests: FakeRequestLog[] = [];
  readonly sessions: Array<Record<string, unknown>> = [];
  readonly sessionMessages: Array<{ sessionId: string; body: Record<string, unknown> }> = [];
  readonly activity: Array<{
    scopeKey: string;
    storeId: string;
    subject: ManagedMemorySubject;
    operation: string;
    outcome: string;
  }> = [];
  readonly records = new Map<string, FakeRecord>();
  private readonly categories = new Set<string>();
  private readonly stores = new Set<string>();
  private readonly operations = new Map<string, FakeOperation>();
  private readonly runs = new Map<string, string>();
  private readonly actorsAllowed = new Map<string, boolean>([
    ["dispatch", true],
    ["child", false],
    ["support", true],
    ["unrelated", false],
  ]);
  private recordSeq = 0;
  private storeSeq = 0;
  private sessionSeq = 0;
  private runSeq = 0;

  constructor(readonly fault: Fault = "none") {}

  setActorAllowed(actor: string, allowed: boolean): void {
    this.actorsAllowed.set(actor, allowed);
  }

  private scopeOf(headers: Record<string, string>): { key: string; tenant: string; project: string; env: string } {
    const tenant = getHeader(headers, "x-workspace-tenant-id") ?? "default-tenant";
    const project = getHeader(headers, "x-project-id") ?? "default-project";
    const env = getHeader(headers, "x-environment-id") ?? "default-environment";
    return { key: `${tenant}|${project}|${env}`, tenant, project, env };
  }

  private authorized(headers: Record<string, string>): boolean {
    const auth = getHeader(headers, "authorization") ?? "";
    const key = auth.replace(/^Bearer\s+/i, "");
    if (key === BASE_KEY || key === ACTOR_KEYS.support || key === ACTOR_KEYS.unrelated) return true;
    if (key === ACTOR_KEYS.dispatch) return this.actorsAllowed.get("dispatch") !== false;
    if (key === ACTOR_KEYS.child) return this.actorsAllowed.get("child") === true;
    return false;
  }

  private pushActivity(
    scopeKey: string,
    storeId: string,
    subject: ManagedMemorySubject,
    operation: string,
    outcome: string,
  ): void {
    this.activity.push({ scopeKey, storeId, subject, operation, outcome });
  }

  private parseVersionHeader(headers: Record<string, string>): { generation: number; revision: number } | undefined {
    const raw = getHeader(headers, "if-match");
    if (!raw) return undefined;
    const match = /^(?:W\/)?"?g(\d+)\.r(\d+)"?$/.exec(raw.trim());
    if (!match) return undefined;
    return { generation: Number(match[1]), revision: Number(match[2]) };
  }

  private hashBody(body: Record<string, unknown>): string {
    return JSON.stringify({
      subject: body.subject ?? null,
      categoryId: body.categoryId ?? null,
      key: body.key ?? null,
      value: body.value ?? null,
      source: body.source ?? null,
    });
  }

  handle(
    method: string,
    pathWithQuery: string,
    headers: Record<string, string>,
    body: Record<string, unknown> | undefined,
  ): FakeResponse {
    this.requests.push({ method, path: pathWithQuery, headers: { ...headers } });
    const url = new URL(pathWithQuery, "http://agents.local");
    const path = url.pathname;
    const scope = this.scopeOf(headers);

    if (path.startsWith("/v1/memory/") || path.startsWith("/v1/sessions") || path.startsWith("/v1/runs/")) {
      if (!this.authorized(headers)) return errorResponse(403, "FORBIDDEN");
    }

    if (method === "POST" && path === "/v1/memory/categories") {
      const categoryId = String(body?.categoryId ?? "");
      const version = Number(body?.version ?? 0);
      const key = `${scope.tenant}|${categoryId}@${version}`;
      if (this.categories.has(key)) return errorResponse(409, "MEMORY_CATEGORY_VERSION_EXISTS");
      this.categories.add(key);
      return jsonResponse(201, { category: { id: `category-${categoryId}-${version}`, categoryId, version } });
    }

    if (method === "POST" && path === "/v1/memory/stores") {
      const id = `store-${++this.storeSeq}`;
      this.stores.add(id);
      return jsonResponse(201, { store: { id, name: body?.name ?? "store", kind: body?.kind ?? "in-memory" } });
    }

    if (method === "POST" && path === "/v1/memory/records") {
      const operationId = getHeader(headers, "idempotency-key");
      if (!operationId) return errorResponse(400, "IDEMPOTENCY_KEY_REQUIRED");
      const storeId = String(body?.storeId ?? "");
      const subject = body?.subject as ManagedMemorySubject;
      const categoryId = String(body?.categoryId ?? "");
      const key = String(body?.key ?? "");
      const hash = this.hashBody(body ?? {});
      const operationKey = `${scope.key}|${operationId}`;
      const prior = this.operations.get(operationKey);
      if (prior) {
        if (prior.hash !== hash) return errorResponse(409, "IDEMPOTENCY_KEY_REUSED");
        const recordId = String((prior.body.receipt as Record<string, unknown> | undefined)?.id ?? "");
        const record = this.records.get(recordId);
        if (!record || record.forgotten) return errorResponse(409, "MEMORY_CONFLICT");
        return jsonResponse(prior.status, prior.body);
      }
      const activeDuplicate = [...this.records.values()].some(
        (record) =>
          !record.forgotten &&
          record.storeId === storeId &&
          record.scopeKey === scope.key &&
          record.subject.type === subject?.type &&
          record.subject.id === subject?.id &&
          record.categoryId === categoryId &&
          record.key === key,
      );
      if (activeDuplicate) return errorResponse(409, "MEMORY_RECORD_EXISTS");
      const id = `rec-${++this.recordSeq}`;
      const record: FakeRecord = {
        id,
        scopeKey: scope.key,
        storeId,
        subject,
        categoryId,
        key,
        value: body?.value,
        generation: 1,
        revision: 1,
        forgotten: false,
      };
      this.records.set(id, record);
      const response = jsonResponse(201, {
        receipt: { id, operationId, generation: 1, revision: 1 },
      });
      this.operations.set(operationKey, { hash, status: response.status, body: response.body });
      this.pushActivity(scope.key, storeId, subject, "remember", "committed");
      return response;
    }

    if (method === "POST" && path === "/v1/memory/recall") {
      const storeId = String(body?.storeId ?? "");
      const subject = body?.subject as ManagedMemorySubject;
      const text = typeof body?.text === "string" ? body.text.trim().toLowerCase() : "";
      const keys = Array.isArray(body?.keys)
        ? (body.keys as Array<{ categoryId?: unknown; key?: unknown }>)
        : [];
      const categories = Array.isArray(body?.categories) ? body.categories.map(String) : undefined;
      const items = [...this.records.values()]
        .filter((record) => !record.forgotten)
        .filter((record) => record.storeId === storeId && record.scopeKey === scope.key)
        .filter(
          (record) =>
            record.subject.type === subject?.type && record.subject.id === subject?.id,
        )
        .filter((record) => !categories || categories.includes(record.categoryId))
        .filter((record) => {
          const keyMatch = keys.some(
            (entry) => String(entry.categoryId) === record.categoryId && String(entry.key) === record.key,
          );
          const textMatch =
            text.length > 0 && JSON.stringify(record.value ?? "").toLowerCase().includes(text);
          if (keys.length === 0 && text.length === 0) return false;
          return keyMatch || textMatch;
        })
        .map((record) => {
          const staleRevision =
            this.fault === "stale" && record.revision > 1 ? record.revision - 1 : record.revision;
          return {
            id: record.id,
            categoryId: record.categoryId,
            key: record.key,
            generation: record.generation,
            revision: staleRevision,
            value: record.value,
          };
        });
      if (this.fault === "wrong-subject") {
        items.push({
          id: "rec-fault-wrong-subject",
          categoryId: "appointment-preferences",
          key: "preferred-slot",
          generation: 1,
          revision: 1,
          value: { weekday: "fault" },
        });
      }
      if (this.fault === "duplicate" && items.length > 0) {
        items.push({ ...items[0]! });
      }
      this.pushActivity(scope.key, storeId, subject, "recall", "visible");
      return jsonResponse(200, { items, formatted: "", estimatedTokens: 0, truncated: false });
    }

    if (method === "GET" && path === "/v1/memory/records") {
      const storeId = url.searchParams.get("storeId") ?? "";
      const subjectType = url.searchParams.get("subjectType") ?? "";
      const subjectId = url.searchParams.get("subjectId") ?? "";
      const categoryId = url.searchParams.get("categoryId");
      const records = [...this.records.values()]
        .filter((record) => !record.forgotten)
        .filter((record) => record.storeId === storeId && record.scopeKey === scope.key)
        .filter((record) => record.subject.type === subjectType && record.subject.id === subjectId)
        .filter((record) => !categoryId || record.categoryId === categoryId)
        .map((record) => ({
          id: record.id,
          storeId: record.storeId,
          subject: record.subject,
          categoryId: record.categoryId,
          key: record.key,
          generation: record.generation,
          revision: record.revision,
          value: record.value,
        }));
      if (subjectType && subjectId) {
        this.pushActivity(scope.key, storeId, { type: subjectType, id: subjectId }, "list", "visible");
      }
      return jsonResponse(200, { records, nextCursor: null, truncated: false });
    }

    const recordMatch = /^\/v1\/memory\/records\/([^/]+)$/.exec(path);
    if (recordMatch) {
      const id = decodeURIComponent(recordMatch[1]!);
      const record = this.records.get(id);
      const operationId = getHeader(headers, "idempotency-key");
      if (!operationId) return errorResponse(400, "IDEMPOTENCY_KEY_REQUIRED");
      if (!record || record.forgotten || record.scopeKey !== scope.key) {
        return errorResponse(404, "MEMORY_RECORD_NOT_FOUND");
      }
      const expected = this.parseVersionHeader(headers);
      if (!expected) return errorResponse(400, "INVALID_PRECONDITION");
      const hash = this.hashBody({ ...(body ?? {}), id });
      const operationKey = `${scope.key}|${operationId}`;
      if (method === "PATCH") {
        const prior = this.operations.get(operationKey);
        if (prior) {
          if (prior.hash !== hash) return errorResponse(409, "IDEMPOTENCY_KEY_REUSED");
          return jsonResponse(prior.status, prior.body);
        }
        if (record.generation !== expected.generation || record.revision !== expected.revision) {
          return errorResponse(412, "MEMORY_VERSION_CONFLICT");
        }
        record.value = body?.value;
        record.revision += 1;
        const response = jsonResponse(200, {
          receipt: {
            id,
            operationId,
            generation: record.generation,
            revision: record.revision,
          },
        });
        this.operations.set(operationKey, { hash, status: response.status, body: response.body });
        this.pushActivity(scope.key, record.storeId, record.subject, "correct", "committed");
        return response;
      }
      if (method === "DELETE") {
        const prior = this.operations.get(operationKey);
        if (prior) {
          if (prior.hash !== hash) return errorResponse(409, "IDEMPOTENCY_KEY_REUSED");
          return jsonResponse(prior.status, prior.body);
        }
        if (record.generation !== expected.generation || record.revision !== expected.revision) {
          return errorResponse(412, "MEMORY_VERSION_CONFLICT");
        }
        record.forgotten = true;
        const response = jsonResponse(202, {
          receipt: {
            id,
            operationId,
            generation: record.generation,
            revision: record.revision,
            status: "pending-cleanup",
          },
        });
        this.operations.set(operationKey, { hash, status: response.status, body: response.body });
        this.pushActivity(scope.key, record.storeId, record.subject, "forget", "pending-cleanup");
        return response;
      }
    }

    if (method === "GET" && path === "/v1/memory/activity") {
      const storeId = url.searchParams.get("storeId") ?? "";
      const subjectType = url.searchParams.get("subjectType") ?? "";
      const subjectId = url.searchParams.get("subjectId") ?? "";
      const activity = this.activity.filter(
        (entry) =>
          entry.scopeKey === scope.key &&
          entry.storeId === storeId &&
          entry.subject.type === subjectType &&
          entry.subject.id === subjectId,
      );
      return jsonResponse(200, { activity });
    }

    if (method === "POST" && path === "/v1/sessions") {
      const sessionId = `session-${++this.sessionSeq}`;
      this.sessions.push({ sessionId, ...(body ?? {}) });
      return jsonResponse(200, { sessionId });
    }

    const messageMatch = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(path);
    if (method === "POST" && messageMatch) {
      const sessionId = decodeURIComponent(messageMatch[1]!);
      const runId = `run-${++this.runSeq}`;
      this.runs.set(runId, "completed");
      this.sessionMessages.push({ sessionId, body: body ?? {} });
      return jsonResponse(200, { runId });
    }

    const runMatch = /^\/v1\/runs\/([^/]+)$/.exec(path);
    if (method === "GET" && runMatch) {
      const runId = decodeURIComponent(runMatch[1]!);
      return jsonResponse(200, {
        run: { id: runId, status: this.runs.get(runId) ?? "completed", output: { output: "temporary response" } },
      });
    }

    return errorResponse(404, "NOT_FOUND");
  }

  fetchImpl(): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const parsedBody =
        typeof init?.body === "string" && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      const result = this.handle(
        init?.method ?? "GET",
        `${url.pathname}${url.search}`,
        headers,
        parsedBody,
      );
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
  }
}
