import { randomUUID } from "node:crypto";
import type {
  ProfileDeploymentRecord,
  StoredAgentProfile,
} from "@kasitek/evals-contracts";
import { AgentServerClient } from "./agent-server.js";
import type { ArtifactStore } from "./artifacts/types.js";
import { getConnection, type AgentConnection } from "./connections.js";
import type { RuntimeStartProgress } from "./managed-runtime.js";
import { deployAgentProfile, uploadKnowledgeDocuments, type AgentProfile, type ProfileApplicationResult } from "./profiles.js";
import { resolveProviderCredentials, resolveWebSearchCredential } from "./secrets.js";
import { ensureMcpConnectionOnServer, resolveCatalogueMcpToolOnServer, resolveMcpConnectionCredentials } from "./mcp-connections.js";
import { materializeToolForServer, resolveToolConfigCredentials } from "./tool-configs.js";
import type { EvalStore } from "./store/types.js";

export interface ProfileDeployCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ProfilePreflightResult {
  profileId: string;
  revision: number;
  contentHash: string;
  connectionId: string;
  checks: ProfileDeployCheck[];
  ok: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

type SlotToken = { kind: "key" | "index" | "name"; value: string };

function parseSlotTarget(target: string): SlotToken[] {
  const tokens: SlotToken[] = [];
  for (const match of target.matchAll(/([^.[\]]+)|\[([^\]]+)\]/g)) {
    if (match[1]) tokens.push({ kind: "key", value: match[1] });
    else {
      const raw = match[2]!.trim().replace(/^["']|["']$/g, "");
      tokens.push(/^\d+$/.test(raw) ? { kind: "index", value: raw } : { kind: "name", value: raw });
    }
  }
  return tokens;
}

/** Set `value` in a cloned config object at a credential slot’s target path. */
export function setSlotValue(root: Record<string, unknown>, target: string, value: string): void {
  const tokens = parseSlotTarget(target);
  if (tokens.length === 0) throw new Error(`invalid credential slot target: ${target}`);
  let current: unknown = root;
  tokens.forEach((token, index) => {
    const last = index === tokens.length - 1;
    const next = tokens[index + 1];
    const makeChild = (): unknown => (next?.kind === "index" || next?.kind === "name" ? [] : {});
    if (Array.isArray(current)) {
      let slotIndex: number;
      if (token.kind === "index") {
        slotIndex = Number(token.value);
      } else {
        slotIndex = current.findIndex(
          (item) => Boolean(item) && typeof item === "object" && textValue((item as Record<string, unknown>).name) === token.value,
        );
        if (slotIndex < 0) {
          current.push({ name: token.value });
          slotIndex = current.length - 1;
        }
      }
      while (current.length <= slotIndex) current.push({});
      if (last) {
        current[slotIndex] = value;
      } else {
        if (!current[slotIndex] || typeof current[slotIndex] !== "object") current[slotIndex] = makeChild();
        current = current[slotIndex];
      }
      return;
    }
    if (!current || typeof current !== "object") {
      throw new Error(`credential slot target is not settable: ${target}`);
    }
    const record = current as Record<string, unknown>;
    if (last) {
      record[token.value] = value;
    } else {
      if (!record[token.value] || typeof record[token.value] !== "object") record[token.value] = makeChild();
      current = record[token.value];
    }
  });
}

export function applyCredentialSlots(
  agent: Record<string, unknown>,
  slots: StoredAgentProfile["credentials"],
  credentials: Record<string, string> | undefined,
): Record<string, unknown> {
  const root: Record<string, unknown> = { agent };
  for (const slot of slots ?? []) {
    const value = credentials?.[slot.name];
    if (value !== undefined) setSlotValue(root, slot.target, value);
  }
  return agent;
}

export interface PreflightProfileDeployOptions {
  stored: StoredAgentProfile;
  connection: AgentConnection;
  artifacts: ArtifactStore;
  credentials?: Record<string, string>;
  client?: AgentServerClient;
  store?: EvalStore;
}

async function ensureProviderOnServer(
  client: AgentServerClient,
  vault: { preset: string; baseUrl: string; model: string; apiKey: string },
  profileModel: string,
): Promise<boolean> {
  let current: Record<string, unknown> | null = null;
  try {
    current = (await client.providerConfig()).provider;
  } catch {
    current = null;
  }
  if (current && String(current.provider) === vault.preset && current.hasApiKey !== false) return false;
  await client.saveProviderConfig({
    provider: vault.preset,
    baseUrl: vault.baseUrl,
    model: profileModel || vault.model,
    apiKey: vault.apiKey || undefined,
  });
  return true;
}


function webSearchActive(stored: StoredAgentProfile): boolean {
  return Boolean(
    stored.agent.webSearchProvider
    || (stored.agent.builtinTools ?? []).some((tool) => tool === "web_search" || tool === "web_fetch"),
  );
}

type WebSearchView = { settings: Record<string, unknown>; providers: Array<Record<string, unknown>> };

function webSearchViewOf(payload: Record<string, unknown>): WebSearchView {
  const settings = payload.settings && typeof payload.settings === "object" && !Array.isArray(payload.settings)
    ? payload.settings as Record<string, unknown>
    : payload;
  const providers = Array.isArray(payload.providers)
    ? payload.providers.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
    : [];
  return { settings, providers };
}

async function ensureWebSearchOnServer(
  client: AgentServerClient,
  providerId: string | undefined,
  vault: { apiKey: string; baseUrl: string } | undefined,
): Promise<void> {
  if (providerId && vault?.apiKey) {
    await client.saveWebSearch({
      provider: providerId,
      apiKey: vault.apiKey,
      ...(vault.baseUrl ? { baseUrl: vault.baseUrl } : {}),
      enabled: true,
    });
    return;
  }
  const view = webSearchViewOf(await client.webSearch());
  const target = providerId || textValue(view.settings.provider);
  const row = view.providers.find((item) => textValue(item.id) === target);
  if (!target || !row || row.hasApiKey !== true) {
    throw new Error(`web search provider ${target || "(none selected)"} has no API key on this server — add one in Settings -> Web search`);
  }
  if (providerId || view.settings.enabled !== true) {
    await client.saveWebSearch({ provider: target, enabled: true });
  }
}

export async function preflightProfileDeploy(options: PreflightProfileDeployOptions): Promise<ProfilePreflightResult> {
  const { stored, connection, artifacts, credentials } = options;
  const client = options.client ?? new AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
  const checks: ProfileDeployCheck[] = [];
  const push = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  try {
    const health = await client.health();
    push("server", health.ok, health.ok ? "server reachable" : "health check failed");
  } catch (error) {
    push("server", false, errorMessage(error));
  }

  try {
    const identity = await client.identity();
    push("identity", true, `${identity.tenantId} · ${identity.principalId} (${identity.role})`);
  } catch (error) {
    push("identity", false, errorMessage(error));
  }

  const vaultConfigId = stored.agent.model.providerConfigId;
  if (vaultConfigId && options.store) {
    const vault = await options.store.getProviderConfig(vaultConfigId).catch(() => undefined);
    push(
      "provider",
      Boolean(vault),
      vault
        ? `provider config ${vault.name} (${vault.preset}) in vault — will be configured on this server at deploy`
        : `provider config ${vaultConfigId} not found in vault — create it in Settings`,
    );
  } else try {
    const { provider: configured, presets } = await client.providerConfig();
    const wanted = stored.agent.model.provider;
    if (!configured) {
      push("provider", false, "no model provider configured on this server — configure one in Settings → Model provider");
    } else if (wanted && String(configured.provider) !== wanted) {
      push("provider", false, `provider mismatch: profile wants ${wanted}, server is configured for ${String(configured.provider)}`);
    } else {
      const preset = presets.find((item) => String(item.id) === String(configured.provider));
      const keyOk = configured.hasApiKey !== false || preset?.apiKeyOptional === true;
      push(
        "provider",
        keyOk,
        keyOk
          ? `provider ${String(configured.provider)} configured${configured.model ? ` · default model ${String(configured.model)}` : ""}`
          : `provider ${String(configured.provider)} has no API key saved — add one in Settings → Model provider`,
      );
    }
  } catch (error) {
    push("provider", false, errorMessage(error));
  }

  if (webSearchActive(stored)) {
    const wantedProvider = stored.agent.webSearchProvider;
    let pushed = false;
    if (wantedProvider && options.store) {
      const vault = await resolveWebSearchCredential(options.store, wantedProvider).catch(() => undefined);
      if (vault?.apiKey) {
        push("webSearch", true, `web search provider ${wantedProvider} key in vault — will be configured on this server at deploy`);
        pushed = true;
      }
    }
    if (!pushed) {
      try {
        const view = webSearchViewOf(await client.webSearch());
        const target = wantedProvider || textValue(view.settings.provider);
        const row = view.providers.find((item) => textValue(item.id) === target);
        const hasKey = row?.hasApiKey === true;
        const ok = Boolean(target) && hasKey && (wantedProvider ? true : view.settings.enabled === true);
        push(
          "webSearch",
          ok,
          ok
            ? wantedProvider
              ? `web search provider ${target} key saved on this server — will be enabled at deploy`
              : `web search enabled on this server via ${target}`
            : wantedProvider
              ? `web search provider ${wantedProvider} has no key in the vault or on this server — add one in Settings -> Web search`
              : "web search is not enabled with a key on this server — pick a provider in the profile or configure the server default",
        );
      } catch (error) {
        push("webSearch", false, `web search settings unavailable: ${errorMessage(error)}`);
      }
    }
  }

  const catalogToolNames = new Set<string>();
  for (const toolConfigId of stored.agent.toolConfigIds ?? []) {
    if (!options.store) {
      push(`toolConfig:${toolConfigId}`, false, `tool config ${toolConfigId} needs the vault store to verify — create it in Settings`);
      continue;
    }
    const tool = await options.store.getToolConfig(toolConfigId).catch(() => undefined);
    if (tool) catalogToolNames.add(tool.name);
    push(
      `toolConfig:${tool?.name ?? toolConfigId}`,
      Boolean(tool),
      tool
        ? `tool ${tool.name} (${tool.kind}) in vault — will be created on this server at deploy`
        : `tool config ${toolConfigId} not found in vault — create it in Settings`,
    );
  }

  for (const mcpConfigId of stored.agent.mcpConnectionConfigIds ?? []) {
    if (!options.store) {
      push(`mcpConnection:${mcpConfigId}`, false, `MCP connection ${mcpConfigId} needs the vault store to verify — create it in Settings`);
      continue;
    }
    const mcp = await options.store.getMcpConnectionConfig(mcpConfigId).catch(() => undefined);
    push(
      `mcpConnection:${mcp?.name ?? mcpConfigId}`,
      Boolean(mcp),
      mcp
        ? `MCP connection ${mcp.name} in vault — will be connected on this server at deploy`
        : `MCP connection ${mcpConfigId} not found in vault — create it in Settings`,
    );
  }

  for (const catalogueId of stored.agent.mcpCatalogueIds ?? []) {
    try {
      const connections = await client.mcpConnections();
      const connection = connections.find((row) => (textValue(row.catalogue_id) || textValue(row.catalogueId)) === catalogueId);
      const status = connection ? textValue(connection.status) : "";
      const ok = Boolean(connection) && status !== "needs_auth" && status !== "error" && status !== "disabled";
      push(
        `mcpCatalogue:${catalogueId}`,
        ok,
        ok
          ? `MCP catalogue connection ${catalogueId} present on this server (${status || "connected"})`
          : connection
            ? `MCP catalogue connection ${catalogueId} on this server is ${status || "not connected"} — finish connecting it in the agent server first`
            : `MCP catalogue connection ${catalogueId} is not connected on this server — connect it in the agent server first`,
      );
    } catch (error) {
      push(`mcpCatalogue:${catalogueId}`, false, `MCP connections unavailable: ${errorMessage(error)}`);
    }
  }

  for (const feature of stored.requires?.features ?? []) {
    try {
      if (feature === "knowledge_bases") {
        const bases = await client.knowledgeBases();
        push(`feature:${feature}`, true, `${bases.length} knowledge base(s)`);
      } else if (feature === "tools") {
        const tools = await client.tools();
        push(`feature:${feature}`, true, `${tools.length} tool(s)`);
      } else if (feature === "agents") {
        const agents = await client.agents();
        push(`feature:${feature}`, true, `${agents.length} agent(s)`);
      } else {
        push(`feature:${feature}`, false, `unknown feature requirement: ${feature}`);
      }
    } catch (error) {
      push(`feature:${feature}`, false, errorMessage(error));
    }
  }

  const toolRefs = (stored.requires?.toolRefs ?? []).filter((ref) => !catalogToolNames.has(ref));
  if (toolRefs.length > 0) {
    try {
      const tools = await client.tools();
      const available = new Set<string>();
      for (const tool of tools) {
        if (textValue(tool.id)) available.add(textValue(tool.id));
        if (textValue(tool.name)) available.add(textValue(tool.name));
      }
      const missing = toolRefs.filter((ref) => !available.has(ref));
      push("toolRefs", missing.length === 0, missing.length === 0 ? `all ${toolRefs.length} tool ref(s) found` : `missing: ${missing.join(", ")}`);
    } catch (error) {
      push("toolRefs", false, `tool catalog unavailable: ${errorMessage(error)}`);
    }
  }

  for (const slot of stored.credentials ?? []) {
    const supplied = Boolean(credentials?.[slot.name]?.trim());
    push(`credential:${slot.name}`, !slot.required || supplied, slot.required
      ? (supplied ? "value supplied" : "missing required credential")
      : (supplied ? "value supplied" : "optional, not supplied"));
  }

  for (const kb of stored.agent.knowledgeBases ?? []) {
    try {
      for (const doc of kb.documents) await artifacts.get(doc.artifactKey);
      push(`documents:${kb.name}`, true, `${kb.documents.length} document(s) present`);
    } catch (error) {
      push(`documents:${kb.name}`, false, errorMessage(error));
    }
  }

  return {
    profileId: stored.id,
    revision: stored.revision,
    contentHash: stored.contentHash,
    connectionId: connection.id,
    checks,
    ok: checks.every((check) => check.ok),
  };
}

export interface DeployStoredProfileOptions {
  connectionId: string;
  credentials?: Record<string, string>;
  connectionsPath?: string;
  client?: AgentServerClient;
  onProgress?: (event: RuntimeStartProgress) => void;
}

export interface DeployStoredProfileResult {
  deployment: ProfileDeploymentRecord;
  preflight: ProfilePreflightResult;
  result: ProfileApplicationResult;
}

export async function deployStoredProfile(
  store: EvalStore,
  artifacts: ArtifactStore,
  profileId: string,
  options: DeployStoredProfileOptions,
): Promise<DeployStoredProfileResult> {
  const startedAt = Date.now();
  let percent = 0;
  const emit = (phase: string, target: number, line?: string) => {
    percent = target >= 100 ? 100 : Math.max(percent, Math.min(99, target));
    options.onProgress?.({ phase, percent, ...(line ? { line } : {}), elapsedMs: Date.now() - startedAt });
  };

  const stored = await store.getAgentProfile(profileId);
  if (!stored) throw new Error(`agent profile not found: ${profileId}`);
  const connection = await getConnection(options.connectionId, options.connectionsPath);
  if (!connection) throw new Error("connection not found");
  const client = options.client ?? new AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });

