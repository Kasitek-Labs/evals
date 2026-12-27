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
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface CapabilityDiscovery {
  apiVersion: string;
  serverVersion: string;
  mode: "standalone";
  directBrowserAccess: boolean;
  pairing?: {
    protocolVersion: string;
    enabled: boolean;
    required: boolean;
  };
  capabilities: string[];
}

export class PairingError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, code: string, message: string);
}

export interface PairingCreatedCode {
  code: string;
  codeId: string;
  protocolVersion: string;
  expiresAt: string;
  issuer: string;
  workspaceId: string;
  permissions: string[];
  serverId: string;
  serverName: string;
  serverUrl: string | null;
  keyThumbprint: string;
  publicJwk: Record<string, unknown>;
}

export interface SpectraEnrollmentInspection {
  enrollmentId: string;
  product: "spectra";
  issuer: string;
  workspaceId: string;
  workspaceName: string;
  name: string;
  expectedServerUrl: string | null;
  requestedPermissions: string[];
  expiresAt: string;
  approvalUrl: string;
}

export interface SpectraEnrollmentResult {
  enrollmentId: string;
  status: "awaiting_confirmation";
  product: "spectra";
  issuer: string;
  workspaceId: string;
  workspaceName: string;
  name: string;
  serverId: string;
  serverName: string;
  serverUrl: string;
  keyThumbprint: string;
  approvedPermissions: string[];
  requestedPermissions: string[];
  approvalUrl: string;
  expiresAt: string;
}

export interface PairingStatus {
  schemaVersion: string;
  enabled: boolean;
  serverId: string | null;
  serverName: string;
  publicUrl: string | null;
  keyThumbprint: string | null;
  pendingCodes: Array<{
    id: string;
    issuer: string;
    workspaceId: string;
    permissions: string[];
    serverUrl: string | null;
    createdAt: string;
    expiresAt: string;
    usedAt: string | null;
    revokedAt: string | null;
  }>;
  pendingEnrollments?: Array<{
    enrollmentId: string;
    issuer: string;
    workspaceId: string;
    serverUrl: string;
    approvedPermissions: string[];
    expiresAt: string;
    claimedAt: string | null;
    consumedAt: string | null;
    pairingId: string | null;
  }>;
  pairings: Array<{
    pairingId: string;
    serverId: string;
    issuer: string;
    workspaceId: string;
    accountId: string;
    oryIssuer: string;
    orySubject: string;
    email: string;
    displayName: string;
    permissions: string[];
    jkt: string;
    status: string;
    createdAt: string;
    activatedAt: string;
    revokedAt: string | null;
    revokedReason: string | null;
    lastUsedAt: string | null;
    enrollmentId?: string;
  }>;
}

export interface PairingRotationResult {
  serverId: string;
  previousKeyThumbprint: string;
  keyThumbprint: string;
  publicJwk: Record<string, unknown>;
  rotationProof: string;
  rotationProofs: Array<Record<string, unknown>>;
}

export function normalizePairingPermissions(value: string | string[]): string[];
export function requiredPermissionFor(method: string, pathname: string): string;
export function createPairingCode(root: string, options: Record<string, unknown>): Promise<PairingCreatedCode>;
export function createPairingContext(root: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
export function claimPairing(root: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
export function authenticatePairingRequest(root: string, options?: Record<string, unknown>): Promise<Record<string, unknown> | null>;
export function identifyPairingServer(root: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
export function inspectSpectraEnrollment(options: { issuer: string; token: string; fetchImpl?: typeof fetch; now?: string | Date }): Promise<SpectraEnrollmentInspection>;
export function enrollWithSpectra(
  root: string,
  input: {
    issuer: string;
    token: string;
    permissions?: string | string[];
    serverUrl?: string;
    serverName?: string;
    fetchImpl?: typeof fetch;
    now?: string | Date;
    serverVersion?: string;
    env?: NodeJS.ProcessEnv;
  },
  deps?: { fetchImpl?: typeof fetch; now?: string | Date; serverVersion?: string; env?: NodeJS.ProcessEnv },
): Promise<SpectraEnrollmentResult>;
export function pairingStatus(root: string): Promise<PairingStatus>;
export function revokeLocalPairing(root: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
export function revokePendingPairingCode(root: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
export function rotateServerIdentityKey(root: string, options?: Record<string, unknown>): Promise<PairingRotationResult>;

/** Create the headless evaluation API server. Non-API paths return JSON 404. */
export function createEvalsServer(options?: EvalsServerOptions): Server;
/** Listen on host/port (defaults 127.0.0.1:4320 or EVALS_UI_PORT). */
export function startEvalsServer(options?: StartEvalsServerOptions): Promise<Server>;
