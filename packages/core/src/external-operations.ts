import type { JsonObject } from "@kasitek/evals-contracts";
import type { ExternalServiceAdapter } from "./environment-scope.js";

export class ExternalServiceError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "ExternalServiceError";
  }
}

const TEMPLATE_PATTERN = /\{([A-Za-z][A-Za-z0-9]*)\}/g;

export interface HttpExternalOperationEndpoint {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path relative to the configured base URL. Supports {scopeId}, {objectId}, {operation}, {idempotencyKey}. */
  path: string;
  /** Query parameters; values support the same placeholders as path. */
  query?: Record<string, string>;
  /** create body format: payload (default) sends the payload directly; envelope wraps scope/key/operation/payload. */
  body?: "payload" | "envelope" | "none";
  /** Optional per-request headers (resolved with the identity headers at call time). */
  headers?: Record<string, string>;
}

export interface HttpExternalServiceAdapterOptions {
  service: string;
  baseUrl: string;
  /** Approved destination hosts/domains (for example 127.0.0.1 or sandbox.example.test). Fail closed when empty. */
  allowedDestinations: string[];
  /** Operation to endpoint mapping. create/find/cleanup paths are explicit, no implicit service conventions. */
  operations: Record<string, {
    create: HttpExternalOperationEndpoint;
    find: HttpExternalOperationEndpoint;
    cleanup: HttpExternalOperationEndpoint;
  }>;
  /**
   * Host-side headers for run and cleanup identities. Resolved per call from
   * the owning vault/secret store and never persisted or logged.
   */
  headersFor?: (identity: "run" | "cleanup") => Promise<Record<string, string>> | Record<string, string>;
  response?: {
    objectIdPath?: string;
    foundPath?: string;
    removedPath?: string;
    detailPath?: string;
  };
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function getPath(value: unknown, path?: string): unknown {
  if (!path) return undefined;
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : undefined;
}

function assertBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ExternalServiceError("external service baseUrl is not a valid URL", "EXTERNAL_SERVICE_CONFIG_INVALID");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ExternalServiceError("external service baseUrl must use http or https", "EXTERNAL_SERVICE_CONFIG_INVALID");
  }
  if (url.username || url.password) {
    throw new ExternalServiceError("external service baseUrl must not embed credentials", "EXTERNAL_SERVICE_CONFIG_INVALID");
  }
  return url;
}

function destinationMatches(host: string, hostname: string, allowedDestinations: string[]): boolean {
  const hostLower = host.toLowerCase();
  const hostnameLower = hostname.toLowerCase();
  return allowedDestinations.some((entry) => {
    const allowed = entry.toLowerCase().trim();
    if (!allowed) return false;
    return hostLower === allowed
      || hostnameLower === allowed
      || hostLower.endsWith(`.${allowed}`)
      || hostnameLower.endsWith(`.${allowed}`);
  });
}

function renderTemplate(template: string, values: Record<string, string | undefined>): string {
  return template.replace(TEMPLATE_PATTERN, (_, key: string) => {
    const value = values[key];
    if (value === undefined) {
      throw new ExternalServiceError(`external operation template references missing value "${key}"`, "EXTERNAL_SERVICE_CONFIG_INVALID");
    }
    return encodeURIComponent(value);
  });
}

function redactSnippet(text: string, secrets: string[]): string {
  let output = text.slice(0, 400);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) output = output.split(secret).join("[REDACTED]");
  }
  output = output.replace(/(Bearer|Basic|ApiKey)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
  output = output.replace(/(sk[-_][A-Za-z0-9_-]{8,})/g, "[REDACTED]");
  return output;
}

/**
 * Real HTTP external-service adapter for `ExternalOperationTracker`.
 *
 * Every create/find/cleanup call is a real HTTP request to an explicitly
 * mapped endpoint on an approved destination. Run and cleanup identities can
 * carry different host-resolved credentials. Response bodies are never
 * persisted wholesale; only configured detail fields and object ids are
 * returned to the tracker.
 */
export class HttpExternalServiceAdapter implements ExternalServiceAdapter {
  readonly service: string;
  private readonly baseUrl: URL;
  private readonly allowedDestinations: string[];
  private readonly operations: HttpExternalServiceAdapterOptions["operations"];
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly headersFor?: HttpExternalServiceAdapterOptions["headersFor"];
  private readonly response: NonNullable<HttpExternalServiceAdapterOptions["response"]>;

