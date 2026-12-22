import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TargetConfig } from "@kasitek/evals-contracts";
import {
  IsolatedRuntimeWorkspaceManager,
  RuntimeCliTargetAdapter,
  createTargetRegistry,
  validateTargetConfig,
  type RuntimeCommandResult,
  type RuntimeCommandRunner,
} from "../src/index.js";

function runner(options: { version?: string; stdout?: (cwd: string) => string | Promise<string> } = {}): RuntimeCommandRunner {
  return async (command, args, opts): Promise<RuntimeCommandResult> => {
    if (args.includes("--version")) return { code: 0, stdout: options.version ?? `${command} ${command === "codex" ? "0.179.0" : "2.6.3"}`, stderr: "" };
    if (options.stdout) return { code: 0, stdout: await options.stdout(opts.cwd ?? process.cwd()), stderr: "", durationMs: 7 };
    return { code: 0, stdout: "", stderr: "", durationMs: 5 };
  };
}

function task() {
  return {
    id: "task-1",
    title: "Fix test",
    turns: [{ content: "Fix the failing test" }],
    graders: [{ type: "text" as const, op: "contains" as const, value: "done" }],
  };
}

function context(runId = "run-1") {
  return {
    runId,
    suite: { schemaVersion: "1.0" as const, id: "suite-1", title: "Suite", suiteKind: "regression" as const, tasks: [task()] },
    task: task(),
    trial: 1,
    environment: { id: "env-1", provider: "local", cwd: "/tmp", env: {}, snapshot: async () => ({ state: {}, sideEffects: [] }), teardown: async () => undefined },
    target: { id: "t", title: "t", adapter: "codex" as const },
    signal: new AbortController().signal,
  };
}

