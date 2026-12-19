import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import * as core from "@kasitek/evals-core";
import { createEvalsServer } from "@kasitek/evals-server";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dirs: string[] = [];

const SUITE = `schemaVersion: "1.0"
id: support
title: Support regression suite
suiteKind: regression
tasks:
  - id: hello
    title: Greets the customer
    turns:
      - content: Say hello.
    graders:
      - type: text
        op: contains
        value: hello
    referenceSolution:
      finalOutput: hello there
  - id: refund
    title: States the refund window
    tags: [critical]
    turns:
      - content: What is the refund window?
    graders:
      - type: text
        op: contains
        value: 30 days
    referenceSolution:
      finalOutput: refunds take 30 days
`;

function profile(id: string, instructions: string) {
  return {
    schemaVersion: "1.0",
    id,
    title: id,
    agent: { name: id, instructions, model: { model: "test/model" } },
  };
}

function planInput() {
  return {
    schemaVersion: "1.0",
    id: "support-plan",
    name: "Support regression plan",
    comparisonMode: "platform-release",
    profiles: [{ profileId: "support-agent", profileRevision: 2, suites: ["support"] }],
    baselineSource: { mode: "approved" },
    target: { targetId: "fixture" },
    concurrency: 1,
    repetitions: 1,
    gateRules: { ...core.normalizeGateRules(), requireControlled: true },
    actor: "legacy-owner",
  };
}

async function runCli(root: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: root,
      env: { ...process.env, EVALS_DB_PATH: join(root, ".runtime", "evals.db"), EVALS_RESULTS_DIR: join(root, "results") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
  });
}

async function runCliJson<T>(root: string, args: string[]): Promise<T> {
  const result = await runCli(root, args);
  if (result.code !== 0) throw new Error(`CLI failed (${result.code}) ${args.join(" ")}: ${result.stderr || result.stdout}`);
  const line = result.stdout.trim().split("\n").reverse().find((entry) => entry.trim().startsWith("{"));
  if (!line) throw new Error(`CLI did not emit JSON: ${result.stdout}`);
  return JSON.parse(line) as T;
}

async function treeSnapshot(root: string): Promise<{ files: number; bytes: number; sha256: string; entries: Record<string, string> }> {
  const entries: Record<string, string> = {};
  let bytes = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        const bytesRead = await readFile(path);
        bytes += bytesRead.byteLength;
        entries[relative(root, path).split("\\").join("/")] = createHash("sha256").update(bytesRead).digest("hex");
      }
    }
  };
  await walk(root);
  const hash = createHash("sha256");
  for (const [name, digest] of Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(`${name}\0${digest}\n`);
  }
  return { files: Object.keys(entries).length, bytes, sha256: hash.digest("hex"), entries };
}

