import type { JsonObject } from "./index.js";
import type { WorkspaceConnectionKind, WorkspaceConnectionStatus } from "./connections.js";
import type { PlanPreviewBlocker, PlatformBuildInfo } from "./release.js";

export const EVALUATION_ENVIRONMENT_SCHEMA_VERSION = "1.0" as const;
export const ENVIRONMENT_HOST_BINDING_SCHEMA_VERSION = "1.0" as const;

/**
 * How Spectra obtains the runtime for an agent under test.
 *
 * - connected: invoke an existing authorised agent through its supported interface.
 * - ephemeral: allocate an isolated runtime or task workspace per evaluation and destroy it.
 * - persistent: reuse an explicitly registered evaluation-only server with verified reset.
 */
export type EvaluationEnvironmentLifecycle = "connected" | "ephemeral" | "persistent";

export type EvaluationEnvironmentStatus = "draft" | "published" | "archived";

export type EvaluationToolMode = "real" | "disabled" | "mock" | "simulation" | "replay";

export type EvaluationToolEffect = "read" | "write" | "irreversible";

export type EnvironmentResetMode = "none" | "fresh" | "verified-reset";

export type RunnerPlacement = "local" | "private" | "managed";

export interface EvaluationToolPolicy {
  /** Logical tool or binding name referenced by profiles and suites. */
  name: string;
  /** Explicit effective mode. Unbound tools remain disabled; mocks are never substituted automatically. */
  mode: EvaluationToolMode;
  required?: boolean;
  /** Approved workspace connection reference. Required for real mode. */
  connectionRef?: string;
  /** Selected operations allowed on a real MCP/tool connection (least privilege). */
  allowedTools?: string[];
  /** Non-secret fixture identifier for mock, simulation or replay mode. */
  fixtureRef?: string;
  effect?: EvaluationToolEffect;
  /** Explicit approval for write/irreversible effects against a test-only account or destination. */
  approvedForTest?: boolean;
}

export interface EvaluationConnectionBinding {
  /** Logical requirement/binding name from a profile or environment policy. */
  requirement: string;
  /** Approved workspace connection id for this environment. */
  connectionRef: string;
  /** Least-privilege allowed operations for this binding. */
  allowedTools?: string[];
  /** Required scopes that must be present on the approved connection. */
  scopes?: string[];
  effect?: EvaluationToolEffect;
  /** Explicit approval for write/irreversible effects against a test-only destination. */
  approvedForTest?: boolean;
}

export interface EvaluationEnvironmentPolicy {
  network?: "none" | "approved-only";
  allowedDestinations?: string[];
  isolation?: "container" | "namespace" | "session";
  /** Tool policy is separate from lifecycle and is honoured on every run. */
  tools?: EvaluationToolPolicy[];
  /** Environment-specific mappings from logical connection requirements to approved connections. */
  connections?: EvaluationConnectionBinding[];
}

export interface EvaluationEnvironmentResourceLimits {
  cpu?: number;
  memoryMb?: number;
  diskMb?: number;
  pids?: number;
  timeoutSeconds?: number;
  maxCostUsd?: number;
}

export interface EvaluationEnvironmentRetention {
  mode: "destroy-on-completion" | "destroy-after-ttl" | "retain-on-failure";
  ttlSeconds?: number;
}

export interface EvaluationEnvironmentAdapter {
  /** Adapter contract id, for example "nexus-agent-server", "http-json", "codex" or "opencode". */
  id: string;
  /** Capabilities the host adapter must report. */
  capabilities?: string[];
}

/**
 * Portable, versioned evaluation environment definition.
 *
 * It contains references only: never credentials, secret values or executable
 * shell text. Host-specific bindings live in {@link EvaluationEnvironmentHostBinding}.
 */
export interface EvaluationEnvironmentDefinition {
  schemaVersion: typeof EVALUATION_ENVIRONMENT_SCHEMA_VERSION;
  id: string;
  name: string;
  description?: string;
  workspaceId: string;
  lifecycle: EvaluationEnvironmentLifecycle;
  adapter: EvaluationEnvironmentAdapter;
  /** Approved, non-secret runtime/artifact reference. */
  runtimeRef?: string;
  /** Immutable runtime pin (image digest or equivalent build digest). */
  runtimeDigest?: string;
  /** Approved connection id for connected or explicitly registered persistent environments. */
  connectionRef?: string;
  /** Required for persistent servers to record explicit evaluation-only registration. */
  testOnly?: boolean;
  reset?: { mode: EnvironmentResetMode };
  policy?: EvaluationEnvironmentPolicy;
  resourceLimits?: EvaluationEnvironmentResourceLimits;
  retention?: EvaluationEnvironmentRetention;
  tags?: string[];
  metadata?: JsonObject;
}

export interface EvaluationEnvironmentRecord {
  id: string;
  revision: number;
  contentHash: string;
  status: EvaluationEnvironmentStatus;
  workspaceId: string;
  definition: EvaluationEnvironmentDefinition;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  archivedAt?: string;
  note?: string;
}

export interface EvaluationEnvironmentFilter {
  workspaceId?: string;
  status?: EvaluationEnvironmentStatus;
  includeArchived?: boolean;
  limit?: number;
}

