/**
 * Anonymous opt-out product telemetry client (issue #131).
 *
 * Intentionally independent from execution capture (ATIF/OTLP) and customer
 * analytics. Sending is fire-and-forget with a short timeout, never blocks
 * callers, never retries and fails silently. No endpoint is assumed until the
 * ingestion service is configured through KASITEK_TELEMETRY_ENDPOINT; with no
 * endpoint configured the client makes zero outbound requests.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  PRODUCT_TELEMETRY_DOCS_URL,
  PRODUCT_TELEMETRY_SCHEMA_VERSION,
  isProductTelemetryDeployment,
  isProductTelemetryProduct,
  isValidTelemetryInstallId,
  sanitizeTelemetryEvent,
  telemetryNoticeText,
  type ProductTelemetryDeployment,
  type ProductTelemetryEvent,
  type ProductTelemetryProduct,
  type ProductTelemetryPropertyKey,
  type ProductTelemetryPropertyValue,
  type ProductTelemetryRuntime,
  type PublicProductTelemetryStatus,
} from "@kasitek/evals-contracts";

export interface ProductTelemetryState {
  installId?: string;
  /** Persistent local opt-out flag (`telemetry: false`). */
  telemetry?: boolean;
  noticeShown?: boolean;
}

export interface ProductTelemetryClientOptions {
  product: ProductTelemetryProduct;
  version: string;
  deployment: ProductTelemetryDeployment;
  endpoint?: string | null;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  statePath?: string;
  runtime?: Partial<ProductTelemetryRuntime>;
  timeoutMs?: number;
  logger?: (line: string) => void;
  debugLogger?: (line: string) => void;
}

export interface ResolvedProductTelemetryConfig {
  enabled: boolean;
  endpoint: string | null;
  debug: boolean;
  reason?: string;
}

function envTruthy(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function envFlag(value: string | undefined): boolean | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["0", "false", "off", "no"].includes(normalized)) return false;
  if (["1", "true", "on", "yes"].includes(normalized)) return true;
  return undefined;
}

