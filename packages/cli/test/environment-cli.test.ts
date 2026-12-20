import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const logs: string[] = [];
const errors: string[] = [];
vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });

const dirs: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];
const originalCwd = process.cwd();
const previousEnv = {
  results: process.env.EVALS_RESULTS_DIR,
  workspace: process.env.EVALS_WORKSPACE_ID,
  actor: process.env.EVALS_ACTOR,
  capabilities: process.env.EVALS_HOST_CAPABILITIES_FILE,
  bindings: process.env.EVALS_HOST_BINDINGS_FILE,
};

afterEach(async () => {
  process.chdir(originalCwd);
  logs.length = 0;
  errors.length = 0;
  for (const [key, value] of Object.entries({
    EVALS_RESULTS_DIR: previousEnv.results,
    EVALS_WORKSPACE_ID: previousEnv.workspace,
    EVALS_ACTOR: previousEnv.actor,
    EVALS_HOST_CAPABILITIES_FILE: previousEnv.capabilities,
    EVALS_HOST_BINDINGS_FILE: previousEnv.bindings,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise((resolve) => server.close(() => resolve()));
  }
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "evals-cli-env-"));
  dirs.push(dir);
  process.env.EVALS_RESULTS_DIR = join(dir, "results");
  process.env.EVALS_WORKSPACE_ID = "ws-test";
  process.env.EVALS_ACTOR = "cli-tester";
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

const suite = {
  schemaVersion: "1.0",
  id: "suite-a",
  title: "Suite A",
  suiteKind: "regression",
  tasks: [
    {
      id: "case-a",
      title: "Case A",
      tags: ["smoke"],
      turns: [{ content: "run case-a" }],
      graders: [{ type: "text", op: "contains", value: "ok" }],
    },
    {
      id: "case-b",
      title: "Case B",
      tags: ["smoke"],
      turns: [{ content: "run case-b" }],
      graders: [{ type: "text", op: "contains", value: "ok" }],
    },
  ],
};

function environmentDefinition(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1.0",
    id: "env-cli",
    name: "CLI environment",
    workspaceId: "ws-test",
    lifecycle: "ephemeral",
    adapter: { id: "nexus-agent-server", capabilities: ["streaming"] },
    runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
    runtimeDigest: "sha256:cli1111",
    reset: { mode: "fresh" },
    retention: { mode: "destroy-on-completion" },
    policy: {
      tools: [
        { name: "crm", mode: "real", required: true, connectionRef: "conn-crm-test", effect: "read" },
      ],
    },
    ...overrides,
  };
}

function hostCapability() {
  return {
    runnerId: "runner-local",
    placement: "local",
    workspaceId: "ws-test",
    lifecycles: ["connected", "ephemeral", "persistent"],
    adapters: ["nexus-agent-server"],
    capabilities: ["streaming"],
    available: true,
    resetModes: ["none", "fresh", "verified-reset"],
    approvedImages: ["sha256:cli1111"],
    approvedRuntimeRefs: ["ghcr.io/kasitek/evals-runtime:agent"],
    approvedConnections: ["conn-crm-test"],
    availableSecretRefs: ["vault:cli-api-key"],
    maxConcurrency: 4,
    estimatedCostPerExecutionUsd: 0.05,
  };
}

function hostBinding() {
  return {
    schemaVersion: "1.0",
    environmentId: "env-cli",
    environmentRevision: 1,
    runnerId: "runner-local",
    adapter: "nexus-agent-server",
    imageDigest: "sha256:cli1111",
    secretRefs: ["vault:cli-api-key"],
    approved: true,
  };
}

describe("evals CLI environment workflow", () => {
  it("saves revisions, previews a plan against host config, blocks after archive, and preflights", async () => {
    const dir = await tempDir();
    const workdir = join(dir, "workspace");
    await mkdir(join(workdir, "suites"), { recursive: true });
    await mkdir(join(workdir, ".runtime"), { recursive: true });
    await writeFile(join(workdir, "suites", "suite-a.json"), JSON.stringify(suite), "utf8");
    await writeFile(join(dir, "capabilities.json"), JSON.stringify({ capabilities: [hostCapability()] }), "utf8");
    await writeFile(join(dir, "bindings.json"), JSON.stringify({ bindings: [hostBinding()] }), "utf8");
    process.env.EVALS_HOST_CAPABILITIES_FILE = join(dir, "capabilities.json");
    process.env.EVALS_HOST_BINDINGS_FILE = join(dir, "bindings.json");
    process.chdir(workdir);
    const db = join(dir, "evals.db");

    const profilePath = join(dir, "profile.json");
    await writeFile(profilePath, JSON.stringify({
      schemaVersion: "1.0",
      id: "agent-a",
      title: "agent-a",
      agent: { name: "agent-a", instructions: "Be helpful.", model: { model: "test/model" } },
      requires: { toolRefs: ["crm"] },
    }), "utf8");
    expect(await main(["profile", "create", profilePath, "--suite", "suite-a", "--db", db, "--json"])).toBe(0);

    const envPath = join(dir, "environment.json");
    await writeFile(envPath, JSON.stringify(environmentDefinition()), "utf8");
    clearLogs();
    expect(await main(["environment", "save", envPath, "--db", db, "--json"])).toBe(0);
    const saved = lastJson<{ ok: boolean; data: { createdRevision: boolean; record: { id: string; revision: number; status: string } } }>();
    expect(saved.ok).toBe(true);
    expect(saved.data.createdRevision).toBe(true);
    expect(saved.data.record).toMatchObject({ id: "env-cli", revision: 1, status: "published" });

    const planPath = join(dir, "plan.json");
    await writeFile(planPath, JSON.stringify({
      schemaVersion: "1.0",
      id: "plan-env",
      name: "CLI environment plan",
      comparisonMode: "platform-release",
      profiles: [{ profileId: "agent-a", profileRevision: 1, suites: ["suite-a"] }],
      baselineSource: { mode: "none" },
      target: {
        targetId: "fixture",
        build: { buildId: "build-new", agentsVersion: "1.0.0", runtimeVersion: "1.0.0", components: { agents: "1.0.0", runtime: "1.0.0" } },
        baselineBuild: { buildId: "build-old", agentsVersion: "1.0.0", runtimeVersion: "1.0.0", components: { agents: "1.0.0", runtime: "1.0.0" } },
      },
      environment: { id: "env-cli", revision: 1, runnerId: "runner-local" },
      gateRules: {},
      concurrency: 1,
      repetitions: 1,
      maxCostUsd: 1,
    }), "utf8");
    clearLogs();
    expect(await main(["plan", "save", planPath, "--db", db, "--json"])).toBe(0);

    const probeServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    servers.push(probeServer);
    const probePort = probeServer.address().port;
    const connectionPath = join(dir, "conn-crm-test.json");
    await writeFile(connectionPath, JSON.stringify({
      id: "conn-crm-test",
      name: "CLI CRM test connection",
      kind: "tool",
      service: "crm",
      destination: `http://127.0.0.1:${probePort}`,
      authType: "none",
      owner: "cli-tester",
    }), "utf8");
    clearLogs();
    expect(await main(["workspace-connection", "save", connectionPath, "--db", db, "--json"])).toBe(0);
    clearLogs();
    expect(await main(["workspace-connection", "test", "conn-crm-test", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ ok: boolean }>().ok).toBe(true);

    clearLogs();
    expect(await main(["plan", "preview", "plan-env", "--db", db, "--json"])).toBe(0);
    const preview = lastJson<{ ok: boolean; data: { preview: { ok: boolean; estimatedCostUsd: number; environment: { provisioning: boolean; runner: { runnerId: string; placement: string }; comparisons: { baseline: { build: { buildId: string } }; candidate: { build: { buildId: string } } }; toolPolicy: Array<{ name: string; mode: string; status: string }> } } } }>();
    expect(preview.ok).toBe(true);
    expect(preview.data.preview.ok).toBe(true);
    expect(preview.data.preview.estimatedCostUsd).toBeCloseTo(0.1);
    expect(preview.data.preview.environment.provisioning).toBe(false);
    expect(preview.data.preview.environment.runner).toEqual({ runnerId: "runner-local", placement: "local" });
    expect(preview.data.preview.environment.comparisons.baseline.build.buildId).toBe("build-old");
    expect(preview.data.preview.environment.comparisons.candidate.build.buildId).toBe("build-new");
    expect(preview.data.preview.environment.toolPolicy).toEqual([
      expect.objectContaining({ name: "crm", mode: "real", status: "ready" }),
    ]);

    clearLogs();
    expect(await main(["environment", "list", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { environments: Array<{ id: string }> } }>().data.environments.map((entry) => entry.id)).toEqual(["env-cli"]);

    clearLogs();
    expect(await main(["environment", "show", "env-cli", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { record: { revision: number } } }>().data.record.revision).toBe(1);

    clearLogs();
    expect(await main(["environment", "preflight", "env-cli", "--plan", "plan-env", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ ok: boolean; data: { preflight: { runner: { runnerId: string } } } }>().data.preflight.runner.runnerId).toBe("runner-local");

    clearLogs();
    expect(await main(["environment", "preflight", "env-cli", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ ok: boolean; data: { compatibleRunners: string[]; blockers: unknown[] } }>().data).toMatchObject({ compatibleRunners: ["runner-local"], blockers: [] });

    const envPath2 = join(dir, "environment-2.json");
    await writeFile(envPath2, JSON.stringify(environmentDefinition({ name: "CLI environment v2" })), "utf8");
    clearLogs();
    expect(await main(["environment", "save", envPath2, "--expected-revision", "1", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { record: { revision: number } } }>().data.record.revision).toBe(2);

    clearLogs();
    expect(await main(["environment", "revisions", "env-cli", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { revisions: Array<{ revision: number }> } }>().data.revisions.map((entry) => entry.revision)).toEqual([1, 2]);

    const unsafePath = join(dir, "unsafe-environment.json");
    await writeFile(unsafePath, JSON.stringify(environmentDefinition({ id: "env-unsafe", command: "bash -c whoami" })), "utf8");
    await expect(main(["environment", "save", unsafePath, "--db", db, "--json"]))
      .rejects.toMatchObject({ code: "ENVIRONMENT_UNSAFE_FIELD" });

    clearLogs();
    expect(await main(["environment", "archive", "env-cli", "--reason", "retired", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { record: { status: string } } }>().data.record.status).toBe("archived");

    clearLogs();
    expect(await main(["plan", "preview", "plan-env", "--db", db, "--json"])).toBe(1);
    const blocked = lastJson<{ ok: boolean; data: { preview: { ok: boolean; missingSetup: Array<{ code: string }> } } }>();
    expect(blocked.ok).toBe(false);
    expect(blocked.data.preview.missingSetup.map((entry) => entry.code)).toContain("environment_archived");

    clearLogs();
    expect(await main(["environment", "list", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { environments: unknown[] } }>().data.environments).toEqual([]);
    expect(await main(["environment", "list", "--include-archived", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { environments: Array<{ id: string; status: string }> } }>().data.environments[0]).toMatchObject({ id: "env-cli", status: "archived" });
  });
});
