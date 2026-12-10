import { randomUUID } from "node:crypto";
import type { McpConnectionConfigRecord } from "@kasitek/evals-contracts";
import type { AgentServerClient } from "./agent-server.js";
import { decryptSecret, encryptSecret, maskedKeyFor } from "./secrets.js";
import type { EvalStore } from "./store/types.js";

/**
 * Global MCP connection vault.
 *
 * An MCP connection definition (name, server URL, transport, bearer token)
 * stored evals-side, encrypted. MCP tools themselves are never authored here:
 * at deploy time the connection is ensured on the target agent server
 * (`POST /v1/mcp/connections` + discover), the server materializes its
 * `mcp_<slug>` tool, and the agent attaches that tool id. OAuth catalogue
 * connections (Linear, Notion, …) complete their browser flow against the
 * agent server and are referenced by catalogue id instead — evals only
 * verifies them at deploy.
 */
export interface StoredMcpConnectionConfig {
  id: string;
  name: string;
  serverUrl: string;
  transport: string;
  authType: string;
  catalogueId: string;
  includeTools: string[];
  risk: string;
  encryptedToken: string;
  createdAt: string;
  updatedAt: string;
}

const MCP_TRANSPORTS = ["streamable_http", "sse"];
const MCP_AUTH_TYPES = ["none", "bearer"];

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("MCP connection name is required");
  return trimmed;
}

function cleanServerUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) throw new Error("MCP server URL is required");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("MCP server URL must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("MCP server URL must use http or https");
  }
  return trimmed;
}

export function publicMcpConnectionConfig(record: StoredMcpConnectionConfig): McpConnectionConfigRecord {
  return {
    id: record.id,
    name: record.name,
    serverUrl: record.serverUrl,
    transport: record.transport,
    authType: record.authType,
    ...(record.catalogueId ? { catalogueId: record.catalogueId } : {}),
    ...(record.includeTools.length ? { includeTools: record.includeTools } : {}),
    ...(record.risk ? { risk: record.risk } : {}),
    hasToken: Boolean(record.encryptedToken),
    maskedToken: record.encryptedToken ? maskedKeyFor(record.encryptedToken) : null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export interface CreateMcpConnectionConfigInput {
  name: string;
  serverUrl: string;
  transport?: string;
  authType?: string;
  catalogueId?: string;
  includeTools?: string[];
  risk?: string;
  token?: string;
}

export interface UpdateMcpConnectionConfigInput {
  name?: string;
  serverUrl?: string;
  transport?: string;
  authType?: string;
  catalogueId?: string;
  includeTools?: string[];
  risk?: string;
  /** Blank keeps the stored token; `token: ""` is ignored (use clearToken to remove). */
  token?: string;
  clearToken?: boolean;
}

export async function createMcpConnectionConfig(
  store: EvalStore,
  input: CreateMcpConnectionConfigInput,
): Promise<StoredMcpConnectionConfig> {
  const name = cleanName(input.name);
  const existing = await store.listMcpConnectionConfigs();
  if (existing.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`MCP connection config already exists: ${name}`);
  }
  const authType = (input.authType?.trim() || "none").toLowerCase();
  if (!MCP_AUTH_TYPES.includes(authType)) {
    throw new Error(`MCP auth type must be one of: ${MCP_AUTH_TYPES.join(", ")} (OAuth connections are managed on the agent server)`);
  }
  const cleanedUrl = cleanServerUrl(input.serverUrl);
  const transport = (input.transport?.trim() || (cleanedUrl.toLowerCase().endsWith("/sse") ? "sse" : "streamable_http")).toLowerCase();
  if (!MCP_TRANSPORTS.includes(transport)) {
    throw new Error(`MCP transport must be one of: ${MCP_TRANSPORTS.join(", ")}`);
  }
  const now = new Date().toISOString();
  const record: StoredMcpConnectionConfig = {
    id: randomUUID(),
    name,
    serverUrl: cleanedUrl,
    transport,
    authType,
    catalogueId: input.catalogueId?.trim() ?? "",
    includeTools: (input.includeTools ?? []).map((value) => value.trim()).filter(Boolean),
    risk: input.risk?.trim().toLowerCase() ?? "",
    encryptedToken: input.token ? encryptSecret(input.token) : "",
    createdAt: now,
    updatedAt: now,
  };
  await store.saveMcpConnectionConfig(record);
  return record;
}

export async function updateMcpConnectionConfig(
  store: EvalStore,
  id: string,
  input: UpdateMcpConnectionConfigInput,
): Promise<StoredMcpConnectionConfig> {
  const existing = await store.getMcpConnectionConfig(id);
  if (!existing) throw new Error(`MCP connection config not found: ${id}`);
  const name = input.name !== undefined ? cleanName(input.name) : existing.name;
  if (name.toLowerCase() !== existing.name.toLowerCase()) {
    const all = await store.listMcpConnectionConfigs();
    if (all.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`MCP connection config already exists: ${name}`);
    }
  }
  const authType = input.authType !== undefined ? (input.authType.trim().toLowerCase() || existing.authType) : existing.authType;
  if (!MCP_AUTH_TYPES.includes(authType)) {
    throw new Error(`MCP auth type must be one of: ${MCP_AUTH_TYPES.join(", ")} (OAuth connections are managed on the agent server)`);
  }
  const transport = input.transport !== undefined ? (input.transport.trim().toLowerCase() || existing.transport) : existing.transport;
  if (!MCP_TRANSPORTS.includes(transport)) {
    throw new Error(`MCP transport must be one of: ${MCP_TRANSPORTS.join(", ")}`);
  }
  const record: StoredMcpConnectionConfig = {
    ...existing,
    name,
    serverUrl: input.serverUrl !== undefined ? cleanServerUrl(input.serverUrl) : existing.serverUrl,
    transport,
    authType,
    catalogueId: input.catalogueId !== undefined ? input.catalogueId.trim() : existing.catalogueId,
    includeTools: input.includeTools !== undefined ? input.includeTools.map((value) => value.trim()).filter(Boolean) : existing.includeTools,
    risk: input.risk !== undefined ? input.risk.trim().toLowerCase() : existing.risk,
    encryptedToken: input.clearToken ? "" : input.token ? encryptSecret(input.token) : existing.encryptedToken,
    updatedAt: new Date().toISOString(),
  };
  await store.saveMcpConnectionConfig(record);
  return record;
}

