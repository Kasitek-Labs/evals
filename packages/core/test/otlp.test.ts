import { describe, expect, it } from "vitest";
import {
  nativeAtifV2Metrics,
  validateAtifV2Ndjson,
} from "@kasitek/evals-contracts";
import {
  OTLP_MAPPING_VERSION,
  OtlpIngestError,
  OtlpTraceIngestor,
  issueOtlpScopeToken,
  parseOtlpTracePayload,
  verifyOtlpScopeToken,
} from "../src/otlp.js";

const NOW = 1_800_000_000_000;
const SECRET = "test-otlp-signing-secret-1234";
const TRACE_ID = "a".repeat(32);

function attr(key: string, value: unknown): Record<string, unknown> {
  if (typeof value === "string") return { key, value: { stringValue: value } };
  if (typeof value === "number") {
    return { key, value: Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value } };
  }
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  return { key, value: { stringValue: JSON.stringify(value) } };
}

function span(input: {
  spanId: string;
  parentSpanId?: string;
  name: string;
  startMs: number;
  endMs: number;
  attributes?: Array<Record<string, unknown>>;
  status?: { code: number | string; message?: string };
  links?: Array<Record<string, unknown>>;
  events?: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    traceId: TRACE_ID,
    spanId: input.spanId,
    ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
    name: input.name,
    kind: 1,
    startTimeUnixNano: String((NOW + input.startMs) * 1_000_000),
    endTimeUnixNano: String((NOW + input.endMs) * 1_000_000),
    attributes: input.attributes ?? [],
    ...(input.status ? { status: input.status } : {}),
    ...(input.links ? { links: input.links } : {}),
    ...(input.events ? { events: input.events } : {}),
  };
}

function payload(spans: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [attr("service.name", "agno-agentos")] },
        scopeSpans: [
          {
            scope: { name: "opentelemetry.instrumentation.openai", version: "0.40.0" },
            spans,
          },
        ],
      },
    ],
    ...extra,
  };
}

function sampleSpans(): Array<Record<string, unknown>> {
  return [
    span({
      spanId: "s_root",
      name: "Agent.run",
      startMs: 0,
      endMs: 5000,
      attributes: [
        attr("openinference.span.kind", "AGENT"),
        attr("gen_ai.agent.name", "lina"),
        attr("gen_ai.agent.version", "1.2.0"),
        attr("input.value", "Save note 'hello' then read it"),
        attr("output.value", "Saved and read the note"),
      ],
      status: { code: 1 },
    }),
    span({
      spanId: "s_model",
      parentSpanId: "s_root",
      name: "ChatOpenAI",
      startMs: 100,
      endMs: 800,
      attributes: [
        attr("openinference.span.kind", "LLM"),
        attr("gen_ai.operation.name", "chat"),
        attr("gen_ai.request.model", "gpt-4o-mini"),
        attr("gen_ai.response.model", "gpt-4o-mini-2024"),
        attr("gen_ai.provider.name", "openai"),
        attr("gen_ai.response.id", "resp_1"),
        attr("gen_ai.usage.input_tokens", 100),
        attr("gen_ai.usage.output_tokens", 20),
        attr("gen_ai.usage.cache_read.input_tokens", 50),
        attr("gen_ai.usage.reasoning.output_tokens", 5),
        attr("gen_ai.output.messages", "I will save the note."),
      ],
      links: [{ traceId: "b".repeat(32), spanId: "linked-span" }],
      status: { code: 1 },
    }),
    span({
      spanId: "s_tool_1",
      parentSpanId: "s_model",
      name: "execute_tool save_note",
      startMs: 900,
      endMs: 1000,
      attributes: [
        attr("gen_ai.operation.name", "execute_tool"),
        attr("gen_ai.tool.name", "save_note"),
        attr("gen_ai.tool.call.id", "call_1"),
        attr("gen_ai.tool.arguments", JSON.stringify({ noteId: "n1", text: "hello" })),
        attr("gen_ai.tool.output", JSON.stringify({ ok: true })),
      ],
      status: { code: 1 },
    }),
    span({
      spanId: "s_model_2",
      parentSpanId: "missing-parent",
      name: "ChatOpenAI retry",
      startMs: 1100,
      endMs: 1600,
      attributes: [
        attr("openinference.span.kind", "LLM"),
        attr("gen_ai.operation.name", "chat"),
        attr("gen_ai.request.model", "gpt-4o-mini"),
        attr("gen_ai.response.id", "resp_2"),
      ],
      status: { code: 2, message: "rate limited" },
    }),
    span({
      spanId: "s_tool_2",
      parentSpanId: "s_root",
      name: "execute_tool read_note",
      startMs: 1700,
      endMs: 1800,
      attributes: [
        attr("gen_ai.operation.name", "execute_tool"),
        attr("gen_ai.tool.name", "read_note"),
        attr("gen_ai.tool.call.id", "call_2"),
        attr("gen_ai.tool.arguments", JSON.stringify({ noteId: "n1" })),
        attr("evals.tool.denied", true),
      ],
      status: { code: 2, message: "permission denied" },
    }),
    span({
      spanId: "s_model_dup",
      parentSpanId: "s_root",
      name: "openai.chat",
      startMs: 150,
      endMs: 850,
      attributes: [
        attr("openinference.span.kind", "LLM"),
        attr("llm.model_name", "gpt-4o-mini"),
        attr("gen_ai.response.id", "resp_1"),
        attr("llm.token_count.prompt", 100),
        attr("llm.token_count.completion", 20),
      ],
      status: { code: 1 },
    }),
    span({
      spanId: "s_unclassified",
      parentSpanId: "s_root",
      name: "custom.operation",
      startMs: 2000,
      endMs: 2100,
      status: { code: 0 },
    }),
    span({
      spanId: "s_child_agent",
      parentSpanId: "s_root",
      name: "SubAgent.run",
      startMs: 2200,
      endMs: 2400,
      attributes: [
        attr("openinference.span.kind", "AGENT"),
        attr("gen_ai.agent.name", "worker"),
      ],
      status: { code: 1 },
    }),
  ];
}

