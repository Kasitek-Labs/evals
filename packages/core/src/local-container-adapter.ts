import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import type {
  EnvironmentHostAdapter,
  EnvironmentHostCapabilityReport,
  EnvironmentLeaseRecord,
  EnvironmentObservedIdentity,
  EnvironmentPreparationRequest,
  EnvironmentResourceRecord,
  JsonObject,
} from "@kasitek/evals-contracts";

export interface LocalContainerCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type LocalContainerCommandRunner = (
  command: string,
  args: string[],
  options: { env: Record<string, string>; cwd?: string; signal?: AbortSignal },
) => Promise<LocalContainerCommandResult>;

export interface LocalContainerHostAdapterOptions {
  /** Container command, for example "podman" or "docker". Defaults to discovery of both. */
  command?: string;
  runner?: LocalContainerCommandRunner;
  runnerId?: string;
  /** Approved immutable runtime digests. Empty means nothing is approved (fail closed). */
  approvedImages: string[];
  approvedRuntimeRefs?: string[];
  /** Optional allowlist of host environment keys passed to container CLI (never the full env). */
  allowedHostEnvKeys?: string[];
  postgresImage?: string;
  postgresImageDigest?: string;
  adapters?: string[];
  capabilities?: string[];
  resetModes?: EnvironmentHostCapabilityReport["resetModes"];
  maxConcurrency?: number;
  timeoutMs?: number;
  /** Maximum time to wait for the per-lease Postgres container to accept connections. */
  postgresTimeoutMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  allocatePort?: () => Promise<number>;
  /** Local source build support for development only; records the actual built image digest. */
  localSourceBuild?: { contextDir: string; dockerfile?: string; imageTag: string };
  /** Development-only: permit a locally built image whose recorded digest is not in approvedImages. */
  allowUnapprovedLocalBuild?: boolean;
  /**
   * Non-secret runtime configuration passed to the provisioned runtime
   * container (for example deterministic model mode during infrastructure
   * rehearsal). Only explicit non-secret keys are accepted.
   */
  runtimeEnv?: Record<string, string>;
  signal?: AbortSignal;
}

const RUNTIME_ENV_ALLOWLIST = new Set([
  "MODEL_MODE",
  "KNOWLEDGE_EMBEDDING_PROVIDER",
  "KNOWLEDGE_EMBEDDING_MODEL",
  "PROVIDER_ALLOW_LOCAL_ENDPOINTS",
  "NEXUS_EVALUATION_TEST_CAPABILITIES",
  "NEXUS_BUILD_ID",
  "NEXUS_SERVER_VERSION",
]);

/**
 * Validate host-local non-secret runtime env overrides. Unknown keys, inline
 * secrets, newlines and oversized values fail closed.
 */
export function normalizeRuntimeEnv(input: Record<string, string> | undefined): Array<[string, string]> {
  if (!input) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(input)) {
    if (!RUNTIME_ENV_ALLOWLIST.has(key)) {
      throw identityError(`runtime env key ${key} is not allowlisted`, "ENV_HOST_RUNTIME_ENV_INVALID");
    }
    if (typeof value !== "string" || !value.trim() || value.length > 512 || /[\r\n]/.test(value)) {
      throw identityError(`runtime env ${key} must be a bounded non-empty single-line string`, "ENV_HOST_RUNTIME_ENV_INVALID");
    }
    if (/^(sk|pk|ghp|gho|xox[baprs])[-_]/i.test(value) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) {
      throw identityError(`runtime env ${key} looks like a raw secret; secrets must stay in the workspace vault`, "ENV_HOST_RUNTIME_ENV_INVALID");
    }
    entries.push([key, value]);
  }
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Non-portable runtime env supplied by the host for one trial lease (for
 * example a per-trial OTLP correlation token or workspace-resolved provider
 * credential). Values stay in process memory and are never persisted; only
 * explicitly supported runtime keys are allowed.
 */
export const TRIAL_RUNTIME_ENV_ALLOWLIST = new Set([
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_TIMEOUT",
  "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT",
  "OTEL_SERVICE_NAME",
  "OTEL_RESOURCE_ATTRIBUTES",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GROQ_API_KEY",
  "AGNO_MODEL_ID",
  "AGNO_MODEL_PROVIDER",
  "AGNO_MODEL_BASE_URL",
  "AGNO_MODEL_API_KEY",
]);

export function normalizeTrialRuntimeEnv(input: Record<string, string> | undefined): Array<[string, string]> {
  if (!input) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(input)) {
    if (!TRIAL_RUNTIME_ENV_ALLOWLIST.has(key)) {
      throw identityError(`trial runtime env key ${key} is not allowlisted`, "ENV_HOST_RUNTIME_ENV_INVALID");
    }
    if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\r\n\0]/.test(value)) {
      throw identityError(`trial runtime env ${key} must be a bounded non-empty single-line string`, "ENV_HOST_RUNTIME_ENV_INVALID");
    }
    entries.push([key, value]);
  }
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Parse and validate `EVALS_CONTAINER_RUNTIME_ENV` JSON from the host
 * environment. Malformed JSON, non-objects and unknown/secret values fail
 * closed before any container is provisioned.
 */
