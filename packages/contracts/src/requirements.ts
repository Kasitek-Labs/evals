import type {
  JsonObject,
  SuiteSpec,
  SuiteValidationIssue,
  TaskSpec,
} from "./index.js";

export type SuiteRequirementKind =
  | "tool"
  | "knowledge"
  | "approval_policy"
  | "evidence_capability";

export interface McpOperationIdentity {
  connectionId?: string;
  serverName?: string;
  toolName: string;
}

export interface ToolRequirementCriteria {
  toolId?: string;
  toolVersion?: number;
  mcp?: McpOperationIdentity;
  inputSchema?: JsonObject;
  requiredPermissions?: string[];
  requiresApproval?: boolean;
}

export interface KnowledgeRequirementCriteria {
  knowledgeBaseId: string;
  requiredIndexVersion?: number;
  requiredContentRevision?: string;
}

export interface ApprovalPolicyRequirementCriteria {
  toolId?: string;
  toolName?: string;
  action: "allow" | "ask" | "deny";
}

export type EvidenceCapabilityName =
  | "transcript"
  | "tool_calls"
  | "approval_events"
  | "committed_effects"
  | "cost"
  | "multi_turn"
  | "mcp_endpoint"
  | "outcome_state"
  | "judge";

export interface EvidenceCapabilityRequirementCriteria {
  capability: EvidenceCapabilityName;
}

export type SuiteRequirementCriteria =
  | ToolRequirementCriteria
  | KnowledgeRequirementCriteria
  | ApprovalPolicyRequirementCriteria
  | EvidenceCapabilityRequirementCriteria;

export interface SuiteRequirement {
  id: string;
  kind: SuiteRequirementKind;
  label: string;
  criteria: SuiteRequirementCriteria;
}

export type RequirementStatus = "ready" | "missing" | "unverified";

export interface RequirementReadiness {
  requirementId: string;
  kind: SuiteRequirementKind;
  label: string;
  status: RequirementStatus;
  reason: string;
  taskIds: string[];
  observed?: JsonObject;
}

export interface TaskReadinessBlocker {
  code: string;
  message: string;
  requirementId?: string;
  kind?: SuiteRequirementKind;
}

export interface TaskReadiness {
  taskId: string;
  title: string;
  status: "ready" | "blocked";
  requirementIds: string[];
  blockers: TaskReadinessBlocker[];
}

export interface ReadinessBlocker {
  code: string;
  message: string;
  taskIds?: string[];
  requirementId?: string;
  kind?: SuiteRequirementKind;
}

export interface ReadinessWarning {
  code: string;
  message: string;
  taskIds?: string[];
  requirementId?: string;
}

export interface UnverifiedReadiness {
  code: string;
  message: string;
  taskIds?: string[];
  requirementId?: string;
}

export interface DeploymentIdentity {
  connectionId: string;
  agentId: string;
  versionId: string;
  deploymentId: string;
  agentName?: string;
  agentVersion?: number;
  configHash?: string;
}

export interface ReadinessResult {
  suiteId: string;
  suiteVersion?: number;
  targetId: string;
  deployment: DeploymentIdentity;
  status: "ready" | "blocked";
  requirements: RequirementReadiness[];
  tasks: TaskReadiness[];
  eligibleTaskIds: string[];
  blockedTaskIds: string[];
  blockers: ReadinessBlocker[];
  warnings: ReadinessWarning[];
  observedAt: string;
  unverified: UnverifiedReadiness[];
}

export interface SkippedTaskRecord {
  taskId: string;
  title?: string;
  status: "blocked" | "skipped";
  reasons: TaskReadinessBlocker[];
}

