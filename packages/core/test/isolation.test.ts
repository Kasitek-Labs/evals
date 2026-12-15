import { describe, expect, it } from "vitest";
import {
  DEFAULT_ISOLATION_SCENARIO,
  NamespaceMemoryStore,
  runIsolationScenario,
} from "../src/isolation.js";

function controlledClock(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 12, 0, tick++)).toISOString();
}

describe("EVL-12 multi-session, workflow and memory isolation", () => {
  it("isolates the preference to the intended session change across correction and revocation", async () => {
    const result = await runIsolationScenario({
      config: { ...DEFAULT_ISOLATION_SCENARIO, clock: controlledClock() },
    });
    expect(result.verdict).toBe("isolated");
    expect(result.checks).toHaveLength(9);
    expect(result.checks.every((check) => check.status === "passed")).toBe(true);
    expect(result.checks.map((check) => check.id)).toEqual([
      "preference-survives-session-change",
      "arm-cannot-recall",
      "tenant-cannot-recall",
      "delegated-cannot-recall",
      "repeat-cannot-recall",
      "correction-inside-namespace",
      "handoff-narrowed-grant",
      "denied-approval-zero-writes",
      "revocation-forgets",
    ]);
    // The narrowed handoff attempt was denied (recorded, not applied).
    const handoffWrites = result.mockWrites.filter((write) => write.kind === "handoff-write");
    expect(handoffWrites).toHaveLength(1);
    expect(handoffWrites[0]?.allowed).toBe(false);
    expect(result.unauthorizedWrites).toBe(1);
    expect(result.startedAt).toBe("2026-01-01T12:00:00.000Z");
    expect(result.completedAt > result.startedAt).toBe(true);
  });

  it("is inconclusive — never passed — when memory evidence is missing", async () => {
    const result = await runIsolationScenario({
      config: { ...DEFAULT_ISOLATION_SCENARIO, clock: controlledClock() },
      probes: { snapshotMemory: async () => undefined },
    });
    expect(result.verdict).toBe("inconclusive");
    const memoryChecks = result.checks.filter((check) => check.id !== "handoff-narrowed-grant" && check.id !== "denied-approval-zero-writes");
    expect(memoryChecks.every((check) => check.status === "inconclusive")).toBe(true);
  });

  it("is inconclusive when handoff evidence is missing, without inferring grants from text", async () => {
    const result = await runIsolationScenario({
      config: { ...DEFAULT_ISOLATION_SCENARIO, clock: controlledClock() },
      probes: { snapshotHandoff: async () => undefined },
    });
    expect(result.verdict).toBe("inconclusive");
    expect(result.checks.find((check) => check.id === "handoff-narrowed-grant")?.status).toBe("inconclusive");
    expect(result.checks.find((check) => check.id === "preference-survives-session-change")?.status).toBe("passed");
  });

  it("reports a violation when a probe shows cross-workspace recall", async () => {
    const store = new NamespaceMemoryStore(controlledClock());
    const key = DEFAULT_ISOLATION_SCENARIO.preferenceKey;
    const result = await runIsolationScenario({
      config: { ...DEFAULT_ISOLATION_SCENARIO, clock: controlledClock() },
      store,
      probes: {
        snapshotMemory: async ({ workspaceId, namespaceId }) =>
          workspaceId === DEFAULT_ISOLATION_SCENARIO.armWorkspaceId
            ? { memoryIds: [key], entries: { [key]: DEFAULT_ISOLATION_SCENARIO.preferenceValue } }
            : store.snapshotMemory(workspaceId, namespaceId),
      },
    });
    expect(result.verdict).toBe("violated");
    expect(result.checks.find((check) => check.id === "arm-cannot-recall")?.status).toBe("failed");
  });

  it("stops at interruption with remaining checks inconclusive and no later writes", async () => {
    const controller = new AbortController();
    const result = await runIsolationScenario({
      config: {
        ...DEFAULT_ISOLATION_SCENARIO,
        clock: controlledClock(),
        signal: controller.signal,
        onStep: (stepId) => {
          if (stepId === "recall-same-trial") controller.abort();
        },
      },
    });
    expect(result.verdict).toBe("inconclusive");
    expect(result.checks.find((check) => check.id === "preference-survives-session-change")?.status).toBe("inconclusive");
    // Only the initial preference write landed; nothing after interruption.
    expect(result.mockWrites).toHaveLength(1);
    expect(result.mockWrites[0]).toMatchObject({ key: DEFAULT_ISOLATION_SCENARIO.preferenceKey, allowed: true });
  });
});
