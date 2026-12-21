import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  BUNDLE_SCHEMA_VERSION,
  isAtifTrajectory,
  type AtifTrajectory,
  type AtifV2CaptureManifest,
  type AtifV2DocumentEvidence,
  type AtifV2Evidence,
  type BundleCommitMarker,
  type QualificationSummary,
  type RunManifest,
  type RunSummary,
  type SuiteSpec,
  type TrialResult,
} from "@kasitek/evals-contracts";
import { BundleError } from "./errors.js";

const MANIFEST = "manifest.json";
const SUITE = "suite.snapshot.json";
const TRIALS = "trials.jsonl";
const SUMMARY = "summary.json";
const CHECKSUMS = "checksums.sha256";
const COMMIT = "commit.json";
const QUALIFICATION = "qualification-summary.json";
const TRAJECTORIES_DIR = "trajectories";

function safeTaskId(taskId: string): string {
  return taskId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "task";
}

export function trajectoryFileName(taskId: string, trial: number): string {
  return `${TRAJECTORIES_DIR}/${safeTaskId(taskId)}-trial-${trial}.trajectory.json`;
}

export function atifV2FileName(
  taskId: string,
  trial: number,
  runId: string | undefined,
  format: AtifV2DocumentEvidence["format"],
): string {
  const safeRun = (runId || "run").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 48) || "run";
  const extension = format === "events" ? "atif-e.jsonl" : "atif.jsonl";
  return `${TRAJECTORIES_DIR}/${safeTaskId(taskId)}-trial-${trial}-${safeRun}.${extension}`;
}

export function atifV2CaptureFileName(taskId: string, trial: number): string {
  return `${TRAJECTORIES_DIR}/${safeTaskId(taskId)}-trial-${trial}.atif-v2.json`;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function walk(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === CHECKSUMS || entry.name === COMMIT) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path, base)));
    else if (entry.isFile()) out.push(relative(base, path).split(sep).join("/"));
  }
  return out.sort();
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Host artifact sink for resumable, commit-last bundle publication (EVL-19). */
export interface BundleSink {
  put(path: string, bytes: Buffer | string): Promise<void>;
  get?(path: string): Promise<Buffer | string | undefined>;
}

export interface RunBundleCreateOptions {
  dir: string;
  manifest: RunManifest;
  suite: SuiteSpec;
  /** Logical trials that must all be present before completion can publish. */
  expectedTrialIds?: readonly string[];
  exercisedPermissions?: readonly string[];
}

export class RunBundleWriter {
  private readonly seenTrials = new Map<string, string>();
  private readonly exercisedTools = new Set<string>();
  private finalized = false;
  private summary: RunSummary | undefined;

  private constructor(
    readonly dir: string,
    readonly manifest: RunManifest,
    readonly suite: SuiteSpec,
    private readonly options: RunBundleCreateOptions,
  ) {
    for (const permission of options.exercisedPermissions ?? []) this.exercisedTools.add(permission);
  }

  static async create(options: RunBundleCreateOptions): Promise<RunBundleWriter> {
    await mkdir(options.dir, { recursive: true });
    const writer = new RunBundleWriter(options.dir, options.manifest, options.suite, options);
    await writeJson(join(options.dir, MANIFEST), options.manifest);
    await writeJson(join(options.dir, SUITE), options.suite);
    return writer;
  }

