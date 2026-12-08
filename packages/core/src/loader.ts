import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import { LineCounter, parseDocument } from "yaml";
import { parse as parseJsonSource } from "json-source-map";
import {
  isJsonObject,
  suiteSchema,
  type GraderSpec,
  type SuiteSpec,
  type SuiteValidationIssue,
  type TaskSpec,
} from "@kasitek/evals-contracts";
import { SuiteValidationError } from "./errors.js";

const MAX_SUITE_BYTES = 2_000_000;
const ajv = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
const validateSchema = ajv.compile(suiteSchema as object);

function formatAjvError(error: ErrorObject): SuiteValidationIssue {
  const path = error.instancePath || "/";
  const extra = error.params && Object.keys(error.params).length
    ? ` (${Object.entries(error.params).map(([key, value]) => `${key}=${String(value)}`).join(", ")})`
    : "";
  return { path, message: `${error.message ?? "invalid value"}${extra}` };
}

function assertString(value: unknown, path: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new SuiteValidationError("Invalid suite field", [
      { path, message: `must be a non-empty string of at most ${max} characters` },
    ]);
  }
  return value.trim();
}

function validateGrader(grader: GraderSpec, path: string): void {
  if (grader.type === "text") {
    if (grader.op === "regex") {
      try {
        new RegExp(String(grader.value), grader.flags ?? "");
      } catch (error) {
        throw new SuiteValidationError("Invalid regex grader", [
          { path: `${path}/value`, message: error instanceof Error ? error.message : String(error) },
        ]);
      }
    }
    if (grader.op === "json_schema") {
      if (!isJsonObject(grader.value)) {
        throw new SuiteValidationError("Invalid JSON schema grader", [
          { path: `${path}/value`, message: "must be a JSON schema object" },
        ]);
      }
      try {
        ajv.compile(grader.value as object);
      } catch (error) {
        throw new SuiteValidationError("Invalid JSON schema grader", [
          { path: `${path}/value`, message: error instanceof Error ? error.message : String(error) },
        ]);
      }
    }
    if (grader.op === "contains" || grader.op === "not_contains") {
      const valid = typeof grader.value === "string" || Array.isArray(grader.value);
      if (!valid) {
        throw new SuiteValidationError("Invalid text grader", [
          { path: `${path}/value`, message: "must be a string or array of strings" },
        ]);
      }
    }
  }
  if (grader.type === "tool_calls") {
    if (["must_call", "must_not_call", "arg_match"].includes(grader.op) && !grader.name) {
      throw new SuiteValidationError("Invalid tool grader", [
        { path: `${path}/name`, message: "is required for this operation" },
      ]);
    }
    if (grader.op === "count_bounds" && grader.min === undefined && grader.max === undefined) {
      throw new SuiteValidationError("Invalid tool grader", [
        { path, message: "count_bounds requires min or max" },
      ]);
    }
    if (grader.op === "arg_match" && !grader.args) {
      throw new SuiteValidationError("Invalid tool grader", [
        { path: `${path}/args`, message: "is required for arg_match" },
      ]);
    }
  }
  if (grader.type === "llm_rubric") {
    assertString(grader.rubric, `${path}/rubric`, 20_000);
  }
}

export function validateSuite(raw: unknown): SuiteSpec {
  if (!validateSchema(raw)) {
    throw new SuiteValidationError(
      "Suite failed JSON Schema validation",
      (validateSchema.errors ?? []).map(formatAjvError),
    );
  }
  const suite = raw as SuiteSpec;
  const issues: SuiteValidationIssue[] = [];
  const taskIds = new Set<string>();
  suite.tasks.forEach((task, index) => {
    if (taskIds.has(task.id)) {
      issues.push({ path: `/tasks/${index}/id`, message: `duplicate task id "${task.id}"` });
    }
    taskIds.add(task.id);
    if (task.turns.length === 0) {
      issues.push({ path: `/tasks/${index}/turns`, message: "must contain at least one turn" });
    }
    task.graders.forEach((grader, graderIndex) => {
      try {
        validateGrader(grader, `/tasks/${index}/graders/${graderIndex}`);
      } catch (error) {
        if (error instanceof SuiteValidationError) issues.push(...error.issues);
        else throw error;
      }
    });
  });
  if (issues.length > 0) throw new SuiteValidationError("Suite failed semantic validation", issues);
  return suite;
}

