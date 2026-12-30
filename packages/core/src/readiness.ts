import type {
  AdmissionResult,
  ApprovalPolicyRequirementCriteria,
  DeploymentIdentity,
  EvidenceCapabilityRequirementCriteria,
  JsonObject,
  JsonValue,
  KnowledgeRequirementCriteria,
  PlanBlocker,
  PlanSelection,
  ReadinessBlocker,
  ReadinessResult,
  ReadinessWarning,
  RequirementReadiness,
  RequirementStatus,
  SkippedTaskRecord,
  SuiteRequirement,
  SuiteSpec,
  TargetCapabilities,
  TaskReadiness,
  TaskReadinessBlocker,
  TaskSpec,
  ToolRequirementCriteria,
  UnverifiedReadiness,
} from "@kasitek/evals-contracts";
import { isJsonObject, safeToolObserved, taskRequirementRefs, validateSuiteRequirements } from "@kasitek/evals-contracts";
import { AgentServerClient } from "./agent-server.js";
import { compilePlan, sha256Json } from "./engine.js";
import { SuiteValidationError } from "./errors.js";
import { validateSuite } from "./loader.js";

/** Capabilities exposed by the native Agent Server target adapter. */
export const NATIVE_AGENT_SERVER_CAPABILITIES: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: false,
  approvals: true,
  cost: true,
};

export interface AgentServerConnectionInput {
  id: string;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
}

export interface AgentDeploymentMcpOperation {
  toolName: string;
  exposedName: string;
  inputSchema?: JsonObject;
  risk?: string;
  schemaVerified: boolean;
  detailVerified: boolean;
}

export interface AgentDeploymentTool {
  toolId: string;
  toolVersionId?: string;
  version?: number;
  name: string;
  kind?: string;
  source?: string;
  risk?: string;
  inputSchema?: JsonObject;
  requiredPermissions: string[];
  requiresApproval?: boolean;
  requiresApprovalUnknown?: boolean;
  mcpConnectionId?: string;
  mcpServerName?: string;
  mcpToolName?: string;
  mcpOperations?: AgentDeploymentMcpOperation[];
  mcpOperationsVerified?: boolean;
  connectionId?: string;
  target?: string;
  connectionStatus?: string;
  connectionVerified?: boolean;
  detailVerified: boolean;
  versionVerified: boolean;
  versionBindingUnresolved?: boolean;
  schemaVerified: boolean;
  permissionsVerified: boolean;
  inline?: boolean;
}

export interface AgentDeploymentKnowledge {
  knowledgeBaseId: string;
  name?: string;
  attached: boolean;
  required?: boolean;
  status?: string;
  activeIndexVersion?: number;
  contentRevision?: string;
  documentCount?: number;
  chunkCount?: number;
  detailVerified: boolean;
}

export interface AgentDeploymentApprovalPolicyRow {
  scopeType: string;
  scopeId: string;
  mode: string;
  rules: JsonObject[];
  autoReview?: JsonObject;
  locked?: boolean;
  version?: number;
}

export interface AgentDeploymentResolution {
  resolved: boolean;
  code?: string;
  reason?: string;
}

export interface AgentDeploymentInspection {
  deployment: DeploymentIdentity;
  resolution: AgentDeploymentResolution;
  tools: AgentDeploymentTool[];
  knowledge: AgentDeploymentKnowledge[];
  knowledgeBindingsVerified: boolean;
  approvalPolicies: AgentDeploymentApprovalPolicyRow[];
  approvalPoliciesVerified: boolean;
  configuredApprovalPolicy?: JsonObject;
  configuredApprovalPolicyInvalid?: boolean;
  builtinTools: string[];
  capabilities: TargetCapabilities;
  warnings: ReadinessWarning[];
  unverified: UnverifiedReadiness[];
  limitations: string[];
  observedAt: string;
}

export interface InspectAgentServerDeploymentInput {
  client?: AgentServerClient;
  connection?: AgentServerConnectionInput;
  connectionId?: string;
  agentId: string;
  versionId?: string;
  deploymentId?: string;
  capabilities?: TargetCapabilities;
  observedAt?: string;
}

export interface EvaluateSuiteReadinessInput {
  suite: SuiteSpec;
  suiteVersion?: number;
  targetId: string;
  inspection: AgentDeploymentInspection;
  selection?: PlanSelection;
  capabilities?: TargetCapabilities;
  compileBlockers?: PlanBlocker[];
  observedAt?: string;
}

export interface CheckAgentServerReadinessInput {
  suite: SuiteSpec;
  suiteVersion?: number;
  targetId: string;
  client?: AgentServerClient;
  connection?: AgentServerConnectionInput;
  connectionId?: string;
  agentId: string;
  versionId?: string;
  deploymentId?: string;
  selection?: PlanSelection;
  capabilities?: TargetCapabilities;
  observedAt?: string;
}

export interface AdmitSuiteSelectionInput {
  suite: SuiteSpec;
  readiness: ReadinessResult;
  selection?: PlanSelection;
  allowPartial?: boolean;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0) : [];
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeJsonObject(value: unknown): JsonObject | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    return jsonClone(value) as JsonObject;
  } catch {
    return undefined;
  }
}

function safeJsonArray(value: unknown): JsonObject[] {
  if (!Array.isArray(value)) return [];
  const result: JsonObject[] = [];
  for (const entry of value) {
    const object = safeJsonObject(entry);
    if (object) result.push(object);
  }
  return result;
}

function schemaTypeMatches(requiredType: unknown, actualType: unknown): boolean {
  if (requiredType === undefined) return true;
  const required = Array.isArray(requiredType) ? requiredType.map(String) : [String(requiredType)];
  if (actualType === undefined) return false;
  const actual = Array.isArray(actualType) ? actualType.map(String) : [String(actualType)];
  return required.every((type) => actual.includes(type) || (type === "integer" && actual.includes("number")));
}

function schemaComparisonSupported(schema: JsonObject, depth = 0): boolean {
  if (depth > 12) return false;
  const supported = new Set(["type", "const", "enum", "required", "properties", "title", "description", "$schema", "$id", "default", "examples"]);
  if (Object.keys(schema).some((key) => !supported.has(key))) return false;
  const properties = asObject(schema.properties);
  return !properties || Object.values(properties).every((value) => {
    const property = asObject(value);
    return property !== undefined && schemaComparisonSupported(property as JsonObject, depth + 1);
  });
}

function schemaSatisfies(required: JsonObject, actual: JsonObject, depth = 0): boolean {
  if (depth > 12) return false;
  if (!schemaTypeMatches(required.type, actual.type)) return false;
  if (required.const !== undefined) {
    if (actual.const !== undefined && JSON.stringify(actual.const) !== JSON.stringify(required.const)) return false;
    if (Array.isArray(actual.enum) && !actual.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(required.const))) return false;
  }
  if (Array.isArray(required.enum)) {
    if (Array.isArray(actual.enum)) {
      for (const value of required.enum) {
        if (!actual.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(value))) return false;
      }
    } else if (actual.const !== undefined && !required.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(actual.const))) {
      return false;
    }
  }
  const requiredRequired = Array.isArray(required.required) ? required.required.map(String) : [];
  const actualRequired = Array.isArray(actual.required) ? actual.required.map(String) : [];
  const requiredProperties = asObject(required.properties);
  const actualProperties = asObject(actual.properties);
  for (const name of requiredRequired) {
    if (!requiredProperties || !requiredProperties[name]) {
      // The requirement schema itself has no property definition; only require the actual schema to declare it.
      if (!actualProperties || !actualProperties[name]) return false;
      continue;
    }
    if (!actualProperties || !actualProperties[name]) return false;
    if (!actualRequired.includes(name)) return false;
  }
  if (requiredProperties) {
    for (const [name, requiredProperty] of Object.entries(requiredProperties)) {
      const requiredObject = asObject(requiredProperty);
      if (!requiredObject) continue;
      const actualProperty = asObject(actualProperties?.[name]);
      if (!actualProperty) {
        // An explicitly declared required property must exist in the tool schema.
        if (requiredRequired.includes(name)) return false;
        continue;
      }
      if (!schemaSatisfies(requiredObject as JsonObject, actualProperty as JsonObject, depth + 1)) return false;
    }
  }
  return true;
}

function knowledgeEntryFor(
  inspection: AgentDeploymentInspection,
  knowledgeBaseId: string,
): AgentDeploymentKnowledge | undefined {
  return inspection.knowledge.find((entry) => entry.knowledgeBaseId === knowledgeBaseId);
}

function normalizeModelToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_") || "mcp_tool";
}

function isMcpTool(tool: AgentDeploymentTool): boolean {
  return tool.source === "mcp" || tool.kind === "mcp";
}

function operationsFor(tool: AgentDeploymentTool): AgentDeploymentMcpOperation[] {
  if (!isMcpTool(tool)) return [];
  if (Array.isArray(tool.mcpOperations)) return tool.mcpOperations;
  return [
    {
      toolName: tool.mcpToolName ?? tool.name,
      exposedName: tool.name,
      ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
      ...(tool.risk ? { risk: tool.risk } : {}),
      schemaVerified: tool.schemaVerified,
      detailVerified: tool.detailVerified,
    },
  ];
}

function mcpConnectionMatches(tool: AgentDeploymentTool, mcp: { connectionId?: string; serverName?: string }): boolean {
  if (!isMcpTool(tool)) return false;
  if (mcp.connectionId !== undefined && tool.mcpConnectionId !== mcp.connectionId) return false;
  if (mcp.serverName !== undefined && tool.mcpServerName !== mcp.serverName) return false;
  return true;
}

/** True when an uninspected MCP binding could still satisfy the criteria. */
function mcpPotentiallyMatches(tool: AgentDeploymentTool, mcp: { connectionId?: string; serverName?: string }): boolean {
  if (!isMcpTool(tool)) return false;
  if (mcp.connectionId !== undefined) {
    if (tool.mcpConnectionId !== undefined && tool.mcpConnectionId !== mcp.connectionId) return false;
    if (tool.mcpConnectionId === undefined && tool.connectionVerified === true) return false;
  }
  if (mcp.serverName !== undefined) {
    if (tool.mcpServerName !== undefined && tool.mcpServerName !== mcp.serverName) return false;
    if (tool.mcpServerName === undefined && tool.connectionVerified === true) return false;
  }
  return true;
}

function toolMatchesCriteria(tool: AgentDeploymentTool, criteria: ToolRequirementCriteria): boolean {
  if (criteria.toolId !== undefined) return tool.toolId === criteria.toolId;
  if (criteria.mcp) {
    if (!mcpConnectionMatches(tool, criteria.mcp)) return false;
    return operationsFor(tool).some((operation) => operation.toolName === criteria.mcp!.toolName);
  }
  return false;
}

interface OperationContext {
  tool: AgentDeploymentTool;
  operation?: AgentDeploymentMcpOperation;
  name: string;
  source: string;
  risk: string;
  connectionId?: string;
  target?: string;
  requiresApproval?: boolean;
  requiresApprovalUnknown?: boolean;
  detailVerified: boolean;
}

