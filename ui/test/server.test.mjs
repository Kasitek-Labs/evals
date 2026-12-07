import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gradeTrial, validateSuite } from "../../packages/core/dist/index.js";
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

  it("serves task templates that validate", async () => {
    const payload = await json("/api/task-templates");
    const templates = payload.body.templates;
    expect(templates.length).toBeGreaterThanOrEqual(6);
    for (const template of templates) {
      expect(template.id).toBeTruthy();
      expect(template.title).toBeTruthy();
      expect(template.category).toBeTruthy();
      expect(template.task.turns.length).toBeGreaterThan(0);
      expect(() => validateSuite({
        schemaVersion: "1.0",
        id: `template-${template.id}`,
        title: template.title,
        suiteKind: "capability",
        tasks: [template.task],
      })).not.toThrow();
    }
  });

  it("task templates pass their own graders with the reference solution", async () => {
    const payload = await json("/api/task-templates");
    const capabilities = {
      transcript: true,
      toolCalls: true,
      multiTurn: true,
      mcpEndpoint: true,
      approvals: true,
      cost: true,
    };
    for (const template of payload.body.templates) {
      const task = template.task;
      const reference = task.referenceSolution;
      expect(reference, template.id).toBeTruthy();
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
      expect(result.passed, `${template.id}: ${failures.join("; ")}`).toBe(true);
      expect(result.hardGateViolations, template.id).toBe(0);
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
    await rm(join(process.cwd(), created.body.path), { force: true });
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
