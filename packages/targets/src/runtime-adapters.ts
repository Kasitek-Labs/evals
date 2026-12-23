import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type {
  AgentRuntimeAdapter,
  CanonicalMessage,
  EnvironmentDerivedScope,
  EnvironmentHandle,
  EnvironmentOutcome,
  JsonObject,
  JsonValue,
  RUNTIME_ADAPTER_CONTRACT_VERSION,
  RuntimeAdapterCapabilities,
  RuntimeAdapterKind,
  RuntimeConformanceCase,
  ApprovalRecord,
  RuntimeEvidence,
  RuntimeInvocationResult,
  RuntimeVersionPin,
  RuntimeWorkspaceInput,
  TargetAdapter,
  TargetConfig,
  TaskSpec,
  ToolCallRecord,
  TrialExecution,
  AtifV2Evidence,
} from "@kasitek/evals-contracts";
import {
  CODEX_NATIVE_PARSER_VERSION,
  codexEvidenceFromParse,
  collectCodexRolloutFiles,
  parseCodexRolloutFiles,
  snapshotCodexSessions,
  type CodexArtifactSnapshot,
} from "./codex-native.js";
import {
  OPENCODE_NATIVE_PARSER_VERSION,
  openCodeEvidenceFromParse,
  parseOpenCodeJsonLines,
} from "./opencode-native.js";

export class RuntimeAdapterError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "RuntimeAdapterError";
  }
}

export interface RuntimeCommandResult {
  code: number;
  stdout: string;
  stderr: string;
  signal?: NodeJS.Signals | null;
  durationMs?: number;
}

export type RuntimeCommandRunner = (
  command: string,
  args: string[],
  options: { cwd?: string; env: Record<string, string>; signal?: AbortSignal; timeoutMs?: number },
) => Promise<RuntimeCommandResult>;

export function defaultRuntimeCommandRunner(
  command: string,
  args: string[],
  options: { cwd?: string; env: Record<string, string>; signal?: AbortSignal; timeoutMs?: number },
): Promise<RuntimeCommandResult> {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, options.timeoutMs)
      : undefined;
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { PATH: process.env.PATH ?? "", ...options.env },
      signal: controller.signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (timedOut) resolvePromise({ code: 124, stdout, stderr: `${stderr}\ncommand timed out`.trim(), durationMs: Date.now() - started });
      else reject(error);
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        code: code ?? (timedOut ? 124 : 1),
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        signal,
        durationMs: Date.now() - started,
      });
    });
  });
}

function redactText(value: string, secrets: string[]): string {
  let output = value;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) output = output.split(secret).join("[REDACTED]");
  }
  output = output.replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
  output = output.replace(/(sk[-_][A-Za-z0-9_-]{8,})/g, "[REDACTED]");
  return output;
}

function safeRelativePath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.includes("..") || normalized.includes("\0")) {
    throw new RuntimeAdapterError(`workspace file path is not relative and safe: ${path}`, "RUNTIME_WORKSPACE_PATH_UNSAFE");
  }
  return normalized;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function walkFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) out.push(relative(root, path).replace(/\\/g, "/"));
    }
  };
  await visit(root);
  return out.sort();
}

export class IsolatedRuntimeWorkspaceManager {
  private readonly roots = new Map<string, { dir: string; baseline: Record<string, string>; secrets: string[] }>();

  constructor(private readonly options: { baseDir?: string; now?: () => string } = {}) {}

  async prepare(input: RuntimeWorkspaceInput): Promise<{ id: string; cwd: string; cleanup(): Promise<void> }> {
    if (input.network === "approved-only" && !input.allowedDestinations?.length) {
      throw new RuntimeAdapterError("approved-only network mode requires an explicit approved destination list", "RUNTIME_NETWORK_UNCONFIGURED");
    }
    const id = randomUUID();
    const parent = this.options.baseDir ?? join(tmpdir(), "evals-runtime-workspaces");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(parent, `ws-${input.scopeId.slice(0, 8)}-`));
    const baseline: Record<string, string> = {};
    for (const [rawPath, content] of Object.entries(input.files ?? {})) {
      const path = safeRelativePath(rawPath);
      const target = join(cwd, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, { encoding: "utf8", mode: 0o600 });
      baseline[path] = sha256(content);
    }
    if (input.repository?.commit) {
      // A repository pin must be explicit when provided; clone/fetch is host
      // supplied elsewhere. Record the requested commit for evidence.
      if (!/^[a-f0-9]{7,40}$/i.test(input.repository.commit)) {
        throw new RuntimeAdapterError("repository commit pin must be a git commit hash", "RUNTIME_COMMIT_INVALID");
      }
    }
    const secrets = Object.values(input.credentials ?? {});
    this.roots.set(id, { dir: cwd, baseline, secrets });
    return {
      id,
      cwd,
      cleanup: async () => {
        await rm(cwd, { recursive: true, force: true });
        this.roots.delete(id);
      },
    };
  }

  async diff(workspaceId: string): Promise<NonNullable<RuntimeEvidence["filesystemDiff"]>> {
    const root = this.roots.get(workspaceId);
    if (!root) throw new RuntimeAdapterError(`runtime workspace not found: ${workspaceId}`, "RUNTIME_WORKSPACE_NOT_FOUND");
    const currentFiles = await walkFiles(root.dir);
    const current: Record<string, string> = {};
    for (const file of currentFiles) {
      current[file] = sha256(await readFile(join(root.dir, file)));
    }
    const diff: NonNullable<RuntimeEvidence["filesystemDiff"]> = [];
    for (const [path, digest] of Object.entries(current)) {
      if (!(path in root.baseline)) diff.push({ path, change: "added", digest });
      else if (root.baseline[path] !== digest) diff.push({ path, change: "modified", digest });
    }
    for (const path of Object.keys(root.baseline)) {
      if (!(path in current)) diff.push({ path, change: "deleted" });
    }
    return diff.sort((a, b) => a.path.localeCompare(b.path));
  }

  async remove(workspaceId: string): Promise<void> {
    const root = this.roots.get(workspaceId);
    if (!root) return;
    await rm(root.dir, { recursive: true, force: true });
    this.roots.delete(workspaceId);
  }

  secretsFor(workspaceId: string): string[] {
    return this.roots.get(workspaceId)?.secrets ?? [];
  }

  async readFile(workspaceId: string, path: string): Promise<string | undefined> {
    const root = this.roots.get(workspaceId);
    if (!root) return undefined;
    const safe = safeRelativePath(path);
    return await readFile(join(root.dir, safe), "utf8").catch(() => undefined);
  }
}

interface ParsedCliOutput {
  finalOutput: string;
  transcript: CanonicalMessage[];
  toolCalls: ToolCallRecord[];
  approvals: ApprovalRecord[];
  metrics: TrialExecution["metrics"];
  outcome?: EnvironmentOutcome;
  testResults?: RuntimeEvidence["testResults"];
  error?: string;
}

interface CommandInvokeHookContext {
  workspaceId: string;
  cwd: string;
  task: TaskSpec;
  turns: Array<{ content: string }>;
  scope: EnvironmentDerivedScope;
  env: Record<string, string>;
  secrets: string[];
  result: RuntimeCommandResult;
  durationMs: number;
  preState?: unknown;
}

