import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import type { EvalStore } from "../store/types.js";
import type { ArtifactStore } from "../artifacts/types.js";
import { createEvalStore } from "../store/index.js";
import { createArtifactStore } from "../artifacts/index.js";
import type { S3ArtifactStoreOptions } from "../artifacts/s3.js";

/**
 * Standalone host adapter for local CLI / UI / CI usage. All workspace,
 * process, environment and store-selection defaults live here instead of in
 * the embedded engine call graph.
 */
export interface StandaloneHostOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => string;
}

export interface StandalonePaths {
  workspaceRoot: string;
  resultsDir: string;
  runtimeDir: string;
  databasePath: string;
  connectionsFile: string;
  profilesDir: string;
  targetsDir: string;
  suitesDir: string;
}

export interface StandaloneStoreSelection {
  path: string;
  forceLocal: boolean;
  databaseUrl: string | null;
}

export interface StandaloneHost {
  cwd: string;
  env: NodeJS.ProcessEnv;
  paths: StandalonePaths;
  now(): string;
  processMetadata(): { node: string; platform: string };
  gitSha(): string | undefined;
  resultsRoot(override?: string): string;
  storeSelection(options?: { dbPath?: string; noDb?: boolean; forceLocal?: boolean }): StandaloneStoreSelection;
  createStore(options?: { dbPath?: string; noDb?: boolean; forceLocal?: boolean }): Promise<EvalStore>;
  createArtifactStore(options?: { resultsDir?: string; forceLocal?: boolean }): Promise<ArtifactStore>;
  runMetadata(): { environment: { node: string; platform: string }; gitSha?: string; now: () => string };
}

export function standalonePaths(cwd: string, env: NodeJS.ProcessEnv = process.env): StandalonePaths {
  const workspaceRoot = resolve(cwd);
  const runtimeDir = join(workspaceRoot, ".runtime");
  return {
    workspaceRoot,
    resultsDir: resolve(env.EVALS_RESULTS_DIR ?? join(workspaceRoot, "results")),
    runtimeDir,
    databasePath: env.EVALS_DB_PATH ?? join(runtimeDir, "evals.db"),
    connectionsFile: env.EVALS_CONNECTIONS_FILE ?? join(runtimeDir, "connections.json"),
    profilesDir: join(workspaceRoot, "profiles"),
    targetsDir: join(workspaceRoot, "targets"),
    suitesDir: join(workspaceRoot, "suites"),
  };
}

export function createStandaloneHost(options: StandaloneHostOptions = {}): StandaloneHost {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const paths = standalonePaths(cwd, env);
  const now = options.now ?? (() => new Date().toISOString());
  let cachedGitSha: string | undefined | null = null;
  const gitSha = (): string | undefined => {
    if (cachedGitSha !== null) return cachedGitSha ?? undefined;
    try {
      cachedGitSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      cachedGitSha = undefined;
    }
    return cachedGitSha ?? undefined;
  };
  const host: StandaloneHost = {
    cwd,
    env,
    paths,
    now,
    processMetadata: () => ({ node: process.version, platform: process.platform }),
    gitSha,
    resultsRoot: (override?: string) => (override ? resolve(override) : paths.resultsDir),
    storeSelection: (selection = {}) => ({
      path: selection.noDb ? ":memory:" : (selection.dbPath ?? paths.databasePath),
      forceLocal: Boolean(selection.noDb || selection.forceLocal),
      databaseUrl: env.EVALS_DATABASE_URL ?? env.DATABASE_URL ?? null,
    }),
    async createStore(selection = {}) {
      const selected = host.storeSelection(selection);
      return createEvalStore(selected);
    },
    async createArtifactStore(artifactOptions = {}) {
      const bucket = env.EVALS_S3_BUCKET ?? null;
      const s3: S3ArtifactStoreOptions = {
        ...(env.EVALS_S3_PREFIX ? { prefix: env.EVALS_S3_PREFIX } : {}),
        ...(env.EVALS_S3_ENDPOINT ? { endpoint: env.EVALS_S3_ENDPOINT } : {}),
        ...(env.EVALS_S3_REGION ? { region: env.EVALS_S3_REGION } : {}),
        ...(env.EVALS_S3_FORCE_PATH_STYLE ? { forcePathStyle: env.EVALS_S3_FORCE_PATH_STYLE === "true" } : {}),
        ...(env.EVALS_S3_ACCESS_KEY_ID ? { accessKeyId: env.EVALS_S3_ACCESS_KEY_ID } : {}),
        ...(env.EVALS_S3_SECRET_ACCESS_KEY ? { secretAccessKey: env.EVALS_S3_SECRET_ACCESS_KEY } : {}),
        ...(env.EVALS_S3_SESSION_TOKEN ? { sessionToken: env.EVALS_S3_SESSION_TOKEN } : {}),
      };
      return createArtifactStore({
        root: host.resultsRoot(artifactOptions.resultsDir),
        bucket,
        s3,
        ...(artifactOptions.forceLocal ? { forceLocal: true } : {}),
      });
    },
    runMetadata() {
      const sha = host.gitSha();
      return {
        environment: host.processMetadata(),
        ...(sha ? { gitSha: sha } : {}),
        now,
      };
    },
  };
  return host;
}
