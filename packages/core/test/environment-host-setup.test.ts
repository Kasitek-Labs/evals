import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvaluationEnvironmentRecord, EvaluationHostCapability } from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import { saveEvaluationEnvironment } from "../src/evaluation-environments.js";
import { createBuiltInEnvironmentHostAdapters, createBuiltInEnvironmentHostManager } from "../src/environment-host-setup.js";
import { deriveEnvironmentScope } from "../src/environment-scope.js";

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  }
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function startFakeDaytona() {
  const state = { created: [] as Array<Record<string, unknown>>, sandboxes: new Map<string, string>() };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && url.pathname === "/sandbox") {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      state.created.push(payload);
      const id = `sbx-${state.created.length}`;
      state.sandboxes.set(id, "started");
      res.statusCode = 200;
      res.end(JSON.stringify({ id, state: "started", desiredState: "started" }));
      return;
    }
    const match = url.pathname.match(/^\/sandbox\/([^/]+)$/);
    if (match && req.method === "GET") {
      const id = decodeURIComponent(match[1]!);
      if (!state.sandboxes.has(id)) {
        res.statusCode = 404;
        res.end(JSON.stringify({ detail: "not found" }));
        return;
      }
      res.end(JSON.stringify({ id, state: "started", desiredState: "started" }));
      return;
    }
    if (match && req.method === "DELETE") {
      state.sandboxes.delete(decodeURIComponent(match[1]!));
      res.statusCode = 204;
      res.end();
      return;
    }
    const folderMatch = url.pathname.match(/^\/toolbox\/([^/]+)\/files\/folder$/);
    if (folderMatch && req.method === "POST") {
      res.statusCode = 201;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ detail: `${req.method} ${url.pathname} not found` }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { state, baseUrl: `http://127.0.0.1:${port}` };
}

describe("built-in environment host setup", () => {
  it("wires the Daytona adapter for a managed ephemeral capability and selects it by runner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-host-setup-"));
    dirs.push(dir);
    const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
    await store.init();
    const fake = await startFakeDaytona();
    const digest = "sha256:" + "a".repeat(64);
    const saved = await saveEvaluationEnvironment(store, {
      schemaVersion: "1.0",
      id: "env-daytona",
      name: "Daytona ephemeral",
      workspaceId: "ws-test",
      lifecycle: "ephemeral",
      adapter: { id: "codex" },
      runtimeRef: "daytona-small",
      runtimeDigest: digest,
      reset: { mode: "fresh" },
    }, { actor: "tester" });
    const capabilities: EvaluationHostCapability[] = [{
      runnerId: "daytona-ci",
      placement: "managed",
      workspaceId: "ws-test",
      lifecycles: ["ephemeral"],
      adapters: ["nexus-agent-server", "codex", "opencode", "agno"],
      capabilities: ["container", "file-sync", "verified-destroy"],
      available: true,
      resetModes: ["fresh"],
      approvedRuntimeRefs: ["daytona-small"],
      maxConcurrency: 2,
    }];
    const manager = createBuiltInEnvironmentHostManager({
      store,
      workspaceId: "ws-test",
      actor: "tester",
      capabilities,
      bindings: [],
      runnerId: "daytona-ci",
      daytona: {
        apiKey: "daytona-test-key",
        apiBaseUrl: fake.baseUrl,
        toolboxBaseUrl: `${fake.baseUrl}/toolbox`,
        pollIntervalMs: 5,
      },
    });
    const scope = deriveEnvironmentScope({
      workspaceId: "ws-test",
      environmentId: "env-daytona",
      environmentRevision: 1,
      executionId: "exec-1",
      arm: "baseline",
      profileId: "profile-1",
      suiteId: "suite-1",
      caseId: "case-1",
      repetition: 1,
    });
    const lease = await manager.reserve({
      environment: saved.record as EvaluationEnvironmentRecord,
      scope,
      executionId: "exec-1",
      jobId: "job-1",
      arm: "baseline",
      attempt: 1,
      owner: "tester",
    });
    expect(lease.provider).toBe("daytona");
    const prepared = await manager.prepare({
      leaseId: lease.id,
      owner: "tester",
      epoch: lease.leaseEpoch,
      environment: saved.record as EvaluationEnvironmentRecord,
      scope,
      runtimeEnv: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4180/api/otlp/v1/traces" },
    });
    expect(prepared.phase).toBe("ready");
    expect(prepared.endpoint?.workdir).toBe("/home/daytona/workspace");
    expect(fake.state.created[0]).toMatchObject({ snapshot: "daytona-small" });
    expect((fake.state.created[0]?.env as Record<string, string>)?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://127.0.0.1:4180/api/otlp/v1/traces");
    const released = await manager.release({ leaseId: prepared.id, owner: "tester", epoch: prepared.leaseEpoch });
    expect(released.lease.cleanupStatus).toBe("cleaned");
    expect(fake.state.sandboxes.size).toBe(0);
    await store.close();
  });

  it("excludes HTTP server adapters (agno, nexus-agent-server) from Daytona discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-host-setup-filter-"));
    dirs.push(dir);
    const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
    await store.init();
    const serverOnlyAdapters = createBuiltInEnvironmentHostAdapters({
      store,
      workspaceId: "ws-test",
      actor: "tester",
      capabilities: [{
        runnerId: "daytona-server-only",
        placement: "managed",
        workspaceId: "ws-test",
        lifecycles: ["ephemeral"],
        adapters: ["agno", "nexus-agent-server"],
        capabilities: ["container", "file-sync", "verified-destroy"],
        available: true,
        resetModes: ["fresh"],
        approvedRuntimeRefs: ["daytona-small"],
      }],
      bindings: [],
      daytona: { apiKey: "daytona-test-key" },
    });
    expect(serverOnlyAdapters.some((adapter) => adapter.provider === "daytona")).toBe(false);

    const mixedAdapters = createBuiltInEnvironmentHostAdapters({
      store,
      workspaceId: "ws-test",
      actor: "tester",
      capabilities: [{
        runnerId: "daytona-mixed",
        placement: "managed",
        workspaceId: "ws-test",
        lifecycles: ["ephemeral"],
        adapters: ["agno", "nexus-agent-server", "codex", "opencode"],
        capabilities: ["container", "file-sync", "verified-destroy"],
        available: true,
        resetModes: ["fresh"],
        approvedRuntimeRefs: ["daytona-small"],
      }],
      bindings: [],
      daytona: { apiKey: "daytona-test-key" },
    });
    const daytona = mixedAdapters.find((adapter) => adapter.provider === "daytona");
    expect(daytona).toBeDefined();
    expect((await daytona!.discover()).adapters).toEqual(["codex", "opencode"]);
    await store.close();
  });
});
