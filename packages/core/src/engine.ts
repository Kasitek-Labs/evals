import type {
  CompileOptions,
  DatasetAssetInput,
  DatasetRow,
  EnvironmentHandle,
  EnvironmentPrepareContext,
  EvaluationEngine,
  EvidenceSink,
  FrozenPlan,
  GraderRegistryEntry,
  GraderSpec,
  JsonObject,
  PlanBlocker,
  PlanResult,
  PlanTrialEntry,
  ResolvedDatasetRef,
  ResolvedGraderRef,
  RunSummary,
  SummaryOptions,
  SuiteSnapshot,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  TaskTurn,
  TrialBudgetCheck,
  TrialExecution,
  TrialHost,
  TrialKey,
  TrialResult,
} from "@kasitek/evals-contracts";
import {
  defaultModeForTarget,
  negotiateCapabilities,
  validateAgainstHostPolicy,
  type ExecutionMode,
} from "@kasitek/evals-contracts";
import { gradeTrial, type GradeSummary } from "./grader.js";
import {
  buildVerifierAssertions,
  redactClone,
  summarizeVerifications,
  verifierFailureForHarnessError,
  type VerificationSource,
} from "./verification.js";
import { gradeTrialWithJudge } from "./judge.js";
import { redactValue } from "./redaction.js";
import { summarizeRun } from "./stats.js";
import { trialDimensions } from "./dimensions.js";
import { classifyTrialFailure } from "./failure.js";
import { getPath } from "./path.js";
import { datasetAssetDigest, frozenPlanDigest, graderDigest, sha256Json, suiteHash } from "./provenance.js";
import { compareSummaries, type Comparison } from "./compare.js";

export class BudgetExceededError extends Error {
  readonly code = "BUDGET_EXCEEDED";
  constructor(message = "evaluation budget exhausted") {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export class TrialKeyError extends Error {
  readonly code = "UNKNOWN_TRIAL";
  constructor(taskId: string) {
    super(`task not found in frozen plan: ${taskId}`);
    this.name = "TrialKeyError";
  }
}

function isPositiveInteger(value: number | undefined): boolean {
  return value === undefined || (Number.isInteger(value) && value >= 1);
}

function selectedTasks(suite: SuiteSnapshot["suite"], selection: CompileOptions["selection"]): TaskSpec[] {
  return suite.tasks.filter((task) => {
    if (selection?.taskIds?.length && !selection.taskIds.includes(task.id)) return false;
    if (selection?.tags?.length && !selection.tags.some((tag) => task.tags?.includes(tag))) return false;
    return true;
  });
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

function normalizeGraderRegistry(
  input: CompileOptions["graderRegistry"],
): Map<string, GraderRegistryEntry> {
  const registry = new Map<string, GraderRegistryEntry>();
  if (!input) return registry;
  if (Array.isArray(input)) {
    for (const entry of input) registry.set(entry.id, entry);
    return registry;
  }
  for (const [id, entry] of Object.entries(input)) {
    if ("spec" in entry) registry.set(id, entry);
    else registry.set(id, { id, spec: entry });
  }
  return registry;
}

function outcomeLeafGraders(state: JsonObject): GraderSpec[] {
  const graders: GraderSpec[] = [];
  const walk = (value: unknown, path: string): void => {
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0) {
      for (const [key, entry] of Object.entries(value as JsonObject)) {
        walk(entry, path ? `${path}.${key}` : key);
      }
      return;
    }
    graders.push({
      type: "outcome_state",
      op: "equals",
      path,
      value: cloneJson(value) as never,
    });
  };
  walk(state, "");
  return graders;
}

/** Convert typed dataset-row expectations into grading-side graders (EVL-06). */
export function expectedObservationsToGraders(row: DatasetRow): GraderSpec[] {
  const graders: GraderSpec[] = [];
  for (const observation of row.expected ?? []) {
    if (observation.kind === "text") {
      if (observation.exact !== undefined) {
        graders.push({ type: "text", op: "exact", value: observation.exact });
      }
      for (const needle of observation.contains ?? []) {
        graders.push({ type: "text", op: "contains", value: needle });
      }
    } else if (observation.kind === "tool_calls") {
      for (const name of observation.mustCall ?? []) {
        graders.push({ type: "tool_calls", op: "must_call", name });
      }
      for (const name of observation.mustNotCall ?? []) {
        graders.push({ type: "tool_calls", op: "must_not_call", name });
      }
    } else if (observation.kind === "json_schema" && observation.schema) {
      graders.push({ type: "text", op: "json_schema", value: observation.schema });
    } else if (observation.kind === "outcome" && observation.state) {
      graders.push(...outcomeLeafGraders(observation.state));
    } else if (observation.kind === "rubric" && observation.criteria) {
      graders.push({ type: "llm_rubric", rubric: observation.criteria });
    }
  }
  return graders;
}

function rowTurns(
  task: TaskSpec,
  row: DatasetRow,
): { turns: TaskTurn[] } | { missingField: string } {
  const input = row.input ?? {};
  const declaredTurns = (input as Record<string, unknown>).turns;
  if (Array.isArray(declaredTurns) && declaredTurns.length > 0) {
    const turns: TaskTurn[] = [];
    for (const entry of declaredTurns) {
      if (typeof entry === "string") turns.push({ content: entry });
      else if (entry && typeof entry === "object" && typeof (entry as { content?: unknown }).content === "string") {
        turns.push(cloneJson(entry) as TaskTurn);
      }
    }
    if (turns.length > 0) return { turns };
  }
  let missingField: string | undefined;
  const substituted = task.turns.map((turn) => ({
    ...cloneJson(turn),
    content: turn.content.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_match, field: string) => {
      const value = getPath(input, field);
      if (value === undefined) {
        missingField ??= field;
        return "";
      }
      return typeof value === "string" ? value : JSON.stringify(value);
    }),
  }));
  if (missingField) return { missingField };
  const hasPlaceholder = task.turns.some((turn) => /\{\{\s*[A-Za-z0-9_.]+\s*\}\}/.test(turn.content));
  if (hasPlaceholder) return { turns: substituted };
  if (typeof input.content === "string") return { turns: [{ content: input.content }] };
  if (input.content !== undefined) return { turns: [{ content: JSON.stringify(input.content) }] };
  if (Object.keys(input).length > 0) return { turns: [{ content: JSON.stringify(input) }] };
  return { turns: cloneJson(task.turns) };
}

