import { LocalArtifactStore } from "./local.js";
import { S3ArtifactStore } from "./s3.js";
import type { ArtifactStore } from "./types.js";

export * from "./types.js";
export * from "./local.js";
export * from "./s3.js";

export interface CreateArtifactStoreOptions {
  root?: string;
  forceLocal?: boolean;
}

/** Hosted mode activates automatically when EVALS_S3_BUCKET is set. */
export async function createArtifactStore(options: CreateArtifactStoreOptions = {}): Promise<ArtifactStore> {
  if (process.env.EVALS_S3_BUCKET && !options.forceLocal) {
    return new S3ArtifactStore();
  }
  return new LocalArtifactStore(options.root);
}
