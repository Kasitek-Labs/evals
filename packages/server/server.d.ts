import type { Server } from "node:http";

export const API_VERSION: "1.0";
export const SERVER_VERSION: string;

export interface EvalsServerOptions {
  /** Workspace data directory (suites, targets, results, .runtime). Defaults to EVALS_DATA_DIR or cwd. */
  root?: string;
  /** Path to the evals CLI entry point used for target health and run execution. */
  cliPath?: string;
  /** Import existing bundles and file profiles on startup. Defaults to true. */
  autoImport?: boolean;
  /** In-process run registry override, keyed by run id. */
  runs?: Map<string, unknown>;
  /** Optional anonymous product telemetry client override. */
  productTelemetry?: import("@kasitek/evals-core").ProductTelemetryClient;
}

export interface StartEvalsServerOptions extends EvalsServerOptions {
  port?: number;
  host?: string;
}

export interface CapabilityDiscovery {
  apiVersion: string;
  serverVersion: string;
  mode: "standalone";
  directBrowserAccess: boolean;
  capabilities: string[];
}

/** Create the headless evaluation API server. Non-API paths return JSON 404. */
export function createEvalsServer(options?: EvalsServerOptions): Server;
/** Listen on host/port (defaults 127.0.0.1:4320 or EVALS_UI_PORT). */
export function startEvalsServer(options?: StartEvalsServerOptions): Promise<Server>;
