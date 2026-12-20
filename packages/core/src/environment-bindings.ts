import type {
  EnvironmentDerivedScope,
  EvaluationEnvironmentHostBinding,
  EvaluationEnvironmentRecord,
  JsonObject,
  StoredAgentProfile,
  TestAccountBinding,
} from "@kasitek/evals-contracts";
import type { AgentServerClient } from "./agent-server.js";
import type { TestAccountRequirementInput } from "./environment-scope.js";
import { ensureMcpConnectionOnServer } from "./mcp-connections.js";
import { isWebSearchProviderId } from "./secrets.js";
import {
  materializeToolForServer,
  resolveToolConfigCredentials,
} from "./tool-configs.js";
import type { EvalStore } from "./store/types.js";
import type { StoredWorkspaceConnection } from "./workspace-connections.js";

export class EnvironmentBindingError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "EnvironmentBindingError";
  }
}

export interface DeriveTestAccountRequirementsInput {
  profile: StoredAgentProfile;
  environment: EvaluationEnvironmentRecord;
  binding?: EvaluationEnvironmentHostBinding;
}

export interface DerivedTestAccountRequirements {
  requirements: TestAccountRequirementInput[];
  /** Required logical profile requirements that have no approved connection mapping. */
  missingRequired: string[];
}

function isWriteEffect(effect: TestAccountRequirementInput["effect"]): boolean {
  return effect === "write" || effect === "irreversible";
}

function mergeAllowed(left?: string[], right?: string[]): string[] | undefined {
  const values = [...new Set([...(left ?? []), ...(right ?? [])].map((entry) => entry.trim()).filter(Boolean))].sort();
  return values.length ? values : undefined;
}

/**
 * Derive the test-account bindings a trial needs before profile deployment.
 * Resolution order matches offline preview so an environment-backed plan can
 * never prepare a different connection than the one preview approved.
 */
