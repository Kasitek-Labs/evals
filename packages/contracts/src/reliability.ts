import type { FailureCategory } from "./index.js";

/** Distribution of observed values across independent trials (retries excluded). */
export interface DistributionStats {
  observedTrials: number;
  mean: number;
  /** Population variance over observed trials. */
  variance: number;
  stdDev: number;
  min: number;
  max: number;
  p50: number;
  p95: number;
}

/**
 * Repeated-trial reliability summary. A retry of the same logical trial never
 * increases independentTrials; unknown cost/token/call metrics are omitted
 * rather than treated as zero.
 */
export interface ReliabilitySummary {
  independentTrials: number;
  passed: number;
  failed: number;
  passRate: number;
  /** True when independent trials contain both passing and failing results. */
  flaky: boolean;
  failureDistribution: Partial<Record<FailureCategory, number>>;
  latencyMs: DistributionStats;
  costUsd?: DistributionStats;
  totalTokens?: DistributionStats;
  modelCalls?: DistributionStats;
}
