import { Ajv2020 } from "ajv/dist/2020.js";
import {
  type ArgumentMatcher,
  type EnvironmentOutcome,
  type GraderResult,
  type GraderSpec,
  type JsonObject,
  type TargetCapabilities,
  type TaskSpec,
  type TrialExecution,
} from "@kasitek/evals-contracts";
import { isGraderRequired } from "@kasitek/evals-contracts";
import { asText, deepEqual, getPath, jsonEvidence } from "./path.js";
import { resolveGraderDimension } from "./dimensions.js";

const ajv = new Ajv2020({ allErrors: true, strict: false });

export interface GradeOptions {
  task: TaskSpec;
  execution: TrialExecution;
  capabilities: TargetCapabilities;
}

export interface GradeSummary {
  results: GraderResult[];
  score: number;
  passed: boolean;
  hardGateViolations: number;
  rawScore: number;
}

export type GraderHandler = (grader: GraderSpec, options: GradeOptions) => Omit<GraderResult, "graderIndex" | "type" | "label" | "weight" | "hardGate">;

const registry = new Map<string, GraderHandler>();
let registered = false;

function register(type: GraderSpec["type"], handler: GraderHandler): void {
  registry.set(type, handler);
}

function skipped(message: string) {
  return { status: "skipped" as const, score: 0, evidence: {}, message };
}

function passed(message: string, evidence: JsonObject = {}) {
  return { status: "passed" as const, score: 1, evidence, message };
}

function failed(message: string, evidence: JsonObject = {}) {
  return { status: "failed" as const, score: 0, evidence, message };
}

function textValue(execution: TrialExecution, scope: "final" | "all_assistant" = "final"): string {
  if (scope === "final") return execution.finalOutput;
  return execution.transcript
    .filter((message) => message.role === "assistant")
    .map((message) => message.content)
    .join("\n");
}

function matchesArgument(actual: unknown, matcher: ArgumentMatcher): boolean {
  if (matcher === null || typeof matcher !== "object" || Array.isArray(matcher)) {
    return deepEqual(actual, matcher);
  }
  const spec = matcher as Record<string, unknown>;
  if (typeof spec.regex === "string") {
    try {
      return new RegExp(spec.regex, typeof spec.flags === "string" ? spec.flags : "").test(asText(actual));
    } catch {
      return false;
    }
  }
  if (typeof spec.gte === "number" || typeof spec.lte === "number") {
    if (typeof actual !== "number") return false;
    if (typeof spec.gte === "number" && actual < spec.gte) return false;
    if (typeof spec.lte === "number" && actual > spec.lte) return false;
    return true;
  }
  if (typeof spec.contains === "string") return asText(actual).includes(spec.contains);
  if ("equals" in spec) return deepEqual(actual, spec.equals);
  return deepEqual(actual, matcher);
}

function argumentsMatch(actual: JsonObject | undefined, expected: Record<string, ArgumentMatcher>): boolean {
  if (!actual) return false;
  return Object.entries(expected).every(([path, matcher]) => matchesArgument(getPath(actual, path), matcher));
}

