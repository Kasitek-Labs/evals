import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { LOCAL_HOST_POLICY, managedHostPolicy, negotiateCapabilities } from "@kasitek/evals-contracts";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  TargetConfig,
  TaskSpec,
  TrialContext,
} from "@kasitek/evals-contracts";
import {
  CliProcessTargetAdapter,
  FixtureTargetAdapter,
  HttpJsonTargetAdapter,
  AgentServerTargetAdapter,
  ModelDirectTargetAdapter,
  parseTargetText,
  redactTargetConfig,
} from "../src/index.js";

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function listen(handler: (request: IncomingMessage, response: ServerResponse, body: string) => void): Promise<{ baseUrl: string }> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    handler(request, response, Buffer.concat(chunks).toString("utf8"));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}` };
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function task(): TaskSpec {
  return {
    id: "hello",
    title: "Hello",
    turns: [{ content: "say hello" }],
    graders: [{ type: "text", op: "contains", value: "hello" }],
    referenceSolution: {
      finalOutput: "hello from fixture",
      toolCalls: [{ id: "c1", name: "echo", arguments: { value: "hello" }, status: "ok" }],
      metrics: { totalTokens: 12 },
    },
  };
}

async function environment(overrides: Partial<EnvironmentHandle> = {}): Promise<EnvironmentHandle> {
  return {
    id: "env",
    provider: "none",
    env: {},
    async snapshot() { return { state: {}, sideEffects: [] }; },
    async teardown() {},
    ...overrides,
  };
}

async function context(config: TargetConfig): Promise<TrialContext> {
  return {
    runId: "run",
    suite: { schemaVersion: "1.0", id: "suite", title: "Suite", suiteKind: "regression", tasks: [task()] },
    task: task(),
    trial: 1,
    environment: await environment(),
    target: config,
    signal: new AbortController().signal,
  };
}

const base = (adapter: TargetConfig["adapter"], overrides: Partial<TargetConfig> = {}): TargetConfig => ({
  id: "target",
  title: "Target",
  adapter,
  ...overrides,
});

describe("target adapters", () => {
  it("interpolates target config environment variables", () => {
    const config = parseTargetText(
      `id: local
