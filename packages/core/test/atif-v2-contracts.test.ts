import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ATIF_V2_SCHEMA_SOURCES,
  ATIF_V2_SCHEMA_VERSION,
  nativeAtifV2Metrics,
  parseAtifV2Ndjson,
  projectAtifV2Trajectory,
  validateAtifV2Ndjson,
  validateAtifV2Record,
} from "@kasitek/evals-contracts";

const schemaDir = join(import.meta.dirname, "../../contracts/schemas/atif/v2.0");
const examples = join(schemaDir, "examples");

describe("ATIF v2 contracts", () => {
  it("keeps inline validator schemas byte-equivalent to the pinned schema files", () => {
    expect(ATIF_V2_SCHEMA_SOURCES.record).toEqual(
      JSON.parse(readFileSync(join(schemaDir, "atif-record.schema.json"), "utf8")),
    );
    expect(ATIF_V2_SCHEMA_SOURCES.commonDefs).toEqual(
      JSON.parse(readFileSync(join(schemaDir, "common-defs.schema.json"), "utf8")),
    );
    expect(ATIF_V2_SCHEMA_SOURCES.canonicalActions).toEqual(
      JSON.parse(readFileSync(join(schemaDir, "canonical-actions.schema.json"), "utf8")),
    );
  });

  it("parses the official v2 event and trajectory fixtures", () => {
    const events = parseAtifV2Ndjson(readFileSync(join(examples, "session.atif-e.jsonl"), "utf8"));
    expect(events.issues).toEqual([]);
    expect(events.schemaVersion).toBe(ATIF_V2_SCHEMA_VERSION);
    expect(events.documentType).toBe("events");
    expect(events.records[0]?.type).toBe("meta");
    expect(events.records.some((record) => record.type === "event")).toBe(true);
    expect(events.records.some((record) => record.type === "extension")).toBe(true);

    const trajectories = parseAtifV2Ndjson(readFileSync(join(examples, "session.atif.jsonl"), "utf8"));
    expect(trajectories.issues).toEqual([]);
    expect(trajectories.documentType).toBe("trajectories");
    expect(trajectories.records.some((record) => record.type === "session")).toBe(true);
    expect(trajectories.records.some((record) => record.type === "trajectory")).toBe(true);
    expect(trajectories.records.some((record) => record.type === "step")).toBe(true);
  });

  it("reports malformed lines and invalid document metadata without dropping them", () => {
    const parsed = parseAtifV2Ndjson(
      [
        JSON.stringify({ type: "meta", meta: { schema_version: "ATIF-v1.8", document_type: "events" } }),
        "{not-json",
        JSON.stringify({ type: "step", step: {} }),
      ].join("\n"),
    );
    expect(parsed.issues.some((issue) => issue.line === 1 && /schema_version/.test(issue.message))).toBe(true);
    expect(parsed.issues.some((issue) => issue.line === 2 && /invalid JSON/.test(issue.message))).toBe(true);
    expect(parsed.issues.some((issue) => /not valid in an events document/.test(issue.message))).toBe(true);
    expect(parseAtifV2Ndjson("").issues.length).toBeGreaterThan(0);
  });

  it("projects v2 steps/actions and summarizes native trajectory metrics", () => {
    const parsed = parseAtifV2Ndjson(readFileSync(join(examples, "session.atif.jsonl"), "utf8"));
    const projected = projectAtifV2Trajectory(parsed.records);
    expect(projected.length).toBeGreaterThanOrEqual(1);
    const root = projected.find((entry) => entry.status === "completed")!;
    expect(root.agentName).toBe("claude-code");
    expect(root.steps.some((step) => step.actions.some((action) => action.name === "Bash"))).toBe(true);
    const bash = root.steps.flatMap((step) => step.actions).find((action) => action.name === "Bash")!;
    expect(bash.status).toBe("ok");
    expect(bash.output).toBeDefined();

    const metrics = nativeAtifV2Metrics(parsed.records)!;
    expect(metrics.modelCalls).toBeGreaterThanOrEqual(2);
    expect(metrics.inputTokens).toBeGreaterThan(0);
    expect(metrics.toolCalls).toBeGreaterThanOrEqual(1);
    expect(metrics.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("ATIF v2 schema validation", () => {
  it("validates the official v2 fixtures against the pinned JSON Schema", () => {
    const events = validateAtifV2Ndjson(readFileSync(join(examples, "session.atif-e.jsonl"), "utf8"));
    expect(events.valid, JSON.stringify(events.issues.slice(0, 5))).toBe(true);
    expect(events.documentType).toBe("events");
    expect(events.records.length).toBeGreaterThan(1);

    const trajectories = validateAtifV2Ndjson(readFileSync(join(examples, "session.atif.jsonl"), "utf8"));
    expect(trajectories.valid, JSON.stringify(trajectories.issues.slice(0, 5))).toBe(true);
    expect(trajectories.documentType).toBe("trajectories");
    expect(trajectories.records.some((record) => record.type === "step")).toBe(true);
  });

  it("rejects malformed records and invalid payloads with line numbers", () => {
    const ndjson = [
      JSON.stringify({ type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "events" } }),
      "{not-json",
      JSON.stringify({ type: "event", trajectory_id: "t1", event: { event_id: "e1", timestamp: "not-a-date" } }),
      JSON.stringify({ type: "step", trajectory_id: "t1", step: { step_id: 1, source: "agent", extra_field: true } }),
    ].join("\n");
    const result = validateAtifV2Ndjson(ndjson);
    expect(result.valid).toBe(false);
    expect(result.issues.some((issue) => issue.line === 2 && /invalid JSON/.test(issue.message))).toBe(true);
    expect(result.schemaIssues.some((issue) => issue.line === 3)).toBe(true);
    expect(result.schemaIssues.some((issue) => issue.line === 4)).toBe(true);
    expect(validateAtifV2Record({ type: "meta", meta: {} }).length).toBeGreaterThan(0);
  });

  it("accepts ATIF-v2.x minor versions leniently and rejects them in strict mode", () => {
    const ndjson = [
      JSON.stringify({ type: "meta", meta: { schema_version: "ATIF-v2.1", document_type: "events" } }),
      JSON.stringify({
        type: "event",
        trajectory_id: "t1",
        event: { event_id: "e1", timestamp: "2026-01-01T00:00:00Z", step: { source: "user" } },
      }),
    ].join("\n");
    const lenient = validateAtifV2Ndjson(ndjson);
    expect(lenient.valid, JSON.stringify(lenient.issues)).toBe(true);
    const strict = validateAtifV2Ndjson(ndjson, { lenient: false });
    expect(strict.valid).toBe(false);
    expect(strict.semanticIssues.some((issue) => /unsupported ATIF schema_version/.test(issue.message))).toBe(true);
  });

  it("flags conflicting duplicate event ids while tolerating identical replays", () => {
    const first = {
      type: "event",
      trajectory_id: "t1",
      event: { event_id: "e1", timestamp: "2026-01-01T00:00:00Z", step: { source: "user" } },
    };
    const meta = JSON.stringify({
      type: "meta",
      meta: { schema_version: "ATIF-v2.0", document_type: "events" },
    });
    const replay = validateAtifV2Ndjson([meta, JSON.stringify(first), JSON.stringify(first)].join("\n"));
    expect(replay.valid).toBe(true);
    expect(replay.warnings.some((warning) => /duplicate identical event e1/.test(warning.message))).toBe(true);

    const conflict = validateAtifV2Ndjson(
      [
        meta,
        JSON.stringify(first),
        JSON.stringify({
          ...first,
          event: { ...first.event, timestamp: "2026-01-01T00:00:01Z" },
        }),
      ].join("\n"),
    );
    expect(conflict.valid).toBe(false);
    expect(conflict.semanticIssues.some((issue) => /conflicting duplicate event_id e1/.test(issue.message))).toBe(true);
  });

  it("enforces trajectory ordering, contiguous steps, action references and token invariants", () => {
    const meta = JSON.stringify({
      type: "meta",
      meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" },
    });
    const trajectory = {
      type: "trajectory",
      trajectory_id: "t1",
      session_id: "s1",
      trajectory: {
      agent: { name: "test" },
      step_count: 2,
      first_step_id: 1,
      status: "completed",
    },
    };
    const doc = [
      meta,
      JSON.stringify({
        type: "step",
        trajectory_id: "t1",
        step: { step_id: 1, source: "agent" },
      }),
      JSON.stringify({
        type: "trajectory",
        trajectory_id: "t1",
        session_id: "s1",
        trajectory: { step_count: 2, first_step_id: 1, status: "completed" },
      }),
      JSON.stringify({
        type: "step",
        trajectory_id: "t1",
        session_id: "s1",
        step: {
          step_id: 1,
          source: "agent",
          content: [{ type: "action", action_id: "missing" }],
          metrics: { input_tokens: 5, cache_read_tokens: 8, output_tokens: 2, reasoning_tokens: 3 },
        },
      }),
      JSON.stringify({
        type: "step",
        trajectory_id: "t1",
        session_id: "s1",
        step: {
          step_id: 3,
          source: "agent",
          actions: [{ action_id: "a1", name: "tool", type: "tool" }],
        },
      }),
      JSON.stringify({
        type: "step",
        trajectory_id: "t1",
        session_id: "other",
        step: { step_id: 4, source: "agent", actions: [{ action_id: "a1", name: "tool", type: "tool" }] },
      }),
    ].join("\n");
    const result = validateAtifV2Ndjson(doc);
    expect(result.valid).toBe(false);
    const messages = result.semanticIssues.map((issue) => issue.message).join("\n");
    expect(messages).toMatch(/before its trajectory record/);
    expect(messages).toMatch(/does not match trajectory session_id/);
    expect(messages).toMatch(/step_id 3 is not contiguous/);
    expect(messages).toMatch(/references action_id missing/);
    expect(messages).toMatch(/input_tokens \(5\) is smaller than cache read \+ write/);
    expect(messages).toMatch(/duplicate action_id a1/);
    expect(messages).toMatch(/declares step_count 2 but has 3 step record/);
    // Ensure the constructed trajectory constant is otherwise schema valid.
    expect(validateAtifV2Record(trajectory)).toEqual([]);
  });

  it("does not double-count copied prefix steps or policy actions when summarizing metrics", () => {
    const doc = [
      { type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" } },
      {
        type: "trajectory",
        trajectory_id: "root",
        trajectory: {
          status: "completed",
          final_metrics: { total_steps: 1, total_llm_calls: 1, total_input_tokens: 10, total_output_tokens: 5 },
        },
      },
      {
        type: "step",
        trajectory_id: "root",
        step: {
          step_id: 1,
          source: "agent",
          actions: [
            { action_id: "a1", name: "echo", type: "tool" },
            { action_id: "p1", name: "policy", type: "policy" },
          ],
        },
      },
      {
        type: "trajectory",
        trajectory_id: "child",
        trajectory: {
          parent_trajectory_id: "root",
          parent_steps_excluded: false,
          status: "completed",
          final_metrics: { total_steps: 1, total_llm_calls: 1, total_input_tokens: 12, total_output_tokens: 7 },
        },
      },
      {
        type: "step",
        trajectory_id: "child",
        step: {
          step_id: 1,
          source: "agent",
          original_trajectory_id: "root",
          actions: [{ action_id: "a1", name: "echo", type: "tool" }],
        },
      },
      {
        type: "step",
        trajectory_id: "child",
        step: {
          step_id: 2,
          source: "agent",
          actions: [{ action_id: "a2", name: "echo", type: "tool" }],
        },
      },
    ] as const;
    const parsed = parseAtifV2Ndjson(doc.map((entry) => JSON.stringify(entry)).join("\n"));
    const metrics = nativeAtifV2Metrics(parsed.records)!;
    expect(metrics.modelCalls).toBe(2);
    expect(metrics.toolCalls).toBe(2);
    expect(metrics.inputTokens).toBe(22);
    expect(metrics.outputTokens).toBe(12);
  });
});
