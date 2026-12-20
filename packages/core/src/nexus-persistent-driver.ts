import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { JsonObject } from "@kasitek/evals-contracts";
import { normalizeAgentServerUrl } from "./agent-server.js";
import {
  PersistentServerError,
  type PersistentServerDriver,
  type PersistentServerRegistration,
  type PersistentServerTarget,
} from "./persistent-server.js";
import type { PersistentServerEntry } from "./environment-execution.js";

const CAPABILITY_VERSION = 1;
const DEFAULT_CAPABILITIES = ["seed", "reset", "verify-empty"];
const SUPPORTED_CAPABILITIES = new Set([...DEFAULT_CAPABILITIES, "verified-reset", "build-identity"]);
const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/i;
const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CONFIG_KEYS = new Set([
  "schemaVersion",
  "serverId",
  "baseUrl",
  "credentialRef",
  "agentId",
  "tenantId",
  "connectionRef",
  "runtimeRef",
  "runtimeDigest",
  "adapterId",
  "testOnly",
  "resetMode",
  "capabilities",
  "isolatedNamespaces",
  "maxConcurrentLeases",
  "expectedBuildDigest",
  "expectedServerVersion",
  "seed",
]);

export interface NexusPersistentServerConfig {
  schemaVersion: "1.0";
  serverId: string;
  baseUrl: string;
  /** Host-local secret reference (`env:NAME` or `connection:ID`) for the admin test-scope key. */
  credentialRef: string;
  agentId?: string;
  tenantId?: string;
  connectionRef?: string;
  runtimeRef?: string;
  runtimeDigest?: string;
  adapterId: "nexus-agent-server";
  testOnly: true;
  resetMode: "verified-reset";
  capabilities: string[];
  isolatedNamespaces?: boolean;
  maxConcurrentLeases?: number;
  /** Expected immutable digest reported by the server's readiness/capability endpoints. */
  expectedBuildDigest: string;
  expectedServerVersion?: string;
  /** Optional test-scope seed applied after the empty-state proof and before each trial. */
  seed?: JsonObject;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { code?: string }).code === "ENOENT";
}

export function persistentServersFile(root = process.cwd()): string {
  return process.env.EVALS_PERSISTENT_SERVERS_FILE?.trim() || join(root, ".runtime", "persistent-servers.json");
}

