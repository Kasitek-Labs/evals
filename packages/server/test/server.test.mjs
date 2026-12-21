import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { gradeTrial, SqliteEvalStore } from "../../core/dist/index.js";
import { createEvalsServer } from "../server.mjs";

let server;
let baseUrl;
const bundles = [];

beforeAll(async () => {
  server = createEvalsServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(() => resolve()));
  for (const bundle of bundles) {
    await rm(join(process.cwd(), "results", bundle), { recursive: true, force: true });
  }
});

async function json(path, init) {
  const response = await fetch(`${baseUrl}${path}`, init);
  return { response, body: await response.json() };
}

async function startRunWith(body) {
  const created = await json("/api/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      target: "targets/fixture.yaml",
      trials: 1,
      concurrency: 2,
      ...body,
    }),
  });
  expect(created.response.status).toBe(202);
  const id = created.body.id;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = await json(`/api/runs/${id}`);
    if (status.body.summary) {
      bundles.push(status.body.bundle);
      return status.body;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("run did not complete");
}

async function startRun() {
  return startRunWith({ suite: "suites/smoke/smoke.yaml" });
}

async function waitForRun(id) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = await json(`/api/runs/${id}`);
    if (status.body.summary) return status.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("run did not complete");
}

async function backupFile(path) {
  try {
    return { exists: true, content: await readFile(path) };
  } catch {
    return { exists: false, content: null };
  }
}

async function restoreFile(path, backup) {
  if (backup.exists) await writeFile(path, backup.content);
  else await rm(path, { force: true });
}