function ingestor(overrides: { maxBytes?: number; maxSpans?: number } = {}) {
  return new OtlpTraceIngestor({
    secret: SECRET,
    now: () => NOW,
    ...overrides,
  });
}

function tokenFor(instance: OtlpTraceIngestor, overrides: { ttlMs?: number; workspaceId?: string; trialKey?: string; runId?: string } = {}) {
  return instance.issueScopeToken({
    workspaceId: overrides.workspaceId ?? "ws-1",
    trialKey: overrides.trialKey ?? "suite-a:case-a:1",
    runId: overrides.runId ?? "run-1",
    taskId: "case-a",
    trial: 1,
    suiteId: "suite-a",
    ttlMs: overrides.ttlMs ?? 60_000,
  });
}

describe("OTLP scope tokens", () => {
  it("issues short-lived signed workspace/trial scope tokens and rejects tampering/expiry", () => {
    const issued = issueOtlpScopeToken(SECRET, {
      workspaceId: "ws-1",
      trialKey: "suite:case:1",
      runId: "run-1",
      ttlMs: 5_000,
      now: NOW,
    });
    expect(issued.token.startsWith("evals_otlp_v1.")).toBe(true);
    expect(issued.authorizationHeader).toBe(`Bearer ${issued.token}`);
    expect(issued.expiresAt).toBe(new Date(NOW + 5_000).toISOString());
    expect(verifyOtlpScopeToken(SECRET, issued.token, NOW + 1_000)).toMatchObject({
      workspaceId: "ws-1",
      trialKey: "suite:case:1",
      runId: "run-1",
    });
    expect(() => verifyOtlpScopeToken(SECRET, issued.token, NOW + 6_000)).toThrowError(
      expect.objectContaining({ code: "OTLP_TOKEN_EXPIRED", statusCode: 401 }),
    );
    expect(() => verifyOtlpScopeToken(SECRET, `${issued.token}x`, NOW)).toThrowError(
      expect.objectContaining({ code: "OTLP_TOKEN_INVALID", statusCode: 401 }),
    );
    expect(() => issueOtlpScopeToken(SECRET, { workspaceId: "", now: NOW })).toThrowError(
      expect.objectContaining({ code: "OTLP_SCOPE_INVALID" }),
    );
    expect(() => issueOtlpScopeToken(SECRET, { workspaceId: "ws", ttlMs: 99_999_999, now: NOW })).toThrowError(
      expect.objectContaining({ code: "OTLP_SCOPE_INVALID" }),
    );
  });
});