export function containerRuntimeEnvFromProcess(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const raw = source.EVALS_CONTAINER_RUNTIME_ENV?.trim();
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw identityError("EVALS_CONTAINER_RUNTIME_ENV must be valid JSON", "ENV_HOST_RUNTIME_ENV_INVALID");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw identityError("EVALS_CONTAINER_RUNTIME_ENV must be a JSON object of non-secret runtime settings", "ENV_HOST_RUNTIME_ENV_INVALID");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.some(([, value]) => typeof value !== "string")) {
    throw identityError("EVALS_CONTAINER_RUNTIME_ENV values must be strings", "ENV_HOST_RUNTIME_ENV_INVALID");
  }
  const normalized = Object.fromEntries(entries) as Record<string, string>;
  normalizeRuntimeEnv(normalized);
  return normalized;
}

const CONTAINER_ENV_ALLOWLIST = ["DOCKER_HOST", "CONTAINER_HOST", "XDG_RUNTIME_DIR", "TMPDIR"];

/**
 * Build the child-process environment for the container CLI from an explicit
 * minimal base (PATH/HOME only) plus the adapter's allowlisted keys. Never
 * inherits the developer's full process environment.
 */
export function minimalContainerProcessEnv(
  allowed: Record<string, string>,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME"]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...allowed };
}

function defaultRunner(
  command: string,
  args: string[],
  options: { env: Record<string, string>; cwd?: string; signal?: AbortSignal },
): Promise<LocalContainerCommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: minimalContainerProcessEnv(options.env),
      signal: options.signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

async function freeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("could not allocate loopback port"));
        return;
      }
      const port = address.port;
      server.close(() => resolvePromise(port));
    });
  });
}

function isValidDigest(value: string | undefined): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{8,64}$/i.test(value);
}

function safeSlug(scopeId: string): string {
  return scopeId.replace(/[^a-f0-9]/gi, "").slice(0, 12).toLowerCase() || "scope";
}

function extractImageDigests(stdout: string): string[] {
  const matches = stdout.match(/sha256:[a-f0-9]{64}/gi) ?? [];
  return [...new Set(matches.map((value) => value.toLowerCase()))];
}

function identityError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

interface PreparedContainerPlan {
  project: string;
  slug: string;
  network: string;
  postgresVolume: string;
  filesVolume: string;
  knowledgeVolume: string;
  postgresContainer: string;
  runtimeContainer: string;
  runtimePort: number;
  postgresPort: number;
  runtimeImageRef: string;
  postgresImageRef: string;
  databaseName: string;
  databaseUser: string;
  databasePassword: string;
  apiKey: string;
  uiSessionSecret: string;
  tenantId: string;
}

function labelsArgs(labels: Record<string, string>): string[] {
  return Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
}

/**
 * Local Docker/Podman adapter around the container CLI. Supports approved,
 * digest-pinned Nexus artifacts without a sibling source checkout, isolated
 * per-arm Postgres/volumes/networks, loopback-only port publication, scoped
 * credentials and an explicit minimal environment (never the developer env).
 */
export class LocalContainerHostAdapter implements EnvironmentHostAdapter {
  readonly id: string;
  readonly provider: string;
  private readonly command: string;
  private readonly runner: LocalContainerCommandRunner;
  private readonly runnerId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => string;
  private readonly runtimeEnv: Array<[string, string]>;
  private builtDigest?: string;
  /**
   * Host-side only lease credentials. Never persisted on the lease record,
   * preview, evidence or portable definitions.
   */
  private readonly leaseCredentials = new Map<string, Record<string, string>>();

  constructor(private readonly options: LocalContainerHostAdapterOptions) {
    this.command = options.command ?? "podman";
    this.runner = options.runner ?? defaultRunner;
    this.id = "local-container";
    this.provider = "local-container";
    this.runnerId = options.runnerId ?? "local-container-runner";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.clock = () => new Date().toISOString();
    this.runtimeEnv = normalizeRuntimeEnv(options.runtimeEnv);
  }

  private containerEnv(): Record<string, string> {
    const keys = this.options.allowedHostEnvKeys ?? CONTAINER_ENV_ALLOWLIST;
    const env: Record<string, string> = {};
    for (const key of keys) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return env;
  }

  private run(args: string[], signal?: AbortSignal): Promise<LocalContainerCommandResult> {
    return this.runner(this.command, args, { env: this.containerEnv(), ...(signal ? { signal } : {}) });
  }

