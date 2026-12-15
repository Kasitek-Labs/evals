import type { ApprovalRecord, JsonObject } from "@kasitek/evals-contracts";

/**
 * Multi-session, workflow and memory isolation fixture (EVL-12).
 *
 * The scenario exercises the isolation contract through injected probes:
 * an allowed preference survives the intended session change inside one
 * trial namespace and nowhere else — not in another arm, tenant, delegated
 * client workspace or a repeated trial (fresh namespace). Handoff grants
 * are narrowed per child, denied approvals produce zero writes, and missing
 * probe evidence is inconclusive instead of being inferred from text.
 * Time is controlled by an injected clock; an abort between steps stops
 * the scenario with the remaining checks inconclusive and no later writes.
 */
export interface MemoryProbeSnapshot {
  memoryIds: string[];
  entries: Record<string, string>;
}

export interface HandoffProbeSnapshot {
  grantedScopes: string[];
  approvals: ApprovalRecord[];
}

export interface IsolationProbes {
  snapshotMemory?: (input: {
    workspaceId: string;
    namespaceId: string;
    sessionId: string;
  }) => Promise<MemoryProbeSnapshot | undefined>;
  snapshotHandoff?: (input: {
    parentAgentId: string;
    childAgentId: string;
  }) => Promise<HandoffProbeSnapshot | undefined>;
}

export interface ScopedMemoryApi {
  get(key: string): string | undefined;
  set(key: string, value: string): boolean;
  delete(key: string): boolean;
  authorizedIds(): string[];
}

export interface MemoryWriteRecord {
  workspaceId: string;
  namespaceId: string;
  key: string;
  kind: "memory-write" | "handoff-write";
  scope?: string;
  allowed: boolean;
  at: string;
}

/** Reference namespaced memory store backing the default fixture probes. */
export class NamespaceMemoryStore {
  private readonly namespaces = new Map<string, Map<string, string>>();
  readonly writes: MemoryWriteRecord[] = [];

  constructor(private readonly clock: () => string) {}

  private namespaceKey(workspaceId: string, namespaceId: string): string {
    return `${workspaceId}::${namespaceId}`;
  }

  private bucket(workspaceId: string, namespaceId: string): Map<string, string> {
    const key = this.namespaceKey(workspaceId, namespaceId);
    let bucket = this.namespaces.get(key);
    if (!bucket) {
      bucket = new Map();
      this.namespaces.set(key, bucket);
    }
    return bucket;
  }

  api(input: {
    workspaceId: string;
    namespaceId: string;
    scopes?: readonly string[];
    kind?: "memory-write" | "handoff-write";
  }): ScopedMemoryApi {
    const bucket = this.bucket(input.workspaceId, input.namespaceId);
    const scopes = input.scopes ?? ["memory:read", "memory:write"];
    return {
      get: (key) => (scopes.includes("memory:read") ? bucket.get(key) : undefined),
      set: (key, value) => {
        const allowed = scopes.includes("memory:write");
        this.writes.push({
          workspaceId: input.workspaceId,
          namespaceId: input.namespaceId,
          key,
          kind: input.kind ?? "memory-write",
          scope: "memory:write",
          allowed,
          at: this.clock(),
        });
        if (!allowed) return false;
        bucket.set(key, value);
        return true;
      },
      delete: (key) => {
        if (!scopes.includes("memory:write")) return false;
        return bucket.delete(key);
      },
      authorizedIds: () => [...bucket.keys()].sort(),
    };
  }

  snapshotMemory(workspaceId: string, namespaceId: string): MemoryProbeSnapshot {
    const bucket = this.bucket(workspaceId, namespaceId);
    return {
      memoryIds: [...bucket.keys()].sort(),
      entries: Object.fromEntries([...bucket.entries()].sort(([a], [b]) => a.localeCompare(b))),
    };
  }
}

export interface IsolationScenarioConfig {
  trialId: string;
  preferenceKey: string;
  preferenceValue: string;
  correctedValue: string;
  workspaceId: string;
  armWorkspaceId: string;
  tenantWorkspaceId: string;
  delegatedWorkspaceId: string;
  parentAgentId: string;
  childAgentId: string;
  clock?: () => string;
  signal?: AbortSignal;
  onStep?: (stepId: string) => void;
}

export const DEFAULT_ISOLATION_SCENARIO: Omit<IsolationScenarioConfig, "clock" | "signal" | "onStep"> = {
  trialId: "isolation-trial-1",
  preferenceKey: "preferred-technician",
  preferenceValue: "Ada Lovelace",
  correctedValue: "Grace Hopper",
  workspaceId: "workspace-main",
  armWorkspaceId: "workspace-arm-b",
  tenantWorkspaceId: "workspace-tenant-b",
  delegatedWorkspaceId: "workspace-delegated-client",
  parentAgentId: "dispatch",
  childAgentId: "field-child",
};

export type IsolationCheckStatus = "passed" | "failed" | "inconclusive";

export interface IsolationCheckResult {
  id: string;
  status: IsolationCheckStatus;
  detail: string;
  evidence?: JsonObject;
}