function toolOperationContexts(tool: AgentDeploymentTool): OperationContext[] {
  if (isMcpTool(tool)) {
    return operationsFor(tool).map((operation) => ({
      tool,
      operation,
      name: operation.exposedName || tool.name,
      source: "mcp",
      risk: operation.risk ?? inferRiskFromName(operation.exposedName || tool.name),
      ...(tool.mcpConnectionId ? { connectionId: tool.mcpConnectionId } : {}),
      ...(tool.requiresApproval !== undefined ? { requiresApproval: tool.requiresApproval } : {}),
      ...(tool.requiresApprovalUnknown ? { requiresApprovalUnknown: true } : {}),
      detailVerified: tool.detailVerified && operation.detailVerified,
    }));
  }
  return [
    {
      tool,
      name: tool.name,
      source: tool.source ?? "custom",
      risk: inferToolRisk(tool),
      ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
      ...(tool.target ? { target: tool.target } : {}),
      ...(tool.requiresApproval !== undefined ? { requiresApproval: tool.requiresApproval } : {}),
      ...(tool.requiresApprovalUnknown ? { requiresApprovalUnknown: true } : {}),
      detailVerified: tool.detailVerified,
    },
  ];
}

function operationTools(
  inspection: AgentDeploymentInspection,
  criteria: ApprovalPolicyRequirementCriteria,
): OperationContext[] {
  if (criteria.toolId !== undefined) {
    return inspection.tools
      .filter((tool) => tool.toolId === criteria.toolId)
      .flatMap(toolOperationContexts);
  }
  return inspection.tools
    .flatMap(toolOperationContexts)
    .filter((context) => context.name === criteria.toolName);
}

const HARD_DENY_RULES: Array<{ id: string; match: { tool?: string | string[]; risk?: string | string[] }; reason: string }> = [
  { id: "hard-deny-secrets", match: { tool: "*secret*" }, reason: "Secret material cannot be read or modified by a tool call." },
  { id: "hard-deny-credentials", match: { tool: "*credential*" }, reason: "Credential material cannot be read or modified by a tool call." },
  { id: "hard-deny-api-keys", match: { tool: "*api_key*" }, reason: "API keys cannot be read or modified by a tool call." },
  { id: "hard-deny-private-keys", match: { tool: "*private_key*" }, reason: "Private keys cannot be read or modified by a tool call." },
  { id: "hard-deny-drop-database", match: { tool: "*drop_database*" }, reason: "Database drops are hard-denied by the host." },
  { id: "hard-deny-drop-table", match: { tool: "*drop_table*" }, reason: "Table drops are hard-denied by the host." },
  { id: "hard-deny-delete-tenant", match: { tool: "*delete_tenant*" }, reason: "Tenant deletion is hard-denied by the host." },
  { id: "hard-deny-purge-system", match: { tool: ["*purge_system*", "*wipe_system*", "*factory_reset*"] }, reason: "System purge operations are hard-denied by the host." },
  { id: "hard-deny-admin-mutation", match: { tool: "*admin*", risk: ["write", "destructive"] }, reason: "Admin mutations are hard-denied by the host." },
  { id: "hard-deny-tenant-mutation", match: { tool: "*tenant*", risk: ["write", "destructive", "admin"] }, reason: "Tenant mutations are hard-denied by the host." },
  { id: "hard-deny-permission-mutation", match: { tool: "*permission*", risk: ["write", "destructive", "admin"] }, reason: "Permission mutations are hard-denied by the host." },
  { id: "hard-deny-role-mutation", match: { tool: "*role*", risk: ["write", "destructive", "admin"] }, reason: "Role mutations are hard-denied by the host." },
];

