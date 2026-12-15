import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  DerivationLineage,
  EligibilityVerdict,
  RegradeEvidence,
  TrialRecording,
  WithdrawalRecord,
} from "@kasitek/evals-contracts";
import type { ArtifactStore } from "./artifacts/types.js";

/**
 * Derivation lineage and withdrawal (EVL-20). Hosts record how results were
 * derived (source captures, fixture revisions, plans, regrades) and can
 * withdraw a subject: dependent results immediately become ineligible,
 * reads are denied, and purging artifacts is a tombstone-first, retryable
 * deletion that can never restore content.
 */
export class WithdrawnArtifactError extends Error {
  readonly code = "ARTIFACT_WITHDRAWN";
  readonly subjectId: string;
  readonly withdrawnDependencies: string[];

  constructor(subjectId: string, withdrawnDependencies: string[] = []) {
    super(
      withdrawnDependencies.length
        ? `result ${subjectId} is ineligible: depends on withdrawn subject(s) ${withdrawnDependencies.join(", ")}`
        : `subject ${subjectId} has been withdrawn and cannot be used`,
    );
    this.name = "WithdrawnArtifactError";
    this.subjectId = subjectId;
    this.withdrawnDependencies = withdrawnDependencies;
  }
}

export interface LineageRegistry {
  record(derivation: DerivationLineage): Promise<void>;
  derivationFor(resultId: string): Promise<DerivationLineage | undefined>;
  derivationsDependingOn(subjectId: string): Promise<DerivationLineage[]>;
  withdraw(subjectId: string, options?: { reason?: string; at?: string }): Promise<WithdrawalRecord>;
  withdrawalOf(subjectId: string): Promise<WithdrawalRecord | undefined>;
  isWithdrawn(subjectId: string): Promise<boolean>;
  dependentsOf(subjectId: string): Promise<string[]>;
  removeArtifactPaths(resultId: string, paths: readonly string[]): Promise<void>;
}

interface LineageState {
  derivations: DerivationLineage[];
  withdrawals: WithdrawalRecord[];
}

export class InMemoryLineageRegistry implements LineageRegistry {
  protected state: LineageState = { derivations: [], withdrawals: [] };

  async record(derivation: DerivationLineage): Promise<void> {
    if (this.state.withdrawals.some((entry) => entry.subjectId === derivation.resultId)) {
      throw new WithdrawnArtifactError(derivation.resultId);
    }
    const existing = this.state.derivations.findIndex((entry) => entry.resultId === derivation.resultId);
    if (existing >= 0) this.state.derivations[existing] = structuredClone(derivation);
    else this.state.derivations.push(structuredClone(derivation));
    await this.persist();
  }

  async derivationFor(resultId: string): Promise<DerivationLineage | undefined> {
    const found = this.state.derivations.find((entry) => entry.resultId === resultId);
    return found ? structuredClone(found) : undefined;
  }

  async derivationsDependingOn(subjectId: string): Promise<DerivationLineage[]> {
    return this.state.derivations
      .filter((entry) => entry.dependsOn.includes(subjectId))
      .map((entry) => structuredClone(entry));
  }

  async withdraw(subjectId: string, options: { reason?: string; at?: string } = {}): Promise<WithdrawalRecord> {
    const existing = this.state.withdrawals.find((entry) => entry.subjectId === subjectId);
    if (existing) return structuredClone(existing);
    const record: WithdrawalRecord = {
      schemaVersion: "1.0",
      subjectId,
      ...(options.reason ? { reason: options.reason } : {}),
      withdrawnAt: options.at ?? new Date().toISOString(),
    };
    this.state.withdrawals.push(record);
    await this.persist();
    return structuredClone(record);
  }

  async withdrawalOf(subjectId: string): Promise<WithdrawalRecord | undefined> {
    const found = this.state.withdrawals.find((entry) => entry.subjectId === subjectId);
    return found ? structuredClone(found) : undefined;
  }

