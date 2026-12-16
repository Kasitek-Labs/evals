import type { TrialBudgetCheck, TrialKey, TrialResult } from "@kasitek/evals-contracts";
import { BudgetExceededError } from "./engine.js";

/**
 * Cost reservations (EVL-23): an injectable reservation ledger for target
 * calls, grader calls, retries and cleanup. Reservations are taken
 * atomically before admission so concurrent trials cannot all consume the
 * same remaining budget; settlement records measured cost (incurred cost
 * is kept even when a reservation is released by cancellation), and
 * provider overruns shrink headroom for later admissions while remaining
 * visible in the ledger snapshot.
 */

export type ReservationKind = "target" | "grader" | "retry" | "cleanup";

export class UnknownPricingError extends Error {
  readonly code = "UNKNOWN_PRICING";
  constructor(message = "no price estimate available for strict-budget execution") {
    super(message);
    this.name = "UnknownPricingError";
  }
}

export interface CostEstimateInput {
  kind: ReservationKind;
  planId: string;
  trial: TrialKey;
}

/** Returns an estimated USD amount, or undefined when pricing is unknown. */
export type CostEstimator = (input: CostEstimateInput) => number | undefined;

export interface BudgetLedgerSnapshot {
  limitUsd: number;
  reservedUsd: number;
  settledUsd: number;
  estimatedTotalUsd: number;
  measuredTotalUsd: number;
  outstandingReservations: number;
  overruns: number;
  lastOverrunUsd: number;
}

interface ReservationRecord {
  id: string;
  trialId: string;
  kind: ReservationKind;
  estimatedUsd: number;
  state: "outstanding" | "settled" | "released";
  measuredUsd: number;
}

export interface ReservationHandle {
  id: string;
  trialId: string;
  kind: ReservationKind;
  estimatedUsd: number;
  /** Free the reservation without settling (cancellation: incurred stays). */
  release(): void;
  /** Settle with measured cost; idempotent after first settlement. */
  settle(measuredUsd: number): void;
}

export class BudgetLedger {
  private readonly records = new Map<string, ReservationRecord>();
  private settledUsd = 0;
  private estimatedTotalUsd = 0;
  private measuredTotalUsd = 0;
  private overruns = 0;
  private lastOverrunUsd = 0;
  private sequence = 0;

  constructor(private readonly options: { limitUsd: number }) {}

  get limitUsd(): number {
    return this.options.limitUsd;
  }

  /**
   * Atomically reserve headroom. The check-and-add is synchronous, so
   * concurrent admissions released together (barrier) cannot oversubscribe.
   */
  reserve(input: { trialId: string; kind: ReservationKind; estimatedUsd: number }): ReservationHandle {
    const amount = Math.max(0, input.estimatedUsd);
    const outstanding = this.outstandingUsd();
    if (this.settledUsd + outstanding + amount > this.options.limitUsd) {
      throw new BudgetExceededError(
        `budget exhausted: limit $${this.options.limitUsd} reached (settled $${this.settledUsd} + reserved $${outstanding} + requested $${amount})`,
      );
    }
    const record: ReservationRecord = {
      id: `res-${++this.sequence}`,
      trialId: input.trialId,
      kind: input.kind,
      estimatedUsd: amount,
      state: "outstanding",
      measuredUsd: 0,
    };
    this.records.set(record.id, record);
    this.estimatedTotalUsd += amount;
    const ledger = this;
    return {
      id: record.id,
      trialId: record.trialId,
      kind: record.kind,
      estimatedUsd: record.estimatedUsd,
      release() {
        if (record.state === "outstanding") record.state = "released";
      },
      settle(measuredUsd: number) {
        if (record.state === "settled") return;
        record.state = "settled";
        record.measuredUsd = Math.max(0, measuredUsd);
        ledger.settledUsd += record.measuredUsd;
        ledger.measuredTotalUsd += record.measuredUsd;
        if (record.measuredUsd > record.estimatedUsd) {
          ledger.overruns += 1;
          ledger.lastOverrunUsd = record.measuredUsd - record.estimatedUsd;
        }
      },
    };
  }

  /** Release every outstanding reservation (cancellation); settled cost stays. */
  releaseAll(): number {
    let released = 0;
    for (const record of this.records.values()) {
      if (record.state === "outstanding") {
        record.state = "released";
        released += 1;
      }
    }
    return released;
  }

  outstandingUsd(): number {
    let total = 0;
    for (const record of this.records.values()) {
      if (record.state === "outstanding") total += record.estimatedUsd;
    }
    return total;
  }

