import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentRuntimeAdapter,
  EnvironmentDerivedScope,
  JsonObject,
  RuntimeVersionPin,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TargetTransport,
  TaskSpec,
  TrialContext,
  TrialExecution,
} from "@kasitek/evals-contracts";
import {
  CodexRuntimeAdapter,
  IsolatedRuntimeWorkspaceManager,
  OpenCodeRuntimeAdapter,
  defaultRuntimeCommandRunner,
  type RuntimeCommandResult,
  type RuntimeCommandRunner,
} from "./runtime-adapters.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: false,
  approvals: false,
  cost: true,
};

export interface RuntimeCliTargetAdapterOptions {
  runner?: RuntimeCommandRunner;
  /** Independent verifier command runner; defaults to the shared minimal host runner. */
  verifierRunner?: RuntimeCommandRunner;
  workspaceManager?: IsolatedRuntimeWorkspaceManager;
  /** Extra files seeded into each isolated trial workspace. */
  files?: Record<string, string>;
}

export interface RuntimeCliVerifierConfig {
  command: string;
  args?: string[];
  timeoutMs?: number;
}

function parseVerifierConfig(raw: unknown): RuntimeCliVerifierConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new Error("runtime options.verifier must be an object");
  const allowed = new Set(["command", "args", "timeoutMs"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`runtime options.verifier has unknown field "${key}"`);
  }
  if (typeof raw.command !== "string" || !raw.command.trim()) {
    throw new Error("runtime options.verifier.command must be a non-empty string");
  }
  let args: string[] | undefined;
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((entry) => typeof entry !== "string" || entry.includes("\0"))) {
      throw new Error("runtime options.verifier.args must be an array of strings");
    }
    args = raw.args.map(String);
  }
  if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs < 1)) {
    throw new Error("runtime options.verifier.timeoutMs must be a positive number");
  }
  return {
    command: raw.command.trim(),
    ...(args ? { args } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: Math.min(Math.round(raw.timeoutMs as number), 600_000) } : {}),
  };
}

function redactVerifierText(value: string, secrets: string[]): string {
  let out = value;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[REDACTED]");
  }
  return out
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\b(sk|pk)[-_][A-Za-z0-9_-]{8,}/g, "[REDACTED]");
}

function verifierTestResult(input: {
  config: RuntimeCliVerifierConfig;
  result?: RuntimeCommandResult;
  error?: unknown;
  secrets: string[];
}): { name: string; status: "passed" | "failed"; detail: string } {
  const code = input.result?.code ?? 127;
  const timedOut = code === 124 || input.result?.signal === "SIGTERM";
  const output = redactVerifierText(
    [input.result?.stdout, input.result?.stderr, input.error instanceof Error ? input.error.message : input.error ? String(input.error) : ""]
      .filter((part) => part && String(part).trim())
      .join("\n")
      .trim(),
    input.secrets,
  ).slice(0, 4000);
  const commandLabel = [input.config.command, ...(input.config.args ?? [])].join(" ");
  return {
    name: "independent verifier",
    status: code === 0 && !timedOut ? "passed" : "failed",
    detail: `exit ${code}${timedOut ? " (timed out)" : ""} · ${commandLabel}${output ? ` · ${output}` : ""}`,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([key, entry]) => [key, entry]),
  );
}

function secretValues(config: TargetConfig): string[] {
  const values = new Set<string>();
  for (const value of Object.values(config.secrets ?? {})) if (value.length >= 4) values.add(value);
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (value.length >= 4 && /TOKEN|KEY|SECRET|PASSWORD/i.test(key)) values.add(value);
  }
  return [...values].sort();
}

const HARNESS_INTERNAL_PREFIXES = [
  ".evals/",
  ".codex-home/",
  ".local/",
  ".cache/",
  ".config/opencode/",
  ".opencode/",
  ".bun-",
  "codex-bwrap-synthetic-mount-targets-",
];

function isHarnessInternalPath(path: string): boolean {
  return HARNESS_INTERNAL_PREFIXES.some((prefix) => path === prefix.replace(/\/$/, "") || path.startsWith(prefix));
}

