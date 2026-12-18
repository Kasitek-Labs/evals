import type {
  RegressionRecord,
  RegressionTriageEvent,
  RegressionTriageRecord,
  RegressionTriageUpdate,
} from "@kasitek/evals-contracts";
import type { EvalStore } from "./store/types.js";

export type TriageAction = NonNullable<RegressionTriageUpdate["action"]>;

const ACTIONS: readonly TriageAction[] = ["open", "confirm", "resolve", "waive", "reopen", "note", "link_fix"];

function nowIso(): string {
  return new Date().toISOString();
}

function actorFor(actor: string | undefined): string {
  return actor?.trim() || process.env.EVALS_ACTOR?.trim() || "local-owner";
}

function triageEventAction(action: TriageAction): RegressionTriageEvent["action"] {
  switch (action) {
    case "open":
      return "opened";
    case "confirm":
      return "confirmed";
    case "resolve":
      return "resolved";
    case "waive":
      return "waived";
    case "reopen":
      return "reopened";
    case "link_fix":
      return "linked_fix";
    case "note":
      return "note";
  }
}

export function normalizeTriageAction(input: RegressionTriageUpdate): TriageAction {
  if (input.action) {
    if (!ACTIONS.includes(input.action)) throw new Error(`invalid triage action: ${String(input.action)}`);
    return input.action;
  }
  if (input.status === "confirmed") return "confirm";
  if (input.status === "resolved") return "resolve";
  if (input.status === "waived") return "waive";
  if (input.status === "open") return "reopen";
  if (input.linkedFixRunId) return "link_fix";
  return "note";
}

/** Ensure a triage record exists for an existing regression without changing its status. */
export async function ensureRegressionTriage(
  store: EvalStore,
  regressionId: string,
  options: { actor?: string; note?: string; now?: string } = {},
): Promise<{ regression: RegressionRecord; triage: RegressionTriageRecord }> {
  const records = await store.listRegressions({ limit: 1000 });
  const regression = records.find((entry) => entry.id === regressionId);
  if (!regression) throw new Error(`regression not found: ${regressionId}`);
  const existing = await store.getRegressionTriage(regressionId);
  if (existing) return { regression, triage: existing };
  const now = options.now ?? nowIso();
  const triage: RegressionTriageRecord = {
    regressionId,
    ...(regression.owner ? { owner: regression.owner } : {}),
    ...(regression.severity ? { severity: regression.severity } : {}),
    history: [
      {
        at: now,
        actor: actorFor(options.actor),
        action: "opened",
        ...(options.note ? { note: options.note } : regression.note ? { note: regression.note } : {}),
      },
    ],
    reopenedCount: 0,
    updatedAt: now,
  };
  await store.saveRegressionTriage(triage);
  return { regression: { ...regression, history: triage.history, reopenedCount: 0 }, triage };
}

/**
 * Apply a triage transition with validation and an audit history entry.
 * Status transitions: open -> confirmed|waived|resolved, confirmed -> resolved|waived|open,
 * resolved/waived -> open (reopen). Notes/links/fix links can be attached at any time.
 */
export async function triageRegression(
  store: EvalStore,
  regressionId: string,
  update: RegressionTriageUpdate,
  options: { now?: string } = {},
): Promise<{ regression: RegressionRecord; triage: RegressionTriageRecord }> {
  const current = await ensureRegressionTriage(store, regressionId, { actor: update.actor, now: options.now });
  const action = normalizeTriageAction(update);
  const status = current.regression.status;
  if (action === "confirm" && status !== "open") {
    throw new Error(`cannot confirm regression in status ${status}`);
  }
  if (action === "resolve" && status !== "confirmed" && status !== "open") {
    throw new Error(`cannot resolve regression in status ${status}`);
  }
  if (action === "waive" && status === "resolved") {
    throw new Error("cannot waive a resolved regression; reopen it first");
  }
  if (action === "link_fix" && !update.linkedFixRunId && !current.triage.linkedFixRunId) {
    throw new Error("link_fix requires linkedFixRunId");
  }
  if (action === "resolve" && !update.note && !update.linkedFixRunId && !current.triage.linkedFixRunId) {
    // Resolution must carry evidence or a note; do not allow silent closes.
    throw new Error("resolving a regression requires a note or linkedFixRunId");
  }
  const now = options.now ?? nowIso();
  const actor = actorFor(update.actor);
  const actionStatus: RegressionRecord["status"] | undefined =
    action === "confirm" ? "confirmed"
      : action === "resolve" ? "resolved"
        : action === "waive" ? "waived"
          : action === "reopen" || action === "open" ? "open"
            : update.status;
  const nextStatus = actionStatus ?? status;
  const historyAction = triageEventAction(action);
  const history: RegressionTriageEvent[] = [
    ...current.triage.history,
    {
      at: now,
      actor,
      action: historyAction,
      ...(update.note ? { note: update.note } : {}),
      ...(update.linkedFixRunId ? { linkedFixRunId: update.linkedFixRunId } : {}),
    },
  ];
  const triage: RegressionTriageRecord = {
    ...current.triage,
    ...(update.owner !== undefined ? { owner: update.owner } : {}),
    ...(update.severity !== undefined ? { severity: update.severity } : {}),
    ...(update.expected !== undefined ? { expected: update.expected } : {}),
    ...(update.observed !== undefined ? { observed: update.observed } : {}),
    ...(update.firstDivergentStep !== undefined ? { firstDivergentStep: update.firstDivergentStep } : {}),
    ...(update.effectDiff !== undefined ? { effectDiff: update.effectDiff } : {}),
    ...(update.linkedFixRunId !== undefined ? { linkedFixRunId: update.linkedFixRunId } : {}),
    history,
    reopenedCount: current.triage.reopenedCount + (action === "reopen" ? 1 : 0),
    updatedAt: now,
  };
  // `updateRegression` also appends a legacy history entry; persist our richer
  // triage record afterwards so the audit history is not duplicated.
  const regression = await store.updateRegression(regressionId, nextStatus, update.note);
  if (!regression) throw new Error(`regression not found: ${regressionId}`);
  await store.saveRegressionTriage(triage);
  return {
    regression: {
      ...regression,
      ...(triage.owner ? { owner: triage.owner } : {}),
      ...(triage.severity ? { severity: triage.severity } : {}),
      ...(triage.linkedFixRunId ? { linkedFixRunId: triage.linkedFixRunId } : {}),
      history: triage.history,
      reopenedCount: triage.reopenedCount,
    },
    triage,
  };
}

