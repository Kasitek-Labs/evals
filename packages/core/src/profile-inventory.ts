import { createHash } from "node:crypto";
import { AgentServerClient } from "./agent-server.js";
import { getConnection, type AgentConnection } from "./connections.js";
import type { EvalStore } from "./store/types.js";
import type { StoredToolConfig } from "./tool-configs.js";

/**
 * Dry-run inventory of legacy vault tool profiles against a destination
 * Agents server (AGT-16). Resolution is metadata-only: vault credentials are
 * never decrypted, no tool is created, and profiles are never modified.
 * Reports contain references and safe fingerprints only.
 */
export type ToolProfileInventoryState = "matched" | "missing" | "incompatible" | "ambiguous";

export interface ToolProfileInventoryEntry {
  profileId: string;
  profileRevision: number;
  toolConfigId: string;
  toolName?: string;
  kind?: string;
  state: ToolProfileInventoryState;
  reason: string;
  sourceFingerprint: string;
  destinationToolId?: string;
  destinationFingerprint?: string;
}

export interface ToolProfileInventoryReport {
  connectionId: string;
  destinationTenantId?: string;
  destinationAvailable: boolean;
  generatedAt: string;
  reportDigest: string;
  summary: { total: number; matched: number; missing: number; incompatible: number; ambiguous: number };
  entries: ToolProfileInventoryEntry[];
}

export interface InventoryToolProfilesOptions {
  store: EvalStore;
  connection?: AgentConnection;
  connectionId?: string;
  connectionsPath?: string;
  client?: AgentServerClient;
  profileId?: string;
  expectedTenantId?: string;
}

export function canonicalJsonValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonValue(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonValue(record[key])}`).join(",")}}`;
}

export function toolFingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJsonValue(value)).digest("hex");
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Origin + path only: credentials, query and fragment never enter fingerprints. */
export function normalizedUrlValue(raw: unknown): string {
  const text = textValue(raw).trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    return `${url.origin}${url.pathname}`;
  } catch {
    return text.split("?")[0]!.split("#")[0]!;
  }
}

function sourceFingerprint(tool: StoredToolConfig): string {
  return toolFingerprint({
    name: tool.name,
    kind: tool.kind,
    inputSchema: tool.inputSchema,
    url: normalizedUrlValue(tool.url),
    requiredGrants: [...tool.requiredGrants].sort(),
    credentialNames: Object.keys(tool.encryptedCredentials).sort(),
  });
}

export function destinationFacts(row: Record<string, unknown>) {
  const config = recordValue(row.config);
  const schema = row.schema ?? row.inputSchema ?? { type: "object", properties: {} };
  const url = normalizedUrlValue(row.url ?? config.url);
  const hasCredentialBinding = Boolean(
    textValue(config.secretRef) || textValue(config.authToken) || textValue(config.signingSecretRef),
  );
  return {
    id: textValue(row.id),
    name: textValue(row.name),
    kind: textValue(row.kind),
    schema,
    url,
    hasCredentialBinding,
  };
}

export function destinationFingerprint(facts: ReturnType<typeof destinationFacts>): string {
  return toolFingerprint({
    name: facts.name,
    kind: facts.kind || null,
    schema: facts.schema,
    url: facts.url,
    hasCredentialBinding: facts.hasCredentialBinding,
  });
}