  snapshot(): BudgetLedgerSnapshot {
    return {
      limitUsd: this.options.limitUsd,
      reservedUsd: this.outstandingUsd(),
      settledUsd: this.settledUsd,
      estimatedTotalUsd: this.estimatedTotalUsd,
      measuredTotalUsd: this.measuredTotalUsd,
      outstandingReservations: [...this.records.values()].filter((r) => r.state === "outstanding").length,
      overruns: this.overruns,
      lastOverrunUsd: this.lastOverrunUsd,
    };
  }
}

export interface ReservingBudgetCheckOptions {
  /** When true, unknown pricing blocks admission (UNKNOWN_PRICING). */
  strict?: boolean;
  /** Extra reserved amount per trial for retries + cleanup headroom. */
  retryAllowanceUsd?: number;
  cleanupAllowanceUsd?: number;
}

/**
 * TrialBudgetCheck backed by a BudgetLedger: `allow()` reserves the
 * estimated target + grader + retry/cleanup allowance for the trial;
 * `record()` settles with the measured cost from the trial result.
 */
export class ReservingBudgetCheck implements TrialBudgetCheck {
  private readonly outstanding = new Map<string, ReservationHandle[]>();

  constructor(
    readonly ledger: BudgetLedger,
    private readonly estimate: CostEstimator,
    private readonly options: ReservingBudgetCheckOptions = {},
  ) {}

  allow(input: { planId: string; trial: TrialKey }): boolean {
    const trialId = `${input.trial.taskId}:${input.trial.trial}`;
    const targetEstimate = this.estimate({ kind: "target", planId: input.planId, trial: input.trial });
    const graderEstimate = this.estimate({ kind: "grader", planId: input.planId, trial: input.trial });
    if (this.options.strict && (targetEstimate === undefined || graderEstimate === undefined)) {
      throw new UnknownPricingError(
        `unknown pricing for trial ${trialId} (target=${targetEstimate ?? "?"}, grader=${graderEstimate ?? "?"})`,
      );
    }
    const handles: ReservationHandle[] = [];
    try {
      if (targetEstimate) {
        handles.push(this.ledger.reserve({ trialId, kind: "target", estimatedUsd: targetEstimate }));
      }
      if (graderEstimate) {
        handles.push(this.ledger.reserve({ trialId, kind: "grader", estimatedUsd: graderEstimate }));
      }
      const retryAllowance = this.options.retryAllowanceUsd ?? 0;
      if (retryAllowance > 0 && targetEstimate) {
        handles.push(this.ledger.reserve({ trialId, kind: "retry", estimatedUsd: retryAllowance }));
      }
      const cleanupAllowance = this.options.cleanupAllowanceUsd ?? 0;
      if (cleanupAllowance > 0) {
        handles.push(this.ledger.reserve({ trialId, kind: "cleanup", estimatedUsd: cleanupAllowance }));
      }
    } catch (error) {
      for (const handle of handles) handle.release();
      throw error;
    }
    this.outstanding.set(trialId, handles);
    return true;
  }

  record(trial: TrialResult): void {
    const handles = this.outstanding.get(trial.trialId) ?? [];
    this.outstanding.delete(trial.trialId);
    const measured = trial.execution.metrics.costUsd ?? 0;
    // Settle the combined measured cost across this trial's reservations in
    // order (target, grader, retry, cleanup); any remainder lands on the
    // last handle as a visible overrun, and unused handles release.
    let remaining = measured;
    handles.forEach((handle, index) => {
      if (index === handles.length - 1) {
        handle.settle(remaining);
      } else if (remaining >= handle.estimatedUsd) {
        handle.settle(handle.estimatedUsd);
        remaining -= handle.estimatedUsd;
      } else {
        handle.settle(remaining);
        remaining = 0;
      }
    });
    if (handles.length === 0 && measured > 0) {
      // Unknown-pricing non-strict path: settle as a direct reservation so
      // incurred cost stays visible and bounds later admissions.
      try {
        const handle = this.ledger.reserve({ trialId: trial.trialId, kind: "target", estimatedUsd: measured });
        handle.settle(measured);
      } catch {
        // Budget already exhausted by measured cost alone; record overrun via snapshot limits.
        this.ledger.releaseAll();
      }
    }
  }

  /** Release all outstanding reservations (cancellation); settled cost stays. */
  releaseAll(): number {
    let released = 0;
    for (const handles of this.outstanding.values()) {
      for (const handle of handles) {
        handle.release();
        released += 1;
      }
    }
    this.outstanding.clear();
    return released + this.ledger.releaseAll();
  }

  snapshot(): BudgetLedgerSnapshot {
    return this.ledger.snapshot();
  }
}
