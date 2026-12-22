import type { ApprovalRecord, JsonObject, JsonValue, TrialExecution } from "./index.js";
import type { EnvironmentResetMode, RunnerPlacement } from "./environments.js";

export const ENVIRONMENT_HOST_PROTOCOL_VERSION = "1.0" as const;
export const ENVIRONMENT_LEASE_SCHEMA_VERSION = "1.0" as const;
export const RUNTIME_ADAPTER_CONTRACT_VERSION = "1.0" as const;

export type EnvironmentHostLifecyclePhase =
  | "reserved"
  | "preparing"
  | "ready"
  | "invoking"
  | "evidence"
  | "releasing"
  | "released"
  | "failed";

export type EnvironmentCleanupStatus = "pending" | "cleaned" | "failed" | "not_owned";

export type EnvironmentArm = "baseline" | "candidate" | "single";

export type EnvironmentResourceKind =
  | "container"
  | "network"
  | "volume"
  | "database"
  | "port"
  | "namespace"
  | "session"
  | "agent"
  | "binding"
  | "external-object"
  | "workdir";

export interface EnvironmentResourceRecord {
  id: string;
  kind: EnvironmentResourceKind;
  provider: string;
  /** Provider-local immutable identifier or name. Never a secret. */
  resourceId: string;
  scopeId: string;
  owned: boolean;
  labels?: Record<string, string>;
  createdAt: string;
  cleanupStatus: EnvironmentCleanupStatus;
  cleanupAttempts?: number;
  lastError?: string;
}