export function openRegressionTriage(
  store: EvalStore,
  regressionId: string,
  update: Omit<RegressionTriageUpdate, "action" | "status"> = {},
): Promise<{ regression: RegressionRecord; triage: RegressionTriageRecord }> {
  return triageRegression(store, regressionId, { ...update, action: "open" });
}

export function confirmRegressionTriage(
  store: EvalStore,
  regressionId: string,
  update: Omit<RegressionTriageUpdate, "action" | "status"> = {},
): Promise<{ regression: RegressionRecord; triage: RegressionTriageRecord }> {
  return triageRegression(store, regressionId, { ...update, action: "confirm" });
}

export function resolveRegressionTriage(
  store: EvalStore,
  regressionId: string,
  update: Omit<RegressionTriageUpdate, "action" | "status"> = {},
): Promise<{ regression: RegressionRecord; triage: RegressionTriageRecord }> {
  return triageRegression(store, regressionId, { ...update, action: "resolve" });
}

export function waiveRegressionTriage(
  store: EvalStore,
  regressionId: string,
  update: Omit<RegressionTriageUpdate, "action" | "status"> = {},
): Promise<{ regression: RegressionRecord; triage: RegressionTriageRecord }> {
  return triageRegression(store, regressionId, { ...update, action: "waive" });
}

export function reopenRegressionTriage(
  store: EvalStore,
  regressionId: string,
  update: Omit<RegressionTriageUpdate, "action" | "status"> = {},
): Promise<{ regression: RegressionRecord; triage: RegressionTriageRecord }> {
  return triageRegression(store, regressionId, { ...update, action: "reopen" });
}

export function linkRegressionFix(
  store: EvalStore,
  regressionId: string,
  update: Omit<RegressionTriageUpdate, "action" | "status"> & { linkedFixRunId: string },
): Promise<{ regression: RegressionRecord; triage: RegressionTriageRecord }> {
  return triageRegression(store, regressionId, { ...update, action: "link_fix" });
}

export interface TriageQueueItem {
  regression: RegressionRecord;
  triage?: RegressionTriageRecord;
  stale: boolean;
  ageDays: number;
}

/** Summarize the triage queue with age and staleness for the console and CLI. */
export async function regressionTriageQueue(
  store: EvalStore,
  options: { status?: RegressionRecord["status"]; now?: string; limit?: number } = {},
): Promise<{ items: TriageQueueItem[]; counts: Record<RegressionRecord["status"], number> }> {
  const records = await store.listRegressions({
    ...(options.status ? { status: options.status } : {}),
    limit: options.limit ?? 500,
  });
  const nowMs = Date.parse(options.now ?? nowIso());
  const counts: Record<RegressionRecord["status"], number> = { open: 0, confirmed: 0, waived: 0, resolved: 0 };
  const items: TriageQueueItem[] = [];
  for (const regression of records) {
    counts[regression.status] = (counts[regression.status] ?? 0) + 1;
    const triage = await store.getRegressionTriage(regression.id);
    const created = Date.parse(regression.createdAt);
    const ageDays = Number.isFinite(created) ? Math.max(0, (nowMs - created) / 86_400_000) : 0;
    const stale = (regression.status === "open" || regression.status === "confirmed") && ageDays >= 7;
    items.push({ regression, ...(triage ? { triage } : {}), stale, ageDays: Math.round(ageDays * 10) / 10 });
  }
  return { items, counts };
}
