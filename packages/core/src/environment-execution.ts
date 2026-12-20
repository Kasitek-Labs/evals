import type {
  EnvironmentArm,
  EnvironmentArmExecutionRecord,
  EnvironmentDerivedScope,
  EnvironmentEvidenceSnapshot,
  EnvironmentEndpoint,
  EnvironmentLeaseRecord,
  EnvironmentObservedIdentity,
  EvaluationEnvironmentHostBinding,
  EvaluationEnvironmentRecord,
  JsonObject,
  PlatformBuildInfo,
  StoredAgentProfile,
  TargetConfig,
  TestAccountBinding,
  TestAccountBindingReceipt,
} from "@kasitek/evals-contracts";
import type { ArtifactStore } from "./artifacts/types.js";
import { AgentServerClient, targetConfigForAgent } from "./agent-server.js";
import {
  ExternalOperationTracker,
  TestAccountBindingManager,
  bindingReceiptSummary,
  deriveEnvironmentScope,
  type ExternalOperationLimits,
  type ExternalServiceAdapter,
  type TestAccountRequirementInput,
} from "./environment-scope.js";
import { externalOperationReceiptSummary } from "./external-operations.js";
import {
  deriveTestAccountRequirements,
  provisionTestAccountBindingsOnServer,
  type PreparedServerBindings,
} from "./environment-bindings.js";
import { EnvironmentHostError, EnvironmentHostManager } from "./environment-host.js";
import {
  PersistentServerManager,
  type PersistentServerDriver,
  type PersistentServerRegistration,
  type PersistentServerTarget,
} from "./persistent-server.js";
import { deployStoredProfile } from "./profile-deploy.js";
import type { EvalStore } from "./store/types.js";
import {
  resolveWorkspaceConnectionForExecution,
  type ResolvedWorkspaceConnection,
  type WorkspaceConnectionActor,
  type WorkspaceConnectionProbe,
} from "./workspace-connections.js";

export class EnvironmentExecutionError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "EnvironmentExecutionError";
  }
}

export interface EnvironmentProfileDeploymentReceipt {
  profileId: string;
  revision: number;
  contentHash?: string;
  agentId: string;
  versionId?: string;
  version?: number;
  deploymentId?: string;
  createdAgent?: boolean;
  createdVersion?: boolean;
  knowledgeBaseIds?: string[];
}

export interface EnvironmentArmBeginInput {
  executionId: string;
  workspaceId: string;
  actor: string;
  jobId: string;
  attempt: number;
  arm: EnvironmentArm;
  profile: StoredAgentProfile;
  environment: EvaluationEnvironmentRecord;
  binding?: EvaluationEnvironmentHostBinding;
  build?: PlatformBuildInfo;
  caseId: string;
  suiteId: string;
  repetition: number;
  signal?: AbortSignal;
}

export interface EnvironmentArmSession {
  arm: EnvironmentArm;
  environmentId: string;
  environmentRevision: number;
  lifecycle: "connected" | "ephemeral" | "persistent";
  scope: EnvironmentDerivedScope;
  leaseId: string;
  owner: string;
  epoch: number;
  provider: string;
  endpoint?: EnvironmentEndpoint;
  identity?: EnvironmentObservedIdentity;
  /** Host-only runtime target configuration; never persisted or logged. */
  targetConfig?: TargetConfig;
  /** Host-only credential values; never persisted or logged. */
  credentials?: Record<string, string>;
  deployment?: EnvironmentProfileDeploymentReceipt;
  connectedVerification?: JsonObject;
  record: EnvironmentArmExecutionRecord;
  /** Host-only bookkeeping for endArm(). Never serialized. */
  internal?: Record<string, unknown>;
}

export interface EnvironmentArmCompletion {
  record: EnvironmentArmExecutionRecord;
  lease?: EnvironmentLeaseRecord;
  evidence?: EnvironmentEvidenceSnapshot;
}

export interface EnvironmentExecutionRuntime {
  beginArm(input: EnvironmentArmBeginInput): Promise<EnvironmentArmSession>;
  invokeArm<T>(session: EnvironmentArmSession, invoke: () => Promise<T>): Promise<T>;
  endArm(input: {
    session: EnvironmentArmSession;
    outcome: "completed" | "failed" | "cancelled";
    error?: string;
    details?: JsonObject;
  }): Promise<EnvironmentArmCompletion>;
}

export interface PersistentServerEntry {
  registration: PersistentServerRegistration;
  driver: PersistentServerDriver;
  /** Optional host-local seed applied after the empty-state proof before each trial. */
  seed?: JsonObject;
}

export interface EnvironmentTestAccountExecutionOptions {
  /** Optional pre-constructed manager (otherwise built per arm from store/workspace/actor). */
  manager?: TestAccountBindingManager;
  actor?: WorkspaceConnectionActor;
  allowedDestinations?: string[];
  probe?: WorkspaceConnectionProbe;
  cleanupBinding?: (binding: TestAccountBinding) => Promise<void>;
  /** Override automatic requirement derivation from profile/environment/host binding. */
  requirements?: (input: {
    profile: StoredAgentProfile;
    environment: EvaluationEnvironmentRecord;
    binding?: EvaluationEnvironmentHostBinding;
    scope: EnvironmentDerivedScope;
    arm: EnvironmentArm;
  }) => TestAccountRequirementInput[];
  /** Re-run non-mutating probes to verify account, tenant, destination, scopes and tool schema. */
  verify?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Provision verified bindings onto fresh Nexus runtimes before profile deployment (default true). */
  provisionOnServer?: boolean;
}

export interface EnvironmentExternalOperationResolveInput {
  workspaceId: string;
  scope: EnvironmentDerivedScope;
  arm: EnvironmentArm;
  environment: EvaluationEnvironmentRecord;
  profile: StoredAgentProfile;
  actor: string;
}

export interface EnvironmentExternalOperationSeedInput extends EnvironmentExternalOperationResolveInput {
  tracker: ExternalOperationTracker;
}

export interface ResolvedEnvironmentExternalOperations {
  adapter: ExternalServiceAdapter;
  seed?: (input: EnvironmentExternalOperationSeedInput) => Promise<void> | void;
  limits?: ExternalOperationLimits;
  accountId?: string;
  provider?: string;
  onQuarantine?: (record: import("@kasitek/evals-contracts").EnvironmentQuarantineRecord) => Promise<void>;
}

export interface EnvironmentExternalOperationExecutionOptions {
  /** Resolve the real external-service adapter for one trial scope. */
  adapterFor?: (input: EnvironmentExternalOperationResolveInput) => Promise<ExternalServiceAdapter | undefined> | ExternalServiceAdapter | undefined;
  /** Per-run resolution when configuration depends on environment/profile/host-local settings. */
  resolve?: (input: EnvironmentExternalOperationResolveInput) => Promise<ResolvedEnvironmentExternalOperations | undefined> | ResolvedEnvironmentExternalOperations | undefined;
  /** Seed equivalent external test data for a trial through the tracker before invocation. */
  seed?: (input: EnvironmentExternalOperationSeedInput) => Promise<void> | void;
  limits?: ExternalOperationLimits;
  accountId?: string;
  provider?: string;
  onQuarantine?: (record: import("@kasitek/evals-contracts").EnvironmentQuarantineRecord) => Promise<void>;
}