function jsonPointerPath(path: string): string {
  return path === "/" ? "" : path;
}

function enrichJsonIssues(text: string, error: SuiteValidationError, source: string): SuiteValidationError {
  let pointers: Record<string, { key?: { line: number; column: number }; value: { line: number; column: number } }> = {};
  try {
    pointers = parseJsonSource(text).pointers;
  } catch {
    return error;
  }
  const issues = error.issues.map((issue) => {
    const pointer = pointers[jsonPointerPath(issue.path)];
    const position = pointer?.value ?? pointer?.key;
    return {
      ...issue,
      file: source,
      ...(position ? { line: position.line, column: position.column } : {}),
    };
  });
  return new SuiteValidationError(error.message, issues);
}

function enrichYamlIssues(
  doc: ReturnType<typeof parseDocument>,
  lineCounter: LineCounter,
  error: SuiteValidationError,
  source: string,
): SuiteValidationError {
  const issues = error.issues.map((issue) => {
    const segments = issue.path.replace(/^\//, "").split("/").filter(Boolean);
    const node = segments.length ? doc.getIn(segments, true) : doc.contents;
    const pos = node && "range" in node && node.range ? lineCounter.linePos(node.range[0]) : undefined;
    return {
      ...issue,
      file: source,
      ...(pos ? { line: pos.line, column: pos.col } : {}),
    };
  });
  return new SuiteValidationError(error.message, issues);
}

export function parseSuiteText(text: string, format: "json" | "yaml", source = "suite"): SuiteSpec {
  if (Buffer.byteLength(text, "utf8") > MAX_SUITE_BYTES) {
    throw new SuiteValidationError("Suite file is too large", [
      { path: source, message: `must be at most ${MAX_SUITE_BYTES} bytes` },
    ]);
  }
  let raw: unknown;
  if (format === "json") {
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new SuiteValidationError("Suite is not valid JSON", [
        { path: source, message: error instanceof Error ? error.message : String(error) },
      ]);
    }
    try {
      return validateSuite(raw);
    } catch (error) {
      if (error instanceof SuiteValidationError) throw enrichJsonIssues(text, error, source);
      throw error;
    }
  }

  const lineCounter = new LineCounter();
  let doc;
  try {
    doc = parseDocument(text.replace(/^\uFEFF/, ""), {
      uniqueKeys: true,
      prettyErrors: true,
      lineCounter,
    });
  } catch (error) {
    throw new SuiteValidationError("Suite is not valid YAML", [
      { path: source, message: error instanceof Error ? error.message : String(error) },
    ]);
  }
  if (doc.errors.length > 0) {
    throw new SuiteValidationError("Suite is not valid YAML", doc.errors.map((error) => ({
      path: source,
      message: error.message,
      ...(error.linePos?.[0] ? { line: error.linePos[0].line, column: error.linePos[0].col } : {}),
    })));
  }
  const unresolved = doc.warnings.filter((warning) => /unresolved tag|custom tag/i.test(warning.message));
  if (unresolved.length > 0) {
    throw new SuiteValidationError("YAML custom tags are not allowed", unresolved.map((warning) => ({
      path: source,
      message: warning.message,
    })));
  }
  raw = doc.toJS({ maxAliasCount: 100 });
  try {
    return validateSuite(raw);
  } catch (error) {
    if (error instanceof SuiteValidationError) throw enrichYamlIssues(doc, lineCounter, error, source);
    throw error;
  }
}

export async function loadSuite(path: string): Promise<SuiteSpec> {
  const info = await stat(path);
  if (info.size > MAX_SUITE_BYTES) {
    throw new SuiteValidationError("Suite file is too large", [
      { path, message: `must be at most ${MAX_SUITE_BYTES} bytes` },
    ]);
  }
  const extension = extname(path).toLowerCase();
  const format = extension === ".json" ? "json" : extension === ".yaml" || extension === ".yml" ? "yaml" : undefined;
  if (!format) {
    throw new SuiteValidationError("Unsupported suite file extension", [
      { path, message: "expected .json, .yaml, or .yml" },
    ]);
  }
  return parseSuiteText(await readFile(path, "utf8"), format, path);
}

export function canonicalSuiteJson(suite: SuiteSpec): string {
  return JSON.stringify(suite, null, 2);
}

export function taskHasReferenceSolution(task: TaskSpec): boolean {
  return Boolean(task.referenceSolution);
}
