import type {
  EnvironmentHostAdapter,
  EnvironmentHostCapabilityReport,
  EnvironmentLeaseRecord,
  EnvironmentObservedIdentity,
  EnvironmentPreparationRequest,
  EnvironmentResourceRecord,
  JsonObject,
} from "@kasitek/evals-contracts";
import { EnvironmentHostError, verifyConnectedInvocation, type ConnectedInvocationEvidence } from "./environment-host.js";
import type { EvalStore } from "./store/types.js";
import { resolveWorkspaceConnectionForExecution, type WorkspaceConnectionActor } from "./workspace-connections.js";

export interface ConnectedHostAdapterOptions {
  store: EvalStore;
  workspaceId: string;
  actor: WorkspaceConnectionActor;
  /** Explicitly approved workspace connection ids for connected mode. Empty means nothing is approved. */
  approvedConnections: string[];
  /** Selected existing agent id per connection id or per environment id. */
  agentIds?: Record<string, string>;
  adapters?: string[];
  runnerId?: string;
  fetchImpl?: typeof fetch;
  allowedDestinations?: string[];
  now?: () => string;
}

/**
 * Connected lifecycle adapter: read-only verification of an existing authorised
 * agent and scoped access. It never provisions, deploys a profile, resets a
 * server, deletes data or writes business records.
 */
export class ConnectedEnvironmentHostAdapter implements EnvironmentHostAdapter {
  readonly id = "connected";
  readonly provider = "connected";
  private readonly evidence = new Map<string, ConnectedInvocationEvidence>();
  private readonly clock: () => string;

