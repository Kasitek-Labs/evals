import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { EvalsConfig } from "./config.js";

export interface PrunedEntry {
  path: string;
  bytes: number;
}

export interface PruneResult {
  roots: string[];
  cutoff: string;
  dryRun: boolean;
  deleted: PrunedEntry[];
  bytes: number;
  failed: Array<{ path: string; error: string }>;
}

async function directorySize(root: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(path);
    } else if (entry.isFile()) {
      try {
        total += (await stat(path)).size;
      } catch {
        // A file removed during the walk does not invalidate the rest of the estimate.
      }
    }
  }
  return total;
}

/** Delete job and staging directories older than the retention window. */
export async function pruneArtifacts(
  config: EvalsConfig,
  days: number,
  dryRun = false,
): Promise<PruneResult> {
  if (!Number.isInteger(days) || days < 1 || days > 36_500) {
    throw new Error("Retention days must be an integer between 1 and 36500");
  }
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1_000;
  const cutoff = new Date(cutoffMs).toISOString();
  const roots = [config.jobDir, config.stagingDir];
  const deleted: PrunedEntry[] = [];
  const failed: PruneResult["failed"] = [];
  let bytes = 0;
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(root, entry.name);
      let info;
      try {
        info = await stat(path);
      } catch {
        continue;
      }
      if (info.mtimeMs >= cutoffMs) continue;
      const size = await directorySize(path);
      deleted.push({ path, bytes: size });
      bytes += size;
      if (dryRun) continue;
      try {
        await rm(path, { recursive: true, force: true });
      } catch (error) {
        failed.push({
          path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return {
    roots,
    cutoff,
    dryRun,
    deleted,
    bytes,
    failed,
  };
}
