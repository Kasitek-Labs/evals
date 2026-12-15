import type { StoredAgentProfile, ToolBinding } from "@kasitek/evals-contracts";
import { AgentServerClient } from "./agent-server.js";
import { getConnection, type AgentConnection } from "./connections.js";
import {
  canonicalJsonValue,
  destinationFacts,
  destinationFingerprint,
  normalizedUrlValue,
} from "./profile-inventory.js";
import { saveStoredProfileDraft, type StoredAgentProfileDraft } from "./profile-bundle.js";
import type { EvalStore } from "./store/types.js";

/**
 * Explicit admin-directed switching of vault tool profiles to server-owned
 * tools (AGT-17). A switch only records destination references after every
 * mapped target passes verification; it never creates tools on the
 * destination and never copies credentials. Re-running the same switch is
 * idempotent, and rollback refuses to overwrite newer profile edits.
 */
export interface ToolMappingInput {
  toolConfigId: string;
  destinationToolId: string;
}

export interface SwitchVerifiedToolsOptions {
  store: EvalStore;
  profileId: string;
  mappings: ToolMappingInput[];
  connection?: AgentConnection;
  connectionId?: string;
  connectionsPath?: string;
  client?: AgentServerClient;
  expectedTenantId?: string;
}

export interface SwitchVerifiedToolsResult {
  profile: StoredAgentProfile;
  bindings: ToolBinding[];
  createdRevision: boolean;
}

function draftFromStored(stored: StoredAgentProfile, toolBindings: ToolBinding[]): StoredAgentProfileDraft {
  return {
    id: stored.id,
    title: stored.title,
    ...(stored.description ? { description: stored.description } : {}),
    agent: {
      ...stored.agent,
      ...(toolBindings.length > 0 ? { toolBindings } : { toolBindings: undefined }),
    },
    ...(stored.credentials ? { credentials: stored.credentials } : {}),
    ...(stored.requires ? { requires: stored.requires } : {}),
  };
}

async function resolveClientAndTenant(
  options: SwitchVerifiedToolsOptions | RollbackToolBindingsOptions,
): Promise<{ client: AgentServerClient & { tools(): Promise<Array<Record<string, unknown>>>; identity(): Promise<{ tenantId: string }> }; expectedTenantId?: string }> {
  const connection =
    options.connection ??
    (options.connectionId ? await getConnection(options.connectionId, options.connectionsPath) : undefined);
  if (!connection && !options.client) throw new Error("switch requires a connection or a client");
  const client = (options.client ??
    new AgentServerClient({ baseUrl: connection!.baseUrl, apiKey: connection!.apiKey })) as never;
  return { client, expectedTenantId: options.expectedTenantId };
}

