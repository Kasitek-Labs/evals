import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  EnvironmentArmExecutionRecord,
  EvaluationEnvironmentHostBinding,
  EvaluationEnvironmentRecord,
  StoredAgentProfile,
  SuiteSpec,
} from "@kasitek/evals-contracts";
import { SqliteEvalStore } from "../src/store/sqlite.js";
import { createProfile, publishProfile, saveProfileDraft } from "../src/profile-lifecycle.js";
import { saveEvaluationEnvironment } from "../src/evaluation-environments.js";
import { normalizeBuildInfo, buildControlManifest } from "../src/manifest.js";
import { normalizeGateRules, planContentHash, saveRegressionPlan } from "../src/regression-plans.js";
import {
  PlanEnvironmentError,
  environmentExecutionDigest,
  runEnvironmentPlanJob,
} from "../src/plan-environment.js";
import type { EnvironmentArmBeginInput, EnvironmentArmSession, EnvironmentExecutionRuntime } from "../src/environment-execution.js";
import type { PlanJobContext } from "../src/plan-execution.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function freshStore(): Promise<SqliteEvalStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-plan-env-"));
  dirs.push(dir);
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return store;
}

function profileInput(id: string, instructions: string) {
  return {
    schemaVersion: "1.0" as const,
    id,
    title: id,
    agent: { name: id, instructions, model: { model: "test/model" } },
  };
}

async function seedProfile(store: SqliteEvalStore, id: string, instructions = "Be helpful."): Promise<StoredAgentProfile> {
  const created = await createProfile(store, profileInput(id, instructions), {
    actor: "tester",
    now: "2026-01-01T00:00:00.000Z",
  });
  return created.profile!;
}

const suite: SuiteSpec = {
  schemaVersion: "1.0",
  id: "suite-a",
  title: "Suite A",
  suiteKind: "regression",
  tasks: [{
    id: "case-a",
    title: "Case A",
    tags: ["smoke"],
    turns: [{ content: "run case-a" }],
    graders: [{ type: "text", op: "contains", value: "ok" }],
  }],
} as SuiteSpec;

function buildInfo(buildId: string) {
  return normalizeBuildInfo({
    buildId,
    agentsVersion: "1.0.0",
    runtimeVersion: "1.0.0",
    components: { agents: "1.0.0", runtime: "1.0.0" },
  });
}

function environmentRecord(raw: Record<string, unknown>): EvaluationEnvironmentRecord {
  const now = "2026-01-01T00:00:00.000Z";
  const definition = {
    schemaVersion: "1.0",
    id: "env-ephemeral",
    name: "Ephemeral runtime",
    workspaceId: "ws-test",
    lifecycle: "ephemeral",
    adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
    runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
    runtimeDigest: "sha256:1111111111111111",
    reset: { mode: "fresh" },
    retention: { mode: "destroy-on-completion" },
    policy: { network: "approved-only", allowedDestinations: ["api.example.test"], isolation: "container", tools: [] },
    ...raw,
  };
  return {
    id: String(definition.id),
    revision: 1,
    contentHash: "hash",
    status: "published",
    workspaceId: "ws-test",
    definition: definition as never,
    createdAt: now,
    updatedAt: now,
  };
}

