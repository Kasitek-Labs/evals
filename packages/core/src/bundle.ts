import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  BUNDLE_SCHEMA_VERSION,
  isAtifTrajectory,
  type AtifTrajectory,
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
const TRAJECTORIES_DIR = "trajectories";

export function trajectoryFileName(taskId: string, trial: number): string {
  const safeTask = taskId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "task";
  return `${TRAJECTORIES_DIR}/${safeTask}-trial-${trial}.trajectory.json`;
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
    if (entry.name === CHECKSUMS) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path, base)));
    else if (entry.isFile()) out.push(relative(base, path).split(sep).join("/"));
  }
  return out.sort();
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface RunBundleCreateOptions {
  dir: string;
  manifest: RunManifest;
  suite: SuiteSpec;
}

export class RunBundleWriter {
  private constructor(
    readonly dir: string,
    readonly manifest: RunManifest,
    readonly suite: SuiteSpec,
  ) {}

  static async create(options: RunBundleCreateOptions): Promise<RunBundleWriter> {
    await mkdir(options.dir, { recursive: true });
    const writer = new RunBundleWriter(options.dir, options.manifest, options.suite);
    await writeJson(join(options.dir, MANIFEST), options.manifest);
    await writeJson(join(options.dir, SUITE), options.suite);
    return writer;
  }

  async appendTrial(trial: TrialResult): Promise<void> {
    await appendFile(join(this.dir, TRIALS), `${JSON.stringify(trial)}\n`, "utf8");
    if (isAtifTrajectory(trial.execution.trajectory)) {
      const targetPath = join(this.dir, trajectoryFileName(trial.taskId, trial.trial));
      await mkdir(join(this.dir, TRAJECTORIES_DIR), { recursive: true });
      await writeJson(targetPath, trial.execution.trajectory);
    }
  }

  async writeSummary(summary: RunSummary): Promise<void> {
    await writeJson(join(this.dir, SUMMARY), summary);
    await this.manifestWriteComplete(summary);
  }

  private async manifestWriteComplete(summary: RunSummary): Promise<void> {
    const manifest: RunManifest = { ...this.manifest, completedAt: summary.completedAt };
    await writeJson(join(this.dir, MANIFEST), manifest);
  }

  async finalize(): Promise<string[]> {
    const files = await walk(this.dir);
    const lines: string[] = [];
    for (const file of files) {
      const bytes = await readFile(join(this.dir, file));
      lines.push(`${sha256(bytes)}  ${file}`);
    }
    await writeFile(join(this.dir, CHECKSUMS), `${lines.join("\n")}\n`, "utf8");
    return [...files, CHECKSUMS];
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

  async verify(): Promise<{ ok: true; files: number }> {
    const checksums = await readFile(join(this.dir, CHECKSUMS), "utf8").catch(() => "");
    if (!checksums.trim()) throw new BundleError("Bundle is missing checksums.sha256");
    let files = 0;
    for (const line of checksums.split("\n").filter((entry) => entry.trim())) {
      const match = /^([a-f0-9]{64})\s{2}(.+)$/.exec(line);
      if (!match) throw new BundleError(`Malformed checksum line: ${line}`);
      const [, expected, file] = match;
      if (!file || file.includes("..") || file.startsWith("/")) throw new BundleError(`Unsafe bundle path: ${file}`);
      const bytes = await readFile(join(this.dir, file)).catch(() => undefined);
      if (!bytes) throw new BundleError(`Missing bundle file: ${file}`);
      if (sha256(bytes) !== expected) throw new BundleError(`Checksum mismatch: ${file}`);
      files += 1;
    }
    return { ok: true, files };
  }

  static schemaVersion = BUNDLE_SCHEMA_VERSION;
}