async function resumeServer(root: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createEvalsServer({ root, cliPath });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("server did not bind");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

async function api(baseUrl: string, path: string, init?: RequestInit): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${response.status} ${await response.text()}`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolveTick) => setTimeout(resolveTick, 100));
  }
  throw new Error("timed out waiting for condition");
}

describe("copied pre-removal workspace upgrade", () => {
  afterAll(async () => {
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  it("preserves profiles, plans, datasets, captures, baselines and triage, upgrades safely, and restores from backup", async () => {
    const work = await mkdtemp(join(tmpdir(), "evals-upgrade-workspace-"));
    dirs.push(work);
    const source = join(work, "pre-removal-source");
    const upgrade = join(work, "upgraded-copy");
    const backup = join(work, "backup");
    const restored = join(work, "restored");
    await mkdir(join(source, "suites"), { recursive: true });
    await mkdir(join(source, "targets"), { recursive: true });
    await mkdir(join(source, "profiles"), { recursive: true });
    await mkdir(join(source, "results"), { recursive: true });
    await mkdir(join(source, ".runtime"), { recursive: true });
    await writeFile(join(source, "suites", "support.yaml"), SUITE, "utf8");
    await writeFile(join(source, "targets", "fixture.yaml"), "id: fixture\ntitle: Fixture\nadapter: fixture\n", "utf8");

    // Pre-removal on-disk layout: profiles/*.json, .runtime/profiles.json,
    // .runtime/profile-runs.json, .runtime/capture-decisions.json and the
    // SQLite store at .runtime/evals.db.
    await writeFile(join(source, "profiles", "legacy-ui-profile.json"), `${JSON.stringify(profile("legacy-ui-profile", "Legacy file profile"), null, 2)}\n`, "utf8");
    await writeFile(
      join(source, ".runtime", "profiles.json"),
      `${JSON.stringify({ version: 1, profiles: { "legacy-ui-profile": { suitePath: "suites/support.yaml", connectionId: "legacy-connection", agentId: "legacy-agent" } } }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(source, ".runtime", "capture-decisions.json"), `${JSON.stringify({ version: 1, decisions: {} })}\n`, "utf8");

    // Seed the pre-removal store through the same public CLI/core operations
    // the old bundled UI used.
    const p1 = join(source, "profile-1.json");
    const p2 = join(source, "profile-2.json");
    await writeFile(p1, JSON.stringify(profile("support-agent", "Be concise.")), "utf8");
    await writeFile(p2, JSON.stringify(profile("support-agent", "Use tools when needed.")), "utf8");
    await runCliJson(source, ["profile", "create", p1, "--suite", "support", "--tag", "critical", "--db", ".runtime/evals.db", "--json"]);
    await runCliJson(source, ["profile", "draft", "support-agent", p2, "--base-revision", "1", "--db", ".runtime/evals.db", "--json"]);
    await runCliJson(source, ["profile", "publish", "support-agent", "--note", "legacy prompt update", "--db", ".runtime/evals.db", "--json"]);
    const planFile = join(source, "plan.json");
    await writeFile(planFile, JSON.stringify(planInput()), "utf8");
    await runCliJson(source, ["plan", "save", planFile, "--db", ".runtime/evals.db", "--json"]);

    // Legacy plain run bundle plus profile link, matching old server result listing.
    const legacyRunOut = await runCliJson<{ data: { runId: string; ok?: boolean } }>(source, [
      "run", "suites/support.yaml", "--target", "targets/fixture.yaml", "--out", "results/legacy-run", "--db", ".runtime/evals.db", "--json",
    ]);
    const legacyRunId = legacyRunOut.data.runId;
    await writeFile(
      join(source, ".runtime", "profile-runs.json"),
      `${JSON.stringify({ version: 1, runs: { "legacy-run": { profileId: "legacy-ui-profile", runId: legacyRunId, linkedAt: new Date().toISOString() } } }, null, 2)}\n`,
      "utf8",
    );

    // Controlled baseline from the saved plan.
    const baselineOut = await runCliJson<{ data: { runs: Array<{ runId: string; scopeKey: string }> } }>(source, [
      "plan", "baseline", "support-plan", "--db", ".runtime/evals.db", "--json",
    ]);
    const baselineRunId = baselineOut.data.runs[0]!.runId;
    const scopeKey = baselineOut.data.runs[0]!.scopeKey;
    await runCliJson(source, [
      "baseline", "approve", baselineRunId, "--actor", "legacy-owner", "--reason", "initial known-good", "--db", ".runtime/evals.db", "--json",
    ]);

    // A second candidate run to anchor historical regression/triage records.
    const candidateOut = await runCliJson<{ data: { runId: string } }>(source, [
      "run", "suites/support.yaml", "--target", "targets/fixture.yaml", "--out", "results/legacy-candidate", "--db", ".runtime/evals.db", "--json",
    ]);
    const candidateRunId = candidateOut.data.runId;

    const store = await core.createEvalStore({ path: join(source, ".runtime", "evals.db"), forceLocal: true, databaseUrl: null });
    const artifacts = await core.createArtifactStore({ root: join(source, "results"), forceLocal: true, bucket: null });
    let datasetId = "";
    let datasetDigest = "";
    let captureTaskId = "";
    let regressionResolvedId = "legacy-regression-resolved";
    let regressionOpenId = "legacy-regression-open";
    try {
      const dataset = await core.publishDatasetRevision(store, artifacts, {
        name: "support-cases",
        version: "1.0",
        format: "jsonl",
        content: [
          JSON.stringify({ id: "q1", content: "refund", expected: [{ kind: "text", contains: ["30 days"] }] }),
          JSON.stringify({ id: "q2", content: "hello", expected: [{ kind: "text", contains: ["hello there"] }] }),
        ].join("\n") + "\n",
      });
      datasetId = dataset.id;
      datasetDigest = dataset.digest ?? dataset.contentHash;

      const candidateTrials = await store.listTrials(candidateRunId);
      const trial = candidateTrials.find((entry) => entry.taskId === "refund") ?? candidateTrials[0]!;
      const capture = await core.captureFromTrial({
        trial: {
          ...trial,
          execution: {
            ...trial.execution,
            status: "completed",
            finalOutput: "refunds take 30 days",
            transcript: [
              { role: "user", content: "What is the refund window?" },
              { role: "assistant", content: "refunds take 30 days" },
            ],
          },
        },
        suitePath: join(source, "suites", "captured-regression.yaml"),
        taskId: "captured-refund",
        title: "Captured refund regression",
        expected: "refunds take 30 days",
        sourceCaptureId: `trial:${trial.trialId}`,
        incidentRef: "INC-119",
      });
      captureTaskId = capture.task.id;
      const decisionFile = join(source, ".runtime", "capture-decisions.json");
      await writeFile(
        decisionFile,
        `${JSON.stringify({
          version: 1,
          decisions: {
            [trial.trialId]: { id: trial.trialId, decision: "accepted", runId: candidateRunId, taskId: trial.taskId, trial: trial.trial, note: "legacy accepted capture", updatedAt: new Date().toISOString() },
          },
        }, null, 2)}\n`,
        "utf8",
      );

      for (const [id, status] of [[regressionResolvedId, "regressed"], [regressionOpenId, "regressed"]] as const) {
        await store.saveRegression({
          id,
          baselineRunId,
          candidateRunId,
          taskId: id.endsWith("open") ? "hello" : "refund",
          dimension: "overall",
          classification: status,
          baselinePassed: 1,
          baselineAttempts: 1,
          candidatePassed: 0,
          candidateAttempts: 1,
          deltaPp: -100,
          status: "open",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          owner: "legacy-owner",
        });
      }
      await core.ensureRegressionTriage(store, regressionOpenId, { actor: "legacy-owner", note: "reported in legacy UI" });
      await core.triageRegression(store, regressionResolvedId, { action: "confirm", actor: "legacy-owner", note: "confirmed", severity: "high", owner: "legacy-owner" });
      await core.triageRegression(store, regressionResolvedId, { action: "resolve", actor: "legacy-owner", note: "fixed in legacy build" });
    } finally {
      await store.close?.();
    }

    const sourceSnapshotBefore = await treeSnapshot(source);

    // Copy the pre-removal workspace; never touch the source again.
    await cp(source, upgrade, { recursive: true });
    await cp(upgrade, backup, { recursive: true });
    const preUpgradeSnapshot = await treeSnapshot(upgrade);

    const beforeCountsDigests = {
      profiles: {
        supportAgentRevisions: 2,
        supportAgentContentHash: (await (async () => {
          const s = await core.createEvalStore({ path: join(upgrade, ".runtime", "evals.db"), forceLocal: true, databaseUrl: null });
          try { return (await s.getAgentProfile("support-agent", 2))?.contentHash ?? null; } finally { await s.close?.(); }
        })()),
        legacyFileProfile: "legacy-ui-profile",
      },
      plans: { ids: ["support-plan"], revision: 1 },
      datasets: { id: datasetId, digest: datasetDigest },
      runs: { legacyRunId, candidateRunId, baselineRunId },
      baselines: { scopeKey, runId: baselineRunId },
      regressions: { resolved: regressionResolvedId, open: regressionOpenId },
      captures: { taskId: captureTaskId, decisionId: "accepted" },
      workspaceTreeSha256: preUpgradeSnapshot.sha256,
    };

    const report: Record<string, unknown> = {
      fixture: { files: preUpgradeSnapshot.files, bytes: preUpgradeSnapshot.bytes, sha256: preUpgradeSnapshot.sha256 },
      before: beforeCountsDigests,
    };

    // First upgraded server start against the copy.
    const upgraded = await resumeServer(upgrade);
    let after: Record<string, unknown>;
    let planExecutionId = "";
    try {
      const capabilities = await api(upgraded.baseUrl, "/api/capabilities");
      expect(capabilities.apiVersion).toBe("1.0");
      const formerUi = await fetch(`${upgraded.baseUrl}/`);
      expect(formerUi.status).toBe(404);
      expect((await formerUi.json()).error).toBe("not found");

      const setup = await api(upgraded.baseUrl, "/api/setup/status");
      expect(setup.ready).toBe(true);

      const summaries = (await api(upgraded.baseUrl, "/api/agent-profiles/summaries")).summaries as any[];
      const supportSummary = summaries.find((entry) => entry.profile.id === "support-agent");
      expect(supportSummary?.profile.revision).toBe(2);
      expect(supportSummary?.lifecycle.status).toBe("published");
      expect(supportSummary?.suites).toEqual(["support"]);

      const detail = await api(upgraded.baseUrl, "/api/agent-profiles/support-agent/detail");
      expect(detail.revisions.map((entry: any) => entry.revision)).toEqual([1, 2]);

      const legacyProfile = await api(upgraded.baseUrl, "/api/agent-profiles/legacy-ui-profile");
      expect(legacyProfile.profile.id).toBe("legacy-ui-profile");
      expect(legacyProfile.profile.revision).toBe(1);
      const legacyUiProfiles = await api(upgraded.baseUrl, "/api/profiles");
      const legacyUiSummary = legacyUiProfiles.profiles.find((entry: any) => entry.id === "legacy-ui-profile");
      expect(legacyUiSummary?.suitePath).toBe("suites/support.yaml");
      expect(legacyUiSummary?.runCount).toBeGreaterThanOrEqual(1);

      const plans = (await api(upgraded.baseUrl, "/api/regression-plans")).plans as any[];
      const plan = plans.find((entry) => entry.id === "support-plan");
      expect(plan?.revision).toBe(1);
      expect(plan?.plan.profiles[0]).toMatchObject({ profileId: "support-agent", profileRevision: 2 });

      const datasets = (await api(upgraded.baseUrl, "/api/datasets")).datasets as any[];
      const dataset = datasets.find((entry) => entry.id === datasetId);
      expect(dataset?.available).toBe(true);
      expect(dataset?.digest ?? dataset?.contentHash).toBeTruthy();
      const download = await fetch(`${upgraded.baseUrl}/api/datasets/${encodeURIComponent(datasetId)}/download`);
      expect(download.status).toBe(200);
      const downloadText = await download.text();
      expect(downloadText).toContain('"id":"q1"');
      expect(downloadText).toContain("30 days");

      const baselineHistory = await api(upgraded.baseUrl, `/api/baselines/history?scopeKey=${encodeURIComponent(scopeKey)}`);
      expect(baselineHistory.active.runId).toBe(baselineRunId);
      expect(baselineHistory.events.map((event: any) => event.action)).toContain("initial_approval");

      const triageQueue = await api(upgraded.baseUrl, "/api/regression-triage");
      const triageIds = triageQueue.items.map((item: any) => item.regression.id);
      expect(triageIds).toContain(regressionResolvedId);
      expect(triageIds).toContain(regressionOpenId);
      const resolvedTriage = await api(upgraded.baseUrl, `/api/regression-triage/${regressionResolvedId}`);
      expect(resolvedTriage.regression.status).toBe("resolved");
      expect(resolvedTriage.triage.history.map((event: any) => event.action)).toEqual(["opened", "confirmed", "resolved"]);

      const decisions = await api(upgraded.baseUrl, "/api/captures/decisions");
      expect(Object.values(decisions.decisions).some((entry: any) => entry.decision === "accepted")).toBe(true);
      const results = await api(upgraded.baseUrl, "/api/results");
      expect(results.results.some((entry: any) => entry.bundle === "legacy-run")).toBe(true);
      expect(results.results.some((entry: any) => entry.bundle === "legacy-candidate")).toBe(true);

      // Upgrade action 1: edit and publish a profile revision without mutating history.
      const draft = await api(upgraded.baseUrl, "/api/agent-profiles/support-agent/draft", {
        method: "PUT",
        body: JSON.stringify({
          baseRevision: 2,
          actor: "upgrade-operator",
          draft: { ...profile("support-agent", "Use tools and cite policy."), id: "support-agent" },
        }),
      });
      expect(draft.baseRevision).toBe(2);
      const published = await api(upgraded.baseUrl, "/api/agent-profiles/support-agent/publish", {
        method: "POST",
        body: JSON.stringify({ actor: "upgrade-operator", note: "post-upgrade edit" }),
      });
      expect(published.profile.revision).toBe(3);
      const editedDetail = await api(upgraded.baseUrl, "/api/agent-profiles/support-agent/detail");
      expect(editedDetail.revisions.map((entry: any) => entry.revision)).toEqual([1, 2, 3]);
      expect(editedDetail.revisions.find((entry: any) => entry.revision === 2)?.contentHash).toBe(beforeCountsDigests.profiles.supportAgentContentHash);

      // Upgrade action 2: execute a regression plan through the headless API.
      const launched = await api(upgraded.baseUrl, "/api/plan-executions", {
        method: "POST",
        body: JSON.stringify({ planId: "support-plan", actor: "upgrade-operator", idempotencyKey: "upgrade-plan-execution" }),
      });
      planExecutionId = launched.executionId;
      const execution = await waitFor(async () => {
        const response = await fetch(`${upgraded.baseUrl}/api/plan-executions/${encodeURIComponent(planExecutionId)}`);
        if (!response.ok) return undefined;
        const current = await response.json();
        return ["completed", "partial", "failed", "cancelled"].includes(current.execution?.status) ? current.execution : undefined;
      });
      expect(execution.status).toBe("completed");
      const verdicts = await api(upgraded.baseUrl, `/api/gate-verdicts?execution=${encodeURIComponent(planExecutionId)}`);
      expect(verdicts.verdicts[0]?.verdict).toBe("pass");
      const idempotent = await api(upgraded.baseUrl, "/api/plan-executions", {
        method: "POST",
        body: JSON.stringify({ planId: "support-plan", actor: "upgrade-operator", idempotencyKey: "upgrade-plan-execution" }),
      });
      expect(idempotent.existing).toBe(true);
      expect(idempotent.executionId).toBe(planExecutionId);

      // Original baseline and evidence still resolve after profile edit and rerun.
      const baselineAfter = await api(upgraded.baseUrl, `/api/baselines/history?scopeKey=${encodeURIComponent(scopeKey)}`);
      expect(baselineAfter.active.runId).toBe(baselineRunId);
      const evidenceZip = await fetch(`${upgraded.baseUrl}/api/agent-profiles/support-agent/export`);
      expect(evidenceZip.status).toBe(200);
      const oldRunResult = await api(upgraded.baseUrl, "/api/results/legacy-run");
      expect(oldRunResult.summary.runId).toBe(legacyRunId);

      after = {
        summaries: summaries.length,
        supportAgentRevision: supportSummary.profile.revision,
        planRevision: plan.revision,
        datasetId,
        datasetDigest: dataset.digest ?? dataset.contentHash,
        baselineRunId: baselineAfter.active.runId,
        triageIds: triageIds.sort(),
        resultsCount: results.results.length,
        editedRevision: published.profile.revision,
        planExecution: { id: execution.id, status: execution.status, verdict: verdicts.verdicts[0]?.verdict ?? null, idempotent: true },
      };
      report.after = after;
    } finally {
      await upgraded.close();
    }

    // Source workspace was never mutated.
    const sourceSnapshotAfter = await treeSnapshot(source);
    expect(sourceSnapshotAfter.sha256).toBe(sourceSnapshotBefore.sha256);
    report.sourceUntouched = { before: sourceSnapshotBefore.sha256, after: sourceSnapshotAfter.sha256, identical: true };

    // Restore the backup copy and verify full integrity plus original state.
    await cp(backup, restored, { recursive: true });
    const restoredSnapshot = await treeSnapshot(restored);
    expect(restoredSnapshot.sha256).toBe(preUpgradeSnapshot.sha256);
    expect(restoredSnapshot.entries).toEqual(preUpgradeSnapshot.entries);

    const restoredServer = await resumeServer(restored);
    let restoredState: Record<string, unknown>;
    try {
      const detail = await api(restoredServer.baseUrl, "/api/agent-profiles/support-agent/detail");
      expect(detail.revisions.map((entry: any) => entry.revision)).toEqual([1, 2]);
      expect(detail.profile.revision).toBe(2);
      const plans = (await api(restoredServer.baseUrl, "/api/regression-plans")).plans as any[];
      expect(plans.find((entry) => entry.id === "support-plan")?.revision).toBe(1);
      const datasets = (await api(restoredServer.baseUrl, "/api/datasets")).datasets as any[];
      expect(datasets.some((entry) => entry.id === datasetId)).toBe(true);
      const baselineHistory = await api(restoredServer.baseUrl, `/api/baselines/history?scopeKey=${encodeURIComponent(scopeKey)}`);
      expect(baselineHistory.active.runId).toBe(baselineRunId);
      expect(baselineHistory.events.map((event: any) => event.action)).toContain("initial_approval");
      const triage = await api(restoredServer.baseUrl, `/api/regression-triage/${regressionResolvedId}`);
      expect(triage.triage.history.map((event: any) => event.action)).toEqual(["opened", "confirmed", "resolved"]);
      const executions = await api(restoredServer.baseUrl, "/api/plan-executions?plan=support-plan");
      expect(executions.executions.some((entry: any) => entry.id === planExecutionId)).toBe(false);
      const decisions = await api(restoredServer.baseUrl, "/api/captures/decisions");
      expect(Object.values(decisions.decisions).some((entry: any) => entry.decision === "accepted")).toBe(true);
      expect(detail.revisions.find((entry: any) => entry.revision === 2)?.contentHash).toBe(beforeCountsDigests.profiles.supportAgentContentHash);
      restoredState = {
        files: restoredSnapshot.files,
        bytes: restoredSnapshot.bytes,
        sha256: restoredSnapshot.sha256,
        matchesBackup: restoredSnapshot.sha256 === preUpgradeSnapshot.sha256,
        supportAgentRevision: detail.profile.revision,
        planRevision: 1,
        datasetId,
        baselineRunId: baselineHistory.active.runId,
        triageHistory: ["opened", "confirmed", "resolved"],
        capturesAccepted: true,
        postUpgradeExecutionAbsent: true,
      };
      report.restore = restoredState;
    } finally {
      await restoredServer.close();
    }

    report.ok = true;
    const evidencePath = process.env.EVALS_UPGRADE_EVIDENCE;
    if (evidencePath) {
      await writeFile(resolve(evidencePath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    // Emit the report for the test log when evidence capture is requested.
    if (process.env.EVALS_UPGRADE_EVIDENCE) console.log(`UPGRADE_REPORT ${JSON.stringify(report)}`);
  }, 120_000);
});
