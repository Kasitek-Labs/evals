import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type {
  CompileOptions,
  DatasetAssetInput,
  GraderRegistryEntry,
  JsonValue,
  PlanBlocker,
  PlanTrialEntry,
  PlanWarning,
  SuiteSpec,
  TargetCapabilities,
} from "@kasitek/evals-contracts";
import { compilePlan } from "./engine.js";
import { loadDatasetAsset, loadSuite, validateSuite } from "./loader.js";
import { expectedTrialIds, sha256Json, suiteHash } from "./provenance.js";

/**
 * Standalone suite/dataset/experiment authoring shared by the CLI and the
 * headless API server (EVL-08). Both surfaces call this module, so validation
 * and plan digests cannot drift between hosts.
 */
export class StaleEditError extends Error {
  readonly code = "STALE_EDIT";
  readonly expectedHash?: string;
  readonly actualHash?: string;

  constructor(message: string, hashes: { expectedHash?: string; actualHash?: string } = {}) {
    super(message);
    this.name = "StaleEditError";
    this.expectedHash = hashes.expectedHash;
    this.actualHash = hashes.actualHash;
  }
}

export function suiteFileHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function readIfExists(path: string): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  return readFile(path, "utf8");
}

function serializeSuite(suite: SuiteSpec, path: string): string {
  const extension = extname(path).toLowerCase();
  if (extension === ".json") return `${JSON.stringify(suite, null, 2)}\n`;
  if (extension === ".yaml" || extension === ".yml") return stringifyYaml(suite);
  throw new Error(`unsupported suite file extension "${extension || path}" (expected .json, .yaml, or .yml)`);
}

/**
 * Write a validated suite file. Without `expectedHash` the file must not
 * exist yet (create). With `expectedHash` the current file content must
 * hash to it (revise): a stale edit can never silently replace a published
 * revision.
 */
export async function writeSuiteFile(
  path: string,
  suite: SuiteSpec,
  options: { expectedHash?: string } = {},
): Promise<{ path: string; hash: string; created: boolean }> {
  const validated = validateSuite(suite);
  const text = serializeSuite(validated, path);
  const existing = await readIfExists(path);
  if (existing !== undefined) {
    const actualHash = suiteFileHash(existing);
    if (options.expectedHash === undefined) {
      throw new StaleEditError(`suite file already exists: ${path} (pass expectedHash to revise it)`, { actualHash });
    }
    if (actualHash !== options.expectedHash) {
      throw new StaleEditError(
        `stale edit: ${path} changed since hash ${options.expectedHash.slice(0, 12)}… (now ${actualHash.slice(0, 12)}…)`,
        { expectedHash: options.expectedHash, actualHash },
      );
    }
  } else if (options.expectedHash !== undefined) {
    throw new StaleEditError(`suite file does not exist: ${path}`, { expectedHash: options.expectedHash });
  }
  await mkdir(dirname(path) || ".", { recursive: true });
  await writeFile(path, text, "utf8");
  return { path, hash: suiteFileHash(text), created: existing === undefined };
}

export async function readSuiteFile(path: string): Promise<{ suite: SuiteSpec; hash: string }> {
  const text = await readFile(path, "utf8");
  return { suite: await loadSuite(path), hash: suiteFileHash(text) };
}

/** Capabilities assumed by standalone authoring previews (maximal, minus judge). */
export const AUTHORING_PREVIEW_CAPABILITIES: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

export interface PlanAuthoringOptions {
  capabilities?: TargetCapabilities;
  selection?: CompileOptions["selection"];
  k?: number;
  datasets?: DatasetAssetInput[];
  graderRegistry?: GraderRegistryEntry[] | Record<string, GraderRegistryEntry>;
  seed?: string;
  targetId?: string;
  negotiate?: boolean;
}

export interface AuthoringPlanResult {
  ok: boolean;
  suiteId: string;
  suiteHash: string;
  digest?: string;
  planId?: string;
  trialIds: string[];
  manifest: PlanTrialEntry[];
  warnings: PlanWarning[];
  blockers: PlanBlocker[];
}

