/**
 * Anonymous product telemetry contract (issue #131).
 *
 * This is deliberately separate from execution observability (ATIF/OTLP) and
 * from customer analytics. Only the allowlisted fields below may leave a
 * product; prompts, outputs, tool arguments/results, names, paths, URLs,
 * account identifiers, emails, hostnames, IP addresses and secrets are never
 * part of this payload.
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
} as const;

export type ProductTelemetryPropertyKey =
  keyof typeof PRODUCT_TELEMETRY_PROPERTY_ALLOWLIST;

export type ProductTelemetryPropertyValue = string | boolean;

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
const EVENT_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

export function isProductTelemetryProduct(value: unknown): value is ProductTelemetryProduct {
  return typeof value === "string" && PRODUCT_SET.has(value);
}

export function isProductTelemetryDeployment(value: unknown): value is ProductTelemetryDeployment {
  return typeof value === "string" && DEPLOYMENT_SET.has(value);
}

export function isValidTelemetryInstallId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** Drop every non-allowlisted key and every value outside its declared enum. */
export function sanitizeTelemetryProperties(
  input: unknown,
): Partial<Record<ProductTelemetryPropertyKey, ProductTelemetryPropertyValue>> {
  const source = asRecord(input);
  if (!source) return {};
  const output: Partial<Record<ProductTelemetryPropertyKey, ProductTelemetryPropertyValue>> = {};
  for (const [key, value] of Object.entries(source)) {
    const allowed = PRODUCT_TELEMETRY_PROPERTY_ALLOWLIST[key as ProductTelemetryPropertyKey];
    if (!allowed) continue;
    const values: readonly unknown[] = allowed;
    if (typeof value === "string" || typeof value === "boolean") {
      if (values.includes(value)) {
        output[key as ProductTelemetryPropertyKey] = value;
      }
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
  return `KasiTek collects anonymous product telemetry for ${product}: event name, version, OS/arch/Node runtime, deployment type, a random install ID and allowlisted coarse properties. It never collects prompts, outputs, tool arguments/results, names, paths, URLs, emails, account IDs or IP addresses. Disable with KASITEK_TELEMETRY=0 or DO_NOT_TRACK=1 (CI=true is disabled by default). Schema: docs/product-telemetry.md`;
}