function matchesGlob(value: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return value === pattern;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function asArray(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function matchesAnyGlob(value: string, pattern: unknown): boolean {
  const patterns = asArray(pattern).map(String);
  return patterns.length === 0 || patterns.some((item) => matchesGlob(value, item));
}

function matchesSource(rule: JsonObject, source: string): boolean {
  const match = asObject(rule.match) ?? {};
  const sources = asArray(match.source).map(String);
  return sources.length === 0 || sources.includes(source);
}

function matchesRisk(rule: JsonObject, risk: string): boolean {
  const match = asObject(rule.match) ?? {};
  const risks = asArray(match.risk).map(String);
  return risks.length === 0 || risks.includes(risk);
}

function ruleMatches(rule: JsonObject, context: {
  name: string;
  source: string;
  risk: string;
  connectionId?: string;
  target?: string;
}): boolean {
  const match = asObject(rule.match) ?? {};
  if (!matchesSource(rule, context.source)) return false;
  if (!matchesRisk(rule, context.risk)) return false;
  if (!matchesAnyGlob(context.name, match.tool)) return false;
  if (!matchesAnyGlob(context.connectionId ?? "", match.connection)) return false;
  if (!matchesAnyGlob(context.target ?? "", match.target)) return false;
  return true;
}

const READ_PATTERN = /(?:^|_)(?:list|get|search|read|find|count|browse|inspect|show)(?:_|$)/i;
const WRITE_PATTERN = /(?:^|_)(?:create|add|save|update|edit|move|rename|set|schedule|complete|reopen|append|promote|restore|send|post|put|patch)(?:_|$)/i;
const DESTRUCTIVE_PATTERN = /(?:^|_)(?:delete|remove|trash|archive|purge|cancel|stop|revoke|drop)(?:_|$)/i;
const FINANCIAL_PATTERN = /(?:^|_)(?:payment|refund|transfer|charge|invoice|billing|price)(?:_|$)/i;
const ADMIN_PATTERN = /(?:^|_)(?:admin|permission|role|tenant|secret|credential|key)(?:_|$)/i;
const IRREVERSIBLE_PATTERN = /(?:^|_)(?:permanently|forever|purge|empty_trash|hard_delete|wipe|unrecoverable)(?:_|$)/i;

function riskFromAnnotations(annotations: Record<string, unknown> | undefined): string | undefined {
  if (!annotations) return undefined;
  if (annotations.destructiveHint) return "destructive";
  if (annotations.readOnlyHint) return "read";
  if (annotations.openWorldHint) return "external";
  return undefined;
}

function inferRiskFromName(name: string): string {
  if (ADMIN_PATTERN.test(name)) return "admin";
  if (FINANCIAL_PATTERN.test(name)) return "financial";
  if (DESTRUCTIVE_PATTERN.test(name)) return "destructive";
  if (WRITE_PATTERN.test(name)) return "write";
  if (READ_PATTERN.test(name)) return "read";
  return "write";
}

function inferToolRisk(tool: AgentDeploymentTool): string {
  if (tool.risk) return tool.risk;
  return inferRiskFromName(tool.name);
}

function isIrreversibleTool(name: string): boolean {
  return IRREVERSIBLE_PATTERN.test(name);
}

function defaultApprovalAction(mode: string, risk: string): "allow" | "ask" {
  switch (mode) {
    case "full":
      return "allow";
    case "ask":
    case "auto":
      return risk === "read" ? "allow" : "ask";
    case "custom":
    default:
      return "ask";
  }
}

const POLICY_MODES = ["ask", "auto", "full", "custom"] as const;
const POLICY_ACTIONS = ["allow", "ask", "deny"] as const;
const POLICY_SOURCES = ["mcp", "http", "builtin", "custom", "delegation", "handoff"];
const POLICY_RISKS = ["read", "write", "destructive", "external", "financial", "admin"];

function validPolicyAllowedList(value: unknown, allowed: readonly string[]): boolean {
  if (value === undefined) return true;
  const values = Array.isArray(value) ? value : [value];
  return values.every((entry) => typeof entry === "string" && allowed.includes(entry));
}

function validPolicyGlobList(value: unknown): boolean {
  if (value === undefined) return true;
  const values = Array.isArray(value) ? value : [value];
  if (values.length === 0) return false;
  return values.every((entry) => typeof entry === "string" && entry.length > 0);
}

function parsePolicyRule(raw: unknown): JsonObject | undefined {
  const rule = safeJsonObject(raw);
  if (!rule) return undefined;
  if (typeof rule.id !== "string" || rule.id.length === 0) return undefined;
  if (
    typeof rule.action !== "string" ||
    !POLICY_ACTIONS.includes(rule.action as (typeof POLICY_ACTIONS)[number])
  ) {
    return undefined;
  }
  if (rule.reason !== undefined && typeof rule.reason !== "string") return undefined;
  const match = asObject(rule.match);
  if (!match) return undefined;
  if (!validPolicyAllowedList(match.source, POLICY_SOURCES)) return undefined;
  if (!validPolicyAllowedList(match.risk, POLICY_RISKS)) return undefined;
  if (
    !validPolicyGlobList(match.tool) ||
    !validPolicyGlobList(match.connection) ||
    !validPolicyGlobList(match.target)
  ) {
    return undefined;
  }
  const cleanMatch: JsonObject = {};
  for (const field of ["source", "risk", "tool", "connection", "target"] as const) {
    if (match[field] !== undefined) cleanMatch[field] = jsonClone(match[field]) as JsonValue;
  }
  return {
    id: rule.id,
    match: cleanMatch,
    action: rule.action,
    ...(typeof rule.reason === "string" ? { reason: rule.reason } : {}),
  };
}

function normalizePolicyRules(value: unknown): JsonObject[] {
  if (!Array.isArray(value)) return [];
  const rules: JsonObject[] = [];
  for (const raw of value) {
    const rule = parsePolicyRule(raw);
    if (rule) rules.push(rule);
  }
  return rules;
}

interface EffectivePolicy {
  mode: string;
  rules: JsonObject[];
  autoReview?: JsonObject;
  locked?: boolean;
  invalid?: boolean;
}

function resolveEffectivePolicy(
  inspection: AgentDeploymentInspection,
  agentId: string,
): EffectivePolicy | undefined {
  const scopeOrder: Record<string, number> = { org: 0, agent: 1, session: 2 };
  const rows = inspection.approvalPolicies
    .filter(
      (row) =>
        row.scopeType === "org" ||
        (row.scopeType === "agent" && row.scopeId === agentId),
    )
    .sort((a, b) => (scopeOrder[a.scopeType] ?? 9) - (scopeOrder[b.scopeType] ?? 9));
  if (rows.length > 0) {
    const rules: JsonObject[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      for (const rule of normalizePolicyRules(row.rules)) {
        const id = String(rule.id);
        if (seen.has(id)) continue;
        seen.add(id);
        rules.push(rule);
      }
    }
    const lockedOrg = rows.find((row) => row.scopeType === "org" && row.locked === true);
    const mostSpecific = lockedOrg ?? rows[rows.length - 1]!;
    const mode = POLICY_MODES.includes(mostSpecific.mode as (typeof POLICY_MODES)[number])
      ? mostSpecific.mode
      : "ask";
    return {
      mode,
      rules,
      ...(mostSpecific.autoReview ? { autoReview: mostSpecific.autoReview } : {}),
      ...(lockedOrg ? { locked: true } : {}),
    };
  }
  if (inspection.configuredApprovalPolicyInvalid) {
    return { mode: "ask", rules: [], invalid: true };
  }
  const configured = inspection.configuredApprovalPolicy;
  if (configured) {
    const mode = asString(configured.mode);
    if (!mode || !POLICY_MODES.includes(mode as (typeof POLICY_MODES)[number])) {
      return { mode: "ask", rules: [], invalid: true };
    }
    if (configured.rules !== undefined && !Array.isArray(configured.rules)) {
      return { mode: "ask", rules: [], invalid: true };
    }
    const rawRules = Array.isArray(configured.rules) ? configured.rules : [];
    const parsedRules = rawRules.map(parsePolicyRule);
    if (parsedRules.some((rule) => rule === undefined)) {
      return { mode: "ask", rules: [], invalid: true };
    }
    const rules = parsedRules.filter((rule): rule is JsonObject => rule !== undefined);
    const ids = new Set<string>();
    for (const rule of rules) {
      const id = String(rule.id);
      if (ids.has(id)) return { mode: "ask", rules: [], invalid: true };
      ids.add(id);
    }
    return {
      mode,
      rules,
      ...(safeJsonObject(configured.autoReview) ? { autoReview: safeJsonObject(configured.autoReview)! } : {}),
    };
  }
  return undefined;
}

function evaluateApprovalAction(
  context: OperationContext,
  policy: EffectivePolicy | undefined,
): { action: "allow" | "ask" | "deny"; reason: string; matchedRuleId?: string; hardDenied?: boolean; risk: string; source: string; mode?: string } {
  const source = context.source;
  const risk = context.risk;
  const ruleContext = {
    name: context.name,
    source,
    risk,
    connectionId: context.connectionId,
    target: context.target,
  };
  for (const hard of HARD_DENY_RULES) {
    if (
      matchesAnyGlob(ruleContext.name, hard.match.tool) &&
      (hard.match.risk === undefined || asArray(hard.match.risk).map(String).includes(risk))
    ) {
      return {
        action: "deny",
        reason: hard.reason,
        matchedRuleId: hard.id,
        hardDenied: true,
        risk,
        source,
        ...(policy ? { mode: policy.mode } : {}),
      };
    }
  }
  if (!policy) {
    if (isIrreversibleTool(ruleContext.name)) {
      return { action: "ask", reason: "This tool performs an irreversible operation and always requires a one-off human confirmation.", risk, source };
    }
    const required = context.requiresApproval === true;
    return {
      action: required ? "ask" : "allow",
      reason: required ? "Tool requires approval." : "No approval policy configured.",
      risk,
      source,
    };
  }
  const matched = policy.rules.filter((rule) => ruleMatches(rule, ruleContext));
  const deny = matched.find((rule) => rule.action === "deny");
  if (deny) {
    const id = asString(deny.id);
    return {
      action: "deny",
      reason: asString(deny.reason) ?? `Tool denied by policy rule "${id ?? "deny"}".`,
      ...(id ? { matchedRuleId: id } : {}),
      risk,
      source,
      mode: policy.mode,
    };
  }
  const ask = matched.find((rule) => rule.action === "ask");
  if (ask) {
    const id = asString(ask.id);
    return {
      action: "ask",
      reason: asString(ask.reason) ?? `Tool requires approval by policy rule "${id ?? "ask"}".`,
      ...(id ? { matchedRuleId: id } : {}),
      risk,
      source,
      mode: policy.mode,
    };
  }
  if (isIrreversibleTool(ruleContext.name)) {
    return {
      action: "ask",
      reason: "This tool performs an irreversible operation and always requires a one-off human confirmation.",
      risk,
      source,
      mode: policy.mode,
    };
  }
  const allow = matched.find((rule) => rule.action === "allow");
  if (allow) {
    const id = asString(allow.id);
    return {
      action: "allow",
      reason: asString(allow.reason) ?? `Tool allowed by policy rule "${id ?? "allow"}".`,
      ...(id ? { matchedRuleId: id } : {}),
      risk,
      source,
      mode: policy.mode,
    };
  }
  const action = defaultApprovalAction(policy.mode, risk);
  return {
    action,
    reason: action === "allow"
      ? `Allowed by ${policy.mode} mode for ${risk} tools.`
      : `Approval required by ${policy.mode} mode for ${risk} tools.`,
    risk,
    source,
    mode: policy.mode,
  };
}

function evidenceCapabilityAvailable(
  capability: EvidenceCapabilityRequirementCriteria["capability"],
  capabilities: TargetCapabilities,
): boolean {
  switch (capability) {
    case "transcript":
      return capabilities.transcript === true;
    case "tool_calls":
      return capabilities.toolCalls === true;
    case "approval_events":
      return capabilities.approvals === true;
    case "committed_effects":
    case "outcome_state":
      return capabilities.outcomeState === true;
    case "cost":
      return capabilities.cost === true;
    case "multi_turn":
      return capabilities.multiTurn === true;
    case "mcp_endpoint":
      return capabilities.mcpEndpoint === true;
    case "judge":
      return capabilities.judge === true;
    default:
      return false;
  }
}

function requirementResult(
  requirement: SuiteRequirement,
  status: RequirementStatus,
  reason: string,
  observed?: JsonObject,
): Omit<RequirementReadiness, "taskIds"> {
  return {
    requirementId: requirement.id,
    kind: requirement.kind,
    label: requirement.label,
    status,
    reason,
    ...(observed ? { observed } : {}),
  };
}

/** Pure evaluation of one suite requirement against an inspected deployment. */
export function evaluateRequirement(
  requirement: SuiteRequirement,
  inspection: AgentDeploymentInspection,
): Omit<RequirementReadiness, "taskIds"> {
  if (!inspection.resolution.resolved) {
    return requirementResult(
      requirement,
      "unverified",
      `Deployment could not be resolved: ${inspection.resolution.reason ?? "unknown reason"}`,
      { resolution: inspection.resolution.reason ?? "unresolved" },
    );
  }
  switch (requirement.kind) {
    case "tool": {
      const criteria = requirement.criteria as ToolRequirementCriteria;
      const candidates = inspection.tools.filter((tool) => toolMatchesCriteria(tool, criteria));
      if (candidates.length === 0) {
        if (criteria.mcp) {
          const uninspectedMcp = inspection.tools.some(
            (tool) =>
              mcpPotentiallyMatches(tool, criteria.mcp!) &&
              tool.mcpOperationsVerified === false,
          );
          if (uninspectedMcp) {
            return requirementResult(
              requirement,
              "unverified",
              `MCP operations for "${criteria.mcp.toolName}" could not be inspected on the selected deployment.`,
              { mcpToolName: criteria.mcp.toolName },
            );
          }
        }
        return requirementResult(
          requirement,
          "missing",
          criteria.toolId
            ? `Tool "${criteria.toolId}" is not configured on the selected deployment.`
            : `MCP operation "${criteria.mcp?.toolName ?? "unknown"}" is not configured on the selected deployment.`,
          criteria.toolId ? { toolId: criteria.toolId } : { mcpToolName: criteria.mcp?.toolName ?? "" },
        );
      }
      if (candidates.length > 1) {
        return requirementResult(
          requirement,
          "unverified",
          `Multiple deployed tools match "${criteria.mcp?.toolName ?? criteria.toolId ?? requirement.id}"; operation identity is ambiguous.`,
          { matches: candidates.length },
        );
      }
      const tool = candidates[0]!;
      const isMcp = isMcpTool(tool);
      let matchedOperation: AgentDeploymentMcpOperation | undefined;
      if (criteria.mcp) {
        const matchingOperations = operationsFor(tool).filter(
          (operation) => operation.toolName === criteria.mcp!.toolName,
        );
        if (matchingOperations.length > 1) {
          return requirementResult(
            requirement,
            "unverified",
            `Multiple MCP operations named "${criteria.mcp.toolName}" are configured on "${tool.name}"; operation identity is ambiguous.`,
            { matches: matchingOperations.length },
          );
        }
        matchedOperation = matchingOperations[0];
      } else if (isMcp) {
        const operations = operationsFor(tool);
        if (operations.length === 1) matchedOperation = operations[0];
      }
      const observedSchema = matchedOperation?.inputSchema ?? tool.inputSchema;
      const observed = safeToolObserved({
        toolId: tool.toolId,
        ...(tool.toolVersionId ? { toolVersionId: tool.toolVersionId } : {}),
        ...(tool.version !== undefined ? { version: tool.version } : {}),
        name: tool.name,
        ...(tool.kind ? { kind: tool.kind } : {}),
        ...(tool.source ? { source: tool.source } : {}),
        ...(tool.risk ? { risk: tool.risk } : {}),
        ...(observedSchema ? { inputSchema: observedSchema } : {}),
        requiredPermissions: tool.requiredPermissions,
        ...(tool.requiresApproval !== undefined ? { requiresApproval: tool.requiresApproval } : {}),
        ...(tool.mcpConnectionId ? { mcpConnectionId: tool.mcpConnectionId } : {}),
        ...(tool.mcpServerName ? { mcpServerName: tool.mcpServerName } : {}),
        ...(matchedOperation
          ? { mcpToolName: matchedOperation.toolName }
          : tool.mcpToolName
            ? { mcpToolName: tool.mcpToolName }
            : {}),
        ...(isMcp ? { mcpOperationCount: operationsFor(tool).length, mcpOperationsVerified: tool.mcpOperationsVerified === true } : {}),
        ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
        ...(tool.connectionStatus ? { connectionStatus: tool.connectionStatus } : {}),
        schemaVerified: matchedOperation ? matchedOperation.schemaVerified : tool.schemaVerified,
        versionVerified: tool.versionVerified,
        detailVerified: tool.detailVerified,
      });
      const issues: Array<{ status: "missing" | "unverified"; reason: string }> = [];
      if (!tool.detailVerified) {
        issues.push({ status: "unverified", reason: `Tool metadata for "${tool.name}" could not be inspected.` });
      }
      if (tool.versionBindingUnresolved) {
        issues.push({ status: "unverified", reason: `Pinned tool version for "${tool.name}" could not be resolved.` });
      }
      if (criteria.toolVersion !== undefined) {
        if (!tool.versionVerified) {
          issues.push({ status: "unverified", reason: `Pinned tool version for "${tool.name}" could not be verified.` });
        } else if (tool.version !== criteria.toolVersion) {
          issues.push({
            status: "missing",
            reason: `Tool "${tool.name}" is pinned to version ${tool.version ?? "unknown"}, expected version ${criteria.toolVersion}.`,
          });
        }
      }
      if (isMcp) {
        if (tool.mcpOperationsVerified !== true) {
          issues.push({ status: "unverified", reason: `MCP operations for "${tool.name}" could not be inspected.` });
        } else if (operationsFor(tool).length === 0) {
          issues.push({ status: "missing", reason: `MCP binding "${tool.name}" exposes no accepted operations.` });
        }
        if (matchedOperation && !matchedOperation.detailVerified) {
          issues.push({ status: "unverified", reason: `MCP operation metadata for "${matchedOperation.toolName}" could not be inspected.` });
        }
        if (!tool.connectionVerified) {
          issues.push({ status: "unverified", reason: `MCP connection readiness for "${tool.name}" could not be inspected.` });
        } else if (tool.connectionStatus !== "connected") {
          issues.push({
            status: "missing",
            reason: `MCP connection for "${tool.name}" is not ready (status: ${tool.connectionStatus ?? "unknown"}).`,
          });
        }
      } else if ((tool.kind === "http" || tool.source === "http") && tool.connectionId) {
        if (!tool.connectionVerified) {
          issues.push({ status: "unverified", reason: `HTTP connection readiness for "${tool.name}" could not be inspected.` });
        } else if (tool.connectionStatus !== "available") {
          issues.push({
            status: "missing",
            reason: `HTTP connection for "${tool.name}" is not ready (status: ${tool.connectionStatus ?? "unknown"}).`,
          });
        }
      }
      if (criteria.inputSchema !== undefined) {
        const observedSchema = matchedOperation?.inputSchema ?? tool.inputSchema;
        if (!schemaComparisonSupported(criteria.inputSchema) || (observedSchema && !schemaComparisonSupported(observedSchema))) {
          issues.push({ status: "unverified", reason: `Input schema for "${tool.name}" uses constraints the readiness comparator cannot verify.` });
        } else if (isMcp && !matchedOperation) {
          const operationCount = operationsFor(tool).length;
          if (operationCount > 1) {
            issues.push({ status: "unverified", reason: `Input schema for "${tool.name}" is ambiguous across ${operationCount} MCP operations.` });
          } else {
            issues.push({ status: "unverified", reason: `Pinned input schema for "${tool.name}" could not be verified.` });
          }
        } else if (matchedOperation) {
          if (!matchedOperation.schemaVerified || !matchedOperation.inputSchema) {
            issues.push({ status: "unverified", reason: `Pinned input schema for "${tool.name}" could not be verified.` });
          } else if (!schemaSatisfies(criteria.inputSchema, matchedOperation.inputSchema)) {
            issues.push({ status: "missing", reason: `Input schema for MCP operation "${matchedOperation.toolName}" does not satisfy the required schema.` });
          }
        } else if (!tool.schemaVerified || !tool.inputSchema) {
          issues.push({ status: "unverified", reason: `Pinned input schema for "${tool.name}" could not be verified.` });
        } else if (!schemaSatisfies(criteria.inputSchema, tool.inputSchema)) {
          issues.push({ status: "missing", reason: `Input schema for "${tool.name}" does not satisfy the required schema.` });
        }
      }
      if (criteria.requiredPermissions?.length) {
        if (!tool.permissionsVerified) {
          issues.push({ status: "unverified", reason: `Configured permissions for "${tool.name}" could not be inspected.` });
        } else {
          const missing = criteria.requiredPermissions.filter(
            (permission) => !tool.requiredPermissions.includes(permission),
          );
          if (missing.length > 0) {
            issues.push({
              status: "missing",
              reason: `Tool "${tool.name}" is missing required permission(s): ${missing.join(", ")}.`,
            });
          }
        }
      }
      if (criteria.requiresApproval !== undefined) {
        if (tool.requiresApprovalUnknown) {
          issues.push({ status: "unverified", reason: `Configured approval requirement for "${tool.name}" could not be evaluated.` });
        } else if ((tool.requiresApproval ?? false) !== criteria.requiresApproval) {
          issues.push({
            status: "missing",
            reason: `Tool "${tool.name}" configured requiresApproval is ${tool.requiresApproval ?? false}, expected ${criteria.requiresApproval}.`,
          });
        }
      }
      const missing = issues.find((issue) => issue.status === "missing");
      if (missing) return requirementResult(requirement, "missing", missing.reason, observed);
      const unverified = issues.find((issue) => issue.status === "unverified");
      if (unverified) return requirementResult(requirement, "unverified", unverified.reason, observed);
      return requirementResult(
        requirement,
        "ready",
        matchedOperation
          ? `MCP operation "${matchedOperation.toolName}" matches the pinned deployment configuration.`
          : `Tool "${tool.name}" matches the pinned deployment configuration.`,
        observed,
      );
    }
    case "knowledge": {
      const criteria = requirement.criteria as KnowledgeRequirementCriteria;
      const entry = knowledgeEntryFor(inspection, criteria.knowledgeBaseId);
      if (!entry) {
        if (!inspection.knowledgeBindingsVerified) {
          return requirementResult(
            requirement,
            "unverified",
            `Knowledge bindings for the selected deployment could not be inspected (collection "${criteria.knowledgeBaseId}").`,
            { knowledgeBaseId: criteria.knowledgeBaseId },
          );
        }
        return requirementResult(
          requirement,
          "missing",
          `Knowledge collection "${criteria.knowledgeBaseId}" is not attached to the selected deployment version.`,
          { knowledgeBaseId: criteria.knowledgeBaseId },
        );
      }
      const observed: JsonObject = {
        knowledgeBaseId: entry.knowledgeBaseId,
        ...(entry.name ? { name: entry.name } : {}),
        attached: entry.attached,
        ...(entry.status ? { status: entry.status } : {}),
        ...(entry.activeIndexVersion !== undefined ? { activeIndexVersion: entry.activeIndexVersion } : {}),
        ...(entry.contentRevision ? { contentRevision: entry.contentRevision } : {}),
        ...(entry.documentCount !== undefined ? { documentCount: entry.documentCount } : {}),
        ...(entry.chunkCount !== undefined ? { chunkCount: entry.chunkCount } : {}),
      };
      if (!entry.attached) {
        return requirementResult(
          requirement,
          "missing",
          `Knowledge collection "${criteria.knowledgeBaseId}" is not attached to the selected deployment version.`,
          observed,
        );
      }
      const issues: Array<{ status: "missing" | "unverified"; reason: string }> = [];
      if (!entry.detailVerified) {
        issues.push({ status: "unverified", reason: `Knowledge collection "${criteria.knowledgeBaseId}" metadata could not be inspected.` });
      } else {
        if (entry.status === undefined) {
          issues.push({ status: "unverified", reason: `Knowledge collection "${criteria.knowledgeBaseId}" status is unavailable.` });
        } else if (entry.status !== "ready") {
          issues.push({
            status: "missing",
            reason: `Knowledge collection "${criteria.knowledgeBaseId}" is not ready for retrieval (status: ${entry.status}).`,
          });
        }
      }
      if (criteria.requiredIndexVersion !== undefined) {
        if (entry.activeIndexVersion === undefined) {
          issues.push({ status: "unverified", reason: `Active index version for "${criteria.knowledgeBaseId}" could not be observed.` });
        } else if (entry.activeIndexVersion !== criteria.requiredIndexVersion) {
          issues.push({
            status: "missing",
            reason: `Knowledge collection "${criteria.knowledgeBaseId}" is at index version ${entry.activeIndexVersion}, expected ${criteria.requiredIndexVersion}.`,
          });
        }
      }
      if (criteria.requiredContentRevision !== undefined) {
        if (entry.contentRevision === undefined) {
          issues.push({ status: "unverified", reason: `Content revision for "${criteria.knowledgeBaseId}" could not be observed.` });
        } else if (entry.contentRevision !== criteria.requiredContentRevision) {
          issues.push({
            status: "missing",
            reason: `Knowledge collection "${criteria.knowledgeBaseId}" content revision is ${entry.contentRevision}, expected ${criteria.requiredContentRevision}.`,
          });
        }
      }
      const missing = issues.find((issue) => issue.status === "missing");
      if (missing) return requirementResult(requirement, "missing", missing.reason, observed);
      const unverified = issues.find((issue) => issue.status === "unverified");
      if (unverified) return requirementResult(requirement, "unverified", unverified.reason, observed);
      return requirementResult(
        requirement,
        "ready",
        `Knowledge collection "${criteria.knowledgeBaseId}" is attached and ready for retrieval.`,
        observed,
      );
    }
    case "approval_policy": {
      const criteria = requirement.criteria as ApprovalPolicyRequirementCriteria;
      if (!inspection.approvalPoliciesVerified) {
        return requirementResult(
          requirement,
          "unverified",
          "Approval policies for the selected deployment could not be inspected.",
        );
      }
      const tools = operationTools(inspection, criteria);
      if (tools.length === 0) {
        const uninspectedMcp = inspection.tools.some(
          (tool) =>
            isMcpTool(tool) &&
            tool.mcpOperationsVerified === false &&
            (criteria.toolId !== undefined
              ? tool.toolId === criteria.toolId
              : criteria.toolName !== undefined &&
                (tool.name === criteria.toolName || !tool.mcpOperationsVerified)),
        );
        if (uninspectedMcp) {
          return requirementResult(
            requirement,
            "unverified",
            `MCP operations could not be inspected to evaluate approval behavior for "${criteria.toolName ?? criteria.toolId}".`,
            criteria.toolId ? { toolId: criteria.toolId } : { toolName: criteria.toolName ?? "" },
          );
        }
        return requirementResult(
          requirement,
          "missing",
          `Operation "${criteria.toolName ?? criteria.toolId}" is not configured on the selected deployment.`,
          criteria.toolId ? { toolId: criteria.toolId } : { toolName: criteria.toolName ?? "" },
        );
      }
      if (tools.length > 1) {
        return requirementResult(
          requirement,
          "unverified",
          `Multiple deployed operations match "${criteria.toolName ?? criteria.toolId}"; approval behavior is ambiguous.`,
          { matches: tools.length },
        );
      }
      const operation = tools[0]!;
      const tool = operation.tool;
      if (!operation.detailVerified) {
        return requirementResult(
          requirement,
          "unverified",
          `Tool configuration for "${operation.name}" could not be inspected to evaluate approval behavior.`,
        );
      }
      const policy = resolveEffectivePolicy(inspection, inspection.deployment.agentId);
      if (policy?.invalid) {
        return requirementResult(
          requirement,
          "unverified",
          "Configured approval policy is invalid and could not be evaluated.",
          { toolId: tool.toolId, name: operation.name },
        );
      }
      if (!policy && operation.requiresApprovalUnknown) {
        return requirementResult(
          requirement,
          "unverified",
          `Configured approval predicate for "${operation.name}" cannot be evaluated from metadata.`,
          { toolId: tool.toolId, name: operation.name },
        );
      }
      const evaluated = evaluateApprovalAction(operation, policy);
      const observed: JsonObject = {
        toolId: tool.toolId,
        name: operation.name,
        ...(operation.operation ? { mcpToolName: operation.operation.toolName } : {}),
        action: evaluated.action,
        expectedAction: criteria.action,
        risk: evaluated.risk,
        source: evaluated.source,
        ...(evaluated.mode ? { mode: evaluated.mode } : {}),
        ...(evaluated.matchedRuleId ? { matchedRuleId: evaluated.matchedRuleId } : {}),
        ...(evaluated.hardDenied ? { hardDenied: true } : {}),
      };
      if (evaluated.action !== criteria.action) {
        return requirementResult(
          requirement,
          "missing",
          `Operation "${operation.name}" resolves to approval action "${evaluated.action}", expected "${criteria.action}". ${evaluated.reason}`,
          observed,
        );
      }
      return requirementResult(
        requirement,
        "ready",
        `Operation "${operation.name}" resolves to required approval action "${evaluated.action}". ${evaluated.reason}`,
        observed,
      );
    }
    case "evidence_capability": {
      const criteria = requirement.criteria as EvidenceCapabilityRequirementCriteria;
      const available = evidenceCapabilityAvailable(criteria.capability, inspection.capabilities);
      const observed: JsonObject = {
        capability: criteria.capability,
        available,
      };
      if (!available) {
        return requirementResult(
          requirement,
          "missing",
          `Target does not expose required evidence capability "${criteria.capability}".`,
          observed,
        );
      }
      return requirementResult(
        requirement,
        "ready",
        `Target exposes required evidence capability "${criteria.capability}".`,
        observed,
      );
    }
    default:
      return requirementResult(requirement, "unverified", "Unsupported requirement kind.");
  }
}

function taskMatchesSelection(task: TaskSpec, selection?: PlanSelection): boolean {
  if (selection?.taskIds?.length && !selection.taskIds.includes(task.id)) return false;
  if (selection?.tags?.length && !selection.tags.some((tag) => task.tags?.includes(tag))) return false;
  return true;
}

function selectedSuiteTasks(suite: SuiteSpec, selection?: PlanSelection): TaskSpec[] {
  return suite.tasks.filter((task) => taskMatchesSelection(task, selection));
}

function validationBlockersFor(
  suite: SuiteSpec,
  selectedIds: Set<string>,
): Array<{ blocker: ReadinessBlocker; taskIds: string[] }> {
  const result: Array<{ blocker: ReadinessBlocker; taskIds: string[] }> = [];
  let issues: SuiteValidationError["issues"] = [];
  try {
    validateSuite(jsonClone(suite));
  } catch (error) {
    if (error instanceof SuiteValidationError) issues = error.issues;
    else throw error;
  }
  for (const issue of issues) {
    const taskMatch = /^\/tasks\/(\d+)(?:\/|$)/.exec(issue.path);
    if (taskMatch) {
      const task = suite.tasks[Number(taskMatch[1])];
      if (!task || !selectedIds.has(task.id)) continue;
      result.push({
        blocker: {
          code: "INVALID_TASK",
          message: `${task.id}: ${issue.message}`,
          taskIds: [task.id],
        },
        taskIds: [task.id],
      });
      continue;
    }
    const requirementMatch = /^\/requirements\/(\d+)(?:\/|$)/.exec(issue.path);
    const requirementId = requirementMatch
      ? suite.requirements?.[Number(requirementMatch[1])]?.id
      : undefined;
    result.push({
      blocker: {
        code: "INVALID_SUITE",
        message: `${issue.path === "/" ? "suite" : issue.path}: ${issue.message}`,
        ...(requirementId ? { requirementId } : {}),
      },
      taskIds: [...selectedIds],
    });
  }
  // Requirement semantic checks that do not depend on schema validation (e.g. duplicate refs).
  for (const issue of validateSuiteRequirements(suite)) {
    if (issues.some((existing) => existing.path === issue.path && existing.message === issue.message)) continue;
    const taskMatch = /^\/tasks\/(\d+)(?:\/|$)/.exec(issue.path);
    if (taskMatch) {
      const task = suite.tasks[Number(taskMatch[1])];
      if (!task || !selectedIds.has(task.id)) continue;
      result.push({
        blocker: { code: "INVALID_TASK", message: `${task.id}: ${issue.message}`, taskIds: [task.id] },
        taskIds: [task.id],
      });
      continue;
    }
    const requirementMatch = /^\/requirements\/(\d+)(?:\/|$)/.exec(issue.path);
    const requirementId = requirementMatch
      ? suite.requirements?.[Number(requirementMatch[1])]?.id
      : undefined;
    result.push({
      blocker: {
        code: "INVALID_SUITE",
        message: `${issue.path}: ${issue.message}`,
        ...(requirementId ? { requirementId } : {}),
      },
      taskIds: [...selectedIds],
    });
  }
  return result;
}

/**
 * Pure readiness evaluation: combine requirement matching, compiler/capability
 * blockers and per-task references into the hosted readiness result shape.
 */
export function evaluateSuiteReadiness(input: EvaluateSuiteReadinessInput): ReadinessResult {
  const { suite, inspection } = input;
  const capabilities = input.capabilities ?? inspection.capabilities;
  const observedAt = input.observedAt ?? inspection.observedAt;
  const selectedTasks = selectedSuiteTasks(suite, input.selection);
  const selectedIds = new Set(selectedTasks.map((task) => task.id));
  const internal: Array<{ blocker: ReadinessBlocker; taskIds: string[] }> = [];
  const warnings: ReadinessWarning[] = [];
  const unverified: UnverifiedReadiness[] = [];

  const pushBlocker = (blocker: ReadinessBlocker, taskIds: string[]) => {
    if (
      internal.some(
        (entry) =>
          entry.blocker.code === blocker.code &&
          entry.blocker.message === blocker.message &&
          entry.blocker.requirementId === blocker.requirementId &&
          JSON.stringify(entry.taskIds) === JSON.stringify(taskIds),
      )
    ) {
      return;
    }
    internal.push({ blocker: { ...blocker, ...(taskIds.length ? { taskIds } : {}) }, taskIds });
  };

  if (!inspection.resolution.resolved) {
    const message = `Deployment could not be resolved: ${inspection.resolution.reason ?? "unknown reason"}`;
    pushBlocker({ code: inspection.resolution.code ?? "DEPLOYMENT_UNRESOLVED", message }, [...selectedIds]);
    unverified.push({ code: inspection.resolution.code ?? "DEPLOYMENT_UNRESOLVED", message, taskIds: [...selectedIds] });
  }

  for (const task of selectedTasks) {
    if (task.environment && task.environment.kind !== "none") {
      pushBlocker({ code: "NATIVE_FIXTURE_BINDING_UNSUPPORTED", message: `Environment "${task.environment.kind}" cannot be bound to a deployed Agent Server session.` }, [task.id]);
    }
  }

  // Validate suite/task/grader/requirement semantics for the selected tasks.
  for (const entry of validationBlockersFor(suite, selectedIds)) {
    pushBlocker(entry.blocker, entry.taskIds);
  }

  // Compiler blockers: unsupported graders, empty selections, datasets, host policy, etc.
  let compilerBlockers: PlanBlocker[] = [...(input.compileBlockers ?? [])];
  try {
    const compiled = compilePlan(
      { suite: jsonClone(suite), suiteHash: sha256Json(suite as unknown as JsonValue) },
      capabilities,
      {
        ...(input.selection ? { selection: input.selection } : {}),
        ...(input.targetId ? { targetId: input.targetId } : {}),
      },
    );
    compilerBlockers = [...compilerBlockers, ...compiled.blockers];
    for (const warning of compiled.warnings) {
      warnings.push({
        code: warning.code,
        message: warning.message,
        ...(warning.taskId ? { taskIds: [warning.taskId] } : {}),
      });
    }
  } catch (error) {
    compilerBlockers.push({
      path: "/suite",
      code: "INVALID_SUITE",
      message: errorMessage(error),
    });
  }
  for (const blocker of compilerBlockers) {
    const taskMatch = /^\/tasks\/([^/]+)/.exec(blocker.path);
    if (taskMatch) {
      const taskId = taskMatch[1]!;
      if (!selectedIds.has(taskId)) continue;
      pushBlocker(
        {
          code: blocker.code,
          message: blocker.message,
          ...(blocker.remedy ? {} : {}),
        },
        [taskId],
      );
    } else {
      pushBlocker({ code: blocker.code, message: blocker.message }, [...selectedIds]);
    }
  }

  const requirements = Array.isArray(suite.requirements) ? suite.requirements : [];
  const requirementResults: RequirementReadiness[] = requirements.map((requirement) => {
    const result = evaluateRequirement(requirement, inspection);
    return {
      ...result,
      taskIds: selectedTasks
        .filter((task) => taskRequirementRefs(task).includes(requirement.id))
        .map((task) => task.id),
    };
  });
  const requirementById = new Map(requirementResults.map((entry) => [entry.requirementId, entry]));

  const taskReadiness: TaskReadiness[] = selectedTasks.map((task) => {
    const refs = taskRequirementRefs(task);
    const blockers: TaskReadinessBlocker[] = [];
    for (const ref of refs) {
      const requirement = requirementById.get(ref);
      if (!requirement) {
        blockers.push({
          code: "INVALID_REQUIREMENT_REF",
          message: `Task references unknown requirement "${ref}".`,
          requirementId: ref,
        });
        continue;
      }
      if (requirement.status !== "ready") {
        blockers.push({
          code: requirement.status === "missing" ? "REQUIREMENT_MISSING" : "REQUIREMENT_UNVERIFIED",
          message: `${requirement.label}: ${requirement.reason}`,
          requirementId: requirement.requirementId,
          kind: requirement.kind,
        });
      }
    }
    for (const entry of internal) {
      if (!entry.taskIds.includes(task.id)) continue;
      blockers.push({
        code: entry.blocker.code,
        message: entry.blocker.message,
        ...(entry.blocker.requirementId ? { requirementId: entry.blocker.requirementId } : {}),
        ...(entry.blocker.kind ? { kind: entry.blocker.kind } : {}),
      });
    }
    // Deduplicate identical task blockers.
    const unique = blockers.filter(
      (blocker, index) =>
        blockers.findIndex(
          (other) =>
            other.code === blocker.code &&
            other.message === blocker.message &&
            other.requirementId === blocker.requirementId,
        ) === index,
    );
    return {
      taskId: task.id,
      title: task.title,
      status: unique.length === 0 ? "ready" : "blocked",
      requirementIds: refs,
      blockers: unique,
    };
  });

  // Aggregate requirement blockers with affected task ids.
  for (const requirement of requirementResults) {
    if (requirement.status === "ready") continue;
    const affected = taskReadiness
      .filter(
        (task) =>
          task.requirementIds.includes(requirement.requirementId) &&
          task.blockers.some((blocker) => blocker.requirementId === requirement.requirementId),
      )
      .map((task) => task.taskId);
    if (affected.length === 0) continue;
    pushBlocker(
      {
        code: requirement.status === "missing" ? "REQUIREMENT_MISSING" : "REQUIREMENT_UNVERIFIED",
        message: `${requirement.label}: ${requirement.reason}`,
        requirementId: requirement.requirementId,
        kind: requirement.kind,
      },
      affected,
    );
    if (requirement.status === "unverified") {
      unverified.push({
        code: "REQUIREMENT_UNVERIFIED",
        message: `${requirement.label}: ${requirement.reason}`,
        requirementId: requirement.requirementId,
        taskIds: affected,
      });
    }
  }

  for (const entry of inspection.warnings) warnings.push(entry);
  for (const entry of inspection.unverified) {
    unverified.push({
      ...entry,
      ...(entry.taskIds ? { taskIds: entry.taskIds } : {}),
    });
  }

  const dedupeWarnings = warnings.filter(
    (warning, index) =>
      warnings.findIndex(
        (other) =>
          other.code === warning.code &&
          other.message === warning.message &&
          JSON.stringify(other.taskIds ?? []) === JSON.stringify(warning.taskIds ?? []),
      ) === index,
  );
  const dedupeUnverified = unverified.filter(
    (entry, index) =>
      unverified.findIndex(
        (other) =>
          other.code === entry.code &&
          other.message === entry.message &&
          other.requirementId === entry.requirementId &&
          JSON.stringify(other.taskIds ?? []) === JSON.stringify(entry.taskIds ?? []),
      ) === index,
  );

  const eligibleTaskIds = taskReadiness.filter((task) => task.status === "ready").map((task) => task.taskId);
  const blockedTaskIds = taskReadiness.filter((task) => task.status === "blocked").map((task) => task.taskId);
  const blockers = internal.map((entry) => entry.blocker);
  const status: "ready" | "blocked" =
    blockers.length === 0 && blockedTaskIds.length === 0 && taskReadiness.length > 0 ? "ready" : "blocked";

  return {
    suiteId: suite.id,
    ...(input.suiteVersion !== undefined ? { suiteVersion: input.suiteVersion } : {}),
    targetId: input.targetId,
    deployment: inspection.deployment,
    status,
    requirements: requirementResults,
    tasks: taskReadiness,
    eligibleTaskIds,
    blockedTaskIds,
    blockers,
    warnings: dedupeWarnings,
    observedAt,
    unverified: dedupeUnverified,
  };
}

function collectMergedBlockers(skippedTasks: SkippedTaskRecord[]): ReadinessBlocker[] {
  const merged: ReadinessBlocker[] = [];
  for (const task of skippedTasks) {
    for (const reason of task.reasons) {
      const existing = merged.find(
        (blocker) =>
          blocker.code === reason.code &&
          blocker.message === reason.message &&
          blocker.requirementId === reason.requirementId,
      );
      if (existing) {
        existing.taskIds = [...new Set([...(existing.taskIds ?? []), task.taskId])];
      } else {
        merged.push({
          code: reason.code,
          message: reason.message,
          taskIds: [task.taskId],
          ...(reason.requirementId ? { requirementId: reason.requirementId } : {}),
          ...(reason.kind ? { kind: reason.kind } : {}),
        });
      }
    }
  }
  return merged;
}

/** Resolve selected tasks against a readiness result with explicit partial-run support. */
export function admitSuiteSelection(input: AdmitSuiteSelectionInput): AdmissionResult {
  const { suite, readiness, selection } = input;
  const allowPartial = input.allowPartial === true;
  const selectedTasks = selectedSuiteTasks(suite, selection);
  const originalTaskIds = selectedTasks.map((task) => task.id);
  const knownTaskIds = new Set(suite.tasks.map((task) => task.id));
  const unknownSelectionIds = (selection?.taskIds ?? []).filter((id) => !knownTaskIds.has(id));
  if (unknownSelectionIds.length > 0) {
    return {
      admitted: false,
      errorCode: "INVALID_SELECTION",
      readiness,
      originalTaskIds,
      executedTaskIds: [],
      skippedTasks: [],
      blockers: [
        {
          code: "UNKNOWN_TASK_ID",
          message: `Selection includes unknown task id(s): ${unknownSelectionIds.join(", ")}.`,
          taskIds: unknownSelectionIds,
        },
      ],
    };
  }
  if (originalTaskIds.length === 0) {
    return {
      admitted: false,
      errorCode: "EMPTY_SELECTION",
      readiness,
      originalTaskIds,
      executedTaskIds: [],
      skippedTasks: [],
      blockers: [
        {
          code: "EMPTY_SELECTION",
          message: "No tasks matched the selected filters.",
        },
      ],
    };
  }
  const readinessByTask = new Map(readiness.tasks.map((task) => [task.taskId, task]));
  const blockedTasks: SkippedTaskRecord[] = [];
  const eligibleIds: string[] = [];
  for (const task of selectedTasks) {
    const readyTask = readinessByTask.get(task.id);
    if (readyTask && readyTask.status === "ready") {
      eligibleIds.push(task.id);
      continue;
    }
    const reasons: TaskReadinessBlocker[] = readyTask?.blockers.length
      ? readyTask.blockers
      : [
          {
            code: "READINESS_MISSING_TASK",
            message: `Task "${task.id}" is not ready according to the supplied readiness result.`,
          },
        ];
    blockedTasks.push({
      taskId: task.id,
      title: task.title,
      status: "blocked",
      reasons,
    });
  }
  const blockers = collectMergedBlockers(blockedTasks);
  if (blockedTasks.length === 0) {
    return {
      admitted: true,
      readiness,
      originalTaskIds,
      executedTaskIds: originalTaskIds,
      skippedTasks: [],
      blockers: [],
    };
  }
  if (!allowPartial) {
    return {
      admitted: false,
      errorCode: "READINESS_BLOCKED",
      readiness,
      originalTaskIds,
      executedTaskIds: [],
      skippedTasks: blockedTasks,
      blockers,
    };
  }
  if (eligibleIds.length === 0) {
    return {
      admitted: false,
      errorCode: "NO_ELIGIBLE_TASKS",
      readiness,
      originalTaskIds,
      executedTaskIds: [],
      skippedTasks: blockedTasks,
      blockers,
    };
  }
  return {
    admitted: true,
    readiness,
    originalTaskIds,
    executedTaskIds: eligibleIds,
    skippedTasks: blockedTasks,
    blockers,
  };
}

export class AdmissionError extends Error {
  readonly code: NonNullable<AdmissionResult["errorCode"]>;
  readonly admission: AdmissionResult;
  readonly readiness: ReadinessResult;

  constructor(admission: AdmissionResult) {
    super(
      admission.errorCode === "NO_ELIGIBLE_TASKS"
        ? "No eligible tasks remain after readiness checks."
        : admission.errorCode === "EMPTY_SELECTION"
          ? "No tasks matched the selected filters."
          : admission.errorCode === "INVALID_SELECTION"
            ? "Task selection is invalid."
            : "One or more selected tasks are blocked by readiness checks.",
    );
    this.name = "AdmissionError";
    this.code = admission.errorCode ?? "READINESS_BLOCKED";
    this.admission = admission;
    this.readiness = admission.readiness;
  }
}

export function assertAdmitted(admission: AdmissionResult): void {
  if (!admission.admitted) throw new AdmissionError(admission);
}

export async function inspectAgentServerDeployment(
  input: InspectAgentServerDeploymentInput,
): Promise<AgentDeploymentInspection> {
  const observedAt = input.observedAt ?? new Date().toISOString();
  const connectionId = input.connectionId ?? input.connection?.id ?? "";
  const client = input.client ?? (input.connection
    ? new AgentServerClient({
        baseUrl: input.connection.baseUrl,
        apiKey: input.connection.apiKey,
        ...(input.connection.headers ? { headers: input.connection.headers } : {}),
      })
    : undefined);
  if (!client || !connectionId) {
    throw new Error("inspectAgentServerDeployment requires a client and connectionId (or connection with id)");
  }
  const capabilities: TargetCapabilities = input.capabilities
    ? { ...input.capabilities }
    : { ...NATIVE_AGENT_SERVER_CAPABILITIES };
  const warnings: ReadinessWarning[] = [];
  const unverified: UnverifiedReadiness[] = [];
  const limitations = [
    "Readiness uses Agent Server metadata and read-only GET endpoints; no task actions, model calls, or retrieval queries are executed.",
    "Session-scoped approval policies do not apply to deployment readiness; org and agent scopes are evaluated.",
    "Knowledge readiness is derived from collection metadata and active index revision, not from retrieval queries.",
    "Tool schema and permissions are verified from the pinned tool version metadata when available.",
  ];
  const baseDeployment: DeploymentIdentity = {
    connectionId,
    agentId: input.agentId,
    versionId: input.versionId ?? "",
    deploymentId: input.deploymentId ?? "",
  };
  const unresolved = (
    code: string,
    reason: string,
    deployment: DeploymentIdentity = baseDeployment,
  ): AgentDeploymentInspection => {
    warnings.push({ code, message: reason });
    unverified.push({ code, message: reason });
    return {
      deployment,
      resolution: { resolved: false, code, reason },
      tools: [],
      knowledge: [],
      knowledgeBindingsVerified: false,
      approvalPolicies: [],
      approvalPoliciesVerified: false,
      builtinTools: [],
      capabilities,
      warnings,
      unverified,
      limitations,
      observedAt,
    };
  };

  let detail: Record<string, unknown>;
  try {
    detail = await client.agent(input.agentId);
  } catch (error) {
    return unresolved("AGENT_INSPECTION_FAILED", `Agent "${input.agentId}" could not be inspected: ${errorMessage(error)}`);
  }
  const agent = asObject(detail.agent);
  const agentName = asString(agent?.name);
  const versions = Array.isArray(detail.versions)
    ? detail.versions.map(asObject).filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];
  const deployments = Array.isArray(detail.deployments)
    ? detail.deployments.map(asObject).filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];
  const withAgentName = (deployment: DeploymentIdentity): DeploymentIdentity => ({
    ...deployment,
    ...(agentName ? { agentName } : {}),
  });
  let versionId = input.versionId;
  let deploymentId = input.deploymentId;
  if (deploymentId) {
    const deployment = deployments.find((entry) => asString(entry.id) === deploymentId);
    if (!deployment) {
      return unresolved(
        "DEPLOYMENT_NOT_FOUND",
        `Deployment "${deploymentId}" was not found on agent "${input.agentId}".`,
        withAgentName(baseDeployment),
      );
    }
    const deployedVersionId = asString(deployment.version_id ?? deployment.versionId);
    if (!deployedVersionId) {
      return unresolved(
        "DEPLOYMENT_VERSION_UNRESOLVED",
        `Deployment "${deploymentId}" does not identify a published version.`,
        withAgentName(baseDeployment),
      );
    }
    if (versionId && versionId !== deployedVersionId) {
      return unresolved(
        "DEPLOYMENT_VERSION_MISMATCH",
        `Pinned version "${versionId}" does not match deployment "${deploymentId}" version "${deployedVersionId}".`,
        withAgentName({ ...baseDeployment, versionId, deploymentId }),
      );
    }
    versionId = deployedVersionId;
  } else if (!versionId) {
    return unresolved(
      "DEPLOYMENT_NOT_PINNED",
      "Target must pin a deploymentId or published versionId; newest versions are never inferred.",
      withAgentName(baseDeployment),
    );
  }
  const version = versions.find((entry) => asString(entry.id) === versionId);
  if (!version) {
    return unresolved(
      "VERSION_NOT_FOUND",
      `Published version "${versionId}" was not found on agent "${input.agentId}".`,
      withAgentName({ ...baseDeployment, versionId, ...(deploymentId ? { deploymentId } : {}) }),
    );
  }
  const resolvedVersionId = asString(version.id) ?? versionId;
  const agentVersion = asNumber(version.version);
  const configHash = asString(version.config_hash ?? version.configHash);
  const config = asObject(version.config) ?? {};
  const deployment: DeploymentIdentity = withAgentName({
    connectionId,
    agentId: input.agentId,
    versionId: resolvedVersionId,
    deploymentId: deploymentId ?? "",
    ...(agentVersion !== undefined ? { agentVersion } : {}),
    ...(configHash ? { configHash } : {}),
  });
  const resolution: AgentDeploymentResolution = { resolved: true };

  // Tools: version bindings are authoritative; inline config tools are fallback for legacy versions.
  const toolsById = new Map<string, AgentDeploymentTool>();
  const tools: AgentDeploymentTool[] = [];
  let toolsList: Record<string, unknown>[] = [];
  try {
    toolsList = await client.tools();
  } catch (error) {
    const message = `Tool registry could not be inspected: ${errorMessage(error)}`;
    warnings.push({ code: "TOOL_REGISTRY_UNVERIFIED", message });
    unverified.push({ code: "TOOL_REGISTRY_UNVERIFIED", message });
  }
  const toolListById = new Map<string, Record<string, unknown>>();
  for (const row of toolsList) {
    const id = asString(row.id);
    if (id) toolListById.set(id, row);
  }
  const bindings = Array.isArray(version.bindings)
    ? version.bindings.map(asObject).filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];

  const noteUnverified = (code: string, message: string) => {
    if (!warnings.some((entry) => entry.code === code && entry.message === message)) {
      warnings.push({ code, message });
    }
    if (!unverified.some((entry) => entry.code === code && entry.message === message)) {
      unverified.push({ code, message });
    }
  };

  type McpConnectionLoad =
    | { state: "found"; connection: Record<string, unknown>; tools?: Record<string, unknown>[] }
    | { state: "missing" }
    | { state: "error"; message: string };
  const mcpConnectionCache = new Map<string, Promise<McpConnectionLoad>>();
  let mcpListCache: Promise<Map<string, Record<string, unknown>> | undefined> | undefined;
  const loadMcpConnection = (id: string): Promise<McpConnectionLoad> => {
    const cached = mcpConnectionCache.get(id);
    if (cached) return cached;
    const promise = (async (): Promise<McpConnectionLoad> => {
      const clientWithDetail = client as AgentServerClient & {
        mcpConnection?: (connectionId: string) => Promise<Record<string, unknown> | undefined>;
      };
      if (typeof clientWithDetail.mcpConnection === "function") {
        try {
          const connection = await clientWithDetail.mcpConnection(id);
          if (!connection) return { state: "missing" };
          let tools: Record<string, unknown>[] | undefined;
          if (Array.isArray(connection.tools)) {
            tools = connection.tools
              .map(asObject)
              .filter((entry): entry is Record<string, unknown> => Boolean(entry));
          } else if (typeof client.mcpConnectionTools === "function") {
            try {
              tools = await client.mcpConnectionTools(id);
            } catch {
              tools = undefined;
            }
          }
          return { state: "found", connection, ...(tools ? { tools } : {}) };
        } catch (error) {
          if (/HTTP 404/.test(errorMessage(error))) return { state: "missing" };
          return { state: "error", message: errorMessage(error) };
        }
      }
      try {
        if (!mcpListCache) {
          mcpListCache = client
            .mcpConnections()
            .then((rows) => {
              const map = new Map<string, Record<string, unknown>>();
              for (const row of rows) {
                const rowId = asString(row.id);
                if (rowId) map.set(rowId, row);
              }
              return map;
            })
            .catch(() => undefined);
        }
        const map = await mcpListCache;
        if (!map) return { state: "error", message: "MCP connections could not be inspected" };
        const connection = map.get(id);
        if (!connection) return { state: "missing" };
        let tools: Record<string, unknown>[] | undefined;
        if (typeof client.mcpConnectionTools === "function") {
          try {
            tools = await client.mcpConnectionTools(id);
          } catch {
            tools = undefined;
          }
        }
        return { state: "found", connection, ...(tools ? { tools } : {}) };
      } catch (error) {
        return { state: "error", message: errorMessage(error) };
      }
    })();
    mcpConnectionCache.set(id, promise);
    return promise;
  };

  type HttpConnectionLoad =
    | { state: "found"; connection: Record<string, unknown> }
    | { state: "missing" }
    | { state: "error"; message: string };
  const httpConnectionCache = new Map<string, Promise<HttpConnectionLoad>>();
  let httpListCache: Promise<Map<string, Record<string, unknown>> | undefined> | undefined;
  const loadHttpConnection = (id: string): Promise<HttpConnectionLoad> => {
    const cached = httpConnectionCache.get(id);
    if (cached) return cached;
    const promise = (async (): Promise<HttpConnectionLoad> => {
      const clientWithDetail = client as AgentServerClient & {
        httpConnection?: (connectionId: string) => Promise<Record<string, unknown> | undefined>;
      };
      if (typeof clientWithDetail.httpConnection === "function") {
        try {
          const connection = await clientWithDetail.httpConnection(id);
          if (!connection) return { state: "missing" };
          return { state: "found", connection };
        } catch (error) {
          if (/HTTP 404/.test(errorMessage(error))) return { state: "missing" };
          return { state: "error", message: errorMessage(error) };
        }
      }
      try {
        if (!httpListCache) {
          httpListCache = client
            .httpConnections()
            .then((rows) => {
              const map = new Map<string, Record<string, unknown>>();
              for (const row of rows) {
                const rowId = asString(row.id) ?? asString(row.nativeId);
                if (rowId) map.set(rowId, row);
              }
              return map;
            })
            .catch(() => undefined);
        }
        const map = await httpListCache;
        if (!map) return { state: "error", message: "HTTP connections could not be inspected" };
        const connection = map.get(id);
        if (!connection) return { state: "missing" };
        return { state: "found", connection };
      } catch (error) {
        return { state: "error", message: errorMessage(error) };
      }
    })();
    httpConnectionCache.set(id, promise);
    return promise;
  };

  const inspectTool = async (
    toolId: string,
    binding: { toolVersionId?: string; version?: number } | undefined,
    inlineConfig?: Record<string, unknown>,
  ): Promise<AgentDeploymentTool> => {
    const listRow = toolListById.get(toolId);
    let detailTool: Record<string, unknown> | undefined;
    let detailVersions: Record<string, unknown>[] = [];
    let detailVerified = false;
    if (toolId) {
      try {
        const result = await client.tool(toolId);
        detailTool = result.tool;
        detailVersions = [...result.versions].sort(
          (a, b) => (asNumber(b.version) ?? 0) - (asNumber(a.version) ?? 0),
        );
        detailVerified = Boolean(detailTool);
      } catch {
        detailVerified = false;
      }
    }
    const bound = Boolean(binding);
    let versionRow: Record<string, unknown> | undefined;
    let versionBindingUnresolved = false;
    if (binding?.toolVersionId) {
      versionRow = detailVersions.find((entry) => asString(entry.id) === binding.toolVersionId);
      if (!versionRow) versionBindingUnresolved = true;
    } else if (binding?.version !== undefined) {
      versionRow = detailVersions.find((entry) => asNumber(entry.version) === binding.version);
      if (!versionRow) versionBindingUnresolved = true;
    } else if (binding && !inlineConfig) {
      versionBindingUnresolved = true;
    } else if (!binding && !inlineConfig && toolId) {
      // Legacy config.toolIds without immutable bindings resolve the newest version at runtime.
      versionRow = detailVersions[0];
      if (!versionRow) versionBindingUnresolved = true;
    }
    const versionVerified = Boolean(versionRow) || (Boolean(inlineConfig) && !binding);
    const versionConfig = asObject(versionRow?.config) ?? (inlineConfig && !binding ? inlineConfig : undefined);
    const toolLevelConfig = asObject(detailTool?.config) ?? asObject(listRow?.config);
    const configSource = versionConfig ?? (versionBindingUnresolved ? undefined : toolLevelConfig);
    const name = inlineConfig
      ? (asString(inlineConfig.name) ?? toolId)
      : (asString(detailTool?.name) ??
        asString(listRow?.name) ??
        asString(configSource?.name) ??
        toolId);
    const kind =
      asString(detailTool?.kind) ??
      asString(listRow?.kind) ??
      asString(inlineConfig?.kind) ??
      asString(configSource?.kind);
    const rawSource = asString(configSource?.source) ?? asString(listRow?.source);
    const mcp = asObject(configSource?.mcp);
    const mcpConnectionId = asString(mcp?.connectionId);
    const isMcp = kind === "mcp" || rawSource === "mcp" || Boolean(mcpConnectionId);
    const source = isMcp ? "mcp" : rawSource;
    const bindingRisk = asString(configSource?.risk);
    const configAnnotationRisk = isMcp
      ? undefined
      : riskFromAnnotations(asObject(configSource?.annotations));
    const fallbackRisk =
      !versionConfig && !inlineConfig
        ? asString(listRow?.risk) ?? asString(toolLevelConfig?.risk)
        : undefined;
    const schemaCandidate =
      versionRow?.schema ??
      (versionConfig ? versionConfig.inputSchema : undefined) ??
      (versionBindingUnresolved
        ? undefined
        : detailTool?.schema ??
          (toolLevelConfig ? toolLevelConfig.inputSchema : undefined) ??
          listRow?.schema);
    const schemaVerified =
      !isMcp &&
      Boolean(
        (versionRow && isJsonObject(versionRow.schema)) ||
          (versionConfig && isJsonObject(versionConfig.inputSchema)),
      );

    let requiredPermissions: string[] = [];
    let permissionsVerified = false;
    if (configSource !== undefined) {
      if (configSource.requiredGrants !== undefined) {
        requiredPermissions = asStringArray(configSource.requiredGrants);
        permissionsVerified = true;
      } else if (!bound && isMcp && mcp?.requiredGrants !== undefined) {
        requiredPermissions = asStringArray(mcp.requiredGrants);
        permissionsVerified = true;
      } else if (!bound) {
        requiredPermissions = [];
        permissionsVerified = true;
      } else {
        requiredPermissions = asStringArray(mcp?.requiredGrants);
      }
    }

    const rawTopApproval = configSource?.requiresApproval;
    const rawMcpApproval = isMcp ? mcp?.requiresApproval : undefined;
    let requiresApproval: boolean | undefined;
    let requiresApprovalUnknown = false;
    if (configSource === undefined) {
      requiresApprovalUnknown = true;
    } else if (rawTopApproval !== undefined) {
      if (typeof rawTopApproval === "boolean") requiresApproval = rawTopApproval;
      else requiresApprovalUnknown = true;
    } else if (bound) {
      // agent_version_tools.policy.requiresApproval is not exposed by the API.
      requiresApprovalUnknown = true;
    } else if (rawMcpApproval !== undefined) {
      if (typeof rawMcpApproval === "boolean") requiresApproval = rawMcpApproval;
      else requiresApprovalUnknown = true;
    } else {
      requiresApproval = false;
    }

    let mcpServerName =
      asString(configSource?.mcpServerName) ??
      asString(mcp?.serverName) ??
      asString(mcp?.mcpServerName);
    let mcpConnectionRisk: string | undefined;
    let connectionIdValue: string | undefined;
    let connectionVerified: boolean | undefined;
    let connectionStatus: string | undefined;
    let mcpOperations: AgentDeploymentMcpOperation[] | undefined;
    let mcpOperationsVerified: boolean | undefined;
    if (isMcp) {
      mcpOperations = [];
      mcpOperationsVerified = false;
      if (!mcpConnectionId) {
        connectionVerified = true;
        connectionStatus = "missing";
        mcpOperationsVerified = true;
      } else {
        const loaded = await loadMcpConnection(mcpConnectionId);
        if (loaded.state === "found") {
          connectionVerified = true;
          connectionStatus = asString(loaded.connection.status) ?? "unknown";
          mcpServerName = asString(loaded.connection.name) ?? mcpServerName;
          const connectionAuth =
            asObject(loaded.connection.auth_config) ?? asObject(loaded.connection.authConfig);
          mcpConnectionRisk = asString(connectionAuth?.risk);
          if (loaded.tools) {
            const connectionInclude = Array.isArray(connectionAuth?.includeTools)
              ? connectionAuth.includeTools.map(String)
              : undefined;
            const include = Array.isArray(mcp?.includeTools) ? mcp.includeTools.map(String) : undefined;
            const prefix = asString(mcp?.prefix) ?? "";
            const descriptors: Array<{ toolName: string; inputSchema?: JsonObject; risk?: string }> = [];
            for (const row of loaded.tools) {
              const toolName = asString(row.name);
              if (!toolName) continue;
              if (connectionInclude && !connectionInclude.includes(toolName)) continue;
              const rawSchema = row.input_schema ?? row.inputSchema;
              const inputSchema = isJsonObject(rawSchema) ? jsonClone(rawSchema) : undefined;
              const annotations = asObject(row.annotations);
              const annotationRisk = riskFromAnnotations(annotations);
              const operationRisk = bindingRisk ?? mcpConnectionRisk ?? annotationRisk;
              descriptors.push({
                toolName,
                ...(inputSchema ? { inputSchema } : {}),
                ...(operationRisk ? { risk: operationRisk } : {}),
              });
            }
            const filtered = include
              ? descriptors.filter((descriptor) => include.includes(descriptor.toolName))
              : descriptors;
            mcpOperations = filtered.map((descriptor) => ({
              toolName: descriptor.toolName,
              exposedName: normalizeModelToolName(`${prefix}${descriptor.toolName}`),
              ...(descriptor.inputSchema ? { inputSchema: descriptor.inputSchema } : {}),
              ...(descriptor.risk ? { risk: descriptor.risk } : {}),
              schemaVerified: Boolean(descriptor.inputSchema),
              detailVerified: true,
            }));
            mcpOperationsVerified = true;
          }
        } else if (loaded.state === "missing") {
          connectionVerified = true;
          connectionStatus = "missing";
          mcpOperations = [];
          mcpOperationsVerified = true;
        } else {
          connectionVerified = false;
          noteUnverified(
            "MCP_CONNECTION_UNVERIFIED",
            `MCP connection "${mcpConnectionId}" could not be inspected: ${loaded.message}`,
          );
        }
      }
      if (!mcpOperationsVerified && Array.isArray(mcp?.includeTools)) {
        const prefix = asString(mcp?.prefix) ?? "";
        mcpOperations = mcp.includeTools
          .map(String)
          .filter((entry) => entry.trim().length > 0)
          .map((toolName) => ({
            toolName,
            exposedName: normalizeModelToolName(`${prefix}${toolName}`),
            schemaVerified: false,
            detailVerified: false,
          }));
      }
    } else {
      const rawConnectionId = asString(configSource?.connectionId) ?? asString(detailTool?.httpConnectionId);
      if ((kind === "http" || rawSource === "http") && rawConnectionId) {
        connectionIdValue = rawConnectionId;
        const loaded = await loadHttpConnection(rawConnectionId);
        if (loaded.state === "found") {
          connectionVerified = true;
          connectionStatus = asString(loaded.connection.status) ?? "unknown";
        } else if (loaded.state === "missing") {
          connectionVerified = true;
          connectionStatus = "missing";
        } else {
          connectionVerified = false;
          noteUnverified(
            "HTTP_CONNECTION_UNVERIFIED",
            `HTTP connection "${rawConnectionId}" could not be inspected: ${loaded.message}`,
          );
        }
      }
    }
    const risk = isMcp
      ? (bindingRisk ?? mcpConnectionRisk ?? fallbackRisk)
      : (bindingRisk ?? configAnnotationRisk ?? fallbackRisk);
    const singleOperation = mcpOperations?.length === 1 ? mcpOperations[0] : undefined;
    const mcpToolName =
      singleOperation?.toolName ??
      asString(configSource?.mcpToolName) ??
      asString(mcp?.toolName);
    const entry: AgentDeploymentTool = {
      toolId,
      ...(binding?.toolVersionId ? { toolVersionId: binding.toolVersionId } : {}),
      ...(asNumber(versionRow?.version) !== undefined
        ? { version: asNumber(versionRow?.version)! }
        : binding?.version !== undefined
          ? { version: binding.version }
          : {}),
      name,
      ...(kind ? { kind } : {}),
      ...(source ? { source } : {}),
      ...(risk ? { risk } : {}),
      ...(isJsonObject(schemaCandidate) ? { inputSchema: jsonClone(schemaCandidate) } : {}),
      requiredPermissions,
      ...(requiresApproval !== undefined ? { requiresApproval } : {}),
      ...(requiresApprovalUnknown ? { requiresApprovalUnknown: true } : {}),
      ...(mcpConnectionId ? { mcpConnectionId } : {}),
      ...(mcpServerName ? { mcpServerName } : {}),
      ...(mcpToolName ? { mcpToolName } : {}),
      ...(isMcp ? { mcpOperations: mcpOperations ?? [], mcpOperationsVerified: mcpOperationsVerified === true } : {}),
      ...(connectionIdValue ? { connectionId: connectionIdValue } : {}),
      ...(connectionVerified !== undefined ? { connectionVerified } : {}),
      ...(connectionStatus ? { connectionStatus } : {}),
      ...(!isMcp && asString(configSource?.target) ? { target: asString(configSource?.target)! } : {}),
      detailVerified: detailVerified || Boolean(inlineConfig),
      versionVerified,
      ...(versionBindingUnresolved ? { versionBindingUnresolved: true } : {}),
      schemaVerified,
      permissionsVerified,
      ...(inlineConfig ? { inline: true } : {}),
    };
    return entry;
  };

  for (const binding of bindings) {
    const toolId = asString(binding.toolId);
    if (!toolId || toolsById.has(toolId)) continue;
    const entry = await inspectTool(toolId, {
      ...(asString(binding.toolVersionId) ? { toolVersionId: asString(binding.toolVersionId)! } : {}),
      ...(asNumber(binding.version) !== undefined ? { version: asNumber(binding.version)! } : {}),
    });
    toolsById.set(toolId, entry);
    tools.push(entry);
  }
  const configuredToolIds = asStringArray(config.toolIds);
  for (const toolId of configuredToolIds) {
    if (toolsById.has(toolId)) continue;
    const entry = await inspectTool(toolId, undefined);
    toolsById.set(toolId, entry);
    tools.push(entry);
  }
  const inlineTools = Array.isArray(config.tools) ? config.tools.map(asObject).filter((entry): entry is Record<string, unknown> => Boolean(entry)) : [];
  for (const inline of inlineTools) {
    const inlineName = asString(inline.name);
    if (!inlineName) continue;
    if (tools.some((tool) => tool.name === inlineName)) continue;
    // Inline config is part of the pinned version config, but has no stable registry id here.
    const entry = await inspectTool("", undefined, inline);
    tools.push(entry);
  }

  // Knowledge: version-specific bindings plus config.knowledgeBaseIds.
  const knowledgeById = new Map<string, AgentDeploymentKnowledge>();
  let knowledgeBindingsVerified = false;
  let bindingRows: Record<string, unknown>[] = [];
  try {
    const result = await client.agentKnowledgeBases(input.agentId, resolvedVersionId);
    bindingRows = result.knowledgeBases;
    knowledgeBindingsVerified = true;
  } catch (error) {
    const message = `Agent knowledge bindings could not be inspected: ${errorMessage(error)}`;
    warnings.push({ code: "KNOWLEDGE_BINDINGS_UNVERIFIED", message });
    unverified.push({ code: "KNOWLEDGE_BINDINGS_UNVERIFIED", message });
  }
  const attachmentByKbId = new Map<string, Record<string, unknown>>();
  for (const row of bindingRows) {
    const kbId = asString(row.kb_id ?? row.kbId ?? row.knowledgeBaseId);
    if (kbId) attachmentByKbId.set(kbId, row);
  }
  const configuredKnowledgeIds = asStringArray(config.knowledgeBaseIds);
  const knowledgeIds = [...new Set([...attachmentByKbId.keys(), ...configuredKnowledgeIds])];
  for (const kbId of knowledgeIds) {
    const attachment = attachmentByKbId.get(kbId);
    let knowledgeBase: Record<string, unknown> | undefined;
    let stats: Record<string, unknown> | undefined;
    let detailVerified = false;
    try {
      const detailResult = await client.knowledgeBase(kbId);
      knowledgeBase = detailResult.knowledgeBase;
      stats = detailResult.stats;
      detailVerified = Boolean(knowledgeBase);
    } catch (error) {
      const message = `Knowledge collection "${kbId}" metadata could not be inspected: ${errorMessage(error)}`;
      warnings.push({ code: "KNOWLEDGE_DETAIL_UNVERIFIED", message });
      unverified.push({ code: "KNOWLEDGE_DETAIL_UNVERIFIED", message });
    }
    const activeIndexVersion = asNumber(knowledgeBase?.active_index_version ?? knowledgeBase?.activeIndexVersion);
    const contentRevision =
      asString(knowledgeBase?.content_revision) ??
      asString(knowledgeBase?.contentRevision) ??
      asString(knowledgeBase?.active_content_revision);
    const documentCount =
      asNumber(knowledgeBase?.document_count) ??
      asNumber(stats?.document_count) ??
      asNumber(stats?.documents);
    const chunkCount =
      asNumber(knowledgeBase?.chunk_count) ??
      asNumber(stats?.chunk_count) ??
      asNumber(stats?.chunks);
    knowledgeById.set(kbId, {
      knowledgeBaseId: kbId,
      ...(asString(knowledgeBase?.name) ?? asString(attachment?.name) ?? asString(attachment?.kb_name)
        ? { name: asString(knowledgeBase?.name) ?? asString(attachment?.name) ?? asString(attachment?.kb_name) }
        : {}),
      attached: true,
      ...(attachment && typeof attachment.required === "boolean" ? { required: attachment.required } : {}),
      ...(asString(knowledgeBase?.status) ?? asString(attachment?.kb_status) ?? asString(attachment?.status)
        ? { status: asString(knowledgeBase?.status) ?? asString(attachment?.kb_status) ?? asString(attachment?.status) }
        : {}),
      ...(activeIndexVersion !== undefined ? { activeIndexVersion } : {}),
      ...(contentRevision ? { contentRevision } : {}),
      ...(documentCount !== undefined ? { documentCount } : {}),
      ...(chunkCount !== undefined ? { chunkCount } : {}),
      detailVerified,
    });
  }

  // Approval policies: org + agent scopes (session policies do not apply to deployments).
  const approvalPolicies: AgentDeploymentApprovalPolicyRow[] = [];
  let approvalPoliciesVerified = false;
  try {
    const rows = await client.approvalPolicies();
    approvalPoliciesVerified = true;
    for (const row of rows) {
      const scopeType = asString(row.scope_type ?? row.scopeType);
      const scopeId = asString(row.scope_id ?? row.scopeId) ?? "";
      const mode = asString(row.mode) ?? "";
      if (!scopeType) continue;
      if (scopeType !== "org" && !(scopeType === "agent" && scopeId === input.agentId)) continue;
      const autoReview = safeJsonObject(row.auto_review ?? row.autoReview);
      approvalPolicies.push({
        scopeType,
        scopeId,
        mode,
        rules: normalizePolicyRules(row.rules),
        ...(autoReview ? { autoReview } : {}),
        ...(row.locked === true ? { locked: true } : {}),
        ...(asNumber(row.version) !== undefined ? { version: asNumber(row.version)! } : {}),
      });
    }
  } catch (error) {
    const message = `Approval policies could not be inspected: ${errorMessage(error)}`;
    warnings.push({ code: "APPROVAL_POLICIES_UNVERIFIED", message });
    unverified.push({ code: "APPROVAL_POLICIES_UNVERIFIED", message });
  }

  const rawConfiguredApprovalPolicy = config.approvalPolicy;
  const configuredApprovalPolicy = safeJsonObject(rawConfiguredApprovalPolicy);
  const configuredApprovalPolicyInvalid =
    rawConfiguredApprovalPolicy !== undefined && rawConfiguredApprovalPolicy !== null && !configuredApprovalPolicy;

  return {
    deployment,
    resolution,
    tools,
    knowledge: [...knowledgeById.values()],
    knowledgeBindingsVerified,
    approvalPolicies,
    approvalPoliciesVerified,
    ...(configuredApprovalPolicy ? { configuredApprovalPolicy } : {}),
    ...(configuredApprovalPolicyInvalid ? { configuredApprovalPolicyInvalid: true } : {}),
    builtinTools: asStringArray(config.builtinTools),
    capabilities,
    warnings,
    unverified,
    limitations,
    observedAt,
  };
}

export async function checkAgentServerReadiness(
  input: CheckAgentServerReadinessInput,
): Promise<ReadinessResult> {
  const inspection = await inspectAgentServerDeployment({
    ...(input.client ? { client: input.client } : {}),
    ...(input.connection ? { connection: input.connection } : {}),
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    agentId: input.agentId,
    ...(input.versionId ? { versionId: input.versionId } : {}),
    ...(input.deploymentId ? { deploymentId: input.deploymentId } : {}),
    ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    ...(input.observedAt ? { observedAt: input.observedAt } : {}),
  });
  return evaluateSuiteReadiness({
    suite: input.suite,
    ...(input.suiteVersion !== undefined ? { suiteVersion: input.suiteVersion } : {}),
    targetId: input.targetId,
    inspection,
    ...(input.selection ? { selection: input.selection } : {}),
    ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    ...(input.observedAt ? { observedAt: input.observedAt } : {}),
  });
}