  async discover(): Promise<EnvironmentHostCapabilityReport> {
    try {
      const info = await this.run(["info"]);
      if (info.code !== 0) {
        return {
          runnerId: this.runnerId,
          placement: "local",
          adapters: this.options.adapters ?? ["nexus-agent-server"],
          lifecycles: [],
          capabilities: [],
          available: false,
          resetModes: this.options.resetModes ?? ["fresh"],
          approvedImages: [...this.options.approvedImages],
          approvedRuntimeRefs: [...(this.options.approvedRuntimeRefs ?? [])],
          reason: info.stderr || info.stdout || `${this.command} info failed`,
        };
      }
      return {
        runnerId: this.runnerId,
        placement: "local",
        adapters: this.options.adapters ?? ["nexus-agent-server"],
        lifecycles: ["ephemeral"],
        capabilities: this.options.capabilities ?? [
          "container",
          "loopback-ports",
          "network-isolation",
          "per-arm-postgres",
          ...(this.options.localSourceBuild ? ["local-source-build"] : []),
        ],
        available: true,
        resetModes: this.options.resetModes ?? ["fresh"],
        approvedImages: [...this.options.approvedImages],
        approvedRuntimeRefs: [...(this.options.approvedRuntimeRefs ?? [])],
        maxConcurrency: this.options.maxConcurrency ?? 2,
      };
    } catch (error) {
      return {
        runnerId: this.runnerId,
        placement: "local",
        adapters: this.options.adapters ?? ["nexus-agent-server"],
        lifecycles: [],
        capabilities: [],
        available: false,
        resetModes: this.options.resetModes ?? ["fresh"],
        approvedImages: [...this.options.approvedImages],
        approvedRuntimeRefs: [...(this.options.approvedRuntimeRefs ?? [])],
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Read the digest the container engine actually has for an image reference.
   * Never returns the requested pin unless the engine reported that same digest.
   */
  private async inspectImageDigest(
    ref: string,
    signal?: AbortSignal,
    preferred?: string,
  ): Promise<string | undefined> {
    const direct = await this.run(["image", "inspect", "--format", "{{.Digest}}", ref], signal);
    const directDigest = direct.stdout.trim().toLowerCase();
    if (direct.code === 0 && isValidDigest(directDigest)) return directDigest;
    const repoDigests = await this.run(["image", "inspect", "--format", "{{json .RepoDigests}}", ref], signal);
    if (repoDigests.code === 0) {
      const digests = extractImageDigests(repoDigests.stdout);
      if (digests.length > 0) {
        const preferredDigest = preferred?.toLowerCase();
        if (preferredDigest && digests.includes(preferredDigest)) return preferredDigest;
        return digests[0];
      }
    }
    const raw = await this.run(["image", "inspect", ref], signal);
    if (raw.code === 0) {
      const digests = extractImageDigests(raw.stdout);
      if (digests.length > 0) {
        const preferredDigest = preferred?.toLowerCase();
        if (preferredDigest && digests.includes(preferredDigest)) return preferredDigest;
        return digests[0];
      }
    }
    return undefined;
  }

  private async verifyImageDigest(ref: string, expected: string, signal?: AbortSignal): Promise<string> {
    const observed = await this.inspectImageDigest(ref, signal, expected);
    if (!observed) {
      throw identityError("container engine could not verify the local image digest for the runtime reference", "ENV_HOST_BUILD_UNVERIFIED");
    }
    if (observed !== expected.toLowerCase()) {
      throw identityError(`local image digest ${observed} does not match requested pin ${expected}`, "ENV_HOST_BUILD_MISMATCH");
    }
    return observed;
  }

  private async waitForPostgres(
    containerName: string,
    databaseUser: string,
    databaseName: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const timeoutMs = this.options.postgresTimeoutMs ?? Math.max(this.options.timeoutMs ?? 0, 30_000);
    const started = Date.now();
    let lastError = "pg_isready did not report accepting connections";
    while (Date.now() - started < timeoutMs) {
      if (signal?.aborted) throw identityError("postgres readiness wait cancelled", "ENV_HOST_POSTGRES_NOT_READY");
      const result = await this.run([
        "exec", containerName, "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", databaseUser, "-d", databaseName,
      ], signal);
      if (result.code === 0) return;
      lastError = result.stderr || result.stdout || `pg_isready exited with code ${result.code}`;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, this.options.pollIntervalMs ?? 250));
    }
    throw identityError(`postgres runtime did not become ready: ${lastError}`, "ENV_HOST_POSTGRES_NOT_READY");
  }

  private async inspectRunningImageDigest(
    containerName: string,
    fallbackRef?: string,
    signal?: AbortSignal,
    preferred?: string,
  ): Promise<string | undefined> {
    const container = await this.run(["inspect", "--type", "container", "--format", "{{.ImageDigest}}", containerName], signal);
    const direct = container.stdout.trim().toLowerCase();
    if (container.code === 0 && isValidDigest(direct)) return direct;
    const imageId = await this.run(["inspect", "--type", "container", "--format", "{{.Image}}", containerName], signal);
    if (imageId.code === 0 && imageId.stdout.trim()) {
      const byId = await this.inspectImageDigest(imageId.stdout.trim(), signal, preferred);
      if (byId) return byId;
    }
    if (fallbackRef) return await this.inspectImageDigest(fallbackRef, signal, preferred);
    return undefined;
  }

  private resolveRuntimeImage(request: EnvironmentPreparationRequest): string {
    if (request.lifecycle !== "ephemeral") {
      throw Object.assign(new Error(`local container adapter only provisions ephemeral runtimes, got ${request.lifecycle}`), { code: "ENV_HOST_LIFECYCLE_UNSUPPORTED" });
    }
    const digest = request.runtimeDigest;
    const runtimeRef = request.runtimeRef;
    if (!runtimeRef) {
      throw Object.assign(new Error("local container runtime requires a runtimeRef"), { code: "ENV_HOST_RUNTIME_REF_REQUIRED" });
    }
    if (!isValidDigest(digest)) {
      throw Object.assign(new Error("local container runtime requires an immutable sha256 runtimeDigest"), { code: "ENV_HOST_DIGEST_REQUIRED" });
    }
    if (this.options.approvedImages.length === 0 || !this.options.approvedImages.includes(digest)) {
      throw Object.assign(new Error(`runtime digest ${digest} is not approved`), { code: "ENV_HOST_DIGEST_UNAPPROVED" });
    }
    const [refBase, refDigest] = runtimeRef.split("@");
    if (refDigest !== undefined && refDigest !== digest) {
      throw Object.assign(new Error(`runtimeRef digest ${refDigest} does not match requested digest ${digest}`), { code: "ENV_HOST_DIGEST_MISMATCH" });
    }
    if (this.options.approvedRuntimeRefs?.length && !this.options.approvedRuntimeRefs.includes(refBase!)) {
      throw Object.assign(new Error(`runtime reference ${runtimeRef} is not approved`), { code: "ENV_HOST_RUNTIME_REF_UNAPPROVED" });
    }
    if (refDigest !== undefined) return runtimeRef;
    return `${runtimeRef}@${digest}`;
  }

  private async resolveLocalBuild(request: EnvironmentPreparationRequest, signal?: AbortSignal): Promise<string> {
    if (!this.options.localSourceBuild) return this.resolveRuntimeImage(request);
    const build = this.options.localSourceBuild;
    const built = await this.run([
      "build",
      ...(build.dockerfile ? ["-f", build.dockerfile] : []),
      "-t", build.imageTag,
      build.contextDir,
    ], signal);
    if (built.code !== 0) throw new Error(built.stderr || built.stdout || "local source build failed");
    const inspect = await this.run(["image", "inspect", "--format", "{{index .RepoDigests 0}}", build.imageTag], signal);
    const ref = inspect.stdout.trim().split(/\s+/)[0] ?? "";
    const digest = ref.includes("@") ? ref.split("@")[1] : undefined;
    if (!isValidDigest(digest)) {
      throw Object.assign(new Error("local build did not produce a verifiable image digest"), { code: "ENV_HOST_BUILD_UNVERIFIED" });
    }
    this.builtDigest = digest;
    // Development source builds record the actual digest; they are only usable
    // when explicitly approved or explicitly allowed by localSourceBuild.
    if (!this.options.approvedImages.includes(digest) && this.options.allowUnapprovedLocalBuild !== true) {
      throw Object.assign(new Error(`local built digest ${digest} was not recorded as approved`), { code: "ENV_HOST_DIGEST_UNAPPROVED" });
    }
    return ref;
  }

  private plan(request: EnvironmentPreparationRequest, runtimePort: number, postgresPort: number, runtimeImageRef: string, postgresImageRef: string): PreparedContainerPlan {
    const slug = safeSlug(request.scope.scopeId);
    const scopeLabels = {
      ...request.scope.labels,
      "evals.provider": this.provider,
      "evals.project": `evals-${slug}`,
      "evals.lease": request.lease.id,
    };
    void scopeLabels;
    return {
      project: `evals-${slug}`,
      slug,
      network: `evals-net-${slug}`,
      postgresVolume: `evals-pg-${slug}`,
      filesVolume: `evals-files-${slug}`,
      knowledgeVolume: `evals-knowledge-${slug}`,
      postgresContainer: `evals-pg-${slug}`,
      runtimeContainer: `evals-api-${slug}`,
      runtimePort,
      postgresPort,
      runtimeImageRef,
      postgresImageRef,
      databaseName: `evals_${slug}`,
      databaseUser: `evals_${slug}`,
      databasePassword: randomUUID().replace(/-/g, ""),
      apiKey: `sk_eval_${randomUUID().replace(/-/g, "")}`,
      uiSessionSecret: `${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`,
      tenantId: `eval-${slug}`,
    };
  }

  async prepare(request: EnvironmentPreparationRequest): Promise<{
    endpoint?: { baseUrl: string; hostPort: number };
    resources: EnvironmentResourceRecord[];
    identity?: EnvironmentObservedIdentity;
  }> {
    const resources: EnvironmentResourceRecord[] = [];
    const now = this.clock();
    const add = (resource: Omit<EnvironmentResourceRecord, "id" | "scopeId" | "provider" | "owned" | "createdAt" | "cleanupStatus">) => {
      const created: EnvironmentResourceRecord = {
        ...resource,
        id: randomUUID(),
        provider: this.provider,
        scopeId: request.scope.scopeId,
        owned: true,
        createdAt: now,
        cleanupStatus: "pending",
      };
      resources.push(created);
      return created;
    };
    try {
      const postgresDigest = this.options.postgresImageDigest;
      if (!isValidDigest(postgresDigest)) {
        throw Object.assign(new Error("local container adapter requires a digest-pinned postgres image"), { code: "ENV_HOST_POSTGRES_DIGEST_REQUIRED" });
      }
      const agnoRuntime = request.adapterId === "agno";
      const trialRuntimeEnv = normalizeTrialRuntimeEnv(request.runtimeEnv);
      const postgresBase = this.options.postgresImage ?? "pgvector/pgvector:pg16";
      const pinnedPostgres = postgresBase.includes("@")
        ? (() => {
            const [base, digest] = postgresBase.split("@");
            if (digest !== postgresDigest) {
              throw Object.assign(new Error(`postgres image digest ${digest} does not match requested digest ${postgresDigest}`), { code: "ENV_HOST_POSTGRES_DIGEST_MISMATCH" });
            }
            return `${base}@${digest}`;
          })()
        : `${postgresBase}@${postgresDigest}`;
      const postgresImageRef = pinnedPostgres;
      const runtimeImageRef = this.options.localSourceBuild
        ? await this.resolveLocalBuild(request, request.signal)
        : this.resolveRuntimeImage(request);
      const expectedRuntimeDigest = this.options.localSourceBuild && this.builtDigest
        ? this.builtDigest
        : request.runtimeDigest!;
      // Verify what the engine actually has before any resources are created.
      const observedImageDigest = await this.verifyImageDigest(runtimeImageRef, expectedRuntimeDigest, request.signal);
      const allocatePort = this.options.allocatePort ?? freeLoopbackPort;
      const runtimePort = await allocatePort();
      const postgresPort = await allocatePort();
      const plan = this.plan(request, runtimePort, postgresPort, runtimeImageRef, postgresImageRef);
      const labels: Record<string, string> = {
        ...request.scope.labels,
        "evals.provider": this.provider,
        "evals.project": plan.project,
        "evals.lease": request.lease.id,
        "evals.owned": "true",
      };
      const signal = request.signal;

      add({ kind: "network", resourceId: plan.network, labels });
      let result = await this.run(["network", "create", ...labelsArgs(labels), plan.network], signal);
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || "network create failed");

      for (const volume of [plan.postgresVolume, plan.filesVolume, plan.knowledgeVolume]) {
        add({ kind: "volume", resourceId: volume, labels });
        result = await this.run(["volume", "create", ...labelsArgs(labels), volume], signal);
        if (result.code !== 0) throw new Error(result.stderr || result.stdout || `volume create failed: ${volume}`);
      }

      add({ kind: "container", resourceId: plan.postgresContainer, labels: { ...labels, "evals.role": "postgres" } });
      add({ kind: "database", resourceId: `${plan.postgresContainer}/${plan.databaseName}`, labels });
      result = await this.run([
        "run", "-d",
        "--name", plan.postgresContainer,
        ...labelsArgs({ ...labels, "evals.role": "postgres" }),
        "--network", plan.network,
        "--network-alias", "postgres",
        "--publish", `127.0.0.1:${plan.postgresPort}:5432`,
        "--env", `POSTGRES_USER=${plan.databaseUser}`,
        "--env", `POSTGRES_PASSWORD=${plan.databasePassword}`,
        "--env", `POSTGRES_DB=${plan.databaseName}`,
        "--volume", `${plan.postgresVolume}:/var/lib/postgresql/data`,
        "--memory", `${request.resourceLimits?.memoryMb ?? 512}m`,
        "--cpus", String(request.resourceLimits?.cpu ?? 1),
        "--pids-limit", String(request.resourceLimits?.pids ?? 128),
        "--cap-drop", "ALL",
        // The official Postgres entrypoint must chown its data directory and
        // drop from root to the postgres user before starting the server.
        "--cap-add", "CHOWN",
        "--cap-add", "DAC_OVERRIDE",
        "--cap-add", "FOWNER",
        "--cap-add", "SETGID",
        "--cap-add", "SETUID",
        "--security-opt", "no-new-privileges",
        postgresImageRef,
      ], signal);
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || "postgres container start failed");
      await this.waitForPostgres(plan.postgresContainer, plan.databaseUser, plan.databaseName, signal);

      add({ kind: "container", resourceId: plan.runtimeContainer, labels: { ...labels, "evals.role": "api", "evals.adapter": request.adapterId } });
      add({ kind: "port", resourceId: `127.0.0.1:${plan.runtimePort}`, labels });
      const runtimeSpecEnv = agnoRuntime
        ? [
            "--env", `OS_SECURITY_KEY=${plan.apiKey}`,
            "--env", "PORT=3100",
            "--env", "AGNO_OS_PORT=3100",
            "--env", `EVALS_SCOPE_ID=${request.scope.scopeId}`,
            "--env", `EVALS_ENVIRONMENT_ID=${request.environmentId}`,
            "--env", `EVALS_WORKSPACE_ID=${request.scope.workspaceId}`,
            "--env", `EVALS_LEASE_ID=${request.lease.id}`,
            "--env", "AGNO_DB_FILE=/workspace/agno_agentos.db",
            "--env", `DATABASE_URL=postgres://${plan.databaseUser}:${plan.databasePassword}@postgres:5432/${plan.databaseName}`,
          ]
        : [
            "--env", `SERVER_API_KEY=${plan.apiKey}`,
            "--env", `UI_SESSION_SECRET=${plan.uiSessionSecret}`,
            "--env", `SERVER_TENANT_ID=${plan.tenantId}`,
            "--env", "SERVER_TENANT_NAME=Evals ephemeral runtime",
            "--env", "SERVER_PRINCIPAL_ID=evals",
            "--env", "SERVER_PRINCIPAL_ROLE=admin",
            "--env", "REGISTRATION_MODE=closed",
            "--env", `DATABASE_URL=postgres://${plan.databaseUser}:${plan.databasePassword}@postgres:5432/${plan.databaseName}`,
            "--env", `EVALS_SCOPE_ID=${request.scope.scopeId}`,
            "--env", `NEXUS_BUILD_DIGEST=${observedImageDigest}`,
            "--env", "EVALS_NETWORK_POLICY=approved-only",
            "--env", `PUBLIC_BASE_URL=http://127.0.0.1:${plan.runtimePort}`,
          ];
      const envArgs = [...runtimeSpecEnv, ...[...this.runtimeEnv, ...trialRuntimeEnv].flatMap(([key, value]) => ["--env", `${key}=${value}`])];
      result = await this.run([
        "run", "-d",
        "--name", plan.runtimeContainer,
        ...labelsArgs({ ...labels, "evals.role": "api", "evals.adapter": request.adapterId }),
        "--network", plan.network,
        "--network-alias", "api",
        "--publish", `127.0.0.1:${plan.runtimePort}:3100`,
        ...(agnoRuntime ? ["--add-host", "host.containers.internal:host-gateway"] : []),
        ...envArgs,
        "--volume", `${plan.filesVolume}:/workspace`,
        "--volume", `${plan.knowledgeVolume}:/knowledge`,
        "--memory", `${request.resourceLimits?.memoryMb ?? 512}m`,
        "--cpus", String(request.resourceLimits?.cpu ?? 1),
        "--pids-limit", String(request.resourceLimits?.pids ?? 128),
        "--read-only",
        "--tmpfs", "/tmp:rw,size=64m",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        runtimeImageRef,
      ], signal);
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || "runtime container start failed");

