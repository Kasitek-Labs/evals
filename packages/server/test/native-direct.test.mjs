import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createEvalsServer } from "../server.mjs";

const tempDirs = [];
const servers = [];
let root;
let cliScript;
let cliLog;

async function writeJson(path, value) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2), "utf8");
}

function stubAgentServer(options = {}) {
  const state = {
    versionId: "v2",
    deploymentId: "dep-1",
    configHash: "hash-v2",
    includeRefundTool: options.includeRefundTool !== false,
  };
  let agentCalls = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === "/v1/agents" && request.method === "GET") {
      return send(200, {
        agents: [{ id: "agent-1", name: "Support Agent", deployment_id: "dep-1" }],
      });
    }
    if (url.pathname === "/v1/agents/agent-1" && request.method === "GET") {
      agentCalls += 1;
      options.onAgentCall?.(agentCalls, state);
      const toolIds = state.includeRefundTool ? ["tool-refund"] : [];
      const bindings = state.includeRefundTool
        ? [{ toolId: "tool-refund", toolVersionId: "tv-2", version: 2 }]
        : [];
      return send(200, {
        agent: { id: "agent-1", name: "Support Agent" },
        versions: [
          {
            id: state.versionId,
            version: 2,
            config_hash: state.configHash,
            config: {
              toolIds,
              knowledgeBaseIds: [],
              approvalPolicy: { mode: "full" },
            },
            bindings,
          },
        ],
        deployments: [{ id: state.deploymentId, name: "prod", version_id: state.versionId }],
      });
    }
    if (url.pathname === "/v1/tools" && request.method === "GET") {
      return send(200, {
        tools: state.includeRefundTool
          ? [{ id: "tool-refund", name: "refund_order", kind: "http", schema: { type: "object" } }]
          : [],
      });
    }
    if (url.pathname === "/v1/tools/tool-refund" && request.method === "GET") {
      if (!state.includeRefundTool) return send(404, { error: { message: "not found" } });
      return send(200, {
        tool: {
          id: "tool-refund",
          name: "refund_order",
          kind: "http",
          schema: { type: "object" },
          config: { name: "refund_order", authToken: "secret-token" },
        },
        versions: [
          {
            id: "tv-2",
            version: 2,
            schema: { type: "object" },
            config: {
              name: "refund_order",
              kind: "http",
              source: "http",
              requiredGrants: [],
              requiresApproval: false,
              authToken: "secret-v2",
            },
          },
        ],
      });
    }
    if (url.pathname === "/v1/agents/agent-1/knowledge-bases" && request.method === "GET") {
      return send(200, { versionId: url.searchParams.get("versionId") ?? "v2", knowledgeBases: [] });
    }
    if (url.pathname === "/v1/approval-policies" && request.method === "GET") {
      return send(200, { policies: [] });
    }
    return send(404, { error: { message: "not found" } });
  });
  return {
    server,
    state,
    calls: () => agentCalls,
    listen: async () => {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      return `http://127.0.0.1:${address.port}`;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function startServer() {
  const server = createEvalsServer({
    root,
    cliPath: cliScript,
    autoImport: false,
    runs: new Map(),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const json = async (path, init) => {
    const response = await fetch(`${baseUrl}${path}`, init);
    return { response, body: await response.json() };
  };
  return { server, baseUrl, json };
}

async function postJson(json, path, body) {
  return await json(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function waitForRun(json, id) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const status = await json(`/api/runs/${id}/status`);
    if (status.body.summary) return status.body;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("run did not complete");
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "evals-native-direct-"));
  tempDirs.push(root);
  await mkdir(join(root, "suites"), { recursive: true });
  await mkdir(join(root, "targets"), { recursive: true });
  await mkdir(join(root, "results"), { recursive: true });
  await mkdir(join(root, ".runtime"), { recursive: true });

  cliLog = join(root, "cli-calls.json");
  cliScript = join(root, "stub-cli.mjs");
  await writeFile(
    cliScript,
    [
      'import { mkdir, writeFile, appendFile } from "node:fs/promises";',
      "const args = process.argv.slice(2);",
      'await appendFile(process.env.EVALS_NATIVE_DIRECT_LOG ?? ' + JSON.stringify(cliLog) + ', JSON.stringify(args) + "\\n");',
      'const outIndex = args.indexOf("--out");',
      'const out = outIndex >= 0 ? args[outIndex + 1] : "";',
      "if (out) {",
      "  await mkdir(out, { recursive: true });",
      '  await writeFile(out + "/manifest.json", JSON.stringify({ schemaVersion: "1.0" }));',
      '  await writeFile(out + "/trials.jsonl", "");',
      '  await writeFile(out + "/summary.json", JSON.stringify({ status: "completed", tasks: [] }));',
      "}",
    ].join("\n"),
    "utf8",
  );

  await writeJson(join(root, "suites", "refund-suite.json"), {
    schemaVersion: "1.0",
    id: "refund-suite",
    title: "Refund suite",
    suiteKind: "regression",
    requirements: [
      { id: "refund-tool", kind: "tool", label: "Refund tool", criteria: { toolId: "tool-refund" } },
      { id: "missing-tool", kind: "tool", label: "Missing tool", criteria: { toolId: "tool-missing" } },
    ],
    tasks: [
      {
        id: "eligible-task",
        title: "Eligible task",
        turns: [{ content: "Refund order." }],
        graders: [{ type: "text", op: "contains", value: "ok" }],
        requirementRefs: ["refund-tool"],
      },
      {
        id: "blocked-task",
        title: "Blocked task",
        turns: [{ content: "Use the missing tool." }],
        graders: [{ type: "text", op: "contains", value: "ok" }],
        requirementRefs: ["missing-tool"],
      },
    ],
  });
  await writeJson(join(root, "targets", "native-agent.yaml"), {
    id: "native-agent",
    title: "Native Agent Server",
    adapter: "agent-server",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "sentinel-api-key",
    agentId: "agent-1",
    deploymentId: "dep-1",
  });
  await writeJson(join(root, "targets", "unpinned-agent.yaml"), {
    id: "unpinned-agent",
    title: "Unpinned Agent Server",
    adapter: "agent-server",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "sentinel-api-key",
    agentId: "agent-1",
  });
  await writeJson(join(root, "targets", "fixture.yaml"), {
    id: "fixture",
    title: "Fixture",
    adapter: "fixture",
  });
});

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    await new Promise((resolve) => server.close(() => resolve()));
  }
  await rm(cliLog, { force: true });
});

