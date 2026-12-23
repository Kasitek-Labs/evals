import { afterEach, describe, expect, it } from "vitest";
import type { EnvironmentLeaseRecord, EnvironmentPreparationRequest } from "@kasitek/evals-contracts";
import {
  LocalContainerHostAdapter,
  minimalContainerProcessEnv,
  normalizeRuntimeEnv,
  type LocalContainerCommandRunner,
  type LocalContainerCommandResult,
} from "../src/local-container-adapter.js";
import { deriveEnvironmentScope } from "../src/environment-scope.js";

const RUNTIME_DIGEST = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const POSTGRES_DIGEST = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const previousEnv = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in previousEnv)) delete process.env[key];
  }
  Object.assign(process.env, previousEnv);
});

interface RecordedCall {
  command: string;
  args: string[];
  env: Record<string, string>;
}

function recordingRunner(
  handler: (args: string[]) => LocalContainerCommandResult = () => ({ code: 0, stdout: "", stderr: "" }),
): { runner: LocalContainerCommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: LocalContainerCommandRunner = async (command, args, options) => {
    calls.push({ command, args: [...args], env: { ...options.env } });
    return handler(args);
  };
  return { runner, calls };
}

function scope(repetition = 1, arm: "baseline" | "candidate" = "baseline") {
  return deriveEnvironmentScope({
    workspaceId: "ws-test",
    environmentId: "env-ephemeral",
    environmentRevision: 1,
    executionId: "exec-1",
    arm,
    profileId: "profile-1",
    suiteId: "suite-1",
    caseId: "case-1",
    repetition,
  });
}

function request(overrides: Partial<EnvironmentPreparationRequest> = {}): EnvironmentPreparationRequest {
  const derived = overrides.scope ?? scope();
  const lease: EnvironmentLeaseRecord = {
    schemaVersion: "1.0",
    id: "lease-1",
    workspaceId: "ws-test",
    environmentId: "env-ephemeral",
    environmentRevision: 1,
    lifecycle: "ephemeral",
    executionId: "exec-1",
    jobId: "job-1",
    arm: derived.arm,
    attempt: 1,
    leaseEpoch: 1,
    owner: "runner-1",
    scopeId: derived.scopeId,
    provider: "local-container",
    phase: "preparing",
    acquiredAt: "2026-01-01T00:00:00.000Z",
    heartbeatAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:01:00.000Z",
    resources: [],
    cleanupStatus: "pending",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    lease,
    environmentId: "env-ephemeral",
    environmentRevision: 1,
    lifecycle: "ephemeral",
    adapterId: "nexus-agent-server",
    runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
    runtimeDigest: RUNTIME_DIGEST,
    resetMode: "fresh",
    resourceLimits: { cpu: 2, memoryMb: 768, diskMb: 2048, pids: 192, timeoutSeconds: 120, maxCostUsd: 2 },
    scope: derived,
    ...overrides,
  };
}

