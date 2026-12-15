import { LocalArtifactStore } from "./local.js";
import { S3ArtifactStore, type S3ArtifactStoreOptions } from "./s3.js";
import type { ArtifactStore } from "./types.js";

export * from "./types.js";
export * from "./local.js";
export * from "./s3.js";

export interface CreateArtifactStoreOptions {
  root?: string;
  forceLocal?: boolean;
  /**
   * Explicit bucket selected by the host. `undefined` preserves the legacy
   * environment fallback; `null` or an empty string forces local storage.
   */
  bucket?: string | null;
  s3?: S3ArtifactStoreOptions;
}

/** Hosted mode activates when EVALS_S3_BUCKET is set or a host supplies `bucket`. */
export async function createArtifactStore(options: CreateArtifactStoreOptions = {}): Promise<ArtifactStore> {
  const bucket = options.bucket === undefined ? process.env.EVALS_S3_BUCKET : (options.bucket ?? undefined);
  if (bucket && !options.forceLocal) {
    return new S3ArtifactStore({ ...options.s3, bucket });
  }
  return new LocalArtifactStore(options.root);
}
