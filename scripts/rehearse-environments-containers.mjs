#!/usr/bin/env node
/**
 * Opt-in real container rehearsal for issue #137.
 *
 * Uses a real Docker/Podman engine to provision an isolated ephemeral runtime
 * from an approved digest-pinned image plus a digest-pinned Postgres image,
 * verify readiness/build identity, resolve host-only scoped credentials,
 * invoke a read-only connectivity probe, snapshot redacted evidence, destroy
 * the owned resources and verify cleanup/quarantine inventory.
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
let activeLease;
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

  activeLease = await host.reserve({
    environment,
    scope,
    executionId: scope.executionId,
    jobId: "real-rehearsal-job",
    arm: "baseline",
    attempt: 1,
  });
  assert(activeLease.phase === "reserved", "lease reserved");
  const prepared = await host.prepare({
    leaseId: activeLease.id,
    owner: activeLease.owner,
    epoch: activeLease.leaseEpoch,
    environment,
    scope,
  });
  activeLease = prepared;
  assert(prepared.phase === "ready", `lease ready (got ${prepared.phase})`);
  assert(prepared.identity?.buildDigest === runtimeDigest, `observed build digest matches pin (got ${prepared.identity?.buildDigest ?? "missing"})`);
  const endpointHost = new URL(prepared.endpoint?.baseUrl ?? "").hostname;
  assert(endpointHost === "127.0.0.1", `endpoint bound to loopback (got ${endpointHost})`);
  const kinds = [...new Set(prepared.resources.map((resource) => resource.kind))].sort();
  assert(prepared.resources.some((resource) => resource.kind === "network"), "isolated network recorded");
  assert(prepared.resources.filter((resource) => resource.kind === "volume").length >= 3, "isolated volumes recorded");
  assert(prepared.resources.some((resource) => resource.kind === "container"), "runtime containers recorded");
  assert(prepared.resources.every((resource) => resource.owned && resource.scopeId === scope.scopeId), "all provisioned resources are scope-owned");
  const storedLease = await store.getEnvironmentLease(prepared.id);
  assert(storedLease && storedLease.phase === "ready", "lease persisted as ready");

  const credentials = await host.resolveLeaseCredentials({ leaseId: prepared.id, owner: prepared.owner, epoch: prepared.leaseEpoch });
  assert(credentials.apiKey?.startsWith("sk_eval_"), "generated scoped API key is host-only");
  assert(Boolean(credentials.databaseUrl) && Boolean(credentials.tenantId), "scoped database URL and tenant id resolved");
  const secretValues = [credentials.apiKey, credentials.databasePassword, credentials.databaseUrl].filter(Boolean);
  for (const secret of secretValues) {
    assert(!JSON.stringify(storedLease).includes(secret), "stored lease record contains no credentials");
  }
  report.steps.prepare = {
    leaseId: prepared.id,
    scopeId: scope.scopeId,
    namespace: scope.namespace,
    endpoint: prepared.endpoint?.baseUrl,
    hostPort: prepared.endpoint?.hostPort,
    buildDigest: prepared.identity?.buildDigest,
    resourceKinds: kinds,
    resources: prepared.resources.map((resource) => ({ kind: resource.kind, resourceId: resource.resourceId })),
    credentialsResolvedHostSide: true,
  };

  const probe = await host.invoke({
    leaseId: prepared.id,
    owner: prepared.owner,
    epoch: prepared.leaseEpoch,
    invoke: async (current) => {
      const baseUrl = current.endpoint?.baseUrl;
      assert(baseUrl, "ready lease exposes endpoint");
      const healthResponse = await fetch(new URL("/health", baseUrl), { signal: AbortSignal.timeout(10_000) });
      assert(healthResponse.ok, `runtime /health returned ${healthResponse.status}`);
      const readyResponse = await fetch(new URL("/ready", baseUrl), { signal: AbortSignal.timeout(10_000) });
      assert(readyResponse.ok, `runtime /ready returned ${readyResponse.status}`);
      const readyPayload = await readyResponse.json().catch(() => ({}));
      assert(readyPayload.buildDigest === runtimeDigest, `runtime /ready reports requested digest (got ${readyPayload.buildDigest ?? "missing"})`);
      const authResponse = await fetch(new URL("/v1/auth/me", baseUrl), {
        headers: { authorization: `Bearer ${credentials.apiKey}` },
        signal: AbortSignal.timeout(10_000),
      });
      assert(authResponse.ok, `scoped credential auth probe returned ${authResponse.status}`);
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
  assert(probe.readyBuildDigest === runtimeDigest && probe.authStatus === 200, "read-only invocation probe verified runtime and scoped credentials");
  const leaseAfterInvoke = await store.getEnvironmentLease(prepared.id);
  assert(leaseAfterInvoke?.phase === "evidence", "lease advanced to evidence phase after invocation");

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
  activeLease = released.lease;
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
  if (host && activeLease && activeLease.phase !== "released" && activeLease.phase !== "failed") {
    await host.cancelLease({ leaseId: activeLease.id, reason: "rehearsal failed; cleaning up" }).catch((cleanupError) => {
      console.error(`cleanup after failure also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
    });
  }
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  await store?.close?.();
  if (keep) console.error(`real container rehearsal temp workspace kept: ${temp}`);
  else await rm(temp, { recursive: true, force: true });
}
