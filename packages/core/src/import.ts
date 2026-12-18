import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { StoredRunRecord } from "@kasitek/evals-contracts";
import { RunBundleReader } from "./bundle.js";
import { suiteHash } from "./provenance.js";
import type { EvalStore } from "./store/types.js";

export interface ImportOptions {
  store: EvalStore;
  root?: string;
}

export async function importBundle(store: EvalStore, bundleDir: string): Promise<StoredRunRecord> {
  const reader = await RunBundleReader.open(bundleDir);
  const manifest = await reader.manifest();
  const suite = await reader.suite();
  const summary = await reader.summary();
  const hash = suiteHash(suite);
  await store.init();
  await store.saveSuiteSnapshot({
    suiteHash: hash,
    suiteId: suite.id,
    title: suite.title,
    suiteKind: suite.suiteKind,
    taskCount: suite.tasks.length,
    spec: suite,
    createdAt: manifest.startedAt,
  });
  const record: StoredRunRecord = {
    runId: manifest.runId,
    ...(manifest.runtime?.agent?.profileId ?? manifest.control?.profileId
      ? { profileId: manifest.runtime?.agent?.profileId ?? manifest.control?.profileId }
      : {}),
    suiteId: suite.id,
    suiteHash: hash,
    targetId: manifest.target.id,
    targetAdapter: manifest.target.adapter,
    status: summary.status,
    startedAt: manifest.startedAt,
    completedAt: summary.completedAt,
    manifest: { ...manifest, suiteHash: hash, evaluatorVersion: "0.2.0" },
    summary,
    artifactPrefix: bundleDir,
  };
  await store.saveRun(record);
  for (const trial of await reader.trials()) {
    await store.saveTrial(trial);
  }
  await store.finalizeRun(manifest.runId, summary);
  return record;
}

export async function importBundles(options: ImportOptions): Promise<{ imported: number; skipped: number }> {
  const root = options.root ?? join(process.cwd(), "results");
  let imported = 0;
  let skipped = 0;
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    try {
      await importBundle(options.store, join(root, entry.name));
      imported += 1;
    } catch {
      skipped += 1;
    }
  }
  return { imported, skipped };
}
