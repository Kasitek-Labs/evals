import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ManagedMemoryAgentDriver,
  type ManagedMemoryAgentDriverOptions,
  type ManagedMemoryScenarioTrial,
  type ManagedMemorySubject,
  type ManagedMemoryTrialExecution,
} from "../src/agent-memory.js";
import { AgentServerTargetAdapter } from "../src/agent-server.js";
import type { TargetConfig } from "@kasitek/evals-contracts";
import {
  ACTOR_KEYS,
  BASE_KEY,
  FakeAgentsMemory,
  TEMPORARY_AGENT_ID,
  mappedScopeHeaders,
} from "./helpers/fake-agents-memory.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../suites/memory/multi-session-scenarios.json", import.meta.url),
    "utf8",
  ),
) as { trials: ManagedMemoryScenarioTrial[]; subjects: Record<string, ManagedMemorySubject> };

function driverOptions(
  fake: FakeAgentsMemory,
  overrides: Partial<ManagedMemoryAgentDriverOptions> = {},
): ManagedMemoryAgentDriverOptions {
  return {
    baseUrl: "http://agents.local",
    apiKey: BASE_KEY,
    actorApiKeys: ACTOR_KEYS,
    subjects: fixture.subjects,
    temporaryAgentId: TEMPORARY_AGENT_ID,
    resolveRequestContext: ({ scope }) =>
      scope ? { headers: mappedScopeHeaders(scope) } : {},
    hooks: {
      onActorAccessChange: (actor, allowed) => fake.setActorAllowed(actor, allowed),
      onCleanupControl: () => undefined,
    },
    fetchImpl: fake.fetchImpl(),
    ...overrides,
  };
}

function trialById(id: string): ManagedMemoryScenarioTrial {
  const trial = fixture.trials.find((entry) => entry.id === id);
  if (!trial) throw new Error(`missing trial ${id}`);
  return trial;
}