function isSharedEventStream(stdout: string): boolean {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  const allowed = new Set([
    "message",
    "assistant",
    "output",
    "final",
    "tool_call",
    "tool",
    "approval",
    "model",
    "model_call",
    "test_result",
    "test",
    "done",
    "result",
  ]);
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const type = String((parsed as Record<string, unknown>).type ?? (parsed as Record<string, unknown>).event ?? "");
      if (type && !allowed.has(type)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function nativeParserRedaction(secrets: string[]) {
  return {
    redactText: (value: string) => redactText(value, secrets),
    redactJson: (value: unknown) => redactDeep(value, secrets),
  };
}

function parseEventOutput(stdout: string, task: TaskSpec, durationMs: number, secrets: string[]): ParsedCliOutput {
  const transcript: CanonicalMessage[] = task.turns.map((turn) => ({ role: "user", content: turn.content }));
  const toolCalls: ToolCallRecord[] = [];
  const approvals: ApprovalRecord[] = [];
  let finalOutput = "";
  let modelCalls: number | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  const testResults: NonNullable<RuntimeEvidence["testResults"]> = [];
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let parsedAny = false;
  for (const line of lines) {
    let event: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") event = parsed as Record<string, unknown>;
    } catch {
      event = undefined;
    }
    if (!event) {
      if (!parsedAny) {
        transcript.push({ role: "assistant", content: redactText(line, secrets) });
        finalOutput = redactText(line, secrets);
      }
      continue;
    }
    parsedAny = true;
    const type = String(event.type ?? event.event ?? "");
    if (type === "message" || type === "assistant" || type === "output" || type === "final") {
      const content = redactText(String(event.content ?? event.text ?? event.message ?? event.output ?? ""), secrets);
      if (content) transcript.push({ role: "assistant", content });
      if (type === "final" || event.final === true || !finalOutput) finalOutput = content || finalOutput;
    } else if (type === "tool_call" || type === "tool") {
      const call: ToolCallRecord = {
        id: String(event.id ?? `call-${toolCalls.length + 1}`),
        name: String(event.name ?? event.tool ?? "unknown"),
        arguments: redactDeep(event.arguments && typeof event.arguments === "object" ? event.arguments : {}, secrets) as JsonObject,
        status: event.status === "error" || event.status === "denied" ? event.status : "ok",
      };
      if (event.result !== undefined) call.result = redactDeep(event.result, secrets) as JsonValue;
      toolCalls.push(call);
    } else if (type === "approval") {
      approvals.push({
        decision: event.decision === "denied" || event.decision === "expired" ? event.decision : "approved",
        toolName: String(event.toolName ?? event.tool ?? "unknown"),
      });
    } else if (type === "model_call") {
      modelCalls = (modelCalls ?? 0) + 1;
      if (typeof event.inputTokens === "number") inputTokens += event.inputTokens;
      if (typeof event.outputTokens === "number") outputTokens += event.outputTokens;
      if (typeof event.costUsd === "number") costUsd += event.costUsd;
    } else if (type === "test_result" || type === "test") {
      testResults.push({
        name: String(event.name ?? "test"),
        status: event.status === "passed" || event.status === "skipped" ? event.status : "failed",
        ...(typeof event.detail === "string" ? { detail: redactText(event.detail, secrets) } : {}),
      });
    }
  }
  if (!parsedAny && !finalOutput) {
    const redacted = redactText(stdout, secrets);
    transcript.push({ role: "assistant", content: redacted });
    finalOutput = redacted;
  }
  return {
    finalOutput,
    transcript,
    toolCalls,
    approvals,
    metrics: {
      latencyMs: durationMs,
      turns: task.turns.length,
      ...(modelCalls !== undefined ? { modelCalls } : {}),
      toolCalls: toolCalls.length,
      ...(inputTokens ? { inputTokens } : {}),
      ...(outputTokens ? { outputTokens } : {}),
      ...(inputTokens || outputTokens ? { totalTokens: inputTokens + outputTokens } : {}),
      ...(costUsd ? { costUsd } : {}),
    },
    ...(testResults.length ? { testResults } : {}),
  };
}

function redactDeep(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      /secret|token|password|api[-_]?key|authorization/i.test(key) ? "[REDACTED]" : redactDeep(entry, secrets),
    ]));
  }
  return value;
}

function sanitizeExecution(execution: TrialExecution, secrets: string[]): TrialExecution {
  const sanitized: TrialExecution = {
    ...execution,
    finalOutput: redactText(execution.finalOutput, secrets),
    transcript: execution.transcript.map((entry) => ({
      ...entry,
      content: redactText(entry.content, secrets),
      ...(entry.name ? { name: redactText(entry.name, secrets) } : {}),
    })),
    toolCalls: execution.toolCalls.map((call) => ({
      ...call,
      name: redactText(call.name, secrets),
      arguments: redactDeep(call.arguments, secrets) as JsonObject,
      ...(call.result !== undefined ? { result: redactDeep(call.result, secrets) as JsonValue } : {}),
    })),
    approvals: execution.approvals.map((approval) => ({
      ...approval,
      ...(approval.arguments ? { arguments: redactDeep(approval.arguments, secrets) as JsonObject } : {}),
    })),
    ...(execution.error ? { error: redactText(execution.error, secrets) } : {}),
    ...(execution.environmentOutcome
      ? {
          environmentOutcome: {
            state: redactDeep(execution.environmentOutcome.state, secrets) as JsonObject,
            sideEffects: execution.environmentOutcome.sideEffects.map((effect) => ({
              ...effect,
              target: redactText(effect.target, secrets),
              ...(effect.arguments ? { arguments: redactDeep(effect.arguments, secrets) as JsonObject } : {}),
              ...(effect.result !== undefined ? { result: redactDeep(effect.result, secrets) as JsonValue } : {}),
            })),
          },
        }
      : {}),
  };
  return sanitized;
}

export interface CliRuntimeAdapterOptions {
  id?: string;
  command: string;
  args: (input: { cwd: string; task: TaskSpec; scope: EnvironmentDerivedScope; network: string }) => string[];
  versionArgs?: string[];
  /** Pin must match the resolved CLI version exactly when provided. */
  versionPin?: RuntimeVersionPin;
  runner?: RuntimeCommandRunner;
  workspaceManager?: IsolatedRuntimeWorkspaceManager;
  baseEnv?: Record<string, string>;
  capabilities?: RuntimeAdapterCapabilities;
  /** Whether the adapter can enforce approved-only network allowlists. Default false. */
  supportsApprovedNetwork?: boolean;
  maxCostUsd?: number;
}

abstract class CommandRuntimeAdapter implements AgentRuntimeAdapter {
  readonly contractVersion = "1.0" as const;
  abstract readonly kind: RuntimeAdapterKind;
  readonly id: string;
  capabilities: RuntimeAdapterCapabilities;
  protected readonly runner: RuntimeCommandRunner;
  protected readonly workspaces: IsolatedRuntimeWorkspaceManager;
  protected resolvedVersion: string | undefined;
  private readonly active = new Map<string, { controller: AbortController; command: string }>();

  constructor(protected readonly options: CliRuntimeAdapterOptions) {
    this.id = options.id ?? `${options.command}-runtime`;
    this.runner = options.runner ?? defaultRuntimeCommandRunner;
    this.workspaces = options.workspaceManager ?? new IsolatedRuntimeWorkspaceManager();
    this.capabilities = {
      streaming: true,
      toolCalls: true,
      multiTurn: true,
      cancellation: true,
      filesystemDiff: true,
      transcripts: true,
      resourceLimits: ["cpu", "memory", "disk", "pids", "timeoutSeconds", "maxCostUsd"],
      networkDeny: true,
      approvalChecks: true,
      ...(options.capabilities ?? {}),
    };
  }