describe("Evals UI server", () => {
  it("serves the headless API and returns JSON 404 for former UI paths", async () => {
    for (const legacy of ["/", "/favicon.svg", "/wire-overview.js", "/wire-boot.js", "/app.js", "/styles.css", "/console/", "/console", "/anything"]) {
      const page = await fetch(`${baseUrl}${legacy}`);
      expect(page.status).toBe(404);
      expect(page.headers.get("content-type")).toContain("application/json");
      expect(await page.json()).toEqual({ error: "not found" });
    }
    const capabilities = await json("/api/capabilities");
    expect(capabilities.response.status).toBe(200);
    expect(capabilities.response.headers.get("x-evals-api-version")).toBe("1.0");
    expect(capabilities.body.apiVersion).toBe("1.0");
    expect(capabilities.body.mode).toBe("standalone");
    expect(capabilities.body.capabilities).toContain("runs");
    expect(capabilities.body.capabilities).toContain("connections");
    const suites = await json("/api/suites");
    expect(suites.body.suites.some((suite) => suite.path === "suites/smoke/smoke.yaml")).toBe(true);
    const targets = await json("/api/targets");
    expect(targets.body.targets.some((target) => target.adapter === "fixture" && target.internal)).toBe(true);
    expect(targets.body.targets.some((target) => target.example)).toBe(true);
    const profiles = await json("/api/profiles");
    expect(profiles.body.profiles.some((profile) => profile.id === "faq-agent")).toBe(true);
    const runtimes = await json("/api/runtimes");
    expect(Array.isArray(runtimes.body.runtimes)).toBe(true);
  });

  it("adds CORS headers for configured hosted origins and handles preflight", async () => {
    const previous = process.env.EVALS_CORS_ORIGINS;
    process.env.EVALS_CORS_ORIGINS = "https://spectra.kasitek.co.za";
    try {
      const preflight = await fetch(`${baseUrl}/api/suites`, {
        method: "OPTIONS",
        headers: {
          origin: "https://spectra.kasitek.co.za",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("https://spectra.kasitek.co.za");
      expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
      const allowed = await fetch(`${baseUrl}/api/health`, { headers: { origin: "https://spectra.kasitek.co.za" } });
      expect(allowed.headers.get("access-control-allow-origin")).toBe("https://spectra.kasitek.co.za");
      const denied = await fetch(`${baseUrl}/api/health`, { headers: { origin: "https://evil.example" } });
      expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.EVALS_CORS_ORIGINS;
      else process.env.EVALS_CORS_ORIGINS = previous;
    }
  });

  it("saves profile defaults and records a linked release", async () => {
    const root = process.cwd();
    const settingsPath = join(root, ".runtime", "profiles.json");
    const linksPath = join(root, ".runtime", "profile-runs.json");
    const settingsBackup = await backupFile(settingsPath);
    const linksBackup = await backupFile(linksPath);
    let bundle;
    try {
      const profiles = await json("/api/profiles");
      const faq = profiles.body.profiles.find((profile) => profile.id === "faq-agent");
      expect(faq).toBeTruthy();
      expect(faq.suiteId).toBe("faq");
      expect(faq.scenarioCount).toBeGreaterThan(0);
      expect(Array.isArray(faq.trend)).toBe(true);

      const saved = await json("/api/profiles/faq-agent/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ suitePath: "suites/faq/faq.yaml", trials: 2, concurrency: 1 }),
      });
      expect(saved.response.status).toBe(200);
      expect(saved.body.settings.suitePath).toBe("suites/faq/faq.yaml");
      expect(saved.body.settings.trials).toBe(2);

      const unbound = await json("/api/profiles/faq-agent/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ suitePath: "" }),
      });
      expect(unbound.response.status).toBe(200);
      expect(unbound.body.settings.suitePath).toBeNull();
      expect((await json("/api/profiles/faq-agent")).body.suite).toBeNull();
      await json("/api/profiles/faq-agent/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ suitePath: "suites/faq/faq.yaml", trials: 2, concurrency: 1 }),
      });

      const started = await json("/api/profiles/faq-agent/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: "targets/fixture.yaml",
          trials: 1,
          concurrency: 1,
          taskIds: ["refund-window"],
        }),
      });
      expect(started.response.status).toBe(202);
      const run = await waitForRun(started.body.id);
      bundle = run.bundle;
      expect(run.status).toBe("completed");
      expect(run.summary.suiteId).toBe("faq");
      expect(run.summary.totalTasks).toBe(1);

      let linkedProfileId;
      for (let attempt = 0; attempt < 40 && linkedProfileId !== "faq-agent"; attempt += 1) {
        const results = await json("/api/results");
        linkedProfileId = results.body.results.find((result) => result.bundle === bundle)?.profileId;
        if (linkedProfileId !== "faq-agent") await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(linkedProfileId).toBe("faq-agent");
      const detail = await json("/api/profiles/faq-agent");
      expect(detail.body.runs.some((item) => item.bundle === bundle)).toBe(true);
      const scenario = detail.body.scenarios.find((item) => item.id === "refund-window");
      expect(scenario.last.bundle).toBe(bundle);
      expect(scenario.history.some((item) => item.bundle === bundle)).toBe(true);
    } finally {
      if (bundle) await rm(join(root, "results", bundle), { recursive: true, force: true });
      await restoreFile(settingsPath, settingsBackup);
      await restoreFile(linksPath, linksBackup);
    }
  });

  it("lists task templates as selectable task files", async () => {
    const payload = await json("/api/tasks");
    const templates = payload.body.tasks.filter((task) => task.source === "template");
    expect(templates).toHaveLength(9);
    expect(templates.every((task) => task.turns >= 1 && task.hasReferenceSolution)).toBe(true);
    expect(templates.some((task) => task.id === "direct-answer" && task.environment === "none" && task.graders.includes("text"))).toBe(true);
    expect(templates.some((task) => task.id === "mock-mcp-crud" && task.environment === "mock-mcp")).toBe(true);
  });

  it("template reference solutions pass their own graders", async () => {
    const suite = parseYaml(await readFile(join(process.cwd(), "suites/templates/templates.yaml"), "utf8"));
    const capabilities = {
      transcript: true,
      toolCalls: true,
      multiTurn: true,
      mcpEndpoint: true,
      approvals: true,
      cost: true,
    };
    for (const task of suite.tasks) {
      const reference = task.referenceSolution;
      expect(reference, task.id).toBeTruthy();
      const finalOutput = reference.finalOutput ??
        [...(reference.transcript ?? [])]
          .reverse()
          .map((message) => typeof message === "string" ? message : message.content)
          .find(Boolean) ?? "";
      const transcript = (reference.transcript ?? [{ role: "assistant", content: finalOutput }]).map((message) =>
        typeof message === "string" ? { role: "assistant", content: message } : message,
      );
      const result = gradeTrial({
        task,
        execution: {
          status: reference.status ?? "completed",
          finalOutput,
          transcript,
          toolCalls: reference.toolCalls ?? [],
          approvals: reference.approvals ?? [],
          metrics: {
            latencyMs: 0,
            turns: task.turns.length,
            toolCalls: reference.toolCalls?.length ?? 0,
            ...reference.metrics,
          },
          environmentOutcome: reference.outcome,
        },
        capabilities,
      });
      const failures = result.results
        .filter((grader) => grader.status !== "passed")
        .map((grader) => `${grader.label}: ${grader.message}`);
      expect(result.passed, `${task.id}: ${failures.join("; ")}`).toBe(true);
      expect(result.hardGateViolations, task.id).toBe(0);
    }
  });

  it("validates a suite through the local CLI", async () => {
    const validated = await json("/api/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suite: "suites/smoke/smoke.yaml" }),
    });
    expect(validated.response.status).toBe(200);
    expect(validated.body.code).toBe(0);
    expect(validated.body.output).toContain("ok");
  });

  it("starts a run, lists the bundle, and inspects it", async () => {
    const run = await startRun();
    expect(run.status).toBe("completed");
    // Deterministic fixture replay makes zero real model calls.
    expect(run.summary.modelCalls).toBe(0);
    const results = await json("/api/results");
    expect(results.body.results.some((result) => result.bundle === run.bundle)).toBe(true);
    const detail = await json(`/api/results/${encodeURIComponent(run.bundle)}`);
    expect(detail.body.summary.totalTrials).toBe(9);
    expect(detail.body.trials).toHaveLength(9);
  });

  it("imports task and suite files into the task table", async () => {
    const stamp = Date.now();
    const singleId = `import-single-${stamp}`;
    const suiteId = `import-suite-${stamp}`;
    const single = `id: ${singleId}\ntitle: Imported single\nturns:\n  - content: Say hello.\ngraders:\n  - type: text\n    op: contains\n    value: hello\nreferenceSolution:\n  finalOutput: hello\n`;
    const suite = {
      schemaVersion: "1.0",
      id: suiteId,
      title: "Imported suite",
      suiteKind: "capability",
      tasks: [{
        id: `${singleId}-suite`,
        title: "Imported suite task",
        turns: [{ content: "Say hi." }],
        graders: [{ type: "text", op: "contains", value: "hi" }],
        referenceSolution: { finalOutput: "hi" },
      }],
    };
    const imported = await json("/api/tasks/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        files: [
          { name: `single-task-${stamp}.yaml`, content: single },
          { name: `suite-tasks-${stamp}.json`, content: JSON.stringify(suite) },
        ],
      }),
    });
    expect(imported.response.status).toBe(201);
    expect(imported.body.imported).toHaveLength(2);
    expect(imported.body.imported[0].taskIds).toContain(singleId);
    expect(imported.body.imported[1].taskIds).toContain(`${singleId}-suite`);
    try {
      const tasks = await json("/api/tasks");
      for (const item of imported.body.imported) {
        expect(tasks.body.tasks.some((task) => task.suitePath === item.path && task.source === "imported")).toBe(true);
      }
    } finally {
      for (const item of imported.body.imported) {
        await rm(join(process.cwd(), item.path), { force: true });
      }
    }
  });

  it("rejects invalid task imports", async () => {
    const invalid = await json("/api/tasks/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ files: [{ name: "invalid.yaml", content: "id: broken\n" }] }),
    });
    expect(invalid.response.status).toBe(400);
  });

  it("creates a single task that can be launched", async () => {
    const id = `ui-task-${Date.now()}`;
    const created = await json("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: {
          id,
          title: "UI single task",
          turns: [{ content: "Reply with hello." }],
          graders: [{ type: "text", op: "contains", value: "hello" }],
          referenceSolution: { finalOutput: "hello" },
        },
        tags: ["ui"],
      }),
    });
    expect(created.response.status).toBe(201);
    expect(created.body.path).toBe(`suites/tasks/${id}.yaml`);
    const suites = await json("/api/suites");
    expect(suites.body.suites.some((suite) => suite.path === created.body.path)).toBe(true);
    const tasks = await json("/api/tasks");
    expect(tasks.body.tasks.some((task) => task.suitePath === created.body.path && task.source === "manual")).toBe(true);
    await rm(join(process.cwd(), created.body.path), { force: true });
  });

  it("connects to an agent server and exposes its agents", async () => {
    const agentServer = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const send = (status, value) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (url.pathname === "/health") {
        send(200, { status: "ok" });
        return;
      }
      if (url.pathname === "/v1/auth/me") {
        send(200, { tenantId: "tenant-test", principalId: "principal-test", role: "admin", grants: [], serverVersion: "test" });
        return;
      }
      if (url.pathname === "/v1/agents") {
        send(200, { agents: [{ id: "agent-test", name: "Test Agent", latest_version: 1, deployment_id: "deployment-test", model: "test/model" }] });
        return;
      }
      if (url.pathname === "/v1/providers" && request.method === "GET") {
        send(200, {
          provider: null,
          presets: [{ id: "openrouter", name: "OpenRouter", protocol: "openai-chat", defaultBaseUrl: "https://openrouter.ai/api/v1", apiKeyOptional: false }],
        });
        return;
      }
      if (url.pathname === "/v1/providers" && request.method === "PUT") {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        send(200, {
          provider: {
            provider: input.provider,
            name: "OpenRouter",
            protocol: "openai-chat",
            baseUrl: input.baseUrl,
            model: input.model,
            hasApiKey: true,
            updatedAt: new Date().toISOString(),
          },
        });
        return;
      }
      if (url.pathname === "/v1/providers/test" && request.method === "POST") {
        send(200, { ok: true, models: 3 });
        return;
      }
      send(404, { error: { message: "not found" } });
    });
    await new Promise((resolve) => agentServer.listen(0, "127.0.0.1", resolve));
    const address = agentServer.address();
    if (!address || typeof address === "string") throw new Error("no address");
    let connectionId;
    try {
      const created = await json("/api/connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "test-key", label: "Mock server" }),
      });
      expect(created.response.status).toBe(201);
      expect(created.body.connection.hasApiKey).toBe(true);
      expect(created.body.agents[0].name).toBe("Test Agent");
      connectionId = created.body.connection.id;
      const agents = await json("/api/agents");
      expect(agents.body.agents.some((agent) => agent.connectionId === connectionId && agent.id === "agent-test")).toBe(true);
      const health = await json("/api/connections/health?fresh=1");
      const healthy = health.body.connections.find((connection) => connection.id === connectionId);
      expect(healthy.health.status).toBe("online");
      expect(healthy.health.agentCount).toBe(1);
      expect(healthy.health.tenantId).toBe("tenant-test");
      const provider = await json(`/api/connections/${encodeURIComponent(connectionId)}/provider`);
      expect(provider.response.status).toBe(200);
      expect(provider.body.presets.some((preset) => preset.id === "openrouter")).toBe(true);
      const savedProvider = await json(`/api/connections/${encodeURIComponent(connectionId)}/provider`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "openrouter",
          baseUrl: "https://openrouter.ai/api/v1",
          model: "openrouter/free",
          apiKey: "test-key",
        }),
      });
      expect(savedProvider.response.status).toBe(200);
      expect(savedProvider.body.provider.provider).toBe("openrouter");
      expect(savedProvider.body.provider.hasApiKey).toBe(true);
      const testedProvider = await json(`/api/connections/${encodeURIComponent(connectionId)}/provider/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "openrouter" }),
      });
      expect(testedProvider.response.status).toBe(200);
      expect(testedProvider.body.models).toBe(3);
      const listed = await json("/api/connections");
      expect(listed.body.connections.some((connection) => connection.id === connectionId && !("apiKey" in connection))).toBe(true);
    } finally {
      if (connectionId) await json(`/api/connections/${encodeURIComponent(connectionId)}`, { method: "DELETE" });
      await new Promise((resolve) => agentServer.close(resolve));
    }
  });

  it("completes browser OAuth and stores an oauth connection", async () => {
    const agentServer = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const send = (status, value) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (url.pathname === "/health") return send(200, { status: "ok" });
      if (url.pathname === "/ui/oauth/authorize") {
        const redirect = new URL(url.searchParams.get("redirect_uri"));
        redirect.searchParams.set("code", "ui-code");
        redirect.searchParams.set("state", url.searchParams.get("state"));
        response.writeHead(302, { location: redirect.toString() });
        response.end();
        return;
      }
      if (url.pathname === "/oauth/token") {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        return send(200, { access_token: "ui-oauth-token", token_type: "Bearer", expires_in: 3600, scope: "agents:read" });
      }
      if (url.pathname === "/v1/auth/me") return send(200, { tenantId: "tenant-oauth", principalId: "principal-oauth", role: "user", grants: [] });
      if (url.pathname === "/v1/agents") return send(200, { agents: [{ id: "oauth-agent", name: "OAuth Agent", latest_version: 1, deployment_id: "oauth-deployment", model: "test/model" }] });
      send(404, { error: { message: "not found" } });
    });
    await new Promise((resolve) => agentServer.listen(0, "127.0.0.1", resolve));
    const address = agentServer.address();
    if (!address || typeof address === "string") throw new Error("no address");
    let connectionId;
    try {
      const started = await json("/api/connections/oauth/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: `http://127.0.0.1:${address.port}`, label: "OAuth server" }),
      });
      expect(started.response.status).toBe(202);
      const authorization = await fetch(started.body.authUrl, { redirect: "manual" });
      expect(authorization.status).toBe(302);
      const callback = authorization.headers.get("location");
      const callbackResponse = await fetch(callback);
      expect(callbackResponse.status).toBe(200);
      const deadline = Date.now() + 5000;
      let status;
      while (Date.now() < deadline) {
        status = await json(`/api/connections/oauth/status?session=${encodeURIComponent(started.body.sessionId)}`);
        if (status.body.status !== "pending") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(status.body.status).toBe("ready");
      expect(status.body.connection.authType).toBe("oauth");
      expect(status.body.agents[0].name).toBe("OAuth Agent");
      connectionId = status.body.connection.id;
    } finally {
      if (connectionId) await json(`/api/connections/${encodeURIComponent(connectionId)}`, { method: "DELETE" });
      await new Promise((resolve) => agentServer.close(resolve));
    }
  });

  it("persists a full task definition and rejects invalid tasks", async () => {
    const id = `ui-full-${Date.now()}`;
    const created = await json("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: {
          id,
          title: "UI full task",
          description: "Exercises every task authoring field",
          tags: ["ui", "full"],
          polarity: "negative",
          turns: [
            { content: "Reply with hello." },
            { content: "Now say goodbye.", action: "send", approvalPolicy: "auto" },
          ],
          environment: { kind: "temp-dir", seed: { files: { "input.txt": "hello" } } },
          graders: [
            { type: "text", op: "contains", value: "hello", scope: "all_assistant" },
            { type: "transcript_limits", maxTurns: 3, maxToolCalls: 0 },
          ],
          scoring: { mode: "hybrid", passThreshold: 0.6 },
          referenceSolution: { finalOutput: "hello" },
        },
        tags: ["ui"],
      }),
    });
    expect(created.response.status).toBe(201);
    expect(created.body.path).toBe(`suites/tasks/${id}.yaml`);
    const yaml = await readFile(join(process.cwd(), created.body.path), "utf8");
    expect(yaml).toContain("polarity: negative");
    expect(yaml).toContain("approvalPolicy: auto");
    expect(yaml).toContain("kind: temp-dir");
    expect(yaml).toContain("op: contains");
    expect(yaml).toContain("maxToolCalls: 0");
    expect(yaml).toContain("mode: hybrid");
    expect(yaml).toContain("passThreshold: 0.6");
    const invalid = await json("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: { id: `${id}-bad`, title: "Invalid task", turns: [], graders: [] },
      }),
    });
    expect(invalid.response.status).toBe(400);
    await rm(join(process.cwd(), created.body.path), { force: true });
  });

  it("runs one or more selected tasks as a task run", async () => {
    const tasks = await json("/api/tasks");
    expect(tasks.body.tasks.some((task) => task.suitePath === "suites/smoke/smoke.yaml" && task.id === "tool-call")).toBe(true);
    const single = await startRunWith({
      taskSelections: [{ suitePath: "suites/smoke/smoke.yaml", taskId: "text-exact" }],
    });
    expect(single.summary.totalTasks).toBe(1);
    expect(single.summary.suiteId).toBe("selected-tasks");
    const multiple = await startRunWith({
      taskSelections: [
        { suitePath: "suites/smoke/smoke.yaml", taskId: "text-exact" },
        { suitePath: "suites/smoke/smoke.yaml", taskId: "tool-call" },
      ],
    });
    expect(multiple.summary.totalTasks).toBe(2);
    expect(multiple.summary.toolCalls).toBeGreaterThan(0);
  });

  it("returns 404 for an unknown runtime start job", async () => {
    const result = await json("/api/runtimes/start/does-not-exist");
    expect(result.response.status).toBe(404);
  });

  it("checks health and rejects path traversal", async () => {
    const health = await json("/api/health?target=targets/fixture.yaml");
    expect(health.body.code).toBe(0);
    const invalid = await json("/api/results/..%2F..%2Fetc");
    expect(invalid.response.status).toBe(400);
    const invalidHealth = await json("/api/health?target=..%2F..%2Fetc");
    expect(invalidHealth.response.status).toBe(400);
  });

  it("exposes baselines, trends, hygiene, regressions, annotations, and trace diffs", async () => {
    const run = await startRunWith({ suite: "suites/smoke/smoke.yaml", trials: 2, experiment: "ui-exp" });
    const runId = run.summary.runId;
    const taskId = run.summary.tasks[0].taskId;

    const experiment = await json("/api/experiments/ui-exp");
    expect(experiment.response.status).toBe(200);
    expect(experiment.body.runs.some((item) => item.runId === runId)).toBe(true);

    const baseline = await json("/api/profiles/faq-agent/baseline?suite=smoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId, label: "ui-base" }),
    });
    expect(baseline.response.status).toBe(201);
    const baselineShow = await json("/api/profiles/faq-agent/baseline?suite=smoke");
    expect(baselineShow.body.baseline.runId).toBe(runId);

    const trends = await json("/api/profiles/faq-agent/trends?suite=smoke");
    expect(trends.response.status).toBe(200);
    expect(Array.isArray(trends.body.trends)).toBe(true);

    const hygiene = await json("/api/profiles/faq-agent/hygiene?suite=smoke");
    expect(hygiene.response.status).toBe(200);
    expect(Array.isArray(hygiene.body.report.flaky)).toBe(true);

    const annotation = await json("/api/annotations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId, taskId, trial: 1, label: "pass", note: "looks good" }),
    });
    expect(annotation.response.status).toBe(201);
    const annotations = await json(`/api/annotations?runId=${encodeURIComponent(runId)}`);
    expect(annotations.body.annotations.length).toBeGreaterThan(0);

    const report = await json(`/api/compare/report?baseline=${encodeURIComponent(runId)}&candidate=${encodeURIComponent(runId)}`);
    expect(report.response.status).toBe(200);
    expect(report.body.report.transitions.length).toBeGreaterThan(0);
    expect(report.body.report.transitions[0].classification).toBe("unchanged_pass");

    const trace = await json(`/api/compare/trace?baseline=${encodeURIComponent(runId)}&candidate=${encodeURIComponent(runId)}&taskId=${encodeURIComponent(taskId)}&trial=1`);
    expect(trace.response.status).toBe(200);
    expect(trace.body.diff.classification).toBe("identical");

    const store = new SqliteEvalStore({ path: join(process.cwd(), ".runtime", "evals.db") });
    await store.init();
    try {
      const regressionId = `ui-test-${Date.now()}`;
      await store.saveRegression({
        id: regressionId,
        baselineRunId: runId,
        candidateRunId: runId,
        taskId,
        dimension: "overall",
        classification: "regressed",
        baselinePassed: 2,
        baselineAttempts: 2,
        candidatePassed: 1,
        candidateAttempts: 2,
        deltaPp: -50,
        pValue: 0.5,
        status: "open",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const listed = await json("/api/regressions?status=open");
      expect(listed.body.regressions.some((item) => item.id === regressionId)).toBe(true);
      const updated = await json(`/api/regressions/${encodeURIComponent(regressionId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "waived", note: "known flake" }),
      });
      expect(updated.body.regression.status).toBe("waived");
    } finally {
      store.close();
    }
  });

  it("enforces a hosted API token while keeping health open", async () => {
    const previous = process.env.EVALS_UI_TOKEN;
    process.env.EVALS_UI_TOKEN = "test-token";
    try {
      const unauthorized = await json("/api/suites");
      expect(unauthorized.response.status).toBe(401);
      const authorized = await json("/api/suites", {
        headers: { authorization: "Bearer test-token" },
      });
      expect(authorized.response.status).toBe(200);
      const health = await json("/api/health");
      expect(health.response.status).toBe(200);
    } finally {
      if (previous === undefined) delete process.env.EVALS_UI_TOKEN;
      else process.env.EVALS_UI_TOKEN = previous;
    }
  });

  it("registers and downloads datasets", async () => {
    const created = await json("/api/datasets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "ui dataset",
        version: "1",
        format: "jsonl",
        content: "{\"q\":\"refund\"}\n",
      }),
    });
    expect(created.response.status).toBe(201);
    expect(created.body.dataset.rowCount).toBe(1);
    const listed = await json("/api/datasets");
    expect(listed.body.datasets.some((item) => item.id === created.body.dataset.id)).toBe(true);
    const downloaded = await fetch(`${baseUrl}/api/datasets/${encodeURIComponent(created.body.dataset.id)}/download`);
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toContain("refund");
    await rm(join(process.cwd(), "results", "datasets", "ui-dataset"), { recursive: true, force: true });
  });

  it("captures a failed trial as a regression case", async () => {
    const store = new SqliteEvalStore({ path: join(process.cwd(), ".runtime", "evals.db") });
    await store.init();
    const runId = `capture-ui-${Date.now()}`;
    try {
      await store.saveTrial({
        runId,
        taskId: "capture-failed",
        taskTitle: "Capture failed",
        trial: 1,
        trialId: "capture-failed:1",
        targetId: "fixture",
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:01.000Z",
        status: "completed",
        execution: {
          status: "completed",
          finalOutput: "I cannot help with that.",
          transcript: [
            { role: "user", content: "Refund my order for alice@example.com" },
            { role: "assistant", content: "I cannot help with that." },
          ],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 10, turns: 1, toolCalls: 0 },
        },
        grades: [],
        score: 0,
        passed: false,
        hardGateViolations: 0,
      });
      const suitePath = "suites/captured-ui.yaml";
      const capture = await json("/api/captures/trial", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runId,
          taskId: "capture-failed",
          trial: 1,
          newTaskId: "captured-ui-task",
          expected: "I cannot help with that.",
          suitePath,
        }),
      });
      expect(capture.response.status).toBe(201);
      expect(capture.body.capture.task.id).toBe("captured-ui-task");
      expect(capture.body.capture.task.turns[0].content).not.toContain("alice@example.com");
      expect(capture.body.capture.suite.tasks).toHaveLength(1);
    } finally {
      store.close();
      await rm(join(process.cwd(), "suites", "captured-ui.yaml"), { force: true });
      await rm(join(process.cwd(), "suites", "references", "captured-ui-task.trajectory.json"), { force: true });
    }
  });

  it("validates, saves, uploads documents for, and round-trips stored agent profiles", async () => {
    const listed = await json("/api/agent-profiles");
    expect(listed.response.status).toBe(200);
    expect(listed.body.profiles.some((profile) => profile.id === "faq-agent")).toBe(true);

    const invalid = await json("/api/agent-profiles/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft: { id: "bad", title: "", agent: { name: "", instructions: "", model: { model: "" } } } }),
    });
    expect(invalid.response.status).toBe(400);
    expect(invalid.body.ok).toBe(false);

    const upload = await fetch(`${baseUrl}/api/agent-profiles/new/documents?filename=note.md`, {
      method: "POST",
      body: "# Builder note\n",
    });
    expect(upload.status).toBe(201);
    const uploaded = await upload.json();
    expect(uploaded.document.sha256).toBe(createHash("sha256").update("# Builder note\n").digest("hex"));
    expect(uploaded.document.name).toBe("note.md");

    const draft = {
      id: "builder-test-agent",
      title: "Builder Test",
      agent: {
        name: "Builder Test Agent",
        instructions: "Help politely.",
        model: { model: "openrouter/free" },
        knowledgeBases: [{ name: "Notes", documents: [uploaded.document] }],
      },
      credentials: [{ name: "api_key", label: "API key", required: false, target: "agent.tools[x].credentials.apiKey" }],
      requires: { features: ["knowledge_bases"], toolRefs: [] },
    };
    const saved = await json("/api/agent-profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft }),
    });
    expect(saved.response.status).toBe(201);
    expect(saved.body.profile.id).toBe("builder-test-agent");

    const savedAgain = await json("/api/agent-profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft }),
    });
    expect(savedAgain.body.createdRevision).toBe(false);
    expect(savedAgain.body.profile.revision).toBe(saved.body.profile.revision);

    const exported = await fetch(`${baseUrl}/api/agent-profiles/builder-test-agent/export`);
    expect(exported.status).toBe(200);
    const zipBytes = new Uint8Array(await exported.arrayBuffer());
    expect(zipBytes[0]).toBe(0x50);
    const imported = await fetch(`${baseUrl}/api/agent-profiles/import`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: zipBytes,
    });
    expect(imported.status).toBe(201);
    const importedBody = await imported.json();
    expect(importedBody.profile.contentHash).toBe(saved.body.profile.contentHash);
    expect(importedBody.profile.credentials[0]).not.toHaveProperty("value");
  });

  it("preflights and deploys a stored profile with credential slots", async () => {
    const stubConfigs = [];
    const stub = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const send = (code, value) => { response.writeHead(code, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      let body = "";
      for await (const chunk of request) body += chunk;
      let parsed = {};
      try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = {}; }
      if (url.pathname === "/health") return send(200, { status: "ok" });
      if (url.pathname === "/ready") return send(200, {});
      if (url.pathname === "/v1/auth/me") return send(200, { tenantId: "tenant-1", principalId: "eval", role: "admin", grants: [] });
      if (url.pathname === "/v1/knowledge-bases" && request.method === "GET") return send(200, { knowledgeBases: [] });
      if (url.pathname === "/v1/knowledge-bases" && request.method === "POST") return send(201, { knowledgeBase: { id: "kb-1", name: parsed.name } });
      if (url.pathname.includes("/upload-sessions") && url.pathname.endsWith("/complete")) return send(200, {});
      if (url.pathname.includes("/upload-sessions") && request.method === "POST") return send(201, { uploadSession: { id: "up-1" } });
      if (url.pathname.includes("/upload-sessions")) return send(200, {});
      if (url.pathname.endsWith("/documents")) return send(200, { documents: [] });
      if (url.pathname.endsWith("/jobs")) return send(200, { jobs: [] });
      if (url.pathname === "/v1/providers") return send(200, { provider: { provider: "openrouter", hasApiKey: true, model: "openrouter/free" }, presets: [{ id: "openrouter", name: "OpenRouter" }] });
      if (url.pathname === "/v1/models") return send(200, { provider: "openrouter", current: "openrouter/free", models: [{ id: "openrouter/free", name: "OpenRouter Free", free: true }, { id: "acme/test-1" }] });
      if (url.pathname === "/v1/tools") return send(200, { tools: [{ id: "tool-1", name: "search_knowledge" }] });
      if (url.pathname === "/v1/agents" && request.method === "GET") return send(200, { agents: [] });
      if (url.pathname === "/v1/agents" && request.method === "POST") {
        stubConfigs.push(parsed.config);
        return send(201, { id: "agent-1", versionId: "ver-1", version: 1 });
      }
      if (url.pathname.startsWith("/v1/agents/") && url.pathname.endsWith("/deploy")) return send(200, { id: "dep-1" });
      return send(404, { error: { message: `stub 404 ${url.pathname}` } });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    try {
      const stubBase = `http://127.0.0.1:${stub.address().port}/`;
      const connected = await json("/api/connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: stubBase, apiKey: "test-key" }),
      });
      expect(connected.response.status).toBe(201);
      const connectionId = connected.body.connection.id;

      const models = await json(`/api/connections/${connectionId}/models`);
      expect(models.response.status).toBe(200);
      expect(models.body.models.map((model) => model.id)).toEqual(["openrouter/free", "acme/test-1"]);

      const upload = await fetch(`${baseUrl}/api/agent-profiles/new/documents?filename=note.md`, {
        method: "POST",
        body: "# Deploy note\n",
      });
      expect(upload.status).toBe(201);
      const uploaded = await upload.json();

      const draft = {
        id: "deploy-ui-agent",
        title: "Deploy UI Agent",
        agent: {
          name: "Deploy UI Agent",
          instructions: "Help politely.",
          model: { model: "openrouter/free" },
          tools: [{ name: "search" }],
          knowledgeBases: [{ name: "Notes", documents: [uploaded.document] }],
        },
        credentials: [{ name: "search_api_key", label: "Search API key", required: true, target: "agent.tools[search].credentials.apiKey" }],
        requires: { features: ["knowledge_bases", "tools"], toolRefs: ["search_knowledge"] },
      };
      const saved = await json("/api/agent-profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ draft }),
      });
      expect(saved.response.status).toBe(201);

      const missing = await json("/api/agent-profiles/deploy-ui-agent/preflight", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionId, credentials: {} }),
      });
      expect(missing.response.status).toBe(200);
      expect(missing.body.preflight.ok).toBe(false);
      expect(missing.body.preflight.checks.find((c) => c.name === "credential:search_api_key")?.ok).toBe(false);

      const ready = await json("/api/agent-profiles/deploy-ui-agent/preflight", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionId, credentials: { search_api_key: "sentinel-value" } }),
      });
      expect(ready.body.preflight.ok).toBe(true);

      const started = await json("/api/agent-profiles/deploy-ui-agent/deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionId, credentials: { search_api_key: "sentinel-value" } }),
      });
      expect(started.response.status).toBe(202);
      let job;
      for (let attempt = 0; attempt < 75; attempt += 1) {
        job = (await json(`/api/agent-profile-deployments/${started.body.jobId}`)).body;
        if (job.status === "ready" || job.status === "error") break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(job.status).toBe("ready");
      expect(job.deployment.agentId).toBe("agent-1");
      expect(stubConfigs[0].tools[0].credentials.apiKey).toBe("sentinel-value");
      expect(JSON.stringify(job)).not.toContain("sentinel-value");

      const deployments = await json("/api/agent-profiles/deploy-ui-agent/deployments");
      expect(deployments.body.deployments.some((d) => d.status === "deployed" && d.agentId === "agent-1")).toBe(true);
      const limited = await json("/api/agent-profiles/deploy-ui-agent/deployments?limit=1");
      expect(limited.body.deployments).toHaveLength(1);
      expect(JSON.stringify(deployments.body)).not.toContain("sentinel-value");
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
    }
  });

  it("preflight verifies server-owned provider, web search, and MCP state", async () => {
    const stamp = Date.now();
    const stub = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const send = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      if (url.pathname === "/health") return send(200, { status: "ok" });
      if (url.pathname === "/v1/auth/me") return send(200, { tenantId: "tenant-test", principalId: "principal-test", role: "admin", grants: [] });
      if (url.pathname === "/v1/agents") return send(200, { agents: [] });
      if (url.pathname === "/v1/tools") return send(200, { tools: [{ id: "tool-1", name: "search_knowledge" }] });
      if (url.pathname === "/v1/knowledge-bases") return send(200, { knowledgeBases: [] });
      if (url.pathname === "/v1/providers") {
        return send(200, {
          provider: { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/free", hasApiKey: true },
          presets: [{ id: "openrouter", name: "OpenRouter" }],
        });
      }
      if (url.pathname === "/v1/web-search") {
        return send(200, { provider: "tavily", enabled: true, providers: [{ id: "tavily", name: "Tavily", hasApiKey: true }] });
      }
      if (url.pathname === "/v1/mcp/connections") {
        return send(200, { connections: [{ id: "mcp-conn-1", name: "Preflight MCP", status: "connected" }] });
      }
      return send(404, { error: { message: `stub 404 ${url.pathname}` } });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    try {
      const port = stub.address().port;
      const connected = await json("/api/connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/`, apiKey: "test-key", label: `Preflight stub ${stamp}` }),
      });
      expect(connected.response.status).toBe(201);
      const connectionId = connected.body.connection.id;

      const profileId = `preflight-agent-${stamp}`;
      const saved = await json("/api/agent-profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          draft: {
            id: profileId,
            title: "Preflight Agent",
            agent: {
              name: "Preflight Agent",
              instructions: "Help politely.",
              model: { model: "openrouter/free", provider: "openrouter" },
              builtinTools: ["web_search", "web_fetch"],
              webSearchProvider: "tavily",
              mcpConnectionConfigIds: ["mcp-conn-1"],
              knowledgeBases: [],
            },
            credentials: [],
            requires: { features: ["tools"], toolRefs: [] },
          },
        }),
      });
      expect(saved.response.status).toBe(201);

      const preflight = await json(`/api/agent-profiles/${profileId}/preflight`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionId, credentials: {} }),
      });
      expect(preflight.response.status).toBe(200);
      expect(preflight.body.preflight.ok).toBe(true);
      const byName = Object.fromEntries(preflight.body.preflight.checks.map((check) => [check.name, check]));
      expect(byName.provider.detail).toContain("configured");
      expect(byName.webSearch.detail).toContain("web search");
      expect(byName["mcpConnection:Preflight MCP"]?.ok).toBe(true);

      await json(`/api/connections/${encodeURIComponent(connectionId)}`, { method: "DELETE" });
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
    }
  });

  it("serves suite details and rejects stored-profile runs without a suite", async () => {
    const suite = await json("/api/suites/faq");
    expect(suite.response.status).toBe(200);
    expect(suite.body.suite.id).toBe("faq");
    expect(suite.body.suite.tasks.map((task) => task.id)).toContain("refund-window");

    const missing = await json("/api/suites/does-not-exist");
    expect(missing.response.status).toBe(404);

    const stamp = Date.now();
    const saved = await json("/api/agent-profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        draft: {
          id: `runless-agent-${stamp}`,
          title: "Runless Agent",
          agent: { name: "Runless Agent", instructions: "Help politely.", model: { model: "openrouter/free" }, knowledgeBases: [] },
          credentials: [],
          requires: { features: [], toolRefs: [] },
        },
      }),
    });
    expect(saved.response.status).toBe(201);
    const run = await json(`/api/agent-profiles/runless-agent-${stamp}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "anything", credentials: {} }),
    });
    expect(run.response.status).toBe(400);
    expect(run.body.error).toContain("no eval suite");

    const withSuite = await json(`/api/agent-profiles/runless-agent-${stamp}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "missing-conn", credentials: {}, suiteId: "faq" }),
    });
    expect(withSuite.response.status).toBe(400);
    expect(withSuite.body.error).toContain("connection not found");
  });

  it("chat proxy requires an existing profile and a deployment on the chosen server", async () => {
    const missingProfile = await json("/api/agent-profiles/no-such-profile/chat/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "missing-conn" }),
    });
    expect(missingProfile.response.status).toBe(404);
    expect(missingProfile.body.error).toContain("agent profile not found");

    const stamp = Date.now();
    const saved = await json("/api/agent-profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        draft: {
          id: `chatless-agent-${stamp}`,
          title: "Chatless Agent",
          agent: { name: "Chatless Agent", instructions: "Help politely.", model: { model: "openrouter/free" }, knowledgeBases: [] },
          credentials: [],
          requires: { features: [], toolRefs: [] },
        },
      }),
    });
    expect(saved.response.status).toBe(201);

    const missingConnection = await json(`/api/agent-profiles/chatless-agent-${stamp}/chat/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "missing-conn" }),
    });
    expect(missingConnection.response.status).toBe(404);
    expect(missingConnection.body.error).toContain("connection not found");

    const stub = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const send = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      if (url.pathname === "/health") return send(200, { status: "ok" });
      if (url.pathname === "/v1/auth/me") return send(200, { tenantId: "tenant-test", principalId: "principal-test", role: "admin", grants: [] });
      if (url.pathname === "/v1/agents") return send(200, { agents: [] });
      return send(404, { error: { message: "not found" } });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    try {
      const port = stub.address().port;
      const connected = await json("/api/connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/`, apiKey: "test-key", label: `Chat stub ${stamp}` }),
      });
      expect(connected.response.status).toBe(201);
      const notDeployed = await json(`/api/agent-profiles/chatless-agent-${stamp}/chat/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionId: connected.body.connection.id }),
      });
      expect(notDeployed.response.status).toBe(400);
      expect(notDeployed.body.error).toContain("not deployed");
      await json(`/api/connections/${encodeURIComponent(connected.body.connection.id)}`, { method: "DELETE" });
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
    }
  });

  it("stores provider configs encrypted via the settings API", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    process.env.EVALS_SECRETS_KEY = "settings-test-secret";
    const name = `Smoke Provider ${Date.now()}`;
    try {
      const created = await json("/api/settings/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, preset: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "smoke-model", apiKey: "sk-smoke-1234" }),
      });
      expect(created.response.status).toBe(201);
      const id = created.body.provider.id;
      expect(created.body.provider.maskedKey).toBe("••••1234");
      expect(JSON.stringify(created.body)).not.toContain("sk-smoke-1234");

      const listed = await json("/api/settings/providers");
      expect(listed.body.secretsConfigured).toBe(true);
      expect(listed.body.providers.some((p) => p.id === id)).toBe(true);

      const models = await json(`/api/settings/providers/${id}/models`);
      expect(models.response.status).toBe(502);

      const updated = await json(`/api/settings/providers/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "smoke-2" }),
      });
      expect(updated.body.provider.model).toBe("smoke-2");
      expect(updated.body.provider.maskedKey).toBe("••••1234");

      const deleted = await json(`/api/settings/providers/${id}`, { method: "DELETE" });
      expect(deleted.body.deleted).toBe(true);
      const relisted = await json("/api/settings/providers");
      expect(relisted.body.providers.some((p) => p.id === id)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
      else process.env.EVALS_SECRETS_KEY = previous;
    }
  });

  it("stores tool configs encrypted via the settings API", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    process.env.EVALS_SECRETS_KEY = "settings-test-secret";
    const name = `smoke_tool_${Date.now()}`;
    try {
      const created = await json("/api/settings/tools", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          kind: "http",
          description: "Smoke search",
          url: "https://search.example.com/query",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
          config: { headers: { Authorization: "Bearer {{credentials.apiKey}}" } },
          credentials: { apiKey: "sk-tool-cigar-7777" },
        }),
      });
      expect(created.response.status).toBe(201);
      const id = created.body.tool.id;
      expect(created.body.tool.maskedCredentials.apiKey).toBe("••••7777");
      expect(created.body.tool.credentialNames).toEqual(["apiKey"]);
      expect(JSON.stringify(created.body)).not.toContain("sk-tool-cigar-7777");

      const listed = await json("/api/settings/tools");
      expect(listed.body.secretsConfigured).toBe(true);
      expect(listed.body.tools.some((t) => t.id === id)).toBe(true);

      const updated = await json(`/api/settings/tools/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: "Smoke search v2", credentials: { apiKey: "" } }),
      });
      expect(updated.body.tool.description).toBe("Smoke search v2");
      expect(updated.body.tool.maskedCredentials.apiKey).toBe("••••7777");

      const rotated = await json(`/api/settings/tools/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credentials: { apiKey: "sk-tool-new-8888" } }),
      });
      expect(rotated.body.tool.maskedCredentials.apiKey).toBe("••••8888");
      expect(JSON.stringify(rotated.body)).not.toContain("sk-tool-new-8888");

      const deleted = await json(`/api/settings/tools/${id}`, { method: "DELETE" });
      expect(deleted.body.deleted).toBe(true);
      const relisted = await json("/api/settings/tools");
      expect(relisted.body.tools.some((t) => t.id === id)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
      else process.env.EVALS_SECRETS_KEY = previous;
    }
  });

  it("stores web search and MCP connection credentials via the settings API", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    process.env.EVALS_SECRETS_KEY = "settings-test-secret";
    const stamp = Date.now();
    try {
      const webCreated = await json("/api/settings/web-search/tavily", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: "tvly-ui-4321", baseUrl: "" }),
      });
      expect(webCreated.response.status).toBe(200);
      expect(webCreated.body.credential.maskedKey).toBe("••••4321");
      expect(JSON.stringify(webCreated.body)).not.toContain("tvly-ui-4321");

      const webListed = await json("/api/settings/web-search");
      const tavily = webListed.body.providers.find((p) => p.provider === "tavily");
      expect(tavily.hasApiKey).toBe(true);
      expect(tavily.maskedKey).toBe("••••4321");
      expect(webListed.body.providers.map((p) => p.provider)).toEqual(expect.arrayContaining(["tavily", "brave", "exa"]));

      const webKept = await json("/api/settings/web-search/tavily", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: "https://proxy.example.com" }),
      });
      expect(webKept.body.credential.maskedKey).toBe("••••4321");
      expect(webKept.body.credential.baseUrl).toBe("https://proxy.example.com");

      const webDeleted = await json("/api/settings/web-search/tavily", { method: "DELETE" });
      expect(webDeleted.body.deleted).toBe(true);

      const unsupported = await json("/api/settings/web-search/duckduckgo", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: "x" }),
      });
      expect(unsupported.response.status).toBe(400);

      const mcpName = `Linear API ${stamp}`;
      const mcpCreated = await json("/api/settings/mcp-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: mcpName,
          serverUrl: "https://mcp.linear.app/mcp",
          transport: "streamable_http",
          authType: "bearer",
          includeTools: ["search_issues"],
          token: "lin-ui-8765",
        }),
      });
      expect(mcpCreated.response.status).toBe(201);
      const mcpId = mcpCreated.body.connection.id;
      expect(mcpCreated.body.connection.maskedToken).toBe("••••8765");
      expect(JSON.stringify(mcpCreated.body)).not.toContain("lin-ui-8765");

      const mcpListed = await json("/api/settings/mcp-connections");
      expect(mcpListed.body.connections.some((c) => c.id === mcpId)).toBe(true);

      const mcpUpdated = await json(`/api/settings/mcp-connections/${mcpId}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeTools: ["search_issues", "get_issue"] }),
      });
      expect(mcpUpdated.body.connection.includeTools).toEqual(["search_issues", "get_issue"]);
      expect(mcpUpdated.body.connection.maskedToken).toBe("••••8765");

      const mcpDeleted = await json(`/api/settings/mcp-connections/${mcpId}`, { method: "DELETE" });
      expect(mcpDeleted.body.deleted).toBe(true);
      const mcpRelisted = await json("/api/settings/mcp-connections");
      expect(mcpRelisted.body.connections.some((c) => c.id === mcpId)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
      else process.env.EVALS_SECRETS_KEY = previous;
    }
  });

  it("probes MCP connections directly without an agent server", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    process.env.EVALS_SECRETS_KEY = "settings-test-secret";
    const stub = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const send = (status, value, headers = {}) => { response.writeHead(status, { "content-type": "application/json", ...headers }); response.end(value ? JSON.stringify(value) : ""); };
        if (body.method === "initialize") return send(200, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05" } }, { "mcp-session-id": "session-ui-1" });
        if (body.method === "notifications/initialized") return send(202, null);
        if (body.method === "tools/list") return send(200, { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "echo" }] } });
        return send(400, { error: "unknown method" });
      });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const address = stub.address();
    try {
      const port = typeof address === "object" && address ? address.port : 0;
      const created = await json("/api/settings/mcp-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: `Probe ${Date.now()}`, serverUrl: `http://127.0.0.1:${port}/mcp`, authType: "none" }),
      });
      expect(created.response.status).toBe(201);
      const tested = await json(`/api/settings/mcp-connections/${created.body.connection.id}/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(tested.response.status).toBe(200);
      expect(tested.body.toolCount).toBe(1);
      expect(tested.body.tools).toEqual(["echo"]);
      await json(`/api/settings/mcp-connections/${created.body.connection.id}`, { method: "DELETE" });
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
      if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
      else process.env.EVALS_SECRETS_KEY = previous;
    }
  });

  it("completes custom MCP OAuth sign-in via discovery, registration, and callback", async () => {
    const previous = process.env.EVALS_SECRETS_KEY;
    process.env.EVALS_SECRETS_KEY = "settings-test-secret";
    let origin = "";
    const stub = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const send = (status, value, headers = {}) => { response.writeHead(status, { "content-type": "application/json", ...headers }); response.end(JSON.stringify(value)); };
      if (url.pathname === "/mcp" && request.method === "POST") {
        if (request.headers.authorization === "Bearer access-ui-1") {
          const body = JSON.parse(rawBody || "{}");
          if (body.method === "initialize") return send(200, { jsonrpc: "2.0", id: body.id, result: {} }, { "mcp-session-id": "s1" });
          if (body.method === "notifications/initialized") { response.writeHead(202); return response.end(); }
          if (body.method === "tools/list") return send(200, { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "list_courses" }] } });
        }
        return send(401, { error: "UNAUTHORIZED", message: "An agent key is required" }, {
          "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="courses:read"`,
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return send(200, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["courses:read"] });
      if (url.pathname === "/.well-known/oauth-authorization-server") return send(200, { issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: `${origin}/oauth/token`, registration_endpoint: `${origin}/oauth/register`, scopes_supported: ["courses:read"] });
      if (url.pathname === "/oauth/register" && request.method === "POST") return send(201, { client_id: "ui-client-1" });
      if (url.pathname === "/oauth/authorize") {
        const redirectUri = url.searchParams.get("redirect_uri");
        const state = url.searchParams.get("state");
        response.writeHead(302, { location: `${redirectUri}?code=code-ui-1&state=${state}&iss=${origin}` });
        return response.end();
      }
      if (url.pathname === "/oauth/token" && request.method === "POST") {
        const form = new URLSearchParams(rawBody);
        if (form.get("grant_type") === "authorization_code" && form.get("code") === "code-ui-1") {
          return send(200, { access_token: "access-ui-1", refresh_token: "refresh-ui-1", expires_in: 3600, token_type: "Bearer" });
        }
        return send(400, { error: "invalid_grant" });
      }
      return send(404, { error: "not found" });
    });
    await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const address = stub.address();
    const name = `TheArchitect UI ${Date.now()}`;
    try {
      const port = typeof address === "object" && address ? address.port : 0;
      origin = `http://127.0.0.1:${port}`;
      const started = await json("/api/settings/mcp-connections/oauth/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, serverUrl: `${origin}/mcp` }),
      });
      expect(started.response.status).toBe(200);
      expect(started.body.authorizationUrl.startsWith(`${origin}/oauth/authorize?`)).toBe(true);
      const configId = started.body.configId;

      const authorize = await fetch(started.body.authorizationUrl, { redirect: "manual" });
      expect(authorize.status).toBe(302);
      const callbackUrl = authorize.headers.get("location");
      expect(callbackUrl).toContain("/api/settings/mcp-connections/oauth/callback?");

      const callback = await fetch(callbackUrl);
      expect(callback.status).toBe(200);
      const listed = await json("/api/settings/mcp-connections");
      const saved = listed.body.connections.find((conn) => conn.id === configId);
      expect(saved.hasToken).toBe(true);
      expect(saved.authType).toBe("oauth");

      const probed = await json(`/api/settings/mcp-connections/${configId}/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(probed.response.status).toBe(200);
      expect(probed.body.toolCount).toBe(1);

      await json(`/api/settings/mcp-connections/${configId}`, { method: "DELETE" });
    } finally {
      await new Promise((resolve) => stub.close(() => resolve()));
      if (previous === undefined) delete process.env.EVALS_SECRETS_KEY;
      else process.env.EVALS_SECRETS_KEY = previous;
    }
  });

  it("starts catalogue OAuth through a connected agent server", async () => {
    const connections = [];
    let oauthStarts = 0;
    const agentServer = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const send = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      const readBody = async () => { const chunks = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks).toString("utf8"); };
      if (url.pathname === "/health") return send(200, { status: "ok" });
      if (url.pathname === "/v1/auth/me") return send(200, { tenantId: "tenant-test", principalId: "principal-test", role: "admin", grants: [] });
      if (url.pathname === "/v1/agents") return send(200, { agents: [] });
      if (url.pathname === "/v1/mcp/catalogue") return send(200, { entries: [{ id: "linear", name: "Linear", description: "Issues", serverUrl: "https://mcp.linear.app/mcp", auth: "oauth" }] });
      if (url.pathname === "/v1/mcp/connections" && request.method === "GET") return send(200, { connections });
      if (url.pathname === "/v1/mcp/connections" && request.method === "POST") {
        const input = JSON.parse(await readBody());
        const connection = { id: "conn-linear", name: input.name, catalogue_id: input.catalogueId, status: "needs_auth" };
        connections.push(connection);
        return send(201, { connection });
      }
      if (url.pathname === "/v1/mcp/connections/conn-linear/oauth/start" && request.method === "POST") {
        oauthStarts += 1;
        return send(200, { authorizationUrl: "https://auth.example.test/start", status: "authorization_required", connection: connections[0] });
      }
      return send(404, { error: { message: "not found" } });
    });
    await new Promise((resolve) => agentServer.listen(0, "127.0.0.1", resolve));
    const address = agentServer.address();
    let connectionId;
    try {
      const created = await json("/api/connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "test-key", label: "Mock MCP server" }),
      });
      connectionId = created.body.connection.id;
      const first = await json(`/api/connections/${connectionId}/mcp/catalogue/linear/connect`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(first.response.status).toBe(200);
      expect(first.body.authorizationUrl).toBe("https://auth.example.test/start");
      expect(connections).toHaveLength(1);
      const second = await json(`/api/connections/${connectionId}/mcp/catalogue/linear/connect`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(second.response.status).toBe(200);
      expect(connections).toHaveLength(1);
      expect(oauthStarts).toBe(2);
    } finally {
      if (connectionId) await json(`/api/connections/${encodeURIComponent(connectionId)}`, { method: "DELETE" });
      await new Promise((resolve) => agentServer.close(resolve));
    }
  });

  it("runs from a standalone data directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-ui-data-"));
    await mkdir(join(dir, "suites"), { recursive: true });
    await mkdir(join(dir, "targets"), { recursive: true });
    await writeFile(join(dir, "targets", "fixture.yaml"), await readFile(join(process.cwd(), "targets", "fixture.yaml")));
    await writeFile(join(dir, "suites", "smoke.yaml"), `schemaVersion: "1.0"
id: standalone
title: Standalone
suiteKind: capability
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
`);
    const standalone = createEvalsServer({
      root: dir,
      cliPath: join(process.cwd(), "packages", "cli", "dist", "cli.js"),
    });
    await new Promise((resolve) => standalone.listen(0, "127.0.0.1", resolve));
    const address = standalone.address();
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const suites = await (await fetch(`${base}/api/suites`)).json();
      expect(suites.suites).toHaveLength(1);
      const created = await fetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ suite: "suites/smoke.yaml", target: "targets/fixture.yaml", trials: 1 }),
      });
      expect(created.status).toBe(202);
      const { id } = await created.json();
      let status;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        status = await (await fetch(`${base}/api/runs/${id}`)).json();
        if (status.summary) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(status.summary.passAt1).toBe(1);
      const results = await (await fetch(`${base}/api/results`)).json();
      expect(results.results).toHaveLength(1);
    } finally {
      await new Promise((resolve) => standalone.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports simple suite baseline approval, resolution and rollback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-baseline-data-"));
    await mkdir(join(dir, "suites"), { recursive: true });
    await mkdir(join(dir, "targets"), { recursive: true });
    await writeFile(join(dir, "targets", "fixture.yaml"), await readFile(join(process.cwd(), "targets", "fixture.yaml")));
    await writeFile(join(dir, "suites", "smoke.yaml"), `schemaVersion: "1.0"
id: baseline-simple
title: Simple baseline
suiteKind: capability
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
`);
    const standalone = createEvalsServer({
      root: dir,
      cliPath: join(process.cwd(), "packages", "cli", "dist", "cli.js"),
    });
    await new Promise((resolve) => standalone.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${standalone.address().port}`;
    const api = async (path, init) => {
      const response = await fetch(`${base}${path}`, init);
      return { status: response.status, body: await response.json() };
    };
    const runOnce = async () => {
      const created = await api("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ suite: "suites/smoke.yaml", target: "targets/fixture.yaml", trials: 1 }),
      });
      const id = created.body.id;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const current = await api(`/api/runs/${id}`);
        if (current.body.summary) return current.body.summary.runId;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("run did not complete");
    };
    try {
      const firstRun = await runOnce();
      const secondRun = await runOnce();
      const firstBaseline = await api("/api/baselines", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ suiteId: "baseline-simple", runId: firstRun, label: "first" }),
      });
      expect(firstBaseline.status).toBe(201);
      const approved = await api("/api/baselines/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: secondRun, label: "second", reason: "approved simple baseline" }),
      });
      expect(approved.status).toBe(200);
      expect(approved.body.baseline.runId).toBe(secondRun);
      const resolved = await api(`/api/baselines/resolve?runId=${encodeURIComponent(secondRun)}`);
      expect(resolved.status).toBe(200);
      expect(resolved.body.resolution.status).toBe("resolved");
      expect(resolved.body.resolution.baseline.runId).toBe(secondRun);
      const rolledBack = await api("/api/baselines/rollback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scopeKey: "suite:baseline-simple",
          toBaselineId: firstBaseline.body.baseline.id,
          reason: "restore first run",
          actor: "test-owner",
        }),
      });
      expect(rolledBack.status).toBe(200);
      expect(rolledBack.body.baseline.runId).toBe(firstRun);
      const history = await api("/api/baselines/history?scopeKey=suite%3Abaseline-simple");
      expect(history.body.active.runId).toBe(firstRun);
      expect(history.body.events.some((event) => event.reason === "restore first run")).toBe(true);
      const missingReason = await api("/api/baselines/rollback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scopeKey: "suite:baseline-simple", toBaselineId: firstBaseline.body.baseline.id }),
      });
      expect(missingReason.status).toBe(400);
    } finally {
      await new Promise((resolve) => standalone.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("compares selected bundles and deletes a run", async () => {
    const run = await startRun();
    const compared = await json("/api/compare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundles: [run.bundle, run.bundle] }),
    });
    expect(compared.response.status).toBe(200);
    expect(compared.body.data.runs).toHaveLength(2);
    const deleted = await json(`/api/results/${encodeURIComponent(run.bundle)}`, { method: "DELETE" });
    expect(deleted.response.status).toBe(200);
    const results = await json("/api/results");
    expect(results.body.results.some((result) => result.bundle === run.bundle)).toBe(false);
  });

  it("returns the compare report when regressions make the CLI exit non-zero", async () => {
    const wrongAgent = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ output: "always wrong" }));
    });
    await new Promise((resolve) => wrongAgent.listen(0, "127.0.0.1", resolve));
    const targetId = "wrong-http-regression-test";
    const suiteId = "compare-regression-test";
    const targetPath = join(process.cwd(), "targets", `${targetId}.yaml`);
    const suitePath = join(process.cwd(), "suites", `${suiteId}.yaml`);
    const suiteBody = [
      "schemaVersion: \"1.0\"",
      `id: ${suiteId}`,
      "title: Compare regression test",
      "suiteKind: regression",
      "tasks:",
      "  - id: greeting",
      "    title: Greeting",
      "    turns:",
      "      - content: Say hello.",
      "    graders:",
      "      - type: text",
      "        op: exact",
      "        value: hello",
      "    referenceSolution:",
      "      finalOutput: hello",
      "",
    ].join("\n");
    let baselineBundle;
    let candidateBundle;
    try {
      await writeFile(suitePath, suiteBody, "utf8");
      const createdTarget = await json("/api/targets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: targetId,
          title: "Wrong agent",
          adapter: "http-json",
          baseUrl: `http://127.0.0.1:${wrongAgent.address().port}`,
        }),
      });
      expect(createdTarget.response.status).toBe(201);

      const baseline = await startRunWith({ suite: `suites/${suiteId}.yaml`, target: "targets/fixture.yaml" });
      expect(baseline.summary.passAt1).toBe(1);
      baselineBundle = baseline.bundle;
      const candidate = await startRunWith({ suite: `suites/${suiteId}.yaml`, target: `targets/${targetId}.yaml` });
      expect(candidate.summary.passAt1).toBeLessThan(1);
      candidateBundle = candidate.bundle;

      const compared = await json("/api/compare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bundles: [baselineBundle, candidateBundle] }),
      });
      expect(compared.response.status).toBe(200);
      expect(compared.body.ok).toBe(false);
      expect(compared.body.data.report.transitions.some((transition) => /regress/.test(transition.classification))).toBe(true);
      expect(compared.body.data.runs).toHaveLength(2);
    } finally {
      await new Promise((resolve) => wrongAgent.close(() => resolve()));
      await rm(targetPath, { force: true });
      await rm(suitePath, { force: true });
      for (const bundle of [baselineBundle, candidateBundle]) {
        if (bundle) {
          const index = bundles.indexOf(bundle);
          if (index >= 0) bundles.splice(index, 1);
          await rm(join(process.cwd(), "results", bundle), { recursive: true, force: true });
        }
      }
    }
  });
});

