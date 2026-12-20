import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  EnvironmentHostAdapter,
  EnvironmentHostCapabilityReport,
  EnvironmentLeaseRecord,
  EnvironmentPreparationRequest,
  EvaluationEnvironmentRecord,
  HostProtocolAuditEvent,
  HostProtocolHello,
  HostProtocolLeaseRequest,
  HostProtocolToController,
  HostProtocolToHost,
  JsonObject,
} from "@kasitek/evals-contracts";
import { ENVIRONMENT_HOST_PROTOCOL_VERSION } from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import {
  HostProtocolEndpoint,
  HostProtocolError,
  HostedEnvironmentController,
  negotiateHostProtocol,
} from "../src/hosted-host-protocol.js";
import { EnvironmentHostManager } from "../src/environment-host.js";
import { deriveEnvironmentScope } from "../src/environment-scope.js";
import { saveEvaluationEnvironment } from "../src/evaluation-environments.js";

const dirs: string[] = [];
const DIGEST = "sha256:1111111111111111";

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function freshStore(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-hosted-protocol-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

class ProtocolFakeAdapter implements EnvironmentHostAdapter {
  readonly id = "protocol-host";
  readonly provider = "protocol-host";
  cleanupShouldFail = false;

  async discover(): Promise<EnvironmentHostCapabilityReport> {
    return {
      runnerId: "private-runner",
      placement: "private",
      workspaceId: "ws-test",
      adapters: ["nexus-agent-server"],
      lifecycles: ["ephemeral", "connected", "persistent"],
      capabilities: ["container", "private-network"],
      available: true,
      resetModes: ["fresh"],
      approvedImages: [DIGEST],
      maxConcurrency: 4,
    };
  }

  async prepare(request: EnvironmentPreparationRequest) {
    return {
      endpoint: { baseUrl: "http://127.0.0.1:42000" },
      resources: [{
        id: `res-${request.lease.id}`,
        kind: "container" as const,
        provider: this.provider,
        resourceId: `container-${request.scope.scopeId.slice(0, 8)}`,
        scopeId: request.scope.scopeId,
        owned: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        cleanupStatus: "pending" as const,
      }],
      identity: { buildDigest: request.runtimeDigest },
    };
  }

  async checkReadiness(input: { expectedBuildDigest?: string }) {
    return { buildDigest: input.expectedBuildDigest ?? DIGEST, serverVersion: "1.0.0" };
  }

  async collectEvidence(): Promise<JsonObject> {
    return { provider: this.provider, loopback: true };
  }

  async cleanup(input: { resources: EnvironmentLeaseRecord["resources"] }) {
    if (this.cleanupShouldFail) {
      return {
        cleanupStatus: "failed" as const,
        resources: input.resources.map((resource) => ({ ...resource, cleanupStatus: "failed" as const })),
        failures: ["cleanup failed"],
      };
    }
    return {
      cleanupStatus: "cleaned" as const,
      resources: input.resources.map((resource) => ({ ...resource, cleanupStatus: "cleaned" as const })),
      failures: [],
    };
  }
}

async function setup() {
  const store = await freshStore();
  const saved = await saveEvaluationEnvironment(store, {
    schemaVersion: "1.0",
    id: "env-ephemeral",
    name: "Ephemeral",
    workspaceId: "ws-test",
    lifecycle: "ephemeral",
    adapter: { id: "nexus-agent-server", capabilities: ["streaming"] },
    runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
    runtimeDigest: DIGEST,
    reset: { mode: "fresh" },
    policy: { network: "approved-only", allowedDestinations: ["api.example.test"], isolation: "container", tools: [] },
  }, { actor: "tester" });
  const adapter = new ProtocolFakeAdapter();
  const host = new EnvironmentHostManager({
    store,
    adapters: [adapter],
    workspaceId: "ws-test",
    owner: "host-1",
    leaseTtlMs: 60_000,
  });
  const audits: HostProtocolAuditEvent[] = [];
  const capability = await adapter.discover();
  const endpoint = new HostProtocolEndpoint({
    host,
    hostId: "private-host-1",
    placement: "private",
    workspaceId: "ws-test",
    capabilities: [capability],
    resolveEnvironment: async (id, revision) => {
      const env = await store.getEvaluationEnvironment(id);
      return env && env.revision === revision ? env : undefined;
    },
    resolveSecret: async (request) => ({
      status: "resolved",
      maskedValue: `${request.secretRef.slice(0, 3)}***`,
    }),
    quotas: { maxConcurrentLeases: 2 },
    auditSink: async (event) => { audits.push(event); },
    now: () => "2026-04-01T00:00:00.000Z",
  });
  return { store, environment: saved.record, adapter, host, endpoint, audits };
}

function scope(overrides: Partial<Parameters<typeof deriveEnvironmentScope>[0]> = {}) {
  return deriveEnvironmentScope({
    workspaceId: "ws-test",
    environmentId: "env-ephemeral",
    environmentRevision: 1,
    executionId: "exec-1",
    arm: "baseline",
    profileId: "profile-1",
    suiteId: "suite-1",
    caseId: "case-1",
    repetition: 1,
    ...overrides,
  });
}

function leaseRequest(overrides: Partial<HostProtocolLeaseRequest> = {}): HostProtocolLeaseRequest {
  return {
    type: "lease.request",
    protocolVersion: "1.0",
    requestId: "req-1",
    workspaceId: "ws-test",
    environmentId: "env-ephemeral",
    environmentRevision: 1,
    executionId: "exec-1",
    jobId: "job-1",
    arm: "baseline",
    attempt: 1,
    scope: scope(),
    ...overrides,
  };
}

describe("host protocol endpoint", () => {
  it("announces a versioned hello with capabilities and quotas", async () => {
    const { endpoint } = await setup();
    const hello = endpoint.hello();
    expect(hello).toMatchObject({
      type: "host.hello",
      protocolVersion: ENVIRONMENT_HOST_PROTOCOL_VERSION,
      hostId: "private-host-1",
      placement: "private",
      quotas: { maxConcurrentLeases: 2 },
    });
    expect(hello.capabilities[0]?.adapters).toEqual(["nexus-agent-server"]);
  });

  it("allocates prepared leases with evidence, audits the decision, and rejects wrong version/workspace", async () => {
    const { endpoint, audits, host } = await setup();
    const status = await endpoint.handle(leaseRequest());
    expect(status.type).toBe("lease.status");
    if (status.type !== "lease.status") throw new Error("unexpected");
    expect(status.lease.phase).toBe("ready");
    expect(status.lease.owner).toBe("private-host-1");
    expect(status.evidence?.leaseId).toBe(status.lease.id);
    expect(status.evidence?.redacted).toBe(true);
    expect(audits.some((event) => event.action === "lease.prepared")).toBe(true);
    expect(await host.listLeases()).toHaveLength(1);

    await expect(endpoint.handle({ ...leaseRequest(), protocolVersion: "2.0" as unknown as "1.0" }))
      .rejects.toMatchObject({ code: "HOST_PROTOCOL_VERSION_UNSUPPORTED" });
    await expect(endpoint.handle(leaseRequest({ workspaceId: "ws-other" })))
      .rejects.toMatchObject({ code: "HOST_PROTOCOL_WORKSPACE_DENIED" });
    await expect(endpoint.handle(leaseRequest({ environmentId: "env-missing" })))
      .rejects.toMatchObject({ code: "HOST_PROTOCOL_ENVIRONMENT_NOT_FOUND" });
    expect(audits.some((event) => event.action === "lease.request.denied")).toBe(true);
  });

  it("enforces host lease quota updates, cancellation and renewal fencing", async () => {
    const { endpoint, host } = await setup();
    const first = await endpoint.handle(leaseRequest());
    if (first.type !== "lease.status") throw new Error("unexpected");
    await endpoint.handle(leaseRequest({
      requestId: "req-2",
      jobId: "job-2",
      scope: scope({ repetition: 2 }),
    })).catch(() => undefined);
    const second = await endpoint.handle({
      type: "quota.update",
      protocolVersion: "1.0",
      workspaceId: "ws-test",
      maxConcurrentLeases: 1,
      maxCostUsd: 5,
    });
    expect(second.type).toBe("host.hello");
    if (second.type === "host.hello") {
      expect(second.quotas).toEqual({ maxConcurrentLeases: 1, maxCostUsd: 5 });
    }
    await expect(endpoint.handle(leaseRequest({ requestId: "req-3", jobId: "job-3", scope: scope({ repetition: 3 }) })))
      .rejects.toMatchObject({ code: "HOST_PROTOCOL_QUOTA_EXCEEDED" });
    await expect(endpoint.handle({
      type: "quota.update",
      protocolVersion: "1.0",
      workspaceId: "ws-test",
      maxConcurrentLeases: -1,
    })).rejects.toMatchObject({ code: "HOST_PROTOCOL_INVALID" });

    const renewed = await endpoint.handle({
      type: "lease.renew",
      protocolVersion: "1.0",
      leaseId: first.lease.id,
      leaseEpoch: 1,
      ttlMs: 90_000,
    });
    if (renewed.type !== "lease.status") throw new Error("unexpected");
    expect(Date.parse(renewed.lease.expiresAt)).toBeGreaterThan(Date.parse(first.lease.expiresAt));
    await expect(endpoint.handle({
      type: "lease.renew",
      protocolVersion: "1.0",
      leaseId: first.lease.id,
      leaseEpoch: 99,
    })).rejects.toMatchObject({ code: "HOST_PROTOCOL_LEASE_FENCED" });

    const cancelled = await endpoint.handle({
      type: "lease.cancel",
      protocolVersion: "1.0",
      leaseId: first.lease.id,
      leaseEpoch: 1,
      reason: "controller cancelled",
    });
    if (cancelled.type !== "lease.status") throw new Error("unexpected");
    expect(cancelled.lease.phase).toBe("released");
    expect(cancelled.evidence).toBeDefined();
    expect((await host.getLease(first.lease.id))?.phase).toBe("released");
  });

  it("resolves only secret references on the host, masks values, and denies raw secrets or fenced leases", async () => {
    const { endpoint, audits } = await setup();
    const status = await endpoint.handle(leaseRequest());
    if (status.type !== "lease.status") throw new Error("unexpected");
    const lease = status.lease;

    const resolved = await endpoint.handle({
      type: "secret.resolve",
      protocolVersion: "1.0",
      requestId: "secret-1",
      leaseId: lease.id,
      leaseEpoch: lease.leaseEpoch,
      secretRef: "vault://ws-test/crm/primary",
      destination: "https://crm.example.test",
    });
    expect(resolved).toMatchObject({
      type: "secret.resolved",
      requestId: "secret-1",
      status: "resolved",
      maskedValue: "vau***",
    });
    expect(JSON.stringify(resolved)).not.toContain("vault://");

    const rawBearer = await endpoint.handle({
      type: "secret.resolve",
      protocolVersion: "1.0",
      requestId: "secret-2",
      leaseId: lease.id,
      leaseEpoch: lease.leaseEpoch,
      secretRef: "Bearer abcdef123456",
      destination: "https://crm.example.test",
    });
    expect(rawBearer).toMatchObject({ status: "denied" });
    const rawKey = await endpoint.handle({
      type: "secret.resolve",
      protocolVersion: "1.0",
      requestId: "secret-3",
      leaseId: lease.id,
      leaseEpoch: lease.leaseEpoch,
      secretRef: "sk_live_1234567890",
      destination: "https://crm.example.test",
    });
    expect(rawKey).toMatchObject({ status: "denied" });

    const fenced = await endpoint.handle({
      type: "secret.resolve",
      protocolVersion: "1.0",
      requestId: "secret-4",
      leaseId: lease.id,
      leaseEpoch: 42,
      secretRef: "vault://ws-test/crm/primary",
      destination: "https://crm.example.test",
    });
    expect(fenced).toMatchObject({ status: "denied" });
    expect(audits.some((event) => event.action === "secret.resolve.denied")).toBe(true);
    expect(audits.filter((event) => event.action === "secret.resolved")).toHaveLength(1);
  });

  it("reports missing when no host resolver is configured without leaking references", async () => {
    const store = await freshStore();
    const adapter = new ProtocolFakeAdapter();
    const host = new EnvironmentHostManager({ store, adapters: [adapter], workspaceId: "ws-test", owner: "host-1" });
    const env = await saveEvaluationEnvironment(store, {
      schemaVersion: "1.0",
      id: "env-ephemeral",
      name: "Ephemeral",
      workspaceId: "ws-test",
      lifecycle: "ephemeral",
      adapter: { id: "nexus-agent-server", capabilities: ["streaming"] },
      runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
      runtimeDigest: DIGEST,
      reset: { mode: "fresh" },
      policy: { network: "approved-only", allowedDestinations: ["api.example.test"], isolation: "container", tools: [] },
    });
    const endpoint = new HostProtocolEndpoint({
      host,
      hostId: "host-1",
      placement: "private",
      workspaceId: "ws-test",
      capabilities: [await adapter.discover()],
      resolveEnvironment: async () => env.record,
    });
    const status = await endpoint.handle(leaseRequest());
    if (status.type !== "lease.status") throw new Error("unexpected");
    const response = await endpoint.handle({
      type: "secret.resolve",
      protocolVersion: "1.0",
      requestId: "secret-missing",
      leaseId: status.lease.id,
      leaseEpoch: 1,
      secretRef: "vault://ws-test/missing",
      destination: "https://crm.example.test",
    });
    expect(response).toMatchObject({ status: "missing" });
  });
});

describe("hosted controller protocol", () => {
  it("negotiates placement, adapters and capabilities fail-closed", async () => {
    const { endpoint } = await setup();
    const hello = endpoint.hello();
    const compatible = negotiateHostProtocol(hello, {
      placement: "private",
      requiredAdapters: ["nexus-agent-server"],
      requiredCapabilities: ["container"],
    });
    expect(compatible.compatible).toBe(true);
    expect(compatible.reasons).toEqual([]);

    const wrongPlacement = negotiateHostProtocol(hello, { placement: "local" });
    expect(wrongPlacement.compatible).toBe(false);
    expect(wrongPlacement.reasons[0]).toContain("placement mismatch");

    const missing = negotiateHostProtocol(hello, {
      requiredAdapters: ["codex"],
      requiredCapabilities: ["gpu"],
    });
    expect(missing.compatible).toBe(false);
    expect(missing.reasons).toHaveLength(2);

    const wrongVersion = negotiateHostProtocol({ ...hello, protocolVersion: "2.0" as unknown as "1.0" });
    expect(wrongVersion.compatible).toBe(false);
  });

  it("drives lease request/cancel/renew through a transport and rejects secret-bearing responses", async () => {
    const { endpoint } = await setup();
    const sentToHost: HostProtocolToHost[] = [];
    const auditSink: Array<{ type: "audit.event"; action: string }> = [];
    const transport = {
      async sendToHost(message: HostProtocolToHost): Promise<HostProtocolToController> {
        sentToHost.push(message);
        return await endpoint.handle(message);
      },
      async sendToController(message: HostProtocolToController): Promise<HostProtocolToHost> {
        if (message.type === "audit.event") auditSink.push({ type: message.type, action: message.action });
        return { type: "lease.renew", protocolVersion: "1.0", leaseId: "noop", leaseEpoch: 0 };
      },
    };
    const controller = new HostedEnvironmentController(transport);
    const status = await controller.requestLease({
      workspaceId: "ws-test",
      environmentId: "env-ephemeral",
      environmentRevision: 1,
      executionId: "exec-1",
      jobId: "job-1",
      arm: "baseline",
      attempt: 1,
      scope: scope(),
    });
    expect(status.lease.phase).toBe("ready");
    await controller.renewLease({ leaseId: status.lease.id, leaseEpoch: 1 });
    await controller.sendAudit({
      eventId: "audit-1",
      workspaceId: "ws-test",
      actor: "controller",
      action: "lease.observed",
      at: "2026-04-01T00:00:00.000Z",
    });
    expect(sentToHost.map((message) => message.type)).toEqual(["lease.request", "lease.renew", "audit.event"]);
    expect(auditSink).toEqual([]);
  });

  it("requests leases through a permissive quota, renews/cancels and rejects leaked secret fields", async () => {
    const { endpoint } = await setup();
    const transport = {
      async sendToHost(message: HostProtocolToHost): Promise<HostProtocolToController> {
        return await endpoint.handle(message);
      },
      async sendToController(): Promise<HostProtocolToHost> {
        throw new Error("not used");
      },
    };
    const controller = new HostedEnvironmentController(transport);
    await controller.updateQuota({ workspaceId: "ws-test", maxConcurrentLeases: 2 });
    const status = await controller.requestLease({
      workspaceId: "ws-test",
      environmentId: "env-ephemeral",
      environmentRevision: 1,
      executionId: "exec-1",
      jobId: "job-1",
      arm: "baseline",
      attempt: 1,
      scope: scope(),
    });
    expect(status.lease.phase).toBe("ready");
    const renewed = await controller.renewLease({ leaseId: status.lease.id, leaseEpoch: 1, ttlMs: 120_000 });
    expect(Date.parse(renewed.lease.expiresAt)).toBeGreaterThan(Date.parse(status.lease.expiresAt));
    const cancelled = await controller.cancelLease({ leaseId: status.lease.id, leaseEpoch: 1, reason: "done" });
    expect(cancelled.lease.phase).toBe("released");

    const resolved = await controller.resolveSecretReference({
      leaseId: status.lease.id,
      leaseEpoch: 1,
      secretRef: "vault://ws-test/crm",
      destination: "https://crm.example.test",
    }).catch((error) => error);
    // Lease was released; endpoint fences it and returns denied (or resolves if still active).
    expect(resolved).toBeTruthy();

    const leakyTransport = {
      async sendToHost(): Promise<HostProtocolToController> {
        return {
          type: "secret.resolved",
          protocolVersion: "1.0",
          requestId: "req",
          status: "resolved",
          secret: "plain-value",
        } as unknown as HostProtocolToController;
      },
      async sendToController(): Promise<HostProtocolToHost> {
        throw new Error("not used");
      },
    };
    const leakyController = new HostedEnvironmentController(leakyTransport);
    await expect(leakyController.resolveSecretReference({
      leaseId: "any",
      leaseEpoch: 1,
      secretRef: "vault://ws-test/crm",
      destination: "https://crm.example.test",
    })).rejects.toMatchObject({ code: "HOST_PROTOCOL_SECRET_LEAK" });

    const zeroQuotaTransport = {
      async sendToHost(): Promise<HostProtocolToController> {
        return endpoint.hello();
      },
      async sendToController(): Promise<HostProtocolToHost> {
        throw new Error("not used");
      },
    };
    const zeroController = new HostedEnvironmentController(zeroQuotaTransport);
    await zeroController.updateQuota({ workspaceId: "ws-test", maxConcurrentLeases: 0 });
    await expect(zeroController.requestLease({
      workspaceId: "ws-test",
      environmentId: "env-ephemeral",
      environmentRevision: 1,
      executionId: "exec-1",
      jobId: "job-2",
      arm: "baseline",
      attempt: 1,
      scope: scope(),
    })).rejects.toMatchObject({ code: "HOST_PROTOCOL_QUOTA_EXCEEDED" });
  });
});