export function normalizeNexusPersistentServerConfig(raw: unknown, index = 0): NexusPersistentServerConfig {
  const label = `persistent server[${index}]`;
  if (!isRecord(raw)) throw new PersistentServerError(`${label} must be an object`, "PERSISTENT_CONFIG_INVALID");
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new PersistentServerError(`${label} has unknown field "${key}"`, "PERSISTENT_CONFIG_INVALID");
    }
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== "1.0") {
    throw new PersistentServerError(`${label}.schemaVersion must be "1.0"`, "PERSISTENT_CONFIG_INVALID");
  }
  const serverId = stringValue(raw.serverId);
  if (!serverId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(serverId)) {
    throw new PersistentServerError(`${label}.serverId is required and must be a safe identifier`, "PERSISTENT_CONFIG_INVALID");
  }
  const rawBaseUrl = stringValue(raw.baseUrl);
  if (!rawBaseUrl) throw new PersistentServerError(`${label}.baseUrl is required`, "PERSISTENT_CONFIG_INVALID");
  let baseUrl: string;
  try {
    baseUrl = normalizeAgentServerUrl(rawBaseUrl);
  } catch (error) {
    throw new PersistentServerError(`${label}.baseUrl is invalid: ${error instanceof Error ? error.message : String(error)}`, "PERSISTENT_CONFIG_INVALID");
  }
  if (raw.testOnly !== true) {
    throw new PersistentServerError(`${label}.testOnly must be true; persistent evaluation servers must be explicitly test-only`, "PERSISTENT_NOT_TEST_ONLY");
  }
  if (raw.resetMode !== "verified-reset") {
    throw new PersistentServerError(`${label}.resetMode must be "verified-reset"`, "PERSISTENT_RESET_UNSUPPORTED");
  }
  const adapterId = raw.adapterId === undefined ? "nexus-agent-server" : raw.adapterId;
  if (adapterId !== "nexus-agent-server") {
    throw new PersistentServerError(`${label}.adapterId "${String(adapterId)}" is not supported by the Nexus persistent driver`, "PERSISTENT_CONFIG_INVALID");
  }
  const credentialRef = stringValue(raw.credentialRef);
  if (!credentialRef || !/^(env:[A-Za-z_][A-Za-z0-9_]*|connection:.+)$/.test(credentialRef)) {
    throw new PersistentServerError(`${label}.credentialRef must be a host-local secret reference (env:NAME or connection:ID); raw secrets are forbidden`, "PERSISTENT_CONFIG_INVALID");
  }
  const connectionRef = stringValue(raw.connectionRef);
  const runtimeRef = stringValue(raw.runtimeRef);
  if (!connectionRef && !runtimeRef) {
    throw new PersistentServerError(`${label} requires connectionRef or runtimeRef for approved registration`, "PERSISTENT_CONFIG_INVALID");
  }
  const runtimeDigest = stringValue(raw.runtimeDigest);
  if (runtimeDigest !== undefined && !SHA256_DIGEST.test(runtimeDigest)) {
    throw new PersistentServerError(`${label}.runtimeDigest must be an immutable sha256:<64 hex> digest`, "PERSISTENT_CONFIG_INVALID");
  }
  if (runtimeRef && !runtimeDigest) {
    throw new PersistentServerError(`${label}.runtimeRef requires runtimeDigest`, "PERSISTENT_CONFIG_INVALID");
  }
  const expectedBuildDigest = stringValue(raw.expectedBuildDigest);
  if (!expectedBuildDigest || !SHA256_DIGEST.test(expectedBuildDigest)) {
    throw new PersistentServerError(`${label}.expectedBuildDigest must be an immutable sha256:<64 hex> digest so observed build identity can be verified`, "PERSISTENT_BUILD_UNVERIFIED");
  }
  const expectedServerVersion = stringValue(raw.expectedServerVersion);
  const capabilitiesInput = raw.capabilities === undefined
    ? DEFAULT_CAPABILITIES
    : Array.isArray(raw.capabilities) ? raw.capabilities.map(String) : undefined;
  if (!capabilitiesInput) throw new PersistentServerError(`${label}.capabilities must be an array`, "PERSISTENT_CONFIG_INVALID");
  const capabilities = [...new Set(capabilitiesInput)];
  for (const capability of capabilities) {
    if (!SUPPORTED_CAPABILITIES.has(capability)) {
      throw new PersistentServerError(`${label}.capabilities contains unsupported capability "${capability}"`, "PERSISTENT_CAPABILITY_MISSING");
    }
  }
  for (const required of DEFAULT_CAPABILITIES) {
    if (!capabilities.includes(required)) {
      throw new PersistentServerError(`${label}.capabilities must include "${required}"`, "PERSISTENT_CAPABILITY_MISSING");
    }
  }
  const isolatedNamespaces = raw.isolatedNamespaces;
  if (isolatedNamespaces !== undefined && typeof isolatedNamespaces !== "boolean") {
    throw new PersistentServerError(`${label}.isolatedNamespaces must be a boolean`, "PERSISTENT_CONFIG_INVALID");
  }
  if (isolatedNamespaces === true) {
    // The versioned Nexus test-scope capability proves tenant-wide empty/reset
    // state, not per-lease namespace isolation. Concurrent leases on one
    // credential could reset each other, so fail closed until a server proves
    // real namespace isolation.
    throw new PersistentServerError(
      `${label}.isolatedNamespaces cannot be proven by the Nexus test-scope capability; register the server for exclusive leases`,
      "PERSISTENT_ISOLATION_UNVERIFIED",
    );
  }
  let maxConcurrentLeases: number | undefined;
  if (raw.maxConcurrentLeases !== undefined) {
    const value = Number(raw.maxConcurrentLeases);
    if (!Number.isInteger(value) || value < 1) {
      throw new PersistentServerError(`${label}.maxConcurrentLeases must be a positive integer`, "PERSISTENT_CONFIG_INVALID");
    }
    maxConcurrentLeases = value;
  }
  if (maxConcurrentLeases !== undefined && maxConcurrentLeases > 1) {
    // `isolatedNamespaces: true` already failed closed above; Nexus test-scope
    // state is tenant-wide, so only exclusive leases are provable.
    throw new PersistentServerError(`${label}.maxConcurrentLeases > 1 requires isolatedNamespaces: true, which the Nexus test-scope capability cannot prove`, "PERSISTENT_ISOLATION_UNVERIFIED");
  }
  const seed = raw.seed;
  if (seed !== undefined && !isRecord(seed)) {
    throw new PersistentServerError(`${label}.seed must be a JSON object`, "PERSISTENT_CONFIG_INVALID");
  }
  const config: NexusPersistentServerConfig = {
    schemaVersion: "1.0",
    serverId,
    baseUrl,
    credentialRef,
    adapterId: "nexus-agent-server",
    testOnly: true,
    resetMode: "verified-reset",
    capabilities,
    expectedBuildDigest,
    ...(stringValue(raw.agentId) ? { agentId: stringValue(raw.agentId)! } : {}),
    ...(stringValue(raw.tenantId) ? { tenantId: stringValue(raw.tenantId)! } : {}),
    ...(connectionRef ? { connectionRef } : {}),
    ...(runtimeRef ? { runtimeRef } : {}),
    ...(runtimeDigest ? { runtimeDigest } : {}),
    ...(expectedServerVersion ? { expectedServerVersion } : {}),
    ...(isolatedNamespaces !== undefined ? { isolatedNamespaces } : {}),
    ...(maxConcurrentLeases !== undefined ? { maxConcurrentLeases } : {}),
    ...(seed !== undefined ? { seed: seed as JsonObject } : {}),
  };
  return config;
}

