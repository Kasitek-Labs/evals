import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  TargetAdapter,
  TargetCapabilities,
  TrialHost,
} from "@kasitek/evals-contracts";
import { compilePlan, executeTrial } from "../src/index.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

const suite = {
  schemaVersion: "1.0" as const,
  id: "embeddable-example",
  title: "Embeddable example",
  suiteKind: "regression" as const,
  tasks: [
    {
      id: "weather",
      title: "Weather outcome",
      turns: [{ content: "What is the weather?" }],
      graders: [],
      graderRefs: [{ id: "host/weather", revision: "1" }],
    },
  ],
};

const graderRegistry = [
  {
    id: "host/weather",
    revision: "1",
    spec: { type: "outcome_state", op: "equals", path: "weather", value: "sunny" } as const,
  },
];

function makeHost(signal?: AbortSignal): TrialHost {
  const adapterImpl: TargetAdapter = {
    id: "in-process",
    capabilities,
    async healthCheck() {
      return { ok: true, message: "ok" };
    },
    async runTrial(_task, context) {
      if (context.signal?.aborted) {
        return {
          status: "cancelled",
          finalOutput: "",
          transcript: [],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 0, turns: 0, toolCalls: 0 },
        };
      }
      return {
        status: "completed",
        finalOutput: "It is sunny.",
        transcript: [{ role: "assistant", content: "It is sunny." }],
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
      };
    },
  };
  const resolver = {
    async prepare(): Promise<EnvironmentHandle> {
      return {
        id: "env-embed",
        provider: "none",
        env: {},
        async snapshot() {
          return { state: { weather: "sunny" }, sideEffects: [] };
        },
        async teardown() {},
      };
    },
  };
  return {
    runId: "embed-run-1",
    target: { id: "in-process", title: "In-process", adapter: "fixture" },
    targetAdapter: adapterImpl,
    environmentResolver: resolver,
    evidenceSink: { recordTrial: () => undefined },
    clock: { now: () => new Date().toISOString() },
    ...(signal ? { signal } : {}),
  };
}

describe("EVL-27 embeddable SDK surface", () => {
  it("executes, grades and cancels a custom trial with host-authorized graders", async () => {
    const compiled = compilePlan({ suite, suiteHash: "" }, capabilities, {
      targetId: "in-process",
      graderRegistry: graderRegistry as never,
    });
    expect(compiled.ok).toBe(true);
    const trial = await executeTrial(compiled.plan!, { taskId: "weather", trial: 1 }, makeHost());
    expect(trial.status).toBe("completed");
    expect(trial.passed).toBe(true);

    const controller = new AbortController();
    const cancelled = executeTrial(
      compiled.plan!,
      { taskId: "weather", trial: 2 },
      makeHost(controller.signal),
    );
    controller.abort();
    const cancelledTrial = await cancelled;
    expect(cancelledTrial.status).toBe("cancelled");
  });

  it("rejects unknown plugin IDs and never loads code from suite content", async () => {
    const rogue = compilePlan(
      {
        suite: {
          ...suite,
          tasks: [{ ...suite.tasks[0], graderRefs: [{ id: "evil/plugin" }] }],
        },
        suiteHash: "",
      },
      capabilities,
      { targetId: "in-process", graderRegistry: [] },
    );
    expect(rogue.ok).toBe(false);
    expect(rogue.blockers).toContainEqual(expect.objectContaining({ code: "DANGLING_GRADER_REF" }));

    const mismatched = compilePlan(
      {
        suite: {
          ...suite,
          tasks: [{ ...suite.tasks[0], graderRefs: [{ id: "host/weather", revision: "999" }] }],
        },
        suiteHash: "",
      },
      capabilities,
      { targetId: "in-process", graderRegistry: graderRegistry as never },
    );
    expect(mismatched.ok).toBe(false);
    expect(mismatched.blockers).toContainEqual(expect.objectContaining({ code: "GRADER_REVISION_MISMATCH" }));

    // The packed example imports only the public entry point, never internals.
    const example = await readFile(new URL("../../../examples/embeddable-sdk.mjs", import.meta.url), "utf8");
    expect(example).toContain("packages/core/dist/index.js");
    expect(example).not.toContain("packages/core/dist/engine.js");
    expect(example).not.toContain("packages/core/src/");
    expect(example).not.toContain("createServer");
  });

  it("documents the capability table and compatibility policy", async () => {
    const doc = await readFile(new URL("../../../docs/embeddable-sdk.md", import.meta.url), "utf8");
    for (const capability of ["toolCalls", "outcomeState", "judge", "mcpEndpoint"]) {
      expect(doc).toContain(capability);
    }
    expect(doc).toContain("Compatibility policy");
    expect(doc).toContain("never loads code from suite");
  });
});
