import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { realpath, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteEvalStore } from "@kasitek/evals-core";
import { main } from "../src/cli.js";

const logs: string[] = [];
const errors: string[] = [];
const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });

afterEach(() => {
  logs.length = 0;
  errors.length = 0;
});

const suite = `schemaVersion: "1.0"
id: cli-smoke
title: CLI smoke
suiteKind: regression
tasks:
  - id: hello
    title: Hello
    turns:
      - content: Say hello.
    graders:
      - type: text
        op: contains
        value: hello
    referenceSolution:
      finalOutput: hello
`;

const target = `id: fixture
title: Fixture
adapter: fixture
`;

async function writeFixtures(): Promise<{ suite: string; target: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "evals-cli-test-"));
  const suitePath = join(dir, "suite.yaml");
  const targetPath = join(dir, "target.yaml");
  await writeFile(suitePath, suite, "utf8");
  await writeFile(targetPath, target, "utf8");
  return { suite: suitePath, target: targetPath, dir };
}

describe("evals CLI prune", () => {
  async function withPruneFixture(
    check: (run: (flags: string[]) => SpawnSyncReturns<string>, entries: () => Promise<string[]>) => Promise<void>,
  ): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "evals-prune-"));
    const results = join(dir, "results");
    try {
      for (const [name, startedAt] of [
        ["expired", "2000-01-01T00:00:00.000Z"],
        ["recent", new Date().toISOString()],
      ]) {
        await mkdir(join(results, name), { recursive: true });
        await writeFile(join(results, name, "manifest.json"), JSON.stringify({ startedAt }), "utf8");
      }
      await mkdir(join(results, "not-a-bundle"));
      const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
      await check(
        (flags) => spawnSync(process.execPath, [cli, "prune", ...flags], { cwd: dir, encoding: "utf8" }),
        async () => (await readdir(results)).sort(),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("reports expired bundles as JSON without deleting them during a dry run", async () => {
    await withPruneFixture(async (run, entries) => {
      const result = run(["--days", "7", "--dry-run", "--json"]);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        data: { dryRun: true, days: 7, removed: ["expired"] },
      });
      expect(await entries()).toEqual(["expired", "not-a-bundle", "recent"]);
    });
  });

  it("reports only removed bundle names as JSON after pruning", async () => {
    await withPruneFixture(async (run, entries) => {
      const result = run(["--json"]);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        data: { dryRun: false, days: 30, removed: ["expired"] },
      });
      expect(await entries()).toEqual(["not-a-bundle", "recent"]);
    });
  });

  it("keeps the existing human-readable output when JSON is not requested", async () => {
    await withPruneFixture(async (run, entries) => {
      const dryRun = run(["--dry-run"]);
      expect(dryRun.status).toBe(0);
      expect(dryRun.stdout).toBe("would remove 1 bundles\n");
      expect(await entries()).toEqual(["expired", "not-a-bundle", "recent"]);
      const apply = run([]);
      expect(apply.status).toBe(0);
      expect(apply.stdout).toBe("removed 1 bundles\n");
      expect(await entries()).toEqual(["not-a-bundle", "recent"]);
    });
  });
});

