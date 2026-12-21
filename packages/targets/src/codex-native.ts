import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  buildAtifV2EvidenceFromSession,
  type AtifV2BuildActionInput,
  type AtifV2BuildSessionInput,
  type AtifV2BuildStepInput,
  type AtifV2CoverageState,
  type AtifV2Evidence,
  type ApprovalRecord,
  type CanonicalMessage,
  type JsonObject,
  type JsonValue,
  type TaskSpec,
  type ToolCallRecord,
  type TrialExecution,
  type TrialMetrics,
} from "@kasitek/evals-contracts";
import {
  IDENTITY_REDACTION,
  type NativeParserRedaction,
} from "./opencode-native.js";

export const CODEX_NATIVE_PARSER_VERSION = "1.0.0" as const;

export interface CodexRolloutFile {
  relativePath: string;
  text: string;
}

export interface CodexArtifactSnapshot {
  capturedAt: string;
  files: Record<string, { lineCount: number; sha256: string }>;
  warnings: string[];
}

export interface CodexParseOptions {
  task: TaskSpec;
  version?: string;
  modelName?: string;
  capturedAt?: string;
  durationMs?: number;
  baseline?: CodexArtifactSnapshot;
  redaction?: NativeParserRedaction;
  sessionIdFallback?: string;
}

export interface CodexNativeParseResult {
  finalOutput: string;
  transcript: CanonicalMessage[];
  toolCalls: ToolCallRecord[];
  approvals: ApprovalRecord[];
  metrics: TrialMetrics;
  errors: string[];
  warnings: string[];
  coverage: Record<string, AtifV2CoverageState>;
  session: AtifV2BuildSessionInput;
  sessionId: string;
  modelCalls: number;
  childSessions: number;
  resumed: boolean;
  truncatedLines: number;
  parserVersion: typeof CODEX_NATIVE_PARSER_VERSION;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function splitContentLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function jsonValue(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" || typeof value === "boolean" || value === null) return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

function jsonObject(value: unknown): JsonObject {
  if (isRecord(value)) {
    const redacted = jsonValue(value);
    return isRecord(redacted) ? (redacted as JsonObject) : {};
  }
  if (value === undefined || value === null) return {};
  return { value: jsonValue(value) ?? "" };
}

async function walkRolloutFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (dir: string, depth = 0) => {
    if (depth > 8) return;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name === "." || entry.name === "..") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
    }
  };
  await visit(root);
  return out.sort();
}

export async function snapshotCodexSessions(sessionsDir: string): Promise<CodexArtifactSnapshot> {
  const warnings: string[] = [];
  const files: CodexArtifactSnapshot["files"] = {};
  for (const path of await walkRolloutFiles(sessionsDir)) {
    const relativePath = relative(sessionsDir, path).split(sep).join("/");
    let text: string;
    try {
      const stats = await readFile(path, "utf8");
      text = stats;
    } catch {
      warnings.push(`could not snapshot Codex rollout ${relativePath}`);
      continue;
    }
    const lines = splitContentLines(text);
    files[relativePath] = {
      lineCount: lines.length,
      sha256: sha256Text(lines.join("\n")),
    };
  }
  return { capturedAt: new Date().toISOString(), files, warnings };
}

export async function collectCodexRolloutFiles(sessionsDir: string): Promise<{
  files: CodexRolloutFile[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const files: CodexRolloutFile[] = [];
  let totalBytes = 0;
  const MAX_FILES = 100;
  const MAX_BYTES = 32 * 1024 * 1024;
  for (const path of await walkRolloutFiles(sessionsDir)) {
    if (files.length >= MAX_FILES) {
      warnings.push(`Codex rollout collection bounded at ${MAX_FILES} files`);
      break;
    }
    const relativePath = relative(sessionsDir, path).split(sep).join("/");
    try {
      const text = await readFile(path, "utf8");
      totalBytes += Buffer.byteLength(text, "utf8");
      if (totalBytes > MAX_BYTES) {
        warnings.push(`Codex rollout collection bounded at ${MAX_BYTES} bytes; later files skipped`);
        break;
      }
      files.push({ relativePath, text });
    } catch {
      warnings.push(`could not read Codex rollout ${relativePath}`);
    }
  }
  return { files, warnings };
}

interface RawEvent {
  line: number;
  ordinal?: number;
  type: string;
  payload: Record<string, unknown>;
  timestamp?: string;
  isNew: boolean;
}

interface UsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

interface RolloutDescriptor {
  relativePath: string;
  threadId: string;
  hasSessionMeta: boolean;
  parentThreadId?: string;
  agentPath?: string;
  agentNickname?: string;
  agentVersion?: string;
  modelProvider?: string;
  events: RawEvent[];
  newEvents: RawEvent[];
  allLines: string[];
  baselineLineCount: number;
  baselinePrefixMatched: boolean;
  malformedLines: Array<{ line: number; message: string }>;
  lastTotalUsage?: UsageTotals;
  lastTotalCost?: number;
  lastCostSource?: string;
  truncatedFinalLine: boolean;
  warnedTypes: Set<string>;
}

function parseUsage(value: unknown): UsageTotals | undefined {
  if (!isRecord(value)) return undefined;
  const input = asNumber(value.input_tokens);
  const output = asNumber(value.output_tokens);
  const cacheRead = asNumber(value.cached_input_tokens ?? value.cache_read_input_tokens);
  const cacheWrite = asNumber(value.cache_write_input_tokens);
  const reasoning = asNumber(value.reasoning_output_tokens);
  const total = asNumber(value.total_tokens);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    reasoning === undefined &&
    total === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
  };
}

function usageToStepMetrics(
  usage: UsageTotals,
  extras: {
    costUsd?: number;
    costSource?: string;
    durationMs?: number;
    timeToFirstTokenMs?: number;
    responseId?: string;
  } = {},
): NonNullable<AtifV2BuildStepInput["metrics"]> {
  // OpenAI Responses usage is inclusive: input_tokens includes cached input
  // tokens and output_tokens includes reasoning tokens.
  return {
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    ...(extras.costUsd !== undefined ? { costUsd: extras.costUsd } : {}),
    ...(extras.costSource ? { costSource: extras.costSource } : {}),
    ...(extras.durationMs !== undefined ? { durationMs: extras.durationMs } : {}),
    ...(extras.timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs: extras.timeToFirstTokenMs } : {}),
    ...(extras.responseId ? { responseId: extras.responseId } : {}),
  };
}