  constructor(private readonly options: HttpExternalServiceAdapterOptions) {
    if (!options.service?.trim()) {
      throw new ExternalServiceError("external service name is required", "EXTERNAL_SERVICE_CONFIG_INVALID");
    }
    this.service = options.service.trim();
    this.baseUrl = assertBaseUrl(options.baseUrl);
    this.allowedDestinations = [...new Set((options.allowedDestinations ?? []).map((entry) => entry.trim()).filter(Boolean))];
    if (this.allowedDestinations.length === 0) {
      throw new ExternalServiceError(
        "external service adapter requires at least one approved destination; production destinations are never assumed",
        "EXTERNAL_DESTINATION_NOT_APPROVED",
      );
    }
    this.assertDestination(this.baseUrl);
    if (!options.operations || typeof options.operations !== "object") {
      throw new ExternalServiceError("external service operations mapping is required", "EXTERNAL_SERVICE_CONFIG_INVALID");
    }
    for (const [operation, endpoints] of Object.entries(options.operations)) {
      if (!endpoints?.create?.path || !endpoints?.find?.path || !endpoints?.cleanup?.path) {
        throw new ExternalServiceError(`external operation "${operation}" must declare create, find and cleanup endpoints`, "EXTERNAL_SERVICE_CONFIG_INVALID");
      }
    }
    this.operations = options.operations;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.headersFor = options.headersFor;
    this.response = options.response ?? {};
  }

  private assertDestination(url: URL): void {
    if (!destinationMatches(url.host, url.hostname, this.allowedDestinations)) {
      throw new ExternalServiceError(`external destination ${url.host} is not in the approved destination list`, "EXTERNAL_DESTINATION_NOT_APPROVED");
    }
  }

  private endpointsFor(operation: string) {
    const endpoints = this.operations[operation];
    if (!endpoints) {
      throw new ExternalServiceError(`external operation "${operation}" has no configured endpoints`, "EXTERNAL_OPERATION_UNSUPPORTED");
    }
    return endpoints;
  }

  private buildUrl(endpoint: HttpExternalOperationEndpoint, values: Record<string, string | undefined>): URL {
    const path = renderTemplate(endpoint.path, values).replace(/^\/+/, "");
    const basePath = this.baseUrl.pathname.endsWith("/") ? this.baseUrl.pathname : `${this.baseUrl.pathname}/`;
    const url = new URL(path, `${this.baseUrl.origin}${basePath}`);
    for (const [key, template] of Object.entries(endpoint.query ?? {})) {
      url.searchParams.set(key, template.replace(TEMPLATE_PATTERN, (_, name: string) => {
        const value = values[name];
        if (value === undefined) {
          throw new ExternalServiceError(`external operation query references missing value "${name}"`, "EXTERNAL_SERVICE_CONFIG_INVALID");
        }
        return value;
      }));
    }
    this.assertDestination(url);
    return url;
  }

