import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as core from "@kasitek/evals-core";
import { createEvalsServer } from "../server.mjs";

let root;
let server;
let baseUrl;
let cliPath;
let dbPath;

function runCli(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: root,
      env: { ...process.env, EVALS_RESULTS_DIR: join(root, "results") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("exit", (code) => resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
  });
}

async function json(path, init) {
  const response = await fetch(`${baseUrl}${path}`, init);
  const body = await response.json().catch(() => ({}));
  return { response, body };
}

async function post(path, payload) {
  return json(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
}

async function waitFor(fn, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("timed out waiting for condition");
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "evals-release-api-"));
  cliPath = join(process.cwd(), "packages", "cli", "dist", "cli.js");
  dbPath = join(root, ".runtime", "evals.db");
  await mkdir(join(root, "suites"), { recursive: true });
  await mkdir(join(root, "targets"), { recursive: true });
  await writeFile(join(root, "suites", "api-suite.yaml"), `schemaVersion: "1.0"
id: api-suite
title: API suite
suiteKind: regression
tags: [reference]
tasks:
  - id: api-task
    title: API task
    tags: [smoke, critical]
    turns:
      - content: Say hello.
    graders:
      - type: text
        op: contains
        value: ok
    referenceSolution:
      finalOutput: ok
`, "utf8");
  await writeFile(join(root, "targets", "fixture.yaml"), "id: fixture\ntitle: Fixture\nadapter: fixture\n", "utf8");
  server = createEvalsServer({ root, cliPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(() => resolve()));
  if (root) await rm(root, { recursive: true, force: true });
});

