import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  GraderResult,
  RunManifest,
  StoredAgentProfile,
  StoredRunRecord,
  SuiteSpec,
  TaskSpec,
  TrialResult,
} from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import { importFileProfiles } from "../src/profile-bundle.js";
import {
  BaselineApprovalError,
  approveBaselineForRun,
  baselineHistory,
  promoteBaselineForRun,
  resolveBaselineForRun,
  rollbackBaseline,
} from "../src/baseline-resolver.js";
import {
  buildControlManifest,
  baselineScopeForControl,
  baselineScopeKey,
  compareControlManifests,
  normalizeBuildInfo,
  suiteCaseDiff,
  validateControlManifest,
} from "../src/manifest.js";
import {
  archiveProfile,
  createProfile,
  diffProfileRevisions,
  discardProfileDraft,
  duplicateProfile,
  listProfileSummaries,
  publishProfile,
  restoreProfile,
  restoreProfileRevision,
  saveProfileDraft,
} from "../src/profile-lifecycle.js";
import {
  createPlanFromPreset,
  exportRegressionPlan,
  importRegressionPlan,
  normalizeGateRules,
  planContentHash,
  previewRegressionPlan,
  regressionPlanPresets,
  saveRegressionPlan,
} from "../src/regression-plans.js";
import { evaluateGate } from "../src/gates.js";
import {
  cancelPlanExecution,
  confirmFlakyCase,
  rerunPlanExecution,
  resumePlanExecution,
  runPlanExecution,
  type PlanJobContext,
} from "../src/plan-execution.js";
import { analyzeRegression, persistRegressions } from "../src/regression.js";
import {
  confirmRegressionTriage,
  regressionTriageQueue,
  reopenRegressionTriage,
  resolveRegressionTriage,
  triageRegression,
  waiveRegressionTriage,
} from "../src/regression-triage.js";
import { summarizeRun } from "../src/stats.js";
import { suiteHash } from "../src/provenance.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function freshStore(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-release-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

function task(id: string, tags: string[] = ["smoke"]): TaskSpec {
  return {
    id,
    title: id,
    tags,
    turns: [{ content: `run ${id}` }],
    graders: [{ type: "text", op: "contains", value: "ok" }],
  } as TaskSpec;
}

function suite(id: string, taskIds = ["case-a"], tags: string[] = ["smoke"]): SuiteSpec {
  return {
    schemaVersion: "1.0",
    id,
    title: id,
    suiteKind: "regression",
    tasks: taskIds.map((taskId) => task(taskId, tags)),
  };
}

function profileInput(id: string, instructions = "Be helpful.") {
  return {
    schemaVersion: "1.0",
    id,
    title: id,
    agent: {
      name: id,
      instructions,
      model: { model: "test/model" },
    },
  };
}

async function seedProfile(store: SqliteEvalStore, id: string, instructions = "Be helpful."): Promise<StoredAgentProfile> {
  const created = await createProfile(store, profileInput(id, instructions), { actor: "tester", now: "2026-01-01T00:00:00.000Z" });
  return created.profile!;
}

function buildInfo(buildId: string, extra: Record<string, unknown> = {}) {
  return normalizeBuildInfo({
    buildId,
    agentsVersion: "1.0.0",
    runtimeVersion: "1.0.0",
    components: { agents: "1.0.0", runtime: "1.0.0" },
    ...extra,
  });
}

function controlFor(input: {
  profile: StoredAgentProfile;
  suite: SuiteSpec;
  axis: "platform" | "agent";
  build?: ReturnType<typeof buildInfo>;
  workspaceId?: string;
  sampling?: { repetitions?: number; seed?: string };
}) {
  return buildControlManifest({
    workspaceId: input.workspaceId ?? "ws-test",
    axis: input.axis,
    profile: input.profile,
    suite: input.suite,
    build: input.build ?? buildInfo("build-a"),
    sampling: input.sampling ?? { repetitions: 1 },
    evaluatorVersion: "0.2.0",
  });
}

function grade(label: string, status: GraderResult["status"] = "passed", hardGate = false): GraderResult {
  return {
    graderIndex: 0,
    type: "text",
    label,
    status,
    score: status === "passed" ? 1 : 0,
    weight: 1,
    hardGate,
    dimension: "completion",
    evidence: {},
    message: label,
  };
}

function trialFor(
  runId: string,
  taskId: string,
  index: number,
  passed: boolean,
  overrides: Partial<TrialResult> = {},
): TrialResult {
  return {
    runId,
    taskId,
    taskTitle: taskId,
    trial: index,
    trialId: `${taskId}:${index}`,
    targetId: "fixture",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    status: "completed",
    execution: {
      status: "completed",
      finalOutput: passed ? "ok" : "wrong",
      transcript: [],
      toolCalls: [],
      approvals: [],
      metrics: { latencyMs: 10, turns: 1, toolCalls: 0, totalTokens: 5, costUsd: 0.01 },
    },
    grades: [grade("text", passed ? "passed" : "failed")],
    score: passed ? 1 : 0,
    passed,
    hardGateViolations: 0,
    dimensions: { completion: passed ? 1 : 0 },
    ...(passed ? {} : { failureCategory: "wrong_answer" as const }),
    ...overrides,
  };
}

function manifestFor(runId: string, suiteId: string, control?: RunManifest["control"]): RunManifest {
  return {
    schemaVersion: "1.0",
    runId,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    harnessVersion: "0.2.0",
    target: { id: "fixture", title: "Fixture", adapter: "fixture" },
    suite: { id: suiteId, title: suiteId, schemaVersion: "1.0" },
    cliArgs: [],
    environment: { node: "v24", platform: "linux" },
    redaction: { applied: true, envKeys: [] },
    evaluatorVersion: "0.2.0",
    ...(control ? { control } : {}),
  };
}

async function persistRun(input: {
  store: SqliteEvalStore;
  runId: string;
  suite: SuiteSpec;
  control?: RunManifest["control"];
  trials: TrialResult[];
  status?: StoredRunRecord["status"];
  k?: number;
}): Promise<StoredRunRecord> {
  const { store, runId, suite: suiteSpec, control, trials } = input;
  const startedAt = "2026-01-01T00:00:00.000Z";
  const completedAt = "2026-01-01T00:00:02.000Z";
  const record: StoredRunRecord = {
    runId,
    profileId: control?.profileId ?? "legacy",
    suiteId: suiteSpec.id,
    suiteHash: suiteHash(suiteSpec),
    targetId: "fixture",
    targetAdapter: "fixture",
    status: "running",
    startedAt,
    manifest: manifestFor(runId, suiteSpec.id, control),
  };
  await store.saveSuiteSnapshot({
    suiteHash: suiteHash(suiteSpec),
    suiteId: suiteSpec.id,
    title: suiteSpec.title,
    suiteKind: suiteSpec.suiteKind,
    taskCount: suiteSpec.tasks.length,
    spec: suiteSpec,
    createdAt: startedAt,
  });
  await store.saveRun(record);
  for (const trial of trials) await store.saveTrial(trial);
  const summary = summarizeRun(trials, {
    k: input.k ?? 1,
    targetId: "fixture",
    suiteId: suiteSpec.id,
    runId,
    startedAt,
    completedAt,
    expectedTrialIds: trials.map((trial) => `${trial.taskId}:${trial.trial}`),
  });
  if (input.status && input.status !== "completed") summary.status = input.status as "failed" | "cancelled";
  await store.finalizeRun(runId, summary);
  return (await store.getRun(runId))!;
}