/**
 * Load host-local persistent evaluation-server registrations. Missing file
 * yields an empty list; malformed or unsafe configuration fails closed.
 */
export async function loadNexusPersistentServerConfigs(path = persistentServersFile()): Promise<NexusPersistentServerConfig[]> {
  let text: string;
  try {
    text = await readFile(resolve(path), "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      const inline = process.env.EVALS_PERSISTENT_SERVERS?.trim();
      if (!inline) return [];
      const parsed = JSON.parse(inline) as unknown;
      return normalizePersistentConfigDocument(parsed);
    }
    throw error;
  }
  const parsed = JSON.parse(text) as unknown;
  return normalizePersistentConfigDocument(parsed);
}

function normalizePersistentConfigDocument(parsed: unknown): NexusPersistentServerConfig[] {
  const rawServers = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.servers) ? parsed.servers : undefined;
  if (!rawServers) {
    throw new PersistentServerError("persistent server configuration must be an array or { servers: [...] }", "PERSISTENT_CONFIG_INVALID");
  }
  if (isRecord(parsed) && parsed.schemaVersion !== undefined && parsed.schemaVersion !== "1.0") {
    throw new PersistentServerError("persistent server configuration schemaVersion must be \"1.0\"", "PERSISTENT_CONFIG_INVALID");
  }
  const seen = new Set<string>();
  return rawServers.map((raw, index) => {
    const config = normalizeNexusPersistentServerConfig(raw, index);
    if (seen.has(config.serverId)) {
      throw new PersistentServerError(`duplicate persistent serverId "${config.serverId}"`, "PERSISTENT_CONFIG_INVALID");
    }
    seen.add(config.serverId);
    return config;
  });
}