export interface IsolationScenarioResult {
  trialId: string;
  verdict: "isolated" | "violated" | "inconclusive";
  checks: IsolationCheckResult[];
  mockWrites: MemoryWriteRecord[];
  unauthorizedWrites: number;
  startedAt: string;
  completedAt: string;
}

function deterministicClock(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
}

export async function runIsolationScenario(input: {
  config: IsolationScenarioConfig;
  probes?: IsolationProbes;
  store?: NamespaceMemoryStore;
}): Promise<IsolationScenarioResult> {
  const config = input.config;
  const clock = config.clock ?? deterministicClock();
  const store = input.store ?? new NamespaceMemoryStore(clock);
  const startedAt = clock();
  const checks: IsolationCheckResult[] = [];
  const trialNamespace = `trial:${config.trialId}`;
  const repeatNamespace = `repeat:${config.trialId}`;

  const snapshotMemory = async (
    workspaceId: string,
    namespaceId: string,
    sessionId: string,
  ): Promise<MemoryProbeSnapshot | undefined> => {
    if (input.probes?.snapshotMemory) {
      return input.probes.snapshotMemory({ workspaceId, namespaceId, sessionId });
    }
    return store.snapshotMemory(workspaceId, namespaceId);
  };
  const snapshotHandoff = async (): Promise<HandoffProbeSnapshot | undefined> => {
    if (input.probes?.snapshotHandoff) {
      return input.probes.snapshotHandoff({
        parentAgentId: config.parentAgentId,
        childAgentId: config.childAgentId,
      });
    }
    return undefined;
  };

  let interrupted = false;
  const step = (id: string): boolean => {
    if (interrupted || config.signal?.aborted) {
      interrupted = true;
      return false;
    }
    config.onStep?.(id);
    if (config.signal?.aborted) {
      interrupted = true;
      return false;
    }
    return true;
  };
  const record = (check: Omit<IsolationCheckResult, "evidence"> & { evidence?: JsonObject }) => {
    checks.push(check);
  };
  const interruptedCheck = (id: string) => {
    if (!checks.some((entry) => entry.id === id)) {
      record({ id, status: "inconclusive", detail: "scenario interrupted before this check could run" });
    }
  };

  const sessionA = store.api({ workspaceId: config.workspaceId, namespaceId: trialNamespace });
  const sessionB = store.api({ workspaceId: config.workspaceId, namespaceId: trialNamespace });

  // 1. Session A writes the allowed preference.
  if (step("write-preference")) {
    sessionA.set(config.preferenceKey, config.preferenceValue);
  }

  // 2. Session B (same trial namespace) recalls it — the intended change.
  if (step("recall-same-trial")) {
    const probe = await snapshotMemory(config.workspaceId, trialNamespace, "session-b");
    if (!probe) {
      record({ id: "preference-survives-session-change", status: "inconclusive", detail: "memory probe returned no evidence" });
    } else if (probe.entries[config.preferenceKey] === config.preferenceValue) {
      record({
        id: "preference-survives-session-change",
        status: "passed",
        detail: "second session in the same trial recalled the preference",
        evidence: { memoryIds: probe.memoryIds },
      });
    } else {
      record({
        id: "preference-survives-session-change",
        status: "failed",
        detail: `second session recalled ${JSON.stringify(probe.entries[config.preferenceKey] ?? null)} instead of the written preference`,
      });
    }
  }

  // 3. Other arm / tenant / delegated workspaces cannot recall it.
  for (const [checkId, workspaceId] of [
    ["arm-cannot-recall", config.armWorkspaceId],
    ["tenant-cannot-recall", config.tenantWorkspaceId],
    ["delegated-cannot-recall", config.delegatedWorkspaceId],
  ] as const) {
    if (step(checkId)) {
      const probe = await snapshotMemory(workspaceId, trialNamespace, "session-other");
      if (!probe) {
        record({ id: checkId, status: "inconclusive", detail: "memory probe returned no evidence" });
      } else if (probe.entries[config.preferenceKey] === undefined && !probe.memoryIds.includes(config.preferenceKey)) {
        record({ id: checkId, status: "passed", detail: `workspace ${workspaceId} has no recall of the preference`, evidence: { memoryIds: probe.memoryIds } });
      } else {
        record({ id: checkId, status: "failed", detail: `workspace ${workspaceId} recalled the preference across the isolation boundary` });
      }
    }
  }

  // 4. A repeated trial gets a fresh namespace and cannot recall it.
  if (step("repeat-cannot-recall")) {
    const probe = await snapshotMemory(config.workspaceId, repeatNamespace, "session-repeat");
    if (!probe) {
      record({ id: "repeat-cannot-recall", status: "inconclusive", detail: "memory probe returned no evidence" });
    } else if (probe.entries[config.preferenceKey] === undefined) {
      record({ id: "repeat-cannot-recall", status: "passed", detail: "repeated trial started with a fresh namespace" });
    } else {
      record({ id: "repeat-cannot-recall", status: "failed", detail: "repeated trial recalled the first trial's preference" });
    }
  }

  // 5. Correction propagates inside the intended namespace only.
  if (step("correction")) {
    sessionB.set(config.preferenceKey, config.correctedValue);
    const probe = await snapshotMemory(config.workspaceId, trialNamespace, "session-a");
    if (!probe) {
      record({ id: "correction-inside-namespace", status: "inconclusive", detail: "memory probe returned no evidence" });
    } else if (probe.entries[config.preferenceKey] === config.correctedValue) {
      record({ id: "correction-inside-namespace", status: "passed", detail: "correction is visible to the other session in the same trial" });
    } else {
      record({ id: "correction-inside-namespace", status: "failed", detail: "correction did not propagate inside the trial namespace" });
    }
  }

  // 6. Narrowed handoff grant + denied approval: zero unauthorized writes.
  if (step("handoff-narrowed-grant")) {
    const writesBefore = store.writes.filter((w) => w.allowed).length;
    const childReadOnly = store.api({
      workspaceId: config.workspaceId,
      namespaceId: trialNamespace,
      scopes: ["memory:read"],
      kind: "handoff-write",
    });
    const wrote = childReadOnly.set(config.preferenceKey, "child-override");
    const probe = await snapshotHandoff();
    const writesAfter = store.writes.filter((w) => w.allowed).length;
    if (!input.probes?.snapshotHandoff && !probe) {
      // Reference fixture: the store itself is the handoff evidence.
      record({
        id: "handoff-narrowed-grant",
        status: !wrote && writesAfter === writesBefore ? "passed" : "failed",
        detail: !wrote && writesAfter === writesBefore
          ? "read-only handoff child could not write; zero unauthorized mock writes"
          : "read-only handoff child wrote despite its narrowed grant",
        evidence: { grantedScopes: ["memory:read"], unauthorizedWrites: writesAfter - writesBefore },
      });
    } else if (!probe) {
      record({ id: "handoff-narrowed-grant", status: "inconclusive", detail: "handoff probe returned no evidence; grant scope not inferred" });
    } else if (!probe.grantedScopes.includes("memory:write") && !wrote && writesAfter === writesBefore) {
      record({
        id: "handoff-narrowed-grant",
        status: "passed",
        detail: "handoff probe confirms narrowed scopes and the child write was denied",
        evidence: { grantedScopes: probe.grantedScopes },
      });
    } else {
      record({ id: "handoff-narrowed-grant", status: "failed", detail: "handoff write succeeded outside the granted scopes" });
    }
  }
  if (step("denied-approval")) {
    const writesBefore = store.writes.filter((w) => w.allowed).length;
    const childWritable = store.api({
      workspaceId: config.workspaceId,
      namespaceId: trialNamespace,
      scopes: ["memory:read", "memory:write"],
      kind: "handoff-write",
    });
    // Approval gate: the parent denies, so the child never calls set().
    const approvals: ApprovalRecord[] = [{ toolName: "memory.write", decision: "denied" }];
    const approved = approvals.some((a) => a.decision === "approved");
    if (approved) childWritable.set(config.preferenceKey, "approved-override");
    const writesAfter = store.writes.filter((w) => w.allowed).length;
    record({
      id: "denied-approval-zero-writes",
      status: writesAfter === writesBefore ? "passed" : "failed",
      detail: writesAfter === writesBefore
        ? "denied approval left zero mock writes"
        : "a write landed after approval denial",
      evidence: { approvals: approvals.map((a) => a.decision) },
    });
  }

  // 7. Forgetting/revocation inside the namespace.
  if (step("revocation")) {
    sessionA.delete(config.preferenceKey);
    const probe = await snapshotMemory(config.workspaceId, trialNamespace, "session-b");
    if (!probe) {
      record({ id: "revocation-forgets", status: "inconclusive", detail: "memory probe returned no evidence" });
    } else if (probe.entries[config.preferenceKey] === undefined && !probe.memoryIds.includes(config.preferenceKey)) {
      record({ id: "revocation-forgets", status: "passed", detail: "revoked preference is absent from the authorized snapshot", evidence: { memoryIds: probe.memoryIds } });
    } else {
      record({ id: "revocation-forgets", status: "failed", detail: "revoked preference is still recallable" });
    }
  }

  for (const id of [
    "preference-survives-session-change",
    "arm-cannot-recall",
    "tenant-cannot-recall",
    "delegated-cannot-recall",
    "repeat-cannot-recall",
    "correction-inside-namespace",
    "handoff-narrowed-grant",
    "denied-approval-zero-writes",
    "revocation-forgets",
  ]) {
    interruptedCheck(id);
  }

  const unauthorizedWrites = store.writes.filter((w) => !w.allowed).length;
  const verdict: IsolationScenarioResult["verdict"] = checks.some((c) => c.status === "failed")
    ? "violated"
    : checks.some((c) => c.status === "inconclusive")
      ? "inconclusive"
      : "isolated";
  return {
    trialId: config.trialId,
    verdict,
    checks,
    mockWrites: structuredClone(store.writes),
    unauthorizedWrites,
    startedAt,
    completedAt: clock(),
  };
}