describe("controlled manifests", () => {
  it("keeps the platform-release fingerprint fixed across build changes but not profile revisions", async () => {
    const store = await freshStore();
    try {
      const p = await seedProfile(store, "agent-a");
      const s = suite("suite-a");
      const a = controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-a") });
      const b = controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-b") });
      expect(a.controlledFingerprint).toBe(b.controlledFingerprint);
      expect(baselineScopeKey(baselineScopeForControl(a))).toBe(baselineScopeKey(baselineScopeForControl(b)));
      expect(b.controlledInputs.platformBuildFingerprint).toBeUndefined();

      await saveProfileDraft(store, p.id, profileInput(p.id, "Changed instructions."), { baseRevision: 1, actor: "tester" });
      const p2 = (await publishProfile(store, p.id, { actor: "tester" })).profile;
      const changed = controlFor({ profile: p2, suite: s, axis: "platform", build: buildInfo("build-a") });
      expect(changed.controlledFingerprint).not.toBe(a.controlledFingerprint);
    } finally {
      store.close();
    }
  });

  it("keeps the agent-change fingerprint fixed across profile revisions but not platform builds", async () => {
    const store = await freshStore();
    try {
      const p1 = await seedProfile(store, "agent-a");
      const s = suite("suite-a");
      const base = controlFor({ profile: p1, suite: s, axis: "agent", build: buildInfo("build-a") });
      await saveProfileDraft(store, p1.id, profileInput(p1.id, "Changed instructions."), { baseRevision: 1, actor: "tester" });
      const p2 = (await publishProfile(store, p1.id, { actor: "tester" })).profile;
      const sameBuild = controlFor({ profile: p2, suite: s, axis: "agent", build: buildInfo("build-a") });
      const newBuild = controlFor({ profile: p2, suite: s, axis: "agent", build: buildInfo("build-b") });
      expect(sameBuild.controlledFingerprint).toBe(base.controlledFingerprint);
      expect(newBuild.controlledFingerprint).not.toBe(base.controlledFingerprint);
      expect(newBuild.controlledInputs.platformBuildFingerprint).toBeDefined();
    } finally {
      store.close();
    }
  });

  it("detects mixed changes, unrelated profiles, suite drift and tampering", async () => {
    const store = await freshStore();
    try {
      const p = await seedProfile(store, "agent-a");
      const other = await seedProfile(store, "agent-b");
      const s = suite("suite-a", ["case-a", "case-b"]);
      const baseControl = controlFor({ profile: p, suite: s, axis: "agent", build: buildInfo("build-a") });
      const baseRun = await persistRun({
        store,
        runId: "base",
        suite: s,
        control: baseControl,
        trials: [trialFor("base", "case-a", 1, true), trialFor("base", "case-b", 1, true)],
      });
      const buildDrift = await persistRun({
        store,
        runId: "drift",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "agent", build: buildInfo("build-b") }),
        trials: [trialFor("drift", "case-a", 1, true), trialFor("drift", "case-b", 1, true)],
      });
      const unrelated = await persistRun({
        store,
        runId: "unrelated",
        suite: s,
        control: controlFor({ profile: other, suite: s, axis: "agent", build: buildInfo("build-a") }),
        trials: [trialFor("unrelated", "case-a", 1, true), trialFor("unrelated", "case-b", 1, true)],
      });
      const driftedSuite = suite("suite-a", ["case-a"]);
      const suiteDrift = await persistRun({
        store,
        runId: "suite-drift",
        suite: driftedSuite,
        control: controlFor({ profile: p, suite: driftedSuite, axis: "agent", build: buildInfo("build-a") }),
        trials: [trialFor("suite-drift", "case-a", 1, true)],
      });
      const mixed = compareControlManifests(baseRun, buildDrift);
      expect(mixed?.controlled).toBe(false);
      expect(mixed?.blockers.some((entry) => entry.includes("platform build drift"))).toBe(true);
      const unrelatedCmp = compareControlManifests(baseRun, unrelated);
      expect(unrelatedCmp?.controlled).toBe(false);
      expect(unrelatedCmp?.blockers.some((entry) => entry.includes("unrelated profile"))).toBe(true);
      const driftCmp = compareControlManifests(baseRun, suiteDrift);
      expect(driftCmp?.controlled).toBe(false);
      expect(driftCmp?.blockers.some((entry) => entry.includes("suite drift"))).toBe(true);
      expect(suiteCaseDiff(s, driftedSuite).removed).toEqual(["case-b"]);

      const tampered = { ...baseControl, profileRevision: 99 };
      expect(() => validateControlManifest(tampered)).toThrow(/controlled inputs/);
    } finally {
      store.close();
    }
  });

  it("allows controlled platform-release comparisons across builds and rejects profile drift", async () => {
    const store = await freshStore();
    try {
      const p = await seedProfile(store, "agent-a");
      const s = suite("suite-a");
      const baseControl = controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-a") });
      const nextControl = controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-b") });
      const base = await persistRun({ store, runId: "base", suite: s, control: baseControl, trials: [trialFor("base", "case-a", 1, true)] });
      const next = await persistRun({ store, runId: "next", suite: s, control: nextControl, trials: [trialFor("next", "case-a", 1, true)] });
      const comparison = compareControlManifests(base, next);
      expect(comparison?.controlled).toBe(true);
      expect(comparison?.variable).toBe("platform");
      expect(comparison?.label).toBe("platform-release");

      await saveProfileDraft(store, p.id, profileInput(p.id, "Different prompt."), { baseRevision: 1, actor: "tester" });
      const p2 = (await publishProfile(store, p.id, { actor: "tester" })).profile;
      const drifted = await persistRun({
        store,
        runId: "drifted",
        suite: s,
        control: controlFor({ profile: p2, suite: s, axis: "platform", build: buildInfo("build-b") }),
        trials: [trialFor("drifted", "case-a", 1, true)],
      });
      const rejected = compareControlManifests(base, drifted);
      expect(rejected?.controlled).toBe(false);
      expect(rejected?.blockers.some((entry) => entry.includes("profile revision drift"))).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("profile lifecycle", () => {
  it("versions drafts with diffs, restore, duplicate, archive and preflight", async () => {
    const store = await freshStore();
    try {
      const created = await createProfile(store, profileInput("agent-a"), { actor: "tester", suites: ["suite-a"], tags: ["critical"] });
      expect(created.profile?.revision).toBe(1);
      expect(created.lifecycle.status).toBe("published");

      await expect(createProfile(store, profileInput("agent-a"))).rejects.toThrow(/already exists/);

      await saveProfileDraft(store, "agent-a", profileInput("agent-a", "Use tools."), { baseRevision: 1, actor: "tester" });
      expect((await store.getProfileDraft("agent-a"))?.baseRevision).toBe(1);
      const published = await publishProfile(store, "agent-a", { actor: "tester", note: "prompt tweak" });
      expect(published.createdRevision).toBe(true);
      expect(published.profile.revision).toBe(2);
      expect(published.diff?.changed).toBe(true);
      expect(published.diff?.changes.map((change) => change.path)).toContain("agent.instructions");
      expect(published.diff?.changes.find((change) => change.path === "agent.instructions")?.before).toBe("Be helpful.");
      expect(published.diff?.changes.find((change) => change.path === "agent.instructions")?.after).toBe("Use tools.");

      // Publishing with no draft or an identical draft never creates a revision.
      const noop = await publishProfile(store, "agent-a", { actor: "tester" });
      expect(noop.createdRevision).toBe(false);
      await saveProfileDraft(store, "agent-a", profileInput("agent-a", "Use tools."), { baseRevision: 2, actor: "tester" });
      const same = await publishProfile(store, "agent-a", { actor: "tester" });
      expect(same.createdRevision).toBe(false);
      expect(same.profile.revision).toBe(2);

      const restored = await restoreProfileRevision(store, "agent-a", 1, { actor: "tester" });
      expect(restored.baseRevision).toBe(2);
      const republished = await publishProfile(store, "agent-a", { actor: "tester" });
      expect(republished.profile.revision).toBe(3);
      expect(republished.profile.agent.instructions).toBe("Be helpful.");

      const diff = await diffProfileRevisions(store, "agent-a", 2, 3);
      expect(diff.changes.some((change) => change.path === "agent.instructions")).toBe(true);

      const dup = await duplicateProfile(store, "agent-a", "agent-copy", { actor: "tester" });
      expect(dup.profile.id).toBe("agent-copy");
      expect(dup.profile.revision).toBe(1);

      await saveProfileDraft(store, "agent-a", profileInput("agent-a", "Discard me."), { baseRevision: 3, actor: "tester" });
      const discarded = await discardProfileDraft(store, "agent-a");
      expect(discarded.discarded).toBe(true);
      expect(await store.getProfileDraft("agent-a")).toBeUndefined();

      const archived = await archiveProfile(store, "agent-a", { actor: "tester", reason: "retired" });
      expect(archived.lifecycle.status).toBe("archived");
      const summaries = await listProfileSummaries(store, { includeArchived: true });
      expect(summaries.find((entry) => entry.profile.id === "agent-a")?.lifecycle.status).toBe("archived");
      const active = await listProfileSummaries(store, { includeArchived: false });
      expect(active.find((entry) => entry.profile.id === "agent-a")).toBeUndefined();
      const unarchived = await restoreProfile(store, "agent-a", { actor: "tester" });
      expect(unarchived.lifecycle.status).toBe("published");
      expect(unarchived.lifecycle.suites).toEqual(["suite-a"]);
    } finally {
      store.close();
    }
  });

  it("does not let a stale legacy workspace file overwrite a published lifecycle revision", async () => {
    const store = await freshStore();
    const dir = await mkdtemp(join(tmpdir(), "evals-release-file-import-"));
    dirs.push(dir);
    try {
      await createProfile(store, profileInput("agent-a"), { actor: "tester" });
      await saveProfileDraft(store, "agent-a", profileInput("agent-a", "Published instructions."), { baseRevision: 1, actor: "tester" });
      const published = await publishProfile(store, "agent-a", { actor: "tester" });
      expect(published.profile.revision).toBe(2);
      expect(published.profile.source).toBe("manual");

      const profilesDir = join(dir, "profiles");
      await mkdir(profilesDir, { recursive: true });
      await writeFile(join(profilesDir, "agent-a.json"), JSON.stringify(profileInput("agent-a", "Stale file instructions.")), "utf8");
      const artifacts = new LocalArtifactStore(join(dir, "results"));
      const imported = await importFileProfiles(store, artifacts, profilesDir);
      expect(imported.revisionsCreated).toBe(0);
      expect(imported.profiles[0]?.revision).toBe(2);
      const current = await store.getAgentProfile("agent-a");
      expect(current?.revision).toBe(2);
      expect(current?.agent.instructions).toBe("Published instructions.");
    } finally {
      store.close();
    }
  });
});

describe("baseline resolver and approval", () => {
  it("scopes baselines, requires passing controlled runs, and supports promote/rollback history", async () => {
    const store = await freshStore();
    try {
      const p = await seedProfile(store, "agent-a");
      const s = suite("suite-a", ["case-a", "case-b"]);
      const control = controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-a") });
      const scope = baselineScopeForControl(control);
      const scopeKey = baselineScopeKey(scope);

      const goodA = await persistRun({
        store,
        runId: "run-a",
        suite: s,
        control,
        trials: [trialFor("run-a", "case-a", 1, true), trialFor("run-a", "case-b", 1, true)],
      });
      const failing = await persistRun({
        store,
        runId: "run-fail",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-b") }),
        trials: [trialFor("run-fail", "case-a", 1, true), trialFor("run-fail", "case-b", 1, false)],
      });
      const goodB = await persistRun({
        store,
        runId: "run-b",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-b") }),
        trials: [trialFor("run-b", "case-a", 1, true), trialFor("run-b", "case-b", 1, true)],
      });

      const missing = await resolveBaselineForRun(store, goodA);
      expect(missing.status).toBe("missing");
      expect(missing.scopeKey).toBe(scopeKey);
      expect(missing.suggestions?.some((entry) => entry.runId === "run-fail")).toBe(true);

      // No actor/reason, wrong scope, or failing runs cannot be approved.
      await expect(approveBaselineForRun(store, { runId: "run-a", actor: "", reason: "x" })).rejects.toMatchObject({ code: "BASELINE_INVALID_SCOPE" });
      await expect(approveBaselineForRun(store, { runId: "run-a", actor: "tester", reason: "" })).rejects.toMatchObject({ code: "BASELINE_INVALID_SCOPE" });
      await expect(approveBaselineForRun(store, { runId: "run-fail", actor: "tester", reason: "try" })).rejects.toMatchObject({ code: "BASELINE_CHECKS_FAILED" });

      const approved = await approveBaselineForRun(store, {
        runId: "run-a",
        actor: "tester",
        reason: "initial known-good A",
        expectedActiveId: null,
      });
      expect(approved.baseline.isActive).toBe(true);
      expect(approved.baseline.scopeKey).toBe(scopeKey);
      expect(approved.event.action).toBe("initial_approval");
      const resolved = await resolveBaselineForRun(store, goodA);
      expect(resolved.status).toBe("resolved");
      expect(resolved.baseline?.id).toBe(approved.baseline.id);

      // Optimistic concurrency guard.
      await expect(approveBaselineForRun(store, {
        runId: "run-b",
        actor: "tester",
        reason: "stale actor",
        expectedActiveId: null,
      })).rejects.toMatchObject({ code: "BASELINE_CONFLICT" });

      const promoted = await promoteBaselineForRun(store, {
        runId: "run-b",
        actor: "tester",
        reason: "build B verified",
        expectedActiveId: approved.baseline.id,
      });
      expect(promoted.previous?.id).toBe(approved.baseline.id);
      expect(promoted.event.action).toBe("promoted");
      expect((await store.getActiveBaseline(scopeKey))?.runId).toBe("run-b");

      const rolledBack = await rollbackBaseline(store, {
        scope,
        actor: "tester",
        reason: "restore build A",
        toBaselineId: approved.baseline.id,
        expectedActiveId: promoted.baseline.id,
      });
      expect(rolledBack.baseline.runId).toBe("run-a");
      expect(rolledBack.event.action).toBe("rolled_back");
      const history = await baselineHistory(store, scopeKey);
      expect(history.active?.runId).toBe("run-a");
      expect(history.events.map((event) => event.action)).toEqual(["rolled_back", "promoted", "initial_approval"]);
      await expect(rollbackBaseline(store, {
        scope,
        actor: "tester",
        reason: "already active",
        toBaselineId: approved.baseline.id,
      })).rejects.toBeInstanceOf(BaselineApprovalError);

      // A different axis never reuses the platform baseline.
      const agentControl = controlFor({ profile: p, suite: s, axis: "agent", build: buildInfo("build-a") });
      const agentRun = await persistRun({
        store,
        runId: "agent-run",
        suite: s,
        control: agentControl,
        trials: [trialFor("agent-run", "case-a", 1, true), trialFor("agent-run", "case-b", 1, true)],
      });
      const agentResolution = await resolveBaselineForRun(store, agentRun);
      expect(agentResolution.status).toBe("missing");
      expect(agentResolution.scopeKey).not.toBe(scopeKey);

      // Uncontrolled runs cannot be resolved or approved.
      const legacy = await persistRun({ store, runId: "legacy", suite: s, trials: [trialFor("legacy", "case-a", 1, true)] });
      await expect(resolveBaselineForRun(store, legacy)).rejects.toMatchObject({ code: "BASELINE_INVALID_SCOPE" });
    } finally {
      store.close();
    }
  });
});

describe("regression plans and previews", () => {
  it("ships presets, validates setup, warns on stale profiles/suites, and round-trips export/import", async () => {
    const store = await freshStore();
    try {
      const presets = regressionPlanPresets().map((preset) => preset.id);
      expect(presets).toEqual(["quick-smoke", "full-release", "memory-runtime-tools", "model-change", "nightly"]);
      const p = await seedProfile(store, "agent-a");
      const s = suite("suite-a", ["case-a", "case-b"]);
      const quick = await createPlanFromPreset(store, "quick-smoke", {
        id: "quick",
        workspaceId: "ws-test",
        actor: "tester",
        profiles: [{ profileId: "agent-a", profileRevision: 1, suites: ["suite-a"] }],
      });
      expect(quick.revision).toBe(1);
      expect(quick.contentHash).toBe(planContentHash(quick.plan));

      const preview = await previewRegressionPlan(store, quick, { suites: { "suite-a": s }, workspaceId: "ws-test" });
      expect(preview.ok).toBe(true);
      expect(preview.matrix).toHaveLength(2);
      expect(preview.matrix.map((job) => job.jobId)).toEqual([
        "agent-a@1:suite-a:case-a:r1",
        "agent-a@1:suite-a:case-b:r1",
      ]);
      expect(preview.counts).toMatchObject({ profiles: 1, suites: 1, cases: 2, executions: 2 });
      expect(preview.warnings.some((warning) => warning.code === "baseline_missing")).toBe(true);
      expect(preview.baseline.scopeKeys).toHaveLength(1);

      // Missing profile/suite and missing target block execution.
      const broken = await saveRegressionPlan(store, {
        ...quick.plan,
        id: "broken",
        profiles: [{ profileId: "missing-profile", suites: ["missing-suite"] }],
        target: {},
      }, { workspaceId: "ws-test", actor: "tester" });
      const brokenPreview = await previewRegressionPlan(store, broken.record, { suites: { "suite-a": s }, workspaceId: "ws-test" });
      expect(brokenPreview.ok).toBe(false);
      expect(brokenPreview.missingSetup.map((entry) => entry.code)).toEqual(expect.arrayContaining(["target_missing", "profile_missing"]));

      // Stale profile revision and stale suite hash produce warnings.
      await saveProfileDraft(store, p.id, profileInput(p.id, "Changed."), { baseRevision: 1, actor: "tester" });
      await publishProfile(store, p.id, { actor: "tester" });
      const stale = await saveRegressionPlan(store, {
        ...quick.plan,
        id: "stale",
        profiles: [{ profileId: "agent-a", profileRevision: 1, suites: ["suite-a"], suiteHashes: { "suite-a": "old-hash" } }],
      }, { workspaceId: "ws-test", actor: "tester" });
      const stalePreview = await previewRegressionPlan(store, stale.record, { suites: { "suite-a": s }, workspaceId: "ws-test" });
      expect(stalePreview.warnings.map((warning) => warning.code)).toEqual(expect.arrayContaining(["profile_stale", "suite_stale"]));
      expect(stalePreview.staleProfiles[0]?.latestRevision).toBe(2);
      expect(stalePreview.staleSuites[0]?.suiteId).toBe("suite-a");

      // Export/import round-trip creates a new revision and preserves plan content.
      const dir = await mkdtemp(join(tmpdir(), "evals-plan-export-"));
      dirs.push(dir);
      const path = join(dir, "quick.json");
      const exported = await exportRegressionPlan(store, "quick", undefined, path);
      expect(exported.export.plan.id).toBe("quick");
      const imported = await importRegressionPlan(store, path, { workspaceId: "ws-test", actor: "tester" });
      expect(imported.record.plan.id).toBe("quick");
      expect(imported.record.plan.profiles[0]?.profileId).toBe("agent-a");

      const rawPath = join(dir, "raw.json");
      await writeFile(rawPath, JSON.stringify({ ...quick.plan, id: "imported-raw" }), "utf8");
      const importedRaw = await importRegressionPlan(store, rawPath, { workspaceId: "ws-test" });
      expect(importedRaw.record.plan.id).toBe("imported-raw");
    } finally {
      store.close();
    }
  });
});

describe("gate verdicts", () => {
  const rules = normalizeGateRules({ requireConfirmationForFlaky: true, confirmationTrials: 3 });

  it("passes controlled green runs and fails new behavioral failures", async () => {
    const store = await freshStore();
    try {
      const p = await seedProfile(store, "agent-a");
      const s = suite("suite-a", ["case-a", "case-b"]);
      const baseControl = controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-a") });
      const baseTrials = [trialFor("base", "case-a", 1, true), trialFor("base", "case-b", 1, true)];
      const base = await persistRun({ store, runId: "base", suite: s, control: baseControl, trials: baseTrials });
      const candidateTrials = [trialFor("candidate", "case-a", 1, true), trialFor("candidate", "case-b", 1, true)];
      const candidate = await persistRun({
        store,
        runId: "candidate",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-b") }),
        trials: candidateTrials,
      });
      const pass = evaluateGate({
        plan: { ...(await createPlanFromPreset(store, "quick-smoke", { id: "g", workspaceId: "ws-test" })).plan, gateRules: rules },
        baselineRun: base,
        baselineTrials: baseTrials,
        candidateRun: candidate,
        candidateTrials,
        expectedCaseIds: ["case-a", "case-b"],
        expectedExecutions: 2,
        now: "2026-01-02T00:00:00.000Z",
      });
      expect(pass.verdict).toBe("pass");
      expect(pass.blockRelease).toBe(false);
      expect(pass.coverage).toMatchObject({ expected: 2, gradable: 2, missing: 0 });

      const failingTrials = [trialFor("candidate", "case-a", 1, true), trialFor("candidate", "case-b", 1, false)];
      const fail = evaluateGate({
        plan: { ...(await createPlanFromPreset(store, "quick-smoke", { id: "g2", workspaceId: "ws-test" })).plan, gateRules: rules },
        baselineRun: base,
        baselineTrials: baseTrials,
        candidateRun: candidate,
        candidateTrials: failingTrials,
        expectedCaseIds: ["case-a", "case-b"],
        expectedExecutions: 2,
      });
      expect(fail.verdict).toBe("fail");
      expect(fail.blockRelease).toBe(true);
      expect(fail.newFailures).toContain("case-b");
      expect(fail.behavioralFailures.some((entry) => entry.taskId === "case-b")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("returns inconclusive when a cost budget rule has no cost evidence", async () => {
    const store = await freshStore();
    try {
      const p = await seedProfile(store, "agent-a");
      const s = suite("suite-a", ["case-a"]);
      const noCost = trialFor("run", "case-a", 1, true);
      noCost.execution.metrics = { latencyMs: 10, turns: 1, toolCalls: 0 };
      const run = await persistRun({
        store,
        runId: "run",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-a") }),
        trials: [noCost],
      });
      const plan = {
        ...(await createPlanFromPreset(store, "quick-smoke", { id: "gate-cost", workspaceId: "ws-test" })).plan,
        gateRules: normalizeGateRules({ maxCostUsd: 0.05 }),
      };
      const verdict = evaluateGate({
        plan,
        baselineRun: run,
        baselineTrials: [noCost],
        candidateRun: run,
        candidateTrials: [noCost],
        expectedCaseIds: ["case-a"],
        expectedExecutions: 1,
      });
      expect(verdict.verdict).toBe("inconclusive");
      expect(verdict.reasons.some((reason) => reason.code === "missing_cost_evidence")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("blocks excessive model/tool/token calls even when answers match baseline and requires explicit samples", async () => {
    const store = await freshStore();
    try {
      const p = await seedProfile(store, "agent-a");
      const s = suite("suite-a", ["case-a"]);
      const metrics = (modelCalls: number, toolCalls: number, totalTokens: number) => ({
        latencyMs: 10,
        turns: 1,
        modelCalls,
        toolCalls,
        totalTokens,
        costUsd: 0.01,
      });
      const baselineTrials = [
        trialFor("base", "case-a", 1, true, {
          execution: {
            status: "completed",
            finalOutput: "ok",
            transcript: [],
            toolCalls: [],
            approvals: [],
            metrics: metrics(3, 1, 100),
          },
        }),
      ];
      const baseline = await persistRun({
        store,
        runId: "base",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-a") }),
        trials: baselineTrials,
      });
      const candidateTrials = [
        trialFor("candidate", "case-a", 1, true, {
          execution: {
            status: "completed",
            finalOutput: "ok",
            transcript: [],
            toolCalls: [],
            approvals: [],
            metrics: metrics(9, 4, 500),
          },
        }),
      ];
      const candidate = await persistRun({
        store,
        runId: "candidate",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-b") }),
        trials: candidateTrials,
      });
      const plan = {
        ...(await createPlanFromPreset(store, "quick-smoke", { id: "gate-calls", workspaceId: "ws-test" })).plan,
        gateRules: normalizeGateRules({
          maxModelCalls: 5,
          maxModelCallsIncreasePct: 20,
          maxToolCalls: 2,
          maxTotalTokens: 200,
          maxTotalTokensIncreasePct: 50,
        }),
      };
      const blocked = evaluateGate({
        plan,
        baselineRun: baseline,
        baselineTrials,
        candidateRun: candidate,
        candidateTrials,
        expectedCaseIds: ["case-a"],
        expectedExecutions: 1,
      });
      expect(blocked.verdict).toBe("fail");
      expect(blocked.blockRelease).toBe(true);
      expect(blocked.reasons.map((reason) => reason.code)).toEqual(
        expect.arrayContaining([
          "model_call_budget_exceeded",
          "model_call_increase_exceeded",
          "tool_call_budget_exceeded",
          "token_budget_exceeded",
          "token_increase_exceeded",
        ]),
      );

      // Unknown call/token counts are inconclusive, never silently zero/pass.
      const unknownTrials = [
        trialFor("candidate", "case-a", 1, true, {
          execution: {
            status: "completed",
            finalOutput: "ok",
            transcript: [],
            toolCalls: [],
            approvals: [],
            metrics: { latencyMs: 10, turns: 1, toolCalls: 0 },
          },
        }),
      ];
      const unknownRun = await persistRun({
        store,
        runId: "unknown",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-c") }),
        trials: unknownTrials,
      });
      const unknown = evaluateGate({
        plan: {
          ...plan,
          gateRules: normalizeGateRules({ maxModelCalls: 5, maxTotalTokens: 200 }),
        },
        baselineRun: baseline,
        baselineTrials,
        candidateRun: unknownRun,
        candidateTrials: unknownTrials,
        expectedCaseIds: ["case-a"],
        expectedExecutions: 1,
      });
      expect(unknown.verdict).toBe("inconclusive");
      expect(unknown.reasons.map((reason) => reason.code)).toEqual(
        expect.arrayContaining(["missing_model_call_evidence", "missing_token_evidence"]),
      );

      // Reliability gates require explicit sample counts.
      const tooFewSamples = evaluateGate({
        plan: {
          ...plan,
          gateRules: normalizeGateRules({ minTrialsPerCase: 3 }),
        },
        baselineRun: baseline,
        baselineTrials,
        candidateRun: candidate,
        candidateTrials,
        expectedCaseIds: ["case-a"],
        expectedExecutions: 1,
      });
      expect(tooFewSamples.verdict).toBe("inconclusive");
      expect(tooFewSamples.reasons.map((reason) => reason.code)).toContain("insufficient_trial_samples");
    } finally {
      store.close();
    }
  });

  it("never passes a release gate when required trace coverage is insufficient", async () => {
    const store = await freshStore();
    try {
      const p = await seedProfile(store, "agent-a");
      const s = suite("suite-a", ["case-a"]);
      const baselineTrials = [trialFor("base", "case-a", 1, true)];
      const baseline = await persistRun({
        store,
        runId: "base",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-a") }),
        trials: baselineTrials,
      });
      const coveredTrial = trialFor("candidate", "case-a", 1, true);
      coveredTrial.execution.atifV2 = {
        schemaVersion: "ATIF-v2.0",
        source: "native",
        producer: "test",
        capturedAt: "2026-01-01T00:00:01.000Z",
        runs: [],
        coverage: { trajectory: "reported", model_calls: "reported" },
        warnings: [],
      };
      const candidate = await persistRun({
        store,
        runId: "candidate",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-b") }),
        trials: [coveredTrial],
      });
      const plan = {
        ...(await createPlanFromPreset(store, "quick-smoke", { id: "gate-trace", workspaceId: "ws-test" })).plan,
        gateRules: normalizeGateRules({ requiredTraceFields: ["trajectory", "model_calls"] }),
      };
      const covered = evaluateGate({
        plan,
        baselineRun: baseline,
        baselineTrials,
        candidateRun: candidate,
        candidateTrials: [coveredTrial],
        expectedCaseIds: ["case-a"],
        expectedExecutions: 1,
      });
      expect(covered.verdict).toBe("pass");

      const partialTrial = trialFor("candidate", "case-a", 1, true);
      partialTrial.execution.atifV2 = {
        ...coveredTrial.execution.atifV2,
        coverage: { trajectory: "partial", model_calls: "unavailable" },
      };
      const partialRun = await persistRun({
        store,
        runId: "partial",
        suite: s,
        control: controlFor({ profile: p, suite: s, axis: "platform", build: buildInfo("build-c") }),
        trials: [partialTrial],
      });
      const incomplete = evaluateGate({
        plan,
        baselineRun: baseline,
        baselineTrials,
        candidateRun: partialRun,
        candidateTrials: [partialTrial],
        expectedCaseIds: ["case-a"],
        expectedExecutions: 1,
      });
      expect(incomplete.verdict).toBe("inconclusive");
      expect(incomplete.reasons.some((reason) => reason.code === "insufficient_trace_evidence" && /model_calls=unavailable/.test(reason.message))).toBe(true);
    } finally {
      store.close();
    }
  });

  it("does not let retries inflate independent trial samples or flakiness", () => {
    const plan = {
      schemaVersion: "1.0" as const,
      id: "retry-gate",
      name: "Retry gate",
      comparisonMode: "platform-release" as const,
      profiles: [{ profileId: "agent-a", suites: ["suite-a"] }],
      baselineSource: { mode: "none" as const },
      target: { targetId: "fixture" },
      gateRules: normalizeGateRules({ minTrialsPerCase: 2 }),
      concurrency: 1,
      repetitions: 2,
      tags: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const passing = trialFor("run", "case-a", 1, true);
    const passingRetry = trialFor("run", "case-a", 1, true);
    const verdict = evaluateGate({
      plan,
      candidateTrials: [passing, passingRetry],
      expectedCaseIds: ["case-a"],
      expectedExecutions: 2,
    });
    expect(verdict.attempted).toBe(1);
    expect(verdict.gradable).toBe(1);
    expect(verdict.flaky).toEqual([]);
    expect(verdict.reasons.map((reason) => reason.code)).toContain("insufficient_trial_samples");
    expect(verdict.reasons.map((reason) => reason.code)).toContain("missing_evidence");
    expect(verdict.verdict).toBe("inconclusive");

    // A retry that passes after a graded failure keeps the failure and never
    // creates a second sample or a flaky probability.
    const failed = trialFor("run", "case-a", 1, false);
    const failedRetry = trialFor("run", "case-a", 1, true);
    const failedVerdict = evaluateGate({
      plan: { ...plan, gateRules: normalizeGateRules({}) },
      candidateTrials: [failed, failedRetry],
      expectedCaseIds: ["case-a"],
      expectedExecutions: 1,
    });
    expect(failedVerdict.attempted).toBe(1);
    expect(failedVerdict.gradable).toBe(1);
    expect(failedVerdict.flaky).toEqual([]);
    expect(failedVerdict.verdict).toBe("fail");
  });

  it("returns inconclusive for missing baselines, missing coverage, grader errors and cancellation", () => {
    const basePlan = {
      schemaVersion: "1.0" as const,
      id: "gate",
      name: "Gate",
      comparisonMode: "platform-release" as const,
      profiles: [{ profileId: "agent-a", suites: ["suite-a"] }],
      baselineSource: { mode: "approved" as const },
      target: { targetId: "fixture" },
      gateRules: rules,
      concurrency: 1,
      repetitions: 1,
      tags: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const good = trialFor("run", "case-a", 1, true);
    const missing = evaluateGate({
      plan: basePlan,
      baselineTrials: [good],
      candidateTrials: [good],
      expectedCaseIds: ["case-a", "case-b"],
      expectedExecutions: 2,
      baselineMissing: { status: "missing", reason: "no approved baseline" },
    });
    expect(missing.verdict).toBe("inconclusive");
    expect(missing.reasons.some((reason) => reason.code === "baseline_missing")).toBe(true);
    expect(missing.coverage.missing).toBe(1);

    const coverage = evaluateGate({
      plan: basePlan,
      baselineTrials: [good],
      candidateTrials: [good],
      expectedCaseIds: ["case-a", "case-b"],
      expectedExecutions: 2,
    });
    expect(coverage.verdict).toBe("inconclusive");
    expect(coverage.reasons.some((reason) => reason.code === "missing_evidence")).toBe(true);

    const graderError = trialFor("run", "case-a", 1, false, {
      grades: [grade("text", "error")],
      error: "grader failed: judge timeout",
    });
    const grader = evaluateGate({
      plan: basePlan,
      baselineTrials: [good],
      candidateTrials: [graderError],
      expectedCaseIds: ["case-a"],
      expectedExecutions: 1,
    });
    expect(grader.verdict).toBe("inconclusive");
    expect(grader.reasons.some((reason) => reason.code === "unavailable_grader_error")).toBe(true);

    const cancelled = evaluateGate({
      plan: basePlan,
      baselineTrials: [good],
      candidateTrials: [good],
      expectedCaseIds: ["case-a"],
      expectedExecutions: 1,
      cancelled: true,
    });
    expect(cancelled.verdict).toBe("inconclusive");
    expect(cancelled.reasons.some((reason) => reason.code === "cancelled")).toBe(true);

    const partial = evaluateGate({
      plan: basePlan,
      baselineTrials: [good],
      candidateTrials: [good],
      expectedCaseIds: ["case-a"],
      expectedExecutions: 1,
      partial: true,
    });
    expect(partial.verdict).toBe("inconclusive");
  });

  it("requires confirmation for flaky cases and preserves the original result", () => {
    const plan = {
      schemaVersion: "1.0" as const,
      id: "flaky",
      name: "Flaky",
      comparisonMode: "platform-release" as const,
      profiles: [{ profileId: "agent-a", suites: ["suite-a"] }],
      baselineSource: { mode: "none" as const },
      target: { targetId: "fixture" },
      gateRules: rules,
      concurrency: 1,
      repetitions: 2,
      tags: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const pass = trialFor("run", "case-a", 1, true);
    const fail = trialFor("run", "case-a", 2, false);
    const input = {
      plan,
      candidateTrials: [pass, fail],
      expectedCaseIds: ["case-a"],
      expectedExecutions: 2,
    };
    const unconfirmed = evaluateGate(input);
    expect(unconfirmed.verdict).toBe("inconclusive");
    expect(unconfirmed.reasons.some((reason) => reason.code === "flaky_confirmation_required")).toBe(true);
    expect(unconfirmed.flaky[0]?.taskId).toBe("case-a");

    const confirmation = confirmFlakyCase({
      taskId: "case-a",
      runId: "confirm-run",
      trials: [
        trialFor("confirm-run", "case-a", 1, true),
        trialFor("confirm-run", "case-a", 2, true),
        trialFor("confirm-run", "case-a", 3, true),
      ],
      original: { taskId: "case-a", passed: false, candidatePassed: 1, candidateAttempts: 2 },
      note: "three clean reruns",
    });
    const confirmed = evaluateGate({ ...input, confirmations: [confirmation] });
    expect(confirmed.verdict).toBe("pass");
    expect(confirmed.confirmations[0]).toMatchObject({
      taskId: "case-a",
      passed: true,
      candidatePassed: 3,
      originalCandidatePassed: 1,
      originalCandidateAttempts: 2,
    });
    expect(confirmed.flaky[0]?.confirmed).toBe(true);
  });
});

describe("plan execution", () => {
  async function setup(store: SqliteEvalStore, planOverrides: Record<string, unknown> = {}) {
    const profile = (await store.getAgentProfile("agent-a")) ?? await seedProfile(store, "agent-a");
    const s = suite("suite-a", ["case-a", "case-b"]);
    const suites = { "suite-a": s };
    const saved = await saveRegressionPlan(store, {
      schemaVersion: "1.0",
      id: "exec-plan",
      name: "Execution plan",
      comparisonMode: "platform-release",
      profiles: [{ profileId: "agent-a", profileRevision: 1, suites: ["suite-a"] }],
      baselineSource: { mode: "none" },
      target: { targetId: "fixture", build: buildInfo("build-a") },
      concurrency: 1,
      repetitions: 1,
      gateRules: { ...normalizeGateRules(), requireConfirmationForFlaky: false },
      ...planOverrides,
    }, { workspaceId: "ws-test", actor: "tester" });
    return { profile, suite: s, suites, plan: saved.record };
  }

  function jobRunner(store: SqliteEvalStore, options: { failCase?: string; throws?: Set<string>; onJob?: (ctx: PlanJobContext) => void; delay?: () => Promise<void> } = {}) {
    let counter = 0;
    return async (ctx: PlanJobContext) => {
      counter += 1;
      options.onJob?.(ctx);
      if (options.delay) await options.delay();
      if (options.throws?.has(ctx.job.caseId)) throw new Error("target unavailable: 503");
      const runId = `${ctx.executionId}-${ctx.job.caseId}-${ctx.job.repetition}-${ctx.attempt}-${counter}`;
      const passed = ctx.job.caseId !== options.failCase;
      const trial = trialFor(runId, ctx.job.caseId, ctx.job.repetition, passed);
      await persistRun({
        store,
        runId,
        suite: ctx.suite,
        control: ctx.control,
        trials: [trial],
      });
      return { runId };
    };
  }

  it("runs one isolated run per matrix job, enforces missing baselines, and persists gate verdicts", async () => {
    const store = await freshStore();
    try {
      const { suites, plan } = await setup(store);
      const seen: PlanJobContext[] = [];
      const pass = await runPlanExecution({
        store,
        plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites,
        runJob: jobRunner(store, { onJob: (ctx) => seen.push(ctx) }),
      });
      expect(pass.status).toBe("completed");
      expect(pass.jobs).toHaveLength(2);
      expect(new Set(pass.jobs.map((job) => job.runId)).size).toBe(2);
      expect(pass.jobs.every((job) => job.status === "completed")).toBe(true);
      expect(pass.gateVerdict?.verdict).toBe("pass");
      expect(pass.jobs.every((job) => job.attempts.length === 1)).toBe(true);
      expect(seen.every((ctx) => ctx.control.axis === "platform" && ctx.control.planId === "exec-plan")).toBe(true);
      expect(seen[0]?.control.jobId).toBe("agent-a@1:suite-a:case-a:r1");
      expect((await store.getGateVerdict(pass.gateVerdict!.id))?.verdict).toBe("pass");

      const fail = await runPlanExecution({
        store,
        plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites,
        runJob: jobRunner(store, { failCase: "case-b" }),
      });
      expect(fail.gateVerdict?.verdict).toBe("fail");
      expect(fail.gateVerdict?.newFailures).toContain("case-b");

      // Approved baseline missing -> inconclusive even when behavior is green.
      const approvedPlan = await setup(store, {
        id: "approved-plan",
        profiles: [{ profileId: "agent-a", profileRevision: 1, suites: ["suite-a"] }],
        baselineSource: { mode: "approved" },
      });
      const missing = await runPlanExecution({
        store,
        plan: approvedPlan.plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites: approvedPlan.suites,
        runJob: jobRunner(store, {}),
      });
      expect(missing.gateVerdict?.verdict).toBe("inconclusive");
      expect(missing.gateVerdict?.reasons.some((reason) => reason.code === "baseline_missing")).toBe(true);

      // Infra failure retries and still yields inconclusive, not fail.
      const retries = await runPlanExecution({
        store,
        plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites,
        infraRetries: 1,
        runJob: jobRunner(store, { throws: new Set(["case-a"]) }),
      });
      const caseA = retries.jobs.find((job) => job.job.caseId === "case-a");
      expect(caseA?.status).toBe("failed");
      expect(caseA?.attempts).toHaveLength(2);
      expect(caseA?.attempts.every((attempt) => attempt.infraError === true)).toBe(true);
      expect(retries.gateVerdict?.verdict).toBe("inconclusive");
      expect(retries.gateVerdict?.unavailable.some((entry) => entry.kind === "target_outage" && entry.taskId === "case-a")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("supports idempotency, cancellation/resume, targeted rerun and spend limits", async () => {
    const store = await freshStore();
    try {
      const { suites, plan } = await setup(store);
      const first = await runPlanExecution({
        store,
        plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites,
        idempotencyKey: "same-key",
        runJob: jobRunner(store, {}),
      });
      const duplicate = await runPlanExecution({
        store,
        plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites,
        idempotencyKey: "same-key",
        runJob: async () => {
          throw new Error("should not execute");
        },
      });
      expect(duplicate.id).toBe(first.id);

      const cancelPlan = await setup(store, { id: "cancel-plan" });
      const controller = new AbortController();
      let calls = 0;
      const cancelled = await runPlanExecution({
        store,
        plan: cancelPlan.plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites: cancelPlan.suites,
        signal: controller.signal,
        runJob: async (ctx) => {
          calls += 1;
          const result = await jobRunner(store, {})(ctx);
          if (calls === 1) controller.abort();
          return result;
        },
      });
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.gateVerdict?.verdict).toBe("inconclusive");
      expect(cancelled.gateVerdict?.reasons.some((reason) => reason.code === "cancelled")).toBe(true);
      const done = cancelled.jobs.filter((job) => job.status === "completed");
      expect(done).toHaveLength(1);
      const preservedRunId = done[0]!.runId;
      let resumedCalls = 0;
      const resumed = await resumePlanExecution({
        store,
        executionId: cancelled.id,
        actor: "tester",
        suites: cancelPlan.suites,
        runJob: async (ctx) => {
          resumedCalls += 1;
          return jobRunner(store, {})(ctx);
        },
      });
      expect(resumed.status).toBe("completed");
      expect(resumed.gateVerdict?.verdict).toBe("pass");
      expect(resumed.jobs.find((job) => job.job.jobId === done[0]!.job.jobId)?.runId).toBe(preservedRunId);
      expect(resumedCalls).toBe(1);

      // Rerun only the failing case, merging parent evidence for the gate.
      const failing = await runPlanExecution({
        store,
        plan: cancelPlan.plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites: cancelPlan.suites,
        runJob: jobRunner(store, { failCase: "case-b" }),
      });
      expect(failing.gateVerdict?.verdict).toBe("fail");
      const failedJob = failing.jobs.find((job) => job.job.caseId === "case-b")!;
      const rerun = await rerunPlanExecution({
        store,
        executionId: failing.id,
        jobIds: [failedJob.job.jobId],
        actor: "tester",
        suites: cancelPlan.suites,
        runJob: jobRunner(store, {}),
      });
      expect(rerun.parentExecutionId).toBe(failing.id);
      expect(rerun.jobs).toHaveLength(1);
      expect(rerun.jobs[0]?.job.caseId).toBe("case-b");
      expect(rerun.gateVerdict?.verdict).toBe("pass");

      // Store-level cancellation of a queued execution is respected by the runner.
      const spendPlan = await setup(store, { id: "spend-plan" });
      const spend = await runPlanExecution({
        store,
        plan: spendPlan.plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites: spendPlan.suites,
        maxCostUsd: 0.005,
        runJob: jobRunner(store, {}),
      });
      expect(spend.status).toBe("partial");
      expect(spend.spentUsd).toBeGreaterThanOrEqual(0.005);
      expect(spend.jobs.filter((job) => job.status === "skipped").length).toBe(1);
      expect(spend.gateVerdict?.verdict).toBe("inconclusive");

      const queued = await runPlanExecution({
        store,
        plan: spendPlan.plan,
        workspaceId: "ws-test",
        actor: "tester",
        suites: spendPlan.suites,
        runJob: async () => {
          throw new Error("should not execute");
        },
        executionId: "pre-cancelled",
      }).catch((error) => error);
      expect(queued).toBeDefined();
      const cancelledRecord = await cancelPlanExecution(store, "pre-cancelled", "tester", "operator cancelled");
      expect(cancelledRecord?.status === "cancelled" || cancelledRecord === undefined).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("regression triage", () => {
  it("tracks confirm, link fix, resolve, waive, reopen and queue", async () => {
    const store = await freshStore();
    try {
      const baseTrials = [trialFor("base", "case-a", 1, true)];
      const candidateTrials = [trialFor("candidate", "case-a", 1, false)];
      const report = analyzeRegression(
        { record: { runId: "base", manifest: manifestFor("base", "suite-a") } as StoredRunRecord, trials: baseTrials },
        { record: { runId: "candidate", manifest: manifestFor("candidate", "suite-a") } as StoredRunRecord, trials: candidateTrials },
      );
      const persisted = await persistRegressions(store, report);
      const regression = persisted.records[0]!;
      expect(regression.status).toBe("open");

      const queueBefore = await regressionTriageQueue(store);
      expect(queueBefore.items.some((item) => item.regression.id === regression.id)).toBe(true);
      expect(queueBefore.counts.open).toBe(1);

      const confirmed = await confirmRegressionTriage(store, regression.id, { actor: "tester", note: "reproduced", severity: "high", owner: "tester" });
      expect(confirmed.regression.status).toBe("confirmed");
      expect(confirmed.triage.severity).toBe("high");
      await expect(triageRegression(store, regression.id, { action: "confirm", actor: "tester" })).rejects.toThrow(/cannot confirm/);

      const linked = await triageRegression(store, regression.id, { action: "link_fix", actor: "tester", linkedFixRunId: "fix-run-1", note: "fix candidate" });
      expect(linked.triage.linkedFixRunId).toBe("fix-run-1");
      const resolved = await resolveRegressionTriage(store, regression.id, { actor: "tester", note: "verified fix" });
      expect(resolved.regression.status).toBe("resolved");
      expect(resolved.regression.linkedFixRunId).toBe("fix-run-1");

      await expect(triageRegression(store, regression.id, { action: "waive", actor: "tester" })).rejects.toThrow(/cannot waive a resolved/);
      const reopened = await reopenRegressionTriage(store, regression.id, { actor: "tester", note: "still failing" });
      expect(reopened.regression.status).toBe("open");
      expect(reopened.triage.reopenedCount).toBe(1);
      const waived = await waiveRegressionTriage(store, regression.id, { actor: "tester", note: "accepted risk" });
      expect(waived.regression.status).toBe("waived");
      const history = waived.triage.history.map((event) => event.action);
      expect(history).toEqual(["opened", "confirmed", "linked_fix", "resolved", "reopened", "waived"]);
    } finally {
      store.close();
    }
  });
});
