import http from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { normalizeToAtifTrajectory } from "@kasitek/evals-contracts";
import * as core from "@kasitek/evals-core";
import {
  PairingError,
  authenticatePairingRequest,
  claimPairing,
  createPairingCode,
  createPairingContext,
  enrollWithSpectra,
  identifyPairingServer,
  inspectSpectraEnrollment,
  loadPairingState,
  pairingStatus,
  requiredPermissionFor,
  revokeLocalPairing,
  revokePendingPairingCode,
  rotateServerIdentityKey,
  sha256Hex,
} from "./pairing.mjs";

export const API_VERSION = "1.0";
export const SERVER_VERSION = "0.2.0";
const DEFAULT_DATA_DIR = resolve(process.env.EVALS_DATA_DIR ?? process.cwd());
const RUNS = new Map();
const OAUTH_FLOWS = new Map();
const RUNTIME_START_JOBS = new Map();
const AGENT_PROFILE_DEPLOY_JOBS = new Map();
const PLAN_EXECUTION_PROCESSES = new Map();
const MCP_OAUTH_PENDING = new Map();
const CONNECTION_HEALTH = new Map();
const MAX_BODY = 1_000_000;
const HEALTH_TIMEOUT_MS = 1_000;
const HEALTH_TTL_MS = 30_000;
const TARGET_ADAPTER_CAPABILITIES = {
  fixture: { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true, outcomeState: true },
  "agent-server": { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true },
  "http-json": { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: false, cost: true, outcomeState: true },
  "cli-process": { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: false, cost: true },
  "model-direct": { transcript: true, toolCalls: false, multiTurn: true, mcpEndpoint: false, approvals: false, cost: true },
  codex: { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: false, approvals: false, cost: true },
  opencode: { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: false, approvals: false, cost: true },
};
const TARGET_CONFIG_KEYS = new Set([
  "id", "title", "adapter", "baseUrl", "version", "apiKey", "agentId", "deploymentId", "model", "provider",
  "command", "args", "cwd", "env", "headers", "request", "response", "timeoutMs", "pricing",
  "secrets", "options", "mode", "transports", "effectClasses", "destinationBinding",
]);

function inside(base, candidate) {
  const root = resolve(base);
  const path = resolve(candidate);
  return path === root || path.startsWith(`${root}${sep}`);
}

function normalizeTargetPayload(input) {
  const raw = input.target && typeof input.target === "object" ? input.target : input;
  const config = Object.fromEntries(Object.entries(raw).filter(([key]) => TARGET_CONFIG_KEYS.has(key)));
  if (typeof config.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,119}$/.test(config.id)) {
    return { error: "id must match ^[a-z0-9][a-z0-9._-]{0,119}$" };
  }
  if (typeof config.title !== "string" || !config.title.trim() || config.title.length > 200) {
    return { error: "title is required" };
  }
  if (!Object.prototype.hasOwnProperty.call(TARGET_ADAPTER_CAPABILITIES, config.adapter)) {
    return { error: "adapter must be fixture, agent-server, http-json, cli-process, model-direct, codex, or opencode" };
  }
  if (["agent-server", "http-json", "model-direct"].includes(config.adapter) && !config.baseUrl) {
    return { error: `${config.adapter} requires baseUrl` };
  }
  if (config.adapter === "agent-server" && !config.agentId) {
    return { error: "agent-server requires agentId" };
  }
  if (config.adapter === "cli-process" && !config.command) {
    return { error: "cli-process requires command" };
  }
  if (config.adapter === "model-direct" && (!config.model || !["openai", "anthropic"].includes(config.provider))) {
    return { error: "model-direct requires model and provider (openai or anthropic)" };
  }
  return { config };
}

function publicTargetConfig(config) {
  if (!config || typeof config !== "object") return {};
  const { apiKey, ...rest } = config;
  return { ...rest, hasApiKey: Boolean(apiKey) };
}

const DIRECT_NATIVE_CAPABILITY_IDS = {
  transcript: "transcript",
  toolCalls: "tool_calls",
  approvals: "approval_events",
  multiTurn: "multi_turn",
  mcpEndpoint: "mcp_endpoint",
  cost: "cost",
  outcomeState: "outcome_state",
  judge: "judge",
};

function directUnresolvedInspection(input) {
  const observedAt = input.observedAt ?? new Date().toISOString();
  const warning = { code: input.code, message: input.reason };
  return {
    deployment: {
      connectionId: input.connectionId ?? "",
      agentId: input.agentId ?? "",
      versionId: input.versionId ?? "",
      deploymentId: input.deploymentId ?? "",
    },
    resolution: { resolved: false, code: input.code, reason: input.reason },
    tools: [],
    knowledge: [],
    knowledgeBindingsVerified: false,
    approvalPolicies: [],
    approvalPoliciesVerified: false,
    builtinTools: [],
    capabilities: { ...core.NATIVE_AGENT_SERVER_CAPABILITIES },
    warnings: [warning],
    unverified: [warning],
    limitations: [],
    observedAt,
  };
}

