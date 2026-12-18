import { createServer } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TrialResult } from "@kasitek/evals-contracts";
import { captureFromSession, captureFromTrial, sanitizeCaptureValue } from "../src/capture.js";
import { loadSuite } from "../src/loader.js";

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

function trial(): TrialResult {
  return {
    runId: "run-1",
    taskId: "refund-question",
    taskTitle: "Refund question",
    trial: 1,
    trialId: "refund-question:1",
    targetId: "fixture",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    status: "completed",
    execution: {
      status: "completed",
      finalOutput: "Refunds take 5 days. Contact alice@example.com or +1 555 123 4567.",
      transcript: [
        { role: "user", content: "Email bob@example.com about refunds" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{
            id: "call-1",
            name: "search_knowledge",
            arguments: { query: "refund", apiKey: "sk-abcdefghijklmnopqrstuvwxyz" },
          }],
        },
        {
          role: "tool",
          toolCallId: "call-1",
          content: "{\"outcome\":\"ok\",\"email\":\"carol@example.com\"}",
        },
        { role: "assistant", content: "Refunds take 5 days." },
      ],
      toolCalls: [{
        id: "call-1",
        name: "search_knowledge",
        arguments: { query: "refund", apiKey: "sk-abcdefghijklmnopqrstuvwxyz" },
        result: { outcome: "ok", email: "carol@example.com" },
        status: "ok",
      }],
      approvals: [],
      metrics: { latencyMs: 12, turns: 2, toolCalls: 1, totalTokens: 100, costUsd: 0.01 },
      trajectory: [
        { type: "message", role: "user", content: "Email bob@example.com about refunds" },
        { type: "message", role: "assistant", content: "Refunds take 5 days." },
      ],
      environmentOutcome: { state: {}, sideEffects: [] },
    },
    grades: [],
    score: 0,
    passed: false,
    hardGateViolations: 0,
  };
}

