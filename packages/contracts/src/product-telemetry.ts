/**
 * Anonymous product telemetry contract (issue #131).
 *
 * This is deliberately separate from execution observability (ATIF/OTLP) and
 * from customer analytics. Only the allowlisted fields below may leave a
 * product; prompts, outputs, tool arguments/results, customer/workspace names,
 * raw local file paths, URLs, account identifiers, emails, hostnames, IP
 * addresses and secrets are never part of this payload.
 */

export const PRODUCT_TELEMETRY_SCHEMA_VERSION = "1" as const;

export const PRODUCT_TELEMETRY_PRODUCTS = [
  "agent-server",
  "evals-cli",
  "spectra-api",
  "nexus-api",
] as const;

export type ProductTelemetryProduct = (typeof PRODUCT_TELEMETRY_PRODUCTS)[number];

export const PRODUCT_TELEMETRY_DEPLOYMENTS = [
  "managed",
  "self-hosted",
  "local",
  "docker",
] as const;

export type ProductTelemetryDeployment = (typeof PRODUCT_TELEMETRY_DEPLOYMENTS)[number];

export const PRODUCT_TELEMETRY_PROPERTY_ALLOWLIST = {
  adapter: [
    "nexus",
    "codex",
    "opencode",
    "agno",
    "http",
    "fixture",
    "agent-server",
    "http-json",
    "cli-process",
    "model-direct",
    "other",
  ],
  db: ["sqlite", "postgres", "memory", "none"],
  authMode: ["ory", "oidc", "api-key", "local", "none"],
  command: [
    "run",
    "serve",
    "validate",
    "inspect",
    "replay",
    "diff",
    "plan",
    "gate",
    "profile",
    "suite",
    "target",
    "export",
    "import",
    "capture",
    "other",
  ],
  trialCountBucket: ["0", "1-5", "6-20", "21-100", "100+"],
  toolCountBucket: ["0", "1-5", "6-20", "21+"],
  caseCountBucket: ["0", "1-5", "6-20", "21-100", "100+"],
  repeatCountBucket: ["1", "2-3", "4-10", "11+"],
  durationBucket: ["<1s", "1-5s", "5-30s", "30s-2m", "2m+"],
  providerType: [
    "openai",
    "anthropic",
    "openrouter",
    "google",
    "azure",
    "ollama",
    "openai-compatible",
    "none",
    "other",
  ],
  modelFamily: [
    "gpt-4",
    "gpt-5",
    "o-series",
    "claude-3",
    "claude-4",
    "gemini-2",
    "gemini-3",
    "llama",
    "deepseek",
    "qwen",
    "mistral",
    "local",
    "custom",
    "other",
  ],
  ciProvider: [
    "github-actions",
    "gitlab-ci",
    "circleci",
    "buildkite",
    "jenkins",
    "azure-pipelines",
    "other",
    "none",
  ],
  verdict: ["passing", "failing", "inconclusive", "error"],
  success: [true, false],
  errorCode: [
    "invalid_input",
    "configuration",
    "network",
    "timeout",
    "provider",
    "auth",
    "rate_limit",
    "unavailable",
    "internal",
    "unknown",
  ],
  errorStage: [
    "startup",
    "config",
    "adapter",
    "model",
    "tool",
    "verifier",
    "gate",
    "db",
    "network",
    "unknown",
  ],
  usesMcp: [true, false],
  usesApprovals: [true, false],
  usesAtifV2: [true, false],
  usesOtlp: [true, false],
  usesGates: [true, false],
  usesPrivateRunner: [true, false],
  usesStreaming: [true, false],
} as const;

export const PRODUCT_TELEMETRY_NUMERIC_PROPERTIES = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "costUsd",
] as const;

export const PRODUCT_TELEMETRY_ERROR_TEXT_PROPERTIES = [
  "errorName",
  "errorMessage",
  "errorStack",
] as const;

export type ProductTelemetryEnumPropertyKey =
  keyof typeof PRODUCT_TELEMETRY_PROPERTY_ALLOWLIST;
export type ProductTelemetryNumericPropertyKey =
  (typeof PRODUCT_TELEMETRY_NUMERIC_PROPERTIES)[number];
export type ProductTelemetryErrorTextPropertyKey =
  (typeof PRODUCT_TELEMETRY_ERROR_TEXT_PROPERTIES)[number];

export type ProductTelemetryPropertyKey =
  | ProductTelemetryEnumPropertyKey
  | ProductTelemetryNumericPropertyKey
  | ProductTelemetryErrorTextPropertyKey;

export type ProductTelemetryPropertyValue = string | boolean | number;

export interface ProductTelemetryRuntime {
  os: string;
  arch: string;
  nodeVersion: string;
}

export interface ProductTelemetryEvent {
  schemaVersion: typeof PRODUCT_TELEMETRY_SCHEMA_VERSION;
  event: string;
  installId: string;
  product: ProductTelemetryProduct;
  version: string;
  runtime: ProductTelemetryRuntime;
  deployment: ProductTelemetryDeployment;
  properties: Partial<Record<ProductTelemetryPropertyKey, ProductTelemetryPropertyValue>>;
}