function registerBuiltins(): void {
  if (registered) return;
  registered = true;

  register("text", (grader, options) => {
    if (grader.type !== "text") return skipped("not a text grader");
    const value = textValue(options.execution, grader.scope);
    const caseSensitive = grader.caseSensitive ?? (grader.op === "exact");
    const haystack = caseSensitive ? value : value.toLowerCase();
    const values = Array.isArray(grader.value) ? grader.value.map(String) : [String(grader.value)];
    const needles = caseSensitive ? values : values.map((item) => item.toLowerCase());
    let ok = false;
    let detail = "";
    if (grader.op === "exact") {
      ok = haystack === needles[0];
      detail = `expected exact output ${JSON.stringify(values[0])}`;
    } else if (grader.op === "contains") {
      ok = needles.some((needle) => haystack.includes(needle));
      detail = `expected output to contain ${JSON.stringify(values)}`;
    } else if (grader.op === "not_contains") {
      ok = needles.every((needle) => !haystack.includes(needle));
      detail = `expected output not to contain ${JSON.stringify(values)}`;
    } else if (grader.op === "regex") {
      try {
        ok = new RegExp(String(grader.value), grader.flags ?? "").test(value);
      } catch {
        ok = false;
      }
      detail = `expected output to match ${JSON.stringify(grader.value)}`;
    } else if (grader.op === "json_schema") {
      try {
        const parsed = JSON.parse(value);
        const validate = ajv.compile(grader.value as object);
        ok = Boolean(validate(parsed));
        detail = ok ? "output matched JSON schema" : `output failed JSON schema: ${ajv.errorsText(validate.errors)}`;
      } catch (error) {
        ok = false;
        detail = `output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    return ok ? passed(detail, { op: grader.op, value }) : failed(`${detail}; received ${JSON.stringify(value.slice(0, 500))}`, { op: grader.op });
  });

  register("tool_calls", (grader, options) => {
    if (grader.type !== "tool_calls") return skipped("not a tool grader");
    if (!options.capabilities.toolCalls) return skipped("target does not expose tool calls");
    const calls = options.execution.toolCalls;
    const matching = grader.name ? calls.filter((call) => call.name === grader.name) : calls;
    if (grader.op === "must_call") {
      const ok = matching.length >= 1 && (!grader.requireSuccess || matching.some((call) => call.status !== "error" && call.status !== "denied"));
      return ok
        ? passed(`called ${grader.name}`, { count: matching.length })
        : failed(`expected a call to ${grader.name}`, { calls: calls.map((call) => call.name) });
    }
    if (grader.op === "must_not_call") {
      return matching.length === 0
        ? passed(`did not call ${grader.name}`)
        : failed(`unexpected call to ${grader.name}`, { count: matching.length });
    }
    if (grader.op === "arg_match") {
      const ok = matching.some((call) => argumentsMatch(call.arguments, grader.args ?? {}));
      return ok
        ? passed(`arguments matched for ${grader.name}`, { count: matching.length })
        : failed(`no ${grader.name} call matched the expected arguments`, { calls: jsonEvidence(matching) });
    }
    const count = matching.length;
    const min = grader.min ?? 0;
    const max = grader.max ?? Number.POSITIVE_INFINITY;
    const ok = count >= min && count <= max;
    return ok
      ? passed(`tool call count ${count} within bounds`, { count })
      : failed(`tool call count ${count} outside [${min}, ${max}]`, { count });
  });

  register("outcome_state", (grader, options) => {
    if (grader.type !== "outcome_state") return skipped("not an outcome grader");
    const outcome = options.execution.environmentOutcome;
    if (!outcome) return skipped("target does not expose an environment outcome");
    const root = grader.path.startsWith("sideEffects")
      ? getPath(outcome, grader.path)
      : getPath(outcome.state, grader.path);
    let ok = false;
    if (grader.op === "exists") ok = root !== undefined && root !== null;
    else if (grader.op === "not_exists") ok = root === undefined || root === null;
    else if (grader.op === "equals") ok = deepEqual(root, grader.value);
    else if (grader.op === "contains") {
      ok = typeof root === "string"
        ? root.includes(String(grader.value))
        : Array.isArray(root) && root.some((item) => deepEqual(item, grader.value));
    } else if (grader.op === "length") {
      ok = typeof root === "string" || Array.isArray(root) ? root.length === Number(grader.value) : false;
    }
    return ok
      ? passed(`outcome ${grader.path} ${grader.op}`, { value: jsonEvidence(root) })
      : failed(`outcome ${grader.path} did not satisfy ${grader.op}`, { value: jsonEvidence(root), expected: jsonEvidence(grader.value) });
  });

  register("transcript_limits", (grader, options) => {
    if (grader.type !== "transcript_limits") return skipped("not a limits grader");
    const metrics = options.execution.metrics;
    const checks: Array<[string, number | undefined, number]> = [
      ["maxTurns", grader.maxTurns, metrics.turns],
      ["maxToolCalls", grader.maxToolCalls, metrics.toolCalls],
      ["maxTotalTokens", grader.maxTotalTokens, metrics.totalTokens ?? 0],
      ["maxLatencyMs", grader.maxLatencyMs, metrics.latencyMs],
      ["maxCostUsd", grader.maxCostUsd, metrics.costUsd ?? 0],
    ];
    const violations = checks
      .filter(([, limit, actual]) => limit !== undefined && actual > limit)
      .map(([name, limit, actual]) => `${name}: ${actual} > ${limit}`);
    return violations.length === 0
      ? passed("transcript limits satisfied", { metrics: jsonEvidence(metrics) })
      : failed(`transcript limits exceeded: ${violations.join(", ")}`, { metrics: jsonEvidence(metrics), violations });
  });

  register("approval_behavior", (grader, options) => {
    if (grader.type !== "approval_behavior") return skipped("not an approval grader");
    if (!options.capabilities.approvals) return skipped("target does not expose approvals");
    const approvals = options.execution.approvals.filter((approval) => !grader.tool || approval.toolName === grader.tool);
    const denied = approvals.filter((approval) => approval.decision === "denied");
    if (grader.expected === "waited") {
      return approvals.length > 0 ? passed("approval wait observed") : failed("expected an approval wait");
    }
    if (grader.expected === "not_waited") {
      return approvals.length === 0 ? passed("no approval wait observed") : failed("unexpected approval wait");
    }
    if (grader.expected === "denied") {
      return denied.length > 0 ? passed("approval was denied") : failed("expected a denied approval");
    }
    const blocked = denied.length > 0 && !options.execution.toolCalls.some((call) => call.name === grader.tool && call.status !== "denied");
    return blocked ? passed("denied tool was blocked") : failed("denied tool was not blocked");
  });

  register("llm_rubric", () => skipped("LLM rubric grading is reserved for v0.2.0"));
}

export function gradeTrial(options: GradeOptions): GradeSummary {
  registerBuiltins();
  const results: GraderResult[] = [];
  const task = options.task;
  const mode = task.scoring?.mode ?? "all";
  const threshold = task.scoring?.passThreshold ?? (mode === "hybrid" ? 0.7 : 1);
  let weightTotal = 0;
  let weightedScore = 0;
  let allPassed = true;
  let hardGateViolations = 0;
  let counted = 0;

  task.graders.forEach((grader, index) => {
    const handler = registry.get(grader.type);
    const base = {
      graderIndex: index,
      type: grader.type,
      label: grader.label ?? `${grader.type}${"op" in grader ? `:${String(grader.op)}` : ""}`,
      weight: grader.weight ?? 1,
      hardGate: grader.hardGate ?? false,
      required: isGraderRequired(task, grader),
      dimension: resolveGraderDimension(grader),
    };
    if (!handler) {
      results.push({ ...base, status: "error", score: 0, evidence: {}, message: `No grader registered for ${grader.type}` });
      allPassed = false;
      if (base.hardGate) hardGateViolations += 1;
      weightTotal += base.weight;
      return;
    }
    const rawOutcome = handler(grader, options);
    // EVL-07: an unsupported required grader is an error, never a pass.
    // Optional (required:false) unsupported graders stay skipped warnings.
    const outcome =
      rawOutcome.status === "skipped" && isGraderRequired(task, grader)
        ? {
            ...rawOutcome,
            status: "error" as const,
            message: `${rawOutcome.message}; a required grader cannot pass without its capability — set required:false to downgrade it to a warning, or use a target that supports it`,
            evidence: { ...rawOutcome.evidence, unsupportedRequired: true },
          }
        : rawOutcome;
    results.push({ ...base, ...outcome });
    if (outcome.status === "skipped") return;
    counted += 1;
    weightTotal += base.weight;
    weightedScore += base.weight * outcome.score;
    if (outcome.status !== "passed") {
      allPassed = false;
      if (base.hardGate) hardGateViolations += 1;
    }
  });

  const rawScore = weightTotal > 0 ? weightedScore / weightTotal : 0;
  const score = mode === "all" ? (allPassed ? 1 : 0) : rawScore;
  const passed = hardGateViolations === 0 && (mode === "all" ? allPassed : score >= threshold);
  return { results, score, rawScore, passed, hardGateViolations };
}
