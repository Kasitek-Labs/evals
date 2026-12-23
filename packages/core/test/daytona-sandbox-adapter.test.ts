import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { EnvironmentLeaseRecord, EnvironmentPreparationRequest } from "@kasitek/evals-contracts";
import { DaytonaSandboxError, createDaytonaSandboxAdapter } from "../src/daytona-sandbox-adapter.js";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function readBody(req: any): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function startFakeDaytona(options: { failDelete?: boolean } = {}) {
  const state = {
    sandboxes: new Map<string, Record<string, unknown>>(),
    created: [] as any[],
    folders: [] as Array<{ path: string; mode: string }>,
    uploads: [] as Array<{ path: string; body: string }>,
    commands: [] as any[],
    deletes: [] as string[],
    reads: 0,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = await readBody(req);
    res.setHeader("content-type", "application/json");
    if (method === "POST" && url.pathname === "/sandbox") {
      const parsed = body.length ? JSON.parse(body.toString("utf8")) : {};
      state.created.push(parsed);
      const id = `sbx-${state.sandboxes.size + 1}`;
      state.sandboxes.set(id, { id, state: "creating", desiredState: "started" });
      res.statusCode = 200;
      res.end(JSON.stringify({ id, state: "creating", desiredState: "started" }));
      return;
    }
    const sandboxMatch = url.pathname.match(/^\/sandbox\/([^/]+)$/);
    if (sandboxMatch) {
      const id = decodeURIComponent(sandboxMatch[1]);
      if (method === "GET") {
        state.reads += 1;
        const record = state.sandboxes.get(id);
        if (!record) { res.statusCode = 404; res.end(JSON.stringify({ error: "not found" })); return; }
        if (record.state === "creating") record.state = "started";
        res.end(JSON.stringify(record));
        return;
      }
      if (method === "DELETE") {
        state.deletes.push(id);
        if (options.failDelete) { res.statusCode = 500; res.end(JSON.stringify({ error: "delete failed" })); return; }
        state.sandboxes.delete(id);
        res.statusCode = 204;
        res.end();
        return;
      }
    }
    const folderMatch = url.pathname.match(/^\/toolbox\/([^/]+)\/files\/folder$/);
    if (method === "POST" && folderMatch) {
      const id = decodeURIComponent(folderMatch[1]);
      if (!state.sandboxes.has(id)) { res.statusCode = 404; res.end(JSON.stringify({ error: "sandbox missing" })); return; }
      state.folders.push({ path: url.searchParams.get("path") ?? "", mode: url.searchParams.get("mode") ?? "" });
      res.statusCode = 201;
      res.end();
      return;
    }
    const uploadMatch = url.pathname.match(/^\/toolbox\/([^/]+)\/files\/upload-v2$/);
    if (method === "POST" && uploadMatch) {
      const id = decodeURIComponent(uploadMatch[1]);
      if (!state.sandboxes.has(id)) { res.statusCode = 404; res.end(JSON.stringify({ error: "sandbox missing" })); return; }
      const destination = url.searchParams.get("path") ?? "";
      state.uploads.push({ path: destination, body: body.toString("utf8") });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const executeMatch = url.pathname.match(/^\/toolbox\/([^/]+)\/process\/execute$/);
    if (method === "POST" && executeMatch) {
      const id = decodeURIComponent(executeMatch[1]);
      if (!state.sandboxes.has(id)) { res.statusCode = 404; res.end(JSON.stringify({ error: "sandbox missing" })); return; }
      const parsed = JSON.parse(body.toString("utf8"));
      state.commands.push(parsed);
      if (String(parsed.command).includes("timeout")) {
        res.statusCode = 408;
        res.end(JSON.stringify({ error: "PROCESS_EXECUTION_TIMEOUT" }));
        return;
      }
      res.end(JSON.stringify({ exitCode: parsed.command === "false" ? 1 : 0, result: `ran:${parsed.command}` }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: `${method} ${url.pathname} not found` }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { state, apiBaseUrl: `http://127.0.0.1:${port}`, toolboxBaseUrl: `http://127.0.0.1:${port}/toolbox` };
}

function request(overrides: Partial<EnvironmentPreparationRequest> = {}): EnvironmentPreparationRequest {
  return {
    lease: { id: "lease-1", resources: [] } as unknown as EnvironmentLeaseRecord,
    environmentId: "env-dh",
    environmentRevision: 1,
    lifecycle: "ephemeral",
    adapterId: "codex",
    runtimeRef: "daytona-small",
    runtimeDigest: "sha256:" + "a".repeat(64),
    resetMode: "fresh",
    network: "approved-only",
    allowedDestinations: ["api.example.test", "openrouter.ai"],
    resourceLimits: { cpu: 2, memoryMb: 2048, diskMb: 4096, timeoutSeconds: 120 },
    scope: {
      workspaceId: "ws-1",
      environmentId: "env-dh",
      environmentRevision: 1,
      executionId: "exec-1",
      arm: "single",
      profileId: "profile-1",
      suiteId: "suite-1",
      caseId: "case-1",
      repetition: 1,
      scopeId: "b".repeat(64),
      namespace: "ws-env-case",
      labels: { "evals.scope": "b".repeat(64) },
      trialKey: "exec-1:single:profile-1:suite-1:case-1:r1",
    },
    ...overrides,
  };
}

describe("Daytona cloud sandbox host adapter", () => {
  it("creates a network-restricted sandbox, syncs files, runs bounded commands and verifies destroy", async () => {
    const fake = await startFakeDaytona();
    const adapter = createDaytonaSandboxAdapter({
      apiKey: "daytona-test-key",
      apiBaseUrl: fake.apiBaseUrl,
      toolboxBaseUrl: fake.toolboxBaseUrl,
      snapshot: "daytona-small",
      runnerId: "daytona-ci",
      maxCommandTimeoutSeconds: 180,
      pollIntervalMs: 5,
      organizationId: "org-1",
    });
    const discovered = await adapter.discover();
    expect(discovered).toMatchObject({ placement: "managed", available: true, lifecycles: ["ephemeral"], runnerId: "daytona-ci" });
    expect(discovered.adapters).toEqual(["codex", "opencode"]);
    expect(discovered.capabilities).toEqual(expect.arrayContaining(["container", "file-sync", "network-allowlist", "timeout-cap", "cost-cap", "verified-destroy"]));

    const prepared = await adapter.prepare(request());
    expect(prepared.resources).toHaveLength(1);
    expect(prepared.resources[0]).toMatchObject({ kind: "container", resourceId: "sbx-1", owned: true, cleanupStatus: "pending", provider: "daytona" });
    expect(prepared.endpoint?.workdir).toBe("/home/daytona/workspace");
    expect(fake.state.folders).toEqual([{ path: "/home/daytona/workspace", mode: "0755" }]);
    expect(fake.state.created).toHaveLength(1);
    expect(fake.state.created[0]).toMatchObject({
      snapshot: "daytona-small",
      public: false,
      networkBlockAll: false,
      domainAllowList: "api.example.test,openrouter.ai",
      autoStopInterval: 2,
      autoDeleteInterval: 2,
    });
    expect(fake.state.created[0]).not.toHaveProperty("cpu");
    expect(fake.state.created[0]).not.toHaveProperty("memory");
    expect(fake.state.created[0]).not.toHaveProperty("disk");
    expect(fake.state.created[0].env).toMatchObject({ EVALS_SCOPE_ID: "b".repeat(64), EVALS_ENVIRONMENT_ID: "env-dh" });

    const lease = {
      ...request().lease,
      resources: prepared.resources,
      endpoint: prepared.endpoint,
      provider: "daytona",
    } as unknown as EnvironmentLeaseRecord;
    const identity = await adapter.checkReadiness({ lease });
    expect(identity.buildId).toBe("started");
    expect(identity.unverified?.length).toBeGreaterThan(0);

    const synced = await adapter.syncFiles({ sandboxId: "sbx-1", files: { "src/app.ts": "export const x = 1;\n" } });
    expect(synced.uploaded).toEqual(["src/app.ts"]);
    expect(fake.state.uploads[0]?.path).toBe("/home/daytona/workspace/src/app.ts");
    expect(fake.state.uploads[0]?.body).toContain("export const x = 1;");
    await expect(adapter.syncFiles({ sandboxId: "sbx-1", files: { "../escape": "x" } })).rejects.toMatchObject({ code: "DAYTONA_FILE_PATH_UNSAFE" });

    const ok = await adapter.execute({ sandboxId: "sbx-1", command: "npm test", cwd: "/home/daytona/workspace", env: { CI: "1" }, timeoutSeconds: 9999 });
    expect(ok).toEqual({ exitCode: 0, stdout: "ran:npm test", stderr: "", timedOut: false });
    expect(fake.state.commands[0]).toEqual({ command: "npm test", cwd: "/home/daytona/workspace", envs: { CI: "1" }, timeout: 180 });
    const failed = await adapter.execute({ sandboxId: "sbx-1", command: "false" });
    expect(failed.exitCode).toBe(1);
    const timedOut = await adapter.execute({ sandboxId: "sbx-1", command: "timeout" });
    expect(timedOut).toMatchObject({ exitCode: 124, timedOut: true });

    const evidence = await adapter.collectEvidence({ lease });
    expect(evidence).toMatchObject({ provider: "daytona", sandboxId: "sbx-1", state: "started", redacted: true });

    const cleaned = await adapter.cleanup({ lease, resources: prepared.resources });
    expect(cleaned.cleanupStatus).toBe("cleaned");
    expect(cleaned.failures).toEqual([]);
    expect(cleaned.resources[0]?.cleanupStatus).toBe("cleaned");
    expect(fake.state.deletes).toEqual(["sbx-1"]);
  });

  it("fails closed when allowed-only network has no allowlist or persistent lifecycle is requested", async () => {
    const fake = await startFakeDaytona();
    const adapter = createDaytonaSandboxAdapter({ apiKey: "k", apiBaseUrl: fake.apiBaseUrl, toolboxBaseUrl: fake.toolboxBaseUrl, snapshot: "daytona-small" });
    await expect(adapter.prepare(request({ allowedDestinations: [] }))).rejects.toMatchObject({ code: "DAYTONA_NETWORK_ALLOWLIST_REQUIRED" });
    await expect(adapter.prepare(request({ lifecycle: "persistent" }))).rejects.toMatchObject({ code: "DAYTONA_LIFECYCLE_UNSUPPORTED" });
    await expect(adapter.prepare(request({ runtimeRef: "other-snapshot" }))).rejects.toMatchObject({ code: "DAYTONA_SNAPSHOT_UNAPPROVED" });
    expect(fake.state.created).toHaveLength(0);
  });

  it("reports failed cleanup when destroy cannot be verified", async () => {
    const fake = await startFakeDaytona({ failDelete: true });
    const adapter = createDaytonaSandboxAdapter({ apiKey: "k", apiBaseUrl: fake.apiBaseUrl, toolboxBaseUrl: fake.toolboxBaseUrl, pollIntervalMs: 1 });
    const prepared = await adapter.prepare(request());
    const lease = { ...request().lease, resources: prepared.resources, provider: "daytona" } as unknown as EnvironmentLeaseRecord;
    const cleanup = await adapter.cleanup({ lease, resources: prepared.resources });
    expect(cleanup.cleanupStatus).toBe("failed");
    expect(cleanup.failures.join(" ")).toMatch(/delete failed|destroy could not be verified/);
    expect(cleanup.resources[0]?.cleanupStatus).toBe("failed");
    expect(cleanup.resources[0]?.lastError).toMatch(/delete failed|destroy could not be verified/);
  });

  it("sends explicit resource limits when no snapshot or runtimeRef is provided", async () => {
    const fake = await startFakeDaytona();
    const adapter = createDaytonaSandboxAdapter({
      apiKey: "daytona-test-key",
      apiBaseUrl: fake.apiBaseUrl,
      toolboxBaseUrl: fake.toolboxBaseUrl,
      pollIntervalMs: 5,
    });
    await adapter.prepare(request({
      runtimeRef: undefined,
      resourceLimits: { cpu: 2, memoryMb: 2048, diskMb: 4096, timeoutSeconds: 120 },
    }));
    expect(fake.state.created).toHaveLength(1);
    expect(fake.state.created[0]).not.toHaveProperty("snapshot");
    expect(fake.state.created[0]).toMatchObject({ cpu: 2, memory: 2, disk: 4 });
  });

  it("omits domainAllowList when useTierNetworkPolicy is enabled while keeping networkBlockAll for none", async () => {
    const fake = await startFakeDaytona();
    const adapter = createDaytonaSandboxAdapter({
      apiKey: "daytona-test-key",
      apiBaseUrl: fake.apiBaseUrl,
      toolboxBaseUrl: fake.toolboxBaseUrl,
      snapshot: "daytona-small",
      useTierNetworkPolicy: true,
      pollIntervalMs: 5,
    });
    await adapter.prepare(request({ network: "approved-only", allowedDestinations: ["openrouter.ai"] }));
    await adapter.prepare(request({ network: "none", allowedDestinations: [] }));
    expect(fake.state.created).toHaveLength(2);
    expect(fake.state.created[0]).toMatchObject({ networkBlockAll: false });
    expect(fake.state.created[0]).not.toHaveProperty("domainAllowList");
    expect(fake.state.created[1]).toMatchObject({ networkBlockAll: true });
    expect(fake.state.created[1]).not.toHaveProperty("domainAllowList");
  });
});
