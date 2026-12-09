import { PostgresEvalStore } from "./postgres.js";
import { SqliteEvalStore } from "./sqlite.js";
import type { EvalStore } from "./types.js";

export * from "./types.js";
export * from "./sqlite.js";
export * from "./postgres.js";

export interface CreateEvalStoreOptions {
  path?: string;
  forceLocal?: boolean;
}

/**
 * Hosted mode activates automatically when EVALS_DATABASE_URL or DATABASE_URL
 * is set. Local mode stays dependency-free with node:sqlite.
 */
export async function createEvalStore(options: CreateEvalStoreOptions = {}): Promise<EvalStore> {
  const databaseUrl = process.env.EVALS_DATABASE_URL ?? process.env.DATABASE_URL;
  if (databaseUrl && !options.forceLocal) {
    const store = new PostgresEvalStore({ connectionString: databaseUrl });
    await store.init();
    return store;
  }
  const store = new SqliteEvalStore({ path: options.path });
  await store.init();
  return store;
}