export interface EnvironmentLeaseRecord {
  schemaVersion: typeof ENVIRONMENT_LEASE_SCHEMA_VERSION;
  id: string;
  workspaceId: string;
  environmentId: string;
  environmentRevision: number;
  lifecycle?: "connected" | "ephemeral" | "persistent";
  executionId: string;
  jobId: string;
  arm: EnvironmentArm;
  attempt: number;
  /** Fencing epoch incremented on reassignment after expiry. */
  leaseEpoch: number;
  owner: string;
  scopeId: string;
  provider: string;
  phase: EnvironmentHostLifecyclePhase;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
  resources: EnvironmentResourceRecord[];
  cleanupStatus: EnvironmentCleanupStatus;
  resetStatus?: "not_applicable" | "seeded" | "reset" | "failed";
  quarantineId?: string;
  endpoint?: EnvironmentEndpoint;
  identity?: EnvironmentObservedIdentity;
  error?: string;
  releasedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Redacted, persistable record of one environment arm execution attempt. Never contains credentials. */
export interface EnvironmentArmExecutionRecord {
  arm: EnvironmentArm;
  environmentId: string;
  environmentRevision: number;
  lifecycle: "connected" | "ephemeral" | "persistent";
  providerConnectionRef?: string;
  targetConnectionRef?: string;
  scopeId: string;
  namespace: string;
  leaseId?: string;
  provider?: string;
  phase?: EnvironmentHostLifecyclePhase;
  cleanupStatus?: EnvironmentCleanupStatus;
  resetStatus?: EnvironmentLeaseRecord["resetStatus"];
  endpoint?: EnvironmentEndpoint;
  identity?: EnvironmentObservedIdentity;
  evidence?: EnvironmentEvidenceSnapshot;
  deployment?: {
    profileId: string;
    revision: number;
    contentHash?: string;
    agentId?: string;
    version?: number;
    deploymentId?: string;
    createdAgent?: boolean;
    createdVersion?: boolean;
  };
  credentialsResolved?: boolean;
  /** Redacted test-account binding receipt summary for the trial scope. */
  accountBindings?: JsonObject;
  /** Redacted external-operation receipt/cleanup summary for the trial scope. */
  externalOperations?: JsonObject;
  blockedReason?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface EnvironmentEndpoint {
  baseUrl?: string;
  /** Loopback-only binding when running locally. */
  hostPort?: number;
  mcpUrl?: string;
  workdir?: string;
}

export interface EnvironmentObservedIdentity {
  serverVersion?: string;
  buildId?: string;
  buildDigest?: string;
  agentId?: string;
  agentVersion?: number;
  connectionId?: string;
  accountId?: string;
  tenantId?: string;
  deploymentId?: string;
  unverified?: string[];
}

export interface EnvironmentDerivedScope {
  workspaceId: string;
  environmentId: string;
  environmentRevision: number;
  executionId: string;
  arm: EnvironmentArm;
  profileId: string;
  suiteId: string;
  caseId: string;
  repetition: number;
  /** Stable digest/id of the full scope path. */
  scopeId: string;
  /** Human-readable namespaced prefix; never used as a security boundary alone. */
  namespace: string;
  labels: Record<string, string>;
  trialKey: string;
}

export interface EnvironmentPreparationRequest {
  lease: EnvironmentLeaseRecord;
  environmentId: string;
  environmentRevision: number;
  lifecycle: "connected" | "ephemeral" | "persistent";
  adapterId: string;
  runtimeRef?: string;
  runtimeDigest?: string;
  connectionRef?: string;
  resetMode: EnvironmentResetMode;
  /** Portable network policy resolved from the environment definition. */
  network?: "none" | "approved-only";
  allowedDestinations?: string[];
  resourceLimits?: {
    cpu?: number;
    memoryMb?: number;
    diskMb?: number;
    pids?: number;
    timeoutSeconds?: number;
    maxCostUsd?: number;
  };
  scope: EnvironmentDerivedScope;
  /** Host-local runtime env for this lease (for example per-trial OTLP correlation). Never persisted. */
  runtimeEnv?: Record<string, string>;
  signal?: AbortSignal;
}

export interface EnvironmentHostCapabilityReport {
  runnerId: string;
  placement: RunnerPlacement;
  workspaceId?: string;
  adapters: string[];
  lifecycles: Array<"connected" | "ephemeral" | "persistent">;
  capabilities: string[];
  available: boolean;
  resetModes: EnvironmentResetMode[];
  approvedImages?: string[];
  approvedRuntimeRefs?: string[];
  approvedConnections?: string[];
  availableSecretRefs?: string[];
  maxConcurrency?: number;
  reason?: string;
}

/**
 * Host-side adapter contract. Implementations own runtime-specific infrastructure;
 * the portable engine never imports this interface or infrastructure modules.
 */
export interface EnvironmentHostAdapter {
  readonly id: string;
  readonly provider: string;
  discover(): Promise<EnvironmentHostCapabilityReport>;
  /** Called once per lease before provisioning. Must be idempotent per scope/lease. */
  prepare(request: EnvironmentPreparationRequest): Promise<{
    endpoint?: EnvironmentEndpoint;
    resources: EnvironmentResourceRecord[];
    identity?: EnvironmentObservedIdentity;
  }>;
  checkReadiness(input: {
    lease: EnvironmentLeaseRecord;
    expectedBuildDigest?: string;
    expectedBuildId?: string;
    connectionRef?: string;
    signal?: AbortSignal;
  }): Promise<EnvironmentObservedIdentity>;
  collectEvidence(input: { lease: EnvironmentLeaseRecord }): Promise<JsonObject>;
  /**
   * Optional host-side credential resolution for an active lease (for example
   * a freshly provisioned runtime's scoped API key). Values are returned only
   * to the authorised host process and must never be persisted on the lease,
   * preview, evidence or portable definitions.
   */
  resolveCredentials?(input: { lease: EnvironmentLeaseRecord }): Promise<Record<string, string>>;
  /** Idempotent cleanup of owned resources only. Never touches unrelated workloads. */
  cleanup(input: { lease: EnvironmentLeaseRecord; resources: EnvironmentResourceRecord[] }): Promise<{
    cleanupStatus: EnvironmentCleanupStatus;
    resources: EnvironmentResourceRecord[];
    failures: string[];
  }>;
  reconcile?(input: { leases: EnvironmentLeaseRecord[] }): Promise<{ leakedResourceIds: string[]; cleanedResourceIds: string[] }>;
}

export interface EnvironmentQuarantineRecord {
  id: string;
  workspaceId: string;
  provider: string;
  resourceId: string;
  scopeId?: string;
  leaseId?: string;
  reason: string;
  status: "active" | "released";
  cleanupVerified: boolean;
  createdAt: string;
  updatedAt: string;
  releasedAt?: string;
  resolution?: string;
}

export interface EnvironmentEvidenceSnapshot {
  leaseId: string;
  scopeId: string;
  arm: EnvironmentArm;
  capturedAt: string;
  lifecycle: "connected" | "persistent" | "ephemeral";
  identity?: EnvironmentObservedIdentity;
  cleanup: {
    status: EnvironmentCleanupStatus;
    failures: string[];
  };
  redacted: true;
  details: JsonObject;
}

export interface TestAccountBinding {
  requirement: string;
  connectionId: string;
  kind: string;
  destination: string;
  accountId?: string;
  tenantId?: string;
  scopes?: string[];
  allowedTools?: string[];
  secretRef?: string;
  configFingerprint: string;
  toolSchemaDigest?: string;
  effect?: "read" | "write" | "irreversible";
  ownedByRun: boolean;
  createdAt: string;
}

export interface TestAccountBindingReceipt {
  scopeId: string;
  bindings: TestAccountBinding[];
  redacted: true;
  createdAt: string;
  cleanupStatus: EnvironmentCleanupStatus;
  cleanupDetail?: string;
}

export interface ExternalOperationReceipt {
  id: string;
  workspaceId: string;
  scopeId: string;
  service: string;
  idempotencyKey: string;
  operation: string;
  objectId?: string;
  status: "pending" | "committed" | "verified" | "failed" | "cleaned";
  effect: "read" | "write" | "irreversible";
  createdAt: string;
  updatedAt: string;
  cleanupStatus?: EnvironmentCleanupStatus;
  detail?: JsonObject;
}

export type RuntimeAdapterKind =
  | "nexus-agent-server"
  | "codex"
  | "opencode"
  | "http-json"
  | "agno";

export interface RuntimeAdapterCapabilities {
  streaming?: boolean;
  toolCalls?: boolean;
  multiTurn?: boolean;
  cancellation?: boolean;
  filesystemDiff?: boolean;
  transcripts?: boolean;
  resourceLimits?: string[];
  networkDeny?: boolean;
  approvalChecks?: boolean;
}

export interface RuntimeVersionPin {
  kind: RuntimeAdapterKind;
  /** Immutable CLI/package/image version or digest. */
  version?: string;
  digest?: string;
  commit?: string;
  imageRef?: string;
}

export interface RuntimeWorkspaceInput {
  scopeId: string;
  taskId: string;
  trial: number;
  files?: Record<string, string>;
  repository?: { url?: string; commit?: string };
  cwd: string;
  network: "none" | "approved-only";
  allowedDestinations?: string[];
  resourceLimits?: EnvironmentPreparationRequest["resourceLimits"];
  /** Runner-local credential bindings for this invocation; never serialized to portable plans. */
  credentials?: Record<string, string>;
}

export interface RuntimeEvidence {
  redacted: true;
  transcript?: Array<{ role: string; content: string; toolName?: string; at?: string }>;
  toolActivity?: Array<{ name: string; arguments?: JsonObject; resultDigest?: string; status?: string; at?: string }>;
  filesystemDiff?: Array<{ path: string; change: "added" | "modified" | "deleted"; digest?: string }>;
  testResults?: Array<{ name: string; status: "passed" | "failed" | "skipped"; detail?: string }>;
  exitStatus?: number | null;
  durationMs?: number;
  resourceUsage?: { cpuMs?: number; peakMemoryMb?: number; diskMb?: number; pids?: number };
  cancellation?: { requested: boolean; delivered: boolean };
  unavailable?: string[];
}

export interface RuntimeInvocationResult {
  execution: TrialExecution;
  evidence: RuntimeEvidence;
}

export interface AgentRuntimeAdapter {
  readonly id: string;
  readonly kind: RuntimeAdapterKind;
  readonly contractVersion: typeof RUNTIME_ADAPTER_CONTRACT_VERSION;
  readonly capabilities: RuntimeAdapterCapabilities;
  /** Resolve and verify an immutable runtime version before any launch. */
  resolveVersion(pin: RuntimeVersionPin): Promise<{ resolved: RuntimeVersionPin; digest?: string }>;
  prepareWorkspace(input: RuntimeWorkspaceInput): Promise<{ id: string; cwd: string; cleanup(): Promise<void> }>;
  invoke(input: {
    workspace: { id: string; cwd: string };
    task: import("./index.js").TaskSpec;
    turns: Array<{ content: string }>;
    scope: EnvironmentDerivedScope;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Runner-local credential bindings; never serialized into portable plans. */
    credentials?: Record<string, string>;
    network?: "none" | "approved-only";
    allowedDestinations?: string[];
    resourceLimits?: RuntimeWorkspaceInput["resourceLimits"];
  }): Promise<RuntimeInvocationResult>;
  cancel(input: { workspaceId: string; reason?: string }): Promise<{ cancelled: boolean }>;
  collectEvidence(input: { workspaceId: string }): Promise<RuntimeEvidence>;
  cleanup(input: { workspaceId: string }): Promise<{ status: EnvironmentCleanupStatus; detail?: string }>;
}

export interface HostProtocolHello {
  type: "host.hello";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  hostId: string;
  placement: RunnerPlacement;
  capabilities: EnvironmentHostCapabilityReport[];
  quotas?: { maxConcurrentLeases?: number; maxCostUsd?: number };
  auditCursor?: string;
}

export interface HostProtocolLeaseRequest {
  type: "lease.request";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  requestId: string;
  workspaceId: string;
  environmentId: string;
  environmentRevision: number;
  executionId: string;
  jobId: string;
  arm: EnvironmentArm;
  attempt: number;
  scope: EnvironmentDerivedScope;
  ttlMs?: number;
}

export interface HostProtocolLeaseCancellation {
  type: "lease.cancel";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  leaseId: string;
  leaseEpoch: number;
  reason?: string;
}

export interface HostProtocolLeaseRenewal {
  type: "lease.renew";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  leaseId: string;
  leaseEpoch: number;
  ttlMs?: number;
}

export interface HostProtocolQuotaUpdate {
  type: "quota.update";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  workspaceId: string;
  maxConcurrentLeases?: number;
  maxCostUsd?: number;
}

export interface HostProtocolAuditEvent {
  type: "audit.event";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  eventId: string;
  workspaceId: string;
  actor: string;
  action: string;
  at: string;
  leaseId?: string;
  detail?: JsonObject;
}

export interface HostProtocolSecretResolutionRequest {
  type: "secret.resolve";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  requestId: string;
  leaseId: string;
  leaseEpoch: number;
  secretRef: string;
  destination: string;
}

export interface HostProtocolSecretResolutionResponse {
  type: "secret.resolved";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  requestId: string;
  /** Only the authorised host may resolve secret values; hosted side receives status only. */
  status: "resolved" | "denied" | "missing";
  maskedValue?: string;
  reason?: string;
}

export interface HostProtocolLeaseStatus {
  type: "lease.status";
  protocolVersion: typeof ENVIRONMENT_HOST_PROTOCOL_VERSION;
  lease: EnvironmentLeaseRecord;
  evidence?: EnvironmentEvidenceSnapshot;
}

export type HostProtocolToHost =
  | HostProtocolLeaseRequest
  | HostProtocolLeaseCancellation
  | HostProtocolLeaseRenewal
  | HostProtocolQuotaUpdate
  | HostProtocolSecretResolutionRequest;

export type HostProtocolToController =
  | HostProtocolHello
  | HostProtocolSecretResolutionResponse
  | HostProtocolLeaseStatus
  | HostProtocolAuditEvent;

export interface EnvironmentHostTransport {
  sendToHost(message: HostProtocolToHost): Promise<HostProtocolToController>;
  sendToController(message: HostProtocolToController): Promise<HostProtocolToHost>;
}

export interface RuntimeConformanceCase {
  name: string;
  pass: boolean;
  detail: string;
  evidence?: JsonValue;
}
