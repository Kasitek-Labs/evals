import { createHash } from "node:crypto";
import type { JsonValue, SuiteSpec, TargetConfig } from "@kasitek/evals-contracts";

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