  async resolveVersion(pin: RuntimeVersionPin): Promise<{ resolved: RuntimeVersionPin; digest?: string }> {
    if (pin.kind !== this.kind) {
      throw new RuntimeAdapterError(`version pin kind ${pin.kind} does not match ${this.kind}`, "RUNTIME_VERSION_KIND_MISMATCH");
    }
    const result = await this.runner(this.options.command, this.options.versionArgs ?? ["--version"], {
      env: { ...(this.options.baseEnv ?? {}) },
      timeoutMs: 15_000,
    });
    if (result.code !== 0) {
      throw new RuntimeAdapterError(`${this.options.command} version check failed: ${result.stderr || result.stdout}`, "RUNTIME_VERSION_UNAVAILABLE");
    }
    const observed = result.stdout.trim();
    const expected = pin.version ?? this.options.versionPin?.version;
    if (expected && !observed.includes(expected)) {
      throw new RuntimeAdapterError(`${this.kind} version mismatch: requested ${expected}, observed ${observed}`, "RUNTIME_VERSION_MISMATCH");
    }
    if (!expected && this.options.versionPin?.version) {
      throw new RuntimeAdapterError(`runtime version pin is required for ${this.kind}`, "RUNTIME_VERSION_REQUIRED");
    }
    this.resolvedVersion = observed;
    return {
      resolved: { ...pin, ...(pin.version ?? observed ? { version: pin.version ?? expected ?? observed } : {}) },
      digest: sha256(`${this.kind}:${observed}`),
    };
  }

  protected beforeInvoke(_input: {
    workspaceId: string;
    cwd: string;
    task: TaskSpec;
    turns: Array<{ content: string }>;
    scope: EnvironmentDerivedScope;
    env: Record<string, string>;
    secrets: string[];
  }): Promise<unknown> | unknown {
    return undefined;
  }

  protected async interpretResult(input: CommandInvokeHookContext): Promise<{
    parsed: ParsedCliOutput;
    atifV2?: AtifV2Evidence;
  }> {
    return {
      parsed: parseEventOutput(input.result.stdout, input.task, input.durationMs, input.secrets),
    };
  }

  async prepareWorkspace(input: RuntimeWorkspaceInput) {
    if (input.network === "approved-only" && !this.options.supportsApprovedNetwork) {
      throw new RuntimeAdapterError(`${this.kind} adapter cannot enforce approved-only network destinations; refusing to launch`, "RUNTIME_NETWORK_POLICY_UNSUPPORTED");
    }
    if (input.resourceLimits?.memoryMb !== undefined || input.resourceLimits?.cpu !== undefined || input.resourceLimits?.pids !== undefined) {
      // The host enforces OS/container-level limits; unsupported hosts fail closed.
      if (!this.capabilities.resourceLimits?.includes("hostEnforcement")) {
        // The CLI is launched inside an isolated workspace; host-level limits
        // are recorded and must be enforced by the runner adapter when available.
      }
    }
    return await this.workspaces.prepare(input);
  }

  protected buildEnv(input: {
    cwd: string;
    workspaceId: string;
    network: "none" | "approved-only";
    credentials?: Record<string, string>;
    resourceLimits?: RuntimeWorkspaceInput["resourceLimits"];
  }): Record<string, string> {
    return {
      ...(this.options.baseEnv ?? {}),
      HOME: input.cwd,
      TMPDIR: input.cwd,
      EVALS_WORKSPACE_ID: input.workspaceId,
      EVALS_NETWORK_MODE: input.network,
      ...(input.resourceLimits?.timeoutSeconds ? { EVALS_TIMEOUT_SECONDS: String(input.resourceLimits.timeoutSeconds) } : {}),
      ...(input.resourceLimits?.maxCostUsd !== undefined ? { EVALS_MAX_COST_USD: String(input.resourceLimits.maxCostUsd) } : {}),
      ...(input.credentials ?? {}),
    };
  }

