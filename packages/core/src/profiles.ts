import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { AgentServerClient, type AgentSummary } from "./agent-server.js";
import { getConnection, type AgentConnection } from "./connections.js";

export interface AgentProfileKnowledge {
  name: string;
  description?: string;
  documents?: string[];
  citationMode?: "none" | "document" | "link" | "detailed";
}

export interface AgentProfile {
  schemaVersion: "1.0";
  id: string;
  title: string;
  description?: string;
  agent: {
    name: string;
    instructions: string;
    model: { model: string; provider?: string };
    builtinTools?: string[];
    tools?: Record<string, unknown>[];
    toolIds?: string[];
    toolConfigIds?: string[];
    toolBindings?: Array<{
      toolConfigId: string;
      destinationToolId: string;
      destinationFingerprint: string;
      state: "verified" | "switched";
      previousDestinationToolId?: string;
      previousDestinationFingerprint?: string;
      switchedRevision?: number;
      mappedAt?: string;
    }>;
    webSearchProvider?: "tavily" | "brave" | "exa";
    mcpConnectionConfigIds?: string[];
    mcpCatalogueIds?: string[];
    knowledgeBases?: AgentProfileKnowledge[];
    citationMode?: "none" | "document" | "link" | "detailed";
    sessionPolicy?: Record<string, unknown>;
    limits?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  };
  testTools?: Record<string, unknown>[];
}