export interface NexusPersistentDriverOptions {
  baseUrl: string;
  resolveApiKey: () => Promise<string | undefined> | string | undefined;
  expectedBuildDigest: string;
  expectedServerVersion?: string;
  tenantId?: string;
  agentId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface CapabilityObservation {
  capabilityVersion: number;
  serverVersion?: string;
  buildId?: string;
  buildDigest: string;
}

/**
 * Concrete persistent driver for an explicitly registered, test-only Nexus
 * server exposing the versioned `/v1/eval/v1` scope capability. It verifies
 * server build identity on every mutation, proves empty state before seeding,
 * and proves reset by reading state back after deletion.
 */
export class NexusPersistentDriver implements PersistentServerDriver {
  private readonly baseUrl: string;
  private readonly resolveApiKey: () => Promise<string | undefined> | string | undefined;
  private readonly expectedBuildDigest: string;
  private readonly expectedServerVersion?: string;
  private readonly tenantId?: string;
  private readonly agentId?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: NexusPersistentDriverOptions) {
    this.baseUrl = normalizeAgentServerUrl(options.baseUrl);
    this.resolveApiKey = options.resolveApiKey;
    this.expectedBuildDigest = options.expectedBuildDigest.toLowerCase();
    this.expectedServerVersion = options.expectedServerVersion;
    this.tenantId = options.tenantId;
    this.agentId = options.agentId;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async apiKey(): Promise<string> {
    const value = await this.resolveApiKey();
    if (!value || !value.trim()) {
      throw new PersistentServerError("persistent Nexus server credential reference is unavailable", "PERSISTENT_CREDENTIAL_MISSING");
    }
    return value.trim();
  }

  private async requestJson(
    path: string,
    init: { method?: string; body?: unknown; authenticated?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    if (init.authenticated !== false) {
      headers.authorization = `Bearer ${await this.apiKey()}`;
    }
    if (init.body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, this.baseUrl), {
        method: init.method ?? "GET",
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new PersistentServerError(
        `persistent Nexus ${path} request failed: ${error instanceof Error ? error.message : String(error)}`,
        "PERSISTENT_UNAVAILABLE",
      );
    }
    const text = await response.text();
    let payload: unknown = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text.slice(0, 200) };
    }
    if (!response.ok) {
      const object = isRecord(payload) ? payload : {};
      const errorObj = isRecord(object.error) ? object.error : {};
      const code = stringValue(errorObj.code) ?? `HTTP_${response.status}`;
      const message = stringValue(errorObj.message) ?? stringValue(object.error) ?? `HTTP ${response.status}`;
      if (code === "EVALUATION_TEST_CAPABILITY_DISABLED" || response.status === 404 || response.status === 403) {
        throw new PersistentServerError(
          `persistent Nexus ${path} is not an enabled admin evaluation test capability (${code}: ${message})`,
          code === "EVALUATION_TEST_CAPABILITY_DISABLED" ? "PERSISTENT_CAPABILITY_MISSING" : "PERSISTENT_CAPABILITY_UNAVAILABLE",
        );
      }
      throw new PersistentServerError(`persistent Nexus ${path} failed (${code}: ${message})`, `PERSISTENT_HTTP_${response.status}`);
    }
    if (!isRecord(payload)) {
      throw new PersistentServerError(`persistent Nexus ${path} returned a non-object payload`, "PERSISTENT_PROTOCOL_INVALID");
    }
    return payload;
  }

