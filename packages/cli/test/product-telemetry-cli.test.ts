import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const suiteYaml = `schemaVersion: "1.0"
id: telemetry-smoke
title: Telemetry smoke
suiteKind: regression
tasks:
  - id: greet
    title: Greet customer
    turns:
      - content: PRIVATE_PROMPT_TEXT_MUST_NOT_LEAK
    graders:
      - type: text
        op: contains
        value: hello
    referenceSolution:
      finalOutput: hello PRIVATE_OUTPUT_TEXT_MUST_NOT_LEAK
`;

const targetYaml = `id: fixture
title: Fixture
adapter: fixture
`;

async function makeFixture(): Promise<{ dir: string; statePath: string; suitePath: string; targetPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "evals-telemetry-cli-"));
  dirs.push(dir);
  const suitePath = join(dir, "suite.yaml");
  const targetPath = join(dir, "target.yaml");
  const statePath = join(dir, "telemetry-state.json");
  await writeFile(suitePath, suiteYaml, "utf8");
  await writeFile(targetPath, targetYaml, "utf8");
  return { dir, statePath, suitePath, targetPath };
}

function runCli(args: string[], env: Record<string, string | undefined>, cwd: string) {
  const cleanEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of ["CI", "GITHUB_ACTIONS", "DO_NOT_TRACK", "KASITEK_TELEMETRY", "KASITEK_TELEMETRY_ALLOW_CI", "KASITEK_TELEMETRY_DEBUG", "KASITEK_TELEMETRY_ENDPOINT"]) {
    delete cleanEnv[key];
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...cleanEnv, ...env },
  });
}

function parseDebugEvents(stderr: string): Array<Record<string, unknown>> {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith("[kasitek-telemetry] "))
    .map((line) => JSON.parse(line.slice("[kasitek-telemetry] ".length)) as Record<string, unknown>);
}

describe("evals CLI product telemetry", () => {
  it("supports telemetry status, off, and on commands", async () => {
    const { dir, statePath } = await makeFixture();
    const initial = runCli(["telemetry", "status", "--json"], { KASITEK_TELEMETRY_STATE_PATH: statePath }, dir);
    expect(initial.status).toBe(0);
    const initialBody = JSON.parse(initial.stdout);
    expect(initialBody.ok).toBe(true);
    expect(initialBody.data.enabled).toBe(true);
    expect(initialBody.data.active).toBe(false);
    expect(initialBody.data.endpointConfigured).toBe(false);
    expect(initialBody.data.statePath).toBe(statePath);

    const off = runCli(["telemetry", "off", "--json"], { KASITEK_TELEMETRY_STATE_PATH: statePath }, dir);
    expect(off.status).toBe(0);
    const offBody = JSON.parse(off.stdout);
    expect(offBody.data.enabled).toBe(false);
    expect(offBody.data.reason).toBe("config_disabled");

    const on = runCli(["telemetry", "on", "--json"], { KASITEK_TELEMETRY_STATE_PATH: statePath }, dir);
    expect(on.status).toBe(0);
    const onBody = JSON.parse(on.stdout);
    expect(onBody.data.enabled).toBe(true);
  });

  it("logs sanitized cli.command and eval.run.completed events in debug mode without leaking content", async () => {
    const { dir, statePath, suitePath, targetPath } = await makeFixture();
    const outDir = join(dir, "out");
    const result = runCli(
      ["run", suitePath, "--target", targetPath, "--out", outDir, "--no-db"],
      {
        KASITEK_TELEMETRY_STATE_PATH: statePath,
        KASITEK_TELEMETRY_DEBUG: "1",
      },
      dir,
    );
    expect(result.status).toBe(0);
    const events = parseDebugEvents(result.stderr);
    const runEvent = events.find((e) => e.event === "eval.run.completed");
    const cmdEvent = events.find((e) => e.event === "cli.command");
    expect(runEvent).toBeDefined();
    expect(cmdEvent).toBeDefined();
    expect(runEvent?.properties).toMatchObject({
      adapter: "fixture",
      caseCountBucket: "1-5",
      trialCountBucket: "1-5",
      repeatCountBucket: "1",
      verdict: "passing",
      success: true,
    });
    expect(cmdEvent?.properties).toMatchObject({
      command: "run",
      success: true,
    });
    const combined = JSON.stringify(events);
    expect(combined).not.toContain("PRIVATE_PROMPT_TEXT_MUST_NOT_LEAK");
    expect(combined).not.toContain("PRIVATE_OUTPUT_TEXT_MUST_NOT_LEAK");
    expect(combined).not.toContain(dir);
  });

  it("suppresses notice and events when opted out via env vars", async () => {
    const { dir, statePath, suitePath } = await makeFixture();
    for (const env of [
      { KASITEK_TELEMETRY: "0", KASITEK_TELEMETRY_DEBUG: "1" },
      { DO_NOT_TRACK: "1", KASITEK_TELEMETRY_DEBUG: "1" },
    ]) {
      const result = runCli(["validate", suitePath], { KASITEK_TELEMETRY_STATE_PATH: statePath, ...env }, dir);
      expect(result.status).toBe(0);
      expect(parseDebugEvents(result.stderr)).toHaveLength(0);
      expect(result.stderr).not.toContain("KasiTek collects anonymous product telemetry");
    }
  });

  it("does not fail or print errors when an ingestion endpoint is unreachable", async () => {
    const { dir, statePath, suitePath } = await makeFixture();
    const result = runCli(
      ["validate", suitePath],
      {
        KASITEK_TELEMETRY_STATE_PATH: statePath,
        KASITEK_TELEMETRY_ENDPOINT: "http://127.0.0.1:1/v1/events",
      },
      dir,
    );
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("ECONNREFUSED");
  });
});
