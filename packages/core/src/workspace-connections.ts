import { randomUUID } from "node:crypto";
import type {
  EvaluationEnvironmentDefinition,
  EvaluationEnvironmentRecord,
  JsonObject,
  JsonValue,
  ProfileConnectionBinding,
  ProfileConnectionRequirement,
  RegressionPlanRecord,
  StoredAgentProfile,
  WorkspaceConnectionAuditEvent,
  WorkspaceConnectionDependency,
  WorkspaceConnectionDrift,
  WorkspaceConnectionHealth,
  WorkspaceConnectionKind,
  WorkspaceConnectionObservation,
  WorkspaceConnectionPermission,
  WorkspaceConnectionRecord,
  WorkspaceConnectionTestCheck,
  WorkspaceConnectionTestResult,
} from "@kasitek/evals-contracts";
import { sha256Json } from "./provenance.js";
import { decryptSecret, encryptSecret, maskedKeyFor } from "./secrets.js";
import type { EvalStore } from "./store/types.js";

/**
 * Workspace-scoped, reusable connections for model providers, API-backed tools,
 * web search, MCP servers and connected agents.
 *
 * Secret material is encrypted with the existing evals vault key
 * (`EVALS_SECRETS_KEY`, held separately from the database). Records exposed to
 * CLI/API/preview/evidence contain only references, permissions and masked
 * status. Audit events never contain secret values.
 */
export interface StoredWorkspaceConnection extends WorkspaceConnectionRecord {
  encryptedSecret: string;
}

export class WorkspaceConnectionError extends Error {
  readonly code: string;
  readonly blockers?: string[];
  readonly dependencies?: WorkspaceConnectionDependency[];
  constructor(code: string, message: string, options: { blockers?: string[]; dependencies?: WorkspaceConnectionDependency[] } = {}) {
    super(message);
    this.name = "WorkspaceConnectionError";
    this.code = code;
    if (options.blockers) this.blockers = options.blockers;
    if (options.dependencies) this.dependencies = options.dependencies;
  }
}

const CONNECTION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const WORKSPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const KINDS: readonly WorkspaceConnectionKind[] = ["model-provider", "tool", "web-search", "mcp", "agent-server"];
const AUTH_TYPES = ["api-key", "bearer", "oauth", "none"] as const;
const CONNECTION_KEYS = new Set([
  "schemaVersion",
  "id",
  "workspaceId",
  "name",
  "kind",
  "service",
  "destination",
  "authType",
  "description",
  "accountId",
  "tenantId",
  "permittedResources",
  "scopes",
  "allowedTools",
  "owner",
  "expiresAt",
  "secretRef",
  "secret",
  "secretValue",
  "apiKey",
  "token",
  "oauthToken",
  "status",
  "metadata",
  "createdBy",
]);

const INLINE_SECRET_PATTERNS: RegExp[] = [
  /:\/\/[^/\s:@]+(?::[^/\s@]*)?@/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}/,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasInlineSecret(value: string): boolean {
  return INLINE_SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function text(value: unknown, label: string, required = true): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new WorkspaceConnectionError("CONNECTION_INVALID", `${label} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new WorkspaceConnectionError("CONNECTION_INVALID", `${label} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) throw new WorkspaceConnectionError("CONNECTION_INVALID", `${label} is required`);
    return undefined;
  }
  return trimmed;
}

function stringList(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `${label} must be an array`);
  const out = [...new Set(value.map((entry) => {
    if (typeof entry !== "string" || !entry.trim()) throw new WorkspaceConnectionError("CONNECTION_INVALID", `${label} must contain non-empty strings`);
    return entry.trim();
  }))].sort();
  return out.length ? out : undefined;
}

export function normalizeConnectionDestination(value: string): string {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", "connection destination must be a valid http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", "connection destination must use http or https");
  }
  if (url.username || url.password) {
    throw new WorkspaceConnectionError("CONNECTION_UNSAFE", "connection destination must not include inline credentials");
  }
  return url.toString().replace(/\/+$/, "");
}

function normalizeSecretRef(value: string | undefined, connectionId: string): string {
  const ref = value?.trim() || `vault:workspace/${connectionId}`;
  if (hasInlineSecret(ref) || /\s/.test(ref) || ref.length > 512) {
    throw new WorkspaceConnectionError("CONNECTION_UNSAFE", "secretRef must be a reference name/URI, never a secret value");
  }
  return ref;
}

function assertMetadataSafe(metadata: unknown): JsonObject | undefined {
  if (metadata === undefined || metadata === null) return undefined;
  if (!isRecord(metadata)) throw new WorkspaceConnectionError("CONNECTION_INVALID", "metadata must be an object");
  const forbidden = /^(?:api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|credential|private[_-]?key|authorization)$/i;
  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      if (hasInlineSecret(value)) throw new WorkspaceConnectionError("CONNECTION_UNSAFE", `metadata at ${path} contains an inline secret`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, nested] of Object.entries(value)) {
      if (forbidden.test(key)) throw new WorkspaceConnectionError("CONNECTION_UNSAFE", `metadata must not contain credential field ${key}`);
      walk(nested, path ? `${path}.${key}` : key);
    }
  };
  walk(metadata, "metadata");
  return metadata as JsonObject;
}

function computeConfigFingerprint(input: {
  workspaceId: string;
  id: string;
  name: string;
  kind: WorkspaceConnectionKind;
  service: string;
  destination: string;
  authType: string;
  accountId?: string;
  tenantId?: string;
  permittedResources?: string[];
  scopes?: string[];
  allowedTools?: string[];
  owner: string;
  status: string;
  expiresAt?: string;
  secretRef?: string;
  revision: number;
}): string {
  return sha256Json({
    workspaceId: input.workspaceId,
    id: input.id,
    name: input.name,
    kind: input.kind,
    service: input.service,
    destination: input.destination,
    authType: input.authType,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    ...(input.permittedResources ? { permittedResources: input.permittedResources } : {}),
    ...(input.scopes ? { scopes: input.scopes } : {}),
    ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
    owner: input.owner,
    status: input.status,
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    ...(input.secretRef ? { secretRef: input.secretRef } : {}),
    revision: input.revision,
  } as unknown as JsonValue);
}

export function publicWorkspaceConnection(record: StoredWorkspaceConnection): WorkspaceConnectionRecord {
  const { encryptedSecret: _encrypted, ...rest } = record;
  return rest;
}

export function workspaceConnectionFingerprint(record: StoredWorkspaceConnection): string {
  return record.configFingerprint;
}

export interface WorkspaceConnectionActor {
  workspaceId: string;
  actor: string;
  /** Explicit permissions for this execution identity. Defaults: owner has manage+use, others use. */
  permissions?: WorkspaceConnectionPermission[];
}

export function connectionPermissionsFor(record: WorkspaceConnectionRecord, actor: WorkspaceConnectionActor): WorkspaceConnectionPermission[] {
  if (actor.permissions) return [...new Set(actor.permissions)].sort() as WorkspaceConnectionPermission[];
  return actor.actor === record.owner ? ["manage", "use"] : ["use"];
}

export function authorizeWorkspaceConnection(
  record: WorkspaceConnectionRecord,
  actor: WorkspaceConnectionActor,
  permission: WorkspaceConnectionPermission,
  now = new Date().toISOString(),
): void {
  if (record.workspaceId !== actor.workspaceId) {
    throw new WorkspaceConnectionError("CONNECTION_WORKSPACE_MISMATCH", `connection ${record.id} belongs to workspace ${record.workspaceId}`);
  }
  const permissions = connectionPermissionsFor(record, actor);
  if (!permissions.includes(permission)) {
    throw new WorkspaceConnectionError("CONNECTION_PERMISSION_DENIED", `actor ${actor.actor} lacks ${permission} permission on connection ${record.id}`);
  }
  if (permission === "use") {
    if (record.status === "revoked") {
      throw new WorkspaceConnectionError("CONNECTION_REVOKED", `connection ${record.id} is revoked`);
    }
    if (record.status === "expired" || (record.expiresAt && Date.parse(record.expiresAt) <= Date.parse(now))) {
      throw new WorkspaceConnectionError("CONNECTION_EXPIRED", `connection ${record.id} is expired`);
    }
    if (!record.hasSecret && record.authType !== "none") {
      throw new WorkspaceConnectionError("CONNECTION_SECRET_MISSING", `connection ${record.id} has no stored secret`);
    }
  }
}