interface AttachedExternalOperations {
  tracker: ExternalOperationTracker;
  scopeId: string;
  accountId?: string;
  provider: string;
  cleaned?: boolean;
}

export interface DefaultEnvironmentExecutionRuntimeOptions {
  store: EvalStore;
  artifacts?: ArtifactStore;
  host: EnvironmentHostManager;
  persistent?: {
    manager: PersistentServerManager;
    servers: PersistentServerEntry[];
    /** Optional seed data applied after the empty-state proof before invoking. */
    seedFor?: (input: EnvironmentArmBeginInput) => JsonObject | undefined;
  };
  /** Test-account binding preparation/verification. Enabled by default when requirements exist. */
  testAccounts?: EnvironmentTestAccountExecutionOptions;
  /** Optional real external-service operation tracking/cleanup for each trial scope. */
  externalOperations?: EnvironmentExternalOperationExecutionOptions;
  /** Resolve a host-local secret reference (for example env:NAME or connection:ID). Never persisted. */
  resolveSecretRef?: (ref: string, context: { workspaceId: string; actor: string }) => Promise<string | undefined> | string | undefined;
  configureProvider?: (input: {
    client: AgentServerClient;
    profile: StoredAgentProfile;
    providerConnection: ResolvedWorkspaceConnection;
  }) => Promise<void>;
  deployProfile?: (input: {
    profile: StoredAgentProfile;
    profileRevision: number;
    lease: EnvironmentLeaseRecord;
    connection: { id: string; baseUrl: string; apiKey: string; label: string };
    credentials: Record<string, string>;
    client: AgentServerClient;
    scope: EnvironmentDerivedScope;
    arm: EnvironmentArm;
    environment: EvaluationEnvironmentRecord;
    targetConnectionId?: string;
    preparedToolIds?: Record<string, string>;
    preparedMcpToolIds?: Record<string, string>;
    extraToolIds?: string[];
  }) => Promise<EnvironmentProfileDeploymentReceipt>;
  createClient?: (options: { baseUrl: string; apiKey: string }) => AgentServerClient;
  /** Build target config for external adapters (http-json/agno) where no Nexus agent is deployed. */
  targetConfigFactory?: (input: {
    adapterId: string;
    lifecycle: "connected" | "ephemeral" | "persistent";
    endpoint?: EnvironmentEndpoint;
    credentials?: Record<string, string>;
    identity?: EnvironmentObservedIdentity;
    profile: StoredAgentProfile;
    arm: EnvironmentArm;
  }) => TargetConfig | undefined;
  now?: () => string;
}

