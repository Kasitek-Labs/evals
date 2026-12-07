import type { GraderSpec } from "./eval-store.js";

export const GRADER_TYPES = [
  "contains",
  "not_contains",
  "contains_any",
  "regex",
  "equals",
  "tool_called",
  "tool_not_called",
  "tool_sequence",
  "no_failed_tools",
  "max_latency_ms",
  "max_tokens",
  "outcome_saved",
  "judge",
  "llm_judge",
  "web_source_cited",
  "artifact_created",
  "child_delegated",
] as const;

export type GraderType = typeof GRADER_TYPES[number];

export class GraderSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraderSpecError";
  }
}

type Json = Record<string, unknown>;

function record(value: unknown, name: string): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GraderSpecError(`${name} must be an object`);
  }
  return value as Json;
}

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new GraderSpecError(`${name} must be a non-empty string of at most ${max} characters`);
  }
  return value.trim();
}

function optionalText(value: unknown, name: string, max: number): string | undefined {
  if (value == null) return undefined;
  return text(value, name, max);
}

function stringList(value: unknown, name: string, maxItems = 20): string[] {
  const values = typeof value === "string" ? [value] : value;
  if (!Array.isArray(values) || !values.length || values.length > maxItems) {
    throw new GraderSpecError(`${name} must be a string or an array of 1-${maxItems} strings`);
  }
  return values.map((item, index) => text(item, `${name}[${index}]`, 500));
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value == null) return undefined;
  if (typeof value !== "boolean") throw new GraderSpecError(`${name} must be a boolean`);
  return value;
}

function optionalNumber(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value == null) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new GraderSpecError(`${name} must be a number between ${min} and ${max}`);
  }
  return parsed;
}

function optionalScope(value: unknown): "last" | "all_assistant" | undefined {
  if (value == null) return undefined;
  if (value !== "last" && value !== "all_assistant") {
    throw new GraderSpecError("scope must be last or all_assistant");
  }
  return value;
}

function requireValue(grader: Json, name: string): string[] | number {
  const value = grader.value ?? grader.max ?? grader.pattern;
  if (value == null) throw new GraderSpecError(`${name}.value is required`);
  return typeof value === "number" ? value : stringList(value, `${name}.value`);
}

function validateRegex(grader: Json): void {
  const pattern = text(
    grader.pattern ?? grader.value,
    "regex.value",
    2_000,
  );
  const flags = grader.flags == null ? "" : String(grader.flags);
  if (!/^[imsu]*$/.test(flags)) throw new GraderSpecError("regex.flags must use i, m, s or u");
  try {
    new RegExp(pattern, flags);
  } catch (error) {
    throw new GraderSpecError(
      `regex.value is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function validateGraderSpec(raw: unknown, index = 0): GraderSpec {
  const grader = record(raw, `graders[${index}]`);
  const type = text(grader.type, `graders[${index}].type`, 64) as GraderType;
  if (!(GRADER_TYPES as readonly string[]).includes(type)) {
    throw new GraderSpecError(`graders[${index}].type is unsupported: ${type}`);
  }
  optionalText(grader.criterion, `graders[${index}].criterion`, 200);

  if (["contains", "not_contains", "contains_any"].includes(type)) {
    stringList(grader.value, `graders[${index}].value`);
    optionalBoolean(grader.caseSensitive, `graders[${index}].caseSensitive`);
    optionalScope(grader.scope);
  } else if (type === "regex") {
    validateRegex(grader);
    optionalScope(grader.scope);
  } else if (type === "equals") {
    text(grader.value, `graders[${index}].value`, 4_000);
    optionalBoolean(grader.caseSensitive, `graders[${index}].caseSensitive`);
    optionalScope(grader.scope);
  } else if (["tool_called", "tool_not_called", "tool_sequence"].includes(type)) {
    stringList(grader.value, `graders[${index}].value`);
    optionalBoolean(grader.requireSuccess, `graders[${index}].requireSuccess`);
  } else if (type === "no_failed_tools") {
    // No required fields.
  } else if (type === "max_latency_ms" || type === "max_tokens") {
    const value = requireValue(grader, `graders[${index}]`);
    if (typeof value !== "number" || value <= 0) {
      throw new GraderSpecError(`graders[${index}].value must be a positive number`);
    }
  } else if (type === "outcome_saved") {
    optionalText(grader.kind, `graders[${index}].kind`, 80);
    optionalText(grader.status, `graders[${index}].status`, 80);
  } else if (type === "judge" || type === "llm_judge") {
    text(grader.rubric, `graders[${index}].rubric`, 8_000);
    optionalNumber(grader.min, `graders[${index}].min`, 0, 1);
  } else if (type === "web_source_cited") {
    optionalText(grader.value, `graders[${index}].value`, 500);
    optionalText(grader.url, `graders[${index}].url`, 2_000);
    optionalText(grader.domain, `graders[${index}].domain`, 200);
    optionalText(grader.title, `graders[${index}].title`, 500);
    optionalNumber(grader.minCount, `graders[${index}].minCount`, 1, 100);
    optionalBoolean(grader.requireCitedInOutput, `graders[${index}].requireCitedInOutput`);
  } else if (type === "artifact_created") {
    optionalText(grader.name, `graders[${index}].name`, 200);
    if (grader.namePattern != null) {
      const pattern = text(grader.namePattern, `graders[${index}].namePattern`, 500);
      try {
        new RegExp(pattern);
      } catch (error) {
        throw new GraderSpecError(
          `graders[${index}].namePattern is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    optionalText(grader.contentType, `graders[${index}].contentType`, 200);
    optionalNumber(grader.minBytes, `graders[${index}].minBytes`, 0, 100_000_000);
    optionalBoolean(grader.requireVerified, `graders[${index}].requireVerified`);
  } else if (type === "child_delegated") {
    optionalText(grader.name, `graders[${index}].name`, 200);
    optionalText(grader.slug, `graders[${index}].slug`, 200);
    optionalText(grader.state, `graders[${index}].state`, 80);
    optionalNumber(grader.minCount, `graders[${index}].minCount`, 1, 100);
  }
  return { ...grader, type };
}

export function validateGraderSpecs(raw: unknown): GraderSpec[] {
  if (!Array.isArray(raw)) throw new GraderSpecError("graders must be an array");
  if (raw.length > 50) throw new GraderSpecError("graders must contain at most 50 entries");
  return raw.map((grader, index) => validateGraderSpec(grader, index));
}