export function deriveTestAccountRequirements(input: DeriveTestAccountRequirementsInput): DerivedTestAccountRequirements {
  const definition = input.environment.definition;
  const policyBindings = new Map((definition.policy?.connections ?? []).map((entry) => [entry.requirement, entry]));
  const profileBindings = new Map((input.profile.requires?.connectionBindings ?? []).map((entry) => [entry.requirement, entry]));
  const requirements = new Map<string, TestAccountRequirementInput>();
  const missingRequired: string[] = [];

  const put = (entry: TestAccountRequirementInput, options: { override?: boolean } = {}) => {
    const existing = requirements.get(entry.requirement);
    if (!existing) {
      requirements.set(entry.requirement, {
        ...entry,
        ...(entry.scopes?.length ? { scopes: mergeAllowed(entry.scopes) } : {}),
        ...(entry.allowedTools?.length ? { allowedTools: mergeAllowed(entry.allowedTools) } : {}),
      });
      return;
    }
    if (existing.connectionId !== entry.connectionId) {
      if (options.override) {
        requirements.set(entry.requirement, entry);
        return;
      }
      throw new EnvironmentBindingError(
        `logical requirement ${entry.requirement} resolves to conflicting connections ${existing.connectionId} and ${entry.connectionId}`,
        "ENV_TEST_ACCOUNT_CONFLICT",
      );
    }
    const scopes = mergeAllowed(existing.scopes, entry.scopes);
    const allowedTools = mergeAllowed(existing.allowedTools, entry.allowedTools);
    requirements.set(entry.requirement, {
      ...existing,
      ...(scopes ? { scopes } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(entry.effect ? { effect: existing.effect === "irreversible" || entry.effect === "irreversible" ? "irreversible" : existing.effect === "write" || entry.effect === "write" ? "write" : entry.effect } : {}),
      ...(entry.approvedForTest === true ? { approvedForTest: true } : {}),
    });
  };

  // Profile logical requirements (including provider, web search, API tool and MCP).
  for (const requirement of input.profile.requires?.connections ?? []) {
    const envBinding = policyBindings.get(requirement.name);
    const hostMapping = input.binding?.connectionMappings?.[requirement.name];
    const profileBinding = profileBindings.get(requirement.name);
    const chosen = hostMapping
      ?? envBinding?.connectionRef
      ?? requirement.connectionRef
      ?? profileBinding?.connectionId;
    const required = requirement.required !== false;
    if (!chosen) {
      if (required) missingRequired.push(requirement.name);
      continue;
    }
    const allowedTools = mergeAllowed(requirement.allowedTools, profileBinding?.allowedTools);
    const mergedAllowedTools = mergeAllowed(allowedTools, envBinding?.allowedTools);
    const effect = envBinding?.effect ?? requirement.effect;
    put({
      requirement: requirement.name,
      connectionId: chosen,
      ...(requirement.scopes?.length || envBinding?.scopes?.length ? { scopes: mergeAllowed(requirement.scopes, envBinding?.scopes) } : {}),
      ...(mergedAllowedTools ? { allowedTools: mergedAllowedTools } : {}),
      ...(effect ? { effect } : {}),
      ...(envBinding?.approvedForTest === true ? { approvedForTest: true } : {}),
    });
  }

  // Explicit profile connection bindings without a profile requirement.
  for (const binding of input.profile.requires?.connectionBindings ?? []) {
    if (requirements.has(binding.requirement)) continue;
    const envBinding = policyBindings.get(binding.requirement);
    put({
      requirement: binding.requirement,
      connectionId: envBinding?.connectionRef ?? binding.connectionId,
      ...(mergeAllowed(binding.allowedTools, envBinding?.allowedTools) ? { allowedTools: mergeAllowed(binding.allowedTools, envBinding?.allowedTools) } : {}),
      ...(envBinding?.scopes?.length ? { scopes: mergeAllowed(envBinding.scopes) } : {}),
      ...(envBinding?.effect ? { effect: envBinding.effect } : {}),
      ...(envBinding?.approvedForTest === true ? { approvedForTest: true } : {}),
    });
  }

  // Environment-level policy connections.
  for (const binding of definition.policy?.connections ?? []) {
    if (requirements.has(binding.requirement)) continue;
    put({
      requirement: binding.requirement,
      connectionId: binding.connectionRef,
      ...(binding.scopes?.length ? { scopes: binding.scopes } : {}),
      ...(binding.allowedTools?.length ? { allowedTools: binding.allowedTools } : {}),
      ...(binding.effect ? { effect: binding.effect } : {}),
      ...(binding.approvedForTest === true ? { approvedForTest: true } : {}),
    });
  }

  // Real-mode policy tools are explicit test-account bindings.
  for (const tool of definition.policy?.tools ?? []) {
    if (tool.mode !== "real" || !tool.connectionRef) continue;
    put({
      requirement: tool.name,
      connectionId: tool.connectionRef,
      ...(tool.allowedTools?.length ? { allowedTools: tool.allowedTools } : {}),
      ...(tool.effect ? { effect: tool.effect } : {}),
      ...(tool.approvedForTest === true ? { approvedForTest: true } : {}),
    });
  }

  // Remaining host-local requirement mappings + provider selection.
  for (const [requirementName, connectionId] of Object.entries(input.binding?.connectionMappings ?? {})) {
    if (requirements.has(requirementName)) continue;
    put({ requirement: requirementName, connectionId });
  }
  if (input.binding?.providerConnectionRef) {
    const providerRequirement = input.profile.requires?.connections?.find((entry) => entry.kind === "model-provider");
    if (providerRequirement) {
      const entry = requirements.get(providerRequirement.name);
      if (entry && entry.connectionId !== input.binding.providerConnectionRef) {
        throw new EnvironmentBindingError(
          `providerConnectionRef ${input.binding.providerConnectionRef} conflicts with requirement ${providerRequirement.name} mapped to ${entry.connectionId}`,
          "ENV_TEST_ACCOUNT_CONFLICT",
        );
      }
    }
    const requirementName = providerRequirement?.name ?? "model-provider";
    if (!requirements.has(requirementName)) {
      put({ requirement: requirementName, connectionId: input.binding.providerConnectionRef });
    }
  }

  for (const entry of requirements.values()) {
    if (isWriteEffect(entry.effect) && entry.approvedForTest !== true) {
      // Surface the exact policy error early (the manager enforces this too).
      throw new EnvironmentBindingError(
        `requirement ${entry.requirement} requires explicit approvedForTest for ${entry.effect} effects`,
        "CONNECTION_EFFECT_UNAPPROVED",
      );
    }
  }

  return {
    requirements: [...requirements.values()].sort((a, b) => a.requirement.localeCompare(b.requirement)),
    missingRequired: [...new Set(missingRequired)].sort(),
  };
}

export interface PreparedServerBindings {
  toolIds: string[];
  /** Vault tool-config id -> server-owned destination tool id. */
  toolConfigBindings: Record<string, string>;
  /** Vault MCP-config id -> materialized server tool id. */
  mcpConfigBindings: Record<string, string>;
  mcpConnectionIds: string[];
  providerConfigured: boolean;
  webSearchConfigured: boolean;
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function metadataOf(connection: StoredWorkspaceConnection): JsonObject {
  return connection.metadata && typeof connection.metadata === "object" && !Array.isArray(connection.metadata)
    ? connection.metadata as JsonObject
    : {};
}

function profileUsesWebSearch(profile: StoredAgentProfile): boolean {
  return Boolean(
    profile.agent.webSearchProvider
    || (profile.agent.builtinTools ?? []).some((tool) => tool === "web_search" || tool === "web_fetch"),
  );
}

function transportFor(connection: StoredWorkspaceConnection): string {
  const configured = textValue(metadataOf(connection).transport).trim().toLowerCase();
  if (configured === "sse" || configured === "streamable_http") return configured;
  return connection.destination.toLowerCase().endsWith("/sse") ? "sse" : "streamable_http";
}

/**
 * Provision verified test-account bindings into an allocated trial scope on a
 * fresh Nexus runtime. Definitions are pushed from the owning workspace vault;
 * secrets stay host-side and are never written to records.
 */
export async function provisionTestAccountBindingsOnServer(input: {
  store: EvalStore;
  client: AgentServerClient;
  scope: EnvironmentDerivedScope;
  profile: StoredAgentProfile;
  bindings: TestAccountBinding[];
  secrets: Record<string, string>;
  now?: string;
}): Promise<PreparedServerBindings> {
  const now = input.now ?? new Date().toISOString();
  const result: PreparedServerBindings = {
    toolIds: [],
    toolConfigBindings: {},
    mcpConfigBindings: {},
    mcpConnectionIds: [],
    providerConfigured: false,
    webSearchConfigured: false,
  };
  let toolConfigs: Awaited<ReturnType<EvalStore["listToolConfigs"]>> | undefined;
  let mcpConfigs: Awaited<ReturnType<EvalStore["listMcpConnectionConfigs"]>> | undefined;

  for (const binding of input.bindings) {
    const connection = await input.store.getWorkspaceConnection(binding.connectionId);
    if (!connection) {
      throw new EnvironmentBindingError(
        `binding ${binding.requirement} references missing workspace connection ${binding.connectionId}`,
        "ENV_TEST_ACCOUNT_CONNECTION_MISSING",
      );
    }
    if (connection.workspaceId !== input.scope.workspaceId) {
      throw new EnvironmentBindingError(
        `binding ${binding.requirement} references connection ${connection.id} from another workspace`,
        "ENV_TEST_ACCOUNT_WORKSPACE_MISMATCH",
      );
    }
    const secret = input.secrets[binding.requirement] ?? "";
    if (binding.kind === "model-provider") {
      if (connection.authType !== "none" && !secret) {
        throw new EnvironmentBindingError(`model provider binding ${binding.requirement} has no resolved secret`, "ENV_TEST_ACCOUNT_SECRET_MISSING");
      }
      const provider = input.profile.agent.model.provider ?? connection.service;
      await input.client.saveProviderConfig({
        provider,
        baseUrl: binding.destination,
        model: input.profile.agent.model.model,
        ...(secret ? { apiKey: secret } : {}),
      });
      result.providerConfigured = true;
      continue;
    }
    if (binding.kind === "web-search") {
      if (!profileUsesWebSearch(input.profile)) continue;
      if (connection.authType !== "none" && !secret) {
        throw new EnvironmentBindingError(`web search binding ${binding.requirement} has no resolved secret`, "ENV_TEST_ACCOUNT_SECRET_MISSING");
      }
      const provider = input.profile.agent.webSearchProvider ?? connection.service;
      if (!isWebSearchProviderId(provider)) {
        throw new EnvironmentBindingError(`web search provider ${provider} is not supported`, "ENV_TEST_ACCOUNT_PROVIDER_INVALID");
      }
      await input.client.saveWebSearch({
        provider,
        enabled: true,
        baseUrl: binding.destination,
        ...(secret ? { apiKey: secret } : {}),
      });
      result.webSearchConfigured = true;
      continue;
    }
    if (binding.kind === "tool") {
      const metadata = metadataOf(connection);
      toolConfigs ??= await input.store.listToolConfigs();
      const metadataId = textValue(metadata.toolConfigId);
      let config = metadataId ? await input.store.getToolConfig(metadataId) : undefined;
      config ??= toolConfigs.find((entry) => entry.name === connection.service)
        ?? toolConfigs.find((entry) => entry.name === binding.requirement)
        ?? toolConfigs.find((entry) => entry.name === connection.name);
      if (!config) {
        throw new EnvironmentBindingError(
          `tool binding ${binding.requirement} has no vault tool config (set metadata.toolConfigId or match the connection service/name)`,
          "ENV_TEST_ACCOUNT_TOOL_CONFIG_MISSING",
        );
      }
      const resolved = await resolveToolConfigCredentials(input.store, config.id);
      if (!resolved) {
        throw new EnvironmentBindingError(`vault tool config ${config.id} was not found`, "ENV_TEST_ACCOUNT_TOOL_CONFIG_MISSING");
      }
      const body = materializeToolForServer(resolved);
      const existingTools = await input.client.tools().catch(() => []);
      const existing = existingTools.find((tool) => textValue(tool.name) === textValue(body.name));
      let toolId = textValue(existing?.id);
      if (!toolId) {
        const created = await input.client.createTool(body);
        toolId = textValue(created.id) || textValue(created.toolId)
          || (created.tool && typeof created.tool === "object" ? textValue((created.tool as Record<string, unknown>).id) : "");
      }
      if (!toolId) {
        throw new EnvironmentBindingError(`agent server did not return a tool id for ${String(body.name)}`, "ENV_TEST_ACCOUNT_TOOL_PROVISION_FAILED");
      }
      result.toolIds.push(toolId);
      result.toolConfigBindings[config.id] = toolId;
      if (metadataId) result.toolConfigBindings[metadataId] = toolId;
      continue;
    }
    if (binding.kind === "mcp") {
      const metadata = metadataOf(connection);
      if (connection.authType !== "none" && !secret && !textValue(metadata.catalogueId)) {
        throw new EnvironmentBindingError(`MCP binding ${binding.requirement} has no resolved secret`, "ENV_TEST_ACCOUNT_SECRET_MISSING");
      }
      const connectionName = `${input.scope.namespace}-${binding.requirement}`.slice(0, 120);
      const allowedTools = [...new Set([...(binding.allowedTools ?? []), ...(connection.allowedTools ?? [])])].sort();
      if (allowedTools.length === 0) {
        throw new EnvironmentBindingError(`MCP binding ${binding.requirement} must restrict allowed tools`, "ENV_TEST_ACCOUNT_TOOLS_UNRESTRICTED");
      }
      const toolId = await ensureMcpConnectionOnServer(input.client, {
        id: connection.id,
        name: connectionName,
        serverUrl: binding.destination,
        transport: transportFor(connection),
        authType: connection.authType,
        catalogueId: textValue(metadata.catalogueId),
        includeTools: allowedTools,
        risk: textValue(metadata.risk),
        encryptedToken: "",
        createdAt: now,
        updatedAt: now,
        token: secret,
      });
      const connections = await input.client.mcpConnections();
      const created = connections.find((row) => textValue(row.name) === connectionName)
        ?? connections.find((row) => textValue(row.id) === textValue(connection.id));
      const createdId = textValue(created?.id);
      if (!createdId) {
        throw new EnvironmentBindingError(`MCP binding ${binding.requirement} was not created on the trial server`, "ENV_TEST_ACCOUNT_MCP_PROVISION_FAILED");
      }
      // Discovered tool names are checked against the allowlist before attach.
      const discovered = await input.client.mcpConnectionTools(createdId);
      const availableNames = new Set(discovered.map((tool) => textValue(tool.name)).filter(Boolean));
      if (availableNames.size > 0) {
        const missingTools = allowedTools.filter((name) => !availableNames.has(name));
        if (missingTools.length > 0) {
          throw new EnvironmentBindingError(
            `MCP binding ${binding.requirement} is missing selected tools: ${missingTools.join(", ")}`,
            "ENV_TEST_ACCOUNT_TOOL_MISSING",
          );
        }
      }
      result.toolIds.push(toolId);
      result.mcpConnectionIds.push(createdId);
      const configId = textValue(metadata.mcpConnectionConfigId);
      if (configId) result.mcpConfigBindings[configId] = toolId;
      mcpConfigs ??= await input.store.listMcpConnectionConfigs();
      for (const config of mcpConfigs) {
        if (config.id === configId
          || config.name.toLowerCase() === connectionName.toLowerCase()
          || config.name.toLowerCase() === connection.service.toLowerCase()
          || config.name.toLowerCase() === connection.name.toLowerCase()
          || config.name.toLowerCase() === binding.requirement.toLowerCase()) {
          result.mcpConfigBindings[config.id] = toolId;
        }
      }
      continue;
    }
  }

  result.toolIds = [...new Set(result.toolIds)];
  return result;
}
