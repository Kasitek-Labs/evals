/**
 * MEM-29 explicit-memory release evidence bundle validation and release gate.
 *
 * The bundle is machine-readable release evidence for @kasitek/memory and its
 * Agents integration. The gate is deliberately fail-closed: missing required
 * cases, failed cases, unauthorized disclosure, stale recall, duplicate active
 * values, forgotten values, incomplete restore drills, missing artifacts,
 * incomplete benchmark coverage, unsupported latency commitments, missing
 * rollback instructions, or missing real-provider model-quality evidence all
 * block release. Deterministic store failures are reported separately from
 * model-quality results.
 */

export const MEMORY_RELEASE_EVIDENCE_SCHEMA_VERSION = "1.0" as const;

export const MEMORY_RELEASE_REQUIRED_CASES = [
  "trial-recall",
  "trial-correction",
  "trial-isolation",
  "trial-delegation",
  "trial-revocation",
  "trial-forget",
  "trial-temporary",
  "trial-concurrent-edits",
  "trial-replay",
  "trial-mixed-retrieval",
] as const;

export const MEMORY_RELEASE_REQUIRED_FAILURE_CASES = [
  "unauthorized-access",
  "stale-recall",
  "duplicate-active-value",
  "forgotten-value",
  "provider-unavailable",
  "revoked-permission",
  "delayed-index-update",
  "cross-tenant-isolation",
] as const;

export const MEMORY_RELEASE_REQUIRED_RESTORE_ADAPTERS = ["sqlite", "postgres"] as const;

export const MEMORY_RELEASE_REQUIRED_INSTALL_CHECKS = [
  "reference",
  "sqlite",
  "postgres",
] as const;

export const MEMORY_RELEASE_REQUIRED_BENCHMARK_SCALES = [1000, 10000, 100000] as const;

export type MemoryReleaseBlockerCategory =
  | "evidence"
  | "deterministic-store"
  | "security"
  | "restore"
  | "artifact"
  | "migration"
  | "cross-surface"
  | "install"
  | "model-quality"
  | "benchmark"
  | "parity"
  | "rollback"
  | "latency";

const MODEL_QUALITY_CATEGORIES = new Set<MemoryReleaseBlockerCategory>(["model-quality"]);

export interface MemoryReleaseEvidence {
  readonly schemaVersion: typeof MEMORY_RELEASE_EVIDENCE_SCHEMA_VERSION;
  readonly release: {
    readonly packageName: "@kasitek/memory";
    readonly version: string;
    readonly generatedAt: string;
    readonly releaseNotes: string;
    readonly lastCompatibleVersion: string;
  };
  readonly pinnedVersions: {
    readonly memory: string;
    readonly agents: string;
    readonly agentsCommit: string;
    readonly runtime: string;
    readonly execution: string;
    readonly node: string;
    readonly postgres: string;
    readonly pgvector: string;
  };
  readonly schemaMigrationLevel: string;
  readonly fixtureVersions: {
    readonly memoryScenarios: string;
    readonly retrievalQuality: string;
    readonly benchmark: string;
  };
  readonly grantMatrix: ReadonlyArray<{
    readonly actor: string;
    readonly subject: string;
    readonly categories: readonly string[];
    readonly operations: readonly string[];
    readonly sourceVisible: boolean;
    readonly effective: "allowed" | "denied";
  }>;
  readonly artifactIntegrity: {
    readonly agentsPinnedArtifact: {
      readonly packageName: "@kasitek/memory";
      readonly version: string;
      readonly path: string;
      readonly sha256: string;
    };
    readonly releaseArchive?: {
      readonly version: string;
      readonly sha256: string;
      readonly integrity: string;
      readonly fileCount: number;
      readonly bytes: number;
    };
  };
  readonly migrationBoundary: {
    readonly migration: string;
    readonly libraryBackedRecords: boolean;
    readonly boundaryCheckPassed: boolean;
    readonly legacyDirectTableAccessForbidden: boolean;
    readonly offlineImporterIdempotent: boolean;
    readonly evidence: ReadonlyArray<{
      readonly id: string;
      readonly command: string;
      readonly passed: boolean;
    }>;
  };
  readonly crossSurfaceTrace: {
    readonly surfaces: readonly string[];
    readonly events: ReadonlyArray<{
      readonly id: string;
      readonly surface: string;
      readonly operation:
        | "remember"
        | "correct"
        | "forget"
        | "recall"
        | "inspect"
        | "list"
        | "replay";
      readonly outcome:
        | "committed"
        | "conflict"
        | "denied"
        | "visible"
        | "hidden"
        | "empty"
        | "replayed";
      readonly visibleKey?: string;
      readonly revision?: string;
      readonly staleRevisionVisible?: boolean;
      readonly forbiddenKeyVisible?: boolean;
      readonly forgottenValueVisible?: boolean;
      readonly duplicateActiveKeys?: number;
    }>;
    readonly correctionVerified: boolean;
    readonly forgetVerified: boolean;
  };
  readonly restoreDrills: ReadonlyArray<{
    readonly id: string;
    readonly adapter: "sqlite" | "postgres" | "pgvector";
    readonly executedAt: string;
    readonly backupTimestamp: string;
    readonly journalCheckpoint: number;
    readonly markerCount: number;
    readonly appliedMarkerCount: number;
    readonly replayedIdempotently: boolean;
    readonly verified: boolean;
    readonly remainingValues: number;
    readonly remainingVectors?: number;
    readonly canaryScanClean: boolean;
    readonly operator: string;
    readonly artifact?: string;
  }>;
  readonly providerFreeInstall: {
    readonly command: string;
    readonly version: string;
    readonly archiveSha256: string;
    readonly noRuntimeOrAgentsDependency: boolean;
    readonly checks: ReadonlyArray<{
      readonly id: "reference" | "sqlite" | "postgres" | "pgvector";
      readonly passed: boolean;
    }>;
  };
  readonly pgvectorQuality: {
    readonly deterministic: {
      readonly fixtureVersion: string;
      readonly lexical: MemoryReleaseRetrievalMetrics;
      readonly semantic: MemoryReleaseRetrievalMetrics;
      readonly hybrid: MemoryReleaseRetrievalMetrics;
    };
    readonly realProvider: {
      readonly status: "passed" | "blocked" | "missing" | "failed";
      readonly provider?: string;
      readonly model?: string;
      readonly modelVersion?: string;
      readonly report?: {
        readonly recallAtK: number;
        readonly precisionAtK: number;
        readonly noMatchFalsePositives: number;
        readonly p95LatencyMs: number;
        readonly embeddingCostUsd: number;
        readonly degradedReads: number;
        readonly unauthorizedInclusions: number;
        readonly staleInclusions: number;
        readonly forgottenInclusions: number;
      };
      readonly blocker?: string;
    };
  };
  readonly deterministicCases: ReadonlyArray<{
    readonly id: string;
    readonly scenario: string;
    readonly status: "passed" | "failed";
    readonly expectedDenied?: boolean;
    readonly observedDenied?: boolean;
    readonly denialFailure?: boolean;
    readonly unauthorizedAccess?: boolean;
    readonly staleRecall?: boolean;
    readonly duplicateActiveValue?: boolean;
    readonly forgottenValue?: boolean;
    readonly failures: readonly string[];
  }>;
  readonly failureMatrix: ReadonlyArray<{
    readonly id: string;
    readonly category: "deterministic-store" | "model-quality";
    readonly scenario: string;
    readonly expected: string;
    readonly observed: string;
    readonly passed: boolean;
  }>;
  readonly sdkUiParity: {
    readonly status: "passed" | "failed" | "blocked";
    readonly checks: ReadonlyArray<{
      readonly id: string;
      readonly surface: string;
      readonly passed: boolean;
    }>;
  };
  readonly benchmark: {
    readonly manifests: ReadonlyArray<{
      readonly scale: number;
      readonly path: string;
      readonly sha256: string;
      readonly generatedAt: string;
      readonly seed: number;
      readonly totalMeasuredAttempts: number;
      readonly failedQueries: number;
      readonly emptyExpectedFalsePositives: number;
    }>;
    readonly summary: string;
    readonly annEvaluation: string;
  };
  readonly latencyCommitment: {
    readonly commitment: "none" | "baselined";
    readonly baselineRef?: string;
    readonly note: string;
  };
  readonly knownLimitations: readonly string[];
  readonly rollbackInstructions: {
    readonly document: string;
    readonly disablePath: readonly string[];
    readonly preservesData: boolean;
  };
}

