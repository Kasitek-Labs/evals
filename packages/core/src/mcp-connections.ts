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
const MCP_AUTH_TYPES = ["none", "bearer", "oauth"];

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
    throw new Error(`MCP auth type must be one of: ${MCP_AUTH_TYPES.join(", ")}`);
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
    throw new Error(`MCP auth type must be one of: ${MCP_AUTH_TYPES.join(", ")}`);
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
    encryptedToken: input.clearToken
      ? ""
      : input.token
        ? encryptSecret(input.token)
        : authType !== existing.authType && authType !== "oauth"
          ? ""
          : existing.encryptedToken,
    updatedAt: new Date().toISOString(),
  };
  await store.saveMcpConnectionConfig(record);
  return record;
}

export interface McpTokenSet {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  client_id?: string;
  token_endpoint?: string;
  resource?: string;
}

function parseMcpTokenSet(encrypted: string): McpTokenSet | undefined {
  if (!encrypted) return undefined;
  try {
    const parsed = JSON.parse(decryptSecret(encrypted)) as McpTokenSet;
    return typeof parsed.access_token === "string" && parsed.access_token ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function saveMcpOAuthTokens(store: EvalStore, id: string, tokens: McpTokenSet): Promise<StoredMcpConnectionConfig> {
  const existing = await store.getMcpConnectionConfig(id);
  if (!existing) throw new Error(`MCP connection config not found: ${id}`);
  const record: StoredMcpConnectionConfig = {
    ...existing,
    encryptedToken: encryptSecret(JSON.stringify(tokens)),
    updatedAt: new Date().toISOString(),
  };
  await store.saveMcpConnectionConfig(record);
  return record;
}

async function refreshMcpTokenSet(tokens: McpTokenSet, resourceFallback?: string): Promise<McpTokenSet> {
  if (!tokens.token_endpoint || !tokens.refresh_token) {
    throw new Error("OAuth access token expired and no refresh token is available — reconnect this MCP server");
  }
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  if (tokens.client_id) form.set("client_id", tokens.client_id);
  const resource = tokens.resource ?? resourceFallback;
  if (resource) form.set("resource", resource);
  let response: Response;
  try {
    response = await fetch(tokens.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(`OAuth token refresh failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof payload.access_token !== "string") {
    const detail = typeof payload.error_description === "string" ? payload.error_description : typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
    throw new Error(`OAuth token refresh failed: ${detail}`);
  }
  return normalizeTokenSet(payload, tokens);
}

function normalizeTokenSet(payload: Record<string, unknown>, seed?: Partial<McpTokenSet>): McpTokenSet {
  const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : undefined;
  return {
    access_token: String(payload.access_token),
    refresh_token: typeof payload.refresh_token === "string" ? payload.refresh_token : seed?.refresh_token,
    ...(expiresIn ? { expires_at: Date.now() + expiresIn * 1000 } : {}),
    client_id: typeof payload.client_id === "string" ? payload.client_id : seed?.client_id,
    token_endpoint: seed?.token_endpoint,
    resource: seed?.resource,
  };
}

export async function resolveMcpConnectionCredentials(
  store: EvalStore,
  id: string,
): Promise<(StoredMcpConnectionConfig & { token: string }) | undefined> {
  const record = await store.getMcpConnectionConfig(id);
  if (!record) return undefined;
  if (record.authType === "oauth") {
    let tokens = parseMcpTokenSet(record.encryptedToken);
    if (!tokens) throw new Error(`OAuth sign-in not completed for MCP connection ${record.name} — connect it with OAuth first`);
    if (tokens.expires_at && tokens.expires_at < Date.now() + 60_000) {
      tokens = await refreshMcpTokenSet(tokens, record.serverUrl);
      await store.saveMcpConnectionConfig({ ...record, encryptedToken: encryptSecret(JSON.stringify(tokens)), updatedAt: new Date().toISOString() });
    }
    return { ...record, token: tokens.access_token };
  }
  return { ...record, token: record.encryptedToken ? decryptSecret(record.encryptedToken) : "" };
}

export interface McpOAuthDiscovery {
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopes: string[];
}

function parseWwwAuthenticate(header: string): Map<string, string> {
  const params = new Map<string, string>();
  for (const match of header.matchAll(/(\w+)="([^"]*)"/g)) {
    params.set(match[1]!, match[2]!);
  }
  return params;
}

async function fetchJsonObject(url: string): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return undefined;
    const payload = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Discover OAuth metadata for an MCP server: 401 WWW-Authenticate challenge ->
 * protected-resource metadata -> authorization-server metadata (RFC 8414 /
 * OpenID discovery). Falls back to spec-shaped guessed metadata URLs.
 */
export async function discoverMcpOAuth(serverUrl: string): Promise<McpOAuthDiscovery> {
  const target = new URL(serverUrl);
  let resourceMetadataUrl: string | undefined;
  let challengeScopes: string[] = [];
  try {
    const probe = await fetch(serverUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "kasitek-evals", version: "0.2.0" } } }),
      signal: AbortSignal.timeout(15_000),
    });
    const challenge = parseWwwAuthenticate(probe.headers.get("www-authenticate") ?? "");
    resourceMetadataUrl = challenge.get("resource_metadata");
    challengeScopes = (challenge.get("scope") ?? "").split(/\s+/).filter(Boolean);
    await probe.body?.cancel().catch(() => undefined);
  } catch {
    // Fall through to guessed metadata URLs.
  }
  const candidates = [
    ...(resourceMetadataUrl ? [resourceMetadataUrl] : []),
    `${target.origin}/.well-known/oauth-protected-resource${target.pathname}`,
    `${target.origin}/.well-known/oauth-protected-resource`,
  ];
  let resourceDoc: Record<string, unknown> | undefined;
  for (const candidate of candidates) {
    resourceDoc = await fetchJsonObject(candidate);
    if (resourceDoc?.authorization_servers) break;
  }
  if (!resourceDoc || !Array.isArray(resourceDoc.authorization_servers) || resourceDoc.authorization_servers.length === 0) {
    throw new Error(`No OAuth protected-resource metadata found for ${serverUrl} — this server may not offer browser sign-in; use an API key instead`);
  }
  const issuer = String(resourceDoc.authorization_servers[0]).replace(/\/+$/, "");
  const resource = typeof resourceDoc.resource === "string" ? resourceDoc.resource : serverUrl;
  const asDoc = await fetchJsonObject(`${issuer}/.well-known/oauth-authorization-server`)
    ?? await fetchJsonObject(`${issuer}/.well-known/openid-configuration`);
  if (!asDoc || typeof asDoc.authorization_endpoint !== "string" || typeof asDoc.token_endpoint !== "string") {
    throw new Error(`No OAuth authorization-server metadata found at ${issuer}`);
  }
  const scopes = challengeScopes.length > 0
    ? challengeScopes
    : Array.isArray(resourceDoc.scopes_supported)
      ? resourceDoc.scopes_supported.map(String)
      : Array.isArray(asDoc.scopes_supported)
        ? asDoc.scopes_supported.map(String)
        : [];
  return {
    resource,
    issuer: typeof asDoc.issuer === "string" ? asDoc.issuer : issuer,
    authorizationEndpoint: asDoc.authorization_endpoint,
    tokenEndpoint: asDoc.token_endpoint,
    ...(typeof asDoc.registration_endpoint === "string" ? { registrationEndpoint: asDoc.registration_endpoint } : {}),
    scopes,
  };
}

export async function registerMcpOAuthClient(discovery: McpOAuthDiscovery, redirectUri: string, clientName: string): Promise<string> {
  if (!discovery.registrationEndpoint) {
    throw new Error("This MCP server requires a pre-registered OAuth client — connect it with an API key instead");
  }
  let response: Response;
  try {
    response = await fetch(discovery.registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: clientName || "Kasitek Evals",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(discovery.scopes.length ? { scope: discovery.scopes.join(" ") } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(`OAuth client registration failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof payload.client_id !== "string") {
    const detail = typeof payload.error_description === "string" ? payload.error_description : typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
    throw new Error(`OAuth client registration failed: ${detail}`);
  }
  return payload.client_id;
}

export function buildMcpAuthorizationUrl(
  discovery: McpOAuthDiscovery,
  input: { clientId: string; redirectUri: string; state: string; codeChallenge: string },
): string {
  const url = new URL(discovery.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  if (discovery.scopes.length) url.searchParams.set("scope", discovery.scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (discovery.resource) url.searchParams.set("resource", discovery.resource);
  return url.toString();
}

export async function exchangeMcpOAuthCode(input: {
  tokenEndpoint: string;
  code: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  resource?: string;
}): Promise<McpTokenSet> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.codeVerifier,
  });
  if (input.resource) form.set("resource", input.resource);
  let response: Response;
  try {
    response = await fetch(input.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(`OAuth token exchange failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof payload.access_token !== "string") {
    const detail = typeof payload.error_description === "string" ? payload.error_description : typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
    throw new Error(`OAuth token exchange failed: ${detail}`);
  }
  return normalizeTokenSet(payload, { client_id: input.clientId, token_endpoint: input.tokenEndpoint, resource: input.resource });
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

function isNameTaken(error: unknown): boolean {
  return /already exists|NAME_TAKEN/i.test(error instanceof Error ? error.message : String(error));
}

/** Create a connection, suffixing the name when a disabled/referenced one still reserves it. */
async function createMcpConnectionWithUniqueName(
  client: AgentServerClient,
  name: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let candidate = name;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await client.createMcpConnection({ ...payload, name: candidate });
    } catch (error) {
      if (!isNameTaken(error) || attempt === 4) throw error;
      candidate = `${name} (${attempt + 2})`;
    }
  }
  throw new Error(`could not create MCP connection ${name}`);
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
  // Credentials rotate (OAuth refresh, new API key). A server connection created with an older
  // credential keeps failing, so recreate it whenever the vault holds a credential for it.
  if (connection && resolved.token) {
    const existingId = connectionIdOf(connection);
    if (existingId) await client.deleteMcpConnection(existingId).catch(() => undefined);
    connection = undefined;
  }
  if (!connection) {
    connection = await createMcpConnectionWithUniqueName(client, resolved.name, {
      name: resolved.name,
      serverUrl: resolved.serverUrl,
      transport: resolved.transport,
      authType: resolved.authType === "oauth" ? "bearer" : resolved.authType,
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