export interface ProfileApplicationResult {
  connectionId: string;
  profileId: string;
  profileHash: string;
  agentId: string;
  versionId: string;
  version: number;
  deploymentId: string;
  knowledgeBaseIds: string[];
  createdAgent: boolean;
  createdVersion: boolean;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function validateAgentProfile(raw: unknown): AgentProfile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("agent profile must be an object");
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== "1.0") throw new Error("agent profile schemaVersion must be \"1.0\"");
  const id = text(value.id);
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/.test(id)) throw new Error("agent profile id must use lowercase letters, digits, dots, dashes, or underscores");
  const title = text(value.title);
  if (!title) throw new Error("agent profile title is required");
  const agent = value.agent && typeof value.agent === "object" ? value.agent as Record<string, unknown> : {};
  const name = text(agent.name);
  const instructions = text(agent.instructions);
  const model = agent.model && typeof agent.model === "object" ? agent.model as Record<string, unknown> : {};
  const modelName = text(model.model);
  if (!name) throw new Error("agent.name is required");
  if (!instructions) throw new Error("agent.instructions is required");
  if (!modelName) throw new Error("agent.model.model is required");
  const knowledgeBases = Array.isArray(agent.knowledgeBases)
    ? agent.knowledgeBases.map((entry, index) => {
        const kb = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
        const kbName = text(kb.name);
        if (!kbName) throw new Error(`agent.knowledgeBases[${index}].name is required`);
        const documents = Array.isArray(kb.documents) ? kb.documents.map(String) : [];
        return {
          name: kbName,
          ...(text(kb.description) ? { description: text(kb.description) } : {}),
          ...(documents.length ? { documents } : {}),
          ...(kb.citationMode ? { citationMode: kb.citationMode as AgentProfileKnowledge["citationMode"] } : {}),
        };
      })
    : undefined;
  return {
    schemaVersion: "1.0",
    id,
    title,
    ...(text(value.description) ? { description: text(value.description) } : {}),
    agent: {
      name,
      instructions,
      model: { ...model, model: modelName },
      ...(Array.isArray(agent.builtinTools) ? { builtinTools: agent.builtinTools.map(String) } : {}),
      ...(Array.isArray(agent.tools) ? { tools: agent.tools.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") } : {}),
      ...(Array.isArray(agent.toolIds) ? { toolIds: agent.toolIds.map(String).filter(Boolean) } : {}),
      ...(Array.isArray(agent.toolConfigIds) ? { toolConfigIds: agent.toolConfigIds.map(String).filter(Boolean) } : {}),
      ...(Array.isArray(agent.toolBindings)
        ? {
            toolBindings: (agent.toolBindings as unknown[]).filter(
              (entry): entry is Record<string, unknown> =>
                Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
            ) as NonNullable<AgentProfile["agent"]["toolBindings"]>,
          }
        : {}),
      ...(agent.webSearchProvider === "tavily" || agent.webSearchProvider === "brave" || agent.webSearchProvider === "exa" ? { webSearchProvider: agent.webSearchProvider } : {}),
      ...(Array.isArray(agent.mcpConnectionConfigIds) ? { mcpConnectionConfigIds: agent.mcpConnectionConfigIds.map(String).filter(Boolean) } : {}),
      ...(Array.isArray(agent.mcpCatalogueIds) ? { mcpCatalogueIds: agent.mcpCatalogueIds.map(String).filter(Boolean) } : {}),
      ...(knowledgeBases ? { knowledgeBases } : {}),
      ...(agent.citationMode ? { citationMode: agent.citationMode as AgentProfile["agent"]["citationMode"] } : {}),
      ...(agent.sessionPolicy && typeof agent.sessionPolicy === "object" ? { sessionPolicy: agent.sessionPolicy as Record<string, unknown> } : {}),
      ...(agent.limits && typeof agent.limits === "object" ? { limits: agent.limits as Record<string, unknown> } : {}),
      ...(agent.metadata && typeof agent.metadata === "object" ? { metadata: agent.metadata as Record<string, unknown> } : {}),
    },
    ...(Array.isArray(value.testTools) ? { testTools: value.testTools.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") } : {}),
  };
}

export function profileHash(profile: AgentProfile): string {
  return createHash("sha256").update(JSON.stringify(profile)).digest("hex");
}

function mimeType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".md":
    case ".markdown":
      return "text/markdown";
    case ".json":
      return "application/json";
    case ".csv":
      return "text/csv";
    case ".html":
      return "text/html";
    default:
      return "text/plain";
  }
}

async function expandDocuments(profilePath: string, patterns: string[]): Promise<string[]> {
  const base = dirname(resolve(profilePath));
  const files = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.includes("*")) {
      const directory = resolve(base, dirname(pattern));
      const namePattern = basename(pattern);
      const regex = new RegExp(`^${namePattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile() && regex.test(entry.name)) files.add(join(directory, entry.name));
      }
      continue;
    }
    const path = isAbsolute(pattern) ? pattern : resolve(base, pattern);
    files.add(path);
  }
  return [...files].sort();
}

async function waitForKnowledge(client: AgentServerClient, kbId: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  let lastPending = true;
  while (Date.now() - started < timeoutMs) {
    const [documents, jobs] = await Promise.all([
      client.knowledgeDocuments(kbId),
      client.knowledgeJobs(kbId),
    ]);
    const pendingStatus = new Set(["queued", "pending", "running", "processing", "indexing"]);
    const documentPending = documents.some((document) => pendingStatus.has(String(document.status ?? document.indexStatus ?? "").toLowerCase()));
    const jobPending = jobs.some((job) => pendingStatus.has(String(job.status ?? "").toLowerCase()));
    lastPending = documentPending || jobPending;
    if (!lastPending) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (lastPending) throw new Error(`knowledge base ${kbId} did not finish indexing within ${Math.round(timeoutMs / 1000)}s`);
}

export async function uploadKnowledgeDocuments(
  client: AgentServerClient,
  kbId: string,
  documents: Array<{ filename: string; bytes: Uint8Array }>,
): Promise<void> {
  for (const document of documents) {
    const upload = await client.createKnowledgeUploadSession(kbId, {
      filename: document.filename,
      mimeType: mimeType(document.filename),
      sizeBytes: document.bytes.byteLength,
    });
    const sessionId = text(upload.id) || text(upload.uploadSession && typeof upload.uploadSession === "object" ? (upload.uploadSession as Record<string, unknown>).id : undefined);
    if (!sessionId) throw new Error(`agent server did not return an upload session for ${document.filename}`);
    await client.uploadKnowledgeBytes(kbId, sessionId, document.bytes);
    await client.completeKnowledgeUpload(kbId, sessionId);
  }
  await waitForKnowledge(client, kbId);
}

async function ensureKnowledgeBase(
  client: AgentServerClient,
  profilePath: string,
  spec: AgentProfileKnowledge,
): Promise<{ id: string; name: string }> {
  const existing = (await client.knowledgeBases()).find((kb) => text(kb.name) === spec.name);
  const knowledgeBase = existing ?? await client.createKnowledgeBase(spec.name, spec.description);
  const id = text(knowledgeBase.id);
  if (!id) throw new Error(`agent server did not return an id for knowledge base ${spec.name}`);
  if (spec.documents?.length) {
    const documents = await expandDocuments(profilePath, spec.documents);
    if (documents.length === 0) throw new Error(`no documents matched for knowledge base ${spec.name}`);
    await uploadKnowledgeDocuments(
      client,
      id,
      await Promise.all(documents.map(async (path) => ({ filename: basename(path), bytes: new Uint8Array(await readFile(path)) }))),
    );
  }
  return { id, name: spec.name };
}

function latestConfig(detail: Record<string, unknown>): { versionId?: string; version?: number; config?: Record<string, unknown> } {
  const versions = Array.isArray(detail.versions) ? detail.versions : [];
  const latest = versions
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0))[0];
  if (!latest) return {};
  return {
    ...(text(latest.id) ? { versionId: text(latest.id) } : {}),
    ...(latest.version !== undefined ? { version: Number(latest.version) } : {}),
    ...(latest.config && typeof latest.config === "object" ? { config: latest.config as Record<string, unknown> } : {}),
  };
}

export async function deployAgentProfile(options: {
  client: AgentServerClient;
  connectionId: string;
  profile: AgentProfile;
  hash: string;
  knowledgeBaseIds: string[];
}): Promise<ProfileApplicationResult> {
  const { client, profile, hash, knowledgeBaseIds } = options;
  const config: Record<string, unknown> = {
    instructions: profile.agent.instructions,
    model: profile.agent.model,
    ...(profile.agent.builtinTools ? { builtinTools: profile.agent.builtinTools } : {}),
    ...(profile.agent.webSearchProvider ? { webSearchProvider: profile.agent.webSearchProvider } : {}),
    ...(profile.agent.tools ? { tools: profile.agent.tools } : {}),
    ...(profile.agent.toolIds?.length ? { toolIds: profile.agent.toolIds } : {}),
    ...(knowledgeBaseIds.length ? { knowledgeBaseIds } : {}),
    ...(profile.agent.citationMode ? { citationMode: profile.agent.citationMode } : {}),
    ...(profile.agent.sessionPolicy ? { sessionPolicy: profile.agent.sessionPolicy } : {}),
    ...(profile.agent.limits ? { limits: profile.agent.limits } : {}),
    metadata: {
      ...(profile.agent.metadata ?? {}),
      evalProfileId: profile.id,
      evalProfileHash: hash,
    },
  };
  const agents = await client.agents();
  const existing: AgentSummary | undefined = agents.find((agent) => agent.name === profile.agent.name);
  if (!existing) {
    const created = await client.createAgent(profile.agent.name, config);
    const agentId = text(created.id);
    if (!agentId) throw new Error("agent server did not return an agent id");
    const versionId = text(created.versionId) ?? text(created.version_id);
    if (!versionId) throw new Error("agent server did not return a version id");
    const deployed = await client.deploy(agentId, versionId);
    return {
      connectionId: options.connectionId,
      profileId: profile.id,
      profileHash: hash,
      agentId,
      versionId,
      version: Number(created.version ?? 1),
      deploymentId: text(deployed.id),
      knowledgeBaseIds,
      createdAgent: true,
      createdVersion: true,
    };
  }
  const detail = await client.agent(existing.id);
  const latest = latestConfig(detail);
  const latestHash = text((latest.config?.metadata as Record<string, unknown> | undefined)?.evalProfileHash);
  const sortedIds = (value: unknown): string => (Array.isArray(value) ? value.map(String).sort().join(",") : "");
  const toolsMatch = sortedIds(latest.config?.toolIds) === sortedIds(config.toolIds);
  if (latestHash === hash && toolsMatch) {
    const deploymentId = existing.deploymentId ?? text((await client.deploy(existing.id, latest.versionId)).id);
    return {
      connectionId: options.connectionId,
      profileId: profile.id,
      profileHash: hash,
      agentId: existing.id,
      versionId: latest.versionId ?? existing.latestVersionId ?? "",
      version: latest.version ?? existing.latestVersion ?? 1,
      deploymentId,
      knowledgeBaseIds,
      createdAgent: false,
      createdVersion: false,
    };
  }
  const created = await client.createVersion(existing.id, config);
  const versionId = text(created.id);
  if (!versionId) throw new Error("agent server did not return a version id");
  const deployed = await client.deploy(existing.id, versionId);
  return {
    connectionId: options.connectionId,
    profileId: profile.id,
    profileHash: hash,
    agentId: existing.id,
    versionId,
    version: Number(created.version ?? (existing.latestVersion ?? 0) + 1),
    deploymentId: text(deployed.id),
    knowledgeBaseIds,
    createdAgent: false,
    createdVersion: true,
  };
}

export async function applyAgentProfile(options: {
  connectionId: string;
  profilePath: string;
  connectionsPath?: string;
  timeoutMs?: number;
}): Promise<ProfileApplicationResult> {
  const connection = await getConnection(options.connectionId, options.connectionsPath);
  if (!connection) throw new Error("connection not found");
  const raw = JSON.parse(await readFile(options.profilePath, "utf8"));
  const profile = validateAgentProfile(raw);
  const hash = profileHash(profile);
  const client = new AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
  const knowledgeBaseIds: string[] = [];
  for (const spec of profile.agent.knowledgeBases ?? []) {
    const kb = await ensureKnowledgeBase(client, options.profilePath, spec);
    knowledgeBaseIds.push(kb.id);
  }
  return deployAgentProfile({ client, connectionId: connection.id, profile, hash, knowledgeBaseIds });
}
