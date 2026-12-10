import { randomUUID } from "node:crypto";
import type { JsonObject, ToolConfigRecord, ToolKind } from "@kasitek/evals-contracts";
import { decryptSecret, encryptSecret, maskedKeyFor } from "./secrets.js";
import type { EvalStore } from "./store/types.js";

/**
 * Global tool catalog vault.
 *
 * A tool config is a reusable server tool definition (name, kind, input schema,
 * config template) plus named credentials encrypted at rest with the same
 * `EVALS_SECRETS_KEY` vault as provider keys. Profiles store only tool-config
 * ids; at deploy time the definition is pushed to the target server via
 * `POST /v1/tools` with `{{credentials.KEY}}` placeholders in the config
 * template replaced by the decrypted values. Plaintext credentials never appear
 * in profiles, bundles, exports, or logs from evals.
 */
export interface StoredToolConfig {
  id: string;
  name: string;
  kind: ToolKind;
  description: string;
  url: string;
  inputSchema: JsonObject;
  config: JsonObject;
  requiredGrants: string[];
  requiresApproval: boolean;
  timeoutMs?: number;
  encryptedCredentials: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

const TOOL_KINDS: ToolKind[] = ["echo", "http", "mcp", "custom"];
const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const CREDENTIAL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanToolName(name: string): string {
  const trimmed = name.trim();
  if (!TOOL_NAME_PATTERN.test(trimmed)) {
    throw new Error("tool name must start with a letter or digit and use letters, digits, dots, dashes, or underscores (max 80 chars)");
  }
  return trimmed;
}

function cleanKind(kind: string | undefined): ToolKind {
  const value = (kind ?? "custom").trim() || "custom";
  if (!TOOL_KINDS.includes(value as ToolKind)) {
    throw new Error(`tool kind must be one of: ${TOOL_KINDS.join(", ")}`);
  }
  return value as ToolKind;
}

function cleanJsonObject(value: unknown, label: string, fallback: JsonObject): JsonObject {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (!isJsonObject(parsed)) throw new Error(`tool ${label} must be a JSON object`);
      return parsed;
    } catch (error) {
      if (error instanceof Error && /must be a JSON object/.test(error.message)) throw error;
      throw new Error(`tool ${label} is not valid JSON`);
    }
  }
  if (!isJsonObject(value)) throw new Error(`tool ${label} must be a JSON object`);
  return value;
}

function cleanCredentialName(name: string): string {
  const trimmed = name.trim();
  if (!CREDENTIAL_NAME_PATTERN.test(trimmed)) {
    throw new Error(`invalid credential name: ${name}`);
  }
  return trimmed;
}

function encryptCredentials(credentials: Record<string, string> | undefined): Record<string, string> {
  const encrypted: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(credentials ?? {})) {
    const name = cleanCredentialName(rawName);
    if (value) encrypted[name] = encryptSecret(value);
  }
  return encrypted;
}

export function publicToolConfig(record: StoredToolConfig): ToolConfigRecord {
  const maskedCredentials: Record<string, string | null> = {};
  for (const [name, encrypted] of Object.entries(record.encryptedCredentials)) {
    maskedCredentials[name] = maskedKeyFor(encrypted);
  }
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    ...(record.description ? { description: record.description } : {}),
    ...(record.url ? { url: record.url } : {}),
    inputSchema: record.inputSchema,
    config: record.config,
    ...(record.requiredGrants.length ? { requiredGrants: record.requiredGrants } : {}),
    ...(record.requiresApproval ? { requiresApproval: true } : {}),
    ...(record.timeoutMs !== undefined ? { timeoutMs: record.timeoutMs } : {}),
    credentialNames: Object.keys(record.encryptedCredentials).sort(),
    maskedCredentials,
    hasCredentials: Object.keys(record.encryptedCredentials).length > 0,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export interface CreateToolConfigInput {
  name: string;
  kind?: string;
  description?: string;
  url?: string;
  inputSchema?: unknown;
  config?: unknown;
  requiredGrants?: string[];
  requiresApproval?: boolean;
  timeoutMs?: number;
  credentials?: Record<string, string>;
}

export interface UpdateToolConfigInput {
  name?: string;
  kind?: string;
  description?: string;
  url?: string;
  inputSchema?: unknown;
  config?: unknown;
  requiredGrants?: string[];
  requiresApproval?: boolean;
  timeoutMs?: number;
  /** Merged into the stored credentials; empty values keep the existing secret. */
  credentials?: Record<string, string>;
  /** Credential names to delete. */
  removedCredentials?: string[];
}

export async function createToolConfig(store: EvalStore, input: CreateToolConfigInput): Promise<StoredToolConfig> {
  const name = cleanToolName(input.name);
  const existing = await store.listToolConfigs();
  if (existing.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`tool config already exists: ${name}`);
  }
  const now = new Date().toISOString();
  const record: StoredToolConfig = {
    id: randomUUID(),
    name,
    kind: cleanKind(input.kind),
    description: input.description?.trim() ?? "",
    url: input.url?.trim() ?? "",
    inputSchema: cleanJsonObject(input.inputSchema, "inputSchema", { type: "object", properties: {} }),
    config: cleanJsonObject(input.config, "config", {}),
    requiredGrants: (input.requiredGrants ?? []).map((value) => value.trim()).filter(Boolean),
    requiresApproval: input.requiresApproval === true,
    ...(input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? { timeoutMs: Math.round(input.timeoutMs) } : {}),
    encryptedCredentials: encryptCredentials(input.credentials),
    createdAt: now,
    updatedAt: now,
  };
  await store.saveToolConfig(record);
  return record;
}

