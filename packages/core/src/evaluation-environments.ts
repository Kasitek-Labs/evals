import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ENVIRONMENT_HOST_BINDING_SCHEMA_VERSION,
  EVALUATION_ENVIRONMENT_SCHEMA_VERSION,
  type EnvironmentResetMode,
  type EvaluationConnectionBinding,
  type EvaluationEnvironmentAdapter,
  type EvaluationEnvironmentConnectionPreview,
  type EvaluationEnvironmentDefinition,
  type EvaluationEnvironmentHostBinding,
  type EvaluationEnvironmentLifecycle,
  type EvaluationEnvironmentPolicy,
  type WorkspaceConnectionKind,
  type EvaluationEnvironmentPreview,
  type EvaluationEnvironmentProfilePin,
  type EvaluationEnvironmentRecord,
  type EvaluationEnvironmentResourceLimits,
  type EvaluationEnvironmentRetention,
  type EvaluationEnvironmentStatus,
  type EvaluationHostCapability,
  type EvaluationToolEffect,
  type EvaluationToolMode,
  type EvaluationToolPolicy,
  type EvaluationToolPolicyPreview,
  type JsonObject,
  type JsonValue,
  type PlanPreviewBlocker,
  type PlatformBuildInfo,
  type RegressionPlan,
  type RegressionPlanEnvironmentRef,
  type RegressionPlanProfileEntry,
  type RunnerPlacement,
  type StoredAgentProfile,
} from "@kasitek/evals-contracts";
import { defaultWorkspaceId, normalizeBuildInfo } from "./manifest.js";
import { sha256Json } from "./provenance.js";
import type { EvalStore } from "./store/types.js";

export class EvaluationEnvironmentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EvaluationEnvironmentError";
    this.code = code;
  }
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const ADAPTER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const WORKSPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

const FORBIDDEN_KEY_PATTERN = /^(?:api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|secrets|password|passwd|credential|credentials|private[_-]?key|authorization|auth[_-]?header|env|env[_-]?vars|environment|command|cmd|shell|script|entrypoint|exec|args|argv|run[_-]?command)$/i;

const DEFINITION_KEYS = new Set([
  "schemaVersion",
  "id",
  "name",
  "description",
  "workspaceId",
  "lifecycle",
  "adapter",
  "runtimeRef",
  "runtimeDigest",
  "connectionRef",
  "testOnly",
  "reset",
  "policy",
  "resourceLimits",
  "retention",
  "tags",
  "metadata",
]);

const RESET_MODES: readonly EnvironmentResetMode[] = ["none", "fresh", "verified-reset"];
const LIFECYCLES: readonly EvaluationEnvironmentLifecycle[] = ["connected", "ephemeral", "persistent"];
const TOOL_MODES: readonly EvaluationToolMode[] = ["real", "disabled", "mock", "simulation", "replay"];
const TOOL_EFFECTS: readonly EvaluationToolEffect[] = ["read", "write", "irreversible"];
const RETENTION_MODES: readonly EvaluationEnvironmentRetention["mode"][] = ["destroy-on-completion", "destroy-after-ttl", "retain-on-failure"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const INLINE_SECRET_PATTERNS: RegExp[] = [
  /:\/\/[^/\s:@]+(?::[^/\s@]*)?@/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}/,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/i,
];

function assertNoInlineSecrets(value: unknown, path = ""): void {
  if (typeof value === "string") {
    if (INLINE_SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
      throw new EvaluationEnvironmentError(
        "ENVIRONMENT_UNSAFE_VALUE",
        `portable environment definitions must not contain inline credentials at "${path || "value"}"`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoInlineSecrets(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    assertNoInlineSecrets(nested, path ? `${path}.${key}` : key);
  }
}

function assertNoForbiddenKeys(value: unknown, path = ""): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenKeys(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    const next = path ? `${path}.${key}` : key;
    if (FORBIDDEN_KEY_PATTERN.test(key)) {
      throw new EvaluationEnvironmentError(
        "ENVIRONMENT_UNSAFE_FIELD",
        `portable environment definitions must not contain credential or executable field "${next}"`,
      );
    }
    assertNoForbiddenKeys(nested, next);
  }
}

function assertPortableDefinitionSafe(value: unknown): void {
  assertNoForbiddenKeys(value);
  assertNoInlineSecrets(value);
}

function assertJsonValue(value: unknown, path: string): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${path} must be a finite number`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonValue(item, `${path}[${index}]`));
    return;
  }
  if (isRecord(value)) {
    for (const [key, nested] of Object.entries(value)) assertJsonValue(nested, `${path}.${key}`);
    return;
  }
  throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${path} must be JSON serializable`);
}

function requiredString(value: unknown, label: string, pattern?: RegExp): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} is required`);
  if (pattern && !pattern.test(text)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} has an invalid format`);
  return text;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must be a string`);
  const text = value.trim();
  if (!text) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must not be empty`);
  return text;
}

function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must be an array`);
  const out = [...new Set(value.map((item) => {
    if (typeof item !== "string" || !item.trim()) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must contain non-empty strings`);
    return item.trim();
  }))].sort();
  return out.length ? out : undefined;
}

function optionalNumber(value: unknown, label: string, options: { integer?: boolean; positive?: boolean; allowZero?: boolean } = {}): number | undefined {
  if (value === undefined || value === null) return undefined;
  const num = Number(value);
  if (!Number.isFinite(num)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must be a finite number`);
  if (options.integer && !Number.isInteger(num)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must be an integer`);
  if (options.positive && num <= 0) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must be > 0`);
  if (options.allowZero === false && num < 0) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must be >= 0`);
  if (num < 0) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `${label} must be >= 0`);
  return num;
}

function normalizeAdapter(raw: unknown): EvaluationEnvironmentAdapter {
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "adapter is required");
  const allowed = new Set(["id", "capabilities"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown adapter field "${key}"`);
  }
  const adapter: EvaluationEnvironmentAdapter = {
    id: requiredString(raw.id, "adapter.id", ADAPTER_PATTERN),
  };
  const capabilities = optionalStringArray(raw.capabilities, "adapter.capabilities");
  if (capabilities?.length) adapter.capabilities = capabilities;
  return adapter;
}

function normalizeToolPolicy(raw: unknown, index: number): EvaluationToolPolicy {
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.tools[${index}] must be an object`);
  const allowed = new Set(["name", "mode", "required", "connectionRef", "allowedTools", "fixtureRef", "effect", "approvedForTest"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown tool policy field "${key}"`);
  }
  const name = requiredString(raw.name, `policy.tools[${index}].name`);
  const mode = String(raw.mode ?? "").trim() as EvaluationToolMode;
  if (!TOOL_MODES.includes(mode)) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.tools[${index}].mode must be one of ${TOOL_MODES.join(", ")}`);
  }
  const connectionRef = optionalString(raw.connectionRef, `policy.tools[${index}].connectionRef`);
  if (mode === "real" && !connectionRef) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.tools[${index}] with mode "real" requires connectionRef`);
  }
  if (mode !== "real" && connectionRef) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.tools[${index}] may only set connectionRef in "real" mode`);
  }
  const effect = raw.effect === undefined ? undefined : String(raw.effect).trim() as EvaluationToolEffect;
  if (effect !== undefined && !TOOL_EFFECTS.includes(effect)) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.tools[${index}].effect must be one of ${TOOL_EFFECTS.join(", ")}`);
  }
  const allowedTools = optionalStringArray(raw.allowedTools, `policy.tools[${index}].allowedTools`);
  const fixtureRef = optionalString(raw.fixtureRef, `policy.tools[${index}].fixtureRef`);
  const tool: EvaluationToolPolicy = {
    name,
    mode,
    ...(raw.required === true ? { required: true } : {}),
    ...(connectionRef ? { connectionRef } : {}),
    ...(allowedTools?.length ? { allowedTools } : {}),
    ...(fixtureRef ? { fixtureRef } : {}),
    ...(effect ? { effect } : {}),
    ...(raw.approvedForTest === true ? { approvedForTest: true } : {}),
  };
  if (raw.required !== undefined && typeof raw.required !== "boolean") {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.tools[${index}].required must be a boolean`);
  }
  if (raw.approvedForTest !== undefined && typeof raw.approvedForTest !== "boolean") {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.tools[${index}].approvedForTest must be a boolean`);
  }
  return tool;
}

function normalizePolicy(raw: unknown): EvaluationEnvironmentPolicy | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "policy must be an object");
  const allowed = new Set(["network", "allowedDestinations", "isolation", "tools", "connections"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown policy field "${key}"`);
  }
  const policy: EvaluationEnvironmentPolicy = {};
  if (raw.network !== undefined) {
    if (raw.network !== "none" && raw.network !== "approved-only") {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "policy.network must be none or approved-only");
    }
    policy.network = raw.network;
  }
  const allowedDestinations = optionalStringArray(raw.allowedDestinations, "policy.allowedDestinations");
  if (allowedDestinations?.length) policy.allowedDestinations = allowedDestinations;
  if (raw.isolation !== undefined) {
    if (raw.isolation !== "container" && raw.isolation !== "namespace" && raw.isolation !== "session") {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "policy.isolation must be container, namespace or session");
    }
    policy.isolation = raw.isolation;
  }
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "policy.tools must be an array");
    const tools = raw.tools.map((item, index) => normalizeToolPolicy(item, index));
    const names = new Set<string>();
    for (const tool of tools) {
      if (names.has(tool.name)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `duplicate tool policy for ${tool.name}`);
      names.add(tool.name);
    }
    policy.tools = tools.sort((a, b) => a.name.localeCompare(b.name));
  }
  if (raw.connections !== undefined) {
    if (!Array.isArray(raw.connections)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "policy.connections must be an array");
    const bindings = raw.connections.map((item, index) => normalizeConnectionBinding(item, index));
    const names = new Set<string>();
    for (const binding of bindings) {
      if (names.has(binding.requirement)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `duplicate connection binding for requirement ${binding.requirement}`);
      names.add(binding.requirement);
    }
    policy.connections = bindings.sort((a, b) => a.requirement.localeCompare(b.requirement));
  }
  return Object.keys(policy).length ? policy : undefined;
}

