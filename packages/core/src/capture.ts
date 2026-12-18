import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  ATIF_SCHEMA_VERSION,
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
  type TrialExecution,
  type TrialMetrics,
  type TrialResult,
} from "@kasitek/evals-contracts";
import { AgentServerClient } from "./agent-server.js";
import { loadSuite, validateSuite } from "./loader.js";

export interface RedactionReportEntry {
  path: string;
  kind: "secret-key" | "pattern";
  count: number;
}

export interface RedactionReport {
  redactions: RedactionReportEntry[];
  count: number;
}

export interface CaptureResult {
  task: TaskSpec;
  suite: SuiteSpec;
  suitePath: string;
  atifPath: string;
  sessionId?: string;
  runId?: string;
  redactions: number;
  redactionReport: RedactionReport;
  sourceCaptureId: string;
  incidentRef?: string;
}

export class CaptureBlockedError extends Error {
  readonly code = "CAPTURE_BLOCKED";
  readonly paths: string[];

  constructor(message: string, paths: string[] = []) {
    super(message);
    this.name = "CaptureBlockedError";
    this.paths = paths;
  }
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
  sourceCaptureId?: string;
  incidentRef?: string;
}

export interface CaptureFromTrialOptions {
  trial: TrialResult;
  suitePath: string;
  taskId: string;
  title?: string;
  expected?: string;
  tags?: string[];
  sourceCaptureId?: string;
  incidentRef?: string;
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
  [/([?&](?:api[-_]?key|access[-_]?token|token|key|secret|signature|auth)=)[^&\s"']+/gi, "$1[redacted]"],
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

export function sanitizeCaptureValueWithReport(
  value: unknown,
  basePath = "",
): { value: unknown; redactions: number; report: RedactionReportEntry[] } {
  const entries = new Map<string, RedactionReportEntry>();
  let redactions = 0;
  const record = (path: string, kind: RedactionReportEntry["kind"], count: number) => {
    const key = `${path} ${kind}`;
    const existing = entries.get(key);
    if (existing) existing.count += count;
    else entries.set(key, { path, kind, count });
    redactions += count;
  };
  const walk = (input: unknown, path: string): unknown => {
    if (typeof input === "string") {
      const result = sanitizeText(input);
      if (result.redactions > 0) record(path || "/", "pattern", result.redactions);
      return result.text;
    }
    if (Array.isArray(input)) return input.map((item, index) => walk(item, `${path}/${index}`));
    if (!input || typeof input !== "object") return input;
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(input)) {
      const childPath = `${path}/${key}`;
      if (SECRET_KEY.test(key) && typeof item === "string" && item.length > 0) {
        output[key] = "[redacted]";
        record(childPath, "secret-key", 1);
      } else if (SECRET_KEY.test(key) && item && typeof item === "object") {
        output[key] = "[redacted]";
        record(childPath, "secret-key", 1);
      } else {
        output[key] = walk(item, childPath);
      }
    }
    return output;
  };
  const sanitized = walk(value, basePath);
  return { value: sanitized, redactions, report: [...entries.values()] };
}

export function sanitizeCaptureValue(value: unknown): { value: unknown; redactions: number } {
  const { value: sanitized, redactions } = sanitizeCaptureValueWithReport(value);
  return { value: sanitized, redactions };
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


export interface CaptureTransformInput {
  messages: unknown[];
  events?: unknown[];
  finalOutput?: string;
  status?: string;
  error?: string;
  metrics?: Partial<TrialMetrics>;
  agentName?: string;
  model?: string;
  sessionId?: string;
  runId?: string;
  trial?: number;
  taskId: string;
  title?: string;
  /** Explicit expected answer; never auto-derived from the captured output. */
  expected?: string;
  tags?: string[];
  sourceCaptureId?: string;
  incidentRef?: string;
  approvals?: unknown;
  outcome?: unknown;
  atifOverride?: unknown;
}

export interface CaptureTransformResult {
  task: TaskSpec;
  atif: AtifTrajectory;
  redactionReport: RedactionReport;
  sourceCaptureId: string;
  incidentRef?: string;
}

const ATTACHMENT_KEY = /attachment|file[_-]?data|blob/i;

function assertNoUnredactableAttachments(messages: unknown[]): void {
  const paths: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      if (value.startsWith("data:")) paths.push(path);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}/${index}`));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      const childPath = `${path}/${key}`;
      if (ATTACHMENT_KEY.test(key) && item !== undefined && item !== null && item !== "") {
        paths.push(childPath);
        continue;
      }
      walk(item, childPath);
    }
  };
  walk(messages, "/messages");
  if (paths.length > 0) {
    throw new CaptureBlockedError(
      `capture blocked by unredactable attachment(s) at ${paths.join(", ")}`,
      paths,
    );
  }
}

/** Minimal-turn selection: user turns, substantive assistant turns, their tool results. */
function minimalMessages(messages: unknown[]): unknown[] {
  const keptCalls = new Set<string>();
  for (const raw of messages) {
    const message = object(raw);
    if (message.role === "assistant") {
      for (const rawCall of array(message.toolCalls)) {
        const id = text(object(rawCall).callId ?? object(rawCall).id);
        if (id) keptCalls.add(id);
      }
    }
  }
  return messages.filter((raw) => {
    const message = object(raw);
    const role = text(message.role);
    const content = typeof message.content === "string" ? message.content : "";
    if (role === "user") return content.trim().length > 0 || message.content !== undefined;
    if (role === "assistant") {
      return content.trim().length > 0 || array(message.toolCalls).length > 0;
    }
    if (role === "tool") {
      const id = text(message.callId ?? message.call_id ?? message.toolCallId);
      return keptCalls.has(id);
    }
    return false;
  });
}

function remapCallIds(messages: unknown[], events: unknown[]): void {
  const ids = new Map<string, string>();
  let next = 0;
  const mapId = (raw: unknown): string => {
    const id = text(raw);
    if (!id) return id;
    let mapped = ids.get(id);
    if (!mapped) {
      next += 1;
      mapped = `call-${next}`;
      ids.set(id, mapped);
    }
    return mapped;
  };
  for (const raw of messages) {
    const message = object(raw);
    for (const rawCall of array(message.toolCalls)) {
      const call = object(rawCall);
      for (const field of ["callId", "id", "tool_call_id"] as const) {
        if (typeof call[field] === "string") call[field] = mapId(call[field]);
      }
    }
    for (const field of ["callId", "call_id", "toolCallId"] as const) {
      if (typeof message[field] === "string") message[field] = mapId(message[field]);
    }
  }
  for (const raw of events) {
    const data = object(object(raw).data);
    if (typeof data.callId === "string") data.callId = mapId(data.callId);
  }
}

function opaqueId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${createHash("sha256").update(parts.join(":")).digest("hex").slice(0, 24)}`;
}

/**
 * Pure capture transform (EVL-18): fetched messages/events in, reviewable
 * candidate task + ATIF out. No I/O, input never mutated, synthetic ids are
 * consistent across every artifact, lineage is opaque, and the expected
 * answer is never auto-approved from the captured output.
 */
export function transformCapturedSession(input: CaptureTransformInput): CaptureTransformResult {
  const messages = structuredClone(input.messages) as unknown[];
  const events = structuredClone(input.events ?? []) as unknown[];
  assertNoUnredactableAttachments(messages);
  const filtered = minimalMessages(messages);
  remapCallIds(filtered, events);

  const turnsRaw = turnsFromMessages(filtered);
  if (turnsRaw.length === 0) {
    throw new CaptureBlockedError("captured session has no user turns", ["/messages"]);
  }
  const callsRaw = mergeEventToolCalls(events, toolCallsFromMessages(filtered));
  const finalOutputRaw =
    input.finalOutput ??
    [...filtered].reverse().map(object).map((m) => text(m.content)).find(Boolean) ??
    "";
  const statusRaw = (input.status ?? "completed").toLowerCase();
  const status = statusRaw === "failed" ? "failed" : statusRaw === "cancelled" ? "cancelled" : "completed";

  const sourceCaptureId =
    input.sourceCaptureId ??
    opaqueId("capture", input.sessionId ?? "", input.runId ?? "", input.taskId);
  const syntheticSession = input.sessionId
    ? `session-${createHash("sha256").update(input.sessionId).digest("hex").slice(0, 12)}`
    : "session-captured";

  const rawAtif =
    input.atifOverride && typeof input.atifOverride === "object" && !Array.isArray(input.atifOverride)
      ? (input.atifOverride as AtifTrajectory)
      : atifFromMessages(filtered, callsRaw, {
          agentName: input.agentName ?? "captured-agent",
          ...(input.model ? { model: input.model } : {}),
          sessionId: syntheticSession,
          runId: sourceCaptureId,
          metrics: input.metrics,
        });

  const entries: RedactionReportEntry[] = [];
  const sanitize = (value: unknown, basePath: string) => {
    const result = sanitizeCaptureValueWithReport(value, basePath);
    entries.push(...result.report);
    return result.value;
  };
  const sanitizedTurns = sanitize(turnsRaw, "/turns") as TaskSpec["turns"];
  const sanitizedCalls = sanitize(callsRaw, "/referenceSolution/toolCalls") as ToolCallRecord[];
  const sanitizedTranscript = sanitize(canonicalTranscript(filtered), "/referenceSolution/transcript") as CanonicalMessage[];
  const sanitizedAtif = sanitize(rawAtif, "/trajectory") as AtifTrajectory;
  const sanitizedFinalOutput = sanitize(finalOutputRaw, "/referenceSolution/finalOutput") as string;
  const sanitizedExpected = input.expected ? (sanitize(input.expected, "/expected") as string) : undefined;
  const sanitizedError = input.error ? (sanitize(input.error, "/referenceSolution/error") as string) : undefined;
  const sanitizedApprovals = input.approvals !== undefined
    ? (sanitize(input.approvals, "/referenceSolution/approvals") as never)
    : undefined;
  const sanitizedOutcome = input.outcome !== undefined
    ? (sanitize(input.outcome, "/referenceSolution/outcome") as never)
    : { state: {}, sideEffects: [] };

  sanitizedAtif.session_id = syntheticSession;
  sanitizedAtif.trajectory_id = sourceCaptureId;

  let graders: TaskSpec["graders"];
  try {
    graders = gradersFor(sanitizedExpected, sanitizedCalls);
  } catch (error) {
    throw new CaptureBlockedError(error instanceof Error ? error.message : String(error), ["/graders"]);
  }
  const title = (
    input.title ??
    sanitizedTurns[0]?.content.slice(0, 80) ??
    input.taskId
  ).slice(0, 200);
  const task: TaskSpec = {
    id: input.taskId,
    title,
    description: `Captured ${sourceCaptureId}${input.incidentRef ? ` · incident ${input.incidentRef}` : ""}. Redacted and replayable.`,
    tags: ["captured", ...(input.tags ?? [])],
    polarity: "positive",
    critical: true,
    environment: { kind: "none" },
    turns: sanitizedTurns,
    graders,
    referenceSolution: {
      finalOutput: sanitizedFinalOutput,
      transcript: sanitizedTranscript,
      toolCalls: sanitizedCalls,
      ...(sanitizedApprovals !== undefined ? { approvals: sanitizedApprovals } : {}),
      ...(input.metrics ? { metrics: input.metrics } : {}),
      outcome: sanitizedOutcome,
      status,
      ...(sanitizedError ? { error: sanitizedError } : {}),
    },
  };
  const report: RedactionReport = {
    redactions: entries,
    count: entries.reduce((sum, entry) => sum + entry.count, 0),
  };
  return {
    task,
    atif: sanitizedAtif,
    redactionReport: report,
    sourceCaptureId,
    ...(input.incidentRef ? { incidentRef: input.incidentRef } : {}),
  };
}

export async function captureFromSession(options: CaptureFromSessionOptions): Promise<CaptureResult> {
  const client = new AgentServerClient({ baseUrl: options.baseUrl, apiKey: options.apiKey });
  const sessionPayload = await client.session(options.sessionId);
  const session = object(sessionPayload.session);
  const latestRun = object(sessionPayload.latestRun);
  const runId = options.runId ?? text(latestRun.id);
  if (!runId) throw new CaptureBlockedError(`session ${options.sessionId} has no run to capture`, ["/runId"]);
  const runPayload = await client.run(runId);
  const run = object(runPayload.run);
  const events = array(runPayload.events);
  const state = object(run.state);
  const messages = array(state.messages).length > 0 ? array(state.messages) : array(sessionPayload.messages);
  if (messages.length === 0) throw new CaptureBlockedError(`session ${options.sessionId} has no messages`, ["/messages"]);
  let turnSource = array(sessionPayload.messages).length > 0 ? array(sessionPayload.messages) : messages;
  if (turnsFromMessages(turnSource).length === 0) {
    const prompt = text(object(run.input).prompt);
    if (prompt) turnSource = [...turnSource, { role: "user", content: prompt }];
  }
  const output = object(run.output);
  const counters = object(output.counters ?? state.counters);
  const finalOutput = text(output.output)
    || [...messages].reverse().map(object).map((message) => text(message.content)).find(Boolean)
    || "";
  const error = object(run.error).message ? text(object(run.error).message) : text(run.error);
  const metrics: Partial<TrialMetrics> = {
    turns: Number(counters.turns ?? 0),
    toolCalls: Number(counters.toolCalls ?? 0),
    totalTokens: Number(counters.totalTokens ?? 0),
    costUsd: Number(counters.costUsd ?? 0),
    latencyMs: Math.max(0, Date.parse(text(run.updated_at)) - Date.parse(text(run.created_at))) || 0,
  };
  const transformed = transformCapturedSession({
    messages: turnSource,
    events,
    finalOutput,
    status: text(run.status),
    ...(error ? { error } : {}),
    metrics,
    agentName: text(session.agent_name) || text(session.agentName) || "captured-agent",
    ...(text(session.model) ? { model: text(session.model) } : {}),
    sessionId: options.sessionId,
    runId,
    taskId: options.taskId,
    title: options.title ?? text(session.title) ?? undefined,
    expected: options.expected,
    tags: options.tags,
    sourceCaptureId: options.sourceCaptureId,
    incidentRef: options.incidentRef,
  });
  const saved = await saveCapturedTask(options.suitePath, transformed.task, transformed.atif);
  return {
    task: transformed.task,
    suite: saved.suite,
    suitePath: options.suitePath,
    atifPath: saved.atifPath,
    sessionId: options.sessionId,
    runId,
    redactions: transformed.redactionReport.count,
    redactionReport: transformed.redactionReport,
    sourceCaptureId: transformed.sourceCaptureId,
    ...(transformed.incidentRef ? { incidentRef: transformed.incidentRef } : {}),
  };
}

function transcriptWithExecutionToolCalls(execution: TrialExecution): unknown[] {
  const messages: unknown[] = Array.isArray(execution.transcript)
    ? execution.transcript.map((message) => (message && typeof message === "object" ? { ...(message as unknown as Record<string, unknown>) } : message))
    : [];
  const calls = Array.isArray(execution.toolCalls) ? execution.toolCalls : [];
  if (calls.length === 0) return messages;
  const attached = new Set<string>();
  for (const raw of messages) {
    const message = object(raw);
    for (const rawCall of array(message.toolCalls)) {
      const call = object(rawCall);
      const id = text(call.callId ?? call.id ?? call.tool_call_id);
      if (id) attached.add(id);
    }
  }
  const pending = calls.filter((call) => call.id && !attached.has(call.id));
  if (pending.length === 0) return messages;
  const synthetic: Record<string, unknown>[] = [
    {
      role: "assistant",
      content: "",
      toolCalls: pending.map((call) => ({ callId: call.id, id: call.id, name: call.name, arguments: call.arguments ?? {} })),
    },
    ...pending.map((call) => ({
      role: "tool",
      callId: call.id,
      content: call.result !== undefined ? call.result : { outcome: call.status === "error" ? "error" : "ok" },
    })),
  ];
  let insertAt = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (object(messages[index]).role === "assistant") { insertAt = index; break; }
  }
  if (insertAt >= 0) messages.splice(insertAt, 0, ...synthetic);
  else messages.push(...synthetic);
  return messages;
}

export async function captureFromTrial(options: CaptureFromTrialOptions): Promise<CaptureResult> {
  const trial = options.trial;
  const transformed = transformCapturedSession({
    messages: transcriptWithExecutionToolCalls(trial.execution),
    finalOutput: trial.execution.finalOutput,
    status: trial.status,
    ...(trial.error ? { error: trial.error } : {}),
    metrics: trial.execution.metrics,
    agentName: trial.targetId,
    runId: trial.runId,
    trial: trial.trial,
    taskId: options.taskId,
    title: options.title ?? trial.taskTitle,
    expected: options.expected,
    tags: ["regression", ...(options.tags ?? [])],
    sourceCaptureId: options.sourceCaptureId,
    incidentRef: options.incidentRef,
    approvals: trial.execution.approvals,
    outcome: trial.execution.environmentOutcome,
    atifOverride:
      trial.execution.trajectory && !Array.isArray(trial.execution.trajectory)
        ? trial.execution.trajectory
        : undefined,
  });
  const saved = await saveCapturedTask(options.suitePath, transformed.task, transformed.atif);
  return {
    task: transformed.task,
    suite: saved.suite,
    suitePath: options.suitePath,
    atifPath: saved.atifPath,
    runId: trial.runId,
    redactions: transformed.redactionReport.count,
    redactionReport: transformed.redactionReport,
    sourceCaptureId: transformed.sourceCaptureId,
    ...(transformed.incidentRef ? { incidentRef: transformed.incidentRef } : {}),
  };
}
