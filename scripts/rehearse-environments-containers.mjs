#!/usr/bin/env node
/**
 * Opt-in real container rehearsal for issue #137.
 *
 * Uses a real Docker/Podman engine to provision two concurrent isolated
 * ephemeral runtimes from an approved digest-pinned image plus digest-pinned
 * Postgres images, verify readiness/observed build identity, resolve host-only
 * scoped credentials, invoke read-only connectivity probes, prove independent
 * networks, volumes, databases, tenants, credentials and workspace storage,
 * snapshot redacted evidence, destroy owned resources and verify
 * cleanup/quarantine inventory.
 *
 * Requires explicit opt-in and host-local approved environment variables:
 *   EVALS_REAL_CONTAINER_REHEARSAL=1
 *   EVALS_REHEARSAL_RUNTIME_REF=ghcr.io/kasitek/evals-runtime:tag
 *   EVALS_REHEARSAL_RUNTIME_DIGEST=sha256:<64 hex>
 *   EVALS_REHEARSAL_POSTGRES_IMAGE_DIGEST=sha256:<64 hex>
 *   EVALS_REHEARSAL_POSTGRES_IMAGE=postgres:16-alpine (optional)
 *   EVALS_CONTAINER_COMMAND=podman|docker (optional; auto-detected)
 *
 * It performs no profile deployment, model calls or paid inference. The
 * deterministic rehearsal (`pnpm rehearse:environments`) covers the full
 * CLI plan workflow with a test-double container CLI and loopback runtime.
 * Full Nexus deployment/task execution against a real image remains blocked
 * until an approved Nexus runtime image digest and model configuration exist;
 * this script fails closed without those prerequisites.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import * as core from "../packages/core/dist/index.js";

const keep = process.argv.includes("--keep");
const jsonOutput = process.argv.includes("--json");
const reportFlagIndex = process.argv.indexOf("--report");
const reportPath = reportFlagIndex >= 0 ? process.argv[reportFlagIndex + 1] : undefined;
const sha256Pattern = /^sha256:[a-f0-9]{64}$/i;

function fail(code, message) {
  console.error(`real container rehearsal: ${message}`);
  process.exit(code);
}

function assert(condition, message) {
  if (!condition) throw new Error(`real container rehearsal assertion failed: ${message}`);
}

if (process.env.EVALS_REAL_CONTAINER_REHEARSAL !== "1") {
  fail(2, "opt-in required: set EVALS_REAL_CONTAINER_REHEARSAL=1 plus approved runtime/Postgres digest environment variables (see docs/evaluation-environments.md)");
}
const runtimeRef = process.env.EVALS_REHEARSAL_RUNTIME_REF?.trim();
const runtimeDigest = process.env.EVALS_REHEARSAL_RUNTIME_DIGEST?.trim();
const postgresImage = process.env.EVALS_REHEARSAL_POSTGRES_IMAGE?.trim() || "postgres:16-alpine";
const postgresImageDigest = process.env.EVALS_REHEARSAL_POSTGRES_IMAGE_DIGEST?.trim();
if (!runtimeRef) fail(2, "EVALS_REHEARSAL_RUNTIME_REF is required (approved, digest-pinned runtime reference without embedded credentials)");
if (/:\/\/[^/\s:@]+(?::[^/\s@]*)?@/.test(runtimeRef) || /\s/.test(runtimeRef)) fail(2, "EVALS_REHEARSAL_RUNTIME_REF must be a plain reference without credentials or whitespace");
if (!runtimeDigest || !sha256Pattern.test(runtimeDigest)) fail(2, "EVALS_REHEARSAL_RUNTIME_DIGEST must be an immutable sha256:<64 hex> digest");
if (!postgresImageDigest || !sha256Pattern.test(postgresImageDigest)) fail(2, "EVALS_REHEARSAL_POSTGRES_IMAGE_DIGEST must be an immutable sha256:<64 hex> digest");

function minimalEngineEnv() {
  const env = {};
  for (const key of ["PATH", "HOME", "DOCKER_HOST", "CONTAINER_HOST", "XDG_RUNTIME_DIR", "TMPDIR"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function engineAvailable(command) {
  const result = spawnSync(command, ["info"], { env: minimalEngineEnv(), encoding: "utf8", timeout: 15_000 });
  return { available: result.status === 0, detail: (result.stderr || result.stdout || result.error?.message || "").trim() };
}

function resolveContainerCommand() {
  const configured = process.env.EVALS_CONTAINER_COMMAND?.trim();
  const candidates = configured ? [configured] : ["podman", "docker"];
  const rejected = [];
  for (const command of candidates) {
    const result = engineAvailable(command);
    if (result.available) return command;
    rejected.push(`${command}: ${result.detail || "unavailable"}`);
  }
  fail(2, `no usable container engine (${rejected.join("; ")})`);
}

const command = resolveContainerCommand();
const workspaceId = "ws-real-container-rehearsal";
const actor = "real-container-rehearsal";
const temp = await mkdtemp(join(tmpdir(), "evals-real-container-rehearsal-"));
const resultsDir = join(temp, "results");
const dbPath = join(temp, "evals.db");
const report = {
  generatedAt: new Date().toISOString(),
  workspaceId,
  engine: command,
  runtime: { ref: runtimeRef, digest: runtimeDigest },
  postgres: { image: postgresImage, digest: postgresImageDigest },
  steps: {},
};

let store;
let host;
const activeLeases = [];
try {
  await mkdir(resultsDir, { recursive: true });
  store = await core.createEvalStore({ path: dbPath, forceLocal: true, databaseUrl: null });
  const adapter = new core.LocalContainerHostAdapter({
    command,
    approvedImages: [runtimeDigest],
    approvedRuntimeRefs: [runtimeRef],
    postgresImage,
    postgresImageDigest,
    runnerId: "real-container-rehearsal",
    timeoutMs: 120_000,
    pollIntervalMs: 750,
  });
  host = new core.EnvironmentHostManager({
    store,
    adapters: [adapter],
    workspaceId,
    owner: actor,
    leaseTtlMs: 5 * 60_000,
  });

  const capabilities = await host.discoverCapabilities();
  const capability = capabilities[0];
  assert(capability?.available === true, `container engine reported unavailable: ${capability?.capabilities?.join(", ") ?? "no capability report"}`);
  assert(capability.lifecycles.includes("ephemeral"), "engine supports ephemeral lifecycle");
  assert(capability.approvedImages?.includes(runtimeDigest), "capability reports approved runtime digest");
  report.steps.discovery = {
    runnerId: capability.runnerId,
    placement: capability.placement,
    available: capability.available,
    lifecycles: capability.lifecycles,
    adapters: capability.adapters,
    capabilities: capability.capabilities,
    approvedImages: capability.approvedImages,
  };

  const saved = await core.saveEvaluationEnvironment(store, {
    schemaVersion: "1.0",
    id: "env-real-rehearsal",
    name: "Real container rehearsal environment",
    workspaceId,
    lifecycle: "ephemeral",
    adapter: { id: "nexus-agent-server" },
    runtimeRef,
    runtimeDigest,
    reset: { mode: "fresh" },
    retention: { mode: "destroy-on-completion" },
    resourceLimits: { cpu: 1, memoryMb: 512, pids: 128, timeoutSeconds: 120 },
    policy: { network: "none", isolation: "container", tools: [] },
  }, { actor });
  const environment = saved.record;
  const scope = core.deriveEnvironmentScope({
    workspaceId,
    environmentId: environment.id,
    environmentRevision: environment.revision,
    executionId: `real-rehearsal-${Date.now()}`,
    arm: "baseline",
    profileId: "rehearsal-profile",
    suiteId: "rehearsal-suite",
    caseId: "rehearsal-case",
    repetition: 1,
  });

  async function provisionTrial(trialScope, arm, jobId) {
    let lease = await host.reserve({
      environment,
      scope: trialScope,
      executionId: trialScope.executionId,
      jobId,
      arm,
      attempt: 1,
    });
    assert(lease.phase === "reserved", `${arm} lease reserved`);
    lease = await host.prepare({
      leaseId: lease.id,
      owner: lease.owner,
      epoch: lease.leaseEpoch,
      environment,
      scope: trialScope,
    });
    activeLeases.push(lease);
    assert(lease.phase === "ready", `${arm} lease ready (got ${lease.phase})`);
    assert(lease.identity?.buildDigest === runtimeDigest, `${arm} observed build digest matches pin (got ${lease.identity?.buildDigest ?? "missing"})`);
    const endpointHost = new URL(lease.endpoint?.baseUrl ?? "").hostname;
    assert(endpointHost === "127.0.0.1", `${arm} endpoint bound to loopback (got ${endpointHost})`);
    const kinds = [...new Set(lease.resources.map((resource) => resource.kind))].sort();
    assert(lease.resources.some((resource) => resource.kind === "network"), `${arm} isolated network recorded`);
    assert(lease.resources.filter((resource) => resource.kind === "volume").length >= 3, `${arm} isolated volumes recorded`);
    assert(lease.resources.some((resource) => resource.kind === "container"), `${arm} runtime containers recorded`);
    assert(lease.resources.every((resource) => resource.owned && resource.scopeId === trialScope.scopeId), `${arm} provisioned resources are scope-owned`);
    const stored = await store.getEnvironmentLease(lease.id);
    assert(stored && stored.phase === "ready", `${arm} lease persisted as ready`);
    const resolved = await host.resolveLeaseCredentials({ leaseId: lease.id, owner: lease.owner, epoch: lease.leaseEpoch });
    assert(resolved.apiKey?.startsWith("sk_eval_"), `${arm} generated scoped API key is host-only`);
    assert(Boolean(resolved.databaseUrl) && Boolean(resolved.tenantId), `${arm} scoped database URL and tenant id resolved`);
    const secrets = [resolved.apiKey, resolved.databasePassword, resolved.databaseUrl].filter(Boolean);
    for (const secret of secrets) {
      assert(!JSON.stringify(stored).includes(secret), `${arm} stored lease record contains no credentials`);
    }
    const probeResult = await host.invoke({
      leaseId: lease.id,
      owner: lease.owner,
      epoch: lease.leaseEpoch,
      invoke: async (current) => {
        const baseUrl = current.endpoint?.baseUrl;
        assert(baseUrl, `${arm} ready lease exposes endpoint`);
        const healthResponse = await fetch(new URL("/health", baseUrl), { signal: AbortSignal.timeout(10_000) });
        assert(healthResponse.ok, `${arm} runtime /health returned ${healthResponse.status}`);
        const readyResponse = await fetch(new URL("/ready", baseUrl), { signal: AbortSignal.timeout(10_000) });
        assert(readyResponse.ok, `${arm} runtime /ready returned ${readyResponse.status}`);
        const readyPayload = await readyResponse.json().catch(() => ({}));
        assert(readyPayload.buildDigest === runtimeDigest, `${arm} runtime /ready reports requested digest (got ${readyPayload.buildDigest ?? "missing"})`);
        const authResponse = await fetch(new URL("/v1/auth/me", baseUrl), {
          headers: { authorization: `Bearer ${resolved.apiKey}` },
          signal: AbortSignal.timeout(10_000),
        });
        assert(authResponse.ok, `${arm} scoped credential auth probe returned ${authResponse.status}`);
        const authPayload = await authResponse.json().catch(() => ({}));
        return {
          healthStatus: healthResponse.status,
          readyStatus: readyResponse.status,
          readyBuildDigest: readyPayload.buildDigest,
          authStatus: authResponse.status,
          tenantId: authPayload.tenantId ?? null,
          principalId: authPayload.principalId ?? null,
        };
      },
    });
    assert(probeResult.readyBuildDigest === runtimeDigest && probeResult.authStatus === 200, `${arm} read-only invocation probe verified runtime and scoped credentials`);
    return { lease, stored, credentials: resolved, secrets, kinds, probe: probeResult };
  }

  const first = await provisionTrial(scope, "baseline", "real-rehearsal-job-baseline");
  const prepared = first.lease;
  const credentials = first.credentials;
  const secretValues = first.secrets;
  const probe = first.probe;
  const leaseAfterInvoke = await store.getEnvironmentLease(prepared.id);
  assert(leaseAfterInvoke?.phase === "evidence", "lease advanced to evidence phase after invocation");
  report.steps.prepare = {
    leaseId: prepared.id,
    scopeId: scope.scopeId,
    namespace: scope.namespace,
    endpoint: prepared.endpoint?.baseUrl,
    hostPort: prepared.endpoint?.hostPort,
    buildDigest: prepared.identity?.buildDigest,
    resourceKinds: first.kinds,
    resources: prepared.resources.map((resource) => ({ kind: resource.kind, resourceId: resource.resourceId })),
    credentialsResolvedHostSide: true,
  };

  // Second independent trial concurrently provisioned: verify no shared
  // network, volume, database, credential, tenant or memory/session state.
  const secondScope = core.deriveEnvironmentScope({
    workspaceId,
    environmentId: environment.id,
    environmentRevision: environment.revision,
    executionId: scope.executionId,
    arm: "candidate",
    profileId: "rehearsal-profile",
    suiteId: "rehearsal-suite",
    caseId: "rehearsal-case",
    repetition: 1,
  });
  assert(secondScope.scopeId !== scope.scopeId && secondScope.namespace !== scope.namespace, "second trial derives an independent scope");
  const second = await provisionTrial(secondScope, "candidate", "real-rehearsal-job-candidate");
  const secondLease = second.lease;
  const resourceIds = (lease, kind) => lease.resources.filter((resource) => resource.kind === kind).map((resource) => resource.resourceId).sort();
  for (const kind of ["network", "volume", "container", "port"]) {
    const firstIds = new Set(resourceIds(prepared, kind));
    const overlap = resourceIds(secondLease, kind).filter((id) => firstIds.has(id));
    assert(overlap.length === 0, `trials do not share ${kind} resources (overlap: ${overlap.join(", ")})`);
  }
  assert(prepared.endpoint?.baseUrl !== secondLease.endpoint?.baseUrl
    && prepared.endpoint?.hostPort !== secondLease.endpoint?.hostPort, "trials publish independent loopback endpoints");
  assert(credentials.apiKey !== second.credentials.apiKey, "trials receive distinct scoped API keys");
  assert(credentials.databaseUrl !== second.credentials.databaseUrl
    && credentials.databasePassword !== second.credentials.databasePassword, "trials use independent postgres databases and credentials");
  assert(credentials.tenantId !== second.credentials.tenantId, "trials receive distinct tenants");
  assert(second.probe.readyBuildDigest === runtimeDigest && second.probe.authStatus === 200, "second trial readiness and scoped auth verified");
  // Distinct tenant identities must not authenticate across trials.
  const crossAuth = await fetch(new URL("/v1/auth/me", secondLease.endpoint.baseUrl), {
    headers: { authorization: `Bearer ${credentials.apiKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  assert(crossAuth.status === 401 || crossAuth.status === 403, `first trial credential is rejected by second runtime (got ${crossAuth.status})`);
  // Verify independent writable storage and isolated network membership using the engine.
  const runtimeContainer = (lease) => lease.resources.find((resource) => resource.kind === "container" && resource.labels?.["evals.role"] === "api");
  const firstContainer = runtimeContainer(prepared);
  const secondContainer = runtimeContainer(secondLease);
  assert(firstContainer && secondContainer && firstContainer.resourceId !== secondContainer.resourceId, "trials run in distinct runtime containers");
  const marker = "evals-storage-isolation-marker";
  const writeMarker = spawnSync(command, ["exec", firstContainer.resourceId, "sh", "-c", `printf '%s' '${marker}' > /workspace/isolation-marker`], { env: minimalEngineEnv(), encoding: "utf8", timeout: 30_000 });
  assert(writeMarker.status === 0, `first trial workspace marker write succeeded: ${writeMarker.stderr || writeMarker.stdout}`);
  const readOther = spawnSync(command, ["exec", secondContainer.resourceId, "sh", "-c", "cat /workspace/isolation-marker 2>/dev/null || true"], { env: minimalEngineEnv(), encoding: "utf8", timeout: 30_000 });
  assert(!readOther.stdout.includes(marker), "second trial cannot observe first trial workspace files");
  const firstNetwork = prepared.resources.find((resource) => resource.kind === "network").resourceId;
  const secondNetwork = secondLease.resources.find((resource) => resource.kind === "network").resourceId;
  const networkInspect = spawnSync(command, ["network", "inspect", firstNetwork, secondNetwork], { env: minimalEngineEnv(), encoding: "utf8", timeout: 30_000 });
  assert(networkInspect.status === 0, `network isolation inspect succeeded: ${networkInspect.stderr || networkInspect.stdout}`);
  let inspectedNetworks;
  try {
    inspectedNetworks = JSON.parse(networkInspect.stdout);
  } catch {
    throw new Error("network inspect did not return JSON");
  }
  const networkNames = (entry) => Object.values(entry?.Containers ?? {}).map((container) => container?.Name).filter(Boolean);
  const firstNetworkEntry = !Array.isArray(inspectedNetworks)
    ? inspectedNetworks
    : inspectedNetworks.find((entry) => entry?.Name === firstNetwork || entry?.name === firstNetwork);
  const secondNetworkEntry = Array.isArray(inspectedNetworks)
    ? inspectedNetworks.find((entry) => entry?.Name === secondNetwork || entry?.name === secondNetwork)
    : inspectedNetworks;
  const firstMembers = networkNames(firstNetworkEntry);
  const secondMembers = networkNames(secondNetworkEntry);
  assert(firstMembers.includes(firstContainer.resourceId) && !firstMembers.includes(secondContainer.resourceId), "first network contains only its own runtime");
  assert(secondMembers.includes(secondContainer.resourceId) && !secondMembers.includes(firstContainer.resourceId), "second network contains only its own runtime");
  report.steps.isolation = {
    baseline: { scopeId: scope.scopeId, namespace: scope.namespace, leaseId: prepared.id, endpoint: prepared.endpoint?.baseUrl, tenantId: credentials.tenantId },
    candidate: { scopeId: secondLease.scope.scopeId, namespace: secondScope.namespace, leaseId: secondLease.id, endpoint: secondLease.endpoint?.baseUrl, tenantId: second.credentials.tenantId },
    sharedResourceIds: 0,
    distinctCredentials: true,
    distinctDatabases: true,
    distinctTenants: true,
    crossTrialAuthStatus: crossAuth.status,
    workspaceMarkerIsolated: true,
    networks: { baseline: firstNetwork, candidate: secondNetwork },
  };

  const evidence = await host.snapshotEvidence({ leaseId: prepared.id });
  assert(evidence.redacted === true, "evidence snapshot marked redacted");
  assert(evidence.identity?.buildDigest === runtimeDigest, "evidence records observed build digest");
  const serializedEvidence = JSON.stringify(evidence);
  for (const secret of secretValues) {
    assert(!serializedEvidence.includes(secret), "evidence snapshot contains no credential values");
  }
  assert(!/databasePassword|sk_eval_/i.test(serializedEvidence), "evidence contains no credential fields or generated keys");
  report.steps.invoke = {
    ...probe,
    leasePhaseAfterInvoke: leaseAfterInvoke?.phase,
    evidenceRedacted: evidence.redacted,
    evidenceCleanup: evidence.cleanup,
    evidenceKeys: Object.keys(evidence.details).sort(),
  };

  const released = await host.release({
    leaseId: prepared.id,
    owner: prepared.owner,
    epoch: prepared.leaseEpoch,
    details: { outcome: "completed", probe },
  });
  const releasedSecond = await host.release({
    leaseId: secondLease.id,
    owner: secondLease.owner,
    epoch: secondLease.leaseEpoch,
    details: { outcome: "completed", probe: second.probe },
  });
  assert(releasedSecond.lease.phase === "released" && releasedSecond.lease.cleanupStatus === "cleaned", "second trial lease released with verified cleanup");
  assert(releasedSecond.lease.resources.filter((resource) => resource.owned).every((resource) => resource.cleanupStatus === "cleaned"), "second trial owned resources recorded cleaned");
  assert(released.lease.phase === "released", `released lease phase (got ${released.lease.phase})`);
  assert(released.lease.cleanupStatus === "cleaned", `verified cleanup status (got ${released.lease.cleanupStatus})`);
  assert(released.lease.resources.filter((resource) => resource.owned).every((resource) => resource.cleanupStatus === "cleaned"), "every owned resource recorded cleaned");
  let credentialError;
  try {
    await adapter.resolveCredentials({ lease: released.lease });
  } catch (error) {
    credentialError = error;
  }
  assert(credentialError?.code === "ENV_HOST_CREDENTIALS_UNAVAILABLE", "host credentials are cleared after verified cleanup");
  const inventory = await host.inventory();
  assert(inventory.leakedResources.length === 0, `no leaked resources (${inventory.leakedResources.length})`);
  assert(inventory.quarantines.length === 0, `no active quarantines (${inventory.quarantines.length})`);
  assert(inventory.activeLeases === 0, `no active leases (${inventory.activeLeases})`);
  report.steps.release = {
    leaseId: released.lease.id,
    phase: released.lease.phase,
    cleanupStatus: released.lease.cleanupStatus,
    resources: released.lease.resources.map((resource) => ({ kind: resource.kind, resourceId: resource.resourceId, cleanupStatus: resource.cleanupStatus })),
    credentialsCleared: true,
    inventory: {
      activeLeases: inventory.activeLeases,
      totalLeases: inventory.totalLeases,
      leakedResources: inventory.leakedResources.length,
      quarantines: inventory.quarantines.length,
    },
  };

  report.ok = true;
  if (reportPath) {
    await mkdir(dirname(resolve(reportPath)), { recursive: true }).catch(() => undefined);
    await writeFile(resolve(reportPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("real container rehearsal passed");
    console.log(`  engine: ${command}; runtime ${runtimeRef}@${runtimeDigest}`);
    console.log(`  lease ${prepared.id}: scope=${scope.namespace} endpoint=${prepared.endpoint?.baseUrl} resources=${prepared.resources.length}`);
    console.log(`  readiness buildDigest verified; auth probe ${probe.authStatus}; redacted evidence captured; cleanup=${released.lease.cleanupStatus}; leaked=0 quarantines=0`);
    if (reportPath) console.log(`  report: ${resolve(reportPath)}`);
  }
} catch (error) {
  if (host) {
    for (const lease of activeLeases) {
      const current = await store?.getEnvironmentLease?.(lease.id).catch(() => undefined);
      if (current && current.phase !== "released" && current.phase !== "failed") {
        await host.cancelLease({ leaseId: current.id, reason: "rehearsal failed; cleaning up" }).catch((cleanupError) => {
          console.error(`cleanup after failure also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
        });
      }
    }
  }
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  await store?.close?.();
  if (keep) console.error(`real container rehearsal temp workspace kept: ${temp}`);
  else await rm(temp, { recursive: true, force: true });
}