export interface CreateWorkspaceConnectionInput {
  id?: string;
  workspaceId: string;
  name: string;
  kind: WorkspaceConnectionKind;
  service?: string;
  destination: string;
  authType?: WorkspaceConnectionAuthTypeInput;
  description?: string;
  accountId?: string;
  tenantId?: string;
  permittedResources?: string[];
  scopes?: string[];
  allowedTools?: string[];
  owner?: string;
  expiresAt?: string;
  secretRef?: string;
  secret?: string;
  apiKey?: string;
  token?: string;
  oauthToken?: string;
  metadata?: JsonObject;
  actor?: string;
  createdBy?: string;
  now?: string;
}

type WorkspaceConnectionAuthTypeInput = WorkspaceConnectionRecord["authType"];

function extractSecret(raw: Record<string, unknown>): string | undefined {
  const provided = [raw.secret, raw.apiKey, raw.token, raw.oauthToken, raw.secretValue].filter((value) => value !== undefined);
  if (provided.length > 1) {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", "provide the connection secret in only one field");
  }
  if (provided.length === 0) return undefined;
  if (typeof provided[0] !== "string" || !provided[0].trim()) {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", "connection secret must be a non-empty string");
  }
  return provided[0].trim();
}

function parseCommonInput(raw: unknown, defaultWorkspaceId?: string): {
  id?: string;
  workspaceId: string;
  name: string;
  kind: WorkspaceConnectionKind;
  service: string;
  destination: string;
  authType: WorkspaceConnectionRecord["authType"];
  description?: string;
  accountId?: string;
  tenantId?: string;
  permittedResources?: string[];
  scopes?: string[];
  allowedTools?: string[];
  owner?: string;
  expiresAt?: string;
  secretRef?: string;
  secret?: string;
  metadata?: JsonObject;
} {
  if (!isRecord(raw)) throw new WorkspaceConnectionError("CONNECTION_INVALID", "workspace connection must be an object");
  for (const key of Object.keys(raw)) {
    if (!CONNECTION_KEYS.has(key)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `unknown workspace connection field "${key}"`);
  }
  const idRaw = raw.id === undefined ? undefined : text(raw.id, "id");
  if (idRaw && !CONNECTION_ID_PATTERN.test(idRaw)) {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", "connection id must use lowercase letters, digits, dots, dashes, or underscores");
  }
  const workspaceId = text(raw.workspaceId, "workspaceId", false) ?? defaultWorkspaceId ?? "local";
  if (!WORKSPACE_PATTERN.test(workspaceId)) throw new WorkspaceConnectionError("CONNECTION_INVALID", "workspaceId has an invalid format");
  const name = text(raw.name, "name")!;
  const kind = String(raw.kind ?? "").trim() as WorkspaceConnectionKind;
  if (!KINDS.includes(kind)) {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", `connection kind must be one of ${KINDS.join(", ")}`);
  }
  const destination = normalizeConnectionDestination(text(raw.destination, "destination")!);
  const authTypeRaw = raw.authType === undefined ? undefined : String(raw.authType).trim();
  const defaultAuth = (kind === "mcp" || kind === "tool" || kind === "agent-server") ? "bearer" : "api-key";
  const authType = (authTypeRaw || defaultAuth) as WorkspaceConnectionRecord["authType"];
  if (!AUTH_TYPES.includes(authType)) {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", `authType must be one of ${AUTH_TYPES.join(", ")}`);
  }
  const service = text(raw.service, "service", false) ?? (() => {
    try { return new URL(destination).host; } catch { return kind; }
  })();
  const expiresAt = raw.expiresAt === undefined ? undefined : text(raw.expiresAt, "expiresAt")!;
  if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", "expiresAt must be an ISO timestamp");
  }
  const owner = text(raw.owner, "owner", false);
  const description = text(raw.description, "description", false);
  const accountId = text(raw.accountId, "accountId", false);
  const tenantId = text(raw.tenantId, "tenantId", false);
  const secret = extractSecret(raw);
  if (secret && hasInlineSecret(secret) && false) {
    // Raw secret values are intentionally accepted only in the encrypted vault path.
  }
  return {
    ...(idRaw ? { id: idRaw } : {}),
    workspaceId,
    name,
    kind,
    service,
    destination,
    authType,
    ...(description ? { description } : {}),
    ...(accountId ? { accountId } : {}),
    ...(tenantId ? { tenantId } : {}),
    permittedResources: stringList(raw.permittedResources, "permittedResources"),
    scopes: stringList(raw.scopes, "scopes"),
    allowedTools: stringList(raw.allowedTools, "allowedTools"),
    ...(owner ? { owner } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    secretRef: typeof raw.secretRef === "string" ? raw.secretRef.trim() : undefined,
    ...(secret ? { secret } : {}),
    metadata: assertMetadataSafe(raw.metadata),
  };
}

function appendAudit(
  store: EvalStore,
  input: {
    workspaceId: string;
    connectionId: string;
    action: WorkspaceConnectionAuditEvent["action"];
    actor: string;
    permissions?: WorkspaceConnectionPermission[];
    at: string;
    fingerprint?: string;
    detail?: JsonObject;
  },
): Promise<void> {
  return store.saveWorkspaceConnectionAudit({
    id: `audit-${randomUUID()}`,
    workspaceId: input.workspaceId,
    connectionId: input.connectionId,
    action: input.action,
    actor: input.actor,
    ...(input.permissions ? { actorPermissions: input.permissions } : {}),
    at: input.at,
    ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
  });
}

export async function createWorkspaceConnection(
  store: EvalStore,
  rawInput: unknown,
  options: { workspaceId?: string; actor?: string; now?: string } = {},
): Promise<{ record: WorkspaceConnectionRecord; audit: WorkspaceConnectionAuditEvent }> {
  const parsed = parseCommonInput(rawInput, options.workspaceId);
  if (options.workspaceId && parsed.workspaceId !== options.workspaceId) {
    throw new WorkspaceConnectionError("CONNECTION_WORKSPACE_MISMATCH", `connection workspace ${parsed.workspaceId} does not match ${options.workspaceId}`);
  }
  const existing = await store.listWorkspaceConnections({ workspaceId: parsed.workspaceId, includeAllStatuses: true });
  if (existing.some((entry) => entry.name.toLowerCase() === parsed.name.toLowerCase())) {
    throw new WorkspaceConnectionError("CONNECTION_NAME_CONFLICT", `a connection named "${parsed.name}" already exists in workspace ${parsed.workspaceId}`);
  }
  const id = parsed.id ?? `conn-${randomUUID().slice(0, 12)}`;
  if (await store.getWorkspaceConnection(id)) {
    throw new WorkspaceConnectionError("CONNECTION_EXISTS", `workspace connection already exists: ${id}`);
  }
  const actor = options.actor ?? parsed.owner ?? "local-owner";
  const owner = parsed.owner ?? actor;
  if (parsed.authType !== "none" && !parsed.secret) {
    throw new WorkspaceConnectionError("CONNECTION_SECRET_REQUIRED", `connection ${id} requires a secret for authType ${parsed.authType}`);
  }
  const now = options.now ?? new Date().toISOString();
  const encryptedSecret = parsed.secret ? encryptSecret(parsed.secret) : "";
  const secretRef = normalizeSecretRef(parsed.secretRef, id);
  const base = {
    workspaceId: parsed.workspaceId,
    id,
    name: parsed.name,
    kind: parsed.kind,
    service: parsed.service,
    destination: parsed.destination,
    authType: parsed.authType,
    ...(parsed.accountId ? { accountId: parsed.accountId } : {}),
    ...(parsed.tenantId ? { tenantId: parsed.tenantId } : {}),
    ...(parsed.permittedResources ? { permittedResources: parsed.permittedResources } : {}),
    ...(parsed.scopes ? { scopes: parsed.scopes } : {}),
    ...(parsed.allowedTools ? { allowedTools: parsed.allowedTools } : {}),
    owner,
    status: "active",
    ...(parsed.expiresAt ? { expiresAt: parsed.expiresAt } : {}),
    secretRef,
  };
  const record: StoredWorkspaceConnection = {
    schemaVersion: "1.0",
    ...base,
    status: "active",
    revision: 1,
    ...(parsed.description ? { description: parsed.description } : {}),
    health: { status: "unknown" },
    secretVersion: encryptedSecret ? 1 : 0,
    hasSecret: Boolean(encryptedSecret),
    maskedSecret: encryptedSecret ? maskedKeyFor(encryptedSecret) : null,
    configFingerprint: computeConfigFingerprint({ ...base, revision: 1 }),
    createdAt: now,
    updatedAt: now,
    ...(options.actor || parsed.owner ? { createdBy: actor } : {}),
    ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
    encryptedSecret,
  };
  await store.saveWorkspaceConnection(record);
  const audit: WorkspaceConnectionAuditEvent = {
    id: `audit-${randomUUID()}`,
    workspaceId: record.workspaceId,
    connectionId: record.id,
    action: "created",
    actor,
    actorPermissions: connectionPermissionsFor(record, { workspaceId: record.workspaceId, actor, permissions: ["manage", "use"] }),
    at: now,
    fingerprint: record.configFingerprint,
    detail: { kind: record.kind, service: record.service, authType: record.authType, secretVersion: record.secretVersion },
  };
  await store.saveWorkspaceConnectionAudit(audit);
  return { record: publicWorkspaceConnection(record), audit };
}