  private assertIdentity(source: string, payload: Record<string, unknown>): CapabilityObservation {
    const buildDigest = stringValue(payload.buildDigest)?.toLowerCase();
    if (!buildDigest) {
      throw new PersistentServerError(
        `persistent Nexus ${source} did not report an observed buildDigest; refusing to echo or assume the requested pin`,
        "PERSISTENT_BUILD_UNVERIFIED",
      );
    }
    if (!SHA256_DIGEST.test(buildDigest)) {
      throw new PersistentServerError(`persistent Nexus ${source} reported malformed buildDigest`, "PERSISTENT_BUILD_UNVERIFIED");
    }
    if (buildDigest !== this.expectedBuildDigest) {
      throw new PersistentServerError(
        `persistent Nexus observed buildDigest ${buildDigest} does not match expected ${this.expectedBuildDigest}`,
        "PERSISTENT_BUILD_MISMATCH",
      );
    }
    const serverVersion = stringValue(payload.serverVersion);
    if (this.expectedServerVersion && serverVersion !== this.expectedServerVersion) {
      throw new PersistentServerError(
        `persistent Nexus serverVersion ${serverVersion ?? "(missing)"} does not match expected ${this.expectedServerVersion}`,
        "PERSISTENT_VERSION_MISMATCH",
      );
    }
    const capabilityVersion = Number(payload.capabilityVersion ?? payload.version ?? CAPABILITY_VERSION);
    return {
      capabilityVersion,
      buildDigest,
      ...(serverVersion ? { serverVersion } : {}),
      ...(stringValue(payload.buildId) ? { buildId: stringValue(payload.buildId)! } : {}),
    };
  }

  private async observeCapabilities(): Promise<CapabilityObservation> {
    const [ready, capabilities] = await Promise.all([
      this.requestJson("/ready", { authenticated: false }),
      this.requestJson("/v1/eval/v1/capabilities"),
    ]);
    if (ready.status !== "ready") {
      throw new PersistentServerError(`persistent Nexus /ready status is ${String(ready.status ?? "missing")}`, "PERSISTENT_NOT_READY");
    }
    const readyObservation = this.assertIdentity("/ready", ready);
    const capabilityObservation = this.assertIdentity("/v1/eval/v1/capabilities", capabilities);
    if (readyObservation.buildDigest !== capabilityObservation.buildDigest) {
      throw new PersistentServerError("persistent Nexus readiness and capability endpoints report different build digests", "PERSISTENT_BUILD_MISMATCH");
    }
    if (capabilityObservation.capabilityVersion !== CAPABILITY_VERSION) {
      throw new PersistentServerError(
        `persistent Nexus evaluation capability version ${capabilityObservation.capabilityVersion} is unsupported (expected ${CAPABILITY_VERSION})`,
        "PERSISTENT_CAPABILITY_VERSION_UNSUPPORTED",
      );
    }
    if (capabilities.verifiedReset !== true) {
      throw new PersistentServerError("persistent Nexus does not advertise verifiedReset", "PERSISTENT_RESET_UNSUPPORTED");
    }
    const operations = Array.isArray(capabilities.operations) ? capabilities.operations.map(String) : [];
    for (const operation of ["state", "seed", "reset"]) {
      if (!operations.includes(operation)) {
        throw new PersistentServerError(`persistent Nexus evaluation capability is missing "${operation}"`, "PERSISTENT_CAPABILITY_MISSING");
      }
    }
    if (this.tenantId) {
      const identity = await this.requestJson("/v1/auth/me");
      const actualTenant = stringValue(identity.tenantId);
      if (actualTenant !== this.tenantId) {
        throw new PersistentServerError(
          `persistent Nexus credential tenant ${actualTenant ?? "(missing)"} does not match expected ${this.tenantId}`,
          "PERSISTENT_TENANT_MISMATCH",
        );
      }
      if (identity.role !== "admin") {
        throw new PersistentServerError("persistent Nexus credential must have admin role for test-scope reset", "PERSISTENT_CAPABILITY_MISSING");
      }
    }
    return capabilityObservation;
  }