describe("release API", () => {
  it("exposes presets, profile lifecycle, plans and controlled baseline/plan execution workflows", async () => {
    const presets = await json("/api/regression-plans/presets");
    expect(presets.response.status).toBe(200);
    expect(presets.body.presets.map((preset) => preset.id)).toEqual([
      "quick-smoke",
      "full-release",
      "memory-runtime-tools",
      "model-change",
      "nightly",
    ]);

    // Profile lifecycle routes.
    const created = await post("/api/agent-profiles/create", {
      id: "api-agent",
      title: "API Agent",
      agent: { name: "API Agent", instructions: "Be concise.", model: { model: "test/model" } },
      suites: ["api-suite"],
      tags: ["smoke"],
      actor: "api-tester",
    });
    expect(created.response.status).toBe(201);
    expect(created.body.profile.revision).toBe(1);
    expect(created.body.lifecycle.suites).toEqual(["api-suite"]);

    const draft = await json("/api/agent-profiles/api-agent/draft", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: 1,
        actor: "api-tester",
        draft: { id: "api-agent", title: "API Agent", agent: { name: "API Agent", instructions: "Use tools.", model: { model: "test/model" } } },
      }),
    });
    expect(draft.response.status).toBe(200);
    expect(draft.body.baseRevision).toBe(1);
    const draftRead = await json("/api/agent-profiles/api-agent/draft");
    expect(draftRead.body.draft.agent.instructions).toBe("Use tools.");

    const published = await post("/api/agent-profiles/api-agent/publish", { actor: "api-tester", note: "prompt change" });
    expect(published.response.status).toBe(200);
    expect(published.body.profile.revision).toBe(2);
    expect(published.body.diff.changes.map((change) => change.path)).toContain("agent.instructions");

    const diff = await json("/api/agent-profiles/api-agent/diff?from=1&to=2");
    expect(diff.response.status).toBe(200);
    expect(diff.body.diff.changed).toBe(true);

    const restored = await post("/api/agent-profiles/api-agent/restore", { revision: 1, actor: "api-tester" });
    expect(restored.response.status).toBe(200);
    expect(restored.body.baseRevision).toBe(2);
    const republished = await post("/api/agent-profiles/api-agent/publish", { actor: "api-tester" });
    expect(republished.body.profile.revision).toBe(3);

    const detail = await json("/api/agent-profiles/api-agent/detail");
    expect(detail.body.revisions.map((entry) => entry.revision)).toEqual([1, 2, 3]);
    const duplicate = await post("/api/agent-profiles/api-agent/duplicate", { newId: "api-agent-copy", actor: "api-tester" });
    expect(duplicate.response.status).toBe(201);
    expect(duplicate.body.profile.id).toBe("api-agent-copy");

    const archived = await post("/api/agent-profiles/api-agent-copy/archive", { actor: "api-tester", reason: "cleanup" });
    expect(archived.body.lifecycle.status).toBe("archived");
    const activeSummaries = await json("/api/agent-profiles/summaries");
    expect(activeSummaries.body.summaries.some((entry) => entry.profile.id === "api-agent-copy")).toBe(false);
    const allSummaries = await json("/api/agent-profiles/summaries?includeArchived=1");
    expect(allSummaries.body.summaries.find((entry) => entry.profile.id === "api-agent-copy")?.lifecycle.status).toBe("archived");
    const unarchived = await post("/api/agent-profiles/api-agent-copy/unarchive", { actor: "api-tester" });
    expect(unarchived.body.lifecycle.status).toBe("published");

    // Plan create / preview / export / duplicate / archive routes.
    const planPayload = {
      schemaVersion: "1.0",
      id: "api-plan",
      name: "API plan",
      comparisonMode: "platform-release",
      profiles: [{ profileId: "api-agent", profileRevision: 1, suites: ["api-suite"] }],
      baselineSource: { mode: "approved" },
      target: { targetId: "fixture", build: { buildId: "api-build-a", components: { agents: "1.0.0" } } },
      concurrency: 1,
      repetitions: 1,
      gateRules: { ...core.normalizeGateRules(), requireControlled: true },
      actor: "api-tester",
    };
    const savedPlan = await post("/api/regression-plans", planPayload);
    expect(savedPlan.response.status).toBe(201);
    expect(savedPlan.body.record.id).toBe("api-plan");

    const preview = await post("/api/regression-plans/preview", { id: "api-plan" });
    expect(preview.response.status).toBe(200);
    expect(preview.body.preview.ok).toBe(true);
    expect(preview.body.preview.matrix).toHaveLength(1);
    expect(preview.body.preview.warnings.some((warning) => warning.code === "baseline_missing")).toBe(true);

    const exported = await json("/api/regression-plans/api-plan/export");
    expect(exported.response.status).toBe(200);
    expect(exported.body.plan.id).toBe("api-plan");
    const imported = await post("/api/regression-plans/import", { export: { ...exported.body, plan: { ...exported.body.plan, id: "api-plan-imported" } }, actor: "api-tester" });
    expect(imported.response.status).toBe(201);
    expect(imported.body.record.plan.id).toBe("api-plan-imported");
    const duplicatePlan = await post("/api/regression-plans/api-plan/duplicate", { newId: "api-plan-copy", actor: "api-tester" });
    expect(duplicatePlan.response.status).toBe(201);
    const archivedPlan = await post("/api/regression-plans/api-plan-copy/archive", { actor: "api-tester" });
    expect(archivedPlan.body.record.status).toBe("archived");

    // Baseline candidates via CLI; resolve -> approve -> history -> promote/rollback.
    const baselineA = await runCli(["plan", "baseline", "api-plan", "--db", dbPath, "--json"]);
    expect(baselineA.code, baselineA.stderr).toBe(0);
    const runsA = JSON.parse(baselineA.stdout).data.runs;
    expect(runsA).toHaveLength(1);
    expect(runsA[0].summary.passAt1).toBe(1);

    const unresolved = await json(`/api/baselines/resolve?runId=${encodeURIComponent(runsA[0].runId)}`);
    expect(unresolved.body.resolution.status).toBe("missing");

    const missingReason = await post("/api/baselines/approve", { runId: runsA[0].runId, actor: "api-tester", reason: "" });
    expect(missingReason.response.status).toBe(400);

    const approved = await post("/api/baselines/approve", { runId: runsA[0].runId, actor: "api-tester", reason: "initial known-good" });
    expect(approved.response.status).toBe(200);
    expect(approved.body.event.action).toBe("initial_approval");
    const scopeKey = approved.body.baseline.scopeKey;
    expect(approved.body.baseline.axis).toBe("platform");
    expect(approved.body.baseline.fingerprint).toBeTruthy();

    const resolved = await json(`/api/baselines/resolve?runId=${encodeURIComponent(runsA[0].runId)}`);
    expect(resolved.body.resolution.status).toBe("resolved");

    const baselineB = await runCli(["plan", "baseline", "api-plan", "--build-id", "api-build-b", "--db", dbPath, "--json"]);
    expect(baselineB.code, baselineB.stderr).toBe(0);
    const runsB = JSON.parse(baselineB.stdout).data.runs;
    expect(runsB[0].runId).not.toBe(runsA[0].runId);
    const promoted = await post("/api/baselines/promote", {
      runId: runsB[0].runId,
      actor: "api-tester",
      reason: "build B verified",
      expectedActiveId: approved.body.baseline.id,
    });
    expect(promoted.response.status).toBe(200);
    expect(promoted.body.event.action).toBe("promoted");
    const rolledBack = await post("/api/baselines/rollback", {
      scopeKey,
      actor: "api-tester",
      reason: "restore build A",
      toBaselineId: approved.body.baseline.id,
      expectedActiveId: promoted.body.baseline.id,
    });
    expect(rolledBack.response.status, JSON.stringify(rolledBack.body)).toBe(200);
    expect(rolledBack.body.event.action).toBe("rolled_back");
    const history = await json(`/api/baselines/history?scopeKey=${encodeURIComponent(scopeKey)}`);
    expect(history.body.active.runId).toBe(runsA[0].runId);
    expect(history.body.events.map((event) => event.action)).toEqual(["rolled_back", "promoted", "initial_approval"]);
    const suiteHistory = await json("/api/baselines/history?scopeKey=suite%3Aapi-suite");
    expect(suiteHistory.body.active.runId).toBe(runsA[0].runId);
    expect(suiteHistory.body.baselines.length).toBeGreaterThanOrEqual(2);
    expect(suiteHistory.body.events.some((event) => event.reason === "restore build A")).toBe(true);
    const suiteBaselines = await json("/api/baselines?suite=api-suite");
    expect(suiteBaselines.body.active.runId).toBe(runsA[0].runId);
    expect(suiteBaselines.body.baselines.length).toBeGreaterThanOrEqual(2);

    // Plan execution via API: launch asynchronously, wait, inspect gate verdict and idempotency.
    const launched = await post("/api/plan-executions", { planId: "api-plan", actor: "api-tester", idempotencyKey: "api-idem" });
    expect(launched.response.status).toBe(202);
    expect(launched.body.executionId).toBeTruthy();
    const execution = await waitFor(async () => {
      const current = await json(`/api/plan-executions/${encodeURIComponent(launched.body.executionId)}`);
      return ["completed", "partial", "failed", "cancelled"].includes(current.body.execution?.status) ? current.body.execution : undefined;
    });
    expect(execution.status).toBe("completed");
    expect(execution.gateVerdict.verdict).toBe("pass");
    expect(execution.jobs).toHaveLength(1);
    expect(execution.jobs[0].status).toBe("completed");

    const idempotent = await post("/api/plan-executions", { planId: "api-plan", actor: "api-tester", idempotencyKey: "api-idem" });
    expect(idempotent.response.status).toBe(200);
    expect(idempotent.body.existing).toBe(true);
    expect(idempotent.body.executionId).toBe(execution.id);

    const executions = await json("/api/plan-executions?plan=api-plan");
    expect(executions.body.executions.some((entry) => entry.id === execution.id)).toBe(true);

    const verdicts = await json(`/api/gate-verdicts?execution=${encodeURIComponent(execution.id)}`);
    expect(verdicts.body.verdicts).toHaveLength(1);
    expect(verdicts.body.verdicts[0].verdict).toBe("pass");
    const verdict = await json(`/api/gate-verdicts/${encodeURIComponent(verdicts.body.verdicts[0].id)}`);
    expect(verdict.body.verdict.id).toBe(verdicts.body.verdicts[0].id);

    const rejectedTarget = await post("/api/plan-executions", { planId: "api-plan", target: "/etc/passwd" });
    expect(rejectedTarget.response.status).toBe(400);

    const aliasRollback = await post("/api/baselines/rollback", {
      scopeKey: "suite:api-suite",
      actor: "api-tester",
      reason: "alias rollback",
      toBaselineId: promoted.body.baseline.id,
      expectedActiveId: rolledBack.body.baseline.id,
    });
    expect(aliasRollback.response.status, JSON.stringify(aliasRollback.body)).toBe(200);
    expect(aliasRollback.body.baseline.runId).toBe(runsB[0].runId);

    // Regression triage routes.
    const store = await core.createEvalStore({ path: dbPath });
    try {
      await store.saveRegression({
        id: "api-regression",
        baselineRunId: runsA[0].runId,
        candidateRunId: runsB[0].runId,
        taskId: "api-task",
        dimension: "overall",
        classification: "regressed",
        baselinePassed: 1,
        baselineAttempts: 1,
        candidatePassed: 0,
        candidateAttempts: 1,
        deltaPp: -100,
        status: "open",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
    } finally {
      store.close?.();
    }
    const queue = await json("/api/regression-triage");
    expect(queue.response.status).toBe(200);
    expect(queue.body.items.some((item) => item.regression.id === "api-regression")).toBe(true);
    const opened = await json("/api/regression-triage/api-regression");
    expect(opened.body.triage.regressionId).toBe("api-regression");
    const confirmed = await json("/api/regression-triage/api-regression", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "confirm", actor: "api-tester", note: "confirmed", severity: "high", owner: "api-tester" }),
    });
    expect(confirmed.response.status).toBe(200);
    expect(confirmed.body.regression.status).toBe("confirmed");
    expect(confirmed.body.triage.severity).toBe("high");
    const resolvedTriage = await json("/api/regression-triage/api-regression", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "resolve", actor: "api-tester", note: "fixed", linkedFixRunId: runsA[0].runId }),
    });
    expect(resolvedTriage.body.regression.status).toBe("resolved");
    expect(resolvedTriage.body.triage.history.map((event) => event.action)).toEqual(["opened", "confirmed", "resolved"]);
    const missingTriage = await json("/api/regression-triage/does-not-exist");
    expect(missingTriage.response.status).toBe(404);
  }, 120_000);

  it("manages evaluation environments and resolves offline plan previews against host config", async () => {
    await mkdir(join(root, ".runtime"), { recursive: true });
    await writeFile(join(root, ".runtime", "host-capabilities.json"), JSON.stringify({
      capabilities: [{
        runnerId: "runner-local",
        placement: "local",
        workspaceId: "local",
        lifecycles: ["ephemeral"],
        adapters: ["nexus-agent-server"],
        capabilities: ["streaming"],
        available: true,
        resetModes: ["fresh"],
        approvedImages: ["sha256:api1111"],
        approvedRuntimeRefs: ["ghcr.io/kasitek/evals-runtime:agent"],
        approvedConnections: ["conn-api-test"],
        availableSecretRefs: ["vault:api-key"],
        maxConcurrency: 2,
        estimatedCostPerExecutionUsd: 0.05,
      }],
    }), "utf8");
    await writeFile(join(root, ".runtime", "host-bindings.json"), JSON.stringify({
      bindings: [{
        schemaVersion: "1.0",
        environmentId: "env-api",
        environmentRevision: 1,
        runnerId: "runner-local",
        adapter: "nexus-agent-server",
        imageDigest: "sha256:api1111",
        secretRefs: ["vault:api-key"],
        approved: true,
      }],
    }), "utf8");

    const createdProfile = await post("/api/agent-profiles/create", {
      id: "env-api-agent",
      title: "Env API Agent",
      agent: { name: "Env API Agent", instructions: "Be concise.", model: { model: "test/model" } },
      suites: ["api-suite"],
      actor: "api-tester",
    });
    expect(createdProfile.response.status).toBe(201);

    const probeServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    try {
      const probeUrl = `http://127.0.0.1:${probeServer.address().port}`;
      const createdConnection = await post("/api/workspace-connections", {
        workspaceId: "local",
        actor: "api-tester",
        connection: {
          id: "conn-api-test",
          name: "API CRM test connection",
          kind: "tool",
          service: "crm",
          destination: probeUrl,
          authType: "none",
          owner: "api-tester",
        },
      });
      expect(createdConnection.response.status).toBe(201);
      expect(createdConnection.body.record).toMatchObject({ id: "conn-api-test", status: "active", secretVersion: 0 });
      const testedConnection = await post("/api/workspace-connections/conn-api-test/test", { actor: "api-tester" });
      expect(testedConnection.response.status).toBe(200);
      expect(testedConnection.body).toMatchObject({ ok: true, blockers: [] });
      const listedConnections = await json("/api/workspace-connections?workspaceId=local");
      expect(listedConnections.body.connections.map((entry) => entry.id)).toContain("conn-api-test");
      const shownConnection = await json("/api/workspace-connections/conn-api-test?workspaceId=local");
      expect(shownConnection.body.connection.health.status).toBe("ok");
      const connectionAudit = await json("/api/workspace-connections/conn-api-test/audit?workspaceId=local");
      expect(connectionAudit.body.events.map((event) => event.action)).toEqual(expect.arrayContaining(["created", "tested"]));
    const createdEnv = await post("/api/environments", {
      workspaceId: "local",
      actor: "api-tester",
      definition: {
        schemaVersion: "1.0",
        id: "env-api",
        name: "API environment",
        workspaceId: "local",
        lifecycle: "ephemeral",
        adapter: { id: "nexus-agent-server", capabilities: ["streaming"] },
        runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
        runtimeDigest: "sha256:api1111",
        reset: { mode: "fresh" },
        retention: { mode: "destroy-on-completion" },
        policy: {
          tools: [{ name: "crm", mode: "real", required: true, connectionRef: "conn-api-test", effect: "read" }],
        },
      },
    });
    expect(createdEnv.response.status).toBe(201);
    expect(createdEnv.body.record).toMatchObject({ id: "env-api", revision: 1, status: "published" });

    const listed = await json("/api/environments?workspaceId=local");
    expect(listed.body.environments.map((record) => record.id)).toContain("env-api");
    const shown = await json("/api/environments/env-api");
    expect(shown.body.record.revision).toBe(1);

    const savedPlan = await post("/api/regression-plans", {
      schemaVersion: "1.0",
      id: "env-api-plan",
      name: "Env API plan",
      comparisonMode: "platform-release",
      profiles: [{ profileId: "env-api-agent", profileRevision: 1, suites: ["api-suite"] }],
      baselineSource: { mode: "none" },
      target: {
        targetId: "fixture",
        build: { buildId: "api-build-new", components: { agents: "1.0.0" } },
        baselineBuild: { buildId: "api-build-old", components: { agents: "1.0.0" } },
      },
      environment: { id: "env-api", revision: 1, runnerId: "runner-local" },
      concurrency: 1,
      repetitions: 1,
      maxCostUsd: 1,
      gateRules: { ...core.normalizeGateRules() },
      actor: "api-tester",
    });
    expect(savedPlan.response.status).toBe(201);

    const preview = await post("/api/regression-plans/preview", { id: "env-api-plan" });
    expect(preview.response.status).toBe(200);
    expect(preview.body.preview.ok).toBe(true);
    expect(preview.body.preview.environment.provisioning).toBe(false);
    expect(preview.body.preview.environment.runner).toEqual({ runnerId: "runner-local", placement: "local" });
    expect(preview.body.preview.environment.comparisons.baseline.build.buildId).toBe("api-build-old");
    expect(preview.body.preview.environment.comparisons.candidate.build.buildId).toBe("api-build-new");
    expect(preview.body.preview.environment.toolPolicy).toEqual([expect.objectContaining({ name: "crm", mode: "real", status: "ready" })]);

    const dependenciesAfter = await json("/api/workspace-connections/conn-api-test/dependencies?workspaceId=local");
    expect(dependenciesAfter.body.dependencies.map((entry) => entry.type).sort()).toEqual(["environment", "plan"]);
    const blockedDelete = await json("/api/workspace-connections/conn-api-test", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "api-tester" }),
    });
    expect(blockedDelete.response.status).toBe(409);
    expect(blockedDelete.body.code).toBe("CONNECTION_IN_USE");

    const standalone = await post("/api/environments/preflight", { id: "env-api" });
    expect(standalone.response.status).toBe(200);
    expect(standalone.body).toMatchObject({ ok: true, compatibleRunners: ["runner-local"], blockers: [] });

    const withPlan = await post("/api/environments/preflight", { id: "env-api", planId: "env-api-plan" });
    expect(withPlan.response.status).toBe(200);
    expect(withPlan.body.ok).toBe(true);
    expect(withPlan.body.environment.runner.runnerId).toBe("runner-local");

    const updated = await json("/api/environments/env-api", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "local",
        actor: "api-tester",
        expectedRevision: 1,
        definition: { ...createdEnv.body.record.definition, name: "API environment v2" },
      }),
    });
    expect(updated.response.status).toBe(201);
    expect(updated.body.record.revision).toBe(2);
    expect(updated.body.record.definition.name).toBe("API environment v2");
    const staleUpdate = await json("/api/environments/env-api", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "local",
        expectedRevision: 1,
        definition: { ...createdEnv.body.record.definition, name: "Stale update" },
      }),
    });
    expect(staleUpdate.response.status).toBe(400);
    expect(staleUpdate.body.code).toBe("ENVIRONMENT_REVISION_CONFLICT");
    const foreignUpdate = await json("/api/environments/env-api", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: "other-workspace",
        definition: { ...createdEnv.body.record.definition, name: "Foreign update" },
      }),
    });
    expect(foreignUpdate.response.status).toBe(403);
    expect(foreignUpdate.body.code).toBe("ENVIRONMENT_WORKSPACE_MISMATCH");

    const revisions = await json("/api/environments/env-api/revisions");
    expect(revisions.body.revisions.map((record) => record.revision)).toEqual([1, 2]);
    const archived = await post("/api/environments/env-api/archive", { actor: "api-tester", reason: "retired" });
    expect(archived.body.record.status).toBe("archived");

    const blocked = await post("/api/regression-plans/preview", { id: "env-api-plan" });
    expect(blocked.response.status).toBe(200);
    expect(blocked.body.preview.ok).toBe(false);
    expect(blocked.body.preview.missingSetup.map((entry) => entry.code)).toContain("environment_archived");
    const listAfterArchive = await json("/api/environments?workspaceId=local");
    expect(listAfterArchive.body.environments.map((record) => record.id)).not.toContain("env-api");
    } finally {
      await new Promise((resolve) => probeServer.close(() => resolve()));
    }
  }, 120_000);

  it("exposes environment-host lifecycle routes with workspace scoping and fail-closed persistent retries", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const future = "2027-01-01T00:00:00.000Z";
    const past = "2025-12-31T00:00:00.000Z";
    const lease = (overrides) => ({
      schemaVersion: "1.0",
      id: "api-lease-1",
      workspaceId: "local",
      environmentId: "env-api",
      environmentRevision: 1,
      lifecycle: "connected",
      executionId: "api-exec-1",
      jobId: "job-1",
      arm: "candidate",
      attempt: 1,
      leaseEpoch: 1,
      owner: "api-tester",
      scopeId: "api-scope-1",
      provider: "connected",
      phase: "reserved",
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: future,
      resources: [],
      cleanupStatus: "pending",
      createdAt: now,
      updatedAt: now,
      ...overrides,
    });
    const activeLease = lease({ id: "api-lease-1" });
    const expiredLease = lease({ id: "api-lease-2", executionId: "api-exec-2", scopeId: "api-scope-2", expiresAt: past });
    const failedLease = lease({
      id: "api-lease-3",
      executionId: "api-exec-3",
      scopeId: "api-scope-3",
      phase: "failed",
      cleanupStatus: "failed",
      error: "cleanup failed",
      resources: [{
        id: "api-res-1",
        kind: "container",
        provider: "connected",
        resourceId: "api-container-1",
        scopeId: "api-scope-3",
        owned: true,
        createdAt: now,
        cleanupStatus: "failed",
      }],
    });
    const otherWorkspaceLease = lease({ id: "api-lease-other", workspaceId: "other-workspace", scopeId: "api-scope-other" });
    const quarantine = {
      id: "api-quarantine-1",
      workspaceId: "local",
      provider: "connected",
      resourceId: "connected:api-scope-3",
      scopeId: "api-scope-3",
      leaseId: "api-lease-3",
      reason: "cleanup failed",
      status: "active",
      cleanupVerified: false,
      createdAt: now,
      updatedAt: now,
    };
    const persistentQuarantine = {
      id: "api-quarantine-persistent",
      workspaceId: "local",
      provider: "persistent:api-server",
      resourceId: "api-server",
      scopeId: "api-scope-p",
      reason: "reset failed",
      status: "active",
      cleanupVerified: false,
      createdAt: now,
      updatedAt: now,
    };
    const foreignQuarantine = { ...quarantine, id: "api-quarantine-other", workspaceId: "other-workspace" };
    const store = await core.createEvalStore({ path: dbPath, forceLocal: true, databaseUrl: null });
    try {
      for (const entry of [activeLease, expiredLease, failedLease, otherWorkspaceLease]) await store.saveEnvironmentLease(entry);
      for (const entry of [quarantine, persistentQuarantine, foreignQuarantine]) await store.saveEnvironmentQuarantine(entry);
    } finally {
      await store.close();
    }

    const inventory = await json("/api/environment-host/inventory?workspace=local");
    expect(inventory.response.status).toBe(200);
    expect(inventory.body.inventory.totalLeases).toBe(3);
    expect(inventory.body.inventory.quarantines.map((entry) => entry.id).sort()).toEqual([
      "api-quarantine-1",
      "api-quarantine-persistent",
    ]);

    const listed = await json("/api/environment-host/leases?workspace=local&execution=api-exec-1");
    expect(listed.response.status).toBe(200);
    expect(listed.body.leases.map((entry) => entry.id)).toEqual(["api-lease-1"]);
    const filtered = await json("/api/environment-host/leases?workspace=local&phase=failed");
    expect(filtered.body.leases.map((entry) => entry.id)).toEqual(["api-lease-3"]);

    const shown = await json("/api/environment-host/leases/api-lease-1?workspace=local");
    expect(shown.response.status).toBe(200);
    expect(shown.body.lease.id).toBe("api-lease-1");
    const hidden = await json("/api/environment-host/leases/api-lease-other?workspace=local");
    expect(hidden.response.status).toBe(404);
    const unknown = await json("/api/environment-host/leases/missing?workspace=local");
    expect(unknown.response.status).toBe(404);

    const fenced = await post("/api/environment-host/leases/api-lease-1/cancel?workspace=local", { epoch: 99, actor: "api-tester" });
    expect(fenced.response.status).toBe(409);
    expect(fenced.body.code).toBe("ENVIRONMENT_LEASE_FENCED");
    const crossCancel = await post("/api/environment-host/leases/api-lease-other/cancel?workspace=local", { actor: "api-tester" });
    expect(crossCancel.response.status).toBe(404);
    const cancelled = await post("/api/environment-host/leases/api-lease-1/cancel?workspace=local", { epoch: 1, actor: "api-tester", reason: "operator stop" });
    expect(cancelled.response.status).toBe(200);
    expect(cancelled.body.lease).toMatchObject({ phase: "released", cleanupStatus: "not_owned" });

    const crossRetry = await post("/api/environment-host/leases/api-lease-other/retry-cleanup?workspace=local", { actor: "api-tester" });
    expect(crossRetry.response.status).toBe(404);
    const retriedLease = await post("/api/environment-host/leases/api-lease-3/retry-cleanup?workspace=local", { actor: "api-tester" });
    expect(retriedLease.response.status).toBe(200);
    expect(retriedLease.body).toMatchObject({ released: true, lease: { id: "api-lease-3", phase: "released" } });

    const quarantines = await json("/api/environment-host/quarantines?workspace=local&status=active");
    expect(quarantines.response.status).toBe(200);
    expect(quarantines.body.quarantines.map((entry) => entry.id).sort()).toEqual([
      "api-quarantine-1",
      "api-quarantine-persistent",
    ]);
    const quarantineShown = await json("/api/environment-host/quarantines/api-quarantine-1?workspace=local");
    expect(quarantineShown.response.status).toBe(200);
    expect(quarantineShown.body.quarantine.leaseId).toBe("api-lease-3");
    const quarantineForeign = await json("/api/environment-host/quarantines/api-quarantine-other?workspace=local");
    expect(quarantineForeign.response.status).toBe(404);
    const persistentRetry = await post("/api/environment-host/quarantines/api-quarantine-persistent/retry-reset?workspace=local", { actor: "api-tester" });
    expect(persistentRetry.response.status).toBe(409);
    expect(persistentRetry.body.code).toBe("PERSISTENT_DRIVER_REQUIRED");
    const quarantineRetry = await post("/api/environment-host/quarantines/api-quarantine-1/retry-reset?workspace=local", { actor: "api-tester" });
    expect(quarantineRetry.response.status).toBe(200);
    expect(quarantineRetry.body).toMatchObject({ released: true });

    const reconciled = await post("/api/environment-host/reconcile?workspace=local", { workspaceId: "local", actor: "api-tester" });
    expect(reconciled.response.status).toBe(200);
    expect(reconciled.body.result.releasedLeaseIds).toContain("api-lease-2");
    expect(reconciled.body.result.leakedResources).toEqual([]);
  }, 120_000);

  it("honors EVALS_HOST_CAPABILITIES_FILE and EVALS_HOST_BINDINGS_FILE overrides for previews", async () => {
    const capabilitiesPath = join(root, "override-capabilities.json");
    const bindingsPath = join(root, "override-bindings.json");
    await writeFile(capabilitiesPath, JSON.stringify({
      capabilities: [{
        runnerId: "runner-override",
        placement: "private",
        workspaceId: "local",
        lifecycles: ["ephemeral"],
        adapters: ["nexus-agent-server"],
        capabilities: ["streaming"],
        available: true,
        resetModes: ["fresh"],
        approvedImages: ["sha256:override1111"],
        approvedRuntimeRefs: ["ghcr.io/kasitek/evals-runtime:override"],
        approvedConnections: [],
        availableSecretRefs: [],
        maxConcurrency: 1,
      }],
    }), "utf8");
    await writeFile(bindingsPath, JSON.stringify({
      bindings: [{
        schemaVersion: "1.0",
        environmentId: "env-override",
        environmentRevision: 1,
        runnerId: "runner-override",
        adapter: "nexus-agent-server",
        imageDigest: "sha256:override1111",
        secretRefs: [],
        approved: true,
      }],
    }), "utf8");
    const previousCapabilities = process.env.EVALS_HOST_CAPABILITIES_FILE;
    const previousBindings = process.env.EVALS_HOST_BINDINGS_FILE;
    process.env.EVALS_HOST_CAPABILITIES_FILE = capabilitiesPath;
    process.env.EVALS_HOST_BINDINGS_FILE = bindingsPath;
    try {
      const createdEnv = await post("/api/environments", {
        workspaceId: "local",
        actor: "api-tester",
        definition: {
          schemaVersion: "1.0",
          id: "env-override",
          name: "Override environment",
          workspaceId: "local",
          lifecycle: "ephemeral",
          adapter: { id: "nexus-agent-server", capabilities: ["streaming"] },
          runtimeRef: "ghcr.io/kasitek/evals-runtime:override",
          runtimeDigest: "sha256:override1111",
          reset: { mode: "fresh" },
          retention: { mode: "destroy-on-completion" },
          policy: { network: "none", isolation: "container", tools: [] },
        },
      });
      expect(createdEnv.response.status).toBe(201);
      const plan = await post("/api/regression-plans", {
        schemaVersion: "1.0",
        id: "env-override-plan",
        name: "Override plan",
        comparisonMode: "platform-release",
        profiles: [{ profileId: "env-api-agent", profileRevision: 1, suites: ["api-suite"] }],
        baselineSource: { mode: "none" },
        target: {
          targetId: "fixture",
          build: { buildId: "override-new", components: { agents: "1.0.0" } },
          baselineBuild: { buildId: "override-old", components: { agents: "1.0.0" } },
        },
        environment: { id: "env-override", revision: 1, runnerId: "runner-override" },
        concurrency: 1,
        repetitions: 1,
        maxCostUsd: 1,
        gateRules: { ...core.normalizeGateRules() },
        actor: "api-tester",
      });
      expect(plan.response.status).toBe(201);
      const preview = await post("/api/regression-plans/preview", { id: "env-override-plan" });
      expect(preview.response.status).toBe(200);
      expect(preview.body.preview.ok).toBe(true);
      expect(preview.body.preview.environment.runner).toEqual({ runnerId: "runner-override", placement: "private" });
      const preflight = await post("/api/environments/preflight", { id: "env-override", workspaceId: "local" });
      expect(preflight.response.status).toBe(200);
      expect(preflight.body.ok).toBe(true);
      expect(preflight.body.compatibleRunners).toEqual(["runner-override"]);
    } finally {
      if (previousCapabilities === undefined) delete process.env.EVALS_HOST_CAPABILITIES_FILE;
      else process.env.EVALS_HOST_CAPABILITIES_FILE = previousCapabilities;
      if (previousBindings === undefined) delete process.env.EVALS_HOST_BINDINGS_FILE;
      else process.env.EVALS_HOST_BINDINGS_FILE = previousBindings;
    }
  }, 120_000);
});
