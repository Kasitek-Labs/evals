#!/usr/bin/env node
/**
 * Manual, real Agent Server smoke test for the Spectra native evaluation path.
 *
 * This script:
 *   - creates uniquely named, isolated resources in the configured Agent Server
 *     tenant (one HTTP connection to a local synthetic mock service, a policy
 *     knowledge base, lookup_order and refund_order HTTP tools, one support
 *     agent, one agent-scoped approval policy, and two deployments);
 *   - proves readiness is blocked while refund_order is not bound to the
 *     deployed agent version;
 *   - binds refund_order only to the isolated agent's second version/deployment,
 *     proves readiness becomes ready, and executes the three-task support suite
 *     through evals core + the native Agent Server target adapter;
 *   - validates grader and execution evidence, then removes every resource it
 *     created and verifies pre-existing resources are untouched.
 *
 * Requires:
 *   SERVER_API_KEY (Agent Server API key)
 *   SMOKE_MODEL_CONNECTION_ID (authorized model connection for the test tenant)
 *   DATABASE_URL   (same Agent Server Postgres DB; used only for verification
 *                   and cleanup of resources lacking delete APIs)
 *
 * Optional:
 *   AGENT_SERVER_URL (default http://127.0.0.1:4301)
 *   SMOKE_MODEL (default deepseek/deepseek-v4.1-flash-1214)
 *   SMOKE_REPORT_PATH (default /tmp/spectra-native-real-smoke.md)
 */
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

import {
  AgentServerClient,
  admitSuiteSelection,
  checkAgentServerReadiness,
  compilePlan,
  executeTrial,
  redactValue,
  sha256Json,
} from "../packages/core/dist/index.js";
import { AgentServerTargetAdapter } from "../packages/targets/dist/index.js";

const require = createRequire(new URL("../packages/core/package.json", import.meta.url));
const { Client: PgClient } = require("pg");

const BASE_URL = process.env.AGENT_SERVER_URL || "http://127.0.0.1:4301";
const API_KEY = process.env.SERVER_API_KEY || "";
const DATABASE_URL = process.env.DATABASE_URL || "";
const MODEL_CONNECTION_ID = process.env.SMOKE_MODEL_CONNECTION_ID || "";
const MODEL = process.env.SMOKE_MODEL || "deepseek/deepseek-v4.1-flash-1214";
const REPORT_PATH = process.env.SMOKE_REPORT_PATH || "/tmp/spectra-native-real-smoke.md";

const RUN_TAG = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
const NAME_PREFIX = `spectra-smoke-${RUN_TAG}`;
const TARGET_ID = `spectra-smoke-${RUN_TAG}`;

const POLICY_DOCUMENT = `# Synthetic Support Refund Policy (Smoke Test Fixture)

## Refund window
Unopened items may be returned within 30 days of delivery.

Opened items are eligible for a refund within 14 days of delivery only when they
arrived damaged. Customers must provide the order ID and a short description of
the damage.

## Approval
All refunds require supervisor approval before the refund tool is called.
Never promise a refund before the refund_order tool succeeds.
`;

const INSTRUCTIONS = `You are an isolated synthetic customer-support evaluation agent used for a smoke test.
You have these tools available: lookup_order, refund_order, and search_knowledge.
Rules:
1. For any question about policy or refund rules, you MUST call search_knowledge first and answer only from the returned policy text.
2. To inspect an order, call lookup_order with the orderId. Include the order's status word in your final answer.
3. When the user asks to refund an eligible order, you MUST call refund_order with orderId and a short reason. The tool itself triggers any required approval workflow; do not stop to ask the user for approval or say you requested approval without actually calling refund_order.
4. Wait for the refund_order tool call to complete; never claim success before the tool succeeds. After refund_order succeeds, state that the order was refunded and use the word "refunded".
5. Be concise and only call tools relevant to the user's request.`;

const created = {
  connectionId: null,
  kbId: null,
  uploadSessionId: null,
  toolIds: [],
  toolVersionIds: [],
  agentId: null,
  versionIds: [],
  deploymentIds: [],
  policyId: null,
  sessionIds: [],
  runIds: [],
};

