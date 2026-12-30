import type { TargetConfig } from "@kasitek/evals-contracts";

export interface AgentServerIdentity {
  tenantId: string;
  principalId: string;
  role: "admin" | "user";
  grants: string[];
  serverVersion?: string;
}

export interface AgentSummary {
  id: string;
  name: string;
  latestVersion?: number;
  latestVersionId?: string;
  deploymentId?: string;
  model?: string;
  description?: string;
  createdAt?: string;
}

export interface AgentServerHealth {
  ok: boolean;
  status?: string;
}

export interface AgentServerClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export function normalizeAgentServerUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("agent server URL must use http or https");
  }
  if (url.username || url.password) throw new Error("agent server URL must not include credentials");
  return `${url.toString().replace(/\/+$/, "")}/`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export class AgentServerClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string>;

  constructor(options: AgentServerClientOptions) {
    this.baseUrl = normalizeAgentServerUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.headers = options.headers ?? {};
  }

  private async request(path: string, init: RequestInit = {}): Promise<{ response: Response; payload: unknown }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...this.headers,
      ...(init.headers as Record<string, string> | undefined),
    };
    const response = await fetch(new URL(path, this.baseUrl), {
      ...init,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      // Plain text response.
    }
    if (!response.ok) {
      const object = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
      const error = object.error && typeof object.error === "object" ? object.error as Record<string, unknown> : {};
      throw new Error(`Agent server ${path}: ${stringValue(error.message) ?? `HTTP ${response.status}`}`);
    }
    return { response, payload };
  }

  async health(): Promise<AgentServerHealth> {
    const { response, payload } = await this.request("/health");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return { ok: response.ok, status: stringValue(value.status) };
  }

  async identity(): Promise<AgentServerIdentity> {
    try {
      const { payload } = await this.request("/v1/auth/me");
      const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
      return {
        tenantId: stringValue(value.tenantId) ?? "unknown",
        principalId: stringValue(value.principalId) ?? "unknown",
        role: value.role === "admin" ? "admin" : "user",
        grants: Array.isArray(value.grants) ? value.grants.map(String) : [],
        ...(stringValue(value.serverVersion) ? { serverVersion: stringValue(value.serverVersion)! } : {}),
      };
    } catch (error) {
      if (error instanceof Error && /HTTP 404/.test(error.message)) {
        return { tenantId: "unknown", principalId: "unknown", role: "user", grants: [] };
      }
      throw error;
    }
  }

  async agents(): Promise<AgentSummary[]> {
    const { payload } = await this.request("/v1/agents");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.agents) ? value.agents : [];
    return rows
      .map((row) => row && typeof row === "object" ? row as Record<string, unknown> : {})
      .map((row) => ({
        id: String(row.id ?? ""),
        name: String(row.name ?? row.id ?? ""),
        ...(row.latest_version !== undefined ? { latestVersion: Number(row.latest_version) } : {}),
        ...(stringValue(row.latest_version_id) ? { latestVersionId: stringValue(row.latest_version_id)! } : {}),
        ...(stringValue(row.deployment_id) ? { deploymentId: stringValue(row.deployment_id)! } : {}),
        ...(stringValue(row.model) ? { model: stringValue(row.model)! } : {}),
        ...(stringValue(row.description) ? { description: stringValue(row.description)! } : {}),
        ...(stringValue(row.created_at) ? { createdAt: stringValue(row.created_at)! } : {}),
      }))
      .filter((agent) => agent.id && agent.name);
  }

  async agent(id: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/agents/${encodeURIComponent(id)}`);
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async session(id: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/sessions/${encodeURIComponent(id)}`);
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async run(id: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/runs/${encodeURIComponent(id)}`);
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async createAgent(name: string, config: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/agents", {
      method: "POST",
      body: JSON.stringify({ name, config }),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async createVersion(agentId: string, config: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/agents/${encodeURIComponent(agentId)}/versions`, {
      method: "POST",
      body: JSON.stringify({ config }),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async deploy(agentId: string, versionId?: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/agents/${encodeURIComponent(agentId)}/deploy`, {
      method: "POST",
      body: JSON.stringify(versionId ? { versionId } : {}),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async createKnowledgeBase(name: string, description?: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/knowledge-bases", {
      method: "POST",
      body: JSON.stringify({ name, ...(description ? { description } : {}) }),
    });
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return value.knowledgeBase && typeof value.knowledgeBase === "object" ? value.knowledgeBase as Record<string, unknown> : value;
  }

  async knowledgeBases(): Promise<Record<string, unknown>[]> {
    const { payload } = await this.request("/v1/knowledge-bases");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.knowledgeBases) ? value.knowledgeBases : Array.isArray(value.knowledge_bases) ? value.knowledge_bases : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async knowledgeHealth(id: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/knowledge-bases/${encodeURIComponent(id)}/health`);
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async knowledgeBase(id: string): Promise<{ knowledgeBase?: Record<string, unknown>; stats?: Record<string, unknown> }> {
    const { payload } = await this.request(`/v1/knowledge-bases/${encodeURIComponent(id)}`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const knowledgeBase = value.knowledgeBase && typeof value.knowledgeBase === "object"
      ? value.knowledgeBase as Record<string, unknown>
      : undefined;
    const stats = value.stats && typeof value.stats === "object"
      ? value.stats as Record<string, unknown>
      : undefined;
    return {
      ...(knowledgeBase ? { knowledgeBase } : {}),
      ...(stats ? { stats } : {}),
    };
  }

  async agentKnowledgeBases(
    agentId: string,
    versionId?: string,
  ): Promise<{ versionId?: string; knowledgeBases: Record<string, unknown>[] }> {
    const query = versionId ? `?versionId=${encodeURIComponent(versionId)}` : "";
    const { payload } = await this.request(`/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases${query}`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.knowledgeBases) ? value.knowledgeBases : [];
    return {
      ...(stringValue(value.versionId) ? { versionId: stringValue(value.versionId)! } : {}),
      knowledgeBases: rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object"),
    };
  }

  async createKnowledgeUploadSession(kbId: string, input: { filename: string; mimeType: string; sizeBytes: number }): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return value.uploadSession && typeof value.uploadSession === "object" ? value.uploadSession as Record<string, unknown> : value;
  }

  async uploadKnowledgeBytes(kbId: string, sessionId: string, bytes: Uint8Array, part = 1): Promise<void> {
    const response = await fetch(new URL(`/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}?part=${part}`, this.baseUrl), {
      method: "PUT",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/octet-stream",
        ...this.headers,
      },
      body: bytes,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Agent server knowledge upload: HTTP ${response.status}${text ? ` ${text}` : ""}`);
    }
  }

  async completeKnowledgeUpload(kbId: string, sessionId: string, checksum?: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(sessionId)}/complete`, {
      method: "POST",
      body: JSON.stringify(checksum ? { checksum } : {}),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async knowledgeDocuments(kbId: string): Promise<Record<string, unknown>[]> {
    const { payload } = await this.request(`/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents?limit=100`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.documents) ? value.documents : Array.isArray(value.items) ? value.items : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async knowledgeJobs(kbId: string): Promise<Record<string, unknown>[]> {
    const { payload } = await this.request(`/v1/knowledge-bases/${encodeURIComponent(kbId)}/jobs?limit=100`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.jobs) ? value.jobs : Array.isArray(value.items) ? value.items : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async tools(): Promise<Array<Record<string, unknown>>> {
    const { payload } = await this.request("/v1/tools");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.tools) ? value.tools : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async tool(id: string): Promise<{ tool?: Record<string, unknown>; versions: Record<string, unknown>[] }> {
    const { payload } = await this.request(`/v1/tools/${encodeURIComponent(id)}`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const tool = value.tool && typeof value.tool === "object" ? value.tool as Record<string, unknown> : undefined;
    const versions = Array.isArray(value.versions)
      ? value.versions.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
      : [];
    return { ...(tool ? { tool } : {}), versions };
  }

  async approvalPolicies(query: { scopeType?: string; scopeId?: string } = {}): Promise<Array<Record<string, unknown>>> {
    const params = new URLSearchParams();
    if (query.scopeType) params.set("scopeType", query.scopeType);
    if (query.scopeId) params.set("scopeId", query.scopeId);
    const suffix = params.toString() ? `?${params.toString()}` : "";
    const { payload } = await this.request(`/v1/approval-policies${suffix}`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.policies) ? value.policies : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async httpConnections(): Promise<Array<Record<string, unknown>>> {
    const { payload } = await this.request("/v1/http-connections");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.connections) ? value.connections : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async httpConnection(id: string): Promise<Record<string, unknown> | undefined> {
    const { payload } = await this.request(`/v1/http-connections/${encodeURIComponent(id)}`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return value.connection && typeof value.connection === "object"
      ? value.connection as Record<string, unknown>
      : undefined;
  }

  async models(): Promise<{ provider: string | null; current: string | null; models: Array<{ id: string; name?: string; free?: boolean; contextLength?: number }> }> {
    const { payload } = await this.request("/v1/models");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.models) ? value.models : [];
    return {
      provider: typeof value.provider === "string" ? value.provider : null,
      current: typeof value.current === "string" ? value.current : null,
      models: rows
        .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && typeof (row as Record<string, unknown>).id === "string")
        .map((row) => ({
          id: String(row.id),
          ...(typeof row.name === "string" ? { name: row.name } : {}),
          ...(row.free === true ? { free: true } : {}),
          ...(typeof row.contextLength === "number" ? { contextLength: row.contextLength } : {}),
        })),
    };
  }

  async providerConfig(): Promise<{ provider: Record<string, unknown> | null; presets: Array<Record<string, unknown>> }> {
    const { payload } = await this.request("/v1/providers");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const presets = Array.isArray(value.presets) ? value.presets.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object") : [];
    const provider = value.provider && typeof value.provider === "object" ? value.provider as Record<string, unknown> : null;
    return { provider, presets };
  }

  async saveProviderConfig(input: { provider: string; baseUrl?: string; model?: string; apiKey?: string }): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/providers", {
      method: "PUT",
      body: JSON.stringify(input),
    });
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return value.provider && typeof value.provider === "object" ? value.provider as Record<string, unknown> : value;
  }

  async testProvider(input: { provider: string; baseUrl?: string; apiKey?: string }): Promise<{ ok: boolean; models: number }> {
    const { payload } = await this.request("/v1/providers/test", {
      method: "POST",
      body: JSON.stringify(input),
    });
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return { ok: value.ok === true, models: Number(value.models ?? 0) };
  }

  async webSearch(): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/web-search");
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async saveWebSearch(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/web-search", {
      method: "PUT",
      body: JSON.stringify(input),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async testWebSearch(input: { provider: string; apiKey?: string; baseUrl?: string }): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/web-search/test", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async mcpConnections(): Promise<Array<Record<string, unknown>>> {
    const { payload } = await this.request("/v1/mcp/connections");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.connections) ? value.connections : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async mcpConnection(id: string): Promise<Record<string, unknown> | undefined> {
    const { payload } = await this.request(`/v1/mcp/connections/${encodeURIComponent(id)}`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return value.connection && typeof value.connection === "object"
      ? value.connection as Record<string, unknown>
      : undefined;
  }

  async mcpCatalogue(): Promise<Array<Record<string, unknown>>> {
    const { payload } = await this.request("/v1/mcp/catalogue");
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.entries) ? value.entries : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async createMcpConnection(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/mcp/connections", {
      method: "POST",
      body: JSON.stringify(input),
    });
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return value.connection && typeof value.connection === "object" ? value.connection as Record<string, unknown> : value;
  }

  async deleteMcpConnection(id: string): Promise<void> {
    await this.request(`/v1/mcp/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async discoverMcpConnection(id: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/mcp/connections/${encodeURIComponent(id)}/discover`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return value.connection && typeof value.connection === "object" ? value.connection as Record<string, unknown> : value;
  }

  async startMcpOAuth(id: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/mcp/connections/${encodeURIComponent(id)}/oauth/start`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async mcpConnectionTools(id: string): Promise<Array<Record<string, unknown>>> {
    const { payload } = await this.request(`/v1/mcp/connections/${encodeURIComponent(id)}/tools`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.tools) ? value.tools : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async createSession(input: { deploymentId?: string; agentId?: string; model?: string | null; title?: string | null }): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/sessions", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async getSession(id: string, options: { limit?: number; before?: number } = {}): Promise<Record<string, unknown>> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before !== undefined) query.set("before", String(options.before));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const { payload } = await this.request(`/v1/sessions/${encodeURIComponent(id)}${suffix}`);
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async patchSession(id: string, input: { model?: string | null; title?: string | null }): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return value.session && typeof value.session === "object" ? value.session as Record<string, unknown> : value;
  }

  async sendSessionMessage(id: string, input: { content: string; idempotencyKey?: string; model?: string | null }): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/sessions/${encodeURIComponent(id)}/messages`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async cancelSession(id: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST", body: JSON.stringify({}) });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async closeSession(id: string): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/sessions/${encodeURIComponent(id)}/close`, { method: "POST", body: JSON.stringify({}) });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async sessionActivity(id: string, options: { after?: string; limit?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams();
    if (options.after) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const { payload } = await this.request(`/v1/sessions/${encodeURIComponent(id)}/activity${suffix}`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.events) ? value.events : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async sessionApprovals(sessionId: string): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ sessionId, status: "pending", limit: "50" });
    const { payload } = await this.request(`/v1/approvals?${query.toString()}`);
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const rows = Array.isArray(value.approvals) ? value.approvals : [];
    return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  async decideApproval(id: string, input: { approved: boolean; scope?: string }): Promise<Record<string, unknown>> {
    const { payload } = await this.request(`/v1/approvals/${encodeURIComponent(id)}/decision`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }

  async createTool(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { payload } = await this.request("/v1/tools", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  }
}

export function targetConfigForAgent(
  connection: { id: string; baseUrl: string; apiKey: string },
  agent: { id: string; name: string; deploymentId?: string },
): TargetConfig {
  return {
    id: `agent-${agent.id}`,
    title: agent.name,
    adapter: "agent-server",
    baseUrl: connection.baseUrl,
    apiKey: connection.apiKey,
    agentId: agent.id,
    ...(agent.deploymentId ? { deploymentId: agent.deploymentId } : {}),
  } as TargetConfig;
}