function fakeRuntime(options: {
  failArm?: "baseline" | "candidate";
  failAt?: "begin" | "invoke" | "end";
  started?: EnvironmentArmBeginInput[];
} = {}): EnvironmentExecutionRuntime {
  const started: EnvironmentArmBeginInput[] = options.started ?? [];
  return {
    async beginArm(input) {
      started.push(input);
      if (options.failArm === input.arm && options.failAt === "begin") {
        const record: EnvironmentArmExecutionRecord = {
          arm: input.arm,
          environmentId: input.environment.id,
          environmentRevision: input.environment.revision,
          lifecycle: input.environment.definition.lifecycle,
          scopeId: `scope-${input.arm}`,
          namespace: `ns-${input.arm}`,
          blockedReason: "ENV_FAIL_BEGIN",
          error: "begin failed",
        };
        throw Object.assign(new Error("begin failed"), { code: "ENV_FAIL_BEGIN", environmentRecord: record, environmentExecutions: [record] });
      }
      const session: EnvironmentArmSession = {
        arm: input.arm,
        environmentId: input.environment.id,
        environmentRevision: input.environment.revision,
        lifecycle: input.environment.definition.lifecycle,
        scope: {
          workspaceId: input.workspaceId,
          environmentId: input.environment.id,
          environmentRevision: input.environment.revision,
          executionId: input.executionId,
          arm: input.arm,
          profileId: input.profile.id,
          suiteId: input.suiteId,
          caseId: input.caseId,
          repetition: input.repetition,
          scopeId: `scope-${input.arm}-${input.profile.revision}`,
          namespace: `ns-${input.arm}-${input.profile.revision}`,
          labels: {},
          trialKey: `trial-${input.arm}`,
        },
        leaseId: `lease-${input.arm}`,
        owner: "runner",
        epoch: 1,
        provider: "fake",
        targetConfig: { adapter: "fixture", baseUrl: "http://127.0.0.1" } as never,
        record: {
          arm: input.arm,
          environmentId: input.environment.id,
          environmentRevision: input.environment.revision,
          lifecycle: input.environment.definition.lifecycle,
          scopeId: `scope-${input.arm}-${input.profile.revision}`,
          namespace: `ns-${input.arm}-${input.profile.revision}`,
          leaseId: `lease-${input.arm}`,
        },
      };
      return session;
    },
    async invokeArm(session, invoke) {
      if (options.failArm === session.arm && options.failAt === "invoke") {
        throw new Error("invoke failed in candidate");
      }
      return await invoke();
    },
    async endArm({ session, outcome, error }) {
      const record: EnvironmentArmExecutionRecord = {
        ...session.record,
        phase: "released",
        cleanupStatus: outcome === "completed" ? "cleaned" : "failed",
        ...(error ? { error } : {}),
      };
      if (options.failArm === session.arm && options.failAt === "end") {
        throw Object.assign(new Error("cleanup failed"), { environmentRecord: { ...record, cleanupStatus: "failed" } });
      }
      return { record };
    },
  };
}

async function setup(options: {
  mode?: "platform-release" | "agent-change";
} = {}) {
  const store = await freshStore();
  const profileV1 = await seedProfile(store, "agent-a", "Original instructions.");
  await saveProfileDraft(store, "agent-a", profileInput("agent-a", "Changed instructions."), { baseRevision: 1, actor: "tester" });
  await publishProfile(store, "agent-a", { actor: "tester" });
  const profileV2 = await store.getAgentProfile("agent-a", 2);
  if (!profileV2) throw new Error("expected profile revision 2");
  await saveEvaluationEnvironment(store, {
    schemaVersion: "1.0",
    id: "env-ephemeral",
    name: "Ephemeral runtime",
    workspaceId: "ws-test",
    lifecycle: "ephemeral",
    adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
    runtimeRef: "ghcr.io/kasitek/evals-runtime:agent",
    runtimeDigest: "sha256:1111111111111111",
    reset: { mode: "fresh" },
    retention: { mode: "destroy-on-completion" },
    policy: { network: "approved-only", allowedDestinations: ["api.example.test"], isolation: "container", tools: [] },
  }, { actor: "tester", now: "2026-01-01T00:00:00.000Z" });
  const environment = environmentRecord({});
  const buildOld = buildInfo("build-old");
  const buildNew = buildInfo("build-new");
  const mode = options.mode ?? "platform-release";
  const planRaw = {
    schemaVersion: "1.0" as const,
    id: `plan-${mode}`,
    name: `Plan ${mode}`,
    comparisonMode: mode,
    profiles: [{
      profileId: "agent-a",
      profileRevision: 2,
      ...(mode === "agent-change" ? { baselineProfileRevision: 1 } : {}),
      suites: ["suite-a"],
    }],
    baselineSource: { mode: "none" as const },
    target: {
      targetId: "fixture",
      build: buildNew,
      baselineBuild: mode === "platform-release" ? buildOld : buildNew,
    },
    environment: { id: "env-ephemeral", revision: 1 },
    gateRules: normalizeGateRules(),
    concurrency: 1,
    repetitions: 1,
  };
  const saved = await saveRegressionPlan(store, planRaw, { workspaceId: "ws-test", actor: "tester" });
  const candidateProfile = mode === "agent-change" ? profileV2 : profileV2;
  const control = buildControlManifest({
    workspaceId: "ws-test",
    axis: mode === "platform-release" ? "platform" : "agent",
    planId: saved.record.plan.id,
    planRevision: saved.record.revision,
    planHash: planContentHash(saved.record.plan),
    profile: candidateProfile,
    suite: suite as SuiteSpec,
    build: buildNew,
    sampling: { repetitions: 1 },
    evaluatorVersion: "0.2.0",
    jobId: "agent-a@2:suite-a:case-a:r1",
    attempt: 1,
  });
  const ctx: PlanJobContext = {
    executionId: "exec-1",
    workspaceId: "ws-test",
    actor: "owner-user",
    plan: saved.record.plan,
    planRevision: saved.record.revision,
    planHash: saved.record.contentHash,
    job: {
      jobId: "agent-a@2:suite-a:case-a:r1",
      profileId: "agent-a",
      profileRevision: 2,
      profileContentHash: candidateProfile.contentHash,
      suiteId: "suite-a",
      suiteHash: "suite-hash",
      caseId: "case-a",
      repetition: 1,
      tags: ["smoke"],
      critical: false,
      mandatory: false,
    },
    attempt: 1,
    profile: candidateProfile,
    suite: suite as SuiteSpec,
    control,
    environment: {
      reference: { id: "env-ephemeral", revision: 1 },
      environmentId: "env-ephemeral",
      environmentRevision: 1,
      runner: null,
      toolPolicy: [],
      connections: [],
      comparisons: {
        baseline: { build: mode === "platform-release" ? buildOld : buildNew, profiles: [] },
        candidate: { build: buildNew, profiles: [] },
      },
      expectedTrials: 1,
      provisioning: false,
      blockers: [],
      warnings: [],
    },
  };
  return { store, environment, profileV1, profileV2, buildOld, buildNew, saved, ctx };
}

