import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  nativeAtifV2Metrics,
  validateAtifV2Ndjson,
  type TaskSpec,
} from "@kasitek/evals-contracts";
import {
  CODEX_NATIVE_PARSER_VERSION,
  codexEvidenceFromParse,
  collectCodexRolloutFiles,
  parseCodexRolloutFiles,
  snapshotCodexSessions,
  type CodexRolloutFile,
} from "../src/codex-native.js";

const fixtures = join(import.meta.dirname, "fixtures/codex");
const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function task(): TaskSpec {
  return {
    id: "codex-task",
    title: "Codex task",
    turns: [{ content: "Fix the failing test" }],
    graders: [{ type: "text", op: "contains", value: "done" }],
  };
}

async function fixture(name: string): Promise<string> {
  return await readFile(join(fixtures, name), "utf8");
}

function fileOf(relativePath: string, text: string): CodexRolloutFile {
  return { relativePath, text };
}

const capturedAt = "2026-12-21T16:15:49.000Z";

describe("Codex native rollout parser", () => {
  it("parses a sanitized 0.179 rollout into normalized steps, usage and valid ATIF v2", async () => {
    const parsed = parseCodexRolloutFiles(
      [fileOf("2026/12/21/rollout-fresh.jsonl", await fixture("codex-0.179-fresh.jsonl"))],
      { task: task(), version: "0.179.0", capturedAt, durationMs: 5000 },
    );
    expect(parsed.warnings).toEqual([]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.resumed).toBe(false);
    expect(parsed.childSessions).toBe(0);
    expect(parsed.modelCalls).toBe(2);
    expect(parsed.finalOutput).toBe("done");
    expect(parsed.transcript).toEqual([
      { role: "user", content: "Fix the failing test" },
      { role: "assistant", content: "I will run the test suite." },
      { role: "assistant", content: "done" },
    ]);
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]).toMatchObject({
      id: "call_1",
      name: "shell",
      arguments: { command: "pnpm test" },
      result: "5 passed",
      status: "ok",
    });
    // OpenAI inclusive token semantics: input includes cached, output includes reasoning.
    expect(parsed.metrics).toMatchObject({
      modelCalls: 2,
      toolCalls: 1,
      inputTokens: 230,
      outputTokens: 30,
      cacheReadTokens: 160,
      cacheWriteTokens: 0,
      reasoningTokens: 5,
      totalTokens: 260,
      latencyMs: 5000,
    });
    expect(parsed.metrics.costUsd).toBeUndefined();
    expect(parsed.coverage).toMatchObject({
      trajectory: "reported",
      events: "reported",
      model_calls: "reported",
      tools: "reported",
      tokens: "reported",
      cost: "unavailable",
      messages: "reported",
    });
    expect(parsed.session.agent).toMatchObject({
      name: "codex",
      version: "0.179.0",
      model: { name: "gpt-5-codex", provider: "openai" },
    });
    expect(parsed.session.steps.map((step) => step.source)).toEqual(["user", "agent", "agent"]);
    expect(parsed.session.steps[1]?.model).toEqual({ name: "gpt-5-codex", provider: "openai" });

    const evidence = codexEvidenceFromParse(parsed, {
      producer: `spectra-codex-native@${CODEX_NATIVE_PARSER_VERSION}`,
      runId: "run-codex-1",
      capturedAt,
    });
    expect(evidence.source).toBe("native");
    expect(evidence.producer).toContain("spectra-codex-native@");
    expect(evidence.runs[0]?.documents.map((document) => document.format)).toEqual([
      "trajectories",
      "events",
    ]);
    for (const document of evidence.runs[0]!.documents) {
      const validation = validateAtifV2Ndjson(document.ndjson);
      expect(validation.valid, JSON.stringify(validation.issues.slice(0, 5))).toBe(true);
      expect(validation.documentType).toBe(document.format);
    }
    const trajectoryDoc = evidence.runs[0]!.documents.find((document) => document.format === "trajectories")!;
    const native = nativeAtifV2Metrics(validateAtifV2Ndjson(trajectoryDoc.ndjson).records)!;
    expect(native).toMatchObject({
      modelCalls: 2,
      toolCalls: 1,
      inputTokens: 230,
      outputTokens: 30,
      cacheReadTokens: 160,
      reasoningTokens: 5,
    });
    expect(evidence.runs[0]?.metrics).toMatchObject(native);
  });

  it("charges only appended usage and steps for a resumed session using a pre-run snapshot", async () => {
    const root = await tempDir("evals-codex-resume-");
    const sessionsDir = join(root, "sessions");
    const rolloutDir = join(sessionsDir, "2026", "12", "21");
    await mkdir(rolloutDir, { recursive: true });
    const rolloutPath = join(rolloutDir, "rollout-fresh.jsonl");
    const baselineText = await fixture("codex-0.179-fresh.jsonl");
    await writeFile(rolloutPath, baselineText, "utf8");

    const snapshot = await snapshotCodexSessions(sessionsDir);
    expect(Object.keys(snapshot.files)).toHaveLength(1);
    expect(snapshot.files["2026/12/21/rollout-fresh.jsonl"]?.lineCount).toBe(15);

    // Simulate Codex appending a resumed turn to the same rollout file.
    await writeFile(rolloutPath, await fixture("codex-0.179-resumed-full.jsonl"), "utf8");
    const collected = await collectCodexRolloutFiles(sessionsDir);
    expect(collected.files).toHaveLength(1);
    const parsed = parseCodexRolloutFiles(collected.files, {
      task: task(),
      version: "0.179.0",
      capturedAt,
      durationMs: 2000,
      baseline: snapshot,
    });
    expect(parsed.resumed).toBe(true);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.modelCalls).toBe(1);
    expect(parsed.toolCalls).toHaveLength(0);
    expect(parsed.finalOutput).toBe("changelog updated");
    expect(parsed.transcript).toEqual([
      { role: "user", content: "Now update the changelog" },
      { role: "assistant", content: "changelog updated" },
    ]);
    expect(parsed.metrics).toMatchObject({
      modelCalls: 1,
      inputTokens: 130,
      outputTokens: 10,
      cacheReadTokens: 100,
      reasoningTokens: 0,
      totalTokens: 140,
      latencyMs: 2000,
    });
    const evidence = codexEvidenceFromParse(parsed, {
      producer: `spectra-codex-native@${CODEX_NATIVE_PARSER_VERSION}`,
      capturedAt,
    });
    expect(evidence.coverage.tokens).toBe("reported");
    expect(evidence.runs[0]?.metrics).toMatchObject({
      modelCalls: 1,
      inputTokens: 130,
      outputTokens: 10,
    });
  });

  it("collects root and authorized child rollouts with lineage metadata and no double counting", async () => {
    const root = await tempDir("evals-codex-child-");
    const sessionsDir = join(root, "sessions");
    await mkdir(join(sessionsDir, "2026", "12", "21"), { recursive: true });
    await writeFile(join(sessionsDir, "2026/12/21/root.jsonl"), await fixture("codex-0.179-child-root.jsonl"));
    await writeFile(join(sessionsDir, "2026/12/21/child.jsonl"), await fixture("codex-0.179-child-agent.jsonl"));
    const collected = await collectCodexRolloutFiles(sessionsDir);
    expect(collected.files).toHaveLength(2);
    const parsed = parseCodexRolloutFiles(collected.files, {
      task: task(),
      version: "0.179.0",
      capturedAt,
    });
    expect(parsed.childSessions).toBe(1);
    expect(parsed.modelCalls).toBe(3);
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]).toMatchObject({ id: "spawn_1", name: "spawn_agent", status: "ok" });
    expect(parsed.metrics).toMatchObject({
      modelCalls: 3,
      toolCalls: 1,
      inputTokens: 37,
      outputTokens: 9,
      totalTokens: 46,
    });
    expect(parsed.finalOutput).toBe("done");
    expect(parsed.session.steps.some((step) => step.extensions?.["com.kasitek.evals.codex.child"]?.childSessionId === "child-thread")).toBe(true);
    expect(parsed.session.extensions?.["com.kasitek.evals.codex"]).toMatchObject({
      parserVersion: CODEX_NATIVE_PARSER_VERSION,
      childSessions: 1,
    });
    const evidence = codexEvidenceFromParse(parsed, {
      producer: `spectra-codex-native@${CODEX_NATIVE_PARSER_VERSION}`,
      capturedAt,
    });
    for (const document of evidence.runs[0]!.documents) {
      const validation = validateAtifV2Ndjson(document.ndjson);
      expect(validation.valid, JSON.stringify(validation.issues.slice(0, 5))).toBe(true);
    }
    expect(evidence.runs[0]?.metrics).toMatchObject({ modelCalls: 3, inputTokens: 37, outputTokens: 9 });
  });

  it("marks resumed counter resets and interrupted trailing lines without guessing usage", async () => {
    const root = await tempDir("evals-codex-reset-");
    const sessionsDir = join(root, "sessions");
    await mkdir(join(sessionsDir, "2026", "12", "21"), { recursive: true });
    const rolloutPath = join(sessionsDir, "2026/12/21/rollout-reset.jsonl");
    const meta = {
      timestamp: "2026-12-21T16:00:00.000Z",
      ordinal: 0,
      type: "session_meta",
      payload: {
        id: "reset-thread",
        session_id: "reset-thread",
        cli_version: "0.179.0",
        model_provider: "openai",
      },
    };
    const oldUsage = {
      input_tokens: 500,
      cached_input_tokens: 400,
      cache_write_input_tokens: 0,
      output_tokens: 50,
      reasoning_output_tokens: 5,
      total_tokens: 550,
    };
    const baseline = [
      meta,
      {
        timestamp: "2026-12-21T16:00:01.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: oldUsage, last_token_usage: oldUsage },
        },
      },
    ];
    await writeFile(rolloutPath, baseline.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const snapshot = await snapshotCodexSessions(sessionsDir);

    const newUsage = { ...oldUsage, input_tokens: 20, cached_input_tokens: 10, output_tokens: 3, reasoning_output_tokens: 1, total_tokens: 23 };
    const after = [
      ...baseline,
      {
        timestamp: "2026-12-21T16:00:02.000Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "Second turn" }] },
      },
      {
        timestamp: "2026-12-21T16:00:03.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "message", id: "m2", role: "assistant", content: [{ type: "output_text", text: "partial" }] },
      },
      {
        timestamp: "2026-12-21T16:00:04.000Z",
        ordinal: 4,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: newUsage, last_token_usage: newUsage },
        },
      },
      {
        timestamp: "2026-12-21T16:00:05.000Z",
        ordinal: 5,
        type: "event_msg",
        payload: { type: "turn_aborted", turn_id: "turn-2" },
      },
    ];
    await writeFile(
      rolloutPath,
      [...after.map((entry) => JSON.stringify(entry)), '{"type":"response_item","payload":{"type":"message"'].join("\n") + "\n",
    );
    const collected = await collectCodexRolloutFiles(sessionsDir);
    const parsed = parseCodexRolloutFiles(collected.files, {
      task: task(),
      version: "0.179.0",
      capturedAt,
      baseline: snapshot,
    });
    expect(parsed.resumed).toBe(true);
    expect(parsed.truncatedLines).toBe(1);
    expect(parsed.warnings.some((warning) => /malformed JSONL line/.test(warning))).toBe(true);
    expect(parsed.warnings.some((warning) => /trailing line appears interrupted/.test(warning))).toBe(true);
    expect(parsed.warnings.some((warning) => /token counters could not be separated reliably/.test(warning))).toBe(true);
    expect(parsed.warnings.some((warning) => /turn_aborted/.test(warning))).toBe(true);
    // Attribution is unknown after counter reset: omit token/cost totals rather than guessing.
    expect(parsed.metrics.modelCalls).toBe(1);
    expect(parsed.metrics.inputTokens).toBeUndefined();
    expect(parsed.metrics.outputTokens).toBeUndefined();
    expect(parsed.metrics.totalTokens).toBeUndefined();
    expect(parsed.coverage.tokens).toBe("unavailable");
    expect(parsed.coverage.trajectory).toBe("partial");
    const evidence = codexEvidenceFromParse(parsed, {
      producer: `spectra-codex-native@${CODEX_NATIVE_PARSER_VERSION}`,
      capturedAt,
    });
    expect(evidence.runs[0]?.documents.length).toBe(2);
    expect(evidence.coverage.tokens).toBe("unavailable");
    expect(evidence.coverage.trajectory).toBe("partial");
    expect(JSON.stringify(evidence)).not.toContain("500");
  });

  it("redacts secrets from persisted normalized fields and ATIF v2 documents", async () => {
    const root = await tempDir("evals-codex-redact-");
    const sessionsDir = join(root, "sessions");
    await mkdir(join(sessionsDir, "2026", "12", "21"), { recursive: true });
    const secret = "sk-test-secret-value-123456";
    const events = [
      {
        timestamp: t(),
        ordinal: 0,
        type: "session_meta",
        payload: { id: "redact-thread", session_id: "redact-thread", cli_version: "0.179.0", model_provider: "openai" },
      },
      {
        timestamp: t(),
        ordinal: 1,
        type: "response_item",
        payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: `use ${secret}` }] },
      },
      {
        timestamp: t(),
        ordinal: 2,
        type: "response_item",
        payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: `done ${secret}` }] },
      },
      {
        timestamp: t(),
        ordinal: 3,
        type: "response_item",
        payload: {
          type: "function_call",
          id: "f1",
          status: "completed",
          call_id: "c1",
          name: "shell",
          arguments: JSON.stringify({ command: "echo hi", api_key: secret }),
        },
      },
      {
        timestamp: t(),
        ordinal: 4,
        type: "response_item",
        payload: { type: "function_call_output", id: "fo1", call_id: "c1", output: `Bearer ${secret}` },
      },
      {
        timestamp: t(),
        ordinal: 5,
        type: "token_usage_record",
        payload: {
          response_id: "resp_1",
          model: "gpt-5-codex",
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
          thread_token_usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        },
      },
    ];
    await writeFile(join(sessionsDir, "2026/12/21/rollout-redact.jsonl"), events.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const collected = await collectCodexRolloutFiles(sessionsDir);
    const redaction = {
      redactText: (value: string) => value.replaceAll(secret, "[REDACTED]").replace(/Bearer\s+\S+/g, "Bearer [REDACTED]"),
      redactJson: (value: unknown) =>
        JSON.parse(JSON.stringify(value).replaceAll(secret, "[REDACTED]")) as unknown,
    };
    const parsed = parseCodexRolloutFiles(collected.files, {
      task: task(),
      version: "0.179.0",
      capturedAt,
      redaction,
    });
    const evidence = codexEvidenceFromParse(parsed, {
      producer: `spectra-codex-native@${CODEX_NATIVE_PARSER_VERSION}`,
      capturedAt,
    });
    const serialized = JSON.stringify({ parsed, evidence });
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain("[REDACTED]");
    expect(parsed.toolCalls[0]?.arguments).toEqual({ command: "echo hi", api_key: "[REDACTED]" });
  });
});

function t(): string {
  return "2026-12-21T16:15:49.000Z";
}