  constructor(private readonly options: ConnectedHostAdapterOptions) {
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  async discover(): Promise<EnvironmentHostCapabilityReport> {
    return {
      runnerId: this.options.runnerId ?? "connected-runner",
      placement: "local",
      workspaceId: this.options.workspaceId,
      adapters: this.options.adapters ?? ["nexus-agent-server", "http-json", "agno"],
      lifecycles: ["connected"],
      capabilities: ["read-only-verification", "scoped-access", "observed-versions"],
      available: true,
      resetModes: ["none"],
      approvedConnections: [...this.options.approvedConnections],
      maxConcurrency: 8,
    };
  }

  private agentIdFor(request: { connectionRef?: string; environmentId: string }): string {
    if (!request.connectionRef) throw new EnvironmentHostError("connected environment requires connectionRef", "CONNECTED_CONNECTION_REQUIRED");
    if (!this.options.approvedConnections.includes(request.connectionRef)) {
      throw new EnvironmentHostError(`connected connection ${request.connectionRef} is not approved on this runner`, "CONNECTED_NOT_APPROVED");
    }
    const agentId = this.options.agentIds?.[request.connectionRef]
      ?? this.options.agentIds?.[request.environmentId]
      ?? this.options.agentIds?.[`${request.environmentId}:${request.connectionRef}`];
    if (!agentId) {
      throw new EnvironmentHostError("connected environment requires an explicit selected agentId in the host binding", "CONNECTED_AGENT_REQUIRED");
    }
    return agentId;
  }

  private async verify(connectionId: string, agentId: string): Promise<ConnectedInvocationEvidence> {
    const evidence = await verifyConnectedInvocation({
      store: this.options.store,
      connectionId,
      agentId,
      actor: this.options.actor,
      ...(this.options.allowedDestinations?.length ? { allowedDestinations: this.options.allowedDestinations } : {}),
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      now: this.clock(),
    });
    if (!evidence.ok) {
      throw new EnvironmentHostError(
        `connected agent verification failed: ${evidence.blockers.join(", ") || "unknown reason"}`,
        "CONNECTED_VERIFICATION_FAILED",
      );
    }
    return evidence;
  }

  async prepare(request: EnvironmentPreparationRequest): Promise<{
    endpoint?: { baseUrl: string };
    resources: EnvironmentResourceRecord[];
    identity?: EnvironmentObservedIdentity;
  }> {
    const agentId = this.agentIdFor({
      ...(request.connectionRef ? { connectionRef: request.connectionRef } : {}),
      environmentId: request.environmentId,
    });
    const evidence = await this.verify(request.connectionRef!, agentId);
    this.evidence.set(request.lease.id, evidence);
    return {
      endpoint: { baseUrl: evidence.destination },
      resources: [],
      identity: {
        connectionId: evidence.connectionId,
        agentId: evidence.agentId,
        ...(evidence.observed.tenantId ? { tenantId: evidence.observed.tenantId } : {}),
        ...(evidence.observed.principalId ? { accountId: evidence.observed.principalId } : {}),
        ...(evidence.observed.serverVersion ? { serverVersion: evidence.observed.serverVersion } : {}),
        ...(evidence.observed.agentVersion !== undefined ? { agentVersion: evidence.observed.agentVersion } : {}),
        ...(evidence.observed.deploymentId ? { deploymentId: evidence.observed.deploymentId } : {}),
        unverified: evidence.unverified,
      },
    };
  }

  async checkReadiness(input: {
    lease: EnvironmentLeaseRecord;
    connectionRef?: string;
    signal?: AbortSignal;
  }): Promise<EnvironmentObservedIdentity> {
    const connectionRef = input.connectionRef ?? input.lease.identity?.connectionId;
    const agentId = input.lease.identity?.agentId ?? this.evidence.get(input.lease.id)?.agentId;
    if (!connectionRef || !agentId) {
      throw new EnvironmentHostError("connected lease is missing verified connection or agent identity", "CONNECTED_VERIFICATION_FAILED");
    }
    const evidence = await this.verify(connectionRef, agentId);
    this.evidence.set(input.lease.id, evidence);
    return {
      connectionId: evidence.connectionId,
      agentId: evidence.agentId,
      ...(evidence.observed.tenantId ? { tenantId: evidence.observed.tenantId } : {}),
      ...(evidence.observed.principalId ? { accountId: evidence.observed.principalId } : {}),
      ...(evidence.observed.serverVersion ? { serverVersion: evidence.observed.serverVersion } : {}),
      ...(evidence.observed.agentVersion !== undefined ? { agentVersion: evidence.observed.agentVersion } : {}),
      ...(evidence.observed.deploymentId ? { deploymentId: evidence.observed.deploymentId } : {}),
      unverified: evidence.unverified,
    };
  }

  async resolveCredentials(input: { lease: EnvironmentLeaseRecord }): Promise<Record<string, string>> {
    const connectionRef = input.lease.identity?.connectionId;
    if (!connectionRef) throw new EnvironmentHostError("connected lease has no verified connection", "ENV_HOST_CREDENTIALS_UNAVAILABLE");
    const resolved = await resolveWorkspaceConnectionForExecution(this.options.store, {
      connectionId: connectionRef,
      actor: this.options.actor,
      requireTested: true,
      now: this.clock(),
    });
    if (resolved.connection.kind !== "agent-server") {
      throw new EnvironmentHostError(`connection ${connectionRef} is not an agent-server connection`, "CONNECTED_KIND_MISMATCH");
    }
    return {
      baseUrl: resolved.connection.destination,
      apiKey: resolved.connection.authType === "none" ? "" : resolved.secret,
      authType: resolved.connection.authType,
    };
  }

  async collectEvidence(input: { lease: EnvironmentLeaseRecord }): Promise<JsonObject> {
    const evidence = this.evidence.get(input.lease.id);
    if (!evidence) {
      return {
        mode: "connected",
        readOnly: true,
        mutationsPerformed: 0,
        profileDeployments: 0,
        resetsPerformed: 0,
        controlledComparisonEligible: false,
        unverified: ["connected verification evidence was not captured before evidence snapshot"],
      };
    }
    return {
      mode: "connected",
      readOnly: true,
      agentId: evidence.agentId,
      connectionId: evidence.connectionId,
      destination: evidence.destination,
      observed: evidence.observed as unknown as JsonObject,
      mutationsPerformed: evidence.mutationsPerformed,
      profileDeployments: evidence.profileDeployments,
      resetsPerformed: evidence.resetsPerformed,
      controlledComparisonEligible: false,
      unverified: evidence.unverified,
      blockers: evidence.blockers,
      fingerprint: evidence.fingerprint,
      checkedAt: evidence.checkedAt,
    };
  }

  async cleanup(input: { lease: EnvironmentLeaseRecord; resources: EnvironmentResourceRecord[] }): Promise<{
    cleanupStatus: "not_owned";
    resources: EnvironmentResourceRecord[];
    failures: string[];
  }> {
    this.evidence.delete(input.lease.id);
    return {
      cleanupStatus: "not_owned",
      resources: input.resources.map((resource) => ({ ...resource, cleanupStatus: "not_owned" })),
      failures: [],
    };
  }
}