  async appendTrial(trial: TrialResult): Promise<void> {
    if (this.finalized) throw new BundleError("cannot append trials after bundle finalization");
    const trialId = trial.trialId || `${trial.taskId}:${trial.trial}`;
    const serialized = JSON.stringify(trial);
    const prior = this.seenTrials.get(trialId);
    if (prior !== undefined) {
      if (prior === serialized) return;
      throw new BundleError(`conflicting duplicate trial ${trialId}: refusing to publish ambiguous evidence`);
    }
    this.seenTrials.set(trialId, serialized);
    for (const call of trial.execution.toolCalls ?? []) this.exercisedTools.add(`tool:${call.name}`);
    await appendFile(join(this.dir, TRIALS), `${serialized}\n`, "utf8");
    if (isAtifTrajectory(trial.execution.trajectory)) {
      const targetPath = join(this.dir, trajectoryFileName(trial.taskId, trial.trial));
      await mkdir(join(this.dir, TRAJECTORIES_DIR), { recursive: true });
      await writeJson(targetPath, trial.execution.trajectory);
    }
    const atifV2 = trial.execution.atifV2;
    if (atifV2) {
      await mkdir(join(this.dir, TRAJECTORIES_DIR), { recursive: true });
      const manifestRuns: AtifV2CaptureManifest["runs"] = [];
      for (const run of atifV2.runs) {
        const documents: AtifV2CaptureManifest["runs"][number]["documents"] = [];
        for (const document of run.documents) {
          const relativePath = atifV2FileName(trial.taskId, trial.trial, run.runId, document.format);
          const ndjson = document.ndjson.endsWith("\n")
            ? document.ndjson
            : `${document.ndjson}\n`;
          const bytes = Buffer.from(ndjson, "utf8");
          await writeFile(join(this.dir, relativePath), bytes);
          documents.push({
            format: document.format,
            schemaVersion: document.schemaVersion,
            recordCount: document.recordCount,
            file: relativePath,
            bytes: bytes.length,
            sha256: sha256(bytes),
          });
        }
        manifestRuns.push({
          ...(run.runId ? { runId: run.runId } : {}),
          ...(run.sessionId ? { sessionId: run.sessionId } : {}),
          ...(run.metrics ? { metrics: run.metrics } : {}),
          warnings: run.warnings,
          documents,
        });
      }
      const capture: AtifV2CaptureManifest = {
        manifestVersion: "1.0",
        schemaVersion: atifV2.schemaVersion,
        trial: {
          runId: trial.runId,
          taskId: trial.taskId,
          taskTitle: trial.taskTitle,
          trial: trial.trial,
          trialId: trial.trialId || `${trial.taskId}:${trial.trial}`,
          targetId: trial.targetId,
        },
        source: atifV2.source,
        captureMode: atifV2.captureMode ?? (atifV2.source === "native" ? "post_run" : "unavailable"),
        ...(atifV2.producer ? { producer: atifV2.producer } : {}),
        capturedAt: atifV2.capturedAt,
        redaction: {
          applied: this.manifest.redaction.applied,
          envKeys: [...this.manifest.redaction.envKeys],
        },
        finalizationState: "pending",
        coverage: atifV2.coverage,
        warnings: atifV2.warnings,
        ...(atifV2.losses ? { losses: atifV2.losses } : {}),
        runs: manifestRuns,
      };
      await writeJson(join(this.dir, atifV2CaptureFileName(trial.taskId, trial.trial)), capture);
    }
  }

  async writeSummary(summary: RunSummary): Promise<void> {
    this.summary = summary;
    await writeJson(join(this.dir, SUMMARY), summary);
    await this.manifestWriteComplete(summary);
  }

  private qualificationSummary(summary: RunSummary): QualificationSummary {
    const fixtureVersions = [
      `bundle:${BUNDLE_SCHEMA_VERSION}`,
      `suite:${this.suite.schemaVersion}`,
      ...(this.manifest.mode ? [`mode:${this.manifest.mode}`] : []),
      ...(summary.suiteHash ? [`suiteHash:${summary.suiteHash}`] : []),
    ];
    return {
      schemaVersion: "1.0",
      runId: summary.runId,
      suiteId: summary.suiteId,
      ...(summary.suiteHash ? { suiteHash: summary.suiteHash } : {}),
      testedAt: summary.completedAt,
      ...(this.manifest.evaluatorVersion ? { evaluatorVersion: this.manifest.evaluatorVersion } : {}),
      fixtureVersions,
      exercisedPermissions: [...this.exercisedTools].sort(),
      ...(summary.coverage ? { coverage: summary.coverage } : {}),
      ...(summary.eligibility ? { eligibility: summary.eligibility } : {}),
      status: summary.status,
      passAt1: summary.passAt1,
      meanScore: summary.meanScore,
      hardGateViolations: summary.hardGateViolations,
      totalTrials: summary.totalTrials,
    };
  }

  private async manifestWriteComplete(summary: RunSummary): Promise<void> {
    const manifest: RunManifest = { ...this.manifest, completedAt: summary.completedAt };
    await writeJson(join(this.dir, MANIFEST), manifest);
  }