  emit("Preflight", 10);
  const preflight = await preflightProfileDeploy({
    stored,
    connection,
    artifacts,
    credentials: options.credentials,
    client,
    store,
  });
  let saved = false;
  const saveFailed = async (message: string): Promise<ProfileDeploymentRecord> => {
    const record: ProfileDeploymentRecord = {
      id: randomUUID(),
      profileId: stored.id,
      revision: stored.revision,
      contentHash: stored.contentHash,
      connectionId: connection.id,
      agentId: "",
      status: "failed",
      error: message,
      deployedAt: new Date().toISOString(),
    };
    await store.saveProfileDeployment(record);
    saved = true;
    return record;
  };

  if (!preflight.ok) {
    const summary = preflight.checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`).join("; ");
    emit("Failed", percent, summary);
    await saveFailed(`deploy preflight failed: ${summary}`);
    throw new Error(`deploy preflight failed: ${summary}`);
  }

  try {
    if (stored.agent.model.providerConfigId) {
      const vault = await resolveProviderCredentials(store, stored.agent.model.providerConfigId);
      if (!vault) throw new Error(`provider config not found in vault: ${stored.agent.model.providerConfigId}`);
      emit("Configuring provider", 20, `Configuring ${vault.preset} on server`);
      const pushed = await ensureProviderOnServer(client, vault, stored.agent.model.model);
      emit("Configuring provider", 24, pushed ? `Configured ${vault.preset} on server` : `Provider ${vault.preset} already configured on server`);
    }
    if (webSearchActive(stored)) {
      const wantedProvider = stored.agent.webSearchProvider;
      emit("Configuring web search", 25, wantedProvider ? `Configuring ${wantedProvider} web search on server` : "Checking server web search");
      const vault = wantedProvider ? await resolveWebSearchCredential(store, wantedProvider).catch(() => undefined) : undefined;
      await ensureWebSearchOnServer(client, wantedProvider, vault);
      emit("Configuring web search", 26, "Web search configured on server");
    }
    const serverToolIds: string[] = [];
    const toolConfigIds = stored.agent.toolConfigIds ?? [];
    if (toolConfigIds.length > 0) {
      emit("Configuring tools", 26, `Creating ${toolConfigIds.length} tool(s) on server`);
      for (const toolConfigId of toolConfigIds) {
        const resolved = await resolveToolConfigCredentials(store, toolConfigId);
        if (!resolved) throw new Error(`tool config not found in vault: ${toolConfigId}`);
        const existing = (await client.tools()).find((item) => textValue(item.name) === resolved.name);
        let toolId = existing ? textValue(existing.id) : "";
        if (!toolId) {
          const created = await client.createTool(materializeToolForServer(resolved));
          toolId = textValue(created.id);
          if (!toolId) {
            const found = (await client.tools()).find((item) => textValue(item.name) === resolved.name);
            toolId = found ? textValue(found.id) : "";
          }
        }
        if (!toolId) throw new Error(`agent server did not return a tool id for ${resolved.name}`);
        serverToolIds.push(toolId);
      }
      emit("Configuring tools", 29, `Created ${serverToolIds.length} tool(s) on server`);
    }
    const mcpConnectionIds = stored.agent.mcpConnectionConfigIds ?? [];
    const mcpCatalogueIds = stored.agent.mcpCatalogueIds ?? [];
    if (mcpConnectionIds.length > 0 || mcpCatalogueIds.length > 0) {
      emit("Configuring MCP", 29, `Connecting ${mcpConnectionIds.length + mcpCatalogueIds.length} MCP connection(s) on server`);
      for (const mcpConfigId of mcpConnectionIds) {
        const resolved = await resolveMcpConnectionCredentials(store, mcpConfigId);
        if (!resolved) throw new Error(`MCP connection config not found in vault: ${mcpConfigId}`);
        serverToolIds.push(await ensureMcpConnectionOnServer(client, resolved));
      }
      for (const catalogueId of mcpCatalogueIds) {
        serverToolIds.push(await resolveCatalogueMcpToolOnServer(client, catalogueId));
      }
    }
    emit("Knowledge bases", 30);
    const knowledgeBaseIds: string[] = [];
    for (const kb of stored.agent.knowledgeBases ?? []) {
      const existing = (await client.knowledgeBases()).find((item) => textValue(item.name) === kb.name);
      const kbId = existing?.id ? textValue(existing.id) : textValue((await client.createKnowledgeBase(kb.name, kb.description ?? "")).id);
      if (!kbId) throw new Error(`agent server did not return a knowledge base id for ${kb.name}`);
      if (kb.documents.length > 0) {
        const documents = [];
        for (const doc of kb.documents) {
          documents.push({ filename: doc.name, bytes: await artifacts.get(doc.artifactKey) });
        }
        await uploadKnowledgeDocuments(client, kbId, documents);
        emit("Knowledge bases", 55, `Uploaded ${kb.documents.length} document(s) to ${kb.name}`);
      }
      knowledgeBaseIds.push(kbId);
    }

    emit("Deploying agent", 75);
    const agentClone = JSON.parse(JSON.stringify(stored.agent)) as Record<string, unknown>;
    applyCredentialSlots(agentClone, stored.credentials, options.credentials);
    delete agentClone.toolConfigIds;
    delete agentClone.mcpConnectionConfigIds;
    delete agentClone.mcpCatalogueIds;
    if (serverToolIds.length > 0) {
      const existingToolIds = Array.isArray(agentClone.toolIds) ? agentClone.toolIds.map(String).filter(Boolean) : [];
      agentClone.toolIds = [...existingToolIds, ...serverToolIds];
    }
    const profileForDeploy = {
      schemaVersion: "1.0",
      id: stored.id,
      title: stored.title,
      ...(stored.description ? { description: stored.description } : {}),
      agent: agentClone,
    } as unknown as AgentProfile;
    const result = await deployAgentProfile({
      client,
      connectionId: connection.id,
      profile: profileForDeploy,
      hash: stored.contentHash,
      knowledgeBaseIds,
    });

    const deployment: ProfileDeploymentRecord = {
      id: randomUUID(),
      profileId: stored.id,
      revision: stored.revision,
      contentHash: stored.contentHash,
      connectionId: connection.id,
      agentId: result.agentId,
      versionId: result.versionId,
      version: result.version,
      deploymentId: result.deploymentId,
      knowledgeBaseIds: result.knowledgeBaseIds,
      status: "deployed",
      deployedAt: new Date().toISOString(),
    };
    await store.saveProfileDeployment(deployment);
    saved = true;
    emit("Ready", 100);
    return { deployment, preflight, result };
  } catch (error) {
    const message = errorMessage(error);
    emit("Failed", percent, message);
    if (!saved) await saveFailed(message).catch(() => undefined);
    throw error;
  }
}
