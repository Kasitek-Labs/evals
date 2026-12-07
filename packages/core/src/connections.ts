import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AgentServerClient,
  normalizeAgentServerUrl,
  targetConfigForAgent,
  type AgentSummary,
} from "./agent-server.js";

export interface AgentConnection {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  authType: "apiKey" | "oauth";
  tenantId?: string;
  principalId?: string;
  role?: string;
  serverVersion?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicAgentConnection extends Omit<AgentConnection, "apiKey"> {
  hasApiKey: boolean;
}

interface ConnectionFile {
  connections: AgentConnection[];
}

export function connectionsFile(): string {
  return process.env.EVALS_CONNECTIONS_FILE ?? join(process.cwd(), ".runtime", "connections.json");
}

function sanitizeLabel(value: string | undefined, baseUrl: string): string {
  const label = String(value ?? "").trim();
  if (label) return label;
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function normalizeConnection(value: unknown): AgentConnection | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (!row.id || !row.baseUrl || !row.apiKey) return undefined;
  return {
    id: String(row.id),
    label: String(row.label ?? row.baseUrl),
    baseUrl: String(row.baseUrl),
    apiKey: String(row.apiKey),
    authType: row.authType === "oauth" ? "oauth" : "apiKey",
    ...(row.tenantId ? { tenantId: String(row.tenantId) } : {}),
    ...(row.principalId ? { principalId: String(row.principalId) } : {}),
    ...(row.role ? { role: String(row.role) } : {}),
    ...(row.serverVersion ? { serverVersion: String(row.serverVersion) } : {}),
    createdAt: String(row.createdAt ?? new Date().toISOString()),
    updatedAt: String(row.updatedAt ?? new Date().toISOString()),
  };
}

export async function loadConnections(path = connectionsFile()): Promise<AgentConnection[]> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ConnectionFile>;
    return Array.isArray(parsed.connections)
      ? parsed.connections.map(normalizeConnection).filter((item): item is AgentConnection => Boolean(item))
      : [];
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

export async function saveConnections(connections: AgentConnection[], path = connectionsFile()): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ connections }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

export function publicConnection(connection: AgentConnection): PublicAgentConnection {
  const { apiKey, ...rest } = connection;
  return { ...rest, hasApiKey: Boolean(apiKey) };
}

export async function connectAgentServer(input: {
  baseUrl: string;
  apiKey: string;
  label?: string;
  authType?: "apiKey" | "oauth";
  path?: string;
}): Promise<{ connection: AgentConnection; agents: AgentSummary[] }> {
  const baseUrl = normalizeAgentServerUrl(input.baseUrl);
  const apiKey = String(input.apiKey ?? "").trim();
  if (!apiKey) throw new Error("API key is required");
  const client = new AgentServerClient({ baseUrl, apiKey });
  const health = await client.health();
  if (!health.ok) throw new Error("agent server health check failed");
  const identity = await client.identity();
  const agents = await client.agents();
  const path = input.path ?? connectionsFile();
  const existing = await loadConnections(path);
  const now = new Date().toISOString();
  const previous = existing.find((item) => item.baseUrl === baseUrl);
  const connection: AgentConnection = {
    id: previous?.id ?? randomUUID(),
    label: sanitizeLabel(input.label, baseUrl),
    baseUrl,
    apiKey,
    authType: input.authType === "oauth" ? "oauth" : "apiKey",
    ...(identity.tenantId !== "unknown" ? { tenantId: identity.tenantId } : {}),
    ...(identity.principalId !== "unknown" ? { principalId: identity.principalId } : {}),
    role: identity.role,
    ...(identity.serverVersion ? { serverVersion: identity.serverVersion } : {}),
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  };
  await saveConnections([...existing.filter((item) => item.id !== connection.id), connection], path);
  return { connection, agents };
}

export async function removeConnection(id: string, path = connectionsFile()): Promise<boolean> {
  const existing = await loadConnections(path);
  const next = existing.filter((item) => item.id !== id);
  if (next.length === existing.length) return false;
  await saveConnections(next, path);
  return true;
}

export async function getConnection(id: string, path = connectionsFile()): Promise<AgentConnection | undefined> {
  return (await loadConnections(path)).find((item) => item.id === id);
}

export async function listConnectedAgents(connection: AgentConnection): Promise<AgentSummary[]> {
  return new AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey }).agents();
}

export async function resolveAgentTarget(connectionId: string, agentId: string, path = connectionsFile()) {
  const connection = await getConnection(connectionId, path);
  if (!connection) throw new Error("connection not found");
  const agent = (await listConnectedAgents(connection)).find((item) => item.id === agentId);
  if (!agent) throw new Error("agent not found for this connection");
  return {
    connection,
    agent,
    target: targetConfigForAgent(connection, agent),
  };
}
