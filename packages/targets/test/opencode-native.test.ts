import { describe, expect, it } from "vitest";
import {
  nativeAtifV2Metrics,
  validateAtifV2Ndjson,
  type TaskSpec,
} from "@kasitek/evals-contracts";
import {
  OPENCODE_NATIVE_PARSER_VERSION,
  openCodeEvidenceFromParse,
  parseOpenCodeJsonLines,
} from "../src/opencode-native.js";

function task(): TaskSpec {
  return {
    id: "opencode-task",
    title: "OpenCode task",
    turns: [{ content: "Fix the failing test" }],
    graders: [{ type: "text", op: "contains", value: "done" }],
  };
}

const capturedAt = "2026-12-21T10:00:00.000Z";

describe("OpenCode native structured output parser", () => {
  it("parses step boundaries, tools, usage and cache semantics into valid ATIF v2", () => {
    const events = [
      { type: "user", sessionID: "ses_1", timestamp: 1_766_318_400_000, parts: [{ type: "text", text: "Fix the failing test" }] },
      { type: "step_start", sessionID: "ses_1", timestamp: 1_766_318_401_000, part: { type: "step-start" } },
      {
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          type: "tool",
          tool: "bash",
          callID: "call-1",
          state: {
            status: "completed",
            input: { command: "pnpm test" },
            output: { exit: 0, stdout: "5 passed" },
            time: { start: 1_766_318_402_000, end: 1_766_318_403_000 },
          },
        },
      },
      {
        type: "text",
        sessionID: "ses_1",
        part: { type: "text", text: "Tests pass; updating source." },
      },
      {
        type: "step_finish",
        sessionID: "ses_1",
        part: {
          type: "step-finish",
          reason: "tool-calls",
          model: "anthropic/claude-sonnet",
          provider: "anthropic",
          cost: 0.02,
          tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
          time: { start: 1_766_318_401_000, end: 1_766_318_403_000, firstToken: 1_766_318_401_250 },
        },
      },
      { type: "step_start", sessionID: "ses_1", timestamp: 1_766_318_404_000, part: { type: "step-start" } },
      {
        type: "reasoning",
        sessionID: "ses_1",
        part: { type: "reasoning", text: "Check the command exit status." },
      },
      {
        type: "tool",
        sessionID: "ses_1",
        part: {
          type: "tool",
          tool: "write_file",
          callID: "call-2",
          state: {
            status: "error",
            input: { path: "/etc/passwd", password: "sk-test-secret-value" },
            error: "permission denied for sk-test-secret-value",
          },
        },
      },
      {
        type: "text",
        sessionID: "ses_1",
        part: { type: "text", text: "done" },
      },
      {
        type: "step_finish",
        sessionID: "ses_1",
        part: {
          type: "step-finish",
          reason: "completed",
          model: "anthropic/claude-sonnet",
          provider: "anthropic",
          cost: 0.01,
          tokens: { input: 20, output: 4, cache: { read: 5, write: 0 } },
          time: { start: 1_766_318_404_000, end: 1_766_318_405_000 },
        },
      },
    ];
    const stdout = events.map((event) => JSON.stringify(event)).join("\n") + "\n";
    const parsed = parseOpenCodeJsonLines(stdout, {
      task: task(),
      version: "2.6.3",
      capturedAt,
      durationMs: 5000,
    });
    expect(parsed.warnings).toEqual([]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.sessionId).toBe("ses_1");
    expect(parsed.promptSource).toBe("runtime");
    expect(parsed.stepBoundariesInferred).toBe(false);
    expect(parsed.finalOutput).toBe("done");
    expect(parsed.toolCalls).toHaveLength(2);
    expect(parsed.toolCalls[0]).toMatchObject({ id: "call-1", name: "bash", status: "ok", result: { exit: 0 } });
    expect(parsed.toolCalls[1]).toMatchObject({ id: "call-2", name: "write_file", status: "error" });
    // OpenCode disjoint buckets normalize to inclusive ATIF totals.
    expect(parsed.metrics).toMatchObject({
      modelCalls: 2,
      toolCalls: 2,
      inputTokens: 14 + 25,
      outputTokens: 7 + 4,
      cacheReadTokens: 8,
      cacheWriteTokens: 1,
      reasoningTokens: 2,
      totalTokens: 50,
      costUsd: 0.03,
    });
    expect(parsed.transcript.map((message) => message.role)).toEqual(["user", "assistant", "assistant"]);
    expect(parsed.transcript[0]?.content).toBe("Fix the failing test");
    expect(parsed.transcript[2]?.content).toBe("done");
    const [userStep, firstAgent, secondAgent] = parsed.session.steps;
    expect(userStep?.source).toBe("user");
    expect(firstAgent?.actions?.[0]?.arguments).toEqual({ command: "pnpm test" });
    expect(firstAgent?.metrics).toMatchObject({
      inputTokens: 14,
      outputTokens: 7,
      cacheReadTokens: 3,
      cacheWriteTokens: 1,
      reasoningTokens: 2,
      costUsd: 0.02,
      costSource: "reported",
      timeToFirstTokenMs: 250,
      durationMs: 2000,
    });
    expect(secondAgent?.model).toEqual({ name: "anthropic/claude-sonnet", provider: "anthropic" });
    expect(secondAgent?.actions?.[0]?.errored).toBe(true);

    const evidence = openCodeEvidenceFromParse(parsed, {
      producer: `opencode-native@${OPENCODE_NATIVE_PARSER_VERSION}`,
      runId: "run-1",
      capturedAt,
    });
    expect(evidence.source).toBe("native");
    expect(evidence.producer).toContain("opencode-native@");
    expect(evidence.coverage).toMatchObject({
      trajectory: "reported",
      events: "reported",
      model_calls: "reported",
      tools: "reported",
      tokens: "reported",
      cost: "reported",
      messages: "reported",
    });
    const trajectoryDoc = evidence.runs[0]?.documents.find((doc) => doc.format === "trajectories")!;
    const eventDoc = evidence.runs[0]?.documents.find((doc) => doc.format === "events")!;
    const trajectoryValidation = validateAtifV2Ndjson(trajectoryDoc.ndjson);
    expect(trajectoryValidation.valid, JSON.stringify(trajectoryValidation.issues.slice(0, 5))).toBe(true);
    const eventValidation = validateAtifV2Ndjson(eventDoc.ndjson);
    expect(eventValidation.valid, JSON.stringify(eventValidation.issues.slice(0, 5))).toBe(true);
    const nativeMetrics = nativeAtifV2Metrics(trajectoryValidation.records)!;
    expect(nativeMetrics).toMatchObject({
      modelCalls: 2,
      toolCalls: 2,
      inputTokens: 39,
      outputTokens: 11,
      cacheReadTokens: 8,
      cacheWriteTokens: 1,
      reasoningTokens: 2,
      costUsd: 0.03,
    });
    expect(evidence.runs[0]?.metrics).toMatchObject(nativeMetrics);
  });

  it("redacts secrets before building persisted evidence", () => {
    const stdout = [
      { type: "step_start", timestamp: 1_766_318_401_000 },
      { type: "text", part: { type: "text", text: "using sk-test-secret-value" } },
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "bash",
          callID: "c1",
          state: { status: "completed", input: { token: "sk-test-secret-value" }, output: "Bearer abc.def.ghi" },
        },
      },
      { type: "step_finish", part: { tokens: { input: 1, output: 1 }, cost: 0.001 } },
    ].map((entry) => JSON.stringify(entry)).join("\n");
    const redaction = {
      redactText: (value: string) => value.replaceAll("sk-test-secret-value", "[REDACTED]").replace(/Bearer\s+\S+/g, "Bearer [REDACTED]"),
      redactJson: (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll("sk-test-secret-value", "[REDACTED]")) as unknown,
    };
    const parsed = parseOpenCodeJsonLines(stdout, { task: task(), capturedAt, redaction, version: "2.6.3" });
    const evidence = openCodeEvidenceFromParse(parsed, { producer: "opencode-native@1", capturedAt });
    const serialized = JSON.stringify({ parsed, evidence });
    expect(serialized).not.toContain("sk-test-secret-value");
    expect(serialized).toContain("[REDACTED]");
  });

  it("preserves the submitted prompt with source metadata and marks incomplete steps partial", () => {
    const stdout = [
      JSON.stringify({ type: "step_start", timestamp: 1_766_318_401_000 }),
      JSON.stringify({ type: "text", part: { type: "text", text: "still working" } }),
      "{\"type\":\"step_finish\",\"part\":{\"tokens\":{\"input\":5,\"output\":1}}}",
      JSON.stringify({ type: "step_start", timestamp: 1_766_318_405_000 }),
      JSON.stringify({ type: "text", part: { type: "text", text: "interrupted work" } }),
      "{\"type\":\"text\",\"part\":{\"type\":\"text\",\"text\":\"trunc",
    ].join("\n");
    const parsed = parseOpenCodeJsonLines(stdout, {
      task: task(),
      capturedAt,
      version: "2.6.3",
      modelName: "openrouter/test-model",
    });
    expect(parsed.warnings.some((warning) => /incomplete trailing JSON/.test(warning))).toBe(true);
    expect(parsed.warnings.some((warning) => /before step_finish/.test(warning))).toBe(true);
    expect(parsed.promptSource).toBe("harness");
    expect(parsed.unfinishedSteps).toBe(1);
    expect(parsed.metrics.modelCalls).toBe(1);
    expect(parsed.metrics.inputTokens).toBe(5);
    expect(parsed.coverage).toMatchObject({
      trajectory: "partial",
      events: "partial",
      tokens: "partial",
      messages: "measured",
    });
    expect(JSON.stringify(parsed.session.steps[0])).toContain("harness_submitted_prompt");
    const evidence = openCodeEvidenceFromParse(parsed, { producer: "opencode-native@1", capturedAt });
    const docs = evidence.runs[0]!.documents;
    for (const doc of docs) {
      const validation = validateAtifV2Ndjson(doc.ndjson);
      expect(validation.valid, JSON.stringify(validation.issues.slice(0, 5))).toBe(true);
    }
    expect(evidence.coverage.trajectory).toBe("partial");
    expect(evidence.coverage.messages).toBe("measured");
    expect(evidence.warnings.length).toBeGreaterThan(0);
  });

  it("ignores unknown event types with a visible coverage warning instead of guessing", () => {
    const stdout = [
      { type: "step_start", timestamp: 1_766_318_401_000 },
      { type: "brand_new_event", payload: { foo: 1 } },
      { type: "text", part: { type: "text", text: "done" } },
      { type: "step_finish", part: { tokens: { input: 2, output: 1 }, cost: 0.0001 } },
    ].map((entry) => JSON.stringify(entry)).join("\n");
    const parsed = parseOpenCodeJsonLines(stdout, { task: task(), capturedAt, version: "2.6.3" });
    expect(parsed.warnings.some((warning) => /unrecognized OpenCode event type "brand_new_event"/.test(warning))).toBe(true);
    expect(parsed.coverage.trajectory).toBe("partial");
    expect(parsed.metrics.modelCalls).toBe(1);
    expect(parsed.metrics.toolCalls).toBe(0);
  });
});