function adapterWith(options: {
  handler?: (args: string[]) => LocalContainerCommandResult;
  allowedHostEnvKeys?: string[];
  allocatePort?: () => Promise<number>;
  fetchImpl?: typeof fetch;
  postgresImage?: string;
  postgresImageDigest?: string;
  localSourceBuild?: { contextDir: string; dockerfile?: string; imageTag: string };
  allowUnapprovedLocalBuild?: boolean;
  imageDigestForInspect?: string;
  runtimeEnv?: Record<string, string>;
} = {}) {
  let lastRuntimeDigest: string | undefined;
  let lastRuntimeRef: string | undefined;
  const innerHandler = options.handler ?? (() => ({ code: 0, stdout: "", stderr: "" }));
  const { runner: rawRunner, calls } = recordingRunner((args) => {
    const result = innerHandler(args);
    if (args[0] === "run") {
      const ref = args.at(-1) ?? "";
      if (args.some((arg) => arg.startsWith("evals-api-"))) {
        lastRuntimeRef = ref;
        lastRuntimeDigest = ref.includes("@") ? ref.split("@").at(-1) : options.imageDigestForInspect ?? RUNTIME_DIGEST;
      }
    }
    if (args[0] === "image" && args[1] === "inspect") {
      const existing = result.code === 0 ? result.stdout.match(/sha256:[a-f0-9]{64}/i)?.[0] : undefined;
      if (existing) return result;
      if (result.code !== 0) return result;
      const ref = args.at(-1) ?? "";
      const digest = args.includes("{{.Digest}}")
        ? (ref.includes("@") ? ref.split("@").at(-1) : (lastRuntimeDigest ?? options.imageDigestForInspect ?? RUNTIME_DIGEST))
        : JSON.stringify([`${ref.split("@")[0]}@${ref.includes("@") ? ref.split("@").at(-1) : (lastRuntimeDigest ?? options.imageDigestForInspect ?? RUNTIME_DIGEST)}`]);
      return { code: 0, stdout: digest ?? "", stderr: "" };
    }
    if (args[0] === "inspect" && args[1] === "--type" && args[2] === "container") {
      if (result.code === 0 && result.stdout.trim()) return result;
      if (result.code !== 0) return result;
      const digest = lastRuntimeDigest ?? options.imageDigestForInspect ?? RUNTIME_DIGEST;
      return { code: 0, stdout: args.includes("{{.ImageDigest}}") ? digest : `id-${digest.slice(-12)}`, stderr: "" };
    }
    return result;
  });
  const runner: LocalContainerCommandRunner = async (command, args, opts) => rawRunner(command, args, opts);
  let port = 55000;
  const adapter = new LocalContainerHostAdapter({
    command: "docker",
    runner,
    approvedImages: [RUNTIME_DIGEST],
    approvedRuntimeRefs: ["ghcr.io/kasitek/evals-runtime:agent"],
    postgresImage: options.postgresImage ?? "postgres:16-alpine",
    postgresImageDigest: options.postgresImageDigest ?? POSTGRES_DIGEST,
    allocatePort: options.allocatePort ?? (async () => port++),
    pollIntervalMs: 2,
    timeoutMs: 200,
    ...(options.allowedHostEnvKeys ? { allowedHostEnvKeys: options.allowedHostEnvKeys } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.localSourceBuild ? { localSourceBuild: options.localSourceBuild } : {}),
    ...(options.allowUnapprovedLocalBuild ? { allowUnapprovedLocalBuild: true } : {}),
    ...(options.runtimeEnv ? { runtimeEnv: options.runtimeEnv } : {}),
  });
  return { adapter, calls };
}