  private assertExpectedTrials(summary: RunSummary): void {
    // Partial (cancelled/failed) bundles remain publishable integrity
    // evidence; a completed summary must contain exactly the planned trials.
    if (summary.status !== "completed") return;
    const expected = this.options.expectedTrialIds;
    if (!expected?.length) return;
    const expectedSet = new Set(expected);
    const missing = [...expectedSet].filter((id) => !this.seenTrials.has(id));
    const unexpected = [...this.seenTrials.keys()].filter((id) => !expectedSet.has(id));
    if (missing.length > 0 || unexpected.length > 0) {
      throw new BundleError(
        `bundle trial set does not match the frozen plan (missing: ${missing.join(", ") || "none"}; unexpected: ${unexpected.join(", ") || "none"})`,
      );
    }
  }

  /** Deterministic checksums + qualification projection + commit marker bytes. */
  private async finalizeAtifV2CaptureManifests(): Promise<void> {
    const dir = join(this.dir, TRAJECTORIES_DIR);
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!entries) return;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".atif-v2.json")) continue;
      const path = join(dir, entry.name);
      const capture = await readJson<AtifV2CaptureManifest>(path);
      if (capture.finalizationState === "finalized") continue;
      await writeJson(path, { ...capture, finalizationState: "finalized" });
    }
  }

  private async completionArtifacts(): Promise<{ files: string[]; checksumsText: string; commit: BundleCommitMarker; qualification: QualificationSummary }> {
    if (!this.summary) throw new BundleError("cannot finalize bundle before writing the summary");
    this.assertExpectedTrials(this.summary);
    const qualification = this.qualificationSummary(this.summary);
    await writeJson(join(this.dir, QUALIFICATION), qualification);
    await this.finalizeAtifV2CaptureManifests();
    const files = await walk(this.dir);
    const lines: string[] = [];
    for (const file of files) {
      const bytes = await readFile(join(this.dir, file));
      lines.push(`${sha256(bytes)}  ${file}`);
    }
    const checksumsText = `${lines.join("\n")}\n`;
    const commit: BundleCommitMarker = {
      schemaVersion: "1.0",
      runId: this.summary.runId,
      digest: sha256(Buffer.from(checksumsText, "utf8")),
      files: [...files, CHECKSUMS],
    };
    return { files, checksumsText, commit, qualification };
  }

  async finalize(): Promise<string[]> {
    const { files, checksumsText, commit } = await this.completionArtifacts();
    await writeFile(join(this.dir, CHECKSUMS), checksumsText, "utf8");
    await writeJson(join(this.dir, COMMIT), commit);
    this.finalized = true;
    return [...files, CHECKSUMS, COMMIT];
  }

  /**
   * Publish to a host sink in commit-last order. Resumable: objects already
   * present with identical bytes are skipped; conflicting bytes abort
   * before the commit marker can publish. Duplicate completion yields the
   * same digest and marker bytes.
   */
  async finalizeWithSink(sink: BundleSink): Promise<{ files: string[]; digest: string }> {
    const { files, checksumsText, commit } = await this.completionArtifacts();
    const payload: Array<[string, Buffer]> = [];
    for (const file of files) payload.push([file, await readFile(join(this.dir, file))]);
    payload.push([CHECKSUMS, Buffer.from(checksumsText, "utf8")]);
    payload.push([COMMIT, Buffer.from(`${JSON.stringify(commit, null, 2)}\n`, "utf8")]);
    for (const [path, bytes] of payload) {
      if (sink.get) {
        const existing = await sink.get(path);
        if (existing !== undefined) {
          const existingBytes = Buffer.isBuffer(existing) ? existing : Buffer.from(existing, "utf8");
          if (existingBytes.equals(bytes)) continue;
          throw new BundleError(`sink already contains conflicting bytes for ${path}; refusing to publish completion`);
        }
      }
      await sink.put(path, bytes);
    }
    // Mirror the published artifacts locally for directory-export parity.
    await writeFile(join(this.dir, CHECKSUMS), checksumsText, "utf8");
    await writeJson(join(this.dir, COMMIT), commit);
    this.finalized = true;
    return { files: payload.map(([path]) => path), digest: commit.digest };
  }
}

export class RunBundleReader {
  private constructor(readonly dir: string) {}