describe("environment plan job orchestration", () => {
  it("runs fresh baseline and candidate arms in separate scopes and records both arm executions", async () => {
    const { store, environment, profileV2, buildOld, buildNew, ctx } = await setup();
    try {
      const started: EnvironmentArmBeginInput[] = [];
      const calls: Array<{ arm: string; revision: number; buildId: string; executionId?: string }> = [];
      const result = await runEnvironmentPlanJob({
        ctx,
        store,
        runtime: fakeRuntime({ started }),
        environment,
        runArm: async (arm) => {
          calls.push({
            arm: arm.arm,
            revision: arm.profile.revision,
            buildId: arm.build.buildId,
            ...(arm.session.scope.executionId ? { executionId: arm.session.scope.executionId } : {}),
          });
          expect(arm.control.profileRevision).toBe(arm.profile.revision);
          expect(arm.control.build.buildId).toBe(arm.build.buildId);
          return { runId: `run-${arm.arm}`, summary: undefined };
        },
      });
      expect(calls).toEqual([
        { arm: "baseline", revision: 2, buildId: "build-old", executionId: "exec-1" },
        { arm: "candidate", revision: 2, buildId: "build-new", executionId: "exec-1" },
      ]);
      expect(result.runId).toBe("run-candidate");
      expect(result.baselineRunId).toBe("run-baseline");
      expect(result.environmentExecutions?.map((record) => `${record.arm}:${record.scopeId}`)).toEqual([
        "baseline:scope-baseline-2",
        "candidate:scope-candidate-2",
      ]);
      // Distinct scopes/leases; baseline executed first.
      expect(started.map((entry) => entry.arm)).toEqual(["baseline", "candidate"]);
      expect(started[0]!.caseId).toBe("case-a");
      expect(started[0]!.suiteId).toBe("suite-a");
      expect(started[0]!.profile.id).toBe("agent-a");
      expect(environmentExecutionDigest(result.environmentExecutions ?? [])).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await store.close();
    }
  });

  it("uses pinned baseline profile revision for agent-change and fails connected agent-change", async () => {
    const { store, environment, profileV2, buildOld, buildNew, ctx } = await setup({ mode: "agent-change" });
    try {
      const calls: Array<{ arm: string; revision: number; buildId: string }> = [];
      const result = await runEnvironmentPlanJob({
        ctx,
        store,
        runtime: fakeRuntime(),
        environment,
        runArm: async (arm) => {
          calls.push({ arm: arm.arm, revision: arm.profile.revision, buildId: arm.build.buildId });
          return { runId: `run-${arm.arm}` };
        },
      });
      expect(calls).toEqual([
        { arm: "baseline", revision: 1, buildId: "build-new" },
        { arm: "candidate", revision: 2, buildId: "build-new" },
      ]);
      expect(result.baselineRunId).toBe("run-baseline");
      expect(buildOld.buildId).toBe("build-old");

      const connectedEnvironment = environmentRecord({
        id: "env-connected",
        lifecycle: "connected",
        connectionRef: "conn-agent",
        reset: { mode: "none" },
        runtimeRef: undefined,
        runtimeDigest: undefined,
        policy: { network: "none", isolation: "external", tools: [] },
      });
      const connectedCtx: PlanJobContext = {
        ...ctx,
        environment: ctx.environment
          ? {
              ...ctx.environment,
              environmentId: "env-connected",
              reference: { id: "env-connected", revision: 1 },
            }
          : ctx.environment,
      };
      await expect(runEnvironmentPlanJob({
        ctx: connectedCtx,
        store,
        runtime: fakeRuntime(),
        environment: connectedEnvironment,
        runArm: async () => ({ runId: "should-not-run" }),
      })).rejects.toMatchObject({ code: "CONNECTED_AGENT_CHANGE_UNSUPPORTED" });
    } finally {
      await store.close();
    }
  });

  it("rejects connected platform-release comparisons before starting any arm", async () => {
    const { store, ctx } = await setup();
    try {
      const calls: string[] = [];
      const connectedEnvironment = environmentRecord({
        id: "env-connected",
        lifecycle: "connected",
        connectionRef: "conn-agent",
        reset: { mode: "none" },
        runtimeRef: undefined,
        runtimeDigest: undefined,
        policy: { network: "none", isolation: "external", tools: [] },
      });
      const connectedCtx: PlanJobContext = {
        ...ctx,
        environment: ctx.environment
          ? {
              ...ctx.environment,
              environmentId: "env-connected",
              reference: { id: "env-connected", revision: 1 },
            }
          : ctx.environment,
      };
      const runtime = fakeRuntime({ started: [] });
      const originalBegin = runtime.beginArm.bind(runtime);
      runtime.beginArm = async (input) => {
        calls.push(input.arm);
        return await originalBegin(input);
      };
      await expect(runEnvironmentPlanJob({
        ctx: connectedCtx,
        store,
        runtime,
        environment: connectedEnvironment,
        runArm: async () => ({ runId: "should-not-run" }),
      })).rejects.toMatchObject({
        code: "CONNECTED_CONTROLLED_COMPARISON_UNSUPPORTED",
      });
      expect(calls).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("fails the job closed with redacted arm records when either arm fails", async () => {
    const { store, environment, ctx } = await setup();
    try {
      const failed = await runEnvironmentPlanJob({
        ctx,
        store,
        runtime: fakeRuntime({ failArm: "candidate", failAt: "invoke" }),
        environment,
        runArm: async (arm) => ({ runId: `run-${arm.arm}` }),
      }).catch((error) => error as Error & { environmentExecutions?: EnvironmentArmExecutionRecord[] });
      expect(failed.message).toContain("invoke failed in candidate");
      expect(failed.environmentExecutions?.map((record) => record.arm)).toEqual(["baseline", "candidate"]);
      expect(failed.environmentExecutions?.find((record) => record.arm === "candidate")?.cleanupStatus).toBe("failed");

      const beginFailed = await runEnvironmentPlanJob({
        ctx,
        store,
        runtime: fakeRuntime({ failArm: "baseline", failAt: "begin" }),
        environment,
        runArm: async (arm) => ({ runId: `run-${arm.arm}` }),
      }).catch((error) => error as Error & { environmentExecutions?: EnvironmentArmExecutionRecord[] });
      expect(beginFailed.environmentExecutions?.map((record) => record.arm)).toEqual(["baseline"]);
      expect(beginFailed.environmentExecutions?.[0]?.blockedReason).toBe("ENV_FAIL_BEGIN");

      // Skip baseline only when explicitly requested.
      const single = await runEnvironmentPlanJob({
        ctx,
        store,
        runtime: fakeRuntime(),
        environment,
        skipBaseline: true,
        runArm: async (arm) => ({ runId: `run-${arm.arm}` }),
      });
      expect(single.baselineRunId).toBeUndefined();
      expect(single.runId).toBe("run-candidate");
    } finally {
      await store.close();
    }
  });

  it("refuses baseline resolution for an agent-change plan missing its baseline profile pin", async () => {
    const { store, environment, ctx } = await setup();
    try {
      const noPinCtx: PlanJobContext = {
        ...ctx,
        plan: {
          ...ctx.plan,
          comparisonMode: "agent-change",
          profiles: [{ profileId: "agent-a", profileRevision: 2, suites: ["suite-a"] }],
        },
      };
      await expect(runEnvironmentPlanJob({
        ctx: noPinCtx,
        store,
        runtime: fakeRuntime(),
        environment,
        runArm: async () => ({ runId: "x" }),
      })).rejects.toBeInstanceOf(PlanEnvironmentError);
      await expect(runEnvironmentPlanJob({
        ctx: noPinCtx,
        store,
        runtime: fakeRuntime(),
        environment,
        runArm: async () => ({ runId: "x" }),
      })).rejects.toMatchObject({ code: "BASELINE_PROFILE_PIN_MISSING" });
    } finally {
      await store.close();
    }
  });
});

// Keep binding type import used for future connected plan tests.
export type _Binding = EvaluationEnvironmentHostBinding;
