import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAtifV2Ndjson } from "@kasitek/evals-contracts";
import { createEvalsServer } from "../server.mjs";

const servers = [];
const dirs = [];

afterEach(async () => {
  delete process.env.EVALS_API_TOKEN;
  delete process.env.EVALS_OTLP_SECRET;
  while (servers.length > 0) {
    const server = servers.pop();
    await new Promise((resolve) => server.close(() => resolve()));
  }
  while (dirs.length > 0) await rm(dirs.pop(), { recursive: true, force: true });
});

async function startServer(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "evals-otlp-api-"));
  dirs.push(root);
  const server = createEvalsServer({ root, ...options });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { root, baseUrl: `http://127.0.0.1:${port}` };
}

function attr(key, value) {
  if (typeof value === "string") return { key, value: { stringValue: value } };
  if (typeof value === "number") return { key, value: { intValue: String(value) } };
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  return { key, value: { stringValue: JSON.stringify(value) } };
}

const TRACE_ID = "e".repeat(32);
const NOW_MS = Date.now();

function tracePayload() {
  const span = (spanId, parentSpanId, name, attributes, statusCode = 1) => ({
    traceId: TRACE_ID,
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    startTimeUnixNano: String((NOW_MS - 1000) * 1_000_000),
    endTimeUnixNano: String((NOW_MS + 1000) * 1_000_000),
    attributes,
    status: { code: statusCode },
  });
  return {
    resourceSpans: [
      {
        resource: { attributes: [attr("service.name", "agno-lina")] },
        scopeSpans: [
          {
            scope: { name: "opentelemetry.instrumentation.openai" },
            spans: [
              span("root", undefined, "Agent.run", [
                attr("gen_ai.operation.name", "invoke_agent"),
                attr("gen_ai.agent.name", "lina"),
                attr("input.value", "Save and read a note"),
              ]),
              span("model", "root", "ChatOpenAI", [
                attr("gen_ai.operation.name", "chat"),
                attr("gen_ai.request.model", "gpt-4o-mini"),
                attr("gen_ai.response.id", "resp_api_1"),
                attr("gen_ai.usage.input_tokens", 40),
                attr("gen_ai.usage.output_tokens", 8),
                attr("gen_ai.output.messages", "Saving the note"),
              ]),
              span("tool", "model", "execute_tool save_note", [
                attr("gen_ai.operation.name", "execute_tool"),
                attr("gen_ai.tool.name", "save_note"),
                attr("gen_ai.tool.call.id", "call_api_1"),
                attr("gen_ai.tool.arguments", JSON.stringify({ text: "hello" })),
                attr("gen_ai.tool.output", JSON.stringify({ ok: true })),
              ]),
            ],
          },
        ],
      },
    ],
  };
}

async function jsonRequest(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  return { status: response.status, body: await response.json() };
}

