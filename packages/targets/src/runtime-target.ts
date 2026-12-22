import { copyFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
  workspaceManager?: IsolatedRuntimeWorkspaceManager;
  /** Extra files seeded into each isolated trial workspace. */
  files?: Record<string, string>;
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

  constructor(
    private readonly config: TargetConfig,
    options: RuntimeCliTargetAdapterOptions = {},
  ) {
    if (config.adapter !== "codex" && config.adapter !== "opencode") {
      throw new Error(`RuntimeCliTargetAdapter only supports codex and opencode, got ${config.adapter}`);
    }
    this.id = config.id;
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

  private async seedHostAuthSeedFiles(): Promise<Array<{ source: string; target: string }>> {
    if (this.config.options?.hostAuthSeed !== true) return [];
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
    const existing: Array<{ source: string; target: string }> = [];
    for (const candidate of candidates) {
      const { access } = await import("node:fs/promises");
      try {
        await access(candidate.source);
        existing.push(candidate);
      } catch {
        // Host has no stored CLI auth for this runtime; the CLI will fail closed if unauthenticated.
      }
    }
    return existing;
  }

  private async seedHostAuth(sandboxCwd: string, files: Array<{ source: string; target: string }>): Promise<void> {
    for (const file of files) {
      const destination = join(sandboxCwd, file.target);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await copyFile(file.source, destination);
    }
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const started = Date.now();
    const scope = scopeForTask(task, context);
    const turns = task.turns.map((turn) => ({ content: turn.content }));
    const files = {
      ...stringRecord(this.config.options?.files),
      ...stringRecord(this.config.options?.workspaceFiles),
    };
    const hostAuthFiles = await this.seedHostAuthSeedFiles();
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
      await this.seedHostAuth(workspace.cwd, hostAuthFiles);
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
      const evidence = {
        ...collected,
        ...invoked.evidence,
        filesystemDiff: invoked.evidence.filesystemDiff ?? collected.filesystemDiff,
        testResults: collected.testResults ?? invoked.evidence.testResults,
      };
      const failed = invoked.execution.status === "failed" || invoked.execution.status === "cancelled";
      const exitStatus = evidence.exitStatus ?? (failed ? 1 : 0);
      const runtimeEvidence = JSON.parse(JSON.stringify({
        ...evidence,
        exitStatus,
        durationMs: evidence.durationMs ?? Date.now() - started,
        secretsRedacted: true,
      })) as JsonObject;
      const execution: TrialExecution = {
        ...invoked.execution,
        metrics: {
          ...invoked.execution.metrics,
          latencyMs: invoked.execution.metrics.latencyMs || Date.now() - started,
          turns: task.turns.length,
        },
        runtimeEvidence,
        ...(failed && !invoked.execution.error
          ? { error: evidence.unavailable?.[0] ?? `${this.config.adapter} runtime exited with status ${exitStatus}` }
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
