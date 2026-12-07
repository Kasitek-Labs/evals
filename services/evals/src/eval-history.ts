import type { Pool } from "pg";
import { getRunDetail } from "./eval-store.js";
import { summarizeRun } from "./eval-summary.js";

export interface EvalJobHistoryEntry {
  runId: string;
  batchId: string;
  status: string;
  k: number;
  createdAt: string;
  cases: number;
  attempts: number;
  passRate: number | null;
  passAtK: number | null;
  passPowerK: number | null;
}

export interface EvalJobHistory {
  total: number;
  jobs: EvalJobHistoryEntry[];
}

interface RunIdentity {
  datasetId: string;
  agentRefId: string;
}

async function identity(pool: Pool, runId: string): Promise<RunIdentity | null> {
  const result = await pool.query(
    `SELECT v.dataset_id, r.agent_ref_id
     FROM evals.eval_runs r
     JOIN evals.eval_dataset_versions v ON v.id=r.dataset_version_id
     WHERE r.id=$1`,
    [runId],
  );
  const row = result.rows[0];
  return row
    ? { datasetId: String(row.dataset_id), agentRefId: String(row.agent_ref_id) }
    : null;
}

/** Recent jobs for the same dataset and agent, including the current job. */
export async function getJobHistory(
  pool: Pool,
  runId: string,
  limit = 10,
): Promise<EvalJobHistory | null> {
  const current = await identity(pool, runId);
  if (!current) return null;
  const bounded = Math.max(1, Math.min(50, Math.trunc(limit)));
  const total = await pool.query(
    `SELECT count(*)::int AS count
     FROM evals.eval_runs r
     JOIN evals.eval_dataset_versions v ON v.id=r.dataset_version_id
     WHERE v.dataset_id=$1 AND r.agent_ref_id=$2`,
    [current.datasetId, current.agentRefId],
  );
  const recent = await pool.query(
    `SELECT r.id
     FROM evals.eval_runs r
     JOIN evals.eval_dataset_versions v ON v.id=r.dataset_version_id
     WHERE v.dataset_id=$1 AND r.agent_ref_id=$2
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT $3`,
    [current.datasetId, current.agentRefId, bounded],
  );
  const jobs: EvalJobHistoryEntry[] = [];
  for (const row of recent.rows) {
    const detail = await getRunDetail(pool, String(row.id));
    if (!detail) continue;
    const summary = summarizeRun(detail);
    jobs.push({
      runId: detail.id,
      batchId: detail.batchId,
      status: detail.status,
      k: detail.k,
      createdAt: detail.createdAt,
      cases: summary.cases,
      attempts: summary.attempts,
      passRate: summary.passRate,
      passAtK: summary.passAtK,
      passPowerK: summary.passPowerK,
    });
  }
  return { total: Number(total.rows[0]?.count ?? 0), jobs };
}