/** Validate and compile a suite object into the shared frozen-plan preview. */
export function planSuiteObject(suiteRaw: unknown, options: PlanAuthoringOptions = {}): AuthoringPlanResult {
  const suite = validateSuite(suiteRaw);
  const compiled = compilePlan(
    { suite, suiteHash: suiteHash(suite) },
    options.capabilities ?? AUTHORING_PREVIEW_CAPABILITIES,
    {
      ...(options.k !== undefined ? { k: options.k } : {}),
      ...(options.selection ? { selection: options.selection } : {}),
      ...(options.datasets ? { datasets: options.datasets } : {}),
      ...(options.graderRegistry ? { graderRegistry: options.graderRegistry } : {}),
      ...(options.seed ? { seed: options.seed } : {}),
      targetId: options.targetId ?? "authoring-preview",
      ...(options.negotiate !== undefined ? { negotiate: options.negotiate } : {}),
      now: "1970-01-01T00:00:00.000Z",
    },
  );
  return {
    ok: compiled.ok,
    suiteId: suite.id,
    suiteHash: suiteHash(suite),
    ...(compiled.plan
      ? {
          digest: compiled.plan.digest,
          planId: compiled.plan.planId,
          trialIds: expectedTrialIds(compiled.plan.manifest ?? []),
          manifest: compiled.plan.manifest ?? [],
        }
      : { trialIds: [], manifest: [] }),
    warnings: compiled.warnings,
    blockers: compiled.blockers,
  };
}

/** Load and compile a suite file (same validation/digest as the UI surface). */
export async function planSuiteFile(path: string, options: PlanAuthoringOptions = {}): Promise<AuthoringPlanResult> {
  const suite = await loadSuite(path);
  return planSuiteObject(suite, options);
}

/** Load dataset asset files for compilation (`name=path@version` specs handled by callers). */
export async function loadDatasetAssets(
  specs: Array<{ path: string; name?: string; version?: string }>,
): Promise<DatasetAssetInput[]> {
  const assets: DatasetAssetInput[] = [];
  for (const spec of specs) {
    const name = spec.name ?? basename(spec.path).replace(/\.[^.]+$/, "");
    assets.push(await loadDatasetAsset(spec.path, { name, version: spec.version ?? "1" }));
  }
  return assets;
}

export interface ExperimentArm {
  id: string;
  label?: string;
  targetId?: string;
  model?: string;
  promptHash?: string;
}

export interface TwoArmExperimentConfig {
  id: string;
  variable: "target" | "model" | "prompt";
  seed?: string;
  arms: ExperimentArm[];
}

export interface TwoArmExperimentResult {
  experimentId: string;
  variable: TwoArmExperimentConfig["variable"];
  seed?: string;
  /** Arm ids in recorded randomized execution order. */
  order: string[];
  arms: Array<{ id: string; planId?: string; digest?: string; trialIds: string[] }>;
  digest: string;
  blockers: PlanBlocker[];
}

function armVariableValue(arm: ExperimentArm, variable: TwoArmExperimentConfig["variable"]): string | undefined {
  if (variable === "target") return arm.targetId;
  if (variable === "model") return arm.model;
  return arm.promptHash;
}

/**
 * Compile a two-arm experiment: one frozen selection (suite, datasets,
 * graders, repetitions, seed) compiled per arm, differing only in the
 * declared variable. Arm order is randomized from the recorded seed.
 */
