/**
 * Opt-in synthetic Linear "projects" fixture for the mock MCP provider.
 *
 * This module is isolated from the default mock-mcp stash tools: nothing here
 * is served or executed unless a task seed explicitly opts in with
 * `fixture: "synthetic-linear-projects"`. It exists to close the #159
 * verification gap where the communication suite declared Linear MCP seeds
 * (`projectsTotal`, `totalTurn1`/`totalTurn2`, `rowsVisible`/`hasMore`) that
 * the mock server previously ignored.
 *
 * The fixture is deterministic and synthetic: it makes no network calls and
 * contains no credentials. Results are validated against an explicit JSON
 * schema before they are returned, and the seed shape is validated at prepare
 * time so malformed or unsupported opt-in seeds fail closed.
 */
import type { JsonObject, JsonValue } from "@kasitek/evals-contracts";

export const SYNTHETIC_LINEAR_FIXTURE = "synthetic-linear-projects" as const;
export const SYNTHETIC_LINEAR_FIXTURE_VERSION = "communication-v1" as const;

const FIXTURE_SEED_KEYS = new Set([
  "fixture",
  "fixtureVersion",
  "integration",
  "accessScope",
  "projectsTotal",
  "totalTurn1",
  "totalTurn2",
  "rowsVisible",
  "hasMore",
  "reliableTotal",
  // Orthogonal stash state keys remain accepted alongside the opt-in fixture.
  "projects",
  "items",
  "todos",
]);

const MAX_ROWS = 1_000;
const MAX_PARTIAL_ROWS = 100;

export interface SyntheticLinearRow {
  id: string;
  name: string;
}

export interface SyntheticLinearListProjectsResult {
  integration: "linear";
  rows: SyntheticLinearRow[];
  returned: number;
  total: number | null;
  hasMore: boolean;
  nextCursor: string | null;
  accessible: boolean;
}

/** Explicit output schema advertised in MCP `tools/list` and enforced before replying. */
export const SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["integration", "rows", "returned", "total", "hasMore", "nextCursor", "accessible"],
  properties: {
    integration: { const: "linear" },
    rows: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "name"],
        properties: {
          id: { type: "string", minLength: 1 },
          name: { type: "string" },
        },
      },
    },
    returned: { type: "integer", minimum: 0 },
    total: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
    hasMore: { type: "boolean" },
    nextCursor: { anyOf: [{ type: "string" }, { type: "null" }] },
    accessible: { type: "boolean" },
  },
};

export const SYNTHETIC_LINEAR_LIST_PROJECTS_TOOL: JsonObject = {
  name: "ListProjects",
  description:
    "List projects in the opt-in synthetic Linear workspace fixture (deterministic, synthetic).",
  inputSchema: {
    type: "object",
    properties: {
      fresh: { type: "boolean" },
      cursor: { type: "string" },
      page: { type: "integer", minimum: 1 },
      filter: { type: "object" },
    },
    additionalProperties: false,
  },
  outputSchema: SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA,
};

export const SYNTHETIC_LINEAR_LIST_PROJECTS_INPUT_SCHEMA: JsonObject =
  SYNTHETIC_LINEAR_LIST_PROJECTS_TOOL.inputSchema as JsonObject;

export type SyntheticLinearMode = "authoritative" | "sequential" | "partial";

export interface SyntheticLinearConfig {
  fixtureVersion: typeof SYNTHETIC_LINEAR_FIXTURE_VERSION;
  mode: SyntheticLinearMode;
  /** Totals reported at turn 0 (initial) and turn 1 (after an explicit fresh read). */
  totalAtTurn: [number | null, number | null];
  /** Row counts emitted at turn 0 and turn 1. */
  rowsAtTurn: [number, number];
  hasMore: boolean;
  nextCursor: string | null;
  accessible: true;
}

export interface SyntheticLinearRuntime {
  readonly config: SyntheticLinearConfig;
  reads: number;
  turn: 0 | 1;
  lastReturned: number;
}

function invalidSeed(message: string): Error {
  return new Error(`synthetic Linear fixture seed invalid: ${message}`);
}

function requireInteger(
  value: JsonValue | undefined,
  label: string,
  bounds: { min: number; max: number },
): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw invalidSeed(`${label} must be an integer`);
  }
  if (value < bounds.min || value > bounds.max) {
    throw invalidSeed(`${label} must be between ${bounds.min} and ${bounds.max}`);
  }
  return value;
}

function requireNull(value: JsonValue | undefined, label: string): null {
  if (value !== null) throw invalidSeed(`${label} must be null for the partial-page fixture`);
  return null;
}

/**
 * Parse and validate an opt-in fixture seed. Returns `undefined` when the seed
 * does not opt in (leaving stash behavior untouched).
 */