export async function inventoryToolProfiles(
  options: InventoryToolProfilesOptions,
): Promise<ToolProfileInventoryReport> {
  const connection =
    options.connection ??
    (options.connectionId
      ? await getConnection(options.connectionId, options.connectionsPath)
      : undefined);
  if (!connection && !options.client) {
    throw new Error("inventory requires a connection or a client");
  }
  const client =
    options.client ??
    new AgentServerClient({ baseUrl: connection!.baseUrl, apiKey: connection!.apiKey });

  const single = options.profileId ? await options.store.getAgentProfile(options.profileId) : undefined;
  const profiles = options.profileId
    ? (single ? [single] : [])
    : [...(await options.store.listAgentProfiles())].sort((a, b) => a.id.localeCompare(b.id));
  if (options.profileId && profiles.length === 0) {
    throw new Error(`agent profile not found: ${options.profileId}`);
  }

  let destinationAvailable = true;
  let destinationTenantId: string | undefined;
  let destinationTools: Array<ReturnType<typeof destinationFacts>> = [];
  try {
    const identity = await client.identity();
    destinationTenantId = identity.tenantId;
    const rows = await client.tools();
    destinationTools = rows.map((row) => destinationFacts(recordValue(row)));
  } catch {
    destinationAvailable = false;
    destinationTools = [];
  }
  const tenantMismatch =
    destinationAvailable &&
    options.expectedTenantId !== undefined &&
    destinationTenantId !== options.expectedTenantId;

  const byName = new Map<string, Array<ReturnType<typeof destinationFacts>>>();
  for (const tool of destinationTools) {
    const list = byName.get(tool.name) ?? [];
    list.push(tool);
    byName.set(tool.name, list);
  }

  const entries: ToolProfileInventoryEntry[] = [];
  for (const profile of profiles) {
    for (const toolConfigId of profile.agent.toolConfigIds ?? []) {
      const source = await options.store.getToolConfig(toolConfigId).catch(() => undefined);
      if (!source) {
        entries.push({
          profileId: profile.id,
          profileRevision: profile.revision,
          toolConfigId,
          state: "missing",
          reason: "tool config not found in vault",
          sourceFingerprint: toolFingerprint({ toolConfigId }),
        });
        continue;
      }
      const base: Omit<ToolProfileInventoryEntry, "state" | "reason" | "destinationToolId" | "destinationFingerprint"> = {
        profileId: profile.id,
        profileRevision: profile.revision,
        toolConfigId,
        toolName: source.name,
        kind: source.kind,
        sourceFingerprint: sourceFingerprint(source),
      };
      if (!destinationAvailable) {
        entries.push({ ...base, state: "incompatible", reason: "destination unavailable" });
        continue;
      }
      if (tenantMismatch) {
        entries.push({ ...base, state: "incompatible", reason: "destination tenant mismatch" });
        continue;
      }
      const matches = byName.get(source.name) ?? [];
      if (matches.length === 0) {
        entries.push({ ...base, state: "missing", reason: "no destination tool with this name" });
        continue;
      }
      if (matches.length > 1) {
        entries.push({
          ...base,
          state: "ambiguous",
          reason: "multiple destination tools share this name",
        });
        continue;
      }
      const destination = matches[0]!;
      const withDestination = {
        destinationToolId: destination.id || undefined,
        destinationFingerprint: destinationFingerprint(destination),
      };
      if (destination.kind && destination.kind !== source.kind) {
        entries.push({ ...base, ...withDestination, state: "incompatible", reason: "destination kind differs" });
        continue;
      }
      if (canonicalJsonValue(destination.schema) !== canonicalJsonValue(source.inputSchema)) {
        entries.push({ ...base, ...withDestination, state: "incompatible", reason: "destination schema differs" });
        continue;
      }
      const sourceUrl = normalizedUrlValue(source.url);
      if (sourceUrl && destination.url && sourceUrl !== destination.url) {
        entries.push({ ...base, ...withDestination, state: "incompatible", reason: "destination origin differs" });
        continue;
      }
      const sourceHasCredentials = Object.keys(source.encryptedCredentials).length > 0;
      if (sourceHasCredentials !== destination.hasCredentialBinding) {
        entries.push({
          ...base,
          ...withDestination,
          state: "incompatible",
          reason: "credential binding differs",
        });
        continue;
      }
      entries.push({
        ...base,
        ...withDestination,
        state: "matched",
        reason: "destination tool matches source schema and credential binding",
      });
    }
  }

  const reportDigest = toolFingerprint(entries);
  return {
    connectionId: connection?.id ?? options.connectionId ?? "provided-client",
    ...(destinationTenantId ? { destinationTenantId } : {}),
    destinationAvailable,
    generatedAt: new Date().toISOString(),
    reportDigest,
    summary: {
      total: entries.length,
      matched: entries.filter((entry) => entry.state === "matched").length,
      missing: entries.filter((entry) => entry.state === "missing").length,
      incompatible: entries.filter((entry) => entry.state === "incompatible").length,
      ambiguous: entries.filter((entry) => entry.state === "ambiguous").length,
    },
    entries,
  };
}
