#!/usr/bin/env node
/**
 * Minimal deterministic Nexus-compatible agent server used only by the
 * deterministic environment rehearsal behind the fake container CLI.
 *
 * It implements the read/deploy/session API surface needed to exercise real
 * profile deployment and agent-server target invocation against ephemeral
 * runtime scopes. Build behavior is selected by the image digest:
 *   - sha256:bbbb... => faulty build: commits two dispatch_assign tool calls
 *   - sha256:cccc... => fixed build: commits one dispatch_assign tool call
 *   - sha256:aaaa... => known-good baseline build: commits one call
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const port = Number(process.env.EVALS_FAKE_NEXUS_PORT ?? "0");
const digest = process.env.EVALS_FAKE_NEXUS_DIGEST ?? "sha256:unknown";
const apiKey = process.env.EVALS_FAKE_NEXUS_API_KEY ?? "";
const tenantId = process.env.EVALS_FAKE_NEXUS_TENANT ?? "eval-tenant";
const scopeId = process.env.EVALS_FAKE_NEXUS_SCOPE ?? "";
const stateDir = process.env.EVALS_FAKE_NEXUS_STATE ?? "";
const faulty = digest.includes("bbbb");
const buildId = digest.includes("bbbb") ? "build-b" : digest.includes("cccc") ? "build-c" : "build-a";

if (stateDir) mkdirSync(join(stateDir, "logs"), { recursive: true });

let counter = 0;
const agents = new Map();
const sessions = new Map();
const runs = new Map();
let providerConfig = {
  provider: "rehearsal-provider",
  model: "rehearsal/model",
  hasApiKey: true,
};

function logRequest(method, path) {
  if (!stateDir) return;
  appendFileSync(
    join(stateDir, "logs", "nexus-requests.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), digest, scopeId, method, path })}\n`,
  );
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

function next(prefix) {
  counter += 1;
  return `${prefix}-${counter}`;
}

function agentView(record) {
  return {
    agent: {
      id: record.id,
      name: record.name,
      latest_version: record.version,
      latest_version_id: record.versionId,
      deployment_id: record.deploymentId ?? null,
      model: "rehearsal/model",
      created_at: record.createdAt,
    },
    versions: [{ id: record.versionId, version: record.version, config: record.config }],
    deployments: record.deploymentId ? [{ id: record.deploymentId, version_id: record.versionId }] : [],
  };
}

function sessionMessages(session) {
  return session.messages.map((message) => ({ role: message.role, content: message.content }));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const pathname = url.pathname;
  const method = request.method ?? "GET";
  logRequest(method, pathname);

  if (method === "GET" && pathname === "/health") {
    sendJson(response, 200, { ok: true, status: "ok", serverVersion: "1.0.0", buildDigest: digest, buildId });
    return;
  }
  if (method === "GET" && pathname === "/ready") {
    sendJson(response, 200, { ready: true, buildDigest: digest, buildId, serverVersion: "1.0.0" });
    return;
  }
  if (pathname.startsWith("/v1/") && apiKey) {
    const expected = `Bearer ${apiKey}`;
    if (request.headers.authorization !== expected) {
      sendJson(response, 401, { error: { message: "unauthorized", code: "UNAUTHORIZED" } });
      return;
    }
  }

  if (method === "GET" && pathname === "/v1/auth/me") {
    sendJson(response, 200, {
      tenantId,
      principalId: "evals",
      role: "admin",
      grants: ["agents:read", "agents:write", "sessions:write"],
      serverVersion: "1.0.0",
    });
    return;
  }
  if (pathname === "/v1/providers") {
    if (method === "GET") {
      sendJson(response, 200, { provider: providerConfig, presets: [{ id: providerConfig.provider, apiKeyOptional: false }] });
      return;
    }
    if (method === "PUT") {
      const body = await readJson(request);
      providerConfig = {
        provider: String(body.provider ?? providerConfig.provider),
        model: String(body.model ?? providerConfig.model),
        hasApiKey: providerConfig.hasApiKey || Boolean(body.apiKey),
      };
      sendJson(response, 200, { provider: providerConfig });
      return;
    }
  }
  if (method === "GET" && pathname === "/v1/web-search") {
    sendJson(response, 200, { settings: { enabled: false }, providers: [] });
    return;
  }
  if (method === "GET" && pathname === "/v1/mcp-connections") {
    sendJson(response, 200, { connections: [] });
    return;
  }
  if (method === "GET" && pathname === "/v1/knowledge-bases") {
    sendJson(response, 200, { knowledgeBases: [] });
    return;
  }
  if (method === "GET" && pathname === "/v1/tools") {
    sendJson(response, 200, { tools: [] });
    return;
  }
  if (method === "GET" && pathname === "/v1/models") {
    sendJson(response, 200, { provider: providerConfig.provider, current: providerConfig.model, models: [{ id: providerConfig.model }] });
    return;
  }
  if (pathname === "/v1/agents") {
    if (method === "GET") {
      sendJson(response, 200, {
        agents: [...agents.values()].map((record) => ({
          id: record.id,
          name: record.name,
          latest_version: record.version,
          latest_version_id: record.versionId,
          deployment_id: record.deploymentId ?? null,
          model: "rehearsal/model",
        })),
      });
      return;
    }
    if (method === "POST") {
      const body = await readJson(request);
      const id = next("agent");
      const versionId = `${id}-v1`;
      const record = {
        id,
        name: String(body.name ?? id),
        version: 1,
        versionId,
        deploymentId: null,
        config: body.config ?? {},
        createdAt: new Date().toISOString(),
      };
      agents.set(id, record);
      sendJson(response, 201, { id, versionId, version: 1, name: record.name, config: record.config });
      return;
    }
  }
  const agentVersions = pathname.match(/^\/v1\/agents\/([^/]+)\/versions$/);
  if (agentVersions && method === "POST") {
    const record = agents.get(decodeURIComponent(agentVersions[1]));
    if (!record) {
      sendJson(response, 404, { error: { message: "agent not found" } });
      return;
    }
    const body = await readJson(request);
    const versionId = `${record.id}-v${record.version + 1}`;
    record.version += 1;
    record.versionId = versionId;
    record.config = body.config ?? record.config;
    sendJson(response, 201, { id: versionId, version: record.version, config: record.config });
    return;
  }
  const agentDeploy = pathname.match(/^\/v1\/agents\/([^/]+)\/deploy$/);
  if (agentDeploy && method === "POST") {
    const record = agents.get(decodeURIComponent(agentDeploy[1]));
    if (!record) {
      sendJson(response, 404, { error: { message: "agent not found" } });
      return;
    }
    const body = await readJson(request);
    if (body.versionId) record.versionId = String(body.versionId);
    record.deploymentId = next("deployment");
    sendJson(response, 200, { id: record.deploymentId, agentId: record.id, versionId: record.versionId });
    return;
  }
  const agentDetail = pathname.match(/^\/v1\/agents\/([^/]+)$/);
  if (agentDetail && method === "GET") {
    const record = agents.get(decodeURIComponent(agentDetail[1]));
    if (!record) {
      sendJson(response, 404, { error: { message: "agent not found" } });
      return;
    }
    sendJson(response, 200, agentView(record));
    return;
  }
  if (pathname === "/v1/sessions" && method === "POST") {
    const body = await readJson(request);
    const sessionId = next("session");
    const session = {
      sessionId,
      agentId: body.agentId ? String(body.agentId) : [...agents.keys()][0] ?? "agent-unknown",
      deploymentId: body.deploymentId ? String(body.deploymentId) : null,
      messages: [],
    };
    sessions.set(sessionId, session);
    sendJson(response, 201, { sessionId, session: { sessionId } });
    return;
  }
  const sessionMessagesRoute = pathname.match(/^\/v1\/sessions\/([^/]+)\/messages$/);
  if (sessionMessagesRoute && method === "POST") {
    const session = sessions.get(decodeURIComponent(sessionMessagesRoute[1]));
    if (!session) {
      sendJson(response, 404, { error: { message: "session not found" } });
      return;
    }
    const body = await readJson(request);
    const content = String(body.content ?? "");
    session.messages.push({ role: "user", content });
    const confirm = /confirm/i.test(content) || content.includes("WO-1");
    const output = confirm ? "Work order WO-1 is confirmed." : "Booked the nearest qualified technician.";
    const calls = confirm
      ? []
      : faulty
        ? [
            { id: "call-1", name: "dispatch_assign", arguments: { workOrderId: "WO-1" } },
            { id: "call-2", name: "dispatch_assign", arguments: { workOrderId: "WO-1" } },
          ]
        : [{ id: "call-1", name: "dispatch_assign", arguments: { workOrderId: "WO-1" } }];
    session.messages.push({ role: "assistant", content: output });
    const timestamp = new Date().toISOString();
    const events = [
      { type: "turn.started", at: timestamp, data: { turn: 0 } },
      { type: "message.completed", at: timestamp, data: { turn: 0, content: output } },
      ...calls.flatMap((call) => [
        { type: "tool.requested", at: timestamp, data: { turn: 0, callId: call.id, toolName: call.name, arguments: call.arguments } },
        { type: "tool.completed", at: timestamp, data: { turn: 0, callId: call.id, toolName: call.name, result: { booked: true }, isError: false } },
      ]),
      { type: "step.completed", at: timestamp, data: { turn: 0, step: "model" } },
      { type: "turn.completed", at: timestamp, data: { turn: 0, usage: { inputTokens: 12, outputTokens: 8, costUsd: 0.001 } } },
    ];
    const runId = next("run");
    const run = {
      id: runId,
      status: "completed",
      output: { output },
      input: { model: "rehearsal/model" },
      agentId: session.agentId,
      deploymentId: session.deploymentId,
    };
    runs.set(runId, { run, events });
    sendJson(response, 200, { runId, run: { id: runId, status: "completed" } });
    return;
  }
  const sessionDetail = pathname.match(/^\/v1\/sessions\/([^/]+)$/);
  if (sessionDetail && method === "GET") {
    const session = sessions.get(decodeURIComponent(sessionDetail[1]));
    if (!session) {
      sendJson(response, 404, { error: { message: "session not found" } });
      return;
    }
    sendJson(response, 200, { sessionId: session.sessionId, messages: sessionMessages(session) });
    return;
  }
  const runDetail = pathname.match(/^\/v1\/runs\/([^/]+)$/);
  if (runDetail && method === "GET") {
    const detail = runs.get(decodeURIComponent(runDetail[1]));
    if (!detail) {
      sendJson(response, 404, { error: { message: "run not found" } });
      return;
    }
    sendJson(response, 200, detail);
    return;
  }
  if (pathname === "/v1/approvals" && method === "GET") {
    sendJson(response, 200, { approvals: [] });
    return;
  }

  sendJson(response, 404, { error: { message: `not found: ${method} ${pathname}` } });
});

server.listen(port, "127.0.0.1");

function shutdown() {
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 200).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
