import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { JsonObject } from "@kasitek/evals-contracts";
import {
  HttpExternalServiceAdapter,
  type HttpExternalOperationEndpoint,
} from "./external-operations.js";
import type { ExternalOperationLimits, ExternalOperationTracker } from "./environment-scope.js";

const SCHEMA_VERSION = "1.0" as const;
const SERVICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const ENVIRONMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SECRET_REF_PATTERN = /^(env:[A-Za-z_][A-Za-z0-9_]*|connection:.+)$/;
const HEADER_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const BODY_MODES = new Set(["payload", "envelope", "none"]);
const EFFECTS = new Set(["read", "write", "irreversible"]);

export interface ConfiguredExternalServiceAuth {
  header: string;
  prefix?: string;
  secretRef: string;
}

export interface ConfiguredExternalServiceSeedOperation {
  operation: string;
  idempotencyKey: string;
  payload: JsonObject;
  effect: "read" | "write" | "irreversible";
}

export interface ConfiguredExternalService {
  service: string;
  baseUrl: string;
  allowedDestinations: string[];
  environmentIds: string[];
  profileIds?: string[];
  accountId: string;
  provider?: string;
  operations: Record<string, {
    create: HttpExternalOperationEndpoint;
    find: HttpExternalOperationEndpoint;
    cleanup: HttpExternalOperationEndpoint;
  }>;
  response?: {
    objectIdPath?: string;
    foundPath?: string;
    removedPath?: string;
    detailPath?: string;
  };
  runAuth: ConfiguredExternalServiceAuth;
  cleanupAuth: ConfiguredExternalServiceAuth;
  seed?: ConfiguredExternalServiceSeedOperation[];
  limits?: ExternalOperationLimits;
  timeoutMs?: number;
}

const TOP_KEYS = new Set(["schemaVersion", "services"]);
const SERVICE_KEYS = new Set([
  "service",
  "baseUrl",
  "allowedDestinations",
  "environmentIds",
  "profileIds",
  "accountId",
  "provider",
  "operations",
  "response",
  "runAuth",
  "cleanupAuth",
  "seed",
  "limits",
  "timeoutMs",
]);
const ENDPOINT_KEYS = new Set(["create", "find", "cleanup"]);
const OPERATION_ENDPOINT_KEYS = new Set(["method", "path", "query", "body", "headers"]);
const AUTH_KEYS = new Set(["header", "prefix", "secretRef"]);
const RESPONSE_KEYS = new Set(["objectIdPath", "foundPath", "removedPath", "detailPath"]);
const SEED_KEYS = new Set(["operation", "idempotencyKey", "payload", "effect"]);
const LIMITS_KEYS = new Set(["maxCalls", "maxCostUsd", "costPerCallUsd"]);

export class ExternalServiceConfigError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "ExternalServiceConfigError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function fail(message: string, code = "EXTERNAL_SERVICE_CONFIG_INVALID"): never {
  throw new ExternalServiceConfigError(message, code);
}

function assertKnownKeys(record: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail(`${label} has unknown field "${key}"`);
  }
}

function stringValue(value: unknown, label: string, options: { max?: number } = {}): string {
  if (typeof value !== "string" || !value.trim()) fail(`${label} must be a non-empty string`);
  const trimmed = value.trim();
  if (trimmed.length > (options.max ?? 2_000) || /[\r\n]/.test(trimmed)) {
    fail(`${label} must be a bounded single-line string`);
  }
  return trimmed;
}

function secretRef(value: unknown, label: string): string {
  const ref = stringValue(value, label, { max: 400 });
  if (!SECRET_REF_PATTERN.test(ref)) {
    fail(`${label} must be a host-local secret reference (env:NAME or connection:ID); raw secrets are forbidden`);
  }
  return ref;
}

function stringRecord(value: unknown, label: string): Record<string, string> {
  if (!isRecord(value)) fail(`${label} must be an object of string values`);
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "string") fail(`${label}.${key} must be a string`);
    if (/[\r\n]/.test(raw)) fail(`${label}.${key} must be single-line`);
    out[key] = raw;
  }
  return out;
}