  async isWithdrawn(subjectId: string): Promise<boolean> {
    return this.state.withdrawals.some((entry) => entry.subjectId === subjectId);
  }

  async dependentsOf(subjectId: string): Promise<string[]> {
    const dependents = new Set<string>();
    const queue = [subjectId];
    const visited = new Set<string>(queue);
    while (queue.length) {
      const current = queue.shift()!;
      for (const derivation of this.state.derivations) {
        if (!derivation.dependsOn.includes(current) || dependents.has(derivation.resultId)) continue;
        dependents.add(derivation.resultId);
        if (!visited.has(derivation.resultId)) {
          visited.add(derivation.resultId);
          queue.push(derivation.resultId);
        }
      }
    }
    return [...dependents].sort();
  }

  async removeArtifactPaths(resultId: string, paths: readonly string[]): Promise<void> {
    const derivation = this.state.derivations.find((entry) => entry.resultId === resultId);
    if (!derivation?.artifactPaths) return;
    derivation.artifactPaths = derivation.artifactPaths.filter((path) => !paths.includes(path));
    await this.persist();
  }

  protected async persist(): Promise<void> {}
}

/** JSON-file registry for standalone hosts; survives restarts and stale copies. */
export class FileLineageRegistry extends InMemoryLineageRegistry {
  private loaded = false;

  constructor(private readonly path: string) {
    super();
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as LineageState;
      this.state = {
        derivations: Array.isArray(parsed.derivations) ? parsed.derivations : [],
        withdrawals: Array.isArray(parsed.withdrawals) ? parsed.withdrawals : [],
      };
    } catch {
      this.state = { derivations: [], withdrawals: [] };
    }
  }

  protected override async persist(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    await rename(temporary, this.path);
  }

  private async ensureLoaded(): Promise<void> {
    await this.load();
  }

  override async record(derivation: DerivationLineage): Promise<void> {
    await this.ensureLoaded();
    await super.record(derivation);
  }

  override async derivationFor(resultId: string) {
    await this.ensureLoaded();
    return super.derivationFor(resultId);
  }

  override async derivationsDependingOn(subjectId: string) {
    await this.ensureLoaded();
    return super.derivationsDependingOn(subjectId);
  }

  override async withdraw(subjectId: string, options?: { reason?: string; at?: string }) {
    await this.ensureLoaded();
    return super.withdraw(subjectId, options);
  }

  override async withdrawalOf(subjectId: string) {
    await this.ensureLoaded();
    return super.withdrawalOf(subjectId);
  }

  override async isWithdrawn(subjectId: string) {
    await this.ensureLoaded();
    return super.isWithdrawn(subjectId);
  }

  override async dependentsOf(subjectId: string) {
    await this.ensureLoaded();
    return super.dependentsOf(subjectId);
  }

  override async removeArtifactPaths(resultId: string, paths: readonly string[]) {
    await this.ensureLoaded();
    await super.removeArtifactPaths(resultId, paths);
  }
}

/** Transitive eligibility: withdrawn self or any (transitive) dependency blocks. */
export async function checkEligibility(
  registry: LineageRegistry,
  resultId: string,
): Promise<EligibilityVerdict> {
  if (await registry.isWithdrawn(resultId)) {
    return {
      eligible: false,
      reasons: [`result ${resultId} itself was withdrawn`],
      withdrawnDependencies: [resultId],
    };
  }
  const withdrawnDependencies: string[] = [];
  const derivation = await registry.derivationFor(resultId);
  if (derivation) {
    const queue = [...derivation.dependsOn];
    const visited = new Set<string>();
    while (queue.length) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      if (await registry.isWithdrawn(current)) withdrawnDependencies.push(current);
      const parent = await registry.derivationFor(current);
      if (parent) queue.push(...parent.dependsOn);
    }
  }
  withdrawnDependencies.sort();
  return withdrawnDependencies.length
    ? {
        eligible: false,
        reasons: [`depends on withdrawn subject(s): ${withdrawnDependencies.join(", ")}`],
        withdrawnDependencies,
      }
    : { eligible: true, reasons: [], withdrawnDependencies: [] };
}