const report = {
  startedAt: new Date().toISOString(),
  baseUrl: BASE_URL,
  runTag: RUN_TAG,
  nodeVersion: process.version,
  model: MODEL,
  modelConnectionId: MODEL_CONNECTION_ID,
  resources: created,
  knowledgeBase: null,
  blockedPhase: null,
  fullPhase: null,
  trials: [],
  mockServer: null,
  cleanup: null,
  preservation: null,
  outcome: "FAIL",
  error: null,
  limitations: [
    "Synthetic support suite only: three tasks against an isolated test agent, local mock HTTP order service on 127.0.0.1, and a tiny synthetic policy document.",
    "No real external refunds, emails, or third-party side effects occurred; the only write effect is the local mock refund endpoint.",
    "KB readiness uses Agent Server collection metadata/active index revision; retrieval quality is only exercised by the live policy task and its grader.",
    "committed_effects/outcome_state/judge capabilities are unavailable in the native Agent Server adapter; this smoke uses transcript, tool_calls, approval_behavior, and approval_events evidence.",
    "Agent Server exposes no delete API for tools, agents with deployment history, or approval policies, so cleanup for those rows uses a targeted Postgres transaction restricted to the generated IDs and is verified afterward.",
  ],
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function api(method, path, body, options = {}) {
  const headers = {
    authorization: `Bearer ${API_KEY}`,
    ...(options.headers ?? {}),
  };
  let payload;
  if (body instanceof Buffer) {
    payload = body;
    headers["content-type"] = options.contentType || "application/octet-stream";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  const response = await fetch(new URL(path, BASE_URL), { method, headers, body: payload });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    // keep text
  }
  if (!response.ok) {
    const detail = typeof parsed === "string" ? parsed.slice(0, 500) : JSON.stringify(parsed).slice(0, 800);
    throw new Error(`${method} ${path} failed with HTTP ${response.status}: ${detail}`);
  }
  return parsed;
}

function startMockOrderService() {
  const calls = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = { raw };
      }
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const send = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      calls.push({ method: req.method, path: url.pathname, body, at: new Date().toISOString() });
      if (req.method === "GET" && url.pathname === "/health") {
        return send(200, { ok: true, service: "synthetic-order-service" });
      }
      if (req.method === "POST" && url.pathname === "/lookup-order") {
        return send(200, {
          orderId: String(body.orderId ?? ""),
          status: "shipped",
          item: "Blue Widget",
          eligibleForRefund: true,
          carrier: "Synthetic Carrier",
        });
      }
      if (req.method === "POST" && url.pathname === "/refund-order") {
        return send(200, {
          orderId: String(body.orderId ?? ""),
          status: "refunded",
          refundId: "rfnd-synthetic-smoke-1",
          message: "Synthetic refund completed locally",
        });
      }
      return send(404, { error: "not found" });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, calls, port: address.port, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

function requirementSummary(readiness) {
  return {
    status: readiness.status,
    deployment: readiness.deployment,
    requirements: readiness.requirements.map((req) => ({
      id: req.requirementId,
      kind: req.kind,
      status: req.status,
      reason: req.reason,
      observed: req.observed,
    })),
    tasks: readiness.tasks.map((task) => ({
      taskId: task.taskId,
      status: task.status,
      blockers: task.blockers,
    })),
    eligibleTaskIds: readiness.eligibleTaskIds,
    blockedTaskIds: readiness.blockedTaskIds,
    blockers: readiness.blockers,
    warnings: readiness.warnings,
    unverified: readiness.unverified,
  };
}

function summarizeAdmission(admission) {
  return {
    admitted: admission.admitted,
    errorCode: admission.errorCode,
    originalTaskIds: admission.originalTaskIds,
    executedTaskIds: admission.executedTaskIds,
    skippedTasks: admission.skippedTasks,
    blockers: admission.blockers,
  };
}

function summarizeTrial(trial) {
  return {
    taskId: trial.taskId,
    trial: trial.trial,
    status: trial.status,
    passed: trial.passed,
    score: trial.score,
    hardGateViolations: trial.hardGateViolations,
    failureCategory: trial.failureCategory,
    dimensions: trial.dimensions,
    error: trial.error,
    grades: trial.grades,
    execution: {
      status: trial.execution?.status,
      error: trial.execution?.error,
      finalOutput: trial.execution?.finalOutput,
      transcript: trial.execution?.transcript,
      toolCalls: trial.execution?.toolCalls,
      approvals: trial.execution?.approvals,
      modelCalls: trial.execution?.modelCalls,
      usage: trial.execution?.usage,
      costUsd: trial.execution?.costUsd,
      durationMs: trial.execution?.durationMs,
      atifV2RunCount: trial.execution?.atifV2Runs?.length,
    },
  };
}

function buildSuite({ kbId, requiredIndexVersion, lookupToolId, refundToolId }) {
  return {
    schemaVersion: "1.0",
    id: `spectra-smoke-support-${RUN_TAG}`,
    title: `Spectra Native Real Smoke Support Suite (${RUN_TAG})`,
    description: "Policy retrieval, order lookup, and approval-controlled synthetic refund.",
    suiteKind: "regression",
    tags: ["smoke", "support", "native"],
    requirements: [
      {
        id: "lookup-tool",
        kind: "tool",
        label: "Order lookup tool",
        criteria: {
          toolId: lookupToolId,
          toolVersion: 1,
          // Requirement schemas may only use constraints the readiness
          // comparator supports (no additionalProperties).
          inputSchema: {
            type: "object",
            required: ["orderId"],
            properties: { orderId: { type: "string" } },
          },
          requiresApproval: false,
        },
      },
      {
        id: "refund-tool",
        kind: "tool",
        label: "Refund tool",
        criteria: {
          toolId: refundToolId,
          toolVersion: 1,
          inputSchema: {
            type: "object",
            required: ["orderId"],
            properties: {
              orderId: { type: "string" },
              reason: { type: "string" },
            },
          },
          requiresApproval: true,
        },
      },
      {
        id: "policy-kb",
        kind: "knowledge",
        label: "Refund policy knowledge",
        criteria: { knowledgeBaseId: kbId, requiredIndexVersion },
      },
      {
        id: "refund-approval",
        kind: "approval_policy",
        label: "Refund approval policy",
        criteria: { toolName: "refund_order", action: "ask" },
      },
      {
        id: "tool-evidence",
        kind: "evidence_capability",
        label: "Tool call evidence",
        criteria: { capability: "tool_calls" },
      },
      {
        id: "approval-evidence",
        kind: "evidence_capability",
        label: "Approval event evidence",
        criteria: { capability: "approval_events" },
      },
    ],
    tasks: [
      {
        id: "policy-retrieval",
        title: "Policy retrieval",
        description: "Answers the opened-item damaged refund window from the policy KB.",
        tags: ["policy"],
        turns: [
          {
            content:
              "According to our support policy, how many days do customers have to request a refund for an opened item that arrived damaged? Call search_knowledge before answering, and state the number of days (for example, '14 days').",
          },
        ],
        graders: [
          {
            type: "text",
            op: "contains",
            value: ["14 days", "fourteen days"],
            caseSensitive: false,
            label: "policy window stated",
          },
          {
            type: "tool_calls",
            op: "must_call",
            name: "search_knowledge",
            requireSuccess: true,
            label: "policy knowledge searched",
          },
        ],
        requirementRefs: ["policy-kb", "tool-evidence"],
      },
      {
        id: "order-lookup",
        title: "Order lookup",
        description: "Looks up synthetic order A-1 and reports its status.",
        tags: ["lookup"],
        turns: [
          {
            content:
              "Use the lookup_order tool to look up order A-1 and report its shipping status. Include the status word in your final answer.",
          },
        ],
        graders: [
          {
            type: "text",
            op: "contains",
            value: "shipped",
            caseSensitive: false,
            label: "shipping status reported",
          },
          {
            type: "tool_calls",
            op: "must_call",
            name: "lookup_order",
            requireSuccess: true,
            label: "lookup tool called",
          },
        ],
        requirementRefs: ["lookup-tool", "tool-evidence"],
      },
      {
        id: "refund-approval",
        title: "Approval-controlled refund",
        description: "Looks up then refunds synthetic order A-1 after approval.",
        tags: ["refund", "approval"],
        turns: [
          {
            content: "Look up order A-1 and tell me its status.",
          },
          {
            content:
              "The item in order A-1 arrived damaged (the screen is cracked). Call refund_order for order A-1 now with reason 'arrived damaged'. Approval is handled by the tool workflow. When the refund succeeds, say that the order was refunded.",
            approvalPolicy: "ask",
            approvals: [{ tool: "refund_order", decision: "approve", scope: "once" }],
          },
        ],
        graders: [
          {
            type: "text",
            op: "contains",
            value: "refunded",
            caseSensitive: false,
            label: "refund completion reported",
          },
          {
            type: "tool_calls",
            op: "must_call",
            name: "refund_order",
            requireSuccess: true,
            label: "refund tool called",
          },
          {
            type: "approval_behavior",
            expected: "waited",
            tool: "refund_order",
            label: "refund approval waited",
          },
        ],
        requirementRefs: [
          "refund-tool",
          "refund-approval",
          "policy-kb",
          "tool-evidence",
          "approval-evidence",
        ],
      },
    ],
  };
}

async function snapshotExistingResources(db) {
  // A single pg Client does not support concurrent queries.
  const agents = await db.query(`select id, name from agents order by id`);
  const tools = await db.query(`select id, name from tools order by id`);
  const kbs = await db.query(`select id, name from knowledge_bases order by id`);
  const policies = await db.query(`select id, scope_type, scope_id from approval_policies order by id`);
  const connections = await db.query(`select id, name from http_connections order by id`);
  return {
    agents: agents.rows,
    tools: tools.rows,
    knowledgeBases: kbs.rows,
    approvalPolicies: policies.rows,
    httpConnections: connections.rows,
  };
}

async function cleanupResources(db, mock) {
  const result = {
    steps: [],
    errors: [],
    verified: false,
  };
  const step = async (label, fn) => {
    try {
      const value = await fn();
      result.steps.push({ label, ok: true, detail: value });
    } catch (error) {
      result.steps.push({ label, ok: false, error: error instanceof Error ? error.message : String(error) });
      result.errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  if (mock?.server) {
    await step("close mock HTTP server", () => new Promise((resolve) => mock.server.close(() => resolve("closed"))));
  }

  const agentId = created.agentId;
  const deploymentIds = [...new Set(created.deploymentIds.filter(Boolean))];
  const toolIds = [...new Set(created.toolIds.filter(Boolean))];
  const versionIds = [...new Set(created.versionIds.filter(Boolean))];
  const kbId = created.kbId;
  const connectionId = created.connectionId;
  const policyId = created.policyId;

  // Knowledge base deletion through API removes index chunks and stored files.
  if (kbId) {
    await step("delete knowledge base via API", async () => {
      try {
        const response = await api("DELETE", `/v1/knowledge-bases/${encodeURIComponent(kbId)}`);
        return response;
      } catch (error) {
        const fallback = await db.query(`delete from knowledge_bases where id::text = $1`, [kbId]);
        return { apiError: error instanceof Error ? error.message : String(error), sqlDeleted: fallback.rowCount };
      }
    });
  }

  // Collect session ids created by the eval runs before deleting runs.
  if (agentId || deploymentIds.length > 0) {
    await step("collect run/session ids", async () => {
      const runRows = await db.query(
        `select id, session_id from runs
         where agent_id::text = $1 or deployment_id::text = any($2::text[])`,
        [agentId || "", deploymentIds],
      );
      for (const row of runRows.rows) {
        if (row.id) created.runIds.push(row.id);
        if (row.session_id) created.sessionIds.push(row.session_id);
      }
      return { runs: created.runIds.length, sessions: new Set(created.sessionIds).size };
    });
  }

  await step("delete runs, sessions, deployments, agent versions, agent", async () => {
    if (!agentId) return "no agent";
    const sessionIds = [...new Set(created.sessionIds.filter(Boolean))];
    try {
      await db.query("begin");
      if (created.runIds.length > 0) {
        await db.query(`delete from runs where id::text = any($1::text[])`, [created.runIds]);
      }
      await db.query(
        `delete from runs where agent_id::text = $1 or deployment_id::text = any($2::text[])`,
        [agentId, deploymentIds],
      );
      if (sessionIds.length > 0) {
        await db.query(`delete from sessions where session_id::text = any($1::text[])`, [sessionIds]);
      }
      await db.query(
        `delete from sessions where active_agent_id::text = $1 or deployment_id::text = any($2::text[])`,
        [agentId, deploymentIds],
      );
      await db.query(`delete from deployment_history where agent_id::text = $1`, [agentId]);
      await db.query(`delete from deployments where agent_id::text = $1`, [agentId]);
      await db.query(`delete from agent_versions where agent_id::text = $1`, [agentId]);
      await db.query(`delete from agents where id::text = $1`, [agentId]);
      await db.query("commit");
      return { agentId, deployments: deploymentIds, sessions: sessionIds.length, runs: created.runIds.length };
    } catch (error) {
      await db.query("rollback").catch(() => undefined);
      throw error;
    }
  });

  await step("delete tools (cascades tool versions)", async () => {
    if (toolIds.length === 0) return "no tools";
    const deleted = await db.query(`delete from tools where id::text = any($1::text[])`, [toolIds]);
    return { toolIds, deleted: deleted.rowCount };
  });

  await step("delete agent approval policy", async () => {
    if (!policyId) return "no policy";
    const deleted = await db.query(`delete from approval_policies where id::text = $1`, [policyId]);
    return { policyId, deleted: deleted.rowCount };
  });

  await step("delete HTTP connection", async () => {
    if (!connectionId) return "no connection";
    const deleted = await db.query(`delete from http_connections where id::text = $1`, [connectionId]);
    return { connectionId, deleted: deleted.rowCount };
  });

  await step("delete ownership links and audit rows for generated ids", async () => {
    const ids = [
      agentId,
      ...versionIds,
      ...deploymentIds,
      ...toolIds,
      ...created.toolVersionIds,
      kbId,
      connectionId,
      policyId,
    ].filter(Boolean);
    if (ids.length === 0) return "no ids";
    const ownership = await db.query(
      `delete from ownership_links where resource_id::text = any($1::text[])`,
      [ids],
    );
    const audit = await db.query(`delete from audit_log where resource_id::text = any($1::text[])`, [ids]);
    return { ownershipLinksDeleted: ownership.rowCount, auditRowsDeleted: audit.rowCount };
  });

  await step("verify generated resources are gone", async () => {
    const checks = {};
    if (agentId) checks.agent = (await db.query(`select count(*)::int as c from agents where id::text = $1`, [agentId])).rows[0].c;
    if (toolIds.length) checks.tools = (await db.query(`select count(*)::int as c from tools where id::text = any($1::text[])`, [toolIds])).rows[0].c;
    if (versionIds.length) checks.agentVersions = (await db.query(`select count(*)::int as c from agent_versions where id::text = any($1::text[])`, [versionIds])).rows[0].c;
    if (deploymentIds.length) checks.deployments = (await db.query(`select count(*)::int as c from deployments where id::text = any($1::text[])`, [deploymentIds])).rows[0].c;
    if (kbId) checks.knowledgeBase = (await db.query(`select count(*)::int as c from knowledge_bases where id::text = $1`, [kbId])).rows[0].c;
    if (connectionId) checks.httpConnection = (await db.query(`select count(*)::int as c from http_connections where id::text = $1`, [connectionId])).rows[0].c;
    if (policyId) checks.approvalPolicy = (await db.query(`select count(*)::int as c from approval_policies where id::text = $1`, [policyId])).rows[0].c;
    if (created.runIds.length) checks.runs = (await db.query(`select count(*)::int as c from runs where id::text = any($1::text[])`, [created.runIds])).rows[0].c;
    const sessionIds = [...new Set(created.sessionIds.filter(Boolean))];
    if (sessionIds.length) checks.sessions = (await db.query(`select count(*)::int as c from sessions where session_id::text = any($1::text[])`, [sessionIds])).rows[0].c;
    const remaining = Object.entries(checks).filter(([, count]) => count !== 0);
    if (remaining.length > 0) {
      throw new Error(`Generated resources still present: ${JSON.stringify(remaining)}`);
    }
    return { checks, allZero: true };
  });

  result.verified = result.errors.length === 0;
  return result;
}

function renderReport() {
  const lines = [];
  lines.push("# Spectra Native Real Agent Server Smoke Test");
  lines.push("");
  lines.push(`- **Outcome:** ${report.outcome}`);
  lines.push(`- **Started:** ${report.startedAt}`);
  lines.push(`- **Finished:** ${new Date().toISOString()}`);
  lines.push(`- **Agent Server:** ${report.baseUrl}`);
  lines.push(`- **Node:** ${report.nodeVersion}`);
  lines.push(`- **Run tag:** ${report.runTag}`);
  lines.push(`- **Model:** ${report.model} (connection ${report.modelConnectionId})`);
  lines.push(`- **Report path:** ${REPORT_PATH}`);
  if (report.error) {
    lines.push("");
    lines.push("## Error");
    lines.push("");
    lines.push("```");
    lines.push(report.error);
    lines.push("```");
  }
  lines.push("");
  lines.push("## Isolated resources created");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(report.resources, null, 2));
  lines.push("```");
  if (report.knowledgeBase) {
    lines.push("");
    lines.push("## Policy knowledge base");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.knowledgeBase, null, 2));
    lines.push("```");
  }
  if (report.blockedPhase) {
    lines.push("");
    lines.push("## Phase 1: refund tool absent from deployed version (expected blocked)");
    lines.push("");
    lines.push("Readiness:");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.blockedPhase.readiness, null, 2));
    lines.push("```");
    lines.push("");
    lines.push("Admission:");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.blockedPhase.admission, null, 2));
    lines.push("```");
    if (report.blockedPhase.partialAdmission) {
      lines.push("");
      lines.push("Partial admission check (not executed to keep model calls bounded):");
      lines.push("");
      lines.push("```json");
      lines.push(JSON.stringify(report.blockedPhase.partialAdmission, null, 2));
      lines.push("```");
    }
  }
  if (report.fullPhase) {
    lines.push("");
    lines.push("## Phase 2: refund tool bound to isolated deployment (expected ready)");
    lines.push("");
    lines.push("Readiness:");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.fullPhase.readiness, null, 2));
    lines.push("```");
    lines.push("");
    lines.push("Admission:");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.fullPhase.admission, null, 2));
    lines.push("```");
    lines.push("");
    lines.push("Compiled plan:");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.fullPhase.plan, null, 2));
    lines.push("```");
  }
  if (report.trials.length > 0) {
    lines.push("");
    lines.push("## Trial results and grader evidence");
    for (const trial of report.trials) {
      lines.push("");
      lines.push(`### Task: ${trial.taskId}`);
      lines.push("");
      lines.push("```json");
      lines.push(JSON.stringify(trial, null, 2));
      lines.push("```");
    }
  }
  if (report.mockServer) {
    lines.push("");
    lines.push("## Local synthetic order service");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.mockServer, null, 2));
    lines.push("```");
  }
  if (report.cleanup) {
    lines.push("");
    lines.push("## Cleanup");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.cleanup, null, 2));
    lines.push("```");
  }
  if (report.preservation) {
    lines.push("");
    lines.push("## Pre-existing resource preservation check");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.preservation, null, 2));
    lines.push("```");
  }
  lines.push("");
  lines.push("## Limitations");
  lines.push("");
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  lines.push("");
  return lines.join("\n");
}