export async function resolveMcpConnectionCredentials(
  store: EvalStore,
  id: string,
): Promise<(StoredMcpConnectionConfig & { token: string }) | undefined> {
  const record = await store.getMcpConnectionConfig(id);
  if (!record) return undefined;
  return { ...record, token: record.encryptedToken ? decryptSecret(record.encryptedToken) : "" };
}

export interface McpProbeResult {
  ok: boolean;
  toolCount: number;
  tools: string[];
}

function parseProbePayload(text: string, contentType: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (contentType.includes("text/event-stream")) {
    const payloads: Array<Record<string, unknown>> = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const parsed = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
        payloads.push(parsed);
      } catch {
        // Skip keep-alive / partial lines.
      }
    }
    return payloads.find((entry) => "result" in entry || "error" in entry) ?? payloads.at(-1) ?? {};
  }
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function mcpProbePost(
  url: string,
  token: string,
  body: Record<string, unknown>,
  sessionId?: string,
): Promise<{ payload: Record<string, unknown>; sessionId: string }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(`MCP server unreachable at ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  const payload = parseProbePayload(text, response.headers.get("content-type") ?? "");
  if (!response.ok) {
    const rpcError = payload.error && typeof payload.error === "object" ? (payload.error as Record<string, unknown>).message : undefined;
    const detail = typeof rpcError === "string" ? rpcError : text.trim().slice(0, 160);
    throw new Error(`MCP server at ${url} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  if (payload.error && typeof payload.error === "object") {
    const message = (payload.error as Record<string, unknown>).message;
    throw new Error(`MCP server at ${url} error: ${typeof message === "string" ? message : "request failed"}`);
  }
  return { payload, sessionId: response.headers.get("mcp-session-id") ?? sessionId ?? "" };
}

/**
 * Probe an MCP server directly from the evals process (initialize + tools/list).
 * This is only a reachability/auth check for the Settings form — it does not
 * need (or touch) any agent server. Deploy-time connection/materialization
 * still happens on the target server.
 */
export async function probeMcpConnection(
  resolved: Pick<StoredMcpConnectionConfig, "serverUrl"> & { token: string },
): Promise<McpProbeResult> {
  const initialized = await mcpProbePost(resolved.serverUrl, resolved.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "kasitek-evals", version: "0.2.0" },
    },
  });
  const sessionId = initialized.sessionId;
  await mcpProbePost(resolved.serverUrl, resolved.token, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  }, sessionId).catch(() => undefined);
  const listed = await mcpProbePost(resolved.serverUrl, resolved.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  }, sessionId);
  const result = listed.payload.result && typeof listed.payload.result === "object"
    ? listed.payload.result as Record<string, unknown>
    : {};
  const tools = Array.isArray(result.tools)
    ? result.tools
      .map((tool) => tool && typeof tool === "object" ? String((tool as Record<string, unknown>).name ?? "") : "")
      .filter(Boolean)
    : [];
  return { ok: true, toolCount: tools.length, tools };
}

