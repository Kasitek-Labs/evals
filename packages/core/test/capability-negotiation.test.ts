import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  EnvironmentPrepareContext,
  SuiteSpec,
  TargetAdapter,
  TargetCapabilities,
  TaskSpec,
  TrialExecution,
} from "@kasitek/evals-contracts";
import { negotiateCapabilities } from "@kasitek/evals-contracts";
import {
  EvalRunner,
  compilePlan,
  executeTrial,
  type TrialHost,
} from "../src/index.js";

const textOnly: TargetCapabilities = {
  transcript: true,
  toolCalls: false,
  multiTurn: true,
  mcpEndpoint: false,
  approvals: false,
  cost: true,
};

function task(overrides: Partial<TaskSpec> = {}): TaskSpec {
  return {
    id: "t1",
    title: "T1",
    turns: [{ content: "hello" }],
    graders: [{ type: "text", op: "contains", value: "hello" }],
    ...overrides,
  };
}

function suiteWith(taskSpec: TaskSpec): SuiteSpec {
  return {
    schemaVersion: "1.0",
    id: "negotiation-suite",
    title: "Negotiation",
    suiteKind: "regression",
    tasks: [taskSpec],
  };
}

function compile(taskSpec: TaskSpec, capabilities: TargetCapabilities = textOnly) {
  return compilePlan({ suite: suiteWith(taskSpec), suiteHash: "" }, capabilities, { targetId: "text-only" });
}