async function loadConnectionForActor(
  store: EvalStore,
  id: string,
  actor: WorkspaceConnectionActor,
  permission: WorkspaceConnectionPermission,
  now: string,
): Promise<StoredWorkspaceConnection> {
  const record = await store.getWorkspaceConnection(id);
  if (!record) throw new WorkspaceConnectionError("CONNECTION_NOT_FOUND", `workspace connection not found: ${id}`);
  try {
    authorizeWorkspaceConnection(publicWorkspaceConnection(record), actor, permission, now);
  } catch (error) {
    if (error instanceof WorkspaceConnectionError) {
      await appendAudit(store, {
        workspaceId: record.workspaceId,
        connectionId: record.id,
        action: "access_denied",
        actor: actor.actor,
        permissions: connectionPermissionsFor(publicWorkspaceConnection(record), actor),
        at: now,
        fingerprint: record.configFingerprint,
        detail: { permission, code: error.code },
      }).catch(() => undefined);
    }
    throw error;
  }
  return record;
}

export interface UpdateWorkspaceConnectionInput {
  name?: string;
  service?: string;
  destination?: string;
  authType?: WorkspaceConnectionRecord["authType"];
  description?: string;
  accountId?: string | null;
  tenantId?: string | null;
  permittedResources?: string[] | null;
  scopes?: string[] | null;
  allowedTools?: string[] | null;
  expiresAt?: string | null;
  secretRef?: string;
  metadata?: JsonObject | null;
  actor?: string;
  permissions?: WorkspaceConnectionPermission[];
  now?: string;
}