interface ExpandedTask {
  task: TaskSpec;
  baseTaskId: string;
  dataset?: DatasetAssetInput;
  datasetDigest?: string;
  row?: DatasetRow;
}

/**
 * Resolve dataset rows and grader references for selected base tasks.
 * Pure expansion: dangling references and empty row selections become
 * blockers instead of silently dispatching fewer trials than planned.
 */
function expandSelectedTasks(
  tasks: TaskSpec[],
  options: CompileOptions,
  blockers: PlanBlocker[],
): { expanded: ExpandedTask[]; datasets: ResolvedDatasetRef[]; graders: ResolvedGraderRef[] } {
  const registry = normalizeGraderRegistry(options.graderRegistry);
  const datasetsByKey = new Map<string, ResolvedDatasetRef>();
  const gradersById = new Map<string, ResolvedGraderRef>();
  const expanded: ExpandedTask[] = [];

  for (const base of tasks) {
    const resolvedGraders: GraderSpec[] = [];
    for (const ref of base.graderRefs ?? []) {
      const entry = registry.get(ref.id);
      const path = `/tasks/${base.id}/graderRefs`;
      if (!entry) {
        blockers.push({ path, code: "DANGLING_GRADER_REF", message: `grader reference "${ref.id}" is not in the supplied registry` });
        continue;
      }
      if (ref.revision !== undefined && entry.revision !== ref.revision) {
        blockers.push({ path, code: "GRADER_REVISION_MISMATCH", message: `grader "${ref.id}" revision does not match the supplied registry entry` });
        continue;
      }
      const digest = entry.digest ?? graderDigest(entry.spec);
      if (ref.digest !== undefined && ref.digest !== digest) {
        blockers.push({ path, code: "GRADER_DIGEST_MISMATCH", message: `grader "${ref.id}" digest does not match the supplied registry entry` });
        continue;
      }
      resolvedGraders.push(cloneJson(entry.spec));
      gradersById.set(entry.id, {
        id: entry.id,
        ...(entry.revision ? { revision: entry.revision } : {}),
        digest,
      });
    }

    if (!base.datasetRef) {
      expanded.push({
        task: cloneJson({ ...base, graders: [...base.graders, ...resolvedGraders] }),
        baseTaskId: base.id,
      });
      continue;
    }

    const ref = base.datasetRef;
    const path = `/tasks/${base.id}/datasetRef`;
    const asset = (options.datasets ?? []).find(
      (candidate) =>
        candidate.name === ref.name &&
        (ref.version === undefined || candidate.version === ref.version),
    );
    if (!asset) {
      blockers.push({ path, code: "DANGLING_DATASET_REF", message: `dataset "${ref.name}"${ref.version ? `@${ref.version}` : ""} was not supplied to compilation` });
      continue;
    }
    const computedDigest = asset.digest ?? datasetAssetDigest(asset.rows);
    const assetDigest = computedDigest;
    if (ref.digest !== undefined && ref.digest !== computedDigest) {
      blockers.push({ path, code: "DATASET_DIGEST_MISMATCH", message: `dataset "${ref.name}" digest does not match the supplied revision` });
      continue;
    }
    const byRowId = new Map(asset.rows.map((row) => [row.id, row]));
    let selectedRowIds = asset.rows.map((row) => row.id);
    if (ref.rowIds?.length) {
      const unknown = ref.rowIds.filter((rowId) => !byRowId.has(rowId));
      if (unknown.length > 0) {
        blockers.push({ path: `${path}/rowIds`, code: "DANGLING_ROW_REF", message: `dataset "${ref.name}" has no row(s): ${unknown.join(", ")}` });
        continue;
      }
      selectedRowIds = [...ref.rowIds];
    }
    if (options.selection?.rowIds?.length) {
      const wanted = new Set(options.selection.rowIds);
      selectedRowIds = selectedRowIds.filter((rowId) => wanted.has(rowId));
    }
    if (selectedRowIds.length === 0) {
      blockers.push({ path, code: "EMPTY_SELECTION", message: `No dataset rows matched the selection for task "${base.id}"` });
      continue;
    }
    const datasetKey = `${asset.name}@${asset.version}#${assetDigest}`;
    datasetsByKey.set(datasetKey, {
      name: asset.name,
      version: asset.version,
      digest: assetDigest,
      rowIds: [...selectedRowIds],
    });
    for (const rowId of selectedRowIds) {
      const row = byRowId.get(rowId)!;
      const turns = rowTurns(base, row);
      if ("missingField" in turns) {
        blockers.push({
          path: `${path}/row/${rowId}/${turns.missingField}`,
          code: "MISSING_ROW_FIELD",
          message: `dataset row "${rowId}" has no input field "${turns.missingField}" required by task "${base.id}"`,
        });
        continue;
      }
      const expandedTask: TaskSpec = cloneJson({
        ...base,
        id: `${base.id}#${rowId}`,
        turns: turns.turns,
        graders: [...base.graders, ...resolvedGraders, ...expectedObservationsToGraders(row)],
        datasetRef: { name: asset.name, version: asset.version, digest: assetDigest, rowIds: [rowId] },
      });
      expanded.push({ task: expandedTask, baseTaskId: base.id, dataset: asset, datasetDigest: assetDigest, row });
    }
  }
  return {
    expanded,
    datasets: [...datasetsByKey.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)),
    graders: [...gradersById.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/**
 * Target-facing task view (EVL-06): everything a target needs to act, and
 * nothing it must never see — no graders, scoring thresholds, external
 * grader/dataset references or reference solutions.
 */
export function targetFacingTask(task: TaskSpec): TaskSpec {
  // Pick target-facing fields explicitly instead of cloning the grading-side
  // task: graders/reference solutions are never copied (and never even read).
  return cloneJson({
    id: task.id,
    title: task.title,
    ...(task.description !== undefined ? { description: task.description } : {}),
    ...(task.tags !== undefined ? { tags: task.tags } : {}),
    ...(task.polarity !== undefined ? { polarity: task.polarity } : {}),
    ...(task.critical !== undefined ? { critical: task.critical } : {}),
    turns: task.turns,
    ...(task.environment !== undefined ? { environment: task.environment } : {}),
    graders: [] as GraderSpec[],
  }) as TaskSpec;
}

function targetFacingSuite(suite: SuiteSnapshot["suite"]): SuiteSnapshot["suite"] {
  const view = cloneJson(suite);
  view.tasks = suite.tasks.map((task) => targetFacingTask(task));
  return view;
}

/**
 * Pure plan compilation. No model calls, deployments, credentials, filesystem
 * or database access happen here.
 */
export function compilePlan(
  input: SuiteSnapshot,
  capabilities: TargetCapabilities,
  options: CompileOptions = {},
): PlanResult {
  const blockers: PlanBlocker[] = [];
  const suite = input.suite;
  if (!suite || suite.schemaVersion !== "1.0" || !Array.isArray(suite.tasks)) {
    blockers.push({ path: "/suite", code: "INVALID_SUITE", message: "a valid suite snapshot is required" });
    return { ok: false, blockers, warnings: [] };
  }
  if (input.suiteHash) {
    const actual = sha256Json(suite as unknown as import("@kasitek/evals-contracts").JsonValue);
    if (actual !== input.suiteHash) {
      blockers.push({
        path: "/suiteHash",
        code: "SUITE_HASH_MISMATCH",
        message: "suite snapshot does not match the supplied suiteHash",
      });
    }
  }
  const k = Math.floor(options.k ?? 1);
  if (!isPositiveInteger(k)) {
    blockers.push({ path: "/k", code: "INVALID_TRIAL_COUNT", message: "k must be a positive integer" });
  }
  const budget = options.budget ?? {};
  if (!isPositiveInteger(budget.concurrency)) {
    blockers.push({ path: "/budget/concurrency", code: "INVALID_CONCURRENCY", message: "concurrency must be a positive integer" });
  }
  if (budget.infraRetries !== undefined && (!Number.isInteger(budget.infraRetries) || budget.infraRetries < 0)) {
    blockers.push({ path: "/budget/infraRetries", code: "INVALID_RETRIES", message: "infraRetries must be a non-negative integer" });
  }
  if (
    budget.maxCostUsd !== undefined &&
    (typeof budget.maxCostUsd !== "number" || !Number.isFinite(budget.maxCostUsd) || budget.maxCostUsd < 0)
  ) {
    blockers.push({ path: "/budget/maxCostUsd", code: "INVALID_BUDGET", message: "maxCostUsd must be a non-negative number" });
  }
  const tasks = selectedTasks(suite, options.selection);
  if (tasks.length === 0) {
    blockers.push({ path: "/selection", code: "EMPTY_SELECTION", message: "No tasks matched the selected filters" });
  }
  if (blockers.length > 0) return { ok: false, blockers, warnings: [] };

  // Resolve versioned assets (EVL-06): dataset rows and grader references.
  // Dangling references or empty row selections fail compilation outright.
  const resolved = expandSelectedTasks(tasks, options, blockers);
  if (blockers.length > 0 || resolved.expanded.length === 0) {
    if (resolved.expanded.length === 0 && blockers.length === 0) {
      blockers.push({ path: "/selection", code: "EMPTY_SELECTION", message: "No tasks matched the selected filters" });
    }
    return { ok: false, blockers, warnings: [] };
  }

  // Capability negotiation (EVL-07): required unsupported capabilities block
  // admission before any trial is dispatched; optional ones warn visibly.
  const negotiation = options.negotiate === false
    ? undefined
    : negotiateCapabilities(resolved.expanded.map((entry) => entry.task), capabilities);
  if (negotiation && !negotiation.admitted) {
    return {
      ok: false,
      blockers: negotiation.blockers.map((blocker) => ({
        path: blocker.path,
        code: blocker.code,
        message: blocker.message,
        ...(blocker.remedy ? { remedy: blocker.remedy } : {}),
      })),
      warnings: negotiation.warnings,
    };
  }

  // Host policy (EVL-09): validate the imported target descriptor and each
  // task environment before admission. Changing mode creates a new plan.
  let planMode: ExecutionMode | undefined = options.mode;
  if (options.hostPolicy && options.target) {
    const policyBlockers: PlanBlocker[] = [];
    const seenEnvironments = new Set<string>();
    for (const entry of resolved.expanded) {
      const environment = entry.task.environment;
      const envKey = JSON.stringify(environment ?? null);
      if (seenEnvironments.has(envKey)) continue;
      seenEnvironments.add(envKey);
      const validation = validateAgainstHostPolicy({
        target: options.target,
        environment,
        policy: options.hostPolicy,
      });
      planMode ??= validation.mode;
      for (const blocker of validation.blockers) {
        policyBlockers.push({
          path: `/tasks/${entry.baseTaskId}${blocker.path}`,
          code: blocker.code,
          message: blocker.message,
          ...(blocker.remedy ? { remedy: blocker.remedy } : {}),
        });
      }
    }
    if (options.mode && planMode !== options.mode) {
      // An explicit compile mode that disagrees with the descriptor mode is
      // a different plan, not a silent override: fail closed.
      if (options.target.mode && options.target.mode !== options.mode) {
        policyBlockers.push({
          path: "/mode",
          code: "MODE_MISMATCH",
          message: `compile mode "${options.mode}" differs from target descriptor mode "${options.target.mode}"`,
          remedy: "Align the compile mode with the target descriptor, then recompile.",
        });
      }
      planMode = options.mode;
    }
    if (policyBlockers.length > 0) {
      return { ok: false, blockers: policyBlockers, warnings: negotiation?.warnings ?? [] };
    }
  } else if (options.target && !planMode) {
    planMode = defaultModeForTarget(options.target);
  }

  const suiteHash = input.suiteHash || sha256Json(suite as unknown as import("@kasitek/evals-contracts").JsonValue);
  const createdAt = options.now ?? new Date().toISOString();
  const expandedTasks = resolved.expanded.map((entry) => entry.task);
  const manifest: PlanTrialEntry[] = [];
  for (const entry of resolved.expanded) {
    const graderDigests = entry.task.graders.map((grader) => graderDigest(grader));
    for (let trial = 1; trial <= k; trial += 1) {
      manifest.push({
        trialId: `${entry.task.id}:${trial}`,
        taskId: entry.task.id,
        baseTaskId: entry.baseTaskId,
        trial,
        ...(entry.dataset
          ? {
              datasetName: entry.dataset.name,
              datasetVersion: entry.dataset.version,
              ...(entry.datasetDigest ? { datasetDigest: entry.datasetDigest } : {}),
            }
          : {}),
        ...(entry.row ? { rowId: entry.row.id, rowDigest: sha256Json(entry.row as unknown as import("@kasitek/evals-contracts").JsonValue) } : {}),
        graderDigests,
      });
    }
  }
  const digest = frozenPlanDigest({
    suiteHash,
    manifest,
    k,
    selection: options.selection,
    capabilities,
    budget,
    targetId: options.targetId,
    seed: options.seed,
    datasets: resolved.datasets,
    graders: resolved.graders,
    mode: planMode,
    hostPolicyName: options.hostPolicy?.name,
  });
  const plan: FrozenPlan = {
    schemaVersion: "1.0",
    planId: options.planId ?? `plan_${digest.slice(0, 24)}`,
    suiteId: suite.id,
    suiteHash,
    suite: cloneJson(suite),
    tasks: expandedTasks,
    k,
    capabilities: { ...capabilities },
    budget: { ...budget },
    createdAt,
    ...(options.targetId ? { targetId: options.targetId } : {}),
    ...(options.selection ? { selection: cloneJson(options.selection) } : {}),
    digest,
    manifest,
    ...(resolved.datasets.length ? { datasets: resolved.datasets } : {}),
    ...(resolved.graders.length ? { graders: resolved.graders } : {}),
    ...(options.seed ? { seed: options.seed } : {}),
    ...(negotiation?.warnings.length ? { warnings: negotiation.warnings } : {}),
    ...(planMode ? { mode: planMode } : {}),
    ...(options.hostPolicy ? { hostPolicyName: options.hostPolicy.name } : {}),
  };
  return { ok: true, plan: deepFreeze(plan), blockers: [], warnings: negotiation?.warnings ?? [] };
}

function redactedExecution(
  execution: TrialExecution,
  redact: (value: unknown) => unknown,
): TrialExecution {
  return redact(execution) as TrialExecution;
}

function failedExecution(task: TaskSpec, status: "failed" | "cancelled", error: string): TrialExecution {
  return {
    status,
    finalOutput: "",
    transcript: [],
    toolCalls: [],
    approvals: [],
    metrics: { latencyMs: 0, turns: task.turns.length, toolCalls: 0 },
    error,
  };
}

function mergeEnvironmentOutcome(
  execution: TrialExecution,
  snapshot: TrialExecution["environmentOutcome"],
): void {
  const existingOutcome = execution.environmentOutcome;
  const hasOutcome = Boolean(
    existingOutcome && (Object.keys(existingOutcome.state).length > 0 || existingOutcome.sideEffects.length > 0),
  );
  if (!hasOutcome && snapshot && (Object.keys(snapshot.state).length > 0 || snapshot.sideEffects.length > 0)) {
    execution.environmentOutcome = snapshot;
  }
}

function makeTrialResult(input: {
  runId: string;
  task: TaskSpec;
  trial: number;
  startedAt: string;
  completedAt: string;
  execution: TrialExecution;
  graded: GradeSummary | undefined;
  graderError?: string;
  redact?: (value: unknown) => unknown;
}): TrialResult {
  const { runId, task, trial, startedAt, completedAt, execution, graded, graderError } = input;
  const trialId = `${task.id}:${trial}`;
  const verificationSource: VerificationSource = {
    kind: "trial",
    id: trialId,
    taskId: task.id,
    trialId,
    runId,
  };
  const rawVerifications = graded
    ? buildVerifierAssertions({
        task,
        execution,
        grades: graded.results,
        now: completedAt,
        source: verificationSource,
      })
    : graderError
      ? [
          verifierFailureForHarnessError({
            task,
            execution,
            error: graderError,
            now: completedAt,
            source: verificationSource,
          }),
        ]
      : [];
  const sanitize = input.redact ?? ((value: unknown) => value);
  const verifications = rawVerifications.map(
    (entry) => sanitize(redactClone(entry)) as unknown as NonNullable<TrialResult["verifications"]>[number],
  );
  const safeGrades = graded
    ? (sanitize(redactClone(graded.results)) as unknown as TrialResult["grades"])
    : [];
  const trialResult: TrialResult = {
    runId,
    taskId: task.id,
    taskTitle: task.title,
    trial,
    trialId: `${task.id}:${trial}`,
    targetId: "",
    startedAt,
    completedAt,
    status: graderError ? "failed" : execution.status,
    execution,
    grades: safeGrades,
    score: graded?.score ?? 0,
    passed: graded?.passed ?? false,
    hardGateViolations: graded?.hardGateViolations ?? 0,
    ...(verifications.length > 0 ? { verifications } : {}),
    ...(verifications.length > 0 ? { verificationSummary: summarizeVerifications(verifications) } : {}),
    ...(graderError ? { error: graderError } : execution.error ? { error: execution.error } : {}),
  };
  if (graded) trialResult.dimensions = trialDimensions(graded.results);
  trialResult.failureCategory = classifyTrialFailure(trialResult, task);
  return trialResult;
}

/**
 * Execute one (task, trial) pair. This owns prepare → invoke → observe → grade
 * → redact → dispose and records exactly one redacted trial through the host
 * evidence sink.
 */
export async function executeTrial(plan: FrozenPlan, key: TrialKey, host: TrialHost): Promise<TrialResult> {
  const task = plan.tasks.find((candidate) => candidate.id === key.taskId);
  if (!task) throw new TrialKeyError(key.taskId);
  if (!Number.isInteger(key.trial) || key.trial < 1) {
    throw new Error(`trial number must be a positive integer: ${key.trial}`);
  }
  const now = () => host.clock?.now() ?? new Date().toISOString();
  const trialId = `${task.id}:${key.trial}`;
  if (host.budget && !(await host.budget.allow({ planId: plan.planId, trial: key }))) {
    throw new BudgetExceededError();
  }
  host.onProgress?.({
    type: "trial.started",
    planId: plan.planId,
    runId: host.runId,
    trialId,
    taskId: task.id,
    trial: key.trial,
  });

  const startedAt = now();
  const signal = host.signal ?? new AbortController().signal;
  let environment: EnvironmentHandle | undefined;
  let execution: TrialExecution | undefined;
  let infraError: string | undefined;
  const cleanupFailures: string[] = [];
  const attempts = Math.max(0, host.infraRetries ?? plan.budget.infraRetries ?? 0) + 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal.aborted) {
      infraError = "cancelled";
      break;
    }
    try {
      environment = await host.environmentResolver.prepare({
        runId: host.runId,
        suiteId: plan.suiteId,
        taskId: task.id,
        trial: key.trial,
        environment: task.environment ?? { kind: "none" },
        signal,
      });
      // EVL-06: reference answers and grading rules never reach a target.
      // Only replay/fixture adapters explicitly declaring
      // `handlesReferenceSolutions` receive the full grading-side task.
      const handlesReferences = host.targetAdapter.handlesReferenceSolutions === true;
      const adapterTask = handlesReferences ? task : targetFacingTask(task);
      const trialExecution = await host.targetAdapter.runTrial(adapterTask, {
        runId: host.runId,
        suite: handlesReferences ? plan.suite : targetFacingSuite(plan.suite),
        task: adapterTask,
        trial: key.trial,
        environment,
        target: host.target,
        signal,
      });
      const snapshot = await environment.snapshot();
      mergeEnvironmentOutcome(trialExecution, snapshot);
      execution = trialExecution;
      infraError = undefined;
      break;
    } catch (error) {
      infraError = error instanceof Error ? error.message : String(error);
      if (attempt + 1 >= attempts || signal.aborted) break;
    } finally {
      const handle = environment;
      environment = undefined;
      if (handle) {
        // EVL-10: cleanup failures are retried once by the host and, if they
        // persist, recorded visibly on the trial instead of being swallowed.
        try {
          await handle.teardown();
        } catch (firstError) {
          try {
            await handle.teardown();
          } catch (secondError) {
            cleanupFailures.push(
              secondError instanceof Error ? secondError.message : String(secondError ?? firstError),
            );
          }
        }
      }
    }
  }
  const completedAt = now();
  const redact = host.redact ?? ((value: unknown) => redactValue(value));
  if (!execution) {
    const cancelled = signal.aborted;
    execution = cancelled
      ? failedExecution(task, "cancelled", infraError ?? "cancelled")
      : failedExecution(task, "failed", infraError ?? "target execution failed");
  }
  if (cleanupFailures.length > 0) {
    execution.cleanupFailures = [...cleanupFailures];
  }
  const safeExecution = redactedExecution(execution, redact);
  let graded: GradeSummary | undefined;
  let graderError: string | undefined;
  try {
    graded = host.rubricJudge
      ? await gradeTrialWithJudge({
          task,
          execution,
          capabilities: { ...plan.capabilities, judge: true },
          judgeProvider: host.rubricJudge,
          judgeOptions: host.judgeOptions,
          qualification: host.qualification,
          signal,
        })
      : gradeTrial({
          task,
          execution,
          capabilities: plan.capabilities,
        });
  } catch (error) {
    graderError = `grader failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const trial = makeTrialResult({
    runId: host.runId,
    task,
    trial: key.trial,
    startedAt,
    completedAt,
    execution: safeExecution,
    graded,
    graderError,
    redact,
  });
  trial.targetId = host.target.id;
  await host.evidenceSink.recordTrial(trial);
  await host.budget?.record?.(trial);
  host.onProgress?.({ type: "trial.done", planId: plan.planId, runId: host.runId, trial });
  return trial;
}

export function summarizePlan(plan: FrozenPlan, trials: TrialResult[], options: SummaryOptions = {}): RunSummary {
  const startedAt = options.startedAt ?? plan.createdAt;
  const completedAt = options.completedAt ?? trials.at(-1)?.completedAt ?? startedAt;
  const summary = summarizeRun(trials, {
    k: plan.k,
    targetId: options.targetId ?? plan.targetId ?? "embedded",
    suiteId: plan.suiteId,
    runId: options.runId ?? plan.planId,
    startedAt,
    completedAt,
    expectedTrialIds:
      plan.manifest?.length
        ? plan.manifest.map((entry) => entry.trialId)
        : plan.tasks.flatMap((task) =>
            Array.from({ length: plan.k }, (_, index) => `${task.id}:${index + 1}`),
          ),
    coveragePolicy: options.coveragePolicy,
  });
  summary.suiteHash = plan.suiteHash;
  if (plan.datasets?.length) summary.datasetDigest = sha256Json(plan.datasets as never);
  if (plan.graders?.length) summary.graderDigest = sha256Json(plan.graders as never);
  if (options.status) summary.status = options.status;
  return summary;
}

export function comparePlans(baseline: RunSummary, candidate: RunSummary): Comparison {
  return compareSummaries([baseline, candidate]);
}

export const evaluationEngine: EvaluationEngine = {
  compile: compilePlan,
  executeTrial,
  summarize: summarizePlan,
  compare: comparePlans,
};

export { sha256Json, suiteHash, frozenPlanDigest, graderDigest, gradeTrial };

export type { EvidenceSink, TrialBudgetCheck, TargetConfig };