function parseRolloutFile(
  file: CodexRolloutFile,
  baseline?: CodexArtifactSnapshot["files"][string],
  baselineEnabled = true,
): RolloutDescriptor {
  const lines = splitContentLines(file.text);
  let baselineLineCount = 0;
  let baselinePrefixMatched = false;
  if (baseline && baselineEnabled) {
    baselineLineCount = baseline.lineCount;
    baselinePrefixMatched =
      lines.length >= baseline.lineCount &&
      sha256Text(lines.slice(0, baseline.lineCount).join("\n")) === baseline.sha256;
  }
  const events: RawEvent[] = [];
  const malformedLines: Array<{ line: number; message: string }> = [];
  let truncatedFinalLine = false;
  let threadId = file.relativePath.replace(/\.jsonl$/i, "");
  let hasSessionMeta = false;
  let parentThreadId: string | undefined;
  let agentPath: string | undefined;
  let agentNickname: string | undefined;
  let agentVersion: string | undefined;
  let modelProvider: string | undefined;
  let lastTotalUsage: UsageTotals | undefined;
  let lastTotalCost: number | undefined;
  let lastCostSource: string | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!.trim();
    if (!raw) continue;
    const line = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if (index === lines.length - 1) truncatedFinalLine = true;
      malformedLines.push({
        line,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!isRecord(parsed)) {
      malformedLines.push({ line, message: "rollout line is not an object" });
      continue;
    }
    const type = asString(parsed.type) ?? "unknown";
    const payload = isRecord(parsed.payload) ? parsed.payload : {};
    const timestamp = asString(parsed.timestamp);
    const isNew = !baselineEnabled || !baseline || !baselinePrefixMatched || line > baseline.lineCount;
    if (type === "session_meta") {
      const payloadThreadId = asString(payload.id) ?? asString(payload.session_id) ?? asString(payload.thread_id);
      if (payloadThreadId) {
        threadId = payloadThreadId;
        hasSessionMeta = true;
      }
      agentVersion = asString(payload.cli_version) ?? agentVersion;
      modelProvider = asString(payload.model_provider) ?? modelProvider;
      const source = isRecord(payload.source) ? payload.source : undefined;
      const subagent = source && isRecord(source.subagent) ? source.subagent : undefined;
      const spawn = subagent && isRecord(subagent.thread_spawn) ? subagent.thread_spawn : undefined;
      const parent = payload.parent_thread_id ?? spawn?.parent_thread_id ?? payload.parent_id;
      if (typeof parent === "string" && parent) parentThreadId = parent;
      const path = spawn?.agent_path ?? payload.agent_path;
      if (typeof path === "string" && path) agentPath = path;
      const nickname = spawn?.agent_nickname ?? payload.agent_nickname;
      if (typeof nickname === "string" && nickname) agentNickname = nickname;
    }
    if (type === "event_msg" && payload.type === "token_count" && isRecord(payload.info)) {
      const totalUsage = parseUsage(payload.info.total_token_usage);
      if (totalUsage) lastTotalUsage = totalUsage;
      const explicitCost =
        asNumber(payload.info.total_cost) ?? asNumber(payload.info.cost_usd) ?? asNumber(payload.info.total_cost_usd);
      if (explicitCost !== undefined) lastTotalCost = explicitCost;
      const costSource = asString(payload.info.cost_source ?? payload.info.costSource);
      if (costSource) lastCostSource = costSource;
    }
    if (type === "token_usage_record") {
      const threadUsage = parseUsage(payload.thread_token_usage);
      if (threadUsage) lastTotalUsage = threadUsage;
      const cost = asNumber(payload.total_cost) ?? asNumber(payload.cost_usd) ?? asNumber(payload.cost);
      if (cost !== undefined) lastTotalCost = cost;
      const costSource = asString(payload.cost_source ?? payload.costSource);
      if (costSource) lastCostSource = costSource;
    }
    events.push({
      line,
      ...(asNumber(parsed.ordinal) !== undefined ? { ordinal: parsed.ordinal as number } : {}),
      type,
      payload,
      ...(timestamp ? { timestamp } : {}),
      isNew,
    });
  }
  const newEvents = events.filter((event) => event.isNew);
  return {
    relativePath: file.relativePath,
    threadId,
    hasSessionMeta,
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(agentPath ? { agentPath } : {}),
    ...(agentNickname ? { agentNickname } : {}),
    ...(agentVersion ? { agentVersion } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    events,
    newEvents,
    allLines: lines,
    baselineLineCount,
    baselinePrefixMatched,
    malformedLines,
    ...(lastTotalUsage ? { lastTotalUsage } : {}),
    ...(lastTotalCost !== undefined ? { lastTotalCost } : {}),
    ...(lastCostSource ? { lastCostSource } : {}),
    truncatedFinalLine,
    warnedTypes: new Set<string>(),
  };
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part)) return "";
      return asString(part.text) ?? "";
    })
    .filter(Boolean)
    .join("\n");
}

function parseToolArguments(
  raw: unknown,
  redaction: NativeParserRedaction,
): { arguments: JsonObject; rawArguments?: string } {
  if (typeof raw === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const redacted = redaction.redactText(raw);
      return { arguments: { input: redacted }, rawArguments: redacted };
    }
    const value = redaction.redactJson(jsonObject(parsed)) as JsonObject;
    return {
      arguments: value,
      ...(raw.length <= 4_000 && raw.includes("{") ? { rawArguments: redaction.redactText(raw) } : {}),
    };
  }
  const value = redaction.redactJson(jsonObject(raw)) as JsonObject;
  return { arguments: value };
}

function parseToolOutput(
  raw: unknown,
  redaction: NativeParserRedaction,
): { output?: JsonValue; metadata?: JsonObject; error?: string } {
  if (raw === undefined || raw === null) return {};
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { output: redaction.redactText(raw) };
    }
  }
  if (Array.isArray(parsed)) {
    const allContentBlocks = parsed.every(
      (entry) => isRecord(entry) && typeof entry.type === "string" && (typeof entry.text === "string" || entry.type === "input_image" || entry.type === "image"),
    );
    if (allContentBlocks) {
      const texts = parsed
        .map((entry) => (isRecord(entry) && typeof entry.text === "string" ? redaction.redactText(entry.text) : ""))
        .filter(Boolean);
      return { output: texts.join("\n") };
    }
    return { output: jsonValue(redaction.redactJson(parsed)) };
  }
  if (isRecord(parsed)) {
    const nestedOutput = parsed.output;
    const metadata = isRecord(parsed.metadata)
      ? (redaction.redactJson(parsed.metadata) as JsonObject)
      : undefined;
    const error = asString(parsed.error) ?? asString(metadata?.error) ?? asString(metadata?.stderr);
    if (nestedOutput !== undefined) {
      if (typeof nestedOutput === "string") {
        return {
          output: redaction.redactText(nestedOutput),
          ...(metadata ? { metadata } : {}),
          ...(error ? { error: redaction.redactText(error) } : {}),
        };
      }
      const extracted = parseToolOutput(nestedOutput, redaction);
      return { ...extracted, ...(metadata ? { metadata } : {}), ...(error ? { error: redaction.redactText(error) } : {}) };
    }
    const redacted = jsonValue(redaction.redactJson(parsed));
    const textValue =
      typeof redacted === "string"
        ? redacted
        : isRecord(redacted) && typeof redacted.error === "string"
          ? redacted.error
          : undefined;
    return {
      ...(redacted !== undefined ? { output: redacted } : {}),
      ...(metadata ? { metadata } : {}),
      ...(textValue ? { error: redaction.redactText(textValue) } : {}),
    };
  }
  return { output: jsonValue(redaction.redactJson(parsed)) };
}