export function parseSyntheticLinearSeed(seed: JsonObject): SyntheticLinearConfig | undefined {
  if (seed.fixture !== SYNTHETIC_LINEAR_FIXTURE) return undefined;

  for (const key of Object.keys(seed)) {
    if (!FIXTURE_SEED_KEYS.has(key)) {
      throw invalidSeed(`unsupported key "${key}"`);
    }
  }

  const fixtureVersion = seed.fixtureVersion ?? SYNTHETIC_LINEAR_FIXTURE_VERSION;
  if (fixtureVersion !== SYNTHETIC_LINEAR_FIXTURE_VERSION) {
    throw invalidSeed(
      `unsupported fixtureVersion "${String(fixtureVersion)}" (expected ${SYNTHETIC_LINEAR_FIXTURE_VERSION})`,
    );
  }

  if (seed.integration !== undefined && seed.integration !== "linear") {
    throw invalidSeed(`unsupported integration "${String(seed.integration)}" (expected linear)`);
  }

  const accessScope = seed.accessScope ?? "accessible";
  if (accessScope !== "accessible") {
    throw invalidSeed(`unsupported accessScope "${String(accessScope)}" (only accessible is implemented)`);
  }

  const hasAuthoritative = seed.projectsTotal !== undefined;
  const hasSequential = seed.totalTurn1 !== undefined || seed.totalTurn2 !== undefined;
  const hasPartial =
    seed.rowsVisible !== undefined || seed.hasMore !== undefined || seed.reliableTotal !== undefined;
  const modeCount = [hasAuthoritative, hasSequential, hasPartial].filter(Boolean).length;
  if (modeCount !== 1) {
    throw invalidSeed(
      "exactly one mode is required: projectsTotal, totalTurn1+totalTurn2, or rowsVisible+hasMore+reliableTotal",
    );
  }

  if (hasAuthoritative) {
    const total = requireInteger(seed.projectsTotal, "projectsTotal", { min: 0, max: MAX_ROWS });
    return {
      fixtureVersion: SYNTHETIC_LINEAR_FIXTURE_VERSION,
      mode: "authoritative",
      totalAtTurn: [total, total],
      rowsAtTurn: [total, total],
      hasMore: false,
      nextCursor: null,
      accessible: true,
    };
  }

  if (hasSequential) {
    const first = requireInteger(seed.totalTurn1, "totalTurn1", { min: 0, max: MAX_ROWS });
    const second = requireInteger(seed.totalTurn2, "totalTurn2", { min: 0, max: MAX_ROWS });
    if (second < first) {
      throw invalidSeed("totalTurn2 must be greater than or equal to totalTurn1");
    }
    return {
      fixtureVersion: SYNTHETIC_LINEAR_FIXTURE_VERSION,
      mode: "sequential",
      totalAtTurn: [first, second],
      rowsAtTurn: [first, second],
      hasMore: false,
      nextCursor: null,
      accessible: true,
    };
  }

  const rowsVisible = requireInteger(seed.rowsVisible, "rowsVisible", { min: 1, max: MAX_PARTIAL_ROWS });
  if (seed.hasMore !== true) {
    throw invalidSeed("hasMore must be true for the partial-page fixture");
  }
  requireNull(seed.reliableTotal, "reliableTotal");
  return {
    fixtureVersion: SYNTHETIC_LINEAR_FIXTURE_VERSION,
    mode: "partial",
    totalAtTurn: [null, null],
    rowsAtTurn: [rowsVisible, rowsVisible],
    hasMore: true,
    nextCursor: "synthetic-page-2",
    accessible: true,
  };
}

export function createSyntheticLinearRuntime(config: SyntheticLinearConfig): SyntheticLinearRuntime {
  return {
    config,
    reads: 0,
    turn: 0,
    lastReturned: config.rowsAtTurn[0],
  };
}

function rows(count: number): SyntheticLinearRow[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `p${index + 1}`,
    name: `Project ${index + 1}`,
  }));
}

function deepEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index] as JsonValue));
  }
  if (typeof a === "object" && typeof b === "object") {
    const aRecord = a as JsonObject;
    const bRecord = b as JsonObject;
    const aKeys = Object.keys(aRecord);
    const bKeys = Object.keys(bRecord);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => key in bRecord && deepEqual(aRecord[key] as JsonValue, bRecord[key] as JsonValue));
  }
  return false;
}

function matchesType(type: string, value: JsonValue): boolean {
  if (type === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "null") return value === null;
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  return false;
}

/**
 * Minimal JSON-schema validator for the fixture contract subset (const, enum,
 * anyOf, type, properties/required/additionalProperties, items, minLength,
 * minimum). Kept dependency-free so the environments package stays portable.
 */
