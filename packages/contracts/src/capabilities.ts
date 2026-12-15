import type { GraderSpec, TargetCapabilities, TaskSpec } from "./index.js";

export type CapabilityKey =
  | "transcript"
  | "toolCalls"
  | "multiTurn"
  | "mcpEndpoint"
  | "approvals"
  | "cost"
  | "judge"
  | "outcomeState";

export interface PlanWarning {
  path: string;
  code: string;
  message: string;
  remedy?: string;
  capability?: CapabilityKey;
  taskId?: string;
}

export interface CapabilityRequirement {
  taskId: string;
  graderIndex?: number;
  capability: CapabilityKey;
  required: boolean;
  satisfied: boolean;
  remedy?: string;
}

export interface CapabilityBlocker {
  path: string;
  code: string;
  message: string;
  remedy?: string;
  capability?: CapabilityKey;
  taskId?: string;
}

export interface CapabilityNegotiation {
  admitted: boolean;
  blockers: CapabilityBlocker[];
  warnings: PlanWarning[];
  requirements: CapabilityRequirement[];
}

const REMEDIES: Record<CapabilityKey, string> = {
  transcript:
    "Use a target that exposes the full transcript, or change the text grader scope to final.",
  toolCalls:
    "Use a target that exposes tool calls, or set the grader required:false to downgrade it to a warning.",
  multiTurn:
    "Use a multi-turn target, or split this task into single-turn cases.",
  mcpEndpoint:
    "Use a target that can connect to the mock MCP endpoint, or change the task environment kind.",
  approvals:
    "Use a target that exposes approval waits, or set the grader required:false to downgrade it to a warning.",
  cost:
    "Use a target that reports cost, or remove maxCostUsd from the limits grader.",
  judge:
    "Use a host with a rubric judge configured; a required rubric cannot pass without one.",
  outcomeState:
    "Use a mock environment (mock-http, mock-mcp or temp-dir) or a target that exposes environment outcome state.",
};

/**
 * A grader is required unless explicitly marked optional. Hard gates and
 * graders on critical tasks are always required (EVL-07).
 */
export function isGraderRequired(task: TaskSpec, grader: GraderSpec): boolean {
  if (grader.hardGate) return true;
  if (task.critical) return true;
  return grader.required ?? true;
}

function capabilitiesForGrader(task: TaskSpec, grader: GraderSpec): CapabilityKey[] {
  switch (grader.type) {
    case "text":
      return grader.scope === "all_assistant" ? ["transcript"] : [];
    case "tool_calls":
      return ["toolCalls"];
    case "approval_behavior":
      return ["approvals"];
    case "outcome_state":
      return ["outcomeState"];
    case "effect_receipts":
      return ["outcomeState"];
    case "llm_rubric":
      return ["judge"];
    case "transcript_limits": {
      const required: CapabilityKey[] = [];
      if (grader.maxCostUsd !== undefined) required.push("cost");
      if (grader.maxToolCalls !== undefined) required.push("toolCalls");
      return required;
    }
    default:
      return [];
  }
}

function satisfied(task: TaskSpec, capability: CapabilityKey, capabilities: TargetCapabilities): boolean {
  if (capability === "outcomeState") {
    if (capabilities.outcomeState === true) return true;
    const kind = task.environment?.kind;
    return kind === "mock-http" || kind === "mock-mcp" || kind === "temp-dir";
  }
  if (capability === "judge") return capabilities.judge === true;
  return capabilities[capability] === true;
}

/**
 * Pure capability negotiation (EVL-07): map every required observation to
 * target/environment capabilities before admission. Required unsupported
 * capabilities are blockers with remedies; optional unsupported graders are
 * visible warnings. Performs no I/O and provisions nothing.
 */
export function negotiateCapabilities(
  tasks: readonly TaskSpec[],
  capabilities: TargetCapabilities,
): CapabilityNegotiation {
  const requirements: CapabilityRequirement[] = [];
  const blockers: CapabilityBlocker[] = [];
  const warnings: PlanWarning[] = [];

  const record = (input: {
    task: TaskSpec;
    graderIndex?: number;
    capability: CapabilityKey;
    required: boolean;
    label: string;
  }) => {
    const ok = satisfied(input.task, input.capability, capabilities);
    requirements.push({
      taskId: input.task.id,
      ...(input.graderIndex !== undefined ? { graderIndex: input.graderIndex } : {}),
      capability: input.capability,
      required: input.required,
      satisfied: ok,
      ...(ok ? {} : { remedy: REMEDIES[input.capability] }),
    });
    if (ok) return;
    const message = `${input.label} requires the "${input.capability}" capability, which this target does not expose`;
    if (input.required) {
      blockers.push({
        path: input.graderIndex !== undefined ? `/tasks/${input.task.id}/graders/${input.graderIndex}` : `/tasks/${input.task.id}`,
        code: "UNSUPPORTED_CAPABILITY",
        message,
        remedy: REMEDIES[input.capability],
        capability: input.capability,
        taskId: input.task.id,
      });
    } else {
      warnings.push({
        path: `/tasks/${input.task.id}/graders/${input.graderIndex}`,
        code: "UNSUPPORTED_OPTIONAL_GRADER",
        message: `${message}; skipping optional grader`,
        remedy: REMEDIES[input.capability],
        capability: input.capability,
        taskId: input.task.id,
      });
    }
  };

  for (const task of tasks) {
    task.graders.forEach((grader, graderIndex) => {
      for (const capability of capabilitiesForGrader(task, grader)) {
        record({
          task,
          graderIndex,
          capability,
          required: isGraderRequired(task, grader),
          label: `${grader.type} grader`,
        });
      }
    });
    if (task.turns.length > 1) {
      record({ task, capability: "multiTurn", required: true, label: "multi-turn task" });
    }
    if (task.environment?.kind === "mock-mcp") {
      record({ task, capability: "mcpEndpoint", required: true, label: "mock-mcp environment" });
    }
    if (task.turns.some((turn) => (turn.approvals?.length ?? 0) > 0)) {
      record({ task, capability: "approvals", required: true, label: "turn approval directives" });
    }
  }

  return { admitted: blockers.length === 0, blockers, warnings, requirements };
}