export async function updateWorkspaceConnection(
  store: EvalStore,
  id: string,
  input: UpdateWorkspaceConnectionInput,
  actor: WorkspaceConnectionActor,
): Promise<{ record: WorkspaceConnectionRecord; audit: WorkspaceConnectionAuditEvent }> {
  const now = input.now ?? new Date().toISOString();
  const existing = await loadConnectionForActor(store, id, actor, "manage", now);
  const allowed = new Set(["name", "service", "destination", "authType", "description", "accountId", "tenantId", "permittedResources", "scopes", "allowedTools", "expiresAt", "secretRef", "metadata", "actor", "permissions", "now"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `unknown workspace connection field "${key}"`);
  }
  const name = input.name !== undefined ? text(input.name, "name")! : existing.name;
  if (name.toLowerCase() !== existing.name.toLowerCase()) {
    const all = await store.listWorkspaceConnections({ workspaceId: existing.workspaceId, includeAllStatuses: true });
    if (all.some((entry) => entry.id !== id && entry.name.toLowerCase() === name.toLowerCase())) {
      throw new WorkspaceConnectionError("CONNECTION_NAME_CONFLICT", `a connection named "${name}" already exists`);
    }
  }
  const authType = input.authType ?? existing.authType;
  if (!AUTH_TYPES.includes(authType)) throw new WorkspaceConnectionError("CONNECTION_INVALID", "invalid authType");
  if (authType !== "none" && !existing.hasSecret) {
    throw new WorkspaceConnectionError("CONNECTION_SECRET_MISSING", "rotating authType requires a stored secret; rotate the secret after updating");
  }
  const service = input.service !== undefined ? text(input.service, "service")! : existing.service;
  const destination = input.destination !== undefined ? normalizeConnectionDestination(input.destination) : existing.destination;
  const description = input.description !== undefined ? text(input.description, "description", false) : existing.description;
  const accountId = input.accountId === null ? undefined : input.accountId !== undefined ? text(input.accountId, "accountId", false) : existing.accountId;
  const tenantId = input.tenantId === null ? undefined : input.tenantId !== undefined ? text(input.tenantId, "tenantId", false) : existing.tenantId;
  const permittedResources = input.permittedResources === null ? undefined : input.permittedResources !== undefined ? stringList(input.permittedResources, "permittedResources") : existing.permittedResources;
  const scopes = input.scopes === null ? undefined : input.scopes !== undefined ? stringList(input.scopes, "scopes") : existing.scopes;
  const allowedTools = input.allowedTools === null ? undefined : input.allowedTools !== undefined ? stringList(input.allowedTools, "allowedTools") : existing.allowedTools;
  const expiresAt = input.expiresAt === null ? undefined : input.expiresAt !== undefined ? text(input.expiresAt, "expiresAt", false) : existing.expiresAt;
  if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) throw new WorkspaceConnectionError("CONNECTION_INVALID", "expiresAt must be an ISO timestamp");
  const secretRef = input.secretRef !== undefined ? normalizeSecretRef(input.secretRef, id) : existing.secretRef;
  const metadata = input.metadata === null ? undefined : input.metadata !== undefined ? assertMetadataSafe(input.metadata) : existing.metadata;
  const revision = existing.revision + 1;
  const status: WorkspaceConnectionRecord["status"] = existing.status === "revoked" ? "revoked" : (expiresAt && Date.parse(expiresAt) <= Date.parse(now) ? "expired" : "active");
  const base = {
    workspaceId: existing.workspaceId,
    id: existing.id,
    name,
    kind: existing.kind,
    service,
    destination,
    authType,
    ...(accountId ? { accountId } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(permittedResources ? { permittedResources } : {}),
    ...(scopes ? { scopes } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    owner: existing.owner,
    status,
    ...(expiresAt ? { expiresAt } : {}),
    ...(secretRef ? { secretRef } : {}),
  };
  const record: StoredWorkspaceConnection = {
    ...existing,
    ...base,
    revision,
    ...(description ? { description } : {}),
    updatedAt: now,
    health: existing.destination !== destination || existing.scopes?.join(",") !== scopes?.join(",") || existing.allowedTools?.join(",") !== allowedTools?.join(",")
      ? { status: "unknown" }
      : existing.health,
    configFingerprint: computeConfigFingerprint({ ...base, revision }),
    ...(metadata ? { metadata } : {}),
  };
  if (!description) delete record.description;
  if (!metadata) delete record.metadata;
  if (!tenantId) delete record.tenantId;
  if (!accountId) delete record.accountId;
  await store.saveWorkspaceConnection(record);
  const audit: WorkspaceConnectionAuditEvent = {
    id: `audit-${randomUUID()}`,
    workspaceId: record.workspaceId,
    connectionId: record.id,
    action: "updated",
    actor: actor.actor,
    actorPermissions: connectionPermissionsFor(publicWorkspaceConnection(record), actor),
    at: now,
    fingerprint: record.configFingerprint,
    detail: { revision, fields: Object.keys(input).filter((key) => !["actor", "permissions", "now"].includes(key)).sort() },
  };
  await store.saveWorkspaceConnectionAudit(audit);
  return { record: publicWorkspaceConnection(record), audit };
}

export async function rotateWorkspaceConnectionSecret(
  store: EvalStore,
  id: string,
  input: { secret: string; actor: WorkspaceConnectionActor; now?: string },
): Promise<{ record: WorkspaceConnectionRecord; audit: WorkspaceConnectionAuditEvent }> {
  const now = input.now ?? new Date().toISOString();
  const existing = await loadConnectionForActor(store, id, input.actor, "manage", now);
  if (typeof input.secret !== "string" || !input.secret.trim()) {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", "rotation requires a non-empty secret value");
  }
  const encryptedSecret = encryptSecret(input.secret.trim());
  const revision = existing.revision + 1;
  const secretVersion = existing.secretVersion + 1;
  const record: StoredWorkspaceConnection = {
    ...existing,
    revision,
    encryptedSecret,
    secretVersion,
    hasSecret: true,
    maskedSecret: maskedKeyFor(encryptedSecret),
    status: existing.expiresAt && Date.parse(existing.expiresAt) <= Date.parse(now) ? "expired" : "active",
    health: { status: "unknown" },
    rotatedAt: now,
    updatedAt: now,
    configFingerprint: computeConfigFingerprint({ ...existing, revision }),
  };
  await store.saveWorkspaceConnection(record);
  const audit: WorkspaceConnectionAuditEvent = {
    id: `audit-${randomUUID()}`,
    workspaceId: record.workspaceId,
    connectionId: record.id,
    action: "secret_rotated",
    actor: input.actor.actor,
    actorPermissions: connectionPermissionsFor(publicWorkspaceConnection(record), input.actor),
    at: now,
    fingerprint: record.configFingerprint,
    detail: { revision, secretVersion },
  };
  await store.saveWorkspaceConnectionAudit(audit);
  return { record: publicWorkspaceConnection(record), audit };
}

export async function reauthorizeWorkspaceConnection(
  store: EvalStore,
  id: string,
  input: {
    actor: WorkspaceConnectionActor;
    secret?: string;
    scopes?: string[];
    expiresAt?: string | null;
    accountId?: string;
    tenantId?: string;
    now?: string;
  },
): Promise<{ record: WorkspaceConnectionRecord; audit: WorkspaceConnectionAuditEvent }> {
  const now = input.now ?? new Date().toISOString();
  const existing = await loadConnectionForActor(store, id, input.actor, "manage", now);
  if (input.secret !== undefined && (typeof input.secret !== "string" || !input.secret.trim())) {
    throw new WorkspaceConnectionError("CONNECTION_INVALID", "secret must be a non-empty string");
  }
  const secretChanged = Boolean(input.secret);
  const encryptedSecret = input.secret ? encryptSecret(input.secret.trim()) : existing.encryptedSecret;
  const secretVersion = secretChanged ? existing.secretVersion + 1 : existing.secretVersion;
  const scopes = input.scopes !== undefined ? stringList(input.scopes, "scopes") : existing.scopes;
  const expiresAt = input.expiresAt === null ? undefined : input.expiresAt !== undefined ? text(input.expiresAt, "expiresAt")! : existing.expiresAt;
  if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) throw new WorkspaceConnectionError("CONNECTION_INVALID", "expiresAt must be an ISO timestamp");
  const accountId = input.accountId !== undefined ? text(input.accountId, "accountId") : existing.accountId;
  const tenantId = input.tenantId !== undefined ? text(input.tenantId, "tenantId") : existing.tenantId;
  const revision = existing.revision + 1;
  const status: WorkspaceConnectionRecord["status"] = expiresAt && Date.parse(expiresAt) <= Date.parse(now) ? "expired" : "active";
  const base = {
    workspaceId: existing.workspaceId,
    id: existing.id,
    name: existing.name,
    kind: existing.kind,
    service: existing.service,
    destination: existing.destination,
    authType: existing.authType,
    ...(accountId ? { accountId } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(existing.permittedResources ? { permittedResources: existing.permittedResources } : {}),
    ...(scopes ? { scopes } : {}),
    ...(existing.allowedTools ? { allowedTools: existing.allowedTools } : {}),
    owner: existing.owner,
    status,
    ...(expiresAt ? { expiresAt } : {}),
    ...(existing.secretRef ? { secretRef: existing.secretRef } : {}),
  };
  const record: StoredWorkspaceConnection = {
    ...existing,
    ...base,
    revision,
    encryptedSecret,
    secretVersion,
    hasSecret: Boolean(encryptedSecret),
    maskedSecret: encryptedSecret ? maskedKeyFor(encryptedSecret) : null,
    status,
    health: { status: "unknown" },
    reauthorizedAt: now,
    ...(secretChanged ? { rotatedAt: now } : {}),
    updatedAt: now,
    configFingerprint: computeConfigFingerprint({ ...base, revision }),
  };
  if (!expiresAt) delete record.expiresAt;
  if (!accountId) delete record.accountId;
  if (!tenantId) delete record.tenantId;
  if (!scopes) delete record.scopes;
  await store.saveWorkspaceConnection(record);
  const audit: WorkspaceConnectionAuditEvent = {
    id: `audit-${randomUUID()}`,
    workspaceId: record.workspaceId,
    connectionId: record.id,
    action: "reauthorized",
    actor: input.actor.actor,
    actorPermissions: connectionPermissionsFor(publicWorkspaceConnection(record), input.actor),
    at: now,
    fingerprint: record.configFingerprint,
    detail: { revision, secretVersion, secretChanged },
  };
  await store.saveWorkspaceConnectionAudit(audit);
  return { record: publicWorkspaceConnection(record), audit };
}

export async function revokeWorkspaceConnection(
  store: EvalStore,
  id: string,
  input: { actor: WorkspaceConnectionActor; reason?: string; now?: string },
): Promise<{ record: WorkspaceConnectionRecord; audit: WorkspaceConnectionAuditEvent }> {
  const now = input.now ?? new Date().toISOString();
  const existing = await loadConnectionForActor(store, id, input.actor, "manage", now);
  if (existing.status === "revoked") {
    return {
      record: publicWorkspaceConnection(existing),
      audit: {
        id: `audit-${randomUUID()}`,
        workspaceId: existing.workspaceId,
        connectionId: existing.id,
        action: "revoked",
        actor: input.actor.actor,
        at: now,
        fingerprint: existing.configFingerprint,
        detail: { duplicate: true },
      },
    };
  }
  const revision = existing.revision + 1;
  const record: StoredWorkspaceConnection = {
    ...existing,
    revision,
    status: "revoked",
    encryptedSecret: "",
    hasSecret: false,
    maskedSecret: null,
    revokedAt: now,
    updatedAt: now,
    configFingerprint: computeConfigFingerprint({ ...existing, status: "revoked", revision }),
  };
  await store.saveWorkspaceConnection(record);
  const audit: WorkspaceConnectionAuditEvent = {
    id: `audit-${randomUUID()}`,
    workspaceId: record.workspaceId,
    connectionId: record.id,
    action: "revoked",
    actor: input.actor.actor,
    actorPermissions: connectionPermissionsFor(publicWorkspaceConnection(record), input.actor),
    at: now,
    fingerprint: record.configFingerprint,
    detail: { revision, ...(input.reason ? { reason: input.reason.trim().slice(0, 300) } : {}) },
  };
  await store.saveWorkspaceConnectionAudit(audit);
  return { record: publicWorkspaceConnection(record), audit };
}

function profileConnectionReferences(profile: StoredAgentProfile, connectionId: string): string[] {
  const refs: string[] = [];
  for (const requirement of profile.requires?.connections ?? []) {
    if (requirement.connectionRef === connectionId) refs.push(`requires.connections.${requirement.name}`);
  }
  for (const binding of profile.requires?.connectionBindings ?? []) {
    if (binding.connectionId === connectionId) refs.push(`requires.connectionBindings.${binding.requirement}`);
  }
  return refs;
}

function environmentConnectionReferences(definition: EvaluationEnvironmentDefinition, connectionId: string): string[] {
  const refs: string[] = [];
  if (definition.connectionRef === connectionId) refs.push("connectionRef");
  for (const tool of definition.policy?.tools ?? []) {
    if (tool.connectionRef === connectionId) refs.push(`policy.tools.${tool.name}`);
  }
  for (const binding of definition.policy?.connections ?? []) {
    if (binding.connectionRef === connectionId) refs.push(`policy.connections.${binding.requirement}`);
  }
  return refs;
}

export async function findWorkspaceConnectionDependencies(
  store: EvalStore,
  workspaceId: string,
  connectionId: string,
): Promise<WorkspaceConnectionDependency[]> {
  const dependencies: WorkspaceConnectionDependency[] = [];
  const environments = await store.listEvaluationEnvironments({ workspaceId, includeArchived: true, limit: 1000 });
  for (const record of environments) {
    for (const reference of environmentConnectionReferences(record.definition, connectionId)) {
      dependencies.push({
        type: "environment",
        id: record.id,
        revision: record.revision,
        workspaceId: record.workspaceId,
        reference,
      });
    }
  }
  const profiles = await store.listAgentProfiles();
  for (const profile of profiles) {
    const profileWorkspace = (profile.agent.metadata?.workspaceId as string | undefined) ?? workspaceId;
    const references = new Set(profileConnectionReferences(profile, connectionId));
    for (const requirement of profile.requires?.connections ?? []) {
      if (requirement.connectionRef === connectionId) continue;
      const mappedBy = environments.find((environment) =>
        environment.workspaceId === profileWorkspace
        && (environment.definition.policy?.connections ?? []).some((binding) =>
          binding.requirement === requirement.name && binding.connectionRef === connectionId));
      if (mappedBy) {
        references.add(`requires.connections.${requirement.name}`);
      }
    }
    for (const reference of [...references].sort()) {
      dependencies.push({
        type: "profile",
        id: profile.id,
        revision: profile.revision,
        workspaceId: profileWorkspace,
        reference,
      });
    }
  }
  const plans = await store.listRegressionPlans({ workspaceId, includeArchived: true, limit: 1000 });
  for (const planRecord of plans as RegressionPlanRecord[]) {
    if (!planRecord.plan.environment) continue;
    dependencyLoop: for (const environment of environments) {
      if (environment.id !== planRecord.plan.environment.id) continue;
      if (environmentConnectionReferences(environment.definition, connectionId).length > 0) {
        dependencies.push({
          type: "plan",
          id: planRecord.id,
          revision: planRecord.revision,
          workspaceId,
          reference: `environment.${environment.id}`,
          detail: "plan references an environment that depends on this connection",
        });
        break dependencyLoop;
      }
    }
  }
  return dependencies;
}

export async function deleteWorkspaceConnection(
  store: EvalStore,
  id: string,
  input: { actor: WorkspaceConnectionActor; force?: boolean; now?: string },
): Promise<{ deleted: boolean; dependencies: WorkspaceConnectionDependency[] }> {
  const now = input.now ?? new Date().toISOString();
  const existing = await loadConnectionForActor(store, id, input.actor, "manage", now);
  const dependencies = (await findWorkspaceConnectionDependencies(store, existing.workspaceId, id)).filter((entry) => entry.workspaceId === existing.workspaceId || entry.workspaceId === "local");
  if (dependencies.length > 0 && input.force !== true) {
    await appendAudit(store, {
      workspaceId: existing.workspaceId,
      connectionId: existing.id,
      action: "deletion_blocked",
      actor: input.actor.actor,
      at: now,
      fingerprint: existing.configFingerprint,
      detail: { dependencyCount: dependencies.length, dependencies: dependencies.slice(0, 20).map((entry) => `${entry.type}:${entry.id}:${entry.reference}`) },
    });
    throw new WorkspaceConnectionError(
      "CONNECTION_IN_USE",
      `connection ${id} is referenced by ${dependencies.length} profile/environment/plan dependency(ies); detach them first`,
      { dependencies },
    );
  }
  await store.deleteWorkspaceConnection(id);
  const audit: WorkspaceConnectionAuditEvent = {
    id: `audit-${randomUUID()}`,
    workspaceId: existing.workspaceId,
    connectionId: existing.id,
    action: "deleted",
    actor: input.actor.actor,
    actorPermissions: connectionPermissionsFor(publicWorkspaceConnection(existing), input.actor),
    at: now,
    fingerprint: existing.configFingerprint,
    detail: { forced: input.force === true, dependencyCount: dependencies.length },
  };
  await store.saveWorkspaceConnectionAudit(audit);
  return { deleted: true, dependencies };
}

export interface WorkspaceConnectionProbeInput {
  connection: WorkspaceConnectionRecord;
  secret: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}

export interface WorkspaceConnectionProbeOutput {
  checks: WorkspaceConnectionTestCheck[];
  observed: WorkspaceConnectionObservation;
  blockers?: string[];
}

export type WorkspaceConnectionProbe = (input: WorkspaceConnectionProbeInput) => Promise<WorkspaceConnectionProbeOutput>;

export interface TestWorkspaceConnectionOptions {
  actor: WorkspaceConnectionActor;
  fetchImpl?: typeof fetch;
  probe?: WorkspaceConnectionProbe;
  timeoutMs?: number;
  allowedDestinations?: string[];
  now?: string;
}

function authHeaders(connection: WorkspaceConnectionRecord, secret: string): Record<string, string> {
  if (connection.authType === "none") return {};
  if (connection.kind === "model-provider" || connection.kind === "web-search") {
    if (connection.service === "anthropic") return { "x-api-key": secret, "anthropic-version": "2023-06-01" };
    if (connection.service === "google") return { "x-goog-api-key": secret };
  }
  return { authorization: `Bearer ${secret}` };
}

function withAuthQuery(url: string, connection: WorkspaceConnectionRecord, secret: string): string {
  if ((connection.kind === "model-provider") && connection.service === "google" && secret) {
    const parsed = new URL(url);
    parsed.searchParams.set("key", secret);
    return parsed.toString();
  }
  return url;
}

function toolSchemaDigest(tools: Array<{ name: string; inputSchema?: unknown; inputSchemaDigest?: string }>): string {
  return sha256Json(tools
    .map((tool) => ({ name: tool.name, schema: tool.inputSchema ?? null, digest: tool.inputSchemaDigest ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name)) as unknown as JsonValue);
}

async function fetchJsonResponse(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; payload: unknown; text: string }> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new WorkspaceConnectionError("CONNECTION_UNREACHABLE", `destination unreachable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const raw = await response.text();
  let payload: unknown = undefined;
  if (raw) {
    try { payload = JSON.parse(raw); } catch { payload = undefined; }
  }
  return { ok: response.ok, status: response.status, payload, text: raw.slice(0, 500) };
}

function defaultProbeFor(connection: WorkspaceConnectionRecord, secret: string, fetchImpl: typeof fetch, timeoutMs: number): WorkspaceConnectionProbe {
  return async ({ connection: conn, secret: secretValue, fetchImpl: fetchCall, timeoutMs: timeout }) => {
    const checks: WorkspaceConnectionTestCheck[] = [];
    const blockers: string[] = [];
    const observed: WorkspaceConnectionObservation = { destination: conn.destination };
    const headers = authHeaders(conn, secretValue);
    if (conn.kind === "agent-server") {
      const health = await fetchJsonResponse(fetchCall, `${conn.destination}/health`, { headers }, timeout);
      const healthOk = health.ok;
      checks.push({ name: "health", ok: healthOk, detail: healthOk ? "agent server health ok" : `health returned HTTP ${health.status}` });
      if (!healthOk) blockers.push("destination_unhealthy");
      const me = await fetchJsonResponse(fetchCall, `${conn.destination}/v1/auth/me`, { headers }, timeout);
      const meObj = isRecord(me.payload) ? me.payload : {};
      const identityOk = me.ok;
      checks.push({ name: "identity", ok: identityOk, detail: identityOk ? `tenant ${String(meObj.tenantId ?? "unknown")} principal ${String(meObj.principalId ?? "unknown")}` : `identity returned HTTP ${me.status}` });
      if (!identityOk) blockers.push("identity_unverified");
      if (typeof meObj.tenantId === "string" && meObj.tenantId !== "unknown") observed.tenantId = meObj.tenantId;
      if (typeof meObj.principalId === "string" && meObj.principalId !== "unknown") observed.accountId = meObj.principalId;
      if (typeof meObj.serverVersion === "string") observed.serverVersion = meObj.serverVersion;
      if (Array.isArray(meObj.grants)) observed.grantedScopes = meObj.grants.map(String).sort();
      const agents = await fetchJsonResponse(fetchCall, `${conn.destination}/v1/agents`, { headers }, timeout);
      const agentsOk = agents.ok;
      checks.push({ name: "agents", ok: agentsOk, detail: agentsOk ? "agent list readable" : `agents returned HTTP ${agents.status}` });
      if (!agentsOk) blockers.push("destination_unverified");
      return { checks, observed, blockers };
    }
    if (conn.kind === "model-provider") {
      const endpoint = withAuthQuery(`${conn.destination}/models`, conn, secretValue);
      const response = await fetchJsonResponse(fetchCall, endpoint, { headers }, timeout);
      const payload = isRecord(response.payload) ? response.payload : {};
      const rows = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];
      observed.modelCount = rows.length;
      observed.statusCode = response.status;
      const ok = response.ok;
      checks.push({ name: "models", ok, detail: ok ? `model catalogue readable (${rows.length} models)` : `models returned HTTP ${response.status}` });
      if (!ok) blockers.push(response.status === 401 || response.status === 403 ? "authentication_failed" : "destination_unverified");
      return { checks, observed, blockers };
    }
    if (conn.kind === "web-search") {
      const probe = await probeWebSearch(conn, secretValue, fetchCall, timeout);
      checks.push(...probe.checks);
      blockers.push(...(probe.blockers ?? []));
      Object.assign(observed, probe.observed);
      return { checks, observed, blockers };
    }
    if (conn.kind === "mcp") {
      const response = await fetchJsonResponse(fetchCall, conn.destination, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }, timeout);
      const payload = isRecord(response.payload) ? response.payload : {};
      const result = isRecord(payload.result) ? payload.result : {};
      const tools = Array.isArray(result.tools)
        ? result.tools.map((tool) => {
            const entry = isRecord(tool) ? tool : {};
            const name = String(entry.name ?? "");
            const schema = entry.inputSchema ?? entry.input_schema ?? null;
            return {
              name,
              ...(schema !== null ? { inputSchemaDigest: sha256Json(schema as JsonValue) } : {}),
              schema,
            };
          }).filter((tool) => tool.name)
        : [];
      const ok = response.ok && Array.isArray(result.tools);
      checks.push({ name: "mcp_tools", ok, detail: ok ? `discovered ${tools.length} MCP tool(s)` : `MCP tools/list failed (HTTP ${response.status})` });
      if (!ok) blockers.push("mcp_discovery_failed");
      observed.statusCode = response.status;
      observed.tools = tools.map((tool) => ({ name: tool.name, ...(tool.inputSchemaDigest ? { inputSchemaDigest: tool.inputSchemaDigest } : {}) }));
      observed.toolSchemaDigest = toolSchemaDigest(tools);
      if (conn.allowedTools?.length) {
        const available = new Set(tools.map((tool) => tool.name));
        const missing = conn.allowedTools.filter((name) => !available.has(name));
        checks.push({ name: "mcp_allowed_tools", ok: missing.length === 0, detail: missing.length === 0 ? "all selected MCP tools are present" : `missing selected MCP tools: ${missing.join(", ")}` });
        if (missing.length) blockers.push("connection_tool_missing");
      }
      return { checks, observed, blockers };
    }
    const response = await fetchJsonResponse(fetchCall, conn.destination, { headers }, timeout);
    const ok = response.ok;
    checks.push({ name: "tool_endpoint", ok, detail: ok ? `tool endpoint reachable (HTTP ${response.status})` : `tool endpoint returned HTTP ${response.status}` });
    if (!ok) blockers.push(response.status === 401 || response.status === 403 ? "authentication_failed" : "destination_unverified");
    observed.statusCode = response.status;
    return { checks, observed, blockers };
  };
}

async function probeWebSearch(
  conn: WorkspaceConnectionRecord,
  secret: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<WorkspaceConnectionProbeOutput> {
  const headers = authHeaders(conn, secret);
  const service = conn.service.toLowerCase();
  const base = conn.destination.replace(/\/+$/, "");
  let url: string;
  let init: RequestInit;
  if (service === "brave") {
    url = `${base}/res/v1/web/search?q=Kasitek&count=1`;
    init = { headers: { ...headers, accept: "application/json", "x-subscription-token": secret } };
  } else if (service === "exa") {
    url = `${base}/search`;
    init = {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ query: "Kasitek", type: "auto", numResults: 1 }),
    };
  } else {
    url = `${base}/search`;
    init = {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ query: "Kasitek", search_depth: "basic", include_answer: false, max_results: 1 }),
    };
  }
  const response = await fetchJsonResponse(fetchImpl, url, init, timeoutMs);
  const payload = isRecord(response.payload) ? response.payload : {};
  const count = service === "brave"
    ? (isRecord(payload.web) && Array.isArray(payload.web.results) ? payload.web.results.length : 0)
    : (Array.isArray(payload.results) ? payload.results.length : 0);
  const ok = response.ok;
  return {
    checks: [{
      name: "web_search_probe",
      ok,
      detail: ok ? `read-only search probe succeeded (${count} result(s))` : `web search returned HTTP ${response.status}`,
    }],
    observed: { destination: conn.destination, statusCode: response.status, ...(service === "brave" ? {} : {}) },
    blockers: ok ? [] : [response.status === 401 || response.status === 403 ? "authentication_failed" : "destination_unverified"],
  };
}

export async function testWorkspaceConnection(
  store: EvalStore,
  id: string,
  options: TestWorkspaceConnectionOptions,
): Promise<WorkspaceConnectionTestResult> {
  const now = options.now ?? new Date().toISOString();
  const stored = await loadConnectionForActor(store, id, options.actor, "use", now);
  const connection = publicWorkspaceConnection(stored);
  const checks: WorkspaceConnectionTestCheck[] = [];
  const blockers: string[] = [];
  let observed: WorkspaceConnectionObservation = { destination: connection.destination };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new WorkspaceConnectionError("CONNECTION_PROBE_FAILED", "no fetch implementation available for connection test");

  let destinationHost = "";
  try { destinationHost = new URL(connection.destination).host.toLowerCase(); } catch { destinationHost = ""; }
  const allowedHosts = (options.allowedDestinations ?? []).map((entry) => entry.toLowerCase());
  const destinationAllowed = allowedHosts.length === 0 || allowedHosts.some((allowed) =>
    destinationHost === allowed || destinationHost.endsWith(`.${allowed}`));
  checks.push({
    name: "destination",
    ok: destinationAllowed && Boolean(destinationHost),
    detail: destinationAllowed ? `destination ${connection.destination} is approved` : `destination ${destinationHost || "(invalid)"} is not in the approved destination list`,
  });
  if (!destinationAllowed) blockers.push("connection_destination_not_allowed");

  let secret = "";
  if (connection.authType !== "none") {
    try {
      secret = decryptSecret(stored.encryptedSecret);
      checks.push({ name: "secret", ok: secret.length > 0, detail: "vault secret decrypted for probe" });
    } catch {
      checks.push({ name: "secret", ok: false, detail: "vault secret could not be decrypted" });
      blockers.push("connection_secret_unreadable");
    }
  } else {
    checks.push({ name: "secret", ok: true, detail: "connection uses no authentication" });
  }

  if (blockers.length === 0 || blockers.includes("connection_secret_unreadable")) {
    const probe = options.probe ?? defaultProbeFor(connection, secret, fetchImpl, options.timeoutMs ?? 15_000);
    try {
      const result = await probe({ connection, secret, fetchImpl, timeoutMs: options.timeoutMs ?? 15_000 });
      checks.push(...result.checks);
      blockers.push(...(result.blockers ?? []));
      observed = { ...observed, ...result.observed };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      checks.push({ name: "probe", ok: false, detail: message });
      blockers.push("connection_probe_failed");
    }
  }

  const accountCheck = !connection.accountId || !observed.accountId || connection.accountId === observed.accountId;
  checks.push({
    name: "account",
    ok: accountCheck,
    detail: accountCheck
      ? (connection.accountId ? `account ${connection.accountId} verified` : "account identity not asserted by destination")
      : `expected account ${connection.accountId} but destination reported ${observed.accountId}`,
  });
  if (!accountCheck) blockers.push("connection_account_mismatch");
  const tenantCheck = !connection.tenantId || !observed.tenantId || connection.tenantId === observed.tenantId;
  checks.push({
    name: "tenant",
    ok: tenantCheck,
    detail: tenantCheck
      ? (connection.tenantId ? `tenant ${connection.tenantId} verified` : "tenant identity not asserted by destination")
      : `expected tenant ${connection.tenantId} but destination reported ${observed.tenantId}`,
  });
  if (!tenantCheck) blockers.push("connection_tenant_mismatch");
  if (observed.destination && observed.destination.replace(/\/+$/, "") !== connection.destination.replace(/\/+$/, "")) {
    blockers.push("connection_destination_mismatch");
    checks.push({ name: "destination_identity", ok: false, detail: `probe contacted ${observed.destination}, not ${connection.destination}` });
  } else {
    checks.push({ name: "destination_identity", ok: true, detail: "probe contacted the approved destination" });
  }

  if (connection.scopes?.length) {
    const granted = observed.grantedScopes ?? observed.scopes;
    if (!granted) {
      checks.push({ name: "scopes", ok: false, detail: "destination did not report granted scopes; refusing to assume permissions" });
      blockers.push("connection_scope_unverified");
    } else {
      const missing = connection.scopes.filter((scope) => !granted.includes(scope));
      checks.push({
        name: "scopes",
        ok: missing.length === 0,
        detail: missing.length === 0 ? `all ${connection.scopes.length} required scope(s) granted` : `missing scopes: ${missing.join(", ")}`,
      });
      if (missing.length) blockers.push("connection_scope_missing");
      observed.scopes = granted.slice();
    }
  }
  if (connection.allowedTools?.length && connection.kind === "mcp") {
    const observedTools = new Set((observed.tools ?? []).map((tool) => tool.name));
    if (observedTools.size === 0) {
      checks.push({ name: "allowed_tools", ok: false, detail: "no MCP tools observed to verify the allowed tool selection" });
      blockers.push("connection_tool_missing");
    }
  }
  if (observed.tools?.length) observed.toolSchemaDigest = observed.toolSchemaDigest ?? toolSchemaDigest(observed.tools);

  const ok = blockers.length === 0 && checks.every((check) => check.ok);
  const testedAt = now;
  const fingerprint = sha256Json({
    connectionId: connection.id,
    configFingerprint: connection.configFingerprint,
    configRevision: connection.revision,
    secretVersion: connection.secretVersion,
    allowedTools: connection.allowedTools ?? [],
    accountId: observed.accountId ?? connection.accountId ?? null,
    tenantId: observed.tenantId ?? connection.tenantId ?? null,
    destination: axisDestination(connection.destination, observed.destination),
    scopes: observed.scopes ?? observed.grantedScopes ?? connection.scopes ?? [],
    toolSchemaDigest: observed.toolSchemaDigest ?? connection.toolSchemaDigest ?? null,
    serverVersion: observed.serverVersion ?? null,
  } as unknown as JsonValue);
  const health: WorkspaceConnectionHealth = ok
    ? { status: "ok", checkedAt: testedAt, message: "non-mutating connection probe succeeded" }
    : { status: "error", checkedAt: testedAt, message: blockers.join(", ") || "connection probe failed" };
  const saved: StoredWorkspaceConnection = {
    ...stored,
    health,
    lastTestedAt: testedAt,
    ...(observed.toolSchemaDigest ? { toolSchemaDigest: observed.toolSchemaDigest } : {}),
    ...(!ok ? { status: stored.status === "revoked" ? "revoked" : "error" } : { status: stored.status === "expired" ? "expired" : "active" }),
  };
  await store.saveWorkspaceConnection(saved);
  const audit: WorkspaceConnectionAuditEvent = {
    id: `audit-${randomUUID()}`,
    workspaceId: saved.workspaceId,
    connectionId: saved.id,
    action: "tested",
    actor: options.actor.actor,
    actorPermissions: connectionPermissionsFor(publicWorkspaceConnection(saved), options.actor),
    at: testedAt,
    fingerprint,
    detail: {
      ok,
      checks: checks.map((check) => ({ name: check.name, ok: check.ok })),
      blockers,
      ...(observed.toolSchemaDigest ? { toolSchemaDigest: observed.toolSchemaDigest } : {}),
      ...(observed.accountId ? { accountId: observed.accountId } : {}),
      ...(observed.tenantId ? { tenantId: observed.tenantId } : {}),
      ...(observed.serverVersion ? { serverVersion: observed.serverVersion } : {}),
    },
  };
  await store.saveWorkspaceConnectionAudit(audit);
  return {
    ok,
    connectionId: saved.id,
    workspaceId: saved.workspaceId,
    kind: saved.kind,
    checks,
    blockers,
    observed,
    fingerprint,
    testedAt,
  };
}

function axisDestination(configured: string, observed?: string): string {
  return observed ? observed.replace(/\/+$/, "") : configured.replace(/\/+$/, "");
}

export interface ResolveWorkspaceConnectionForExecutionInput {
  connectionId: string;
  actor: WorkspaceConnectionActor;
  requirement?: string;
  allowedTools?: string[];
  scopes?: string[];
  allowedDestinations?: string[];
  now?: string;
  /** When true (default), require a recent successful test before use. */
  requireTested?: boolean;
}

export interface ResolvedWorkspaceConnection {
  connection: WorkspaceConnectionRecord;
  /** Plaintext secret resolved on the authorised execution host only. Never serialize into evidence. */
  secret: string;
  fingerprint: string;
}

export async function resolveWorkspaceConnectionForExecution(
  store: EvalStore,
  input: ResolveWorkspaceConnectionForExecutionInput,
): Promise<ResolvedWorkspaceConnection> {
  const now = input.now ?? new Date().toISOString();
  const stored = await loadConnectionForActor(store, input.connectionId, input.actor, "use", now);
  const connection = publicWorkspaceConnection(stored);
  if (connection.status === "error" || connection.health.status === "error") {
    throw new WorkspaceConnectionError("CONNECTION_UNHEALTHY", `connection ${connection.id} last test failed: ${connection.health.message ?? "unknown error"}`);
  }
  if (input.requireTested !== false && connection.health.status !== "ok") {
    throw new WorkspaceConnectionError("CONNECTION_NOT_VERIFIED", `connection ${connection.id} has not passed a connection test; run the connection test before execution`);
  }
  if (input.scopes?.length) {
    const granted = new Set(connection.scopes ?? []);
    const missing = input.scopes.filter((scope) => !granted.has(scope));
    if (missing.length) {
      throw new WorkspaceConnectionError("CONNECTION_SCOPE_MISSING", `connection ${connection.id} lacks required scopes: ${missing.join(", ")}`, { blockers: ["connection_scope_missing"] });
    }
  }
  if (input.allowedTools?.length) {
    if (!connection.allowedTools?.length) {
      throw new WorkspaceConnectionError("CONNECTION_TOOLS_UNRESTRICTED", `connection ${connection.id} does not restrict allowed tools; least privilege cannot be proven`, { blockers: ["connection_tool_scope_missing"] });
    }
    const allowed = new Set(connection.allowedTools);
    const denied = input.allowedTools.filter((tool) => !allowed.has(tool));
    if (denied.length) {
      throw new WorkspaceConnectionError("CONNECTION_TOOL_NOT_ALLOWED", `connection ${connection.id} does not allow tools: ${denied.join(", ")}`, { blockers: ["connection_tool_not_allowed"] });
    }
  }
  if (input.allowedDestinations?.length) {
    const host = new URL(connection.destination).host.toLowerCase();
    const allowed = input.allowedDestinations.map((entry) => entry.toLowerCase());
    if (!allowed.some((entry) => host === entry || host.endsWith(`.${entry}`))) {
      throw new WorkspaceConnectionError("CONNECTION_DESTINATION_NOT_ALLOWED", `connection ${connection.id} destination ${host} is not approved for this environment`, { blockers: ["connection_destination_not_allowed"] });
    }
  }
  let secret = "";
  if (connection.authType !== "none") {
    try {
      secret = decryptSecret(stored.encryptedSecret);
    } catch {
      throw new WorkspaceConnectionError("CONNECTION_SECRET_UNREADABLE", `connection ${connection.id} secret could not be decrypted`);
    }
  }
  const fingerprint = sha256Json({
    connectionId: connection.id,
    configFingerprint: connection.configFingerprint,
    configRevision: connection.revision,
    secretVersion: connection.secretVersion,
    allowedTools: connection.allowedTools ?? [],
    scopes: connection.scopes ?? [],
    accountId: connection.accountId ?? null,
    tenantId: connection.tenantId ?? null,
    destination: connection.destination,
    toolSchemaDigest: connection.toolSchemaDigest ?? null,
  } as unknown as JsonValue);
  const updated: StoredWorkspaceConnection = { ...stored, lastUsedAt: now };
  await store.saveWorkspaceConnection(updated);
  await appendAudit(store, {
    workspaceId: connection.workspaceId,
    connectionId: connection.id,
    action: "used",
    actor: input.actor.actor,
    permissions: connectionPermissionsFor(connection, input.actor),
    at: now,
    fingerprint,
    detail: {
      ...(input.requirement ? { requirement: input.requirement } : {}),
      allowedTools: input.allowedTools ?? connection.allowedTools ?? [],
      configRevision: connection.revision,
      secretVersion: connection.secretVersion,
    },
  });
  return { connection, secret, fingerprint };
}

export interface ConnectionEvidenceSnapshot {
  connectionId: string;
  requirement?: string;
  kind?: WorkspaceConnectionKind;
  configFingerprint: string;
  configRevision: number;
  secretVersion: number;
  fingerprint: string;
  accountId?: string;
  tenantId?: string;
  destination?: string;
  scopes?: string[];
  allowedTools?: string[];
  toolSchemaDigest?: string;
}

export function connectionEvidenceSnapshot(input: {
  connection: WorkspaceConnectionRecord;
  resolution: ResolvedWorkspaceConnection;
  requirement?: string;
}): ConnectionEvidenceSnapshot {
  return {
    connectionId: input.connection.id,
    ...(input.requirement ? { requirement: input.requirement } : {}),
    kind: input.connection.kind,
    configFingerprint: input.connection.configFingerprint,
    configRevision: input.connection.revision,
    secretVersion: input.connection.secretVersion,
    fingerprint: input.resolution.fingerprint,
    ...(input.connection.accountId ? { accountId: input.connection.accountId } : {}),
    ...(input.connection.tenantId ? { tenantId: input.connection.tenantId } : {}),
    destination: input.connection.destination,
    ...(input.connection.scopes ? { scopes: input.connection.scopes } : {}),
    ...(input.connection.allowedTools ? { allowedTools: input.connection.allowedTools } : {}),
    ...(input.connection.toolSchemaDigest ? { toolSchemaDigest: input.connection.toolSchemaDigest } : {}),
  };
}

function driftPairKey(entry: ConnectionEvidenceSnapshot): string {
  return entry.requirement ? `req:${entry.requirement}` : `conn:${entry.connectionId}`;
}

export function detectConnectionDrift(
  baseline: ConnectionEvidenceSnapshot[],
  candidate: ConnectionEvidenceSnapshot[],
): WorkspaceConnectionDrift[] {
  const drifts: WorkspaceConnectionDrift[] = [];
  const baselineMap = new Map(baseline.map((entry) => [driftPairKey(entry), entry]));
  const candidateMap = new Map(candidate.map((entry) => [driftPairKey(entry), entry]));
  const keys = [...new Set([...baselineMap.keys(), ...candidateMap.keys()])].sort();
  const compare = (field: keyof ConnectionEvidenceSnapshot, label: string) => {
    for (const key of keys) {
      const left = baselineMap.get(key);
      const right = candidateMap.get(key);
      if (!left || !right) continue;
      const leftValue = JSON.stringify(left[field] ?? null);
      const rightValue = JSON.stringify(right[field] ?? null);
      if (leftValue !== rightValue) {
        drifts.push({
          field,
          baseline: leftValue,
          candidate: rightValue,
          message: `${label} drifted between comparison arms for ${key}`,
        });
      }
    }
  };
  compare("connectionId", "connection binding");
  compare("destination", "destination");
  compare("accountId", "account");
  compare("tenantId", "tenant");
  compare("scopes", "scopes");
  compare("allowedTools", "allowed tools");
  compare("toolSchemaDigest", "tool schema");
  compare("configFingerprint", "configuration revision");
  return drifts;
}

export function parseProfileConnectionRequirements(raw: unknown): {
  connections?: ProfileConnectionRequirement[];
  connectionBindings?: ProfileConnectionBinding[];
} {
  if (!isRecord(raw)) throw new WorkspaceConnectionError("CONNECTION_INVALID", "requires must be an object");
  const connectionsRaw = raw.connections;
  let connections: ProfileConnectionRequirement[] | undefined;
  if (connectionsRaw !== undefined) {
    if (!Array.isArray(connectionsRaw)) throw new WorkspaceConnectionError("CONNECTION_INVALID", "requires.connections must be an array");
    const seen = new Set<string>();
    connections = connectionsRaw.map((entry, index) => {
      if (!isRecord(entry)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `requires.connections[${index}] must be an object`);
      const allowedKeys = new Set(["name", "kind", "required", "connectionRef", "scopes", "allowedTools", "effect"]);
      for (const key of Object.keys(entry)) {
        if (!allowedKeys.has(key)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `unknown field "${key}" in requires.connections[${index}]`);
      }
      const name = text(entry.name, `requires.connections[${index}].name`)!;
      if (seen.has(name)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `duplicate connection requirement: ${name}`);
      seen.add(name);
      const kind = String(entry.kind ?? "").trim() as WorkspaceConnectionKind;
      if (!KINDS.includes(kind)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `requires.connections[${index}].kind must be one of ${KINDS.join(", ")}`);
      const connectionRef = text(entry.connectionRef, `requires.connections[${index}].connectionRef`, false);
      if (connectionRef && !CONNECTION_ID_PATTERN.test(connectionRef)) {
        throw new WorkspaceConnectionError("CONNECTION_INVALID", `requires.connections[${index}].connectionRef has an invalid format`);
      }
      if (entry.required !== undefined && typeof entry.required !== "boolean") throw new WorkspaceConnectionError("CONNECTION_INVALID", `requires.connections[${index}].required must be a boolean`);
      const effect = entry.effect === undefined ? undefined : String(entry.effect).trim();
      if (effect !== undefined && !["read", "write", "irreversible"].includes(effect)) {
        throw new WorkspaceConnectionError("CONNECTION_INVALID", `requires.connections[${index}].effect must be read, write or irreversible`);
      }
      return {
        name,
        kind,
        ...(entry.required === true ? { required: true } : {}),
        ...(connectionRef ? { connectionRef } : {}),
        ...(stringList(entry.scopes, `requires.connections[${index}].scopes`) ? { scopes: stringList(entry.scopes, `requires.connections[${index}].scopes`) } : {}),
        ...(stringList(entry.allowedTools, `requires.connections[${index}].allowedTools`) ? { allowedTools: stringList(entry.allowedTools, `requires.connections[${index}].allowedTools`) } : {}),
        ...(effect ? { effect: effect as ProfileConnectionRequirement["effect"] } : {}),
      };
    });
    if (connections.length === 0) connections = undefined;
  }
  const bindingsRaw = raw.connectionBindings;
  let connectionBindings: ProfileConnectionBinding[] | undefined;
  if (bindingsRaw !== undefined) {
    if (!Array.isArray(bindingsRaw)) throw new WorkspaceConnectionError("CONNECTION_INVALID", "requires.connectionBindings must be an array");
    connectionBindings = bindingsRaw.map((entry, index) => {
      if (!isRecord(entry)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `requires.connectionBindings[${index}] must be an object`);
      const requirement = text(entry.requirement, `requires.connectionBindings[${index}].requirement`)!;
      const connectionId = text(entry.connectionId, `requires.connectionBindings[${index}].connectionId`)!;
      if (!CONNECTION_ID_PATTERN.test(connectionId)) throw new WorkspaceConnectionError("CONNECTION_INVALID", `requires.connectionBindings[${index}].connectionId has an invalid format`);
      const allowedTools = stringList(entry.allowedTools, `requires.connectionBindings[${index}].allowedTools`);
      return { requirement, connectionId, ...(allowedTools ? { allowedTools } : {}) };
    });
    if (connectionBindings.length === 0) connectionBindings = undefined;
  }
  return {
    ...(connections ? { connections } : {}),
    ...(connectionBindings ? { connectionBindings } : {}),
  };
}

export type { WorkspaceConnectionTestResult };