function normalizeConnectionBinding(raw: unknown, index: number): EvaluationConnectionBinding {
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.connections[${index}] must be an object`);
  const allowed = new Set(["requirement", "connectionRef", "allowedTools", "scopes", "effect", "approvedForTest"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown connection binding field "${key}"`);
  }
  const requirement = requiredString(raw.requirement, `policy.connections[${index}].requirement`);
  const connectionRef = requiredString(raw.connectionRef, `policy.connections[${index}].connectionRef`, ID_PATTERN);
  const allowedTools = optionalStringArray(raw.allowedTools, `policy.connections[${index}].allowedTools`);
  const scopes = optionalStringArray(raw.scopes, `policy.connections[${index}].scopes`);
  const effect = raw.effect === undefined ? undefined : String(raw.effect).trim() as EvaluationToolEffect;
  if (effect !== undefined && !TOOL_EFFECTS.includes(effect)) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.connections[${index}].effect must be one of ${TOOL_EFFECTS.join(", ")}`);
  }
  if (raw.approvedForTest !== undefined && typeof raw.approvedForTest !== "boolean") {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.connections[${index}].approvedForTest must be a boolean`);
  }
  if ((effect === "write" || effect === "irreversible") && raw.approvedForTest !== true) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `policy.connections[${index}] with ${effect} effects requires approvedForTest: true`);
  }
  return {
    requirement,
    connectionRef,
    ...(allowedTools?.length ? { allowedTools } : {}),
    ...(scopes?.length ? { scopes } : {}),
    ...(effect ? { effect } : {}),
    ...(raw.approvedForTest === true ? { approvedForTest: true } : {}),
  };
}

function normalizeResourceLimits(raw: unknown): EvaluationEnvironmentResourceLimits | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "resourceLimits must be an object");
  const allowed = new Set(["cpu", "memoryMb", "diskMb", "pids", "timeoutSeconds", "maxCostUsd"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown resourceLimits field "${key}"`);
  }
  const limits: EvaluationEnvironmentResourceLimits = {};
  const cpu = optionalNumber(raw.cpu, "resourceLimits.cpu", { positive: true });
  if (cpu !== undefined) limits.cpu = cpu;
  for (const key of ["memoryMb", "diskMb", "pids", "timeoutSeconds"] as const) {
    const value = optionalNumber(raw[key], `resourceLimits.${key}`, { integer: true, positive: true });
    if (value !== undefined) limits[key] = value;
  }
  const maxCostUsd = optionalNumber(raw.maxCostUsd, "resourceLimits.maxCostUsd");
  if (maxCostUsd !== undefined) limits.maxCostUsd = maxCostUsd;
  return Object.keys(limits).length ? limits : undefined;
}

function normalizeRetention(raw: unknown): EvaluationEnvironmentRetention | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "retention must be an object");
  const allowed = new Set(["mode", "ttlSeconds"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown retention field "${key}"`);
  }
  const mode = String(raw.mode ?? "").trim() as EvaluationEnvironmentRetention["mode"];
  if (!RETENTION_MODES.includes(mode)) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `retention.mode must be one of ${RETENTION_MODES.join(", ")}`);
  }
  const ttlSeconds = optionalNumber(raw.ttlSeconds, "retention.ttlSeconds", { integer: true, positive: true });
  if (mode === "destroy-after-ttl" && ttlSeconds === undefined) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "retention.ttlSeconds is required for destroy-after-ttl");
  }
  return {
    mode,
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
  };
}

export interface NormalizeEnvironmentOptions {
  workspaceId?: string;
}

export function normalizeEvaluationEnvironmentDefinition(
  raw: unknown,
  options: NormalizeEnvironmentOptions = {},
): EvaluationEnvironmentDefinition {
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "evaluation environment definition must be an object");
  assertPortableDefinitionSafe(raw);
  for (const key of Object.keys(raw)) {
    if (!DEFINITION_KEYS.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown evaluation environment field "${key}"`);
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== EVALUATION_ENVIRONMENT_SCHEMA_VERSION) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `schemaVersion must be "${EVALUATION_ENVIRONMENT_SCHEMA_VERSION}"`);
  }
  const id = requiredString(raw.id, "id", ID_PATTERN);
  const name = requiredString(raw.name, "name");
  const workspaceId = requiredString(
    options.workspaceId ?? raw.workspaceId ?? defaultWorkspaceId(),
    "workspaceId",
    WORKSPACE_PATTERN,
  );
  if (raw.workspaceId !== undefined && String(raw.workspaceId).trim() !== workspaceId) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_WORKSPACE_MISMATCH", `environment workspace ${String(raw.workspaceId)} does not match ${workspaceId}`);
  }
  const lifecycle = String(raw.lifecycle ?? "").trim() as EvaluationEnvironmentLifecycle;
  if (!LIFECYCLES.includes(lifecycle)) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `lifecycle must be one of ${LIFECYCLES.join(", ")}`);
  }
  const adapter = normalizeAdapter(raw.adapter);
  const runtimeRef = optionalString(raw.runtimeRef, "runtimeRef");
  const runtimeDigest = optionalString(raw.runtimeDigest, "runtimeDigest");
  const connectionRef = optionalString(raw.connectionRef, "connectionRef");
  if (raw.testOnly !== undefined && typeof raw.testOnly !== "boolean") {
    throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "testOnly must be a boolean");
  }
  let reset: { mode: EnvironmentResetMode } | undefined;
  if (raw.reset !== undefined) {
    if (!isRecord(raw.reset)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "reset must be an object");
    for (const key of Object.keys(raw.reset)) {
      if (key !== "mode") throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown reset field "${key}"`);
    }
    const mode = String(raw.reset.mode ?? "").trim() as EnvironmentResetMode;
    if (!RESET_MODES.includes(mode)) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `reset.mode must be one of ${RESET_MODES.join(", ")}`);
    }
    reset = { mode };
  }

  if (lifecycle === "connected") {
    if (!connectionRef) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "connected environments require connectionRef");
    if (runtimeRef || runtimeDigest) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "connected environments must not declare runtime provisioning fields");
    }
    if (reset && reset.mode !== "none") {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "connected environments cannot request reset");
    }
    if (raw.testOnly === true) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "testOnly registration applies only to persistent evaluation servers");
    }
  } else if (lifecycle === "ephemeral") {
    if (!runtimeRef || !runtimeDigest) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "ephemeral environments require runtimeRef and runtimeDigest");
    }
    if (connectionRef) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "ephemeral environments must not reuse an existing connectionRef");
    }
    if (raw.testOnly === true) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "testOnly registration applies only to persistent evaluation servers");
    }
    if (reset && reset.mode !== "none" && reset.mode !== "fresh") {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "ephemeral environments cannot use verified-reset reuse");
    }
  } else {
    if (raw.testOnly !== true) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "persistent environments require explicit testOnly: true registration");
    }
    if (!reset || reset.mode !== "verified-reset") {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "persistent environments require reset.mode \"verified-reset\"");
    }
    if (!runtimeRef && !connectionRef) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "persistent environments require runtimeRef or connectionRef");
    }
    if (runtimeRef && !runtimeDigest) {
      throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "persistent runtimeRef requires an immutable runtimeDigest pin");
    }
  }

  const policy = normalizePolicy(raw.policy);
  const resourceLimits = normalizeResourceLimits(raw.resourceLimits);
  const retention = normalizeRetention(raw.retention);
  const tags = optionalStringArray(raw.tags, "tags");
  let metadata: JsonObject | undefined;
  if (raw.metadata !== undefined) {
    if (!isRecord(raw.metadata)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "metadata must be an object");
    assertJsonValue(raw.metadata, "metadata");
    metadata = raw.metadata as JsonObject;
  }
  const description = optionalString(raw.description, "description");

  const definition: EvaluationEnvironmentDefinition = {
    schemaVersion: EVALUATION_ENVIRONMENT_SCHEMA_VERSION,
    id,
    name,
    ...(description ? { description } : {}),
    workspaceId,
    lifecycle,
    adapter,
    ...(runtimeRef ? { runtimeRef } : {}),
    ...(runtimeDigest ? { runtimeDigest } : {}),
    ...(connectionRef ? { connectionRef } : {}),
    ...(raw.testOnly === true ? { testOnly: true } : {}),
    ...(reset ? { reset } : {}),
    ...(policy ? { policy } : {}),
    ...(resourceLimits ? { resourceLimits } : {}),
    ...(retention ? { retention } : {}),
    ...(tags?.length ? { tags } : {}),
    ...(metadata ? { metadata } : {}),
  };
  return definition;
}

export function evaluationEnvironmentContentHash(definition: EvaluationEnvironmentDefinition): string {
  const normalized = normalizeEvaluationEnvironmentDefinition(definition);
  return sha256Json(normalized as unknown as JsonValue);
}

export function normalizeRegressionPlanEnvironmentRef(raw: unknown): RegressionPlanEnvironmentRef | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "plan environment reference must be an object");
  const allowed = new Set(["id", "revision", "runnerId"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", `unknown plan environment field "${key}"`);
  }
  const id = requiredString(raw.id, "environment.id", ID_PATTERN);
  const ref: RegressionPlanEnvironmentRef = { id };
  if (raw.revision !== undefined) {
    const revision = Number(raw.revision);
    if (!Number.isInteger(revision) || revision < 1) throw new EvaluationEnvironmentError("ENVIRONMENT_INVALID", "environment.revision must be a positive integer");
    ref.revision = revision;
  }
  const runnerId = optionalString(raw.runnerId, "environment.runnerId");
  if (runnerId) ref.runnerId = runnerId;
  return ref;
}

const BINDING_KEYS = new Set([
  "schemaVersion",
  "environmentId",
  "environmentRevision",
  "runnerId",
  "adapter",
  "imageDigest",
  "runtimeRef",
  "secretRefs",
  "credentialRefs",
  "providerConnectionRef",
  "agentId",
  "persistentServerId",
  "connectionRef",
  "connectionMappings",
  "workdir",
  "approved",
]);

