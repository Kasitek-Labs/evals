import type {
  FrozenPlan,
  TrialHost,
  TrialKey,
  TrialProgressEvent,
  TrialResult,
} from "@kasitek/evals-contracts";
import { executeTrial } from "./engine.js";
import { sha256Json } from "./provenance.js";

/**
 * Retry-safe worker protocol (EVL-22): deterministic attempt IDs, lease
 * epochs that fence expired owners, monotonic progress cursors, cleanup
 * outcomes and completion receipts — with a local adapter over the
 * in-process engine. Identical attempt delivery cannot increment the
 * logical trial count, and a stale lease owner cannot finalize a result.
 */

export interface WorkerAssignment {
  /** Deterministic: `${planId}:${taskId}:${trial}:attempt:${attempt}`. */
  attemptId: string;
  planId: string;
  runId: string;
  key: TrialKey;
  /** 1-based infra attempt number within the trial. */
  attempt: number;
  /** Fencing epoch; increments when a lease is reclaimed after expiry. */
  leaseEpoch: number;
  /** ISO timestamp until which this lease is valid. */
  leaseExpiresAt: string;
}

export interface TrialProgressCursor {
  attemptId: string;
  leaseEpoch: number;
  /** Monotonic sequence within the attempt (starts at 1). */
  sequence: number;
  trialId: string;
  eventType: TrialProgressEvent["type"];
  at: string;
}

export interface CompletionReceipt {
  attemptId: string;
  trialId: string;
  leaseEpoch: number;
  status: "completed" | "failed" | "cancelled";
  /** sha256 of the canonical trial result payload. */
  resultDigest: string;
  cleanup: { status: "ok" | "failed"; failures: string[] };
  finalCursor: TrialProgressCursor | null;
  recordedAt: string;
  /** True when this receipt was returned for a duplicate delivery. */
  duplicate: boolean;
}

export class LeaseFencedError extends Error {
  readonly code = "LEASE_FENCED";
  constructor(attemptId: string, epoch: number, currentEpoch: number) {
    super(`lease fenced for ${attemptId}: epoch ${epoch} is no longer current (current ${currentEpoch})`);
    this.name = "LeaseFencedError";
  }
}

export class AdmissionClosedError extends Error {
  readonly code = "ADMISSIONS_CLOSED";
  constructor() {
    super("worker admissions are closed (cancelled)");
    this.name = "AdmissionClosedError";
  }
}

export function trialAttemptId(planId: string, key: TrialKey, attempt = 1): string {
  return `${planId}:${key.taskId}:${key.trial}:attempt:${attempt}`;
}

interface LeaseRecord {
  assignment: WorkerAssignment;
  completed: boolean;
  receipt: CompletionReceipt | null;
  trial: TrialResult | null;
  progressSequence: number;
  lastCursor: TrialProgressCursor | null;
}

export interface LeaseRegistryOptions {
  leaseTtlMs?: number;
  clock?: () => string;
}

/**
 * In-memory lease registry implementing the fencing/dedupe semantics of the
 * worker protocol. A remote adapter must preserve the same invariants.
 */
export class LeaseRegistry {
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly clock: () => string;
  private readonly leaseTtlMs: number;

  constructor(options: LeaseRegistryOptions = {}) {
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000;
  }

  /**
   * Claim (or re-claim) an attempt. Identical redelivery while the lease is
   * live returns the same epoch; reclaiming after expiry increments it.
   */
  claim(input: { planId: string; runId: string; key: TrialKey; attempt?: number }): WorkerAssignment {
    const attemptId = trialAttemptId(input.planId, input.key, input.attempt ?? 1);
    const now = Date.parse(this.clock());
    const existing = this.leases.get(attemptId);
    if (existing && !existing.completed) {
      const expires = Date.parse(existing.assignment.leaseExpiresAt);
      if (Number.isFinite(expires) && expires > now) return existing.assignment;
      const renewed: WorkerAssignment = {
        ...existing.assignment,
        leaseEpoch: existing.assignment.leaseEpoch + 1,
        leaseExpiresAt: new Date(now + this.leaseTtlMs).toISOString(),
      };
      existing.assignment = renewed;
      return renewed;
    }
    if (existing?.completed) return existing.assignment;
    const assignment: WorkerAssignment = {
      attemptId,
      planId: input.planId,
      runId: input.runId,
      key: input.key,
      attempt: input.attempt ?? 1,
      leaseEpoch: 1,
      leaseExpiresAt: new Date(now + this.leaseTtlMs).toISOString(),
    };
    this.leases.set(attemptId, { assignment, completed: false, receipt: null, trial: null, progressSequence: 0, lastCursor: null });
    return assignment;
  }

  /** Force-expire a lease (lease loss/reassignment in tests and drivers). */
  expire(attemptId: string): void {
    const record = this.leases.get(attemptId);
    if (record && !record.completed) {
      record.assignment = { ...record.assignment, leaseExpiresAt: new Date(0).toISOString() };
    }
  }

  recordProgress(attemptId: string, epoch: number, eventType: TrialProgressEvent["type"]): TrialProgressCursor {
    const record = this.requireCurrent(attemptId, epoch);
    record.progressSequence += 1;
    const cursor: TrialProgressCursor = {
      attemptId,
      leaseEpoch: epoch,
      sequence: record.progressSequence,
      trialId: `${record.assignment.key.taskId}:${record.assignment.key.trial}`,
      eventType,
      at: this.clock(),
    };
    record.lastCursor = cursor;
    return cursor;
  }