function usageDelta(
  after: UsageTotals | undefined,
  before: UsageTotals | undefined,
): UsageTotals | undefined {
  if (!after) return undefined;
  const fields: Array<keyof UsageTotals> = [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
    "totalTokens",
  ];
  const result: UsageTotals = {};
  let any = false;
  for (const field of fields) {
    const current = after[field];
    const prior = before?.[field];
    if (current === undefined) continue;
    if (prior !== undefined && current < prior) return undefined;
    const value = prior !== undefined ? current - prior : current;
    if (value !== undefined) {
      result[field] = value;
      any = true;
    }
  }
  return any ? result : undefined;
}

interface AgentCallState {
  apiCallId: string;
  timestamp?: string;
  modelName?: string;
  modelProvider?: string;
  responseId?: string;
  textParts: string[];
  reasoningParts: string[];
  actions: AtifV2BuildActionInput[];
  metrics?: AtifV2BuildStepInput["metrics"];
  sawModelOutput: boolean;
  metricsAttached: boolean;
  closed: boolean;
  compacted?: boolean;
  extensions: Record<string, Record<string, unknown>>;
}

/**
 * Parse native Codex rollout JSONL files (plus optional pre-run snapshot) into
 * normalized execution fields and ATIF v2 evidence. Counts actual model API
 * calls from model output boundaries/usage records, never from transport/log
 * events; resumed-session history is excluded using the snapshot cursor.
 */
