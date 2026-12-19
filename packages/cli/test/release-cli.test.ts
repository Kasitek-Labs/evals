import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const logs: string[] = [];
const errors: string[] = [];
vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });

const dirs: string[] = [];
const previousResults = process.env.EVALS_RESULTS_DIR;

afterEach(async () => {
  logs.length = 0;
  errors.length = 0;
  if (previousResults === undefined) delete process.env.EVALS_RESULTS_DIR;
  else process.env.EVALS_RESULTS_DIR = previousResults;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "evals-cli-release-"));
  dirs.push(dir);
  process.env.EVALS_RESULTS_DIR = join(dir, "results");
  return dir;
}

function lastJson<T = unknown>(): T {
  const line = [...logs].reverse().find((entry) => entry.trim().startsWith("{"));
  if (!line) throw new Error(`no JSON output; logs=${logs.join("\n")} errors=${errors.join("\n")}`);
  return JSON.parse(line) as T;
}

function clearLogs(): void {
  logs.length = 0;
  errors.length = 0;
}

function profileInput(id: string, instructions: string) {
  return {
    schemaVersion: "1.0",
    id,
    title: id,
    agent: { name: id, instructions, model: { model: "test/model" } },
  };
}

describe("evals CLI release workflow", () => {
  it("creates/versions profiles and plans, runs baseline -> approve -> gate workflow", async () => {
    const dir = await tempDir();
    const db = join(dir, "evals.db");

    // Profile lifecycle.
    const p1 = join(dir, "profile-1.json");
    const p2 = join(dir, "profile-2.json");
    await writeFile(p1, JSON.stringify(profileInput("cli-agent", "Be concise.")), "utf8");
    await writeFile(p2, JSON.stringify(profileInput("cli-agent", "Use tools when needed.")), "utf8");

    expect(await main(["profile", "create", p1, "--suite", "cli-suite", "--tag", "critical", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { profile: { revision: number } } }>().data.profile.revision).toBe(1);

    clearLogs();
    expect(await main(["profile", "draft", "cli-agent", p2, "--base-revision", "1", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { baseRevision: number } }>().data.baseRevision).toBe(1);

    clearLogs();
    expect(await main(["profile", "publish", "cli-agent", "--note", "prompt update", "--db", db, "--json"])).toBe(0);
    const published = lastJson<{ data: { createdRevision: boolean; profile: { revision: number }; diff: { changes: Array<{ path: string }> } } }>();
    expect(published.data.createdRevision).toBe(true);
    expect(published.data.profile.revision).toBe(2);
    expect(published.data.diff.changes.map((change) => change.path)).toContain("agent.instructions");

    clearLogs();
    expect(await main(["profile", "diff", "cli-agent", "--from", "1", "--to", "2", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { changed: boolean } }>().data.changed).toBe(true);

    clearLogs();
    expect(await main(["profile", "restore", "cli-agent", "1", "--db", db, "--json"])).toBe(0);
    expect(await main(["profile", "publish", "cli-agent", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { profile: { revision: number } } }>().data.profile.revision).toBe(3);

    clearLogs();
    expect(await main(["profile", "lifecycle", "--db", db, "--json"])).toBe(0);
    const lifecycle = lastJson<{ data: { summaries: Array<{ profile: { id: string; revision: number }; lifecycle: { status: string }; suites: string[] }> } }>();
    const summary = lifecycle.data.summaries.find((entry) => entry.profile.id === "cli-agent");
    expect(summary?.profile.revision).toBe(3);
    expect(summary?.lifecycle.status).toBe("published");
    expect(summary?.suites).toEqual(["cli-suite"]);

    clearLogs();
    expect(await main(["profile", "archive", "cli-agent", "--reason", "done", "--db", db, "--json"])).toBe(0);
    clearLogs();
    expect(await main(["profile", "lifecycle", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { summaries: Array<{ profile: { id: string } }> } }>().data.summaries.some((entry) => entry.profile.id === "cli-agent")).toBe(false);
    expect(await main(["profile", "lifecycle", "--include-archived", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { summaries: Array<{ profile: { id: string } }> } }>().data.summaries.some((entry) => entry.profile.id === "cli-agent")).toBe(true);

    // Presets and plan validation/export/import/duplicate/archive.
    clearLogs();
    expect(await main(["plan", "presets", "--db", db, "--json"])).toBe(0);
    const presets = lastJson<{ data: { presets: Array<{ id: string }> } }>().data.presets.map((preset) => preset.id);
    expect(presets).toEqual(["quick-smoke", "full-release", "memory-runtime-tools", "model-change", "nightly"]);

    clearLogs();
    expect(await main(["plan", "create", "--preset", "quick-smoke", "--id", "cli-quick", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { record: { id: string; revision: number } } }>().data.record).toMatchObject({ id: "cli-quick", revision: 1 });

    const exported = join(dir, "plan.json");
    clearLogs();
    expect(await main(["plan", "export", "cli-quick", "--out", exported, "--db", db, "--json"])).toBe(0);
    expect(await main(["plan", "import", exported, "--db", db, "--json"])).toBe(0);
    expect(await main(["plan", "duplicate", "cli-quick", "cli-quick-copy", "--db", db, "--json"])).toBe(0);
    expect(await main(["plan", "archive", "cli-quick-copy", "--db", db, "--json"])).toBe(0);

    clearLogs();
    expect(await main(["plan", "validate", "cli-quick", "--db", db, "--json"])).toBe(0);
    const preview = lastJson<{ data: { preview: { ok: boolean; matrix: Array<{ jobId: string }>; warnings: Array<{ code: string }> } } }>().data.preview;
    expect(preview.ok).toBe(true);
    expect(preview.matrix.length).toBeGreaterThan(0);
    expect(preview.warnings.some((warning) => warning.code === "baseline_missing")).toBe(true);

    // Without an approved baseline, a run must be inconclusive (exit 3), not a pass.
    clearLogs();
    expect(await main(["plan", "run", "cli-quick", "--db", db, "--json"])).toBe(3);
    expect(lastJson<{ data: { execution: { gateVerdict: { verdict: string; reasons: Array<{ code: string }> } } } }>().data.execution.gateVerdict.verdict).toBe("inconclusive");

    // Produce candidate baseline runs from the fixture target, approve them, then run.
    clearLogs();
    expect(await main(["plan", "baseline", "cli-quick", "--db", db, "--json"])).toBe(0);
    const baseline = lastJson<{ data: { runs: Array<{ runId: string; scopeKey: string; summary: { passAt1: number } }> } }>().data;
    expect(baseline.runs.length).toBe(2);
    expect(baseline.runs.every((entry) => entry.summary.passAt1 === 1)).toBe(true);
    expect(baseline.runs.every((entry) => entry.scopeKey.startsWith("ws:local::subject:"))).toBe(true);

    clearLogs();
    expect(await main(["baseline", "resolve", baseline.runs[0]!.runId, "--db", db, "--json"])).toBe(3);
    expect(lastJson<{ data: { status: string } }>().data.status).toBe("missing");

    for (const entry of baseline.runs) {
      clearLogs();
      expect(await main(["baseline", "approve", entry.runId, "--actor", "cli-tester", "--reason", "initial known-good", "--db", db, "--json"])).toBe(0);
      expect(lastJson<{ data: { baseline: { isActive: boolean }; event: { action: string } } }>().data.event.action).toBe("initial_approval");
    }

    clearLogs();
    expect(await main(["baseline", "resolve", baseline.runs[0]!.runId, "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { status: string } }>().data.status).toBe("resolved");

    clearLogs();
    expect(await main(["plan", "run", "cli-quick", "--db", db, "--json"])).toBe(0);
    const execution = lastJson<{ data: { execution: { id: string; status: string; gateVerdict: { id: string; verdict: string; blockRelease: boolean }; jobs: Array<{ status: string; runId: string }> } } }>().data.execution;
    expect(execution.status).toBe("completed");
    expect(execution.gateVerdict.verdict).toBe("pass");
    expect(execution.gateVerdict.blockRelease).toBe(false);
    expect(new Set(execution.jobs.map((job) => job.runId)).size).toBe(execution.jobs.length);

    clearLogs();
    expect(await main(["gate", "show", execution.gateVerdict.id, "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { verdict: string } }>().data.verdict).toBe("pass");
    clearLogs();
    expect(await main(["gate", "list", "--verdict", "pass", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { verdicts: unknown[] } }>().data.verdicts.length).toBeGreaterThanOrEqual(1);

    clearLogs();
    expect(await main(["plan", "executions", "--plan", "cli-quick", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { executions: Array<{ id: string }> } }>().data.executions.some((entry) => entry.id === execution.id)).toBe(true);

    // Idempotency key returns the same execution.
    const key = `idem-${Date.now()}`;
    clearLogs();
    expect(await main(["plan", "run", "cli-quick", "--idempotency-key", key, "--db", db, "--json"])).toBe(0);
    const firstKeyed = lastJson<{ data: { execution: { id: string } } }>().data.execution.id;
    clearLogs();
    expect(await main(["plan", "run", "cli-quick", "--idempotency-key", key, "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { execution: { id: string } } }>().data.execution.id).toBe(firstKeyed);

    // History and rollback commands are available for the scoped baseline.
    clearLogs();
    expect(await main(["baseline", "history", "--scope-key", baseline.runs[0]!.scopeKey, "--db", db, "--json"])).toBe(0);
    const history = lastJson<{ data: { active: { runId: string }; events: Array<{ action: string }> } }>().data;
    expect(history.active.runId).toBe(baseline.runs[0]!.runId);
    expect(history.events.some((event) => event.action === "initial_approval")).toBe(true);
  }, 120_000);
});