export async function updateToolConfig(
  store: EvalStore,
  id: string,
  input: UpdateToolConfigInput,
): Promise<StoredToolConfig> {
  const existing = await store.getToolConfig(id);
  if (!existing) throw new Error(`tool config not found: ${id}`);
  const name = input.name !== undefined ? cleanToolName(input.name) : existing.name;
  if (name.toLowerCase() !== existing.name.toLowerCase()) {
    const all = await store.listToolConfigs();
    if (all.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`tool config already exists: ${name}`);
    }
  }
  const encryptedCredentials = { ...existing.encryptedCredentials };
  for (const rawName of input.removedCredentials ?? []) {
    delete encryptedCredentials[cleanCredentialName(rawName)];
  }
  Object.assign(encryptedCredentials, encryptCredentials(input.credentials));
  const record: StoredToolConfig = {
    ...existing,
    name,
    kind: input.kind !== undefined ? cleanKind(input.kind) : existing.kind,
    description: input.description !== undefined ? input.description.trim() : existing.description,
    url: input.url !== undefined ? input.url.trim() : existing.url,
    inputSchema: input.inputSchema !== undefined ? cleanJsonObject(input.inputSchema, "inputSchema", existing.inputSchema) : existing.inputSchema,
    config: input.config !== undefined ? cleanJsonObject(input.config, "config", existing.config) : existing.config,
    requiredGrants: input.requiredGrants !== undefined ? input.requiredGrants.map((value) => value.trim()).filter(Boolean) : existing.requiredGrants,
    requiresApproval: input.requiresApproval !== undefined ? input.requiresApproval === true : existing.requiresApproval,
    timeoutMs: input.timeoutMs !== undefined
      ? (Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.round(input.timeoutMs) : undefined)
      : existing.timeoutMs,
    encryptedCredentials,
    updatedAt: new Date().toISOString(),
  };
  await store.saveToolConfig(record);
  return record;
}

export async function resolveToolConfigCredentials(
  store: EvalStore,
  id: string,
): Promise<(StoredToolConfig & { credentials: Record<string, string> }) | undefined> {
  const record = await store.getToolConfig(id);
  if (!record) return undefined;
  const credentials: Record<string, string> = {};
  for (const [name, encrypted] of Object.entries(record.encryptedCredentials)) {
    credentials[name] = decryptSecret(encrypted);
  }
  return { ...record, credentials };
}

/** Replace `{{credentials.KEY}}` placeholders in every string of a JSON value. */
export function substituteToolCredentials<T>(value: T, credentials: Record<string, string>, toolName: string): T {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*credentials\.([A-Za-z0-9][A-Za-z0-9._-]*)\s*\}\}/g, (_match, key: string) => {
      const secret = credentials[key];
      if (secret === undefined) {
        throw new Error(`tool ${toolName} requires credential ${key} which is not stored in the vault`);
      }
      return secret;
    }) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteToolCredentials(item, credentials, toolName)) as T;
  }
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = substituteToolCredentials(entry, credentials, toolName);
    }
    return result as T;
  }
  return value;
}

/**
 * Build the `POST /v1/tools` body for a resolved tool config, with vault
 * credentials substituted into the config template. Description and URL are
 * folded into `config` when the template does not set them (that is where the
 * agent server reads them for registered tools).
 */
export function materializeToolForServer(
  resolved: StoredToolConfig & { credentials: Record<string, string> },
): Record<string, unknown> {
  const config = substituteToolCredentials({ ...resolved.config }, resolved.credentials, resolved.name) as Record<string, unknown>;
  const url = resolved.url ? substituteToolCredentials(resolved.url, resolved.credentials, resolved.name) : "";
  if (url && config.url === undefined) config.url = url;
  if (resolved.description && config.description === undefined) config.description = resolved.description;
  const body: Record<string, unknown> = {
    name: resolved.name,
    kind: resolved.kind,
    inputSchema: resolved.inputSchema,
    config,
  };
  if (resolved.requiredGrants.length) body.requiredGrants = resolved.requiredGrants;
  if (resolved.requiresApproval) body.requiresApproval = true;
  if (resolved.timeoutMs !== undefined) body.timeoutMs = resolved.timeoutMs;
  return body;
}