export function parseCodexRolloutFiles(
  files: readonly CodexRolloutFile[],
  options: CodexParseOptions,
): CodexNativeParseResult {
  const redaction = options.redaction ?? IDENTITY_REDACTION;
  const warnings: string[] = [];
  const errors: string[] = [];
  const createdTime = options.capturedAt ?? new Date().toISOString();
  const baselineFiles = options.baseline?.files;
  const descriptors = files.map((file) =>
    parseRolloutFile(file, baselineFiles?.[file.relativePath]),
  );
  if (descriptors.length === 0) {
    warnings.push("no native Codex rollout session files were found");
  }
  let resumed = false;
  let baselineAttributionUnreliable = false;
  for (const descriptor of descriptors) {
    if (descriptor.malformedLines.length > 0) {
      const lines = descriptor.malformedLines.slice(0, 3).map((entry) => entry.line).join(", ");
      warnings.push(
        `${descriptor.relativePath}: ignored ${descriptor.malformedLines.length} malformed JSONL line(s) (${lines})${descriptor.truncatedFinalLine ? "; trailing line appears interrupted" : ""}`,
      );
    }
    if (descriptor.threadId && descriptor.baselineLineCount > 0) resumed = true;
    if (descriptor.baselineLineCount > 0 && !descriptor.baselinePrefixMatched) {
      baselineAttributionUnreliable = true;
      warnings.push(
        `${descriptor.relativePath}: rollout prefix changed since pre-run snapshot; resumed session attribution is unknown`,
      );
    }
  }
  const byThread = new Map<string, RolloutDescriptor>();
  for (const descriptor of descriptors) {
    const existing = byThread.get(descriptor.threadId);
    if (!existing || (descriptor.hasSessionMeta && !existing.hasSessionMeta)) {
      byThread.set(descriptor.threadId, descriptor);
    }
  }
  const roots = [...byThread.values()].filter(
    (descriptor) => !descriptor.parentThreadId || !byThread.has(descriptor.parentThreadId),
  );
  const root =
    roots.sort((a, b) => {
      if (a.hasSessionMeta !== b.hasSessionMeta) return a.hasSessionMeta ? -1 : 1;
      const aCount = a.newEvents.length;
      const bCount = b.newEvents.length;
      if (aCount !== bCount) return bCount - aCount;
      return a.relativePath.localeCompare(b.relativePath);
    })[0] ?? descriptors[0];
  const childrenByParent = new Map<string, RolloutDescriptor[]>();
  for (const descriptor of byThread.values()) {
    if (!descriptor.parentThreadId) continue;
    const list = childrenByParent.get(descriptor.parentThreadId) ?? [];
    list.push(descriptor);
    childrenByParent.set(descriptor.parentThreadId, list);
  }
  if (roots.length > 1) {
    warnings.push(
      `multiple Codex root rollouts found; selected ${root?.relativePath ?? "(none)"} and ignored ${roots.length - 1} unrelated root(s)`,
    );
  }

  interface ConvertedSession {
    steps: AtifV2BuildStepInput[];
    transcript: CanonicalMessage[];
    toolCalls: ToolCallRecord[];
    errors: string[];
    warnings: string[];
    calls: number;
    callsWithMetrics: number;
    sawModelOutput: boolean;
    childSteps: AtifV2BuildStepInput[];
  }

  const convertSession = (
    descriptor: RolloutDescriptor,
    context: { child: boolean; parentThreadId?: string },
  ): ConvertedSession => {
    const sessionWarnings: string[] = [];
    const sessionErrors: string[] = [];
    const steps: Array<AtifV2BuildStepInput | { __call: string }> = [];
    const calls = new Map<string, AgentCallState>();
    const callOrder: string[] = [];
    const actionCallById = new Map<string, { callId: string; action: AtifV2BuildActionInput; toolRecord: ToolCallRecord }>();
    const actionOrder: string[] = [];
    let currentCallId: string | undefined;
    let apiCallCounter = 0;
    let pendingReasoning: string | undefined;
    let activeModel = options.modelName;
    let activeProvider = descriptor.modelProvider;
    let pendingCompaction = false;
    let toolOrder = 0;
    let sawUserMessage = false;
    let statusAborted = false;
    let lastKnownTotal = descriptor.lastTotalUsage;
    let callsWithMetrics = 0;
    let transcript: CanonicalMessage[] = [];
    const userMessages: CanonicalMessage[] = [];

    const historyStart = (() => {
      const meta = descriptor.events.find((event) => event.type === "session_meta");
      const value = meta?.payload.subagent_history_start_ordinal ?? meta?.payload.history_start_ordinal;
      return asNumber(value);
    })();

    const relevantEvents = descriptor.events.filter((event) => {
      if (context.child) {
        if (historyStart !== undefined && event.ordinal !== undefined && event.ordinal < historyStart) {
          return event.type === "session_meta";
        }
        return event.isNew;
      }
      return event.type === "session_meta" || event.isNew;
    });

    const nextApiCallId = () => {
      apiCallCounter += 1;
      return `api_call_${apiCallCounter}`;
    };
    const ensureCall = (timestamp?: string): AgentCallState => {
      if (!currentCallId) {
        currentCallId = nextApiCallId();
        callOrder.push(currentCallId);
        const call: AgentCallState = {
          apiCallId: currentCallId,
          ...(timestamp ? { timestamp } : {}),
          ...(activeModel ? { modelName: activeModel } : {}),
          ...(activeProvider ? { modelProvider: activeProvider } : {}),
          textParts: [],
          reasoningParts: [],
          actions: [],
          sawModelOutput: false,
          metricsAttached: false,
          closed: false,
          ...(pendingCompaction ? { compacted: true } : {}),
          extensions: {
            "com.kasitek.evals.codex": {
              parserVersion: CODEX_NATIVE_PARSER_VERSION,
              ...(descriptor.hasSessionMeta ? { threadId: descriptor.threadId } : {}),
              ...(pendingCompaction ? { compacted: true } : {}),
            },
          },
        };
        calls.set(currentCallId, call);
        steps.push({ __call: currentCallId });
        pendingCompaction = false;
      }
      return calls.get(currentCallId)!;
    };
    const markModelOutput = (timestamp?: string): AgentCallState => {
      const call = ensureCall(timestamp);
      call.sawModelOutput = true;
      if (!call.modelName && activeModel) call.modelName = activeModel;
      if (!call.modelProvider && activeProvider) call.modelProvider = activeProvider;
      if (!call.timestamp && timestamp) call.timestamp = timestamp;
      return call;
    };
    const attachMetrics = (call: AgentCallState, usage: UsageTotals, extra: { responseId?: string; model?: string } = {}) => {
      if (call.metricsAttached) return;
      call.metrics = usageToStepMetrics(usage, {
        ...(extra.responseId ? { responseId: extra.responseId } : {}),
      });
      if (extra.responseId) call.responseId = extra.responseId;
      if (extra.model) call.modelName = extra.model;
      call.metricsAttached = true;
      callsWithMetrics += 1;
    };
    const closeCurrentCall = () => {
      if (currentCallId) {
        const call = calls.get(currentCallId);
        if (call) call.closed = true;
      }
      currentCallId = undefined;
    };
    const markUnknownType = (scope: string, type: string) => {
      if (descriptor.warnedTypes.has(`${scope}:${type}`)) return;
      descriptor.warnedTypes.add(`${scope}:${type}`);
      sessionWarnings.push(`unrecognized Codex ${scope} type "${type}" ignored for trace coverage`);
    };

    for (const event of relevantEvents) {
      if (event.type === "session_meta") continue;
      if (event.type === "turn_context") {
        const model = asString(event.payload.model);
        if (model) activeModel = model;
        const provider = asString(event.payload.model_provider);
        if (provider) activeProvider = provider;
        continue;
      }
      if (event.type === "compacted") {
        pendingCompaction = true;
        sessionWarnings.push("Codex context compaction observed; compacted history is not re-counted as model calls");
        continue;
      }
      if (event.type === "world_state") continue;
      if (event.type === "token_usage_record") {
        const usage = parseUsage(event.payload.usage);
        const responseId = asString(event.payload.response_id);
        const model = asString(event.payload.model);
        if (usage) lastKnownTotal = parseUsage(event.payload.thread_token_usage) ?? lastKnownTotal;
        if (currentCallId) {
          const call = calls.get(currentCallId)!;
          if (call.sawModelOutput && usage) {
            attachMetrics(call, usage, {
              ...(responseId ? { responseId } : {}),
              ...(model ? { model } : {}),
            });
          } else if (call.sawModelOutput) {
            sessionWarnings.push("token_usage_record missing usage payload for a model call");
          }
          closeCurrentCall();
        } else if (usage) {
          // A usage record can arrive slightly after non-model events; keep totals.
          lastKnownTotal = parseUsage(event.payload.thread_token_usage) ?? lastKnownTotal;
        }
        continue;
      }
      if (event.type === "inter_agent_communication_metadata") continue;
      if (event.type === "event_msg") {
        const payloadType = asString(event.payload.type) ?? "";
        if (payloadType === "token_count") {
          const info = isRecord(event.payload.info) ? event.payload.info : {};
          const total = parseUsage(info.total_token_usage);
          if (total) lastKnownTotal = total;
          const lastUsage = parseUsage(info.last_token_usage);
          if (currentCallId) {
            const call = calls.get(currentCallId)!;
            if (call.sawModelOutput && !call.metricsAttached) {
              if (lastUsage) attachMetrics(call, lastUsage, {
                ...(asString(event.payload.response_id) ? { responseId: asString(event.payload.response_id) } : {}),
              });
              else sessionWarnings.push("token_count missing last_token_usage for a model call");
              closeCurrentCall();
            } else if (call.sawModelOutput && call.metricsAttached) {
              closeCurrentCall();
            }
          }
          continue;
        }
        if (payloadType === "task_started" || payloadType === "turn_started" || payloadType === "thread_settings_applied") continue;
        if (payloadType === "task_complete" || payloadType === "turn_complete") {
          closeCurrentCall();
          continue;
        }
        if (payloadType === "turn_aborted") {
          statusAborted = true;
          sessionWarnings.push("Codex turn_aborted event observed; interruption recorded as partial evidence");
          closeCurrentCall();
          continue;
        }
        if (payloadType === "error" || payloadType === "stream_error") {
          const message = asString(event.payload.message) ?? asString(event.payload.error) ?? "Codex stream error";
          sessionErrors.push(redaction.redactText(message));
          continue;
        }
        if (payloadType === "item_completed" || payloadType === "agent_message" || payloadType === "user_message") continue;
        continue;
      }
      if (event.type !== "response_item") {
        markUnknownType("rollout event", event.type);
        continue;
      }
      const payload = event.payload;
      const payloadType = asString(payload.type) ?? "";
      if (payloadType === "reasoning") {
        const summary = payload.summary;
        if (Array.isArray(summary) && summary.length > 0) {
          const texts = summary
            .map((entry) => (typeof entry === "string" ? entry : isRecord(entry) ? asString(entry.text) : undefined))
            .filter((entry): entry is string => Boolean(entry));
          if (texts.length > 0) pendingReasoning = redaction.redactText(texts.join("\n"));
        }
        // encrypted_content is intentionally not stored or required.
        continue;
      }
      if (payloadType === "message") {
        const role = asString(payload.role) ?? "user";
        const text = redaction.redactText(extractMessageText(payload.content));
        if (!text) continue;
        if (role === "assistant") {
          const call = markModelOutput(event.timestamp);
          call.textParts.push(text);
          if (pendingReasoning) {
            call.reasoningParts.push(pendingReasoning);
            pendingReasoning = undefined;
          }
        } else if (role === "user") {
          const step: AtifV2BuildStepInput = {
            source: "user",
            timestamp: event.timestamp ?? createdTime,
            text,
          };
          steps.push(step);
          userMessages.push({ role: "user", content: text });
          sawUserMessage = true;
        }
        // developer/system prompt catalogs are intentionally omitted from trace steps.
        continue;
      }
      if (payloadType === "function_call" || payloadType === "custom_tool_call") {
        const callId =
          asString(payload.call_id) ??
          asString(payload.id) ??
          `codex-${apiCallCounter + 1}-call-${toolOrder}`;
        const name = asString(payload.name) ?? "tool";
        const rawArguments = payloadType === "custom_tool_call" ? payload.input : payload.arguments;
        const { arguments: args, rawArguments: redactedRawArguments } = parseToolArguments(rawArguments, redaction);
        const namespace = asString(payload.namespace);
        const status = asString(payload.status);
        const errored = status === "error" || status === "failed";
        const call = markModelOutput(event.timestamp);
        if (pendingReasoning) {
          call.reasoningParts.push(pendingReasoning);
          pendingReasoning = undefined;
        }
        const action: AtifV2BuildActionInput = {
          actionId: callId,
          name,
          arguments: args,
          type: "tool",
          ...(event.timestamp ? { startTime: event.timestamp } : {}),
          ...(errored
            ? { errored: true, error: { code: "CODEX_TOOL_CALL_FAILED", message: `Codex reported status ${status}` } }
            : {}),
          extensions: {
            "com.kasitek.evals.codex": {
              itemType: payloadType,
              ...(namespace ? { namespace } : {}),
              ...(status ? { status } : {}),
              ...(redactedRawArguments ? { rawArguments: redactedRawArguments } : {}),
              ...(descriptor.threadId ? { threadId: descriptor.threadId } : {}),
            },
          },
        };
        call.actions.push(action);
        toolOrder += 1;
        const toolRecord: ToolCallRecord = {
          id: callId,
          name,
          arguments: args,
          status: errored ? "error" : "pending",
        };
        actionCallById.set(callId, { callId: call.apiCallId, action, toolRecord });
        actionOrder.push(callId);
        continue;
      }
      if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
        const callId = asString(payload.call_id) ?? asString(payload.id) ?? "";
        const parsedOutput = parseToolOutput(payload.output, redaction);
        const existing = callId ? actionCallById.get(callId) : undefined;
        if (!existing) {
          const call = ensureCall(event.timestamp);
          const orphanId = callId || `codex-${call.apiCallId}-orphan-tool-${toolOrder}`;
          const action: AtifV2BuildActionInput = {
            actionId: orphanId,
            name: "tool_output",
            arguments: {},
            type: "tool",
            ...(parsedOutput.output !== undefined ? { output: parsedOutput.output } : {}),
            ...(parsedOutput.error
              ? { errored: true, error: { code: "CODEX_TOOL_ERROR", message: parsedOutput.error } }
              : { errored: false }),
            ...(event.timestamp ? { endTime: event.timestamp } : {}),
          };
          call.actions.push(action);
          const toolRecord: ToolCallRecord = {
            id: orphanId,
            name: "tool_output",
            arguments: {},
            ...(parsedOutput.output !== undefined ? { result: parsedOutput.output } : {}),
            status: parsedOutput.error ? "error" : "ok",
          };
          actionCallById.set(orphanId, { callId: call.apiCallId, action, toolRecord });
          actionOrder.push(orphanId);
          sessionWarnings.push(`Codex tool output ${orphanId} arrived without a matching call declaration`);
        } else {
          if (parsedOutput.output !== undefined) existing.action.output = parsedOutput.output;
          if (parsedOutput.error) {
            existing.action.errored = true;
            existing.action.error = { code: "CODEX_TOOL_ERROR", message: parsedOutput.error };
            existing.toolRecord.status = "error";
            existing.toolRecord.result = parsedOutput.output ?? parsedOutput.error;
          } else {
            if (existing.action.errored === undefined) existing.action.errored = false;
            existing.toolRecord.status = "ok";
            if (parsedOutput.output !== undefined) existing.toolRecord.result = parsedOutput.output;
          }
          if (event.timestamp) existing.action.endTime = event.timestamp;
          if (parsedOutput.metadata) {
            existing.action.extensions = {
              ...(existing.action.extensions ?? {}),
              "com.kasitek.evals.codex": {
                ...(existing.action.extensions?.["com.kasitek.evals.codex"] ?? {}),
                metadata: parsedOutput.metadata,
              },
            };
          }
        }
        continue;
      }
      if (payloadType === "web_search_call") {
        const actionPayload = isRecord(payload.action) ? payload.action : {};
        const actionType = asString(actionPayload.type) ?? "";
        const redactedAction = jsonObject(redaction.redactJson(actionPayload));
        const args: JsonObject = {
          action_type: actionType,
          ...(redactedAction.query !== undefined ? { query: redactedAction.query } : {}),
          ...(redactedAction.queries !== undefined ? { queries: redactedAction.queries } : {}),
          ...(redactedAction.url !== undefined ? { url: redactedAction.url } : {}),
        };
        const call = markModelOutput(event.timestamp);
        const nativeId = asString(payload.id);
        const callId = nativeId ?? `${call.apiCallId}_web_search_${toolOrder}`;
        const action: AtifV2BuildActionInput = {
          actionId: callId,
          name: "web_search_call",
          arguments: args,
          type: "tool",
          ...(asString(payload.status) ? { extensions: { "com.kasitek.evals.codex": { status: asString(payload.status) } } } : {}),
        };
        call.actions.push(action);
        toolOrder += 1;
        actionCallById.set(callId, {
          callId: call.apiCallId,
          action,
          toolRecord: { id: callId, name: "web_search_call", arguments: action.arguments, status: "pending" },
        });
        actionOrder.push(callId);
        continue;
      }
      if (payloadType === "configuration_update" || payloadType === "additional_tools") continue;
      markUnknownType("response_item", payloadType || "(missing type)");
    }

    if (statusAborted && currentCallId) closeCurrentCall();

    const callStates = callOrder.map((id) => calls.get(id)!).filter((call) => call.sawModelOutput);
    // Calls with no observed model output (e.g. metadata-only response items)
    // are not counted as provider attempts.
    const stepItems: AtifV2BuildStepInput[] = [];
    for (const item of steps) {
      if ("__call" in item) {
        const call = calls.get(item.__call);
        if (!call || !call.sawModelOutput) continue;
        const text = call.textParts.join("\n\n");
        const reasoning = call.reasoningParts.length > 0 ? call.reasoningParts.join("\n\n") : undefined;
        const step: AtifV2BuildStepInput = {
          source: "agent",
          timestamp: call.timestamp ?? createdTime,
          ...(text ? { text } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(call.modelName || call.modelProvider
            ? {
                model: {
                  ...(call.modelName ? { name: call.modelName } : {}),
                  ...(call.modelProvider ? { provider: call.modelProvider } : {}),
                },
              }
            : {}),
          ...(call.actions.length > 0 ? { actions: call.actions } : {}),
          ...(call.metrics ? { metrics: call.metrics } : {}),
          ...(text || call.actions.length > 0
            ? { stopReason: call.actions.length > 0 ? "tools" : "completed" }
            : {}),
          modelCalls: 1,
          extensions: {
            ...call.extensions,
            ...(call.closed ? {} : { "com.kasitek.evals.codex": { ...call.extensions["com.kasitek.evals.codex"], incomplete: true } }),
            ...(call.responseId ? { "com.kasitek.evals.codex": { ...call.extensions["com.kasitek.evals.codex"], responseId: call.responseId } } : {}),
          },
          ...(call.closed ? {} : { incomplete: true }),
        };
        stepItems.push(step);
        if (text) transcript.push({ role: "assistant", content: text });
      } else {
        stepItems.push(item);
        if (item.source === "user" && item.text) {
          // user transcript entries are prepended below from userMessages
        }
      }
    }

    const toolCalls = actionOrder
      .map((id) => actionCallById.get(id)?.toolRecord)
      .filter((entry): entry is ToolCallRecord => Boolean(entry));
    // Order transcript: preserve user messages in step order, with assistant messages.
    const orderedTranscript: CanonicalMessage[] = [];
    for (const step of stepItems) {
      if (step.source === "user" && step.text) orderedTranscript.push({ role: "user", content: step.text });
      else if (step.source === "agent" && step.text) orderedTranscript.push({ role: "assistant", content: step.text });
    }
    if (orderedTranscript.length === 0 && transcript.length > 0) orderedTranscript.push(...transcript);
    transcript = orderedTranscript;

    const anyUsageMissing = callStates.some((call) => !call.metrics);
    const stepMetricsAvailable = callStates.length > 0 && !anyUsageMissing;
    // If current descriptor is a resumed history with no new model output, do
    // not invent a zero count; coverage stays reported only when bounded.
    const modelCalls = callStates.length;
    if (!sawUserMessage && options.task.turns.length > 0 && callStates.length > 0) {
      // Preserve submitted prompt when old Codex rollouts omit the user event.
      const prompts = options.task.turns
        .filter((turn) => turn.action !== "cancel")
        .map((turn) => redaction.redactText(turn.content));
      const promptSteps: AtifV2BuildStepInput[] = prompts.map((text) => ({
        source: "user",
        timestamp: createdTime,
        text,
        extensions: { "com.kasitek.evals.codex": { promptSource: "harness_submitted_prompt" } },
      }));
      stepItems.unshift(...promptSteps);
      orderedTranscript.unshift(...prompts.map((content) => ({ role: "user" as const, content })));
      sessionWarnings.push("Codex rollout omitted user message; submitted prompt preserved from harness with source marker");
    }
    if (context.child) {
      const childExtension = {
        childSessionId: descriptor.threadId,
        ...(descriptor.parentThreadId ? { parentThreadId: descriptor.parentThreadId } : {}),
        ...(descriptor.agentPath ? { agentPath: descriptor.agentPath } : {}),
        ...(descriptor.agentNickname ? { agentNickname: descriptor.agentNickname } : {}),
      };
      for (const step of stepItems) {
        step.extensions = {
          ...(step.extensions ?? {}),
          "com.kasitek.evals.codex.child": childExtension,
        };
      }
    }
    return {
      steps: stepItems,
      transcript,
      toolCalls,
      errors: sessionErrors,
      warnings: sessionWarnings,
      calls: modelCalls,
      callsWithMetrics: callsWithMetrics,
      sawModelOutput: callStates.length > 0,
      childSteps: [],
    };
  };

  const convertedRoot = root ? convertSession(root, { child: false }) : {
    steps: [] as AtifV2BuildStepInput[],
    transcript: [] as CanonicalMessage[],
    toolCalls: [] as ToolCallRecord[],
    errors: [] as string[],
    warnings: [] as string[],
    calls: 0,
    callsWithMetrics: 0,
    sawModelOutput: false,
    childSteps: [] as AtifV2BuildStepInput[],
  };
  const allSteps: AtifV2BuildStepInput[] = [...convertedRoot.steps];
  const allTranscript: CanonicalMessage[] = [...convertedRoot.transcript];
  const allToolCalls: ToolCallRecord[] = [...convertedRoot.toolCalls];
  const allWarnings: string[] = [...convertedRoot.warnings];
  const allErrors: string[] = [...convertedRoot.errors];
  let totalCalls = convertedRoot.calls;
  let totalCallsWithMetrics = convertedRoot.callsWithMetrics;
  let childSessions = 0;

  const visitChildren = (parentThreadId: string) => {
    for (const child of (childrenByParent.get(parentThreadId) ?? []).sort((a, b) => a.relativePath.localeCompare(b.relativePath))) {
      childSessions += 1;
      const convertedChild = convertSession(child, { child: true, parentThreadId });
      allSteps.push(...convertedChild.steps);
      allTranscript.push(...convertedChild.transcript);
      allToolCalls.push(...convertedChild.toolCalls);
      allWarnings.push(...convertedChild.warnings);
      allErrors.push(...convertedChild.errors);
      totalCalls += convertedChild.calls;
      totalCallsWithMetrics += convertedChild.callsWithMetrics;
      visitChildren(child.threadId);
    }
  };
  if (root) visitChildren(root.threadId);

  // Collect additional child sessions whose parent chain is outside the file
  // set (partial exports) as visible child evidence rather than dropping them.
  for (const descriptor of byThread.values()) {
    if (!descriptor.parentThreadId || byThread.has(descriptor.parentThreadId)) continue;
    if (descriptor === root) continue;
    childSessions += 1;
    const convertedChild = convertSession(descriptor, { child: true, parentThreadId: descriptor.parentThreadId });
    allSteps.push(...convertedChild.steps);
    allTranscript.push(...convertedChild.transcript);
    allToolCalls.push(...convertedChild.toolCalls);
    allWarnings.push(...convertedChild.warnings);
    allErrors.push(...convertedChild.errors);
    totalCalls += convertedChild.calls;
    totalCallsWithMetrics += convertedChild.callsWithMetrics;
  }

  // Preserve the submitted prompt when there were no rollout files or no user events.
  const hasUserStep = allSteps.some((step) => step.source === "user");
  if (!hasUserStep && options.task.turns.length > 0) {
    const prompts = options.task.turns
      .filter((turn) => turn.action !== "cancel")
      .map((turn) => redaction.redactText(turn.content));
    const promptSteps: AtifV2BuildStepInput[] = prompts.map((text) => ({
      source: "user",
      timestamp: createdTime,
      text,
      extensions: { "com.kasitek.evals.codex": { promptSource: "harness_submitted_prompt" } },
    }));
    allSteps.unshift(...promptSteps);
    allTranscript.unshift(...prompts.map((content) => ({ role: "user" as const, content })));
    if (descriptors.length > 0) {
      allWarnings.push("Codex rollout omitted user message; submitted prompt preserved from harness with source marker");
    }
  }

  const selectedDescriptors: RolloutDescriptor[] = [];
  if (root) selectedDescriptors.push(root);
  for (const descriptor of byThread.values()) {
    if (descriptor === root) continue;
    if (descriptor.parentThreadId && !byThread.has(descriptor.parentThreadId)) {
      if (!selectedDescriptors.includes(descriptor)) selectedDescriptors.push(descriptor);
    }
  }
  const selectedSet = new Set(selectedDescriptors);
  if (root) {
    const addChildren = (parentThreadId: string) => {
      for (const child of childrenByParent.get(parentThreadId) ?? []) {
        selectedDescriptors.push(child);
        selectedSet.add(child);
        addChildren(child.threadId);
      }
    };
    addChildren(root.threadId);
  }

  // Final metrics: aggregate the cumulative total delta across the pre-run
  // snapshot for every selected session (root and children). Reconcile against
  // the sum of observed per-call usage and flag disagreements.
  let finalTotals: UsageTotals | undefined;
  let finalCost: number | undefined;
  let finalCostSource: string | undefined;
  let attributionKnown = !baselineAttributionUnreliable;
  let costAttributionKnown = !baselineAttributionUnreliable;
  const addTotals = (left: UsageTotals | undefined, right: UsageTotals | undefined): UsageTotals | undefined => {
    if (!right) return left;
    const merged: UsageTotals = { ...(left ?? {}) };
    for (const field of [
      "inputTokens",
      "outputTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
      "reasoningTokens",
      "totalTokens",
    ] as const) {
      const value = right[field];
      if (value === undefined) continue;
      merged[field] = (merged[field] ?? 0) + value;
    }
    return merged;
  };
  const costSources = new Set<string>();
  if (finalCostSource) costSources.add(finalCostSource);
  for (const descriptor of selectedDescriptors) {
    let sessionTotals: UsageTotals | undefined;
    let sessionCost: number | undefined;
    let sessionCostSource: string | undefined;
    if (descriptor.baselineLineCount > 0) {
      if (!descriptor.baselinePrefixMatched) {
        attributionKnown = false;
        costAttributionKnown = false;
        continue;
      }
      const prefix = descriptor.allLines.slice(0, descriptor.baselineLineCount).join("\n");
      const baselineDescriptor = parseRolloutFile(
        { relativePath: descriptor.relativePath, text: prefix },
        undefined,
        false,
      );
      const delta = usageDelta(descriptor.lastTotalUsage, baselineDescriptor.lastTotalUsage);
      if (delta) {
        sessionTotals = delta;
      } else if (descriptor.lastTotalUsage && (descriptor.lastTotalUsage.inputTokens ?? 0) > 0) {
        attributionKnown = false;
        allWarnings.push("Codex resumed session token counters could not be separated reliably; usage attribution is unknown");
      }
      if (descriptor.lastTotalCost !== undefined) {
        if (baselineDescriptor.lastTotalCost !== undefined) {
          if (descriptor.lastTotalCost < baselineDescriptor.lastTotalCost) {
            costAttributionKnown = false;
            allWarnings.push("Codex resumed session cost counter reset; cost attribution is unknown");
          } else {
            sessionCost = descriptor.lastTotalCost - baselineDescriptor.lastTotalCost;
            sessionCostSource = descriptor.lastCostSource ?? "reported";
          }
        } else {
          costAttributionKnown = false;
          allWarnings.push("Codex baseline rollout had no cost counter; trial cost attribution is unknown");
        }
      }
    } else {
      sessionTotals = descriptor.lastTotalUsage;
      if (descriptor.lastTotalCost !== undefined) {
        sessionCost = descriptor.lastTotalCost;
        sessionCostSource = descriptor.lastCostSource ?? "reported";
      }
    }
    if (sessionTotals) finalTotals = addTotals(finalTotals, sessionTotals);
    if (sessionCost !== undefined) {
      finalCost = (finalCost ?? 0) + sessionCost;
      if (sessionCostSource) {
        costSources.add(sessionCostSource);
        finalCostSource = costSources.size === 1 ? [...costSources][0] : undefined;
      }
    }
  }
  const stepAggregate = aggregateStepMetrics(allSteps);
  const allCallsHaveMetrics = totalCalls === 0 || totalCallsWithMetrics === totalCalls;
  if (!allCallsHaveMetrics) {
    allWarnings.push(
      `Codex usage missing for ${totalCalls - totalCallsWithMetrics} of ${totalCalls} model call(s); token totals may be partial`,
    );
  }
  if (finalTotals && stepAggregate.inputTokens !== undefined && finalTotals.inputTokens !== undefined) {
    if (
      Math.abs(finalTotals.inputTokens - stepAggregate.inputTokens) > 0 ||
      Math.abs((finalTotals.outputTokens ?? 0) - (stepAggregate.outputTokens ?? 0)) > 0
    ) {
      allWarnings.push(
        `Codex cumulative token delta disagrees with per-call usage sum (input ${finalTotals.inputTokens} vs ${stepAggregate.inputTokens}, output ${finalTotals.outputTokens ?? 0} vs ${stepAggregate.outputTokens ?? 0}); using cumulative delta`,
      );
    }
  }
  const tokens = attributionKnown
    ? finalTotals ?? (allCallsHaveMetrics ? stepAggregate : undefined)
    : undefined;
  const tokensComplete = attributionKnown && tokens !== undefined && allCallsHaveMetrics;
  const modelCallsKnown = totalCalls > 0 || descriptors.some((descriptor) => descriptor.newEvents.length > 0);
  const metrics: TrialMetrics = {
    latencyMs: options.durationMs ?? 0,
    turns: options.task.turns.length,
    ...(modelCallsKnown ? { modelCalls: totalCalls } : {}),
    toolCalls: allToolCalls.length,
    ...(tokens?.inputTokens !== undefined ? { inputTokens: tokens.inputTokens } : {}),
    ...(tokens?.outputTokens !== undefined ? { outputTokens: tokens.outputTokens } : {}),
    ...(tokens?.cacheReadTokens !== undefined ? { cacheReadTokens: tokens.cacheReadTokens } : {}),
    ...(tokens?.cacheWriteTokens !== undefined ? { cacheWriteTokens: tokens.cacheWriteTokens } : {}),
    ...(tokens?.reasoningTokens !== undefined ? { reasoningTokens: tokens.reasoningTokens } : {}),
    ...(tokens?.inputTokens !== undefined || tokens?.outputTokens !== undefined
      ? { totalTokens: (tokens.inputTokens ?? 0) + (tokens.outputTokens ?? 0) }
      : {}),
    ...(finalCost !== undefined && costAttributionKnown ? { costUsd: finalCost } : {}),
    ...(finalCostSource && costAttributionKnown ? { costSource: finalCostSource } : {}),
  };
  const warningsFinal = [...new Set([...warnings, ...allWarnings, ...allErrors.map((message) => `Codex error: ${message}`)])];
  const partialCoverage =
    allWarnings.length > 0 ||
    allErrors.length > 0 ||
    descriptors.some(
      (descriptor) =>
        descriptor.malformedLines.length > 0 ||
        descriptor.truncatedFinalLine ||
        descriptor.warnedTypes.size > 0,
    ) ||
    !allCallsHaveMetrics ||
    !attributionKnown;
  const promptFromHarness = allSteps.some(
    (step) => step.extensions?.["com.kasitek.evals.codex"]?.promptSource === "harness_submitted_prompt",
  );
  const coverage: Record<string, AtifV2CoverageState> = {
    trajectory: descriptors.length === 0 ? "unavailable" : partialCoverage ? "partial" : "reported",
    events: descriptors.length === 0 ? "unavailable" : partialCoverage ? "partial" : "reported",
    model_calls: modelCallsKnown ? "reported" : "unavailable",
    tools: allToolCalls.length > 0 ? "reported" : descriptors.length > 0 ? "measured" : "unavailable",
    tokens: tokensComplete ? "reported" : tokens ? "partial" : "unavailable",
    cost: finalCost !== undefined && costAttributionKnown ? "reported" : "unavailable",
    messages: hasUserStep ? (promptFromHarness ? "measured" : "reported") : "unavailable",
  };
  const sessionId = root?.threadId ?? options.sessionIdFallback ?? "codex-session";
  const finalOutput =
    [...convertedRoot.transcript].reverse().find((message) => message.role === "assistant")?.content ||
    lastAssistantTextFromSteps(convertedRoot.steps) ||
    "";
  const finalMetricsInput = {
    modelCalls: totalCalls,
    ...(tokensComplete && tokens
      ? {
          ...(tokens.inputTokens !== undefined ? { inputTokens: tokens.inputTokens } : {}),
          ...(tokens.outputTokens !== undefined ? { outputTokens: tokens.outputTokens } : {}),
          ...(tokens.cacheReadTokens !== undefined ? { cacheReadTokens: tokens.cacheReadTokens } : {}),
          ...(tokens.cacheWriteTokens !== undefined ? { cacheWriteTokens: tokens.cacheWriteTokens } : {}),
          ...(tokens.reasoningTokens !== undefined ? { reasoningTokens: tokens.reasoningTokens } : {}),
        }
      : {}),
    ...(finalCost !== undefined && costAttributionKnown ? { costUsd: finalCost } : {}),
    ...(finalCostSource && costAttributionKnown ? { costSource: finalCostSource } : {}),
    ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
  };
  const session: AtifV2BuildSessionInput = {
    sessionId,
    trajectoryId: root?.threadId ?? sessionId,
    createdTime,
    agent: (() => {
      const modelName = activeModelFallback(allSteps) ?? options.modelName;
      const provider = root?.modelProvider;
      return {
        name: "codex",
        version: root?.agentVersion ?? options.version ?? "unknown",
        ...(modelName || provider
          ? { model: { ...(modelName ? { name: modelName } : {}), ...(provider ? { provider } : {}) } }
          : {}),
      };
    })(),
    status: allErrors.length > 0 || allSteps.some((step) => step.incomplete) ? "incomplete" : "completed",
    steps: allSteps,
    finalMetrics: finalMetricsInput,
    extensions: {
      "com.kasitek.evals.codex": {
        parserVersion: CODEX_NATIVE_PARSER_VERSION,
        resumed,
        childSessions,
        ...(promptFromHarness ? { promptSource: "harness" } : { promptSource: "runtime" }),
        ...(attributionKnown ? {} : { tokenAttribution: "unknown" }),
      },
    },
  };
  return {
    finalOutput,
    transcript: allTranscript,
    toolCalls: allToolCalls,
    approvals: [],
    metrics,
    errors: allErrors,
    warnings: warningsFinal,
    coverage,
    session,
    sessionId,
    modelCalls: totalCalls,
    childSessions,
    resumed,
    truncatedLines: descriptors.filter((descriptor) => descriptor.truncatedFinalLine).length,
    parserVersion: CODEX_NATIVE_PARSER_VERSION,
  };
}