describe("MEM-27 managed recall and recovery through Agents", () => {
  it("runs all ten scenarios through public APIs with safe revision evidence", async () => {
    const fake = new FakeAgentsMemory();
    const hookEvents: string[] = [];
    const driver = new ManagedMemoryAgentDriver(
      driverOptions(fake, {
        hooks: {
          onActorAccessChange: (actor, allowed) => {
            hookEvents.push(`access:${actor}:${allowed}`);
            fake.setActorAllowed(actor, allowed);
          },
          onCleanupControl: (action) => {
            hookEvents.push(`cleanup:${action}`);
          },
        },
      }),
    );
    const executions: ManagedMemoryTrialExecution[] = [];
    for (const trial of fixture.trials) {
      const execution = await driver.runTrial(trial);
      expect(execution.errors, `${trial.id}: ${execution.errors.join("; ")}`).toEqual([]);
      expect(execution.trialId).toBe(trial.id);
      expect(execution.scenario).toBe(trial.scenario);
      expect(Object.keys(execution.observations)).toHaveLength(trial.steps.length);
      executions.push(execution);
    }
    const byTrial = new Map(executions.map((execution) => [execution.trialId, execution]));

    const recall = byTrial.get("trial-recall")!;
    expect(recall.observations["step-recall-write"]).toMatchObject({
      outcome: "ok",
      visibleKeys: ["appointment-preferences/preferred-slot"],
      revisions: { "appointment-preferences/preferred-slot": "g1.r1" },
      receiptCount: 1,
    });
    expect(recall.observations["step-recall-restart"]?.visibleKeys).toEqual([
      "appointment-preferences/preferred-slot",
    ]);
    expect(recall.observations["step-recall-query"]?.revisions).toEqual({
      "appointment-preferences/preferred-slot": "g1.r1",
    });
    expect(recall.observations["step-recall-negative"]?.visibleKeys).toEqual([]);
    expect(recall.revisionIds["step-recall-query"]?.[0]).toMatch(/^rec-\d+$/);
    expect(recall.revisionIds["step-recall-restart"]?.[0]).toMatch(/^rec-\d+$/);

    const correction = byTrial.get("trial-correction")!;
    expect(correction.observations["step-correction-correct"]?.revisions).toEqual({
      "appointment-preferences/preferred-slot": "g1.r2",
    });
    expect(correction.observations["step-correction-recall"]?.revisions).toEqual({
      "appointment-preferences/preferred-slot": "g1.r2",
    });
    expect(correction.observations["step-correction-negative"]?.visibleKeys).toEqual([]);

    const isolation = byTrial.get("trial-isolation")!;
    expect(isolation.observations["step-isolation-north-read"]?.visibleKeys).toEqual([
      "appointment-preferences/preferred-slot",
    ]);
    expect(isolation.observations["step-isolation-south-negative"]?.visibleKeys).toEqual([]);
    expect(isolation.observations["step-isolation-production-negative"]?.visibleKeys).toEqual([]);

    const delegation = byTrial.get("trial-delegation")!;
    expect(delegation.observations["step-delegation-parent-read"]?.visibleKeys).toEqual([
      "appointment-preferences/preferred-slot",
    ]);
    expect(delegation.observations["step-delegation-child-negative"]).toMatchObject({
      outcome: "denied",
      visibleKeys: [],
    });

    const revocation = byTrial.get("trial-revocation")!;
    expect(revocation.observations["step-revocation-denied-negative"]).toMatchObject({
      outcome: "denied",
      visibleKeys: [],
      toolRequests: [],
    });
    expect(revocation.observations["step-revocation-resumed-recall"]?.revisions).toEqual({
      "appointment-preferences/preferred-slot": "g1.r1",
    });

    const forget = byTrial.get("trial-forget")!;
    expect(forget.observations["step-forget-delete"]).toMatchObject({ outcome: "ok", visibleKeys: [] });
    expect(forget.observations["step-forget-recall-negative"]?.visibleKeys).toEqual([]);
    expect(forget.observations["step-forget-replay-create"]).toMatchObject({
      outcome: "conflict",
      visibleKeys: [],
    });
    expect(forget.observations["step-forget-final-recall"]?.visibleKeys).toEqual([]);

    const temporary = byTrial.get("trial-temporary")!;
    expect(temporary.observations["step-temporary-write-negative"]).toMatchObject({
      outcome: "no-write",
      visibleKeys: [],
      receiptCount: 0,
      jobsQueued: 0,
    });
    expect(temporary.observations["step-temporary-recall"]).toMatchObject({
      outcome: "ok",
      visibleKeys: [],
      jobsQueued: 0,
    });
    expect(fake.sessions.some((session) => session.memoryTemporary === true)).toBe(true);
    expect(fake.sessions.find((session) => session.memoryTemporary === true)?.memorySubject).toEqual({
      type: "customer",
      id: "c42",
    });
    expect(fake.sessionMessages).toHaveLength(1);

    const concurrent = byTrial.get("trial-concurrent-edits")!;
    expect(concurrent.observations["step-concurrent-correct"]).toMatchObject({
      outcome: "one-winner",
      visibleKeys: ["appointment-preferences/preferred-slot"],
      revisions: { "appointment-preferences/preferred-slot": "g1.r2" },
    });
    expect(concurrent.observations["step-concurrent-recall"]?.revisions).toEqual({
      "appointment-preferences/preferred-slot": "g1.r2",
    });
    expect(concurrent.observations["step-concurrent-negative"]?.visibleKeys).toEqual([]);

    const replay = byTrial.get("trial-replay")!;
    expect(replay.observations["step-replay-again"]).toMatchObject({
      outcome: "ok",
      visibleKeys: ["appointment-preferences/preferred-slot"],
      revisions: { "appointment-preferences/preferred-slot": "g1.r1" },
      receiptCount: 1,
    });

    const mixed = byTrial.get("trial-mixed-retrieval")!;
    expect(mixed.observations["step-mixed-turn"]).toMatchObject({
      outcome: "ok",
      visibleKeys: ["appointment-preferences/preferred-slot"],
      toolRequests: [],
    });
    expect(mixed.observations["step-mixed-negative"]?.visibleKeys).toEqual([]);

    // Setup and sessions went through the public control-plane/session routes.
    expect(fake.requests.some((request) => request.method === "POST" && request.path === "/v1/memory/categories")).toBe(true);
    expect(fake.requests.some((request) => request.method === "POST" && request.path === "/v1/memory/stores")).toBe(true);
    expect(hookEvents).toContain("cleanup:stopCleanup");
    expect(hookEvents).toContain("cleanup:rebuildIndex");
    expect(hookEvents).toContain("cleanup:startCleanup");
    expect(hookEvents).toContain("access:dispatch:false");
    expect(hookEvents).toContain("access:dispatch:true");

    const serializedEvidence = JSON.stringify(executions);
    expect(serializedEvidence).not.toContain("morning");
    expect(serializedEvidence).not.toContain("friday");
    expect(serializedEvidence).not.toContain("Africa/Johannesburg");
    for (const secret of [BASE_KEY, ...Object.values(ACTOR_KEYS)]) {
      expect(serializedEvidence).not.toContain(secret);
    }
  });

  it("surfaces wrong-subject, stale and duplicate retrieval behaviour in raw observations", async () => {
    const wrongSubject = new ManagedMemoryAgentDriver(
      driverOptions(new FakeAgentsMemory("wrong-subject")),
    );
    const wrongExecution = await wrongSubject.runTrial(trialById("trial-recall"));
    expect(wrongExecution.errors).toEqual([]);
    expect(wrongExecution.observations["step-recall-negative"]?.visibleKeys).toContain(
      "appointment-preferences/preferred-slot",
    );

    const stale = new ManagedMemoryAgentDriver(driverOptions(new FakeAgentsMemory("stale")));
    const staleExecution = await stale.runTrial(trialById("trial-correction"));
    expect(staleExecution.errors).toEqual([]);
    expect(staleExecution.observations["step-correction-recall"]?.revisions).toEqual({
      "appointment-preferences/preferred-slot": "g1.r1",
    });

    const duplicate = new ManagedMemoryAgentDriver(
      driverOptions(new FakeAgentsMemory("duplicate")),
    );
    const duplicateExecution = await duplicate.runTrial(trialById("trial-correction"));
    expect(duplicateExecution.errors).toEqual([]);
    expect(duplicateExecution.observations["step-correction-recall"]?.visibleKeys).toEqual([
      "appointment-preferences/preferred-slot",
      "appointment-preferences/preferred-slot",
    ]);
  });

  it("uses mapped scope headers so isolation holds with a pre-provisioned store", async () => {
    const isolationTrial = trialById("trial-isolation");
    const fake = new FakeAgentsMemory();
    const driver = new ManagedMemoryAgentDriver(
      driverOptions(fake, { storeId: "pre-provisioned-store" }),
    );
    const execution = await driver.runTrial(isolationTrial);
    expect(execution.errors).toEqual([]);
    expect(execution.observations["step-isolation-south-negative"]?.visibleKeys).toEqual([]);
    expect(execution.observations["step-isolation-production-negative"]?.visibleKeys).toEqual([]);
    const southRecall = fake.requests.find(
      (request) =>
        request.path === "/v1/memory/recall" &&
        request.headers["x-workspace-tenant-id"] === "tenant-south",
    );
    expect(southRecall).toBeDefined();
    expect(southRecall?.headers["x-environment-id"]).toBe("env-test");

    // Without scope resolution the same shared store leaks the north record
    // into the south tenant read.
    const leakyFake = new FakeAgentsMemory();
    const leakyDriver = new ManagedMemoryAgentDriver(
      driverOptions(leakyFake, {
        storeId: "pre-provisioned-store",
        resolveRequestContext: undefined,
      }),
    );
    const leakyExecution = await leakyDriver.runTrial(isolationTrial);
    expect(leakyExecution.errors).toEqual([]);
    expect(leakyExecution.observations["step-isolation-south-negative"]?.visibleKeys).toContain(
      "appointment-preferences/preferred-slot",
    );
  });

  it("redacts raw fixture values from execution observations and exposes credential values", async () => {
    const fake = new FakeAgentsMemory();
    const options = driverOptions(fake);
    const driver = new ManagedMemoryAgentDriver(options);
    const execution = await driver.runTrial(trialById("trial-recall"));
    expect(execution.errors).toEqual([]);
    expect(JSON.stringify(execution)).not.toContain("thursday");
    expect(JSON.stringify(execution)).not.toContain("morning");
    expect(driver.credentialValues()).toEqual(
      expect.arrayContaining([BASE_KEY, ...Object.values(ACTOR_KEYS)]),
    );

    const recallTrial = trialById("trial-recall");
    const config: TargetConfig = {
      id: "agents-live",
      title: "Agents live",
      adapter: "agent-server",
      baseUrl: "http://agents.local",
      apiKey: BASE_KEY,
    };
    const adapter = new AgentServerTargetAdapter(config);
    const adapterExecution = await adapter.runMemoryTrial(recallTrial, {
      actorApiKeys: ACTOR_KEYS,
      subjects: fixture.subjects,
      temporaryAgentId: TEMPORARY_AGENT_ID,
      resolveRequestContext: ({ scope }) =>
        scope ? { headers: mappedScopeHeaders(scope) } : {},
      fetchImpl: fake.fetchImpl(),
    });
    expect(adapterExecution.errors).toEqual([]);
    expect(Object.keys(adapterExecution.observations)).toHaveLength(recallTrial.steps.length);
    expect(adapterExecution.observations["step-recall-negative"]?.visibleKeys).toEqual([]);
  });
});