  private async state(scopeId: string): Promise<Record<string, unknown>> {
    if (!SCOPE_PATTERN.test(scopeId)) {
      throw new PersistentServerError(`invalid persistent scope id "${scopeId}"`, "PERSISTENT_SCOPE_INVALID");
    }
    await this.observeCapabilities();
    const payload = await this.requestJson(`/v1/eval/v1/scopes/${encodeURIComponent(scopeId)}/state`);
    this.assertIdentity("scope state", payload);
    if (Number(payload.capabilityVersion ?? payload.version ?? CAPABILITY_VERSION) !== CAPABILITY_VERSION) {
      throw new PersistentServerError("persistent Nexus scope state capability version mismatch", "PERSISTENT_CAPABILITY_VERSION_UNSUPPORTED");
    }
    if (payload.scopeId !== scopeId) {
      throw new PersistentServerError("persistent Nexus scope state response scopeId mismatch", "PERSISTENT_PROTOCOL_INVALID");
    }
    if (typeof payload.empty !== "boolean") {
      throw new PersistentServerError("persistent Nexus scope state response did not include a boolean empty field", "PERSISTENT_PROTOCOL_INVALID");
    }
    return payload;
  }

  async capabilities(): Promise<string[]> {
    await this.observeCapabilities();
    return [...DEFAULT_CAPABILITIES, "verified-reset", "build-identity"];
  }

  async verifyEmpty(input: { serverId: string; scopeId: string }): Promise<{ empty: boolean; detail?: string }> {
    const payload = await this.state(input.scopeId);
    const empty = payload.empty === true;
    if (empty) return { empty: true, detail: `scope ${input.scopeId} is empty` };
    const parts: string[] = [];
    if (Array.isArray(payload.nonzero) && payload.nonzero.length) {
      parts.push(payload.nonzero.slice(0, 8).map((entry) => {
        const row = isRecord(entry) ? entry : {};
        return `${String(row.table ?? "resource")}=${String(row.count ?? "?")}`;
      }).join(","));
    }
    if (Array.isArray(payload.seededScopes) && payload.seededScopes.length) {
      parts.push(`seeded=${payload.seededScopes.slice(0, 4).map(String).join(",")}`);
    }
    if (Number(payload.activeRuns ?? 0) > 0) parts.push(`activeRuns=${Number(payload.activeRuns)}`);
    return { empty: false, detail: parts.join("; ") || "persistent scope reported non-empty state" };
  }

  async seed(input: { serverId: string; scopeId: string; data: JsonObject }): Promise<void> {
    if (!SCOPE_PATTERN.test(input.scopeId)) {
      throw new PersistentServerError(`invalid persistent scope id "${input.scopeId}"`, "PERSISTENT_SCOPE_INVALID");
    }
    await this.observeCapabilities();
    const seeded = await this.requestJson(`/v1/eval/v1/scopes/${encodeURIComponent(input.scopeId)}/seed`, {
      method: "POST",
      body: { data: input.data },
    });
    this.assertIdentity("scope seed", seeded);
    if (seeded.ok !== true || seeded.scopeId !== input.scopeId || typeof seeded.generation !== "number") {
      throw new PersistentServerError("persistent Nexus seed response did not confirm the seeded scope", "PERSISTENT_PROTOCOL_INVALID");
    }
    const state = await this.state(input.scopeId);
    if (state.empty !== false || state.seed === null || state.seed === undefined) {
      throw new PersistentServerError("persistent Nexus seed was not observable in scope state", "PERSISTENT_SEED_UNVERIFIED");
    }
  }

  async reset(input: { serverId: string; scopeId: string }): Promise<{ ok: boolean; detail?: string }> {
    if (!SCOPE_PATTERN.test(input.scopeId)) {
      throw new PersistentServerError(`invalid persistent scope id "${input.scopeId}"`, "PERSISTENT_SCOPE_INVALID");
    }
    await this.observeCapabilities();
    const reset = await this.requestJson(`/v1/eval/v1/scopes/${encodeURIComponent(input.scopeId)}/reset`, {
      method: "POST",
      body: {},
    });
    this.assertIdentity("scope reset", reset);
    if (reset.ok !== true || reset.empty !== true || reset.scopeId !== input.scopeId) {
      return {
        ok: false,
        detail: "persistent Nexus reset response did not confirm an empty scope",
      };
    }
    const state = await this.state(input.scopeId);
    if (state.empty !== true) {
      return { ok: false, detail: "persistent Nexus scope state is not empty after reset" };
    }
    if (Array.isArray(state.seededScopes) && state.seededScopes.length > 0) {
      return { ok: false, detail: "persistent Nexus scope still reports seeded state after reset" };
    }
    if (Number(state.activeRuns ?? 0) !== 0) {
      return { ok: false, detail: "persistent Nexus scope reports active runs after reset" };
    }
    return {
      ok: true,
      detail: `scope ${input.scopeId} reset and verified empty` +
        (typeof reset.generation === "number" ? ` (generation ${reset.generation})` : ""),
    };
  }