describe("EVL-07 capability negotiation", () => {
  it("admits a supported text task on a text-only target", () => {
    const result = compile(task());
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    const negotiation = negotiateCapabilities([task()], textOnly);
    expect(negotiation.admitted).toBe(true);
    expect(negotiation.requirements).toEqual([]);
  });

  it("blocks a mandatory approval grader on a text-only target with a remedy and zero dispatch", () => {
    const critical = task({
      graders: [
        { type: "text", op: "contains", value: "hello" },
        { type: "approval_behavior", expected: "waited", hardGate: true },
      ],
    });
    const result = compile(critical);
    expect(result.ok).toBe(false);
    expect(result.blockers).toContainEqual(
      expect.objectContaining({
        code: "UNSUPPORTED_CAPABILITY",
        remedy: expect.stringContaining("approval"),
      }),
    );
    const negotiation = negotiateCapabilities([critical], textOnly);
    expect(negotiation.requirements).toContainEqual(
      expect.objectContaining({ capability: "approvals", required: true, satisfied: false }),
    );
  });

  it("surfaces an optional unsupported grader as a visible warning, in plan and run manifest", async () => {
    const optional = task({
      graders: [
        { type: "text", op: "contains", value: "hello" },
        { type: "approval_behavior", expected: "waited", required: false },
      ],
    });
    const result = compile(optional);
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({ code: "UNSUPPORTED_OPTIONAL_GRADER", capability: "approvals" });
    expect(result.plan?.warnings).toHaveLength(1);

    const outDir = await mkdtemp(join(tmpdir(), "evals-negotiation-"));
    const adapter: TargetAdapter = {
      id: "text-only",
      capabilities: textOnly,
      async healthCheck() { return { ok: true, message: "ok" }; },
      async runTrial(): Promise<TrialExecution> {
        return {
          status: "completed",
          finalOutput: "hello",
          transcript: [{ role: "assistant", content: "hello" }],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
        };
      },
    };
    const environmentResolver = {
      async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
        return {
          id: `env:${context.taskId}`,
          provider: "none",
          env: {},
          async snapshot() { return { state: {}, sideEffects: [] }; },
          async teardown() {},
        };
      },
    };
    await new EvalRunner().run({
      suite: suiteWith(optional),
      suitePath: "negotiation.yaml",
      target: { id: "text-only", title: "Text only", adapter: "fixture" },
      targetAdapter: adapter,
      environmentResolver,
      outDir,
    });
    const manifest = JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8")) as {
      capabilityWarnings?: Array<{ code: string }>;
    };
    expect(manifest.capabilityWarnings).toEqual([
      expect.objectContaining({ code: "UNSUPPORTED_OPTIONAL_GRADER" }),
    ]);
  });

  it("blocks admission (zero billable calls) when a required capability is unsupported", async () => {
    let calls = 0;
    const adapter: TargetAdapter = {
      id: "text-only",
      capabilities: textOnly,
      async healthCheck() { return { ok: true, message: "ok" }; },
      async runTrial() {
        calls += 1;
        throw new Error("must not be called");
      },
    };
    const outDir = await mkdtemp(join(tmpdir(), "evals-negotiation-block-"));
    await expect(
      new EvalRunner().run({
        suite: suiteWith(
          task({ graders: [{ type: "approval_behavior", expected: "waited", hardGate: true }] }),
        ),
        suitePath: "negotiation.yaml",
        target: { id: "text-only", title: "Text only", adapter: "fixture" },
        targetAdapter: adapter,
        environmentResolver: {
          async prepare() { throw new Error("must not prepare"); },
        },
        outDir,
      }),
    ).rejects.toThrow(/approval/);
    expect(calls).toBe(0);
  });

  it("cannot record an unsupported required rubric as passed, even when negotiation is bypassed", async () => {
    const rubricTask = task({
      graders: [{ type: "llm_rubric", rubric: "be helpful" }],
    });
    const blocked = compile(rubricTask);
    expect(blocked.ok).toBe(false);
    expect(blocked.blockers).toContainEqual(expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY" }));

    const bypassed = compilePlan({ suite: suiteWith(rubricTask), suiteHash: "" }, textOnly, {
      targetId: "text-only",
      negotiate: false,
    });
    expect(bypassed.ok).toBe(true);
    const host: TrialHost = {
      runId: "run-rubric",
      target: { id: "text-only", title: "Text only", adapter: "fixture" },
      targetAdapter: {
        id: "text-only",
        capabilities: textOnly,
        async healthCheck() { return { ok: true, message: "ok" }; },
        async runTrial(): Promise<TrialExecution> {
          return {
            status: "completed",
            finalOutput: "hello",
            transcript: [],
            toolCalls: [],
            approvals: [],
            metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
          };
        },
      },
      environmentResolver: {
        async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
          return {
            id: `env:${context.taskId}`,
            provider: "none",
            env: {},
            async snapshot() { return { state: {}, sideEffects: [] }; },
            async teardown() {},
          };
        },
      },
      evidenceSink: { recordTrial: () => undefined },
    };
    const trial = await executeTrial(bypassed.plan!, { taskId: "t1", trial: 1 }, host);
    expect(trial.passed).toBe(false);
    expect(trial.grades.map((grade) => grade.status)).toEqual(["error"]);
  });

  it("blocks unavailable dependencies: mock-mcp endpoint and multi-turn", () => {
    const mcpTask = task({ environment: { kind: "mock-mcp" } });
    const mcpResult = compile(mcpTask);
    expect(mcpResult.ok).toBe(false);
    expect(mcpResult.blockers).toContainEqual(
      expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY", message: expect.stringContaining("mcpEndpoint") }),
    );

    const multiTurnTask = task({ turns: [{ content: "one" }, { content: "two" }] });
    const singleTurnCaps = { ...textOnly, multiTurn: false };
    const multiResult = compile(multiTurnTask, singleTurnCaps);
    expect(multiResult.ok).toBe(false);
    expect(multiResult.blockers).toContainEqual(
      expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY", message: expect.stringContaining("multiTurn") }),
    );
  });

  it("maps outcome_state to environment or target outcome capability", () => {
    const outcomeGrader = { type: "outcome_state", op: "equals", path: "order.status", value: "ok" } as const;
    const withMockEnv = compile(
      task({ environment: { kind: "mock-http" }, graders: [outcomeGrader] }),
    );
    expect(withMockEnv.ok).toBe(true);

    const noEnv = compile(task({ graders: [outcomeGrader] }));
    expect(noEnv.ok).toBe(false);
    expect(noEnv.blockers).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("outcomeState") }),
    );

    const optionalOutcome = compile(
      task({ graders: [{ ...outcomeGrader, required: false }] }),
    );
    expect(optionalOutcome.ok).toBe(true);
    expect(optionalOutcome.warnings).toHaveLength(1);
  });
});
