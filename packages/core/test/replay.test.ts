import { describe, expect, it } from "vitest";
import type { TaskSpec, TargetConfig, TrialExecution, TrialRecording } from "@kasitek/evals-contracts";
import {
  ReplayMismatchError,
  ReplayTargetAdapter,
  assertRecordingUsable,
  createRecording,
  regradeRecording,
  revokeRecording,
  verifyRecording,
} from "../src/replay.js";

const capabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

const task: TaskSpec = {
  id: "book",
  title: "Book",
  turns: [{ content: "Book slot A then slot B." }],
  graders: [{ type: "text", op: "contains", value: "booked" }],
};

function execution(overrides: Partial<TrialExecution> = {}): TrialExecution {
  return {
    status: "completed",
    finalOutput: "booked both",
    transcript: [{ role: "assistant", content: "booked both" }],
    toolCalls: [
      { id: "c1", name: "book", arguments: { slot: "A" }, result: { ok: true }, status: "ok" },
      { id: "c2", name: "book", arguments: { slot: "B" }, result: { ok: true }, status: "ok" },
      { id: "c3", name: "book", arguments: { slot: "A" }, result: { ok: true }, status: "ok" },
    ],
    approvals: [],
    metrics: { latencyMs: 1, turns: 1, toolCalls: 3 },
    ...overrides,
  };
}

function recording(overrides: Partial<TrialExecution> = {}): TrialRecording {
  return createRecording({
    task,
    execution: execution(overrides),
    fixtureRevision: "fx-1",
    now: "2026-01-01T00:00:00.000Z",
  });
}

const contextTask = (spec: TaskSpec): TaskSpec => spec;

describe("EVL-11 sanitized replay and pure regrading", () => {
  it("binds recorded calls to argument digests with occurrences", () => {
    const rec = recording();
    expect(rec.calls.map((call) => call.digest)).toHaveLength(3);
    expect(rec.calls.map((call) => call.occurrence)).toEqual([0, 0, 1]);
    expect(rec.calls[0]?.digest).not.toBe(rec.calls[1]?.digest);
    expect(recording().digest).toBe(rec.digest);
    expect(verifyRecording(rec).ok).toBe(true);
  });

  it("rejects swapped arguments, missing observations and extra effects", () => {
    const rec = recording();
    const swapped = execution();
    swapped.toolCalls = [execution().toolCalls[1]!, execution().toolCalls[0]!, execution().toolCalls[2]!];
    const swappedResult = verifyRecording(rec, swapped);
    expect(swappedResult.ok).toBe(false);
    expect(swappedResult.mismatches.map((m) => m.code)).toContain("CALL_MISMATCH");

    const missing = execution({ toolCalls: execution().toolCalls.slice(0, 2) });
    const missingResult = verifyRecording(rec, missing);
    expect(missingResult.mismatches).toContainEqual(expect.objectContaining({ code: "MISSING_EFFECT" }));

    const extra = execution({
      toolCalls: [...execution().toolCalls, { id: "c4", name: "book", arguments: { slot: "C" }, status: "ok" as const }],
    });
    expect(verifyRecording(rec, extra).mismatches).toContainEqual(expect.objectContaining({ code: "UNRECORDED_EFFECT" }));

    const tampered = structuredClone(rec);
    tampered.execution.finalOutput = "tampered";
    expect(verifyRecording(tampered).mismatches.map((m) => m.code)).toContain("DIGEST_MISMATCH");
  });

  it("fails closed on revoked recordings, fixture drift and swapped turns", () => {
    const rec = recording();
    expect(() => assertRecordingUsable(rec, { fixtureRevision: "fx-1", taskTurns: task.turns })).not.toThrow();
    expect(() => assertRecordingUsable(rec, { fixtureRevision: "fx-2" })).toThrow(
      expect.objectContaining({ code: "FIXTURE_MISMATCH" }),
    );
    expect(() =>
      assertRecordingUsable(rec, { taskTurns: [{ content: "Book slot B then slot A." }] }),
    ).toThrow(expect.objectContaining({ code: "TURNS_MISMATCH" }));

    const revoked = revokeRecording(rec, "2026-01-02T00:00:00.000Z");
    expect(rec.revokedAt).toBeNull();
    expect(revoked.digest).toBe(rec.digest);
    expect(() => assertRecordingUsable(revoked)).toThrow(expect.objectContaining({ code: "RECORDING_REVOKED" }));
    expect(() =>
      regradeRecording({ recording: revoked, task, capabilities }),
    ).toThrow(expect.objectContaining({ code: "RECORDING_REVOKED" }));
  });

  it("regrades offline into new evidence without modifying the recording", () => {
    const rec = recording();
    const before = structuredClone(rec);
    const stricter: TaskSpec = {
      ...task,
      graders: [{ type: "text", op: "contains", value: "cancelled" }],
    };
    const evidence = regradeRecording({ recording: rec, task: stricter, capabilities, now: "2026-01-03T00:00:00.000Z" });
    expect(evidence.passed).toBe(false);
    expect(evidence.sourceDigest).toBe(rec.digest);
    expect(evidence.evidenceId).toMatch(/^regrade_/);
    expect(rec).toEqual(before);

    const again = regradeRecording({ recording: rec, task: stricter, capabilities, now: "2026-01-03T00:00:00.000Z" });
    expect(again.evidenceId).toBe(evidence.evidenceId);

    const passing = regradeRecording({ recording: rec, task, capabilities });
    expect(passing.passed).toBe(true);
    expect(passing.evidenceId).not.toBe(evidence.evidenceId);
  });

  it("replays each recording once, then refuses to invent effects", async () => {
    const rec = recording();
    const adapter = new ReplayTargetAdapter([rec], { fixtureRevision: "fx-1" });
    const first = await adapter.runTrial(contextTask(task), {} as never);
    expect(first.finalOutput).toBe("booked both");
    first.toolCalls[0]!.arguments.slot = "MUTATED";
    await expect(adapter.runTrial(contextTask(task), {} as never)).rejects.toBeInstanceOf(ReplayMismatchError);
    await expect(adapter.runTrial(contextTask(task), {} as never)).rejects.toMatchObject({ code: "MISSING_RECORDING" });

    const wrongTurns = new ReplayTargetAdapter([recording()]);
    await expect(
      wrongTurns.runTrial({ ...task, turns: [{ content: "different" }] }, {} as never),
    ).rejects.toMatchObject({ code: "TURNS_MISMATCH" });

    const otherTask = new ReplayTargetAdapter([recording()]);
    await expect(otherTask.runTrial({ ...task, id: "other" }, {} as never)).rejects.toMatchObject({
      code: "MISSING_RECORDING",
    });

    const target: TargetConfig = { id: "replay", title: "Replay", adapter: "fixture" };
    void target;
  });
});