function scopeForTask(task: TaskSpec, context: TrialContext): EnvironmentDerivedScope {
  const suiteId = context.suite?.id ?? "suite";
  const caseId = task.id;
  const repetition = Math.max(1, Number(context.trial) || 1);
  const environmentId = context.environment?.id ?? "local";
  const scopeId = `${context.runId}:${suiteId}:${caseId}:${repetition}`;
  return {
    workspaceId: "local",
    environmentId,
    environmentRevision: 1,
    executionId: context.runId,
    arm: "single",
    profileId: context.target.id,
    suiteId,
    caseId,
    repetition,
    scopeId,
    namespace: `evals-${environmentId}-${caseId}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 120),
    labels: { "evals.suite": suiteId, "evals.case": caseId },
    trialKey: `${context.runId}:single:${context.target.id}:${suiteId}:${caseId}:r${repetition}`,
  };
}

function runtimeAdapterFor(
  config: TargetConfig,
  options: RuntimeCliTargetAdapterOptions,
): AgentRuntimeAdapter {
  const version = config.version?.trim();
  const versionPin: RuntimeVersionPin | undefined = version
    ? { kind: config.adapter === "codex" ? "codex" : "opencode", version }
    : undefined;
  const modelName = typeof config.options?.modelName === "string" ? config.options.modelName : config.model;
  const common = {
    ...(versionPin ? { versionPin } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
    ...(options.workspaceManager ? { workspaceManager: options.workspaceManager } : {}),
    baseEnv: stringRecord(config.env),
    ...(modelName ? { modelName } : {}),
  };
  if (config.adapter === "codex") {
    return new CodexRuntimeAdapter({
      command: config.command ?? "codex",
      ...common,
      ...(config.options?.resumeLast === true ? { resumeLast: true } : {}),
      ...(typeof config.options?.resumeSessionId === "string" && config.options.resumeSessionId
        ? { resumeSessionId: config.options.resumeSessionId }
        : {}),
    });
  }
  return new OpenCodeRuntimeAdapter({
    command: config.command ?? "opencode",
    ...common,
    ...(config.options?.autoApprove === false ? { autoApprove: false } : {}),
  });
}

/**
 * First-class target adapter for standalone CLI agent runtimes (Codex, OpenCode).
 * Wraps the shared versioned runtime adapter contract into the TargetAdapter
 * interface used by `evals run`, recording native ATIF v2 evidence, redacted
 * workspace diffs, verifier/test output and exit status in an isolated
 * per-trial workspace.
 */
export class RuntimeCliTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities = capabilities;
  private readonly runtime: AgentRuntimeAdapter;
  private readonly workspaceManager: IsolatedRuntimeWorkspaceManager;
  private readonly verifier: RuntimeCliVerifierConfig | undefined;
  private readonly verifierRunner: RuntimeCommandRunner;

  constructor(
    private readonly config: TargetConfig,
    options: RuntimeCliTargetAdapterOptions = {},
  ) {
    if (config.adapter !== "codex" && config.adapter !== "opencode") {
      throw new Error(`RuntimeCliTargetAdapter only supports codex and opencode, got ${config.adapter}`);
    }
    this.id = config.id;
    this.verifier = parseVerifierConfig(config.options?.verifier);
    this.verifierRunner = options.verifierRunner ?? options.runner ?? defaultRuntimeCommandRunner;
    this.workspaceManager = options.workspaceManager ?? new IsolatedRuntimeWorkspaceManager();
    this.runtime = runtimeAdapterFor(config, { ...options, workspaceManager: this.workspaceManager });
  }

  private pin(): RuntimeVersionPin {
    const version = this.config.version?.trim();
    return {
      kind: this.config.adapter === "codex" ? "codex" : "opencode",
      ...(version ? { version } : {}),
    };
  }

  async healthCheck() {
    try {
      const resolved = await this.runtime.resolveVersion(this.pin());
      return {
        ok: true,
        message: `${this.runtime.kind} CLI available (${resolved.resolved.version ?? resolved.resolved.digest ?? "version unpinned"})`,
        details: { kind: this.runtime.kind, version: resolved.resolved.version ?? null },
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async hostAuthSeedFiles(): Promise<Record<string, string>> {
    if (this.config.options?.hostAuthSeed !== true) return {};
    const home = process.env.HOME || homedir();
    const candidates = this.config.adapter === "codex"
      ? [
          { source: process.env.CODEX_HOST_AUTH_FILE || join(home, ".codex", "auth.json"), target: ".codex-home/auth.json" },
          { source: process.env.CODEX_HOST_CONFIG_FILE || join(home, ".codex", "config.toml"), target: ".codex-home/config.toml" },
        ]
      : [
          { source: process.env.OPENCODE_HOST_AUTH_FILE || join(home, ".local", "share", "opencode", "auth.json"), target: ".local/share/opencode/auth.json" },
          { source: process.env.OPENCODE_HOST_CONFIG_FILE || join(home, ".config", "opencode", "opencode.jsonc"), target: ".config/opencode/opencode.jsonc" },
        ];
    const seeded: Record<string, string> = {};
    for (const candidate of candidates) {
      try {
        await access(candidate.source);
        seeded[candidate.target] = await readFile(candidate.source, "utf8");
      } catch {
        // Host has no stored CLI auth/config for this runtime; the CLI will fail closed if unauthenticated.
      }
    }
    return seeded;
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const started = Date.now();
    const scope = scopeForTask(task, context);
    const turns = task.turns.map((turn) => ({ content: turn.content }));
    const files = {
      ...stringRecord(this.config.options?.files),
      ...stringRecord(this.config.options?.workspaceFiles),
      ...(await this.hostAuthSeedFiles()),
    };
    const network = this.config.options?.network === "approved-only" ? "approved-only" : "none";
    const allowedDestinations = Array.isArray(this.config.options?.allowedDestinations)
      ? this.config.options.allowedDestinations.map(String)
      : undefined;
    const credentials = {
      ...stringRecord(this.config.env),
      ...(this.config.apiKey ? { apiKey: this.config.apiKey } : {}),
    };
    const secrets = secretValues(this.config);
    const workspace = await this.runtime.prepareWorkspace({
      scopeId: scope.scopeId,
      taskId: task.id,
      trial: scope.repetition,
      ...(Object.keys(files).length > 0 ? { files } : {}),
      cwd: this.config.cwd ?? "",
      network,
      ...(allowedDestinations ? { allowedDestinations } : {}),
      ...(this.config.timeoutMs ? { resourceLimits: { timeoutSeconds: Math.max(1, Math.ceil(this.config.timeoutMs / 1000)) } } : {}),
      ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
    });
    let cleanupFailures: string[] = [];
    try {
      const invoked = await this.runtime.invoke({
        workspace: { id: workspace.id, cwd: workspace.cwd },
        task,
        turns,
        scope,
        signal: context.signal,
        ...(this.config.timeoutMs ? { timeoutMs: this.config.timeoutMs } : {}),
        credentials,
        network,
        ...(allowedDestinations ? { allowedDestinations } : {}),
        ...(this.config.timeoutMs ? { resourceLimits: { timeoutSeconds: Math.max(1, Math.ceil(this.config.timeoutMs / 1000)) } } : {}),
      });
      const collected = await this.runtime.collectEvidence({ workspaceId: workspace.id }).catch(() => invoked.evidence);
      const rawDiff = invoked.evidence.filesystemDiff ?? collected.filesystemDiff;
      const evidence = {
        ...collected,
        ...invoked.evidence,
        filesystemDiff: rawDiff?.filter((entry) => !isHarnessInternalPath(entry.path)),
        testResults: collected.testResults ?? invoked.evidence.testResults,
      };
      let verifierResult: { name: string; status: "passed" | "failed"; detail: string } | undefined;
      if (this.verifier) {
        let outcome: RuntimeCommandResult | undefined;
        let verifierError: unknown;
        try {
          outcome = await this.verifierRunner(this.verifier.command, this.verifier.args ?? [], {
            cwd: workspace.cwd,
            env: { PATH: process.env.PATH ?? "", HOME: workspace.cwd, TMPDIR: workspace.cwd },
            ...(context.signal ? { signal: context.signal } : {}),
            timeoutMs: this.verifier.timeoutMs ?? this.config.timeoutMs ?? 120_000,
          });
        } catch (error) {
          verifierError = error;
        }
        verifierResult = verifierTestResult({
          config: this.verifier,
          ...(outcome ? { result: outcome } : {}),
          ...(verifierError !== undefined ? { error: verifierError } : {}),
          secrets,
        });
      }
      const failed = invoked.execution.status === "failed" || invoked.execution.status === "cancelled";
      const verifierFailed = verifierResult?.status === "failed";
      const exitStatus = evidence.exitStatus ?? (failed ? 1 : 0);
      const runtimeEvidence = JSON.parse(JSON.stringify({
        ...evidence,
        ...(verifierResult ? { testResults: [verifierResult], verifier: { ...this.verifier, result: verifierResult } } : {}),
        exitStatus,
        durationMs: evidence.durationMs ?? Date.now() - started,
        secretsRedacted: true,
      })) as JsonObject;
      const execution: TrialExecution = {
        ...invoked.execution,
        ...(verifierFailed ? { status: "failed" as const } : {}),
        metrics: {
          ...invoked.execution.metrics,
          latencyMs: invoked.execution.metrics.latencyMs || Date.now() - started,
          turns: task.turns.length,
        },
        runtimeEvidence,
        ...(failed && !invoked.execution.error
          ? { error: evidence.unavailable?.[0] ?? `${this.config.adapter} runtime exited with status ${exitStatus}` }
          : {}),
        ...(verifierFailed
          ? { error: [invoked.execution.error, verifierResult!.detail.slice(0, 500)].filter(Boolean).join("; ") }
          : {}),
        cleanupFailures,
      };
      // Defense in depth: secret values from target env/secrets must never reach persisted evidence.
      const serialized = JSON.stringify({ execution, evidence });
      for (const secret of secrets) {
        if (secret.length >= 4 && serialized.includes(secret)) {
          execution.error = [execution.error, "runtime evidence included a secret value and was redacted"].filter(Boolean).join("; ");
          break;
        }
      }
      return execution;
    } finally {
      const cleanup = await this.runtime.cleanup({ workspaceId: workspace.id });
      if (cleanup.status !== "cleaned") cleanupFailures.push(cleanup.detail ?? `cleanup ${cleanup.status}`);
    }
  }
}

export function runtimeTransportForAdapter(adapter: TargetConfig["adapter"]): TargetTransport {
  return adapter === "codex" || adapter === "opencode" ? "process" : "http";
}