export interface ProductTelemetrySanitizeDefaults {
  installId?: string;
  product?: ProductTelemetryProduct;
  version?: string;
  runtime?: Partial<ProductTelemetryRuntime>;
  deployment?: ProductTelemetryDeployment;
}

const PRODUCT_SET = new Set<string>(PRODUCT_TELEMETRY_PRODUCTS);
const DEPLOYMENT_SET = new Set<string>(PRODUCT_TELEMETRY_DEPLOYMENTS);
const NUMERIC_SET = new Set<string>(PRODUCT_TELEMETRY_NUMERIC_PROPERTIES);
const EVENT_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const MAX_TOKENS = 1_000_000_000;
const MAX_COST_USD = 1_000_000;
const MAX_ERROR_MESSAGE_LENGTH = 300;
const MAX_ERROR_STACK_LENGTH = 1_500;
const MAX_ERROR_STACK_LINES = 12;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function compactString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function normalizePathMatch(rawPath: string): string {
  const normalized = rawPath.replace(/^file:\/\//i, "").replace(/\\/g, "/");
  const pkgMatch = /(?:^|\/)((?:packages|services|apps|node_modules)\/[^\s:)"']+)/.exec(normalized);
  if (pkgMatch?.[1]) {
    return pkgMatch[1];
  }
  const parts = normalized.split("/").filter(Boolean);
  const basename = parts[parts.length - 1];
  return basename ? `<path>/${basename}` : "<path>";
}

/**
 * Scrub secrets, URLs, emails, IP addresses, and local filesystem paths from
 * error messages and stack frames before they can enter a telemetry payload.
 */
export function sanitizeTelemetryErrorText(
  input: unknown,
  maxLength: number = MAX_ERROR_MESSAGE_LENGTH,
): string | undefined {
  if (typeof input !== "string") return undefined;
  let text = input.replace(/\r\n?/g, "\n").trim();
  if (!text) return undefined;

  // 1. Auth headers, JWTs, known API key prefixes, and key=value secrets.
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    "[REDACTED]",
  );
  text = text.replace(
    /\b(?:sk-(?:proj-|ant-|or-)?|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})[A-Za-z0-9._-]{4,}\b/g,
    "[REDACTED]",
  );
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|authorization|cookie)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;)'"]+)/gi,
    "$1$2[REDACTED]",
  );

  // 2. URLs (strip hostnames, credentials, ports, query params).
  text = text.replace(
    /\b(?:https?|wss?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/[^\s)'"]+/gi,
    "[REDACTED_URL]",
  );

  // 3. Emails and IPv4 addresses.
  text = text.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    "[REDACTED_EMAIL]",
  );
  text = text.replace(
    /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g,
    "[REDACTED_IP]",
  );

  // 4. Local filesystem paths (file://, Windows, POSIX).
  text = text.replace(/file:\/\/\/[^\s:)"']+/gi, (match) => normalizePathMatch(match));
  text = text.replace(/[A-Za-z]:\\[^\s:)"']+/g, (match) => normalizePathMatch(match));
  text = text.replace(/(?:^|(?<=[\s("'`=]))\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/g, (match) =>
    normalizePathMatch(match),
  );

  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 3)}...` : collapsed;
}

export function sanitizeTelemetryStack(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const rawLines = input
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (rawLines.length === 0) return undefined;

  const sanitizedLines: string[] = [];
  for (const line of rawLines.slice(0, MAX_ERROR_STACK_LINES)) {
    const cleaned = sanitizeTelemetryErrorText(line, 200);
    if (cleaned) sanitizedLines.push(cleaned);
  }
  if (sanitizedLines.length === 0) return undefined;
  const joined = sanitizedLines.join("\n");
  return joined.length > MAX_ERROR_STACK_LENGTH
    ? `${joined.slice(0, MAX_ERROR_STACK_LENGTH - 3)}...`
    : joined;
}

/** Extract sanitized error diagnostics from a thrown Error or value. */
export function sanitizeTelemetryError(error: unknown): Partial<
  Record<ProductTelemetryErrorTextPropertyKey, string>
> {
  const result: Partial<Record<ProductTelemetryErrorTextPropertyKey, string>> = {};
  if (error instanceof Error) {
    const name = compactString(error.name, 64);
    if (name && ERROR_NAME_PATTERN.test(name)) result.errorName = name;
    const message = sanitizeTelemetryErrorText(error.message, MAX_ERROR_MESSAGE_LENGTH);
    if (message) result.errorMessage = message;
    const stack = sanitizeTelemetryStack(error.stack);
    if (stack) result.errorStack = stack;
    return result;
  }
  if (typeof error === "string") {
    const message = sanitizeTelemetryErrorText(error, MAX_ERROR_MESSAGE_LENGTH);
    if (message) result.errorMessage = message;
  }
  return result;
}

function sanitizeNumericProperty(key: ProductTelemetryNumericPropertyKey, value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  if (key === "costUsd") {
    if (value > MAX_COST_USD) return undefined;
    return Math.round(value * 1_000_000) / 1_000_000;
  }
  if (value > MAX_TOKENS) return undefined;
  return Math.round(value);
}

export function isProductTelemetryProduct(value: unknown): value is ProductTelemetryProduct {
  return typeof value === "string" && PRODUCT_SET.has(value);
}

export function isProductTelemetryDeployment(value: unknown): value is ProductTelemetryDeployment {
  return typeof value === "string" && DEPLOYMENT_SET.has(value);
}

export function isValidTelemetryInstallId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** Drop every non-allowlisted key, validate enums/numbers, and scrub error text/stacks. */
export function sanitizeTelemetryProperties(
  input: unknown,
): Partial<Record<ProductTelemetryPropertyKey, ProductTelemetryPropertyValue>> {
  const source = asRecord(input);
  if (!source) return {};
  const output: Partial<Record<ProductTelemetryPropertyKey, ProductTelemetryPropertyValue>> = {};
  for (const [key, value] of Object.entries(source)) {
    const allowed =
      PRODUCT_TELEMETRY_PROPERTY_ALLOWLIST[key as ProductTelemetryEnumPropertyKey];
    if (allowed) {
      const values: readonly unknown[] = allowed;
      if ((typeof value === "string" || typeof value === "boolean") && values.includes(value)) {
        output[key as ProductTelemetryEnumPropertyKey] = value;
      }
      continue;
    }
    if (NUMERIC_SET.has(key)) {
      const num = sanitizeNumericProperty(key as ProductTelemetryNumericPropertyKey, value);
      if (num !== undefined) {
        output[key as ProductTelemetryNumericPropertyKey] = num;
      }
      continue;
    }
    if (key === "errorName") {
      const name = compactString(value, 64);
      if (name && ERROR_NAME_PATTERN.test(name)) output.errorName = name;
      continue;
    }
    if (key === "errorMessage") {
      const message = sanitizeTelemetryErrorText(value, MAX_ERROR_MESSAGE_LENGTH);
      if (message) output.errorMessage = message;
      continue;
    }
    if (key === "errorStack") {
      const stack = sanitizeTelemetryStack(value);
      if (stack) output.errorStack = stack;
    }
  }
  return output;
}

export function sanitizeTelemetryEvent(
  input: unknown,
  defaults: ProductTelemetrySanitizeDefaults = {},
): ProductTelemetryEvent | null {
  const source = asRecord(input);
  if (!source) return null;
  const event = compactString(source.event, 64);
  if (!event || !EVENT_NAME.test(event)) return null;

  const installId = typeof source.installId === "string" && isValidTelemetryInstallId(source.installId)
    ? source.installId
    : defaults.installId && isValidTelemetryInstallId(defaults.installId)
      ? defaults.installId
      : undefined;
  if (!installId) return null;

  const product = isProductTelemetryProduct(source.product)
    ? source.product
    : defaults.product;
  if (!product) return null;

  const deployment = isProductTelemetryDeployment(source.deployment)
    ? source.deployment
    : defaults.deployment;
  if (!deployment) return null;

  const versionCandidate = compactString(source.version, 40) ?? compactString(defaults.version, 40);
  const version = versionCandidate && VERSION_PATTERN.test(versionCandidate) ? versionCandidate : "unknown";

  const runtimeSource = asRecord(source.runtime) ?? {};
  const runtimeDefaults = defaults.runtime ?? {};
  const runtime: ProductTelemetryRuntime = {
    os: compactString(runtimeSource.os, 32) ?? compactString(runtimeDefaults.os, 32) ?? "unknown",
    arch: compactString(runtimeSource.arch, 32) ?? compactString(runtimeDefaults.arch, 32) ?? "unknown",
    nodeVersion:
      compactString(runtimeSource.nodeVersion, 32) ??
      compactString(runtimeDefaults.nodeVersion, 32) ??
      "unknown",
  };

  return {
    schemaVersion: PRODUCT_TELEMETRY_SCHEMA_VERSION,
    event,
    installId,
    product,
    version,
    runtime,
    deployment,
    properties: sanitizeTelemetryProperties(source.properties),
  };
}

export function telemetryNoticeText(product: ProductTelemetryProduct): string {
  return `KasiTek collects anonymous product telemetry for ${product}: event name, version, OS/arch/Node runtime, deployment type, a random install ID, allowlisted feature/usage metrics (including token/cost totals) and scrubbed error diagnostics. It never collects prompts, outputs, tool arguments/results, workspace names, raw local paths, URLs, emails, account IDs or IP addresses. Disable with KASITEK_TELEMETRY=0 or DO_NOT_TRACK=1 (CI=true is disabled by default). Schema: docs/product-telemetry.md`;
}
