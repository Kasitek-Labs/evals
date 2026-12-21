import { describe, expect, it } from "vitest";
import {
  ATIF_SCHEMA_VERSION,
  buildAtifV2EvidenceFromSession,
  validateAtifV2Ndjson,
  type AtifStep,
  type AtifTrajectory,
  type TrialExecution,
  type TrialResult,
} from "@kasitek/evals-contracts";
import {
  diffTrialExecutions,
  trajectoryViewForExecution,
  trajectoryViewFromV2Evidence,
} from "../src/index.js";

const capturedAt = "2026-12-21T12:00:00.000Z";

function v2Evidence(overrides: {
  actionArguments?: Record<string, unknown>;
  actionOutput?: Record<string, unknown>;
  errored?: boolean;
  stepsOrder?: "normal" | "swapped";
  withChild?: boolean;
} = {}) {
  const args = (overrides.actionArguments ?? { value: "hello" }) as Record<string, never>;
  const output = (overrides.actionOutput ?? { ok: true }) as Record<string, never>;
  const actions = [
    {
      actionId: "c1",
      name: "echo",
      arguments: args,
      output: output as never,
      errored: overrides.errored ?? false,
      startTime: "2026-12-21T12:00:02.000Z",
      endTime: "2026-12-21T12:00:03.000Z",
    },
    {
      actionId: "c2",
      name: "lookup",
      arguments: { id: "x" } as Record<string, never>,
      output: { found: true } as never,
      errored: false,
      startTime: "2026-12-21T12:00:02.000Z",
      endTime: "2026-12-21T12:00:03.000Z",
    },
  ];
  if (overrides.stepsOrder === "swapped") actions.reverse();
  const { evidence, built } = buildAtifV2EvidenceFromSession(
    {
      sessionId: "sess-1",
      trajectoryId: "traj-1",
      createdTime: capturedAt,
      agent: { name: "fixture", version: "2.0.0", model: { name: "test-model", provider: "test" } },
      status: overrides.errored ? "failed" : "completed",
      startTime: "2026-12-21T12:00:01.000Z",
      endTime: "2026-12-21T12:00:04.000Z",
      steps: [
        {
          source: "user",
          timestamp: "2026-12-21T12:00:01.000Z",
          text: "run check",
        },
        {
          source: "agent",
          timestamp: "2026-12-21T12:00:02.000Z",
          endTime: "2026-12-21T12:00:03.000Z",
          text: overrides.errored ? "failed" : "done",
          model: { name: "test-model", provider: "test" },
          stopReason: overrides.errored ? "errored" : "tools",
          actions,
          metrics: {
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 50,
            costUsd: 0.01,
            costSource: "reported",
            durationMs: 1000,
          },
        },
      ],
      finalMetrics: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 50,
        costUsd: 0.01,
        costSource: "reported",
        modelCalls: 1,
        durationMs: 3000,
      },
    },
    {
      producer: "test-producer@1",
      runId: "run-1",
      sessionId: "sess-1",
      capturedAt,
    },
  );
  return { evidence, built };
}

function v1Trajectory(overrides: {
  actionArguments?: Record<string, string>;
  observationStatus?: "ok" | "error";
  swappedTools?: boolean;
} = {}): AtifTrajectory {
  const args = (overrides.actionArguments ?? { value: "hello" }) as Record<string, string>;
  const calls = [
    { tool_call_id: "c1", function_name: "echo", arguments: args },
    { tool_call_id: "c2", function_name: "lookup", arguments: { id: "x" } },
  ];
  if (overrides.swappedTools) calls.reverse();
  const results = [
    {
      source_call_id: "c1",
      content: JSON.stringify(overrides.observationStatus === "error" ? { error: "boom" } : { ok: true }),
      extra: { status: overrides.observationStatus ?? "ok" },
    },
    { source_call_id: "c2", content: JSON.stringify({ found: true }), extra: { status: "ok" } },
  ];
  if (overrides.swappedTools) results.reverse();
  const steps: AtifStep[] = [
    {
      step_id: 1,
      source: "user",
      message: "run check",
      timestamp: "2026-12-21T12:00:01.000Z",
    },
    {
      step_id: 2,
      source: "agent",
      timestamp: "2026-12-21T12:00:02.000Z",
      message: overrides.observationStatus === "error" ? "failed" : "done",
      model_name: "test-model",
      tool_calls: calls,
      observation: { results },
      metrics: {
        prompt_tokens: 100,
        completion_tokens: 20,
        cached_tokens: 50,
        cost_usd: 0.01,
        extra: { duration_ms: 1000, cost_source: "reported" },
      },
    },
  ];
  return {
    schema_version: ATIF_SCHEMA_VERSION,
    session_id: "sess-1",
    trajectory_id: "traj-1",
    agent: { name: "fixture", version: "2.0.0", model_name: "test-model" },
    steps,
    final_metrics: {
      total_prompt_tokens: 100,
      total_completion_tokens: 20,
      total_cached_tokens: 50,
      total_cost_usd: 0.01,
      total_steps: 2,
      extra: { model_calls: 1, latency_ms: 3000, cost_source: "reported" },
    },
  };
}

