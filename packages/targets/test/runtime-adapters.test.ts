import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  EnvironmentDerivedScope,
  EnvironmentHandle,
  TargetAdapter,
  TargetConfig,
  TaskSpec,
  TrialContext,
} from "@kasitek/evals-contracts";
import { validateAtifV2Ndjson } from "@kasitek/evals-contracts";
import {
  CodexRuntimeAdapter,
  HttpAgentRuntimeAdapter,
  IsolatedRuntimeWorkspaceManager,
  NexusAgentServerRuntimeAdapter,
  OpenCodeRuntimeAdapter,
  RuntimeAdapterError,
  runRuntimeAdapterConformance,
  type RuntimeCommandResult,
  type RuntimeCommandRunner,
} from "../src/runtime-adapters.js";

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  }
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function scope(overrides: Partial<EnvironmentDerivedScope> = {}): EnvironmentDerivedScope {
  return {
    workspaceId: "ws-test",
    environmentId: "env-1",
    environmentRevision: 1,
    executionId: "exec-1",
    arm: "baseline",
    profileId: "profile-1",
    suiteId: "suite-1",
    caseId: "case-1",
    repetition: 1,
    scopeId: "a".repeat(64),
    namespace: "ws-test-env-1",
    labels: { "evals.scope": "a".repeat(64) },
    trialKey: "exec-1:baseline:profile-1:suite-1:case-1:r1",
    ...overrides,
  };
}

function task(id = "task-1"): TaskSpec {
  return {
    id,
    title: "Runtime adapter task",
    turns: [{ content: "Fix the failing test" }],
    graders: [{ type: "text", op: "contains", value: "done" }],
  } as TaskSpec;
}

function workspaceInput(overrides: Record<string, unknown> = {}) {
  return {
    scopeId: "a".repeat(64),
    taskId: "task-1",
    trial: 1,
    files: { "README.md": "baseline\n", "src/app.ts": "export const value = 1;\n" },
    cwd: "",
    network: "none" as const,
    resourceLimits: { timeoutSeconds: 30, maxCostUsd: 1 },
    credentials: { apiKey: "sk-test-secret-value-123456" },
    ...overrides,
  };
}

function makeCliRunner(options: {
  version?: string;
  stdout?: (args: string[], cwd: string) => Promise<string> | string;
  fail?: boolean;
} = {}): RuntimeCommandRunner {
  return async (command, args, opts): Promise<RuntimeCommandResult> => {
    if (args.includes("--version")) return { code: 0, stdout: options.version ?? `${command} ${command === "codex" ? "0.42.0" : "1.3.0"}`, stderr: "" };
    if (options.fail) return { code: 2, stdout: "", stderr: "agent crashed with sk-test-secret-value-123456" };
    if (options.stdout) {
      return { code: 0, stdout: await options.stdout(args, opts.cwd ?? process.cwd()), stderr: "", durationMs: 5 };
    }
    return { code: 0, stdout: "", stderr: "", durationMs: 5 };
  };
}