describe("capture", () => {
  it("builds a validated, redacted regression task from a trial", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-capture-"));
    const suitePath = join(dir, "suites", "captured.yaml");
    const result = await captureFromTrial({
      trial: trial(),
      suitePath,
      taskId: "captured-refund",
      tags: ["support"],
    });
    expect(result.task.turns[0]?.content).not.toContain("bob@example.com");
    expect(result.task.referenceSolution?.finalOutput).not.toContain("alice@example.com");
    expect(JSON.stringify(result.task)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(result.redactions).toBeGreaterThan(0);
    expect(result.task.graders.some((grader) => grader.type === "tool_calls" && grader.name === "search_knowledge")).toBe(true);
    expect(result.suite.tasks).toHaveLength(1);
    const suite = await loadSuite(suitePath);
    expect(suite.tasks[0]?.id).toBe("captured-refund");
    const atif = await readFile(result.atifPath, "utf8");
    expect(JSON.parse(atif).schema_version).toMatch(/^ATIF-v/);
    expect(atif).not.toContain("alice@example.com");
  });

  it("derives tool graders from execution tool calls that are absent from the transcript", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-capture-"));
    const suitePath = join(dir, "suites", "captured.yaml");
    const base = trial();
    const result = await captureFromTrial({
      trial: {
        ...base,
        execution: {
          ...base.execution,
          transcript: [
            { role: "user", content: "How long does shipping take?" },
            { role: "assistant", content: "Standard shipping takes 3-5 business days." },
          ],
        },
      },
      suitePath,
      taskId: "shipping-time-capture",
    });
    expect(result.task.graders.some((grader) => grader.type === "tool_calls" && grader.name === "search_knowledge")).toBe(true);
    expect(result.task.referenceSolution?.toolCalls?.some((call) => call.name === "search_knowledge")).toBe(true);
    expect(result.task.turns[0]?.content).toContain("shipping");
  });

  it("appends to an existing suite and rejects duplicate ids", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-capture-"));
    const suitePath = join(dir, "suites", "captured.yaml");
    await captureFromTrial({ trial: trial(), suitePath, taskId: "first" });
    const second = await captureFromTrial({ trial: { ...trial(), trial: 2 }, suitePath, taskId: "second" });
    expect(second.suite.tasks.map((task) => task.id)).toEqual(["first", "second"]);
    await expect(captureFromTrial({ trial: trial(), suitePath, taskId: "first" })).rejects.toThrow(/already exists/);
  });

  it("captures a production session from an agent server", async () => {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      response.setHeader("content-type", "application/json");
      if (url.pathname.endsWith("/v1/sessions/session-1")) {
        response.end(JSON.stringify({
          session: { id: "session-1", title: "Refund question", agent_name: "Support agent" },
          latestRun: { id: "run-1" },
          messages: [
            { role: "user", content: "What is the refund window? Email dave@example.com" },
            { role: "assistant", content: "Refund within 30 days." },
          ],
        }));
        return;
      }
      if (url.pathname.endsWith("/v1/runs/run-1")) {
        response.end(JSON.stringify({
          run: {
            id: "run-1",
            status: "failed",
            error: { message: "tool failed for secret sk-abcdefghijklmnopqrstuvwxyz" },
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:02.000Z",
            output: { output: "", counters: { turns: 2, toolCalls: 1, totalTokens: 42, costUsd: 0 } },
            state: {
              messages: [
                { role: "user", content: "What is the refund window? Email dave@example.com" },
                { role: "assistant", content: "", toolCalls: [{ callId: "call-1", name: "search_knowledge", arguments: { query: "refund" } }] },
                { role: "tool", callId: "call-1", content: { outcome: "error", message: "denied" } },
              ],
            },
          },
          events: [
            { type: "tool.requested", data: { callId: "call-1", toolName: "search_knowledge", arguments: { query: "refund" } } },
            { type: "tool.completed", data: { callId: "call-1", isError: true, result: { outcome: "error" } } },
          ],
        }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { message: "not found" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const dir = await mkdtemp(join(tmpdir(), "evals-capture-session-"));
    const result = await captureFromSession({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "test-key",
      sessionId: "session-1",
      suitePath: join(dir, "suites", "session.yaml"),
      taskId: "session-refund",
      expected: "Refund within 30 days.",
    });
    expect(result.task.turns[0]?.content).toContain("[redacted-email]");
    expect(result.task.referenceSolution?.status).toBe("failed");
    expect(result.task.referenceSolution?.error).not.toContain("sk-");
    expect(result.redactions).toBeGreaterThan(0);
    expect(result.suite.tasks[0]?.critical).toBe(true);
  });

  it("redacts secrets and PII recursively", () => {
    const result = sanitizeCaptureValue({
      email: "a@b.co",
      nested: { password: "hunter2", note: "call +1 555 123 4567" },
      card: "4242 4242 4242 4242",
    });
    expect(JSON.stringify(result.value)).not.toContain("a@b.co");
    expect(JSON.stringify(result.value)).not.toContain("hunter2");
    expect(JSON.stringify(result.value)).not.toContain("4242");
    expect(result.redactions).toBeGreaterThanOrEqual(4);
  });
});

import { CaptureBlockedError, transformCapturedSession } from "../src/capture.js";

describe("EVL-18 reviewable capture transform", () => {
  const refundMessages = () => [
    { role: "system", content: "You are support. Internal token Bearer system-secret-9999" },
    { role: "user", content: "Refund for order at https://shop.example.com/orders?access_token=url-secret-12345&ok=1, email me at dave@example.com" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ callId: "raw-call-9", name: "refund_create", arguments: { orderId: "A-1", auth: { apiKey: "sk-nested-secret-123456" }, note: "Bearer nested-secret-7777" } }],
    },
    { role: "tool", callId: "raw-call-9", content: { outcome: "error", detail: "denied for dave@example.com" } },
    { role: "assistant", content: "" },
    { role: "assistant", content: "Sorry, the refund was denied." },
  ];

  it("produces a redacted candidate with a path-level report and no original values", async () => {
    const messages = refundMessages();
    const before = structuredClone(messages);
    const result = transformCapturedSession({
      messages,
      finalOutput: "Sorry, the refund was denied. Contact dave@example.com",
      status: "failed",
      sessionId: "session-1",
      runId: "run-9",
      taskId: "refund-failure",
      incidentRef: "incident-314",
    });
    // Source transcript untouched.
    expect(messages).toEqual(before);
    const serialized = JSON.stringify({ task: result.task, atif: result.atif });
    for (const needle of ["url-secret-12345", "sk-nested-secret-123456", "nested-secret-7777", "dave@example.com", "system-secret-9999", "raw-call-9", "session-1"]) {
      expect(serialized, needle).not.toContain(needle);
    }
    const reportJson = JSON.stringify(result.redactionReport);
    for (const needle of ["url-secret-12345", "sk-nested-secret-123456", "dave@example.com"]) {
      expect(reportJson, needle).not.toContain(needle);
    }
    expect(result.redactionReport.count).toBeGreaterThan(0);
    expect(result.redactionReport.redactions).toContainEqual(
      expect.objectContaining({ kind: "secret-key" }),
    );
    expect(result.redactionReport.redactions.map((entry) => entry.path).join(" ")).toContain("arguments/auth/apiKey");
    // Synthetic ids are consistent across artifacts.
    expect(result.task.referenceSolution?.toolCalls?.[0]?.id).toBe("call-1");
    expect(result.atif.session_id).not.toBe("session-1");
    expect(result.atif.trajectory_id).toBe(result.sourceCaptureId);
    expect(result.task.description).toContain(result.sourceCaptureId);
    expect(result.task.description).toContain("incident-314");
    expect(result.incidentRef).toBe("incident-314");
    // Minimal turns: system dropped, empty assistant dropped.
    expect(result.task.referenceSolution?.transcript?.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    // Mock bindings by default, environment none.
    expect(result.task.environment).toEqual({ kind: "none" });
  });

  it("does not auto-approve an expected answer from the captured output", () => {
    const withoutExpected = transformCapturedSession({
      messages: refundMessages(),
      finalOutput: "Sorry, the refund was denied.",
      taskId: "no-expected",
    });
    expect(withoutExpected.task.graders.every((grader) => grader.type !== "text")).toBe(true);
    expect(withoutExpected.task.graders).toContainEqual(expect.objectContaining({ type: "tool_calls", name: "refund_create" }));

    const withExpected = transformCapturedSession({
      messages: refundMessages(),
      finalOutput: "Sorry, the refund was denied.",
      expected: "refund was denied",
      taskId: "with-expected",
    });
    expect(withExpected.task.graders.some((grader) => grader.type === "text")).toBe(true);
  });

  it("blocks missing input and unredactable attachments", () => {
    expect(() => transformCapturedSession({ messages: [], taskId: "x" })).toThrow(CaptureBlockedError);
    expect(() =>
      transformCapturedSession({
        messages: [{ role: "assistant", content: "hi" }],
        taskId: "x",
      }),
    ).toThrow(/no user turns/);
    expect(() =>
      transformCapturedSession({
        messages: [
          { role: "user", content: "see attachment", attachments: [{ filename: "scan.pdf", data: "data:application/pdf;base64,JVBERi0=" }] },
          { role: "assistant", content: "looked" },
        ],
        taskId: "x",
      }),
    ).toThrow(CaptureBlockedError);
    expect(() =>
      transformCapturedSession({
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
        taskId: "x",
      }),
    ).toThrow(/no assistant output or tool calls/);
  });

  it("flows lineage through captureFromTrial into saved files without leaking markers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-capture-ev18-"));
    const suitePath = join(dir, "suites", "captured.yaml");
    const result = await captureFromTrial({
      trial: trial(),
      suitePath,
      taskId: "lineage-refund",
      incidentRef: "incident-77",
    });
    expect(result.sourceCaptureId).toMatch(/^capture_/);
    expect(result.incidentRef).toBe("incident-77");
    expect(result.redactionReport.count).toBe(result.redactions);
    expect(result.redactionReport.redactions.length).toBeGreaterThan(0);
    const suiteFile = await readFile(suitePath, "utf8");
    const atifFile = await readFile(result.atifPath, "utf8");
    for (const needle of ["alice@example.com", "bob@example.com", "sk-abcdefghijklmnopqrstuvwxyz", "carol@example.com"]) {
      expect(suiteFile, needle).not.toContain(needle);
      expect(atifFile, needle).not.toContain(needle);
    }
    expect(suiteFile).toContain(result.sourceCaptureId);
  });
});
