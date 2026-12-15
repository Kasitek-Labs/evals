import { PostgresEvalStore } from "./postgres.js";
import { SqliteEvalStore } from "./sqlite.js";
import type { EvalStore } from "./types.js";

export * from "./types.js";
export * from "./sqlite.js";
export * from "./postgres.js";

export interface CreateEvalStoreOptions {
  path?: string;
  forceLocal?: boolean;
  /**
   * Explicit database URL selected by the host. `undefined` preserves the
   * legacy environment fallback; `null` or an empty string disables hosted
   * selection and forces local SQLite.
   */
  databaseUrl?: string | null;
}

/**
 * Hosted mode activates when EVALS_DATABASE_URL or DATABASE_URL is set, or
 * when a host supplies `databaseUrl` explicitly. Local mode stays
 * dependency-free with node:sqlite.
 */
export async function createEvalStore(options: CreateEvalStoreOptions = {}): Promise<EvalStore> {
  const databaseUrl = options.databaseUrl === undefined
    ? (process.env.EVALS_DATABASE_URL ?? process.env.DATABASE_URL)
    : (options.databaseUrl ?? undefined);
  if (databaseUrl && !options.forceLocal) {
    const store = new PostgresEvalStore({ connectionString: databaseUrl });
    await store.init();
    return store;
  }
  const store = new SqliteEvalStore({ path: options.path });
  await store.init();
  return store;
}