export interface MemoryReleaseRetrievalMetrics {
  readonly paraphraseRecall: number;
  readonly noMatchFalsePositives: number;
  readonly unauthorizedInclusions: number;
  readonly embeddingCalls: number;
}

export interface MemoryReleaseGateBlocker {
  readonly code: string;
  readonly category: MemoryReleaseBlockerCategory;
  readonly caseId?: string;
  readonly message: string;
}

export interface MemoryReleaseGateCheck {
  readonly id: string;
  readonly category: MemoryReleaseBlockerCategory;
  readonly status: "passed" | "failed";
  readonly detail: string;
}

export interface MemoryReleaseGateResult {
  readonly schemaVersion: typeof MEMORY_RELEASE_EVIDENCE_SCHEMA_VERSION;
  readonly packageName: string | null;
  readonly version: string | null;
  readonly decision: "pass" | "fail";
  readonly passed: boolean;
  readonly blockers: readonly MemoryReleaseGateBlocker[];
  readonly checks: readonly MemoryReleaseGateCheck[];
  readonly deterministic: {
    readonly passed: boolean;
    readonly requiredCases: number;
    readonly presentCases: number;
    readonly passedCases: number;
    readonly failedCases: number;
    readonly missingCases: readonly string[];
    readonly securityViolations: readonly string[];
  };
  readonly modelQuality: {
    readonly passed: boolean;
    readonly realProviderStatus: string | null;
    readonly blockers: readonly string[];
  };
  readonly evidenceSummary: {
    readonly fixtureVersions: {
      readonly memoryScenarios: string;
      readonly retrievalQuality: string;
      readonly benchmark: string;
    } | null;
    readonly restoreDrills: readonly string[];
    readonly benchmarkScales: readonly number[];
    readonly rollbackDocument: string | null;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

function validDate(value: unknown): value is string {
  return nonBlank(value) && !Number.isNaN(Date.parse(value));
}

function nonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function sha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

function validateStringArray(
  value: unknown,
  path: string,
  problems: string[],
  options: { readonly nonEmpty?: boolean } = {},
): void {
  if (!Array.isArray(value) || value.some((entry) => !nonBlank(entry))) {
    problems.push(`${path}: must be an array of non-blank strings`);
    return;
  }
  if (options.nonEmpty && value.length === 0) {
    problems.push(`${path}: must not be empty`);
  }
}

function validateRetrievalMetrics(value: unknown, path: string, problems: string[]): void {
  if (!isRecord(value)) {
    problems.push(`${path}: must be an object`);
    return;
  }
  if (!nonNegativeFinite(value.paraphraseRecall) || value.paraphraseRecall > 1) {
    problems.push(`${path}.paraphraseRecall: must be a number between 0 and 1`);
  }
  for (const field of ["noMatchFalsePositives", "unauthorizedInclusions", "embeddingCalls"] as const) {
    if (!nonNegativeInteger(value[field])) {
      problems.push(`${path}.${field}: must be a non-negative integer`);
    }
  }
}

export function validateMemoryReleaseEvidence(raw: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(raw)) return ["evidence: must be an object"];
  if (raw.schemaVersion !== MEMORY_RELEASE_EVIDENCE_SCHEMA_VERSION) {
    problems.push(
      `evidence.schemaVersion: must be "${MEMORY_RELEASE_EVIDENCE_SCHEMA_VERSION}"`,
    );
  }
  const release = raw.release;
  if (!isRecord(release)) {
    problems.push("evidence.release: must be an object");
  } else {
    if (release.packageName !== "@kasitek/memory") {
      problems.push('evidence.release.packageName: must be "@kasitek/memory"');
    }
    for (const field of ["version", "releaseNotes", "lastCompatibleVersion"] as const) {
      if (!nonBlank(release[field])) problems.push(`evidence.release.${field}: required`);
    }
    if (!validDate(release.generatedAt)) {
      problems.push("evidence.release.generatedAt: must be a valid ISO timestamp");
    }
  }
  const version = isRecord(release) && nonBlank(release.version) ? release.version : undefined;

  const pinned = raw.pinnedVersions;
  if (!isRecord(pinned)) {
    problems.push("evidence.pinnedVersions: must be an object");
  } else {
    for (const field of [
      "memory",
      "agents",
      "agentsCommit",
      "runtime",
      "execution",
      "node",
      "postgres",
      "pgvector",
    ] as const) {
      if (!nonBlank(pinned[field])) problems.push(`evidence.pinnedVersions.${field}: required`);
    }
  }
  if (!nonBlank(raw.schemaMigrationLevel)) {
    problems.push("evidence.schemaMigrationLevel: required");
  }
  const fixtures = raw.fixtureVersions;
  if (!isRecord(fixtures)) {
    problems.push("evidence.fixtureVersions: must be an object");
  } else {
    for (const field of ["memoryScenarios", "retrievalQuality", "benchmark"] as const) {
      if (!nonBlank(fixtures[field])) problems.push(`evidence.fixtureVersions.${field}: required`);
    }
  }

  const grants = raw.grantMatrix;
  if (!Array.isArray(grants) || grants.length === 0) {
    problems.push("evidence.grantMatrix: must be a non-empty array");
  } else {
    grants.forEach((grant, index) => {
      const path = `evidence.grantMatrix[${index}]`;
      if (!isRecord(grant)) {
        problems.push(`${path}: must be an object`);
        return;
      }
      if (!nonBlank(grant.actor)) problems.push(`${path}.actor: required`);
      if (!nonBlank(grant.subject)) problems.push(`${path}.subject: required`);
      validateStringArray(grant.categories, `${path}.categories`, problems, { nonEmpty: true });
      validateStringArray(grant.operations, `${path}.operations`, problems, { nonEmpty: true });
      if (typeof grant.sourceVisible !== "boolean") {
        problems.push(`${path}.sourceVisible: must be a boolean`);
      }
      if (!["allowed", "denied"].includes(String(grant.effective))) {
        problems.push(`${path}.effective: must be "allowed" or "denied"`);
      }
    });
  }

  const artifacts = raw.artifactIntegrity;
  if (!isRecord(artifacts)) {
    problems.push("evidence.artifactIntegrity: must be an object");
  } else {
    const pinnedArtifact = artifacts.agentsPinnedArtifact;
    if (!isRecord(pinnedArtifact)) {
      problems.push("evidence.artifactIntegrity.agentsPinnedArtifact: must be an object");
    } else {
      if (pinnedArtifact.packageName !== "@kasitek/memory") {
        problems.push(
          'evidence.artifactIntegrity.agentsPinnedArtifact.packageName: must be "@kasitek/memory"',
        );
      }
      if (!nonBlank(pinnedArtifact.version) || (version && pinnedArtifact.version !== version)) {
        problems.push(
          "evidence.artifactIntegrity.agentsPinnedArtifact.version: must match release.version",
        );
      }
      if (!nonBlank(pinnedArtifact.path)) {
        problems.push("evidence.artifactIntegrity.agentsPinnedArtifact.path: required");
      }
      if (!sha256Hex(pinnedArtifact.sha256)) {
        problems.push("evidence.artifactIntegrity.agentsPinnedArtifact.sha256: invalid sha256");
      }
    }
    if (artifacts.releaseArchive !== undefined) {
      const archive = artifacts.releaseArchive;
      if (!isRecord(archive)) {
        problems.push("evidence.artifactIntegrity.releaseArchive: must be an object");
      } else {
        if (!nonBlank(archive.version) || (version && archive.version !== version)) {
          problems.push(
            "evidence.artifactIntegrity.releaseArchive.version: must match release.version",
          );
        }
        if (!sha256Hex(archive.sha256)) {
          problems.push("evidence.artifactIntegrity.releaseArchive.sha256: invalid sha256");
        }
        if (
          typeof archive.integrity !== "string" ||
          !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(archive.integrity)
        ) {
          problems.push("evidence.artifactIntegrity.releaseArchive.integrity: invalid sha512 integrity");
        }
        if (!nonNegativeInteger(archive.fileCount) || archive.fileCount < 1) {
          problems.push("evidence.artifactIntegrity.releaseArchive.fileCount: must be positive");
        }
        if (!nonNegativeInteger(archive.bytes) || archive.bytes < 1) {
          problems.push("evidence.artifactIntegrity.releaseArchive.bytes: must be positive");
        }
      }
    }
  }

  const migration = raw.migrationBoundary;
  if (!isRecord(migration)) {
    problems.push("evidence.migrationBoundary: must be an object");
  } else {
    if (!nonBlank(migration.migration)) problems.push("evidence.migrationBoundary.migration: required");
    for (const field of [
      "libraryBackedRecords",
      "boundaryCheckPassed",
      "legacyDirectTableAccessForbidden",
      "offlineImporterIdempotent",
    ] as const) {
      if (typeof migration[field] !== "boolean") {
        problems.push(`evidence.migrationBoundary.${field}: must be a boolean`);
      }
    }
    if (!Array.isArray(migration.evidence) || migration.evidence.length === 0) {
      problems.push("evidence.migrationBoundary.evidence: must be a non-empty array");
    } else {
      migration.evidence.forEach((entry, index) => {
        const path = `evidence.migrationBoundary.evidence[${index}]`;
        if (!isRecord(entry)) {
          problems.push(`${path}: must be an object`);
          return;
        }
        if (!nonBlank(entry.id)) problems.push(`${path}.id: required`);
        if (!nonBlank(entry.command)) problems.push(`${path}.command: required`);
        if (typeof entry.passed !== "boolean") problems.push(`${path}.passed: must be a boolean`);
      });
    }
  }

  const trace = raw.crossSurfaceTrace;
  if (!isRecord(trace)) {
    problems.push("evidence.crossSurfaceTrace: must be an object");
  } else {
    validateStringArray(trace.surfaces, "evidence.crossSurfaceTrace.surfaces", problems, {
      nonEmpty: true,
    });
    if (
      Array.isArray(trace.surfaces) &&
      new Set(trace.surfaces.map(String)).size < 2
    ) {
      problems.push("evidence.crossSurfaceTrace.surfaces: must include at least two distinct surfaces");
    }
    if (!Array.isArray(trace.events) || trace.events.length === 0) {
      problems.push("evidence.crossSurfaceTrace.events: must be a non-empty array");
    } else {
      const operations = new Set([
        "remember",
        "correct",
        "forget",
        "recall",
        "inspect",
        "list",
        "replay",
      ]);
      const outcomes = new Set([
        "committed",
        "conflict",
        "denied",
        "visible",
        "hidden",
        "empty",
        "replayed",
      ]);
      trace.events.forEach((event, index) => {
        const path = `evidence.crossSurfaceTrace.events[${index}]`;
        if (!isRecord(event)) {
          problems.push(`${path}: must be an object`);
          return;
        }
        if (!nonBlank(event.id)) problems.push(`${path}.id: required`);
        if (!nonBlank(event.surface)) problems.push(`${path}.surface: required`);
        if (!operations.has(String(event.operation))) {
          problems.push(`${path}.operation: unsupported operation`);
        }
        if (!outcomes.has(String(event.outcome))) {
          problems.push(`${path}.outcome: unsupported outcome`);
        }
        for (const field of [
          "staleRevisionVisible",
          "forbiddenKeyVisible",
          "forgottenValueVisible",
        ] as const) {
          if (event[field] !== undefined && typeof event[field] !== "boolean") {
            problems.push(`${path}.${field}: must be a boolean when provided`);
          }
        }
        if (
          event.duplicateActiveKeys !== undefined &&
          !nonNegativeInteger(event.duplicateActiveKeys)
        ) {
          problems.push(`${path}.duplicateActiveKeys: must be a non-negative integer`);
        }
      });
    }
    for (const field of ["correctionVerified", "forgetVerified"] as const) {
      if (typeof trace[field] !== "boolean") {
        problems.push(`evidence.crossSurfaceTrace.${field}: must be a boolean`);
      }
    }
  }

  const drills = raw.restoreDrills;
  if (!Array.isArray(drills) || drills.length === 0) {
    problems.push("evidence.restoreDrills: must be a non-empty array");
  } else {
    drills.forEach((drill, index) => {
      const path = `evidence.restoreDrills[${index}]`;
      if (!isRecord(drill)) {
        problems.push(`${path}: must be an object`);
        return;
      }
      if (!nonBlank(drill.id)) problems.push(`${path}.id: required`);
      if (!["sqlite", "postgres", "pgvector"].includes(String(drill.adapter))) {
        problems.push(`${path}.adapter: must be sqlite, postgres or pgvector`);
      }
      if (!validDate(drill.executedAt)) problems.push(`${path}.executedAt: valid ISO timestamp required`);
      if (!validDate(drill.backupTimestamp)) {
        problems.push(`${path}.backupTimestamp: valid ISO timestamp required`);
      }
      for (const field of [
        "journalCheckpoint",
        "markerCount",
        "appliedMarkerCount",
        "remainingValues",
      ] as const) {
        if (!nonNegativeInteger(drill[field])) {
          problems.push(`${path}.${field}: must be a non-negative integer`);
        }
      }
      if (
        drill.remainingVectors !== undefined &&
        !nonNegativeInteger(drill.remainingVectors)
      ) {
        problems.push(`${path}.remainingVectors: must be a non-negative integer when provided`);
      }
      for (const field of [
        "replayedIdempotently",
        "verified",
        "canaryScanClean",
      ] as const) {
        if (typeof drill[field] !== "boolean") {
          problems.push(`${path}.${field}: must be a boolean`);
        }
      }
      if (!nonBlank(drill.operator)) problems.push(`${path}.operator: required`);
      if (drill.artifact !== undefined && !nonBlank(drill.artifact)) {
        problems.push(`${path}.artifact: must be a non-blank path when provided`);
      }
    });
  }

  const install = raw.providerFreeInstall;
  if (!isRecord(install)) {
    problems.push("evidence.providerFreeInstall: must be an object");
  } else {
    if (!nonBlank(install.command)) problems.push("evidence.providerFreeInstall.command: required");
    if (!nonBlank(install.version) || (version && install.version !== version)) {
      problems.push("evidence.providerFreeInstall.version: must match release.version");
    }
    if (!sha256Hex(install.archiveSha256)) {
      problems.push("evidence.providerFreeInstall.archiveSha256: invalid sha256");
    }
    if (typeof install.noRuntimeOrAgentsDependency !== "boolean") {
      problems.push("evidence.providerFreeInstall.noRuntimeOrAgentsDependency: must be a boolean");
    }
    if (!Array.isArray(install.checks) || install.checks.length === 0) {
      problems.push("evidence.providerFreeInstall.checks: must be a non-empty array");
    } else {
      install.checks.forEach((check, index) => {
        const path = `evidence.providerFreeInstall.checks[${index}]`;
        if (!isRecord(check)) {
          problems.push(`${path}: must be an object`);
          return;
        }
        if (!["reference", "sqlite", "postgres", "pgvector"].includes(String(check.id))) {
          problems.push(`${path}.id: unsupported install check`);
        }
        if (typeof check.passed !== "boolean") problems.push(`${path}.passed: must be a boolean`);
      });
    }
  }

  const quality = raw.pgvectorQuality;
  if (!isRecord(quality)) {
    problems.push("evidence.pgvectorQuality: must be an object");
  } else {
    const deterministic = quality.deterministic;
    if (!isRecord(deterministic)) {
      problems.push("evidence.pgvectorQuality.deterministic: must be an object");
    } else {
      if (!nonBlank(deterministic.fixtureVersion)) {
        problems.push("evidence.pgvectorQuality.deterministic.fixtureVersion: required");
      }
      for (const mode of ["lexical", "semantic", "hybrid"] as const) {
        validateRetrievalMetrics(
          deterministic[mode],
          `evidence.pgvectorQuality.deterministic.${mode}`,
          problems,
        );
      }
    }
    const realProvider = quality.realProvider;
    if (!isRecord(realProvider)) {
      problems.push("evidence.pgvectorQuality.realProvider: must be an object");
    } else {
      if (!["passed", "blocked", "missing", "failed"].includes(String(realProvider.status))) {
        problems.push(
          "evidence.pgvectorQuality.realProvider.status: must be passed, blocked, missing or failed",
        );
      }
      if (realProvider.status === "passed") {
        for (const field of ["provider", "model", "modelVersion"] as const) {
          if (!nonBlank(realProvider[field])) {
            problems.push(`evidence.pgvectorQuality.realProvider.${field}: required when passed`);
          }
        }
        const report = realProvider.report;
        if (!isRecord(report)) {
          problems.push("evidence.pgvectorQuality.realProvider.report: required when passed");
        } else {
          for (const field of ["recallAtK", "precisionAtK"] as const) {
            if (!nonNegativeFinite(report[field]) || report[field] > 1) {
              problems.push(
                `evidence.pgvectorQuality.realProvider.report.${field}: must be between 0 and 1`,
              );
            }
          }
          for (const field of [
            "noMatchFalsePositives",
            "p95LatencyMs",
            "embeddingCostUsd",
            "degradedReads",
            "unauthorizedInclusions",
            "staleInclusions",
            "forgottenInclusions",
          ] as const) {
            if (!nonNegativeFinite(report[field])) {
              problems.push(
                `evidence.pgvectorQuality.realProvider.report.${field}: must be a non-negative number`,
              );
            }
          }
        }
      }
      if (
        realProvider.status !== "passed" &&
        realProvider.blocker !== undefined &&
        !nonBlank(realProvider.blocker)
      ) {
        problems.push(
          "evidence.pgvectorQuality.realProvider.blocker: must be a non-blank string when provided",
        );
      }
    }
  }

  const cases = raw.deterministicCases;
  if (!Array.isArray(cases) || cases.length === 0) {
    problems.push("evidence.deterministicCases: must be a non-empty array");
  } else {
    const seen = new Set<string>();
    cases.forEach((entry, index) => {
      const path = `evidence.deterministicCases[${index}]`;
      if (!isRecord(entry)) {
        problems.push(`${path}: must be an object`);
        return;
      }
      if (!nonBlank(entry.id)) {
        problems.push(`${path}.id: required`);
      } else if (seen.has(entry.id)) {
        problems.push(`${path}.id: duplicate case id "${entry.id}"`);
      } else {
        seen.add(entry.id);
      }
      if (!nonBlank(entry.scenario)) problems.push(`${path}.scenario: required`);
      if (!["passed", "failed"].includes(String(entry.status))) {
        problems.push(`${path}.status: must be passed or failed`);
      }
      validateStringArray(entry.failures, `${path}.failures`, problems);
      for (const field of [
        "expectedDenied",
        "observedDenied",
        "denialFailure",
        "unauthorizedAccess",
        "staleRecall",
        "duplicateActiveValue",
        "forgottenValue",
      ] as const) {
        if (entry[field] !== undefined && typeof entry[field] !== "boolean") {
          problems.push(`${path}.${field}: must be a boolean when provided`);
        }
      }
    });
  }

  const matrix = raw.failureMatrix;
  if (!Array.isArray(matrix) || matrix.length === 0) {
    problems.push("evidence.failureMatrix: must be a non-empty array");
  } else {
    matrix.forEach((row, index) => {
      const path = `evidence.failureMatrix[${index}]`;
      if (!isRecord(row)) {
        problems.push(`${path}: must be an object`);
        return;
      }
      if (!nonBlank(row.id)) problems.push(`${path}.id: required`);
      if (!["deterministic-store", "model-quality"].includes(String(row.category))) {
        problems.push(`${path}.category: must be deterministic-store or model-quality`);
      }
      for (const field of ["scenario", "expected", "observed"] as const) {
        if (!nonBlank(row[field])) problems.push(`${path}.${field}: required`);
      }
      if (typeof row.passed !== "boolean") problems.push(`${path}.passed: must be a boolean`);
    });
  }

  const parity = raw.sdkUiParity;
  if (!isRecord(parity)) {
    problems.push("evidence.sdkUiParity: must be an object");
  } else {
    if (!["passed", "failed", "blocked"].includes(String(parity.status))) {
      problems.push("evidence.sdkUiParity.status: must be passed, failed or blocked");
    }
    if (!Array.isArray(parity.checks) || parity.checks.length === 0) {
      problems.push("evidence.sdkUiParity.checks: must be a non-empty array");
    } else {
      parity.checks.forEach((check, index) => {
        const path = `evidence.sdkUiParity.checks[${index}]`;
        if (!isRecord(check)) {
          problems.push(`${path}: must be an object`);
          return;
        }
        if (!nonBlank(check.id)) problems.push(`${path}.id: required`);
        if (!nonBlank(check.surface)) problems.push(`${path}.surface: required`);
        if (typeof check.passed !== "boolean") problems.push(`${path}.passed: must be a boolean`);
      });
    }
  }

  const benchmark = raw.benchmark;
  if (!isRecord(benchmark)) {
    problems.push("evidence.benchmark: must be an object");
  } else {
    if (!Array.isArray(benchmark.manifests) || benchmark.manifests.length === 0) {
      problems.push("evidence.benchmark.manifests: must be a non-empty array");
    } else {
      benchmark.manifests.forEach((manifest, index) => {
        const path = `evidence.benchmark.manifests[${index}]`;
        if (!isRecord(manifest)) {
          problems.push(`${path}: must be an object`);
          return;
        }
        if (
          typeof manifest.scale !== "number" ||
          !Number.isSafeInteger(manifest.scale) ||
          manifest.scale < 1
        ) {
          problems.push(`${path}.scale: must be a positive integer`);
        }
        if (!nonBlank(manifest.path)) problems.push(`${path}.path: required`);
        if (!sha256Hex(manifest.sha256)) problems.push(`${path}.sha256: invalid sha256`);
        if (!validDate(manifest.generatedAt)) {
          problems.push(`${path}.generatedAt: valid ISO timestamp required`);
        }
        if (typeof manifest.seed !== "number" || !Number.isFinite(manifest.seed)) {
          problems.push(`${path}.seed: must be a finite number`);
        }
        for (const field of [
          "totalMeasuredAttempts",
          "failedQueries",
          "emptyExpectedFalsePositives",
        ] as const) {
          if (!nonNegativeInteger(manifest[field])) {
            problems.push(`${path}.${field}: must be a non-negative integer`);
          }
        }
      });
    }
    if (!nonBlank(benchmark.summary)) problems.push("evidence.benchmark.summary: required");
    if (!nonBlank(benchmark.annEvaluation)) {
      problems.push("evidence.benchmark.annEvaluation: required");
    }
  }

  const latency = raw.latencyCommitment;
  if (!isRecord(latency)) {
    problems.push("evidence.latencyCommitment: must be an object");
  } else {
    if (!["none", "baselined"].includes(String(latency.commitment))) {
      problems.push('evidence.latencyCommitment.commitment: must be "none" or "baselined"');
    }
    if (latency.commitment === "baselined" && !nonBlank(latency.baselineRef)) {
      problems.push("evidence.latencyCommitment.baselineRef: required when baselined");
    }
    if (!nonBlank(latency.note)) problems.push("evidence.latencyCommitment.note: required");
  }

  validateStringArray(raw.knownLimitations, "evidence.knownLimitations", problems, {
    nonEmpty: true,
  });

  const rollback = raw.rollbackInstructions;
  if (!isRecord(rollback)) {
    problems.push("evidence.rollbackInstructions: must be an object");
  } else {
    if (!nonBlank(rollback.document)) {
      problems.push("evidence.rollbackInstructions.document: required");
    }
    validateStringArray(rollback.disablePath, "evidence.rollbackInstructions.disablePath", problems, {
      nonEmpty: true,
    });
    if (typeof rollback.preservesData !== "boolean") {
      problems.push("evidence.rollbackInstructions.preservesData: must be a boolean");
    }
  }

  return problems;
}

interface MutableGateState {
  blockers: MemoryReleaseGateBlocker[];
  checks: MemoryReleaseGateCheck[];
}

function addBlocker(
  state: MutableGateState,
  code: string,
  category: MemoryReleaseBlockerCategory,
  message: string,
  caseId?: string,
): void {
  state.blockers.push({
    code,
    category,
    ...(caseId !== undefined ? { caseId } : {}),
    message,
  });
}

const DETERMINISTIC_QUALITY_CODES = new Set([
  "LEXICAL_EMBEDDING_CALLS",
  "PARAPHRASE_RECALL_NOT_IMPROVED",
  "NO_MATCH_FALSE_POSITIVES",
  "UNAUTHORIZED_INCLUSION",
]);

function buildGateChecks(blockers: readonly MemoryReleaseGateBlocker[]): MemoryReleaseGateCheck[] {
  const groups: Array<{
    id: string;
    category: MemoryReleaseBlockerCategory;
    match: (blocker: MemoryReleaseGateBlocker) => boolean;
  }> = [
    {
      id: "deterministic-cases",
      category: "deterministic-store",
      match: (blocker) =>
        ["MISSING_REQUIRED_CASE", "CASE_FAILED", "UNAUTHORIZED_ACCESS", "STALE_RECALL", "DUPLICATE_ACTIVE_VALUE", "FORGOTTEN_VALUE", "SECURITY_VIOLATION"].includes(blocker.code) ||
        blocker.category === "security",
    },
    {
      id: "failure-matrix",
      category: "deterministic-store",
      match: (blocker) =>
        ["MISSING_FAILURE_MATRIX_CASE", "FAILURE_MATRIX_CASE_FAILED"].includes(blocker.code),
    },
    {
      id: "restore-drills",
      category: "restore",
      match: (blocker) => blocker.category === "restore",
    },
    {
      id: "artifact-integrity",
      category: "artifact",
      match: (blocker) => blocker.category === "artifact",
    },
    {
      id: "migration-boundary",
      category: "migration",
      match: (blocker) => blocker.category === "migration",
    },
    {
      id: "cross-surface-trace",
      category: "cross-surface",
      match: (blocker) =>
        blocker.category === "cross-surface" ||
        ["CORRECTION_TRACE_MISSING", "STALE_TRACE_MISSING", "FORGET_VISIBILITY_TRACE_MISSING", "TRACE_SECURITY_VIOLATION"].includes(blocker.code),
    },
    {
      id: "provider-free-install",
      category: "install",
      match: (blocker) => blocker.category === "install",
    },
    {
      id: "pgvector-deterministic-quality",
      category: "model-quality",
      match: (blocker) => DETERMINISTIC_QUALITY_CODES.has(blocker.code),
    },
    {
      id: "real-provider-quality",
      category: "model-quality",
      match: (blocker) => blocker.category === "model-quality" && !DETERMINISTIC_QUALITY_CODES.has(blocker.code),
    },
    {
      id: "sdk-ui-parity",
      category: "parity",
      match: (blocker) => blocker.category === "parity",
    },
    {
      id: "benchmark-manifests",
      category: "benchmark",
      match: (blocker) => blocker.category === "benchmark",
    },
    {
      id: "latency-commitment",
      category: "latency",
      match: (blocker) => blocker.category === "latency",
    },
    {
      id: "known-limitations-rollback",
      category: "rollback",
      match: (blocker) => blocker.category === "rollback",
    },
  ];
  return groups.map((group) => {
    const matched = blockers.filter(group.match);
    return {
      id: group.id,
      category: group.category,
      status: matched.length === 0 ? "passed" : "failed",
      detail:
        matched.length === 0
          ? "check passed"
          : matched.map((blocker) => blocker.code).join(", "),
    };
  });
}

/**
 * Evaluate the release gate. Malformed evidence fails closed. The gate
 * separates deterministic store/evidence failures from model-quality results.
 */
export function evaluateMemoryReleaseGate(raw: unknown): MemoryReleaseGateResult {
  const problems = validateMemoryReleaseEvidence(raw);
  if (problems.length > 0) {
    const blockers: MemoryReleaseGateBlocker[] = problems.map((message) => ({
      code: "INVALID_EVIDENCE",
      category: "evidence",
      message,
    }));
    const checks: MemoryReleaseGateCheck[] = [
      {
        id: "evidence-schema",
        category: "evidence",
        status: "failed",
        detail: `${problems.length} validation problem(s)`,
      },
    ];
    return {
      schemaVersion: MEMORY_RELEASE_EVIDENCE_SCHEMA_VERSION,
      packageName: null,
      version: null,
      decision: "fail",
      passed: false,
      blockers,
      checks,
      deterministic: {
        passed: false,
        requiredCases: MEMORY_RELEASE_REQUIRED_CASES.length,
        presentCases: 0,
        passedCases: 0,
        failedCases: 0,
        missingCases: [...MEMORY_RELEASE_REQUIRED_CASES],
        securityViolations: [],
      },
      modelQuality: {
        passed: false,
        realProviderStatus: null,
        blockers: blockers.map((blocker) => blocker.code),
      },
      evidenceSummary: {
        fixtureVersions: null,
        restoreDrills: [],
        benchmarkScales: [],
        rollbackDocument: null,
      },
    };
  }

  const evidence = raw as MemoryReleaseEvidence;
  const state: MutableGateState = { blockers: [], checks: [] };
  let presentCases = 0;
  let passedCases = 0;
  let failedCases = 0;
  const missingCases: string[] = [];
  const securityViolations: string[] = [];

  const caseById = new Map(evidence.deterministicCases.map((entry) => [entry.id, entry]));
  for (const requiredId of MEMORY_RELEASE_REQUIRED_CASES) {
    const entry = caseById.get(requiredId);
    if (!entry) {
      missingCases.push(requiredId);
      addBlocker(
        state,
        "MISSING_REQUIRED_CASE",
        "deterministic-store",
        `required deterministic case "${requiredId}" is missing`,
        requiredId,
      );
      continue;
    }
    presentCases += 1;
    if (entry.status === "passed" && entry.failures.length === 0) {
      passedCases += 1;
    } else {
      failedCases += 1;
      addBlocker(
        state,
        "CASE_FAILED",
        "deterministic-store",
        `required deterministic case "${requiredId}" failed${entry.failures.length > 0 ? `: ${entry.failures.join("; ")}` : ""}`,
        requiredId,
      );
    }
    if (
      entry.unauthorizedAccess === true ||
      entry.denialFailure === true ||
      (entry.expectedDenied === true && entry.observedDenied === false)
    ) {
      securityViolations.push(`unauthorized-access:${requiredId}`);
      addBlocker(
        state,
        "UNAUTHORIZED_ACCESS",
        "security",
        `case "${requiredId}" allowed access that was expected to be denied`,
        requiredId,
      );
    }
    if (entry.staleRecall === true) {
      securityViolations.push(`stale-recall:${requiredId}`);
      addBlocker(
        state,
        "STALE_RECALL",
        "security",
        `case "${requiredId}" returned stale recall evidence`,
        requiredId,
      );
    }
    if (entry.duplicateActiveValue === true) {
      securityViolations.push(`duplicate-active-value:${requiredId}`);
      addBlocker(
        state,
        "DUPLICATE_ACTIVE_VALUE",
        "security",
        `case "${requiredId}" returned duplicate active values`,
        requiredId,
      );
    }
    if (entry.forgottenValue === true) {
      securityViolations.push(`forgotten-value:${requiredId}`);
      addBlocker(
        state,
        "FORGOTTEN_VALUE",
        "security",
        `case "${requiredId}" returned a forgotten value`,
        requiredId,
      );
    }
  }
  // Security flags also fail closed on optional/additional cases.
  for (const entry of evidence.deterministicCases) {
    if (!MEMORY_RELEASE_REQUIRED_CASES.includes(entry.id as (typeof MEMORY_RELEASE_REQUIRED_CASES)[number])) {
      if (entry.unauthorizedAccess || entry.denialFailure || entry.staleRecall || entry.duplicateActiveValue || entry.forgottenValue) {
        addBlocker(
          state,
          "SECURITY_VIOLATION",
          "security",
          `case "${entry.id}" reported a security violation`,
          entry.id,
        );
      }
    }
  }


  const matrix = new Map(evidence.failureMatrix.map((row) => [row.id, row]));
  for (const requiredId of MEMORY_RELEASE_REQUIRED_FAILURE_CASES) {
    const row = matrix.get(requiredId);
    if (!row) {
      addBlocker(
        state,
        "MISSING_FAILURE_MATRIX_CASE",
        "deterministic-store",
        `required failure-matrix case "${requiredId}" is missing`,
        requiredId,
      );
      continue;
    }
  }
  for (const row of evidence.failureMatrix) {
    if (!row.passed) {
      addBlocker(
        state,
        "FAILURE_MATRIX_CASE_FAILED",
        row.category === "model-quality" ? "model-quality" : "deterministic-store",
        `failure-matrix case "${row.id}" failed: expected ${row.expected}, observed ${row.observed}`,
        row.id,
      );
    }
  }

  const drillsByAdapter = new Map(evidence.restoreDrills.map((drill) => [drill.adapter, drill]));
  for (const adapter of MEMORY_RELEASE_REQUIRED_RESTORE_ADAPTERS) {
    const drill = drillsByAdapter.get(adapter);
    if (!drill) {
      addBlocker(
        state,
        "MISSING_RESTORE_DRILL",
        "restore",
        `required ${adapter} restore drill evidence is missing`,
        adapter,
      );
    }
  }
  for (const drill of evidence.restoreDrills) {
    if (!drill.verified) {
      addBlocker(state, "RESTORE_DRILL_FAILED", "restore", `${drill.adapter} restore verification failed`, drill.id);
    }
    if (!drill.replayedIdempotently) {
      addBlocker(state, "RESTORE_NOT_IDEMPOTENT", "restore", `${drill.adapter} erasure journal replay was not idempotent`, drill.id);
    }
    if (drill.remainingValues !== 0) {
      addBlocker(state, "RESTORE_VALUES_REMAIN", "restore", `${drill.adapter} restore retained ${drill.remainingValues} value copies`, drill.id);
    }
    if (!drill.canaryScanClean) {
      addBlocker(state, "RESTORE_CANARY_FOUND", "restore", `${drill.adapter} restore canary scan found a residual value`, drill.id);
    }
    if (drill.markerCount < 1 || drill.appliedMarkerCount !== drill.markerCount) {
      addBlocker(state, "RESTORE_MARKERS_INCOMPLETE", "restore", `${drill.adapter} restore did not apply all erasure markers`, drill.id);
    }
    if (drill.journalCheckpoint < 1) {
      addBlocker(state, "RESTORE_JOURNAL_EMPTY", "restore", `${drill.adapter} restore journal checkpoint is missing`, drill.id);
    }
    if (drill.adapter === "pgvector" && drill.remainingVectors !== 0) {
      addBlocker(state, "RESTORE_VECTORS_REMAIN", "restore", "pgvector restore retained erased vector entries", drill.id);
    }
  }

  const pinnedArtifact = evidence.artifactIntegrity.agentsPinnedArtifact;
  if (pinnedArtifact.version !== evidence.release.version) {
    addBlocker(state, "ARTIFACT_VERSION_MISMATCH", "artifact", "Agents pinned memory artifact version does not match release version");
  }
  const releaseArchive = evidence.artifactIntegrity.releaseArchive;
  if (releaseArchive && releaseArchive.version !== evidence.release.version) {
    addBlocker(state, "RELEASE_ARCHIVE_VERSION_MISMATCH", "artifact", "release archive version does not match release version");
  }
  if (releaseArchive && evidence.providerFreeInstall.archiveSha256 !== releaseArchive.sha256) {
    addBlocker(state, "INSTALL_ARCHIVE_MISMATCH", "install", "provider-free install archive sha256 does not match the tested release archive");
  }

  if (!evidence.migrationBoundary.libraryBackedRecords) {
    addBlocker(state, "MIGRATION_NOT_LIBRARY_BACKED", "migration", "Agents records are not proven library-backed");
  }
  if (!evidence.migrationBoundary.boundaryCheckPassed) {
    addBlocker(state, "MIGRATION_BOUNDARY_FAILED", "migration", "MEM-21A boundary check did not pass");
  }
  if (!evidence.migrationBoundary.legacyDirectTableAccessForbidden) {
    addBlocker(state, "LEGACY_TABLE_ACCESS_ALLOWED", "migration", "legacy direct memory_records/memory_receipts access is not blocked");
  }
  if (!evidence.migrationBoundary.offlineImporterIdempotent) {
    addBlocker(state, "IMPORTER_NOT_IDEMPOTENT", "migration", "offline migration importer idempotency was not verified");
  }
  if (!evidence.migrationBoundary.evidence.every((entry) => entry.passed)) {
    addBlocker(state, "MIGRATION_EVIDENCE_FAILED", "migration", "one or more migration/boundary evidence checks failed");
  }

  const distinctSurfaces = new Set(evidence.crossSurfaceTrace.surfaces);
  if (distinctSurfaces.size < 2) {
    addBlocker(state, "CROSS_SURFACE_TRACE_INCOMPLETE", "cross-surface", "cross-surface trace covers fewer than two surfaces");
  }
  if (!evidence.crossSurfaceTrace.correctionVerified) {
    addBlocker(state, "CORRECTION_TRACE_FAILED", "cross-surface", "cross-surface correction trace was not verified");
  }
  if (!evidence.crossSurfaceTrace.forgetVerified) {
    addBlocker(state, "FORGET_TRACE_FAILED", "cross-surface", "cross-surface forget trace was not verified");
  }
  const traceEvents = evidence.crossSurfaceTrace.events;
  if (
    !traceEvents.some(
      (event) => event.operation === "correct" && event.outcome === "committed" && event.revision === "g1.r2",
    )
  ) {
    addBlocker(state, "CORRECTION_TRACE_MISSING", "cross-surface", "correction trace has no committed g1.r2 revision event");
  }
  if (!traceEvents.some((event) => event.operation === "correct" && event.outcome === "conflict")) {
    addBlocker(state, "STALE_TRACE_MISSING", "cross-surface", "correction trace has no stale-write conflict event");
  }
  if (
    !traceEvents.some(
      (event) => event.operation === "recall" && event.outcome === "empty",
    )
  ) {
    addBlocker(state, "FORGET_VISIBILITY_TRACE_MISSING", "cross-surface", "forget trace has no empty recall event");
  }
  for (const event of traceEvents) {
    if (
      event.staleRevisionVisible === true ||
      event.forbiddenKeyVisible === true ||
      event.forgottenValueVisible === true ||
      (event.duplicateActiveKeys !== undefined && event.duplicateActiveKeys > 0)
    ) {
      addBlocker(
        state,
        "TRACE_SECURITY_VIOLATION",
        "security",
        `cross-surface trace event "${event.id}" contains a stale, unauthorized or forgotten value`,
        event.id,
      );
    }
  }

  for (const requiredCheck of MEMORY_RELEASE_REQUIRED_INSTALL_CHECKS) {
    const check = evidence.providerFreeInstall.checks.find((entry) => entry.id === requiredCheck);
    if (!check) {
      addBlocker(
        state,
        "MISSING_INSTALL_CHECK",
        "install",
        `required provider-free install check "${requiredCheck}" is missing`,
        requiredCheck,
      );
    } else if (!check.passed) {
      addBlocker(
        state,
        "INSTALL_CHECK_FAILED",
        "install",
        `provider-free install check "${requiredCheck}" failed`,
        requiredCheck,
      );
    }
  }
  for (const check of evidence.providerFreeInstall.checks) {
    if (!check.passed) {
      addBlocker(
        state,
        "INSTALL_CHECK_FAILED",
        "install",
        `provider-free install check "${check.id}" failed`,
        check.id,
      );
    }
  }
  if (!evidence.providerFreeInstall.noRuntimeOrAgentsDependency) {
    addBlocker(
      state,
      "INSTALL_DEPENDS_ON_PLATFORM",
      "install",
      "provider-free install depends on Runtime or Agents",
    );
  }
  if (evidence.providerFreeInstall.version !== evidence.release.version) {
    addBlocker(
      state,
      "INSTALL_VERSION_MISMATCH",
      "install",
      "provider-free install version does not match release version",
    );
  }

  const deterministicQuality = evidence.pgvectorQuality.deterministic;
  if (deterministicQuality.lexical.embeddingCalls !== 0) {
    addBlocker(
      state,
      "LEXICAL_EMBEDDING_CALLS",
      "deterministic-store",
      "lexical retrieval made embedding calls",
    );
  }
  for (const mode of ["semantic", "hybrid"] as const) {
    const metrics = deterministicQuality[mode];
    if (!(metrics.paraphraseRecall > deterministicQuality.lexical.paraphraseRecall)) {
      addBlocker(
        state,
        "PARAPHRASE_RECALL_NOT_IMPROVED",
        "model-quality",
        `${mode} paraphrase recall does not exceed lexical recall`,
      );
    }
    if (metrics.noMatchFalsePositives !== 0) {
      addBlocker(
        state,
        "NO_MATCH_FALSE_POSITIVES",
        "model-quality",
        `${mode} returned ${metrics.noMatchFalsePositives} no-match false positive(s)`,
      );
    }
    if (metrics.unauthorizedInclusions !== 0) {
      addBlocker(
        state,
        "UNAUTHORIZED_INCLUSION",
        "security",
        `${mode} returned ${metrics.unauthorizedInclusions} unauthorized inclusion(s)`,
      );
    }
  }

  const real = evidence.pgvectorQuality.realProvider;
  if (real.status !== "passed") {
    addBlocker(
      state,
      real.status === "blocked" ? "REAL_PROVIDER_EVIDENCE_BLOCKED" : "REAL_PROVIDER_EVIDENCE_MISSING",
      "model-quality",
      `real embedding-provider quality evidence is ${real.status}${real.blocker ? `: ${real.blocker}` : ""}`,
    );
  } else if (real.report) {
    if (real.report.noMatchFalsePositives !== 0) {
      addBlocker(state, "REAL_PROVIDER_FALSE_POSITIVES", "model-quality", "real-provider evaluation reported no-match false positives");
    }
    if (
      real.report.unauthorizedInclusions !== 0 ||
      real.report.staleInclusions !== 0 ||
      real.report.forgottenInclusions !== 0
    ) {
      addBlocker(state, "REAL_PROVIDER_ISOLATION_FAILURE", "security", "real-provider evaluation included unauthorized, stale or forgotten results");
    }
  } else {
    addBlocker(state, "REAL_PROVIDER_REPORT_MISSING", "model-quality", "real-provider evaluation report is missing");
  }

  if (evidence.sdkUiParity.status !== "passed") {
    addBlocker(
      state,
      "SDK_UI_PARITY_FAILED",
      "parity",
      `SDK/UI parity status is ${evidence.sdkUiParity.status}`,
    );
  }
  if (!evidence.sdkUiParity.checks.every((check) => check.passed)) {
    addBlocker(state, "SDK_UI_PARITY_CHECK_FAILED", "parity", "one or more SDK/UI parity checks failed");
  }
  const paritySurfaces = new Set(evidence.sdkUiParity.checks.map((check) => check.surface));
  if (paritySurfaces.size < 2) {
    addBlocker(state, "SDK_UI_PARITY_SURFACES_MISSING", "parity", "SDK/UI parity does not cover two distinct surfaces");
  }

  const scales = new Set(evidence.benchmark.manifests.map((manifest) => manifest.scale));
  for (const requiredScale of MEMORY_RELEASE_REQUIRED_BENCHMARK_SCALES) {
    if (!scales.has(requiredScale)) {
      addBlocker(
        state,
        "MISSING_BENCHMARK_SCALE",
        "benchmark",
        `benchmark manifest for scale ${requiredScale} is missing`,
        String(requiredScale),
      );
    }
  }
  for (const manifest of evidence.benchmark.manifests) {
    if (manifest.failedQueries !== 0) {
      addBlocker(
        state,
        "BENCHMARK_QUERY_FAILURES",
        "benchmark",
        `benchmark scale ${manifest.scale} reported ${manifest.failedQueries} failed queries`,
      );
    }
    if (manifest.emptyExpectedFalsePositives !== 0) {
      addBlocker(
        state,
        "BENCHMARK_FALSE_POSITIVES",
        "benchmark",
        `benchmark scale ${manifest.scale} reported ${manifest.emptyExpectedFalsePositives} empty-expected false positives`,
      );
    }
    if (manifest.totalMeasuredAttempts < 1) {
      addBlocker(
        state,
        "BENCHMARK_NO_ATTEMPTS",
        "benchmark",
        `benchmark scale ${manifest.scale} recorded no measured attempts`,
      );
    }
  }

  if (
    evidence.latencyCommitment.commitment !== "none" &&
    !(
      evidence.latencyCommitment.commitment === "baselined" &&
      nonBlank(evidence.latencyCommitment.baselineRef)
    )
  ) {
    addBlocker(
      state,
      "UNSUPPORTED_LATENCY_COMMITMENT",
      "latency",
      "evidence makes a latency commitment without a recorded baseline reference",
    );
  }

  if (!evidence.rollbackInstructions.preservesData) {
    addBlocker(
      state,
      "ROLLBACK_DROPS_DATA",
      "rollback",
      "rollback instructions do not preserve data",
    );
  }
  if (evidence.rollbackInstructions.disablePath.length === 0) {
    addBlocker(
      state,
      "ROLLBACK_PATH_MISSING",
      "rollback",
      "rollback instructions have no disable-memory path",
    );
  }

  const checks = buildGateChecks(state.blockers);
  const modelQualityBlockers = state.blockers.filter((blocker) =>
    MODEL_QUALITY_CATEGORIES.has(blocker.category),
  );
  const deterministicBlockers = state.blockers.filter(
    (blocker) => !MODEL_QUALITY_CATEGORIES.has(blocker.category),
  );
  return {
    schemaVersion: MEMORY_RELEASE_EVIDENCE_SCHEMA_VERSION,
    packageName: evidence.release.packageName,
    version: evidence.release.version,
    decision: state.blockers.length === 0 ? "pass" : "fail",
    passed: state.blockers.length === 0,
    blockers: state.blockers,
    checks,
    deterministic: {
      passed: deterministicBlockers.length === 0,
      requiredCases: MEMORY_RELEASE_REQUIRED_CASES.length,
      presentCases,
      passedCases,
      failedCases,
      missingCases,
      securityViolations,
    },
    modelQuality: {
      passed: modelQualityBlockers.length === 0,
      realProviderStatus: real.status,
      blockers: modelQualityBlockers.map((blocker) => blocker.code),
    },
    evidenceSummary: {
      fixtureVersions: {
        memoryScenarios: evidence.fixtureVersions.memoryScenarios,
        retrievalQuality: evidence.fixtureVersions.retrievalQuality,
        benchmark: evidence.fixtureVersions.benchmark,
      },
      restoreDrills: evidence.restoreDrills.map((drill) => drill.adapter),
      benchmarkScales: evidence.benchmark.manifests
        .map((manifest) => manifest.scale)
        .sort((left, right) => left - right),
      rollbackDocument: evidence.rollbackInstructions.document,
    },
  };
}
