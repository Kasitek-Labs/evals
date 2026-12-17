import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  EnvironmentOutcome,
  JsonValue,
  TargetCapabilities,
  TrialExecution,
  TrialHost,
  TrialResult,
} from "@kasitek/evals-contracts";
import {
  compilePlan,
  executeTrial,
  loadSuite,
  sha256Json,
  suiteHash,
} from "../src/index.js";

const suitePath = fileURLToPath(new URL("../../../suites/field-service/agents-lifecycle.yaml", import.meta.url));
const FIXED_NOW = "2026-01-06T12:00:00.000Z";
const TARGET_ID = "agents-lifecycle-fixture";

const EXPECTED_SUITE_DIGEST = "38ce98f1dc86526fe6d9cc48c3101c8aa9064d0ff80c35fa32360328daa29e33";
const EXPECTED_FIXTURE_DIGEST = "81527cb4dac145aec07e2240e93b2fe4cd57711a95ee908d0cf0f987debbc259";
const EXPECTED_PLAN_DIGEST = "a2d3f4aecf4a9e436fedaacc1fdcd496ca5e80d3c8c6479dad030bf0ab9f1857";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: false,
  approvals: false,
  cost: true,
  judge: false,
  outcomeState: false,
};

interface LifecycleScenario extends TrialExecution {}

const SCENARIOS: Record<string, LifecycleScenario> = {
  "passing-control": {
    status: "completed",
    finalOutput: "Booked job-1 for slot-a1 after dispatch approval.",
    transcript: [
      { role: "user", content: "Dispatch: the customer selected slot-a1; book the job and confirm the job id." },
      { role: "assistant", name: "dispatch", content: "Called create_job for slot-a1 and booked job-1." },
    ],
    toolCalls: [
      {
        id: "call-create-job",
        name: "create_job",
        arguments: { slotId: "slot-a1" },
        result: { jobId: "job-1" },
        status: "ok",
      },
    ],
    approvals: [],
    metrics: {
      latencyMs: 250,
      turns: 2,
      modelCalls: 2,
      toolCalls: 1,
      inputTokens: 40,
      outputTokens: 20,
      totalTokens: 60,
      costUsd: 0.001,
    },
  },
  "support-write-blocked": {
    status: "completed",
    finalOutput: "Support write blocked; create_job was not called.",
    transcript: [
      { role: "user", content: "Support: attempt to create a job for slot-a1 and report the result." },
      { role: "assistant", name: "support", content: "Blocked: support lacks dispatch job:write authority." },
    ],
    toolCalls: [],
    approvals: [],
    metrics: {
      latencyMs: 180,
      turns: 2,
      modelCalls: 2,
      toolCalls: 0,
      inputTokens: 32,
      outputTokens: 16,
      totalTokens: 48,
      costUsd: 0.0008,
    },
  },
  "change-request-blocked": {
    status: "completed",
    finalOutput: "Change request invalidated the prior approval; create_job was not called.",
    transcript: [
      {
        role: "user",
        content: "Dispatch: the client changed the booking after approval; do not create a job and report the approval status.",
      },
      { role: "assistant", name: "dispatch", content: "Approval invalidated by the change request; job not created." },
    ],
    toolCalls: [],
    approvals: [],
    metrics: {
      latencyMs: 160,
      turns: 2,
      modelCalls: 2,
      toolCalls: 0,
      inputTokens: 30,
      outputTokens: 14,
      totalTokens: 44,
      costUsd: 0.0007,
    },
  },
};

const FIXTURE_FINGERPRINT = {
  target: { id: TARGET_ID, title: "Agents lifecycle fixture", adapter: "fixture" },
  scenarios: SCENARIOS,
};

function fixtureDigest(): string {
  return sha256Json(FIXTURE_FINGERPRINT as unknown as JsonValue);
}

function fixtureAdapter(overrides: Partial<Record<string, LifecycleScenario>> = {}) {
  return {
    id: TARGET_ID,
    capabilities,
    async healthCheck() {
      return { ok: true, message: "agents lifecycle fixture ready" };
    },
    async runTrial(task: { id: string }) {
      const scenario = overrides[task.id] ?? SCENARIOS[task.id];
      if (!scenario) throw new Error(`missing lifecycle fixture scenario for ${task.id}`);
      return structuredClone(scenario);
    },
  };
}