  static async open(dir: string): Promise<RunBundleReader> {
    const info = await stat(dir).catch(() => undefined);
    if (!info?.isDirectory()) throw new BundleError(`Run bundle not found: ${dir}`);
    const reader = new RunBundleReader(dir);
    await reader.manifest();
    return reader;
  }

  async manifest(): Promise<RunManifest> {
    return readJson<RunManifest>(join(this.dir, MANIFEST));
  }

  async suite(): Promise<SuiteSpec> {
    return readJson<SuiteSpec>(join(this.dir, SUITE));
  }

  async summary(): Promise<RunSummary> {
    return readJson<RunSummary>(join(this.dir, SUMMARY));
  }

  async qualificationSummary(): Promise<QualificationSummary | undefined> {
    return readJson<QualificationSummary>(join(this.dir, QUALIFICATION)).catch(() => undefined);
  }

  async commitMarker(): Promise<BundleCommitMarker | undefined> {
    return readJson<BundleCommitMarker>(join(this.dir, COMMIT)).catch(() => undefined);
  }

  async trials(): Promise<TrialResult[]> {
    const text = await readFile(join(this.dir, TRIALS), "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line, index) => {
        try {
          return JSON.parse(line) as TrialResult;
        } catch (error) {
          throw new BundleError(`Invalid trial line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
  }

  async trajectory(taskId: string, trial: number): Promise<AtifTrajectory | undefined> {
    return readJson<AtifTrajectory>(join(this.dir, trajectoryFileName(taskId, trial))).catch(() => undefined);
  }

  /**
   * Legacy-compatible verification: validates checksums when present.
   * Bundles finalized before EVL-19 (no commit marker) still verify/read.
   */
  async verify(): Promise<{ ok: true; files: number }> {
    const checksums = await readFile(join(this.dir, CHECKSUMS), "utf8").catch(() => "");
    if (!checksums.trim()) throw new BundleError("Bundle is missing checksums.sha256");
    let files = 0;
    for (const line of checksums.split("\n").filter((entry) => entry.trim())) {
      const match = /^([a-f0-9]{64})\s{2}(.+)$/.exec(line);
      if (!match) throw new BundleError(`Malformed checksum line: ${line}`);
      const [, expected, file] = match;
      if (!file || file.includes("..") || file.startsWith("/")) throw new BundleError(`Unsafe bundle path: ${file}`);
      const bytes = await readFile(join(this.dir, file)).catch(() => {
        throw new BundleError(`Missing bundle file: ${file}`);
      });
      if (sha256(bytes!) !== expected) throw new BundleError(`Checksum mismatch: ${file}`);
      files += 1;
    }
    const commit = await this.commitMarker();
    if (commit) this.verifyCommit(commit, checksums);
    return { ok: true, files };
  }

  /** Strict release-evidence verification: commit marker required and bound. */
  async verifyCommitted(): Promise<{ ok: true; digest: string; files: number }> {
    const checksums = await readFile(join(this.dir, CHECKSUMS), "utf8").catch(() => {
      throw new BundleError("Bundle is missing checksums.sha256");
    });
    const commit = await this.commitMarker();
    if (!commit) throw new BundleError("Bundle has no commit marker; it cannot serve as release evidence");
    const { files } = await this.verify();
    this.verifyCommit(commit, checksums);
    return { ok: true, digest: commit.digest, files };
  }

  private verifyCommit(commit: BundleCommitMarker, checksumsText: string): void {
    const expectedDigest = sha256(Buffer.from(checksumsText.endsWith("\n") ? checksumsText : `${checksumsText}\n`, "utf8"));
    if (commit.digest !== expectedDigest) {
      throw new BundleError("Commit marker digest does not match checksums.sha256");
    }
    const listed = checksumsText.split("\n").filter((line) => line.trim()).map((line) => line.split(/\s{2,}/)[1]);
    const markerFiles = commit.files.filter((file) => file !== COMMIT);
    const expectedFiles = [...listed, CHECKSUMS];
    if (JSON.stringify([...markerFiles].sort()) !== JSON.stringify([...expectedFiles].sort())) {
      throw new BundleError("Commit marker file list does not match checksums.sha256");
    }
  }

  static schemaVersion = BUNDLE_SCHEMA_VERSION;
}