  private async request(input: {
    adapterOperation: "create" | "find" | "cleanup";
    operation: string;
    scopeId: string;
    idempotencyKey: string;
    objectId?: string;
    payload?: JsonObject;
    identity: "run" | "cleanup";
  }): Promise<{ status: number; payload: unknown; text: string; secrets: string[] }> {
    const endpoints = this.endpointsFor(input.operation);
    const endpoint = endpoints[input.adapterOperation];
    const url = this.buildUrl(endpoint, {
      scopeId: input.scopeId,
      objectId: input.objectId,
      operation: input.operation,
      idempotencyKey: input.idempotencyKey,
    });
    const identityHeaders = this.headersFor ? await this.headersFor(input.identity) : {};
    const headers: Record<string, string> = {
      accept: "application/json",
      "Idempotency-Key": input.idempotencyKey,
      "X-Evals-Scope-Id": input.scopeId,
      "X-Evals-Operation": input.operation,
      ...(endpoint.headers ?? {}),
      ...identityHeaders,
    };
    let body: string | undefined;
    if (input.adapterOperation === "create" && endpoint.body !== "none") {
      headers["content-type"] = "application/json";
      body = JSON.stringify(endpoint.body === "envelope"
        ? {
            scopeId: input.scopeId,
            idempotencyKey: input.idempotencyKey,
            operation: input.operation,
            payload: input.payload ?? {},
          }
        : input.payload ?? {});
    }
    const secrets = Object.values(identityHeaders).filter((value): value is string => typeof value === "string" && value.length >= 4);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: endpoint.method ?? (input.adapterOperation === "create" ? "POST" : input.adapterOperation === "cleanup" ? "DELETE" : "GET"),
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ExternalServiceError(
        `external ${this.service} ${input.operation} ${input.adapterOperation} request failed: ${redactSnippet(error instanceof Error ? error.message : String(error), secrets)}`,
        "EXTERNAL_SERVICE_UNAVAILABLE",
      );
    }
    const text = await response.text();
    let payload: unknown = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text };
    }
    return { status: response.status, payload, text, secrets };
  }

  private detailFrom(payload: unknown): JsonObject | undefined {
    if (!this.response.detailPath) return undefined;
    const detail = getPath(payload, this.response.detailPath);
    if (!detail || typeof detail !== "object" || Array.isArray(detail)) return undefined;
    return detail as JsonObject;
  }

  private objectIdFrom(payload: unknown): string | undefined {
    const path = this.response.objectIdPath;
    if (path) return textValue(getPath(payload, path));
    return textValue(getPath(payload, "objectId"))
      ?? textValue(getPath(payload, "id"))
      ?? textValue(getPath(payload, "data.id"));
  }

  async create(input: {
    scopeId: string;
    idempotencyKey: string;
    operation: string;
    payload: JsonObject;
    identity: "run" | "cleanup";
  }): Promise<{ objectId: string; detail?: JsonObject }> {
    const result = await this.request({
      adapterOperation: "create",
      operation: input.operation,
      scopeId: input.scopeId,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      identity: input.identity,
    });
    if (result.status < 200 || result.status >= 300) {
      throw new ExternalServiceError(
        `external ${this.service} ${input.operation} create returned HTTP ${result.status}: ${redactSnippet(result.text, result.secrets)}`,
        `EXTERNAL_HTTP_${result.status}`,
      );
    }
    const objectId = this.objectIdFrom(result.payload);
    if (!objectId) {
      throw new ExternalServiceError(
        `external ${this.service} ${input.operation} create response did not include an object id`,
        "EXTERNAL_PROTOCOL_INVALID",
      );
    }
    const detail = this.detailFrom(result.payload);
    return { objectId, ...(detail ? { detail } : {}) };
  }

  async find(input: {
    scopeId: string;
    idempotencyKey: string;
    operation: string;
    payload: JsonObject;
    objectId?: string;
  }): Promise<{ objectId: string; detail?: JsonObject } | undefined> {
    const result = await this.request({
      adapterOperation: "find",
      operation: input.operation,
      scopeId: input.scopeId,
      idempotencyKey: input.idempotencyKey,
      ...(input.objectId ? { objectId: input.objectId } : {}),
      identity: "run",
    });
    if (result.status === 404) return undefined;
    if (result.status < 200 || result.status >= 300) {
      throw new ExternalServiceError(
        `external ${this.service} ${input.operation} find returned HTTP ${result.status}: ${redactSnippet(result.text, result.secrets)}`,
        `EXTERNAL_HTTP_${result.status}`,
      );
    }
    const found = this.response.foundPath
      ? getPath(result.payload, this.response.foundPath)
      : (getPath(result.payload, "found") ?? getPath(result.payload, "exists"));
    if (found === false) return undefined;
    if (found !== undefined && found !== true) {
      throw new ExternalServiceError(
        `external ${this.service} find response field ${this.response.foundPath} was not a boolean`,
        "EXTERNAL_PROTOCOL_INVALID",
      );
    }
    const objectId = this.objectIdFrom(result.payload);
    if (!objectId) {
      if (found === true) {
        throw new ExternalServiceError(
          `external ${this.service} find reported found without an object id`,
          "EXTERNAL_PROTOCOL_INVALID",
        );
      }
      return undefined;
    }
    const detail = this.detailFrom(result.payload);
    return { objectId, ...(detail ? { detail } : {}) };
  }

  async cleanup(input: {
    scopeId: string;
    objectId: string;
    idempotencyKey: string;
    operation: string;
    identity: "cleanup";
  }): Promise<{ removed: boolean; detail?: JsonObject }> {
    const operation = input.operation;
    const result = await this.request({
      adapterOperation: "cleanup",
      operation,
      scopeId: input.scopeId,
      idempotencyKey: input.idempotencyKey,
      objectId: input.objectId,
      identity: input.identity,
    });
    if (result.status === 404) return { removed: true };
    if (result.status < 200 || result.status >= 300) {
      throw new ExternalServiceError(
        `external ${this.service} ${operation} cleanup returned HTTP ${result.status}: ${redactSnippet(result.text, result.secrets)}`,
        `EXTERNAL_HTTP_${result.status}`,
      );
    }
    const removedValue = this.response.removedPath
      ? getPath(result.payload, this.response.removedPath)
      : getPath(result.payload, "removed");
    if (removedValue !== undefined && typeof removedValue !== "boolean") {
      throw new ExternalServiceError(
        `external ${this.service} cleanup response field removed was not a boolean`,
        "EXTERNAL_PROTOCOL_INVALID",
      );
    }
    const detail = this.detailFrom(result.payload);
    return { removed: removedValue === undefined ? true : removedValue, ...(detail ? { detail } : {}) };
  }
}

/** JSON-safe summary for redacted evidence; never includes headers or credentials. */
export function externalOperationReceiptSummary(receipt: {
  status: string;
  objectId?: string;
  effect: string;
  operation: string;
  cleanupStatus?: string;
}): JsonObject {
  return {
    status: receipt.status,
    effect: receipt.effect,
    operation: receipt.operation,
    ...(receipt.objectId ? { objectId: receipt.objectId } : {}),
    ...(receipt.cleanupStatus ? { cleanupStatus: receipt.cleanupStatus } : {}),
  };
}