describe("evals CLI", () => {
  it("validates a suite", async () => {
    const { suite } = await writeFixtures();
    expect(await main(["validate", suite])).toBe(0);
    expect(logs.join("\n")).toContain("validated cli-smoke");
  });

  it("runs, inspects and compares bundles", async () => {
    const { suite, target, dir } = await writeFixtures();
    const first = join(dir, "run-a");
    const second = join(dir, "run-b");
    expect(await main(["run", suite, "--target", target, "--trials", "1", "--out", first, "--no-db"])).toBe(0);
    expect(await main(["run", suite, "--target", target, "--trials", "1", "--out", second, "--no-db"])).toBe(0);
    expect(await main(["inspect", first])).toBe(0);
    expect(logs.join("\n")).toContain("100%");
    expect(await main(["compare", first, second, "--no-db"])).toBe(0);
    expect(logs.join("\n")).toContain("| hello |");
    expect(await main(["diff", first, second, "--task", "hello", "--no-db"])).toBe(0);
    expect(logs.join("\n")).toContain("identical");
  });

  it("persists runs and artifacts locally by default", async () => {
    const { suite, target, dir } = await writeFixtures();
    const db = join(dir, "evals.db");
    const previous = process.env.EVALS_RESULTS_DIR;
    process.env.EVALS_RESULTS_DIR = join(dir, "results");
    try {
      expect(await main([
        "run", suite,
        "--target", target,
        "--trials", "1",
        "--out", join(dir, "run"),
        "--db", db,
        "--experiment", "exp-1",
        "--tag-run", "nightly",
        "--max-cost-usd", "1",
      ])).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.EVALS_RESULTS_DIR;
      else process.env.EVALS_RESULTS_DIR = previous;
    }
    const store = new SqliteEvalStore({ path: db });
    try {
      await store.init();
      const runs = await store.listRuns({ suiteId: "cli-smoke" });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.manifest.experimentId).toBe("exp-1");
      expect(runs[0]?.manifest.tags).toEqual(["nightly"]);
      expect(runs[0]?.manifest.maxCostUsd).toBe(1);
      expect(await store.listTrials(runs[0]!.runId)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("reports regressions, annotations, hygiene, and confirmations", async () => {
    const { suite, target, dir } = await writeFixtures();
    const db = join(dir, "evals.db");
    const previous = process.env.EVALS_RESULTS_DIR;
    process.env.EVALS_RESULTS_DIR = join(dir, "results");
    const store = new SqliteEvalStore({ path: db });
    try {
      expect(await main([
        "run", suite,
        "--target", target,
        "--trials", "2",
        "--out", join(dir, "base"),
        "--db", db,
      ])).toBe(0);
      await store.init();
      const baseline = (await store.listRuns({ suiteId: "cli-smoke" }))[0]!;
      await store.setBaseline({
        scopeKey: "target:fixture::suite:cli-smoke",
        suiteId: "cli-smoke",
        runId: baseline.runId,
        label: "base",
      });
      const candidateId = "candidate-run";
      const baselineTrials = await store.listTrials(baseline.runId);
      await store.saveRun({
        ...baseline,
        runId: candidateId,
        status: "running",
        manifest: { ...baseline.manifest, runId: candidateId },
      });
      for (const [index, trial] of baselineTrials.entries()) {
        await store.saveTrial({
          ...trial,
          runId: candidateId,
          ...(index === 0 ? { passed: false, score: 0, failureCategory: "wrong_answer" as const } : {}),
        });
      }
      const baselineSummary = await store.getSummary(baseline.runId);
      if (baselineSummary) await store.finalizeRun(candidateId, { ...baselineSummary, runId: candidateId });

      expect(await main(["compare", baseline.runId, candidateId, "--db", db])).toBe(0);
      expect(logs.join("\n")).toContain("borderline 1");
      expect(await main(["regressions", "list", "--db", db, "--status", "open", "--json"])).toBe(0);
      const records = JSON.parse(logs.at(-1)!).data as Array<{ id: string }>;
      expect(records).toHaveLength(1);

      expect(await main([
        "annotate", candidateId,
        "--task", "hello",
        "--trial", "1",
        "--label", "fail",
        "--note", "checked trace",
        "--db", db,
      ])).toBe(0);
      expect(logs.join("\n")).toContain("annotated hello#1: fail");

      expect(await main(["hygiene", "--db", db, "--json"])).toBe(0);
      const hygiene = JSON.parse(logs.at(-1)!).data as { flaky: unknown[] };
      expect(hygiene.flaky).toHaveLength(1);

      expect(await main(["confirm", candidateId, "--db", db, "--trials", "2"])).toBe(0);
      expect(logs.join("\n")).toContain("confirmation run:");
      const updated = await store.listRegressions({ candidateRunId: candidateId, taskId: "hello" });
      expect(updated).toHaveLength(1);
      expect(updated[0]?.status).toBe("resolved");
    } finally {
      store.close();
      if (previous === undefined) delete process.env.EVALS_RESULTS_DIR;
      else process.env.EVALS_RESULTS_DIR = previous;
    }
  });

  it("checks target health and reports usage errors", async () => {
    const { target } = await writeFixtures();
    expect(await main(["health", "--target", target])).toBe(0);
    expect(logs.join("\n")).toContain("fixture target is always available");
    await expect(main(["run"])).rejects.toThrow(/requires <suite>/);
  });

  it("emits JSON envelopes", async () => {
    const { suite } = await writeFixtures();
    expect(await main(["validate", suite, "--json"])).toBe(0);
    const payload = JSON.parse(logs.at(-1)!);
    expect(payload.ok).toBe(true);
    expect(payload.data.suite).toBe("cli-smoke");
  });

  it("initializes a standalone eval workspace without overwriting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-init-"));
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const env = { ...process.env };
    delete env.EVALS_RESULTS_DIR;
    const runInWorkspace = (args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: "utf8" });

    try {
      expect(await main(["init", dir, "--json"])).toBe(0);
      expect(JSON.parse(logs.at(-1)!).data.created).toBe(4);
      const ignore = join(dir, ".gitignore");
      const rules = (await readFile(ignore, "utf8")).split("\n");
      expect(rules).toEqual(expect.arrayContaining(["results/", ".runtime/", "*.db", "*.sqlite", ".DS_Store"]));
      const suite = await readFile(join(dir, "suites", "smoke", "smoke.yaml"), "utf8");
      expect(suite).toContain("id: smoke");
      const target = await readFile(join(dir, "targets", "fixture.yaml"), "utf8");
      expect(target).toContain("adapter: fixture");

      const validated = runInWorkspace(["validate", "suites/smoke/smoke.yaml"]);
      expect(validated.status).toBe(0);
      expect(validated.stdout).toContain("validated smoke: 1 tasks");

      const validatedJson = runInWorkspace(["validate", "suites/smoke/smoke.yaml", "--json"]);
      expect(validatedJson.status).toBe(0);
      expect(JSON.parse(validatedJson.stdout)).toEqual({
        ok: true,
        data: { suite: "smoke", tasks: 1 },
      });

      const executed = runInWorkspace([
        "run",
        "suites/smoke/smoke.yaml",
        "--target",
        "targets/fixture.yaml",
        "--no-db",
        "--json",
      ]);
      expect(executed.status).toBe(0);
      const runPayload = JSON.parse(executed.stdout.trim().split("\n").at(-1)!);
      expect(runPayload.ok).toBe(true);
      expect(runPayload.data.summary).toMatchObject({ totalTasks: 1, passAt1: 1 });
      const relBundle = relative(await realpath(dir), await realpath(runPayload.data.bundleDir));
      expect(relBundle.startsWith("..")).toBe(false);

      await writeFile(join(dir, "targets", "fixture.yaml"), "id: custom\n", "utf8");
      await writeFile(ignore, "local/\n", "utf8");
      expect(await main(["init", dir])).toBe(0);
      expect(await readFile(ignore, "utf8")).toBe("local/\n");
      expect(logs.at(-2)).toContain("0 file(s) created");
      expect(await readFile(join(dir, "targets", "fixture.yaml"), "utf8")).toBe("id: custom\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("migrates file profiles and round-trips them through the profile CLI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-profile-cli-"));
    await mkdir(join(dir, "profiles", "fixtures", "notes"), { recursive: true });
    await writeFile(join(dir, "profiles", "fixtures", "notes", "note.md"), "# Hello\n", "utf8");
    await writeFile(join(dir, "profiles", "tiny.json"), JSON.stringify({
      schemaVersion: "1.0",
      id: "tiny-agent",
      title: "Tiny Agent",
      agent: {
        name: "Tiny",
        instructions: "Be helpful.",
        model: { model: "openrouter/free" },
        knowledgeBases: [{ name: "Notes", documents: ["fixtures/notes/*.md"] }],
      },
    }), "utf8");
    const cli = join(process.cwd(), "packages/cli/dist/cli.js");
    const run = (args: string[], cwd = dir) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

    const listed = run(["profile", "list", "--json"]);
    expect(listed.status).toBe(0);
    const profiles = JSON.parse(listed.stdout).data.profiles as Array<{ id: string; revision: number }>;
    expect(profiles).toEqual([expect.objectContaining({ id: "tiny-agent", revision: 1 })]);

    const shown = run(["profile", "show", "tiny-agent", "--json"]);
    expect(shown.status).toBe(0);
    expect(JSON.parse(shown.stdout).data.id).toBe("tiny-agent");

    const zipPath = join(dir, "tiny.bundle.zip");
    const exported = run(["profile", "export", "tiny-agent", "--out", zipPath]);
    expect(exported.status).toBe(0);
    expect(await readFile(zipPath)).toBeDefined();

    const dir2 = await mkdtemp(join(tmpdir(), "evals-profile-cli-2-"));
    const imported = run(["profile", "import", zipPath, "--json"], dir2);
    expect(imported.status).toBe(0);
    const relisted = run(["profile", "list", "--json"], dir2);
    expect(JSON.parse(relisted.stdout).data.profiles).toEqual([
      expect.objectContaining({ id: "tiny-agent", revision: 1 }),
    ]);

    const deps = run(["profile", "deployments", "tiny-agent", "--json"], dir2);
    expect(deps.status).toBe(0);
    expect(JSON.parse(deps.stdout).data.deployments).toEqual([]);
  });

  it("runs when invoked through a symlink", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-cli-link-"));
    const link = join(dir, "evals");
    await symlink(fileURLToPath(new URL("../dist/cli.js", import.meta.url)), link);
    const result = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage:");
  });
});

// Keep spies alive for the module lifetime.
void logSpy;
void errorSpy;