      // Confirm the started container still resolves to the same image digest.
      const runningDigest = await this.inspectRunningImageDigest(
        plan.runtimeContainer,
        runtimeImageRef,
        signal,
        observedImageDigest,
      );
      if (!runningDigest) {
        throw identityError("could not verify the running container image digest", "ENV_HOST_BUILD_UNVERIFIED");
      }
      if (runningDigest !== observedImageDigest) {
        throw identityError(`running container digest ${runningDigest} does not match verified image digest ${observedImageDigest}`, "ENV_HOST_BUILD_MISMATCH");
      }

      this.leaseCredentials.set(request.lease.id, {
        apiKey: plan.apiKey,
        tenantId: plan.tenantId,
        databaseUrl: `postgres://${plan.databaseUser}:${plan.databasePassword}@127.0.0.1:${plan.postgresPort}/${plan.databaseName}`,
        databasePassword: plan.databasePassword,
      });
      return {
        endpoint: {
          baseUrl: `http://127.0.0.1:${plan.runtimePort}`,
          hostPort: plan.runtimePort,
        },
        resources,
        identity: {
          buildDigest: runningDigest,
          tenantId: plan.tenantId,
          unverified: [],
        },
      };
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error(String(error));
      (wrapped as Error & { resources?: EnvironmentResourceRecord[] }).resources = resources;
      throw wrapped;
    }
  }

  async checkReadiness(input: {
    lease: EnvironmentLeaseRecord;
    expectedBuildDigest?: string;
    expectedBuildId?: string;
    signal?: AbortSignal;
  }): Promise<EnvironmentObservedIdentity> {
    const baseUrl = input.lease.endpoint?.baseUrl;
    if (!baseUrl) throw new Error("lease has no endpoint to check for readiness");
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error("runtime endpoint is not a valid URL");
    }
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "::1") {
      throw new Error(`local runtime endpoint must bind loopback, got ${parsed.hostname}`);
    }
    const timeoutMs = this.options.timeoutMs ?? 10_000;
    const started = Date.now();
    let lastError = "not ready";
    let observed: EnvironmentObservedIdentity = {};
    while (Date.now() - started < timeoutMs) {
      if (input.signal?.aborted) throw new Error("readiness check cancelled");
      try {
        const health = await this.fetchImpl(new URL("/health", baseUrl), { method: "GET", signal: AbortSignal.timeout(2_000) });
        if (health.ok) {
          const healthPayload = await health.json().catch(() => ({})) as Record<string, unknown>;
          const ready = await this.fetchImpl(new URL("/ready", baseUrl), { method: "GET", signal: AbortSignal.timeout(2_000) });
          // Agno AgentOS exposes /health with { status: "ok" } and no Nexus
          // /ready endpoint; its auth middleware answers unknown /ready routes
          // with 401 instead of 404, so identify the health-only shape.
          const agnoReady = !ready.ok
            && healthPayload.status === "ok"
            && healthPayload.buildDigest === undefined
            && healthPayload.buildId === undefined;
          if (ready.ok || agnoReady) {
            const payload = ready.ok ? await ready.json().catch(() => ({})) as Record<string, unknown> : {};
            const buildDigest = typeof payload.buildDigest === "string"
              ? payload.buildDigest
              : typeof healthPayload.buildDigest === "string" ? healthPayload.buildDigest : undefined;
            const buildId = typeof payload.buildId === "string"
              ? payload.buildId
              : typeof healthPayload.buildId === "string" ? healthPayload.buildId : undefined;
            const serverVersion = typeof payload.serverVersion === "string"
              ? payload.serverVersion
              : typeof healthPayload.serverVersion === "string" ? healthPayload.serverVersion : undefined;
            const runtimeContainer = input.lease.resources.find((resource) =>
              resource.kind === "container" && resource.labels?.["evals.role"] === "api");
            const inspectedDigest = runtimeContainer
              ? await this.inspectRunningImageDigest(
                  runtimeContainer.resourceId,
                  undefined,
                  input.signal,
                  input.expectedBuildDigest ?? input.lease.identity?.buildDigest,
                )
              : undefined;
            if (buildDigest && inspectedDigest && buildDigest.toLowerCase() !== inspectedDigest) {
              throw identityError(
                `runtime readiness reported build digest ${buildDigest} but running image digest is ${inspectedDigest}`,
                "ENV_HOST_BUILD_MISMATCH",
              );
            }
            observed = {
              ...(inspectedDigest ? { buildDigest: inspectedDigest } : {}),
              ...(buildId ? { buildId } : {}),
              ...(serverVersion ? { serverVersion } : {}),
            };
            if (!observed.buildDigest) {
              observed.unverified = [
                "running container image digest could not be verified",
                ...(buildDigest ? ["readiness buildDigest is unverified without runtime image identity"] : []),
              ];
            }
            return observed;
          }
          lastError = `ready returned ${ready.status}`;
        } else {
          lastError = `health returned ${health.status}`;
        }
      } catch (error) {
        if ((error as { code?: string } | undefined)?.code === "ENV_HOST_BUILD_MISMATCH") throw error;
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, this.options.pollIntervalMs ?? 250));
    }
    throw new Error(`local runtime did not become ready: ${lastError}`);
  }

  /** Resolve host-only credentials for a lease in the same host process. */
  async resolveCredentials(input: { lease: EnvironmentLeaseRecord }): Promise<Record<string, string>> {
    const credentials = this.leaseCredentials.get(input.lease.id);
    if (!credentials) {
      throw Object.assign(new Error(`no host credentials are available for lease ${input.lease.id}`), { code: "ENV_HOST_CREDENTIALS_UNAVAILABLE" });
    }
    return { ...credentials };
  }

  async collectEvidence(input: { lease: EnvironmentLeaseRecord }): Promise<JsonObject> {
    const resources = input.lease.resources.map((resource) => ({
      kind: resource.kind,
      resourceId: resource.resourceId,
      owned: resource.owned,
      cleanupStatus: resource.cleanupStatus,
    }));
    return {
      provider: this.provider,
      runnerId: this.runnerId,
      command: this.command,
      endpoint: input.lease.endpoint?.baseUrl ?? null,
      loopbackOnly: true,
      networkPolicy: "approved-only",
      hostEnvironmentInherited: false,
      resources,
      identity: (input.lease.identity ?? {}) as JsonObject,
      ...(this.builtDigest ? { localBuiltDigest: this.builtDigest } : {}),
    };
  }

  async cleanup(input: {
    lease: EnvironmentLeaseRecord;
    resources: EnvironmentResourceRecord[];
  }): Promise<{ cleanupStatus: "pending" | "cleaned" | "failed" | "not_owned"; resources: EnvironmentResourceRecord[]; failures: string[] }> {
    const failures: string[] = [];
    const resources = input.resources.map((resource) => ({ ...resource }));
    const ordered = [
      ...resources.filter((resource) => resource.kind === "container"),
      ...resources.filter((resource) => resource.kind === "network" || resource.kind === "volume"),
      ...resources.filter((resource) => resource.kind !== "container" && resource.kind !== "network" && resource.kind !== "volume"),
    ];
    for (const resource of ordered) {
      if (!resource.owned) {
        resource.cleanupStatus = "not_owned";
        continue;
      }
      if (resource.cleanupStatus === "cleaned") continue;
      let args: string[];
      if (resource.kind === "container") args = ["rm", "-f", resource.resourceId];
      else if (resource.kind === "network") args = ["network", "rm", resource.resourceId];
      else if (resource.kind === "volume") args = ["volume", "rm", "-f", resource.resourceId];
      else {
        resource.cleanupStatus = "cleaned";
        continue;
      }
      try {
        const result = await this.run(args);
        const notFound = /no such|not found|does not exist/i.test(result.stderr || result.stdout);
        if (result.code === 0 || notFound) {
          resource.cleanupStatus = "cleaned";
          resource.cleanupAttempts = (resource.cleanupAttempts ?? 0) + 1;
        } else {
          resource.cleanupStatus = "failed";
          resource.cleanupAttempts = (resource.cleanupAttempts ?? 0) + 1;
          resource.lastError = result.stderr || result.stdout || `command failed (${result.code})`;
          failures.push(`${resource.kind} ${resource.resourceId}: ${resource.lastError}`);
        }
      } catch (error) {
        resource.cleanupStatus = "failed";
        resource.cleanupAttempts = (resource.cleanupAttempts ?? 0) + 1;
        resource.lastError = error instanceof Error ? error.message : String(error);
        failures.push(`${resource.kind} ${resource.resourceId}: ${resource.lastError}`);
      }
    }
    // Verify only this lease's labeled resources are gone. Never list or delete unrelated workloads.
    const markRemaining = (kind: EnvironmentResourceRecord["kind"], remaining: string[], message: string) => {
      for (const entry of remaining) {
        const name = entry.split(/\s+/).at(-1)?.replace(/^\//, "") ?? entry;
        const id = entry.split(/\s+/)[0]?.replace(/^\//, "") ?? entry;
        const match = resources.find((resource) =>
          resource.kind === kind && (resource.resourceId === name || resource.resourceId === id || resource.resourceId === entry));
        if (match) {
          match.cleanupStatus = "failed";
          match.lastError = message;
        }
      }
      failures.push(message);
    };
    const verifyScoped = async (
      label: string,
      args: string[],
      kind: EnvironmentResourceRecord["kind"],
      parse: (stdout: string) => string[],
    ): Promise<void> => {
      try {
        const result = await this.run(args);
        if (result.code !== 0) {
          failures.push(`cleanup verification failed for ${label}: ${result.stderr || result.stdout || `command failed (${result.code})`}`);
          return;
        }
        const remaining = parse(result.stdout);
        if (remaining.length > 0) {
          markRemaining(kind, remaining, `owned ${label} still present: ${remaining.join(", ")}`);
        }
      } catch (error) {
        failures.push(`cleanup verification failed for ${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const leaseLabels = [`label=evals.lease=${input.lease.id}`, "label=evals.owned=true"];
    await verifyScoped(
      "containers",
      ["ps", "-a", ...leaseLabels.flatMap((filter) => ["--filter", filter]), "--format", "{{.ID}} {{.Names}}"],
      "container",
      (stdout) => stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
    );
    await verifyScoped(
      "networks",
      ["network", "ls", ...leaseLabels.flatMap((filter) => ["--filter", filter]), "--format", "{{.Name}}"],
      "network",
      (stdout) => stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
    );
    await verifyScoped(
      "volumes",
      ["volume", "ls", ...leaseLabels.flatMap((filter) => ["--filter", filter]), "--format", "{{.Name}}"],
      "volume",
      (stdout) => stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
    );
    if (failures.length === 0) this.leaseCredentials.delete(input.lease.id);
    return {
      cleanupStatus: failures.length > 0 ? "failed" : "cleaned",
      resources,
      failures,
    };
  }
}
