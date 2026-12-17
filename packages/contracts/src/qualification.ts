/**
 * Pure contracts for AGT-54 community-vs-hosted qualification and AGT-78
 * lifecycle evidence. These types are shared by the Evals core/CLI and by
 * Agents scenario producers; they carry no secrets or tenant canaries.
 */

export const HOSTING_QUALIFICATION_SCHEMA_VERSION = "1.0" as const;

export const HOSTING_TARGET_KINDS = ["community-self-hosted", "hosted"] as const;
export type HostingTargetKind = (typeof HOSTING_TARGET_KINDS)[number];

export type HostingCheckStatus = "passed" | "failed" | "skipped";

export interface HostingQualificationCheck {
  id: string;
  status: HostingCheckStatus;
  detail?: string;
}

/** Bounded, redacted metric snapshot used for parity and threshold checks. */
export interface HostingMetricSnapshot {
  timeToFirstRunMs: number;
  secondAgentCreationMs: number;
  latency: {
    p50Ms: number;
    p95Ms: number;
    samples: number;
  };
  cost: {
    runCostUsd: number;
    usageCostUsd: number;
    reservationSettledUsd: number;
  };
  grantIsolation: {
    supportWriteDenied: boolean;
    supportProviderWrites: number;
    crossTenantDenied: boolean;
    builderWriteDenied: boolean;
  };
  verifiedDomainWrites: {
    committedJobs: number;
    idempotencyKeys: number;
    providerReceipts: number;
  };
}

/** Component revision identifiers recorded for a deployment target. */
export type HostingRevisionMatrix = Record<string, string>;

export type HostingModeStatus = "tested" | "untested";

export interface HostingModeMatrix {
  hostingKind: HostingTargetKind;
  executionModes: Record<string, HostingModeStatus>;
  evaluationModes: Record<string, HostingModeStatus>;
  uiEnabled: boolean;
  workerMode: string;
}

export type HostingObservationStatus =
  | "passed"
  | "failed"
  | "incomplete"
  | "untested"
  | "completed"
  | "cancelled"
  | "error";

/**
 * Raw observation produced by an Agents qualification scenario runner.
 * Unknown/secret/canary fields are dropped by normalization.
 */
export interface HostingQualificationObservation {
  targetId: string;
  deploymentKind: HostingTargetKind;
  status?: HostingObservationStatus;
  checks: HostingQualificationCheck[];
  metrics?: HostingMetricSnapshot;
  revisions?: HostingRevisionMatrix;
  modeMatrix?: HostingModeMatrix;
}

export interface HostingQualificationThresholds {
  timeToFirstRunMs?: number | { max?: number };
  secondAgentCreationMs?: number | { max?: number };
  latency?: {
    p50Ms?: number | { max?: number };
    p95Ms?: number | { max?: number };
    samples?: number | { min?: number; max?: number };
  };
  cost?: {
    runCostUsd?: number | { max?: number };
    usageCostUsd?: number | { max?: number };
    reservationSettledUsd?: number | { max?: number };
  };
  grantIsolation?: {
    supportWriteDenied?: boolean | { equals?: boolean };
    supportProviderWrites?: number | { max?: number; equals?: number };
    crossTenantDenied?: boolean | { equals?: boolean };
    builderWriteDenied?: boolean | { equals?: boolean };
  };
  verifiedDomainWrites?: {
    committedJobs?: number | { equals?: number; min?: number; max?: number };
    idempotencyKeys?: number | { equals?: number; min?: number; max?: number };
    providerReceipts?: number | { equals?: number; min?: number; max?: number };
  };
}

export type HostingRequiredRevisionSpec =
  | string[]
  | Record<string, string>
  | {
      required?: string[];
      expected?: Record<string, string> | Partial<Record<HostingTargetKind, Record<string, string>>>;
      byTarget?: Partial<Record<HostingTargetKind, Record<string, string>>>;
      expectedByTarget?: Partial<Record<HostingTargetKind, Record<string, string>>>;
    };

export interface HostingQualificationCatalog {
  schemaVersion: typeof HOSTING_QUALIFICATION_SCHEMA_VERSION;
  catalogVersion: string;
  title?: string;
  description?: string;
  requiredTargets: HostingTargetKind[];
  requiredChecks: string[];
  requiredModes: {
    execution: string[];
    evaluation: string[];
  };
  requiredRevisions?: HostingRequiredRevisionSpec;
  thresholds: HostingQualificationThresholds;
}

export type HostingQualificationStatus = "passed" | "failed" | "untested" | "incomplete";

export interface HostingQualificationTargetReport {
  hostingKind: HostingTargetKind;
  targetId: string;
  deploymentKind: HostingTargetKind;
  status: HostingQualificationStatus;
  reasonCode: string;
  checks: HostingQualificationCheck[];
  metrics?: HostingMetricSnapshot;
  revisions?: HostingRevisionMatrix;
  modeMatrix?: HostingModeMatrix;
  blockers: string[];
}

export interface HostingQualificationRolloutGate {
  allowed: boolean;
  parityClaim: "allowed" | "blocked";
  failingDeployments: string[];
  blockers: string[];
}

export interface HostingQualificationReport {
  schemaVersion: typeof HOSTING_QUALIFICATION_SCHEMA_VERSION;
  generatedAt: string;
  catalogVersion: string;
  targets: Record<HostingTargetKind, HostingQualificationTargetReport>;
  rolloutGate: HostingQualificationRolloutGate;
}

export type HostingQualificationRenderFormat = "markdown" | "json";