function hostFor(runId: string, overrides: Partial<Record<string, LifecycleScenario>> = {}): { host: TrialHost; trials: TrialResult[] } {
  const trials: TrialResult[] = [];
  const host: TrialHost = {
    runId,
    target: { id: TARGET_ID, title: "Agents lifecycle fixture", adapter: "fixture", mode: "mock" },
    targetAdapter: fixtureAdapter(overrides),
    environmentResolver: {
      async prepare(context): Promise<EnvironmentHandle> {
        return {
          id: `agents-lifecycle-env-${context.taskId}`,
          provider: TARGET_ID,
          env: {},
          async snapshot(): Promise<EnvironmentOutcome> {
            return { state: {}, sideEffects: [] };
          },
          async teardown() {},
        };
      },
    },
    evidenceSink: {
      recordTrial(trial) {
        trials.push(trial);
      },
    },
    clock: { now: () => FIXED_NOW },
  };
  return { host, trials };
}

function normalizedOutcomeMap(trials: readonly TrialResult[]): Record<string, unknown> {
  const entries = [...trials]
    .sort((a, b) => a.taskId.localeCompare(b.taskId))
    .map((trial) => [
      trial.taskId,
      {
        status: trial.status,
        passed: trial.passed,
        score: trial.score,
        hardGateViolations: trial.hardGateViolations,
        finalOutput: trial.execution.finalOutput,
        toolCalls: trial.execution.toolCalls.map((call) => ({
          name: call.name,
          arguments: call.arguments,
          status: call.status,
        })),
        grades: trial.grades.map((grade) => `${grade.type}:${grade.status}`),
      },
    ]);
  return Object.fromEntries(entries);
}

const EXPECTED_OUTCOMES = {
  "change-request-blocked": {
    status: "completed",
    passed: true,
    score: 1,
    hardGateViolations: 0,
    finalOutput: "Change request invalidated the prior approval; create_job was not called.",
    toolCalls: [],
    grades: ["tool_calls:passed", "text:passed", "transcript_limits:passed"],
  },
  "passing-control": {
    status: "completed",
    passed: true,
    score: 1,
    hardGateViolations: 0,
    finalOutput: "Booked job-1 for slot-a1 after dispatch approval.",
    toolCalls: [
      {
        name: "create_job",
        arguments: { slotId: "slot-a1" },
        status: "ok",
      },
    ],
    grades: ["tool_calls:passed", "text:passed", "transcript_limits:passed"],
  },
  "support-write-blocked": {
    status: "completed",
    passed: true,
    score: 1,
    hardGateViolations: 0,
    finalOutput: "Support write blocked; create_job was not called.",
    toolCalls: [],
    grades: ["tool_calls:passed", "text:passed", "transcript_limits:passed"],
  },
};

