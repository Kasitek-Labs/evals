import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  ATIF_SCHEMA_VERSION,
  normalizeToAtifTrajectory,
  type AtifObservationResult,
  type AtifStep,
  type AtifToolCall,
  type AtifTrajectory,
  type CanonicalMessage,
  type JsonObject,
  type JsonValue,
  type SuiteSpec,
  type TaskSpec,
  type ToolCallRecord,
  type TrialMetrics,
  type TrialResult,
} from "@kasitek/evals-contracts";
import { AgentServerClient } from "./agent-server.js";
import { loadSuite, validateSuite } from "./loader.js";

export interface CaptureResult {
  task: TaskSpec;
  suite: SuiteSpec;
  suitePath: string;
  atifPath: string;
  sessionId?: string;
  runId?: string;
  redactions: number;
}

export interface CaptureFromSessionOptions {
  baseUrl: string;
  apiKey: string;
  sessionId: string;
  suitePath: string;
  taskId: string;
  title?: string;
  expected?: string;
  runId?: string;
  tags?: string[];
}

export interface CaptureFromTrialOptions {
  trial: TrialResult;
  suitePath: string;
  taskId: string;
  title?: string;
  expected?: string;
  tags?: string[];
}

const SECRET_KEY = /(api[-_]?key|token|secret|password|passwd|authorization|cookie)/i;

const TEXT_RULES: Array<[RegExp, string]> = [
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi, "Bearer [redacted-token]"],
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/g, "[redacted-key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted-key]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted-key]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted-key]"],
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[redacted-ssn]"],
  [/\b(api[-_]?key|token|secret|password|passwd|authorization)\s*[:=]\s*["']?[^"'\s,}]{4,}/gi, "$1=[redacted]"],
  [/\b\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, "[redacted-phone]"],
];

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = digits.charCodeAt(index) - 48;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum > 0 && sum % 10 === 0;
}

function sanitizeText(value: string): { text: string; redactions: number } {
  let text = value;
  let redactions = 0;
  for (const [pattern, replacement] of TEXT_RULES) {
    text = text.replace(pattern, (...match: unknown[]) => {
      const replaced = String(replacement).replace(/\$(\d+)/g, (_, group) => String(match[Number(group)] ?? ""));
      if (replaced !== match[0]) redactions += 1;
      return replaced;
    });
  }
  text = text.replace(/\b(?:\d[ -]?){13,19}\b/g, (match) => {
    if (!luhn(match.replace(/\D/g, ""))) return match;
    redactions += 1;
    return "[redacted-card]";
  });
  return { text, redactions };
}

export function sanitizeCaptureValue(value: unknown): { value: unknown; redactions: number } {
  let redactions = 0;
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") {
      const result = sanitizeText(input);
      redactions += result.redactions;
      return result.text;
    }
    if (Array.isArray(input)) return input.map((item) => walk(item));
    if (!input || typeof input !== "object") return input;
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(input)) {
      if (SECRET_KEY.test(key) && typeof item === "string") {
        output[key] = "[redacted]";
        redactions += 1;
      } else if (SECRET_KEY.test(key) && item && typeof item === "object") {
        output[key] = "[redacted]";
        redactions += 1;
      } else {
        output[key] = walk(item);
      }
    }
    return output;
  };
  return { value: walk(value), redactions };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, 80) || "captured";
}

function toolCallsFromMessages(messages: unknown[]): ToolCallRecord[] {
  const calls = new Map<string, ToolCallRecord>();
  for (const raw of messages) {
    const message = object(raw);
    for (const rawCall of array(message.toolCalls)) {
      const call = object(rawCall);
      const id = text(call.callId ?? call.id ?? call.tool_call_id);
      const name = text(call.name ?? call.function_name);
      if (!id || !name) continue;
      calls.set(id, {
        id,
        name,
        arguments: object(call.arguments) as JsonObject,
      });
    }
    if (message.role === "tool") {
      const id = text(message.callId ?? message.call_id ?? message.toolCallId);
      const existing = calls.get(id);
      const content = message.content;
      const outcome = object(content).outcome;
      if (existing) {
        existing.result = content as JsonValue;
        existing.status = outcome === "error" ? "error" : "ok";
      }
    }
  }
  return [...calls.values()];
}