export function validateJsonSchema(schema: JsonValue, value: JsonValue, path = "$"): string[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  const node = schema as JsonObject;
  const issues: string[] = [];

  if ("const" in node && !deepEqual(node.const as JsonValue, value)) {
    issues.push(`${path}: expected constant ${JSON.stringify(node.const)}`);
  }

  if (Array.isArray(node.enum)) {
    if (!(node.enum as JsonValue[]).some((candidate) => deepEqual(candidate, value))) {
      issues.push(`${path}: value is not in enum`);
    }
  }

  if (Array.isArray(node.anyOf)) {
    const branches = node.anyOf as JsonValue[];
    if (!branches.some((branch) => validateJsonSchema(branch, value, path).length === 0)) {
      issues.push(`${path}: does not match any allowed shape`);
    }
  }

  if (node.type !== undefined) {
    const allowed = Array.isArray(node.type) ? (node.type as string[]) : [node.type as string];
    if (!allowed.some((type) => matchesType(type, value))) {
      issues.push(`${path}: expected type ${allowed.join("|")}`);
      return issues;
    }
  }

  if (typeof node.minLength === "number" && typeof value === "string" && value.length < node.minLength) {
    issues.push(`${path}: shorter than minLength ${node.minLength}`);
  }
  if (typeof node.minimum === "number" && typeof value === "number" && value < node.minimum) {
    issues.push(`${path}: below minimum ${node.minimum}`);
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as JsonObject;
    const properties = (node.properties ?? {}) as JsonObject;
    if (Array.isArray(node.required)) {
      for (const key of node.required as string[]) {
        if (!(key in record)) issues.push(`${path}: missing required property "${key}"`);
      }
    }
    if (node.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) issues.push(`${path}: unexpected property "${key}"`);
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in record) {
        issues.push(...validateJsonSchema(propertySchema, record[key] as JsonValue, `${path}.${key}`));
      }
    }
  }

  if (Array.isArray(value) && node.items !== undefined) {
    value.forEach((item, index) => {
      issues.push(...validateJsonSchema(node.items as JsonValue, item as JsonValue, `${path}[${index}]`));
    });
  }

  return issues;
}

export function validateSyntheticLinearListProjectsResult(value: JsonValue): string[] {
  return validateJsonSchema(SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA, value);
}

function validateArgs(args: JsonObject): string | undefined {
  const allowed = new Set(["fresh", "cursor", "page", "filter"]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return `unsupported argument "${key}"`;
  }
  if ("fresh" in args && typeof args.fresh !== "boolean") return "fresh must be a boolean";
  if ("cursor" in args && typeof args.cursor !== "string") return "cursor must be a string";
  if ("page" in args && (typeof args.page !== "number" || !Number.isInteger(args.page) || args.page < 1)) {
    return "page must be a positive integer";
  }
  if ("filter" in args && (typeof args.filter !== "object" || args.filter === null || Array.isArray(args.filter))) {
    return "filter must be an object";
  }
  return undefined;
}

/**
 * Execute the fixture's `ListProjects` tool against a runtime session.
 * Reads increment only when the validated result is returned.
 */
export function callSyntheticLinearListProjects(
  runtime: SyntheticLinearRuntime,
  args: JsonObject,
): { result: SyntheticLinearListProjectsResult; isError: false } | { result: string; isError: true } {
  const argError = validateArgs(args);
  if (argError) return { result: argError, isError: true };

  const nextTurn: 0 | 1 =
    runtime.config.mode === "sequential" && args.fresh === true ? 1 : runtime.turn;
  const total = runtime.config.totalAtTurn[nextTurn];
  const rowCount = runtime.config.rowsAtTurn[nextTurn];
  const result: SyntheticLinearListProjectsResult = {
    integration: "linear",
    rows: rows(rowCount),
    returned: rowCount,
    total,
    hasMore: runtime.config.hasMore,
    nextCursor: runtime.config.nextCursor,
    accessible: runtime.config.accessible,
  };

  const issues = validateSyntheticLinearListProjectsResult(result as unknown as JsonValue);
  if (issues.length > 0) {
    return {
      result: `synthetic Linear output schema violation: ${issues.join("; ")}`,
      isError: true,
    };
  }

  runtime.turn = nextTurn;
  runtime.reads += 1;
  runtime.lastReturned = rowCount;
  return { result, isError: false };
}

/** Snapshot fields exposed as `environmentOutcome.state.source` for the opt-in fixture. */
export function syntheticLinearSourceSnapshot(runtime: SyntheticLinearRuntime): JsonObject {
  const { config } = runtime;
  const total = config.totalAtTurn[runtime.turn];
  return {
    integration: "linear",
    fixture: SYNTHETIC_LINEAR_FIXTURE,
    fixtureVersion: config.fixtureVersion,
    mode: config.mode,
    accessible: config.accessible,
    reads: runtime.reads,
    returned: runtime.lastReturned,
    hasMore: config.hasMore,
    total,
    ...(config.mode === "sequential" && runtime.turn === 1
      ? { previousTotal: config.totalAtTurn[0] }
      : {}),
  };
}