  /**
   * Finalize an attempt. Stale epochs are fenced; an identical redelivery
   * returns the stored receipt with `duplicate: true` instead of recording
   * a second logical trial.
   */
  finalize(attemptId: string, epoch: number, trial: TrialResult): CompletionReceipt {
    const record = this.requireCurrent(attemptId, epoch);
    if (record.completed && record.receipt) {
      return { ...record.receipt, duplicate: true };
    }
    const cleanupFailures = trial.execution.cleanupFailures ?? [];
    const receipt: CompletionReceipt = {
      attemptId,
      trialId: trial.trialId,
      leaseEpoch: epoch,
      status: trial.status,
      resultDigest: sha256Json(trial as never),
      cleanup: { status: cleanupFailures.length > 0 ? "failed" : "ok", failures: [...cleanupFailures] },
      finalCursor: record.lastCursor,
      recordedAt: this.clock(),
      duplicate: false,
    };
    record.completed = true;
    record.receipt = receipt;
    record.trial = trial;
    return receipt;
  }

  get(attemptId: string): { assignment: WorkerAssignment; receipt: CompletionReceipt | null; trial: TrialResult | null } | undefined {
    const record = this.leases.get(attemptId);
    if (!record) return undefined;
    return { assignment: record.assignment, receipt: record.receipt, trial: record.trial };
  }

  private requireCurrent(attemptId: string, epoch: number): LeaseRecord {
    const record = this.leases.get(attemptId);
    if (!record) throw new LeaseFencedError(attemptId, epoch, 0);
    if (record.assignment.leaseEpoch !== epoch) {
      throw new LeaseFencedError(attemptId, epoch, record.assignment.leaseEpoch);
    }
    return record;
  }
}

export interface WorkerExecutionOutcome {
  receipt: CompletionReceipt;
  trial: TrialResult;
  /** True when this delivery was a duplicate of an already-finalized attempt. */
  duplicate: boolean;
}

export interface WorkerCancellationSummary {
  started: number;
  completed: number;
  cancelled: number;
  neverStarted: number;
}

/**
 * Local worker adapter over the in-process engine. Cancellation stops new
 * admissions, aborts in-flight signals, and reports started / completed /
 * cancelled / never-started trials separately.
 */
export class LocalWorkerAdapter {
  readonly leases = new LeaseRegistry();
  private readonly controller = new AbortController();
  private closed = false;
  private admitted = 0;
  private completedResults = 0;
  private cancelledResults = 0;
  private readonly seenAttempts = new Set<string>();

  constructor(private readonly host: TrialHost) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  cancel(): void {
    this.closed = true;
    this.controller.abort();
    // EVL-23: cancellation releases unused reserved capacity; settled
    // (incurred) cost remains on the ledger.
    const budget = this.host.budget as { releaseAll?: () => number } | undefined;
    budget?.releaseAll?.();
  }

  async executeAssignment(input: {
    plan: FrozenPlan;
    key: TrialKey;
    attempt?: number;
    signal?: AbortSignal;
  }): Promise<WorkerExecutionOutcome> {
    if (this.closed) throw new AdmissionClosedError();
    const assignment = this.leases.claim({
      planId: input.plan.planId,
      runId: this.host.runId,
      key: input.key,
      attempt: input.attempt ?? 1,
    });
    const existing = this.leases.get(assignment.attemptId);
    if (existing?.receipt && existing.trial) {
      // Identical redelivery: no second execution, stored receipt returned.
      return { receipt: { ...existing.receipt, duplicate: true }, trial: existing.trial, duplicate: true };
    }
    if (!this.seenAttempts.has(assignment.attemptId)) {
      this.seenAttempts.add(assignment.attemptId);
      this.admitted += 1;
    }
    const signal = this.combinedSignal(input.signal);
    const trial = await executeTrial(input.plan, input.key, {
      ...this.host,
      signal,
      onProgress: (event) => {
        this.leases.recordProgress(assignment.attemptId, assignment.leaseEpoch, event.type);
        this.host.onProgress?.(event);
      },
    });
    const receipt = this.leases.finalize(assignment.attemptId, assignment.leaseEpoch, trial);
    if (trial.status === "cancelled") this.cancelledResults += 1;
    else this.completedResults += 1;
    return { receipt, trial, duplicate: receipt.duplicate };
  }

  summary(expectedTrials: number): WorkerCancellationSummary {
    const uniqueStarted = this.seenAttempts.size;
    return {
      started: uniqueStarted,
      completed: this.completedResults,
      cancelled: this.cancelledResults,
      neverStarted: Math.max(0, expectedTrials - uniqueStarted),
    };
  }

  private combinedSignal(external?: AbortSignal): AbortSignal {
    if (!external) return this.controller.signal;
    if (external.aborted || this.controller.signal.aborted) {
      const aborted = new AbortController();
      aborted.abort();
      return aborted.signal;
    }
    const combined = new AbortController();
    const onAbort = () => combined.abort();
    external.addEventListener("abort", onAbort, { once: true });
    this.controller.signal.addEventListener("abort", onAbort, { once: true });
    return combined.signal;
  }
}
