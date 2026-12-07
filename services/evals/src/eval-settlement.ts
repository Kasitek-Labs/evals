import type { Pool } from "pg";
import type { EvalsConfig } from "./config.js";
import { writeRunArtifacts } from "./eval-artifacts.js";
import { finishRunIfDone, getRunDetail, recoverStuckRuns } from "./eval-store.js";

/** Export a terminal run once no trial is still pending or running. */
export async function settleRunArtifacts(
  config: EvalsConfig,
  pool: Pool,
  runId: string,
): Promise<void> {
  let detail = await getRunDetail(pool, runId);
  if (!detail) return;
  if (detail.attempts.some((attempt) =>
    attempt.status === "pending" || attempt.status === "running")) return;
  if (!["completed", "failed", "cancelled"].includes(detail.status)) {
    if (!await finishRunIfDone(pool, runId)) return;
    detail = await getRunDetail(pool, runId);
    if (!detail || !["completed", "failed", "cancelled"].includes(detail.status)) return;
  }
  try {
    await writeRunArtifacts(config, pool, runId);
  } catch (error) {
    console.error(`eval artifacts failed for ${runId}`, error);
  }
}

/** Finalize runs left open by a crash and export their partial evidence. */
export async function recoverAndExport(
  config: EvalsConfig,
  pool: Pool,
): Promise<string[]> {
  const ids = await recoverStuckRuns(pool);
  for (const id of ids) {
    await settleRunArtifacts(config, pool, id);
  }
  return ids;
}