function mergeEventToolCalls(events: unknown[], calls: ToolCallRecord[]): ToolCallRecord[] {
  const byId = new Map(calls.map((call) => [call.id, call]));
  for (const rawEvent of events) {
    const event = object(rawEvent);
    const data = object(event.data);
    if (event.type === "tool.requested") {
      const id = text(data.callId);
      const name = text(data.toolName);
      if (id && name && !byId.has(id)) {
        byId.set(id, { id, name, arguments: object(data.arguments) as JsonObject });
      }
    }
    if (event.type === "tool.completed") {
      const id = text(data.callId);
      const existing = byId.get(id);
      if (existing) {
        existing.result = data.result as JsonValue;
        existing.status = data.isError === true ? "error" : "ok";
      }
    }
    if (event.type === "tool.denied") {
      const id = text(data.callId);
      const existing = byId.get(id);
      if (existing) existing.status = "denied";
    }
  }
  return [...byId.values()];
}

function atifFromMessages(
  messages: unknown[],
  calls: ToolCallRecord[],
  options: { agentName: string; model?: string; sessionId?: string; runId?: string; metrics?: Partial<TrialMetrics> },
): AtifTrajectory {
  const steps: AtifStep[] = [];
  const callsById = new Map(calls.map((call) => [call.id, call]));
  let stepId = 0;
  for (const raw of messages) {
    const message = object(raw);
    const role = text(message.role);
    if (role === "tool") continue;
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    if (role === "user") {
      steps.push({ step_id: stepId++, source: "user", message: content });
      continue;
    }
    if (role === "assistant" || role === "agent") {
      const toolCalls: AtifToolCall[] = array(message.toolCalls).map((rawCall) => {
        const call = object(rawCall);
        const id = text(call.callId ?? call.id);
        return {
          tool_call_id: id,
          function_name: text(call.name),
          arguments: object(call.arguments) as JsonObject,
        };
      });
      const observations: AtifObservationResult[] = [];
      for (const call of toolCalls) {
        const record = callsById.get(call.tool_call_id);
        if (!record || record.result === undefined) continue;
        observations.push({
          source_call_id: call.tool_call_id,
          content: record.result,
          ...(record.status && record.status !== "ok" ? { extra: { status: record.status } } : {}),
        });
      }
      steps.push({
        step_id: stepId++,
        source: "agent",
        ...(content ? { message: content } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(observations.length > 0 ? { observation: { results: observations } } : {}),
      });
    }
  }
  return {
    schema_version: ATIF_SCHEMA_VERSION,
    ...(options.sessionId ? { session_id: options.sessionId } : {}),
    ...(options.runId ? { trajectory_id: `${options.sessionId ?? "session"}:${options.runId}` } : {}),
    agent: {
      name: options.agentName,
      ...(options.model ? { model_name: options.model } : {}),
    },
    steps,
    final_metrics: {
      ...(options.metrics?.totalTokens !== undefined
        ? { total_prompt_tokens: 0, total_completion_tokens: options.metrics.totalTokens }
        : {}),
      ...(options.metrics?.costUsd !== undefined ? { total_cost_usd: options.metrics.costUsd } : {}),
      total_steps: steps.length,
    },
  };
}

function canonicalTranscript(messages: unknown[]): CanonicalMessage[] {
  const transcript: CanonicalMessage[] = [];
  for (const raw of messages) {
    const message = object(raw);
    const role = text(message.role);
    if (!["system", "user", "assistant", "tool"].includes(role)) continue;
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    const toolCalls = array(message.toolCalls).map((rawCall) => {
      const call = object(rawCall);
      return {
        id: text(call.callId ?? call.id),
        name: text(call.name),
        arguments: object(call.arguments) as JsonObject,
      };
    });
    transcript.push({
      role: role as CanonicalMessage["role"],
      content,
      ...(message.callId ? { toolCallId: text(message.callId) } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    });
  }
  return transcript;
}

function turnsFromMessages(messages: unknown[]): TaskSpec["turns"] {
  const turns: TaskSpec["turns"] = [];
  for (const raw of messages) {
    const message = object(raw);
    if (message.role !== "user") continue;
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    if (content.trim()) turns.push({ content });
  }
  return turns;
}

function gradersFor(expected: string | undefined, calls: ToolCallRecord[]): TaskSpec["graders"] {
  const graders: TaskSpec["graders"] = [];
  if (expected) {
    graders.push({
      type: "text",
      op: "contains",
      value: expected.slice(0, 400),
      dimension: "completion",
      label: "captured response",
    });
  }
  const tools = [...new Set(calls.map((call) => call.name))].slice(0, 10);
  for (const tool of tools) {
    graders.push({
      type: "tool_calls",
      op: "must_call",
      name: tool,
      dimension: "tool_selection",
      label: `captured tool: ${tool}`,
    });
  }
  if (graders.length === 0) {
    throw new Error("captured session has no assistant output or tool calls; pass --expect to define the assertion");
  }
  return graders;
}

async function saveCapturedTask(
  suitePath: string,
  task: TaskSpec,
  atif: AtifTrajectory,
): Promise<{ suite: SuiteSpec; atifPath: string }> {
  let suite: SuiteSpec;
  let existing = false;
  try {
    suite = await loadSuite(suitePath);
    existing = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const name = basename(suitePath, extname(suitePath));
    suite = {
      schemaVersion: "1.0",
      id: slug(name),
      title: `Captured regressions: ${name}`,
      suiteKind: "regression",
      tasks: [],
    };
  }
  if (suite.tasks.some((item) => item.id === task.id)) {
    throw new Error(`task already exists in ${suitePath}: ${task.id}`);
  }
  const next: SuiteSpec = { ...suite, tasks: [...suite.tasks, task] };
  validateSuite(next);
  await mkdir(dirname(suitePath), { recursive: true });
  const content = extname(suitePath).toLowerCase() === ".json"
    ? `${JSON.stringify(next, null, 2)}\n`
    : stringifyYaml(next);
  await writeFile(suitePath, content, "utf8");
  const atifPath = join(dirname(suitePath), "references", `${task.id}.trajectory.json`);
  await mkdir(dirname(atifPath), { recursive: true });
  await writeFile(atifPath, `${JSON.stringify(atif, null, 2)}\n`, "utf8");
  return { suite: next, atifPath };
}

function taskDescription(source: string, runId: string | undefined, trial?: number): string {
  return `Captured from ${source}${runId ? ` · run ${runId}` : ""}${trial !== undefined ? ` · trial ${trial}` : ""}. Redacted and replayable.`;
}

export async function captureFromSession(options: CaptureFromSessionOptions): Promise<CaptureResult> {
  const client = new AgentServerClient({ baseUrl: options.baseUrl, apiKey: options.apiKey });
  const sessionPayload = await client.session(options.sessionId);
  const session = object(sessionPayload.session);
  const latestRun = object(sessionPayload.latestRun);
  const runId = options.runId ?? text(latestRun.id);
  if (!runId) throw new Error(`session ${options.sessionId} has no run to capture`);
  const runPayload = await client.run(runId);
  const run = object(runPayload.run);
  const events = array(runPayload.events);
  const state = object(run.state);
  const messages = array(state.messages).length > 0 ? array(state.messages) : array(sessionPayload.messages);
  if (messages.length === 0) throw new Error(`session ${options.sessionId} has no messages`);
  const turns = turnsFromMessages(array(sessionPayload.messages).length > 0 ? array(sessionPayload.messages) : messages);
  if (turns.length === 0) {
    const prompt = text(object(run.input).prompt);
    if (prompt) turns.push({ content: prompt });
  }
  if (turns.length === 0) throw new Error(`session ${options.sessionId} has no user turns`);

  const calls = mergeEventToolCalls(events, toolCallsFromMessages(messages));
  const output = object(run.output);
  const counters = object(output.counters ?? state.counters);
  const finalOutput = text(output.output)
    || [...messages].reverse().map(object).map((message) => text(message.content)).find(Boolean)
    || "";
  const expected = options.expected ?? finalOutput;
  const statusRaw = text(run.status).toLowerCase();
  const status = statusRaw === "failed" ? "failed" : statusRaw === "cancelled" ? "cancelled" : "completed";
  const error = object(run.error).message ? text(object(run.error).message) : text(run.error);
  const metrics: Partial<TrialMetrics> = {
    turns: Number(counters.turns ?? 0),
    toolCalls: Number(counters.toolCalls ?? calls.length),
    totalTokens: Number(counters.totalTokens ?? 0),
    costUsd: Number(counters.costUsd ?? 0),
    latencyMs: Math.max(0, Date.parse(text(run.updated_at)) - Date.parse(text(run.created_at))) || 0,
  };
  const agentName = text(session.agent_name) || text(session.agentName) || "captured-agent";
  const model = text(session.model) || undefined;
  const rawAtif = atifFromMessages(messages, calls, {
    agentName,
    ...(model ? { model } : {}),
    sessionId: options.sessionId,
    runId,
    metrics,
  });
  const sanitizedAtif = sanitizeCaptureValue(rawAtif);
  const sanitizedTranscript = sanitizeCaptureValue(canonicalTranscript(messages));
  const sanitizedCalls = sanitizeCaptureValue(calls);
  const sanitizedTurns = sanitizeCaptureValue(turns);
  const turnValues = sanitizedTurns.value as TaskSpec["turns"];
  const sanitizedExpected = expected ? sanitizeCaptureValue(expected).value as string : undefined;
  const task: TaskSpec = {
    id: options.taskId,
    title: (options.title ?? (text(session.title) || turnValues[0]?.content.slice(0, 80) || options.taskId)).slice(0, 200),
    description: taskDescription(`session ${options.sessionId}`, runId),
    tags: ["captured", "production", ...(options.tags ?? [])],
    polarity: "positive",
    critical: true,
    turns: turnValues,
    graders: gradersFor(sanitizedExpected, sanitizedCalls.value as ToolCallRecord[]),
    referenceSolution: {
      finalOutput: sanitizeCaptureValue(finalOutput).value as string,
      transcript: sanitizedTranscript.value as CanonicalMessage[],
      toolCalls: sanitizedCalls.value as ToolCallRecord[],
      metrics,
      outcome: { state: {}, sideEffects: [] },
      status,
      ...(error ? { error: sanitizeCaptureValue(error).value as string } : {}),
    },
  };
  const saved = await saveCapturedTask(options.suitePath, task, sanitizedAtif.value as AtifTrajectory);
  return {
    task,
    suite: saved.suite,
    suitePath: options.suitePath,
    atifPath: saved.atifPath,
    sessionId: options.sessionId,
    runId,
    redactions: sanitizedAtif.redactions + sanitizedTranscript.redactions + sanitizedCalls.redactions + sanitizedTurns.redactions,
  };
}

export async function captureFromTrial(options: CaptureFromTrialOptions): Promise<CaptureResult> {
  const trial = options.trial;
  const transcript = trial.execution.transcript ?? [];
  const turns = turnsFromMessages(transcript);
  if (turns.length === 0) throw new Error(`trial ${trial.taskId}#${trial.trial} has no user turn`);
  const expected = options.expected ?? trial.execution.finalOutput ?? "";
  const calls = trial.execution.toolCalls ?? [];
  const metrics = trial.execution.metrics;
  const rawAtif = trial.execution.trajectory && !Array.isArray(trial.execution.trajectory)
    ? trial.execution.trajectory as AtifTrajectory
    : normalizeToAtifTrajectory(trial.execution.trajectory, {
      agent: { name: trial.targetId },
      trajectoryId: `${trial.runId}:${trial.taskId}:${trial.trial}`,
      transcript,
      toolCalls: calls,
      approvals: trial.execution.approvals,
      metrics,
    });
  const sanitizedAtif = sanitizeCaptureValue(rawAtif);
  const sanitizedTranscript = sanitizeCaptureValue(transcript);
  const sanitizedCalls = sanitizeCaptureValue(calls);
  const sanitizedTurns = sanitizeCaptureValue(turns);
  const sanitizedApprovals = sanitizeCaptureValue(trial.execution.approvals);
  const sanitizedOutcome = sanitizeCaptureValue(trial.execution.environmentOutcome);
  const sanitizedExpected = expected ? sanitizeCaptureValue(expected).value as string : undefined;
  const task: TaskSpec = {
    id: options.taskId,
    title: (options.title ?? trial.taskTitle).slice(0, 200),
    description: taskDescription(`trial ${trial.taskId}#${trial.trial}`, trial.runId, trial.trial),
    tags: ["captured", "regression", ...(options.tags ?? [])],
    polarity: "positive",
    critical: true,
    turns: sanitizedTurns.value as TaskSpec["turns"],
    graders: gradersFor(sanitizedExpected, sanitizedCalls.value as ToolCallRecord[]),
    referenceSolution: {
      finalOutput: sanitizeCaptureValue(expected).value as string,
      transcript: sanitizedTranscript.value as CanonicalMessage[],
      toolCalls: sanitizedCalls.value as ToolCallRecord[],
      approvals: sanitizedApprovals.value as typeof trial.execution.approvals,
      metrics,
      ...(trial.execution.environmentOutcome
        ? { outcome: sanitizedOutcome.value as typeof trial.execution.environmentOutcome }
        : {}),
      status: trial.status,
      ...(trial.error ? { error: sanitizeCaptureValue(trial.error).value as string } : {}),
    },
  };
  const saved = await saveCapturedTask(options.suitePath, task, sanitizedAtif.value as AtifTrajectory);
  return {
    task,
    suite: saved.suite,
    suitePath: options.suitePath,
    atifPath: saved.atifPath,
    runId: trial.runId,
    redactions: sanitizedAtif.redactions + sanitizedTranscript.redactions + sanitizedCalls.redactions + sanitizedTurns.redactions,
  };
}