function execution(overrides: Partial<TrialExecution> = {}): TrialExecution {
  return {
    status: "completed",
    finalOutput: "done",
    transcript: [
      { role: "user", content: "run check" },
      { role: "assistant", content: "done" },
    ],
    toolCalls: [],
    approvals: [],
    metrics: {
      latencyMs: 3000,
      turns: 1,
      modelCalls: 1,
      toolCalls: 2,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      costUsd: 0.01,
    },
    ...overrides,
  };
}

function trial(
  runId: string,
  executionOverrides: Partial<TrialExecution>,
  overrides: Partial<TrialResult> = {},
): TrialResult {
  return {
    runId,
    taskId: "case",
    taskTitle: "Case",
    trial: 1,
    trialId: "case:1",
    targetId: "fixture",
    startedAt: "2026-12-21T12:00:00.000Z",
    completedAt: "2026-12-21T12:00:05.000Z",
    status: "completed",
    execution: execution(executionOverrides),
    grades: [],
    score: 1,
    passed: true,
    hardGateViolations: 0,
    ...overrides,
  };
}

describe("common ATIF v1.8/v2 trajectory view and diff", () => {
  it("projects v2 evidence to the common view with source metadata, event refs and total work", () => {
    const { evidence, built } = v2Evidence();
    const validation = validateAtifV2Ndjson(built.trajectoriesNdjson);
    expect(validation.valid).toBe(true);
    const view = trajectoryViewFromV2Evidence(evidence)!;
    expect(view.sourceFormat).toBe("ATIF-v2.0");
    expect(view.sourceKind).toBe("native");
    expect(view.converterVersion).toBe("1.0.0");
    expect(view.trajectory.schema_version).toBe("ATIF-v1.8");
    expect(view.trajectory.extra).toMatchObject({
      derived_from: "ATIF-v2.0",
      source_kind: "native",
      converter_version: "1.0.0",
      producer: "test-producer@1",
    });
    expect(view.trajectory.steps).toHaveLength(2);
    const agentStep = view.trajectory.steps[1]!;
    expect(agentStep.message).toBe("done");
    expect(agentStep.tool_calls?.map((call) => call.function_name).sort()).toEqual(["echo", "lookup"]);
    expect(agentStep.extra?.event_ids).toEqual(["ev-0003-step-2"]);
    expect(Object.keys(agentStep.extra?.action_event_ids as Record<string, unknown>).sort()).toEqual(["c1", "c2"]);
    expect(view.totalWork).toMatchObject({
      modelCalls: 1,
      toolCalls: 2,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      costUsd: 0.01,
      costSource: "reported",
      durationMs: 3000,
    });
    expect(view.losses.some((loss) => /common evidence view/.test(loss))).toBe(true);
    // Source evidence is immutable and retains original v2 documents.
    expect(built.trajectoriesNdjson).toContain('"document_type":"trajectories"');
  });

  it("compares historical v1.8 with v2 on the common evidence subset without false regressions", () => {
    const { evidence } = v2Evidence();
    const baseline = trial("base", { trajectory: v1Trajectory() });
    const candidate = trial("candidate", { atifV2: evidence });
    const { diff, baselineView, candidateView } = diffTrialExecutions(baseline, candidate);
    expect(diff.classification).toBe("identical");
    expect(diff.stepDelta).toBe(0);
    expect(diff.toolCallDelta).toBe(0);
    expect(diff.tokenDelta).toBe(0);
    expect(diff.costDeltaUsd).toBeCloseTo(0);
    expect(diff.baselineSourceFormat).toBe("ATIF-v1.8");
    expect(diff.candidateSourceFormat).toBe("ATIF-v2.0");
    expect(diff.baselineSourceKind).toBe("legacy");
    expect(diff.candidateSourceKind).toBe("native");
    expect(diff.warnings?.some((warning) => /cross-format comparison/.test(warning))).toBe(true);
    expect(baselineView.losses).toEqual([]);
    expect(candidateView.losses.some((loss) => /common evidence view/.test(loss))).toBe(true);

    // Same parallel tools recorded in a different completion order within one
    // step are not a regression.
    const baselineParallel = trial("base", { trajectory: v1Trajectory() });
    const candidateParallel = trial("candidate", { atifV2: v2Evidence({ stepsOrder: "swapped" }).evidence });
    const parallelDiff = diffTrialExecutions(baselineParallel, candidateParallel).diff;
    expect(parallelDiff.classification).toBe("identical");
    expect(parallelDiff.toolSequenceAdded).toEqual([]);
    expect(parallelDiff.toolSequenceRemoved).toEqual([]);
    const swappedV1 = trial("candidate", { trajectory: v1Trajectory({ swappedTools: true }) });
    expect(diffTrialExecutions(baseline, swappedV1).diff.classification).toBe("identical");
  });

  it("detects v2 argument and observation regressions through the common view", () => {
    const baseline = trial("base", { atifV2: v2Evidence().evidence }, { passed: true });
    const changedArgs = trial(
      "candidate",
      { atifV2: v2Evidence({ actionArguments: { value: "changed" } }).evidence },
      { passed: true },
    );
    const argsDiff = diffTrialExecutions(baseline, changedArgs).diff;
    expect(argsDiff.classification).toBe("benign_alternate_path");
    expect(argsDiff.argumentChanges).toContainEqual({
      toolCallId: "c1",
      toolName: "echo",
      before: { value: "hello" },
      after: { value: "changed" },
    });

    const failed = trial(
      "candidate",
      { atifV2: v2Evidence({ actionOutput: { error: "boom" }, errored: true }).evidence, status: "failed" },
      { passed: false, status: "failed" },
    );
    const regression = diffTrialExecutions(baseline, failed).diff;
    expect(regression.classification).toBe("behavioral_regression");
    expect(regression.toolErrorDelta).toBe(1);
    expect(regression.observationChanges.some((change) => change.toolCallId === "c1" && /error/.test(change.after ?? ""))).toBe(true);
  });

  it("falls back to the immutable v1.8 artifact with visible diagnostics when v2 evidence is invalid", () => {
    const legacyTrajectory = v1Trajectory();
    const invalidEvidence = {
      schemaVersion: "ATIF-v2.0" as const,
      source: "native" as const,
      producer: "broken",
      capturedAt,
      runs: [
        {
          runId: "run-1",
          documents: [
            {
              format: "events" as const,
              schemaVersion: "ATIF-v2.0",
              recordCount: 1,
              ndjson: '{"type":"meta","meta":{"schema_version":"ATIF-v2.0","document_type":"events"}}\n',
            },
            {
              format: "trajectories" as const,
              schemaVersion: "ATIF-v2.0",
              recordCount: 1,
              ndjson: '{"type":"meta","meta":{"schema_version":"ATIF-v2.1","document_type":"trajectories"}}\n{not-json\n',
            },
          ],
          warnings: ["upstream warning"],
        },
      ],
      coverage: { trajectory: "partial" as const },
      warnings: ["upstream warning"],
      losses: ["upstream loss"],
    };
    const exec = execution({ trajectory: legacyTrajectory, atifV2: invalidEvidence });
    const view = trajectoryViewForExecution(exec, { targetId: "fixture", runId: "run-1", taskId: "case", trial: 1 });
    expect(view.sourceFormat).toBe("ATIF-v1.8");
    expect(view.sourceKind).toBe("legacy");
    expect(view.trajectory).toBe(legacyTrajectory);
    expect(view.warnings).toContain("upstream warning");
    expect(view.warnings.some((warning) => /could not be converted/.test(warning))).toBe(true);
    expect(view.losses).toEqual(expect.arrayContaining(["upstream loss"]));
    expect(legacyTrajectory.schema_version).toBe("ATIF-v1.8");
  });
});
