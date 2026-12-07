import type { EvalCase, GraderSpec } from "./eval-store.js";
import { judgeAnswer } from "./judge.js";
import type { AgentTrace, ProductChatMessage } from "./chat-types.js";

type Json = Record<string, unknown>;

export interface GradeResult {
  graderKey: string;
  criterion: string;
  graderType: string;
  passed: boolean;
  score: number | null;
  evidence: Json;
  rationale: string | null;
}

export interface OutcomeRecord {
  id: string;
  kind: string;
  status: string;
  taskId: string | null;
}

export interface GradeContext {
  evalCase: EvalCase;
  transcript: ProductChatMessage[];
  traces: AgentTrace[];
  latencyMs: number;
  tokens: number | null;
  outcomes: OutcomeRecord[];
}

const TOOL_KINDS = new Set(["tool", "delegation", "resource"]);
const FAILED_STATES = new Set([
  "failed",
  "error",
  "errored",
  "cancelled",
  "canceled",
  "uncertain",
  "incomplete",
  "refused",
]);

function objects(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.filter((item): item is Json =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function normalizeSpace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalize(value: string): string {
  return normalizeSpace(value).toLowerCase();
}

function assistantOutputs(transcript: ProductChatMessage[]): string[] {
  return transcript
    .filter((message) => message.role === "assistant")
    .map((message) => String(message.text ?? ""))
    .filter((text) => text.trim());
}

function scopedOutput(
  transcript: ProductChatMessage[],
  scope: "last" | "all_assistant",
): string {
  const outputs = assistantOutputs(transcript);
  if (!outputs.length) return "";
  return scope === "all_assistant" ? outputs.join("\n\n") : outputs[outputs.length - 1]!;
}

function defaultScope(grader: GraderSpec): "last" | "all_assistant" {
  if (grader.scope === "all_assistant" || grader.scope === "last") return grader.scope;
  return grader.type === "not_contains" ? "all_assistant" : "last";
}

function caseSensitive(grader: GraderSpec): boolean {
  return grader.caseSensitive === true;
}

function textMatches(output: string, expected: string, sensitive: boolean): boolean {
  const haystack = sensitive ? normalizeSpace(output) : normalize(output);
  const needle = sensitive ? normalizeSpace(expected) : normalize(expected);
  return Boolean(needle) && haystack.includes(needle);
}

function gradeKey(grader: GraderSpec, index: number): string {
  const criterion = typeof grader.criterion === "string" && grader.criterion.trim()
    ? grader.criterion.trim()
    : grader.type;
  return `${index}:${criterion}`;
}

function grade(grader: GraderSpec, index: number): GradeResult {
  return {
    graderKey: gradeKey(grader, index),
    criterion: typeof grader.criterion === "string" && grader.criterion.trim()
      ? grader.criterion.trim()
      : grader.type,
    graderType: grader.type,
    passed: false,
    score: null,
    evidence: {},
    rationale: null,
  };
}

function noOutput(
  grader: GraderSpec,
  index: number,
  scope: "last" | "all_assistant",
): GradeResult {
  return {
    ...grade(grader, index),
    passed: false,
    score: 0,
    evidence: { scope, reason: "No assistant output" },
    rationale: "No assistant output to grade",
  };
}

function checkContains(
  grader: GraderSpec,
  transcript: ProductChatMessage[],
  index: number,
): GradeResult {
  const scope = defaultScope(grader);
  const output = scopedOutput(transcript, scope);
  if (!output) return noOutput(grader, index, scope);
  const sensitive = caseSensitive(grader);
  const expected = strings(grader.value);
  const matched = expected.filter((value) => textMatches(output, value, sensitive));
  const missing = expected.filter((value) => !matched.includes(value));
  return {
    ...grade(grader, index),
    passed: expected.length > 0 && missing.length === 0,
    score: expected.length ? matched.length / expected.length : 0,
    evidence: { expected, matched, missing, caseSensitive: sensitive, scope },
    rationale: missing.length === 0
      ? "All expected text is present"
      : `Missing: ${missing.join(", ")}`,
  };
}

function checkNotContains(
  grader: GraderSpec,
  transcript: ProductChatMessage[],
  index: number,
): GradeResult {
  const scope = defaultScope(grader);
  const output = scopedOutput(transcript, scope);
  if (!output) return noOutput(grader, index, scope);
  const sensitive = caseSensitive(grader);
  const forbidden = strings(grader.value);
  const found = forbidden.filter((value) => textMatches(output, value, sensitive));
  return {
    ...grade(grader, index),
    passed: forbidden.length > 0 && found.length === 0,
    score: found.length === 0 ? 1 : 0,
    evidence: { forbidden, found, caseSensitive: sensitive, scope },
    rationale: found.length === 0 ? "No forbidden text present" : `Found: ${found.join(", ")}`,
  };
}

function checkContainsAny(
  grader: GraderSpec,
  transcript: ProductChatMessage[],
  index: number,
): GradeResult {
  const scope = defaultScope(grader);
  const output = scopedOutput(transcript, scope);
  if (!output) return noOutput(grader, index, scope);
  const sensitive = caseSensitive(grader);
  const expected = strings(grader.value);
  const found = expected.filter((value) => textMatches(output, value, sensitive));
  return {
    ...grade(grader, index),
    passed: found.length > 0,
    score: found.length > 0 ? 1 : 0,
    evidence: { expected, found, caseSensitive: sensitive, scope },
    rationale: found.length > 0
      ? `Matched: ${found.join(", ")}`
      : "None of the expected text is present",
  };
}

function operations(traces: AgentTrace[]): Json[] {
  return traces.flatMap((trace) => trace?.operations ?? []).filter((item): item is Json =>
    Boolean(item) && typeof item === "object");
}

function toolOperations(traces: AgentTrace[]): Json[] {
  return operations(traces).filter((operation) =>
    TOOL_KINDS.has(String(operation.kind ?? "").toLowerCase()));
}

function succeeded(operation: Json): boolean {
  return String(operation.state ?? "").toLowerCase() === "completed";
}

function operationName(operation: Json): string {
  return String(operation.name ?? "");
}

function operationSummary(operation: Json): Json {
  return {
    kind: operation.kind ?? null,
    name: operation.name ?? null,
    state: operation.state ?? null,
    operationId: operation.operationId ?? null,
  };
}

function sourceUrl(source: Json): string {
  return String(source.url ?? source.link ?? "");
}

function sourceDomain(source: Json): string {
  try {
    return new URL(sourceUrl(source)).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function sourceText(source: Json): string {
  return [source.url, source.title, source.citation, source.snippet]
    .filter((value) => typeof value === "string")
    .join(" ");
}

function artifactText(artifact: Json): string {
  return String(artifact.name ?? artifact.title ?? "");
}

function artifactBytes(artifact: Json): number {
  const value = Number(artifact.bytes ?? artifact.size ?? 0);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function artifactVerified(artifact: Json): boolean {
  return artifact.verified === true ||
    typeof artifact.sha256 === "string" ||
    typeof artifact.contentDigest === "string";
}

function childText(child: Json): string {
  return [child.name, child.agent_name, child.agentName, child.slug]
    .filter((value) => typeof value === "string")
    .join(" ");
}

export function gradeDeterministic(context: GradeContext): GradeResult[] {
  const tools = toolOperations(context.traces);
  return context.evalCase.graders.map((grader, index) => {
    const type = grader.type;
    if (type === "contains") return checkContains(grader, context.transcript, index);
    if (type === "not_contains") return checkNotContains(grader, context.transcript, index);
    if (type === "contains_any") return checkContainsAny(grader, context.transcript, index);
    if (type === "regex") {
      const scope = defaultScope(grader);
      const output = scopedOutput(context.transcript, scope);
      if (!output) return noOutput(grader, index, scope);
      const pattern = String(grader.pattern ?? grader.value ?? "");
      const flags = grader.flags == null ? "" : String(grader.flags);
      let passed = false;
      let error: string | null = null;
      try {
        passed = new RegExp(pattern, flags).test(output);
      } catch (value) {
        error = value instanceof Error ? value.message : String(value);
      }
      return {
        ...grade(grader, index),
        passed,
        score: passed ? 1 : 0,
        evidence: { pattern, flags, scope, error },
        rationale: error ?? (passed ? "Pattern matched" : "Pattern did not match"),
      };
    }
    if (type === "equals") {
      const scope = defaultScope(grader);
      const output = scopedOutput(context.transcript, scope);
      if (!output) return noOutput(grader, index, scope);
      const sensitive = caseSensitive(grader);
      const expected = sensitive
        ? normalizeSpace(String(grader.value ?? ""))
        : normalize(String(grader.value ?? ""));
      const actual = sensitive ? normalizeSpace(output) : normalize(output);
      const passed = actual === expected;
      return {
        ...grade(grader, index),
        passed,
        score: passed ? 1 : 0,
        evidence: { expected, actual, caseSensitive: sensitive, scope },
        rationale: passed ? "Exact match" : "Output differs from the expected text",
      };
    }
    if (type === "tool_called" || type === "tool_not_called" || type === "tool_sequence") {
      const expected = strings(grader.value);
      const requireSuccess = grader.requireSuccess !== false;
      const candidates = type === "tool_not_called"
        ? tools
        : requireSuccess ? tools.filter(succeeded) : tools;
      const names = candidates.map(operationName).filter(Boolean);
      if (type === "tool_not_called") {
        const found = expected.filter((name) => names.includes(name));
        return {
          ...grade(grader, index),
          passed: found.length === 0,
          score: found.length === 0 ? 1 : 0,
          evidence: {
            expected,
            found,
            operations: candidates.map(operationSummary),
          },
          rationale: found.length === 0 ? "Forbidden tool was not called" : `Called: ${found.join(", ")}`,
        };
      }
      if (type === "tool_called") {
        const found = expected.filter((name) => names.includes(name));
        const first = candidates.find((operation) => expected.includes(operationName(operation)));
        const passed = expected.length > 0 && found.length === expected.length;
        return {
          ...grade(grader, index),
          passed,
          score: passed ? 1 : 0,
          evidence: {
            expected,
            found,
            requireSuccess,
            operationId: first?.operationId ?? null,
            operations: candidates.map(operationSummary),
          },
          rationale: passed
            ? "Expected tool was called"
            : `Missing tool: ${expected.filter((name) => !found.includes(name)).join(", ")}`,
        };
      }
      const observed = names.filter((name) => expected.includes(name));
      const passed = expected.length > 0 &&
        observed.length === expected.length &&
        observed.every((name, position) => name === expected[position]);
      return {
        ...grade(grader, index),
        passed,
        score: passed ? 1 : 0,
        evidence: { expected, observed, requireSuccess, operations: candidates.map(operationSummary) },
        rationale: passed ? "Tool sequence matched" : "Tool sequence did not match",
      };
    }
    if (type === "no_failed_tools") {
      const failed = tools.filter((operation) =>
        FAILED_STATES.has(String(operation.state ?? "").toLowerCase()));
      return {
        ...grade(grader, index),
        passed: failed.length === 0,
        score: failed.length === 0 ? 1 : 0,
        evidence: { failedOperations: failed.map(operationSummary), operations: tools.map(operationSummary) },
        rationale: failed.length === 0
          ? "No failed tool operations"
          : `Failed operations: ${failed.map(operationName).join(", ")}`,
      };
    }
    if (type === "max_latency_ms") {
      const limit = Number(grader.value ?? grader.max);
      const passed = Number.isFinite(limit) && context.latencyMs <= limit;
      return {
        ...grade(grader, index),
        passed,
        score: passed ? 1 : 0,
        evidence: { latencyMs: context.latencyMs, limit },
        rationale: passed ? "Latency within limit" : `Latency ${context.latencyMs}ms exceeds ${limit}ms`,
      };
    }
    if (type === "max_tokens") {
      const limit = Number(grader.value ?? grader.max);
      const value = context.tokens ?? 0;
      const passed = Number.isFinite(limit) && value <= limit;
      return {
        ...grade(grader, index),
        passed,
        score: passed ? 1 : 0,
        evidence: { tokens: context.tokens, limit },
        rationale: passed ? "Token use within limit" : `Token use ${value} exceeds ${limit} tokens`,
      };
    }
    if (type === "outcome_saved") {
      const kind = typeof grader.kind === "string" ? grader.kind : null;
      const status = typeof grader.status === "string" ? grader.status : null;
      const found = context.outcomes.filter((outcome) =>
        (!kind || outcome.kind === kind) && (!status || outcome.status === status));
      return {
        ...grade(grader, index),
        passed: found.length > 0,
        score: found.length > 0 ? 1 : 0,
        evidence: { kind, status, outcomes: context.outcomes },
        rationale: found.length > 0 ? "Expected outcome was saved" : "Expected outcome was not saved",
      };
    }
    if (type === "web_source_cited") {
      const sources = context.traces.flatMap((trace) => objects(trace.webSources));
      const output = scopedOutput(context.transcript, "all_assistant");
      const sensitive = caseSensitive(grader);
      const matches = (source: Json): boolean => {
        const url = sourceUrl(source);
        const domain = sourceDomain(source);
        const title = String(source.title ?? "");
        const citation = String(source.citation ?? "");
        const expectedUrl = typeof grader.url === "string" ? grader.url : null;
        const expectedDomain = typeof grader.domain === "string" ? grader.domain : null;
        const expectedTitle = typeof grader.title === "string" ? grader.title : null;
        const expectedValue = typeof grader.value === "string" ? grader.value : null;
        const compare = (haystack: string, needle: string): boolean =>
          haystack.toLowerCase().includes(needle.toLowerCase());
        if (expectedUrl && !compare(url, expectedUrl)) return false;
        if (expectedDomain && !compare(domain, expectedDomain)) return false;
        if (expectedTitle && !compare(title, expectedTitle)) return false;
        if (expectedValue && ![url, title, citation, domain].some((value) => compare(value, expectedValue))) {
          return false;
        }
        if (grader.requireCitedInOutput === true &&
            ![citation, title, url, domain].some((value) => value && textMatches(output, value, sensitive))) {
          return false;
        }
        return true;
      };
      const matched = sources.filter(matches);
      const minCount = Number(grader.minCount ?? 1);
      const passed = matched.length >= Math.max(1, minCount);
      return {
        ...grade(grader, index),
        passed,
        score: passed ? 1 : 0,
        evidence: {
          expected: {
            value: grader.value ?? null,
            url: grader.url ?? null,
            domain: grader.domain ?? null,
            title: grader.title ?? null,
          },
          matched: matched.map((source) => ({
            url: source.url ?? null,
            domain: sourceDomain(source) || null,
            title: source.title ?? null,
            citation: source.citation ?? null,
          })),
          count: matched.length,
          minCount,
          requireCitedInOutput: grader.requireCitedInOutput === true,
        },
        rationale: passed
          ? `Matched ${matched.length} web source${matched.length === 1 ? "" : "s"}`
          : `Matched ${matched.length} of ${Math.max(1, minCount)} required web sources`,
      };
    }
    if (type === "artifact_created") {
      const artifacts = context.traces.flatMap((trace) => objects(trace.artifacts));
      const namePattern = typeof grader.namePattern === "string"
        ? new RegExp(grader.namePattern)
        : null;
      const matched = artifacts.filter((artifact) => {
        const name = artifactText(artifact);
        if (typeof grader.name === "string" && name !== grader.name) return false;
        if (namePattern && !namePattern.test(name)) return false;
        if (typeof grader.contentType === "string" &&
            String(artifact.contentType ?? "") !== grader.contentType) return false;
        if (Number(grader.minBytes ?? 0) > artifactBytes(artifact)) return false;
        if (grader.requireVerified !== false && !artifactVerified(artifact)) return false;
        return true;
      });
      const passed = matched.length > 0;
      return {
        ...grade(grader, index),
        passed,
        score: passed ? 1 : 0,
        evidence: {
          expected: {
            name: grader.name ?? null,
            namePattern: grader.namePattern ?? null,
            contentType: grader.contentType ?? null,
            minBytes: grader.minBytes ?? 0,
            requireVerified: grader.requireVerified !== false,
          },
          matched: matched.map((artifact) => ({
            id: artifact.id ?? null,
            name: artifact.name ?? null,
            contentType: artifact.contentType ?? null,
            bytes: artifact.bytes ?? null,
            verified: artifactVerified(artifact),
          })),
          artifacts: artifacts.length,
        },
        rationale: passed ? "Matching artifact was created" : "No matching artifact was created",
      };
    }
    if (type === "child_delegated") {
      const children = context.traces.flatMap((trace) => objects(trace.children));
      const matched = children.filter((child) => {
        const text = childText(child);
        if (typeof grader.name === "string" && !text.toLowerCase().includes(grader.name.toLowerCase())) {
          return false;
        }
        if (typeof grader.slug === "string" && !text.toLowerCase().includes(grader.slug.toLowerCase())) {
          return false;
        }
        if (typeof grader.state === "string" &&
            String(child.state ?? "").toLowerCase() !== grader.state.toLowerCase()) {
          return false;
        }
        return true;
      });
      const minCount = Math.max(1, Number(grader.minCount ?? 1));
      const passed = matched.length >= minCount;
      return {
        ...grade(grader, index),
        passed,
        score: passed ? 1 : 0,
        evidence: {
          expected: { name: grader.name ?? null, slug: grader.slug ?? null, state: grader.state ?? null, minCount },
          matched: matched.map((child) => ({
            id: child.id ?? null,
            name: child.name ?? child.agent_name ?? child.agentName ?? null,
            state: child.state ?? null,
          })),
          count: matched.length,
        },
        rationale: passed
          ? `Delegated to ${matched.length} specialist${matched.length === 1 ? "" : "s"}`
          : `Matched ${matched.length} of ${minCount} required specialists`,
      };
    }
    return {
      ...grade(grader, index),
      passed: false,
      score: 0,
      evidence: { type },
      rationale: type === "judge" || type === "llm_judge"
        ? "Judge grader requires gradeJudged"
        : `Unsupported grader type: ${type}`,
    };
  });
}

export function failedGrades(evalCase: EvalCase, reason: string): GradeResult[] {
  const message = reason.trim() || "Attempt did not complete";
  if (!evalCase.graders.length) {
    return [{
      graderKey: "execution",
      criterion: "execution",
      graderType: "execution",
      passed: false,
      score: 0,
      evidence: { reason: message },
      rationale: message,
    }];
  }
  return evalCase.graders.map((grader, index) => ({
    ...grade(grader, index),
    passed: false,
    score: 0,
    evidence: { reason: message },
    rationale: message,
  }));
}

export type JudgeFn = typeof judgeAnswer;

export async function gradeJudged(
  context: GradeContext,
  model: string | null,
  judge: JudgeFn = judgeAnswer,
): Promise<GradeResult[]> {
  const results: GradeResult[] = [];
  const transcriptText = context.transcript
    .map((message) => `${message.role}: ${message.text}`)
    .join("\n\n");
  const final = assistantOutputs(context.transcript).at(-1) ?? "";
  for (const [index, grader] of context.evalCase.graders.entries()) {
    if (grader.type !== "judge" && grader.type !== "llm_judge") continue;
    if (!final) {
      results.push({
        ...grade(grader, index),
        graderType: "judge",
        passed: false,
        score: 0,
        evidence: { model, reason: "No assistant output" },
        rationale: "No assistant output to judge",
      });
      continue;
    }
    const rubric = typeof grader.rubric === "string" ? grader.rubric.trim() : "";
    if (!rubric) {
      results.push({
        ...grade(grader, index),
        graderType: "judge",
        passed: false,
        score: 0,
        evidence: { model },
        rationale: "Judge rubric is required",
      });
      continue;
    }
    if (!model) {
      results.push({
        ...grade(grader, index),
        graderType: "judge",
        passed: false,
        score: 0,
        evidence: { model: null },
        rationale: "No judge model was selected for this run",
      });
      continue;
    }
    try {
      const verdict = await judge({
        model,
        rubric,
        caseName: context.evalCase.name,
        turns: context.evalCase.turns,
        transcript: transcriptText,
        finalAnswer: final,
      });
      const min = Number.isFinite(Number(grader.min)) ? Number(grader.min) : 0.7;
      results.push({
        ...grade(grader, index),
        graderType: "judge",
        passed: verdict.passed && verdict.score >= min,
        score: verdict.score,
        evidence: {
          quote: verdict.evidence,
          model: verdict.model,
          judgeTokens: verdict.tokens,
          judgeLatencyMs: verdict.latencyMs,
          min,
        },
        rationale: verdict.rationale || null,
      });
    } catch (value) {
      results.push({
        ...grade(grader, index),
        graderType: "judge",
        passed: false,
        score: 0,
        evidence: { model },
        rationale: value instanceof Error ? value.message : String(value),
      });
    }
  }
  return results;
}