describe("CLI runtime adapters (Codex and OpenCode)", () => {
  it("passes conformance for Codex with isolated workspace, redaction, evidence and cleanup", async () => {
    const baseDir = await tempDir("evals-rt-codex-");
    const workspaces = new IsolatedRuntimeWorkspaceManager({ baseDir });
    const adapter = new CodexRuntimeAdapter({
      versionPin: { kind: "codex", version: "0.42.0" },
      runner: makeCliRunner({
        stdout: async (_args, cwd) => {
          await writeFile(join(cwd, "src/app.ts"), "export const value = 2;\n");
          await writeFile(join(cwd, "notes.md"), "changed by agent\n");
          return [
            JSON.stringify({ type: "message", role: "assistant", content: "working with sk-test-secret-value-123456" }),
            JSON.stringify({ type: "tool_call", name: "shell", arguments: { cmd: "npm test", token: "sk-test-secret-value-123456" }, result: { ok: true } }),
            JSON.stringify({ type: "approval", toolName: "shell", decision: "approved" }),
            JSON.stringify({ type: "final", content: "done" }),
          ].join("\n");
        },
      }),
      workspaceManager: workspaces,
    });
    const result = await runRuntimeAdapterConformance(adapter, {
      versionPin: { kind: "codex", version: "0.42.0" },
      workspace: workspaceInput(),
      task: task(),
      scope: scope(),
      requiredCapabilities: ["toolCalls", "cancellation"],
    });
    expect(result.conforms).toBe(true);
    expect(result.cases.every((entry) => entry.pass)).toBe(true);
    expect(result.kind).toBe("codex");

    // The invocation itself produces structured normalized results and redacted evidence.
    const workspace = await adapter.prepareWorkspace(workspaceInput());
    const invoked = await adapter.invoke({
      workspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      credentials: { apiKey: "sk-test-secret-value-123456" },
      network: "none",
    });
    expect(invoked.execution.status).toBe("completed");
    expect(invoked.execution.finalOutput).toBe("done");
    expect(invoked.execution.toolCalls).toHaveLength(1);
    expect(invoked.execution.toolCalls[0]).toMatchObject({ name: "shell", status: "ok" });
    expect(invoked.execution.approvals[0]?.decision).toBe("approved");
    const diff = invoked.evidence.filesystemDiff ?? [];
    expect(diff.map((entry) => `${entry.change}:${entry.path}`)).toEqual(["added:notes.md", "modified:src/app.ts"]);
    const serialized = JSON.stringify(invoked);
    expect(serialized).not.toContain("sk-test-secret-value-123456");
    expect(invoked.evidence.redacted).toBe(true);
    expect(invoked.evidence.transcript?.map((entry) => entry.role)).toEqual(["user", "assistant", "assistant"]);
    await adapter.cleanup({ workspaceId: workspace.id });
    await expect(readFile(join(workspace.cwd, "notes.md"), "utf8")).rejects.toThrow();
  });

  it("passes conformance for OpenCode and produces identical grading/evidence semantics", async () => {
    const baseDir = await tempDir("evals-rt-opencode-");
    const workspaces = new IsolatedRuntimeWorkspaceManager({ baseDir });
    const eventOutput = [
      JSON.stringify({ type: "message", content: "checking" }),
      JSON.stringify({ type: "tool_call", id: "call-1", name: "bash", arguments: { command: "npm test" }, status: "ok", result: { exit: 0 } }),
      JSON.stringify({ type: "test_result", name: "unit", status: "passed" }),
      JSON.stringify({ type: "model_call", inputTokens: 10, outputTokens: 5, costUsd: 0.1 }),
      JSON.stringify({ type: "final", content: "done" }),
    ].join("\n");
    const opencode = new OpenCodeRuntimeAdapter({
      versionPin: { kind: "opencode", version: "1.3.0" },
      runner: makeCliRunner({ version: "opencode 1.3.0", stdout: async () => eventOutput }),
      workspaceManager: workspaces,
    });
    const codex = new CodexRuntimeAdapter({
      versionPin: { kind: "codex", version: "0.42.0" },
      runner: makeCliRunner({ version: "codex 0.42.0", stdout: async () => eventOutput }),
      workspaceManager: workspaces,
    });
    const openResult = await opencode.invoke({
      workspace: await opencode.prepareWorkspace(workspaceInput()),
      task: task(),
      turns: task().turns,
      scope: scope(),
      network: "none",
    });
    const codexResult = await codex.invoke({
      workspace: await codex.prepareWorkspace(workspaceInput()),
      task: task(),
      turns: task().turns,
      scope: scope(),
      network: "none",
    });
    expect(openResult.execution.status).toBe("completed");
    expect(openResult.execution.finalOutput).toBe("done");
    // Identical grading inputs and evidence semantics across runtimes.
    expect(openResult.execution.finalOutput).toBe(codexResult.execution.finalOutput);
    expect(openResult.execution.toolCalls).toEqual(codexResult.execution.toolCalls);
    expect(openResult.evidence.testResults).toEqual(codexResult.evidence.testResults);
    expect(openResult.evidence.filesystemDiff).toEqual(codexResult.evidence.filesystemDiff);
    expect(openResult.execution.metrics.costUsd).toBeCloseTo(0.1);
    expect(openResult.execution.metrics.totalTokens).toBe(15);
    const conformance = await runRuntimeAdapterConformance(opencode, {
      versionPin: { kind: "opencode", version: "1.3.0" },
      workspace: workspaceInput(),
      task: task(),
      scope: scope(),
    });
    expect(conformance.conforms).toBe(true);
  });

  it("fails closed on version mismatch, unsupported network policy, unsafe paths and cancellation", async () => {
    const baseDir = await tempDir("evals-rt-fail-");
    const codex = new CodexRuntimeAdapter({
      versionPin: { kind: "codex", version: "1.0.0" },
      runner: makeCliRunner({ version: "codex 0.42.0" }),
      workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
    });
    await expect(codex.resolveVersion({ kind: "codex", version: "1.0.0" }))
      .rejects.toMatchObject({ code: "RUNTIME_VERSION_MISMATCH" });
    await expect(codex.resolveVersion({ kind: "opencode", version: "1.0.0" }))
      .rejects.toMatchObject({ code: "RUNTIME_VERSION_KIND_MISMATCH" });
    await expect(codex.prepareWorkspace(workspaceInput({ network: "approved-only", allowedDestinations: ["api.example.test"] })))
      .rejects.toMatchObject({ code: "RUNTIME_NETWORK_POLICY_UNSUPPORTED" });
    await expect(codex.prepareWorkspace(workspaceInput({ files: { "../escape.txt": "nope" } })))
      .rejects.toMatchObject({ code: "RUNTIME_WORKSPACE_PATH_UNSAFE" });

    // Cancellation aborts an in-flight command and reports redacted evidence.
    let aborted = false;
    const slowRunner: RuntimeCommandRunner = async (command, args, opts) => {
      if (args.includes("--version")) return { code: 0, stdout: `${command} 1.0.0`, stderr: "" };
      return await new Promise<RuntimeCommandResult>((resolve) => {
        opts.signal?.addEventListener("abort", () => {
          aborted = true;
          resolve({ code: 1, stdout: "", stderr: "cancelled", signal: "SIGTERM", durationMs: 3 });
        }, { once: true });
      });
    };
    const cancellable = new OpenCodeRuntimeAdapter({
      versionPin: { kind: "opencode", version: "1.0.0" },
      runner: slowRunner,
      workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
    });
    const workspace = await cancellable.prepareWorkspace(workspaceInput());
    const controller = new AbortController();
    const promise = cancellable.invoke({
      workspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      network: "none",
      signal: controller.signal,
    });
    controller.abort();
    const cancelled = await promise;
    expect(aborted).toBe(true);
    expect(cancelled.execution.status).toBe("cancelled");
    expect(cancelled.evidence.cancellation).toEqual({ requested: true, delivered: true });
    expect(cancelled.execution.error).toContain("cancelled");
  });

  it("captures native Codex rollout files, snapshot deltas and ATIF v2 evidence through the adapter", async () => {
    const fixtures = join(import.meta.dirname, "fixtures/codex");
    const freshText = await readFile(join(fixtures, "codex-0.179-fresh.jsonl"), "utf8");
    const resumedText = await readFile(join(fixtures, "codex-0.179-resumed-full.jsonl"), "utf8");
    const baseDir = await tempDir("evals-rt-codex-native-");
    const workspaces = new IsolatedRuntimeWorkspaceManager({ baseDir });
    let observedEnv: Record<string, string> | undefined;
    let observedArgs: string[] = [];
    const adapter = new CodexRuntimeAdapter({
      versionPin: { kind: "codex", version: "0.179.0" },
      runner: makeCliRunner({
        version: "codex-cli 0.179.0",
        stdout: async (args, cwd) => {
          observedArgs = args;
          observedEnv = cwd ? { cwd } : undefined;
          const rolloutDir = join(cwd, ".codex-home", "sessions", "2026", "12", "21");
          await mkdir(rolloutDir, { recursive: true });
          await writeFile(join(rolloutDir, "rollout-fresh.jsonl"), freshText, "utf8");
          await writeFile(join(cwd, ".evals", "last-message.txt"), "done", "utf8");
          return "";
        },
      }),
      workspaceManager: workspaces,
    });
    const resolved = await adapter.resolveVersion({ kind: "codex", version: "0.179.0" });
    expect(resolved.resolved.version).toBe("0.179.0");
    const workspace = await adapter.prepareWorkspace(workspaceInput());
    const invoked = await adapter.invoke({
      workspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      network: "none",
    });
    expect(observedArgs.slice(0, 4)).toEqual(["exec", "--json", "--skip-git-repo-check", "--cd"]);
    expect(observedArgs).toEqual(expect.arrayContaining(["--sandbox", "workspace-write", "--config", 'approval_policy="never"']));
    expect(invoked.execution.status).toBe("completed");
    expect(invoked.execution.finalOutput).toBe("done");
    expect(invoked.execution.metrics).toMatchObject({
      modelCalls: 2,
      toolCalls: 1,
      inputTokens: 230,
      outputTokens: 30,
      cacheReadTokens: 160,
      reasoningTokens: 5,
      totalTokens: 260,
    });
    expect(invoked.execution.atifV2?.source).toBe("native");
    expect(invoked.execution.atifV2?.producer).toContain("spectra-codex-native@");
    expect(invoked.execution.atifV2?.captureMode).toBe("post_run");
    expect(invoked.execution.atifV2?.coverage).toMatchObject({
      trajectory: "reported",
      model_calls: "reported",
      tokens: "reported",
    });
    for (const document of invoked.execution.atifV2?.runs[0]?.documents ?? []) {
      const validation = validateAtifV2Ndjson(document.ndjson);
      expect(validation.valid, JSON.stringify(validation.issues.slice(0, 5))).toBe(true);
    }
    expect(invoked.evidence.transcript?.map((entry) => entry.role)).toEqual(["user", "assistant", "assistant"]);
    expect(observedEnv?.cwd).toBe(workspace.cwd);

    // Seeded rollout baseline is snapshotted before launch; only appended usage is charged.
    const resumedWorkspace = await adapter.prepareWorkspace(
      workspaceInput({
        files: {
          ".codex-home/sessions/2026/12/21/rollout-fresh.jsonl": freshText,
        },
      }),
    );
    const resumedAdapter = new CodexRuntimeAdapter({
      versionPin: { kind: "codex", version: "0.179.0" },
      runner: makeCliRunner({
        version: "codex-cli 0.179.0",
        stdout: async (_args, cwd) => {
          await writeFile(
            join(cwd, ".codex-home", "sessions", "2026", "12", "21", "rollout-fresh.jsonl"),
            resumedText,
            "utf8",
          );
          return "";
        },
      }),
      workspaceManager: workspaces,
    });
    await resumedAdapter.resolveVersion({ kind: "codex", version: "0.179.0" });
    const resumed = await resumedAdapter.invoke({
      workspace: resumedWorkspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      network: "none",
    });
    expect(resumed.execution.status).toBe("completed");
    expect(resumed.execution.finalOutput).toBe("changelog updated");
    expect(resumed.execution.metrics).toMatchObject({
      modelCalls: 1,
      toolCalls: 0,
      inputTokens: 130,
      outputTokens: 10,
      totalTokens: 140,
    });
    expect(resumed.execution.transcript.map((message) => message.content)).toEqual([
      "Now update the changelog",
      "changelog updated",
    ]);
    expect(resumed.execution.atifV2?.coverage.tokens).toBe("reported");
    await adapter.cleanup({ workspaceId: workspace.id });
    await resumedAdapter.cleanup({ workspaceId: resumedWorkspace.id });
  });

  it("captures native OpenCode structured output with isolated state dirs and compatibility fixtures", async () => {
    const fixtureText = await readFile(
      join(import.meta.dirname, "fixtures/opencode/opencode-2.6.3-session.jsonl"),
      "utf8",
    );
    const baseDir = await tempDir("evals-rt-opencode-native-");
    const workspaces = new IsolatedRuntimeWorkspaceManager({ baseDir });
    let observedArgs: string[] = [];
    let observedEnv: Record<string, string> = {};
    const adapter = new OpenCodeRuntimeAdapter({
      versionPin: { kind: "opencode", version: "2.6.3" },
      runner: async (command, args, opts) => {
        if (args.includes("--version")) {
          return { code: 0, stdout: `${command} 2.6.3`, stderr: "" };
        }
        observedArgs = args;
        observedEnv = opts.env;
        return { code: 0, stdout: fixtureText, stderr: "", durationMs: 12 };
      },
      workspaceManager: workspaces,
    });
    const resolved = await adapter.resolveVersion({ kind: "opencode", version: "2.6.3" });
    expect(resolved.resolved.version).toBe("2.6.3");
    const workspace = await adapter.prepareWorkspace(workspaceInput());
    const invoked = await adapter.invoke({
      workspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      network: "none",
    });
    expect(observedArgs.slice(0, 4)).toEqual(["run", "--format", "json", "--thinking"]);
    expect(observedEnv.HOME).toBe(workspace.cwd);
    expect(observedEnv.XDG_DATA_HOME).toBe(join(workspace.cwd, ".local", "share"));
    expect(invoked.execution.status).toBe("completed");
    expect(invoked.execution.finalOutput).toBe("done");
    expect(invoked.execution.metrics).toMatchObject({
      modelCalls: 2,
      toolCalls: 2,
      inputTokens: 39,
      outputTokens: 11,
      totalTokens: 50,
      cacheReadTokens: 8,
      cacheWriteTokens: 1,
      reasoningTokens: 2,
      costUsd: 0.03,
    });
    expect(invoked.execution.atifV2?.source).toBe("native");
    expect(invoked.execution.atifV2?.producer).toContain("spectra-opencode-native@");
    expect(invoked.execution.atifV2?.coverage).toMatchObject({
      trajectory: "reported",
      model_calls: "reported",
      tools: "reported",
      tokens: "reported",
      cost: "reported",
      messages: "reported",
    });
    for (const document of invoked.execution.atifV2?.runs[0]?.documents ?? []) {
      const validation = validateAtifV2Ndjson(document.ndjson);
      expect(validation.valid, JSON.stringify(validation.issues.slice(0, 5))).toBe(true);
    }
    expect(invoked.evidence.transcript?.map((entry) => entry.role)).toEqual(["user", "assistant", "assistant"]);
    await adapter.cleanup({ workspaceId: workspace.id });
  });

  it("enforces cost limits, redacts failure stderr and cleans up workspaces across runs", async () => {
    const baseDir = await tempDir("evals-rt-cost-");
    const workspaces = new IsolatedRuntimeWorkspaceManager({ baseDir });
    const expensive = new CodexRuntimeAdapter({
      versionPin: { kind: "codex", version: "0.42.0" },
      runner: makeCliRunner({
        stdout: async () => [
          JSON.stringify({ type: "model_call", costUsd: 5 }),
          JSON.stringify({ type: "final", content: "done" }),
        ].join("\n"),
      }),
      workspaceManager: workspaces,
    });
    const ws = await expensive.prepareWorkspace(workspaceInput());
    const exceeded = await expensive.invoke({
      workspace: ws,
      task: task(),
      turns: task().turns,
      scope: scope(),
      resourceLimits: { maxCostUsd: 1 },
    });
    expect(exceeded.execution.status).toBe("failed");
    expect(exceeded.execution.error).toContain("exceeded limit");

    const failing = new CodexRuntimeAdapter({
      versionPin: { kind: "codex", version: "0.42.0" },
      runner: makeCliRunner({ fail: true }),
      workspaceManager: workspaces,
    });
    const ws2 = await failing.prepareWorkspace(workspaceInput());
    const failed = await failing.invoke({ workspace: ws2, task: task(), turns: task().turns, scope: scope() });
    expect(failed.execution.status).toBe("failed");
    expect(failed.execution.error).not.toContain("sk-test-secret-value-123456");
    const cleanup = await failing.cleanup({ workspaceId: ws2.id });
    expect(cleanup.status).toBe("cleaned");
    const second = await failing.cleanup({ workspaceId: ws2.id });
    expect(second.status).toBe("cleaned");
  });

  it("keeps workspaces isolated between concurrent trial scopes", async () => {
    const baseDir = await tempDir("evals-rt-iso-");
    const workspaces = new IsolatedRuntimeWorkspaceManager({ baseDir });
    const a = await workspaces.prepare(workspaceInput({ scopeId: "a".repeat(64), files: { "state.txt": "A" } }));
    const b = await workspaces.prepare(workspaceInput({ scopeId: "b".repeat(64), files: { "state.txt": "B" } }));
    expect(a.cwd).not.toBe(b.cwd);
    await writeFile(join(a.cwd, "state.txt"), "A-changed");
    expect(await readFile(join(b.cwd, "state.txt"), "utf8")).toBe("B");
    expect((await workspaces.diff(a.id)).map((entry) => entry.path)).toEqual(["state.txt"]);
    expect(await workspaces.diff(b.id)).toEqual([]);
    await a.cleanup();
    await b.cleanup();
  });
});