describe("OTLP ingestion API", () => {
  it("issues workspace/trial scope tokens, ingests traces into ATIF v2 artifacts and enforces replay/scope rules", async () => {
    process.env.EVALS_OTLP_SECRET = "server-test-otlp-secret-1234";
    const { baseUrl } = await startServer();
    const capabilities = await jsonRequest(`${baseUrl}/api/capabilities`);
    expect(capabilities.body.capabilities).toContain("otlp");

    const scopeResponse = await jsonRequest(`${baseUrl}/api/otlp/scopes`, {
      method: "POST",
      body: JSON.stringify({
        workspaceId: "ws-1",
        trialKey: "suite-a:case-a:1",
        runId: "run-1",
        taskId: "case-a",
        trial: 1,
        suiteId: "suite-a",
        ttlMs: 60_000,
      }),
    });
    expect(scopeResponse.status).toBe(200);
    expect(scopeResponse.body.token.startsWith("evals_otlp_v1.")).toBe(true);
    expect(scopeResponse.body.scope).toMatchObject({
      workspaceId: "ws-1",
      trialKey: "suite-a:case-a:1",
      runId: "run-1",
    });
    expect(scopeResponse.body.mappingVersion).toBe("1.0.0");
    const token = scopeResponse.body.token;
    const ingest = await jsonRequest(`${baseUrl}/api/otlp/v1/traces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(tracePayload()),
    });
    expect(ingest.status).toBe(200);
    expect(ingest.body.accepted).toBe(true);
    expect(ingest.body.scope.workspaceId).toBe("ws-1");
    expect(ingest.body.metrics).toMatchObject({
      modelAttempts: 1,
      toolCalls: 1,
      inputTokens: 40,
      outputTokens: 8,
      totalTokens: 48,
    });
    expect(ingest.body.coverage).toMatchObject({
      trajectory: "reported",
      model_calls: "reported",
      tools: "reported",
      tokens: "reported",
      messages: "reported",
    });
    expect(ingest.body.evidence.source).toBe("converted");
    expect(ingest.body.evidence.captureMode).toBe("import");
    for (const document of ingest.body.evidence.runs[0].documents) {
      const validation = validateAtifV2Ndjson(document.ndjson);
      expect(validation.valid, JSON.stringify(validation.issues.slice(0, 5))).toBe(true);
    }
    expect(ingest.body.artifact.key).toMatch(/^otlp\/ws-1\/suite-a-case-a-1\/e{32}\.atif-v2\.json$/);
    expect(ingest.body.artifact.sha256).toMatch(/^[a-f0-9]{64}$/);

    const replay = await jsonRequest(`${baseUrl}/api/otlp/v1/traces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(tracePayload()),
    });
    expect(replay.status).toBe(200);
    expect(replay.body.accepted).toBe(false);
    expect(replay.body.duplicateBatch).toBe(true);
    expect(replay.body.acceptedSpans).toBe(0);
    expect(replay.body.partialSuccess.errorMessage).toMatch(/replayed and deduplicated/);

    const spoof = tracePayload();
    spoof.resourceSpans[0].scopeSpans[0].spans[0].attributes.push(attr("evals.trial_key", "suite-a:other:1"));
    const rejected = await jsonRequest(`${baseUrl}/api/otlp/v1/traces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(spoof),
    });
    expect(rejected.status).toBe(403);
    expect(rejected.body.code).toBe("OTLP_SCOPE_MISMATCH");

    const tampered = await jsonRequest(`${baseUrl}/api/otlp/v1/traces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}x` },
      body: JSON.stringify(tracePayload()),
    });
    expect(tampered.status).toBe(401);
    expect(tampered.body.code).toBe("OTLP_TOKEN_INVALID");

    const wrongType = await fetch(`${baseUrl}/api/otlp/v1/traces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-protobuf" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(wrongType.status).toBe(415);
  });

  it("protects scope issuance with EVALS_API_TOKEN while accepting scoped exporter tokens on the traces route", async () => {
    process.env.EVALS_API_TOKEN = "global-api-token-123";
    process.env.EVALS_OTLP_SECRET = "server-test-otlp-secret-5678";
    const { baseUrl } = await startServer();
    const unauthorized = await jsonRequest(`${baseUrl}/api/otlp/scopes`, {
      method: "POST",
      body: JSON.stringify({ workspaceId: "ws-1" }),
    });
    expect(unauthorized.status).toBe(401);
    const issued = await jsonRequest(`${baseUrl}/api/otlp/scopes`, {
      method: "POST",
      headers: { authorization: "Bearer global-api-token-123" },
      body: JSON.stringify({ workspaceId: "ws-1", trialKey: "t:1", ttlMs: 60_000 }),
    });
    expect(issued.status).toBe(200);
    const ingest = await fetch(`${baseUrl}/api/otlp/v1/traces`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.body.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(tracePayload()),
    });
    expect(ingest.status).toBe(200);
    expect((await ingest.json()).accepted).toBe(true);
  });
});
