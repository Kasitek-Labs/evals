import type { JsonObject } from "./index.js";

export const WORKSPACE_CONNECTION_SCHEMA_VERSION = "1.0" as const;

export type WorkspaceConnectionKind =
  | "model-provider"
  | "tool"
  | "web-search"
  | "mcp"
  | "agent-server";

export type WorkspaceConnectionAuthType = "api-key" | "bearer" | "oauth" | "none";

export type WorkspaceConnectionStatus = "active" | "revoked" | "expired" | "error";

export type WorkspaceConnectionPermission = "manage" | "use";

export interface WorkspaceConnectionHealth {
  status: "unknown" | "ok" | "error";
  checkedAt?: string;
  message?: string;
}

export interface WorkspaceConnectionRecord {
  schemaVersion: typeof WORKSPACE_CONNECTION_SCHEMA_VERSION;
  id: string;
  revision: number;
  workspaceId: string;
  name: string;
  kind: WorkspaceConnectionKind;
  /** Provider, tool or service identifier, for example "openai", "linear" or "crm". */
  service: string;
  /** Verified destination base URL. Never contains inline credentials. */
  destination: string;
  authType: WorkspaceConnectionAuthType;
  description?: string;
  accountId?: string;
  tenantId?: string;
  permittedResources?: string[];
  scopes?: string[];
  allowedTools?: string[];
  owner: string;
  status: WorkspaceConnectionStatus;
  health: WorkspaceConnectionHealth;
  expiresAt?: string;
  /** Vault/local secret reference name; never the secret value. */
  secretRef?: string;
  secretVersion: number;
  hasSecret: boolean;
  maskedSecret?: string | null;
  /** Hash of the last observed tool schema (MCP/tool connections). */
  toolSchemaDigest?: string;
  /** Stable hash of non-secret connection configuration and metadata. */
  configFingerprint: string;
  createdAt: string;
  updatedAt: string;
  rotatedAt?: string;
  reauthorizedAt?: string;
  revokedAt?: string;
  lastTestedAt?: string;
  lastUsedAt?: string;
  createdBy?: string;
  metadata?: JsonObject;
}

export interface WorkspaceConnectionAuditEvent {
  id: string;
  workspaceId: string;
  connectionId: string;
  action:
    | "created"
    | "updated"
    | "secret_rotated"
    | "reauthorized"
    | "revoked"
    | "deleted"
    | "tested"
    | "used"
    | "access_denied"
    | "deletion_blocked";
  actor: string;
  actorPermissions?: WorkspaceConnectionPermission[];
  at: string;
  fingerprint?: string;
  detail?: JsonObject;
}

export interface WorkspaceConnectionTestCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface WorkspaceConnectionObservedTool {
  name: string;
  inputSchemaDigest?: string;
}

export interface WorkspaceConnectionObservation {
  accountId?: string;
  tenantId?: string;
  destination?: string;
  scopes?: string[];
  grantedScopes?: string[];
  tools?: WorkspaceConnectionObservedTool[];
  toolSchemaDigest?: string;
  serverVersion?: string;
  modelCount?: number;
  statusCode?: number;
}

export interface WorkspaceConnectionTestResult {
  ok: boolean;
  connectionId: string;
  workspaceId: string;
  kind: WorkspaceConnectionKind;
  checks: WorkspaceConnectionTestCheck[];
  blockers: string[];
  observed: WorkspaceConnectionObservation;
  /** Redacted evidence fingerprint pinning account, destination, scopes, tools and config revision. */
  fingerprint: string;
  testedAt: string;
}

export interface WorkspaceConnectionDependency {
  type: "profile" | "environment" | "plan";
  id: string;
  revision?: number;
  workspaceId: string;
  reference: string;
  detail?: string;
}

export interface WorkspaceConnectionDrift {
  field: string;
  baseline?: string;
  candidate?: string;
  message: string;
}

/** Logical requirement declared by a versioned profile; resolved on the execution host. */
export interface ProfileConnectionRequirement {
  /** Logical requirement/binding name referenced by host bindings and policy. */
  name: string;
  kind: WorkspaceConnectionKind;
  required?: boolean;
  /** Approved workspace connection id. The host resolves environment-specific mappings separately. */
  connectionRef?: string;
  scopes?: string[];
  allowedTools?: string[];
  effect?: "read" | "write" | "irreversible";
}

export interface ProfileConnectionBinding {
  requirement: string;
  connectionId: string;
  allowedTools?: string[];
}