function normalizeEndpoint(raw: unknown, label: string): HttpExternalOperationEndpoint {
  if (!isRecord(raw)) fail(`${label} must be an object`);
  assertKnownKeys(raw, OPERATION_ENDPOINT_KEYS, label);
  const path = stringValue(raw.path, `${label}.path`, { max: 500 });
  if (!path.startsWith("/")) fail(`${label}.path must start with "/"`);
  if (path.includes("://") || path.includes("\\") || path.includes("..")) {
    fail(`${label}.path must be a relative path without scheme or parent traversal`);
  }
  const method = raw.method === undefined ? undefined : String(raw.method).toUpperCase();
  if (method !== undefined && !METHODS.has(method)) fail(`${label}.method is not supported`);
  let query: Record<string, string> | undefined;
  if (raw.query !== undefined) query = stringRecord(raw.query, `${label}.query`);
  const body = raw.body === undefined ? undefined : String(raw.body);
  if (body !== undefined && !BODY_MODES.has(body)) fail(`${label}.body must be payload, envelope or none`);
  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined) {
    headers = {};
    for (const [name, value] of Object.entries(stringRecord(raw.headers, `${label}.headers`))) {
      if (!HEADER_PATTERN.test(name)) fail(`${label}.headers has invalid header name "${name}"`);
      if (/^(authorization|cookie|proxy-authorization|x-api-key|api-key)$/i.test(name)) {
        fail(`${label}.headers must not declare credential headers; use runAuth/cleanupAuth secretRef`);
      }
      if (/^(sk|pk|ghp|gho|xox[baprs])[-_]/i.test(value) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) {
        fail(`${label}.headers.${name} looks like a raw secret`);
      }
      headers[name] = value;
    }
  }
  return {
    path,
    ...(method ? { method: method as HttpExternalOperationEndpoint["method"] } : {}),
    ...(query ? { query } : {}),
    ...(body ? { body: body as HttpExternalOperationEndpoint["body"] } : {}),
    ...(headers && Object.keys(headers).length ? { headers } : {}),
  };
}

function normalizeAuth(raw: unknown, label: string): ConfiguredExternalServiceAuth {
  if (!isRecord(raw)) fail(`${label} must be an object`);
  assertKnownKeys(raw, AUTH_KEYS, label);
  const header = stringValue(raw.header, `${label}.header`, { max: 64 });
  if (!HEADER_PATTERN.test(header)) fail(`${label}.header is not a valid HTTP header name`);
  let prefix: string | undefined;
  if (raw.prefix !== undefined) {
    if (typeof raw.prefix !== "string" || raw.prefix.length > 64 || /[\r\n]/.test(raw.prefix)) {
      fail(`${label}.prefix must be a bounded single-line string`);
    }
    prefix = raw.prefix;
  }
  return {
    header,
    ...(prefix !== undefined ? { prefix } : {}),
    secretRef: secretRef(raw.secretRef, `${label}.secretRef`),
  };
}

