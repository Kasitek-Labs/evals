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

  lastCursor(attemptId: string): TrialProgressCursor | null {
    return this.leases.get(attemptId)?.lastCursor ?? null;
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

// ---------------------------------------------------------------------------
// Remote worker contract (EVL-24)
// ---------------------------------------------------------------------------

/** Opaque assignment reference: no plan payloads, secrets or host config cross the wire. */
export interface WorkerSubmitInput {
  attemptId: string;
  planId: string;
  runId: string;
  key: TrialKey;
  attempt: number;
}

export interface WorkerTransport {
  submit(input: WorkerSubmitInput): Promise<WorkerAssignment>;
  fetchResult(attemptId: string): Promise<{ receipt: CompletionReceipt; trial: TrialResult } | null>;
  progress(attemptId: string): Promise<TrialProgressCursor | null>;
}

export class UncertainOutcomeError extends Error {
  readonly code = "UNCERTAIN_OUTCOME";
  constructor(readonly attemptId: string) {
    super(`outcome uncertain for ${attemptId}: execution may have happened but no receipt was recorded; refusing automatic re-execution`);
    this.name = "UncertainOutcomeError";
  }
}

/**
 * Reference remote worker: resolves assignments by opaque planId against
 * its own plan registry, executes with leased steps, and finalizes through
 * the fencing registry. An executed-but-unfinalized trial is retained so
 * recovery finalizes the stored result instead of invoking the target again.
 */
export class LocalRemoteWorker implements WorkerTransport {
  readonly leases = new LeaseRegistry();
  private readonly plans: Map<string, FrozenPlan>;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly executedTrials = new Map<string, TrialResult>();
  /** Test/driver hook invoked immediately before finalize. */
  beforeFinalize: (() => void) | undefined;

  constructor(
    private readonly host: TrialHost,
    plans: FrozenPlan[],
    leases?: LeaseRegistry,
  ) {
    this.plans = new Map(plans.map((plan) => [plan.planId, plan]));
    if (leases) this.leases = leases;
  }

  async submit(input: WorkerSubmitInput): Promise<WorkerAssignment> {
    const plan = this.plans.get(input.planId);
    if (!plan) throw new Error(`unknown plan ${input.planId}`);
    const assignment = this.leases.claim({
      planId: input.planId,
      runId: input.runId,
      key: input.key,
      attempt: input.attempt,
    });
    const existing = this.leases.get(assignment.attemptId);
    if (existing?.receipt) return assignment;
    const running = this.inFlight.get(assignment.attemptId);
    if (running) return assignment;
    const execution = this.execute(plan, assignment);
    this.inFlight.set(assignment.attemptId, execution);
    try {
      await execution;
    } finally {
      this.inFlight.delete(assignment.attemptId);
    }
    return assignment;
  }

  private async execute(plan: FrozenPlan, assignment: WorkerAssignment): Promise<void> {
    let trial = this.executedTrials.get(assignment.attemptId);
    if (!trial) {
      trial = await executeTrial(plan, assignment.key, {
        ...this.host,
        onProgress: (event) => {
          try {
            this.leases.recordProgress(assignment.attemptId, assignment.leaseEpoch, event.type);
          } catch {
            // Lease moved on while executing; finalize will fence below.
          }
          this.host.onProgress?.(event);
        },
      });
      this.executedTrials.set(assignment.attemptId, trial);
    }
    this.beforeFinalize?.();
    this.leases.finalize(assignment.attemptId, assignment.leaseEpoch, trial);
  }

  async fetchResult(attemptId: string): Promise<{ receipt: CompletionReceipt; trial: TrialResult } | null> {
    const record = this.leases.get(attemptId);
    if (!record?.receipt || !record.trial) return null;
    return { receipt: record.receipt, trial: record.trial };
  }

  async progress(attemptId: string): Promise<TrialProgressCursor | null> {
    return this.leases.lastCursor(attemptId);
  }
}

export interface RemoteWorkerAdapterOptions {
  transport: WorkerTransport;
  runId: string;
  maxSubmitAttempts?: number;
  submitBackoffMs?: number;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Client-side remote adapter: submits opaque assignments with bounded
 * retries (same attempt ID, so retries are dedupe-safe), then polls for the
 * completion receipt. A poll timeout triggers ONE recovery submit of the
 * same attempt; if no receipt is recorded the outcome is reported as
 * uncertain instead of automatically re-executing a possibly-applied effect.
 */
export class RemoteWorkerAdapter {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxSubmitAttempts: number;
  private readonly submitBackoffMs: number;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;

  constructor(private readonly options: RemoteWorkerAdapterOptions) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxSubmitAttempts = options.maxSubmitAttempts ?? 3;
    this.submitBackoffMs = options.submitBackoffMs ?? 25;
    this.pollIntervalMs = options.pollIntervalMs ?? 25;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 10_000;
  }

  async executeAssignment(input: {
    planId: string;
    key: TrialKey;
    attempt?: number;
    signal?: AbortSignal;
  }): Promise<WorkerExecutionOutcome> {
    const attemptId = trialAttemptId(input.planId, input.key, input.attempt ?? 1);
    // Duplicate delivery of a completed attempt: return the stored receipt
    // without submitting (and therefore without invoking the target again).
    const prior = await this.options.transport.fetchResult(attemptId).catch(() => null);
    if (prior) {
      return { receipt: { ...prior.receipt, duplicate: true }, trial: prior.trial, duplicate: true };
    }
    const submitInput: WorkerSubmitInput = {
      attemptId,
      planId: input.planId,
      runId: this.options.runId,
      key: input.key,
      attempt: input.attempt ?? 1,
    };
    let lastError: unknown;
    for (let submitAttempt = 1; submitAttempt <= this.maxSubmitAttempts; submitAttempt += 1) {
      this.throwIfAborted(input.signal);
      try {
        await this.options.transport.submit(submitInput);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (error instanceof LeaseFencedError) break;
        if (submitAttempt < this.maxSubmitAttempts) {
          await this.sleep(this.submitBackoffMs * submitAttempt);
        }
      }
    }
    if (lastError && !(lastError instanceof LeaseFencedError)) {
      // Submission may have executed remotely with the response lost. If the
      // worker is reachable but never records a receipt, the outcome is
      // uncertain: surface that instead of re-executing a possibly-applied
      // effect. If the worker itself is unreachable, surface its error.
      let recovered: Awaited<ReturnType<WorkerTransport["fetchResult"]>> = null;
      try {
        recovered = await this.options.transport.fetchResult(attemptId);
      } catch {
        throw lastError;
      }
      if (!recovered) {
        try {
          await this.options.transport.submit(submitInput);
        } catch {
          // fall through to uncertain outcome below
        }
        recovered = await this.options.transport.fetchResult(attemptId).catch(() => null);
      }
      if (!recovered) throw new UncertainOutcomeError(attemptId);
    }
    const deadline = Date.now() + this.pollTimeoutMs;
    for (;;) {
      this.throwIfAborted(input.signal);
      const found = await this.options.transport.fetchResult(attemptId).catch(() => null);
      if (found) {
        return { receipt: found.receipt, trial: found.trial, duplicate: found.receipt.duplicate };
      }
      if (Date.now() >= deadline) break;
      await this.sleep(this.pollIntervalMs);
    }
    // Recovery: one dedupe-safe resubmit of the same attempt (the remote
    // finalizes its stored trial without invoking the target again).
    try {
      await this.options.transport.submit(submitInput);
    } catch {
      // fall through to uncertain outcome below
    }
    const recovered = await this.options.transport.fetchResult(attemptId).catch(() => null);
    if (recovered) {
      return { receipt: recovered.receipt, trial: recovered.trial, duplicate: recovered.receipt.duplicate };
    }
    throw new UncertainOutcomeError(attemptId);
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      const error = new Error("remote worker assignment cancelled");
      error.name = "AbortError";
      throw error;
    }
  }
}