export function defaultProductTelemetryStatePath(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.KASITEK_TELEMETRY_STATE_PATH?.trim();
  if (explicit) return explicit;
  const explicitDir = env.KASITEK_TELEMETRY_STATE_DIR?.trim();
  if (explicitDir) return join(explicitDir, "telemetry-state.json");
  const xdgState = env.XDG_STATE_HOME?.trim();
  if (xdgState) return join(xdgState, "kasitek", "telemetry-state.json");
  const base =
    process.platform === "win32"
      ? join(env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local"), "KasiTek")
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support", "KasiTek")
        : join(homedir(), ".local", "state", "kasitek");
  return join(base, "telemetry-state.json");
}

/** Evaluate opt-out precedence without touching the filesystem or network. */
export function resolveProductTelemetryConfig(input: {
  env?: Record<string, string | undefined>;
  endpoint?: string | null;
  config?: ProductTelemetryState;
}): ResolvedProductTelemetryConfig {
  const env = input.env ?? process.env;
  const endpoint = (
    input.endpoint !== undefined ? input.endpoint : env.KASITEK_TELEMETRY_ENDPOINT
  )?.trim() || null;
  const debug = envTruthy(env.KASITEK_TELEMETRY_DEBUG);
  const disabled = (reason: string): ResolvedProductTelemetryConfig => ({
    enabled: false,
    endpoint,
    debug,
    reason,
  });

  // DO_NOT_TRACK is an unconditional user opt-out.
  if (envTruthy(env.DO_NOT_TRACK)) return disabled("do_not_track");
  const explicit = envFlag(env.KASITEK_TELEMETRY);
  if (explicit === false) return disabled("env_disabled");
  if (envTruthy(env.CI) && !envTruthy(env.KASITEK_TELEMETRY_ALLOW_CI)) return disabled("ci");
  if (explicit !== true && input.config?.telemetry === false) return disabled("config_disabled");
  return { enabled: true, endpoint, debug };
}

export class ProductTelemetryClient {
  private readonly product: ProductTelemetryProduct;
  private readonly version: string;
  private readonly deployment: ProductTelemetryDeployment;
  private readonly endpointOption?: string | null;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly statePath: string;
  private readonly runtime: ProductTelemetryRuntime;
  private readonly timeoutMs: number;
  private readonly logger: (line: string) => void;
  private readonly debugLogger: (line: string) => void;

  constructor(options: ProductTelemetryClientOptions) {
    if (!isProductTelemetryProduct(options.product)) {
      throw new Error(`unsupported product telemetry product: ${String(options.product)}`);
    }
    if (!isProductTelemetryDeployment(options.deployment)) {
      throw new Error(`unsupported product telemetry deployment: ${String(options.deployment)}`);
    }
    this.product = options.product;
    this.version = options.version;
    this.deployment = options.deployment;
    this.endpointOption = options.endpoint;
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.statePath = options.statePath ?? defaultProductTelemetryStatePath(this.env);
    this.runtime = {
      os: options.runtime?.os ?? process.platform,
      arch: options.runtime?.arch ?? process.arch,
      nodeVersion: options.runtime?.nodeVersion ?? process.version,
    };
    this.timeoutMs = options.timeoutMs ?? 1_500;
    this.logger = options.logger ?? ((line) => process.stderr.write(`${line}\n`));
    this.debugLogger = options.debugLogger ?? ((line) => process.stderr.write(`${line}\n`));
  }

  private async readState(): Promise<ProductTelemetryState> {
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const source = parsed as Record<string, unknown>;
      const state: ProductTelemetryState = {};
      if (typeof source.installId === "string" && isValidTelemetryInstallId(source.installId)) {
        state.installId = source.installId;
      }
      if (typeof source.telemetry === "boolean") state.telemetry = source.telemetry;
      if (typeof source.noticeShown === "boolean") state.noticeShown = source.noticeShown;
      return state;
    } catch {
      return {};
    }
  }

  private async writeState(state: ProductTelemetryState): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true });
    const temporary = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.statePath);
  }

  getStatePath(): string {
    return this.statePath;
  }

  async setLocalEnabled(enabled: boolean): Promise<ProductTelemetryState> {
    const state = await this.readState();
    const next: ProductTelemetryState = { ...state, telemetry: enabled };
    await this.writeState(next);
    return next;
  }

  async publicStatus(): Promise<PublicProductTelemetryStatus> {
    const config = resolveProductTelemetryConfig({
      env: this.env,
      endpoint: this.endpointOption,
      config: await this.readState(),
    });
    return {
      enabled: config.enabled,
      active: config.enabled && Boolean(config.endpoint || config.debug),
      ...(config.reason ? { reason: config.reason } : {}),
      endpointConfigured: Boolean(config.endpoint),
      debug: config.debug,
      docsUrl: PRODUCT_TELEMETRY_DOCS_URL,
      optOutEnvVars: ["KASITEK_TELEMETRY=0", "DO_NOT_TRACK=1"],
    };
  }

  async status(): Promise<ResolvedProductTelemetryConfig> {
    const config = resolveProductTelemetryConfig({
      env: this.env,
      endpoint: this.endpointOption,
      config: await this.readState(),
    });
    return { ...config, enabled: config.enabled && Boolean(config.endpoint || config.debug) };
  }

  /**
   * Emit one allowlisted coarse event. Never throws, never blocks on network
   * failure and returns false when disabled, unconfigured or undeliverable.
   */
  async emit(
    event: string,
    properties: Partial<Record<ProductTelemetryPropertyKey, ProductTelemetryPropertyValue>> = {},
  ): Promise<boolean> {
    try {
      let state = await this.readState();
      const config = resolveProductTelemetryConfig({
        env: this.env,
        endpoint: this.endpointOption,
        config: state,
      });
      if (!config.enabled) return false;
      if (!config.endpoint && !config.debug) return false;

      if (!state.installId) {
        state = { ...state, installId: randomUUID() };
        await this.writeState(state);
      }
      const payload = sanitizeTelemetryEvent(
        {
          schemaVersion: PRODUCT_TELEMETRY_SCHEMA_VERSION,
          event,
          installId: state.installId,
          product: this.product,
          version: this.version,
          runtime: this.runtime,
          deployment: this.deployment,
          properties,
        },
        {
          installId: state.installId,
          product: this.product,
          version: this.version,
          runtime: this.runtime,
          deployment: this.deployment,
        },
      );
      if (!payload) return false;

      if (config.debug) {
        this.debugLogger(`[kasitek-telemetry] ${JSON.stringify(payload)}`);
        return true;
      }
      if (!config.endpoint) return false;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(50, this.timeoutMs));
      try {
        const response = await this.fetchImpl(config.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
          redirect: "error",
        });
        void response.body?.cancel().catch(() => undefined);
        return response.ok;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }

  /**
   * Print the one-time disclosure exactly once per state file when telemetry
   * is active. Returns true when the notice was printed.
   */
  async maybePrintNotice(): Promise<boolean> {
    try {
      let state = await this.readState();
      const config = resolveProductTelemetryConfig({
        env: this.env,
        endpoint: this.endpointOption,
        config: state,
      });
      if (!config.enabled || (!config.endpoint && !config.debug) || state.noticeShown) return false;
      state = { ...state, noticeShown: true };
      await this.writeState(state);
      this.logger(telemetryNoticeText(this.product));
      return true;
    } catch {
      return false;
    }
  }
}

export {
  PRODUCT_TELEMETRY_DOCS_URL,
  bucketCaseCount,
  bucketDurationMs,
  bucketRepeatCount,
  bucketToolCount,
  bucketTrialCount,
  classifyModelFamily,
  classifyProviderType,
  detectCiProvider,
  detectTelemetryDeployment,
  sanitizeTelemetryError,
  sanitizeTelemetryErrorText,
  sanitizeTelemetryEvent,
  sanitizeTelemetryProperties,
  sanitizeTelemetryStack,
  telemetryNoticeText,
} from "@kasitek/evals-contracts";
export type {
  ProductTelemetryEvent,
  ProductTelemetryProduct,
  ProductTelemetryDeployment,
  PublicProductTelemetryStatus,
};