export function normalizeHostBinding(raw: unknown): EvaluationEnvironmentHostBinding {
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", "host binding must be an object");
  assertNoForbiddenKeys(raw);
  for (const key of Object.keys(raw)) {
    if (!BINDING_KEYS.has(key)) throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", `unknown host binding field "${key}"`);
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== ENVIRONMENT_HOST_BINDING_SCHEMA_VERSION) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", `schemaVersion must be "${ENVIRONMENT_HOST_BINDING_SCHEMA_VERSION}"`);
  }
  const environmentId = requiredString(raw.environmentId, "environmentId", ID_PATTERN);
  const runnerId = requiredString(raw.runnerId, "runnerId");
  const binding: EvaluationEnvironmentHostBinding = {
    schemaVersion: ENVIRONMENT_HOST_BINDING_SCHEMA_VERSION,
    environmentId,
    runnerId,
  };
  if (raw.environmentRevision !== undefined) {
    const revision = Number(raw.environmentRevision);
    if (!Number.isInteger(revision) || revision < 1) throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", "environmentRevision must be a positive integer");
    binding.environmentRevision = revision;
  }
  const adapter = optionalString(raw.adapter, "adapter");
  if (adapter) binding.adapter = adapter;
  const imageDigest = optionalString(raw.imageDigest, "imageDigest");
  if (imageDigest) binding.imageDigest = imageDigest;
  const runtimeRef = optionalString(raw.runtimeRef, "runtimeRef");
  if (runtimeRef) binding.runtimeRef = runtimeRef;
  const secretRefs = optionalStringArray(raw.secretRefs, "secretRefs");
  if (secretRefs?.length) {
    for (const secretRef of secretRefs) {
      if (INLINE_SECRET_PATTERNS.some((pattern) => pattern.test(secretRef)) || /\s/.test(secretRef) || secretRef.length > 512) {
        throw new EvaluationEnvironmentError(
          "ENVIRONMENT_BINDING_UNSAFE",
          "host bindings must store secret references only, not secret values",
        );
      }
    }
    binding.secretRefs = secretRefs;
  }
  if (raw.credentialRefs !== undefined) {
    if (!isRecord(raw.credentialRefs)) throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", "credentialRefs must be an object mapping slot names to secret references");
    const refs: Record<string, string> = {};
    for (const [slot, ref] of Object.entries(raw.credentialRefs)) {
      if (!slot.trim() || typeof ref !== "string" || !ref.trim()) {
        throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", "credentialRefs must map credential slot names to non-empty secret references");
      }
      if (INLINE_SECRET_PATTERNS.some((pattern) => pattern.test(ref)) || /\s/.test(ref) || ref.length > 512) {
        throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_UNSAFE", "credentialRefs must store secret references only, not secret values");
      }
      refs[slot.trim()] = ref.trim();
    }
    if (Object.keys(refs).length) binding.credentialRefs = refs;
  }
  const providerConnectionRef = optionalString(raw.providerConnectionRef, "providerConnectionRef");
  if (providerConnectionRef) binding.providerConnectionRef = providerConnectionRef;
  const agentId = optionalString(raw.agentId, "agentId");
  if (agentId) binding.agentId = agentId;
  const persistentServerId = optionalString(raw.persistentServerId, "persistentServerId");
  if (persistentServerId) binding.persistentServerId = persistentServerId;
  const connectionRef = optionalString(raw.connectionRef, "connectionRef");
  if (connectionRef) binding.connectionRef = connectionRef;
  if (raw.connectionMappings !== undefined) {
    if (!isRecord(raw.connectionMappings)) throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", "connectionMappings must be an object");
    const mappings: Record<string, string> = {};
    for (const [requirement, connectionId] of Object.entries(raw.connectionMappings)) {
      if (!requirement.trim() || typeof connectionId !== "string" || !ID_PATTERN.test(connectionId.trim())) {
        throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", "connectionMappings must map requirement names to valid connection ids");
      }
      mappings[requirement.trim()] = connectionId.trim();
    }
    if (Object.keys(mappings).length) binding.connectionMappings = mappings;
  }
  const workdir = optionalString(raw.workdir, "workdir");
  if (workdir) binding.workdir = workdir;
  if (raw.approved !== undefined) {
    if (typeof raw.approved !== "boolean") throw new EvaluationEnvironmentError("ENVIRONMENT_BINDING_INVALID", "approved must be a boolean");
    binding.approved = raw.approved;
  }
  return binding;
}

function normalizeHostCapability(raw: unknown, index: number): EvaluationHostCapability {
  if (!isRecord(raw)) throw new EvaluationEnvironmentError("ENVIRONMENT_CAPABILITY_INVALID", `host capability[${index}] must be an object`);
  const runnerId = requiredString(raw.runnerId, `host capability[${index}].runnerId`);
  const placement = String(raw.placement ?? "").trim() as RunnerPlacement;
  if (placement !== "local" && placement !== "private" && placement !== "managed") {
    throw new EvaluationEnvironmentError("ENVIRONMENT_CAPABILITY_INVALID", `host capability[${index}].placement must be local, private or managed`);
  }
  if (!Array.isArray(raw.lifecycles)) throw new EvaluationEnvironmentError("ENVIRONMENT_CAPABILITY_INVALID", `host capability[${index}].lifecycles must be an array`);
  const lifecycles = [...new Set(raw.lifecycles.map(String))] as EvaluationEnvironmentLifecycle[];
  for (const lifecycle of lifecycles) {
    if (!LIFECYCLES.includes(lifecycle)) throw new EvaluationEnvironmentError("ENVIRONMENT_CAPABILITY_INVALID", `unsupported lifecycle ${lifecycle}`);
  }
  if (!Array.isArray(raw.adapters)) throw new EvaluationEnvironmentError("ENVIRONMENT_CAPABILITY_INVALID", `host capability[${index}].adapters must be an array`);
  const adapters = [...new Set(raw.adapters.map(String))];
  const workspaceId = optionalString(raw.workspaceId, `host capability[${index}].workspaceId`);
  const capabilities = optionalStringArray(raw.capabilities, `host capability[${index}].capabilities`);
  const resetModes = raw.resetModes === undefined ? undefined : optionalStringArray(raw.resetModes, `host capability[${index}].resetModes`) as EnvironmentResetMode[] | undefined;
  if (resetModes) {
    for (const mode of resetModes) {
      if (!RESET_MODES.includes(mode)) throw new EvaluationEnvironmentError("ENVIRONMENT_CAPABILITY_INVALID", `unsupported reset mode ${mode}`);
    }
  }
  const approvedImages = optionalStringArray(raw.approvedImages, `host capability[${index}].approvedImages`);
  const approvedRuntimeRefs = optionalStringArray(raw.approvedRuntimeRefs, `host capability[${index}].approvedRuntimeRefs`);
  const postgresImage = optionalString(raw.postgresImage, `host capability[${index}].postgresImage`);
  const postgresImageDigest = optionalString(raw.postgresImageDigest, `host capability[${index}].postgresImageDigest`);
  if (postgresImageDigest !== undefined && !/^sha256:[a-f0-9]{8,64}$/i.test(postgresImageDigest)) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_CAPABILITY_INVALID", `host capability[${index}].postgresImageDigest must be an immutable sha256 digest`);
  }
  const approvedConnections = optionalStringArray(raw.approvedConnections, `host capability[${index}].approvedConnections`);
  const availableSecretRefs = optionalStringArray(raw.availableSecretRefs, `host capability[${index}].availableSecretRefs`);
  const maxConcurrency = optionalNumber(raw.maxConcurrency, `host capability[${index}].maxConcurrency`, { integer: true, positive: true });
  const estimatedCostPerExecutionUsd = optionalNumber(raw.estimatedCostPerExecutionUsd, `host capability[${index}].estimatedCostPerExecutionUsd`);
  const capability: EvaluationHostCapability = {
    runnerId,
    placement,
    ...(workspaceId ? { workspaceId } : {}),
    lifecycles,
    adapters,
    ...(capabilities?.length ? { capabilities } : {}),
    available: raw.available === true,
    ...(resetModes?.length ? { resetModes } : {}),
    ...(approvedImages?.length ? { approvedImages } : {}),
    ...(approvedRuntimeRefs?.length ? { approvedRuntimeRefs } : {}),
    ...(postgresImage ? { postgresImage } : {}),
    ...(postgresImageDigest ? { postgresImageDigest } : {}),
    ...(approvedConnections?.length ? { approvedConnections } : {}),
    ...(availableSecretRefs?.length ? { availableSecretRefs } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(estimatedCostPerExecutionUsd !== undefined ? { estimatedCostPerExecutionUsd } : {}),
  };
  return capability;
}

function workspaceScoped<T extends { workspaceId?: string }>(items: T[] | undefined, workspaceId: string): T[] {
  return (items ?? []).filter((item) => !item.workspaceId || item.workspaceId === workspaceId);
}

export function normalizeHostCapabilities(raw: unknown): EvaluationHostCapability[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, index) => normalizeHostCapability(item, index));
}

export function normalizeHostBindings(raw: unknown): EvaluationEnvironmentHostBinding[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => normalizeHostBinding(item));
}

export function hostCapabilitiesFile(): string {
  return process.env.EVALS_HOST_CAPABILITIES_FILE ?? join(process.cwd(), ".runtime", "host-capabilities.json");
}

export function hostBindingsFile(): string {
  return process.env.EVALS_HOST_BINDINGS_FILE ?? join(process.cwd(), ".runtime", "host-bindings.json");
}

