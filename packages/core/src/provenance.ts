import { createHash } from "node:crypto";
import type {
  GraderSpec,
  JsonValue,
  PlanBudget,
  PlanSelection,
  ExecutionMode,
  PlanTrialEntry,
  ResolvedDatasetRef,
  ResolvedGraderRef,
  SuiteSpec,
  TargetCapabilities,
  TargetConfig,
} from "@kasitek/evals-contracts";

export const EVALUATOR_VERSION = "0.2.0";

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  return `{${Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
    .join(",")}}`;
}

export function sha256Json(value: JsonValue): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function suiteHash(suite: SuiteSpec): string {
  return sha256Json(suite as unknown as JsonValue);
}

/** Canonical digest of one grader spec (EVL-06). */
export function graderDigest(spec: GraderSpec): string {
  return sha256Json(spec as unknown as JsonValue);
}

/** Digest over a dataset revision's rows sorted by stable row id (EVL-06). */
export function datasetAssetDigest(rows: readonly { id: string }[]): string {
  const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  return sha256Json(sorted as unknown as JsonValue);
}

/**
 * Canonical frozen-plan digest (EVL-06). Covers the resolved trial manifest
 * (expanded tasks, selected rows, per-trial grader digests), repetitions,
 * selection, capabilities, budget, target and seed — so changing a required
 * grader or a selected row changes the digest while unrelated edits to the
 * input objects (key order, createdAt) do not.
 */
export function frozenPlanDigest(input: {
  suiteHash: string;
  manifest: PlanTrialEntry[];
  k: number;
  selection?: PlanSelection;
  capabilities: TargetCapabilities;
  budget: PlanBudget;
  targetId?: string;
  seed?: string;
  datasets?: ResolvedDatasetRef[];
  graders?: ResolvedGraderRef[];
  mode?: ExecutionMode;
  hostPolicyName?: string;
}): string {
  return sha256Json({
    suiteHash: input.suiteHash,
    manifest: input.manifest,
    k: input.k,
    selection: input.selection ?? {},
    capabilities: input.capabilities,
    budget: input.budget,
    ...(input.targetId ? { targetId: input.targetId } : {}),
    ...(input.seed ? { seed: input.seed } : {}),
    ...(input.datasets?.length ? { datasets: input.datasets } : {}),
    ...(input.graders?.length ? { graders: input.graders } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.hostPolicyName ? { hostPolicyName: input.hostPolicyName } : {}),
  } as unknown as JsonValue);
}

/** Expected logical trial ids in manifest order (EVL-06). */
export function expectedTrialIds(manifest: readonly PlanTrialEntry[]): string[] {
  return manifest.map((entry) => entry.trialId);
}

export function provenanceFor(suite: SuiteSpec, target: TargetConfig): {
  suiteHash: string;
  evaluatorVersion: string;
  promptHash?: string;
  toolsHash?: string;
} {
  const options = target.options ?? {};
  const instructions = typeof options.instructions === "string" ? options.instructions : undefined;
  const toolDefinitions = Array.isArray(options.toolDefinitions)
    ? (options.toolDefinitions as JsonValue[])
    : undefined;
  return {
    suiteHash: suiteHash(suite),
    evaluatorVersion: EVALUATOR_VERSION,
    ...(instructions ? { promptHash: createHash("sha256").update(instructions).digest("hex") } : {}),
    ...(toolDefinitions ? { toolsHash: sha256Json(toolDefinitions) } : {}),
  };
}
