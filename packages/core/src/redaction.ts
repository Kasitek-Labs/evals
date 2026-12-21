import { isJsonObject, type JsonObject, type JsonValue } from "@kasitek/evals-contracts";

const SECRET_KEY = /(api[_-]?key|token|secret|password|authorization|cookie|session|credential)/i;
// Structural identifiers (sessionId, run_id, traceIds, ...) are correlation
// keys, not credentials; still scan their string values for secret patterns.
const IDENTIFIER_KEY = /(?:ids?|_?id)$/i;
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_API_KEY]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\bAKIA[A-Z0-9]{16}\b/g, "[REDACTED_AWS_KEY]"],
];

export interface RedactionOptions {
  env?: Record<string, string | undefined>;
  extraSecrets?: string[];
}

function redactString(value: string, secrets: string[]): string {
  let result = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) result = result.replace(pattern, replacement);
  for (const secret of secrets) {
    if (secret.length >= 4) result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

function secretValues(options: RedactionOptions): string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!value || value.length < 4) continue;
    if (SECRET_KEY.test(key) || /KEY|TOKEN|SECRET|PASSWORD|COOKIE/i.test(key)) values.add(value);
  }
  for (const value of options.extraSecrets ?? []) if (value.length >= 4) values.add(value);
  return [...values].sort((a, b) => b.length - a.length);
}

export function redactValue(value: unknown, options: RedactionOptions = {}): JsonValue {
  const secrets = secretValues(options);
  const visit = (input: unknown, key?: string): JsonValue => {
    if (typeof input === "string") return redactString(input, secrets);
    if (typeof input === "number" || typeof input === "boolean" || input === null) return input;
    if (Array.isArray(input)) return input.map((item) => visit(item));
    if (input && typeof input === "object") {
      const output: JsonObject = {};
      for (const [entryKey, entryValue] of Object.entries(input as Record<string, unknown>)) {
        if (key !== "coverage" && SECRET_KEY.test(entryKey) && !IDENTIFIER_KEY.test(entryKey) && typeof entryValue === "string") {
          output[entryKey] = "[REDACTED]";
        } else {
          output[entryKey] = visit(entryValue, entryKey);
        }
      }
      return output;
    }
    return String(input);
  };
  return visit(value);
}

export function redactObject(value: unknown, options: RedactionOptions = {}): Record<string, unknown> {
  const redacted = redactValue(value, options);
  return isJsonObject(redacted) ? redacted as Record<string, unknown> : { value: redacted };
}

export function redactText(value: string, options: RedactionOptions = {}): string {
  return redactString(value, secretValues(options));
}
