import { createHash } from "node:crypto";
import type { DatasetRecord, JsonObject } from "@kasitek/evals-contracts";
import type { ArtifactStore } from "./artifacts/types.js";
import type { EvalStore } from "./store/types.js";

export interface RegisterDatasetInput {
  name: string;
  version: string;
  format: DatasetRecord["format"];
  content: string | Uint8Array;
  filename?: string;
  rowCount?: number;
  metadata?: JsonObject;
  now?: string;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "dataset";
}

function countRows(content: string, format: DatasetRecord["format"]): number {
  if (format !== "jsonl") return 1;
  return content.split(/\r?\n/).filter((line) => line.trim()).length;
}

/**
 * Immutable, content-addressed dataset registration. The same payload gets the
 * same content hash and artifact key; a changed payload gets a new id.
 */
export async function registerDataset(
  store: EvalStore,
  artifacts: ArtifactStore,
  input: RegisterDatasetInput,
): Promise<DatasetRecord> {
  const bytes = typeof input.content === "string" ? Buffer.from(input.content, "utf8") : Buffer.from(input.content);
  const contentHash = createHash("sha256").update(bytes).digest("hex");
  const filename = input.filename ?? (input.format === "jsonl" ? "data.jsonl" : input.format === "yaml" ? "data.yaml" : "data");
  const key = `datasets/${slug(input.name)}/${contentHash}/${filename}`;
  const stored = await artifacts.put(key, bytes);
  const record: DatasetRecord = {
    id: `${slug(input.name)}@${input.version}#${contentHash.slice(0, 12)}`,
    name: input.name,
    version: input.version,
    contentHash,
    artifactUri: stored.uri,
    format: input.format,
    rowCount: input.rowCount ?? countRows(typeof input.content === "string" ? input.content : "", input.format),
    sizeBytes: bytes.byteLength,
    ...(input.metadata ? { metadata: input.metadata } : {}),
    createdAt: input.now ?? new Date().toISOString(),
  };
  await store.saveDataset(record);
  return record;
}