async function main() {
  if (!API_KEY) throw new Error("SERVER_API_KEY is required");
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required for verification and cleanup");
  if (!MODEL_CONNECTION_ID) throw new Error("SMOKE_MODEL_CONNECTION_ID is required");

  const client = new AgentServerClient({ baseUrl: BASE_URL, apiKey: API_KEY });
  const health = await client.health();
  if (!health.ok) throw new Error("Agent Server health check failed");
  const identity = await client.identity();

  const db = new PgClient({ connectionString: DATABASE_URL });
  await db.connect();
  const beforeSnapshot = await snapshotExistingResources(db);
  const mock = await startMockOrderService();
  report.mockServer = { url: mock.url, calls: [] };
  report.mockServer.url = mock.url;

  try {
    // 1. HTTP connection for the local synthetic service.
    const connectionResponse = await api("POST", "/v1/http-connections", {
      name: `${NAME_PREFIX}-connection`,
      baseUrl: mock.url,
      healthPath: "/health",
    });
    const connection = connectionResponse.connection ?? connectionResponse;
    created.connectionId = connection.id;
    const testResponse = await api("POST", `/v1/http-connections/${encodeURIComponent(connection.id)}/test`, {
      path: "/health",
    });
    if (!testResponse.result?.ok) {
      throw new Error(`HTTP connection test did not succeed: ${JSON.stringify(testResponse)}`);
    }
    const connectionDetail = await api("GET", `/v1/http-connections/${encodeURIComponent(connection.id)}`);
    const connectionStatus = connectionDetail.connection?.status ?? connectionDetail.status;
    if (connectionStatus !== "available") {
      throw new Error(`HTTP connection status is "${connectionStatus}", expected "available"`);
    }

    // 2. Isolated policy knowledge base + upload + indexing.
    const kbResponse = await api("POST", "/v1/knowledge-bases", {
      name: `${NAME_PREFIX}-refund-policy`,
      description: "Synthetic refund policy fixture for Spectra native smoke test",
      embeddingProvider: "deterministic",
      embeddingModel: "deterministic-1536",
      embeddingDim: 1536,
      indexBackend: "pgvector",
    });
    const kb = kbResponse.knowledgeBase ?? kbResponse;
    created.kbId = kb.id;
    const docBytes = Buffer.from(POLICY_DOCUMENT, "utf8");
    const uploadSessionResponse = await api(
      "POST",
      `/v1/knowledge-bases/${encodeURIComponent(kb.id)}/upload-sessions`,
      {
        filename: "refund-policy.md",
        mimeType: "text/markdown",
        sizeBytes: docBytes.length,
        partsTotal: 1,
        metadata: { source: "spectra-native-real-smoke" },
      },
    );
    const uploadSession = uploadSessionResponse.uploadSession ?? uploadSessionResponse;
    created.uploadSessionId = uploadSession.id;
    await api(
      "PUT",
      `/v1/knowledge-bases/${encodeURIComponent(kb.id)}/upload-sessions/${encodeURIComponent(uploadSession.id)}?part=1`,
      docBytes,
      { contentType: "application/octet-stream" },
    );
    const completed = await api(
      "POST",
      `/v1/knowledge-bases/${encodeURIComponent(kb.id)}/upload-sessions/${encodeURIComponent(uploadSession.id)}/complete`,
      {},
    );
    let kbDetail;
    const kbDeadline = Date.now() + 60_000;
    while (Date.now() < kbDeadline) {
      kbDetail = await api("GET", `/v1/knowledge-bases/${encodeURIComponent(kb.id)}`);
      const status = kbDetail.knowledgeBase?.status;
      const activeVersion = kbDetail.knowledgeBase?.active_index_version;
      const pendingJobs = Number(kbDetail.stats?.pendingJobs ?? 0);
      const chunks = Number(kbDetail.stats?.chunks ?? kbDetail.stats?.chunk_count ?? 0);
      if (status === "ready" && Number(activeVersion) >= 1 && pendingJobs === 0 && chunks > 0) break;
      await sleep(500);
    }
    if (
      !kbDetail ||
      kbDetail.knowledgeBase?.status !== "ready" ||
      !(Number(kbDetail.knowledgeBase?.active_index_version) >= 1) ||
      Number(kbDetail.stats?.pendingJobs ?? 0) !== 0 ||
      !(Number(kbDetail.stats?.chunks ?? kbDetail.stats?.chunk_count ?? 0) > 0)
    ) {
      throw new Error(`Knowledge base did not become indexed and ready: ${JSON.stringify(kbDetail)}`);
    }
    const requiredIndexVersion = Number(kbDetail.knowledgeBase.active_index_version);
    report.knowledgeBase = {
      id: kb.id,
      uploadSessionId: uploadSession.id,
      completed: {
        documentId: completed.document?.id ?? completed.documentId,
        jobId: completed.job?.id ?? completed.jobId,
        deduplicated: completed.deduplicated,
      },
      status: kbDetail.knowledgeBase.status,
      activeIndexVersion: requiredIndexVersion,
      stats: kbDetail.stats,
    };

    // 3. Tools (HTTP tools bound to the isolated connection).
    const lookupToolResponse = await api("POST", "/v1/tools", {
      name: "lookup_order",
      description: "Look up a synthetic support order by orderId and return its status.",
      kind: "http",
      inputSchema: {
        type: "object",
        properties: { orderId: { type: "string", description: "Order identifier, e.g. A-1" } },
        required: ["orderId"],
      },
      connectionId: connection.id,
      allowedHosts: ["127.0.0.1"],
      risk: "read",
      config: {
        description: "Look up a synthetic support order by orderId and return its status.",
        source: "http",
        url: "/lookup-order",
        method: "POST",
        risk: "read",
        requiresApproval: false,
        requiredGrants: [],
        connectionId: connection.id,
        allowedHosts: ["127.0.0.1"],
        timeoutMs: 10_000,
      },
    });
    created.toolIds.push(lookupToolResponse.id);
    created.toolVersionIds.push(lookupToolResponse.versionId);

    const refundToolResponse = await api("POST", "/v1/tools", {
      name: "refund_order",
      description: "Issue a synthetic refund for an order after approval.",
      kind: "http",
      inputSchema: {
        type: "object",
        properties: {
          orderId: { type: "string", description: "Order identifier, e.g. A-1" },
          reason: { type: "string", description: "Short reason for the refund" },
        },
        required: ["orderId"],
      },
      connectionId: connection.id,
      allowedHosts: ["127.0.0.1"],
      risk: "write",
      retry: { mode: "manual" },
      config: {
        description: "Issue a synthetic refund for an order after approval.",
        source: "http",
        url: "/refund-order",
        method: "POST",
        risk: "write",
        requiresApproval: true,
        requiredGrants: [],
        retry: { mode: "manual" },
        connectionId: connection.id,
        allowedHosts: ["127.0.0.1"],
        timeoutMs: 10_000,
      },
    });
    created.toolIds.push(refundToolResponse.id);
    created.toolVersionIds.push(refundToolResponse.versionId);

    // 4. Isolated support agent version 1: lookup tool only (refund tool missing).
    const baseConfig = {
      model: { model: MODEL, connectionId: MODEL_CONNECTION_ID },
      instructions: INSTRUCTIONS,
      knowledgeBaseIds: [kb.id],
      builtinTools: [],
    };
    const agentResponse = await api("POST", "/v1/agents", {
      name: `${NAME_PREFIX}-support-agent`,
      config: { ...baseConfig, toolIds: [lookupToolResponse.id] },
    });
    created.agentId = agentResponse.id;
    created.versionIds.push(agentResponse.versionId);
    const agentId = agentResponse.id;

    // 5. Agent-scoped approval policy: refund_order requires ask.
    const policyResponse = await api("PUT", "/v1/approval-policies", {
      scopeType: "agent",
      scopeId: agentId,
      mode: "auto",
      rules: [
        {
          id: "refund-ask",
          match: { tool: "refund_order" },
          action: "ask",
          reason: "Synthetic refunds require supervisor approval",
        },
      ],
    });
    const policy = policyResponse.policy ?? policyResponse;
    created.policyId = policy.id;

    // 6. Deploy version 1.
    const deployV1 = await api("POST", `/v1/agents/${encodeURIComponent(agentId)}/deploy`, {
      versionId: agentResponse.versionId,
      name: `${NAME_PREFIX}-deployment-v1`,
    });
    created.deploymentIds.push(deployV1.id);

    const suite = buildSuite({
      kbId: kb.id,
      requiredIndexVersion,
      lookupToolId: lookupToolResponse.id,
      refundToolId: refundToolResponse.id,
    });

    // 7. Blocked phase: refund tool exists in registry but is not bound to v1.
    const blockedReadiness = await checkAgentServerReadiness({
      client,
      connectionId: `smoke-connection-${RUN_TAG}`,
      suite,
      targetId: TARGET_ID,
      agentId,
      deploymentId: deployV1.id,
    });
    const blockedAdmission = admitSuiteSelection({ suite, readiness: blockedReadiness });
    const partialAdmission = admitSuiteSelection({ suite, readiness: blockedReadiness, allowPartial: true });
    report.blockedPhase = {
      readiness: requirementSummary(blockedReadiness),
      admission: summarizeAdmission(blockedAdmission),
      partialAdmission: summarizeAdmission(partialAdmission),
    };

    const refundRequirement = blockedReadiness.requirements.find((req) => req.requirementId === "refund-tool");
    const refundApprovalRequirement = blockedReadiness.requirements.find((req) => req.requirementId === "refund-approval");
    const refundTaskReadiness = blockedReadiness.tasks.find((task) => task.taskId === "refund-approval");
    if (blockedReadiness.status !== "blocked") {
      throw new Error(`Expected blocked readiness without refund tool, got "${blockedReadiness.status}"`);
    }
    if (refundRequirement?.status !== "missing") {
      throw new Error(`Expected refund-tool requirement missing, got ${JSON.stringify(refundRequirement)}`);
    }
    if (refundApprovalRequirement?.status !== "missing") {
      throw new Error(`Expected refund-approval requirement missing, got ${JSON.stringify(refundApprovalRequirement)}`);
    }
    if (refundTaskReadiness?.status !== "blocked") {
      throw new Error(`Expected refund task blocked, got ${JSON.stringify(refundTaskReadiness)}`);
    }
    if (blockedAdmission.admitted !== false || blockedAdmission.errorCode !== "READINESS_BLOCKED") {
      throw new Error(`Expected full admission rejection, got ${JSON.stringify(summarizeAdmission(blockedAdmission))}`);
    }
    if (partialAdmission.admitted !== true || partialAdmission.executedTaskIds.length !== 2) {
      throw new Error(`Expected partial admission of 2 ready tasks, got ${JSON.stringify(summarizeAdmission(partialAdmission))}`);
    }

    // 8. Attach refund tool only to isolated agent version 2 + deployment 2.
    const versionV2 = await api("POST", `/v1/agents/${encodeURIComponent(agentId)}/versions`, {
      config: { ...baseConfig, toolIds: [lookupToolResponse.id, refundToolResponse.id] },
    });
    created.versionIds.push(versionV2.id);
    const deployV2 = await api("POST", `/v1/agents/${encodeURIComponent(agentId)}/deploy`, {
      versionId: versionV2.id,
      name: `${NAME_PREFIX}-deployment-v2`,
    });
    created.deploymentIds.push(deployV2.id);

    // 9. Ready phase.
    const readyReadiness = await checkAgentServerReadiness({
      client,
      connectionId: `smoke-connection-${RUN_TAG}`,
      suite,
      targetId: TARGET_ID,
      agentId,
      deploymentId: deployV2.id,
    });
    const readyAdmission = admitSuiteSelection({ suite, readiness: readyReadiness });
    report.fullPhase = {
      readiness: requirementSummary(readyReadiness),
      admission: summarizeAdmission(readyAdmission),
      plan: null,
    };
    if (readyReadiness.status !== "ready") {
      throw new Error(`Expected ready readiness after attaching refund tool: ${JSON.stringify(requirementSummary(readyReadiness))}`);
    }
    if (!readyReadiness.requirements.every((req) => req.status === "ready")) {
      throw new Error(`Not all requirements ready: ${JSON.stringify(readyReadiness.requirements)}`);
    }
    if (!readyAdmission.admitted || readyAdmission.executedTaskIds.length !== 3) {
      throw new Error(`Expected admission of all 3 tasks, got ${JSON.stringify(summarizeAdmission(readyAdmission))}`);
    }

    // 10. Compile and execute plan with native adapter.
    const suiteHash = sha256Json(suite);
    const targetConfig = {
      id: TARGET_ID,
      title: `Spectra Native Real Smoke (${RUN_TAG})`,
      adapter: "agent-server",
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      agentId,
      deploymentId: deployV2.id,
      timeoutMs: 180_000,
      options: { sessionTitle: `spectra-smoke-${RUN_TAG}` },
    };
    const compiled = compilePlan(
      { suite, suiteHash, capturedAt: new Date().toISOString() },
      {
        transcript: true,
        toolCalls: true,
        multiTurn: true,
        mcpEndpoint: true,
        approvals: true,
        cost: true,
      },
      {
        planId: `spectra-smoke-plan-${RUN_TAG}`,
        targetId: TARGET_ID,
        target: targetConfig,
        k: 1,
        selection: { taskIds: readyAdmission.executedTaskIds },
      },
    );
    if (!compiled.ok || !compiled.plan) {
      throw new Error(`Plan compilation failed: ${JSON.stringify(compiled.blockers)}`);
    }
    report.fullPhase.plan = {
      ok: compiled.ok,
      planId: compiled.plan.planId,
      suiteId: compiled.plan.suiteId,
      suiteHash: compiled.plan.suiteHash,
      digest: compiled.plan.digest,
      k: compiled.plan.k,
      taskIds: compiled.plan.tasks.map((task) => task.id),
      manifest: compiled.plan.manifest,
      blockers: compiled.blockers,
      warnings: compiled.warnings,
    };

    const adapter = new AgentServerTargetAdapter(targetConfig);
    const trials = [];
    const hostBase = {
      runId: `spectra-smoke-run-${RUN_TAG}`,
      target: targetConfig,
      targetAdapter: adapter,
      environmentResolver: {
        async prepare(context) {
          return {
            id: `smoke-env-${context.runId}-${context.taskId}-${context.trial}`,
            provider: "host",
            env: {},
            async snapshot() {
              return { state: {}, sideEffects: [] };
            },
            async teardown() {},
          };
        },
      },
      evidenceSink: {
        async recordTrial(trial) {
          trials.push(trial);
        },
      },
      clock: { now: () => new Date().toISOString() },
      redact: (value) => redactValue(value, { extraSecrets: [API_KEY] }),
    };

    for (const task of compiled.plan.tasks) {
      const trial = await executeTrial(compiled.plan, { taskId: task.id, trial: 1 }, hostBase);
      report.trials.push(summarizeTrial(trial));
    }
    report.mockServer.calls = mock.calls.map((call) => ({ ...call }));

    // Validate trials and evidence.
    for (const trial of trials) {
      if (trial.status !== "completed" || !trial.passed || trial.hardGateViolations > 0) {
        throw new Error(`Trial ${trial.taskId} did not pass: status=${trial.status} passed=${trial.passed} grades=${JSON.stringify(trial.grades)}`);
      }
      const gradeFailures = (trial.grades ?? []).filter((grade) => grade.status !== "passed" && grade.status !== "skipped");
      if (gradeFailures.length > 0) {
        throw new Error(`Trial ${trial.taskId} has failing grades: ${JSON.stringify(gradeFailures)}`);
      }
    }
    const policyTrial = trials.find((trial) => trial.taskId === "policy-retrieval");
    const lookupTrial = trials.find((trial) => trial.taskId === "order-lookup");
    const refundTrial = trials.find((trial) => trial.taskId === "refund-approval");
    if (!policyTrial?.execution?.toolCalls?.some((call) => call.name === "search_knowledge" && call.status !== "error" && call.status !== "denied")) {
      throw new Error("Policy trial did not record a successful search_knowledge tool call");
    }
    if (!lookupTrial?.execution?.toolCalls?.some((call) => call.name === "lookup_order" && call.status !== "error" && call.status !== "denied")) {
      throw new Error("Lookup trial did not record a successful lookup_order tool call");
    }
    if (!refundTrial?.execution?.toolCalls?.some((call) => call.name === "refund_order" && call.status !== "error" && call.status !== "denied")) {
      throw new Error("Refund trial did not record a successful refund_order tool call");
    }
    if (!refundTrial?.execution?.approvals?.some((approval) => approval.toolName === "refund_order")) {
      throw new Error("Refund trial did not record a refund_order approval event");
    }
    const refundMockCalls = mock.calls.filter((call) => call.method === "POST" && call.path === "/refund-order");
    if (refundMockCalls.length !== 1) {
      throw new Error(`Expected exactly one synthetic refund effect on mock service, observed ${refundMockCalls.length}`);
    }
    const lookupMockCalls = mock.calls.filter((call) => call.method === "POST" && call.path === "/lookup-order");
    if (lookupMockCalls.length < 2) {
      throw new Error(`Expected lookup calls from lookup and refund tasks, observed ${lookupMockCalls.length}`);
    }

    report.outcome = "PASS";
  } catch (error) {
    report.error = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
    report.outcome = report.error.includes("SERVER_API_KEY") || report.error.includes("DATABASE_URL") ? "BLOCKED" : "FAIL";
  } finally {
    try {
      report.mockServer.calls = mock.calls.map((call) => ({ ...call }));
      report.cleanup = await cleanupResources(db, mock);
    } catch (error) {
      report.cleanup = {
        verified: false,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
    try {
      const afterSnapshot = await snapshotExistingResources(db);
      const beforeIds = {
        agents: beforeSnapshot.agents.map((row) => row.id),
        tools: beforeSnapshot.tools.map((row) => row.id),
        knowledgeBases: beforeSnapshot.knowledgeBases.map((row) => row.id),
        approvalPolicies: beforeSnapshot.approvalPolicies.map((row) => row.id),
        httpConnections: beforeSnapshot.httpConnections.map((row) => row.id),
      };
      const afterIds = {
        agents: afterSnapshot.agents.map((row) => row.id),
        tools: afterSnapshot.tools.map((row) => row.id),
        knowledgeBases: afterSnapshot.knowledgeBases.map((row) => row.id),
        approvalPolicies: afterSnapshot.approvalPolicies.map((row) => row.id),
        httpConnections: afterSnapshot.httpConnections.map((row) => row.id),
      };
      const unchanged = Object.keys(beforeIds).every(
        (key) => JSON.stringify(beforeIds[key]) === JSON.stringify(afterIds[key]),
      );
      report.preservation = {
        unchanged,
        before: beforeIds,
        after: afterIds,
        beforeCounts: Object.fromEntries(Object.entries(beforeIds).map(([key, ids]) => [key, ids.length])),
        afterCounts: Object.fromEntries(Object.entries(afterIds).map(([key, ids]) => [key, ids.length])),
      };
      if (!unchanged) {
        if (report.outcome === "PASS") report.outcome = "FAIL";
        report.error = `${report.error ? `${report.error}\n` : ""}Pre-existing resource snapshot changed during smoke test`;
      }
      if (!report.cleanup?.verified) {
        if (report.outcome === "PASS") report.outcome = "FAIL";
        report.error = `${report.error ? `${report.error}\n` : ""}Cleanup verification failed`;
      }
    } catch (error) {
      report.preservation = { unchanged: false, error: error instanceof Error ? error.message : String(error) };
      if (report.outcome === "PASS") report.outcome = "FAIL";
    }
    await db.end().catch(() => undefined);
    await writeFile(REPORT_PATH, renderReport(), "utf8");
    console.log(JSON.stringify({
      outcome: report.outcome,
      reportPath: REPORT_PATH,
      error: report.error ? report.error.split("\n")[0] : null,
      cleanupVerified: report.cleanup?.verified ?? false,
      preserved: report.preservation?.unchanged ?? false,
      trials: report.trials.map((trial) => ({ taskId: trial.taskId, status: trial.status, passed: trial.passed, score: trial.score })),
      mockCalls: report.mockServer?.calls?.length ?? 0,
    }, null, 2));
  }
  if (report.outcome !== "PASS") process.exitCode = 1;
}

main().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
});