  async probe(input: { serverId: string; scopeId: string }): Promise<JsonObject> {
    const payload = await this.state(input.scopeId);
    return {
      capabilityVersion: Number(payload.capabilityVersion ?? payload.version ?? CAPABILITY_VERSION),
      scopeId: input.scopeId,
      empty: payload.empty === true,
      generation: Number(payload.generation ?? 0),
      activeRuns: Number(payload.activeRuns ?? 0),
      ...(typeof payload.buildId === "string" ? { buildId: payload.buildId } : {}),
      ...(typeof payload.buildDigest === "string" ? { buildDigest: payload.buildDigest } : {}),
      ...(typeof payload.serverVersion === "string" ? { serverVersion: payload.serverVersion } : {}),
    };
  }

  async resolveTarget(input: { serverId: string; scopeId: string; namespace: string }): Promise<PersistentServerTarget | undefined> {
    const apiKey = await this.apiKey();
    return {
      baseUrl: this.baseUrl,
      apiKey,
      authType: "bearer",
      ...(this.agentId ? { agentId: this.agentId } : {}),
      ...(this.tenantId ? { tenantId: this.tenantId } : {}),
    };
  }
}

export interface CreateNexusPersistentServersInput {
  configs: NexusPersistentServerConfig[];
  resolveSecret: (ref: string) => Promise<string | undefined> | string | undefined;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Build registrations and concrete drivers from validated host-local config.
 * Secret values are resolved lazily per request and never stored on entries.
 */
export function createNexusPersistentServers(input: CreateNexusPersistentServersInput): PersistentServerEntry[] {
  const seen = new Set<string>();
  return input.configs.map((config) => {
    if (seen.has(config.serverId)) {
      throw new PersistentServerError(`duplicate persistent serverId "${config.serverId}"`, "PERSISTENT_CONFIG_INVALID");
    }
    seen.add(config.serverId);
    const registration: PersistentServerRegistration = {
      serverId: config.serverId,
      ...(config.connectionRef ? { connectionRef: config.connectionRef } : {}),
      ...(config.runtimeRef ? { runtimeRef: config.runtimeRef } : {}),
      ...(config.runtimeDigest ? { runtimeDigest: config.runtimeDigest } : {}),
      adapterId: config.adapterId,
      testOnly: true,
      resetMode: "verified-reset",
      capabilities: config.capabilities,
      ...(config.isolatedNamespaces !== undefined ? { isolatedNamespaces: config.isolatedNamespaces } : {}),
      ...(config.maxConcurrentLeases !== undefined ? { maxConcurrentLeases: config.maxConcurrentLeases } : {}),
    };
    const driver = new NexusPersistentDriver({
      baseUrl: config.baseUrl,
      resolveApiKey: () => input.resolveSecret(config.credentialRef),
      expectedBuildDigest: config.expectedBuildDigest,
      ...(config.expectedServerVersion ? { expectedServerVersion: config.expectedServerVersion } : {}),
      ...(config.tenantId ? { tenantId: config.tenantId } : {}),
      ...(config.agentId ? { agentId: config.agentId } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
    return {
      registration,
      driver,
      ...(config.seed ? { seed: config.seed } : {}),
    };
  });
}
