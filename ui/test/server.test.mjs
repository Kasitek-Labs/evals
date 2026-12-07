import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createUiServer } from "../server.mjs";

let server;
let baseUrl;
const bundles = [];

beforeAll(async () => {
  server = createUiServer();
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

describe("Evals UI server", () => {
  it("serves the static cockpit and configuration", async () => {
    const page = await fetch(`${baseUrl}/`);
    expect(await page.text()).toContain("KasiTek Evals");
    const suites = await json("/api/suites");
    expect(suites.body.suites.some((suite) => suite.path === "suites/smoke/smoke.yaml")).toBe(true);
    const targets = await json("/api/targets");
    expect(targets.body.targets.some((target) => target.adapter === "fixture")).toBe(true);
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
    expect(run.summary.modelCalls).toBeGreaterThan(0);
    const results = await json("/api/results");
    expect(results.body.results.some((result) => result.bundle === run.bundle)).toBe(true);
    const detail = await json(`/api/results/${encodeURIComponent(run.bundle)}`);
    expect(detail.body.summary.totalTrials).toBe(9);
    expect(detail.body.trials).toHaveLength(9);
  });

  it("creates a single task that can be launched", async () => {
    const id = `ui-task-${Date.now()}`;
    const created = await json("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        title: "UI single task",
        prompt: "Reply with hello.",
        expectedContains: "hello",
      }),
    });
    expect(created.response.status).toBe(201);
    expect(created.body.path).toBe(`suites/tasks/${id}.yaml`);
    const suites = await json("/api/suites");
    expect(suites.body.suites.some((suite) => suite.path === created.body.path)).toBe(true);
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

  it("checks health and rejects path traversal", async () => {
    const health = await json("/api/health?target=targets/fixture.yaml");
    expect(health.body.code).toBe(0);
    const invalid = await json("/api/results/..%2F..%2Fetc");
    expect(invalid.response.status).toBe(400);
    const invalidHealth = await json("/api/health?target=..%2F..%2Fetc");
    expect(invalidHealth.response.status).toBe(400);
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
});