async function startHttpServer(handler: (request: { method: string; path: string; body: unknown }) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }): Promise<string> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = raw; }
    const result = await handler({ method: req.method ?? "GET", path: new URL(req.url ?? "/", "http://localhost").pathname, body });
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return `http://127.0.0.1:${address.port}`;
}

describe("independent HTTP/Agno runtime adapter", () => {
  it("runs the common contract against an independent HTTP agent service", async () => {
    const requests: Array<{ path: string; body: Record<string, unknown>; auth?: string }> = [];
    const baseUrl = await startHttpServer((req) => {
      requests.push({ path: req.path, body: req.body as Record<string, unknown> });
      if (req.path === "/health") return { status: 200, body: { version: "2.1.0", health: "ok" } };
      if (req.path === "/v1/run") {
        return {
          status: 200,
          body: {
            agentId: "agno-agent",
            finalOutput: "done with sk-test-secret-value-123456",
            transcript: [
              { role: "user", content: "Fix the failing test" },
              { role: "assistant", content: "done with sk-test-secret-value-123456" },
            ],
            tool_calls: [
              { id: "t1", name: "shell", arguments: { cmd: "npm test", token: "sk-test-secret-value-123456" }, result: { ok: true }, status: "ok" },
            ],
            metrics: { modelCalls: 1, inputTokens: 20, outputTokens: 10, costUsd: 0.25 },
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });
    const baseDir = await tempDir("evals-rt-http-");
    const adapter = new HttpAgentRuntimeAdapter({
      kind: "agno",
      baseUrl,
      approvedDestinations: [new URL(baseUrl).host],
      apiKey: "sk-test-secret-value-123456",
      authType: "bearer",
      workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
    });
    const conformance = await runRuntimeAdapterConformance(adapter, {
      versionPin: { kind: "agno", version: "2.1.0" },
      workspace: workspaceInput({ network: "approved-only", allowedDestinations: [new URL(baseUrl).host] }),
      task: task(),
      scope: scope(),
    });
    expect(conformance.conforms).toBe(true);
    const invokeRequest = requests.find((entry) => entry.path === "/v1/run");
    expect(invokeRequest?.body).toMatchObject({
      protocolVersion: "1.0",
      scopeId: "a".repeat(64),
      taskId: "task-1",
      network: "approved-only",
    });
    expect(Array.isArray(invokeRequest?.body.turns)).toBe(true);

    const workspace = await adapter.prepareWorkspace(workspaceInput({
      network: "approved-only",
      allowedDestinations: [new URL(baseUrl).host],
    }));
    const invoked = await adapter.invoke({
      workspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      credentials: { apiKey: "sk-test-secret-value-123456" },
      network: "approved-only",
      allowedDestinations: [new URL(baseUrl).host],
    });
    expect(invoked.execution.status).toBe("completed");
    expect(invoked.execution.finalOutput).toBe("done with [REDACTED]");
    expect(invoked.execution.toolCalls[0]?.name).toBe("shell");
    expect(invoked.evidence.redacted).toBe(true);
    const serialized = JSON.stringify(invoked);
    expect(serialized).not.toContain("sk-test-secret-value-123456");
    expect(invoked.execution.metrics.costUsd).toBe(0.25);
    expect(invoked.execution.metrics.totalTokens).toBe(30);
    const cleanup = await adapter.cleanup({ workspaceId: workspace.id });
    expect(cleanup.status).toBe("cleaned");
  });

  it("fails closed for unapproved destinations and unsupported network mode, enforces cost limits and cancellation", async () => {
    const baseDir = await tempDir("evals-rt-http2-");
    const baseUrl = await startHttpServer(async (req) => {
      if (req.path === "/health") return { status: 200, body: { version: "1.0.0" } };
      if (req.path === "/v1/run") {
        const body = req.body as Record<string, unknown>;
        if (body.turns && JSON.stringify(body.turns).includes("slow")) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return { status: 200, body: { finalOutput: "slow done" } };
        }
        return { status: 200, body: { finalOutput: "done", metrics: { costUsd: 4 } } };
      }
      return { status: 404, body: {} };
    });
    const host = new URL(baseUrl).host;
    const manager = new IsolatedRuntimeWorkspaceManager({ baseDir });
    const restricted = new HttpAgentRuntimeAdapter({
      baseUrl,
      approvedDestinations: ["other.example.test"],
      workspaceManager: manager,
    });
    await expect(restricted.resolveVersion({ kind: "http-json", version: "1.0.0" }))
      .rejects.toMatchObject({ code: "RUNTIME_DESTINATION_NOT_ALLOWED" });

    const adapter = new HttpAgentRuntimeAdapter({
      kind: "http-json",
      baseUrl,
      approvedDestinations: [host],
      workspaceManager: manager,
    });
    await expect(adapter.resolveVersion({ kind: "http-json", version: "9.9.9" }))
      .rejects.toMatchObject({ code: "RUNTIME_VERSION_MISMATCH" });
    await expect(adapter.prepareWorkspace(workspaceInput({
      network: "approved-only",
      allowedDestinations: ["other.example.test"],
    }))).rejects.toMatchObject({ code: "RUNTIME_NETWORK_POLICY_UNSUPPORTED" });

    const workspace = await adapter.prepareWorkspace(workspaceInput({ network: "approved-only", allowedDestinations: [host] }));
    const exceeded = await adapter.invoke({
      workspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      network: "approved-only",
      allowedDestinations: [host],
      resourceLimits: { maxCostUsd: 1 },
    });
    expect(exceeded.execution.status).toBe("failed");
    expect(exceeded.execution.error).toContain("exceeded limit");

    const controller = new AbortController();
    const slow = adapter.invoke({
      workspace,
      task: task(),
      turns: [{ content: "slow task" }],
      scope: scope(),
      network: "approved-only",
      allowedDestinations: [host],
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    const cancelled = await slow;
    expect(cancelled.execution.status).toBe("cancelled");
    expect(cancelled.evidence.cancellation).toEqual({ requested: true, delivered: true });
  });
});

describe("Nexus agent-server runtime adapter", () => {
  function fakeTargetAdapter(executionOverrides: Partial<Awaited<ReturnType<TargetAdapter["runTrial"]>>> = {}): TargetAdapter {
    return {
      id: "nexus-test-target",
      capabilities: { tools: true, streaming: false },
      async healthCheck() { return { ok: true, status: "ok" }; },
      async runTrial(_task: TaskSpec, context: TrialContext) {
        expect(context.environment.baseUrl).toBe("http://nexus.test");
        expect(context.signal).toBeInstanceOf(AbortSignal);
        return {
          status: "completed",
          finalOutput: "nexus done",
          transcript: [{ role: "assistant", content: "nexus done Bearer abcdef123456" }],
          toolCalls: [{ id: "1", name: "crm", arguments: { query: "leak sk-test-secret-value-123456" }, status: "ok" }],
          approvals: [],
          metrics: { latencyMs: 12, turns: 1, toolCalls: 1 },
          cleanupFailures: [],
          ...executionOverrides,
        };
      },
    };
  }

  const targetConfig: TargetConfig = {
    id: "nexus",
    kind: "agent-server",
    baseUrl: "http://nexus.test",
  } as TargetConfig;

  it("wraps Nexus target execution with the shared evidence contract and version/digest pin checks", async () => {
    const baseDir = await tempDir("evals-rt-nexus-");
    const adapter = new NexusAgentServerRuntimeAdapter({
      targetConfig,
      targetAdapter: fakeTargetAdapter(),
      workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
      version: "3.2.0",
      buildDigest: "sha256:fedcba9876543210",
    });
    const resolved = await adapter.resolveVersion({ kind: "nexus-agent-server", version: "3.2.0", digest: "sha256:fedcba9876543210" });
    expect(resolved.digest).toBe("sha256:fedcba9876543210");
    await expect(adapter.resolveVersion({ kind: "nexus-agent-server", version: "9.9.9" }))
      .rejects.toMatchObject({ code: "RUNTIME_VERSION_MISMATCH" });
    await expect(adapter.resolveVersion({ kind: "nexus-agent-server", digest: "sha256:0000000000000000" }))
      .rejects.toMatchObject({ code: "RUNTIME_VERSION_MISMATCH" });

    const workspace = await adapter.prepareWorkspace(workspaceInput());
    const invoked = await adapter.invoke({
      workspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      credentials: { apiKey: "sk-test-secret-value-123456" },
      network: "none",
    });
    expect(invoked.execution.status).toBe("completed");
    expect(invoked.execution.finalOutput).toBe("nexus done");
    expect(invoked.evidence.redacted).toBe(true);
    expect(invoked.evidence.transcript?.[0]?.content).toContain("[REDACTED]");
    expect(invoked.evidence.toolActivity?.[0]?.arguments).toEqual({ query: "leak [REDACTED]" });
    expect(invoked.evidence.unavailable?.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(invoked);
    expect(serialized).not.toContain("sk-test-secret-value-123456");
    expect(serialized).not.toContain("abcdef123456");
    expect(invoked.evidence.redacted).toBe(true);
    const conformance = await runRuntimeAdapterConformance(adapter, {
      versionPin: { kind: "nexus-agent-server", version: "3.2.0" },
      workspace: workspaceInput(),
      task: task(),
      scope: scope(),
    });
    expect(conformance.conforms).toBe(true);
  });

  it("cancels Nexus invocations and maps cancellation evidence", async () => {
    const baseDir = await tempDir("evals-rt-nexus-cancel-");
    const slowTarget: TargetAdapter = {
      ...fakeTargetAdapter(),
      async runTrial(_task, context) {
        return await new Promise((_resolve, reject) => {
          context.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    };
    const adapter = new NexusAgentServerRuntimeAdapter({
      targetConfig,
      targetAdapter: slowTarget,
      workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
    });
    const workspace = await adapter.prepareWorkspace(workspaceInput());
    const controller = new AbortController();
    const promise = adapter.invoke({
      workspace,
      task: task(),
      turns: task().turns,
      scope: scope(),
      network: "none",
      signal: controller.signal,
    });
    controller.abort();
    const result = await promise;
    expect(result.execution.status).toBe("cancelled");
    expect(result.evidence.cancellation).toEqual({ requested: true, delivered: true });
  });
});

describe("runtime adapter contract types", () => {
  it("exposes the versioned contract and rejects missing required capabilities", async () => {
    const baseDir = await tempDir("evals-rt-cap-");
    const adapter = new CodexRuntimeAdapter({
      versionPin: { kind: "codex", version: "0.42.0" },
      runner: makeCliRunner(),
      workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
    });
    expect(adapter.contractVersion).toBe("1.0");
    const result = await runRuntimeAdapterConformance(adapter, {
      versionPin: { kind: "codex", version: "0.42.0" },
      workspace: workspaceInput(),
      task: task(),
      scope: scope(),
      requiredCapabilities: ["nonexistentCapability"],
    });
    expect(result.conforms).toBe(false);
    expect(result.cases.find((entry) => entry.name === "capabilities")?.pass).toBe(false);
    expect((await adapter.cleanup({ workspaceId: "missing" })).status).toBe("cleaned");
  });
});