title: Local
adapter: http-json
baseUrl: "\${BASE_URL}"
apiKey: "\${API_KEY}"
`,
      "yaml",
      { BASE_URL: "http://127.0.0.1:9999", API_KEY: "secret" } as NodeJS.ProcessEnv,
    );
    expect(config.baseUrl).toBe("http://127.0.0.1:9999");
    expect(config.apiKey).toBe("secret");
  });

  it("redacts credentials from target manifests", () => {
    const config = redactTargetConfig(
      base("http-json", {
        baseUrl: "http://127.0.0.1:9999",
        apiKey: "sk-secret",
        headers: { Authorization: "Bearer secret", "x-test": "ok" },
        env: { API_TOKEN: "secret", SAFE: "value" },
        secrets: { provider: "secret" },
      }),
    );
    expect(JSON.stringify(config)).not.toContain("sk-secret");
    expect(JSON.stringify(config)).not.toContain("Bearer secret");
    expect(config.headers?.["x-test"]).toBe("ok");
    expect(config.env?.SAFE).toBe("value");
  });

  it("runs the fixture adapter", async () => {
    const config = base("fixture");
    const adapter = new FixtureTargetAdapter(config);
    expect((await adapter.healthCheck()).ok).toBe(true);
    const execution = await adapter.runTrial(task(), await context(config));
    expect(execution.finalOutput).toBe("hello from fixture");
    expect(execution.toolCalls).toHaveLength(1);
    expect(execution.metrics.modelCalls).toBe(0);
  });

  it("runs an HTTP JSON target", async () => {
    const { baseUrl } = await listen((_request, response) => {
      json(response, 200, {
        output: "hello from http",
        transcript: ["hello from http"],
        toolCalls: [{ id: "c1", name: "echo", arguments: { value: "hello" }, status: "ok" }],
        metrics: { totalTokens: 21 },
      });
    });
    const config = base("http-json", { baseUrl, request: { method: "POST", path: "/run" } });
    const adapter = new HttpJsonTargetAdapter(config);
    const execution = await adapter.runTrial(task(), await context(config));
    expect(execution.finalOutput).toBe("hello from http");
    expect(execution.metrics.totalTokens).toBe(21);
    expect(execution.metrics.modelCalls).toBeUndefined();
  });

  it("runs a KasiTek server target through public endpoints", async () => {
    const events = [
      { type: "tool.requested", data: { callId: "c1", toolName: "echo", arguments: { value: "hello" } } },
      { type: "tool.completed", data: { callId: "c1", toolName: "echo", result: { ok: true }, isError: false } },
      { type: "turn.completed", data: { usage: { totalTokens: 30, costUsd: 0.001 } } },
    ];
    const { baseUrl } = await listen((request, response) => {
      const url = request.url ?? "/";
      if (url === "/health") return json(response, 200, { status: "ok" });
      if (url === "/v1/agents/agent-1") {
        return json(response, 200, {
          agent: { id: "agent-1", name: "Test Agent" },
          versions: [{
            id: "v1",
            version: 1,
            config: {
              instructions: "You are a test agent.",
              tuning: "Be brief.",
              model: { model: "deepseek-chat" },
              builtinTools: ["web_search"],
              knowledgeBaseIds: ["kb1"],
              tools: [{
                name: "echo",
                description: "Echo a value.",
                inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
              }],
            },
          }],
          deployments: [],
        });
      }
      if (url === "/v1/sessions" && request.method === "POST") return json(response, 200, { sessionId: "s1" });
      if (url === "/v1/sessions/s1/messages" && request.method === "POST") return json(response, 200, { runId: "r1" });
      if (url === "/v1/runs/r1") return json(response, 200, { run: { id: "r1", status: "completed", output: { output: "hello from server" } }, events });
      if (url === "/v1/sessions/s1?limit=500") {
        return json(response, 200, {
          messages: [
            { role: "user", content: "say hello" },
            { role: "assistant", content: "hello from server" },
          ],
        });
      }
      return json(response, 404, { error: { message: `unexpected ${url}` } });
    });
    const config = base("agent-server", { baseUrl, apiKey: "test", agentId: "agent-1", model: "deepseek-chat" });
    const adapter = new AgentServerTargetAdapter(config);
    expect((await adapter.healthCheck()).ok).toBe(true);
    const execution = await adapter.runTrial(task(), await context(config));
    expect(execution.finalOutput).toBe("hello from server");
    expect(execution.toolCalls).toHaveLength(1);
    expect(execution.metrics.totalTokens).toBe(30);
    // Legacy servers without model events do not get a fabricated model count.
    expect(execution.metrics.modelCalls).toBeUndefined();
    expect(execution.atifV2?.source).toBe("unavailable");
    expect(execution.atifV2?.runs[0]?.warnings.some((warning) => /HTTP 404/.test(warning))).toBe(true);
    expect(execution.atifV2?.losses?.length).toBeGreaterThan(0);
    expect(execution.trajectory?.schema_version).toBe("ATIF-v1.8");
    expect(execution.trajectory?.session_id).toBe("s1");
    expect(execution.trajectory?.agent.name).toBe("Test Agent");
    expect(execution.trajectory?.agent.version).toBe("1");
    const systemStep = execution.trajectory?.steps.find((step) => step.source === "system");
    expect(systemStep?.step_id).toBe(1);
    expect(systemStep?.message).toBe("You are a test agent.");
    expect(systemStep?.extra?.tuning).toBe("Be brief.");
    const definitions = JSON.stringify(execution.trajectory?.agent.tool_definitions);
    expect(definitions).toContain('"name":"echo"');
    expect(definitions).toContain('"name":"search_knowledge"');
    expect(definitions).toContain('"name":"web_search"');
    expect(execution.trajectory?.steps.some((step) => step.source === "agent" && step.tool_calls?.[0]?.function_name === "echo")).toBe(true);
    expect(execution.trajectory?.steps.some((step) => step.observation?.results.some((res) => res.source_call_id === "c1"))).toBe(true);
  });

  it("consumes native ATIF v2 trajectories from Nexus and uses reported metrics", async () => {
    const events = [
      { type: "turn.completed", data: { usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, costUsd: 0.001 } } },
      { type: "tool.requested", data: { callId: "c1", toolName: "echo", arguments: { value: "hello" } } },
      { type: "tool.completed", data: { callId: "c1", toolName: "echo", result: { ok: true }, isError: false } },
    ];
    const nativeTrajectory = [
      {
        type: "meta",
        meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" },
      },
      {
        type: "session",
        session_id: "s1",
        session: {
          final_metrics: {
            total_steps: 2,
            total_llm_calls: 3,
            total_input_tokens: 120,
            total_output_tokens: 30,
            total_cache_read_tokens: 8,
            total_reasoning_tokens: 4,
            total_cost_usd: 0.05,
            cost_source: "reported",
            total_duration_ms: 500,
          },
        },
      },
      {
        type: "trajectory",
        trajectory_id: "r1",
        session_id: "s1",
        trajectory: {
          status: "completed",
          agent: { name: "Nexus Agent", version: "4", model: { name: "served-model" } },
          step_count: 2,
          final_metrics: {
            total_steps: 2,
            total_llm_calls: 3,
            total_input_tokens: 120,
            total_output_tokens: 30,
            total_cache_read_tokens: 8,
            total_reasoning_tokens: 4,
            total_cost_usd: 0.05,
            cost_source: "reported",
            total_duration_ms: 500,
          },
        },
      },
      {
        type: "step",
        trajectory_id: "r1",
        session_id: "s1",
        step: {
          step_id: 1,
          source: "user",
          content: [{ type: "text", text: "say hello" }],
        },
      },
      {
        type: "step",
        trajectory_id: "r1",
        session_id: "s1",
        step: {
          step_id: 2,
          source: "agent",
          content: [{ type: "text", text: "hello from server" }],
          actions: [
            {
              action_id: "1:c1",
              name: "echo",
              arguments: { value: "hello" },
              output: [{ type: "data", data: { ok: true } }],
              errored: false,
            },
          ],
          stop_reason: "completed",
        },
      },
    ];
    const nativeEvents = [
      { type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "events" } },
      {
        type: "event",
        trajectory_id: "r1",
        event: { event_id: "ev-1", timestamp: "2026-01-01T00:00:00Z", step: { source: "user" } },
      },
      {
        type: "extension",
        trajectory_id: "r1",
        extension: {
          namespace: "com.kasitek.nexus.run-event",
          data: { event_id: "ev-1", event_type: "turn.started", payload: { turn: 1 } },
        },
      },
    ];
    const sessionRequests: Array<Record<string, unknown>> = [];
    const messageRequests: Array<Record<string, unknown>> = [];
    const { baseUrl } = await listen((request, response, body) => {
      const url = request.url ?? "/";
      if (url === "/health") return json(response, 200, { status: "ok" });
      if (url === "/v1/agents/agent-1") {
        return json(response, 200, {
          agent: { id: "agent-1", name: "Test Agent" },
          versions: [{ id: "v1", version: 1, config: { instructions: "Test.", model: { model: "served-model" } } }],
          deployments: [],
        });
      }
      if (url === "/v1/sessions" && request.method === "POST") {
        sessionRequests.push(JSON.parse(body || "{}") as Record<string, unknown>);
        return json(response, 200, { sessionId: "s1" });
      }
      if (url === "/v1/sessions/s1/messages" && request.method === "POST") {
        messageRequests.push(JSON.parse(body || "{}") as Record<string, unknown>);
        return json(response, 200, { runId: "r1" });
      }
      if (url === "/v1/runs/r1") {
        return json(response, 200, {
          run: { id: "r1", status: "completed", output: { output: "hello from server" } },
          events,
        });
      }
      if (url === "/v1/runs/r1/trajectory?format=atif-v2") {
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end(nativeTrajectory.map((line) => JSON.stringify(line)).join("\n") + "\n");
        return;
      }
      if (url === "/v1/runs/r1/trajectory?format=atif-v2-events") {
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end(nativeEvents.map((line) => JSON.stringify(line)).join("\n") + "\n");
        return;
      }
      if (url === "/v1/sessions/s1?limit=500") {
        return json(response, 200, {
          messages: [
            { role: "user", content: "say hello" },
            { role: "assistant", content: "hello from server" },
          ],
        });
      }
      return json(response, 404, { error: { message: `unexpected ${url}` } });
    });
    const config = base("agent-server", {
      baseUrl,
      apiKey: "test",
      agentId: "agent-1",
      options: {
        sessionTitle: "spectra:trial:trial-123",
        memoryTemporary: true,
        idempotencyKeyPrefix: "spectra:trial:trial-123",
      },
    });
    const execution = await new AgentServerTargetAdapter(config).runTrial(task(), await context(config));
    expect(execution.status).toBe("completed");
    expect(sessionRequests[0]).toMatchObject({
      agentId: "agent-1",
      title: "spectra:trial:trial-123",
      memoryTemporary: true,
    });
    expect(messageRequests[0]).toMatchObject({
      content: "say hello",
      idempotencyKey: "spectra:trial:trial-123:turn:0",
    });
    expect(execution.externalExecution).toEqual({
      provider: "nexus-agent-server",
      sessionId: "s1",
      sessionIds: ["s1"],
      runIds: ["r1"],
    });
    expect(execution.metrics.modelCalls).toBe(3);
    expect(execution.metrics.inputTokens).toBe(120);
    expect(execution.metrics.outputTokens).toBe(30);
    expect(execution.metrics.totalTokens).toBe(150);
    expect(execution.metrics.costUsd).toBe(0.05);
    expect(execution.atifV2?.source).toBe("native");
    expect(execution.atifV2?.producer).toBe("nexus-agent-server");
    expect(execution.atifV2?.coverage).toMatchObject({
      trajectory: "reported",
      model_calls: "reported",
      tools: "reported",
      tokens: "reported",
      cost: "reported",
    });
    expect(execution.atifV2?.warnings).toEqual([]);
    const run = execution.atifV2?.runs[0];
    expect(run?.runId).toBe("r1");
    expect(run?.sessionId).toBe("s1");
    expect(run?.documents.map((document) => document.format)).toEqual(["trajectories", "events"]);
    expect(run?.documents[0]?.recordCount).toBe(5);
    expect(run?.metrics).toMatchObject({ modelCalls: 3, toolCalls: 1, inputTokens: 120, outputTokens: 30, costUsd: 0.05 });
    // Legacy v1.8 trajectory remains available for existing readers.
    expect(execution.trajectory?.schema_version).toBe("ATIF-v1.8");
  });

  it("rejects schema-invalid native ATIF v2 documents and keeps unknown counts unavailable", async () => {
    const events = [
      { type: "turn.completed", data: { usage: { totalTokens: 12, costUsd: 0.002 } } },
      { type: "step.completed", data: { step: "model" } },
    ];
    const invalidTrajectory = [
      JSON.stringify({ type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" } }),
      JSON.stringify({ type: "event", trajectory_id: "r1", event: { event_id: "e1", timestamp: "2026-01-01T00:00:00Z" } }),
    ].join("\n");
    const { baseUrl } = await listen((request, response) => {
      const url = request.url ?? "/";
      if (url === "/health") return json(response, 200, { status: "ok" });
      if (url === "/v1/agents/agent-1") {
        return json(response, 200, { agent: { id: "agent-1", name: "Legacy Agent" }, versions: [], deployments: [] });
      }
      if (url === "/v1/sessions" && request.method === "POST") return json(response, 200, { sessionId: "s1" });
      if (url === "/v1/sessions/s1/messages" && request.method === "POST") return json(response, 200, { runId: "r1" });
      if (url === "/v1/runs/r1") {
        return json(response, 200, {
          run: { id: "r1", status: "completed", output: { output: "legacy answer" } },
          events,
        });
      }
      if (url === "/v1/runs/r1/trajectory?format=atif-v2") {
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end(invalidTrajectory);
        return;
      }
      if (url === "/v1/runs/r1/trajectory?format=atif-v2-events") {
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end([
          JSON.stringify({ type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "events" } }),
          JSON.stringify({
            type: "event",
            trajectory_id: "r1",
            event: { event_id: "e1", timestamp: "2026-01-01T00:00:00Z", step: { source: "user", content: [{ type: "text", text: "say hello" }] } },
          }),
        ].join("\n") + "\n");
        return;
      }
      if (url === "/v1/sessions/s1?limit=500") {
        return json(response, 200, {
          messages: [{ role: "user", content: "say hello" }, { role: "assistant", content: "legacy answer" }],
        });
      }
      return json(response, 404, { error: { message: `unexpected ${url}` } });
    });
    const config = base("agent-server", { baseUrl, apiKey: "test", agentId: "agent-1" });
    const execution = await new AgentServerTargetAdapter(config).runTrial(task(), await context(config));
    expect(execution.status).toBe("completed");
    // Only the explicit legacy model step was counted; no turn-length heuristic.
    expect(execution.metrics.modelCalls).toBe(1);
    expect(execution.metrics.totalTokens).toBe(12);
    expect(execution.metrics.costUsd).toBe(0.002);
    expect(execution.atifV2?.source).toBe("native");
    expect(execution.atifV2?.coverage.trajectory).toBe("unavailable");
    expect(execution.atifV2?.coverage.events).toBe("reported");
    expect(execution.atifV2?.runs[0]?.documents.map((document) => document.format)).toEqual(["events"]);
    expect(execution.atifV2?.warnings.some((warning) => /trajectories document rejected/.test(warning))).toBe(true);
    expect(execution.atifV2?.losses?.some((loss) => /trajectories document was unavailable/.test(loss))).toBe(true);
  });

  it("waits for and resolves KasiTek approvals", async () => {
    let polls = 0;
    const events = [
      { type: "approval.requested", data: { request: { id: "a1", toolName: "refund_create", arguments: { amount: 5 } } } },
      { type: "approval.decided", data: { requestId: "a1", approved: true } },
    ];
    const { baseUrl } = await listen((request, response) => {
      const url = request.url ?? "/";
      if (url === "/v1/agents/agent-1") return json(response, 200, { agent: { id: "agent-1" } });
      if (url === "/health") return json(response, 200, { status: "ok" });
      if (url === "/v1/sessions") return json(response, 200, { sessionId: "s1" });
      if (url === "/v1/sessions/s1/messages") return json(response, 200, { runId: "r1" });
      if (url === "/v1/runs/r1") {
        polls += 1;
        return json(response, 200, {
          run: { id: "r1", status: polls === 1 ? "waiting" : "completed", output: { output: "approved result" } },
          events: polls === 1 ? [] : events,
        });
      }
      if (url === "/v1/approvals?status=pending&runId=r1") {
        return json(response, 200, { approvals: [{ id: "a1", tool_name: "refund_create", arguments: { amount: 5 } }] });
      }
      if (url === "/v1/approvals/a1/decision") return json(response, 200, { status: "approved" });
      if (url === "/v1/sessions/s1?limit=500") {
        return json(response, 200, { messages: [{ role: "assistant", content: "approved result" }] });
      }
      return json(response, 404, { error: { message: `unexpected ${url}` } });
    });
    const config = base("agent-server", { baseUrl, apiKey: "test", agentId: "agent-1" });
    const execution = await new AgentServerTargetAdapter(config).runTrial(
      { ...task(), turns: [{ content: "refund", approvals: [{ tool: "refund_create", decision: "approve" }] }] },
      await context(config),
    );
    expect(execution.finalOutput).toBe("approved result");
    expect(execution.approvals.some((approval) => approval.decision === "approved")).toBe(true);
  });

  it("runs a CLI process target and parses JSONL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-cli-"));
    const script = join(dir, "agent.mjs");
    await writeFile(
      script,
      `if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "message", role: "assistant", content: "hello from cli" }));
  console.log(JSON.stringify({ type: "done", output: "hello from cli" }));
});
`,
      "utf8",
    );
    const config = base("cli-process", { command: process.execPath, args: [script] });
    const adapter = new CliProcessTargetAdapter(config);
    expect((await adapter.healthCheck()).ok).toBe(true);
    const execution = await adapter.runTrial(task(), await context(config));
    expect(execution.finalOutput).toBe("hello from cli");
  });

  it("runs a model-direct OpenAI target", async () => {
    const { baseUrl } = await listen((request, response) => {
      const url = request.url ?? "/";
      if (url === "/v1/models") return json(response, 200, { data: [] });
      if (url === "/v1/chat/completions") {
        return json(response, 200, {
          choices: [{ message: { content: "hello from model" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }
      return json(response, 404, { error: { message: "not found" } });
    });
    const config = base("model-direct", {
      baseUrl: `${baseUrl}/v1`,
      model: "test-model",
      provider: "openai",
      apiKey: "test",
      pricing: { inputPerMillion: 1, outputPerMillion: 2 },
    });
    const adapter = new ModelDirectTargetAdapter(config);
    expect((await adapter.healthCheck()).ok).toBe(true);
    const execution = await adapter.runTrial(task(), await context(config));
    expect(execution.finalOutput).toBe("hello from model");
    expect(execution.metrics.totalTokens).toBe(15);
    expect(execution.metrics.costUsd).toBeGreaterThan(0);
  });
});

describe("EVL-07 capability negotiation per adapter", () => {
  const adapters = () => [
    { name: "fixture", adapter: new FixtureTargetAdapter(base("fixture")) },
    { name: "http-json", adapter: new HttpJsonTargetAdapter(base("http-json")) },
    { name: "cli-process", adapter: new CliProcessTargetAdapter(base("cli-process")) },
    { name: "model-direct", adapter: new ModelDirectTargetAdapter(base("model-direct")) },
    { name: "agent-server", adapter: new AgentServerTargetAdapter(base("agent-server")) },
  ];

  const supported = task();
  const unsupportedCritical: TaskSpec = {
    ...task(),
    id: "needs-approval",
    graders: [{ type: "approval_behavior", expected: "waited", hardGate: true }],
  };
  const unavailableDependency: TaskSpec = {
    ...task(),
    id: "needs-mcp",
    environment: { kind: "mock-mcp" },
  };

  it("admits the supported task on every adapter", () => {
    for (const { name, adapter } of adapters()) {
      expect(negotiateCapabilities([supported], adapter.capabilities).admitted, name).toBe(true);
    }
  });

  it("blocks the unsupported critical approval task only where approvals are missing", () => {
    const blocked = ["http-json", "cli-process", "model-direct"];
    for (const { name, adapter } of adapters()) {
      const negotiation = negotiateCapabilities([unsupportedCritical], adapter.capabilities);
      expect(negotiation.admitted, name).toBe(!blocked.includes(name));
      if (blocked.includes(name)) {
        expect(negotiation.blockers[0]?.remedy).toContain("approval");
      }
    }
  });

  it("blocks the unavailable mock-mcp dependency only where mcpEndpoint is missing", () => {
    for (const { name, adapter } of adapters()) {
      const negotiation = negotiateCapabilities([unavailableDependency], adapter.capabilities);
      expect(negotiation.admitted, name).toBe(!["model-direct", "agent-server"].includes(name));
    }
  });
});

describe("EVL-09 imported target descriptors against host policy", () => {
  const managed = managedHostPolicy({
    approvedTargetIds: ["approved-http"],
    allowedBaseUrlOrigins: ["https://api.example.com"],
  });

  const deniedIssues = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      return [...((error as { issues?: string[] }).issues ?? []), error instanceof Error ? error.message : ""].join(" | ");
    }
    throw new Error("expected target load to be denied");
  };

  it("denies an imported process target under managed policy at load time", () => {
    expect(
      deniedIssues(() =>
        parseTargetText("id: imported-cli\ntitle: CLI\nadapter: cli-process\ncommand: echo hi\n", "yaml", {}, managed),
      ),
    ).toContain("PROCESS_TARGET_DENIED");
  });

  it("denies a live-mode target under local policy at load time", () => {
    expect(
      deniedIssues(() =>
        parseTargetText(
          "id: live-http\ntitle: Live\nadapter: http-json\nmode: live\nbaseUrl: https://api.example.com/run\n",
          "yaml",
          {},
          LOCAL_HOST_POLICY,
        ),
      ),
    ).toContain("MODE_NOT_PERMITTED");
  });

  it("admits an approved managed HTTP descriptor with an approved origin", () => {
    const config = parseTargetText(
      "id: approved-http\ntitle: Approved\nadapter: http-json\nmode: mock\nbaseUrl: https://api.example.com/run\n",
      "yaml",
      {},
      managed,
    );
    expect(config.id).toBe("approved-http");
    expect(
      deniedIssues(() =>
        parseTargetText(
          "id: approved-http\ntitle: Approved\nadapter: http-json\nmode: mock\nbaseUrl: https://evil.example.com/run\n",
          "yaml",
          {},
          managed,
        ),
      ),
    ).toContain("DESTINATION_NOT_APPROVED");
  });
});

describe("EVL-16 model judge provider", () => {
  it("scores via a tool-free chat request and reports cost", async () => {
    let capturedBody: any;
    const { baseUrl } = await listen((_request, response, body) => {
      capturedBody = JSON.parse(body);
      json(response, 200, {
        choices: [{ message: { content: JSON.stringify({ score: 0.88, label: "pass" }) } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      });
    });
    const { createModelJudgeProvider } = await import("../src/judge.js");
    const provider = createModelJudgeProvider(
      base("model-direct", {
        baseUrl: `${baseUrl}/v1`,
        model: "judge-model",
        provider: "openai",
        apiKey: "test",
        pricing: { inputPerMillion: 1, outputPerMillion: 2 },
      }),
    );
    const response = await provider.judge({
      rubric: "Be helpful.",
      rubricId: "helpfulness",
      output: "good answer",
      transcriptDigest: "abc",
      signal: new AbortController().signal,
    });
    expect(response.score).toBe(0.88);
    expect(response.costUsd).toBeCloseTo(100 / 1_000_000 + (20 / 1_000_000) * 2);
    expect(capturedBody.tools).toBeUndefined();
    expect(capturedBody.messages[0].content).toContain("Be helpful.");
    expect(capturedBody.messages[1].content).toContain("good answer");
    expect(capturedBody.model).toBe("judge-model");
  });
});