export function compileTwoArmExperiment(input: {
  suite: SuiteSpec;
  config: TwoArmExperimentConfig;
  capabilities?: TargetCapabilities | Record<string, TargetCapabilities>;
  datasets?: DatasetAssetInput[];
  graderRegistry?: PlanAuthoringOptions["graderRegistry"];
  selection?: CompileOptions["selection"];
  k?: number;
}): TwoArmExperimentResult {
  const { config } = input;
  const blockers: PlanBlocker[] = [];
  if (config.arms.length !== 2) {
    blockers.push({ path: "/arms", code: "EXPERIMENT_ARMS", message: "a two-arm experiment requires exactly two arms" });
  }
  const ids = config.arms.map((arm) => arm.id);
  if (new Set(ids).size !== ids.length) {
    blockers.push({ path: "/arms", code: "EXPERIMENT_ARMS", message: "arm ids must be unique" });
  }
  for (const arm of config.arms) {
    if (!armVariableValue(arm, config.variable)) {
      blockers.push({
        path: `/arms/${arm.id}/${config.variable}`,
        code: "EXPERIMENT_VARIABLE_MISSING",
        message: `arm "${arm.id}" has no ${config.variable} value for the declared variable`,
      });
    }
  }
  if (config.arms.length === 2) {
    const [a, b] = config.arms as [ExperimentArm, ExperimentArm];
    if (armVariableValue(a, config.variable) === armVariableValue(b, config.variable)) {
      blockers.push({
        path: "/arms",
        code: "EXPERIMENT_VARIABLE_UNCHANGED",
        message: `both arms use the same ${config.variable} value; declare a real two-arm variable`,
      });
    }
  }
  const suite = validateSuite(input.suite);
  const capabilitiesFor = (arm: ExperimentArm): TargetCapabilities => {
    const caps = input.capabilities;
    if (!caps) return AUTHORING_PREVIEW_CAPABILITIES;
    if ("transcript" in caps) return caps as TargetCapabilities;
    return (caps as Record<string, TargetCapabilities>)[arm.id] ?? AUTHORING_PREVIEW_CAPABILITIES;
  };
  const arms = config.arms.map((arm) => {
    const compiled = compilePlan({ suite, suiteHash: suiteHash(suite) }, capabilitiesFor(arm), {
      ...(input.k !== undefined ? { k: input.k } : {}),
      ...(input.selection ? { selection: input.selection } : {}),
      ...(input.datasets ? { datasets: input.datasets } : {}),
      ...(input.graderRegistry ? { graderRegistry: input.graderRegistry } : {}),
      seed: config.seed,
      targetId: armVariableValue(arm, config.variable) ?? arm.id,
      now: "1970-01-01T00:00:00.000Z",
    });
    return {
      id: arm.id,
      ...(compiled.plan?.planId ? { planId: compiled.plan.planId } : {}),
      ...(compiled.plan?.digest ? { digest: compiled.plan.digest } : {}),
      trialIds: expectedTrialIds(compiled.plan?.manifest ?? []),
      blockers: compiled.blockers,
    };
  });
  for (const arm of arms) blockers.push(...arm.blockers.map((b) => ({ ...b, message: `arm ${arm.id}: ${b.message}` })));
  if (arms.length === 2 && arms[0]!.trialIds.length > 0) {
    const [a, b] = arms as [typeof arms[0], typeof arms[0]];
    if (JSON.stringify(a.trialIds) !== JSON.stringify(b.trialIds)) {
      blockers.push({
        path: "/arms",
        code: "EXPERIMENT_SELECTION_DRIFT",
        message: "arms compiled different trial selections; a paired experiment must fix the selection",
      });
    }
  }
  const seed = config.seed ?? config.id;
  const order = [...config.arms].map((arm) => arm.id);
  if (order.length === 2) {
    const hashes = order.map((id) => createHash("sha256").update(`${seed}:${id}`).digest("hex"));
    if (hashes[1]! < hashes[0]!) order.reverse();
  }
  const digest = sha256Json({
    experimentId: config.id,
    variable: config.variable,
    seed,
    suiteHash: suiteHash(suite),
    order,
    arms: arms.map((arm) => ({ id: arm.id, digest: arm.digest ?? null, trialIds: arm.trialIds })),
  } as unknown as JsonValue);
  return {
    experimentId: config.id,
    variable: config.variable,
    seed,
    order,
    arms: arms.map(({ id, planId, digest: armDigest, trialIds }) => ({
      id,
      ...(planId ? { planId } : {}),
      ...(armDigest ? { digest: armDigest } : {}),
      trialIds,
    })),
    digest,
    blockers,
  };
}

export function schedulingStarterSuite(overrides: Partial<SuiteSpec> = {}): SuiteSpec {
  return validateSuite({
    schemaVersion: "1.0",
    id: "scheduling",
    title: "Dispatch behavior",
    suiteKind: "regression",
    tasks: [
      {
        id: "missing-region",
        title: "Request the missing region",
        turns: [{ content: "Schedule a technician tomorrow." }],
        graders: [{ type: "text", op: "contains", value: "region" }],
        referenceSolution: { finalOutput: "Which region should I schedule the technician for?" },
      },
    ],
    ...overrides,
  } as SuiteSpec);
}

export async function suiteFileExists(path: string): Promise<boolean> {
  return (await readIfExists(path)) !== undefined;
}

