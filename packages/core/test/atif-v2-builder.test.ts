import { describe, expect, it } from "vitest";
import {
  buildAtifV2Documents,
  buildAtifV2EvidenceFromSession,
  nativeAtifV2Metrics,
  validateAtifV2Ndjson,
} from "@kasitek/evals-contracts";

const session = {
  sessionId: "sess-builder",
  trajectoryId: "traj-builder",
  createdTime: "2026-12-21T00:00:00.000Z",
  agent: {
    name: "codex",
    version: "0.179.0",
    model: { name: "gpt-5-codex", provider: "openai" },
  },
  status: "completed",
  startTime: "2026-12-21T00:00:01.000Z",
  endTime: "2026-12-21T00:00:05.000Z",
  steps: [
    {
      source: "user" as const,
      timestamp: "2026-12-21T00:00:01.000Z",
      text: "Fix the failing test",
    },
    {
      source: "agent" as const,
      timestamp: "2026-12-21T00:00:02.000Z",
      endTime: "2026-12-21T00:00:04.000Z",
      text: "Running the test",
      reasoning: "Check the shell output",
      model: { name: "gpt-5-codex", provider: "openai" },
      stopReason: "tools",
      metrics: {
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 80,
        reasoningTokens: 10,
        costUsd: 0.002,
        costSource: "estimated",
        durationMs: 2000,
      },
      actions: [
        {
          actionId: "call-1",
          name: "shell",
          arguments: { command: "pnpm test" },
          output: { exit: 0, stdout: "ok" },
          errored: false,
          startTime: "2026-12-21T00:00:03.000Z",
          endTime: "2026-12-21T00:00:04.000Z",
        },
      ],
    },
    {
      source: "agent" as const,
      timestamp: "2026-12-21T00:00:05.000Z",
      endTime: "2026-12-21T00:00:05.000Z",
      text: "done",
      model: { name: "gpt-5-codex", provider: "openai" },
      stopReason: "completed",
      metrics: {
        inputTokens: 150,
        outputTokens: 10,
        cacheReadTokens: 100,
        costUsd: 0.001,
        costSource: "estimated",
        durationMs: 500,
      },
    },
  ],
};

describe("ATIF v2 deterministic document builder", () => {
  it("builds schema-valid events and consolidated trajectories with matching ids", () => {
    const first = buildAtifV2Documents(session);
    const second = buildAtifV2Documents(session);
    expect(first.eventsNdjson).toBe(second.eventsNdjson);
    expect(first.trajectoriesNdjson).toBe(second.trajectoriesNdjson);

    const events = validateAtifV2Ndjson(first.eventsNdjson);
    expect(events.valid, JSON.stringify(events.issues.slice(0, 5))).toBe(true);
    expect(events.documentType).toBe("events");
    const trajectories = validateAtifV2Ndjson(first.trajectoriesNdjson);
    expect(trajectories.valid, JSON.stringify(trajectories.issues.slice(0, 5))).toBe(true);
    expect(trajectories.documentType).toBe("trajectories");

    const metrics = nativeAtifV2Metrics(trajectories.records)!;
    expect(metrics).toMatchObject({
      modelCalls: 2,
      toolCalls: 1,
      inputTokens: 270,
      outputTokens: 40,
      cacheReadTokens: 180,
      reasoningTokens: 10,
      costUsd: 0.003,
      costSource: "estimated",
      durationMs: 4000,
    });
    const meta = first.trajectoryRecords.find((record) => record.type === "step");
    expect(JSON.stringify(meta)).toContain("ev-0002-step-1");
    const eventIds = new Set(
      first.eventRecords
        .filter((record) => record.type === "event")
        .map((record) => (record.event as { event_id: string }).event_id),
    );
    const trajectory = first.trajectoryRecords.find(
      (record) => record.type === "trajectory",
    ) as { trajectory: { step_count: number; agent: { name: string } } };
    expect(trajectory.trajectory.step_count).toBe(3);
    expect(trajectory.trajectory.agent.name).toBe("codex");
    for (const raw of first.trajectoryRecords.filter((record) => record.type === "step")) {
      const step = (raw as { step: { event_ids: string[]; actions?: Array<{ event_ids: string[] }> } }).step;
      for (const id of [
        ...step.event_ids,
        ...(step.actions ?? []).flatMap((action) => action.event_ids),
      ]) {
        expect(eventIds.has(id)).toBe(true);
      }
    }
  });

  it("builds evidence with coverage and honours explicit final metrics overrides", () => {
    const { evidence, built } = buildAtifV2EvidenceFromSession(session, {
      producer: "test-producer@1",
      runId: "run-1",
      sessionId: "sess-builder",
      capturedAt: "2026-12-21T00:00:06.000Z",
      warnings: ["partial native coverage"],
    });
    expect(evidence.source).toBe("native");
    expect(evidence.producer).toBe("test-producer@1");
    expect(evidence.coverage).toMatchObject({
      trajectory: "reported",
      events: "reported",
      model_calls: "reported",
      tools: "reported",
      tokens: "reported",
      cost: "reported",
    });
    expect(evidence.runs[0]?.documents.map((document) => document.format)).toEqual([
      "trajectories",
      "events",
    ]);
    expect(evidence.runs[0]?.documents[0]?.ndjson).toBe(built.trajectoriesNdjson);
    expect(evidence.runs[0]?.metrics).toMatchObject({ modelCalls: 2, toolCalls: 1, costUsd: 0.003 });

    const resumed = buildAtifV2EvidenceFromSession(
      {
        ...session,
        finalMetrics: {
          inputTokens: 50,
          outputTokens: 10,
          modelCalls: 1,
          costUsd: 0.0005,
          costSource: "reported",
          durationMs: 1000,
        },
      },
      {
        producer: "test-producer@1",
        capturedAt: "2026-12-21T00:00:07.000Z",
        coverage: { tokens: "partial" },
        warnings: ["resumed history excluded"],
      },
    );
    expect(resumed.evidence.runs[0]?.metrics).toMatchObject({
      modelCalls: 1,
      inputTokens: 50,
      outputTokens: 10,
      costUsd: 0.0005,
    });
    expect(resumed.evidence.coverage.tokens).toBe("partial");
    expect(resumed.evidence.warnings).toEqual(["resumed history excluded"]);
  });
});