export async function loadHostCapabilities(path = hostCapabilitiesFile()): Promise<EvaluationHostCapability[]> {
  try {
    const parsed = JSON.parse(await readFile(resolve(path), "utf8")) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.capabilities) ? parsed.capabilities : [];
    return normalizeHostCapabilities(list);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

export async function loadHostBindings(path = hostBindingsFile()): Promise<EvaluationEnvironmentHostBinding[]> {
  try {
    const parsed = JSON.parse(await readFile(resolve(path), "utf8")) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.bindings) ? parsed.bindings : [];
    return normalizeHostBindings(list);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

export interface SaveEvaluationEnvironmentOptions {
  actor?: string;
  note?: string;
  now?: string;
  workspaceId?: string;
  status?: EvaluationEnvironmentStatus;
  /** Optimistic concurrency guard: fail when latest revision differs. */
  expectedRevision?: number;
}

export async function saveEvaluationEnvironment(
  store: EvalStore,
  rawInput: unknown,
  options: SaveEvaluationEnvironmentOptions = {},
): Promise<{ record: EvaluationEnvironmentRecord; createdRevision: boolean }> {
  const raw = isRecord(rawInput) && isRecord(rawInput.definition) ? rawInput.definition : rawInput;
  const rawWorkspace = isRecord(raw) && typeof raw.workspaceId === "string" ? raw.workspaceId.trim() : undefined;
  const workspaceId = options.workspaceId ?? rawWorkspace ?? defaultWorkspaceId();
  const definition = normalizeEvaluationEnvironmentDefinition(raw, { workspaceId });
  const contentHash = evaluationEnvironmentContentHash(definition);
  const latest = await store.getEvaluationEnvironment(definition.id);
  if (latest && latest.workspaceId !== definition.workspaceId) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_WORKSPACE_MISMATCH", `environment ${definition.id} belongs to another workspace`);
  }
  if (latest?.status === "archived") {
    throw new EvaluationEnvironmentError("ENVIRONMENT_ARCHIVED", `environment ${definition.id} is archived; create a new environment id to replace it`);
  }
  if (options.expectedRevision !== undefined && (latest?.revision ?? 0) !== options.expectedRevision) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_REVISION_CONFLICT", `environment ${definition.id} revision conflict: expected ${options.expectedRevision}, latest is ${latest?.revision ?? 0}`);
  }
  if (latest && latest.contentHash === contentHash && (options.status === undefined || options.status === latest.status)) {
    return { record: latest, createdRevision: false };
  }
  const now = options.now ?? new Date().toISOString();
  const record: EvaluationEnvironmentRecord = {
    id: definition.id,
    revision: (latest?.revision ?? 0) + 1,
    contentHash,
    status: options.status ?? latest?.status ?? "published",
    workspaceId: definition.workspaceId,
    definition,
    createdAt: latest?.createdAt ?? now,
    updatedAt: now,
    ...(options.actor ? { createdBy: options.actor } : latest?.createdBy ? { createdBy: latest.createdBy } : {}),
    ...(options.note ? { note: options.note } : {}),
  };
  await store.saveEvaluationEnvironment(record);
  return { record, createdRevision: true };
}

export async function archiveEvaluationEnvironment(
  store: EvalStore,
  environmentId: string,
  options: { actor?: string; reason?: string; now?: string; workspaceId?: string } = {},
): Promise<EvaluationEnvironmentRecord> {
  const latest = await store.getEvaluationEnvironment(environmentId);
  if (!latest) throw new EvaluationEnvironmentError("ENVIRONMENT_NOT_FOUND", `evaluation environment not found: ${environmentId}`);
  if (options.workspaceId && latest.workspaceId !== options.workspaceId) {
    throw new EvaluationEnvironmentError("ENVIRONMENT_WORKSPACE_MISMATCH", `environment ${environmentId} belongs to another workspace`);
  }
  if (latest.status === "archived") return latest;
  const now = options.now ?? new Date().toISOString();
  const archived: EvaluationEnvironmentRecord = {
    ...latest,
    revision: latest.revision + 1,
    status: "archived",
    updatedAt: now,
    archivedAt: now,
    ...(options.actor ? { createdBy: options.actor } : {}),
    ...(options.reason ? { note: options.reason } : {}),
  };
  await store.saveEvaluationEnvironment(archived);
  return archived;
}

export async function listEvaluationEnvironmentRevisions(
  store: EvalStore,
  environmentId: string,
): Promise<EvaluationEnvironmentRecord[]> {
  return store.listEvaluationEnvironmentRevisions(environmentId);
}

export interface ResolveEnvironmentPreviewInput {
  store: EvalStore;
  plan: RegressionPlan;
  workspaceId: string;
  build: PlatformBuildInfo;
  buildPinned: boolean;
  baselineBuild?: PlatformBuildInfo;
  entries: Array<{ entry: RegressionPlanProfileEntry; profile: StoredAgentProfile }>;
  expectedTrials: number;
  hostCapabilities?: EvaluationHostCapability[];
  hostBindings?: EvaluationEnvironmentHostBinding[];
  costPerExecutionUsd?: number;
}

export interface ResolvedEnvironmentPreview {
  preview: EvaluationEnvironmentPreview;
  blockers: PlanPreviewBlocker[];
  warnings: PlanPreviewBlocker[];
  estimatedCostUsd?: number;
}

function blocker(code: string, message: string, remedy: string, extra: Partial<PlanPreviewBlocker> = {}): PlanPreviewBlocker {
  return { code, message, remedy, ...extra };
}

function describeRunnerCompatibility(
  capability: EvaluationHostCapability,
  definition: EvaluationEnvironmentDefinition,
): PlanPreviewBlocker | undefined {
  if (!capability.lifecycles.includes(definition.lifecycle)) {
    return blocker("lifecycle_unsupported", `runner ${capability.runnerId} does not support lifecycle ${definition.lifecycle}`, "Add a runner that supports this lifecycle or change the environment definition.", { runnerId: capability.runnerId, environmentId: definition.id });
  }
  if (!capability.adapters.includes(definition.adapter.id)) {
    return blocker("adapter_incompatible", `runner ${capability.runnerId} does not support adapter ${definition.adapter.id}`, "Install a compatible adapter or change the environment adapter requirement.", { runnerId: capability.runnerId, environmentId: definition.id });
  }
  const required = definition.adapter.capabilities ?? [];
  const reported = new Set(capability.capabilities ?? []);
  const missing = required.filter((item) => !reported.has(item));
  if (missing.length) {
    return blocker("capability_unsupported", `runner ${capability.runnerId} is missing adapter capabilities: ${missing.join(", ")}`, "Upgrade the runner adapter or remove the unsupported requirement.", { runnerId: capability.runnerId, environmentId: definition.id });
  }
  if (definition.lifecycle === "persistent" && !(capability.resetModes ?? []).includes("verified-reset")) {
    return blocker("reset_unsupported", `runner ${capability.runnerId} cannot verify reset for persistent reuse`, "Attach a runner with verified reset support or use an ephemeral environment.", { runnerId: capability.runnerId, environmentId: definition.id });
  }
  if (definition.lifecycle === "ephemeral" && capability.maxConcurrency !== undefined && capability.maxConcurrency < 1) {
    return blocker("runner_unavailable", `runner ${capability.runnerId} has no capacity`, "Increase runner capacity or select another approved runner.", { runnerId: capability.runnerId, environmentId: definition.id });
  }
  return undefined;
}

function describeRunnerAvailability(
  capability: EvaluationHostCapability,
  definition: EvaluationEnvironmentDefinition,
): PlanPreviewBlocker | undefined {
  if (!capability.available) {
    return blocker("runner_unavailable", `runner ${capability.runnerId} is unavailable`, "Start the runner or select an available approved runner.", { runnerId: capability.runnerId, environmentId: definition.id });
  }
  return describeRunnerCompatibility(capability, definition);
}

function buildToolPolicyPreview(
  definition: EvaluationEnvironmentDefinition,
  profiles: StoredAgentProfile[],
  capability: EvaluationHostCapability | undefined,
  environmentId: string,
): { toolPolicy: EvaluationToolPolicyPreview[]; blockers: PlanPreviewBlocker[] } {
  const blockers: PlanPreviewBlocker[] = [];
  const configured = new Map((definition.policy?.tools ?? []).map((tool) => [tool.name, tool]));
  const requiredRefs = new Set<string>();
  for (const profile of profiles) {
    for (const ref of profile.requires?.toolRefs ?? []) requiredRefs.add(ref);
  }
  for (const tool of definition.policy?.tools ?? []) {
    if (tool.required) requiredRefs.add(tool.name);
  }
  const names = [...new Set([...configured.keys(), ...requiredRefs])].sort();
  const approvedConnections = new Set(capability?.approvedConnections ?? []);
  const policy: EvaluationToolPolicyPreview[] = [];
  for (const name of names) {
    const configuredTool = configured.get(name);
    if (!configuredTool) {
      const message = `required tool ${name} has no approved binding and remains disabled`;
      blockers.push(blocker("required_tool_unbound", message, `Add an explicit tool policy binding for ${name} or remove the requirement from the profile.`, { tool: name, environmentId }));
      policy.push({ name, mode: "disabled", required: true, status: "blocked", blocker: message });
      continue;
    }
    const required = configuredTool.required === true || requiredRefs.has(name);
    const base: EvaluationToolPolicyPreview = {
      name,
      mode: configuredTool.mode,
      required,
      status: "ready",
      ...(configuredTool.connectionRef ? { connectionRef: configuredTool.connectionRef } : {}),
      ...(configuredTool.allowedTools?.length ? { allowedTools: configuredTool.allowedTools } : {}),
      ...(configuredTool.fixtureRef ? { fixtureRef: configuredTool.fixtureRef } : {}),
      ...(configuredTool.effect ? { effect: configuredTool.effect } : {}),
    };
    if (configuredTool.mode === "disabled") {
      if (required) {
        const message = `required tool ${name} is disabled`;
        base.status = "blocked";
        base.blocker = message;
        blockers.push(blocker("required_tool_disabled", message, `Enable an approved test mode for ${name} or remove the requirement.`, { tool: name, environmentId }));
      } else {
        base.status = "disabled";
      }
    } else if (configuredTool.mode === "real") {
      const connectionRef = configuredTool.connectionRef!;
      if (approvedConnections.size === 0 || !approvedConnections.has(connectionRef)) {
        const message = `tool ${name} connection ${connectionRef} is not approved for this workspace and runner`;
        base.status = "blocked";
        base.blocker = message;
        blockers.push(blocker("tool_connection_not_approved", message, `Approve test connection ${connectionRef} on the selected runner or choose another approved connection.`, { tool: name, environmentId }));
      }
      const risky = configuredTool.effect === "write" || configuredTool.effect === "irreversible";
      if (risky && configuredTool.approvedForTest !== true) {
        const message = `tool ${name} requests ${configuredTool.effect} effects without explicit test-only approval`;
        base.status = "blocked";
        base.blocker = message;
        blockers.push(blocker("tool_effect_not_approved", message, `Confirm ${name} is bound to an approved test destination and set approvedForTest with a restricted cleanup policy.`, { tool: name, environmentId }));
      }
    } else if (configuredTool.mode === "replay") {
      if (!configuredTool.fixtureRef) {
        const message = `replay tool ${name} requires a fixtureRef`;
        base.status = "blocked";
        base.blocker = message;
        blockers.push(blocker("tool_fixture_missing", message, `Set fixtureRef for ${name} or choose another explicit mode.`, { tool: name, environmentId }));
      }
    }
    policy.push(base);
  }
  return { toolPolicy: policy, blockers };
}

