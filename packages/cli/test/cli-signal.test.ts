import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

async function waitFor(path: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe("CLI signal cleanup", () => {
  it("flushes a cancelled bundle on SIGINT", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-cli-signal-"));
    const script = join(dir, "hang.mjs");
    await writeFile(script, "process.stdin.resume(); setInterval(() => {}, 1000);\n", "utf8");
    const suite = join(dir, "suite.yaml");
    await writeFile(suite, `schemaVersion: "1.0"
id: signal
title: Signal
suiteKind: regression
tasks:
  - id: hang
    title: Hang
    turns:
      - content: wait
    graders:
      - type: text
        op: contains
        value: never
    referenceSolution:
      finalOutput: never
`, "utf8");
    const target = join(dir, "target.yaml");
    await writeFile(target, `id: hang-cli
title: Hang CLI
adapter: cli-process
command: ${JSON.stringify(process.execPath)}
args: [${JSON.stringify(script)}]
timeoutMs: 60000
`, "utf8");
    const out = join(dir, "bundle");
    const child = spawn(process.execPath, [
      join(process.cwd(), "packages/cli/dist/cli.js"),
      "run",
      suite,
      "--target",
      target,
      "--out",
      out,
      "--no-db",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    await waitFor(join(out, "manifest.json"));
    child.kill("SIGINT");
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
    const summary = JSON.parse(await readFile(join(out, "summary.json"), "utf8"));
    expect(summary.status).toBe("cancelled");
    await access(join(out, "checksums.sha256"));
  }, 30_000);
});

describe("CLI auxiliary commands", () => {
  it("starts the headless API server on an ephemeral port", async () => {
    const child = spawn(process.execPath, [
      join(process.cwd(), "packages/cli/dist/cli.js"),
      "serve",
      "--port",
      "0",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !output.includes("http://127.0.0.1:")) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    child.kill("SIGINT");
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
    expect(output).toContain("http://127.0.0.1:");
  }, 20_000);

  it("prunes old bundles from a results directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-cli-prune-"));
    const bundle = join(dir, "results", "old-run");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(bundle, { recursive: true });
    await writeFile(join(bundle, "manifest.json"), JSON.stringify({
      schemaVersion: "1.0",
      runId: "old",
      startedAt: "2020-01-01T00:00:00.000Z",
      harnessVersion: "0.1.0",
      target: { id: "fixture", title: "Fixture", adapter: "fixture" },
      suite: { id: "s", title: "S", schemaVersion: "1.0" },
      cliArgs: [],
      environment: { node: process.version, platform: process.platform },
      redaction: { applied: true, envKeys: [] },
    }), "utf8");
    await writeFile(join(bundle, "summary.json"), JSON.stringify({
      schemaVersion: "1.0", runId: "old", targetId: "fixture", suiteId: "s", status: "completed",
      startedAt: "2020-01-01T00:00:00.000Z", completedAt: "2020-01-01T00:00:01.000Z",
      totalTasks: 0, totalTrials: 0, passAt1: 0, passAtK: 0, passPowerK: 0, meanScore: 0,
      hardGateViolations: 0, latencyP50Ms: 0, latencyP95Ms: 0, totalTokens: 0, costUsd: 0,
      costPerPassedTask: 0, tasks: [],
    }), "utf8");
    const child = spawn(process.execPath, [join(process.cwd(), "packages/cli/dist/cli.js"), "prune", "--days", "1"], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(code).toBe(0);
    expect(output).toContain("removed 1 bundles");
  });
});