export async function switchVerifiedTools(
  options: SwitchVerifiedToolsOptions,
): Promise<SwitchVerifiedToolsResult> {
  if (!options.mappings.length) throw new Error("at least one tool mapping is required");
  const stored = await options.store.getAgentProfile(options.profileId);
  if (!stored) throw new Error(`agent profile not found: ${options.profileId}`);
  const { client, expectedTenantId } = await resolveClientAndTenant(options);

  let destinationRows: Array<Record<string, unknown>>;
  try {
    const identity = await client.identity();
    if (expectedTenantId !== undefined && identity.tenantId !== expectedTenantId) {
      throw new Error("destination tenant mismatch — bind tools on the intended destination server");
    }
    destinationRows = await client.tools();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("destination tenant mismatch")) throw error;
    throw new Error("destination server unavailable — profile unchanged");
  }
  const destinations = destinationRows.map((row) => destinationFacts(row));
  const byId = new Map(destinations.map((row) => [row.id, row]));

  // Verify every mapping before writing anything.
  const verified: Array<{ mapping: ToolMappingInput; destination: ReturnType<typeof destinationFacts> }> = [];
  for (const mapping of options.mappings) {
    const source = await options.store.getToolConfig(mapping.toolConfigId).catch(() => undefined);
    if (!source) {
      throw new Error(`tool config not found in vault: ${mapping.toolConfigId} — create it in Settings first`);
    }
    const destination = byId.get(mapping.destinationToolId);
    if (!destination) {
      throw new Error(
        `destination tool ${mapping.destinationToolId} not found on this server — set up the destination tool first, then re-run switch`,
      );
    }
    if (destination.name !== source.name) {
      throw new Error(`destination tool name mismatch for ${source.name} — select the matching destination tool`);
    }
    if (destination.kind && destination.kind !== source.kind) {
      throw new Error(`destination kind differs for ${source.name}`);
    }
    if (canonicalJsonValue(destination.schema) !== canonicalJsonValue(source.inputSchema)) {
      throw new Error(`destination schema differs for ${source.name} — refusing to switch`);
    }
    const sourceUrl = normalizedUrlValue(source.url);
    if (sourceUrl && destination.url && sourceUrl !== destination.url) {
      throw new Error(`destination origin differs for ${source.name} — refusing to switch`);
    }
    const sourceHasCredentials = Object.keys(source.encryptedCredentials).length > 0;
    if (sourceHasCredentials !== destination.hasCredentialBinding) {
      throw new Error(`credential binding differs for ${source.name} — bind credentials on the destination tool first`);
    }
    verified.push({ mapping, destination });
  }

  const now = new Date().toISOString();
  const existing = new Map((stored.agent.toolBindings ?? []).map((entry) => [entry.toolConfigId, entry]));
  const merged = new Map(existing);
  for (const { mapping, destination } of verified) {
    const fp = destinationFingerprint(destination);
    const previous = existing.get(mapping.toolConfigId);
    if (previous && previous.destinationToolId === mapping.destinationToolId && previous.destinationFingerprint === fp) {
      merged.set(mapping.toolConfigId, previous);
      continue;
    }
    merged.set(mapping.toolConfigId, {
      toolConfigId: mapping.toolConfigId,
      destinationToolId: mapping.destinationToolId,
      destinationFingerprint: fp,
      state: "switched",
      ...(previous
        ? {
            previousDestinationToolId: previous.destinationToolId,
            previousDestinationFingerprint: previous.destinationFingerprint,
          }
        : {}),
      switchedRevision: stored.revision + 1,
      mappedAt: now,
    });
  }
  const bindings = [...merged.values()].sort((a, b) => a.toolConfigId.localeCompare(b.toolConfigId));
  const saved = await saveStoredProfileDraft(options.store, draftFromStored(stored, bindings));
  return { profile: saved.profile, bindings: saved.profile.agent.toolBindings ?? [], createdRevision: saved.createdRevision };
}

export interface RollbackToolBindingsOptions {
  store: EvalStore;
  profileId: string;
  toolConfigIds?: string[];
  connection?: AgentConnection;
  connectionId?: string;
  connectionsPath?: string;
  client?: AgentServerClient;
  expectedTenantId?: string;
}

export async function rollbackToolBindings(
  options: RollbackToolBindingsOptions,
): Promise<{ profile: StoredAgentProfile; bindings: ToolBinding[] }> {
  const stored = await options.store.getAgentProfile(options.profileId);
  if (!stored) throw new Error(`agent profile not found: ${options.profileId}`);
  const current = stored.agent.toolBindings ?? [];
  const targets = options.toolConfigIds?.length
    ? current.filter((entry) => options.toolConfigIds!.includes(entry.toolConfigId))
    : current;
  if (targets.length === 0) throw new Error("no switched tool bindings to roll back");
  for (const entry of targets) {
    if (entry.switchedRevision !== undefined && entry.switchedRevision !== stored.revision) {
      throw new Error(
        `profile changed since switch (revision ${stored.revision}); refusing rollback that would overwrite newer edits`,
      );
    }
  }
  const next = new Map(current.map((entry) => [entry.toolConfigId, entry]));
  for (const entry of targets) {
    if (entry.previousDestinationToolId) {
      next.set(entry.toolConfigId, {
        toolConfigId: entry.toolConfigId,
        destinationToolId: entry.previousDestinationToolId,
        destinationFingerprint: entry.previousDestinationFingerprint ?? entry.destinationFingerprint,
        state: "verified",
      });
    } else {
      next.delete(entry.toolConfigId);
    }
  }
  const bindings = [...next.values()].sort((a, b) => a.toolConfigId.localeCompare(b.toolConfigId));
  const saved = await saveStoredProfileDraft(options.store, draftFromStored(stored, bindings));
  return { profile: saved.profile, bindings: saved.profile.agent.toolBindings ?? [] };
}