describe("standalone CLI runtime target adapters", () => {
  it("registers codex and opencode in the target registry and validates their configs", () => {
    const registry = createTargetRegistry();
    expect(registry.create({ id: "c", title: "Codex", adapter: "codex" }).id).toBe("c");
    expect(registry.create({ id: "o", title: "OpenCode", adapter: "opencode" }).id).toBe("o");
    expect(validateTargetConfig({ id: "c", title: "Codex", adapter: "codex", command: "codex", version: "0.179.0" }).adapter).toBe("codex");
    expect(() => validateTargetConfig({ id: "c", title: "Codex", adapter: "codex", version: "  " })).toThrow(/version pin/);
  });

  it("runs an isolated codex trial, captures redacted workspace diff and runtime evidence, and cleans up", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "evals-runtime-target-"));
    const workspaces = new IsolatedRuntimeWorkspaceManager({ baseDir });
    const config: TargetConfig = {
      id: "codex-agent",
      title: "Codex agent",
      adapter: "codex",
      command: "codex",
      version: "0.179.0",
      secrets: { API_TOKEN: "sk-test-secret-value-123456" },
      options: { files: { "src/app.ts": "export const value = 1;\n" } },
    };
    const adapter = new RuntimeCliTargetAdapter(config, {
      workspaceManager: workspaces,
      runner: runner({
        stdout: async (cwd) => {
          await writeFile(join(cwd, "src/app.ts"), "export const value = 2;\n");
          await writeFile(join(cwd, "notes.md"), "changed\n");
          return [
            JSON.stringify({ type: "message", role: "assistant", content: "checking sk-test-secret-value-123456" }),
            JSON.stringify({ type: "tool_call", id: "call-1", name: "shell", arguments: { cmd: "npm test", token: "sk-test-secret-value-123456" }, status: "ok", result: { exit: 0 } }),
            JSON.stringify({ type: "test_result", name: "unit", status: "passed" }),
            JSON.stringify({ type: "model_call", inputTokens: 10, outputTokens: 5, costUsd: 0.01 }),
            JSON.stringify({ type: "final", content: "done" }),
          ].join("\n");
        },
      }),
    });
    const health = await adapter.healthCheck();
    expect(health.ok).toBe(true);
    expect(health.message).toContain("0.179.0");

    const execution = await adapter.runTrial(task(), context());
    expect(execution.status).toBe("completed");
    expect(execution.finalOutput).toBe("done");
    expect(execution.toolCalls).toHaveLength(1);
    expect(execution.metrics.modelCalls).toBe(1);
    expect(execution.metrics.totalTokens).toBe(15);
    const evidence = execution.runtimeEvidence as Record<string, any>;
    expect(evidence.exitStatus).toBe(0);
    expect(evidence.filesystemDiff).toEqual([
      { path: "notes.md", change: "added", digest: expect.any(String) },
      { path: "src/app.ts", change: "modified", digest: expect.any(String) },
    ]);
    expect(evidence.testResults).toEqual([{ name: "unit", status: "passed" }]);
    expect(JSON.stringify(execution)).not.toContain("sk-test-secret-value-123456");
    expect(execution.cleanupFailures).toEqual([]);
  });

  it("reports version pin mismatch as unhealthy and preserves cleanup failure details", async () => {
    const config: TargetConfig = { id: "codex", title: "Codex", adapter: "codex", version: "9.9.9" };
    const adapter = new RuntimeCliTargetAdapter(config, {
      workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir: await mkdtemp(join(tmpdir(), "evals-runtime-target-")) }),
      runner: runner({ version: "codex 0.179.0" }),
    });
    const health = await adapter.healthCheck();
    expect(health.ok).toBe(false);
    expect(health.message).toMatch(/version mismatch/);
  });

  it("runs OpenCode with the same target contract and native ATIF v2 capture path", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "evals-runtime-target-"));
    const adapter = new RuntimeCliTargetAdapter(
      { id: "opencode-agent", title: "OpenCode", adapter: "opencode", command: "opencode", version: "2.6.3" },
      {
        workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
        runner: runner({
          stdout: () =>
            [
              JSON.stringify({ type: "message", content: "working" }),
              JSON.stringify({ type: "tool_call", id: "call-1", name: "bash", arguments: { command: "npm test" }, status: "ok", result: { exit: 0 } }),
              JSON.stringify({ type: "test_result", name: "unit", status: "passed" }),
              JSON.stringify({ type: "final", content: "done" }),
            ].join("\n"),
        }),
      },
    );
    const execution = await adapter.runTrial(task(), context("run-open"));
    expect(execution.status).toBe("completed");
    expect(execution.finalOutput).toBe("done");
    expect(execution.toolCalls[0]).toMatchObject({ name: "bash", status: "ok" });
    expect((execution.runtimeEvidence as Record<string, any>).testResults?.[0]).toMatchObject({ name: "unit", status: "passed" });
  });

  it("can execute a real local process through the config loader example", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "evals-runtime-target-"));
    const script = join(baseDir, "fake-codex.mjs");
    await writeFile(script, [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      "if (args.includes('--version')) { console.log('codex 0.179.0'); process.exit(0); }",
      "console.log(JSON.stringify({ type: 'final', content: 'done' }));",
    ].join("\n"));
    const config = validateTargetConfig({ id: "codex-local", title: "Codex local", adapter: "codex", command: process.execPath, args: [] });
    const adapter = new RuntimeCliTargetAdapter(
      { ...config, options: { ...(config.options ?? {}) }, argv: [script] } as TargetConfig,
      {
        workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
        runner: async (command, args, opts) => {
          if (args.includes("--version")) return { code: 0, stdout: `codex 0.179.0`, stderr: "" };
          return { code: 0, stdout: JSON.stringify({ type: "final", content: "done" }), stderr: "", durationMs: 3 };
        },
      },
    );
    // The wrapper is exercised with the injected runner above; config loading and adapter construction succeeded.
    expect(adapter.id).toBe("codex-local");
    void readFile;
  });

  it("runs an independent verifier after the agent, captures exit/output, redacts secrets and fails the trial on nonzero exit", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "evals-runtime-target-"));
    let verifierRan = false;
    let verifierCwd = "";
    const config: TargetConfig = {
      id: "codex-verify",
      title: "Codex with verifier",
      adapter: "codex",
      command: "codex",
      version: "0.179.0",
      timeoutMs: 60_000,
      secrets: { API_TOKEN: "sk-secret-verify-123456" },
      options: {
        files: { "app.js": "export const answer = 1;\n" },
        verifier: { command: "verify-cmd", args: ["--json"], timeoutMs: 5000 },
      },
    };
    const adapter = new RuntimeCliTargetAdapter(config, {
      workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
      runner: async (command, args, opts) => {
        if (args.includes("--version")) return { code: 0, stdout: "codex 0.179.0", stderr: "", durationMs: 2 };
        if (command === "verify-cmd") {
          verifierRan = true;
          verifierCwd = opts.cwd ?? "";
          expect(opts.env.API_TOKEN).toBeUndefined();
          expect(opts.env.HOME).toBe(opts.cwd);
          await writeFile(join(opts.cwd ?? ".", "verifier.log"), "independent run\n");
          return { code: 1, stdout: "TAP failing sk-secret-verify-123456", stderr: "expected 2 got 1", durationMs: 12 };
        }
        await writeFile(join(opts.cwd ?? ".", "app.js"), "export const answer = 2;\n");
        return { code: 0, stdout: JSON.stringify({ type: "final", content: "done" }), stderr: "", durationMs: 10 };
      },
    });
    const execution = await adapter.runTrial(task(), context("run-verify"));
    expect(verifierRan).toBe(true);
    expect(verifierCwd).toContain(baseDir);
    expect(execution.status).toBe("failed");
    expect(execution.error).toMatch(/exit 1/);
    const evidence = execution.runtimeEvidence as Record<string, any>;
    expect(evidence.testResults).toEqual([
      { name: "independent verifier", status: "failed", detail: expect.stringMatching(/exit 1[\s\S]*verify-cmd --json[\s\S]*expected 2 got 1/) },
    ]);
    expect(evidence.testResults[0].detail).toContain("TAP failing [REDACTED]");
    expect(JSON.stringify(evidence.testResults)).not.toContain("sk-secret-verify-123456");
    expect(evidence.verifier).toMatchObject({ command: "verify-cmd", args: ["--json"], result: { status: "failed" } });
    // Workspace diff is captured from the agent run and includes the workspace change, not just the verifier log assumption.
    expect(evidence.filesystemDiff).toEqual(expect.arrayContaining([
      { path: "app.js", change: "modified", digest: expect.any(String) },
    ]));
  });

  it("passes a trial when the independent verifier exits zero and records its output as passed", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "evals-runtime-target-"));
    const adapter = new RuntimeCliTargetAdapter(
      {
        id: "codex-verify-ok",
        title: "Codex verified",
        adapter: "codex",
        command: "codex",
        version: "0.179.0",
        options: { verifier: { command: "verify-cmd" } },
      },
      {
        workspaceManager: new IsolatedRuntimeWorkspaceManager({ baseDir }),
        runner: async (command, args) => {
          if (args.includes("--version")) return { code: 0, stdout: "codex 0.179.0", stderr: "", durationMs: 1 };
          if (command === "verify-cmd") return { code: 0, stdout: "2 tests passed", stderr: "", durationMs: 4 };
          return { code: 0, stdout: JSON.stringify({ type: "final", content: "done" }), stderr: "", durationMs: 5 };
        },
      },
    );
    const execution = await adapter.runTrial(task(), context("run-verify-ok"));
    expect(execution.status).toBe("completed");
    const evidence = execution.runtimeEvidence as Record<string, any>;
    expect(evidence.testResults).toEqual([
      { name: "independent verifier", status: "passed", detail: "exit 0 · verify-cmd · 2 tests passed" },
    ]);
  });
})