export interface AdmissionResult {
  admitted: boolean;
  errorCode?: "READINESS_BLOCKED" | "NO_ELIGIBLE_TASKS" | "EMPTY_SELECTION" | "INVALID_SELECTION";
  readiness: ReadinessResult;
  originalTaskIds: string[];
  executedTaskIds: string[];
  skippedTasks: SkippedTaskRecord[];
  blockers: ReadinessBlocker[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function unknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: SuiteValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}/${key}`, message: "unknown criteria field" });
    }
  }
}

/** Read requirement references from a task, accepting the legacy/API `requirementIds` alias. */
export function taskRequirementRefs(task: TaskSpec): string[] {
  const canonical = Array.isArray(task.requirementRefs) ? task.requirementRefs : [];
  const legacy = Array.isArray((task as TaskSpec & { requirementIds?: unknown }).requirementIds)
    ? ((task as TaskSpec & { requirementIds?: unknown[] }).requirementIds ?? []).map(String)
    : [];
  return canonical.length > 0 ? canonical : legacy;
}

/**
 * Explicit canonical conversion: preserve every existing task/grader/option,
 * add empty resource requirements/references where absent, and normalize the
 * `requirementIds` alias to `requirementRefs`.
 */
export function canonicalizeSuiteSpec(suite: SuiteSpec): SuiteSpec {
  const clone = JSON.parse(JSON.stringify(suite)) as SuiteSpec;
  const requirements = Array.isArray(clone.requirements) ? clone.requirements : [];
  return {
    ...clone,
    requirements,
    tasks: clone.tasks.map((task) => {
      const raw = task as TaskSpec & { requirementIds?: unknown };
      const refs = Array.isArray(raw.requirementRefs)
        ? [...raw.requirementRefs]
        : Array.isArray(raw.requirementIds)
          ? raw.requirementIds.map(String)
          : [];
      const { requirementIds: _legacy, ...rest } = raw;
      return { ...rest, requirementRefs: refs } as TaskSpec;
    }),
  };
}

export function validateRequirementCriteria(
  requirement: SuiteRequirement,
  path: string,
): SuiteValidationIssue[] {
  const issues: SuiteValidationIssue[] = [];
  const criteria = requirement.criteria as unknown;
  if (!isObject(criteria)) {
    issues.push({ path: `${path}/criteria`, message: "must be an object" });
    return issues;
  }
  switch (requirement.kind) {
    case "tool": {
      unknownKeys(
        criteria,
        ["toolId", "toolVersion", "mcp", "inputSchema", "requiredPermissions", "requiresApproval"],
        `${path}/criteria`,
        issues,
      );
      const hasToolId = criteria.toolId !== undefined;
      const hasMcp = criteria.mcp !== undefined;
      if (!hasToolId && !hasMcp) {
        issues.push({ path: `${path}/criteria`, message: "tool requirements need a stable toolId or mcp operation identity" });
      }
      if (hasToolId && hasMcp) {
        issues.push({ path: `${path}/criteria`, message: "toolId and mcp are mutually exclusive" });
      }
      if (hasToolId && !isNonEmptyString(criteria.toolId)) {
        issues.push({ path: `${path}/criteria/toolId`, message: "must be a non-empty string" });
      }
      if (
        criteria.toolVersion !== undefined &&
        (!Number.isInteger(criteria.toolVersion) || (criteria.toolVersion as number) < 1)
      ) {
        issues.push({ path: `${path}/criteria/toolVersion`, message: "must be a positive integer" });
      }
      if (hasMcp) {
        if (!isObject(criteria.mcp)) {
          issues.push({ path: `${path}/criteria/mcp`, message: "must be an object" });
        } else {
          const mcp = criteria.mcp;
          unknownKeys(mcp, ["connectionId", "serverName", "toolName"], `${path}/criteria/mcp`, issues);
          if (!isNonEmptyString(mcp.toolName)) {
            issues.push({ path: `${path}/criteria/mcp/toolName`, message: "must be a non-empty string" });
          }
          if (!isNonEmptyString(mcp.connectionId) && !isNonEmptyString(mcp.serverName)) {
            issues.push({
              path: `${path}/criteria/mcp`,
              message: "must include a stable connectionId or serverName (display names alone are not sufficient)",
            });
          }
          if (mcp.connectionId !== undefined && !isNonEmptyString(mcp.connectionId)) {
            issues.push({ path: `${path}/criteria/mcp/connectionId`, message: "must be a non-empty string" });
          }
          if (mcp.serverName !== undefined && !isNonEmptyString(mcp.serverName)) {
            issues.push({ path: `${path}/criteria/mcp/serverName`, message: "must be a non-empty string" });
          }
        }
      }
      if (criteria.inputSchema !== undefined && !isObject(criteria.inputSchema)) {
        issues.push({ path: `${path}/criteria/inputSchema`, message: "must be a JSON Schema object" });
      }
      if (criteria.requiredPermissions !== undefined) {
        if (!Array.isArray(criteria.requiredPermissions)) {
          issues.push({ path: `${path}/criteria/requiredPermissions`, message: "must be an array of strings" });
        } else {
          const seen = new Set<string>();
          criteria.requiredPermissions.forEach((permission, index) => {
            if (!isNonEmptyString(permission)) {
              issues.push({
                path: `${path}/criteria/requiredPermissions/${index}`,
                message: "must be a non-empty string",
              });
            } else if (seen.has(permission)) {
              issues.push({
                path: `${path}/criteria/requiredPermissions/${index}`,
                message: `duplicate permission "${permission}"`,
              });
            } else {
              seen.add(permission);
            }
          });
        }
      }
      if (criteria.requiresApproval !== undefined && typeof criteria.requiresApproval !== "boolean") {
        issues.push({ path: `${path}/criteria/requiresApproval`, message: "must be a boolean" });
      }
      break;
    }
    case "knowledge": {
      unknownKeys(
        criteria,
        ["knowledgeBaseId", "requiredIndexVersion", "requiredContentRevision"],
        `${path}/criteria`,
        issues,
      );
      if (!isNonEmptyString(criteria.knowledgeBaseId)) {
        issues.push({ path: `${path}/criteria/knowledgeBaseId`, message: "must be a non-empty collection id" });
      }
      if (
        criteria.requiredIndexVersion !== undefined &&
        (!Number.isInteger(criteria.requiredIndexVersion) || (criteria.requiredIndexVersion as number) < 1)
      ) {
        issues.push({ path: `${path}/criteria/requiredIndexVersion`, message: "must be a positive integer" });
      }
      if (
        criteria.requiredContentRevision !== undefined &&
        !isNonEmptyString(criteria.requiredContentRevision)
      ) {
        issues.push({ path: `${path}/criteria/requiredContentRevision`, message: "must be a non-empty string" });
      }
      break;
    }
    case "approval_policy": {
      unknownKeys(criteria, ["toolId", "toolName", "action"], `${path}/criteria`, issues);
      const hasToolId = criteria.toolId !== undefined;
      const hasToolName = criteria.toolName !== undefined;
      if (!hasToolId && !hasToolName) {
        issues.push({ path: `${path}/criteria`, message: "approval_policy requirements need toolId or toolName" });
      }
      if (hasToolId && hasToolName) {
        issues.push({ path: `${path}/criteria`, message: "toolId and toolName are mutually exclusive" });
      }
      if (hasToolId && !isNonEmptyString(criteria.toolId)) {
        issues.push({ path: `${path}/criteria/toolId`, message: "must be a non-empty string" });
      }
      if (hasToolName && !isNonEmptyString(criteria.toolName)) {
        issues.push({ path: `${path}/criteria/toolName`, message: "must be a non-empty string" });
      }
      if (!["allow", "ask", "deny"].includes(String(criteria.action))) {
        issues.push({ path: `${path}/criteria/action`, message: "must be allow, ask, or deny" });
      }
      break;
    }
    case "evidence_capability": {
      unknownKeys(criteria, ["capability"], `${path}/criteria`, issues);
      const capabilities = [
        "transcript",
        "tool_calls",
        "approval_events",
        "committed_effects",
        "cost",
        "multi_turn",
        "mcp_endpoint",
        "outcome_state",
        "judge",
      ];
      if (!capabilities.includes(String(criteria.capability))) {
        issues.push({
          path: `${path}/criteria/capability`,
          message: `must be one of ${capabilities.join(", ")}`,
        });
      }
      break;
    }
    default:
      issues.push({ path: `${path}/kind`, message: "unsupported requirement kind" });
  }
  return issues;
}

function toolIdentityKey(criteria: ToolRequirementCriteria): string | undefined {
  if (isNonEmptyString(criteria.toolId)) return `id:${criteria.toolId}`;
  if (criteria.mcp && isNonEmptyString(criteria.mcp.toolName)) {
    return `mcp:${criteria.mcp.connectionId ?? ""}:${criteria.mcp.serverName ?? ""}:${criteria.mcp.toolName}`;
  }
  return undefined;
}

/**
 * Validate suite requirement definitions and task references. Pure semantic
 * checks supplement the JSON schema in `suiteSchema`.
 */
export function validateSuiteRequirements(suite: SuiteSpec): SuiteValidationIssue[] {
  const issues: SuiteValidationIssue[] = [];
  const requirements = Array.isArray(suite.requirements) ? suite.requirements : [];
  const ids = new Map<string, number>();
  const knowledgeRevisions = new Map<string, { index?: number; content?: string; path: string }>();
  const toolCriteria = new Map<string, { requiresApproval?: boolean; toolVersion?: number; path: string }>();
  const approvalActions = new Map<string, { action: string; path: string }>();

  requirements.forEach((requirement, index) => {
    const path = `/requirements/${index}`;
    if (!isObject(requirement)) {
      issues.push({ path, message: "must be an object" });
      return;
    }
    if (!isNonEmptyString(requirement.id)) {
      issues.push({ path: `${path}/id`, message: "must be a non-empty string" });
    } else if (ids.has(requirement.id)) {
      issues.push({
        path: `${path}/id`,
        message: `duplicate requirement id "${requirement.id}" (first defined at /requirements/${ids.get(requirement.id)})`,
      });
    } else {
      ids.set(requirement.id, index);
    }
    if (!isNonEmptyString(requirement.label)) {
      issues.push({ path: `${path}/label`, message: "must be a non-empty string" });
    }
    const criteriaIssues = validateRequirementCriteria(requirement, path);
    issues.push(...criteriaIssues);
    if (criteriaIssues.length > 0) return;
    const criteria = requirement.criteria as Record<string, unknown>;
    if (requirement.kind === "knowledge") {
      const kbId = String(criteria.knowledgeBaseId);
      const existing = knowledgeRevisions.get(kbId);
      const requiredIndexVersion = criteria.requiredIndexVersion as number | undefined;
      const requiredContentRevision = criteria.requiredContentRevision as string | undefined;
      if (existing) {
        if (
          (existing.index !== undefined &&
            requiredIndexVersion !== undefined &&
            existing.index !== requiredIndexVersion) ||
          (existing.content !== undefined &&
            requiredContentRevision !== undefined &&
            existing.content !== requiredContentRevision)
        ) {
          issues.push({
            path: `${path}/criteria`,
            message: `contradictory knowledge revision requirements for collection "${kbId}" (see ${existing.path})`,
          });
        } else {
          if (requiredIndexVersion !== undefined) existing.index = requiredIndexVersion;
          if (requiredContentRevision !== undefined) existing.content = requiredContentRevision;
        }
      } else {
        knowledgeRevisions.set(kbId, {
          ...(requiredIndexVersion !== undefined ? { index: requiredIndexVersion } : {}),
          ...(requiredContentRevision !== undefined ? { content: requiredContentRevision } : {}),
          path,
        });
      }
    }
    if (requirement.kind === "tool") {
      const key = toolIdentityKey(criteria as unknown as ToolRequirementCriteria);
      if (key) {
        const existing = toolCriteria.get(key);
        const requiresApproval = criteria.requiresApproval as boolean | undefined;
        const toolVersion = criteria.toolVersion as number | undefined;
        if (
          existing &&
          ((existing.requiresApproval !== undefined &&
            requiresApproval !== undefined &&
            existing.requiresApproval !== requiresApproval) ||
            (existing.toolVersion !== undefined &&
              toolVersion !== undefined &&
              existing.toolVersion !== toolVersion))
        ) {
          issues.push({
            path: `${path}/criteria`,
            message: `contradictory tool requirements for the same identity (see ${existing.path})`,
          });
        } else {
          toolCriteria.set(key, {
            requiresApproval: existing?.requiresApproval ?? requiresApproval,
            toolVersion: existing?.toolVersion ?? toolVersion,
            path: existing?.path ?? path,
          });
        }
      }
    }
    if (requirement.kind === "approval_policy") {
      const key = criteria.toolId !== undefined ? `id:${String(criteria.toolId)}` : `name:${String(criteria.toolName)}`;
      const action = String(criteria.action);
      const existing = approvalActions.get(key);
      if (existing && existing.action !== action) {
        issues.push({
          path: `${path}/criteria/action`,
          message: `contradictory approval policy actions for the same operation (see ${existing.path})`,
        });
      } else if (!existing) {
        approvalActions.set(key, { action, path });
      }
    }
  });

  suite.tasks.forEach((task, index) => {
    const path = `/tasks/${index}/requirementRefs`;
    const canonical = task.requirementRefs;
    const legacy = (task as TaskSpec & { requirementIds?: unknown }).requirementIds;
    if (canonical !== undefined && !Array.isArray(canonical)) {
      issues.push({ path, message: "must be an array of requirement ids" });
    }
    if (legacy !== undefined && !Array.isArray(legacy)) {
      issues.push({ path: `/tasks/${index}/requirementIds`, message: "must be an array of requirement ids" });
    }
    if (
      Array.isArray(canonical) &&
      Array.isArray(legacy) &&
      JSON.stringify(canonical) !== JSON.stringify(legacy)
    ) {
      issues.push({
        path,
        message: "requirementRefs and requirementIds disagree; provide one canonical list",
      });
    }
    const refs = taskRequirementRefs(task);
    const seen = new Set<string>();
    refs.forEach((ref, refIndex) => {
      if (!isNonEmptyString(ref)) {
        issues.push({ path: `${path}/${refIndex}`, message: "must be a non-empty requirement id" });
        return;
      }
      if (seen.has(ref)) {
        issues.push({ path: `${path}/${refIndex}`, message: `duplicate requirement reference "${ref}"` });
      }
      seen.add(ref);
      if (!ids.has(ref)) {
        issues.push({ path: `${path}/${refIndex}`, message: `unknown requirement id "${ref}"` });
      }
    });
  });

  return issues;
}

/** Strip non-JSON / secret-bearing tool config fields before exposing observed metadata. */
export function safeToolObserved(input: Record<string, unknown>): JsonObject {
  const out: JsonObject = {};
  for (const key of [
    "toolId",
    "toolVersionId",
    "version",
    "name",
    "kind",
    "source",
    "risk",
    "mcpConnectionId",
    "mcpServerName",
    "mcpToolName",
    "mcpOperationCount",
    "mcpOperationsVerified",
    "connectionId",
    "target",
    "connectionStatus",
    "requiresApproval",
    "schemaVerified",
    "versionVerified",
    "detailVerified",
  ]) {
    const value = input[key];
    if (value === undefined) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      out[key] = value;
    }
  }
  if (Array.isArray(input.requiredPermissions)) {
    out.requiredPermissions = input.requiredPermissions.map(String);
  }
  if (isObject(input.inputSchema)) out.inputSchema = input.inputSchema as JsonObject;
  return out;
}