afterAll(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("direct native Agent Server readiness", () => {
  it("inspects Agent Server resources and marks unpinned or non-native targets unverified", async () => {
    const stub = stubAgentServer();
    const baseUrl = await stub.listen();
    try {
      await writeJson(join(root, "targets", "native-agent.yaml"), {
        id: "native-agent",
        title: "Native Agent Server",
        adapter: "agent-server",
        baseUrl,
        apiKey: "sentinel-api-key",
        agentId: "agent-1",
        deploymentId: "dep-1",
      });
      await writeJson(join(root, "targets", "unpinned-agent.yaml"), {
        id: "unpinned-agent",
        title: "Unpinned Agent Server",
        adapter: "agent-server",
        baseUrl,
        apiKey: "sentinel-api-key",
        agentId: "agent-1",
      });
      const { json } = await startServer();

      const native = await json("/api/targets/native-agent/resources");
      expect(native.response.status).toBe(200);
      expect(native.body.targetId).toBe("native-agent");
      expect(native.body.kind).toBe("agent-server");
      expect(native.body.deployment).toMatchObject({
        agentId: "agent-1",
        versionId: "v2",
        deploymentId: "dep-1",
        configHash: "hash-v2",
      });
      expect(native.body.resources.tools.some((tool) => tool.toolId === "tool-refund" && tool.version === 2)).toBe(true);
      expect(native.body.resources.evidenceCapabilities.some((entry) => entry.id === "tool_calls")).toBe(true);
      expect(native.body.observedAt).toEqual(expect.any(String));
      expect(JSON.stringify(native.body)).not.toContain("sentinel-api-key");
      expect(JSON.stringify(native.body)).not.toContain("secret-token");
      expect(JSON.stringify(native.body)).not.toContain("secret-v2");

      const unpinned = await json("/api/targets/unpinned-agent/resources");
      expect(unpinned.response.status).toBe(200);
      expect(unpinned.body.resolution).toMatchObject({ resolved: false, code: "DEPLOYMENT_NOT_PINNED" });
      expect(unpinned.body.deployment.versionId).not.toBe("v2");
      expect(unpinned.body.unverified.some((entry) => entry.code === "DEPLOYMENT_NOT_PINNED")).toBe(true);
      expect(unpinned.body.resources.tools).toEqual([]);

      const fixture = await json("/api/targets/fixture/resources");
      expect(fixture.response.status).toBe(200);
      expect(fixture.body.resolution).toMatchObject({ resolved: false, code: "TARGET_NOT_NATIVE" });
      expect(fixture.body.unverified.some((entry) => entry.code === "TARGET_NOT_NATIVE")).toBe(true);
      expect(fixture.body.resources.tools).toEqual([]);
    } finally {
      await stub.close();
    }
  });

  it("evaluates saved and draft suite readiness through core readiness", async () => {
    const stub = stubAgentServer();
    const baseUrl = await stub.listen();
    try {
      await writeJson(join(root, "targets", "native-agent.yaml"), {
        id: "native-agent",
        title: "Native Agent Server",
        adapter: "agent-server",
        baseUrl,
        apiKey: "sentinel-api-key",
        agentId: "agent-1",
        deploymentId: "dep-1",
      });
      const { json } = await startServer();

      const all = await postJson(json, "/api/suites/refund-suite/readiness", { targetId: "native-agent" });
      expect(all.response.status).toBe(200);
      expect(all.body.readiness.status).toBe("blocked");
      expect(all.body.readiness.deployment.versionId).toBe("v2");
      expect(all.body.readiness.eligibleTaskIds).toEqual(["eligible-task"]);
      expect(all.body.readiness.blockedTaskIds).toEqual(["blocked-task"]);
      expect(all.body.readiness.requirements.find((entry) => entry.requirementId === "refund-tool")?.status).toBe("ready");
      expect(all.body.readiness.requirements.find((entry) => entry.requirementId === "missing-tool")?.status).toBe("missing");

      const eligibleOnly = await postJson(json, "/api/suites/refund-suite/readiness", {
        targetId: "native-agent",
        taskIds: ["eligible-task"],
      });
      expect(eligibleOnly.response.status).toBe(200);
      expect(eligibleOnly.body.readiness.status).toBe("ready");
      expect(eligibleOnly.body.readiness.eligibleTaskIds).toEqual(["eligible-task"]);
      expect(eligibleOnly.body.readiness.blockedTaskIds).toEqual([]);

      const draft = await postJson(json, "/api/suites/readiness", {
        targetId: "native-agent",
        suite: {
          name: "Draft refund suite",
          requirements: [{ id: "refund-tool", kind: "tool", label: "Refund tool", criteria: { toolId: "tool-refund" } }],
          tasks: [
            {
              id: "draft-task",
              title: "Draft task",
              turns: [{ content: "Refund order." }],
              graders: [{ type: "text", op: "contains", value: "ok" }],
              requirementRefs: ["refund-tool"],
            },
          ],
        },
      });
      expect(draft.response.status).toBe(200);
      expect(draft.body.readiness.status).toBe("ready");
      expect(draft.body.readiness.targetId).toBe("native-agent");
      expect(draft.body.readiness.eligibleTaskIds).toEqual(["draft-task"]);
    } finally {
      await stub.close();
    }
  });

  it("enforces submission admission and runs only eligible tasks when allowPartial is true", async () => {
    const stub = stubAgentServer();
    const baseUrl = await stub.listen();
    try {
      await writeJson(join(root, "targets", "native-agent.yaml"), {
        id: "native-agent",
        title: "Native Agent Server",
        adapter: "agent-server",
        baseUrl,
        apiKey: "sentinel-api-key",
        agentId: "agent-1",
        deploymentId: "dep-1",
      });
      const { json } = await startServer();

      const blocked = await postJson(json, "/api/runs", {
        suite: "suites/refund-suite.json",
        target: "targets/native-agent.yaml",
        trials: 1,
        concurrency: 1,
      });
      expect(blocked.response.status).toBe(409);
      expect(blocked.body.error).toMatchObject({ code: "READINESS_BLOCKED" });
      expect(blocked.body.error.readiness.status).toBe("blocked");
      expect(blocked.body.readiness.status).toBe("blocked");
      expect(blocked.body.blockers.length).toBeGreaterThan(0);
      await expect(readFile(cliLog, "utf8")).rejects.toThrow();

      const noEligible = await postJson(json, "/api/runs", {
        suite: "suites/refund-suite.json",
        target: "targets/native-agent.yaml",
        trials: 1,
        concurrency: 1,
        allowPartial: true,
        taskIds: ["blocked-task"],
      });
      expect(noEligible.response.status).toBe(409);
      expect(noEligible.body.error.code).toBe("NO_ELIGIBLE_TASKS");
      expect(noEligible.body.readiness.blockedTaskIds).toEqual(["blocked-task"]);

      const partial = await postJson(json, "/api/runs", {
        suite: "suites/refund-suite.json",
        target: "targets/native-agent.yaml",
        trials: 1,
        concurrency: 1,
        allowPartial: true,
      });
      expect(partial.response.status).toBe(202);
      expect(partial.body.requestedTaskIds).toEqual(["eligible-task", "blocked-task"]);
      expect(partial.body.executedTaskIds).toEqual(["eligible-task"]);
      expect(partial.body.skippedTasks).toMatchObject([
        { taskId: "blocked-task", status: "blocked", reasons: [{ code: "REQUIREMENT_MISSING" }] },
      ]);
      expect(partial.body.coverage).toEqual({
        selected: 2,
        executed: 1,
        skipped: 1,
        complete: false,
        skippedTaskIds: ["blocked-task"],
      });
      expect(partial.body.admission.admitted).toBe(true);
      expect(partial.body.pinnedResources.deployment.versionId).toBe("v2");
      expect(partial.body.executionRecheck.status).toBe("ready");
      await waitForRun(json, partial.body.id);
      const status = await json(`/api/runs/${partial.body.id}/status`);
      expect(status.body.coverage).toEqual(partial.body.coverage);
      expect(status.body.skippedTasks).toEqual(partial.body.skippedTasks);
      expect(status.body.executionRecheck.status).toBe("ready");

      const calls = (await readFile(cliLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("eligible-task");
      expect(calls[0]).not.toContain("blocked-task");
    } finally {
      await stub.close();
    }
  });

  it("admits connection-selected Agent Server agents and leaves plain fixture runs compatible", async () => {
    const stub = stubAgentServer();
    const baseUrl = await stub.listen();
    try {
      await writeJson(join(root, ".runtime", "connections.json"), {
        connections: [
          {
            id: "conn-1",
            label: "Local Agent Server",
            baseUrl,
            apiKey: "sentinel-api-key",
            authType: "apiKey",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      });
      await writeJson(join(root, "suites", "plain-suite.json"), {
        schemaVersion: "1.0",
        id: "plain-suite",
        title: "Plain suite",
        suiteKind: "capability",
        tasks: [
          {
            id: "plain-task",
            title: "Plain task",
            turns: [{ content: "Hello." }],
            graders: [{ type: "text", op: "contains", value: "hello" }],
          },
        ],
      });
      const { json } = await startServer();

      const viaConnection = await postJson(json, "/api/runs", {
        suite: "suites/refund-suite.json",
        connectionId: "conn-1",
        agentId: "agent-1",
        taskIds: ["eligible-task"],
        trials: 1,
        concurrency: 1,
      });
      expect(viaConnection.response.status).toBe(202);
      expect(viaConnection.body.executedTaskIds).toEqual(["eligible-task"]);
      expect(viaConnection.body.pinnedResources.deployment).toMatchObject({
        connectionId: "conn-1",
        agentId: "agent-1",
        versionId: "v2",
        deploymentId: "dep-1",
      });
      await waitForRun(json, viaConnection.body.id);
      const connectionCalls = (await readFile(cliLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(connectionCalls[0]).toEqual(expect.arrayContaining(["--connection", "conn-1", "--agent", "agent-1"]));

      await rm(cliLog, { force: true });
      const fixtureRun = await postJson(json, "/api/runs", {
        suite: "suites/plain-suite.json",
        target: "targets/fixture.yaml",
        taskIds: ["plain-task"],
        trials: 1,
        concurrency: 1,
      });
      expect(fixtureRun.response.status).toBe(202);
      expect(fixtureRun.body.admission).toBeUndefined();
      expect(fixtureRun.body.coverage).toBeUndefined();
      await waitForRun(json, fixtureRun.body.id);
      const fixtureCalls = (await readFile(cliLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(fixtureCalls[0]).toContain("plain-task");
      expect(fixtureCalls[0]).toEqual(expect.arrayContaining(["--target", "targets/fixture.yaml"]));
    } finally {
      await stub.close();
    }
  });

  it("preserves requirement definitions for synthetic task-selection suites", async () => {
    const stub = stubAgentServer();
    const baseUrl = await stub.listen();
    try {
      await writeJson(join(root, "targets", "native-agent.yaml"), {
        id: "native-agent",
        title: "Native Agent Server",
        adapter: "agent-server",
        baseUrl,
        apiKey: "sentinel-api-key",
        agentId: "agent-1",
        deploymentId: "dep-1",
      });
      const { json } = await startServer();
      const selected = await postJson(json, "/api/runs", {
        taskSelections: [{ suitePath: "suites/refund-suite.json", taskId: "eligible-task" }],
        target: "targets/native-agent.yaml",
        trials: 1,
        concurrency: 1,
      });
      expect(selected.response.status).toBe(202);
      expect(selected.body.requestedTaskIds).toEqual(["eligible-task"]);
      expect(selected.body.executedTaskIds).toEqual(["eligible-task"]);
      expect(selected.body.admission.readiness.requirements.some((entry) => entry.requirementId === "refund-tool" && entry.status === "ready")).toBe(true);
      await waitForRun(json, selected.body.id);
    } finally {
      await stub.close();
    }
  });

  it("persists direct admission provenance with the result bundle so restarts do not erase it", async () => {
    const stub = stubAgentServer();
    const baseUrl = await stub.listen();
    try {
      await writeJson(join(root, "targets", "native-agent.yaml"), {
        id: "native-agent",
        title: "Native Agent Server",
        adapter: "agent-server",
        baseUrl,
        apiKey: "sentinel-api-key",
        agentId: "agent-1",
        deploymentId: "dep-1",
      });
      const first = await startServer();
      const partial = await postJson(first.json, "/api/runs", {
        suite: "suites/refund-suite.json",
        target: "targets/native-agent.yaml",
        trials: 1,
        concurrency: 1,
        allowPartial: true,
      });
      expect(partial.response.status).toBe(202);
      const finished = await waitForRun(first.json, partial.body.id);
      const bundle = finished.bundle;
      expect(bundle).toEqual(expect.any(String));

      const persisted = JSON.parse(await readFile(join(root, "results", bundle, "direct-run.json"), "utf8"));
      expect(persisted.schemaVersion).toBe("1.0");
      expect(persisted.requestedTaskIds).toEqual(["eligible-task", "blocked-task"]);
      expect(persisted.executedTaskIds).toEqual(["eligible-task"]);
      expect(persisted.coverage).toEqual(partial.body.coverage);
      expect(persisted.skippedTasks).toEqual(partial.body.skippedTasks);
      expect(persisted.admission.admitted).toBe(true);
      expect(persisted.pinnedResources.deployment.versionId).toBe("v2");
      expect(persisted.executionRecheck.status).toBe("ready");
      expect(JSON.stringify(persisted)).not.toContain("sentinel-api-key");
      expect(JSON.stringify(persisted)).not.toContain("secret-token");

      const second = await startServer();
      const listed = await second.json("/api/results?enriched=1");
      const entry = listed.body.results.find((item) => item.bundle === bundle);
      expect(entry).toBeTruthy();
      expect(entry.summary.coverage).toEqual(partial.body.coverage);
      expect(entry.summary.skippedTasks).toEqual(partial.body.skippedTasks);
      expect(entry.summary.pinnedResources.deployment.versionId).toBe("v2");
      expect(entry.summary.executionRecheck.status).toBe("ready");
      expect(entry.pinnedResources.deployment.versionId).toBe("v2");

      const detail = await second.json(`/api/results/${encodeURIComponent(bundle)}`);
      expect(detail.response.status).toBe(200);
      expect(detail.body.summary.coverage).toEqual(partial.body.coverage);
      expect(detail.body.summary.admission.admitted).toBe(true);
      expect(detail.body.pinnedResources.deployment.versionId).toBe("v2");
      expect(detail.body.files.some((file) => file.path === "direct-run.json")).toBe(true);
    } finally {
      await stub.close();
    }
  });

  it("refuses to dispatch when direct provenance cannot be persisted", async () => {
    const stub = stubAgentServer();
    const baseUrl = await stub.listen();
    const resultsPath = join(root, "results");
    const backupPath = join(root, "results-provenance-backup");
    try {
      await writeJson(join(root, "targets", "native-agent.yaml"), {
        id: "native-agent",
        title: "Native Agent Server",
        adapter: "agent-server",
        baseUrl,
        apiKey: "sentinel-api-key",
        agentId: "agent-1",
        deploymentId: "dep-1",
      });
      const { json } = await startServer();
      await rename(resultsPath, backupPath);
      await writeFile(resultsPath, "not a directory", "utf8");
      try {
        const failed = await postJson(json, "/api/runs", {
          suite: "suites/refund-suite.json",
          target: "targets/native-agent.yaml",
          taskIds: ["eligible-task"],
          trials: 1,
          concurrency: 1,
        });
        expect(failed.response.status).toBe(500);
        expect(String(failed.body.error)).toContain("persist direct run provenance");
        await expect(readFile(cliLog, "utf8")).rejects.toThrow();
      } finally {
        await rm(resultsPath, { force: true });
        await rename(backupPath, resultsPath);
      }
    } finally {
      await rm(resultsPath, { recursive: true, force: true }).catch(() => undefined);
      await rename(backupPath, resultsPath).catch(() => undefined);
      await stub.close();
    }
  });

  it("rechecks deployed resources before execution and fails closed when they change", async () => {
    const stub = stubAgentServer({
      onAgentCall(call, state) {
        if (call === 2) state.configHash = "hash-v3";
      },
    });
    const baseUrl = await stub.listen();
    try {
      await writeJson(join(root, "targets", "native-agent.yaml"), {
        id: "native-agent",
        title: "Native Agent Server",
        adapter: "agent-server",
        baseUrl,
        apiKey: "sentinel-api-key",
        agentId: "agent-1",
        deploymentId: "dep-1",
      });
      const { json } = await startServer();

      const changed = await postJson(json, "/api/runs", {
        suite: "suites/refund-suite.json",
        target: "targets/native-agent.yaml",
        trials: 1,
        concurrency: 1,
        taskIds: ["eligible-task"],
      });
      expect(changed.response.status).toBe(409);
      expect(changed.body.error.code).toBe("READINESS_CHANGED");
      expect(changed.body.executionRecheck.status).toBe("changed");
      expect(changed.body.executionRecheck.reasons.some((reason) => reason.code === "DEPLOYMENT_CONFIG_CHANGED")).toBe(true);
      expect(stub.calls()).toBe(2);
      await expect(readFile(cliLog, "utf8")).rejects.toThrow();
    } finally {
      await stub.close();
    }
  });
});