function sanitizeText(message: string, secrets: string[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function actorFor(input: { workspaceId: string; actor: string }): WorkspaceConnectionActor {
  return { workspaceId: input.workspaceId, actor: input.actor };
}

function agentTargetConfig(input: {
  connectionId: string;
  baseUrl: string;
  apiKey: string;
  authType?: string;
  agentId: string;
  deploymentId?: string;
  agentName?: string;
}): TargetConfig {
  if (input.authType === "api-key") {
    const config = targetConfigForAgent(
      { id: input.connectionId, baseUrl: input.baseUrl, apiKey: "" },
      { id: input.agentId, name: input.agentName ?? input.agentId, ...(input.deploymentId ? { deploymentId: input.deploymentId } : {}) },
    );
    return { ...config, headers: { ...(config.headers ?? {}), "x-api-key": input.apiKey } };
  }
  return targetConfigForAgent(
    { id: input.connectionId, baseUrl: input.baseUrl, apiKey: input.apiKey },
    { id: input.agentId, name: input.agentName ?? input.agentId, ...(input.deploymentId ? { deploymentId: input.deploymentId } : {}) },
  );
}

/**
 * Default host-side environment execution runtime for plan jobs. Owns lease
 * lifecycle, scope derivation, profile deployment into allocated scopes,
 * per-arm target configuration, evidence capture and cleanup/release. Secret
 * values stay in memory on the host and are never persisted in records.
 */
export class DefaultEnvironmentExecutionRuntime implements EnvironmentExecutionRuntime {
  private readonly clock: () => string;

  constructor(private readonly options: DefaultEnvironmentExecutionRuntimeOptions) {
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  private async resolveSecretRef(ref: string, context: { workspaceId: string; actor: string }): Promise<string | undefined> {
    if (this.options.resolveSecretRef) return await this.options.resolveSecretRef(ref, context);
    if (ref.startsWith("env:")) {
      const name = ref.slice(4);
      const value = process.env[name];
      return value && value.length > 0 ? value : undefined;
    }
    if (ref.startsWith("connection:")) {
      const connectionId = ref.slice("connection:".length);
      const resolved = await resolveWorkspaceConnectionForExecution(this.options.store, {
        connectionId,
        actor: actorFor(context),
        requirement: "profile credential",
      });
      return resolved.secret || undefined;
    }
    return undefined;
  }

  private async resolveProfileCredentials(
    profile: StoredAgentProfile,
    binding: EvaluationEnvironmentHostBinding | undefined,
    context: { workspaceId: string; actor: string },
    secrets: string[],
  ): Promise<Record<string, string>> {
    const credentials: Record<string, string> = {};
    for (const slot of profile.credentials ?? []) {
      const ref = binding?.credentialRefs?.[slot.name];
      if (!ref) {
        if (slot.required) {
          throw new EnvironmentExecutionError(
            `profile ${profile.id} requires credential slot "${slot.name}" but the host binding has no credentialRefs mapping`,
            "ENV_CREDENTIAL_MISSING",
          );
        }
        continue;
      }
      const value = await this.resolveSecretRef(ref, context);
      if (value === undefined) {
        if (slot.required) {
          throw new EnvironmentExecutionError(
            `host secret reference ${ref} for credential slot "${slot.name}" is unavailable`,
            "ENV_CREDENTIAL_MISSING",
          );
        }
        continue;
      }
      secrets.push(value);
      credentials[slot.name] = value;
    }
    return credentials;
  }

  private async resolveProviderConnection(
    connectionRef: string,
    context: { workspaceId: string; actor: string },
  ): Promise<ResolvedWorkspaceConnection> {
    const resolved = await resolveWorkspaceConnectionForExecution(this.options.store, {
      connectionId: connectionRef,
      actor: actorFor(context),
      requirement: "model provider",
    });
    if (resolved.connection.kind !== "model-provider") {
      throw new EnvironmentExecutionError(
        `providerConnectionRef ${connectionRef} must reference a model-provider connection (got ${resolved.connection.kind})`,
        "ENV_PROVIDER_CONNECTION_INVALID",
      );
    }
    return resolved;
  }

  private async configureProviderDefault(input: {
    client: AgentServerClient;
    profile: StoredAgentProfile;
    providerConnection: ResolvedWorkspaceConnection;
  }): Promise<void> {
    const { client, profile, providerConnection } = input;
    const provider = profile.agent.model.provider ?? providerConnection.connection.service;
    const existing = await client.providerConfig().catch(() => ({ provider: null, presets: [] }));
    if (existing.provider && String(existing.provider.provider) === provider && existing.provider.hasApiKey !== false) {
      return;
    }
    await client.saveProviderConfig({
      provider,
      baseUrl: providerConnection.connection.destination,
      model: profile.agent.model.model,
      ...(providerConnection.secret ? { apiKey: providerConnection.secret } : {}),
    });
  }

  private async deployProfileDefault(input: {
    profile: StoredAgentProfile;
    profileRevision: number;
    lease: EnvironmentLeaseRecord;
    connection: { id: string; baseUrl: string; apiKey: string; label: string };
    credentials: Record<string, string>;
    client: AgentServerClient;
    scope: EnvironmentDerivedScope;
    arm: EnvironmentArm;
    environment: EvaluationEnvironmentRecord;
    targetConnectionId?: string;
    preparedToolIds?: Record<string, string>;
    preparedMcpToolIds?: Record<string, string>;
    extraToolIds?: string[];
  }): Promise<EnvironmentProfileDeploymentReceipt> {
    if (!this.options.artifacts) {
      throw new EnvironmentExecutionError("profile deployment requires an artifact store", "ENV_ARTIFACTS_REQUIRED");
    }
    const now = this.clock();
    const connectionId = input.targetConnectionId ?? `scope:${input.scope.scopeId}`;
    const deployed = await deployStoredProfile(this.options.store, this.options.artifacts, input.profile.id, {
      connectionId,
      revision: input.profileRevision,
      connection: {
        id: connectionId,
        label: input.connection.label,
        baseUrl: input.connection.baseUrl,
        apiKey: input.connection.apiKey,
        authType: "apiKey",
        createdAt: now,
        updatedAt: now,
      },
      credentials: input.credentials,
      client: input.client,
      ...(input.preparedToolIds ? { preparedToolIds: input.preparedToolIds } : {}),
      ...(input.preparedMcpToolIds ? { preparedMcpToolIds: input.preparedMcpToolIds } : {}),
      ...(input.extraToolIds?.length ? { extraToolIds: input.extraToolIds } : {}),
    });
    return {
      profileId: deployed.deployment.profileId,
      revision: deployed.deployment.revision,
      ...(deployed.deployment.contentHash ? { contentHash: deployed.deployment.contentHash } : {}),
      agentId: deployed.deployment.agentId,
      ...(deployed.deployment.versionId ? { versionId: deployed.deployment.versionId } : {}),
      ...(deployed.deployment.version !== undefined ? { version: deployed.deployment.version } : {}),
      ...(deployed.deployment.deploymentId ? { deploymentId: deployed.deployment.deploymentId } : {}),
      createdAgent: deployed.result.createdAgent,
      createdVersion: deployed.result.createdVersion,
      ...(deployed.result.knowledgeBaseIds?.length ? { knowledgeBaseIds: deployed.result.knowledgeBaseIds } : {}),
    };
  }

  private async cleanupAccountBindings(
    session: EnvironmentArmSession,
    secrets: string[],
  ): Promise<{ summary?: JsonObject; failure?: string }> {
    const state = session.internal?.accountBindings as
      | { manager: TestAccountBindingManager; receipt: TestAccountBindingReceipt }
      | undefined;
    if (!state) return {};
    try {
      const cleaned = await state.manager.cleanup({
        scopeId: session.scope.scopeId,
        bindings: state.receipt.bindings,
      });
      state.receipt = cleaned;
      session.internal = { ...(session.internal ?? {}), accountBindings: state };
      const summary = bindingReceiptSummary(cleaned);
      session.record.accountBindings = summary;
      if (cleaned.cleanupStatus === "failed") {
        return {
          summary,
          failure: sanitizeText(cleaned.cleanupDetail ?? "test-account binding cleanup failed", secrets),
        };
      }
      return { summary };
    } catch (error) {
      const message = sanitizeText(error instanceof Error ? error.message : String(error), secrets);
      const failed: TestAccountBindingReceipt = {
        ...state.receipt,
        cleanupStatus: "failed",
        cleanupDetail: message,
      };
      state.receipt = failed;
      session.internal = { ...(session.internal ?? {}), accountBindings: state };
      const summary = bindingReceiptSummary(failed);
      session.record.accountBindings = summary;
      return { summary, failure: message };
    }
  }

  private async cleanupExternalOperations(
    state: AttachedExternalOperations | undefined,
    secrets: string[],
  ): Promise<{ summary?: JsonObject; failure?: string }> {
    if (!state || state.cleaned) return {};
    state.cleaned = true;
    try {
      const result = await state.tracker.cleanupScope({
        scopeId: state.scopeId,
        ...(state.accountId ? { accountId: state.accountId } : {}),
        provider: state.provider,
      });
      const summary: JsonObject = {
        scopeId: state.scopeId,
        redacted: true,
        cleanupStatus: result.failed.length === 0 ? "cleaned" : "failed",
        cleaned: result.cleaned,
        failed: result.failed,
        receipts: result.receipts.map(externalOperationReceiptSummary),
        ...(result.quarantined
          ? { quarantine: { id: result.quarantined.id, status: result.quarantined.status, resourceId: result.quarantined.resourceId } }
          : {}),
        ...(result.releasedQuarantines?.length ? { releasedQuarantines: result.releasedQuarantines } : {}),
      };
      if (result.failed.length > 0) {
        return {
          summary,
          failure: sanitizeText(
            result.quarantined?.reason ?? `external cleanup failed for ${result.failed.join(", ")}`,
            secrets,
          ),
        };
      }
      return { summary };
    } catch (error) {
      const message = sanitizeText(error instanceof Error ? error.message : String(error), secrets);
      return {
        summary: {
          scopeId: state.scopeId,
          redacted: true,
          cleanupStatus: "failed",
          error: message,
        },
        failure: message,
      };
    }
  }

  private async prepareTestAccountBindings(input: {
    session: EnvironmentArmSession;
    profile: StoredAgentProfile;
    environment: EvaluationEnvironmentRecord;
    binding?: EvaluationEnvironmentHostBinding;
    client: AgentServerClient;
    secrets: string[];
    actor: string;
    workspaceId: string;
  }): Promise<PreparedServerBindings | undefined> {
    const options = this.options.testAccounts ?? {};
    const derived = options.requirements
      ? {
          requirements: options.requirements({
            profile: input.profile,
            environment: input.environment,
            ...(input.binding ? { binding: input.binding } : {}),
            scope: input.session.scope,
            arm: input.session.arm,
          }),
          missingRequired: [] as string[],
        }
      : deriveTestAccountRequirements({
          profile: input.profile,
          environment: input.environment,
          ...(input.binding ? { binding: input.binding } : {}),
        });
    if (derived.missingRequired.length > 0) {
      throw new EnvironmentExecutionError(
        `profile requirements have no approved test-account connection mapping: ${derived.missingRequired.join(", ")}`,
        "ENV_TEST_ACCOUNT_UNMAPPED",
      );
    }
    if (derived.requirements.length === 0) return undefined;

    const allowedDestinations = options.allowedDestinations
      ?? input.environment.definition.policy?.allowedDestinations;
    const manager = options.manager ?? new TestAccountBindingManager({
      store: this.options.store,
      workspaceId: input.workspaceId,
      actor: options.actor ?? actorFor({ workspaceId: input.workspaceId, actor: input.actor }),
      ...(allowedDestinations?.length ? { allowedDestinations } : {}),
      ...(options.probe ? { probe: options.probe } : {}),
      ...(options.cleanupBinding ? { cleanupBinding: options.cleanupBinding } : {}),
      now: () => this.clock(),
    });
    const prepared = await manager.prepare({
      scopeId: input.session.scope.scopeId,
      requirements: derived.requirements,
    });
    const bindingSecrets = Object.values(prepared.secrets).filter((value): value is string => Boolean(value));
    input.secrets.push(...bindingSecrets);
    // Persist the host-only manager state before provisioning so partial
    // startup failures still clean run-owned bindings.
    input.session.internal = {
      ...(input.session.internal ?? {}),
      accountBindings: { manager, receipt: prepared.receipt },
    };
    input.session.record.accountBindings = bindingReceiptSummary(prepared.receipt);

    let receipt = prepared.receipt;
    if (options.verify !== false) {
      const verified = await manager.verify({
        scopeId: input.session.scope.scopeId,
        bindings: receipt.bindings,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      });
      receipt = verified.receipt;
      input.session.internal = {
        ...(input.session.internal ?? {}),
        accountBindings: { manager, receipt },
      };
      input.session.record.accountBindings = bindingReceiptSummary(receipt);
      if (!verified.ok) {
        throw new EnvironmentExecutionError(
          `test-account bindings failed verification: ${verified.blockers.join(", ")}`,
          "ENV_TEST_ACCOUNT_UNVERIFIED",
        );
      }
    }

    if (options.provisionOnServer === false) return undefined;
    return await provisionTestAccountBindingsOnServer({
      store: this.options.store,
      client: input.client,
      scope: input.session.scope,
      profile: input.profile,
      bindings: receipt.bindings,
      secrets: prepared.secrets,
      now: this.clock(),
    });
  }

  private async prepareNexusScope(input: {
    session: EnvironmentArmSession;
    profile: StoredAgentProfile;
    profileRevision: number;
    lease: EnvironmentLeaseRecord;
    baseUrl: string;
    apiKey: string;
    authType?: string;
    actor: string;
    workspaceId: string;
    environment: EvaluationEnvironmentRecord;
    binding?: EvaluationEnvironmentHostBinding;
    secrets: string[];
    targetConnectionId?: string;
    targetAgentId?: string;
    targetDeploymentId?: string;
    deploy: boolean;
  }): Promise<void> {
    const { session, profile, lease, baseUrl, apiKey, binding } = input;
    const client = (this.options.createClient ?? ((options) => new AgentServerClient(options)))({ baseUrl, apiKey });
    let deployment: EnvironmentProfileDeploymentReceipt | undefined;
    if (input.deploy) {
      const serverBindings = await this.prepareTestAccountBindings({
        session,
        profile,
        environment: input.environment,
        ...(binding ? { binding } : {}),
        client,
        secrets: input.secrets,
        actor: input.actor,
        workspaceId: input.workspaceId,
      });
      const credentials = await this.resolveProfileCredentials(
        profile,
        binding,
        { workspaceId: input.workspaceId, actor: input.actor },
        input.secrets,
      );
      if (binding?.providerConnectionRef) {
        const providerConnection = await this.resolveProviderConnection(binding.providerConnectionRef, {
          workspaceId: input.workspaceId,
          actor: input.actor,
        });
        if (providerConnection.secret) input.secrets.push(providerConnection.secret);
        const configure = this.options.configureProvider ?? ((args) => this.configureProviderDefault(args));
        await configure({ client, profile, providerConnection });
        session.record.providerConnectionRef = binding.providerConnectionRef;
      }
      const deployFn = this.options.deployProfile ?? ((args) => this.deployProfileDefault(args));
      deployment = await deployFn({
        profile,
        profileRevision: input.profileRevision,
        lease,
        connection: {
          id: `lease:${lease.id}`,
          baseUrl,
          apiKey,
          label: `environment ${session.environmentId} r${session.environmentRevision} (${session.scope.namespace})`,
        },
        credentials,
        client,
        scope: session.scope,
        arm: session.arm,
        environment: input.environment,
        ...(input.targetConnectionId ? { targetConnectionId: input.targetConnectionId } : {}),
        ...(serverBindings ? {
          preparedToolIds: serverBindings.toolConfigBindings,
          preparedMcpToolIds: serverBindings.mcpConfigBindings,
          extraToolIds: serverBindings.toolIds,
        } : {}),
      });
      session.deployment = deployment;
      session.record.deployment = {
        profileId: deployment.profileId,
        revision: deployment.revision,
        ...(deployment.contentHash ? { contentHash: deployment.contentHash } : {}),
        ...(deployment.agentId ? { agentId: deployment.agentId } : {}),
        ...(deployment.version !== undefined ? { version: deployment.version } : {}),
        ...(deployment.deploymentId ? { deploymentId: deployment.deploymentId } : {}),
        ...(deployment.createdAgent !== undefined ? { createdAgent: deployment.createdAgent } : {}),
        ...(deployment.createdVersion !== undefined ? { createdVersion: deployment.createdVersion } : {}),
      };
      const agentId = deployment.agentId || input.targetAgentId;
      if (!agentId) throw new EnvironmentExecutionError("profile deployment did not return an agent id", "ENV_DEPLOY_AGENT_MISSING");
      session.targetConfig = agentTargetConfig({
        connectionId: `lease:${lease.id}`,
        baseUrl,
        apiKey,
        ...(input.authType ? { authType: input.authType } : {}),
        agentId,
        ...(deployment.deploymentId ?? input.targetDeploymentId ? { deploymentId: deployment.deploymentId ?? input.targetDeploymentId! } : {}),
        agentName: profile.agent.name,
      });
    } else {
      const agentId = input.targetAgentId;
      if (!agentId) {
        throw new EnvironmentExecutionError("connected/persistent target requires a selected agent id", "ENV_TARGET_AGENT_MISSING");
      }
      session.targetConfig = agentTargetConfig({
        connectionId: input.targetConnectionId ?? `scope:${session.scope.scopeId}`,
        baseUrl,
        apiKey,
        ...(input.authType ? { authType: input.authType } : {}),
        agentId,
        ...(input.targetDeploymentId ? { deploymentId: input.targetDeploymentId } : {}),
      });
    }
  }

  async beginArm(input: EnvironmentArmBeginInput): Promise<EnvironmentArmSession> {
    const definition = input.environment.definition;
    const lifecycle = definition.lifecycle;
    const scope = deriveEnvironmentScope({
      workspaceId: input.workspaceId,
      environmentId: input.environment.id,
      environmentRevision: input.environment.revision,
      executionId: input.executionId,
      arm: input.arm,
      profileId: input.profile.id,
      suiteId: input.suiteId,
      caseId: input.caseId,
      repetition: input.repetition,
    });
    const startedAt = this.clock();
    const baseRecord: EnvironmentArmExecutionRecord = {
      arm: input.arm,
      environmentId: input.environment.id,
      environmentRevision: input.environment.revision,
      lifecycle,
      scopeId: scope.scopeId,
      namespace: scope.namespace,
      startedAt,
    };
    const secrets: string[] = [];
    const context = { workspaceId: input.workspaceId, actor: input.actor };
    let managedLease: EnvironmentLeaseRecord | undefined;
    let reservedLeaseId: string | undefined;
    let persistentLeaseId: string | undefined;
    let armSession: EnvironmentArmSession | undefined;
    let externalState: AttachedExternalOperations | undefined;
    const attachExternal = (session: EnvironmentArmSession): EnvironmentArmSession => {
      if (externalState) {
        session.internal = { ...(session.internal ?? {}), externalOperations: externalState };
      }
      return session;
    };

    try {
      if (this.options.externalOperations) {
        const options = this.options.externalOperations;
        const resolveInput: EnvironmentExternalOperationResolveInput = {
          workspaceId: input.workspaceId,
          scope,
          arm: input.arm,
          environment: input.environment,
          profile: input.profile,
          actor: input.actor,
        };
        const resolved: ResolvedEnvironmentExternalOperations | undefined = options.resolve
          ? await options.resolve(resolveInput)
          : options.adapterFor
            ? await (async () => {
                const adapter = await options.adapterFor!(resolveInput);
                if (!adapter) return undefined;
                return {
                  adapter,
                  ...(options.seed ? { seed: options.seed } : {}),
                  ...(options.limits ? { limits: options.limits } : {}),
                  ...(options.accountId ? { accountId: options.accountId } : {}),
                  ...(options.provider ? { provider: options.provider } : {}),
                  ...(options.onQuarantine ? { onQuarantine: options.onQuarantine } : {}),
                };
              })()
            : undefined;
        if (resolved) {
          const quarantineProvider = resolved.provider ?? resolved.adapter.service;
          if (resolved.accountId) {
            const active = await this.options.store.listEnvironmentQuarantines({
              workspaceId: input.workspaceId,
              provider: quarantineProvider,
              resourceId: resolved.accountId,
              status: "active",
              limit: 10,
            });
            if (active.length > 0) {
              throw new EnvironmentExecutionError(
                `external test account ${resolved.accountId} for ${quarantineProvider} is quarantined: ${active[0]!.reason}`,
                "ENV_EXTERNAL_ACCOUNT_QUARANTINED",
              );
            }
          }
          const tracker = new ExternalOperationTracker({
            store: this.options.store,
            workspaceId: input.workspaceId,
            adapter: resolved.adapter,
            ...(resolved.limits ? { limits: resolved.limits } : {}),
            ...(resolved.onQuarantine ? { onQuarantine: resolved.onQuarantine } : {}),
            now: () => this.clock(),
          });
          externalState = {
            tracker,
            scopeId: scope.scopeId,
            provider: quarantineProvider,
            ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
          };
          if (resolved.seed) {
            await resolved.seed?.({ ...resolveInput, tracker });
          }
        }
      }
      if (lifecycle === "persistent") {
        const persistent = this.options.persistent;
        if (!persistent) {
          throw new EnvironmentExecutionError("persistent environment execution requires a persistent server manager and driver", "PERSISTENT_NOT_REGISTERED");
        }
        const entry = persistent.servers.find((candidate) => {
          const reg = candidate.registration;
          return (input.binding?.persistentServerId && reg.serverId === input.binding.persistentServerId)
            || (definition.connectionRef && reg.connectionRef === definition.connectionRef)
            || (definition.runtimeRef && reg.runtimeRef === definition.runtimeRef)
            || reg.serverId === input.environment.id;
        });
        if (!entry) {
          throw new EnvironmentExecutionError(
            `persistent environment ${input.environment.id} has no explicitly registered test-only evaluation server`,
            "PERSISTENT_NOT_REGISTERED",
          );
        }
        await persistent.manager.register(entry.registration, entry.driver);
        const { registration, driver } = entry;
        const lease = await persistent.manager.acquireLease({
          serverId: registration.serverId,
          scope,
          executionId: input.executionId,
          jobId: input.jobId,
          arm: input.arm,
          attempt: input.attempt,
          owner: `persistent:${registration.serverId}`,
        });
        lease.lifecycle = "persistent";
        await this.options.store.saveEnvironmentLease(lease);
        persistentLeaseId = lease.id;
        const seed = persistent.seedFor?.(input);
        const prepared = await persistent.manager.prepareTrial({
          leaseId: lease.id,
          owner: lease.owner,
          epoch: lease.leaseEpoch,
          driver,
          ...(seed ? { seed } : {}),
        });
        const session: EnvironmentArmSession = {
          arm: input.arm,
          environmentId: input.environment.id,
          environmentRevision: input.environment.revision,
          lifecycle,
          scope,
          leaseId: prepared.id,
          owner: prepared.owner,
          epoch: prepared.leaseEpoch,
          provider: prepared.provider,
          identity: prepared.identity,
          record: {
            ...baseRecord,
            leaseId: prepared.id,
            provider: prepared.provider,
            phase: prepared.phase,
            resetStatus: prepared.resetStatus,
          },
          internal: { persistentEntry: entry, persistentSession: true },
        };
        armSession = session;
        let target: PersistentServerTarget | undefined;
        if (driver.resolveTarget) {
          target = await driver.resolveTarget({ serverId: registration.serverId, scopeId: scope.scopeId, namespace: scope.namespace });
        }
        if (!target) {
          const connectionRef = definition.connectionRef ?? registration.connectionRef;
          if (!connectionRef) {
            throw new EnvironmentExecutionError(
              `persistent server ${registration.serverId} has no connectionRef and its driver did not resolve a host-side target`,
              "PERSISTENT_TARGET_UNAVAILABLE",
            );
          }
          const resolved = await resolveWorkspaceConnectionForExecution(this.options.store, {
            connectionId: connectionRef,
            actor: actorFor(context),
            requirement: "persistent evaluation server",
          });
          if (resolved.connection.kind !== "agent-server") {
            throw new EnvironmentExecutionError(
              `persistent connection ${connectionRef} must reference an agent-server connection`,
              "ENV_TARGET_ADAPTER_UNSUPPORTED",
            );
          }
          target = {
            baseUrl: resolved.connection.destination,
            apiKey: resolved.secret,
            authType: resolved.connection.authType === "api-key" ? "api-key" : resolved.connection.authType === "none" ? "none" : "bearer",
            ...(resolved.connection.accountId ? { agentId: resolved.connection.accountId } : {}),
          };
          if (resolved.secret) secrets.push(resolved.secret);
        }
        if (target.apiKey) secrets.push(target.apiKey);
        const adapterId = definition.adapter.id;
        if (adapterId === "nexus-agent-server") {
          const agentId = target.agentId ?? input.binding?.agentId;
          await this.prepareNexusScope({
            session,
            profile: input.profile,
            profileRevision: input.profile.revision,
            lease: prepared,
            baseUrl: target.baseUrl,
            apiKey: target.apiKey ?? "",
            ...(target.authType ? { authType: target.authType } : {}),
            actor: input.actor,
            workspaceId: input.workspaceId,
            environment: input.environment,
            ...(input.binding ? { binding: input.binding } : {}),
            secrets,
            targetConnectionId: definition.connectionRef ?? registration.connectionRef,
            ...(agentId ? { targetAgentId: agentId } : {}),
            ...(target.deploymentId ? { targetDeploymentId: target.deploymentId } : {}),
            deploy: true,
          });
        } else {
          const factory = this.options.targetConfigFactory;
          const endpoint: EnvironmentEndpoint = { baseUrl: target.baseUrl };
          session.endpoint = endpoint;
          session.credentials = { baseUrl: target.baseUrl, apiKey: target.apiKey ?? "" };
          if (!factory) {
            throw new EnvironmentExecutionError(`no target adapter factory for runtime adapter ${adapterId}`, "ENV_TARGET_ADAPTER_UNSUPPORTED");
          }
          const targetConfig = factory({
            adapterId,
            lifecycle,
            endpoint,
            credentials: session.credentials,
            identity: session.identity,
            profile: input.profile,
            arm: input.arm,
          });
          if (!targetConfig) {
            throw new EnvironmentExecutionError(`target adapter factory did not support ${adapterId}`, "ENV_TARGET_ADAPTER_UNSUPPORTED");
          }
          session.targetConfig = targetConfig;
        }
        if (target.apiKey && session.targetConfig) {
          (session.targetConfig as unknown as Record<string, unknown>).apiKey = session.targetConfig.apiKey ?? target.apiKey;
        }
        session.endpoint ??= { baseUrl: target.baseUrl };
        session.credentials = { baseUrl: target.baseUrl, apiKey: target.apiKey ?? "" };
        session.internal = { ...(session.internal ?? {}), secrets: [...secrets] };
        session.record.credentialsResolved = true;
        return attachExternal(session);
      }

      // Connected and ephemeral lifecycles use the host lifecycle manager.
      let effectiveEnvironment = input.environment;
      if (
        lifecycle === "ephemeral"
        && definition.adapter.id === "nexus-agent-server"
        && input.build?.imageDigest
        && input.build.imageDigest !== definition.runtimeDigest
      ) {
        effectiveEnvironment = {
          ...input.environment,
          definition: { ...definition, runtimeDigest: input.build.imageDigest },
        };
      }
      let lease = await this.options.host.reserve({
        environment: effectiveEnvironment,
        scope,
        executionId: input.executionId,
        jobId: input.jobId,
        arm: input.arm,
        attempt: input.attempt,
      });
      reservedLeaseId = lease.id;
      lease = await this.options.host.prepare({
        leaseId: lease.id,
        owner: lease.owner,
        epoch: lease.leaseEpoch,
        environment: effectiveEnvironment,
        scope,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      managedLease = lease;
      const session: EnvironmentArmSession = {
        arm: input.arm,
        environmentId: input.environment.id,
        environmentRevision: input.environment.revision,
        lifecycle,
        scope,
        leaseId: lease.id,
        owner: lease.owner,
        epoch: lease.leaseEpoch,
        provider: lease.provider,
        ...(lease.endpoint ? { endpoint: lease.endpoint } : {}),
        ...(lease.identity ? { identity: lease.identity } : {}),
        record: {
          ...baseRecord,
          leaseId: lease.id,
          provider: lease.provider,
          phase: lease.phase,
          ...(lease.endpoint ? { endpoint: lease.endpoint } : {}),
          ...(lease.identity ? { identity: lease.identity } : {}),
        },
        internal: { hostManaged: true },
      };
      armSession = session;
      let credentials: Record<string, string>;
      try {
        credentials = await this.options.host.resolveLeaseCredentials({
          leaseId: lease.id,
          owner: lease.owner,
          epoch: lease.leaseEpoch,
        });
      } catch (error) {
        throw new EnvironmentExecutionError(
          error instanceof Error ? error.message : String(error),
          (error as { code?: string } | undefined)?.code ?? "ENV_HOST_CREDENTIALS_UNAVAILABLE",
        );
      }
      session.credentials = credentials;
      for (const value of Object.values(credentials)) if (value) secrets.push(value);
      session.record.credentialsResolved = Object.keys(credentials).length > 0;

      if (lifecycle === "connected") {
        const adapterId = definition.adapter.id;
        if (adapterId === "nexus-agent-server") {
          const baseUrl = credentials.baseUrl ?? lease.endpoint?.baseUrl;
          const agentId = lease.identity?.agentId ?? input.binding?.agentId;
          if (!baseUrl || !agentId) {
            throw new EnvironmentExecutionError("connected lease did not verify an agent endpoint and id", "CONNECTED_VERIFICATION_FAILED");
          }
          session.targetConfig = agentTargetConfig({
            connectionId: definition.connectionRef!,
            baseUrl,
            apiKey: credentials.apiKey ?? "",
            ...(credentials.authType ? { authType: credentials.authType } : {}),
            agentId,
            ...(lease.identity?.deploymentId ? { deploymentId: lease.identity.deploymentId } : {}),
          });
          const connectionRef = definition.connectionRef!;
          session.record.targetConnectionRef = connectionRef;
          session.connectedVerification = {
            connectionId: connectionRef,
            agentId,
            serverVersion: lease.identity?.serverVersion ?? null,
            agentVersion: lease.identity?.agentVersion ?? null,
            deploymentId: lease.identity?.deploymentId ?? null,
            unverified: lease.identity?.unverified ?? [],
            mutationsPerformed: 0,
            profileDeployments: 0,
            resetsPerformed: 0,
            controlledComparisonEligible: false,
          };
        } else {
          const factory = this.options.targetConfigFactory;
          if (!factory) {
            throw new EnvironmentExecutionError(`no target adapter factory for runtime adapter ${adapterId}`, "ENV_TARGET_ADAPTER_UNSUPPORTED");
          }
          const targetConfig = factory({
            adapterId,
            lifecycle,
            ...(lease.endpoint ? { endpoint: lease.endpoint } : {}),
            credentials,
            ...(lease.identity ? { identity: lease.identity } : {}),
            profile: input.profile,
            arm: input.arm,
          });
          if (!targetConfig) {
            throw new EnvironmentExecutionError(`target adapter factory did not support ${adapterId}`, "ENV_TARGET_ADAPTER_UNSUPPORTED");
          }
          session.targetConfig = targetConfig;
        }
        session.internal = { ...(session.internal ?? {}), secrets: [...secrets] };
        return attachExternal(session);
      }

      // Ephemeral runtime
      const adapterId = definition.adapter.id;
      if (adapterId === "nexus-agent-server") {
        const baseUrl = lease.endpoint?.baseUrl ?? credentials.baseUrl;
        const apiKey = credentials.apiKey;
        if (!baseUrl || !apiKey) {
          throw new EnvironmentExecutionError(
            "ephemeral runtime did not expose loopback endpoint and scoped runtime credentials",
            "ENV_HOST_CREDENTIALS_UNAVAILABLE",
          );
        }
        await this.prepareNexusScope({
          session,
          profile: input.profile,
          profileRevision: input.profile.revision,
          lease,
          baseUrl,
          apiKey,
          actor: input.actor,
          workspaceId: input.workspaceId,
          environment: input.environment,
          ...(input.binding ? { binding: input.binding } : {}),
          secrets,
          deploy: true,
        });
      } else {
        const factory = this.options.targetConfigFactory;
        if (!factory) {
          throw new EnvironmentExecutionError(`no target adapter factory for runtime adapter ${adapterId}`, "ENV_TARGET_ADAPTER_UNSUPPORTED");
        }
        const targetConfig = factory({
          adapterId,
          lifecycle,
          ...(lease.endpoint ? { endpoint: lease.endpoint } : {}),
          credentials,
          ...(lease.identity ? { identity: lease.identity } : {}),
          profile: input.profile,
          arm: input.arm,
        });
        if (!targetConfig) {
          throw new EnvironmentExecutionError(`target adapter factory did not support ${adapterId}`, "ENV_TARGET_ADAPTER_UNSUPPORTED");
        }
        session.targetConfig = targetConfig;
      }
      session.internal = { ...(session.internal ?? {}), secrets: [...secrets] };
      return attachExternal(session);
    } catch (error) {
      let message = sanitizeText(error instanceof Error ? error.message : String(error), secrets);
      baseRecord.error = message;
      baseRecord.blockedReason = (error as { code?: string } | undefined)?.code;
      baseRecord.completedAt = this.clock();
      if (armSession) {
        const bindingCleanup = await this.cleanupAccountBindings(armSession, secrets);
        if (bindingCleanup.summary) baseRecord.accountBindings = bindingCleanup.summary;
        if (bindingCleanup.failure) {
          message = `${message}; binding cleanup failed: ${bindingCleanup.failure}`;
          baseRecord.error = message;
          baseRecord.cleanupStatus = "failed";
        }
      }
      const externalCleanup = await this.cleanupExternalOperations(externalState, secrets);
      if (externalCleanup.summary) baseRecord.externalOperations = externalCleanup.summary;
      if (externalCleanup.failure) {
        message = `${message}; external cleanup failed: ${externalCleanup.failure}`;
        baseRecord.error = message;
        baseRecord.cleanupStatus = "failed";
      }
      // Partial startup/configure failures must still release/cleanup the lease.
      const explicitLeaseId = typeof (error as { leaseId?: unknown } | undefined)?.leaseId === "string"
        ? (error as { leaseId: string }).leaseId
        : undefined;
      if (persistentLeaseId) {
        try {
          const stored = await this.options.store.getEnvironmentLease(persistentLeaseId);
          baseRecord.leaseId = persistentLeaseId;
          baseRecord.provider = stored?.provider ?? `persistent:${persistentLeaseId}`;
          if (stored && stored.phase !== "failed" && stored.phase !== "released") {
            const entry = this.options.persistent?.servers.find((candidate) =>
              stored.provider === `persistent:${candidate.registration.serverId}`);
            if (entry) {
              const finished = await this.options.persistent!.manager.finishTrial({
                leaseId: stored.id,
                owner: stored.owner,
                epoch: stored.leaseEpoch,
                driver: entry.driver,
              });
              baseRecord.phase = finished.phase;
              baseRecord.cleanupStatus = finished.cleanupStatus;
              baseRecord.resetStatus = finished.resetStatus;
            }
          } else if (stored) {
            baseRecord.phase = stored.phase;
            baseRecord.cleanupStatus = stored.cleanupStatus;
            baseRecord.resetStatus = stored.resetStatus;
          }
        } catch (cleanupError) {
          const cleanupMessage = sanitizeText(cleanupError instanceof Error ? cleanupError.message : String(cleanupError), secrets);
          message = `${message}; persistent cleanup failed: ${cleanupMessage}`;
          baseRecord.error = message;
          baseRecord.cleanupStatus = "failed";
          baseRecord.resetStatus = "failed";
          const rethrow = error instanceof Error ? error : new Error(message);
          rethrow.message = message;
          (rethrow as { code?: string }).code ??= "PERSISTENT_RESET_FAILED";
          throw Object.assign(rethrow, { environmentRecord: baseRecord });
        }
      } else if (managedLease) {
        const releaseError = await this.options.host.release({
          leaseId: managedLease.id,
          owner: managedLease.owner,
          epoch: managedLease.leaseEpoch,
          details: { outcome: "failed", stage: "prepare", error: message },
        }).then((result) => {
          baseRecord.leaseId = result.lease.id;
          baseRecord.provider = result.lease.provider;
          baseRecord.phase = result.lease.phase;
          baseRecord.cleanupStatus = result.lease.cleanupStatus;
          if (result.evidence) baseRecord.evidence = result.evidence;
          if (result.lease.identity) baseRecord.identity = result.lease.identity;
          if (result.lease.endpoint) baseRecord.endpoint = result.lease.endpoint;
          return undefined;
        }).catch((cleanupFailure: unknown) => sanitizeText(
          cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure),
          secrets,
        ));
        if (releaseError) {
          message = `${message}; cleanup failed: ${releaseError}`;
          baseRecord.error = message;
          baseRecord.cleanupStatus = "failed";
        }
      } else {
        for (const leaseId of [explicitLeaseId, reservedLeaseId].filter((id): id is string => Boolean(id))) {
          try {
            const stored = await this.options.store.getEnvironmentLease(leaseId);
            if (stored) {
              baseRecord.leaseId = stored.id;
              baseRecord.provider = stored.provider;
              baseRecord.phase = stored.phase;
              baseRecord.cleanupStatus = stored.cleanupStatus;
              if (stored.identity) baseRecord.identity = stored.identity;
              if (stored.endpoint) baseRecord.endpoint = stored.endpoint;
            }
            if (stored && stored.phase !== "failed" && stored.phase !== "released") {
              await this.options.host.cancelLease({ leaseId, reason: message }).catch(() => undefined);
            }
          } catch {
            // best effort; the original error is preserved
          }
        }
      }
      const finalError = error instanceof Error ? error : new Error(message);
      if (finalError.message !== message && message) {
        finalError.message = message;
      }
      throw Object.assign(finalError, { environmentRecord: baseRecord });
    }
  }

  async invokeArm<T>(session: EnvironmentArmSession, invoke: () => Promise<T>): Promise<T> {
    if (session.internal?.hostManaged === true) {
      return await this.options.host.invoke({
        leaseId: session.leaseId,
        owner: session.owner,
        epoch: session.epoch,
        invoke: async () => await invoke(),
      });
    }
    return await invoke();
  }

  async endArm(input: {
    session: EnvironmentArmSession;
    outcome: "completed" | "failed" | "cancelled";
    error?: string;
    details?: JsonObject;
  }): Promise<EnvironmentArmCompletion> {
    const { session } = input;
    const secrets = [...new Set([
      ...Object.values(session.credentials ?? {}),
      ...((session.internal?.secrets as string[] | undefined) ?? []),
    ].filter((value): value is string => Boolean(value)))];
    const details: JsonObject = {
      outcome: input.outcome,
      ...(session.deployment ? {
        deployment: {
          profileId: session.deployment.profileId,
          revision: session.deployment.revision,
          ...(session.deployment.contentHash ? { contentHash: session.deployment.contentHash } : {}),
          ...(session.deployment.agentId ? { agentId: session.deployment.agentId } : {}),
          ...(session.deployment.version !== undefined ? { version: session.deployment.version } : {}),
          ...(session.deployment.deploymentId ? { deploymentId: session.deployment.deploymentId } : {}),
        } as JsonObject,
      } : {}),
      ...(session.connectedVerification ?? {}),
      ...(input.details ?? {}),
    };
    const error = input.error ? sanitizeText(input.error, secrets) : undefined;
    const bindingCleanup = await this.cleanupAccountBindings(session, secrets);
    if (bindingCleanup.summary) {
      details.accountBindings = bindingCleanup.summary;
      session.record.accountBindings = bindingCleanup.summary;
    }
    const bindingCleanupFailure = bindingCleanup.failure;
    const externalState = session.internal?.externalOperations as AttachedExternalOperations | undefined;
    const externalCleanup = await this.cleanupExternalOperations(externalState, secrets);
    if (externalCleanup.summary) {
      details.externalOperations = externalCleanup.summary;
      session.record.externalOperations = externalCleanup.summary;
    }
    const externalCleanupFailure = externalCleanup.failure;
    const cleanupFailure = [bindingCleanupFailure, externalCleanupFailure].filter(Boolean).join("; ") || undefined;
    const cleanupFailureCode = bindingCleanupFailure ? "ENV_BINDING_CLEANUP_FAILED" : "ENV_EXTERNAL_CLEANUP_FAILED";

    try {
      if (session.lifecycle === "persistent") {
        const entry = session.internal?.persistentEntry as PersistentServerEntry | undefined;
        const persistent = this.options.persistent;
        if (!entry || !persistent) {
          throw new EnvironmentExecutionError("persistent session is missing its registered driver", "PERSISTENT_NOT_REGISTERED");
        }
        let lease: EnvironmentLeaseRecord;
        let resetError: string | undefined;
        try {
          lease = await persistent.manager.finishTrial({
            leaseId: session.leaseId,
            owner: session.owner,
            epoch: session.epoch,
            driver: entry.driver,
          });
        } catch (finishError) {
          resetError = sanitizeText(finishError instanceof Error ? finishError.message : String(finishError), secrets);
          lease = (await this.options.store.getEnvironmentLease(session.leaseId)) ?? {
            schemaVersion: "1.0",
            id: session.leaseId,
            workspaceId: input.session.scope.workspaceId,
            environmentId: session.environmentId,
            environmentRevision: session.environmentRevision,
            lifecycle: "persistent",
            executionId: session.scope.executionId,
            jobId: "",
            arm: session.arm,
            attempt: 0,
            leaseEpoch: session.epoch,
            owner: session.owner,
            scopeId: session.scope.scopeId,
            provider: session.provider,
            phase: "failed",
            acquiredAt: this.clock(),
            heartbeatAt: this.clock(),
            expiresAt: this.clock(),
            resources: [],
            cleanupStatus: "failed",
            createdAt: this.clock(),
            updatedAt: this.clock(),
          };
        }
        let probe: JsonObject = {};
        if (entry.driver.probe) {
          probe = await entry.driver.probe({ serverId: entry.registration.serverId, scopeId: session.scope.scopeId }).catch(() => ({}));
        }
        const evidence: EnvironmentEvidenceSnapshot = {
          leaseId: lease.id,
          scopeId: lease.scopeId,
          arm: lease.arm,
          capturedAt: this.clock(),
          lifecycle: "persistent",
          ...(lease.identity ? { identity: lease.identity } : {}),
          cleanup: {
            status: cleanupFailure && lease.cleanupStatus === "cleaned" ? "failed" : lease.cleanupStatus,
            failures: [...(resetError ? [resetError] : []), ...(cleanupFailure ? [cleanupFailure] : [])],
          },
          redacted: true,
          details: {
            provider: session.provider,
            serverId: entry.registration.serverId,
            resetStatus: lease.resetStatus ?? "failed",
            probe,
            ...details,
          },
        };
        const record: EnvironmentArmExecutionRecord = {
          ...session.record,
          phase: lease.phase,
          cleanupStatus: lease.cleanupStatus,
          ...(lease.resetStatus ? { resetStatus: lease.resetStatus } : {}),
          ...(cleanupFailure && lease.cleanupStatus === "cleaned" ? { cleanupStatus: "failed" as const } : {}),
          ...(bindingCleanup.summary ? { accountBindings: bindingCleanup.summary } : {}),
          ...(externalCleanup.summary ? { externalOperations: externalCleanup.summary } : {}),
          evidence,
          ...(error ?? resetError ?? cleanupFailure ? { error: [error, resetError, cleanupFailure].filter(Boolean).join("; ") } : {}),
          completedAt: this.clock(),
        };
        if (resetError) {
          throw Object.assign(
            new EnvironmentExecutionError(record.error ?? resetError, "PERSISTENT_RESET_FAILED"),
            { environmentRecord: record },
          );
        }
        if (cleanupFailure) {
          throw Object.assign(
            new EnvironmentExecutionError(record.error ?? cleanupFailure, cleanupFailureCode),
            { environmentRecord: record },
          );
        }
        return { record, lease, evidence };
      }

      const release = await this.options.host.release({
        leaseId: session.leaseId,
        owner: session.owner,
        epoch: session.epoch,
        details,
      }).catch(async (releaseError) => {
        const message = sanitizeText(releaseError instanceof Error ? releaseError.message : String(releaseError), secrets);
        const lease = await this.options.store.getEnvironmentLease(session.leaseId);
        const evidence: EnvironmentEvidenceSnapshot = {
          leaseId: session.leaseId,
          scopeId: session.scope.scopeId,
          arm: session.arm,
          capturedAt: this.clock(),
          lifecycle: session.lifecycle,
          ...(lease?.identity ? { identity: lease.identity } : {}),
          cleanup: { status: "failed", failures: [message] },
          redacted: true,
          details: { ...details, cleanupError: message },
        };
        const record: EnvironmentArmExecutionRecord = {
          ...session.record,
          leaseId: session.leaseId,
          provider: session.provider,
          phase: lease?.phase ?? "failed",
          cleanupStatus: "failed",
          ...(bindingCleanup.summary ? { accountBindings: bindingCleanup.summary } : {}),
          ...(externalCleanup.summary ? { externalOperations: externalCleanup.summary } : {}),
          evidence,
          error: [error, message, cleanupFailure].filter(Boolean).join("; "),
          completedAt: this.clock(),
        };
        throw Object.assign(new EnvironmentExecutionError(record.error ?? message, "ENVIRONMENT_CLEANUP_FAILED"), { environmentRecord: record });
      });
      const record: EnvironmentArmExecutionRecord = {
        ...session.record,
        leaseId: release.lease.id,
        provider: release.lease.provider,
        phase: release.lease.phase,
        cleanupStatus: cleanupFailure && release.lease.cleanupStatus === "cleaned" ? "failed" : release.lease.cleanupStatus,
        ...(release.lease.resetStatus ? { resetStatus: release.lease.resetStatus } : {}),
        ...(release.lease.identity ? { identity: release.lease.identity } : {}),
        ...(release.lease.endpoint ? { endpoint: release.lease.endpoint } : {}),
        ...(bindingCleanup.summary ? { accountBindings: bindingCleanup.summary } : {}),
        ...(externalCleanup.summary ? { externalOperations: externalCleanup.summary } : {}),
        ...(release.evidence ? { evidence: release.evidence } : {}),
        ...(error ?? cleanupFailure ? { error: [error, cleanupFailure].filter(Boolean).join("; ") } : {}),
        completedAt: this.clock(),
      };
      if (cleanupFailure) {
        throw Object.assign(
          new EnvironmentExecutionError(record.error ?? cleanupFailure, cleanupFailureCode),
          { environmentRecord: record },
        );
      }
      return { record, lease: release.lease, ...(release.evidence ? { evidence: release.evidence } : {}) };
    } catch (finishError) {
      if (finishError instanceof EnvironmentExecutionError && (finishError as { environmentRecord?: EnvironmentArmExecutionRecord }).environmentRecord) {
        throw finishError;
      }
      const message = sanitizeText(finishError instanceof Error ? finishError.message : String(finishError), secrets);
      throw Object.assign(
        finishError instanceof Error ? finishError : new EnvironmentExecutionError(message, "ENVIRONMENT_CLEANUP_FAILED"),
        {
          environmentRecord: {
            ...session.record,
            ...(error ?? message ? { error: [error, message].filter(Boolean).join("; ") } : {}),
            cleanupStatus: "failed" as const,
            completedAt: this.clock(),
          },
        },
      );
    }
  }
}

export type { EnvironmentHostError };