function activeModelFallback(steps: readonly AtifV2BuildStepInput[]): string | undefined {
  return [...steps].reverse().find((step) => step.model?.name)?.model?.name;
}

function lastAssistantTextFromSteps(steps: readonly AtifV2BuildStepInput[]): string | undefined {
  return [...steps].reverse().find((step) => step.source === "agent" && step.text)?.text;
}

function aggregateStepMetrics(steps: readonly AtifV2BuildStepInput[]): UsageTotals {
  const totals: UsageTotals = {};
  const add = (field: keyof UsageTotals, value: number | undefined) => {
    if (value === undefined) return;
    totals[field] = (totals[field] ?? 0) + value;
  };
  for (const step of steps) {
    if (!step.metrics) continue;
    add("inputTokens", step.metrics.inputTokens);
    add("outputTokens", step.metrics.outputTokens);
    add("cacheReadTokens", step.metrics.cacheReadTokens);
    add("cacheWriteTokens", step.metrics.cacheWriteTokens);
    add("reasoningTokens", step.metrics.reasoningTokens);
  }
  return totals;
}

export function codexEvidenceFromParse(
  parsed: CodexNativeParseResult,
  input: {
    producer: string;
    runId?: string;
    capturedAt?: string;
    warnings?: readonly string[];
    losses?: readonly string[];
  },
): AtifV2Evidence {
  const { evidence } = buildAtifV2EvidenceFromSession(parsed.session, {
    producer: input.producer,
    ...(input.runId ? { runId: input.runId } : {}),
    sessionId: parsed.sessionId,
    capturedAt: input.capturedAt ?? parsed.session.createdTime,
    captureMode: "post_run",
    warnings: [...parsed.warnings, ...(input.warnings ?? [])],
    losses: input.losses,
    coverage: parsed.coverage,
  });
  return evidence;
}