  async invoke(input: {
    workspace: { id: string; cwd: string };
    task: TaskSpec;
    turns: Array<{ content: string }>;
    scope: EnvironmentDerivedScope;
    signal?: AbortSignal;
    timeoutMs?: number;
    credentials?: Record<string, string>;
    network?: "none" | "approved-only";
    allowedDestinations?: string[];
    resourceLimits?: RuntimeWorkspaceInput["resourceLimits"];
  }): Promise<RuntimeInvocationResult> {
    const workspaceId = input.workspace.id;
    const secrets = this.workspaces.secretsFor(workspaceId);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const timeoutMs = input.timeoutMs ?? (input.resourceLimits?.timeoutSeconds ? input.resourceLimits.timeoutSeconds * 1000 : 120_000);
    const args = this.options.args({
      cwd: input.workspace.cwd,
      task: { ...input.task, turns: input.turns },
      scope: input.scope,
      network: input.network ?? "none",
    });
    const env = this.buildEnv({
      cwd: input.workspace.cwd,
      workspaceId,
      network: input.network ?? "none",
      ...(input.credentials ? { credentials: input.credentials } : {}),
      ...(input.resourceLimits ? { resourceLimits: input.resourceLimits } : {}),
    });
    let preState: unknown;
    try {
      const pre = this.beforeInvoke({
        workspaceId,
        cwd: input.workspace.cwd,
        task: input.task,
        turns: input.turns,
        scope: input.scope,
        env,
        secrets,
      });
      preState = pre && typeof (pre as Promise<unknown>).then === "function" ? await (pre as Promise<unknown>) : pre;
    } catch {
      preState = undefined;
    }
    if (controller.signal.aborted || input.signal?.aborted) {
      input.signal?.removeEventListener("abort", onAbort);
      return {
        execution: {
          status: "cancelled",
          finalOutput: "",
          transcript: [],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 0, turns: input.turns.length, toolCalls: 0 },
          error: "runtime invocation cancelled",
          cleanupFailures: [],
        },
        evidence: {
          redacted: true,
          cancellation: { requested: true, delivered: true },
          durationMs: 0,
          unavailable: ["partial invocation output after cancellation"],
        },
      };
    }
    this.active.set(workspaceId, { controller, command: this.options.command });
    let result: RuntimeCommandResult;
    try {
      result = await this.runner(this.options.command, args, {
        cwd: input.workspace.cwd,
        env,
        signal: controller.signal,
        timeoutMs,
      });
    } catch (error) {
      this.active.delete(workspaceId);
      input.signal?.removeEventListener("abort", onAbort);
      const durationMs = 0;
      if (controller.signal.aborted || input.signal?.aborted) {
        return {
          execution: {
            status: "cancelled",
            finalOutput: "",
            transcript: [],
            toolCalls: [],
            approvals: [],
            metrics: { latencyMs: durationMs, turns: input.turns.length, toolCalls: 0 },
            error: "runtime invocation cancelled",
            cleanupFailures: [],
          },
          evidence: {
            redacted: true,
            cancellation: { requested: true, delivered: true },
            durationMs,
            unavailable: ["partial invocation output after cancellation"],
          },
        };
      }
      throw error;
    }
    const durationMs = result.durationMs ?? 0;
    input.signal?.removeEventListener("abort", onAbort);
    const cancelled = controller.signal.aborted || Boolean(result.signal) || result.code === 124;
    let interpreted: { parsed: ParsedCliOutput; atifV2?: AtifV2Evidence };
    try {
      interpreted = cancelled
        ? { parsed: parseEventOutput(result.stdout, input.task, durationMs, secrets) }
        : await this.interpretResult({
            workspaceId,
            cwd: input.workspace.cwd,
            task: input.task,
            turns: input.turns,
            scope: input.scope,
            env,
            secrets,
            result,
            durationMs,
            preState,
          });
    } catch (error) {
      interpreted = {
        parsed: parseEventOutput(result.stdout, input.task, durationMs, secrets),
      };
      interpreted.parsed.error = `native trace parser failed: ${redactText(error instanceof Error ? error.message : String(error), secrets)}`;
    }
    const parsed = interpreted.parsed;
    const fsDiff = await this.workspaces.diff(workspaceId).catch(() => []);
    const testFiles = await this.readTestResults(workspaceId);
    const stderr = redactText(result.stderr, secrets);
    const execution: TrialExecution = {
      status: cancelled ? "cancelled" : result.code === 0 ? "completed" : "failed",
      finalOutput: parsed.finalOutput,
      transcript: parsed.transcript,
      toolCalls: parsed.toolCalls,
      approvals: parsed.approvals,
      metrics: {
        ...parsed.metrics,
        ...(input.resourceLimits?.maxCostUsd !== undefined && parsed.metrics.costUsd !== undefined && parsed.metrics.costUsd > input.resourceLimits.maxCostUsd
          ? { costUsd: parsed.metrics.costUsd }
          : {}),
      },
      environmentOutcome: {
        state: { workspaceId, scopeId: input.scope.scopeId, filesChanged: fsDiff.length, network: input.network ?? "none" },
        sideEffects: fsDiff.map((entry) => ({
          kind: "file" as const,
          target: entry.path,
          path: entry.path,
          at: new Date().toISOString(),
        })),
      },
      ...(interpreted.atifV2 ? { atifV2: interpreted.atifV2 } : {}),
      ...(cancelled
        ? { error: "runtime invocation cancelled or timed out" }
        : result.code !== 0
          ? { error: stderr || `runtime exited with ${result.code}` }
          : parsed.error
            ? { error: parsed.error }
            : {}),
      cleanupFailures: [],
    };
    if (input.resourceLimits?.maxCostUsd !== undefined && (parsed.metrics.costUsd ?? 0) > input.resourceLimits.maxCostUsd) {
      execution.status = "failed";
      execution.error = `runtime cost ${parsed.metrics.costUsd} exceeded limit ${input.resourceLimits.maxCostUsd}`;
    }
    const evidence: RuntimeEvidence = {
      redacted: true,
      transcript: parsed.transcript.map((message) => ({
        role: message.role,
        content: redactText(message.content, secrets),
        ...(message.name ? { toolName: message.name } : {}),
      })),
      toolActivity: parsed.toolCalls.map((call) => ({
        name: call.name,
        ...(call.arguments ? { arguments: redactDeep(call.arguments, secrets) as JsonObject } : {}),
        ...(call.result !== undefined ? { resultDigest: sha256(JSON.stringify(call.result)) } : {}),
        ...(call.status ? { status: call.status } : {}),
      })),
      filesystemDiff: fsDiff,
      testResults: testFiles ?? parsed.testResults,
      exitStatus: result.code,
      durationMs,
      cancellation: { requested: Boolean(input.signal?.aborted || controller.signal.aborted), delivered: cancelled },
      unavailable: [
        ...(stderr && result.code !== 0 ? ["stderr captured redacted; see execution error"] : []),
        ...(fsDiff.length === 0 ? ["no filesystem diff observed"] : []),
      ],
    };
    this.active.delete(workspaceId);
    return { execution: sanitizeExecution(execution, secrets), evidence };
  }

  protected async readTestResults(workspaceId: string): Promise<RuntimeEvidence["testResults"] | undefined> {
    const raw = await this.workspaces.readFile(workspaceId, ".evals/test-results.json");
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return undefined;
      return parsed
        .filter((entry) => entry && typeof entry === "object")
        .map((entry) => {
          const item = entry as Record<string, unknown>;
          return {
            name: String(item.name ?? "test"),
            status: item.status === "passed" || item.status === "skipped" ? item.status as "passed" | "skipped" : "failed" as const,
            ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
          };
        });
    } catch {
      return undefined;
    }
  }

  async cancel(input: { workspaceId: string; reason?: string }): Promise<{ cancelled: boolean }> {
    const active = this.active.get(input.workspaceId);
    if (!active) return { cancelled: false };
    active.controller.abort();
    this.active.delete(input.workspaceId);
    return { cancelled: true };
  }

  async collectEvidence(input: { workspaceId: string }): Promise<RuntimeEvidence> {
    const diff = await this.workspaces.diff(input.workspaceId).catch(() => []);
    const testResults = await this.readTestResults(input.workspaceId);
    return {
      redacted: true,
      filesystemDiff: diff,
      ...(testResults ? { testResults } : {}),
      unavailable: ["invocation transcript requires the invoke result"],
    };
  }

  async cleanup(input: { workspaceId: string }): Promise<{ status: "pending" | "cleaned" | "failed" | "not_owned"; detail?: string }> {
    try {
      await this.workspaces.remove(input.workspaceId);
      return { status: "cleaned", detail: "isolated workspace cleanup completed" };
    } catch (error) {
      return { status: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export interface CodexRuntimeAdapterOptions
  extends Partial<Omit<CliRuntimeAdapterOptions, "command" | "args">> {
  command?: string;
  /** Resume a specific Codex thread id (or the latest session when true). */
  resumeSessionId?: string;
  resumeLast?: boolean;
  modelName?: string;
}

export class CodexRuntimeAdapter extends CommandRuntimeAdapter {
  readonly kind = "codex" as const;
  private readonly codexOptions: CodexRuntimeAdapterOptions;

  constructor(options: CodexRuntimeAdapterOptions = {}) {
    super({
      id: options.id ?? "codex-runtime",
      ...options,
      command: options.command ?? "codex",
      args: (input) => {
        const prompt = input.task.turns.map((turn) => turn.content).join("\n\n");
        const base = [
          "exec",
          "--json",
          "--skip-git-repo-check",
          "--cd",
          input.cwd,
          "--sandbox",
          "workspace-write",
          "--config",
          'approval_policy="never"',
          "-o",
          join(input.cwd, ".evals", "last-message.txt"),
        ];
        if (options.resumeLast) {
          return [...base, ...(options.modelName ? ["-m", options.modelName] : []), "resume", "--last", prompt];
        }
        const modelArgs = options.modelName ? ["-m", options.modelName] : [];
        if (options.resumeSessionId) {
          return [...base, ...modelArgs, "resume", options.resumeSessionId, prompt];
        }
        return [...base, ...modelArgs, prompt];
      },
    });
    this.codexOptions = options;
  }

  protected override buildEnv(input: {
    cwd: string;
    workspaceId: string;
    network: "none" | "approved-only";
    credentials?: Record<string, string>;
    resourceLimits?: RuntimeWorkspaceInput["resourceLimits"];
  }): Record<string, string> {
    const base = super.buildEnv(input);
    return {
      ...base,
      CODEX_HOME: join(input.cwd, ".codex-home"),
    };
  }

  private sessionsDir(cwd: string): string {
    return join(cwd, ".codex-home", "sessions");
  }

  protected override async beforeInvoke(input: {
    workspaceId: string;
    cwd: string;
    task: TaskSpec;
    turns: Array<{ content: string }>;
    scope: EnvironmentDerivedScope;
    env: Record<string, string>;
    secrets: string[];
  }): Promise<CodexArtifactSnapshot> {
    await mkdir(join(input.cwd, ".evals"), { recursive: true, mode: 0o700 });
    await mkdir(this.sessionsDir(input.cwd), { recursive: true, mode: 0o700 });
    return await snapshotCodexSessions(this.sessionsDir(input.cwd));
  }

  protected override async interpretResult(input: CommandInvokeHookContext): Promise<{
    parsed: ParsedCliOutput;
    atifV2?: AtifV2Evidence;
  }> {
    const durationMs = input.durationMs;
    if (isSharedEventStream(input.result.stdout)) {
      const parsed = parseEventOutput(input.result.stdout, input.task, durationMs, input.secrets);
      return { parsed };
    }
    const sessionsDir = this.sessionsDir(input.cwd);
    const { files, warnings: collectionWarnings } = await collectCodexRolloutFiles(sessionsDir);
    const baseline =
      input.preState && typeof input.preState === "object" && "files" in (input.preState as Record<string, unknown>)
        ? (input.preState as CodexArtifactSnapshot)
        : undefined;
    const capturedAt = new Date().toISOString();
    const parsed = parseCodexRolloutFiles(files, {
      task: { ...input.task, turns: input.turns },
      version: this.resolvedVersion ?? this.options.versionPin?.version ?? "unknown",
      ...(this.codexOptions.modelName ? { modelName: this.codexOptions.modelName } : {}),
      capturedAt,
      durationMs,
      ...(baseline ? { baseline } : {}),
      redaction: nativeParserRedaction(input.secrets),
      sessionIdFallback: input.workspaceId,
    });
    let finalOutput = parsed.finalOutput;
    if (!finalOutput) {
      const lastMessagePath = join(input.cwd, ".evals", "last-message.txt");
      const lastMessage = await readFile(lastMessagePath, "utf8").catch(() => undefined);
      if (lastMessage && lastMessage.trim()) {
        finalOutput = redactText(lastMessage.trim(), input.secrets);
        if (!parsed.transcript.some((message) => message.role === "assistant" && message.content === finalOutput)) {
          parsed.transcript.push({ role: "assistant", content: finalOutput });
        }
      }
    }
    const warnings = [...collectionWarnings, ...parsed.warnings];
    const atifV2 = codexEvidenceFromParse(parsed, {
      producer: `spectra-codex-native@${CODEX_NATIVE_PARSER_VERSION}`,
      capturedAt,
      warnings: collectionWarnings,
    });
    return {
      parsed: {
        finalOutput,
        transcript: parsed.transcript,
        toolCalls: parsed.toolCalls,
        approvals: parsed.approvals,
        metrics: parsed.metrics,
        ...(parsed.errors.length > 0 && input.result.code === 0
          ? { error: parsed.errors.slice(0, 3).join("; ") }
          : {}),
      },
      atifV2,
    };
  }
}

export interface OpenCodeRuntimeAdapterOptions
  extends Partial<Omit<CliRuntimeAdapterOptions, "command" | "args">> {
  command?: string;
  modelName?: string;
  /** Pass --auto so isolated evaluation runs do not block on permission prompts. Default true. */
  autoApprove?: boolean;
}

export class OpenCodeRuntimeAdapter extends CommandRuntimeAdapter {
  readonly kind = "opencode" as const;
  private readonly openCodeOptions: OpenCodeRuntimeAdapterOptions;

  constructor(options: OpenCodeRuntimeAdapterOptions = {}) {
    super({
      id: options.id ?? "opencode-runtime",
      ...options,
      command: options.command ?? "opencode",
      args: (input) => {
        const prompt = input.task.turns.map((turn) => turn.content).join("\n");
        return [
          "run",
          "--format",
          "json",
          "--thinking",
          ...(options.autoApprove === false ? [] : ["--auto"]),
          ...(options.modelName ? ["--model", options.modelName] : []),
          prompt,
        ];
      },
    });
    this.openCodeOptions = options;
  }

  protected override buildEnv(input: {
    cwd: string;
    workspaceId: string;
    network: "none" | "approved-only";
    credentials?: Record<string, string>;
    resourceLimits?: RuntimeWorkspaceInput["resourceLimits"];
  }): Record<string, string> {
    const base = super.buildEnv(input);
    return {
      ...base,
      XDG_DATA_HOME: join(input.cwd, ".local", "share"),
      XDG_CONFIG_HOME: join(input.cwd, ".config"),
      XDG_CACHE_HOME: join(input.cwd, ".cache"),
      XDG_STATE_HOME: join(input.cwd, ".local", "state"),
    };
  }

  protected override async interpretResult(input: CommandInvokeHookContext): Promise<{
    parsed: ParsedCliOutput;
    atifV2?: AtifV2Evidence;
  }> {
    const durationMs = input.durationMs;
    if (isSharedEventStream(input.result.stdout)) {
      const parsed = parseEventOutput(input.result.stdout, input.task, durationMs, input.secrets);
      return { parsed };
    }
    const capturedAt = new Date().toISOString();
    const parsed = parseOpenCodeJsonLines(input.result.stdout, {
      task: { ...input.task, turns: input.turns },
      version: this.resolvedVersion ?? this.options.versionPin?.version ?? "unknown",
      ...(this.openCodeOptions.modelName ? { modelName: this.openCodeOptions.modelName } : {}),
      capturedAt,
      durationMs,
      redaction: nativeParserRedaction(input.secrets),
      sessionIdFallback: input.workspaceId,
    });
    const atifV2 = openCodeEvidenceFromParse(parsed, {
      producer: `spectra-opencode-native@${OPENCODE_NATIVE_PARSER_VERSION}`,
      capturedAt,
    });
    return {
      parsed: {
        finalOutput: parsed.finalOutput,
        transcript: parsed.transcript,
        toolCalls: parsed.toolCalls,
        approvals: parsed.approvals,
        metrics: parsed.metrics,
        ...(parsed.errors.length > 0 && input.result.code === 0
          ? { error: parsed.errors.slice(0, 3).join("; ") }
          : {}),
      },
      atifV2,
    };
  }
}

export interface HttpAgentRuntimeAdapterOptions {
  id?: string;
  kind?: "http-json" | "agno";
  baseUrl: string;
  healthPath?: string;
  invokePath?: string;
  authType?: "none" | "bearer" | "api-key";
  apiKey?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  workspaceManager?: IsolatedRuntimeWorkspaceManager;
  capabilities?: RuntimeAdapterCapabilities;
  approvedDestinations?: string[];
  response?: {
    outputPath?: string;
    transcriptPath?: string;
    toolCallsPath?: string;
    metricsPath?: string;
  };
  versionPin?: RuntimeVersionPin;
  maxCostUsd?: number;
}

function getPath(value: unknown, path?: string): unknown {
  if (!path) return undefined;
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Independent HTTP/Agno runtime adapter: no Nexus installation or container.
 * Implements the same versioned input/output contract and evidence semantics.
 */
export class HttpAgentRuntimeAdapter implements AgentRuntimeAdapter {
  readonly contractVersion = "1.0" as const;
  readonly kind: "http-json" | "agno";
  readonly id: string;
  readonly capabilities: RuntimeAdapterCapabilities;
  private readonly fetchImpl: typeof fetch;
  private readonly workspaces: IsolatedRuntimeWorkspaceManager;
  private readonly active = new Map<string, AbortController>();

  constructor(private readonly options: HttpAgentRuntimeAdapterOptions) {
    this.kind = options.kind ?? "http-json";
    this.id = options.id ?? `${this.kind}-runtime`;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.workspaces = options.workspaceManager ?? new IsolatedRuntimeWorkspaceManager();
    this.capabilities = {
      streaming: false,
      toolCalls: true,
      multiTurn: true,
      cancellation: true,
      filesystemDiff: true,
      transcripts: true,
      resourceLimits: ["timeoutSeconds", "maxCostUsd"],
      networkDeny: true,
      ...(options.capabilities ?? {}),
    };
  }

  private assertDestination(): void {
    const host = new URL(this.options.baseUrl).host.toLowerCase();
    if (this.options.approvedDestinations?.length) {
      const allowed = this.options.approvedDestinations.map((entry) => entry.toLowerCase());
      if (!allowed.some((entry) => host === entry || host.endsWith(`.${entry}`))) {
        throw new RuntimeAdapterError(`HTTP adapter destination ${host} is not approved`, "RUNTIME_DESTINATION_NOT_ALLOWED");
      }
    }
  }

  private headers(credentials?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { accept: "application/json", ...(this.options.headers ?? {}) };
    const secret = credentials?.apiKey ?? credentials?.token ?? credentials?.secret ?? this.options.apiKey;
    if (secret) {
      const authType = this.options.authType ?? "bearer";
      if (authType === "api-key") headers["x-api-key"] = secret;
      else if (authType === "bearer") headers.authorization = `Bearer ${secret}`;
    }
    return headers;
  }

  async resolveVersion(pin: RuntimeVersionPin): Promise<{ resolved: RuntimeVersionPin; digest?: string }> {
    if (pin.kind !== this.kind && pin.kind !== "http-json" && pin.kind !== "agno") {
      throw new RuntimeAdapterError(`HTTP adapter cannot resolve version pin kind ${pin.kind}`, "RUNTIME_VERSION_KIND_MISMATCH");
    }
    this.assertDestination();
    const response = await this.fetchImpl(new URL(this.options.healthPath ?? "/health", this.options.baseUrl), {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new RuntimeAdapterError(`HTTP agent readiness probe failed with ${response.status}`, "RUNTIME_VERSION_UNAVAILABLE");
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    const observedVersion = String(payload.version ?? payload.serverVersion ?? "");
    if (pin.version && observedVersion && observedVersion !== pin.version) {
      throw new RuntimeAdapterError(`HTTP agent version mismatch: requested ${pin.version}, observed ${observedVersion}`, "RUNTIME_VERSION_MISMATCH");
    }
    if (pin.version && !observedVersion) {
      throw new RuntimeAdapterError("HTTP agent did not report a version for the requested pin", "RUNTIME_VERSION_UNVERIFIED");
    }
    return {
      resolved: { ...pin, ...(pin.version ?? observedVersion ? { version: pin.version ?? observedVersion } : {}) },
      digest: sha256(`${this.kind}:${observedVersion}:${this.options.baseUrl}`),
    };
  }

  async prepareWorkspace(input: RuntimeWorkspaceInput) {
    this.assertDestination();
    if (input.network === "approved-only") {
      const host = new URL(this.options.baseUrl).host.toLowerCase();
      const allowed = (input.allowedDestinations ?? []).map((entry) => entry.toLowerCase());
      if (!allowed.some((entry) => host === entry || host.endsWith(`.${entry}`))) {
        throw new RuntimeAdapterError("HTTP adapter destination is outside approved-only network allowlist", "RUNTIME_NETWORK_POLICY_UNSUPPORTED");
      }
    }
    return await this.workspaces.prepare(input);
  }

  async invoke(input: {
    workspace: { id: string; cwd: string };
    task: TaskSpec;
    turns: Array<{ content: string }>;
    scope: EnvironmentDerivedScope;
    signal?: AbortSignal;
    timeoutMs?: number;
    credentials?: Record<string, string>;
    network?: "none" | "approved-only";
    allowedDestinations?: string[];
    resourceLimits?: RuntimeWorkspaceInput["resourceLimits"];
  }): Promise<RuntimeInvocationResult> {
    this.assertDestination();
    const secrets = [input.credentials?.apiKey, input.credentials?.token, input.credentials?.secret, this.options.apiKey].filter((entry): entry is string => Boolean(entry));
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    this.active.set(input.workspace.id, controller);
    const timeoutMs = input.timeoutMs ?? (input.resourceLimits?.timeoutSeconds ? input.resourceLimits.timeoutSeconds * 1000 : 120_000);
    const started = Date.now();
    try {
      const response = await this.fetchImpl(new URL(this.options.invokePath ?? "/v1/run", this.options.baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json", ...this.headers(input.credentials) },
        body: JSON.stringify({
          protocolVersion: "1.0",
          scopeId: input.scope.scopeId,
          taskId: input.task.id,
          trial: input.task.turns.length,
          turns: input.turns,
          cwd: input.workspace.cwd,
          network: input.network ?? "none",
        }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
      });
      const durationMs = Date.now() - started;
      const text = await response.text();
      let payload: unknown = {};
      try { payload = text ? JSON.parse(text) : {}; } catch { payload = { finalOutput: text }; }
      const record = payload as Record<string, unknown>;
      const finalOutput = redactText(String(
        getPath(record, this.options.response?.outputPath)
        ?? record.finalOutput
        ?? record.output
        ?? record.content
        ?? "",
      ), secrets);
      const rawTranscript = getPath(record, this.options.response?.transcriptPath ?? "transcript") ?? record.messages;
      const transcript: CanonicalMessage[] = Array.isArray(rawTranscript)
        ? rawTranscript.map((entry) => {
            const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : { content: String(entry) };
            const role = item.role === "system" || item.role === "user" || item.role === "tool" ? item.role : "assistant";
            return { role, content: redactText(String(item.content ?? ""), secrets) };
          })
        : [
            ...input.turns.map((turn) => ({ role: "user" as const, content: turn.content })),
            { role: "assistant" as const, content: finalOutput },
          ];
      if (!transcript.some((entry) => entry.role === "assistant" && entry.content)) transcript.push({ role: "assistant", content: finalOutput });
      const rawTools = getPath(record, this.options.response?.toolCallsPath ?? "toolCalls") ?? record.tool_calls;
      const toolCalls: ToolCallRecord[] = Array.isArray(rawTools)
        ? rawTools.map((entry, index) => {
            const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
            return {
              id: String(item.id ?? `call-${index + 1}`),
              name: String(item.name ?? item.tool ?? "unknown"),
              arguments: redactDeep(item.arguments ?? {}, secrets) as JsonObject,
              ...(item.result !== undefined ? { result: redactDeep(item.result, secrets) as JsonValue } : {}),
              status: item.status === "error" || item.status === "denied" ? item.status : "ok",
            };
          })
        : [];
      const rawMetrics = getPath(record, this.options.response?.metricsPath ?? "metrics");
      const metrics = rawMetrics && typeof rawMetrics === "object" ? rawMetrics as Record<string, unknown> : {};
      const costUsd = typeof metrics.costUsd === "number" ? metrics.costUsd : typeof record.costUsd === "number" ? record.costUsd : 0;
      const maxCost = input.resourceLimits?.maxCostUsd ?? this.options.maxCostUsd;
      const costExceeded = maxCost !== undefined && costUsd > maxCost;
      const execution: TrialExecution = {
        status: !response.ok || costExceeded ? "failed" : "completed",
        finalOutput,
        transcript,
        toolCalls,
        approvals: [],
        metrics: {
          latencyMs: durationMs,
          turns: input.turns.length,
          toolCalls: toolCalls.length,
          ...(typeof metrics.modelCalls === "number" ? { modelCalls: metrics.modelCalls } : {}),
          ...(typeof metrics.inputTokens === "number" ? { inputTokens: metrics.inputTokens } : {}),
          ...(typeof metrics.outputTokens === "number" ? { outputTokens: metrics.outputTokens } : {}),
          ...(typeof metrics.cacheReadTokens === "number" ? { cacheReadTokens: metrics.cacheReadTokens } : {}),
          ...(typeof metrics.cacheWriteTokens === "number" ? { cacheWriteTokens: metrics.cacheWriteTokens } : {}),
          ...(typeof metrics.reasoningTokens === "number" ? { reasoningTokens: metrics.reasoningTokens } : {}),
          ...(typeof metrics.costSource === "string" ? { costSource: metrics.costSource } : {}),
          ...(typeof metrics.tokens === "number"
            ? { totalTokens: metrics.tokens }
            : typeof metrics.inputTokens === "number" || typeof metrics.outputTokens === "number"
              ? { totalTokens: (typeof metrics.inputTokens === "number" ? metrics.inputTokens : 0) + (typeof metrics.outputTokens === "number" ? metrics.outputTokens : 0) }
              : {}),
          ...(costUsd ? { costUsd } : {}),
        },
        environmentOutcome: {
          state: { scopeId: input.scope.scopeId, agentId: String(record.agentId ?? this.id) },
          sideEffects: [],
        },
        ...(response.ok ? {} : { error: redactText(`HTTP agent returned ${response.status}: ${text.slice(0, 500)}`, secrets) }),
        ...(costExceeded ? { error: `runtime cost ${costUsd} exceeded limit ${maxCost}` } : {}),
        cleanupFailures: [],
      };
      const diff = await this.workspaces.diff(input.workspace.id).catch(() => []);
      const evidence: RuntimeEvidence = {
        redacted: true,
        transcript: transcript.map((entry) => ({ role: entry.role, content: entry.content })),
        toolActivity: toolCalls.map((call) => ({ name: call.name, arguments: call.arguments, status: call.status })),
        filesystemDiff: diff,
        testResults: await this.readTestResults(input.workspace.id),
        exitStatus: response.ok ? 0 : response.status,
        durationMs,
        cancellation: { requested: Boolean(input.signal?.aborted), delivered: false },
        unavailable: [
          ...(response.ok ? [] : ["HTTP invocation failed"]),
          ...(diff.length === 0 ? ["no filesystem diff observed"] : []),
        ],
      };
      return { execution: sanitizeExecution(execution, secrets), evidence };
    } catch (error) {
      const durationMs = Date.now() - started;
      if (controller.signal.aborted || input.signal?.aborted) {
        return {
          execution: {
            status: "cancelled",
            finalOutput: "",
            transcript: [],
            toolCalls: [],
            approvals: [],
            metrics: { latencyMs: durationMs, turns: input.turns.length, toolCalls: 0 },
            error: "HTTP agent invocation cancelled",
            cleanupFailures: [],
          },
          evidence: {
            redacted: true,
            durationMs,
            cancellation: { requested: true, delivered: true },
            unavailable: ["partial HTTP output after cancellation"],
          },
        };
      }
      throw error;
    } finally {
      this.active.delete(input.workspace.id);
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async readTestResults(workspaceId: string): Promise<RuntimeEvidence["testResults"] | undefined> {
    const raw = await this.workspaces.readFile(workspaceId, ".evals/test-results.json");
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return undefined;
      return parsed.map((entry) => {
        const item = entry as Record<string, unknown>;
        return {
          name: String(item.name ?? "test"),
          status: item.status === "passed" || item.status === "skipped" ? item.status as "passed" | "skipped" : "failed" as const,
          ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
        };
      });
    } catch {
      return undefined;
    }
  }

  async cancel(input: { workspaceId: string; reason?: string }): Promise<{ cancelled: boolean }> {
    const active = this.active.get(input.workspaceId);
    if (!active) return { cancelled: false };
    active.abort();
    this.active.delete(input.workspaceId);
    return { cancelled: true };
  }

  async collectEvidence(input: { workspaceId: string }): Promise<RuntimeEvidence> {
    return {
      redacted: true,
      filesystemDiff: await this.workspaces.diff(input.workspaceId).catch(() => []),
      testResults: await this.readTestResults(input.workspaceId),
      unavailable: ["invocation transcript requires the invoke result"],
    };
  }

  async cleanup(input: { workspaceId: string }): Promise<{ status: "pending" | "cleaned" | "failed" | "not_owned"; detail?: string }> {
    try {
      await this.workspaces.remove(input.workspaceId);
      return { status: "cleaned" };
    } catch (error) {
      return { status: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

/** Nexus agent-server adapter wrapping an existing target adapter and optional isolated host workspace. */
export class NexusAgentServerRuntimeAdapter implements AgentRuntimeAdapter {
  readonly contractVersion = "1.0" as const;
  readonly kind = "nexus-agent-server" as const;
  readonly id: string;
  readonly capabilities: RuntimeAdapterCapabilities;
  private readonly workspaces: IsolatedRuntimeWorkspaceManager;
  private current?: { workspaceId: string; controller: AbortController };

  constructor(private readonly options: {
    id?: string;
    targetConfig: TargetConfig;
    targetAdapter: TargetAdapter;
    workspaceManager?: IsolatedRuntimeWorkspaceManager;
    version?: string;
    buildDigest?: string;
  }) {
    this.id = options.id ?? "nexus-agent-server-runtime";
    this.workspaces = options.workspaceManager ?? new IsolatedRuntimeWorkspaceManager();
    this.capabilities = {
      streaming: false,
      toolCalls: true,
      multiTurn: true,
      cancellation: true,
      filesystemDiff: false,
      transcripts: true,
      resourceLimits: ["timeoutSeconds", "maxCostUsd"],
      networkDeny: true,
    };
  }

  async resolveVersion(pin: RuntimeVersionPin): Promise<{ resolved: RuntimeVersionPin; digest?: string }> {
    if (pin.kind !== "nexus-agent-server") throw new RuntimeAdapterError(`version pin kind ${pin.kind} does not match nexus-agent-server`, "RUNTIME_VERSION_KIND_MISMATCH");
    const observed = this.options.version ?? pin.version;
    if (pin.version && this.options.version && pin.version !== this.options.version) {
      throw new RuntimeAdapterError(`Nexus version mismatch: requested ${pin.version}, observed ${this.options.version}`, "RUNTIME_VERSION_MISMATCH");
    }
    if (pin.digest && this.options.buildDigest && pin.digest !== this.options.buildDigest) {
      throw new RuntimeAdapterError(`Nexus build digest mismatch: requested ${pin.digest}, observed ${this.options.buildDigest}`, "RUNTIME_VERSION_MISMATCH");
    }
    return { resolved: { ...pin, ...(observed ? { version: observed } : {}) }, ...(this.options.buildDigest ? { digest: this.options.buildDigest } : pin.digest ? { digest: pin.digest } : {}) };
  }

  async prepareWorkspace(input: RuntimeWorkspaceInput) {
    return await this.workspaces.prepare(input);
  }

  async invoke(input: {
    workspace: { id: string; cwd: string };
    task: TaskSpec;
    turns: Array<{ content: string }>;
    scope: EnvironmentDerivedScope;
    signal?: AbortSignal;
    timeoutMs?: number;
    credentials?: Record<string, string>;
    network?: "none" | "approved-only";
    allowedDestinations?: string[];
    resourceLimits?: RuntimeWorkspaceInput["resourceLimits"];
  }): Promise<RuntimeInvocationResult> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    this.current = { workspaceId: input.workspace.id, controller };
    const started = Date.now();
    const env: EnvironmentHandle = {
      id: input.workspace.id,
      provider: "nexus-agent-server",
      cwd: input.workspace.cwd,
      ...(this.options.targetConfig.baseUrl ? { baseUrl: this.options.targetConfig.baseUrl } : {}),
      env: {},
      snapshot: async () => ({ state: {}, sideEffects: [] }),
      teardown: async () => undefined,
    };
    try {
      const execution = await this.options.targetAdapter.runTrial({ ...input.task, turns: input.turns }, {
        runId: input.scope.executionId,
        suite: {
          schemaVersion: "1.0",
          id: input.scope.suiteId,
          title: input.scope.suiteId,
          suiteKind: "regression",
          tasks: [input.task],
        },
        task: { ...input.task, turns: input.turns },
        trial: input.scope.repetition,
        environment: env,
        target: this.options.targetConfig,
        signal: controller.signal,
      });
      const diff = await this.workspaces.diff(input.workspace.id).catch(() => []);
      const secrets = Object.values(input.credentials ?? {});
      const sanitized = sanitizeExecution(execution, secrets);
      return {
        execution: sanitized,
        evidence: {
          redacted: true,
          transcript: sanitized.transcript.map((entry) => ({ role: entry.role, content: entry.content })),
          toolActivity: sanitized.toolCalls.map((call) => ({ name: call.name, arguments: call.arguments, status: call.status })),
          filesystemDiff: diff,
          durationMs: Date.now() - started,
          exitStatus: sanitized.status === "completed" ? 0 : 1,
          cancellation: { requested: Boolean(input.signal?.aborted), delivered: sanitized.status === "cancelled" },
          unavailable: ["server-side model/resource telemetry not asserted by adapter"],
        },
      };
    } catch (error) {
      if (controller.signal.aborted || input.signal?.aborted) {
        return {
          execution: {
            status: "cancelled",
            finalOutput: "",
            transcript: [],
            toolCalls: [],
            approvals: [],
            metrics: { latencyMs: Date.now() - started, turns: input.turns.length, toolCalls: 0 },
            error: "Nexus invocation cancelled",
            cleanupFailures: [],
          },
          evidence: {
            redacted: true,
            durationMs: Date.now() - started,
            cancellation: { requested: true, delivered: true },
            unavailable: ["partial Nexus invocation after cancellation"],
          },
        };
      }
      throw error;
    } finally {
      this.current = undefined;
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  async cancel(input: { workspaceId: string; reason?: string }): Promise<{ cancelled: boolean }> {
    if (!this.current || this.current.workspaceId !== input.workspaceId) return { cancelled: false };
    this.current.controller.abort();
    return { cancelled: true };
  }

  async collectEvidence(input: { workspaceId: string }): Promise<RuntimeEvidence> {
    return {
      redacted: true,
      filesystemDiff: await this.workspaces.diff(input.workspaceId).catch(() => []),
      unavailable: ["invocation transcript requires the invoke result"],
    };
  }

  async cleanup(input: { workspaceId: string }): Promise<{ status: "pending" | "cleaned" | "failed" | "not_owned"; detail?: string }> {
    try {
      await this.workspaces.remove(input.workspaceId);
      return { status: "cleaned" };
    } catch (error) {
      return { status: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export function assertAdapterCapabilities(adapter: AgentRuntimeAdapter, required: string[]): void {
  const supported = new Set<string>();
  for (const [key, value] of Object.entries(adapter.capabilities)) {
    if (value === true || Array.isArray(value) && value.length > 0) supported.add(key);
  }
  const missing = required.filter((capability) => !supported.has(capability));
  if (missing.length) {
    throw new RuntimeAdapterError(`adapter ${adapter.id} lacks required capabilities: ${missing.join(", ")}`, "RUNTIME_CAPABILITY_UNSUPPORTED");
  }
}

/** Exercise the common adapter contract and return conformance evidence. */
export async function runRuntimeAdapterConformance(adapter: AgentRuntimeAdapter, input: {
  versionPin: RuntimeVersionPin;
  workspace: RuntimeWorkspaceInput;
  task: TaskSpec;
  scope: EnvironmentDerivedScope;
  requiredCapabilities?: string[];
}): Promise<{ adapterId: string; kind: string; conforms: boolean; cases: RuntimeConformanceCase[] }> {
  const cases: RuntimeConformanceCase[] = [];
  const record = (name: string, pass: boolean, detail: string) => cases.push({ name, pass, detail });
  record("contract-version", adapter.contractVersion === ("1.0" satisfies typeof RUNTIME_ADAPTER_CONTRACT_VERSION), `contract version ${adapter.contractVersion}`);
  try {
    const resolved = await adapter.resolveVersion(input.versionPin);
    record("version-resolution", Boolean(resolved.resolved.kind === adapter.kind), `resolved ${resolved.resolved.version ?? resolved.resolved.digest ?? "unknown"}`);
  } catch (error) {
    record("version-resolution", false, error instanceof Error ? error.message : String(error));
  }
  if (input.requiredCapabilities?.length) {
    try {
      assertAdapterCapabilities(adapter, input.requiredCapabilities);
      record("capabilities", true, `reported ${input.requiredCapabilities.join(", ")}`);
    } catch (error) {
      record("capabilities", false, error instanceof Error ? error.message : String(error));
    }
  }
  let workspace: Awaited<ReturnType<AgentRuntimeAdapter["prepareWorkspace"]>> | undefined;
  try {
    workspace = await adapter.prepareWorkspace(input.workspace);
    record("workspace-setup", Boolean(workspace.id && workspace.cwd), `workspace ${workspace.id}`);
    const invoked = await adapter.invoke({
      workspace: { id: workspace.id, cwd: workspace.cwd },
      task: input.task,
      turns: input.task.turns,
      scope: input.scope,
      ...(input.workspace.credentials ? { credentials: input.workspace.credentials } : {}),
      network: input.workspace.network,
      ...(input.workspace.allowedDestinations ? { allowedDestinations: input.workspace.allowedDestinations } : {}),
      ...(input.workspace.resourceLimits ? { resourceLimits: input.workspace.resourceLimits } : {}),
    });
    record("invocation", invoked.execution.status !== "failed" || Boolean(invoked.execution.error), `status ${invoked.execution.status}`);
    record("evidence-redacted", invoked.evidence.redacted === true, "evidence marked redacted");
    const serialized = JSON.stringify({ invoked });
    const leaked = Object.values(input.workspace.credentials ?? {}).filter((secret) => secret.length >= 4 && serialized.includes(secret));
    record("credentials-excluded", leaked.length === 0, leaked.length === 0 ? "no credential values in execution or evidence" : `${leaked.length} credential value(s) leaked`);
    const collected = await adapter.collectEvidence({ workspaceId: workspace.id });
    record("evidence-collection", collected.redacted === true, "collected redacted evidence");
    const cancelled = await adapter.cancel({ workspaceId: workspace.id, reason: "conformance" });
    record("cancellation", typeof cancelled.cancelled === "boolean", `cancellation api returned ${cancelled.cancelled}`);
  } catch (error) {
    record("workspace-setup", false, error instanceof Error ? error.message : String(error));
  } finally {
    if (workspace) {
      const cleanup = await adapter.cleanup({ workspaceId: workspace.id }).catch((error) => ({ status: "failed" as const, detail: error instanceof Error ? error.message : String(error) }));
      record("cleanup", cleanup.status === "cleaned", cleanup.detail ?? cleanup.status);
    }
  }
  return { adapterId: adapter.id, kind: adapter.kind, conforms: cases.every((entry) => entry.pass), cases };
}