/** Reference stored in a regression plan. Legacy plans have no environment reference. */
export interface RegressionPlanEnvironmentRef {
  id: string;
  /** Pin to a specific environment revision. Defaults to latest at preview/launch. */
  revision?: number;
  /** Explicit runner selection. Never substituted with another runner. */
  runnerId?: string;
}

/**
 * Host-only binding resolved from local configuration. Separate from portable
 * plans and environment definitions. Secret values are never stored here.
 */
export interface EvaluationEnvironmentHostBinding {
  schemaVersion: typeof ENVIRONMENT_HOST_BINDING_SCHEMA_VERSION;
  environmentId: string;
  environmentRevision?: number;
  runnerId: string;
  adapter?: string;
  imageDigest?: string;
  runtimeRef?: string;
  /** Host-local secret references (names/URIs), never secret values. */
  secretRefs?: string[];
  /** Host-local mapping from profile credential slot name to a secret reference (never a value). */
  credentialRefs?: Record<string, string>;
  /** Host-local approved workspace connection used for the model provider on fresh runtimes. */
  providerConnectionRef?: string;
  /** Selected existing agent id for a connected environment (never provisioned or modified). */
  agentId?: string;
  /** Explicitly registered evaluation-only persistent server id for this environment. */
  persistentServerId?: string;
  connectionRef?: string;
  /** Host-local mapping from logical requirement name to approved workspace connection id. */
  connectionMappings?: Record<string, string>;
  workdir?: string;
  approved?: boolean;
}

/**
 * Capabilities declared by a host or runner. Used by offline preview to block
 * unsupported combinations before anything is scheduled. Never triggers provisioning.
 */
export interface EvaluationHostCapability {
  runnerId: string;
  placement: RunnerPlacement;
  workspaceId?: string;
  lifecycles: EvaluationEnvironmentLifecycle[];
  adapters: string[];
  capabilities?: string[];
  available: boolean;
  resetModes?: EnvironmentResetMode[];
  /** Approved immutable runtime/image digests. Empty means none approved. */
  approvedImages?: string[];
  /** Approved named runtime/artifact references. */
  approvedRuntimeRefs?: string[];
  /** Optional approved Postgres image name for local ephemeral runtimes. */
  postgresImage?: string;
  /** Required immutable sha256 digest for the Postgres image used by local ephemeral runtimes. */
  postgresImageDigest?: string;
  /** Approved workspace connection ids this runner may use. */
  approvedConnections?: string[];
  /** Presence names of available secret references (never values). */
  availableSecretRefs?: string[];
  maxConcurrency?: number;
  estimatedCostPerExecutionUsd?: number;
}

export interface EvaluationToolPolicyPreview {
  name: string;
  mode: EvaluationToolMode;
  required: boolean;
  status: "ready" | "blocked" | "disabled";
  connectionRef?: string;
  allowedTools?: string[];
  fixtureRef?: string;
  effect?: EvaluationToolEffect;
  blocker?: string;
}

export interface EvaluationEnvironmentProfilePin {
  profileId: string;
  revision?: number;
  contentHash?: string;
}

export interface EvaluationEnvironmentConnectionPreview {
  connectionId: string;
  requirement?: string;
  kind?: WorkspaceConnectionKind;
  status: WorkspaceConnectionStatus | "missing";
  compatible: boolean;
  owner?: string;
  destination?: string;
  accountId?: string;
  tenantId?: string;
  allowedTools?: string[];
  scopes?: string[];
  secretRef?: string;
  secretVersion?: number;
  configFingerprint?: string;
  toolSchemaDigest?: string;
  expiresAt?: string;
  health?: { status: "unknown" | "ok" | "error"; checkedAt?: string; message?: string };
  blocker?: string;
}

export interface EvaluationEnvironmentComparisonPreview {
  build?: PlatformBuildInfo;
  profiles: EvaluationEnvironmentProfilePin[];
}

export interface EvaluationEnvironmentPreview {
  reference: RegressionPlanEnvironmentRef;
  environmentId: string;
  environmentRevision?: number;
  contentHash?: string;
  name?: string;
  workspaceId?: string;
  status?: EvaluationEnvironmentStatus;
  lifecycle?: EvaluationEnvironmentLifecycle;
  adapter?: EvaluationEnvironmentAdapter;
  runner: { runnerId: string; placement: RunnerPlacement } | null;
  runtime?: { runtimeRef?: string; runtimeDigest?: string; boundDigest?: string };
  connectionRef?: string;
  reset?: { mode: EnvironmentResetMode };
  retention?: EvaluationEnvironmentRetention;
  resourceLimits?: EvaluationEnvironmentResourceLimits;
  toolPolicy: EvaluationToolPolicyPreview[];
  /** Redacted stored metadata for workspace connections referenced by the profiles/environment. */
  connections: EvaluationEnvironmentConnectionPreview[];
  comparisons: {
    baseline: EvaluationEnvironmentComparisonPreview;
    candidate: EvaluationEnvironmentComparisonPreview;
  };
  expectedTrials: number;
  estimatedCostUsd?: number;
  /** Offline preview never provisions, deploys or invokes models. */
  provisioning: false;
  blockers: PlanPreviewBlocker[];
  warnings: PlanPreviewBlocker[];
}