/** Same slug the agents server uses when materializing `mcp_<slug>` tool names. */
export function mcpToolSlug(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  return slug || "mcp";
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function connectionIdOf(row: Record<string, unknown>): string {
  return textValue(row.id);
}

function catalogueIdOf(row: Record<string, unknown>): string {
  return textValue(row.catalogue_id) || textValue(row.catalogueId);
}

/** Find the materialized server tool for a connection (via config.mcp.connectionId, else the mcp_<slug> name). */
export async function materializedToolIdForConnection(
  client: AgentServerClient,
  connectionId: string,
  connectionName: string,
): Promise<string> {
  const tools = await client.tools();
  const byConnection = tools.find((tool) => {
    const config = tool.config && typeof tool.config === "object" ? tool.config as Record<string, unknown> : {};
    const mcp = config.mcp && typeof config.mcp === "object" ? config.mcp as Record<string, unknown> : {};
    return textValue(mcp.connectionId) === connectionId;
  });
  if (byConnection && textValue(byConnection.id)) return textValue(byConnection.id);
  const byName = tools.find((tool) => textValue(tool.name) === `mcp_${mcpToolSlug(connectionName)}`);
  return byName ? textValue(byName.id) : "";
}

/**
 * Ensure a vault MCP connection exists (and is discovered) on the target
 * server, returning the materialized tool id to attach to the agent.
 */
export async function ensureMcpConnectionOnServer(
  client: AgentServerClient,
  resolved: StoredMcpConnectionConfig & { token: string },
): Promise<string> {
  const connections = await client.mcpConnections();
  let connection = connections.find((row) => textValue(row.name).toLowerCase() === resolved.name.toLowerCase());
  if (!connection) {
    connection = await client.createMcpConnection({
      name: resolved.name,
      serverUrl: resolved.serverUrl,
      transport: resolved.transport,
      authType: resolved.authType,
      ...(resolved.catalogueId ? { catalogueId: resolved.catalogueId } : {}),
      ...(resolved.token ? { token: resolved.token } : {}),
      ...(resolved.includeTools.length ? { includeTools: resolved.includeTools } : {}),
      ...(resolved.risk ? { risk: resolved.risk } : {}),
    });
  }
  const connectionId = connectionIdOf(connection);
  if (!connectionId) throw new Error(`agent server did not return an MCP connection id for ${resolved.name}`);
  if (textValue(connection.status) !== "connected") {
    const discovered = await client.discoverMcpConnection(connectionId);
    if (discovered && textValue(discovered.status) && textValue(discovered.status) !== "connected") {
      throw new Error(`MCP connection ${resolved.name} is ${textValue(discovered.status)} on this server: ${textValue(discovered.last_error) || "discovery did not connect"}`);
    }
  }
  const toolId = await materializedToolIdForConnection(client, connectionId, resolved.name);
  if (!toolId) throw new Error(`agent server did not materialize a tool for MCP connection ${resolved.name}`);
  return toolId;
}

/** Resolve a server-side OAuth catalogue connection (e.g. Linear) to its materialized tool id. */
export async function resolveCatalogueMcpToolOnServer(client: AgentServerClient, catalogueId: string): Promise<string> {
  const connections = await client.mcpConnections();
  const connection = connections.find((row) => catalogueIdOf(row) === catalogueId);
  if (!connection) {
    throw new Error(`MCP catalogue connection ${catalogueId} is not connected on this server — connect it in the agent server first`);
  }
  const connectionId = connectionIdOf(connection);
  const status = textValue(connection.status);
  if (status === "needs_auth") {
    throw new Error(`MCP catalogue connection ${catalogueId} needs authorization on this server — finish connecting it in the agent server first`);
  }
  if (status !== "connected") {
    await client.discoverMcpConnection(connectionId);
  }
  const toolId = await materializedToolIdForConnection(client, connectionId, textValue(connection.name) || catalogueId);
  if (!toolId) throw new Error(`agent server did not materialize a tool for MCP catalogue connection ${catalogueId}`);
  return toolId;
}