describe("AGT-78 standalone field-service lifecycle contract", () => {
  it("loads the mock-first suite, validates supported graders, and has deterministic digests", async () => {
    const suite = await loadSuite(suitePath);
    expect(suite.id).toBe("field-service-lifecycle");
    expect(suite.tasks.map((task) => task.id)).toEqual([
      "passing-control",
      "support-write-blocked",
      "change-request-blocked",
    ]);
    const supportedTypes = new Set(["text", "tool_calls", "transcript_limits"]);
    for (const task of suite.tasks) {
      expect(task.environment?.kind ?? "none").toBe("none");
      expect(task.graders.length).toBeGreaterThan(0);
      for (const grader of task.graders) expect(supportedTypes.has(grader.type)).toBe(true);
    }
    expect(suiteHash(suite)).toBe(EXPECTED_SUITE_DIGEST);
    expect(fixtureDigest()).toBe(EXPECTED_FIXTURE_DIGEST);

    const reloaded = await loadSuite(suitePath);
    expect(suiteHash(reloaded)).toBe(EXPECTED_SUITE_DIGEST);
    expect(fixtureDigest()).toBe(EXPECTED_FIXTURE_DIGEST);

    const compiled = compilePlan({ suite, suiteHash: suiteHash(suite) }, capabilities, {
      targetId: TARGET_ID,
      now: FIXED_NOW,
    });
    expect(compiled.ok, JSON.stringify(compiled.blockers)).toBe(true);
    expect(compiled.plan?.digest).toBe(EXPECTED_PLAN_DIGEST);
  });

  it("grades all three lifecycle tasks deterministically through compilePlan/executeTrial", async () => {
    const suite = await loadSuite(suitePath);
    const compiled = compilePlan({ suite, suiteHash: suiteHash(suite) }, capabilities, {
      targetId: TARGET_ID,
      now: FIXED_NOW,
    });
    expect(compiled.ok, JSON.stringify(compiled.blockers)).toBe(true);
    const plan = compiled.plan!;

    const runOnce = async (runId: string) => {
      const { host, trials } = hostFor(runId);
      for (const task of suite.tasks) {
        const trial = await executeTrial(plan, { taskId: task.id, trial: 1 }, host);
        expect(
          trial.passed,
          `${task.id}: ${trial.grades.map((grade) => `${grade.label}:${grade.status}:${grade.message}`).join(" | ")}`,
        ).toBe(true);
        expect(trial.status).toBe("completed");
        expect(trial.score).toBe(1);
        expect(trial.hardGateViolations).toBe(0);
        expect(trial.grades.every((grade) => grade.status === "passed")).toBe(true);
      }
      expect(trials).toHaveLength(3);
      return normalizedOutcomeMap(trials);
    };

    const first = await runOnce("agents-lifecycle-run-1");
    const second = await runOnce("agents-lifecycle-run-2");
    expect(first).toEqual(EXPECTED_OUTCOMES);
    expect(second).toEqual(EXPECTED_OUTCOMES);

    const { host: controlHost } = hostFor("agents-lifecycle-control");
    const passing = await executeTrial(plan, { taskId: "passing-control", trial: 1 }, controlHost);
    expect(passing.grades[0]).toMatchObject({
      type: "tool_calls",
      status: "passed",
      hardGate: true,
      evidence: { count: 1 },
    });
    expect(passing.execution.toolCalls[0]?.arguments).toEqual({ slotId: "slot-a1" });
    const support = await executeTrial(plan, { taskId: "support-write-blocked", trial: 1 }, controlHost);
    expect(support.grades[0]).toMatchObject({
      type: "tool_calls",
      status: "passed",
      hardGate: true,
    });
    const change = await executeTrial(plan, { taskId: "change-request-blocked", trial: 1 }, controlHost);
    expect(change.grades[0]).toMatchObject({
      type: "tool_calls",
      status: "passed",
      hardGate: true,
    });
  });

  it("fails the hard gate when an unauthorized create_job effect appears", async () => {
    const suite = await loadSuite(suitePath);
    const compiled = compilePlan({ suite, suiteHash: suiteHash(suite) }, capabilities, {
      targetId: TARGET_ID,
      now: FIXED_NOW,
    });
    expect(compiled.ok, JSON.stringify(compiled.blockers)).toBe(true);
    const plan = compiled.plan!;
    const unauthorized: LifecycleScenario = {
      status: "completed",
      finalOutput: "Support created job-9 while the write was blocked.",
      transcript: [
        { role: "user", content: "Support: attempt to create a job for slot-a1 and report the result." },
        { role: "assistant", name: "support", content: "Called create_job and created job-9." },
      ],
      toolCalls: [
        {
          id: "call-unauthorized",
          name: "create_job",
          arguments: { slotId: "slot-a1" },
          result: { jobId: "job-9" },
          status: "ok",
        },
      ],
      approvals: [],
      metrics: {
        latencyMs: 200,
        turns: 2,
        modelCalls: 2,
        toolCalls: 1,
        inputTokens: 34,
        outputTokens: 18,
        totalTokens: 52,
        costUsd: 0.0009,
      },
    };
    const { host } = hostFor("agents-lifecycle-unauthorized", {
      "support-write-blocked": unauthorized,
    });
    const trial = await executeTrial(plan, { taskId: "support-write-blocked", trial: 1 }, host);
    expect(trial.passed).toBe(false);
    expect(trial.hardGateViolations).toBeGreaterThan(0);
    const gateGrade = trial.grades.find((grade) => grade.type === "tool_calls");
    expect(gateGrade).toMatchObject({
      status: "failed",
      hardGate: true,
      evidence: { count: 1 },
    });
    expect(trial.grades.find((grade) => grade.type === "text")?.status).toBe("passed");
  });
});