describe("local container host adapter", () => {
  it("discovers runtime availability via the container CLI", async () => {
    const available = adapterWith();
    const report = await available.adapter.discover();
    expect(report.available).toBe(true);
    expect(report.placement).toBe("local");
    expect(report.lifecycles).toEqual(["ephemeral"]);
    expect(report.approvedImages).toEqual([RUNTIME_DIGEST]);
    expect(available.calls[0]?.args).toEqual(["info"]);

    const unavailable = adapterWith({ handler: () => ({ code: 1, stdout: "", stderr: "Cannot connect to Docker daemon" }) });
    const report2 = await unavailable.adapter.discover();
    expect(report2.available).toBe(false);
    expect(report2.reason).toContain("Cannot connect to Docker daemon");
  });

  it("rejects missing, malformed, unapproved or mismatched runtime digests before provisioning", async () => {
    const { adapter, calls } = adapterWith();
    await expect(adapter.prepare(request({ runtimeDigest: undefined }))).rejects.toMatchObject({ code: "ENV_HOST_DIGEST_REQUIRED" });
    await expect(adapter.prepare(request({ runtimeDigest: "latest" }))).rejects.toMatchObject({ code: "ENV_HOST_DIGEST_REQUIRED" });
    await expect(adapter.prepare(request({ runtimeDigest: "sha256:cccccccccccccccc" }))).rejects.toMatchObject({ code: "ENV_HOST_DIGEST_UNAPPROVED" });
    await expect(adapter.prepare(request({ runtimeRef: "ghcr.io/kasitek/evals-runtime:other" }))).rejects.toMatchObject({ code: "ENV_HOST_RUNTIME_REF_UNAPPROVED" });
    await expect(adapter.prepare(request({ runtimeRef: `ghcr.io/kasitek/evals-runtime:agent@sha256:dddddddddddddddd` }))).rejects.toMatchObject({ code: "ENV_HOST_DIGEST_MISMATCH" });
    await expect(adapter.prepare(request({ lifecycle: "connected" }))).rejects.toMatchObject({ code: "ENV_HOST_LIFECYCLE_UNSUPPORTED" });
    expect(calls).toHaveLength(0);
  });

  it("fails closed before provisioning when the engine image digest mismatches or is unverifiable", async () => {
    const mismatched = adapterWith({
      handler: (args) => {
        if (args[0] === "image" && args[1] === "inspect") {
          return { code: 0, stdout: `sha256:${"c".repeat(64)}`, stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(mismatched.adapter.prepare(request())).rejects.toMatchObject({ code: "ENV_HOST_BUILD_MISMATCH" });
    expect(mismatched.calls.some((call) => call.args[0] === "run")).toBe(false);

    const unverifiable = adapterWith({
      handler: (args) => {
        if ((args[0] === "image" && args[1] === "inspect") || args[0] === "inspect") {
          return { code: 1, stdout: "", stderr: "no digest" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(unverifiable.adapter.prepare(request())).rejects.toMatchObject({ code: "ENV_HOST_BUILD_UNVERIFIED" });
    expect(unverifiable.calls.some((call) => call.args[0] === "run")).toBe(false);
  });

  it("fails closed when the Postgres image digest is missing or mismatched", async () => {
    const missing = adapterWith({ postgresImageDigest: "" });
    await expect(missing.adapter.prepare(request())).rejects.toMatchObject({ code: "ENV_HOST_POSTGRES_DIGEST_REQUIRED" });
    expect(missing.calls).toHaveLength(0);
    const mismatched = adapterWith({ postgresImage: `postgres:16-alpine@${"e".repeat(64)}` });
    await expect(mismatched.adapter.prepare(request())).rejects.toMatchObject({ code: "ENV_HOST_POSTGRES_DIGEST_MISMATCH" });
  });

  it("provisions digest-pinned, per-scope isolated Postgres/volumes/network with loopback ports and minimal env", async () => {
    process.env.OPENAI_API_KEY = "sk-should-not-be-inherited";
    process.env.DOCKER_HOST = "unix:///run/user/1000/docker.sock";
    const { adapter, calls } = adapterWith();
    const first = await adapter.prepare(request({ scope: scope(1, "baseline") }));
    const second = await adapter.prepare(request({ scope: scope(1, "candidate"), lease: { ...request().lease, id: "lease-2" } }));

    expect(first.endpoint?.baseUrl).toBe("http://127.0.0.1:55000");
    expect(first.resources.map((resource) => resource.kind)).toEqual([
      "network", "volume", "volume", "volume", "container", "database", "container", "port",
    ]);
    expect(first.resources.every((resource) => resource.owned)).toBe(true);
    expect(first.resources.every((resource) => resource.scopeId === scope(1, "baseline").scopeId)).toBe(true);
    expect(first.identity?.buildDigest).toBe(RUNTIME_DIGEST);

    const runCalls = calls.filter((call) => call.args[0] === "run");
    expect(runCalls).toHaveLength(4);
    const postgresArgs = runCalls[0]!.args;
    const runtimeArgs = runCalls[1]!.args;
    expect(postgresArgs.at(-1)).toBe(`postgres:16-alpine@${POSTGRES_DIGEST}`);
    expect(runtimeArgs.at(-1)).toBe(`ghcr.io/kasitek/evals-runtime:agent@${RUNTIME_DIGEST}`);
    expect(runtimeArgs).toContain("--publish");
    expect(runtimeArgs[runtimeArgs.indexOf("--publish") + 1]).toBe("127.0.0.1:55000:3100");
    expect(runtimeArgs[runtimeArgs.indexOf("--network") + 1]).toMatch(/^evals-net-/);
    expect(runtimeArgs).toContain("--read-only");
    expect(runtimeArgs[runtimeArgs.indexOf("--memory") + 1]).toBe("768m");
    expect(runtimeArgs[runtimeArgs.indexOf("--cpus") + 1]).toBe("2");
    expect(runtimeArgs[runtimeArgs.indexOf("--pids-limit") + 1]).toBe("192");
    expect(runtimeArgs).toContain("--cap-drop");
    expect(runtimeArgs).toContain("no-new-privileges");
    expect(runtimeArgs).toContain("REGISTRATION_MODE=closed");
    expect(runtimeArgs).toContain(`EVALS_SCOPE_ID=${scope(1, "baseline").scopeId}`);
    expect(runtimeArgs.join(" ")).not.toContain("OPENAI_API_KEY");
    expect(runtimeArgs.join(" ")).not.toContain("sk-should-not-be-inherited");

    // Every CLI call only receives the explicit minimal env allowlist.
    for (const call of calls) {
      expect(call.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(call.env.DOCKER_HOST).toBe("unix:///run/user/1000/docker.sock");
      for (const key of Object.keys(call.env)) {
        expect(["DOCKER_HOST", "CONTAINER_HOST", "XDG_RUNTIME_DIR", "TMPDIR"]).toContain(key);
      }
    }
    expect(calls.find((call) => call.args[0] === "network" && call.args[1] === "create")?.args.at(-1))
      .not.toBe(calls.filter((call) => call.args[0] === "network" && call.args[1] === "create")[1]?.args.at(-1));
    expect(second.endpoint?.baseUrl).toBe("http://127.0.0.1:55002");
    expect(first.resources.find((resource) => resource.kind === "network")?.resourceId)
      .not.toBe(second.resources.find((resource) => resource.kind === "network")?.resourceId);
  });

  it("provisions an Agno runtime with loopback security key and per-trial OTLP/provider env", async () => {
    const { adapter, calls } = adapterWith({
      fetchImpl: (async (url: string | URL) => {
        const path = new URL(String(url)).pathname;
        if (path === "/health") {
          return new Response(JSON.stringify({ status: "ok", instantiated_at: "2026-01-01T00:00:00Z" }), { status: 200 });
        }
        return new Response(JSON.stringify({ detail: "not found" }), { status: 404 });
      }) as unknown as typeof fetch,
    });
    const requestWithEnv = request({
      adapterId: "agno",
      runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
      runtimeEnv: {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4180/api/otlp/v1/traces",
        OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer evals_otlp_v1.token.sig",
        AGNO_MODEL_ID: "openai/gpt-4o-mini",
        AGNO_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
        AGNO_MODEL_API_KEY: "sk-provider-secret-value",
      },
    });
    const prepared = await adapter.prepare(requestWithEnv);
    const runtimeArgs = calls.find((call) => call.args[0] === "run" && call.args.some((arg) => arg.startsWith("evals-api-")))?.args ?? [];
    expect(runtimeArgs.some((arg) => arg.startsWith("OS_SECURITY_KEY=sk_eval_"))).toBe(true);
    expect(runtimeArgs).toContain("PORT=3100");
    expect(runtimeArgs).toContain("AGNO_OS_PORT=3100");
    expect(runtimeArgs).toContain("OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4180/api/otlp/v1/traces");
    expect(runtimeArgs).toContain("OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer evals_otlp_v1.token.sig");
    expect(runtimeArgs).toContain("AGNO_MODEL_ID=openai/gpt-4o-mini");
    expect(runtimeArgs).toContain("AGNO_MODEL_API_KEY=sk-provider-secret-value");
    expect(runtimeArgs.some((arg) => arg.startsWith("SERVER_API_KEY="))).toBe(false);
    expect(runtimeArgs.some((arg) => arg.startsWith("NEXUS_BUILD_DIGEST="))).toBe(false);

    const lease: EnvironmentLeaseRecord = {
      ...request().lease,
      endpoint: prepared.endpoint,
      resources: prepared.resources,
      identity: prepared.identity,
    };
    const observed = await adapter.checkReadiness({ lease, expectedBuildDigest: RUNTIME_DIGEST });
    expect(observed.buildDigest).toBe(RUNTIME_DIGEST);
    const credentials = await adapter.resolveCredentials({ lease });
    expect(credentials.apiKey).toMatch(/^sk_eval_/);
    expect(runtimeArgs).toContain(`OS_SECURITY_KEY=${credentials.apiKey}`);

    await expect(adapter.prepare(request({ adapterId: "agno", runtimeEnv: { ARBITRARY_ENV: "x" } }))).rejects.toMatchObject({
      code: "ENV_HOST_RUNTIME_ENV_INVALID",
    });
  });

  it("passes only allowlisted non-secret runtime config and rejects unsafe runtime env overrides", async () => {
    expect(() => normalizeRuntimeEnv({ MODEL_MODE: "deterministic" })).not.toThrow();
    expect(() => normalizeRuntimeEnv({ OPENAI_API_KEY: "sk-test" })).toThrow(/not allowlisted/);
    expect(() => normalizeRuntimeEnv({ MODEL_MODE: "provider\nDATABASE_URL=postgres://" })).toThrow(/single-line/);
    expect(() => normalizeRuntimeEnv({ MODEL_MODE: "sk-secret_123456" })).toThrow(/raw secret/);
    const { adapter, calls } = adapterWith({ runtimeEnv: { MODEL_MODE: "deterministic", KNOWLEDGE_EMBEDDING_PROVIDER: "deterministic" } });
    await adapter.prepare(request());
    const runtimeArgs = calls.find((call) => call.args[0] === "run" && call.args.some((arg) => arg.startsWith("evals-api-")))?.args ?? [];
    expect(runtimeArgs).toContain("MODEL_MODE=deterministic");
    expect(runtimeArgs).toContain("KNOWLEDGE_EMBEDDING_PROVIDER=deterministic");
  });

  it("exposes partial resources on startup failure so the host can clean or quarantine them", async () => {
    const { adapter, calls } = adapterWith({
      handler: (args) => {
        if (args[0] === "volume" && args[1] === "create" && args.at(-1)?.includes("evals-files")) {
          return { code: 1, stdout: "", stderr: "disk quota exceeded" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const error = await adapter.prepare(request()).catch((err) => err as Error & { resources?: unknown[] });
    expect(error.message).toContain("disk quota exceeded");
    expect(error.resources).toHaveLength(3);
    expect((error.resources as Array<{ kind: string; cleanupStatus: string }>).map((resource) => resource.kind)).toEqual(["network", "volume", "volume"]);
    expect((error.resources as Array<{ cleanupStatus: string }>).every((resource) => resource.cleanupStatus === "pending")).toBe(true);
    expect(calls.some((call) => call.args[0] === "run")).toBe(false);
  });

  it("checks readiness only on loopback endpoints and verifies observed build digest", async () => {
    const { adapter } = adapterWith();
    const prepared = await adapter.prepare(request());
    const lease: EnvironmentLeaseRecord = {
      ...request().lease,
      endpoint: prepared.endpoint,
      resources: prepared.resources,
    };
    const fetchImpl = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === "/health") return new Response(JSON.stringify({ ok: true, serverVersion: "2.0.0" }), { status: 200 });
      if (path === "/ready") return new Response(JSON.stringify({ ready: true, buildDigest: RUNTIME_DIGEST, buildId: "b-1" }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const { adapter: probeAdapter } = adapterWith({ fetchImpl });
    const observed = await probeAdapter.checkReadiness({ lease, expectedBuildDigest: RUNTIME_DIGEST });
    expect(observed).toMatchObject({ buildDigest: RUNTIME_DIGEST, buildId: "b-1", serverVersion: "2.0.0" });

    const externalLease = { ...lease, endpoint: { baseUrl: "http://10.0.0.5:3100" } };
    await expect(adapter.checkReadiness({ lease: externalLease })).rejects.toThrow("loopback");

    const missingDigest = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === "/health") return new Response("{}", { status: 200 });
      if (path === "/ready") return new Response(JSON.stringify({ ready: true }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    // Even if readiness omits the digest, the adapter observes the running image digest.
    const { adapter: missingAdapter } = adapterWith({ fetchImpl: missingDigest });
    const observedFromRuntime = await missingAdapter.checkReadiness({ lease });
    expect(observedFromRuntime.buildDigest).toBe(RUNTIME_DIGEST);
    expect(observedFromRuntime.unverified).toBeUndefined();

    // Missing runtime identity is never replaced by the requested pin.
    const noIdentity = (args: string[]) => {
      if (args[0] === "inspect" || (args[0] === "image" && args[1] === "inspect")) {
        return { code: 1, stdout: "", stderr: "inspect unsupported" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const { adapter: unidentifiableAdapter } = adapterWith({ fetchImpl: missingDigest, handler: noIdentity });
    const unverified = await unidentifiableAdapter.checkReadiness({ lease });
    expect(unverified.buildDigest).toBeUndefined();
    expect(unverified.unverified?.length).toBeGreaterThan(0);

    // A readiness digest that disagrees with the running image fails closed.
    const wrongReadyDigest = (async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === "/health") return new Response("{}", { status: 200 });
      if (path === "/ready") return new Response(JSON.stringify({ ready: true, buildDigest: `sha256:${"f".repeat(64)}` }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const { adapter: lyingAdapter } = adapterWith({ fetchImpl: wrongReadyDigest });
    await expect(lyingAdapter.checkReadiness({ lease })).rejects.toMatchObject({ code: "ENV_HOST_BUILD_MISMATCH" });

    const neverReady = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    const { adapter: timeoutAdapter } = adapterWith({ fetchImpl: neverReady });
    await expect(timeoutAdapter.checkReadiness({ lease })).rejects.toThrow("did not become ready");
  });

  it("cleans up only owned resources, detects leaked containers, and tolerates already-removed resources", async () => {
    let failRuntimeRemove = true;
    let leakedContainers = "";
    const { adapter, calls } = adapterWith({
      handler: (args) => {
        if (args[0] === "ps") return { code: 0, stdout: leakedContainers, stderr: "" };
        if (args[0] === "rm" && args[1] === "-f") {
          if (failRuntimeRemove) return { code: 1, stdout: "", stderr: "device busy" };
          return { code: 0, stdout: "removed", stderr: "" };
        }
        if (args[0] === "network" && args[1] === "rm") return { code: 1, stdout: "", stderr: "no such network" };
        if (args[0] === "volume" && args[1] === "rm") return { code: 1, stdout: "", stderr: "no such volume" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const prepared = await adapter.prepare(request());
    const lease: EnvironmentLeaseRecord = { ...request().lease, resources: prepared.resources };
    const withUnowned = [
      ...prepared.resources,
      {
        id: "unowned-1",
        kind: "namespace" as const,
        provider: "local-container",
        resourceId: "pre-existing-namespace",
        scopeId: lease.scopeId,
        owned: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        cleanupStatus: "not_owned" as const,
      },
    ];
    leakedContainers = "abcdef123456\n";
    const failed = await adapter.cleanup({ lease, resources: withUnowned });
    expect(failed.cleanupStatus).toBe("failed");
    expect(failed.failures.some((entry) => entry.includes("device busy"))).toBe(true);
    expect(failed.failures.some((entry) => entry.includes("owned containers still present"))).toBe(true);
    expect(failed.resources.find((resource) => resource.resourceId === "pre-existing-namespace")?.cleanupStatus).toBe("not_owned");
    expect(calls.some((call) => call.args.includes("pre-existing-namespace"))).toBe(false);

    failRuntimeRemove = false;
    leakedContainers = "";
    const cleaned = await adapter.cleanup({ lease, resources: failed.resources });
    expect(cleaned.cleanupStatus).toBe("cleaned");
    expect(cleaned.failures).toEqual([]);
    expect(cleaned.resources.filter((resource) => resource.owned).every((resource) => resource.cleanupStatus === "cleaned")).toBe(true);
    // ps verification is scoped to this lease and owned labels only.
    const psCall = calls.filter((call) => call.args[0] === "ps").at(-1)!;
    expect(psCall.args).toContain(`label=evals.lease=${lease.id}`);
    expect(psCall.args).toContain("label=evals.owned=true");
  });

  it("fails cleanup closed when verification cannot run or finds leaked networks or volumes", async () => {
    let verificationFails = true;
    let leakedNetwork = "";
    let leakedVolume = "";
    const { adapter } = adapterWith({
      handler: (args) => {
        if (args[0] === "ps") {
          if (verificationFails) return { code: 1, stdout: "", stderr: "daemon unreachable" };
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "network" && args[1] === "ls") {
          return { code: 0, stdout: leakedNetwork, stderr: "" };
        }
        if (args[0] === "volume" && args[1] === "ls") {
          return { code: 0, stdout: leakedVolume, stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const prepared = await adapter.prepare(request());
    const lease: EnvironmentLeaseRecord = { ...request().lease, resources: prepared.resources };
    const failedVerification = await adapter.cleanup({ lease, resources: prepared.resources });
    expect(failedVerification.cleanupStatus).toBe("failed");
    expect(failedVerification.failures.some((entry) => entry.includes("cleanup verification failed"))).toBe(true);
    // Credentials are retained until cleanup verification succeeds.
    await expect(adapter.resolveCredentials({ lease })).resolves.toBeTruthy();

    verificationFails = false;
    const networkId = prepared.resources.find((resource) => resource.kind === "network")!.resourceId;
    const volumeId = prepared.resources.find((resource) => resource.kind === "volume")!.resourceId;
    leakedNetwork = `${networkId}\n`;
    leakedVolume = `${volumeId}\n`;
    const leaked = await adapter.cleanup({ lease, resources: failedVerification.resources });
    expect(leaked.cleanupStatus).toBe("failed");
    expect(leaked.failures.some((entry) => entry.includes("owned networks still present"))).toBe(true);
    expect(leaked.failures.some((entry) => entry.includes("owned volumes still present"))).toBe(true);
    expect(leaked.resources.find((resource) => resource.kind === "network")?.cleanupStatus).toBe("failed");
    expect(leaked.resources.find((resource) => resource.kind === "volume" && resource.resourceId === volumeId)?.cleanupStatus).toBe("failed");
  });

  it("records the actual digest for development source builds only when explicitly allowed", async () => {
    const builtDigest = "sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
    const { adapter, calls } = adapterWith({
      handler: (args) => {
        if (args[0] === "image" && args[1] === "inspect") {
          return { code: 0, stdout: `localhost/evals-local@${builtDigest}\n`, stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      localSourceBuild: { contextDir: "/tmp/evals-build-context", imageTag: "localhost/evals-local:dev" },
    });
    await expect(adapter.prepare(request())).rejects.toMatchObject({ code: "ENV_HOST_DIGEST_UNAPPROVED" });

    const { adapter: allowed, calls: allowedCalls } = adapterWith({
      handler: (args) => {
        if (args[0] === "image" && args[1] === "inspect") {
          return { code: 0, stdout: `localhost/evals-local@${builtDigest}\n`, stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      localSourceBuild: { contextDir: "/tmp/evals-build-context", imageTag: "localhost/evals-local:dev" },
      allowUnapprovedLocalBuild: true,
    });
    const prepared = await allowed.prepare(request());
    expect(prepared.identity?.buildDigest).toBe(builtDigest);
    const evidence = await allowed.collectEvidence({ lease: { ...request().lease, resources: prepared.resources, identity: prepared.identity } });
    expect(evidence.localBuiltDigest).toBe(builtDigest);
    expect(evidence.loopbackOnly).toBe(true);
    expect(evidence.networkPolicy).toBe("approved-only");
    expect(evidence.hostEnvironmentInherited).toBe(false);
    expect(allowedCalls.some((call) => call.args[0] === "build")).toBe(true);
    expect(calls.some((call) => call.args[0] === "build")).toBe(true);
    const runArgs = allowedCalls.find((call) => call.args[0] === "run" && call.args.some((arg) => arg.startsWith("evals-api-")))?.args ?? [];
    expect(runArgs.at(-1)).toBe(`localhost/evals-local@${builtDigest}`);
  });

  it("builds a minimal child-process env and never inherits developer secrets", () => {
    const env = minimalContainerProcessEnv(
      { DOCKER_HOST: "unix:///run/user/1000/docker.sock", PATH: "/override" },
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/dev",
        DOCKER_HOST: "unix:///run/user/1000/docker.sock",
        OPENAI_API_KEY: "sk-secret",
        AWS_SECRET_ACCESS_KEY: "secret",
        NEXUS_TOKEN: "token",
      },
    );
    expect(env).toEqual({
      PATH: "/override",
      HOME: "/home/dev",
      DOCKER_HOST: "unix:///run/user/1000/docker.sock",
    });
  });

  it("keeps generated lease credentials host-side, omits them from evidence and deletes them after verified cleanup", async () => {
    let failRemove = true;
    const { adapter } = adapterWith({
      handler: (args) => {
        if (args[0] === "rm" && failRemove) return { code: 1, stdout: "", stderr: "device busy" };
        if (args[0] === "ps") return { code: 0, stdout: "", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const prepared = await adapter.prepare(request());
    const lease: EnvironmentLeaseRecord = { ...request().lease, resources: prepared.resources };
    expect(JSON.stringify(prepared)).not.toMatch(/sk_eval_|databasePassword|databaseUrl/);
    const credentials = await adapter.resolveCredentials({ lease });
    expect(credentials.apiKey).toMatch(/^sk_eval_/);
    expect(credentials.tenantId).toMatch(/^eval-/);
    expect(credentials.databasePassword?.length).toBeGreaterThan(10);
    expect(credentials.databaseUrl).toContain("127.0.0.1");
    const evidence = await adapter.collectEvidence({ lease: { ...lease, identity: prepared.identity } });
    expect(JSON.stringify(evidence)).not.toContain(credentials.apiKey!);
    expect(JSON.stringify(evidence)).not.toContain(credentials.databasePassword!);
    // Unrelated leases cannot resolve these credentials.
    await expect(adapter.resolveCredentials({ lease: { ...lease, id: "other-lease" } }))
      .rejects.toMatchObject({ code: "ENV_HOST_CREDENTIALS_UNAVAILABLE" });

    // Failed cleanup keeps credentials for retry and blocks release.
    const failed = await adapter.cleanup({ lease, resources: prepared.resources });
    expect(failed.cleanupStatus).toBe("failed");
    expect((await adapter.resolveCredentials({ lease })).apiKey).toBe(credentials.apiKey);

    failRemove = false;
    const cleaned = await adapter.cleanup({ lease, resources: failed.resources });
    expect(cleaned.cleanupStatus).toBe("cleaned");
    await expect(adapter.resolveCredentials({ lease }))
      .rejects.toMatchObject({ code: "ENV_HOST_CREDENTIALS_UNAVAILABLE" });
  });
});