async function profilePin(
  store: EvalStore,
  profileId: string,
  revision: number | undefined,
): Promise<{ pin?: EvaluationEnvironmentProfilePin; missing?: boolean }> {
  if (revision === undefined) return { pin: { profileId } };
  const profile = await store.getAgentProfile(profileId, revision);
  if (!profile) return { missing: true };
  return { pin: { profileId, revision: profile.revision, contentHash: profile.contentHash } };
}

interface ConnectionDemand {
  key: string;
  requirement?: string;
  connectionId?: string;
  expectedKind?: WorkspaceConnectionKind;
  scopes?: string[];
  allowedTools?: string[];
  effect?: EvaluationToolEffect;
  approvedForTest?: boolean;
  source: string;
}

export async function resolveEnvironmentConnections(input: {
  store: EvalStore;
  definition: EvaluationEnvironmentDefinition;
  profiles: StoredAgentProfile[];
  workspaceId: string;
  capability?: EvaluationHostCapability;
  binding?: EvaluationEnvironmentHostBinding;
  environmentId: string;
}): Promise<{ connections: EvaluationEnvironmentConnectionPreview[]; blockers: PlanPreviewBlocker[] }> {
  const { definition, store, workspaceId, capability, binding, environmentId } = input;
  const blockers: PlanPreviewBlocker[] = [];
  const demands = new Map<string, ConnectionDemand>();
  const pushBlocker = (entry: PlanPreviewBlocker) => {
    if (!blockers.some((existing) => existing.code === entry.code && existing.message === entry.message)) blockers.push(entry);
  };
  const mergeDemand = (demand: ConnectionDemand) => {
    const existing = demands.get(demand.key);
    if (!existing) {
      demands.set(demand.key, demand);
      return;
    }
    if (existing.connectionId && demand.connectionId && existing.connectionId !== demand.connectionId) {
      pushBlocker(blocker(
        "connection_binding_conflict",
        `logical requirement ${demand.requirement ?? demand.key} resolves to multiple connections (${existing.connectionId} via ${existing.source}, ${demand.connectionId} via ${demand.source})`,
        "Select one approved connection for the requirement in the environment policy or host binding.",
        { environmentId },
      ));
    }
    demands.set(demand.key, {
      ...existing,
      ...demand,
      ...(existing.connectionId ? { connectionId: existing.connectionId } : {}),
      scopes: [...new Set([...(existing.scopes ?? []), ...(demand.scopes ?? [])])].sort(),
      allowedTools: [...new Set([...(existing.allowedTools ?? []), ...(demand.allowedTools ?? [])])].sort(),
      effect: existing.effect ?? demand.effect,
      approvedForTest: existing.approvedForTest === true || demand.approvedForTest === true ? true : existing.approvedForTest,
    });
  };

  if (definition.connectionRef) {
    mergeDemand({
      key: `connection:${definition.connectionRef}`,
      connectionId: definition.connectionRef,
      expectedKind: "agent-server",
      source: "environment",
    });
  }
  for (const tool of definition.policy?.tools ?? []) {
    if (tool.mode !== "real" || !tool.connectionRef) continue;
    mergeDemand({
      key: `tool:${tool.name}`,
      connectionId: tool.connectionRef,
      allowedTools: tool.allowedTools,
      effect: tool.effect,
      approvedForTest: tool.approvedForTest,
      source: `policy.tools.${tool.name}`,
    });
  }
  const policyBindings = new Map((definition.policy?.connections ?? []).map((item) => [item.requirement, item]));
  const profileRequirements = new Map<string, { requirement: NonNullable<StoredAgentProfile["requires"]>["connections"] extends Array<infer T> | undefined ? T : never; profileIds: string[] }>();
  for (const profile of input.profiles) {
    for (const requirement of profile.requires?.connections ?? []) {
      const existing = profileRequirements.get(requirement.name);
      if (existing) {
        if (existing.requirement.kind !== requirement.kind) {
          pushBlocker(blocker(
            "connection_requirement_conflict",
            `profiles disagree on the kind for connection requirement ${requirement.name}: ${existing.requirement.kind} vs ${requirement.kind}`,
            "Align the logical requirement declarations across profiles.",
            { environmentId },
          ));
        }
        existing.profileIds.push(profile.id);
      } else {
        profileRequirements.set(requirement.name, { requirement, profileIds: [profile.id] });
      }
    }
  }
  const handledRequirements = new Set<string>();
  for (const [name, entry] of profileRequirements) {
    const requirement = entry.requirement;
    const envBinding = policyBindings.get(name);
    const hostMapping = binding?.connectionMappings?.[name];
    const profileBinding = input.profiles
      .flatMap((profile) => profile.requires?.connectionBindings ?? [])
      .find((item) => item.requirement === name);
    const candidates: Array<{ source: string; id: string }> = [];
    if (envBinding?.connectionRef) candidates.push({ source: "policy.connections", id: envBinding.connectionRef });
    if (hostMapping) candidates.push({ source: "host.connectionMappings", id: hostMapping });
    if (requirement.connectionRef) candidates.push({ source: "profile.requires.connections", id: requirement.connectionRef });
    if (profileBinding?.connectionId) candidates.push({ source: "profile.requires.connectionBindings", id: profileBinding.connectionId });
    const distinct = [...new Set(candidates.map((item) => item.id))];
    if (distinct.length > 1) {
      pushBlocker(blocker(
        "connection_binding_conflict",
        `logical requirement ${name} resolves to multiple connections (${candidates.map((item) => `${item.id} via ${item.source}`).join(", ")})`,
        "Select one approved connection for the requirement in the environment policy or host binding.",
        { environmentId },
      ));
    }
    const chosen = hostMapping ?? envBinding?.connectionRef ?? requirement.connectionRef ?? profileBinding?.connectionId;
    const required = requirement.required !== false;
    if (!chosen && required) {
      pushBlocker(blocker(
        "connection_unbound",
        `profile requirement ${name} has no approved connection binding for environment ${environmentId}`,
        "Map the requirement to an approved workspace connection in the environment policy or host binding.",
        { environmentId },
      ));
      continue;
    }
    if (chosen) {
      mergeDemand({
        key: `requirement:${name}`,
        requirement: name,
        connectionId: chosen,
        expectedKind: requirement.kind,
        scopes: [...(requirement.scopes ?? []), ...(envBinding?.scopes ?? [])],
        allowedTools: [...(requirement.allowedTools ?? []), ...(profileBinding?.allowedTools ?? []), ...(envBinding?.allowedTools ?? [])],
        effect: requirement.effect ?? envBinding?.effect,
        approvedForTest: envBinding?.approvedForTest,
        source: "profile.requires",
      });
      handledRequirements.add(name);
    }
  }
  for (const profileBinding of input.profiles.flatMap((profile) => profile.requires?.connectionBindings ?? [])) {
    if (handledRequirements.has(profileBinding.requirement)) continue;
    const envBinding = policyBindings.get(profileBinding.requirement);
    mergeDemand({
      key: `requirement:${profileBinding.requirement}`,
      requirement: profileBinding.requirement,
      connectionId: envBinding?.connectionRef ?? profileBinding.connectionId,
      allowedTools: [...(profileBinding.allowedTools ?? []), ...(envBinding?.allowedTools ?? [])],
      ...(envBinding?.scopes ? { scopes: envBinding.scopes } : {}),
      ...(envBinding?.effect ? { effect: envBinding.effect } : {}),
      ...(envBinding?.approvedForTest ? { approvedForTest: true } : {}),
      source: "profile.requires.connectionBindings",
    });
    handledRequirements.add(profileBinding.requirement);
  }
  for (const envBinding of definition.policy?.connections ?? []) {
    if (handledRequirements.has(envBinding.requirement)) continue;
    mergeDemand({
      key: `requirement:${envBinding.requirement}`,
      requirement: envBinding.requirement,
      connectionId: envBinding.connectionRef,
      scopes: envBinding.scopes,
      allowedTools: envBinding.allowedTools,
      effect: envBinding.effect,
      approvedForTest: envBinding.approvedForTest,
      source: "policy.connections",
    });
  }
  for (const [requirement, connectionId] of Object.entries(binding?.connectionMappings ?? {})) {
    if (handledRequirements.has(requirement) || demands.has(`requirement:${requirement}`)) continue;
    mergeDemand({
      key: `requirement:${requirement}`,
      requirement,
      connectionId,
      source: "host.connectionMappings",
    });
  }
  if (binding?.connectionRef && binding.connectionRef !== definition.connectionRef) {
    mergeDemand({
      key: `connection:${binding.connectionRef}`,
      connectionId: binding.connectionRef,
      source: "host.connectionRef",
    });
  }

  const allowedDestinations = (definition.policy?.allowedDestinations ?? []).map((entry) => entry.toLowerCase());
  const approvedConnections = capability ? new Set(capability.approvedConnections ?? []) : undefined;
  const connections: EvaluationEnvironmentConnectionPreview[] = [];
  const nowMs = Date.now();
  for (const demand of demands.values()) {
    if (!demand.connectionId) continue;
    const entryBlockers: string[] = [];
    const addEntryBlocker = (code: string, message: string, remedy: string) => {
      entryBlockers.push(code);
      pushBlocker(blocker(code, message, remedy, { environmentId }));
    };
    const record = await store.getWorkspaceConnection(demand.connectionId);
    if (!record) {
      addEntryBlocker(
        "connection_not_found",
        `workspace connection ${demand.connectionId} referenced by ${demand.source} does not exist`,
        "Create and verify the approved workspace connection or update the binding.",
      );
      connections.push({
        connectionId: demand.connectionId,
        ...(demand.requirement ? { requirement: demand.requirement } : {}),
        ...(demand.expectedKind ? { kind: demand.expectedKind } : {}),
        status: "missing",
        compatible: false,
        blocker: `connection ${demand.connectionId} not found`,
      });
      continue;
    }
    const entryCodes: string[] = [];
    const addConnectionBlocker = (code: string, message: string, remedy: string) => {
      entryCodes.push(code);
      pushBlocker(blocker(code, message, remedy, {
        environmentId,
        ...(demand.requirement ? { tool: demand.requirement } : {}),
      }));
    };
    const effectiveExpired = record.status === "expired" || (record.expiresAt !== undefined && Date.parse(record.expiresAt) <= nowMs && record.status !== "revoked");
    const effectiveStatus: EvaluationEnvironmentConnectionPreview["status"] = record.status === "revoked"
      ? "revoked"
      : effectiveExpired
        ? "expired"
        : record.status;
    if (record.workspaceId !== workspaceId || record.workspaceId !== definition.workspaceId) {
      addConnectionBlocker(
        "connection_workspace_mismatch",
        `workspace connection ${record.id} belongs to workspace ${record.workspaceId}, not ${workspaceId}`,
        "Bind a connection owned by the active workspace.",
      );
    }
    if (effectiveStatus === "revoked") {
      addConnectionBlocker(
        "connection_revoked",
        `workspace connection ${record.id} is revoked`,
        "Reauthorize the connection or bind a different approved test connection.",
      );
    } else if (effectiveStatus === "expired") {
      addConnectionBlocker(
        "connection_expired",
        `workspace connection ${record.id} is expired`,
        "Reauthorize or rotate the connection and re-run its connection test.",
      );
    } else if (effectiveStatus === "error") {
      addConnectionBlocker(
        "connection_unhealthy",
        `workspace connection ${record.id} is unhealthy: ${record.health.message ?? "last test failed"}`,
        "Repair the credential/destination and re-run the non-mutating connection test.",
      );
    }
    if (approvedConnections && !approvedConnections.has(record.id)) {
      addConnectionBlocker(
        "connection_not_approved",
        `workspace connection ${record.id} is not approved for runner ${capability?.runnerId ?? "(unknown)"}`,
        "Approve the test connection on the selected runner or choose another approved connection.",
      );
    }
    if (demand.expectedKind && record.kind !== demand.expectedKind) {
      addConnectionBlocker(
        "connection_kind_mismatch",
        `workspace connection ${record.id} is kind ${record.kind} but requirement needs ${demand.expectedKind}`,
        "Bind a connection of the required kind.",
      );
    }
    if (record.authType !== "none" && !record.hasSecret) {
      addConnectionBlocker(
        "connection_secret_missing",
        `workspace connection ${record.id} has no stored secret`,
        "Rotate or reauthorize the connection with a valid secret.",
      );
    }
    if (demand.scopes?.length) {
      const granted = new Set(record.scopes ?? []);
      const missing = demand.scopes.filter((scope) => !granted.has(scope));
      if (missing.length) {
        addConnectionBlocker(
          "connection_scope_missing",
          `workspace connection ${record.id} lacks required scopes: ${missing.join(", ")}`,
          "Reauthorize the connection with the required least-privilege scopes and verify them in a connection test.",
        );
      }
    }
    if (demand.allowedTools?.length) {
      if (!record.allowedTools?.length) {
        addConnectionBlocker(
          "connection_tool_scope_missing",
          `workspace connection ${record.id} does not restrict allowed tools; least privilege cannot be proven`,
          "Restrict the connection to the approved tools and re-run its connection test.",
        );
      } else {
        const allowed = new Set(record.allowedTools);
        const denied = demand.allowedTools.filter((tool) => !allowed.has(tool));
        if (denied.length) {
          addConnectionBlocker(
            "connection_tool_not_allowed",
            `workspace connection ${record.id} does not allow tools: ${denied.join(", ")}`,
            "Select only tools allowed on the approved connection.",
          );
        }
      }
    }
    if ((demand.effect === "write" || demand.effect === "irreversible") && demand.approvedForTest !== true) {
      addConnectionBlocker(
        "connection_effect_not_approved",
        `connection ${record.id} requests ${demand.effect} effects without explicit test-only approval`,
        "Confirm the connection targets a test-only account/destination and set approvedForTest with cleanup policy.",
      );
    }
    if (allowedDestinations.length > 0) {
      let host = "";
      try { host = new URL(record.destination).host.toLowerCase(); } catch { host = ""; }
      const destinationAllowed = Boolean(host) && allowedDestinations.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
      if (!destinationAllowed) {
        addConnectionBlocker(
          "connection_destination_not_allowed",
          `workspace connection ${record.id} destination ${host || "(invalid)"} is not in the environment allowedDestinations list`,
          "Use an approved test destination or update the environment allowedDestinations policy.",
        );
      }
    }
    if (record.health.status === "error") {
      addConnectionBlocker(
        "connection_unhealthy",
        `workspace connection ${record.id} failed its last connection test: ${record.health.message ?? "unknown error"}`,
        "Repair the connection and re-run the non-mutating connection test.",
      );
    } else if (record.health.status !== "ok") {
      addConnectionBlocker(
        "connection_not_verified",
        `workspace connection ${record.id} has not passed a non-mutating connection test`,
        "Run the connection test to verify destination, identity, account, tenant, scopes and tool schema before launch.",
      );
    }
    const entryCodesAll = [...new Set([...entryBlockers, ...entryCodes])];
    connections.push({
      connectionId: record.id,
      ...(demand.requirement ? { requirement: demand.requirement } : {}),
      kind: record.kind,
      status: effectiveStatus,
      compatible: entryCodesAll.length === 0,
      owner: record.owner,
      destination: record.destination,
      ...(record.accountId ? { accountId: record.accountId } : {}),
      ...(record.tenantId ? { tenantId: record.tenantId } : {}),
      ...(record.allowedTools?.length ? { allowedTools: record.allowedTools } : {}),
      ...(record.scopes?.length ? { scopes: record.scopes } : {}),
      ...(record.secretRef ? { secretRef: record.secretRef } : {}),
      secretVersion: record.secretVersion,
      configFingerprint: record.configFingerprint,
      ...(record.toolSchemaDigest ? { toolSchemaDigest: record.toolSchemaDigest } : {}),
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      health: record.health,
      ...(entryCodesAll.length ? { blocker: `connection ${record.id}: ${entryCodesAll.join(", ")}` } : {}),
    });
  }
  connections.sort((a, b) => a.connectionId.localeCompare(b.connectionId) || (a.requirement ?? "").localeCompare(b.requirement ?? ""));
  return { connections, blockers };
}