describe("OTLP trace ingestion and ATIF v2 mapping", () => {
  it("maps agent/model/tool spans, usage, errors, links and unclassified operations into validated ATIF v2", () => {
    const instance = ingestor();
    const token = tokenFor(instance);
    const result = instance.ingest({ authorization: token.authorizationHeader, payload: payload(sampleSpans()) });
    expect(result.accepted).toBe(true);
    expect(result.duplicateBatch).toBe(false);
    expect(result.mappingVersion).toBe(OTLP_MAPPING_VERSION);
    expect(result.scope.workspaceId).toBe("ws-1");
    expect(result.traceIds).toEqual([TRACE_ID]);
    expect(result.acceptedSpans).toBe(6);
    expect(result.overlappingDeduplicated).toBe(1);
    expect(result.warnings.some((warning) => /deduplicated overlapping model instrumentation for id resp_1/.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /left unclassified/.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /parent span missing from the batch/.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /omitted content attributes/.test(warning))).toBe(true);
    expect(result.coverage).toMatchObject({
      trajectory: "partial",
      events: "partial",
      model_calls: "reported",
      tools: "reported",
      tokens: "partial",
      cost: "unavailable",
      messages: "partial",
      parents: "partial",
      identity: "reported",
    });
    expect(result.metrics).toMatchObject({
      modelAttempts: 2,
      modelFailures: 1,
      toolCalls: 2,
      toolFailures: 1,
      agentSpans: 2,
      unclassifiedSpans: 1,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cacheReadTokens: 50,
      reasoningTokens: 5,
    });
    expect(result.metrics.durationMs).toBe(5000);
    expect(result.metrics.costUsd).toBeUndefined();
    const mappedKinds = result.mappedSpans.map((entry) => `${entry.spanId}:${entry.kind}`);
    expect(mappedKinds).toContain("s_model:model");
    expect(mappedKinds).toContain("s_model_2:model");
    expect(mappedKinds).toContain("s_tool_1:tool");
    expect(mappedKinds).toContain("s_tool_2:tool");
    expect(mappedKinds).toContain("s_unclassified:unclassified");
    expect(mappedKinds).not.toContain("s_model_dup:model");

    const evidence = result.evidence!;
    expect(evidence.source).toBe("converted");
    expect(evidence.captureMode).toBe("import");
    expect(evidence.producer).toBe(`spectra-otlp-mapper@${OTLP_MAPPING_VERSION}`);
    expect(evidence.runs).toHaveLength(1);
    expect(evidence.runs[0]?.runId).toBe(TRACE_ID);
    expect(evidence.runs[0]?.documents.map((document) => document.format)).toEqual([
      "trajectories",
      "events",
    ]);
    for (const document of evidence.runs[0]!.documents) {
      const validation = validateAtifV2Ndjson(document.ndjson);
      expect(validation.valid, JSON.stringify(validation.issues.slice(0, 5))).toBe(true);
      expect(validation.documentType).toBe(document.format);
    }
    const trajectories = evidence.runs[0]!.documents.find((document) => document.format === "trajectories")!;
    const native = nativeAtifV2Metrics(validateAtifV2Ndjson(trajectories.ndjson).records)!;
    expect(native).toMatchObject({
      modelCalls: 2,
      toolCalls: 2,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      reasoningTokens: 5,
      durationMs: 5000,
    });
    expect(evidence.runs[0]?.metrics).toMatchObject(native);
    expect(JSON.parse(trajectories.ndjson.split("\n")[1]!).type).toBe("session");
    const trajectory = JSON.parse(trajectories.ndjson.split("\n")[2]!);
    expect(trajectory.trajectory).toMatchObject({
      status: "completed",
      agent: {
        name: "lina",
        version: "1.2.0",
        model: { name: "gpt-4o-mini-2024", provider: "openai" },
      },
    });
    expect(trajectory.trajectory.extensions["com.evals.otlp"]).toMatchObject({
      mappingVersion: OTLP_MAPPING_VERSION,
      traceId: TRACE_ID,
      rootSpanId: "s_root",
      unclassifiedSpanIds: ["s_unclassified"],
    });
    const stepRecords = trajectories.ndjson
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((record) => record.type === "step");
    const promptStep = stepRecords.find((record) => record.step.source === "user");
    expect(promptStep.step.content[0].text).toBe("Save note 'hello' then read it");
    const modelStep = stepRecords.find((record) => record.step.extensions?.["com.evals.otlp"]?.spanId === "s_model");
    expect(modelStep.step.extensions["com.evals.otlp"]).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: "s_root",
      scopeName: "opentelemetry.instrumentation.openai",
      links: [{ traceId: "b".repeat(32), spanId: "linked-span" }],
    });
    expect(modelStep.step.actions).toHaveLength(1);
    expect(modelStep.step.actions[0]).toMatchObject({
      action_id: "call_1",
      name: "save_note",
      arguments: { noteId: "n1", text: "hello" },
      errored: false,
    });
    expect(modelStep.step.actions[0].extensions["com.evals.otlp"].spanId).toBe("s_tool_1");
    const failedModel = stepRecords.find((record) => record.step.extensions?.["com.evals.otlp"]?.spanId === "s_model_2");
    expect(failedModel.step.error).toMatchObject({ code: "MODEL_ERROR", message: "rate limited" });
    const orphanToolStep = stepRecords.find((record) => record.step.extensions?.["com.evals.otlp"]?.spanId === "s_tool_2");
    expect(orphanToolStep.step.actions[0]).toMatchObject({
      action_id: "call_2",
      name: "read_note",
      errored: true,
      error: { code: "TOOL_DENIED" },
    });
    expect(orphanToolStep.step.actions[0].extensions["com.evals.otlp"].traceId).toBe(TRACE_ID);
    const childAgent = stepRecords.find((record) => record.step.extensions?.["com.evals.otlp.agent"]?.spanId === "s_child_agent");
    expect(childAgent.step.extensions["com.evals.otlp.agent"]).toMatchObject({
      traceId: TRACE_ID,
      spanId: "s_child_agent",
      parentSpanId: "s_root",
      name: "worker",
    });
    expect(childAgent.step.metrics).toBeUndefined();
    expect(evidence.losses?.some((loss) => /unclassified/.test(loss))).toBe(true);
    expect(evidence.losses?.some((loss) => /token totals are partial/.test(loss))).toBe(true);
  });

  it("deduplicates replayed and conflicting spans and rejects cross-trial scope spoofing", () => {
    const instance = ingestor();
    const token = tokenFor(instance);
    const first = instance.ingest({ token: token.token, payload: payload(sampleSpans()) });
    expect(first.acceptedSpans).toBeGreaterThan(0);
    const replay = instance.ingest({ token: token.token, payload: payload(sampleSpans()) });
    expect(replay.duplicateBatch).toBe(true);
    expect(replay.accepted).toBe(false);
    expect(replay.acceptedSpans).toBe(0);
    expect(replay.evidence).toBeUndefined();
    expect(replay.metrics.modelAttempts).toBe(0);
    expect(replay.warnings.some((warning) => /already ingested; replay ignored/.test(warning))).toBe(true);

    const conflicting = payload([
      span({
        spanId: "s_model",
        parentSpanId: "s_root",
        name: "ChatOpenAI",
        startMs: 100,
        endMs: 800,
        attributes: [
          attr("openinference.span.kind", "LLM"),
          attr("gen_ai.response.id", "resp_1"),
          attr("gen_ai.output.messages", "tampered"),
        ],
      }),
    ]);
    const conflict = instance.ingest({ token: token.token, payload: conflicting });
    expect(conflict.accepted).toBe(false);
    expect(conflict.rejectedSpans).toBe(1);
    expect(conflict.duplicateSpans).toBe(0);
    expect(conflict.warnings.some((warning) => /conflicting duplicate span/.test(warning))).toBe(true);

    const spoofed = payload([
      span({
        spanId: "s_spoof",
        name: "ChatOpenAI",
        startMs: 0,
        endMs: 1,
        attributes: [
          attr("openinference.span.kind", "LLM"),
          attr("evals.trial_key", "suite-a:other:1"),
          attr("gen_ai.usage.input_tokens", 1),
        ],
      }),
    ]);
    expect(() => instance.ingest({ token: token.token, payload: spoofed })).toThrowError(
      expect.objectContaining({ code: "OTLP_SCOPE_MISMATCH", statusCode: 403 }),
    );

    const expiredInstance = ingestor();
    const expiredToken = tokenFor(expiredInstance, { ttlMs: 1000 });
    // Reconfigure time by creating a new ingestor with a later clock.
    let clock = NOW;
    const clocked = new OtlpTraceIngestor({ secret: SECRET, now: () => clock });
    const clockToken = clocked.issueScopeToken({ workspaceId: "ws-1", trialKey: "t:1", ttlMs: 1000 });
    clock = NOW + 2000;
    expect(() => clocked.ingest({ token: clockToken.token, payload: payload([]) })).toThrowError(
      expect.objectContaining({ code: "OTLP_TOKEN_EXPIRED", statusCode: 401 }),
    );
    expect(expiredToken.expiresAt).toBe(new Date(NOW + 1000).toISOString());
  });

  it("handles empty/sampled-out exports, partial success, incomplete content, malformed spans and payload bounds", () => {
    const instance = ingestor();
    const token = tokenFor(instance);
    const empty = instance.ingest({ token: token.token, payload: { resourceSpans: [] } });
    expect(empty.accepted).toBe(false);
    expect(empty.evidence).toBeUndefined();
    expect(empty.warnings.some((warning) => /no spans received/.test(warning))).toBe(true);

    const partial = instance.ingest({
      token: token.token,
      payload: payload([], {
        partialSuccess: { rejectedSpans: "2", errorMessage: "exporter dropped spans" },
      }),
    });
    expect(partial.warnings.some((warning) => /partial success \(2 rejected span/.test(warning))).toBe(true);

    // Disabled content capture still maps spans and usage; messages are unavailable.
    const noContent = instance.ingest({
      token: token.token,
      payload: payload([
        span({
          spanId: "s_nocontent",
          name: "ChatOpenAI",
          startMs: 0,
          endMs: 10,
          attributes: [
            attr("gen_ai.operation.name", "chat"),
            attr("gen_ai.response.model", "gpt-4o-mini"),
            attr("gen_ai.usage.input_tokens", 7),
            attr("gen_ai.usage.output_tokens", 3),
          ],
        }),
      ]),
    });
    expect(noContent.accepted).toBe(true);
    expect(noContent.coverage.messages).toBe("unavailable");
    expect(noContent.warnings.some((warning) => /content capture is disabled or absent/.test(warning))).toBe(true);
    expect(noContent.metrics).toMatchObject({ modelAttempts: 1, inputTokens: 7, outputTokens: 3 });
    const noContentEvidence = noContent.evidence!;
    expect(noContentEvidence.runs[0]?.documents.every((document) => validateAtifV2Ndjson(document.ndjson).valid)).toBe(true);

    // Malformed spans are skipped with warnings; malformed JSON is rejected.
    const malformedSpan = instance.ingest({
      token: token.token,
      payload: payload([
        { traceId: TRACE_ID, spanId: "bad", name: "" },
        span({
          spanId: "s_ok",
          name: "ChatOpenAI",
          startMs: 0,
          endMs: 1,
          attributes: [attr("gen_ai.operation.name", "chat"), attr("gen_ai.usage.input_tokens", 1)],
        }),
      ]),
    });
    expect(malformedSpan.accepted).toBe(true);
    expect(malformedSpan.rejectedSpans).toBe(1);
    expect(malformedSpan.warnings.some((warning) => /missing traceId, spanId or name/.test(warning))).toBe(true);
    expect(() => instance.ingest({ token: token.token, payload: "{not-json" })).toThrowError(
      expect.objectContaining({ code: "OTLP_PAYLOAD_INVALID", statusCode: 400 }),
    );

    const tiny = ingestor({ maxBytes: 100 });
    expect(() => tiny.ingest({ token: tokenFor(tiny).token, payload: payload(sampleSpans()) })).toThrowError(
      expect.objectContaining({ code: "OTLP_PAYLOAD_TOO_LARGE", statusCode: 413 }),
    );
    const bounded = ingestor({ maxSpans: 2 });
    expect(() => bounded.ingest({ token: tokenFor(bounded).token, payload: payload(sampleSpans()) })).toThrowError(
      expect.objectContaining({ code: "OTLP_TOO_MANY_SPANS", statusCode: 413 }),
    );
  });

  it("parses snake_case OTLP JSON and NDJSON batches with linked spans", () => {
    const parsed = parseOtlpTracePayload(
      [
        JSON.stringify({
          resource_spans: [
            {
              resource: { attributes: [{ key: "service.name", value: { stringValue: "svc" } }] },
              scope_spans: [
                {
                  scope: { name: "scope" },
                  spans: [
                    {
                      trace_id: "c".repeat(32),
                      span_id: "span-1",
                      name: "chat",
                      start_time_unix_nano: String(NOW * 1_000_000),
                      end_time_unix_nano: String((NOW + 5) * 1_000_000),
                      attributes: [{ key: "gen_ai.request.model", value: { stringValue: "m" } }],
                      links: [{ trace_id: "d".repeat(32), span_id: "other" }],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ].join("\n"),
    );
    expect(parsed.spans).toHaveLength(1);
    expect(parsed.spans[0]).toMatchObject({
      traceId: "c".repeat(32),
      spanId: "span-1",
      serviceName: "svc",
      durationMs: 5,
      links: [{ traceId: "d".repeat(32), spanId: "other" }],
    });
    expect(parsed.spans[0]?.attributes["gen_ai.request.model"]).toBe("m");
  });
});
