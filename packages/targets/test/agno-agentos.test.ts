import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskSpec, TrialContext } from "@kasitek/evals-contracts";
import {
  AgnoAgentOSClient,
  AgnoAgentOSError,
  AgnoAgentOSTargetAdapter,
} from "../src/agno-agentos.js";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  }
});

async function readBody(req: any): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function startFakeAgentOS() {
  const state = {
    components: new Map<string, { component_id: string; name: string; description?: string; current_version: number; config: Record<string, unknown>; stage: string }>(),
    requests: [] as Array<{ method: string; path: string; auth?: string; contentType?: string; body: string }>,
    failRunStatus: 0,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = await readBody(req);
    state.requests.push({
      method,
      path: url.pathname,
      ...(req.headers.authorization ? { auth: String(req.headers.authorization) } : {}),
      ...(req.headers["content-type"] ? { contentType: String(req.headers["content-type"]) } : {}),
      body,
    });
    const json = (status: number, payload: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(payload));
    };
    if (method === "GET" && url.pathname === "/health") {
      json(200, { status: "ok", instantiated_at: "2026-01-01T00:00:00Z" });
      return;
    }
    if (req.headers.authorization !== "Bearer test-key") {
      json(401, { detail: "unauthorized" });
      return;
    }
    if (method === "GET" && url.pathname === "/agents") {
      json(200, []);
      return;
    }
    const componentMatch = url.pathname.match(/^\/components\/([^/]+)$/);
    if (method === "GET" && componentMatch) {
      const id = decodeURIComponent(componentMatch[1]!);
      const component = state.components.get(id);
      if (!component) {
        json(404, { detail: `Component ${id} not found` });
        return;
      }
      json(200, {
        component_id: component.component_id,
        component_type: "agent",
        name: component.name,
        ...(component.description ? { description: component.description } : {}),
        current_version: component.current_version,
        created_at: 1,
      });
      return;
    }
    if (method === "PATCH" && componentMatch) {
      const id = decodeURIComponent(componentMatch[1]!);
      const component = state.components.get(id);
      if (!component) {
        json(404, { detail: `Component ${id} not found` });
        return;
      }
      const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
      if (typeof parsed.name === "string") component.name = parsed.name;
      if (typeof parsed.description === "string") component.description = parsed.description;
      json(200, { component_id: id, component_type: "agent", name: component.name, current_version: component.current_version, created_at: 1 });
      return;
    }
    if (method === "POST" && url.pathname === "/components") {
      const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
      const id = String(parsed.component_id);
      if (state.components.has(id)) {
        json(409, { detail: "already exists" });
        return;
      }
      const component = {
        component_id: id,
        name: String(parsed.name),
        ...(typeof parsed.description === "string" ? { description: parsed.description } : {}),
        current_version: 1,
        config: parsed.config as Record<string, unknown>,
        stage: String(parsed.stage ?? "draft"),
      };
      state.components.set(id, component);
      json(201, { component_id: id, component_type: "agent", name: component.name, current_version: 1, created_at: 1 });
      return;
    }
    const configMatch = url.pathname.match(/^\/components\/([^/]+)\/configs(?:\/(current))?$/);
    if (configMatch) {
      const id = decodeURIComponent(configMatch[1]!);
      const component = state.components.get(id);
      if (!component) {
        json(404, { detail: `Component ${id} not found` });
        return;
      }
      if (method === "GET" && configMatch[2] === "current") {
        json(200, { component_id: id, version: component.current_version, stage: component.stage, config: component.config, created_at: 1 });
        return;
      }
      if (method === "POST" && !configMatch[2]) {
        const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
        component.current_version += 1;
        component.config = parsed.config as Record<string, unknown>;
        component.stage = String(parsed.stage ?? "draft");
        json(201, { component_id: id, version: component.current_version, stage: component.stage, config: component.config, created_at: 1 });
        return;
      }
    }
    const runMatch = url.pathname.match(/^\/agents\/([^/]+)\/runs$/);
    if (method === "POST" && runMatch) {
      if (state.failRunStatus) {
        json(state.failRunStatus, { detail: "run failed" });
        return;
      }
      const id = decodeURIComponent(runMatch[1]!);
      if (!state.components.has(id)) {
        json(404, { detail: "agent missing" });
        return;
      }
      json(200, {
        run_id: "run-1",
        agent_id: id,
        session_id: "session-1",
        content: "132",
        status: "COMPLETED",
        metrics: {
          input_tokens: 209,
          output_tokens: 19,
          total_tokens: 228,
          cost: 0.00004275,
          duration: 3.5,
          details: { model: [{ id: "openai/gpt-4o-mini" }] },
        },
        messages: [
          { role: "user", content: "Compute 12 * 11" },
          { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "multiply", arguments: "{\"a\":12,\"b\":11}" } }] },
          { role: "tool", tool_call_id: "call-1", tool_name: "multiply", content: "{\"result\":132}" },
          { role: "assistant", content: "132", metrics: { total_tokens: 126 } },
        ],
        tools: [
          { tool_call_id: "call-1", tool_name: "multiply", tool_args: { a: 12, b: 11 }, tool_call_error: false, result: "{\"result\":132}" },
        ],
      });
      return;
    }
    json(404, { detail: `${method} ${url.pathname} not found` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { state, baseUrl: `http://127.0.0.1:${port}` };
}

describe("Agno AgentOS client and target adapter", () => {
  it("creates, updates idempotently and reads published components through /components", async () => {
    const fake = await startFakeAgentOS();
    const client = new AgnoAgentOSClient({ baseUrl: fake.baseUrl, apiKey: "test-key" });
    const health = await client.health();
    expect(health).toMatchObject({ ok: true, status: "ok", agentCount: 0 });

    const config = {
      name: "Agno Support",
      instructions: "Answer using policy.",
      model: { id: "openai/gpt-4o-mini", provider: "OpenAI" },
      tools: [],
    };
    const first = await client.deployAgent({
      agentId: "agno-support",
      name: "Agno Support",
      description: "Support agent",
      config,
    });
    expect(first).toEqual({ agentId: "agno-support", version: 1, created: true, changed: true, protocol: "components" });
    expect(fake.state.requests.every((request) => request.auth === "Bearer test-key" || request.path === "/health")).toBe(true);
    expect(fake.state.components.get("agno-support")).toMatchObject({ current_version: 1, stage: "published", config });

    const second = await client.deployAgent({ agentId: "agno-support", name: "Agno Support", description: "Support agent", config });
    expect(second).toEqual({ agentId: "agno-support", version: 1, created: false, changed: false, protocol: "components" });

    const updated = await client.deployAgent({
      agentId: "agno-support",
      name: "Agno Support",
      description: "Support agent",
      config: { ...config, instructions: "Use the updated policy." },
    });
    expect(updated).toEqual({ agentId: "agno-support", version: 2, created: false, changed: true, protocol: "components" });
    expect(fake.state.components.get("agno-support")?.config.instructions).toBe("Use the updated policy.");
    expect(fake.state.requests.some((request) => request.path === "/components/agno-support/configs" && request.method === "POST")).toBe(true);
  });

  it("runs an agent with multipart message fields and maps response evidence", async () => {
    const fake = await startFakeAgentOS();
    const client = new AgnoAgentOSClient({ baseUrl: fake.baseUrl, apiKey: "test-key" });
    await client.deployAgent({
      agentId: "agno-support",
      name: "Agno Support",
      config: { name: "Agno Support", instructions: "Answer", model: { id: "gpt-4o-mini", provider: "OpenAI" } },
    });
    const adapter = new AgnoAgentOSTargetAdapter({
      id: "target-agno",
      baseUrl: fake.baseUrl,
      apiKey: "test-key",
      agentId: "agno-support",
      sessionIdPrefix: "spectra:run-1:trial-1",
    });
    await expect(adapter.healthCheck()).resolves.toMatchObject({ ok: true });
    const task = {
      id: "calc",
      title: "Calculate",
      turns: [{ content: "Compute 12 * 11" }],
      graders: [],
    } as unknown as TaskSpec;
    const context = {
      runId: "run-1",
      trial: 1,
      signal: new AbortController().signal,
    } as unknown as TrialContext;
    const execution = await adapter.runTrial(task, context);
    expect(execution.status).toBe("completed");
    expect(execution.finalOutput).toBe("132");
    expect(execution.metrics).toMatchObject({
      latencyMs: 3500,
      turns: 1,
      modelCalls: 1,
      toolCalls: 1,
      inputTokens: 209,
      outputTokens: 19,
      totalTokens: 228,
      costUsd: 0.00004275,
      costSource: "reported",
    });
    expect(execution.toolCalls).toEqual([
      { id: "call-1", name: "multiply", arguments: { a: 12, b: 11 }, result: { result: 132 }, status: "ok" },
    ]);
    expect(execution.transcript.map((entry) => entry.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(execution.externalExecution).toMatchObject({ provider: "agno", sessionId: "session-1", runIds: ["run-1"] });
    const runRequest = fake.state.requests.find((request) => request.path === "/agents/agno-support/runs")!;
    expect(runRequest.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(runRequest.body).toContain('name="message"');
    expect(runRequest.body).toContain("Compute 12 * 11");
    expect(runRequest.body).toContain('name="stream"');
    expect(runRequest.body).toContain("false");
    expect(runRequest.body).toContain('name="session_id"');
    expect(runRequest.body).toContain("spectra:run-1:trial-1:calc:1");

    // Credentials in errors are redacted.
    fake.state.failRunStatus = 500;
    const failed = await adapter.runTrial(task, context);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/Agno AgentOS run failed with HTTP 500/);
    expect(failed.error).not.toContain("test-key");
    const clientError = new AgnoAgentOSError("x", "AGNO_X", 502);
    expect(clientError.status).toBe(502);
  });

  it("fails closed when Agno health or run is unauthorized and reads current config", async () => {
    const fake = await startFakeAgentOS();
    const wrong = new AgnoAgentOSClient({ baseUrl: fake.baseUrl, apiKey: "wrong-key" });
    await expect(wrong.health()).resolves.toMatchObject({ ok: true, status: "ok" });
    await expect(wrong.getComponent("missing")).rejects.toMatchObject({ code: "AGNO_COMPONENT_READ_FAILED", status: 401 });
    await expect(wrong.listAgents()).rejects.toMatchObject({ code: "AGNO_LIST_FAILED", status: 401 });
    expect(() => new AgnoAgentOSClient({ baseUrl: "http://user:pass@example.test" })).toThrow(/credentials/);
    const client = new AgnoAgentOSClient({ baseUrl: fake.baseUrl, apiKey: "test-key" });
    await client.deployAgent({
      agentId: "agno-config",
      name: "Agno Config",
      config: { name: "Agno Config", instructions: "Do it.", model: { id: "gpt-4o-mini", provider: "OpenAI" } },
    });
    await expect(client.getCurrentConfig("agno-config")).resolves.toMatchObject({
      version: 1,
      config: { instructions: "Do it." },
    });
  });
});