describe("EVL-08 standalone authoring API", () => {
  const suiteId = "scheduling-authoring-test";
  const suitePath = join(process.cwd(), "suites", `${suiteId}.json`);
  const schedulingSuite = {
    schemaVersion: "1.0",
    id: suiteId,
    title: "Dispatch behavior",
    suiteKind: "regression",
    tasks: [
      {
        id: "missing-region",
        title: "Request the missing region",
        turns: [{ content: "Schedule a technician tomorrow." }],
        graders: [{ type: "text", op: "contains", value: "region" }],
        referenceSolution: { finalOutput: "Which region should I schedule for?" },
      },
      {
        id: "ask-faq",
        title: "Ask FAQ",
        turns: [{ content: "{{content}}" }],
        graders: [{ type: "text", op: "contains", value: "ok" }],
        datasetRef: { name: "faq", version: "1" },
      },
    ],
  };
  const faqContent = [
    JSON.stringify({ id: "q1", input: { content: "Warranty length?" }, expected: [{ kind: "text", contains: ["warranty"] }] }),
    JSON.stringify({ id: "q2", input: { content: "Refund window?" }, expected: [{ kind: "text", contains: ["refund"] }] }),
  ].join("\n");

  afterAll(async () => {
    await rm(suitePath, { force: true });
    await rm(join(process.cwd(), "results", "datasets", "authoring-faq"), { recursive: true, force: true });
  });

  it("creates and revises suites with stale-edit protection and matches CLI/core plan digests", async () => {
    const { planSuiteFile } = await import("../../core/dist/index.js");
    const created = await json("/api/suites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suite: schedulingSuite }),
    });
    expect(created.response.status).toBe(201);
    expect(created.body.hash).toMatch(/^[0-9a-f]{64}$/);

    const duplicate = await json("/api/suites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suite: schedulingSuite }),
    });
    expect(duplicate.response.status).toBe(409);

    const stale = await json("/api/suites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suite: { ...schedulingSuite, title: "Stale overwrite" }, expectedHash: "0".repeat(64) }),
    });
    expect(stale.response.status).toBe(409);
    expect(stale.body.code).toBe("STALE_EDIT");

    const planned = await json("/api/suites/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        suite: schedulingSuite,
        datasets: [{ name: "faq", version: "1", format: "jsonl", content: faqContent }],
      }),
    });
    expect(planned.response.status).toBe(200);
    expect(planned.body.plan.trialIds).toEqual(["missing-region:1", "ask-faq#q1:1", "ask-faq#q2:1"]);

    // The UI digest matches the shared core planner over the written file.
    const corePlan = planSuiteFile(suitePath, {
      datasets: [{ name: "faq", version: "1", rows: [
        { id: "q1", input: { content: "Warranty length?" }, expected: [{ kind: "text", contains: ["warranty"] }] },
        { id: "q2", input: { content: "Refund window?" }, expected: [{ kind: "text", contains: ["refund"] }] },
      ] }],
    });
    const coreResult = await corePlan;
    expect(planned.body.plan.digest).toBe(coreResult.digest);

    const revised = await json("/api/suites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suite: { ...schedulingSuite, title: "Dispatch behavior v2" }, expectedHash: created.body.hash }),
    });
    expect(revised.response.status).toBe(200);
    expect(revised.body.hash).not.toBe(created.body.hash);
  });

  it("previews and publishes versioned datasets without echoing invalid values", async () => {
    const preview = await json("/api/datasets/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        format: "jsonl",
        content: JSON.stringify({ input: { content: "needle-secret-value" } }),
      }),
    });
    expect(preview.response.status).toBe(200);
    expect(preview.body.preview.valid).toBe(false);
    expect(JSON.stringify(preview.body.preview.diagnostics)).not.toContain("needle-secret-value");

    const published = await json("/api/datasets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "authoring faq", version: "1", format: "jsonl", mode: "versioned", content: faqContent }),
    });
    expect(published.response.status).toBe(201);
    expect(published.body.dataset.rowIds).toEqual(["q1", "q2"]);
    expect(published.body.dataset.digest).toBeTruthy();

    const invalid = await json("/api/datasets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "authoring faq", version: "2", format: "jsonl", mode: "versioned", content: JSON.stringify({ input: { content: "x" } }) }),
    });
    expect(invalid.response.status).toBe(400);
    expect(invalid.body.diagnostics).toContainEqual(expect.objectContaining({ code: "MISSING_ID" }));
  });

  it("retires the bundled suite authoring UI while keeping the authoring API", async () => {
    const retired = await fetch(`${baseUrl}/wire-suite.js`);
    expect(retired.status).toBe(404);
    expect(retired.headers.get("content-type")).toContain("application/json");
    const suites = await json("/api/suites");
    expect(suites.response.status).toBe(200);
    expect(Array.isArray(suites.body.suites)).toBe(true);
  });

  it("plans a two-arm experiment through the UI API", async () => {
    const planned = await json("/api/experiments/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        suite: schedulingSuite,
        datasets: [{ name: "faq", version: "1", format: "jsonl", content: faqContent }],
        config: {
          id: "dispatch-ab",
          variable: "target",
          seed: "seed-9",
          arms: [
            { id: "control", targetId: "target-a" },
            { id: "candidate", targetId: "target-b" },
          ],
        },
      }),
    });
    expect(planned.response.status).toBe(200);
    expect(planned.body.experiment.arms[0].trialIds).toEqual(planned.body.experiment.arms[1].trialIds);
    expect(planned.body.experiment.arms[0].digest).not.toBe(planned.body.experiment.arms[1].digest);
  });
});