async function inspectDirectTargetConfig(root, { config, targetId, observedAt }) {
  const adapter = typeof config?.adapter === "string" ? config.adapter : "";
  if (adapter !== "agent-server") {
    return directUnresolvedInspection({
      code: "TARGET_NOT_NATIVE",
      reason: `Target adapter "${adapter || "unknown"}" is not a native Agent Server deployment.`,
      observedAt,
    });
  }
  const agentId = typeof config.agentId === "string" ? config.agentId.trim() : "";
  const pinnedVersionId = typeof config.versionId === "string" ? config.versionId.trim() : "";
  const deploymentId = typeof config.deploymentId === "string" ? config.deploymentId.trim() : "";
  const baseInput = { agentId, versionId: pinnedVersionId, deploymentId, observedAt };
  if (!agentId) {
    return directUnresolvedInspection({
      ...baseInput,
      connectionId: typeof config.connectionId === "string" ? config.connectionId.trim() : "",
      code: "TARGET_CONFIG_INVALID",
      reason: "Agent Server target requires agentId.",
    });
  }
  let baseUrl = typeof config.baseUrl === "string" ? config.baseUrl.trim() : "";
  let apiKey = typeof config.apiKey === "string" ? config.apiKey : "";
  let connectionId = typeof config.connectionId === "string" ? config.connectionId.trim() : "";
  const connections = await core.loadConnections(connectionsPath(root)).catch(() => []);
  if (connectionId) {
    const existing = connections.find((entry) => entry.id === connectionId);
    if (existing) {
      if (!baseUrl) baseUrl = existing.baseUrl;
      if (!apiKey) apiKey = existing.apiKey;
    }
  }
  if (!baseUrl || !apiKey) {
    const normalized = baseUrl.replace(/\/+$/, "");
    const match = normalized
      ? connections.find((entry) => entry.baseUrl.replace(/\/+$/, "") === normalized)
      : undefined;
    if (match) {
      if (!baseUrl) baseUrl = match.baseUrl;
      if (!apiKey) apiKey = match.apiKey;
      if (!connectionId) connectionId = match.id;
    }
  }
  if (!baseUrl || !apiKey) {
    return directUnresolvedInspection({
      ...baseInput,
      connectionId,
      code: "CONNECTION_UNAVAILABLE",
      reason: "Agent Server target requires a baseUrl and apiKey, or a matching connected agent server.",
    });
  }
  if (!connectionId) connectionId = `target:${targetId}`;
  const headers = config.headers && typeof config.headers === "object" && !Array.isArray(config.headers)
    ? Object.fromEntries(
        Object.entries(config.headers)
          .filter(([, value]) => typeof value === "string")
          .map(([key, value]) => [key, String(value)]),
      )
    : undefined;
  try {
    return await core.inspectAgentServerDeployment({
      connection: {
        id: connectionId,
        baseUrl,
        apiKey,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
      },
      connectionId,
      agentId,
      ...(pinnedVersionId ? { versionId: pinnedVersionId } : {}),
      ...(deploymentId ? { deploymentId } : {}),
      capabilities: { ...core.NATIVE_AGENT_SERVER_CAPABILITIES },
      ...(observedAt ? { observedAt } : {}),
    });
  } catch (error) {
    return directUnresolvedInspection({
      ...baseInput,
      connectionId,
      code: "AGENT_INSPECTION_FAILED",
      reason: `Agent Server deployment could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

async function inspectDirectConnectionTarget(coreLib, resolved, observedAt) {
  const connection = resolved.connection;
  const agent = resolved.agent;
  return await coreLib.inspectAgentServerDeployment({
    connection: { id: connection.id, baseUrl: connection.baseUrl, apiKey: connection.apiKey },
    connectionId: connection.id,
    agentId: agent.id,
    ...(agent.deploymentId ? { deploymentId: String(agent.deploymentId) } : {}),
    capabilities: { ...coreLib.NATIVE_AGENT_SERVER_CAPABILITIES },
    ...(observedAt ? { observedAt } : {}),
  });
}

function resourcesSnapshotForInspection(inspection) {
  return {
    deployment: inspection.deployment,
    resolution: inspection.resolution,
    tools: inspection.tools,
    knowledge: inspection.knowledge,
    knowledgeBindingsVerified: inspection.knowledgeBindingsVerified,
    approvalPolicies: inspection.approvalPolicies,
    approvalPoliciesVerified: inspection.approvalPoliciesVerified,
    builtinTools: inspection.builtinTools,
    capabilities: inspection.capabilities,
    limitations: inspection.limitations,
    warnings: inspection.warnings,
    unverified: inspection.unverified,
    observedAt: inspection.observedAt,
  };
}

function pinnedResourcesForInspection(inspection) {
  return {
    deployment: inspection.deployment,
    resources: resourcesSnapshotForInspection(inspection),
    observedAt: inspection.observedAt,
    ...(inspection.limitations.length > 0 ? { limitations: inspection.limitations } : {}),
  };
}

function directTargetResourcesPayload(targetId, targetKind, inspection) {
  const evidenceCapabilities = Object.entries(inspection.capabilities)
    .filter(([, enabled]) => enabled === true)
    .map(([capability]) => {
      const id = DIRECT_NATIVE_CAPABILITY_IDS[capability] ?? capability;
      return { id, name: id };
    });
  return {
    targetId,
    kind: targetKind,
    deployment: inspection.deployment,
    resolution: inspection.resolution,
    resources: {
      tools: inspection.tools,
      knowledge: inspection.knowledge,
      knowledgeBindingsVerified: inspection.knowledgeBindingsVerified,
      approvalPolicies: inspection.approvalPolicies,
      approvalPoliciesVerified: inspection.approvalPoliciesVerified,
      builtinTools: inspection.builtinTools,
      evidenceCapabilities,
      limitations: inspection.limitations,
    },
    observedAt: inspection.observedAt,
    warnings: inspection.warnings,
    unverified: inspection.unverified,
    limitations: inspection.limitations,
  };
}

async function directTargetById(root, id) {
  const entry = (await listTargetsFor(root, true)).find((target) => target.id === id);
  if (!entry) return { error: "target not found", statusCode: 404 };
  if (!entry.path || entry.error) {
    return { error: entry.error ?? "target not found", statusCode: entry.error ? 400 : 404 };
  }
  const targetAbs = resolve(root, entry.path);
  if (!inside(join(root, "targets"), targetAbs)) {
    return { error: "target is outside the allowed directory", statusCode: 400 };
  }
  try {
    const config = parseData(await readFile(targetAbs, "utf8"), extname(targetAbs));
    return { entry, config };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), statusCode: 400 };
  }
}

async function directSuiteById(root, id) {
  const entry = (await listSuitesFor(root)).find((suite) => suite.id === id);
  if (!entry?.path) return { error: "suite not found", statusCode: 404 };
  const suiteAbs = resolve(root, entry.path);
  if (!inside(join(root, "suites"), suiteAbs)) {
    return { error: "suite is outside the allowed directory", statusCode: 400 };
  }
  try {
    const loaded = await core.readSuiteFile(suiteAbs);
    return { entry, suiteAbs, ...loaded };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      statusCode: 400,
      ...(Array.isArray(error?.issues) ? { issues: error.issues } : {}),
    };
  }
}

function directDraftSuiteFromInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "suite object is required" };
  }
  const raw = JSON.parse(JSON.stringify(input));
  if (typeof raw.name === "string" && raw.title === undefined) raw.title = raw.name;
  delete raw.name;
  if (Array.isArray(raw.cases) && raw.cases.length > 0 && (!Array.isArray(raw.tasks) || raw.tasks.length === 0)) {
    return { error: "suite.tasks are required; convert legacy cases to canonical tasks before readiness" };
  }
  delete raw.cases;
  if (!Array.isArray(raw.tasks)) raw.tasks = [];
  if (!raw.schemaVersion) raw.schemaVersion = "1.0";
  if (!raw.suiteKind) raw.suiteKind = "capability";
  if (typeof raw.id !== "string" || !raw.id.trim()) raw.id = "suite-draft";
  if (typeof raw.title !== "string" || !raw.title.trim()) raw.title = "Suite draft";
  try {
    return { suite: core.validateSuite(raw) };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      ...(Array.isArray(error?.issues) ? { issues: error.issues } : {}),
    };
  }
}

function directSuiteRequiresAdmission(suite, adapter) {
  if (adapter === "agent-server") return true;
  if (Array.isArray(suite.requirements) && suite.requirements.length > 0) return true;
  return (Array.isArray(suite.tasks) ? suite.tasks : []).some((task) => core.taskRequirementRefs(task).length > 0);
}

function directSelectionFromRunInput(input) {
  const taskIds = Array.isArray(input.taskIds)
    ? input.taskIds.map(String)
    : Array.isArray(input.tasks)
      ? input.tasks.map(String)
      : [];
  const tags = Array.isArray(input.tags) ? input.tags.map(String) : [];
  const selection = {};
  if (taskIds.length > 0) selection.taskIds = taskIds;
  if (tags.length > 0) selection.tags = tags;
  return Object.keys(selection).length > 0 ? selection : undefined;
}

function sendDirectReadinessConflict(response, code, message, readiness, blockers, extra = {}) {
  return send(response, 409, {
    error: { code, message, readiness },
    code,
    readiness,
    ...(Array.isArray(blockers) && blockers.length > 0 ? { blockers } : {}),
    ...extra,
  });
}

const DIRECT_RUN_PROVENANCE_FILE = "direct-run.json";

function directRunMetadata(run) {
  return {
    ...(Array.isArray(run.requestedTaskIds) ? { requestedTaskIds: run.requestedTaskIds } : {}),
    ...(Array.isArray(run.executedTaskIds) ? { executedTaskIds: run.executedTaskIds } : {}),
    ...(Array.isArray(run.skippedTasks) ? { skippedTasks: run.skippedTasks } : {}),
    ...(run.coverage && typeof run.coverage === "object" ? { coverage: run.coverage } : {}),
    ...(run.admission && typeof run.admission === "object" ? { admission: run.admission } : {}),
    ...(run.pinnedResources && typeof run.pinnedResources === "object" ? { pinnedResources: run.pinnedResources } : {}),
    ...(run.executionRecheck && typeof run.executionRecheck === "object" ? { executionRecheck: run.executionRecheck } : {}),
  };
}

async function readDirectRunProvenance(bundleDir) {
  try {
    return directRunMetadata(await jsonFile(join(bundleDir, DIRECT_RUN_PROVENANCE_FILE)));
  } catch {
    return {};
  }
}

function directStableResourcesSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const { observedAt: _observedAt, ...rest } = snapshot;
  return rest;
}

function directResourcesDigest(snapshot) {
  return core.sha256Json(JSON.parse(JSON.stringify(snapshot)));
}

function compareDirectRunRecheck({ checkedAt, pinnedResources, inspection, readiness }) {
  const reasons = [];
  const currentDeployment = inspection.deployment;
  const currentResources = resourcesSnapshotForInspection(inspection);
  const pinnedDeployment = pinnedResources?.deployment;
  let resourcesChanged = false;
  const pinnedStable = directStableResourcesSnapshot(pinnedResources?.resources);
  if (pinnedStable) {
    const currentStable = directStableResourcesSnapshot(currentResources);
    if (directResourcesDigest(currentStable) !== directResourcesDigest(pinnedStable)) {
      resourcesChanged = true;
      reasons.push({
        code: "RESOURCES_CHANGED",
        message: "The deployed agent resources changed after the run was admitted.",
      });
    }
  }
  if (pinnedDeployment) {
    if (pinnedDeployment.versionId && currentDeployment.versionId && pinnedDeployment.versionId !== currentDeployment.versionId) {
      reasons.push({
        code: "DEPLOYMENT_VERSION_CHANGED",
        message: `Pinned version ${pinnedDeployment.versionId} no longer matches current version ${currentDeployment.versionId}.`,
      });
    }
    if (pinnedDeployment.deploymentId && currentDeployment.deploymentId && pinnedDeployment.deploymentId !== currentDeployment.deploymentId) {
      reasons.push({
        code: "DEPLOYMENT_CHANGED",
        message: `Pinned deployment ${pinnedDeployment.deploymentId} no longer matches current deployment ${currentDeployment.deploymentId}.`,
      });
    }
    if (pinnedDeployment.configHash && currentDeployment.configHash && pinnedDeployment.configHash !== currentDeployment.configHash) {
      reasons.push({
        code: "DEPLOYMENT_CONFIG_CHANGED",
        message: "The deployed agent configuration changed after the run was admitted.",
      });
    }
  }
  const blockedTaskIds = readiness.tasks.filter((task) => task.status !== "ready").map((task) => task.taskId);
  if (blockedTaskIds.length > 0 || readiness.status !== "ready") {
    for (const blocker of readiness.blockers) {
      reasons.push({ code: blocker.code, message: blocker.message });
    }
    if (readiness.blockers.length === 0 && blockedTaskIds.length > 0) {
      reasons.push({
        code: "READINESS_BLOCKED",
        message: `Tasks are no longer ready: ${blockedTaskIds.join(", ")}.`,
      });
    }
  }
  if (!inspection.resolution?.resolved && reasons.length === 0) {
    reasons.push({
      code: inspection.resolution?.code ?? "DEPLOYMENT_UNRESOLVED",
      message: `Deployment could not be resolved: ${inspection.resolution?.reason ?? "unknown reason"}.`,
    });
  }
  const deploymentChanged = Boolean(
    pinnedDeployment &&
      (pinnedDeployment.versionId !== currentDeployment.versionId ||
        pinnedDeployment.deploymentId !== currentDeployment.deploymentId ||
        pinnedDeployment.configHash !== currentDeployment.configHash),
  );
  const status = reasons.length > 0
    ? deploymentChanged || resourcesChanged
      ? "changed"
      : "blocked"
    : "ready";
  return {
    checkedAt,
    status,
    reasons,
    deployment: currentDeployment,
    resources: currentResources,
  };
}

async function jsonFile(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

function parseData(text, extension) {
  return extension === ".json" ? JSON.parse(text) : parseYaml(text);
}

async function validateSuiteForUi(suite) {
  try {
    core.validateSuite(suite);
  } catch (error) {
    if (error?.issues) {
      throw Object.assign(new Error(`Task validation failed: ${error.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`), { statusCode: 400 });
    }
    if (String(error?.message ?? "").includes("Cannot find")) return;
    throw Object.assign(new Error(`Task validation failed: ${error instanceof Error ? error.message : String(error)}`), { statusCode: 400 });
  }
}

function importSlug(name) {
  const raw = basename(String(name ?? "task"), extname(String(name ?? "")));
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, 80);
  return slug || "task";
}

async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function rawBody(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function send(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-evals-api-version": API_VERSION,
  });
  response.end(JSON.stringify(value));
}

function allowedCorsOrigins() {
  return new Set(
    String(process.env.EVALS_CORS_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

function applyCors(request, response) {
  const origin = request.headers.origin;
  if (!origin) return;
  const allowed = allowedCorsOrigins();
  if (!allowed.has(origin) && !allowed.has("*")) return;
  response.setHeader("access-control-allow-origin", origin);
  response.setHeader("vary", "Origin");
  response.setHeader("access-control-allow-headers", "authorization, content-type, accept, x-evals-api-version, dpop");
  response.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  response.setHeader("access-control-max-age", "600");
}

function pairingActor(request) {
  return request?.evalsAuth?.kind === "pairing" ? request.evalsAuth.accountId : null;
}

function requestActor(request, input = {}) {
  const paired = pairingActor(request);
  if (paired) return paired;
  const explicit = typeof input?.actor === "string" ? input.actor.trim() : "";
  if (explicit) return explicit;
  return process.env.EVALS_ACTOR?.trim() || "local-owner";
}

async function coreModule() {
  return core;
}

function connectionsPath(root) {
  return join(root, ".runtime", "connections.json");
}

function runtimesPathFor(root) {
  return join(root, ".runtime", "runtimes.json");
}

let cliScriptOverride = process.env.EVALS_CLI_PATH ?? null;

function cliPath(root) {
  return cliScriptOverride ?? process.env.EVALS_CLI_PATH ?? join(root, "packages", "cli", "dist", "cli.js");
}

function storePathFor(root) {
  return join(root, ".runtime", "evals.db");
}

function hostCapabilitiesPath(root) {
  return process.env.EVALS_HOST_CAPABILITIES_FILE?.trim() || join(root, ".runtime", "host-capabilities.json");
}

function hostBindingsPath(root) {
  return process.env.EVALS_HOST_BINDINGS_FILE?.trim() || join(root, ".runtime", "host-bindings.json");
}

async function resolveHostSecretRefForServer(input) {
  if (input.ref.startsWith("env:")) {
    const name = input.ref.slice(4).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
    const value = process.env[name];
    return value && value.length > 0 ? value : undefined;
  }
  if (input.ref.startsWith("connection:")) {
    const connectionId = input.ref.slice("connection:".length).trim();
    if (!connectionId) return undefined;
    const resolved = await core.resolveWorkspaceConnectionForExecution(input.store, {
      connectionId,
      actor: { workspaceId: input.workspaceId, actor: input.actor },
      requirement: "persistent evaluation server",
    });
    return resolved.secret || undefined;
  }
  return undefined;
}

async function persistentServerEntryFor(root, store, workspaceId, actor, serverId) {
  let configs;
  try {
    configs = await core.loadNexusPersistentServerConfigs(core.persistentServersFile(root));
  } catch (error) {
    throw Object.assign(
      new Error(`persistent server configuration is invalid: ${error instanceof Error ? error.message : String(error)}`),
      { code: "PERSISTENT_CONFIG_INVALID" },
    );
  }
  const resolved = new Map();
  const entries = core.createNexusPersistentServers({
    configs,
    resolveSecret: async (ref) => {
      if (!resolved.has(ref)) {
        resolved.set(ref, await resolveHostSecretRefForServer({ store, workspaceId, actor, ref }).catch(() => undefined));
      }
      return resolved.get(ref);
    },
  });
  return entries.find((candidate) => candidate.registration.serverId === serverId);
}

async function openEvalStore(root) {
  return core.createEvalStore({ path: storePathFor(root) });
}

async function profileSuiteId(root, profileId) {
  const detail = await profileDetailFor(root, profileId);
  return detail.suite?.id ?? null;
}

async function resolveActiveBaselineForScope(store, scopeKey) {
  const direct = await store.getActiveBaseline(scopeKey);
  if (direct) return direct;
  const alias = /^suite:(.+)$/.exec(scopeKey);
  if (!alias) return undefined;
  const baselines = await store.listBaselines({ suiteId: alias[1], limit: 1000 });
  return baselines.find((record) => record.isActive);
}

async function baselineHistoryForScope(store, scopeKey) {
  const history = await core.baselineHistory(store, scopeKey);
  const alias = /^suite:(.+)$/.exec(scopeKey);
  if (!alias || history.baselines.length > 0) return history;
  const baselines = await store.listBaselines({ suiteId: alias[1], limit: 1000 });
  if (baselines.length === 0) return history;
  const scopeKeys = new Set(baselines.map((record) => record.scopeKey));
  const events = (await store.listBaselineEvents()).filter((event) => scopeKeys.has(event.scopeKey));
  return {
    scopeKey,
    active: baselines.find((record) => record.isActive) ?? null,
    baselines,
    events,
  };
}

async function resolveRunRef(store, resultsDir, ref) {
  let record = await store.getRun(ref);
  if (!record) {
    const bundle = basename(ref) === ref ? join(resultsDir, ref) : ref;
    const info = await stat(bundle).catch(() => undefined);
    if (!info?.isDirectory()) return undefined;
    record = await core.importBundle(store, bundle);
  }
  return { record, trials: await store.listTrials(record.runId) };
}

function spawnCli(root, args) {
  return spawn(process.execPath, [cliPath(root), ...args], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function runCliJson(root, args) {
  const child = spawnCli(root, args);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

function apiErrorStatus(error) {
  if (error && typeof error === "object" && error.statusCode) return error.statusCode;
  const code = error && typeof error === "object" ? error.code : undefined;
  if (code === "BASELINE_CONFLICT") return 409;
  if (code === "BASELINE_NOT_FOUND") return 404;
  if (code === "PROFILE_EXISTS") return 409;
  if (code === "PLAN_NO_JOBS") return 400;
  if (code === "ENVIRONMENT_WORKSPACE_MISMATCH") return 403;
  if (code === "ENVIRONMENT_ARCHIVED") return 409;
  if (code === "ENVIRONMENT_NOT_FOUND" || code === "ENVIRONMENT_LEASE_NOT_FOUND" || code === "QUARANTINE_NOT_FOUND") return 404;
  if (code === "ENVIRONMENT_CLEANUP_FAILED" || code === "ENVIRONMENT_QUARANTINED" || code === "ENVIRONMENT_LEASE_FENCED" || code === "ENVIRONMENT_LEASE_INACTIVE" || code === "ENVIRONMENT_NOT_READY" || code === "ENVIRONMENT_BUILD_MISMATCH" || code === "ENVIRONMENT_BUILD_UNVERIFIED" || code === "PERSISTENT_QUARANTINED" || code === "PERSISTENT_BUSY") return 409;
  if (code === "ENV_HOST_CREDENTIALS_UNAVAILABLE" || code === "ENV_HOST_ADAPTER_MISSING" || code === "ENV_HOST_UNAVAILABLE" || code === "ENV_HOST_LIFECYCLE_UNSUPPORTED" || code === "ENV_HOST_ADAPTER_UNSUPPORTED" || code === "PERSISTENT_DRIVER_REQUIRED") return 400;
  if (code === "CONNECTION_NOT_FOUND") return 404;
  if (code === "CONNECTION_WORKSPACE_MISMATCH" || code === "CONNECTION_PERMISSION_DENIED") return 403;
  if (code === "CONNECTION_EXISTS" || code === "CONNECTION_NAME_CONFLICT" || code === "CONNECTION_IN_USE") return 409;
  if (code === "CONNECTION_REVOKED" || code === "CONNECTION_EXPIRED" || code === "CONNECTION_UNHEALTHY" || code === "CONNECTION_NOT_VERIFIED") return 409;
  if (code === "ENVIRONMENT_INVALID" || code === "ENVIRONMENT_UNSAFE_VALUE" || code === "ENVIRONMENT_UNSAFE_FIELD" || code === "ENVIRONMENT_BINDING_INVALID" || code === "ENVIRONMENT_BINDING_UNSAFE" || code === "ENVIRONMENT_CAPABILITY_INVALID" || code === "ENVIRONMENT_REVISION_CONFLICT") return 400;
  const message = error instanceof Error ? error.message : String(error);
  if (/not found/i.test(message)) return 404;
  if (/already exists/i.test(message)) return 409;
  if (/cannot cancel a completed/i.test(message)) return 409;
  return 400;
}

function sendApiError(response, error) {
  const message = error instanceof Error ? error.message : String(error);
  const payload = { error: message };
  if (error && typeof error === "object") {
    if (Array.isArray(error.blockers) && error.blockers.length) payload.blockers = error.blockers;
    if (Array.isArray(error.issues) && error.issues.length) payload.issues = error.issues;
    if (error.code) payload.code = error.code;
  }
  return send(response, apiErrorStatus(error), payload);
}

async function loadWorkspaceSuiteSpecs(root) {
  const suites = new Map();
  for (const path of await walk(join(root, "suites"))) {
    if (![".yaml", ".yml", ".json"].includes(extname(path))) continue;
    try {
      const suite = await core.loadSuite(path);
      suites.set(suite.id, suite);
    } catch {
      // Malformed suites are surfaced elsewhere; preview simply omits them.
    }
  }
  return suites;
}

function scopeFromInput(input, requireAll = true) {
  const source = input && typeof input === "object" && input.scope && typeof input.scope === "object" ? input.scope : input;
  if (!source || typeof source !== "object") return undefined;
  const workspaceId = String(source.workspaceId ?? "").trim();
  const subjectId = String(source.subjectId ?? "").trim();
  const axis = String(source.axis ?? "").trim();
  const suiteId = String(source.suiteId ?? "").trim();
  const fingerprint = String(source.fingerprint ?? "").trim();
  if (requireAll && (!workspaceId || !subjectId || !axis || !suiteId || !fingerprint)) return undefined;
  if (axis && axis !== "platform" && axis !== "agent") return undefined;
  return {
    workspaceId,
    subjectId,
    axis,
    suiteId,
    fingerprint,
    ...(source.profileId ? { profileId: String(source.profileId) } : {}),
  };
}

function spawnPlanExecution(root, args, executionId) {
  const child = spawn(process.execPath, [cliPath(root), ...args], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "ignore", "ignore"],
  });
  if (executionId) PLAN_EXECUTION_PROCESSES.set(executionId, child);
  const cleanup = () => {
    if (executionId && PLAN_EXECUTION_PROCESSES.get(executionId) === child) PLAN_EXECUTION_PROCESSES.delete(executionId);
  };
  child.on("exit", cleanup);
  child.on("error", cleanup);
  return child;
}

async function previewPlanFor(root, store, input) {
  const hasId = input && typeof input === "object" && input.id !== undefined && input.plan === undefined;
  const record = hasId ? await store.getRegressionPlan(String(input.id), input.revision !== undefined ? Number(input.revision) : undefined) : undefined;
  if (hasId && !record) throw Object.assign(new Error(`regression plan not found: ${input.id}`), { statusCode: 404 });
  const rawPlan = record ?? core.normalizeRegressionPlan(input && typeof input === "object" && input.plan !== undefined ? input.plan : input);
  const suites = await loadWorkspaceSuiteSpecs(root);
  const connections = await core.loadConnections(connectionsPath(root)).catch(() => []);
  const [hostCapabilities, hostBindings] = await Promise.all([
    core.loadHostCapabilities(hostCapabilitiesPath(root)).catch(() => []),
    core.loadHostBindings(hostBindingsPath(root)).catch(() => []),
  ]);
  return core.previewRegressionPlan(store, rawPlan, {
    suites,
    connections,
    ...(hostCapabilities.length ? { hostCapabilities } : {}),
    ...(hostBindings.length ? { hostBindings } : {}),
    workspaceId: process.env.EVALS_WORKSPACE_ID?.trim() || "local",
  });
}

async function preflightEnvironmentFor(root, store, id, input = {}) {
  const revision = input.revision !== undefined ? Number(input.revision) : undefined;
  const record = await store.getEvaluationEnvironment(id, revision);
  const workspaceId = String(input.workspaceId ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
  if (!record || record.workspaceId !== workspaceId) {
    throw Object.assign(new Error(`evaluation environment not found: ${id}`), { statusCode: 404 });
  }
  const planId = input.planId ?? input.plan;
  if (planId) {
    const planRecord = await store.getRegressionPlan(String(planId));
    if (!planRecord) throw Object.assign(new Error(`regression plan not found: ${planId}`), { statusCode: 404 });
    const preview = await previewPlanFor(root, store, {
      ...planRecord,
      plan: { ...planRecord.plan, environment: { id, ...(revision !== undefined ? { revision } : {}) } },
    });
    return { ok: preview.ok, environment: preview.environment, preview };
  }
  const definition = core.normalizeEvaluationEnvironmentDefinition(record.definition, { workspaceId: record.workspaceId });
  const [hostCapabilities, hostBindings] = await Promise.all([
    core.loadHostCapabilities(hostCapabilitiesPath(root)).catch(() => []),
    core.loadHostBindings(hostBindingsPath(root)).catch(() => []),
  ]);
  const scoped = hostCapabilities
    .filter((capability) => !capability.workspaceId || capability.workspaceId === record.workspaceId)
    .sort((a, b) => a.runnerId.localeCompare(b.runnerId));
  const compatible = scoped.filter((capability) =>
    capability.adapters.includes(definition.adapter.id)
    && capability.lifecycles.includes(definition.lifecycle)
    && (definition.adapter.capabilities ?? []).every((required) => (capability.capabilities ?? []).includes(required)));
  const available = compatible.filter((capability) => capability.available);
  const capable = available.filter((capability) =>
    (definition.lifecycle !== "persistent" || (capability.resetModes ?? []).includes("verified-reset"))
    && (definition.lifecycle === "connected"
      || ((!definition.runtimeDigest || (capability.approvedImages ?? []).includes(definition.runtimeDigest))
        && (!definition.runtimeRef || (capability.approvedRuntimeRefs ?? []).includes(definition.runtimeRef)))));
  const blockers = [];
  if (record.status === "archived") blockers.push({ code: "environment_archived", message: "environment is archived" });
  else if (record.status === "draft") blockers.push({ code: "environment_not_published", message: "environment is a draft" });
  if (hostCapabilities.length === 0) blockers.push({ code: "host_capabilities_missing", message: "no host capabilities are declared for this host" });
  else if (compatible.length === 0) blockers.push({ code: "runner_not_found", message: "no approved runner supports this lifecycle, adapter and capabilities" });
  else if (available.length === 0) blockers.push({ code: "runner_unavailable", message: "no compatible approved runner is available" });
  else if (capable.length === 0) blockers.push({ code: "runner_not_found", message: "no approved runner supports this lifecycle, adapter, reset mode and image pin" });
  else if (capable.length > 1) blockers.push({ code: "runner_ambiguous", message: `multiple approved runners (${capable.map((capability) => capability.runnerId).join(", ")}) support this environment` });
  const runners = capable.length ? capable : (available.length ? available : compatible);
  if (definition.lifecycle === "connected" && !runners.some((capability) => (capability.approvedConnections ?? []).includes(definition.connectionRef))) {
    blockers.push({ code: "connection_not_approved", message: `connection ${definition.connectionRef} is not approved` });
  }
  const matchingBindings = hostBindings.filter((entry) => entry.environmentId === record.id && (entry.environmentRevision === undefined || entry.environmentRevision === record.revision));
  if (hostBindings.some((entry) => entry.environmentId === record.id) && matchingBindings.length === 0) {
    blockers.push({ code: "host_binding_revision_mismatch", message: `no host binding matches revision ${record.revision}` });
  } else if (matchingBindings.length > 1) {
    blockers.push({ code: "host_binding_ambiguous", message: "multiple host bindings match this environment revision" });
  }
  const binding = matchingBindings.length === 1 ? matchingBindings[0] : undefined;
  if (binding?.approved === false) blockers.push({ code: "host_binding_not_approved", message: "host binding is not approved" });
  if (binding?.adapter && binding.adapter !== definition.adapter.id) blockers.push({ code: "host_binding_adapter_mismatch", message: `host binding adapter ${binding.adapter} does not match ${definition.adapter.id}` });
  if (binding?.imageDigest && definition.runtimeDigest && binding.imageDigest !== definition.runtimeDigest) blockers.push({ code: "runtime_pin_mismatch", message: "host binding digest does not match the environment pin" });
  if (binding?.connectionRef && definition.connectionRef && binding.connectionRef !== definition.connectionRef) blockers.push({ code: "host_binding_connection_mismatch", message: "host binding connection does not match the environment" });
  for (const secretRef of binding?.secretRefs ?? []) {
    if (!runners.some((capability) => (capability.availableSecretRefs ?? []).includes(secretRef))) {
      blockers.push({ code: "secret_missing", message: `secret reference ${secretRef} is not available on a compatible runner` });
    }
  }
  const connectionResult = await core.resolveEnvironmentConnections({
    store,
    definition,
    profiles: [],
    workspaceId: record.workspaceId,
    capability: runners[0],
    binding,
    environmentId: record.id,
  });
  blockers.push(...connectionResult.blockers);
  return { ok: blockers.length === 0, record, compatibleRunners: capable.map((capability) => capability.runnerId), blockers, connections: connectionResult.connections };
}

async function environmentHostManagerFor(root, store, workspaceId, actor) {
  const [capabilities, bindings] = await Promise.all([
    core.loadHostCapabilities(hostCapabilitiesPath(root)).catch(() => []),
    core.loadHostBindings(hostBindingsPath(root)).catch(() => []),
  ]);
  const runtimeEnv = core.containerRuntimeEnvFromProcess();
  return core.createBuiltInEnvironmentHostManager({
    store,
    workspaceId,
    actor,
    capabilities,
    bindings,
    ...(process.env.EVALS_CONTAINER_COMMAND?.trim() ? { containerCommand: process.env.EVALS_CONTAINER_COMMAND.trim() } : {}),
    ...(process.env.EVALS_ALLOW_UNAPPROVED_LOCAL_BUILD === "true" ? { allowUnapprovedLocalBuild: true } : {}),
    ...(runtimeEnv ? { runtimeEnv } : {}),
  });
}

function appendPlanRunFlags(args, input) {
  if (input.actor) args.push("--actor", String(input.actor));
  if (input.maxCostUsd !== undefined && input.maxCostUsd !== null) args.push("--max-cost-usd", String(Number(input.maxCostUsd)));
  if (input.target) args.push("--target", String(input.target));
  if (input.connectionId) args.push("--connection", String(input.connectionId));
  if (input.agentId) args.push("--agent", String(input.agentId));
  if (input.buildId) args.push("--build-id", String(input.buildId));
  if (input.buildCommit) args.push("--build-commit", String(input.buildCommit));
  if (input.buildVersion) args.push("--build-version", String(input.buildVersion));
  if (input.buildRuntimeVersion) args.push("--build-runtime-version", String(input.buildRuntimeVersion));
  if (input.buildImageDigest) args.push("--build-image-digest", String(input.buildImageDigest));
  if (input.buildComponents && typeof input.buildComponents === "object") {
    for (const [key, value] of Object.entries(input.buildComponents)) args.push("--build-component", `${key}=${String(value)}`);
  }
  return args;
}

function connectionHealthKey(connection) {
  return `${connection.id}:${connection.baseUrl}:${connection.updatedAt ?? ""}`;
}

function invalidateConnectionHealth(id) {
  for (const key of CONNECTION_HEALTH.keys()) {
    if (key === id || key.startsWith(`${id}:`)) CONNECTION_HEALTH.delete(key);
  }
}

async function timedFetch(url, options = {}, timeoutMs = HEALTH_TIMEOUT_MS) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

async function connectionHealth(connection, options = {}) {
  const key = connectionHealthKey(connection);
  const cached = CONNECTION_HEALTH.get(key);
  if (!options.fresh && cached && Date.now() - cached.at < HEALTH_TTL_MS) return cached.value;
  const checkedAt = new Date().toISOString();
  const headers = connection.apiKey ? { authorization: `Bearer ${connection.apiKey}` } : {};
  let value;
  try {
    const health = await timedFetch(new URL("/health", connection.baseUrl));
    if (!health.ok) {
      value = { status: "error", error: `Health check returned ${health.status}`, checkedAt };
    } else {
      const meResponse = await timedFetch(new URL("/v1/auth/me", connection.baseUrl), { headers });
      if (meResponse.status === 401 || meResponse.status === 403) {
        value = { status: "auth", error: "The server rejected the API key", checkedAt };
      } else if (!meResponse.ok) {
        value = { status: "error", error: `Identity check returned ${meResponse.status}`, checkedAt };
      } else {
        const me = await meResponse.json().catch(() => ({}));
        const agentsResponse = await timedFetch(new URL("/v1/agents", connection.baseUrl), { headers });
        if (agentsResponse.status === 401 || agentsResponse.status === 403) {
          value = { status: "auth", error: "The server rejected the API key", checkedAt };
        } else if (!agentsResponse.ok) {
          value = { status: "error", error: `Agent list returned ${agentsResponse.status}`, checkedAt };
        } else {
          const payload = await agentsResponse.json().catch(() => ({}));
          value = {
            status: "online",
            agentCount: Array.isArray(payload.agents) ? payload.agents.length : 0,
            tenantId: typeof me.tenantId === "string" ? me.tenantId : connection.tenantId,
            role: typeof me.role === "string" ? me.role : connection.role,
            serverVersion: typeof me.serverVersion === "string" ? me.serverVersion : connection.serverVersion,
            checkedAt,
          };
        }
      }
    }
  } catch (error) {
    value = {
      status: "offline",
      error: error instanceof Error ? error.message : String(error),
      checkedAt,
    };
  }
  CONNECTION_HEALTH.set(key, { at: Date.now(), value });
  return value;
}

async function firstOnlineConnection(coreLib, connectionsFile) {
  const connections = await coreLib.loadConnections(connectionsFile);
  for (const connection of connections) {
    try {
      const health = await connectionHealth(connection, { fresh: true });
      if (health.status === "online") return connection;
    } catch {
      // Try the next saved connection.
    }
  }
  return undefined;
}

async function requestConnectionProvider(connection, options = {}) {
  const method = options.method ?? "GET";
  const response = await fetch(new URL(options.path ?? "/v1/providers", connection.baseUrl), {
    method,
    headers: {
      authorization: `Bearer ${connection.apiKey}`,
      ...(options.body ? { "content-type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof payload.error === "string"
      ? payload.error
      : payload.error?.message ?? `Provider request returned ${response.status}`;
    throw Object.assign(new Error(message), { statusCode: response.status });
  }
  return payload;
}

async function readOptionalJson(path, fallback) {
  try {
    return await jsonFile(path);
  } catch {
    return fallback;
  }
}

async function writeJsonFile(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function profileSettingsFile(root) {
  return join(root, ".runtime", "profiles.json");
}

function profileRunsFile(root) {
  return join(root, ".runtime", "profile-runs.json");
}

async function loadProfileSettings(root) {
  const data = await readOptionalJson(profileSettingsFile(root), { profiles: {} });
  return data && typeof data.profiles === "object" && !Array.isArray(data.profiles) ? data.profiles : {};
}

async function saveProfileSettings(root, profileId, patch) {
  const file = profileSettingsFile(root);
  const data = await readOptionalJson(file, { version: 1, profiles: {} });
  const profiles = data && typeof data.profiles === "object" && !Array.isArray(data.profiles) ? data.profiles : {};
  const previous = profiles[profileId] && typeof profiles[profileId] === "object" ? profiles[profileId] : {};
  const next = { ...previous, ...patch, updatedAt: new Date().toISOString() };
  for (const key of Object.keys(next)) {
    if (next[key] === undefined || next[key] === "") delete next[key];
  }
  profiles[profileId] = next;
  await writeJsonFile(file, { version: 1, profiles });
  return next;
}

async function loadRunLinks(root) {
  const data = await readOptionalJson(profileRunsFile(root), { runs: {} });
  return data && typeof data.runs === "object" && !Array.isArray(data.runs) ? data.runs : {};
}

async function linkRunToProfile(root, bundle, profileId, runId) {
  if (!bundle || !profileId) return;
  const file = profileRunsFile(root);
  const data = await readOptionalJson(file, { version: 1, runs: {} });
  const runs = data && typeof data.runs === "object" && !Array.isArray(data.runs) ? data.runs : {};
  runs[bundle] = { profileId, runId, linkedAt: new Date().toISOString() };
  await writeJsonFile(file, { version: 1, runs });
}

async function loadProfileFiles(root, core) {
  const profiles = [];
  for (const path of await walk(join(root, "profiles"))) {
    if (extname(path) !== ".json") continue;
    try {
      const raw = JSON.parse(await readFile(path, "utf8"));
      profiles.push({ path: relative(root, path), profile: core.validateAgentProfile(raw) });
    } catch (error) {
      profiles.push({ path: relative(root, path), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return profiles.sort((a, b) => a.path.localeCompare(b.path));
}

async function resolveProfileSuite(root, profile, settings, suites) {
  const available = suites ?? await listSuitesFor(root);
  if (Object.prototype.hasOwnProperty.call(settings, "suitePath")) {
    if (!settings.suitePath) return undefined;
    const found = available.find((suite) => suite.path === settings.suitePath && !suite.error);
    return found?.path;
  }
  const evalSuite = profile.agent.metadata?.evalSuite;
  if (typeof evalSuite !== "string" || !evalSuite) return undefined;
  return available.find((suite) => suite.id === evalSuite && !suite.error)?.path;
}

function profileRunMatches(profile, settings, suiteId, result, links) {
  if (links[result.bundle]?.profileId === profile.id) return true;
  if (!suiteId || result.summary.suiteId !== suiteId) return false;
  const agent = result.runtime?.agent;
  if (settings.agentId && (result.summary.targetId === settings.agentId || agent?.id === settings.agentId)) return true;
  if (agent?.name && agent.name === profile.agent.name) return true;
  return !agent?.name && !settings.agentId;
}

function profileRunsFor(profile, settings, suiteId, results, links) {
  return results.filter((result) => profileRunMatches(profile, settings, suiteId, result, links));
}

function hygieneFromRuns(runs) {
  const tasks = new Map();
  for (const run of runs) {
    for (const task of run.summary.tasks ?? []) {
      const attempts = Number(task.attempts ?? 0);
      const passed = Number(task.passed ?? 0);
      const current = tasks.get(task.taskId) ?? { runRates: [], passed: 0, total: 0 };
      current.runRates.push(attempts > 0 ? passed / attempts : 0);
      current.total += attempts;
      current.passed += passed;
      tasks.set(task.taskId, current);
    }
  }
  const flaky = [];
  const chronicallyFailing = [];
  const saturated = [];
  for (const [taskId, item] of tasks) {
    const runsCount = item.runRates.length;
    if (runsCount < 1 || item.total < 2) continue;
    const passRate = item.total > 0 ? item.passed / item.total : 0;
    const mean = runsCount > 0 ? item.runRates.reduce((sum, rate) => sum + rate, 0) / runsCount : passRate;
    const variance = runsCount > 1
      ? item.runRates.reduce((sum, rate) => sum + (rate - mean) ** 2, 0) / runsCount
      : passRate * (1 - passRate);
    const oscillates = item.passed > 0 && item.passed < item.total;
    if (oscillates || variance > 0.0001) flaky.push({ taskId, runs: runsCount, passRate, variance });
    if (passRate <= 0.2) chronicallyFailing.push({ taskId, runs: runsCount, passRate });
    if (passRate >= 0.95) saturated.push({ taskId, runs: runsCount, passRate });
  }
  return {
    flaky: flaky.sort((a, b) => b.variance - a.variance),
    chronicallyFailing: chronicallyFailing.sort((a, b) => a.passRate - b.passRate),
    saturated: saturated.sort((a, b) => a.passRate - b.passRate),
  };
}

function profileSummary(entry, settings, suitePath, suite, runs) {
  const latest = runs[0] ?? null;
  const previous = runs[1] ?? null;
  return {
    path: entry.path,
    id: entry.profile.id,
    title: entry.profile.title,
    description: entry.profile.description ?? "",
    agent: entry.profile.agent.name,
    model: entry.profile.agent.model.model,
    suitePath: suitePath ?? null,
    suiteId: suite?.id ?? null,
    suiteTitle: suite?.title ?? null,
    scenarioCount: suite?.taskCount ?? 0,
    runCount: runs.length,
    settings: { ...settings, suitePath: suitePath ?? null },
    latest: latest ? { bundle: latest.bundle, summary: latest.summary } : null,
    delta: latest && previous ? Number(latest.summary.passAt1 ?? 0) - Number(previous.summary.passAt1 ?? 0) : null,
    trend: runs
      .slice()
      .reverse()
      .map((run) => ({
        bundle: run.bundle,
        completedAt: run.summary.completedAt,
        status: run.summary.status,
        passAt1: run.summary.passAt1 ?? 0,
        meanScore: run.summary.meanScore ?? 0,
        hardGateViolations: run.summary.hardGateViolations ?? 0,
      })),
  };
}

async function profileDetailFor(root, profileId) {
  const core = await coreModule();
  const entries = await loadProfileFiles(root, core);
  const entry = entries.find((item) => item.profile?.id === profileId);
  if (!entry) throw Object.assign(new Error("profile not found"), { statusCode: 404 });
  const [settingsMap, suites, tasks, results, links] = await Promise.all([
    loadProfileSettings(root),
    listSuitesFor(root),
    listTasksFor(root),
    listResultsFor(root),
    loadRunLinks(root),
  ]);
  const settings = settingsMap[profileId] && typeof settingsMap[profileId] === "object" ? settingsMap[profileId] : {};
  const suitePath = await resolveProfileSuite(root, entry.profile, settings, suites);
  const suite = suites.find((item) => item.path === suitePath && !item.error) ?? null;
  const suiteId = suite?.id ?? null;
  const runs = profileRunsFor(entry.profile, settings, suiteId, results, links);
  const scenarios = tasks
    .filter((task) => task.suitePath === suitePath)
    .map((task) => {
      const history = runs
        .slice()
        .reverse()
        .map((run) => {
          const result = Array.isArray(run.summary.tasks)
            ? run.summary.tasks.find((item) => item.taskId === task.id)
            : undefined;
          if (!result) return undefined;
          return {
            bundle: run.bundle,
            completedAt: run.summary.completedAt,
            status: run.summary.status,
            passed: result.passed ?? 0,
            attempts: result.attempts ?? 0,
            passAtK: result.passAtK ?? 0,
            meanScore: result.meanScore ?? 0,
            hardGateViolations: result.hardGateViolations ?? 0,
          };
        })
        .filter(Boolean);
      return {
        ...task,
        last: history[history.length - 1] ?? null,
        history,
      };
    });
  let latestError;
  const latest = runs[0];
  if (latest?.summary?.status === "failed") {
    try {
      const lines = (await readFile(join(root, "results", latest.bundle, "trials.jsonl"), "utf8")).split("\n").filter(Boolean);
      for (const line of lines) {
        const trial = JSON.parse(line);
        const error = trial?.execution?.error ?? trial?.error;
        if (error) {
          latestError = String(error);
          break;
        }
      }
    } catch {
      // Older bundles may not have trial rows.
    }
  }
  return {
    profile: { ...entry.profile, path: entry.path },
    settings: { ...settings, suitePath: suitePath ?? null },
    suite,
    scenarios,
    runs,
    latestError,
    trend: profileSummary(entry, settings, suitePath, suite, runs).trend,
  };
}

async function launchRunProcess(options) {
  const trials = Math.max(1, Math.min(50, Number(options.trials ?? 1) || 1));
  const concurrency = Math.max(1, Math.min(16, Number(options.concurrency ?? 4) || 4));
  const id = randomUUID();
  const out = join(options.resultsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${id.slice(0, 8)}`);
  const args = ["run", relative(options.root, options.suitePath)];
  if (options.connectionId && options.agentId) {
    args.push("--connection", options.connectionId, "--agent", options.agentId);
  } else if (options.targetPath) {
    args.push("--target", relative(options.root, options.targetPath));
  } else {
    throw Object.assign(new Error("agent connection or target is required"), { statusCode: 400 });
  }
  args.push("--trials", String(trials), "--concurrency", String(concurrency), "--out", out);
  if (options.experimentId) args.push("--experiment", String(options.experimentId));
  for (const tag of Array.isArray(options.tags) ? options.tags : []) args.push("--tag", String(tag));
  for (const task of Array.isArray(options.tasks) ? options.tasks : []) args.push("--task", String(task));
  for (const tag of Array.isArray(options.runTags) ? options.runTags : []) args.push("--tag-run", String(tag));
  const metadata = options.metadata && typeof options.metadata === "object" ? options.metadata : {};
  const persistedMetadata = directRunMetadata(metadata);
  if (Object.keys(persistedMetadata).length > 0) {
    // Direct runs have no queue: pin the admitted resource identity/provenance in
    // the result bundle before dispatch, and fail closed if this write fails.
    try {
      await mkdir(out, { recursive: true });
      await writeFile(
        join(out, DIRECT_RUN_PROVENANCE_FILE),
        `${JSON.stringify({
          schemaVersion: "1.0",
          persistedAt: new Date().toISOString(),
          ...persistedMetadata,
        }, null, 2)}\n`,
        { encoding: "utf8", flag: "wx" },
      );
    } catch (error) {
      throw Object.assign(
        new Error(`failed to persist direct run provenance: ${error instanceof Error ? error.message : String(error)}`),
        { statusCode: 500 },
      );
    }
  }
  const child = spawnCli(options.root, args);
  const run = {
    id,
    status: "running",
    log: "",
    summary: null,
    bundle: basename(out),
    child,
    profileId: options.profileId,
    connectionId: options.connectionId,
    ...metadata,
  };
  options.runs.set(id, run);
  const append = (chunk) => {
    run.log += chunk.toString();
    if (run.log.length > 200_000) run.log = run.log.slice(-200_000);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.on("close", async (code) => {
    run.status = code === 0 ? "completed" : "failed";
    try {
      run.summary = await jsonFile(join(out, "summary.json"));
      run.status = run.summary.status === "cancelled" ? "cancelled" : run.summary.status;
    } catch {
      // Keep process status.
    }
    if (options.profileId && run.summary) {
      await linkRunToProfile(options.root, run.bundle, options.profileId, run.id).catch(() => {});
    }
  });
  return { id, run };
}

function inputConflictFromBody(raw) {
  const head = raw.subarray(0, 200).toString("utf8").trimStart();
  if (!head.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw.toString("utf8"));
    return parsed && typeof parsed.onConflict === "string" ? parsed.onConflict : null;
  } catch {
    return null;
  }
}

export function createEvalsServer(options = {}) {
  const root = resolve(options.root ?? DEFAULT_DATA_DIR);
  const resultsDir = join(root, "results");
  const runs = options.runs ?? RUNS;
  const otlpSecret = process.env.EVALS_OTLP_SECRET || randomBytes(32).toString("hex");
  const otlpIngestor = new core.OtlpTraceIngestor({ secret: otlpSecret });
  const productTelemetry = options.productTelemetry ?? new core.ProductTelemetryClient({
    product: "evals-cli",
    version: SERVER_VERSION,
    deployment: core.detectTelemetryDeployment(process.env, "local"),
    env: process.env,
  });
  if (options.cliPath) cliScriptOverride = options.cliPath;
  let storePromise;
  const getStore = () => {
    storePromise ??= (async () => {
      const store = await openEvalStore(root);
      if (options.autoImport !== false) {
        await core.importBundles({ store, root: resultsDir }).catch(() => undefined);
        await core.importFileProfiles(store, await getArtifactStore(), join(root, "profiles")).catch(() => undefined);
      }
      return store;
    })();
    return storePromise;
  };
  async function chatClientFor(profileId, connectionId) {
    const store = await getStore();
    const stored = await store.getAgentProfile(profileId);
    if (!stored) throw Object.assign(new Error("agent profile not found"), { statusCode: 404 });
    const connection = await core.getConnection(String(connectionId ?? ""), connectionsPath(root));
    if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
    const deployments = await store.listProfileDeployments({ profileId, connectionId: connection.id, status: "deployed", limit: 1 });
    const deployment = deployments[0];
    if (!deployment) throw Object.assign(new Error("profile is not deployed to this server yet — deploy it first"), { statusCode: 400 });
    return { store, stored, connection, deployment, client: new core.AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey }) };
  }

  let artifactStorePromise;
  const getArtifactStore = () => {
    artifactStorePromise ??= core.createArtifactStore({ root: resultsDir });
    return artifactStorePromise;
  };
  const server = http.createServer(async (request, response) => {
    applyCors(request, response);
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }
    const authToken = process.env.EVALS_API_TOKEN ?? process.env.EVALS_UI_TOKEN;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const publicPath = pathname === "/api/health"
      || (pathname === "/api/capabilities" && request.method === "GET")
      || pathname === "/api/pairing/identity"
      || pathname === "/api/pairing/context"
      || pathname === "/api/pairing/claim";
    let evalsAuth = null;
    try {
      try {
        if (pathname.startsWith("/api/") && !publicPath && pathname !== "/api/otlp/v1/traces") {
          let pairingState = null;
          try { pairingState = await loadPairingState(root); } catch { pairingState = null; }
          const pairingRequired = Boolean(
            pairingState?.enabled
            || process.env.EVALS_REQUIRE_PAIRING === "1"
            || process.env.EVALS_REQUIRE_PAIRING === "true",
          );
          const staticAuthorized = Boolean(authToken) && (
            request.headers.authorization === `Bearer ${authToken}`
            || url.searchParams.get("token") === authToken
          );
          if (staticAuthorized) {
            evalsAuth = {
              kind: "api-key",
              accountId: "api-key",
              displayName: "API key",
              workspaceId: process.env.EVALS_WORKSPACE_ID ?? "local",
              permissions: ["read", "run", "write", "manage"],
            };
          } else if (String(request.headers.authorization ?? "").startsWith("DPoP ")) {
            const required = requiredPermissionFor(request.method, pathname);
            evalsAuth = await authenticatePairingRequest(root, {
              authorization: request.headers.authorization,
              dpopProof: request.headers.dpop,
              method: request.method,
              requestUrl: pathname,
              headers: request.headers,
              requiredPermission: required,
              env: process.env,
              clientKey: request.socket?.remoteAddress ?? "unknown",
            });
          }
          if ((authToken || pairingRequired) && !evalsAuth) {
            return send(response, 401, { error: { code: "UNAUTHORIZED", message: "Authentication required" } });
          }
          request.evalsAuth = evalsAuth;
        }
      } catch (error) {
        if (error instanceof PairingError) {
          return send(response, error.statusCode, { error: { code: error.code, message: error.message } });
        }
        throw error;
      }
      if (url.pathname === "/api/telemetry" && request.method === "GET") {
        return send(response, 200, { ok: true, data: await productTelemetry.publicStatus() });
      }
      if (url.pathname === "/api/otlp/scopes" && request.method === "POST") {
        const input = await body(request);
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw Object.assign(new Error("OTLP scope request must be a JSON object"), { statusCode: 400 });
        }
        const text = (key) => typeof input[key] === "string" && input[key].trim() ? input[key].trim() : undefined;
        const trialValue = input.trial === undefined ? undefined : Number(input.trial);
        const ttlValue = input.ttlMs === undefined ? undefined : Number(input.ttlMs);
        if (input.trial !== undefined && (!Number.isInteger(trialValue) || trialValue < 1)) {
          throw Object.assign(new Error("trial must be a positive integer"), { statusCode: 400 });
        }
        if (input.ttlMs !== undefined && (!Number.isFinite(ttlValue) || ttlValue <= 0)) {
          throw Object.assign(new Error("ttlMs must be a positive number"), { statusCode: 400 });
        }
        const issued = otlpIngestor.issueScopeToken({
          workspaceId: text("workspaceId") ?? "local",
          ...(text("trialKey") ? { trialKey: text("trialKey") } : {}),
          ...(text("runId") ? { runId: text("runId") } : {}),
          ...(text("taskId") ? { taskId: text("taskId") } : {}),
          ...(text("profileId") ? { profileId: text("profileId") } : {}),
          ...(text("suiteId") ? { suiteId: text("suiteId") } : {}),
          ...(trialValue !== undefined ? { trial: trialValue } : {}),
          ...(ttlValue !== undefined ? { ttlMs: ttlValue } : {}),
        });
        return send(response, 200, {
          scope: issued.claims,
          token: issued.token,
          issuedAt: issued.issuedAt,
          expiresAt: issued.expiresAt,
          endpoint: issued.endpoint,
          authorizationHeader: issued.authorizationHeader,
          mappingVersion: core.OTLP_MAPPING_VERSION,
        });
      }
      if (url.pathname === "/api/otlp/v1/traces" && request.method === "POST") {
        const contentType = String(request.headers["content-type"] ?? "");
        if (contentType && !/json/i.test(contentType)) {
          return send(response, 415, {
            error: "OTLP ingestion accepts JSON encoding only",
            code: "OTLP_UNSUPPORTED_CONTENT_TYPE",
          });
        }
        const raw = await rawBody(request, 5 * 1024 * 1024);
        const result = otlpIngestor.ingest({
          authorization: request.headers.authorization,
          payload: raw.toString("utf8"),
        });
        let artifact;
        if (result.accepted && result.evidence) {
          const safeSegment = (value) =>
            String(value).replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80) || "scope";
          const key = `otlp/${safeSegment(result.scope.workspaceId)}/${safeSegment(result.scope.trialKey ?? result.scope.runId ?? result.scope.taskId ?? "unscoped")}/${safeSegment(result.traceIds.join("_")) || randomUUID()}.atif-v2.json`;
          const stored = await (await getArtifactStore()).put(key, JSON.stringify(result.evidence));
          artifact = { ...stored, artifact: `evals artifacts get ${key}` };
        }
        return send(response, 200, {
          ...(result.rejectedSpans > 0 || result.duplicateBatch
            ? {
                partialSuccess: {
                  rejectedSpans: result.rejectedSpans,
                  ...(result.duplicateBatch
                    ? { errorMessage: "all spans in batch were replayed and deduplicated" }
                    : {}),
                },
              }
            : {}),
          accepted: result.accepted,
          duplicateBatch: result.duplicateBatch,
          scope: result.scope,
          mappingVersion: result.mappingVersion,
          producer: result.producer,
          spanCount: result.spanCount,
          acceptedSpans: result.acceptedSpans,
          duplicateSpans: result.duplicateSpans,
          overlappingDeduplicated: result.overlappingDeduplicated,
          rejectedSpans: result.rejectedSpans,
          traceIds: result.traceIds,
          warnings: result.warnings,
          losses: result.losses,
          coverage: result.coverage,
          metrics: result.metrics,
          mappedSpans: result.mappedSpans,
          ...(result.evidence ? { evidence: result.evidence } : {}),
          ...(artifact ? { artifact } : {}),
        });
      }
      if (url.pathname === "/api/capabilities" && request.method === "GET") {
        const pairingState = await loadPairingState(root).catch(() => null);
        return send(response, 200, {
          apiVersion: API_VERSION,
          serverVersion: SERVER_VERSION,
          mode: "standalone",
          directBrowserAccess: true,
          pairing: {
            protocolVersion: "1.0",
            enabled: Boolean(pairingState?.enabled),
            required: Boolean(pairingState?.enabled || process.env.EVALS_REQUIRE_PAIRING === "1" || process.env.EVALS_REQUIRE_PAIRING === "true"),
          },
          capabilities: [
            "workspace",
            "suites",
            "targets",
            "targetResources",
            "suiteReadiness",
            "profiles",
            "connections",
            "datasets",
            "runs",
            "results",
            "baselines",
            "regressions",
            "compare",
            "captures",
            "evidence",
            "events",
            "artifacts",
            "serverPairing",
            "otlp",
          ],
        });
      }
      if (pathname === "/api/pairing/identity" && request.method === "GET") {
        return send(response, 200, await identifyPairingServer(root, {
          requestUrl: pathname,
          headers: request.headers,
          env: process.env,
        }));
      }
      if (pathname === "/api/pairing/context" && request.method === "POST") {
        let input = {};
        try { input = await body(request); } catch { return send(response, 400, { error: { code: "INVALID_INPUT", message: "Request body is invalid JSON" } }); }
        try {
          const context = await createPairingContext(root, {
            code: input?.code,
            requestUrl: pathname,
            headers: request.headers,
            env: process.env,
            clientKey: request.socket?.remoteAddress ?? "unknown",
            apiVersion: API_VERSION,
            serverVersion: SERVER_VERSION,
          });
          return send(response, 200, context);
        } catch (error) {
          if (error instanceof PairingError) return send(response, error.statusCode, { error: { code: error.code, message: error.message } });
          throw error;
        }
      }
      if (pathname === "/api/pairing/claim" && request.method === "POST") {
        let input = {};
        try { input = await body(request); } catch { return send(response, 400, { error: { code: "INVALID_INPUT", message: "Request body is invalid JSON" } }); }
        try {
          const result = await claimPairing(root, {
            code: input?.code,
            enrollmentId: input?.enrollmentId,
            pairingToken: input?.pairingToken,
            authorization: request.headers.authorization,
            dpopProof: request.headers.dpop,
            method: request.method,
            requestUrl: pathname,
            headers: request.headers,
            env: process.env,
            clientKey: request.socket?.remoteAddress ?? "unknown",
            now: new Date().toISOString(),
          });
          return send(response, 200, result);
        } catch (error) {
          if (error instanceof PairingError) return send(response, error.statusCode, { error: { code: error.code, message: error.message } });
          throw error;
        }
      }
      if (pathname === "/api/pairing/revoke" && request.method === "POST") {
        if (!evalsAuth || evalsAuth.kind !== "pairing") {
          return send(response, 403, { error: { code: "PAIRING_REQUIRED", message: "A paired session is required to revoke itself" } });
        }
        let input = {};
        try { input = await body(request); } catch { return send(response, 400, { error: { code: "INVALID_INPUT", message: "Request body is invalid JSON" } }); }
        if (input?.pairingId && input.pairingId !== evalsAuth.pairingId) {
          return send(response, 403, { error: { code: "PAIRING_IDENTITY_MISMATCH", message: "A paired session can only revoke its own pairing" } });
        }
        const result = await revokeLocalPairing(root, {
          pairingId: evalsAuth.pairingId,
          actor: evalsAuth.accountId,
          reason: typeof input?.reason === "string" ? input.reason : undefined,
          now: new Date().toISOString(),
        });
        return send(response, 200, { ok: true, ...result });
      }
      if (url.pathname === "/api/workspace" && request.method === "GET") {
        return send(response, 200, {
          workspace: {
            name: "Local workspace",
            root,
            mode: "local-only",
            resultsDir: join(root, "results"),
            suitesDir: join(root, "suites"),
            targetsDir: join(root, "targets"),
            connectionsFile: connectionsPath(root),
          },
        });
      }
      if (url.pathname === "/api/setup/status" && request.method === "GET") {
        const [suites, targets] = await Promise.all([listSuitesFor(root), listTargetsFor(root)]);
        const store = await getStore();
        const [datasets, recentRuns] = await Promise.all([
          store.listDatasets().catch(() => []),
          store.listRuns({ limit: 1 }).catch(() => []),
        ]);
        const hasRuns = recentRuns.length > 0;
        const steps = [
          { id: "suite", label: "Add a suite", done: suites.length > 0, detail: suites.length ? `${suites.length} suite(s) in this workspace` : "Create or copy a suite into the suites directory" },
          { id: "target", label: "Add a target", done: targets.length > 0, detail: targets.length ? `${targets.length} target(s) available` : "Add a target file under targets/" },
          { id: "dataset", label: "Add a dataset (optional)", done: datasets.length > 0, detail: datasets.length ? `${datasets.length} dataset revision(s)` : "Optional: register a dataset revision" },
          { id: "run", label: "Run your first suite", done: hasRuns, detail: hasRuns ? `latest run ${recentRuns[0].runId}` : "Run a suite from a connected client" },
          { id: "cli", label: "Open the same result in the CLI", done: hasRuns, detail: hasRuns ? `evals report ${recentRuns[0].runId}` : "After a run, reopen it with: evals report <bundleDir>" },
        ];
        return send(response, 200, { ready: suites.length > 0 && targets.length > 0 && hasRuns, steps });
      }

      if (url.pathname === "/api/suites" && request.method === "GET") return send(response, 200, { suites: await listSuitesFor(root, url.searchParams.get("enriched") === "1") });
      // Native Agent Server readiness for the immutable direct workspace files.
      if (url.pathname === "/api/suites/readiness" && request.method === "POST") {
        const input = await body(request);
        const targetId = String(input.targetId ?? "").trim();
        if (!targetId) return send(response, 400, { error: "targetId is required" });
        const draft = directDraftSuiteFromInput(input.suite);
        if (draft.error) return send(response, 400, { error: draft.error, ...(draft.issues ? { issues: draft.issues } : {}) });
        const target = await directTargetById(root, targetId);
        if (target.error) return send(response, target.statusCode ?? 404, { error: target.error });
        const observedAt = new Date().toISOString();
        const inspection = await inspectDirectTargetConfig(root, {
          config: target.config,
          targetId: target.entry.id ?? targetId,
          observedAt,
        });
        const selection = Array.isArray(input.taskIds) ? { taskIds: input.taskIds.map(String) } : undefined;
        const readiness = core.evaluateSuiteReadiness({
          suite: draft.suite,
          targetId: target.entry.id ?? targetId,
          inspection,
          ...(selection ? { selection } : {}),
          capabilities: { ...core.NATIVE_AGENT_SERVER_CAPABILITIES },
          observedAt,
        });
        return send(response, 200, { readiness });
      }
      if (url.pathname.startsWith("/api/suites/") && url.pathname.endsWith("/readiness") && request.method === "POST") {
        const suiteId = decodeURIComponent(url.pathname.slice("/api/suites/".length, -"/readiness".length));
        const input = await body(request);
        const targetId = String(input.targetId ?? "").trim();
        if (!targetId) return send(response, 400, { error: "targetId is required" });
        const loaded = await directSuiteById(root, suiteId);
        if (loaded.error) {
          return send(response, loaded.statusCode ?? 404, {
            error: loaded.error,
            ...(loaded.issues ? { issues: loaded.issues } : {}),
          });
        }
        const target = await directTargetById(root, targetId);
        if (target.error) return send(response, target.statusCode ?? 404, { error: target.error });
        const observedAt = new Date().toISOString();
        const inspection = await inspectDirectTargetConfig(root, {
          config: target.config,
          targetId: target.entry.id ?? targetId,
          observedAt,
        });
        const selection = Array.isArray(input.taskIds) ? { taskIds: input.taskIds.map(String) } : undefined;
        const readiness = core.evaluateSuiteReadiness({
          suite: loaded.suite,
          targetId: target.entry.id ?? targetId,
          inspection,
          ...(selection ? { selection } : {}),
          capabilities: { ...core.NATIVE_AGENT_SERVER_CAPABILITIES },
          observedAt,
        });
        return send(response, 200, { readiness });
      }
      if (url.pathname.startsWith("/api/suites/") && url.pathname.endsWith("/revisions") && request.method === "GET") {
        const suiteId = decodeURIComponent(url.pathname.slice("/api/suites/".length, -"/revisions".length));
        const store = await getStore();
        const runs = (await store.listRuns({ limit: 500 })).filter((run) => run.suiteId === suiteId);
        const byHash = new Map();
        for (const run of runs) {
          const hash = run.suiteHash ?? "(unhashed)";
          const existing = byHash.get(hash);
          if (!existing) {
            byHash.set(hash, { suiteHash: hash, firstRunAt: run.startedAt, lastRunAt: run.startedAt, runCount: 1 });
          } else {
            existing.runCount += 1;
            if (run.startedAt < existing.firstRunAt) existing.firstRunAt = run.startedAt;
            if (run.startedAt > existing.lastRunAt) existing.lastRunAt = run.startedAt;
          }
        }
        const revisions = [...byHash.values()].sort((a, b) => a.firstRunAt.localeCompare(b.firstRunAt));
        return send(response, 200, { suiteId, revisions });
      }

      if (url.pathname.startsWith("/api/suites/") && request.method === "GET") {
        const suiteId = decodeURIComponent(url.pathname.slice("/api/suites/".length));
        const entry = (await listSuitesFor(root)).find((suite) => suite.id === suiteId);
        if (!entry?.path) throw Object.assign(new Error("suite not found"), { statusCode: 404 });
        const suiteAbs = resolve(root, entry.path);
        const loaded = await core.readSuiteFile(suiteAbs);
        const info = await stat(suiteAbs).catch(() => null);
        return send(response, 200, {
          suite: loaded.suite,
          path: entry.path,
          hash: loaded.hash,
          updatedAt: info ? info.mtime.toISOString() : null,
        });
      }
      if (url.pathname.startsWith("/api/suites/") && request.method === "PUT") {
        const suiteId = decodeURIComponent(url.pathname.slice("/api/suites/".length));
        const entry = (await listSuitesFor(root)).find((suite) => suite.id === suiteId);
        if (!entry?.path) throw Object.assign(new Error("suite not found"), { statusCode: 404 });
        const input = await body(request);
        if (!input.suite || typeof input.suite !== "object") return send(response, 400, { error: "suite is required" });
        if (input.suite.id !== suiteId) return send(response, 400, { error: "suite.id must match the URL suite id" });
        if (!input.expectedHash) return send(response, 400, { error: "expectedHash is required to revise a suite" });
        const suiteAbs = resolve(root, entry.path);
        try {
          const written = await core.writeSuiteFile(suiteAbs, input.suite, { expectedHash: String(input.expectedHash) });
          return send(response, 200, {
            suite: { id: input.suite.id, title: input.suite.title, path: entry.path },
            hash: written.hash,
            created: written.created,
          });
        } catch (error) {
          if (error?.code === "STALE_EDIT") {
            return send(response, 409, { error: error.message, code: error.code, expectedHash: error.expectedHash ?? null, actualHash: error.actualHash ?? null });
          }
          if (error?.issues) return send(response, 400, { error: error.message, issues: error.issues });
          throw error;
        }
      }
      // EVL-08 standalone authoring: shared core validation/plan compilation.
      if (url.pathname === "/api/suites/plan" && request.method === "POST") {
        const input = await body(request);
        const datasets = (Array.isArray(input.datasets) ? input.datasets : []).map((entry) => core.datasetAssetFromContent(
          String(entry.content ?? ""),
          entry.format ?? "jsonl",
          { name: String(entry.name ?? "dataset"), version: String(entry.version ?? "1") },
        ));
        const planOptions = {
          ...(input.capabilities && typeof input.capabilities === "object" ? { capabilities: input.capabilities } : {}),
          ...(input.selection && typeof input.selection === "object" ? { selection: input.selection } : {}),
          ...(input.k !== undefined ? { k: Number(input.k) } : {}),
          ...(datasets.length ? { datasets } : {}),
          ...(input.graderRegistry ? { graderRegistry: input.graderRegistry } : {}),
          ...(input.seed ? { seed: String(input.seed) } : {}),
          ...(input.targetId ? { targetId: String(input.targetId) } : {}),
        };
        let result;
        if (input.suitePath) {
          const suiteAbs = resolve(root, String(input.suitePath));
          if (!inside(root, suiteAbs)) return send(response, 400, { error: "suitePath must stay inside the workspace" });
          result = await core.planSuiteFile(suiteAbs, planOptions);
        } else {
          result = core.planSuiteObject(input.suite, planOptions);
        }
        return send(response, result.ok ? 200 : 400, { ok: result.ok, plan: result });
      }
      if (url.pathname === "/api/suites" && request.method === "POST") {
        const input = await body(request);
        try {
          const suite = core.validateSuite(input.suite);
          const target = join(root, "suites", `${suite.id}.json`);
          const written = await core.writeSuiteFile(target, suite, {
            ...(input.expectedHash ? { expectedHash: String(input.expectedHash) } : {}),
          });
          return send(response, written.created ? 201 : 200, {
            suite: { id: suite.id, title: suite.title, path: relative(root, target) },
            hash: written.hash,
            created: written.created,
          });
        } catch (error) {
          if (error?.code === "STALE_EDIT") {
            return send(response, 409, { error: error.message, code: error.code, expectedHash: error.expectedHash ?? null, actualHash: error.actualHash ?? null });
          }
          if (error?.issues) return send(response, 400, { error: error.message, issues: error.issues });
          throw error;
        }
      }
      if (url.pathname === "/api/datasets/preview" && request.method === "POST") {
        const input = await body(request);
        const format = String(input.format ?? "jsonl");
        if (!["jsonl", "json", "csv", "yaml"].includes(format)) {
          return send(response, 400, { error: "format must be jsonl, json, csv, or yaml" });
        }
        const preview = core.previewDatasetImport({ content: String(input.content ?? ""), format });
        return send(response, 200, { preview });
      }
      if (url.pathname === "/api/experiments/plan" && request.method === "POST") {
        const input = await body(request);
        let suite = input.suite;
        if (!suite && input.suitePath) {
          const suiteAbs = resolve(root, String(input.suitePath));
          if (!inside(root, suiteAbs)) return send(response, 400, { error: "suitePath must stay inside the workspace" });
          suite = await core.loadSuite(suiteAbs);
        }
        if (!suite || !input.config) return send(response, 400, { error: "suite (or suitePath) and config are required" });
        const datasets = (Array.isArray(input.datasets) ? input.datasets : []).map((entry) => core.datasetAssetFromContent(
          String(entry.content ?? ""),
          entry.format ?? "jsonl",
          { name: String(entry.name ?? "dataset"), version: String(entry.version ?? "1") },
        ));
        const result = core.compileTwoArmExperiment({
          suite: core.validateSuite(suite),
          config: input.config,
          ...(input.capabilities ? { capabilities: input.capabilities } : {}),
          ...(datasets.length ? { datasets } : {}),
          ...(input.graderRegistry ? { graderRegistry: input.graderRegistry } : {}),
          ...(input.selection ? { selection: input.selection } : {}),
          ...(input.k !== undefined ? { k: Number(input.k) } : {}),
        });
        return send(response, result.blockers.length === 0 ? 200 : 400, { ok: result.blockers.length === 0, experiment: result });
      }

      if (url.pathname === "/api/tasks" && request.method === "GET") return send(response, 200, { tasks: await listTasksFor(root) });
      if (url.pathname === "/api/runtimes" && request.method === "GET") {
        const core = await coreModule();
        return send(response, 200, { runtimes: await core.listManagedRuntimes(runtimesPathFor(root)) });
      }
      if (url.pathname === "/api/runtimes/start" && request.method === "POST") {
        const input = await body(request);
        const core = await coreModule();
        for (const [jobId, job] of RUNTIME_START_JOBS) {
          if (job.status !== "running") RUNTIME_START_JOBS.delete(jobId);
        }
        const job = {
          id: randomUUID(),
          status: "running",
          phase: "Preparing",
          percent: 0,
          lines: [],
          error: null,
          runtime: null,
          connection: null,
          agents: [],
        };
        RUNTIME_START_JOBS.set(job.id, job);
        core.startManagedRuntime({
          keepVolumes: input.keep === true,
          connectionsPath: connectionsPath(root),
          runtimesPath: runtimesPathFor(root),
          onProgress: (event) => {
            job.phase = event.phase;
            job.percent = event.percent;
            if (event.line) {
              job.lines.push(event.line);
              if (job.lines.length > 300) job.lines.splice(0, job.lines.length - 300);
            }
          },
        }).then((result) => {
          job.status = "ready";
          job.phase = "Ready";
          job.percent = 100;
          job.runtime = result.runtime;
          job.connection = core.publicConnection(result.connection);
          job.agents = result.agents;
        }).catch((error) => {
          job.status = "error";
          job.phase = "Failed";
          job.error = error instanceof Error ? error.message : String(error);
        });
        return send(response, 202, { jobId: job.id, status: job.status, phase: job.phase, percent: job.percent });
      }
      if (url.pathname.startsWith("/api/runtimes/start/") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/runtimes/start/".length));
        const job = RUNTIME_START_JOBS.get(id);
        if (!job) return send(response, 404, { error: "runtime start job not found" });
        return send(response, 200, {
          jobId: job.id,
          status: job.status,
          phase: job.phase,
          percent: job.percent,
          lines: job.lines,
          error: job.error,
          runtime: job.runtime,
          connection: job.connection,
          agents: job.agents,
        });
      }
      if (url.pathname.startsWith("/api/runtimes/") && url.pathname.endsWith("/stop") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/runtimes/".length, -"/stop".length));
        const core = await coreModule();
        return send(response, 200, { runtime: await core.stopManagedRuntime(id, { runtimesPath: runtimesPathFor(root) }) });
      }
      if (url.pathname.startsWith("/api/runtimes/") && url.pathname.endsWith("/logs") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/runtimes/".length, -"/logs".length));
        const core = await coreModule();
        return send(response, 200, { logs: await core.managedRuntimeLogs(id, { runtimesPath: runtimesPathFor(root) }) });
      }
      if (url.pathname === "/api/profiles" && request.method === "GET") {
        const core = await coreModule();
        const [entries, settingsMap, suites, results, links] = await Promise.all([
          loadProfileFiles(root, core),
          loadProfileSettings(root),
          listSuitesFor(root),
          listResultsFor(root),
          loadRunLinks(root),
        ]);
        const profiles = [];
        for (const entry of entries) {
          if (entry.error) {
            profiles.push({ path: entry.path, error: entry.error });
            continue;
          }
          const settings = settingsMap[entry.profile.id] && typeof settingsMap[entry.profile.id] === "object" ? settingsMap[entry.profile.id] : {};
          const suitePath = await resolveProfileSuite(root, entry.profile, settings, suites);
          const suite = suites.find((item) => item.path === suitePath && !item.error);
          const runs = profileRunsFor(entry.profile, settings, suite?.id, results, links);
          profiles.push(profileSummary(entry, settings, suitePath, suite, runs));
        }
        return send(response, 200, { profiles });
      }
      if (url.pathname === "/api/profiles/apply" && request.method === "POST") {
        const input = await body(request);
        const profilePath = resolve(root, String(input.profile ?? ""));
        if (!inside(join(root, "profiles"), profilePath)) throw Object.assign(new Error("profile is outside the allowed directory"), { statusCode: 400 });
        const connectionId = String(input.connectionId ?? "");
        if (!connectionId) throw Object.assign(new Error("connectionId is required"), { statusCode: 400 });
        const core = await coreModule();
        const result = await core.applyAgentProfile({
          connectionId,
          profilePath,
          connectionsPath: connectionsPath(root),
        });
        await saveProfileSettings(root, result.profileId, {
          connectionId,
          agentId: result.agentId,
        });
        return send(response, 201, result);
      }
      if (url.pathname.startsWith("/api/profiles/") && url.pathname.endsWith("/settings") && request.method === "PUT") {
        const profileId = decodeURIComponent(url.pathname.slice("/api/profiles/".length, -"/settings".length));
        const core = await coreModule();
        const entries = await loadProfileFiles(root, core);
        if (!entries.some((entry) => entry.profile?.id === profileId)) throw Object.assign(new Error("profile not found"), { statusCode: 404 });
        const input = await body(request);
        const patch = {};
        if (input.suitePath !== undefined) {
          const suitePath = String(input.suitePath ?? "");
          if (suitePath) {
            const suiteAbs = resolve(root, suitePath);
            if (!inside(join(root, "suites"), suiteAbs)) throw Object.assign(new Error("suite is outside the allowed directory"), { statusCode: 400 });
            await stat(suiteAbs);
            patch.suitePath = relative(root, suiteAbs);
          } else {
            patch.suitePath = null;
          }
        }
        if (input.connectionId !== undefined) {
          const connectionId = String(input.connectionId ?? "");
          if (connectionId) {
            const connection = await core.getConnection(connectionId, connectionsPath(root));
            if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
          }
          patch.connectionId = connectionId;
          patch.agentId = "";
        }
        if (input.trials !== undefined) patch.trials = Math.max(1, Math.min(50, Number(input.trials) || 1));
        if (input.concurrency !== undefined) patch.concurrency = Math.max(1, Math.min(16, Number(input.concurrency) || 4));
        const settings = await saveProfileSettings(root, profileId, patch);
        return send(response, 200, { settings });
      }
      if (url.pathname.startsWith("/api/profiles/") && url.pathname.endsWith("/run") && request.method === "POST") {
        if ([...runs.values()].some((run) => run.status === "running")) throw Object.assign(new Error("a run is already active"), { statusCode: 409 });
        const profileId = decodeURIComponent(url.pathname.slice("/api/profiles/".length, -"/run".length));
        const core = await coreModule();
        const entries = await loadProfileFiles(root, core);
        const entry = entries.find((item) => item.profile?.id === profileId);
        if (!entry) throw Object.assign(new Error("profile not found"), { statusCode: 404 });
        const input = await body(request);
        const settingsMap = await loadProfileSettings(root);
        const settings = settingsMap[profileId] && typeof settingsMap[profileId] === "object" ? settingsMap[profileId] : {};
        const suitePath = await resolveProfileSuite(root, entry.profile, settings);
        if (!suitePath) throw Object.assign(new Error("profile has no scenario suite; choose one in Settings"), { statusCode: 400 });
        const suiteAbs = resolve(root, suitePath);
        if (!inside(join(root, "suites"), suiteAbs)) throw Object.assign(new Error("suite is outside the allowed directory"), { statusCode: 400 });
        const suiteData = parseData(await readFile(suiteAbs, "utf8"), extname(suiteAbs));
        const taskIds = Array.isArray(input.taskIds) ? input.taskIds.map(String) : [];
        const known = new Set((Array.isArray(suiteData.tasks) ? suiteData.tasks : []).map((task) => String(task.id)));
        for (const taskId of taskIds) {
          if (!known.has(taskId)) throw Object.assign(new Error(`task not found in profile suite: ${taskId}`), { statusCode: 400 });
        }
        const targetPathInput = String(input.target ?? "");
        let targetPath;
        if (targetPathInput) {
          targetPath = resolve(root, targetPathInput);
          if (!inside(join(root, "targets"), targetPath)) throw Object.assign(new Error("target is outside the allowed directory"), { statusCode: 400 });
        }
        let connectionId = String(input.connectionId ?? settings.connectionId ?? "");
        let agentId = "";
        if (!targetPath) {
          if (!connectionId) throw Object.assign(new Error("connectionId is required"), { statusCode: 400 });
          const applied = await core.applyAgentProfile({
            connectionId,
            profilePath: resolve(root, entry.path),
            connectionsPath: connectionsPath(root),
          });
          connectionId = applied.connectionId;
          agentId = applied.agentId;
          await saveProfileSettings(root, profileId, {
            connectionId,
            agentId,
            agentName: entry.profile.agent.name,
            suitePath: relative(root, suiteAbs),
            trials: Math.max(1, Math.min(50, Number(input.trials ?? settings.trials ?? 1) || 1)),
            concurrency: Math.max(1, Math.min(16, Number(input.concurrency ?? settings.concurrency ?? 4) || 4)),
          });
        }
        const launched = await launchRunProcess({
          root,
          resultsDir,
          runs,
          suitePath: suiteAbs,
          connectionId,
          agentId,
          targetPath,
          trials: input.trials ?? settings.trials ?? 1,
          concurrency: input.concurrency ?? settings.concurrency ?? 4,
          tasks: taskIds,
          tags: Array.isArray(input.tags) ? input.tags : [],
          profileId,
          ...(input.experiment ? { experimentId: String(input.experiment) } : {}),
          ...(Array.isArray(input.runTags) ? { runTags: input.runTags } : {}),
        });
        return send(response, 202, { id: launched.id });
      }
      if (url.pathname.startsWith("/api/profiles/") && request.method === "GET"
        && !url.pathname.slice("/api/profiles/".length).includes("/")) {
        const profileId = decodeURIComponent(url.pathname.slice("/api/profiles/".length));
        return send(response, 200, await profileDetailFor(root, profileId));
      }
      if (url.pathname === "/api/connections/oauth/start" && request.method === "POST") {
        const input = await body(request);
        const core = await coreModule();
        const flow = await core.startOAuthConnection({
          baseUrl: String(input.baseUrl ?? ""),
          ...(input.label ? { label: String(input.label) } : {}),
          connectionsPath: connectionsPath(root),
          openBrowser: false,
        });
        const id = randomUUID();
        const entry = { id, status: "pending", authUrl: flow.authUrl, error: null, connection: null, agents: [] };
        OAUTH_FLOWS.set(id, entry);
        flow.complete.then((result) => {
          entry.status = "ready";
          entry.connection = core.publicConnection(result.connection);
          entry.agents = result.agents;
        }).catch((error) => {
          entry.status = "error";
          entry.error = error instanceof Error ? error.message : String(error);
        });
        return send(response, 202, { sessionId: id, authUrl: flow.authUrl });
      }
      if (url.pathname === "/api/connections/oauth/status" && request.method === "GET") {
        const id = url.searchParams.get("session") ?? "";
        const entry = OAUTH_FLOWS.get(id);
        if (!entry) throw Object.assign(new Error("OAuth session not found"), { statusCode: 404 });
        return send(response, 200, {
          status: entry.status,
          authUrl: entry.authUrl,
          error: entry.error,
          connection: entry.connection,
          agents: entry.agents,
        });
      }
      if (url.pathname === "/api/connections/health" && request.method === "GET") {
        const core = await coreModule();
        const all = await core.loadConnections(connectionsPath(root));
        const onlyId = url.searchParams.get("id");
        const connections = onlyId ? all.filter((connection) => connection.id === onlyId) : all;
        if (onlyId && connections.length === 0) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        const fresh = url.searchParams.get("fresh") === "1";
        const checked = await Promise.all(connections.map(async (connection) => ({
          ...core.publicConnection(connection),
          health: await connectionHealth(connection, { fresh }),
        })));
        return send(response, 200, { connections: checked });
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/provider/test") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/provider/test".length));
        const core = await coreModule();
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        const input = await body(request);
        const result = await requestConnectionProvider(connection, {
          method: "POST",
          path: "/v1/providers/test",
          body: input,
        });
        return send(response, 200, result);
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/models") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/models".length));
        const core = await coreModule();
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        const client = new core.AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
        try {
          return send(response, 200, await client.models());
        } catch (error) {
          return send(response, 502, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/provider")) {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/provider".length));
        const core = await coreModule();
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        if (request.method === "GET") {
          const result = await requestConnectionProvider(connection);
          return send(response, 200, result);
        }
        if (request.method === "PUT") {
          const input = await body(request);
          const result = await requestConnectionProvider(connection, {
            method: "PUT",
            body: input,
          });
          return send(response, 200, result);
        }
      }
      if (url.pathname === "/api/connections" && request.method === "GET") {
        const core = await coreModule();
        const connections = await core.loadConnections(connectionsPath(root));
        return send(response, 200, { connections: connections.map(core.publicConnection) });
      }
      if (url.pathname === "/api/connections/local" && request.method === "POST") {
        const input = await body(request);
        const core = await coreModule();
        try {
          const result = await core.connectAgentServer({
            baseUrl: String(input.baseUrl ?? "http://127.0.0.1:3100"),
            apiKey: process.env.EVALS_AGENT_SERVER_API_KEY ?? "dev-key",
            label: String(input.label ?? "Local agent server"),
            path: connectionsPath(root),
          });
          return send(response, 201, {
            connection: core.publicConnection(result.connection),
            agents: result.agents,
          });
        } catch (error) {
          return send(response, 502, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname === "/api/connections" && request.method === "POST") {
        const input = await body(request);
        const core = await coreModule();
        try {
          const result = await core.connectAgentServer({
            baseUrl: String(input.baseUrl ?? ""),
            apiKey: String(input.apiKey ?? ""),
            ...(input.label ? { label: String(input.label) } : {}),
            path: connectionsPath(root),
          });
          return send(response, 201, {
            connection: core.publicConnection(result.connection),
            agents: result.agents,
          });
        } catch (error) {
          return send(response, 502, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/agents") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/agents".length));
        const core = await coreModule();
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        return send(response, 200, {
          connection: core.publicConnection(connection),
          agents: await core.listConnectedAgents(connection),
        });
      }
      if (url.pathname.startsWith("/api/connections/") && request.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length));
        const core = await coreModule();
        const removed = await core.removeConnection(id, connectionsPath(root));
        if (!removed) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        invalidateConnectionHealth(id);
        return send(response, 200, { removed: true });
      }
      if (url.pathname === "/api/agents" && request.method === "GET") {
        const core = await coreModule();
        const connections = await core.loadConnections(connectionsPath(root));
        const agents = [];
        for (const connection of connections) {
          try {
            for (const agent of await core.listConnectedAgents(connection)) {
              agents.push({
                ...agent,
                connectionId: connection.id,
                connectionLabel: connection.label,
                baseUrl: connection.baseUrl,
                tenantId: connection.tenantId,
              });
            }
          } catch {
            // Keep other connections usable.
          }
        }
        return send(response, 200, { agents, connections: connections.map(core.publicConnection) });
      }
      if (url.pathname === "/api/targets" && request.method === "GET") return send(response, 200, { targets: await listTargetsFor(root, url.searchParams.get("enriched") === "1") });
      if (url.pathname === "/api/targets" && request.method === "POST") {
        const input = await body(request);
        const normalized = normalizeTargetPayload(input);
        if (normalized.error) return send(response, 400, { error: normalized.error });
        const config = normalized.config;
        const existing = (await listTargetsFor(root)).find((target) => target.id === config.id);
        if (existing) return send(response, 409, { error: `target ${config.id} already exists` });
        const targetPath = join(root, "targets", `${config.id}.yaml`);
        if (!inside(join(root, "targets"), targetPath)) return send(response, 400, { error: "target is outside the allowed directory" });
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(targetPath, stringifyYaml(config), "utf8");
        return send(response, 201, {
          target: {
            path: relative(root, targetPath),
            id: config.id,
            title: config.title,
            adapter: config.adapter,
            capabilities: TARGET_ADAPTER_CAPABILITIES[config.adapter],
            internal: config.adapter === "fixture",
            example: false,
          },
        });
      }
      if (url.pathname.startsWith("/api/targets/") && url.pathname.endsWith("/resources") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/targets/".length, -"/resources".length));
        const target = await directTargetById(root, id);
        if (target.error) return send(response, target.statusCode ?? 404, { error: target.error });
        const observedAt = new Date().toISOString();
        const inspection = await inspectDirectTargetConfig(root, {
          config: target.config,
          targetId: target.entry.id ?? id,
          observedAt,
        });
        return send(
          response,
          200,
          directTargetResourcesPayload(
            target.entry.id ?? id,
            String(target.entry.adapter ?? target.config.adapter ?? "unknown"),
            inspection,
          ),
        );
      }
      if (url.pathname.startsWith("/api/targets/") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/targets/".length));
        const entry = (await listTargetsFor(root, true)).find((target) => target.id === id);
        if (!entry?.path) return send(response, 404, { error: "target not found" });
        const targetAbs = resolve(root, entry.path);
        if (!inside(join(root, "targets"), targetAbs)) return send(response, 400, { error: "target is outside the allowed directory" });
        try {
          const config = parseData(await readFile(targetAbs, "utf8"), extname(targetAbs));
          return send(response, 200, { target: entry, config: publicTargetConfig(config) });
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/targets/") && request.method === "PUT") {
        const id = decodeURIComponent(url.pathname.slice("/api/targets/".length));
        const entry = (await listTargetsFor(root)).find((target) => target.id === id);
        if (!entry?.path) return send(response, 404, { error: "target not found" });
        const targetAbs = resolve(root, entry.path);
        if (!inside(join(root, "targets"), targetAbs)) return send(response, 400, { error: "target is outside the allowed directory" });
        const input = await body(request);
        const raw = input.target && typeof input.target === "object" ? input.target : input;
        let existingConfig = {};
        try {
          existingConfig = parseData(await readFile(targetAbs, "utf8"), extname(targetAbs));
        } catch {
          existingConfig = {};
        }
        const merged = { ...raw, id };
        if (!Object.prototype.hasOwnProperty.call(merged, "apiKey") && typeof existingConfig.apiKey === "string") {
          merged.apiKey = existingConfig.apiKey;
        }
        const normalized = normalizeTargetPayload({ target: merged });
        if (normalized.error) return send(response, 400, { error: normalized.error });
        const config = normalized.config;
        await mkdir(dirname(targetAbs), { recursive: true });
        await writeFile(targetAbs, stringifyYaml(config), "utf8");
        return send(response, 200, {
          target: {
            path: entry.path,
            id: config.id,
            title: config.title,
            adapter: config.adapter,
            capabilities: TARGET_ADAPTER_CAPABILITIES[config.adapter],
            internal: config.adapter === "fixture",
            example: Boolean(entry.example),
          },
        });
      }
      if (url.pathname.startsWith("/api/targets/") && request.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.slice("/api/targets/".length));
        const entry = (await listTargetsFor(root)).find((target) => target.id === id);
        if (!entry?.path) return send(response, 404, { error: "target not found" });
        const targetAbs = resolve(root, entry.path);
        if (!inside(join(root, "targets"), targetAbs)) return send(response, 400, { error: "target is outside the allowed directory" });
        await rm(targetAbs, { force: true });
        return send(response, 200, { ok: true, deleted: true, id });
      }

      if (url.pathname === "/api/targets/preview" && request.method === "POST") {
        const input = await body(request);
        const suitePath = String(input.suitePath ?? "");
        const suiteAbs = resolve(root, suitePath);
        if (!suitePath || !inside(root, suiteAbs)) return send(response, 400, { error: "suitePath must stay inside the workspace" });
        const targets = await listTargetsFor(root);
        const entry = targets.find((item) => item.id === input.targetId || item.path === input.targetPath) ?? targets[0];
        if (!entry) return send(response, 404, { error: "target not found" });
        let capabilities = input.capabilities && typeof input.capabilities === "object" ? input.capabilities : undefined;
        if (!capabilities) {
          try {
            const data = parseData(await readFile(join(root, entry.path), "utf8"), extname(entry.path));
            if (data.capabilities && typeof data.capabilities === "object") capabilities = data.capabilities;
          } catch { /* fall through to defaults */ }
        }
        capabilities ??= entry.adapter === "fixture"
          ? { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true }
          : {};
        const result = await core.planSuiteFile(suiteAbs, { capabilities, targetId: entry.id });
        const blockers = result.blockers ?? [];
        return send(response, 200, {
          ok: result.ok,
          ready: result.ok === true,
          target: { id: entry.id, title: entry.title, adapter: entry.adapter, path: entry.path },
          capabilities,
          blockers,
          warnings: result.warnings ?? [],
          toolAssertionBlockers: blockers.filter((b) => /tool/i.test(`${b.code} ${b.message} ${b.capability ?? ""}`)),
        });
      }

      if (url.pathname.startsWith("/api/profiles/") && url.pathname.endsWith("/baseline")) {
        const profileId = decodeURIComponent(url.pathname.slice("/api/profiles/".length, -"/baseline".length));
        const store = await getStore();
        const suiteId = url.searchParams.get("suite") ?? await profileSuiteId(root, profileId);
        if (!suiteId) return send(response, 404, { error: "profile suite is not configured" });
        const scopeKey = `profile:${profileId}::suite:${suiteId}`;
        if (request.method === "GET") {
          return send(response, 200, { baseline: await store.getActiveBaseline(scopeKey) ?? null });
        }
        if (request.method === "POST") {
          const input = await body(request);
          const runId = String(input.runId ?? "");
          if (!runId) return send(response, 400, { error: "runId is required" });
          const record = await store.getRun(runId);
          if (!record) return send(response, 404, { error: "run not found" });
          const baseline = await store.setBaseline({
            scopeKey,
            profileId,
            suiteId,
            runId,
            label: String(input.label ?? runId.slice(0, 8)),
            ...(input.note ? { note: String(input.note) } : {}),
            ...(input.approvedBy ? { approvedBy: String(input.approvedBy) } : {}),
          });
          return send(response, 201, { baseline });
        }
      }

      if (url.pathname.startsWith("/api/profiles/") && url.pathname.endsWith("/trends") && request.method === "GET") {
        const profileId = decodeURIComponent(url.pathname.slice("/api/profiles/".length, -"/trends".length));
        const detail = await profileDetailFor(root, profileId);
        const suiteId = url.searchParams.get("suite") ?? detail.suite?.id ?? null;
        const trends = detail.runs
          .filter((run) => !suiteId || run.summary.suiteId === suiteId)
          .slice()
          .reverse()
          .map((run) => {
            const summary = run.summary;
            return {
              runId: summary.runId,
              bundle: run.bundle,
              startedAt: summary.startedAt,
              completedAt: summary.completedAt ?? null,
              experimentId: run.experimentId ?? null,
              tags: run.tags ?? [],
              passAt1: summary.passAt1 ?? null,
              passAtK: summary.passAtK ?? null,
              meanScore: summary.meanScore ?? null,
              costUsd: summary.costUsd ?? null,
              latencyP50Ms: summary.latencyP50Ms ?? null,
              totalTokens: summary.totalTokens ?? null,
              infraErrorCount: summary.infraErrorCount ?? 0,
              dimensions: summary.dimensions ?? {},
              failureBuckets: summary.failureBuckets ?? {},
            };
          });
        return send(response, 200, { trends });
      }

      if (url.pathname.startsWith("/api/profiles/") && url.pathname.endsWith("/hygiene") && request.method === "GET") {
        const profileId = decodeURIComponent(url.pathname.slice("/api/profiles/".length, -"/hygiene".length));
        const detail = await profileDetailFor(root, profileId);
        const suiteId = url.searchParams.get("suite") ?? detail.suite?.id ?? null;
        const runs = detail.runs.filter((run) => !suiteId || run.summary.suiteId === suiteId);
        const report = hygieneFromRuns(runs);
        return send(response, 200, { report: { ...report, profileId, ...(suiteId ? { suiteId } : {}) } });
      }

      if (url.pathname === "/api/baselines" && request.method === "GET") {
        const store = await getStore();
        const scopeKeyParam = url.searchParams.get("scopeKey");
        if (scopeKeyParam) {
          const history = await baselineHistoryForScope(store, scopeKeyParam);
          return send(response, 200, { ...history, baselines: history.baselines, active: history.active, history: history.baselines });
        }
        const all = url.searchParams.get("all") === "1";
        const suiteId = url.searchParams.get("suite") ?? undefined;
        const records = await store.listBaselines({ ...(suiteId ? { suiteId } : {}), limit: 500 });
        const scoped = all
          ? records
          : suiteId
            ? records
            : records.filter((record) => record.scopeKey.startsWith("suite:"));
        const active = all ? (records.find((record) => record.isActive) ?? null) : (scoped.find((record) => record.isActive) ?? null);
        return send(response, 200, { baselines: scoped, active, history: scoped });
      }
      if (url.pathname === "/api/baselines" && request.method === "POST") {
        const input = await body(request);
        const suiteId = String(input.suiteId ?? "");
        const runId = String(input.runId ?? "");
        if (!suiteId || !runId) return send(response, 400, { error: "suiteId and runId are required" });
        const store = await getStore();
        const run = await store.getRun(runId);
        if (!run) return send(response, 404, { error: "run not found" });
        const baseline = await store.setBaseline({
          scopeKey: `suite:${suiteId}`,
          suiteId,
          runId,
          label: String(input.label ?? `${runId.slice(0, 8)}`),
          ...(input.note ? { note: String(input.note) } : {}),
          ...(input.approvedBy ? { approvedBy: String(input.approvedBy) } : {}),
        });
        return send(response, 201, { baseline });
      }
      if (url.pathname === "/api/regressions" && request.method === "GET") {
        const store = await getStore();
        const status = url.searchParams.get("status") ?? undefined;
        const candidateRunId = url.searchParams.get("candidate") ?? undefined;
        const baselineRunId = url.searchParams.get("baseline") ?? undefined;
        const records = await store.listRegressions({
          ...(status ? { status } : {}),
          ...(candidateRunId ? { candidateRunId } : {}),
          ...(baselineRunId ? { baselineRunId } : {}),
          limit: 500,
        });
        return send(response, 200, { regressions: records });
      }
      if (url.pathname.startsWith("/api/regressions/") && request.method === "PATCH") {
        const id = decodeURIComponent(url.pathname.slice("/api/regressions/".length));
        const input = await body(request);
        const status = String(input.status ?? "");
        if (!["open", "confirmed", "waived", "resolved"].includes(status)) {
          return send(response, 400, { error: "invalid regression status" });
        }
        const store = await getStore();
        const record = await store.updateRegression(id, status, input.note ? String(input.note) : undefined);
        if (!record) return send(response, 404, { error: "regression not found" });
        return send(response, 200, { regression: record });
      }

      if (url.pathname === "/api/annotations" && request.method === "GET") {
        const store = await getStore();
        const records = await store.listAnnotations({
          ...(url.searchParams.get("runId") ? { runId: url.searchParams.get("runId") } : {}),
          ...(url.searchParams.get("taskId") ? { taskId: url.searchParams.get("taskId") } : {}),
          ...(url.searchParams.get("trial") ? { trial: Number(url.searchParams.get("trial")) } : {}),
          limit: 500,
        });
        return send(response, 200, { annotations: records });
      }
      if (url.pathname === "/api/annotations" && request.method === "POST") {
        const input = await body(request);
        const runId = String(input.runId ?? "");
        const taskId = String(input.taskId ?? "");
        const trial = Number(input.trial ?? 1);
        const label = String(input.label ?? "");
        if (!runId || !taskId || !["pass", "fail", "flaky", "bad_grader"].includes(label)) {
          return send(response, 400, { error: "runId, taskId, and a valid label are required" });
        }
        const store = await getStore();
        const trials = await store.listTrials(runId);
        if (!trials.some((item) => item.taskId === taskId && item.trial === trial)) {
          return send(response, 404, { error: "trial not found" });
        }
        const annotation = await store.saveAnnotation({
          resultId: `${runId}:${taskId}:${trial}`,
          runId,
          taskId,
          trial,
          label,
          ...(input.failureTag ? { failureTag: String(input.failureTag) } : {}),
          ...(input.note ? { note: String(input.note) } : {}),
          ...(input.reviewer ? { reviewer: String(input.reviewer) } : {}),
        });
        return send(response, 201, { annotation });
      }

      if (url.pathname === "/api/compare/report" && request.method === "GET") {
        const baselineRef = url.searchParams.get("baseline") ?? "";
        const candidateRef = url.searchParams.get("candidate") ?? "";
        if (!baselineRef || !candidateRef) return send(response, 400, { error: "baseline and candidate are required" });
        const store = await getStore();
        const baseline = await resolveRunRef(store, resultsDir, baselineRef);
        const candidate = await resolveRunRef(store, resultsDir, candidateRef);
        if (!baseline || !candidate) return send(response, 404, { error: "run not found" });
        const report = core.analyzeRegression(baseline, candidate);
        const persisted = await core.persistRegressions(store, report);
        if (url.searchParams.get("enriched") !== "1") {
          return send(response, 200, { report, regressions: persisted.records });
        }
        const controlled = core.compareControlManifests(baseline.record, candidate.record);
        let baselineResolution;
        try {
          baselineResolution = candidate.record.manifest.control
            ? await core.resolveBaselineForRun(store, candidate.record)
            : undefined;
        } catch (error) {
          baselineResolution = { status: "incompatible", scopeKey: "", blockers: [error instanceof Error ? error.message : String(error)] };
        }
        let gate;
        try {
          gate = core.evaluateGate({
            baselineRun: baseline.record,
            baselineTrials: baseline.trials,
            candidateRun: candidate.record,
            candidateTrials: candidate.trials,
            ...(candidate.record.summary ? { candidateSummary: candidate.record.summary } : {}),
            report,
          });
        } catch {
          gate = undefined;
        }
        return send(response, 200, {
          report,
          regressions: persisted.records,
          enriched: {
            controlled: controlled ?? null,
            baselineControl: baseline.record.manifest.control ?? null,
            candidateControl: candidate.record.manifest.control ?? null,
            baselineResolution: baselineResolution ?? null,
            gate: gate ?? null,
          },
        });
      }

      if (url.pathname === "/api/compare/trace" && request.method === "GET") {
        const baselineRef = url.searchParams.get("baseline") ?? "";
        const candidateRef = url.searchParams.get("candidate") ?? "";
        const taskId = url.searchParams.get("taskId") ?? "";
        const trial = Number(url.searchParams.get("trial") ?? 1);
        if (!baselineRef || !candidateRef || !taskId) {
          return send(response, 400, { error: "baseline, candidate, and taskId are required" });
        }
        const store = await getStore();
        const baseline = await resolveRunRef(store, resultsDir, baselineRef);
        const candidate = await resolveRunRef(store, resultsDir, candidateRef);
        if (!baseline || !candidate) return send(response, 404, { error: "run not found" });
        const baselineTrial = baseline.trials.find((item) => item.taskId === taskId && item.trial === trial);
        const candidateTrial = candidate.trials.find((item) => item.taskId === taskId && item.trial === trial);
        if (!baselineTrial || !candidateTrial) return send(response, 404, { error: "trial not found" });
        const normalize = (item) => normalizeToAtifTrajectory(item.execution.trajectory, {
          agent: { name: item.targetId },
          trajectoryId: `${item.runId}:${item.taskId}:${item.trial}`,
          transcript: item.execution.transcript,
          toolCalls: item.execution.toolCalls,
          approvals: item.execution.approvals,
          metrics: item.execution.metrics,
        });
        const baselineTrace = normalize(baselineTrial);
        const candidateTrace = normalize(candidateTrial);
        const diff = core.diffAtifTrajectories(baselineTrace, candidateTrace, {
          taskId,
          trial,
          baselineRunId: baseline.record.runId,
          candidateRunId: candidate.record.runId,
          baselineMetrics: baselineTrial.execution.metrics,
          candidateMetrics: candidateTrial.execution.metrics,
          baselinePassed: baselineTrial.passed,
          candidatePassed: candidateTrial.passed,
        });
        return send(response, 200, { diff, baseline: baselineTrace, candidate: candidateTrace });
      }

      if (url.pathname.startsWith("/api/experiments/") && request.method === "GET") {
        const experimentId = decodeURIComponent(url.pathname.slice("/api/experiments/".length));
        const store = await getStore();
        const records = await store.listRuns({ experimentId, limit: 1000 });
        return send(response, 200, {
          experimentId,
          runs: records.map((record) => ({
            runId: record.runId,
            startedAt: record.startedAt,
            suiteId: record.suiteId,
            targetId: record.targetId,
            profileId: record.profileId ?? null,
            passAt1: record.summary?.passAt1 ?? null,
            meanScore: record.summary?.meanScore ?? null,
            costUsd: record.summary?.costUsd ?? null,
            tags: record.manifest.tags ?? [],
          })),
        });
      }

      if (url.pathname.startsWith("/api/runs/") && url.pathname.endsWith("/confirm") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/runs/".length, -"/confirm".length));
        const input = await body(request);
        const trials = Math.max(1, Math.min(50, Number(input.trials ?? 10) || 10));
        const result = await runCliJson(root, ["confirm", id, "--trials", String(trials), "--db", storePathFor(root), "--json"]);
        if (result.code > 1) return send(response, 500, { error: result.stderr || "confirmation failed" });
        try {
          return send(response, result.code === 0 ? 200 : 409, JSON.parse(result.stdout));
        } catch {
          return send(response, 500, { error: result.stderr || "confirmation failed" });
        }
      }

      if (url.pathname === "/api/store/runs" && request.method === "GET") {
        const store = await getStore();
        const records = await store.listRuns({ limit: 500 });
        return send(response, 200, { runs: records });
      }

      if (url.pathname.startsWith("/api/runs/") && url.pathname.endsWith("/artifacts") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/runs/".length, -"/artifacts".length));
        const artifacts = await getArtifactStore();
        const keys = await artifacts.list(`runs/${id}`);
        return send(response, 200, {
          runId: id,
          files: keys.map((key) => key.startsWith(`runs/${id}/`) ? key.slice(`runs/${id}/`.length) : key),
        });
      }

      if (url.pathname.startsWith("/api/runs/") && url.pathname.endsWith("/artifact") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/runs/".length, -"/artifact".length));
        const file = url.searchParams.get("path") ?? "";
        if (!file || file.includes("..")) return send(response, 400, { error: "invalid artifact path" });
        const artifacts = await getArtifactStore();
        const bytes = await artifacts.get(`runs/${id}/${file}`);
        const type = extname(file) === ".json" || extname(file) === ".jsonl"
          ? "application/json; charset=utf-8"
          : [".txt", ".md", ".yaml", ".yml", ".log", ".csv", ".sha256"].includes(extname(file))
            ? "text/plain; charset=utf-8"
            : "application/octet-stream";
        response.writeHead(200, { "content-type": type, "cache-control": "no-store" });
        response.end(Buffer.from(bytes));
        return;
      }

      if (url.pathname === "/api/datasets/revisions" && request.method === "GET") {
        const store = await getStore();
        const records = await store.listDatasets();
        const byName = new Map();
        for (const record of records) {
          const name = record.name ?? record.id;
          if (!byName.has(name)) byName.set(name, []);
          byName.get(name).push({
            id: record.id,
            version: record.version ?? null,
            createdAt: record.createdAt ?? record.importedAt ?? null,
            digest: record.digest ?? record.rowsDigest ?? null,
          });
        }
        const datasets = [...byName.entries()]
          .map(([name, versions]) => ({
            name,
            versions: versions.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""))),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        return send(response, 200, { datasets });
      }

      if (url.pathname === "/api/datasets" && request.method === "GET") {
        const store = await getStore();
        const artifacts = await getArtifactStore();
        const records = await store.listDatasets();
        const datasets = await Promise.all(records.map(async (record) => {
          let key = String(record.artifactUri ?? "");
          if (key.startsWith("local:")) key = key.slice("local:".length);
          else if (key.startsWith("s3://")) {
            const rest = key.slice("s3://".length);
            key = rest.slice(rest.indexOf("/") + 1);
            const prefix = String(process.env.EVALS_S3_PREFIX ?? "").replace(/^\/+|\/+$/g, "");
            if (prefix && key.startsWith(`${prefix}/`)) key = key.slice(prefix.length + 1);
          }
          let available = Boolean(key);
          if (available) {
            try { await artifacts.get(key); } catch { available = false; }
          }
          return { ...record, available };
        }));
        return send(response, 200, { datasets });
      }
      if (url.pathname === "/api/datasets" && request.method === "POST") {
        const input = await body(request);
        const name = String(input.name ?? "");
        const version = String(input.version ?? "");
        const format = String(input.format ?? "jsonl");
        if (input.mode === "versioned") {
          if (!name || !version || !["jsonl", "json", "csv", "yaml"].includes(format)) {
            return send(response, 400, { error: "name, version, and format (jsonl|json|csv|yaml) are required for versioned datasets" });
          }
          const store = await getStore();
          const artifacts = await getArtifactStore();
          try {
            const dataset = await core.publishDatasetRevision(store, artifacts, {
              name, version, format, content: String(input.content ?? ""),
            });
            return send(response, 201, { dataset });
          } catch (error) {
            if (error?.diagnostics) return send(response, 400, { error: error.message, diagnostics: error.diagnostics });
            throw error;
          }
        }
        if (!name || !version || !["jsonl", "yaml", "files"].includes(format)) {
          return send(response, 400, { error: "name, version, and format (jsonl|yaml|files) are required" });
        }
        const store = await getStore();
        const artifacts = await getArtifactStore();
        const dataset = await core.registerDataset(store, artifacts, {
          name,
          version,
          format,
          content: String(input.content ?? ""),
          ...(input.filename ? { filename: String(input.filename) } : {}),
          ...(input.rowCount !== undefined ? { rowCount: Number(input.rowCount) } : {}),
          ...(input.metadata && typeof input.metadata === "object" ? { metadata: input.metadata } : {}),
        });
        return send(response, 201, { dataset });
      }
      if (url.pathname.startsWith("/api/datasets/") && url.pathname.endsWith("/download") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/datasets/".length, -"/download".length));
        const store = await getStore();
        const record = (await store.listDatasets()).find((item) => item.id === id);
        if (!record) return send(response, 404, { error: "dataset not found" });
        let key = record.artifactUri;
        if (key.startsWith("local:")) key = key.slice("local:".length);
        else if (key.startsWith("s3://")) {
          const rest = key.slice("s3://".length);
          key = rest.slice(rest.indexOf("/") + 1);
          const prefix = String(process.env.EVALS_S3_PREFIX ?? "").replace(/^\/+|\/+$/g, "");
          if (prefix && key.startsWith(`${prefix}/`)) key = key.slice(prefix.length + 1);
        }
        const artifacts = await getArtifactStore();
        let bytes;
        try { bytes = await artifacts.get(key); } catch { return send(response, 404, { error: "dataset artifact is missing from the local store" }); }
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${basename(key)}"`,
        });
        response.end(Buffer.from(bytes));
        return;
      }

      if (url.pathname === "/api/agent-profiles" && request.method === "GET") {
        const store = await getStore();
        const profiles = await store.listAgentProfiles();
        if (url.searchParams.get("enriched") !== "1") return send(response, 200, { profiles });
        const summaries = await core.listProfileSummaries(store, { includeArchived: url.searchParams.get("includeArchived") === "1" });
        return send(response, 200, { profiles, summaries });
      }
      if (url.pathname === "/api/agent-profiles" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const draft = core.validateStoredProfileDraft(input.draft ?? input);
          const saved = await core.saveStoredProfileDraft(store, draft);
          return send(response, 201, { profile: saved.profile, createdRevision: saved.createdRevision });
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname === "/api/agent-profiles/validate" && request.method === "POST") {
        const input = await body(request);
        try {
          const draft = core.validateStoredProfileDraft(input.draft ?? input);
          return send(response, 200, { ok: true, draft });
        } catch (error) {
          return send(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname === "/api/agent-profiles/import" && request.method === "POST") {
        const raw = await rawBody(request, 110 * 1024 * 1024);
        let bytes = raw;
        const head = raw.subarray(0, 200).toString("utf8").trimStart();
        if (head.startsWith("{")) {
          try {
            const parsed = JSON.parse(raw.toString("utf8"));
            const encoded = parsed.zipBase64 || parsed.bundleBase64;
            if (encoded) bytes = Buffer.from(encoded, "base64");
          } catch {
            // Fall through with the raw bytes; bundle parsing will report the error.
          }
        }
        const store = await getStore();
        const artifacts = await getArtifactStore();
        try {
          const onConflict = url.searchParams.get("onConflict") ?? inputConflictFromBody(raw);
          if (onConflict) {
            if (!["new-revision", "skip", "error", "duplicate"].includes(onConflict)) {
              return send(response, 400, { error: "onConflict must be new-revision, skip, error, or duplicate" });
            }
            const result = await core.importProfileWithPolicy(store, artifacts, new Uint8Array(bytes), {
              onConflict,
              ...(url.searchParams.get("newId") ? { newId: url.searchParams.get("newId") } : {}),
              ...(pairingActor(request) ? { actor: pairingActor(request) } : url.searchParams.get("actor") ? { actor: url.searchParams.get("actor") } : {}),
            });
            return send(response, 201, result);
          }
          const result = await core.importProfileBundle(store, artifacts, new Uint8Array(bytes));
          return send(response, 201, { profile: result.profile, createdRevision: result.createdRevision });
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.endsWith("/documents") && request.method === "POST") {
        const filename = basename(decodeURIComponent(url.searchParams.get("filename") ?? ""));
        if (!filename || filename === "." || filename === "..") {
          return send(response, 400, { error: "documents upload requires a filename query parameter" });
        }
        const bytes = await rawBody(request, core.PROFILE_BUNDLE_LIMITS.maxFileBytes + 1024 * 1024);
        if (bytes.byteLength === 0) return send(response, 400, { error: "document upload is empty" });
        if (bytes.byteLength > core.PROFILE_BUNDLE_LIMITS.maxFileBytes) {
          return send(response, 413, { error: "document exceeds the per-file size limit" });
        }
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const artifacts = await getArtifactStore();
        const stored = await artifacts.put(`documents/${sha256}/${filename}`, bytes);
        return send(response, 201, {
          document: {
            name: filename,
            sha256,
            sizeBytes: bytes.byteLength,
            mimeType: core.mimeTypeForName(filename),
            artifactKey: stored.key,
          },
        });
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.endsWith("/export") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/agent-profiles/".length, -"/export".length));
        const store = await getStore();
        const artifacts = await getArtifactStore();
        const dir = await mkdtemp(join(tmpdir(), "evals-profile-export-"));
        try {
          const zipPath = join(dir, `${id}.bundle.zip`);
          await core.exportProfileBundle(store, artifacts, id, zipPath);
          const bytes = await readFile(zipPath);
          response.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="${id}.bundle.zip"`,
          });
          response.end(bytes);
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return send(response, /not found/.test(message) ? 404 : 400, { error: message });
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.endsWith("/deployments") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/agent-profiles/".length, -"/deployments".length));
        const store = await getStore();
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50));
        return send(response, 200, { deployments: await store.listProfileDeployments({ profileId: id, limit }) });
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname !== "/api/agent-profiles/summaries" && request.method === "GET" && !url.pathname.slice("/api/agent-profiles/".length).includes("/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/agent-profiles/".length));
        if (!id) return send(response, 404, { error: "agent profile not found" });
        const store = await getStore();
        const profile = await store.getAgentProfile(id);
        if (!profile) return send(response, 404, { error: "agent profile not found" });
        return send(response, 200, { profile });
      }

      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/settings/providers")) {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/settings/providers".length));
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        if (request.method === "GET") return send(response, 200, await requestConnectionProvider(connection));
        if (request.method === "PUT") {
          const input = await body(request);
          const result = await requestConnectionProvider(connection, {
            method: "PUT",
            body: {
              provider: String(input.provider ?? ""),
              ...(input.baseUrl !== undefined ? { baseUrl: String(input.baseUrl) } : {}),
              ...(input.model ? { model: String(input.model) } : {}),
              ...(input.apiKey ? { apiKey: String(input.apiKey) } : {}),
            },
          });
          return send(response, 200, result);
        }
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/settings/providers/test") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/settings/providers/test".length));
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        const input = await body(request);
        return send(response, 200, await requestConnectionProvider(connection, { method: "POST", path: "/v1/providers/test", body: input }));
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/settings/web-search")) {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/settings/web-search".length));
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        if (request.method === "GET") return send(response, 200, await requestConnectionProvider(connection, { path: "/v1/web-search" }));
        if (request.method === "PUT") {
          const input = await body(request);
          return send(response, 200, await requestConnectionProvider(connection, { method: "PUT", path: "/v1/web-search", body: input }));
        }
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/settings/web-search/test") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/settings/web-search/test".length));
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        return send(response, 200, await requestConnectionProvider(connection, { method: "POST", path: "/v1/web-search/test", body: await body(request) }));
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.includes("/settings/web-search/") && request.method === "DELETE") {
        const rest = url.pathname.slice("/api/connections/".length).split("/");
        const id = decodeURIComponent(rest[0]);
        const providerId = decodeURIComponent(rest[3]);
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        return send(response, 200, await requestConnectionProvider(connection, { method: "DELETE", path: `/v1/web-search/credentials/${encodeURIComponent(providerId)}` }));
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/settings/mcp")) {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/settings/mcp".length));
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        if (request.method === "GET") {
          const [connectionsPayload, cataloguePayload] = await Promise.all([
            requestConnectionProvider(connection, { path: "/v1/mcp/connections" }),
            requestConnectionProvider(connection, { path: "/v1/mcp/catalogue" }),
          ]);
          return send(response, 200, {
            connections: connectionsPayload.connections || [],
            catalogue: cataloguePayload.entries || [],
          });
        }
        if (request.method === "POST") {
          const input = await body(request);
          return send(response, 201, await requestConnectionProvider(connection, { method: "POST", path: "/v1/mcp/connections", body: input }));
        }
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.includes("/settings/mcp/") && request.method === "DELETE") {
        const rest = url.pathname.slice("/api/connections/".length).split("/");
        const id = decodeURIComponent(rest[0]);
        const mcpId = decodeURIComponent(rest[3]);
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        return send(response, 200, await requestConnectionProvider(connection, { method: "DELETE", path: `/v1/mcp/connections/${encodeURIComponent(mcpId)}` }));
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.includes("/settings/mcp/") && request.method === "POST") {
        const rest = url.pathname.slice("/api/connections/".length).split("/");
        const id = decodeURIComponent(rest[0]);
        const mcpId = decodeURIComponent(rest[3]);
        const action = rest[4];
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        if (action === "discover") return send(response, 200, await requestConnectionProvider(connection, { method: "POST", path: `/v1/mcp/connections/${encodeURIComponent(mcpId)}/discover`, body: {} }));
        if (action === "oauth") return send(response, 200, await requestConnectionProvider(connection, { method: "POST", path: `/v1/mcp/connections/${encodeURIComponent(mcpId)}/oauth/start`, body: {} }));
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.endsWith("/preflight") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/agent-profiles/".length, -"/preflight".length));
        const input = await body(request);
        const store = await getStore();
        const artifacts = await getArtifactStore();
        const stored = await store.getAgentProfile(id);
        if (!stored) return send(response, 404, { error: "agent profile not found" });
        const connection = await core.getConnection(String(input.connectionId ?? ""), connectionsPath(root));
        if (!connection) return send(response, 404, { error: "connection not found" });
        const client = new core.AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
        const credentials = input.credentials && typeof input.credentials === "object" ? input.credentials : {};
        const preflight = await core.preflightProfileDeploy({ stored, connection, artifacts, credentials, client, store });
        return send(response, 200, { preflight });
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.includes("/chat/") && request.method === "GET" && url.pathname.endsWith("/approvals")) {
        const profileId = decodeURIComponent(url.pathname.slice("/api/agent-profiles/".length).split("/")[0]);
        const { client } = await chatClientFor(profileId, url.searchParams.get("connectionId") ?? "");
        const sessionId = url.searchParams.get("sessionId") ?? "";
        if (!sessionId) return send(response, 400, { error: "sessionId is required" });
        return send(response, 200, { approvals: await client.sessionApprovals(sessionId) });
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.includes("/chat/approvals/") && url.pathname.endsWith("/decision") && request.method === "POST") {
        const rest = url.pathname.slice("/api/agent-profiles/".length).split("/");
        const profileId = decodeURIComponent(rest[0]);
        const approvalId = decodeURIComponent(rest[3]);
        const input = await body(request);
        const { client } = await chatClientFor(profileId, String(input.connectionId ?? ""));
        if (typeof input.approved !== "boolean") return send(response, 400, { error: "approved must be boolean" });
        return send(response, 200, await client.decideApproval(approvalId, { approved: input.approved, ...(typeof input.scope === "string" ? { scope: input.scope } : {}) }));
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.includes("/chat/sessions") && request.method === "POST" && url.pathname.endsWith("/chat/sessions")) {
        const profileId = decodeURIComponent(url.pathname.slice("/api/agent-profiles/".length).split("/")[0]);
        const input = await body(request);
        const { deployment, client } = await chatClientFor(profileId, String(input.connectionId ?? ""));
        const model = input.model !== undefined && input.model !== null ? String(input.model).trim() : undefined;
        if (model !== undefined && (!model || model.length > 128)) return send(response, 400, { error: "model must be a non-empty string" });
        const session = await client.createSession({
          ...(deployment.deploymentId ? { deploymentId: deployment.deploymentId } : {}),
          agentId: deployment.agentId,
          ...(model ? { model } : {}),
          ...(typeof input.title === "string" && input.title.trim() ? { title: input.title.trim() } : {}),
        });
        return send(response, 201, { session });
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.includes("/chat/sessions/") && request.method === "GET" && url.pathname.endsWith("/activity")) {
        const rest = url.pathname.slice("/api/agent-profiles/".length).split("/");
        const { client } = await chatClientFor(decodeURIComponent(rest[0]), url.searchParams.get("connectionId") ?? "");
        const events = await client.sessionActivity(decodeURIComponent(rest[3]), {
          ...(url.searchParams.get("after") ? { after: url.searchParams.get("after") } : {}),
          limit: Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200) || 200, 1), 500),
        });
        return send(response, 200, { events });
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.includes("/chat/sessions/") && request.method === "GET") {
        const rest = url.pathname.slice("/api/agent-profiles/".length).split("/");
        const { client } = await chatClientFor(decodeURIComponent(rest[0]), url.searchParams.get("connectionId") ?? "");
        const detail = await client.getSession(decodeURIComponent(rest[3]), {
          limit: Math.min(Math.max(Number(url.searchParams.get("limit") ?? 100) || 100, 1), 200),
          ...(url.searchParams.get("before") ? { before: Number(url.searchParams.get("before")) } : {}),
        });
        return send(response, 200, detail);
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.includes("/chat/sessions/") && request.method === "PATCH") {
        const rest = url.pathname.slice("/api/agent-profiles/".length).split("/");
        const input = await body(request);
        const { client } = await chatClientFor(decodeURIComponent(rest[0]), String(input.connectionId ?? ""));
        if (input.model !== undefined && input.model !== null && (typeof input.model !== "string" || !input.model.trim() || input.model.length > 128)) {
          return send(response, 400, { error: "model must be a non-empty string or null" });
        }
        const session = await client.patchSession(decodeURIComponent(rest[3]), {
          ...(input.model !== undefined ? { model: input.model === null ? null : String(input.model).trim() } : {}),
          ...(typeof input.title === "string" ? { title: input.title } : {}),
        });
        return send(response, 200, { session });
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.includes("/chat/sessions/") && request.method === "POST" && (url.pathname.endsWith("/messages") || url.pathname.endsWith("/cancel") || url.pathname.endsWith("/close"))) {
        const rest = url.pathname.slice("/api/agent-profiles/".length).split("/");
        const input = await body(request);
        const { client } = await chatClientFor(decodeURIComponent(rest[0]), String(input.connectionId ?? ""));
        const sessionId = decodeURIComponent(rest[3]);
        if (url.pathname.endsWith("/cancel")) return send(response, 200, await client.cancelSession(sessionId));
        if (url.pathname.endsWith("/close")) return send(response, 200, await client.closeSession(sessionId));
        const content = String(input.content ?? "");
        if (!content.trim()) return send(response, 400, { error: "content is required" });
        if (content.length > 32_000) return send(response, 400, { error: "content is too long" });
        const result = await client.sendSessionMessage(sessionId, {
          content: content.trim(),
          ...(typeof input.idempotencyKey === "string" && input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
        });
        return send(response, 202, result);
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.includes("/chat/sessions/") && request.method === "GET" && url.pathname.endsWith("/events/stream")) {
        const rest = url.pathname.slice("/api/agent-profiles/".length).split("/");
        const { connection } = await chatClientFor(decodeURIComponent(rest[0]), url.searchParams.get("connectionId") ?? "");
        const sessionId = decodeURIComponent(rest[3]);
        const upstream = new URL(`/v1/sessions/${encodeURIComponent(sessionId)}/events/stream`, connection.baseUrl);
        const lastEventId = request.headers["last-event-id"];
        let upstreamResponse;
        try {
          upstreamResponse = await fetch(upstream, {
            headers: {
              authorization: `Bearer ${connection.apiKey}`,
              accept: "text/event-stream",
              ...(lastEventId ? { "last-event-id": String(lastEventId) } : {}),
            },
            signal: AbortSignal.timeout(0),
          });
        } catch (error) {
          return send(response, 502, { error: `agent server events stream unavailable: ${error instanceof Error ? error.message : String(error)}` });
        }
        if (!upstreamResponse.ok || !upstreamResponse.body) {
          const text = await upstreamResponse.text().catch(() => "");
          return send(response, upstreamResponse.status || 502, { error: text.slice(0, 300) || "agent server events stream unavailable" });
        }
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        const reader = upstreamResponse.body.getReader();
        const onClose = () => { reader.cancel().catch(() => undefined); };
        request.on("close", onClose);
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            response.write(value);
          }
        } catch {
          // Client disconnected or upstream ended.
        } finally {
          request.off("close", onClose);
          response.end();
        }
        return;
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.endsWith("/run") && request.method === "POST") {
        if ([...runs.values()].some((run) => run.status === "running")) throw Object.assign(new Error("a run is already active"), { statusCode: 409 });
        const id = decodeURIComponent(url.pathname.slice("/api/agent-profiles/".length, -"/run".length));
        const input = await body(request);
        const store = await getStore();
        const artifacts = await getArtifactStore();
        const stored = await store.getAgentProfile(id);
        if (!stored) return send(response, 404, { error: "agent profile not found" });
        const suiteId = String(input.suiteId ?? stored.agent?.metadata?.evalSuite ?? "");
        if (!suiteId) return send(response, 400, { error: "profile has no eval suite; choose one first" });
        const suiteEntry = (await listSuitesFor(root)).find((suite) => suite.id === suiteId && suite.path);
        if (!suiteEntry) return send(response, 400, { error: `eval suite not found: ${suiteId}` });
        const suiteAbs = resolve(root, suiteEntry.path);
        if (!inside(join(root, "suites"), suiteAbs)) throw Object.assign(new Error("suite is outside the allowed directory"), { statusCode: 400 });
        const suiteData = parseData(await readFile(suiteAbs, "utf8"), extname(suiteAbs));
        const taskIds = Array.isArray(input.taskIds) ? input.taskIds.map(String) : [];
        const known = new Set((Array.isArray(suiteData.tasks) ? suiteData.tasks : []).map((task) => String(task.id)));
        for (const taskId of taskIds) {
          if (!known.has(taskId)) return send(response, 400, { error: `task not found in suite: ${taskId}` });
        }
        const connectionId = String(input.connectionId ?? "");
        if (!connectionId) return send(response, 400, { error: "connectionId is required" });
        let deployed;
        try {
          deployed = await core.deployStoredProfile(store, artifacts, id, {
            connectionId,
            credentials: input.credentials && typeof input.credentials === "object" ? input.credentials : {},
            connectionsPath: connectionsPath(root),
          });
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        const launched = await launchRunProcess({
          root,
          resultsDir,
          runs,
          suitePath: suiteAbs,
          connectionId: deployed.deployment.connectionId,
          agentId: deployed.deployment.agentId,
          trials: input.trials ?? 1,
          concurrency: input.concurrency ?? 4,
          tasks: taskIds,
          tags: Array.isArray(input.tags) ? input.tags : [],
          profileId: id,
        });
        return send(response, 202, { id: launched.id });
      }
      if (url.pathname.startsWith("/api/agent-profiles/") && url.pathname.endsWith("/deploy") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/agent-profiles/".length, -"/deploy".length));
        const input = await body(request);
        const store = await getStore();
        const artifacts = await getArtifactStore();
        const stored = await store.getAgentProfile(id);
        if (!stored) return send(response, 404, { error: "agent profile not found" });
        const connectionId = String(input.connectionId ?? "");
        const connection = await core.getConnection(connectionId, connectionsPath(root));
        if (!connection) return send(response, 404, { error: "connection not found" });
        for (const [jobId, job] of AGENT_PROFILE_DEPLOY_JOBS) {
          if (job.status !== "running") AGENT_PROFILE_DEPLOY_JOBS.delete(jobId);
        }
        const job = {
          id: randomUUID(),
          status: "running",
          phase: "Preflight",
          percent: 10,
          lines: [],
          error: null,
          preflight: null,
          deployment: null,
        };
        AGENT_PROFILE_DEPLOY_JOBS.set(job.id, job);
        const credentials = input.credentials && typeof input.credentials === "object" ? input.credentials : undefined;
        core.deployStoredProfile(store, artifacts, id, {
          connectionId,
          credentials,
          connectionsPath: connectionsPath(root),
          onProgress: (event) => {
            job.phase = event.phase;
            job.percent = event.percent;
            if (event.line) {
              job.lines.push(event.line);
              if (job.lines.length > 300) job.lines.splice(0, job.lines.length - 300);
            }
          },
        }).then((result) => {
          job.status = "ready";
          job.phase = "Ready";
          job.percent = 100;
          job.preflight = result.preflight;
          job.deployment = result.deployment;
        }).catch((error) => {
          job.status = "error";
          job.phase = "Failed";
          job.error = error instanceof Error ? error.message : String(error);
        });
        return send(response, 202, { jobId: job.id, status: job.status });
      }
      if (url.pathname.startsWith("/api/agent-profile-deployments/") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/agent-profile-deployments/".length));
        const job = AGENT_PROFILE_DEPLOY_JOBS.get(id);
        if (!job) return send(response, 404, { error: "agent profile deploy job not found" });
        return send(response, 200, {
          jobId: job.id,
          status: job.status,
          phase: job.phase,
          percent: job.percent,
          lines: job.lines,
          error: job.error,
          preflight: job.preflight,
          deployment: job.deployment,
        });
      }

      if (url.pathname === "/api/settings/providers" && request.method === "GET") {
        const store = await getStore();
        const providers = (await store.listProviderConfigs()).map((record) => core.publicProviderConfig(record));
        return send(response, 200, { secretsConfigured: core.secretsConfigured(), providers });
      }
      if (url.pathname === "/api/settings/providers" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const record = await core.createProviderConfig(store, {
            name: String(input.name ?? ""),
            preset: String(input.preset ?? ""),
            baseUrl: String(input.baseUrl ?? ""),
            model: String(input.model ?? ""),
            apiKey: input.apiKey ? String(input.apiKey) : undefined,
          });
          return send(response, 201, { provider: core.publicProviderConfig(record) });
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname === "/api/settings/providers/test" && request.method === "POST") {
        const input = await body(request);
        const core2 = await coreModule();
        try {
          const transport = await firstOnlineConnection(core2, connectionsPath(root));
          if (!transport) return send(response, 400, { error: "no online server connection — start/connect a server first to test through it" });
          const client = new core2.AgentServerClient({ baseUrl: transport.baseUrl, apiKey: transport.apiKey });
          const result = await client.testProvider({
            provider: String(input.preset ?? input.provider ?? ""),
            baseUrl: String(input.baseUrl ?? ""),
            apiKey: String(input.apiKey ?? ""),
          });
          return send(response, 200, result);
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/settings/providers/") && url.pathname.endsWith("/test") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/providers/".length, -"/test".length));
        const store = await getStore();
        try {
          const resolved = await core.resolveProviderCredentials(store, id);
          if (!resolved) return send(response, 404, { error: "provider config not found" });
          const transport = await firstOnlineConnection(core, connectionsPath(root));
          if (!transport) return send(response, 400, { error: "no online server connection — start/connect a server first to test through it" });
          const client = new core.AgentServerClient({ baseUrl: transport.baseUrl, apiKey: transport.apiKey });
          const result = await client.testProvider({ provider: resolved.preset, baseUrl: resolved.baseUrl, apiKey: resolved.apiKey });
          return send(response, 200, result);
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/settings/providers/") && url.pathname.endsWith("/models") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/providers/".length, -"/models".length));
        const store = await getStore();
        try {
          const result = await core.fetchVaultProviderModels(store, id);
          return send(response, 200, result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return send(response, /not found/.test(message) ? 404 : 502, { error: message });
        }
      }
      if (url.pathname.startsWith("/api/settings/providers/") && request.method === "PUT") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/providers/".length));
        const input = await body(request);
        const store = await getStore();
        try {
          const record = await core.updateProviderConfig(store, id, {
            name: input.name !== undefined ? String(input.name) : undefined,
            preset: input.preset !== undefined ? String(input.preset) : undefined,
            baseUrl: input.baseUrl !== undefined ? String(input.baseUrl) : undefined,
            model: input.model !== undefined ? String(input.model) : undefined,
            apiKey: input.apiKey ? String(input.apiKey) : undefined,
          });
          return send(response, 200, { provider: core.publicProviderConfig(record) });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return send(response, /not found/.test(message) ? 404 : 400, { error: message });
        }
      }
      if (url.pathname.startsWith("/api/settings/providers/") && request.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/providers/".length));
        const store = await getStore();
        const deleted = await store.deleteProviderConfig(id);
        if (!deleted) return send(response, 404, { error: "provider config not found" });
        return send(response, 200, { deleted: true });
      }

      if (url.pathname === "/api/settings/tools" && request.method === "GET") {
        const store = await getStore();
        const tools = (await store.listToolConfigs()).map((record) => core.publicToolConfig(record));
        return send(response, 200, { secretsConfigured: core.secretsConfigured(), tools });
      }
      if (url.pathname === "/api/settings/tools" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const record = await core.createToolConfig(store, {
            name: String(input.name ?? ""),
            kind: input.kind !== undefined ? String(input.kind) : undefined,
            description: input.description !== undefined ? String(input.description) : undefined,
            url: input.url !== undefined ? String(input.url) : undefined,
            inputSchema: input.inputSchema,
            config: input.config,
            requiredGrants: Array.isArray(input.requiredGrants) ? input.requiredGrants.map(String) : [],
            requiresApproval: input.requiresApproval === true,
            timeoutMs: input.timeoutMs !== undefined ? Number(input.timeoutMs) : undefined,
            credentials: input.credentials && typeof input.credentials === "object" && !Array.isArray(input.credentials)
              ? Object.fromEntries(Object.entries(input.credentials).map(([key, value]) => [key, String(value ?? "")]))
              : undefined,
          });
          return send(response, 201, { tool: core.publicToolConfig(record) });
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/settings/tools/") && request.method === "PUT") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/tools/".length));
        const input = await body(request);
        const store = await getStore();
        try {
          const record = await core.updateToolConfig(store, id, {
            name: input.name !== undefined ? String(input.name) : undefined,
            kind: input.kind !== undefined ? String(input.kind) : undefined,
            description: input.description !== undefined ? String(input.description) : undefined,
            url: input.url !== undefined ? String(input.url) : undefined,
            inputSchema: input.inputSchema,
            config: input.config,
            requiredGrants: Array.isArray(input.requiredGrants) ? input.requiredGrants.map(String) : undefined,
            requiresApproval: input.requiresApproval !== undefined ? input.requiresApproval === true : undefined,
            timeoutMs: input.timeoutMs !== undefined && input.timeoutMs !== null && input.timeoutMs !== "" ? Number(input.timeoutMs) : undefined,
            credentials: input.credentials && typeof input.credentials === "object" && !Array.isArray(input.credentials)
              ? Object.fromEntries(Object.entries(input.credentials).map(([key, value]) => [key, String(value ?? "")]))
              : undefined,
            removedCredentials: Array.isArray(input.removedCredentials) ? input.removedCredentials.map(String) : undefined,
          });
          return send(response, 200, { tool: core.publicToolConfig(record) });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return send(response, /not found/.test(message) ? 404 : 400, { error: message });
        }
      }
      if (url.pathname.startsWith("/api/settings/tools/") && request.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/tools/".length));
        const store = await getStore();
        const deleted = await store.deleteToolConfig(id);
        if (!deleted) return send(response, 404, { error: "tool config not found" });
        return send(response, 200, { deleted: true });
      }

      if (url.pathname === "/api/settings/web-search" && request.method === "GET") {
        const store = await getStore();
        const records = await store.listWebSearchCredentials();
        const providers = core.WEB_SEARCH_PROVIDER_PRESETS.map((preset) => ({
          ...preset,
          ...core.publicWebSearchCredential(records.find((record) => record.provider === preset.id), preset.id),
        }));
        return send(response, 200, { secretsConfigured: core.secretsConfigured(), providers });
      }
      if (url.pathname.startsWith("/api/settings/web-search/") && url.pathname.endsWith("/test") && request.method === "POST") {
        const provider = decodeURIComponent(url.pathname.slice("/api/settings/web-search/".length, -"/test".length));
        const input = await body(request);
        const store = await getStore();
        try {
          const saved = await core.resolveWebSearchCredential(store, provider);
          const result = await core.testWebSearchProvider(
            provider,
            String(input.apiKey || saved?.apiKey || ""),
            String(input.baseUrl ?? saved?.baseUrl ?? ""),
          );
          return send(response, 200, result);
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/settings/web-search/") && request.method === "PUT") {
        const provider = decodeURIComponent(url.pathname.slice("/api/settings/web-search/".length));
        const input = await body(request);
        const store = await getStore();
        try {
          const record = await core.saveWebSearchCredential(store, provider, {
            apiKey: input.apiKey ? String(input.apiKey) : undefined,
            baseUrl: input.baseUrl !== undefined ? String(input.baseUrl) : undefined,
          });
          return send(response, 200, { credential: core.publicWebSearchCredential(record, record.provider) });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return send(response, /unsupported/.test(message) ? 400 : 400, { error: message });
        }
      }
      if (url.pathname.startsWith("/api/settings/web-search/") && request.method === "DELETE") {
        const provider = decodeURIComponent(url.pathname.slice("/api/settings/web-search/".length));
        const store = await getStore();
        const deleted = await store.deleteWebSearchCredential(provider);
        if (!deleted) return send(response, 404, { error: "web search credential not found" });
        return send(response, 200, { deleted: true });
      }

      if (url.pathname === "/api/settings/mcp-connections" && request.method === "GET") {
        const store = await getStore();
        const connections = (await store.listMcpConnectionConfigs()).map((record) => core.publicMcpConnectionConfig(record));
        return send(response, 200, { secretsConfigured: core.secretsConfigured(), connections });
      }
      if (url.pathname === "/api/settings/mcp-connections/oauth/start" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const serverUrl = String(input.serverUrl ?? "");
          const name = String(input.name ?? "").trim();
          if (!name) throw new Error("name is required");
          const discovery = await core.discoverMcpOAuth(serverUrl);
          const redirectUri = `http://${request.headers.host}/api/settings/mcp-connections/oauth/callback`;
          const clientId = await core.registerMcpOAuthClient(discovery, redirectUri, name);
          let record;
          if (input.configId) {
            const existing = await store.getMcpConnectionConfig(String(input.configId));
            if (!existing) return send(response, 404, { error: "MCP connection config not found" });
            record = await core.updateMcpConnectionConfig(store, existing.id, { name, serverUrl, authType: "oauth" });
          } else {
            const existingByName = (await store.listMcpConnectionConfigs()).find((item) => item.name.toLowerCase() === name.toLowerCase());
            record = existingByName && existingByName.serverUrl === serverUrl
              ? (existingByName.authType === "oauth" ? existingByName : await core.updateMcpConnectionConfig(store, existingByName.id, { authType: "oauth" }))
              : await core.createMcpConnectionConfig(store, { name, serverUrl, authType: "oauth" });
          }
          const verifier = randomBytes(48).toString("base64url");
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          const state = randomBytes(24).toString("hex");
          MCP_OAUTH_PENDING.set(state, {
            configId: record.id,
            name: record.name,
            codeVerifier: verifier,
            clientId,
            redirectUri,
            tokenEndpoint: discovery.tokenEndpoint,
            resource: discovery.resource,
            issuer: discovery.issuer,
            expiresAt: Date.now() + 10 * 60_000,
          });
          const authorizationUrl = core.buildMcpAuthorizationUrl(discovery, { clientId, redirectUri, state, codeChallenge: challenge });
          return send(response, 200, { authorizationUrl, configId: record.id, name: record.name });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return send(response, /already exists/.test(message) ? 409 : 400, { error: message });
        }
      }
      if (url.pathname === "/api/settings/mcp-connections/oauth/callback" && request.method === "GET") {
        const page = (status, message) => {
          response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
          response.end(`<!doctype html><title>Spectra</title><body style="font-family:system-ui;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0"><p>${message}</p><script>setTimeout(() => window.close(), 800)</script></body>`);
        };
        const state = url.searchParams.get("state") ?? "";
        const pending = MCP_OAUTH_PENDING.get(state);
        MCP_OAUTH_PENDING.delete(state);
        if (url.searchParams.get("error")) return page(400, `Sign-in failed: ${url.searchParams.get("error_description") ?? url.searchParams.get("error")}`);
        if (!pending || pending.expiresAt < Date.now()) return page(400, "Sign-in expired — start again from Spectra Settings.");
        const iss = url.searchParams.get("iss");
        if (iss && iss !== pending.issuer) return page(400, "Sign-in failed: issuer mismatch.");
        const code = url.searchParams.get("code");
        if (!code) return page(400, "Sign-in failed: no code returned.");
        try {
          const store = await getStore();
          const tokens = await core.exchangeMcpOAuthCode({
            tokenEndpoint: pending.tokenEndpoint,
            code,
            codeVerifier: pending.codeVerifier,
            clientId: pending.clientId,
            redirectUri: pending.redirectUri,
            resource: pending.resource,
          });
          await core.saveMcpOAuthTokens(store, pending.configId, tokens);
          return page(200, `Connected ${pending.name} — you can close this tab.`);
        } catch (error) {
          return page(400, `Sign-in failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (url.pathname === "/api/settings/mcp-connections" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const record = await core.createMcpConnectionConfig(store, {
            name: String(input.name ?? ""),
            serverUrl: String(input.serverUrl ?? ""),
            transport: input.transport !== undefined ? String(input.transport) : undefined,
            authType: input.authType !== undefined ? String(input.authType) : undefined,
            catalogueId: input.catalogueId !== undefined ? String(input.catalogueId) : undefined,
            includeTools: Array.isArray(input.includeTools) ? input.includeTools.map(String) : undefined,
            risk: input.risk !== undefined ? String(input.risk) : undefined,
            token: input.token ? String(input.token) : undefined,
          });
          return send(response, 201, { connection: core.publicMcpConnectionConfig(record) });
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/settings/mcp-connections/") && url.pathname.endsWith("/test") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/mcp-connections/".length, -"/test".length));
        const store = await getStore();
        try {
          const resolved = await core.resolveMcpConnectionCredentials(store, id);
          if (!resolved) return send(response, 404, { error: "MCP connection config not found" });
          const result = await core.probeMcpConnection(resolved);
          return send(response, 200, { ok: true, name: resolved.name, toolCount: result.toolCount, tools: result.tools });
        } catch (error) {
          return send(response, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (url.pathname.startsWith("/api/settings/mcp-connections/") && request.method === "PUT") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/mcp-connections/".length));
        const input = await body(request);
        const store = await getStore();
        try {
          const record = await core.updateMcpConnectionConfig(store, id, {
            name: input.name !== undefined ? String(input.name) : undefined,
            serverUrl: input.serverUrl !== undefined ? String(input.serverUrl) : undefined,
            transport: input.transport !== undefined ? String(input.transport) : undefined,
            authType: input.authType !== undefined ? String(input.authType) : undefined,
            catalogueId: input.catalogueId !== undefined ? String(input.catalogueId) : undefined,
            includeTools: Array.isArray(input.includeTools) ? input.includeTools.map(String) : undefined,
            risk: input.risk !== undefined ? String(input.risk) : undefined,
            token: input.token ? String(input.token) : undefined,
            clearToken: input.clearToken === true,
          });
          return send(response, 200, { connection: core.publicMcpConnectionConfig(record) });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return send(response, /not found/.test(message) ? 404 : 400, { error: message });
        }
      }
      if (url.pathname.startsWith("/api/settings/mcp-connections/") && request.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.slice("/api/settings/mcp-connections/".length));
        const store = await getStore();
        const deleted = await store.deleteMcpConnectionConfig(id);
        if (!deleted) return send(response, 404, { error: "MCP connection config not found" });
        return send(response, 200, { deleted: true });
      }

      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/mcp") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/mcp".length));
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        const client = new core.AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
        try {
          const [connections, catalogue] = await Promise.all([client.mcpConnections(), client.mcpCatalogue()]);
          return send(response, 200, { connections, catalogue });
        } catch (error) {
          return send(response, 502, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (url.pathname.startsWith("/api/connections/") && url.pathname.includes("/mcp/catalogue/") && url.pathname.endsWith("/connect") && request.method === "POST") {
        const rest = url.pathname.slice("/api/connections/".length);
        const [connectionId, , , catalogueId] = rest.split("/").map(decodeURIComponent);
        const connection = await core.getConnection(connectionId, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        const input = await body(request);
        const client = new core.AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
        try {
          const catalogue = await client.mcpCatalogue();
          const entry = catalogue.find((row) => String(row.id ?? "") === catalogueId);
          if (!entry) return send(response, 404, { error: `catalogue entry not found: ${catalogueId}` });
          const connections = await client.mcpConnections();
          let existing = connections.find((row) => String(row.catalogue_id ?? row.catalogueId ?? "") === catalogueId);
          if (!existing) {
            existing = await client.createMcpConnection({
              name: String(entry.name ?? catalogueId),
              ...(entry.description ? { description: String(entry.description) } : {}),
              serverUrl: String(entry.serverUrl ?? ""),
              transport: "streamable_http",
              authType: String(entry.auth ?? "oauth"),
              catalogueId,
              ...(input.clientId ? { clientId: String(input.clientId) } : {}),
              ...(input.clientSecret ? { clientSecret: String(input.clientSecret) } : {}),
              ...(input.scope ? { scope: String(input.scope) } : {}),
            });
          }
          const existingId = String(existing.id ?? "");
          if (!existingId) return send(response, 502, { error: "agent server did not return an MCP connection id" });
          if (String(existing.status ?? "") === "connected") {
            return send(response, 200, { authorizationUrl: null, connection: existing, status: "connected" });
          }
          const started = await client.startMcpOAuth(existingId);
          return send(response, 200, {
            authorizationUrl: typeof started.authorizationUrl === "string" ? started.authorizationUrl : null,
            connection: started.connection && typeof started.connection === "object" ? started.connection : existing,
            status: String(started.status ?? existing.status ?? ""),
          });
        } catch (error) {
          return send(response, 502, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (url.pathname === "/api/captures/decisions" && request.method === "GET") {
        const file = join(root, ".runtime", "capture-decisions.json");
        const data = await readOptionalJson(file, { decisions: {} });
        const decisions = data && typeof data.decisions === "object" && !Array.isArray(data.decisions) ? data.decisions : {};
        return send(response, 200, { decisions });
      }
      if (url.pathname === "/api/captures/decisions" && request.method === "POST") {
        const input = await body(request);
        const id = String(input.id ?? "");
        const decision = String(input.decision ?? "");
        if (!id || !["pending", "accepted", "rejected"].includes(decision)) {
          return send(response, 400, { error: "id and decision (pending, accepted, or rejected) are required" });
        }
        const file = join(root, ".runtime", "capture-decisions.json");
        const data = await readOptionalJson(file, { decisions: {} });
        const decisions = data && typeof data.decisions === "object" && !Array.isArray(data.decisions) ? data.decisions : {};
        const record = {
          id,
          decision,
          ...(input.runId ? { runId: String(input.runId) } : {}),
          ...(input.taskId ? { taskId: String(input.taskId) } : {}),
          ...(input.trial !== undefined ? { trial: Number(input.trial) } : {}),
          ...(input.note ? { note: String(input.note) } : {}),
          updatedAt: new Date().toISOString(),
        };
        decisions[id] = record;
        await writeJsonFile(file, { version: 1, decisions });
        return send(response, 201, { decision: record });
      }
      if (url.pathname === "/api/captures/review" && request.method === "GET") {
        const runId = url.searchParams.get("runId") ?? "";
        const taskId = url.searchParams.get("taskId") ?? "";
        const trialNumber = Number(url.searchParams.get("trial") ?? 1);
        if (!runId || !taskId) return send(response, 400, { error: "runId and taskId are required" });
        const store = await getStore();
        const trials = await store.listTrials(runId);
        const trial = trials.find((item) => item.taskId === taskId && item.trial === trialNumber);
        if (!trial) return send(response, 404, { error: "trial not found" });
        const sanitized = core.sanitizeCaptureValueWithReport(trial.execution);
        return send(response, 200, {
          trialId: trial.trialId,
          execution: sanitized.value,
          redactions: sanitized.redactions,
          report: sanitized.report,
        });
      }

      if (url.pathname === "/api/captures/session" && request.method === "POST") {
        const input = await body(request);
        const connectionId = String(input.connectionId ?? "");
        const sessionId = String(input.sessionId ?? "");
        const suitePath = String(input.suitePath ?? "");
        const taskId = String(input.taskId ?? input.id ?? "");
        if (!connectionId || !sessionId || !suitePath || !taskId) {
          return send(response, 400, { error: "connectionId, sessionId, suitePath, and taskId are required" });
        }
        const suiteAbs = resolve(root, suitePath);
        if (!inside(join(root, "suites"), suiteAbs)) {
          return send(response, 400, { error: "suite is outside the allowed directory" });
        }
        const connections = await core.loadConnections(connectionsPath(root));
        const connection = connections.find((item) => item.id === connectionId || item.label === connectionId);
        if (!connection) return send(response, 404, { error: "connection not found" });
        try {
          const capture = await core.captureFromSession({
            baseUrl: connection.baseUrl,
            apiKey: connection.apiKey,
            sessionId,
            suitePath: suiteAbs,
            taskId,
            ...(input.title ? { title: String(input.title) } : {}),
            ...(input.expected ? { expected: String(input.expected) } : {}),
            ...(input.runId ? { runId: String(input.runId) } : {}),
            ...(input.incidentRef ? { incidentRef: String(input.incidentRef) } : {}),
          });
          return send(response, 201, { capture });
        } catch (error) {
          if (error?.code === "CAPTURE_BLOCKED") {
            return send(response, 400, { error: error.message, code: error.code, paths: error.paths ?? [] });
          }
          throw error;
        }
      }

      if (url.pathname === "/api/captures/trial" && request.method === "POST") {
        const input = await body(request);
        const runId = String(input.runId ?? "");
        const taskId = String(input.taskId ?? "");
        const newTaskId = String(input.newTaskId ?? input.id ?? "");
        const suitePath = String(input.suitePath ?? "");
        if (!runId || !taskId || !newTaskId || !suitePath) {
          return send(response, 400, { error: "runId, taskId, newTaskId, and suitePath are required" });
        }
        const suiteAbs = resolve(root, suitePath);
        if (!inside(join(root, "suites"), suiteAbs)) {
          return send(response, 400, { error: "suite is outside the allowed directory" });
        }
        const store = await getStore();
        const trials = await store.listTrials(runId);
        const trial = trials.find((item) => item.taskId === taskId && item.trial === Number(input.trial ?? 1));
        if (!trial) return send(response, 404, { error: "trial not found" });
        try {
          const capture = await core.captureFromTrial({
            trial,
            suitePath: suiteAbs,
            taskId: newTaskId,
            ...(input.title ? { title: String(input.title) } : {}),
            ...(input.expected ? { expected: String(input.expected) } : {}),
            ...(input.incidentRef ? { incidentRef: String(input.incidentRef) } : {}),
          });
          return send(response, 201, { capture });
        } catch (error) {
          if (error?.code === "CAPTURE_BLOCKED") {
            return send(response, 400, { error: error.message, code: error.code, paths: error.paths ?? [] });
          }
          throw error;
        }
      }

      if (url.pathname === "/api/results" && request.method === "GET") return send(response, 200, { results: await listResultsFor(root, url.searchParams.get("enriched") === "1") });
      if (url.pathname.startsWith("/api/results/") && url.pathname.endsWith("/file") && request.method === "GET") {
        const bundle = decodeURIComponent(url.pathname.slice("/api/results/".length, -"/file".length));
        const file = url.searchParams.get("path") ?? "";
        if (basename(bundle) !== bundle || bundle.includes("..")) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
        const bundleDir = join(resultsDir, bundle);
        const filePath = join(bundleDir, file);
        if (!inside(bundleDir, filePath) || file.includes("..")) throw Object.assign(new Error("invalid file"), { statusCode: 400 });
        const content = await readFile(filePath);
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${basename(file)}"`,
        });
        response.end(content);
        return;
      }
      if (url.pathname.startsWith("/api/results/") && request.method === "GET") {
        const bundle = decodeURIComponent(url.pathname.slice("/api/results/".length));
        return send(response, 200, await resultDetailFor(root, bundle));
      }
      if (url.pathname.startsWith("/api/results/") && request.method === "DELETE") {
        const bundle = decodeURIComponent(url.pathname.slice("/api/results/".length));
        if (basename(bundle) !== bundle || bundle.includes("..")) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
        const dir = join(resultsDir, bundle);
        if (!inside(resultsDir, dir)) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
        await rm(dir, { recursive: true, force: true });
        return send(response, 200, { deleted: bundle });
      }
      if (url.pathname === "/api/tasks" && request.method === "POST") {
        const input = await body(request);
        const rawTask = input.task && typeof input.task === "object" ? input.task : {
          id: input.id,
          title: input.title,
          turns: [{ content: input.prompt }],
          graders: [{ type: "text", op: "contains", value: input.expectedContains }],
          ...(input.expectedContains ? { referenceSolution: { finalOutput: input.expectedContains } } : {}),
        };
        const slug = String(rawTask.id ?? input.id ?? "").trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9._-]{0,80}$/.test(slug)) throw Object.assign(new Error("task id must use letters, digits, dots, dashes or underscores"), { statusCode: 400 });
        if (!rawTask.title || !Array.isArray(rawTask.turns) || rawTask.turns.length === 0) {
          throw Object.assign(new Error("task title and at least one turn are required"), { statusCode: 400 });
        }
        const suite = {
          schemaVersion: "1.0",
          id: `task-${slug}`,
          title: String(rawTask.title),
          description: String(input.description ?? rawTask.description ?? "Task created from the Spectra UI"),
          suiteKind: "capability",
          tags: Array.isArray(input.tags) ? input.tags.map(String) : (Array.isArray(rawTask.tags) ? rawTask.tags : ["single-task"]),
          tasks: [{ ...rawTask, id: slug }],
        };
        await validateSuiteForUi(suite);
        const tasksDir = join(root, "suites", "tasks");
        await mkdir(tasksDir, { recursive: true });
        const path = join(tasksDir, `${slug}.yaml`);
        if (!inside(join(root, "suites"), path)) throw Object.assign(new Error("invalid task path"), { statusCode: 400 });
        try {
          await stat(path);
          throw Object.assign(new Error("a task with that id already exists"), { statusCode: 409 });
        } catch (error) {
          if (error.statusCode) throw error;
        }
        await writeFile(path, stringifyYaml(suite), "utf8");
        return send(response, 201, { path: relative(root, path), suite });
      }
      if (url.pathname === "/api/tasks/import" && request.method === "POST") {
        const input = await body(request);
        const files = Array.isArray(input.files) ? input.files : [];
        if (files.length === 0) throw Object.assign(new Error("choose at least one task file"), { statusCode: 400 });
        if (files.length > 20) throw Object.assign(new Error("import at most 20 files at a time"), { statusCode: 400 });
        const prepared = [];
        for (const file of files) {
          const name = String(file?.name ?? "");
          const extension = extname(name).toLowerCase();
          if (![".yaml", ".yml", ".json"].includes(extension)) {
            throw Object.assign(new Error(`${name || "file"} must be .yaml, .yml, or .json`), { statusCode: 400 });
          }
          const content = String(file?.content ?? "");
          if (!content.trim()) throw Object.assign(new Error(`${name} is empty`), { statusCode: 400 });
          let data;
          try {
            data = parseData(content, extension);
          } catch (error) {
            throw Object.assign(new Error(`could not parse ${name}: ${error instanceof Error ? error.message : String(error)}`), { statusCode: 400 });
          }
          if (!data || typeof data !== "object" || Array.isArray(data)) {
            throw Object.assign(new Error(`${name} must contain a task or suite object`), { statusCode: 400 });
          }
          const slug = importSlug(name);
          let suite;
          if (Array.isArray(data.tasks)) {
            suite = data;
          } else if (data.id && data.title && Array.isArray(data.turns) && Array.isArray(data.graders)) {
            suite = {
              schemaVersion: "1.0",
              id: `import-${slug}`,
              title: String(data.title),
              description: String(data.description ?? `Imported from ${name}`),
              suiteKind: "capability",
              tags: [...new Set(["imported", ...(Array.isArray(data.tags) ? data.tags : [])])],
              tasks: [data],
            };
          } else {
            throw Object.assign(new Error(`${name} is not a task or suite definition`), { statusCode: 400 });
          }
          await validateSuiteForUi(suite);
          prepared.push({ name, suite });
        }
        const importedDir = join(root, "suites", "imported");
        await mkdir(importedDir, { recursive: true });
        const imported = [];
        for (const item of prepared) {
          const base = importSlug(item.name);
          let path = join(importedDir, `${base}.yaml`);
          let index = 2;
          while (true) {
            try {
              await stat(path);
              path = join(importedDir, `${base}-${index}.yaml`);
              index += 1;
            } catch {
              break;
            }
          }
          if (!inside(join(root, "suites"), path)) throw Object.assign(new Error("invalid task path"), { statusCode: 400 });
          await writeFile(path, stringifyYaml(item.suite), "utf8");
          imported.push({
            path: relative(root, path),
            suiteId: item.suite.id,
            taskIds: item.suite.tasks.map((task) => task.id),
          });
        }
        return send(response, 201, { imported });
      }
      if (url.pathname === "/api/compare" && request.method === "POST") {
        const input = await body(request);
        if (!Array.isArray(input.bundles) || input.bundles.length < 2) throw Object.assign(new Error("bundles must contain at least two ids"), { statusCode: 400 });
        const bundles = input.bundles.map((id) => {
          if (typeof id !== "string" || basename(id) !== id || id.includes("..")) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
          return join(resultsDir, id);
        });
        const result = await runCliJson(root, ["compare", ...bundles, "--format", "json"]);
        // `compare --format json` exits 1 when candidate runs regress even though
        // the JSON report is complete and valid; accept that report as a 200.
        if (result.code !== 0 && result.code !== 1) {
          throw Object.assign(new Error(result.stderr || "compare failed"), { statusCode: 500 });
        }
        let payload;
        try {
          payload = JSON.parse(result.stdout);
        } catch {
          throw Object.assign(new Error(result.stderr || "compare failed"), { statusCode: 500 });
        }
        if (result.code === 1 && (!payload || typeof payload !== "object" || typeof payload.ok !== "boolean")) {
          throw Object.assign(new Error(result.stderr || "compare failed"), { statusCode: 500 });
        }
        return send(response, 200, payload);
      }
      if (url.pathname === "/api/validate" && request.method === "POST") {
        const input = await body(request);
        const suitePath = String(input.suite ?? "");
        const suiteAbs = resolve(root, suitePath);
        if (!inside(join(root, "suites"), suiteAbs)) throw Object.assign(new Error("suite is outside the allowed directory"), { statusCode: 400 });
        const result = await runCliJson(root, ["validate", suiteAbs, "--json"]);
        return send(response, 200, { code: result.code, output: result.stdout || result.stderr });
      }
      if (url.pathname === "/api/runs" && request.method === "POST") {
        if ([...runs.values()].some((run) => run.status === "running")) throw Object.assign(new Error("a run is already active"), { statusCode: 409 });
        const input = await body(request);
        let suitePath = String(input.suite ?? "");
        const targetPath = String(input.target ?? "");
        const connectionId = String(input.connectionId ?? "");
        const agentId = String(input.agentId ?? "");
        const selections = Array.isArray(input.taskSelections) ? input.taskSelections : [];
        if (selections.length > 0) {
          const selected = [];
          const ids = new Set();
          const combinedRequirements = [];
          const requirementIds = new Set();
          const requirementSignatureById = new Map();
          for (const selection of selections) {
            const sourcePath = resolve(root, String(selection.suitePath ?? ""));
            if (!inside(join(root, "suites"), sourcePath)) {
              throw Object.assign(new Error("task source is outside the allowed directory"), { statusCode: 400 });
            }
            const data = parseData(await readFile(sourcePath, "utf8"), extname(sourcePath));
            const task = Array.isArray(data.tasks) ? data.tasks.find((candidate) => candidate.id === selection.taskId) : undefined;
            if (!task) throw Object.assign(new Error(`task not found: ${selection.taskId}`), { statusCode: 400 });
            const requirementRemap = new Map();
            for (const requirement of Array.isArray(data.requirements) ? data.requirements : []) {
              if (!requirement || typeof requirement !== "object" || Array.isArray(requirement) || typeof requirement.id !== "string") continue;
              const signature = JSON.stringify({
                kind: requirement.kind,
                label: requirement.label,
                criteria: requirement.criteria,
              });
              let requirementId = requirement.id;
              if (requirementIds.has(requirementId) && requirementSignatureById.get(requirementId) !== signature) {
                let suffix = 2;
                while (requirementIds.has(`${requirement.id}-${suffix}`)) suffix += 1;
                requirementId = `${requirement.id}-${suffix}`;
              }
              if (!requirementIds.has(requirementId)) {
                requirementIds.add(requirementId);
                requirementSignatureById.set(requirementId, signature);
                combinedRequirements.push({ ...requirement, id: requirementId });
              }
              if (requirementId !== requirement.id) requirementRemap.set(requirement.id, requirementId);
            }
            let id = String(task.id);
            let suffix = 2;
            while (ids.has(id)) id = `${task.id}-${suffix++}`;
            ids.add(id);
            const selectedTask = { ...task, id };
            if (requirementRemap.size > 0) {
              for (const field of ["requirementRefs", "requirementIds"]) {
                if (Array.isArray(selectedTask[field])) {
                  selectedTask[field] = selectedTask[field].map((ref) => requirementRemap.get(String(ref)) ?? ref);
                }
              }
            }
            selected.push(selectedTask);
          }
          if (selected.length === 0) throw Object.assign(new Error("no tasks selected"), { statusCode: 400 });
          const runtimeDir = join(root, ".runtime", "suites");
          await mkdir(runtimeDir, { recursive: true });
          const combinedPath = join(runtimeDir, `${randomUUID()}.json`);
          await writeFile(combinedPath, JSON.stringify({
            schemaVersion: "1.0",
            id: "selected-tasks",
            title: selected.length === 1 ? String(selected[0].title ?? selected[0].id) : `Selected tasks (${selected.length})`,
            description: "Tasks selected in the Spectra UI",
            suiteKind: "capability",
            tags: ["selected"],
            ...(combinedRequirements.length > 0 ? { requirements: combinedRequirements } : {}),
            tasks: selected,
          }, null, 2), "utf8");
          suitePath = relative(root, combinedPath);
        }
        if (!suitePath) throw Object.assign(new Error("suite or task selection is required"), { statusCode: 400 });
        if (!connectionId && !targetPath) throw Object.assign(new Error("agent connection or target is required"), { statusCode: 400 });
        const suiteAbs = resolve(root, suitePath);
        if (!(inside(join(root, "suites"), suiteAbs) || inside(join(root, ".runtime", "suites"), suiteAbs))) {
          throw Object.assign(new Error("suite is outside the allowed directory"), { statusCode: 400 });
        }
        const usingConnection = Boolean(connectionId && agentId);
        let resolvedConnectionTarget = null;
        if (usingConnection) {
          const coreLib = await coreModule();
          resolvedConnectionTarget = await coreLib.resolveAgentTarget(connectionId, agentId, connectionsPath(root));
        }
        let targetAbs;
        let targetConfig;
        if (targetPath) {
          targetAbs = resolve(root, targetPath);
          if (!inside(join(root, "targets"), targetAbs)) throw Object.assign(new Error("target is outside the allowed directory"), { statusCode: 400 });
          if (!usingConnection || !targetAbs) {
            try {
              targetConfig = parseData(await readFile(targetAbs, "utf8"), extname(targetAbs));
            } catch (error) {
              throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { statusCode: 400 });
            }
          }
        }
        let suiteSpec;
        try {
          suiteSpec = await core.loadSuite(suiteAbs);
        } catch (error) {
          const statusCode = 400;
          throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), {
            statusCode,
            ...(Array.isArray(error?.issues) ? { issues: error.issues } : {}),
          });
        }
        const effectiveAdapter = usingConnection
          ? "agent-server"
          : String(targetConfig?.adapter ?? "");
        const admissionTargetId = usingConnection
          ? String(resolvedConnectionTarget?.target?.id ?? `agent-${agentId}`)
          : String(targetConfig?.id ?? basename(targetAbs ?? "").replace(/\.[^.]+$/, ""));
        const inspectForAdmission = async (observedAt) => {
          if (usingConnection) {
            try {
              const resolved = await core.resolveAgentTarget(connectionId, agentId, connectionsPath(root));
              return await inspectDirectConnectionTarget(core, resolved, observedAt);
            } catch (error) {
              return directUnresolvedInspection({
                connectionId,
                agentId,
                code: "CONNECTION_UNAVAILABLE",
                reason: error instanceof Error ? error.message : String(error),
                observedAt,
              });
            }
          }
          if (targetAbs) {
            try {
              const config = parseData(await readFile(targetAbs, "utf8"), extname(targetAbs));
              return await inspectDirectTargetConfig(root, {
                config,
                targetId: String(config.id ?? admissionTargetId),
                observedAt,
              });
            } catch (error) {
              return directUnresolvedInspection({
                agentId: String(targetConfig?.agentId ?? ""),
                code: "TARGET_CONFIG_INVALID",
                reason: error instanceof Error ? error.message : String(error),
                observedAt,
              });
            }
          }
          return directUnresolvedInspection({
            code: "TARGET_NOT_NATIVE",
            reason: "No target configured for native readiness inspection.",
            observedAt,
          });
        };
        let launchTasks = Array.isArray(input.tasks)
          ? input.tasks
          : Array.isArray(input.taskIds)
            ? input.taskIds.map(String)
            : [];
        let launchMetadata = {};
        if (directSuiteRequiresAdmission(suiteSpec, effectiveAdapter)) {
          const selection = directSelectionFromRunInput(input);
          const observedAt = new Date().toISOString();
          const inspection = await inspectForAdmission(observedAt);
          const readiness = core.evaluateSuiteReadiness({
            suite: suiteSpec,
            targetId: admissionTargetId,
            inspection,
            ...(selection ? { selection } : {}),
            capabilities: { ...core.NATIVE_AGENT_SERVER_CAPABILITIES },
            observedAt,
          });
          const allowPartial = input.allowPartial === true;
          const admission = core.admitSuiteSelection({
            suite: suiteSpec,
            readiness,
            ...(selection ? { selection } : {}),
            allowPartial,
          });
          if (!admission.admitted) {
            const code = admission.errorCode ?? "READINESS_BLOCKED";
            const message =
              code === "NO_ELIGIBLE_TASKS"
                ? "No eligible tasks are ready for this target"
                : code === "EMPTY_SELECTION"
                  ? "Suite has no tasks to run"
                  : code === "INVALID_SELECTION"
                    ? "Task selection is invalid"
                    : "Suite is not ready for this target";
            return sendDirectReadinessConflict(response, code, message, readiness, admission.blockers);
          }
          const pinnedResources = pinnedResourcesForInspection(inspection);
          // The direct executor spawns the CLI immediately and has no queue.
          // This second inspection is an immediate pre-launch recheck, not an
          // execution-start check inside the CLI; a change after this check and
          // before the spawned CLI/adapter request is a remaining TOCTOU window.
          const recheckAt = new Date().toISOString();
          const recheckInspection = await inspectForAdmission(recheckAt);
          const recheckReadiness = core.evaluateSuiteReadiness({
            suite: suiteSpec,
            targetId: admissionTargetId,
            inspection: recheckInspection,
            selection: { taskIds: admission.executedTaskIds },
            capabilities: { ...core.NATIVE_AGENT_SERVER_CAPABILITIES },
            observedAt: recheckAt,
          });
          const executionRecheck = compareDirectRunRecheck({
            checkedAt: recheckAt,
            pinnedResources,
            inspection: recheckInspection,
            readiness: recheckReadiness,
          });
          if (executionRecheck.status !== "ready") {
            const reasons = executionRecheck.reasons.length > 0
              ? executionRecheck.reasons
              : [{ code: "READINESS_BLOCKED", message: "Readiness changed before execution." }];
            const message = reasons.map((reason) => `${reason.code}: ${reason.message}`).join("; ");
            const code = executionRecheck.status === "changed" ? "READINESS_CHANGED" : "READINESS_BLOCKED";
            return sendDirectReadinessConflict(
              response,
              code,
              message,
              recheckReadiness,
              recheckReadiness.blockers,
              { executionRecheck },
            );
          }
          const coverage = {
            selected: admission.originalTaskIds.length,
            executed: admission.executedTaskIds.length,
            skipped: admission.skippedTasks.length,
            complete:
              admission.skippedTasks.length === 0 &&
              admission.executedTaskIds.length === admission.originalTaskIds.length,
            skippedTaskIds: admission.skippedTasks.map((task) => task.taskId),
          };
          launchTasks = admission.executedTaskIds;
          launchMetadata = {
            requestedTaskIds: admission.originalTaskIds,
            executedTaskIds: admission.executedTaskIds,
            skippedTasks: admission.skippedTasks,
            coverage,
            admission,
            pinnedResources,
            executionRecheck,
          };
        }
        const launched = await launchRunProcess({
          root,
          resultsDir,
          runs,
          suitePath: suiteAbs,
          connectionId,
          agentId,
          targetPath: targetAbs,
          trials: input.trials ?? 1,
          concurrency: input.concurrency ?? 4,
          tasks: launchTasks,
          tags: Array.isArray(input.tags) ? input.tags : [],
          ...(input.experiment ? { experimentId: String(input.experiment) } : {}),
          ...(Array.isArray(input.runTags) ? { runTags: input.runTags } : {}),
          metadata: launchMetadata,
        });
        return send(response, 202, { id: launched.id, ...directRunMetadata(launched.run) });
      }
      if (url.pathname.startsWith("/api/runs/") && url.pathname.endsWith("/status") && request.method === "GET") {
        const id = url.pathname.slice("/api/runs/".length, -"/status".length);
        const run = runs.get(id);
        if (!run) return send(response, 404, { error: "run not found" });
        return send(response, 200, {
          id: run.id,
          status: run.status,
          summary: run.summary,
          bundle: run.bundle,
          profileId: run.profileId,
          ...directRunMetadata(run),
        });
      }
      if (url.pathname.startsWith("/api/runs/") && request.method === "GET") {
        const id = url.pathname.slice("/api/runs/".length);
        const run = runs.get(id);
        if (!run) return send(response, 404, { error: "run not found" });
        return send(response, 200, {
          id: run.id,
          status: run.status,
          log: run.log,
          summary: run.summary,
          bundle: run.bundle,
          profileId: run.profileId,
          ...directRunMetadata(run),
        });
      }
      if (url.pathname.startsWith("/api/runs/") && url.pathname.endsWith("/stop") && request.method === "POST") {
        const id = url.pathname.slice("/api/runs/".length, -"/stop".length);
        const run = runs.get(id);
        if (!run) return send(response, 404, { error: "run not found" });
        run.child.kill("SIGINT");
        return send(response, 202, { id, status: "stopping" });
      }
      // ----- Agent profile lifecycle API -----
      if (url.pathname === "/api/agent-profiles/summaries" && request.method === "GET") {
        const store = await getStore();
        const summaries = await core.listProfileSummaries(store, { includeArchived: url.searchParams.get("includeArchived") === "1" });
        return send(response, 200, { summaries });
      }
      if (url.pathname === "/api/agent-profiles/create" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const result = await core.createProfile(store, input.draft ?? input.profile ?? input, {
            ...(input.publish !== undefined ? { publish: input.publish !== false } : {}),
            ...(Array.isArray(input.suites) ? { suites: input.suites.map(String) } : {}),
            ...(Array.isArray(input.tags) ? { tags: input.tags.map(String) } : {}),
            ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
          });
          return send(response, 201, result);
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      const profileRoute = url.pathname.match(/^\/api\/agent-profiles\/([^/]+)(?:\/(.+))?$/);
      if (profileRoute) {
        const profileId = decodeURIComponent(profileRoute[1]);
        const rest = profileRoute[2] ?? "";
        const store = await getStore();
        const artifacts = await getArtifactStore();
        try {
          if (rest === "detail" && request.method === "GET") {
            return send(response, 200, await core.getProfileDetail(store, profileId));
          }
          if (rest === "draft" && request.method === "GET") {
            const record = await store.getProfileDraft(profileId);
            return send(response, 200, {
              draft: record?.draft ?? null,
              baseRevision: record?.baseRevision ?? null,
              updatedAt: record?.updatedAt ?? null,
            });
          }
          if (rest === "draft" && request.method === "PUT") {
            const input = await body(request);
            const result = await core.saveProfileDraft(store, profileId, input.draft ?? input, {
              ...(input.baseRevision !== undefined && input.baseRevision !== null ? { baseRevision: Number(input.baseRevision) } : {}),
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            });
            return send(response, 200, result);
          }
          if (rest === "draft" && request.method === "DELETE") {
            return send(response, 200, await core.discardProfileDraft(store, profileId));
          }
          if (rest === "publish" && request.method === "POST") {
            const input = await body(request);
            const result = await core.publishProfile(store, profileId, {
              ...(input.note ? { note: String(input.note) } : {}),
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            });
            return send(response, 200, result);
          }
          if (rest === "restore" && request.method === "POST") {
            const input = await body(request);
            const revision = Number(input.revision);
            if (!Number.isInteger(revision) || revision < 1) return send(response, 400, { error: "revision must be a positive integer" });
            const result = await core.restoreProfileRevision(store, profileId, revision, {
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            });
            return send(response, 200, result);
          }
          if (rest === "diff" && request.method === "GET") {
            const fromRaw = url.searchParams.get("from");
            const toRaw = url.searchParams.get("to");
            const diff = await core.diffProfileRevisions(store, profileId, {
              ...(fromRaw !== null ? { fromRevision: fromRaw === "none" || fromRaw === "null" || fromRaw === "" ? null : Number(fromRaw) } : {}),
              ...(toRaw !== null ? { toRevision: toRaw === "draft" ? "draft" : Number(toRaw) } : {}),
            });
            return send(response, 200, { diff });
          }
          if (rest === "archive" && request.method === "POST") {
            const input = await body(request);
            const result = await core.archiveProfile(store, profileId, {
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
              ...(input.reason ? { reason: String(input.reason) } : {}),
            });
            return send(response, 200, result);
          }
          if (rest === "unarchive" && request.method === "POST") {
            const input = await body(request);
            return send(response, 200, await core.restoreProfile(store, profileId, { ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}) }));
          }
          if (rest === "duplicate" && request.method === "POST") {
            const input = await body(request);
            const newId = String(input.newId ?? input.id ?? "").trim();
            if (!newId) return send(response, 400, { error: "newId is required" });
            const result = await core.duplicateProfile(store, profileId, newId, {
              ...(input.title ? { title: String(input.title) } : {}),
              publish: input.publish !== false && input.draft !== true,
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            });
            return send(response, 201, result);
          }
          if (rest === "organization" && request.method === "PUT") {
            const input = await body(request);
            const lifecycle = await core.updateProfileOrganization(store, profileId, {
              ...(Array.isArray(input.suites) ? { suites: input.suites.map(String) } : {}),
              ...(Array.isArray(input.tags) ? { tags: input.tags.map(String) } : {}),
            });
            return send(response, 200, { lifecycle });
          }
          if (rest === "suites" && request.method === "POST") {
            const input = await body(request);
            const suiteId = String(input.suiteId ?? input.id ?? "").trim();
            if (!suiteId) return send(response, 400, { error: "suiteId is required" });
            return send(response, 200, { lifecycle: await core.attachSuite(store, profileId, suiteId) });
          }
          const suiteDetach = rest.match(/^suites\/(.+)$/);
          if (suiteDetach && request.method === "DELETE") {
            const suiteId = decodeURIComponent(suiteDetach[1]);
            return send(response, 200, { lifecycle: await core.detachSuite(store, profileId, suiteId) });
          }
          if (rest === "preflight-revision" && request.method === "POST") {
            const input = await body(request);
            const connectionId = String(input.connectionId ?? "").trim();
            if (!connectionId) return send(response, 400, { error: "connectionId is required" });
            const preflight = await core.preflightProfileRevision(store, artifacts, profileId, {
              connectionId,
              ...(input.revision !== undefined ? { revision: Number(input.revision) } : {}),
              ...(input.credentials && typeof input.credentials === "object" ? { credentials: input.credentials } : {}),
              connectionsPath: connectionsPath(root),
            });
            return send(response, 200, { preflight, ok: preflight.ok });
          }
          if (rest === "affected-plans" && request.method === "GET") {
            return send(response, 200, { plans: await core.listAffectedPlans(store, profileId) });
          }
          return send(response, 404, { error: "not found" });
        } catch (error) {
          return sendApiError(response, error);
        }
      }

      // ----- Workspace connections API -----
      if (url.pathname === "/api/workspace-connections" && request.method === "GET") {
        const store = await getStore();
        const workspaceId = url.searchParams.get("workspaceId") || process.env.EVALS_WORKSPACE_ID?.trim() || "local";
        const connections = await store.listWorkspaceConnections({
          workspaceId,
          ...(url.searchParams.get("kind") ? { kind: url.searchParams.get("kind") } : {}),
          ...(url.searchParams.get("status") ? { status: url.searchParams.get("status") } : {}),
          includeAllStatuses: url.searchParams.get("includeAll") === "true" || url.searchParams.get("includeAll") === "1" || url.searchParams.get("all") === "true",
          limit: Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 200) || 200)),
        });
        return send(response, 200, { connections: connections.map(core.publicWorkspaceConnection) });
      }
      if (url.pathname === "/api/workspace-connections" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const workspaceId = String(input.workspaceId ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
          const raw = input.connection && typeof input.connection === "object" ? input.connection : input;
          const result = await core.createWorkspaceConnection(store, { ...raw, workspaceId: raw.workspaceId ?? workspaceId }, {
            workspaceId,
            actor: pairingActor(request) || (input.actor ? String(input.actor) : process.env.EVALS_ACTOR?.trim() || undefined),
          });
          return send(response, 201, result);
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if (url.pathname === "/api/workspace-connections/audit" && request.method === "GET") {
        const store = await getStore();
        const workspaceId = url.searchParams.get("workspaceId") || process.env.EVALS_WORKSPACE_ID?.trim() || "local";
        const events = await store.listWorkspaceConnectionAudits({
          workspaceId,
          ...(url.searchParams.get("connectionId") ? { connectionId: url.searchParams.get("connectionId") } : {}),
          ...(url.searchParams.get("action") ? { action: url.searchParams.get("action") } : {}),
        });
        return send(response, 200, { events });
      }
      const workspaceConnectionRoute = url.pathname.match(/^\/api\/workspace-connections\/([^/]+)(?:\/(rotate|reauthorize|revoke|test|audit|dependencies))?$/);
      if (workspaceConnectionRoute) {
        const connectionId = decodeURIComponent(workspaceConnectionRoute[1]);
        const action = workspaceConnectionRoute[2] ?? "";
        const store = await getStore();
        try {
          const workspaceId = process.env.EVALS_WORKSPACE_ID?.trim() || "local";
          if (action === "" && request.method === "GET") {
            const record = await store.getWorkspaceConnection(connectionId);
            if (!record || record.workspaceId !== workspaceId) return send(response, 404, { error: "workspace connection not found" });
            return send(response, 200, { connection: core.publicWorkspaceConnection(record) });
          }
          if (action === "" && (request.method === "PUT" || request.method === "PATCH")) {
            const input = await body(request);
            const actorWorkspaceId = String(input.workspaceId ?? workspaceId);
            const actor = {
              workspaceId: actorWorkspaceId,
              actor: requestActor(request, input),
              ...(Array.isArray(input.permissions) ? { permissions: input.permissions } : {}),
            };
            const { actor: _actor, permissions: _permissions, ...update } = input;
            const result = await core.updateWorkspaceConnection(store, connectionId, update, actor);
            return send(response, 200, result);
          }
          if (action === "" && request.method === "DELETE") {
            const input = await body(request);
            const actor = {
              workspaceId: String(input.workspaceId ?? workspaceId),
              actor: requestActor(request, input),
              ...(Array.isArray(input.permissions) ? { permissions: input.permissions } : {}),
            };
            const result = await core.deleteWorkspaceConnection(store, connectionId, { actor, force: input.force === true });
            return send(response, 200, result);
          }
          if (action === "rotate" && request.method === "POST") {
            const input = await body(request);
            const actor = {
              workspaceId: String(input.workspaceId ?? workspaceId),
              actor: requestActor(request, input),
              ...(Array.isArray(input.permissions) ? { permissions: input.permissions } : {}),
            };
            const secret = String(input.secret ?? input.apiKey ?? "");
            const result = await core.rotateWorkspaceConnectionSecret(store, connectionId, { secret, actor });
            return send(response, 200, result);
          }
          if (action === "reauthorize" && request.method === "POST") {
            const input = await body(request);
            const actor = {
              workspaceId: String(input.workspaceId ?? workspaceId),
              actor: requestActor(request, input),
              ...(Array.isArray(input.permissions) ? { permissions: input.permissions } : {}),
            };
            const result = await core.reauthorizeWorkspaceConnection(store, connectionId, {
              actor,
              ...(typeof input.secret === "string" || typeof input.apiKey === "string" ? { secret: String(input.secret ?? input.apiKey) } : {}),
              ...(Array.isArray(input.scopes) ? { scopes: input.scopes.map(String) } : {}),
              ...(input.expiresAt === null ? { expiresAt: null } : typeof input.expiresAt === "string" ? { expiresAt: input.expiresAt } : {}),
              ...(typeof input.accountId === "string" ? { accountId: input.accountId } : {}),
              ...(typeof input.tenantId === "string" ? { tenantId: input.tenantId } : {}),
            });
            return send(response, 200, result);
          }
          if (action === "revoke" && request.method === "POST") {
            const input = await body(request);
            const actor = {
              workspaceId: String(input.workspaceId ?? workspaceId),
              actor: requestActor(request, input),
              ...(Array.isArray(input.permissions) ? { permissions: input.permissions } : {}),
            };
            const result = await core.revokeWorkspaceConnection(store, connectionId, {
              actor,
              ...(input.reason ? { reason: String(input.reason) } : {}),
            });
            return send(response, 200, result);
          }
          if (action === "test" && request.method === "POST") {
            const input = await body(request);
            const actor = {
              workspaceId: String(input.workspaceId ?? workspaceId),
              actor: requestActor(request, input),
              ...(Array.isArray(input.permissions) ? { permissions: input.permissions } : {}),
            };
            const result = await core.testWorkspaceConnection(store, connectionId, {
              actor,
              ...(Array.isArray(input.allowedDestinations) ? { allowedDestinations: input.allowedDestinations.map(String) } : {}),
              ...(input.timeoutMs !== undefined ? { timeoutMs: Number(input.timeoutMs) } : {}),
            });
            return send(response, 200, result);
          }
          if (action === "audit" && request.method === "GET") {
            const events = await store.listWorkspaceConnectionAudits({ workspaceId, connectionId });
            return send(response, 200, { events });
          }
          if (action === "dependencies" && request.method === "GET") {
            const record = await store.getWorkspaceConnection(connectionId);
            if (!record || record.workspaceId !== workspaceId) return send(response, 404, { error: "workspace connection not found" });
            const dependencies = await core.findWorkspaceConnectionDependencies(store, workspaceId, connectionId);
            return send(response, 200, { dependencies });
          }
          return send(response, 404, { error: "not found" });
        } catch (error) {
          return sendApiError(response, error);
        }
      }

      // ----- Environment host lifecycle API -----
      if (url.pathname === "/api/environment-host/inventory" && request.method === "GET") {
        try {
          const store = await getStore();
          const workspaceId = String(url.searchParams.get("workspace") ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
          const actor = requestActor(request, { actor: url.searchParams.get("actor") ?? undefined });
          const manager = await environmentHostManagerFor(root, store, workspaceId, actor);
          return send(response, 200, { inventory: await manager.inventory() });
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if (url.pathname === "/api/environment-host/reconcile" && request.method === "POST") {
        try {
          const store = await getStore();
          const input = await body(request);
          const workspaceId = String(input.workspaceId ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
          const actor = requestActor(request, input);
          const manager = await environmentHostManagerFor(root, store, workspaceId, actor);
          return send(response, 200, { result: await manager.reconcile() });
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if (url.pathname === "/api/environment-host/leases" && request.method === "GET") {
        const store = await getStore();
        const workspaceId = String(url.searchParams.get("workspace") ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
        const leases = await store.listEnvironmentLeases({
          workspaceId,
          ...(url.searchParams.get("execution") ? { executionId: url.searchParams.get("execution") } : {}),
          ...(url.searchParams.get("phase") ? { phase: url.searchParams.get("phase") } : {}),
          ...(url.searchParams.get("cleanupStatus") ? { cleanupStatus: url.searchParams.get("cleanupStatus") } : {}),
          limit: Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100)),
        });
        return send(response, 200, { leases });
      }
      const hostLeaseRoute = url.pathname.match(/^\/api\/environment-host\/leases\/([^/]+)(?:\/(cancel|retry-cleanup))?$/);
      if (hostLeaseRoute) {
        try {
          const store = await getStore();
          const leaseId = decodeURIComponent(hostLeaseRoute[1]);
          const action = hostLeaseRoute[2] ?? "";
          const workspaceId = String(url.searchParams.get("workspace") ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
          const existing = await store.getEnvironmentLease(leaseId);
          if (!existing || existing.workspaceId !== workspaceId) return send(response, 404, { error: "environment lease not found" });
          if (action === "" && request.method === "GET") return send(response, 200, { lease: existing });
          const input = request.method === "POST" ? await body(request) : {};
          const actor = requestActor(request, input);
          const manager = await environmentHostManagerFor(root, store, workspaceId, actor);
          if (action === "cancel" && request.method === "POST") {
            const result = await manager.cancelLease({
              leaseId,
              ...(input.epoch !== undefined ? { epoch: Number(input.epoch) } : {}),
              ...(input.reason ? { reason: String(input.reason) } : {}),
              actor,
            });
            return send(response, 200, result);
          }
          if (action === "retry-cleanup" && request.method === "POST") {
            const result = await manager.retryCleanup({ leaseId, actor });
            return send(response, result.released ? 200 : 409, result);
          }
          return send(response, 404, { error: "not found" });
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if (url.pathname === "/api/environment-host/quarantines" && request.method === "GET") {
        const store = await getStore();
        const workspaceId = String(url.searchParams.get("workspace") ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
        const status = url.searchParams.get("status");
        const quarantines = await store.listEnvironmentQuarantines({
          workspaceId,
          ...(status ? { status } : {}),
          limit: Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100)),
        });
        return send(response, 200, { quarantines });
      }
      const hostQuarantineRoute = url.pathname.match(/^\/api\/environment-host\/quarantines\/([^/]+)(?:\/(retry-reset))?$/);
      if (hostQuarantineRoute) {
        try {
          const store = await getStore();
          const quarantineId = decodeURIComponent(hostQuarantineRoute[1]);
          const action = hostQuarantineRoute[2] ?? "";
          const workspaceId = String(url.searchParams.get("workspace") ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
          const record = await store.getEnvironmentQuarantine(quarantineId);
          if (!record || record.workspaceId !== workspaceId) return send(response, 404, { error: "environment quarantine not found" });
          if (action === "" && request.method === "GET") return send(response, 200, { quarantine: record });
          if (action === "retry-reset" && request.method === "POST") {
            const input = await body(request);
            const actor = requestActor(request, input);
            if (record.provider.startsWith("persistent:")) {
              const serverId = record.provider.slice("persistent:".length);
              const entry = await persistentServerEntryFor(root, store, workspaceId, actor, serverId);
              if (!entry) {
                return send(response, 409, {
                  error: `persistent quarantine reset requires a host-injected persistent-server driver; no registered test-only server "${serverId}" was found in ${core.persistentServersFile(root)}`,
                  code: "PERSISTENT_DRIVER_REQUIRED",
                });
              }
              const manager = new core.PersistentServerManager({ store, workspaceId });
              await manager.register(entry.registration, entry.driver, { allowQuarantined: true });
              const result = await manager.retryReset({
                quarantineId: record.id,
                driver: entry.driver,
                actor,
                ...(record.scopeId ? { scopeId: record.scopeId } : {}),
              });
              return send(response, result.released ? 200 : 409, result);
            }
            let externalConfigs = [];
            try {
              externalConfigs = await core.loadExternalServiceConfigs(core.externalServicesFile(root));
            } catch (error) {
              return send(response, 409, {
                error: `external services configuration is invalid: ${error instanceof Error ? error.message : String(error)}`,
                code: "EXTERNAL_SERVICE_CONFIG_INVALID",
              });
            }
            const externalConfig = externalConfigs.find((config) =>
              config.service === record.provider || config.provider === record.provider);
            if (externalConfig) {
              if (!record.scopeId) return send(response, 409, { error: "external quarantine has no trial scope to reconcile", code: "EXTERNAL_SCOPE_MISSING" });
              const adapter = await core.createExternalServiceAdapterFromConfig(externalConfig, (ref) =>
                resolveHostSecretRefForServer({ store, workspaceId, actor, ref }).catch(() => undefined));
              const tracker = new core.ExternalOperationTracker({
                store,
                workspaceId,
                adapter,
                ...(externalConfig.limits ? { limits: externalConfig.limits } : {}),
              });
              const cleanup = await tracker.cleanupScope({
                scopeId: record.scopeId,
                accountId: record.resourceId,
                provider: record.provider,
              });
              const released = cleanup.failed.length === 0;
              return send(response, released ? 200 : 409, { released, cleanup, quarantineId: record.id });
            }
            if (!record.leaseId) return send(response, 409, { error: "quarantine has no linked lease to clean up" });
            const manager = await environmentHostManagerFor(root, store, workspaceId, actor);
            const result = await manager.retryCleanup({ leaseId: record.leaseId, actor });
            return send(response, result.released ? 200 : 409, result);
          }
          return send(response, 404, { error: "not found" });
        } catch (error) {
          return sendApiError(response, error);
        }
      }

      // ----- Regression plans API -----
      // ----- Evaluation environments API -----
      if (url.pathname === "/api/environments" && request.method === "GET") {
        const store = await getStore();
        const workspaceId = url.searchParams.get("workspaceId") || process.env.EVALS_WORKSPACE_ID?.trim() || "local";
        const environments = await store.listEvaluationEnvironments({
          workspaceId,
          includeArchived: url.searchParams.get("includeArchived") === "true" || url.searchParams.get("includeArchived") === "1",
          limit: Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 200) || 200)),
        });
        return send(response, 200, { environments });
      }
      if (url.pathname === "/api/environments" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const workspaceId = String(input.workspaceId ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
          const raw = input.definition ?? input;
          const result = await core.saveEvaluationEnvironment(store, raw, {
            workspaceId,
            ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            ...(input.note ? { note: String(input.note) } : {}),
            ...(input.status ? { status: String(input.status) } : {}),
            ...(input.expectedRevision !== undefined ? { expectedRevision: Number(input.expectedRevision) } : {}),
          });
          return send(response, result.createdRevision ? 201 : 200, result);
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if (url.pathname === "/api/environments/preflight" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const id = String(input.id ?? "").trim();
          if (!id) return send(response, 400, { error: "id is required" });
          const result = await preflightEnvironmentFor(root, store, id, input);
          return send(response, 200, result);
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      const environmentRoute = url.pathname.match(/^\/api\/environments\/([^/]+)(?:\/(revisions|preflight|archive))?$/);
      if (environmentRoute) {
        const environmentId = decodeURIComponent(environmentRoute[1]);
        const rest = environmentRoute[2] ?? "";
        const store = await getStore();
        try {
          if (rest === "" && request.method === "GET") {
            const revRaw = url.searchParams.get("revision");
            const workspaceId = url.searchParams.get("workspaceId") || process.env.EVALS_WORKSPACE_ID?.trim() || "local";
            const record = await store.getEvaluationEnvironment(environmentId, revRaw !== null ? Number(revRaw) : undefined);
            if (!record || record.workspaceId !== workspaceId) return send(response, 404, { error: "evaluation environment not found" });
            return send(response, 200, { record });
          }
          if (rest === "" && (request.method === "PUT" || request.method === "PATCH")) {
            const input = await body(request);
            const workspaceId = String(input.workspaceId ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
            const raw = input.definition && typeof input.definition === "object" ? { ...input.definition, id: environmentId } : { ...input, id: environmentId };
            const result = await core.saveEvaluationEnvironment(store, raw, {
              workspaceId,
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
              ...(input.note ? { note: String(input.note) } : {}),
              ...(input.status ? { status: String(input.status) } : {}),
              ...(input.expectedRevision !== undefined ? { expectedRevision: Number(input.expectedRevision) } : {}),
            });
            return send(response, result.createdRevision ? 201 : 200, result);
          }
          if (rest === "revisions" && request.method === "GET") {
            const workspaceId = url.searchParams.get("workspaceId") || process.env.EVALS_WORKSPACE_ID?.trim() || "local";
            const revisions = await store.listEvaluationEnvironmentRevisions(environmentId);
            if (revisions.length === 0 || revisions[0].workspaceId !== workspaceId) return send(response, 404, { error: "evaluation environment not found" });
            return send(response, 200, { revisions });
          }
          if (rest === "archive" && request.method === "POST") {
            const input = await body(request);
            const workspaceId = String(input.workspaceId ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local");
            const record = await core.archiveEvaluationEnvironment(store, environmentId, {
              workspaceId,
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
              ...(input.reason ? { reason: String(input.reason) } : {}),
            });
            return send(response, 200, { record });
          }
          if (rest === "preflight" && request.method === "POST") {
            const input = await body(request);
            const result = await preflightEnvironmentFor(root, store, environmentId, input);
            return send(response, 200, result);
          }
          return send(response, 404, { error: "not found" });
        } catch (error) {
          return sendApiError(response, error);
        }
      }

      if (url.pathname === "/api/regression-plans/presets" && request.method === "GET") {
        return send(response, 200, { presets: core.regressionPlanPresets() });
      }
      if (url.pathname === "/api/regression-plans" && request.method === "GET") {
        const store = await getStore();
        const plans = await core.listRegressionPlansWithFreshness(store, {
          includeArchived: url.searchParams.get("includeArchived") === "1",
          ...(url.searchParams.get("workspaceId") ? { workspaceId: url.searchParams.get("workspaceId") } : {}),
        });
        return send(response, 200, { plans });
      }
      if (url.pathname === "/api/regression-plans" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          if (typeof input.preset === "string") {
            const record = await core.createPlanFromPreset(store, input.preset, {
              ...(input.id ? { id: String(input.id) } : {}),
              ...(input.name ? { name: String(input.name) } : {}),
              ...(input.description ? { description: String(input.description) } : {}),
              ...(Array.isArray(input.profiles) ? { profiles: input.profiles } : {}),
              ...(input.target ? { target: input.target } : {}),
              ...(input.baselineSource ? { baselineSource: input.baselineSource } : {}),
              ...(input.gateRules ? { gateRules: input.gateRules } : {}),
              ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
              ...(input.workspaceId ? { workspaceId: String(input.workspaceId) } : {}),
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            });
            return send(response, 201, { record, createdRevision: true });
          }
          const result = await core.saveRegressionPlan(store, input.plan ?? input, {
            ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            ...(input.note ? { note: String(input.note) } : {}),
            ...(input.workspaceId ? { workspaceId: String(input.workspaceId) } : {}),
            ...(input.preset ? { preset: String(input.preset) } : {}),
          });
          return send(response, result.createdRevision ? 201 : 200, result);
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if ((url.pathname === "/api/regression-plans/validate" || url.pathname === "/api/regression-plans/preview") && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const preview = await previewPlanFor(root, store, input);
          return send(response, 200, { valid: preview.ok, preview });
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if (url.pathname === "/api/regression-plans/import" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const result = await core.importRegressionPlan(store, input.export ?? input, {
            ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            ...(input.workspaceId ? { workspaceId: String(input.workspaceId) } : {}),
          });
          return send(response, 201, result);
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      const planRoute = url.pathname.match(/^\/api\/regression-plans\/([^/]+)(?:\/(.+))?$/);
      if (planRoute && !["presets", "validate", "preview", "import"].includes(planRoute[1])) {
        const planId = decodeURIComponent(planRoute[1]);
        const rest = planRoute[2] ?? "";
        const store = await getStore();
        try {
          if (rest === "" && request.method === "GET") {
            const revRaw = url.searchParams.get("revision");
            const record = await store.getRegressionPlan(planId, revRaw !== null ? Number(revRaw) : undefined);
            if (!record) return send(response, 404, { error: "regression plan not found" });
            return send(response, 200, { record });
          }
          if (rest === "preview" && request.method === "GET") {
            const preview = await previewPlanFor(root, store, { id: planId });
            return send(response, 200, { preview });
          }
          if (rest === "export" && request.method === "GET") {
            const revRaw = url.searchParams.get("revision");
            const record = await store.getRegressionPlan(planId, revRaw !== null ? Number(revRaw) : undefined);
            if (!record) return send(response, 404, { error: "regression plan not found" });
            return send(response, 200, {
              schemaVersion: "1.0",
              exportedAt: new Date().toISOString(),
              plan: record.plan,
              ...(record.sourcePreset ? { sourcePreset: record.sourcePreset } : {}),
              ...(record.note ? { note: record.note } : {}),
            });
          }
          if (rest === "duplicate" && request.method === "POST") {
            const input = await body(request);
            const newId = String(input.newId ?? input.id ?? "").trim();
            if (!newId) return send(response, 400, { error: "newId is required" });
            const result = await core.duplicateRegressionPlan(store, planId, newId, {
              ...(input.name ? { name: String(input.name) } : {}),
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
            });
            return send(response, 201, result);
          }
          if (rest === "archive" && request.method === "POST") {
            const input = await body(request);
            const record = await core.archiveRegressionPlan(store, planId, { ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}) });
            return send(response, 200, { record });
          }
          return send(response, 404, { error: "not found" });
        } catch (error) {
          return sendApiError(response, error);
        }
      }

      // ----- Plan executions API -----
      if (url.pathname === "/api/plan-executions" && request.method === "GET") {
        const store = await getStore();
        const executions = await store.listPlanExecutions({
          ...(url.searchParams.get("plan") ? { planId: url.searchParams.get("plan") } : {}),
          ...(url.searchParams.get("status") ? { status: url.searchParams.get("status") } : {}),
          ...(url.searchParams.get("workspaceId") ? { workspaceId: url.searchParams.get("workspaceId") } : {}),
          limit: Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50)),
        });
        return send(response, 200, { executions });
      }
      if (url.pathname === "/api/plan-executions" && request.method === "POST") {
        const input = await body(request);
        const planId = String(input.planId ?? input.plan ?? "").trim();
        if (!planId) return send(response, 400, { error: "planId is required" });
        const store = await getStore();
        try {
          const planRecord = await store.getRegressionPlan(planId);
          if (!planRecord) return send(response, 404, { error: "regression plan not found" });
          const workspaceId = String(input.workspaceId ?? process.env.EVALS_WORKSPACE_ID ?? "local");
          const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey) : undefined;
          if (idempotencyKey) {
            const existing = await store.listPlanExecutions({ workspaceId, idempotencyKey, limit: 5 });
            const match = existing.find((entry) => entry.planId === planId && entry.planRevision === planRecord.revision);
            if (match) return send(response, 200, { executionId: match.id, id: match.id, status: match.status, existing: true, execution: match });
          }
          if (input.target) {
            const targetAbs = resolve(root, String(input.target));
            if (!inside(join(root, "targets"), targetAbs)) return send(response, 400, { error: "target is outside the allowed directory" });
          }
          const preview = await previewPlanFor(root, store, { id: planId });
          if (!preview.ok) return send(response, 400, { error: "plan has blockers", preview });
          const executionId = String(input.executionId ?? randomUUID());
          const args = ["plan", "run", planId, "--execution-id", executionId, "--db", storePathFor(root), "--json"];
          if (idempotencyKey) args.push("--idempotency-key", idempotencyKey);
          appendPlanRunFlags(args, { ...input, ...(input.target ? { target: resolve(root, String(input.target)) } : {}) });
          spawnPlanExecution(root, args, executionId);
          return send(response, 202, { executionId, id: executionId, status: "queued" });
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      const executionRoute = url.pathname.match(/^\/api\/plan-executions\/([^/]+)(?:\/(cancel|resume|rerun))?$/);
      if (executionRoute) {
        const executionId = decodeURIComponent(executionRoute[1]);
        const action = executionRoute[2] ?? "";
        const store = await getStore();
        try {
          const existing = await store.getPlanExecution(executionId);
          if (!existing) return send(response, 404, { error: "plan execution not found" });
          if (action === "" && request.method === "GET") return send(response, 200, { execution: existing });
          if (action === "cancel" && request.method === "POST") {
            const input = await body(request);
            const execution = await core.cancelPlanExecution(store, executionId, {
              ...(pairingActor(request) ? { actor: pairingActor(request) } : input.actor ? { actor: String(input.actor) } : {}),
              ...(input.reason ? { reason: String(input.reason) } : {}),
            });
            const child = PLAN_EXECUTION_PROCESSES.get(executionId);
            if (child && !child.killed) child.kill("SIGTERM");
            return send(response, 200, { execution });
          }
          if ((action === "resume" || action === "rerun") && request.method === "POST") {
            const input = await body(request);
            if (action === "resume" && existing.status === "completed") {
              return send(response, 409, { error: "execution is already completed" });
            }
            if (input.target) {
              const targetAbs = resolve(root, String(input.target));
              if (!inside(join(root, "targets"), targetAbs)) return send(response, 400, { error: "target is outside the allowed directory" });
            }
            const runInput = { ...input, ...(input.target ? { target: resolve(root, String(input.target)) } : {}) };
            if (action === "rerun") {
              const childId = String(input.executionId ?? randomUUID());
              const args = ["plan", "rerun", executionId, "--db", storePathFor(root), "--json", "--execution-id", childId];
              if (input.idempotencyKey) args.push("--idempotency-key", String(input.idempotencyKey));
              for (const jobId of Array.isArray(input.jobIds) ? input.jobIds : []) args.push("--job", String(jobId));
              appendPlanRunFlags(args, runInput);
              spawnPlanExecution(root, args, childId);
              return send(response, 202, { executionId: childId, id: childId, parentExecutionId: executionId, status: "queued" });
            }
            const args = ["plan", "resume", executionId, "--db", storePathFor(root), "--json"];
            appendPlanRunFlags(args, runInput);
            spawnPlanExecution(root, args, executionId);
            return send(response, 202, { executionId, id: executionId, status: "queued" });
          }
          return send(response, 404, { error: "not found" });
        } catch (error) {
          return sendApiError(response, error);
        }
      }

      // ----- Gate verdicts API -----
      if (url.pathname === "/api/gate-verdicts" && request.method === "GET") {
        const store = await getStore();
        const verdicts = await store.listGateVerdicts({
          ...(url.searchParams.get("execution") || url.searchParams.get("planExecutionId")
            ? { planExecutionId: url.searchParams.get("execution") || url.searchParams.get("planExecutionId") }
            : {}),
          ...(url.searchParams.get("verdict") ? { verdict: url.searchParams.get("verdict") } : {}),
          limit: Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50)),
        });
        return send(response, 200, { verdicts });
      }
      const gateRoute = url.pathname.match(/^\/api\/gate-verdicts\/([^/]+)$/);
      if (gateRoute && request.method === "GET") {
        const store = await getStore();
        const verdict = await store.getGateVerdict(decodeURIComponent(gateRoute[1]));
        if (!verdict) return send(response, 404, { error: "gate verdict not found" });
        return send(response, 200, { verdict });
      }

      // ----- Controlled baseline resolver API -----
      if (url.pathname === "/api/baselines/resolve" && request.method === "GET") {
        const store = await getStore();
        try {
          const runId = url.searchParams.get("runId");
          if (runId) {
            const run = await store.getRun(runId);
            if (!run) return send(response, 404, { error: "run not found" });
            try {
              const resolution = await core.resolveBaselineForRun(store, run);
              return send(response, 200, { resolution });
            } catch (error) {
              const scopeKey = `suite:${run.suiteId}`;
              const activeSimple = await store.getActiveBaseline(scopeKey);
              const blockers = activeSimple ? [] : ["No active baseline exists for this suite"];
              return send(response, 200, {
                resolution: activeSimple
                  ? {
                      status: run.status === "completed" ? "resolved" : "incompatible",
                      runId: run.runId,
                      suiteId: run.suiteId,
                      scopeKey,
                      baseline: activeSimple,
                      blockers: run.status === "completed" ? [] : [`run status is ${run.status}`],
                      ...(run.status === "completed" ? {} : { reason: `run status is ${run.status}` }),
                    }
                  : { status: "missing", runId: run.runId, suiteId: run.suiteId, scopeKey, reason: blockers[0], blockers },
              });
            }
          }
          const scope = scopeFromInput(Object.fromEntries(url.searchParams.entries()));
          if (!scope) return send(response, 400, { error: "runId or workspaceId, subjectId, axis, suiteId, fingerprint are required" });
          const scopeKey = core.baselineScopeKey(scope);
          const active = await store.getActiveBaseline(scopeKey);
          if (active) {
            const run = await store.getRun(active.runId);
            if (!run) {
              const blockers = [`active baseline run ${active.runId} is missing from the store`];
              return send(response, 200, { resolution: { status: "incompatible", scopeKey, scope, baseline: active, reason: blockers[0], blockers } });
            }
            const control = run.manifest.control;
            if (!control || !core.controlMatchesScope(control, scope)) {
              const blockers = ["active baseline manifest does not match the controlled-input fingerprint"];
              return send(response, 200, { resolution: { status: "incompatible", scopeKey, scope, baseline: active, baselineRun: run, reason: blockers[0], blockers } });
            }
            if (run.status !== "completed") {
              const blockers = [`active baseline run status is ${run.status}`];
              return send(response, 200, { resolution: { status: "incompatible", scopeKey, scope, baseline: active, baselineRun: run, reason: blockers[0], blockers } });
            }
            return send(response, 200, { resolution: { status: "resolved", scopeKey, scope, baseline: active, baselineRun: run, blockers: [] } });
          }
          const runs = await store.listRuns({ limit: 1000 });
          const suggestions = runs
            .filter((run) => run.status === "completed" && run.manifest.control && core.controlMatchesScope(run.manifest.control, scope))
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .slice(0, 5)
            .map((run) => ({ runId: run.runId, startedAt: run.startedAt, status: run.status }));
          const reason = "no approved baseline exists for this controlled-input fingerprint";
          return send(response, 200, { resolution: { status: "missing", scopeKey, scope, reason, blockers: [reason], suggestions } });
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if ((url.pathname === "/api/baselines/approve" || url.pathname === "/api/baselines/promote") && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          const scope = scopeFromInput(input, false);
          const hasExplicitScope = Boolean(scope && scope.workspaceId && scope.subjectId && scope.axis && scope.suiteId && scope.fingerprint);
          const runId = String(input.runId ?? "").trim();
          const actor = requestActor(request, input);
          const reason = String(input.reason ?? "");
          if (!reason.trim()) return send(response, 400, { error: "reason is required" });
          if (!runId) return send(response, 400, { error: "runId is required" });
          const baseInput = {
            actor,
            reason,
            ...(runId ? { runId } : {}),
            ...(input.label ? { label: String(input.label) } : {}),
            ...(input.note ? { note: String(input.note) } : {}),
            ...(input.expectedActiveId !== undefined ? { expectedActiveId: input.expectedActiveId === null ? undefined : String(input.expectedActiveId) } : {}),
            ...(input.requirePassingChecks !== undefined ? { requirePassingChecks: input.requirePassingChecks !== false } : {}),
          };
          let result;
          if (hasExplicitScope) {
            result = url.pathname.endsWith("/promote")
              ? await core.promoteBaseline(store, { ...baseInput, runId, scope })
              : await core.approveBaseline(store, { ...baseInput, runId, scope });
          } else {
            result = url.pathname.endsWith("/promote")
              ? await core.promoteBaselineForRun(store, { ...baseInput, runId })
              : await core.approveBaselineForRun(store, { ...baseInput, runId });
          }
          return send(response, 200, result);
        } catch (error) {
          const runId = String(input.runId ?? "").trim();
          const actor = requestActor(request, input);
          const reason = String(input.reason ?? "");
          if (url.pathname.endsWith("/approve") && runId && reason.trim()) {
            const run = await store.getRun(runId);
            if (!run) return send(response, 404, { error: "run not found" });
            if (run.status !== "completed") return send(response, 400, { error: "only completed runs can become baselines" });
            const scopeKey = `suite:${run.suiteId}`;
            const active = await store.getActiveBaseline(scopeKey);
            if (input.expectedActiveId !== undefined && (active?.id ?? null) !== input.expectedActiveId) {
              return send(response, 409, { error: { code: "BASELINE_CONFLICT", message: "Active baseline changed concurrently" } });
            }
            const baseline = await store.setBaseline({
              scopeKey,
              suiteId: run.suiteId,
              runId,
              label: String(input.label ?? `${runId.slice(0, 8)}`),
              ...(input.note ? { note: String(input.note) } : {}),
              approvedBy: actor,
              actor,
              reason,
              ...(active ? { previousBaselineId: active.id } : {}),
              expectedActiveId: active?.id ?? null,
              eventAction: "approved",
            });
            return send(response, 200, { baseline, previous: active ?? null, event: null });
          }
          return sendApiError(response, error);
        }
      }
      if (url.pathname === "/api/baselines/rollback" && request.method === "POST") {
        const input = await body(request);
        const store = await getStore();
        try {
          let scope = scopeFromInput(input, true);
          const scopeKey = input.scopeKey ? String(input.scopeKey) : "";
          let simpleActive = null;
          let resolvedScopeKey = scopeKey;
          if (!scope && scopeKey) {
            const active = await resolveActiveBaselineForScope(store, scopeKey);
            if (!active) return send(response, 404, { error: "no active baseline exists for this scope" });
            resolvedScopeKey = active.scopeKey;
            scope = core.baselineScopeFromRecord(active);
            if (!scope) simpleActive = active;
          }
          if (!scope && simpleActive) {
            const actor = requestActor(request, input);
            const reason = String(input.reason ?? "");
            if (!reason.trim()) return send(response, 400, { error: "reason is required" });
            const history = await store.listBaselines({ scopeKey: resolvedScopeKey, limit: 1000 });
            const target = input.toBaselineId
              ? history.find((entry) => entry.id === String(input.toBaselineId))
              : input.toRunId
                ? history.find((entry) => entry.runId === String(input.toRunId))
                : history.find((entry) => entry.id !== simpleActive.id && entry.isActive === false && entry.createdAt <= simpleActive.createdAt);
            if (!target) {
              return send(response, 404, { error: { code: "BASELINE_NOT_FOUND", message: "rollback target baseline not found in this scope" } });
            }
            if (target.id === simpleActive.id || (target.runId === simpleActive.runId && target.label === simpleActive.label)) {
              return send(response, 409, { error: { code: "BASELINE_CONFLICT", message: "rollback target is already the active baseline" } });
            }
            if (input.expectedActiveId !== undefined && simpleActive.id !== String(input.expectedActiveId)) {
              return send(response, 409, { error: { code: "BASELINE_CONFLICT", message: "Active baseline changed concurrently" } });
            }
            const baseline = await store.setBaseline({
              scopeKey: resolvedScopeKey,
              suiteId: simpleActive.suiteId,
              runId: target.runId,
              label: target.label,
              ...(target.note ? { note: target.note } : {}),
              approvedBy: actor,
              actor,
              reason,
              previousBaselineId: simpleActive.id,
              expectedActiveId: simpleActive.id,
              eventAction: "rolled_back",
            });
            return send(response, 200, { baseline, previous: simpleActive, event: null });
          }
          if (!scope) return send(response, 400, { error: "scope or scopeKey is required" });
          const result = await core.rollbackBaseline(store, {
            scope,
            actor: requestActor(request, input),
            reason: String(input.reason ?? ""),
            ...(input.toBaselineId ? { toBaselineId: String(input.toBaselineId) } : {}),
            ...(input.toRunId ? { toRunId: String(input.toRunId) } : {}),
            ...(input.expectedActiveId !== undefined ? { expectedActiveId: String(input.expectedActiveId) } : {}),
          });
          return send(response, 200, result);
        } catch (error) {
          return sendApiError(response, error);
        }
      }
      if (url.pathname === "/api/baselines/history" && request.method === "GET") {
        const store = await getStore();
        const scopeKey = url.searchParams.get("scopeKey");
        if (!scopeKey) return send(response, 400, { error: "scopeKey is required" });
        return send(response, 200, await baselineHistoryForScope(store, scopeKey));
      }
      if (url.pathname === "/api/baselines/show" && request.method === "GET") {
        const store = await getStore();
        const scopeKey = url.searchParams.get("scopeKey");
        if (scopeKey) {
          return send(response, 200, await baselineHistoryForScope(store, scopeKey));
        }
        const scope = scopeFromInput(Object.fromEntries(url.searchParams.entries()), true);
        if (!scope) return send(response, 400, { error: "scopeKey or a complete scope is required" });
        return send(response, 200, await core.baselineHistory(store, core.baselineScopeKey(scope)));
      }

      // ----- Regression triage API -----
      if (url.pathname === "/api/regression-triage" && request.method === "GET") {
        const store = await getStore();
        const status = url.searchParams.get("status");
        const queue = await core.regressionTriageQueue(store, {
          ...(status ? { status } : {}),
          limit: Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 200) || 200)),
        });
        return send(response, 200, queue);
      }
      const triageRoute = url.pathname.match(/^\/api\/regression-triage\/([^/]+)$/);
      if (triageRoute && (request.method === "GET" || request.method === "PATCH" || request.method === "POST")) {
        const regressionId = decodeURIComponent(triageRoute[1]);
        const store = await getStore();
        try {
          if (request.method === "GET") {
            return send(response, 200, await core.ensureRegressionTriage(store, regressionId));
          }
          const input = await body(request);
          const result = await core.triageRegression(store, regressionId, input);
          return send(response, 200, result);
        } catch (error) {
          return sendApiError(response, error);
        }
      }

      if (url.pathname === "/api/health" && request.method === "GET" && !url.searchParams.get("target")) {
        return send(response, 200, { ok: true, data: { ok: true } });
      }
      if (url.pathname === "/api/health" && request.method === "GET") {
        const target = url.searchParams.get("target") ?? "";
        const targetAbs = resolve(root, target);
        if (!inside(join(root, "targets"), targetAbs)) throw Object.assign(new Error("target is outside the allowed directory"), { statusCode: 400 });
        const result = await runCliJson(root, ["health", "--target", targetAbs, "--json"]);
        return send(response, 200, { code: result.code, output: result.stdout || result.stderr });
      }
      return send(response, 404, { error: "not found" });
    } catch (error) {
      const otlpCode = error && typeof error === "object" && typeof error.code === "string" && error.code.startsWith("OTLP_")
        ? { code: error.code }
        : {};
      send(response, error.statusCode ?? 500, { error: error instanceof Error ? error.message : String(error), ...otlpCode });
    }
  });
  server.on("close", () => {
    storePromise?.then((store) => store.close()).catch(() => undefined);
  });
  return server;
}

async function listSuitesFor(root, enriched = false) {
  const suites = [];
  for (const path of await walk(join(root, "suites"))) {
    if (![".yaml", ".yml", ".json"].includes(extname(path))) continue;
    try {
      const data = parseData(await readFile(path, "utf8"), extname(path));
      const info = await stat(path).catch(() => null);
      suites.push({
        path: relative(root, path),
        id: data.id,
        title: data.title,
        suiteKind: data.suiteKind,
        taskCount: Array.isArray(data.tasks) ? data.tasks.length : 0,
        tags: Array.isArray(data.tags) ? data.tags : [],
        ...(enriched ? { updatedAt: info ? info.mtime.toISOString() : null } : {}),
      });
    } catch (error) {
      suites.push({ path: relative(root, path), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return suites.sort((a, b) => String(a.path).localeCompare(String(b.path)));
}

async function listTasksFor(root) {
  const tasks = [];
  for (const path of await walk(join(root, "suites"))) {
    if (![".yaml", ".yml", ".json"].includes(extname(path))) continue;
    try {
      const data = parseData(await readFile(path, "utf8"), extname(path));
      const suiteTags = Array.isArray(data.tags) ? data.tags : [];
      const suitePath = relative(root, path);
      const source = suitePath.startsWith("suites/imported/") || suiteTags.includes("imported")
        ? "imported"
        : suitePath.startsWith("suites/tasks/")
          ? "manual"
          : suiteTags.includes("templates")
            ? "template"
            : "suite";
      for (const task of Array.isArray(data.tasks) ? data.tasks : []) {
        tasks.push({
          suitePath,
          suiteId: data.id,
          suiteTitle: data.title,
          suiteKind: data.suiteKind,
          source,
          id: task.id,
          title: task.title,
          description: task.description ?? "",
          turns: Array.isArray(task.turns) ? task.turns.length : 0,
          environment: task.environment?.kind ?? "none",
          graders: [...new Set((Array.isArray(task.graders) ? task.graders : []).map((grader) => grader.type))],
          scoring: task.scoring?.mode ?? "all",
          tags: Array.isArray(task.tags) ? task.tags : [],
          polarity: task.polarity ?? "positive",
          hasReferenceSolution: Boolean(task.referenceSolution),
        });
      }
    } catch {
      // Ignore malformed suites in the picker; they remain visible in Tasks.
    }
  }
  const rank = { template: 0, imported: 1, manual: 2, suite: 3 };
  return tasks.sort((a, b) =>
    rank[a.source] - rank[b.source] ||
    `${a.suiteTitle}:${a.title}`.localeCompare(`${b.suiteTitle}:${b.title}`),
  );
}

async function listTargetsFor(root, enriched = false) {
  const targets = [];
  for (const path of await walk(join(root, "targets"))) {
    if (![".yaml", ".yml", ".json"].includes(extname(path))) continue;
    try {
      const data = parseData(await readFile(path, "utf8"), extname(path));
      const info = await stat(path).catch(() => null);
      targets.push({
        path: relative(root, path),
        id: data.id,
        title: data.title,
        adapter: data.adapter,
        internal: data.adapter === "fixture",
        example: basename(path).includes(".example."),
        ...(enriched ? { capabilities: TARGET_ADAPTER_CAPABILITIES[data.adapter] ?? {}, updatedAt: info ? info.mtime.toISOString() : null } : {}),
      });
    } catch (error) {
      targets.push({ path: relative(root, path), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return targets.sort((a, b) => String(a.path).localeCompare(String(b.path)));
}

async function listResultsFor(root, enriched = false) {
  const out = [];
  const links = await loadRunLinks(root);
  for (const entry of await readdir(join(root, "results"), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    try {
      const summary = await jsonFile(join(root, "results", entry.name, "summary.json"));
      const provenance = await readDirectRunProvenance(join(root, "results", entry.name));
      const summaryWithProvenance = Object.keys(provenance).length > 0 ? { ...summary, ...provenance } : summary;
      let source;
      let runtime;
      let experimentId;
      let tags;
      let suiteTitle;
      let targetTitle;
      let targetAdapter;
      let suiteHash;
      let gitSha;
      let control;
      try {
        const manifest = await jsonFile(join(root, "results", entry.name, "manifest.json"));
        source = manifest.source;
        runtime = manifest.runtime;
        experimentId = manifest.experimentId;
        tags = manifest.tags;
        suiteTitle = manifest.suite?.title;
        targetTitle = manifest.target?.title;
        targetAdapter = manifest.target?.adapter;
        suiteHash = manifest.suiteHash;
        gitSha = manifest.gitSha;
        control = manifest.control;
      } catch {
        // Optional for older bundles.
      }
      out.push({
        bundle: entry.name,
        summary: summaryWithProvenance,
        ...provenance,
        ...(source ? { source } : {}),
        ...(runtime ? { runtime } : {}),
        ...(experimentId ? { experimentId } : {}),
        ...(Array.isArray(tags) ? { tags } : {}),
        ...(enriched && suiteTitle ? { suiteTitle } : {}),
        ...(enriched && targetTitle ? { targetTitle } : {}),
        ...(enriched && targetAdapter ? { targetAdapter } : {}),
        ...(enriched && suiteHash ? { suiteHash } : {}),
        ...(enriched && gitSha ? { gitSha } : {}),
        ...(enriched && control ? { control } : {}),
        ...(links[entry.name]?.profileId ? { profileId: links[entry.name].profileId } : {}),
      });
    } catch {
      // Incomplete bundle.
    }
  }
  return out.sort((a, b) => String(b.summary.completedAt).localeCompare(String(a.summary.completedAt)));
}

async function resultDetailFor(root, bundle) {
  if (basename(bundle) !== bundle || bundle.includes("..")) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
  const dir = join(root, "results", bundle);
  if (!inside(join(root, "results"), dir)) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
  const files = [];
  for (const path of await walk(dir)) {
    const info = await stat(path);
    files.push({ path: relative(dir, path).split(sep).join("/"), size: info.size });
  }
  const provenance = await readDirectRunProvenance(dir);
  const summary = await jsonFile(join(dir, "summary.json"));
  return {
    manifest: await jsonFile(join(dir, "manifest.json")),
    summary: Object.keys(provenance).length > 0 ? { ...summary, ...provenance } : summary,
    ...provenance,
    suite: await jsonFile(join(dir, "suite.snapshot.json")).catch(() => null),
    trials: (await readFile(join(dir, "trials.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

export {
  PairingError,
  createPairingCode,
  createPairingContext,
  claimPairing,
  authenticatePairingRequest,
  identifyPairingServer,
  inspectSpectraEnrollment,
  enrollWithSpectra,
  pairingStatus,
  revokeLocalPairing,
  revokePendingPairingCode,
  rotateServerIdentityKey,
  normalizePairingPermissions,
  requiredPermissionFor,
} from "./pairing.mjs";

function scrubTokenFromText(message, token) {
  let text = String(message ?? "");
  if (token) text = text.split(token).join("[redacted]");
  return text.replace(/spe_[A-Za-z0-9._~-]+/g, "[redacted]");
}

async function maybeRunStartupEnrollment(root, { env = process.env, fetchImpl } = {}) {
  const token = env.EVALS_ENROLL_TOKEN?.trim();
  const issuer = env.EVALS_ENROLL_ISSUER?.trim();
  if (!token || !issuer) return { status: "skipped", reason: "not_configured" };
  try {
    const tokenHash = sha256Hex(token);
    const state = await loadPairingState(root);
    if ((state.consumedEnrollmentTokens ?? []).includes(tokenHash)) {
      console.log("enrollment skipped: startup enrollment token already consumed");
      return { status: "skipped", reason: "already_consumed" };
    }
    const normalizedIssuer = issuer.replace(/\/+$/, "");
    const configuredServerUrl = env.EVALS_PUBLIC_URL?.trim() ? env.EVALS_PUBLIC_URL.trim().replace(/\/+$/, "") : (state.publicUrl ?? null);
    const hasMatchingActivePairing = (state.pairings ?? []).some((entry) =>
      entry
      && entry.status === "active"
      && typeof entry.issuer === "string"
      && entry.issuer.replace(/\/+$/, "") === normalizedIssuer
      && (!configuredServerUrl || entry.serverUrl === configuredServerUrl),
    );
    if (hasMatchingActivePairing) {
      console.log("enrollment skipped: matching active pairing already exists");
      return { status: "skipped", reason: "active_pairing_exists" };
    }
    const result = await enrollWithSpectra(root, {
      issuer,
      token,
      ...(env.EVALS_ENROLL_PERMISSIONS?.trim() ? { permissions: env.EVALS_ENROLL_PERMISSIONS.trim() } : {}),
      ...(env.EVALS_PUBLIC_URL?.trim() ? { serverUrl: env.EVALS_PUBLIC_URL.trim() } : {}),
    }, {
      env,
      serverVersion: SERVER_VERSION,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    console.log(`enrollment awaiting confirmation for workspace ${result.workspaceName} (${result.workspaceId}) at ${result.serverUrl}`);
    console.log(`approve enrollment: ${result.approvalUrl}`);
    return { status: "enrolled", enrollmentId: result.enrollmentId, approvalUrl: result.approvalUrl };
  } catch (error) {
    const safeMessage = scrubTokenFromText(error instanceof Error ? error.message : String(error), token);
    console.error(`enrollment failed: ${safeMessage}`);
    return { status: "failed", error: safeMessage };
  }
}

export async function startEvalsServer({
  port = Number(process.env.EVALS_UI_PORT ?? process.env.EVALS_API_PORT ?? 4320),
  host = "127.0.0.1",
  root = DEFAULT_DATA_DIR,
  cliPath,
  productTelemetry,
  fetchImpl,
  env = process.env,
} = {}) {
  const telemetry = productTelemetry ?? new core.ProductTelemetryClient({
    product: "evals-cli",
    version: SERVER_VERSION,
    deployment: core.detectTelemetryDeployment(env, "local"),
    env,
  });
  const server = createEvalsServer({ root, ...(cliPath ? { cliPath } : {}), productTelemetry: telemetry });
  await new Promise((resolve) => server.listen(port, host, resolve));
  await maybeRunStartupEnrollment(root, { env, fetchImpl });
  void telemetry.maybePrintNotice();
  void telemetry.emit("server.started", {
    command: "serve",
    db: "sqlite",
    authMode: "local",
    success: true,
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startEvalsServer();
  const address = server.address();
  console.log(`evals serve: http://127.0.0.1:${typeof address === "object" && address ? address.port : process.env.EVALS_UI_PORT ?? 4320}`);
  console.log(`data: ${DEFAULT_DATA_DIR}`);
}