export async function resolveEvaluationEnvironmentPreview(
  input: ResolveEnvironmentPreviewInput,
): Promise<ResolvedEnvironmentPreview> {
  const { plan } = input;
  const reference = plan.environment!;
  const blockers: PlanPreviewBlocker[] = [];
  const warnings: PlanPreviewBlocker[] = [];
  const profiles = input.entries.map((item) => item.profile);
  const candidateProfiles: EvaluationEnvironmentProfilePin[] = input.entries.map(({ profile }) => ({
    profileId: profile.id,
    revision: profile.revision,
    contentHash: profile.contentHash,
  }));
  let baselineProfiles: EvaluationEnvironmentProfilePin[] = [];
  if (plan.comparisonMode === "platform-release") {
    baselineProfiles = candidateProfiles;
  } else {
    for (const { entry } of input.entries) {
      if (entry.baselineProfileRevision === undefined) {
        blockers.push(blocker(
          "baseline_profile_pin_missing",
          `profile ${entry.profileId} has no baselineProfileRevision pin for an environment-backed agent-change comparison`,
          "Set baselineProfileRevision or rely on a pinned baseline before launch.",
          { profileId: entry.profileId, environmentId: reference.id },
        ));
        baselineProfiles.push({ profileId: entry.profileId });
      } else if (entry.baselineProfileRevision === entry.profileRevision) {
        blockers.push(blocker(
          "profile_change_missing",
          `profile ${entry.profileId} compares the same revision ${entry.profileRevision} in both arms`,
          "Set distinct profileRevision and baselineProfileRevision or use platform-release.",
          { profileId: entry.profileId, environmentId: reference.id },
        ));
      } else {
        const resolved = await profilePin(input.store, entry.profileId, entry.baselineProfileRevision);
        if (resolved.missing) {
          blockers.push(blocker(
            "baseline_profile_missing",
            `baseline profile revision not found: ${entry.profileId}@${entry.baselineProfileRevision}`,
            "Publish the baseline profile revision or update the plan.",
            { profileId: entry.profileId, environmentId: reference.id },
          ));
          baselineProfiles.push({ profileId: entry.profileId, revision: entry.baselineProfileRevision });
        } else {
          baselineProfiles.push(resolved.pin!);
        }
      }
    }
  }

  const candidateBuild = input.build;
  const baselineBuild = input.baselineBuild;
  if (plan.comparisonMode === "platform-release") {
    if (!input.buildPinned || !baselineBuild) {
      blockers.push(blocker(
        "build_pin_missing",
        "environment-backed platform-release comparisons require both baseline and candidate build pins",
        "Pin target.baselineBuild and target.build (or pass a candidate build override) before launch.",
        { environmentId: reference.id },
      ));
    } else if (normalizeBuildInfo(baselineBuild).buildId === normalizeBuildInfo(candidateBuild).buildId
      && JSON.stringify(normalizeBuildInfo(baselineBuild)) === JSON.stringify(normalizeBuildInfo(candidateBuild))) {
      blockers.push(blocker(
        "comparison_build_not_distinct",
        "baseline and candidate build pins are identical; the platform-release variable would not change",
        "Pin a distinct candidate build or use agent-change.",
        { environmentId: reference.id },
      ));
    }
  } else {
    if (!input.buildPinned) {
      blockers.push(blocker(
        "build_pin_missing",
        "environment-backed agent-change comparisons require a fixed platform build pin",
        "Pin target.build (or pass a build override) before launch.",
        { environmentId: reference.id },
      ));
    }
    if (baselineBuild && JSON.stringify(normalizeBuildInfo(baselineBuild)) !== JSON.stringify(normalizeBuildInfo(candidateBuild))) {
      blockers.push(blocker(
        "comparison_build_drift",
        "agent-change comparisons must keep the runtime build fixed",
        "Remove target.baselineBuild or pin both arms to the same build.",
        { environmentId: reference.id },
      ));
    }
  }

  const record = await input.store.getEvaluationEnvironment(reference.id, reference.revision);
  if (!record) {
    const latest = await input.store.getEvaluationEnvironment(reference.id);
    const code = latest ? "environment_revision_missing" : "environment_not_found";
    blockers.push(blocker(
      code,
      latest
        ? `evaluation environment ${reference.id} revision ${reference.revision} not found`
        : `evaluation environment not found: ${reference.id}`,
      "Create the environment definition or update the plan reference.",
      { environmentId: reference.id },
    ));
    const preview: EvaluationEnvironmentPreview = {
      reference,
      environmentId: reference.id,
      ...(reference.revision !== undefined ? { environmentRevision: reference.revision } : {}),
      runner: null,
      toolPolicy: [],
      connections: [],
      comparisons: {
        baseline: { ...(baselineBuild ? { build: baselineBuild } : {}), profiles: baselineProfiles },
        candidate: { build: candidateBuild, profiles: candidateProfiles },
      },
      expectedTrials: input.expectedTrials,
      provisioning: false,
      blockers: [...blockers],
      warnings: [...warnings],
    };
    return { preview, blockers, warnings };
  }

  let definition: EvaluationEnvironmentDefinition;
  try {
    definition = normalizeEvaluationEnvironmentDefinition(record.definition, { workspaceId: record.workspaceId });
    const expectedHash = evaluationEnvironmentContentHash(definition);
    if (expectedHash !== record.contentHash) {
      warnings.push(blocker(
        "environment_content_hash_mismatch",
        `environment ${record.id} revision ${record.revision} content hash does not match its definition`,
        "Re-save the environment definition and review the new revision.",
        { environmentId: record.id },
      ));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    blockers.push(blocker("environment_invalid", message, "Fix the environment definition and publish a new revision.", { environmentId: record.id }));
    const preview: EvaluationEnvironmentPreview = {
      reference,
      environmentId: record.id,
      environmentRevision: record.revision,
      ...(record.contentHash ? { contentHash: record.contentHash } : {}),
      name: record.definition?.name,
      workspaceId: record.workspaceId,
      status: record.status,
      runner: null,
      toolPolicy: [],
      connections: [],
      comparisons: {
        baseline: { ...(baselineBuild ? { build: baselineBuild } : {}), profiles: baselineProfiles },
        candidate: { build: candidateBuild, profiles: candidateProfiles },
      },
      expectedTrials: input.expectedTrials,
      provisioning: false,
      blockers: [...blockers],
      warnings: [...warnings],
    };
    return { preview, blockers, warnings };
  }

  const latest = await input.store.getEvaluationEnvironment(record.id);
  if (record.status === "archived" || latest?.status === "archived") {
    blockers.push(blocker(
      "environment_archived",
      `evaluation environment ${record.id} is archived and cannot be allocated`,
      "Create a new environment id and update the plan before launching.",
      { environmentId: record.id },
    ));
  } else if (record.status === "draft" || latest?.status === "draft") {
    blockers.push(blocker(
      "environment_not_published",
      `evaluation environment ${record.id} is still a draft`,
      "Review and publish a revision of the environment before launch.",
      { environmentId: record.id },
    ));
  }
  if (record.workspaceId !== input.workspaceId) {
    blockers.push(blocker(
      "environment_workspace_mismatch",
      `environment ${record.id} belongs to workspace ${record.workspaceId}, not ${input.workspaceId}`,
      "Select an environment owned by the active workspace.",
      { environmentId: record.id },
    ));
  }

  const capabilities = workspaceScoped(input.hostCapabilities, input.workspaceId).slice().sort((a, b) => a.runnerId.localeCompare(b.runnerId));
  const bindingsForEnv = (input.hostBindings ?? []).filter((binding) => binding.environmentId === record.id);
  const revisionBindings = bindingsForEnv.filter((binding) => binding.environmentRevision === undefined || binding.environmentRevision === record.revision);
  let binding: EvaluationEnvironmentHostBinding | undefined;
  if (bindingsForEnv.length > 0 && revisionBindings.length === 0) {
    blockers.push(blocker(
      "host_binding_revision_mismatch",
      `no host binding for environment ${record.id} matches revision ${record.revision}`,
      "Update the local host binding for this environment revision.",
      { environmentId: record.id },
    ));
  } else if (revisionBindings.length > 1) {
    blockers.push(blocker(
      "host_binding_ambiguous",
      `multiple host bindings match environment ${record.id} revision ${record.revision}`,
      "Keep a single host binding per environment revision.",
      { environmentId: record.id },
    ));
  } else {
    binding = revisionBindings[0];
  }
  if (reference.runnerId && binding && binding.runnerId !== reference.runnerId) {
    blockers.push(blocker(
      "host_binding_runner_mismatch",
      `host binding selects runner ${binding.runnerId} but the plan pins runner ${reference.runnerId}`,
      "Align the host binding and plan runner selection; no runner substitution is allowed.",
      { environmentId: record.id, runnerId: reference.runnerId },
    ));
  }

  const requestedRunnerId = reference.runnerId ?? binding?.runnerId;
  let capability: EvaluationHostCapability | undefined;
  let runnerBlockers: PlanPreviewBlocker[] = [];
  if (capabilities.length === 0) {
    runnerBlockers = [blocker("host_capabilities_missing", "no host capabilities are declared for this workspace", "Configure approved host runners and capabilities before preview or launch.", { environmentId: record.id })];
  } else if (requestedRunnerId) {
    const found = capabilities.find((item) => item.runnerId === requestedRunnerId);
    if (!found) {
      runnerBlockers = [blocker("runner_not_found", `runner ${requestedRunnerId} is not declared by this host`, "Register the approved runner or update the plan runner selection.", { environmentId: record.id, runnerId: requestedRunnerId })];
    } else {
      const mismatch = describeRunnerAvailability(found, definition);
      if (mismatch) runnerBlockers = [mismatch];
      else capability = found;
    }
  } else {
    const candidates = capabilities.filter((item) => !describeRunnerCompatibility(item, definition));
    if (candidates.length === 1) {
      const mismatch = describeRunnerAvailability(candidates[0]!, definition);
      if (mismatch) runnerBlockers = [mismatch];
      else capability = candidates[0];
    } else if (candidates.length === 0) {
      const mismatches = capabilities
        .map((item) => describeRunnerCompatibility(item, definition))
        .filter((item): item is PlanPreviewBlocker => Boolean(item));
      runnerBlockers = mismatches.length ? [mismatches[0]!] : [blocker("runner_not_found", "no approved runner supports this environment", "Register an approved compatible runner.", { environmentId: record.id })];
    } else {
      runnerBlockers = [blocker("runner_ambiguous", `multiple approved runners (${candidates.map((item) => item.runnerId).sort().join(", ")}) support this environment`, "Select one runner explicitly in the plan environment reference or host binding.", { environmentId: record.id })];
    }
  }
  blockers.push(...runnerBlockers);

  if (capability) {
    if (definition.lifecycle === "connected") {
      if (!definition.connectionRef || !(capability.approvedConnections ?? []).includes(definition.connectionRef)) {
        blockers.push(blocker(
          "connection_not_approved",
          `connected environment ${definition.id} connection ${definition.connectionRef ?? "(missing)"} is not approved for runner ${capability.runnerId}`,
          "Approve the connection for this runner and workspace; existing connections never imply provisioning permission.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
      if (!plan.target.connectionId || plan.target.connectionId !== definition.connectionRef) {
        blockers.push(blocker(
          "connected_connection_mismatch",
          `plan target must select connection ${definition.connectionRef} for connected environment ${definition.id}`,
          "Set plan.target.connectionId to the environment connectionRef; never deploy a profile or reset a connected server.",
          { environmentId: record.id },
        ));
      }
      if (plan.target.connectionId && plan.target.targetPath) {
        blockers.push(blocker(
          "target_ambiguous",
          "plan target selects both a connection and a target file for a connected environment",
          "Select exactly one target interface.",
          { environmentId: record.id },
        ));
      }
      blockers.push(blocker(
        "connected_controlled_comparison_unverified",
        `connected environment ${definition.id} cannot prove immutable build pins or per-arm isolation for controlled plan comparisons`,
        "Use read-only connected verification for smoke/observation and an ephemeral or persistent evaluation environment for controlled release evidence.",
        { environmentId: record.id },
      ));
    } else {
      if (plan.target.connectionId) {
        blockers.push(blocker(
          "target_environment_conflict",
          `plan target selects connection ${plan.target.connectionId} but environment ${definition.id} is ${definition.lifecycle}`,
          "Remove the connection from the target or use a connected environment; never silently run on a production connection.",
          { environmentId: record.id },
        ));
      }
      if (definition.runtimeDigest && !(capability.approvedImages ?? []).includes(definition.runtimeDigest)) {
        blockers.push(blocker(
          "image_not_approved",
          `runtime digest ${definition.runtimeDigest} is not approved on runner ${capability.runnerId}`,
          "Approve the digest on the host runner or update the environment pin.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
      if (definition.runtimeRef && !(capability.approvedRuntimeRefs ?? []).includes(definition.runtimeRef)) {
        blockers.push(blocker(
          "runtime_not_approved",
          `runtime reference ${definition.runtimeRef} is not approved on runner ${capability.runnerId}`,
          "Approve the runtime reference or update the environment pin.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
      if (definition.connectionRef && !(capability.approvedConnections ?? []).includes(definition.connectionRef)) {
        blockers.push(blocker(
          "connection_not_approved",
          `persistent environment connection ${definition.connectionRef} is not approved on runner ${capability.runnerId}`,
          "Explicitly register and approve the evaluation-only test connection.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
      if (definition.lifecycle === "persistent" && !(capability.resetModes ?? []).includes("verified-reset")) {
        blockers.push(blocker(
          "reset_unsupported",
          `runner ${capability.runnerId} cannot verify reset for persistent environment ${definition.id}`,
          "Use a runner with verified reset support or an ephemeral environment.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
    }
    if (binding) {
      if (binding.adapter && binding.adapter !== definition.adapter.id) {
        blockers.push(blocker(
          "host_binding_adapter_mismatch",
          `host binding adapter ${binding.adapter} does not match environment adapter ${definition.adapter.id}`,
          "Update the local host binding for the environment adapter.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
      if (binding.imageDigest && definition.runtimeDigest && binding.imageDigest !== definition.runtimeDigest) {
        blockers.push(blocker(
          "runtime_pin_mismatch",
          `host binding digest ${binding.imageDigest} does not match environment pin ${definition.runtimeDigest}`,
          "Resolve the approved image digest or update the environment pin with review.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
      if (binding.connectionRef && definition.connectionRef && binding.connectionRef !== definition.connectionRef) {
        blockers.push(blocker(
          "host_binding_connection_mismatch",
          `host binding connection ${binding.connectionRef} does not match environment connection ${definition.connectionRef}`,
          "Align the host binding and environment definition.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
      const availableSecrets = new Set(capability.availableSecretRefs ?? []);
      const referencedSecrets = [...new Set([
        ...(binding.secretRefs ?? []),
        ...Object.values(binding.credentialRefs ?? {}),
      ])];
      for (const secretRef of referencedSecrets) {
        if (!availableSecrets.has(secretRef)) {
          blockers.push(blocker(
            "secret_missing",
            `secret reference ${secretRef} is not available on runner ${capability.runnerId}`,
            "Provision the referenced secret on the host; values never belong in plans or definitions.",
            { environmentId: record.id, runnerId: capability.runnerId },
          ));
        }
      }
      if (binding.providerConnectionRef) {
        if (!(capability.approvedConnections ?? []).includes(binding.providerConnectionRef)) {
          blockers.push(blocker(
            "connection_not_approved",
            `provider connection ${binding.providerConnectionRef} is not approved for runner ${capability.runnerId}`,
            "Approve the provider connection on this runner or choose an approved connection.",
            { environmentId: record.id, runnerId: capability.runnerId },
          ));
        }
        const providerConnection = await input.store.getWorkspaceConnection(binding.providerConnectionRef);
        if (!providerConnection) {
          blockers.push(blocker(
            "provider_connection_missing",
            `provider connection ${binding.providerConnectionRef} does not exist in the workspace`,
            "Create the approved model-provider test connection or update the host binding.",
            { environmentId: record.id },
          ));
        } else if (providerConnection.workspaceId !== input.workspaceId) {
          blockers.push(blocker(
            "provider_connection_workspace_mismatch",
            `provider connection ${binding.providerConnectionRef} belongs to another workspace`,
            "Select a model-provider connection owned by the active workspace.",
            { environmentId: record.id },
          ));
        } else if (providerConnection.kind !== "model-provider") {
          blockers.push(blocker(
            "provider_connection_incompatible",
            `connection ${binding.providerConnectionRef} is ${providerConnection.kind}, not a model-provider connection`,
            "Bind the provider connection reference to a model-provider connection.",
            { environmentId: record.id },
          ));
        } else if (providerConnection.status === "revoked") {
          blockers.push(blocker(
            "provider_connection_revoked",
            `provider connection ${binding.providerConnectionRef} is revoked`,
            "Replace the revoked connection and re-test it before launch.",
            { environmentId: record.id },
          ));
        } else if (providerConnection.status === "expired" || (providerConnection.expiresAt && Date.parse(providerConnection.expiresAt) <= Date.now())) {
          blockers.push(blocker(
            "provider_connection_expired",
            `provider connection ${binding.providerConnectionRef} is expired`,
            "Reauthorise or rotate the provider connection before launch.",
            { environmentId: record.id },
          ));
        } else if (providerConnection.health.status === "error") {
          blockers.push(blocker(
            "provider_connection_unhealthy",
            `provider connection ${binding.providerConnectionRef} failed its last test: ${providerConnection.health.message ?? "unknown error"}`,
            "Run an explicit connection test and fix the provider connection before launch.",
            { environmentId: record.id },
          ));
        } else if (providerConnection.health.status !== "ok") {
          blockers.push(blocker(
            "provider_connection_untested",
            `provider connection ${binding.providerConnectionRef} has not passed a non-mutating connection test`,
            "Run the connection test before launching a run that uses this provider.",
            { environmentId: record.id },
          ));
        }
      }
      if (binding.approved === false) {
        blockers.push(blocker(
          "host_binding_not_approved",
          `host binding for environment ${record.id} is not approved`,
          "Approve the local binding after verifying the destination and test account.",
          { environmentId: record.id, runnerId: capability.runnerId },
        ));
      }
    }
    if (capability.maxConcurrency !== undefined && plan.concurrency > capability.maxConcurrency) {
      blockers.push(blocker(
        "concurrency_limit_exceeded",
        `plan concurrency ${plan.concurrency} exceeds runner ${capability.runnerId} limit ${capability.maxConcurrency}`,
        "Reduce plan concurrency or select a runner with more capacity.",
        { environmentId: record.id, runnerId: capability.runnerId },
      ));
    }
  }

  const toolResult = buildToolPolicyPreview(definition, profiles, capability, record.id);
  blockers.push(...toolResult.blockers);

  const connectionResult = await resolveEnvironmentConnections({
    store: input.store,
    definition,
    profiles,
    workspaceId: input.workspaceId,
    capability,
    binding,
    environmentId: record.id,
  });
  blockers.push(...connectionResult.blockers);

  const estimateRate = input.costPerExecutionUsd ?? capability?.estimatedCostPerExecutionUsd;
  const estimatedCostUsd = estimateRate !== undefined ? input.expectedTrials * estimateRate : undefined;
  if (estimatedCostUsd !== undefined && definition.resourceLimits?.maxCostUsd !== undefined && estimatedCostUsd > definition.resourceLimits.maxCostUsd) {
    blockers.push(blocker(
      "environment_budget_exceeded",
      `estimated cost $${estimatedCostUsd.toFixed(4)} exceeds environment limit $${definition.resourceLimits.maxCostUsd.toFixed(4)}`,
      "Raise the environment cost limit or reduce executions.",
      { environmentId: record.id },
    ));
  }
  if (estimatedCostUsd !== undefined && plan.maxCostUsd !== undefined && estimatedCostUsd > plan.maxCostUsd) {
    blockers.push(blocker(
      "plan_budget_exceeded",
      `estimated cost $${estimatedCostUsd.toFixed(4)} exceeds plan limit $${plan.maxCostUsd.toFixed(4)}`,
      "Raise maxCostUsd or reduce cases/repetitions.",
      { environmentId: record.id },
    ));
  }
  if (plan.comparisonMode === "platform-release" && baselineBuild) {
    const base = normalizeBuildInfo(baselineBuild);
    const candidate = normalizeBuildInfo(candidateBuild);
    if (JSON.stringify(base) !== JSON.stringify(candidate)) {
      // Expected controlled variation, no warning needed.
    }
  }

  const preview: EvaluationEnvironmentPreview = {
    reference,
    environmentId: record.id,
    environmentRevision: record.revision,
    contentHash: record.contentHash,
    name: definition.name,
    workspaceId: record.workspaceId,
    status: record.status,
    lifecycle: definition.lifecycle,
    adapter: definition.adapter,
    runner: capability ? { runnerId: capability.runnerId, placement: capability.placement } : null,
    runtime: {
      ...(definition.runtimeRef ? { runtimeRef: definition.runtimeRef } : {}),
      ...(definition.runtimeDigest ? { runtimeDigest: definition.runtimeDigest } : {}),
      ...(binding?.imageDigest ? { boundDigest: binding.imageDigest } : {}),
    },
    ...(definition.connectionRef ? { connectionRef: definition.connectionRef } : {}),
    ...(definition.reset ? { reset: definition.reset } : {}),
    retention: definition.retention ?? (definition.lifecycle === "ephemeral" ? { mode: "destroy-on-completion" } : undefined),
    ...(definition.resourceLimits ? { resourceLimits: definition.resourceLimits } : {}),
    toolPolicy: toolResult.toolPolicy,
    connections: connectionResult.connections,
    comparisons: {
      baseline: { ...(baselineBuild ? { build: baselineBuild } : {}), profiles: baselineProfiles },
      candidate: { build: candidateBuild, profiles: candidateProfiles },
    },
    expectedTrials: input.expectedTrials,
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    provisioning: false,
    blockers: [...blockers],
    warnings: [...warnings],
  };
  return { preview, blockers, warnings, ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}) };
}