function normalizeService(raw: unknown, index: number): ConfiguredExternalService {
  const label = `external service[${index}]`;
  if (!isRecord(raw)) fail(`${label} must be an object`);
  assertKnownKeys(raw, SERVICE_KEYS, label);
  const service = stringValue(raw.service, `${label}.service`, { max: 80 });
  if (!SERVICE_PATTERN.test(service)) fail(`${label}.service must be a safe identifier`);
  const baseUrl = stringValue(raw.baseUrl, `${label}.baseUrl`, { max: 1_000 });
  if (!Array.isArray(raw.allowedDestinations)) fail(`${label}.allowedDestinations must be a non-empty array`);
  const allowedDestinations = [...new Set(raw.allowedDestinations.map((entry, destinationIndex) =>
    stringValue(entry, `${label}.allowedDestinations[${destinationIndex}]`, { max: 200 }).toLowerCase()))];
  if (allowedDestinations.length === 0) fail(`${label}.allowedDestinations must not be empty`);
  if (!Array.isArray(raw.environmentIds) || raw.environmentIds.length === 0) {
    fail(`${label}.environmentIds must explicitly list the evaluation environments allowed to use this service`);
  }
  const environmentIds = [...new Set(raw.environmentIds.map((entry, environmentIndex) => {
    const id = stringValue(entry, `${label}.environmentIds[${environmentIndex}]`, { max: 120 });
    if (!ENVIRONMENT_PATTERN.test(id)) fail(`${label}.environmentIds[${environmentIndex}] is not a safe environment id`);
    return id;
  }))];
  let profileIds: string[] | undefined;
  if (raw.profileIds !== undefined) {
    if (!Array.isArray(raw.profileIds) || raw.profileIds.length === 0) fail(`${label}.profileIds must be a non-empty array when present`);
    profileIds = [...new Set(raw.profileIds.map((entry, profileIndex) => {
      const id = stringValue(entry, `${label}.profileIds[${profileIndex}]`, { max: 120 });
      if (!PROFILE_PATTERN.test(id)) fail(`${label}.profileIds[${profileIndex}] is not a safe profile id`);
      return id;
    }))];
  }
  const accountId = stringValue(raw.accountId, `${label}.accountId`, { max: 200 });
  const provider = raw.provider === undefined ? undefined : stringValue(raw.provider, `${label}.provider`, { max: 80 });
  if (!isRecord(raw.operations)) fail(`${label}.operations must be an object keyed by operation`);
  const operations: ConfiguredExternalService["operations"] = {};
  for (const [operation, endpointsRaw] of Object.entries(raw.operations)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(operation)) fail(`${label}.operations key "${operation}" is not a safe identifier`);
    if (!isRecord(endpointsRaw)) fail(`${label}.operations.${operation} must be an object`);
    assertKnownKeys(endpointsRaw, ENDPOINT_KEYS, `${label}.operations.${operation}`);
    operations[operation] = {
      create: normalizeEndpoint(endpointsRaw.create, `${label}.operations.${operation}.create`),
      find: normalizeEndpoint(endpointsRaw.find, `${label}.operations.${operation}.find`),
      cleanup: normalizeEndpoint(endpointsRaw.cleanup, `${label}.operations.${operation}.cleanup`),
    };
  }
  if (Object.keys(operations).length === 0) fail(`${label}.operations must declare at least one operation`);
  let response: ConfiguredExternalService["response"];
  if (raw.response !== undefined) {
    if (!isRecord(raw.response)) fail(`${label}.response must be an object`);
    assertKnownKeys(raw.response, RESPONSE_KEYS, `${label}.response`);
    response = {};
    for (const key of RESPONSE_KEYS) {
      if (raw.response[key] !== undefined) response[key as keyof NonNullable<ConfiguredExternalService["response"]>] = stringValue(raw.response[key], `${label}.response.${key}`, { max: 200 });
    }
  }
  const runAuth = normalizeAuth(raw.runAuth, `${label}.runAuth`);
  const cleanupAuth = normalizeAuth(raw.cleanupAuth, `${label}.cleanupAuth`);
  let seed: ConfiguredExternalServiceSeedOperation[] | undefined;
  if (raw.seed !== undefined) {
    if (!Array.isArray(raw.seed)) fail(`${label}.seed must be an array`);
    seed = raw.seed.map((entry, seedIndex) => {
      const seedLabel = `${label}.seed[${seedIndex}]`;
      if (!isRecord(entry)) fail(`${seedLabel} must be an object`);
      assertKnownKeys(entry, SEED_KEYS, seedLabel);
      const operation = stringValue(entry.operation, `${seedLabel}.operation`, { max: 80 });
      if (!operations[operation]) fail(`${seedLabel}.operation "${operation}" has no configured endpoints`);
      const idempotencyKey = stringValue(entry.idempotencyKey, `${seedLabel}.idempotencyKey`, { max: 200 });
      if (!isRecord(entry.payload)) fail(`${seedLabel}.payload must be a JSON object`);
      const effect = stringValue(entry.effect, `${seedLabel}.effect`, { max: 20 });
      if (!EFFECTS.has(effect)) fail(`${seedLabel}.effect must be read, write or irreversible`);
      return {
        operation,
        idempotencyKey,
        payload: entry.payload as JsonObject,
        effect: effect as ConfiguredExternalServiceSeedOperation["effect"],
      };
    });
  }
  let limits: ExternalOperationLimits | undefined;
  if (raw.limits !== undefined) {
    if (!isRecord(raw.limits)) fail(`${label}.limits must be an object`);
    assertKnownKeys(raw.limits, LIMITS_KEYS, `${label}.limits`);
    limits = {};
    if (raw.limits.maxCalls !== undefined) {
      if (!Number.isInteger(raw.limits.maxCalls) || (raw.limits.maxCalls as number) < 0) fail(`${label}.limits.maxCalls must be a non-negative integer`);
      limits.maxCalls = raw.limits.maxCalls as number;
    }
    if (raw.limits.maxCostUsd !== undefined) {
      if (typeof raw.limits.maxCostUsd !== "number" || !Number.isFinite(raw.limits.maxCostUsd) || raw.limits.maxCostUsd < 0) fail(`${label}.limits.maxCostUsd must be a non-negative number`);
      limits.maxCostUsd = raw.limits.maxCostUsd;
    }
    if (raw.limits.costPerCallUsd !== undefined) {
      if (typeof raw.limits.costPerCallUsd !== "number" || !Number.isFinite(raw.limits.costPerCallUsd) || raw.limits.costPerCallUsd < 0) fail(`${label}.limits.costPerCallUsd must be a non-negative number`);
      limits.costPerCallUsd = raw.limits.costPerCallUsd;
    }
  }
  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (!Number.isInteger(raw.timeoutMs) || (raw.timeoutMs as number) < 100 || (raw.timeoutMs as number) > 120_000) fail(`${label}.timeoutMs must be an integer between 100 and 120000`);
    timeoutMs = raw.timeoutMs as number;
  }
  return {
    service,
    baseUrl,
    allowedDestinations,
    environmentIds,
    ...(profileIds ? { profileIds } : {}),
    accountId,
    ...(provider ? { provider } : {}),
    operations,
    ...(response ? { response } : {}),
    runAuth,
    cleanupAuth,
    ...(seed ? { seed } : {}),
    ...(limits ? { limits } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function externalServicesFile(root = process.cwd()): string {
  return process.env.EVALS_EXTERNAL_SERVICES_FILE?.trim() || join(root, ".runtime", "external-services.json");
}

function normalizeDocument(parsed: unknown): ConfiguredExternalService[] {
  if (!isRecord(parsed)) fail("external services configuration must be an object with schemaVersion and services");
  assertKnownKeys(parsed, TOP_KEYS, "external services configuration");
  if (parsed.schemaVersion !== SCHEMA_VERSION) fail(`external services configuration schemaVersion must be "${SCHEMA_VERSION}"`);
  if (!Array.isArray(parsed.services)) fail("external services configuration services must be an array");
  const seen = new Set<string>();
  return parsed.services.map((raw, index) => {
    const normalized = normalizeService(raw, index);
    if (seen.has(normalized.service)) fail(`duplicate external service "${normalized.service}"`);
    seen.add(normalized.service);
    return normalized;
  });
}

/** Load host-local external service configuration. Missing file/env yields an empty list. */
export async function loadExternalServiceConfigs(path = externalServicesFile()): Promise<ConfiguredExternalService[]> {
  let text: string | undefined;
  try {
    text = await readFile(resolve(path), "utf8");
  } catch (error) {
    if ((error as { code?: string } | undefined)?.code !== "ENOENT") throw error;
    text = process.env.EVALS_EXTERNAL_SERVICES?.trim();
    if (!text) return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    fail("external services configuration is not valid JSON");
  }
  return normalizeDocument(parsed);
}

export function matchExternalServiceForRun(
  configs: ConfiguredExternalService[],
  input: { environmentId: string; profileId?: string },
): ConfiguredExternalService | undefined {
  const matching = configs.filter((config) =>
    config.environmentIds.includes(input.environmentId)
    && (!config.profileIds || (input.profileId !== undefined && config.profileIds.includes(input.profileId))));
  if (matching.length > 1) {
    fail(`multiple external services match environment ${input.environmentId}: ${matching.map((entry) => entry.service).join(", ")}`, "EXTERNAL_SERVICE_AMBIGUOUS");
  }
  return matching[0];
}

export async function createExternalServiceAdapterFromConfig(
  config: ConfiguredExternalService,
  resolveSecret: (ref: string) => Promise<string | undefined> | string | undefined,
): Promise<HttpExternalServiceAdapter> {
  const resolveHeaders = async (identity: "run" | "cleanup"): Promise<Record<string, string>> => {
    const auth = identity === "cleanup" ? config.cleanupAuth : config.runAuth;
    const secret = await resolveSecret(auth.secretRef);
    if (!secret) {
      fail(`external service "${config.service}" ${identity} credential reference ${auth.secretRef} did not resolve`, "EXTERNAL_SERVICE_CREDENTIAL_MISSING");
    }
    return { [auth.header]: `${auth.prefix ?? ""}${secret}` };
  };
  return new HttpExternalServiceAdapter({
    service: config.service,
    baseUrl: config.baseUrl,
    allowedDestinations: config.allowedDestinations,
    operations: config.operations,
    headersFor: resolveHeaders,
    ...(config.response ? { response: config.response } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  });
}

export async function seedConfiguredExternalOperations(input: {
  config: ConfiguredExternalService;
  tracker: ExternalOperationTracker;
  scopeId: string;
}): Promise<void> {
  for (const seed of input.config.seed ?? []) {
    await input.tracker.perform({
      scopeId: input.scopeId,
      idempotencyKey: seed.idempotencyKey,
      operation: seed.operation,
      payload: seed.payload,
      effect: seed.effect,
    });
  }
}