export async function assertEligible(registry: LineageRegistry, resultId: string): Promise<void> {
  const verdict = await checkEligibility(registry, resultId);
  if (!verdict.eligible) throw new WithdrawnArtifactError(resultId, verdict.withdrawnDependencies);
}

export interface ArtifactPurger {
  purge(path: string): Promise<void>;
}

export function artifactStorePurger(store: ArtifactStore): ArtifactPurger {
  return {
    async purge(path: string) {
      await store.remove(path);
    },
  };
}

export interface PurgeResult {
  subjectId: string;
  withdrawal: WithdrawalRecord;
  purged: string[];
  failures: Array<{ path: string; message: string }>;
  invalidatedResults: string[];
}

/**
 * Tombstone-first purge: withdrawal is recorded before any deletion, so a
 * failed cleanup still denies reads immediately; retrying removes only the
 * paths that remain and can never restore deleted content. Only artifacts
 * registered to this subject are touched — deleting a copied report never
 * erases its source derivation.
 */
export async function purgeArtifactsForSubject(
  registry: LineageRegistry,
  purger: ArtifactPurger,
  subjectId: string,
  options: { reason?: string; at?: string } = {},
): Promise<PurgeResult> {
  const withdrawal = await registry.withdraw(subjectId, options);
  const invalidatedResults = await registry.dependentsOf(subjectId);
  const derivation = await registry.derivationFor(subjectId);
  const purged: string[] = [];
  const failures: Array<{ path: string; message: string }> = [];
  for (const path of derivation?.artifactPaths ?? []) {
    try {
      await purger.purge(path);
      purged.push(path);
    } catch (error) {
      failures.push({ path, message: error instanceof Error ? error.message : String(error) });
    }
  }
  if (purged.length) await registry.removeArtifactPaths(subjectId, purged);
  return { subjectId, withdrawal, purged, failures, invalidatedResults };
}

export function derivationForBundle(input: {
  runId: string;
  fixtureRevision?: string;
  planDigest?: string;
  sourceCaptureId?: string;
  artifactPaths?: string[];
  now?: string;
}): DerivationLineage {
  return {
    schemaVersion: "1.0",
    resultId: input.runId,
    kind: "bundle",
    ...(input.sourceCaptureId ? { sourceCaptureId: input.sourceCaptureId } : {}),
    ...(input.fixtureRevision ? { fixtureRevision: input.fixtureRevision } : {}),
    ...(input.planDigest ? { planDigest: input.planDigest } : {}),
    dependsOn: [input.fixtureRevision, input.sourceCaptureId].filter((v): v is string => Boolean(v)),
    ...(input.artifactPaths?.length ? { artifactPaths: [...input.artifactPaths] } : {}),
    createdAt: input.now ?? new Date().toISOString(),
  };
}

export function derivationForRecording(
  recording: TrialRecording,
  artifactPaths?: string[],
): DerivationLineage {
  return {
    schemaVersion: "1.0",
    resultId: recording.recordingId,
    kind: "recording",
    fixtureRevision: recording.fixtureRevision,
    dependsOn: [recording.fixtureRevision],
    ...(artifactPaths?.length ? { artifactPaths: [...artifactPaths] } : {}),
    createdAt: recording.createdAt,
  };
}

export function derivationForRegrade(
  evidence: RegradeEvidence,
  recording: TrialRecording,
  artifactPaths?: string[],
): DerivationLineage {
  return {
    schemaVersion: "1.0",
    resultId: evidence.evidenceId,
    kind: "regrade",
    fixtureRevision: recording.fixtureRevision,
    regradeOf: recording.recordingId,
    dependsOn: [recording.recordingId, recording.fixtureRevision],
    ...(artifactPaths?.length ? { artifactPaths: [...artifactPaths] } : {}),
    createdAt: evidence.createdAt,
  };
}