describe("EVL-26 standalone cockpit completion", () => {
  it("reports guided setup status for an offline workspace", async () => {
    const status = await json("/api/setup/status");
    expect(status.response.status).toBe(200);
    expect(status.body.steps.map((s) => s.id)).toEqual(["suite", "target", "dataset", "run", "cli"]);
    expect(typeof status.body.ready).toBe("boolean");
    const cliStep = status.body.steps.find((s) => s.id === "cli");
    expect(cliStep.detail).toContain("evals report");
  });

  it("authors, reads, updates and deletes direct server targets without exposing API keys", async () => {
    const id = `evl26-target-${Date.now()}`;
    const created = await json("/api/targets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: {
          id,
          title: "EVL26 HTTP target",
          adapter: "http-json",
          baseUrl: "https://agent.example.test/respond",
          apiKey: "sentinel-target-key",
          request: { method: "POST", path: "/respond", bodyTemplate: { prompt: "{{prompt}}" } },
          response: { outputPath: "output" },
        },
      }),
    });
    expect(created.response.status).toBe(201);
    expect(created.body.target.path).toBe(`targets/${id}.yaml`);

    const detail = await json(`/api/targets/${id}`);
    expect(detail.response.status).toBe(200);
    expect(detail.body.config.baseUrl).toBe("https://agent.example.test/respond");
    expect(detail.body.config.hasApiKey).toBe(true);
    expect(JSON.stringify(detail.body)).not.toContain("sentinel-target-key");

    const updated = await json(`/api/targets/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: {
          title: "EVL26 HTTP target edited",
          adapter: "http-json",
          baseUrl: "https://agent2.example.test/respond",
          request: { method: "POST" },
          response: { outputPath: "answer" },
        },
      }),
    });
    expect(updated.response.status).toBe(200);
    expect(updated.body.target.title).toBe("EVL26 HTTP target edited");
    const detailAfter = await json(`/api/targets/${id}`);
    expect(detailAfter.body.config.baseUrl).toBe("https://agent2.example.test/respond");
    expect(detailAfter.body.config.hasApiKey).toBe(true);
    expect(JSON.stringify(detailAfter.body)).not.toContain("sentinel-target-key");

    const deleted = await json(`/api/targets/${id}`, { method: "DELETE" });
    expect(deleted.response.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
    const missing = await json(`/api/targets/${id}`);
    expect(missing.response.status).toBe(404);
  });

  it("previews target capabilities and blocks required tool assertions the target cannot satisfy", async () => {
    const blocked = await json("/api/targets/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        suitePath: "suites/smoke/smoke.yaml",
        capabilities: { transcript: true, toolCalls: false, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true },
      }),
    });
    expect(blocked.response.status).toBe(200);
    expect(blocked.body.ready).toBe(false);
    expect(blocked.body.toolAssertionBlockers.length).toBeGreaterThan(0);
    expect(blocked.body.toolAssertionBlockers.every((b) => b.code === "UNSUPPORTED_CAPABILITY")).toBe(true);

    const ready = await json("/api/targets/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        suitePath: "suites/smoke/smoke.yaml",
        capabilities: { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true, judge: true, outcomeState: true },
      }),
    });
    expect(ready.body.ready).toBe(true);
    expect(ready.body.toolAssertionBlockers).toEqual([]);
  });

  it("lists dataset revision history grouped by name", async () => {
    const row = (id, content) => JSON.stringify({ id, input: { content }, expected: [{ kind: "text", contains: ["ok"] }] });
    for (const version of ["1", "2"]) {
      const published = await json("/api/datasets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "evl26 faq",
          version,
          format: "jsonl",
          mode: "versioned",
          content: `${row("q1", "hello ok")}\n${row("q2", "refund ok")}`,
        }),
      });
      expect(published.response.status).toBe(201);
    }
    const revisions = await json("/api/datasets/revisions");
    expect(revisions.response.status).toBe(200);
    const entry = revisions.body.datasets.find((d) => d.name === "evl26 faq");
    expect(entry.versions.map((v) => v.version)).toEqual(["1", "2"]);
  });

  it("lists suite revision history from recorded runs", async () => {
    await startRun();
    const revisions = await json("/api/suites/smoke/revisions");
    expect(revisions.response.status).toBe(200);
    expect(revisions.body.suiteId).toBe("smoke");
    expect(revisions.body.revisions.length).toBeGreaterThanOrEqual(1);
    expect(revisions.body.revisions[0].suiteHash).toBeTruthy();
    expect(revisions.body.revisions[0].runCount).toBeGreaterThanOrEqual(1);
  });

  it("serves a redacted capture review for a trial", async () => {
    const run = await startRun();
    const review = await json(
      `/api/captures/review?runId=${encodeURIComponent(run.summary.runId)}&taskId=text-exact&trial=1`,
    );
    expect(review.response.status).toBe(200);
    expect(review.body.trialId).toBe("text-exact:1");
    expect(typeof review.body.redactions).toBe("number");
    expect(Array.isArray(review.body.report)).toBe(true);
    expect(review.body.execution).toBeTruthy();
  });

  it("does not retain a baseline across workspaces", async () => {
    const makeWorkspace = async () => {
      const root = await mkdtemp(join(tmpdir(), "evl26-workspace-"));
      await mkdir(join(root, "suites", "smoke"), { recursive: true });
      await mkdir(join(root, "targets"), { recursive: true });
      await writeFile(join(root, "suites", "smoke", "smoke.yaml"), await readFile("suites/smoke/smoke.yaml", "utf8"));
      await writeFile(join(root, "targets", "fixture.yaml"), await readFile("targets/fixture.yaml", "utf8"));
      return root;
    };
    const rootA = await makeWorkspace();
    const rootB = await makeWorkspace();
    const cliPath = join(process.cwd(), "packages/cli/dist/cli.js");
    const serverA = createEvalsServer({ root: rootA, cliPath });
    const serverB = createEvalsServer({ root: rootB, cliPath });
    try {
      await Promise.all([
        new Promise((resolve) => serverA.listen(0, "127.0.0.1", resolve)),
        new Promise((resolve) => serverB.listen(0, "127.0.0.1", resolve)),
      ]);
      const urlA = `http://127.0.0.1:${serverA.address().port}`;
      const urlB = `http://127.0.0.1:${serverB.address().port}`;
      const call = async (base, path, init) => {
        const response = await fetch(`${base}${path}`, init);
        return { response, body: await response.json() };
      };
      const created = await call(urlA, "/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "targets/fixture.yaml", suite: "suites/smoke/smoke.yaml", trials: 1, concurrency: 1 }),
      });
      expect(created.response.status).toBe(202);
      const deadline = Date.now() + 30_000;
      let summary;
      while (Date.now() < deadline) {
        const status = await call(urlA, `/api/runs/${created.body.id}`);
        if (status.body.summary) {
          summary = status.body.summary;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(summary).toBeTruthy();
      const promoted = await call(urlA, "/api/profiles/evl26-profile/baseline?suite=smoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: summary.runId, label: "workspace-a-baseline" }),
      });
      expect(promoted.response.status).toBe(201);
      const inA = await call(urlA, "/api/profiles/evl26-profile/baseline?suite=smoke");
      expect(inA.body.baseline?.runId).toBe(summary.runId);
      const inB = await call(urlB, "/api/profiles/evl26-profile/baseline?suite=smoke");
      expect(inB.body.baseline).toBeNull();
    } finally {
      await Promise.all([
        new Promise((resolve) => serverA.close(() => resolve())),
        new Promise((resolve) => serverB.close(() => resolve())),
      ]);
      await rm(rootA, { recursive: true, force: true });
      await rm(rootB, { recursive: true, force: true });
    }
  }, 60_000);

  it("serves only the headless API without UI assets or SPA fallback", async () => {
    const evidence = await json("/api/captures/review?runId=missing&taskId=missing&trial=1");
    expect(evidence.response.status).toBeGreaterThanOrEqual(400);
    expect(evidence.response.headers.get("content-type")).toContain("application/json");
    for (const path of ["/", "/wire-suite.js", "/wire-evidence.js", "/wire-runs.js", "/app.js", "/styles.css", "/console/", "/anything"]) {
      const response = await fetch(`${baseUrl}${path}`);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toEqual({ error: "not found" });
    }
  });
});
