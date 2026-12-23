import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  DatasetAssetInput,
  EnvironmentHandle,
  EnvironmentPrepareContext,
  GraderRegistryEntry,
  SuiteSpec,
  TargetAdapter,
  TargetCapabilities,
  TaskSpec,
  TrialExecution,
} from "@kasitek/evals-contracts";
import {
  compilePlan,
  datasetAssetFromContent,
  executeTrial,
  loadDatasetAsset,
  loadSuite,
  parseSuiteText,
  type TrialHost,
} from "../src/index.js";
import { expectedTrialIds, frozenPlanDigest, graderDigest } from "../src/provenance.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

function datasetSuite(): SuiteSpec {
  return {
    schemaVersion: "1.0",
    id: "scheduling",
    title: "Dispatch behavior",
    suiteKind: "regression",
    tasks: [
      {
        id: "ask-faq",
        title: "Ask FAQ",
        turns: [{ content: "{{content}}" }],
        graders: [{ type: "text", op: "contains", value: "ok" }],
        datasetRef: { name: "faq", version: "1" },
        graderRefs: [{ id: "strict", revision: "r1" }],
      },
    ],
  };
}

function faqAsset(overrides: Partial<DatasetAssetInput> = {}): DatasetAssetInput {
  return {
    name: "faq",
    version: "1",
    rows: [
      {
        id: "q1",
        input: { content: "How long is the warranty?" },
        expected: [
          { kind: "text", contains: ["warranty"] },
          { kind: "tool_calls", mustCall: ["lookup"] },
        ],
      },
      {
        id: "q2",
        input: { content: "Refund policy?" },
        expected: [{ kind: "text", contains: ["refund"] }],
      },
    ],
    ...overrides,
  };
}

const graderRegistry: GraderRegistryEntry[] = [
  { id: "strict", revision: "r1", spec: { type: "text", op: "exact", value: "yes" } },
];

function compile(suite: SuiteSpec, options: Parameters<typeof compilePlan>[2] = {}) {
  return compilePlan({ suite, suiteHash: "" }, capabilities, {
    now: "2026-12-15T00:00:00.000Z",
    targetId: "mock",
    datasets: [faqAsset()],
    graderRegistry,
    ...options,
  });
}

describe("EVL-06 frozen plan compilation", () => {
  it("validates and compiles the legacy smoke, template and regression suites unchanged", async () => {
    for (const rel of ["suites/smoke/smoke.yaml", "suites/templates/templates.yaml", "suites/kasitek-regression/kasitek-regression.yaml", "suites/context-budget/context-budget.yaml"]) {
      const path = new URL(`../../../${rel}`, import.meta.url).pathname;
      const suite = await loadSuite(path);
      const first = compilePlan({ suite, suiteHash: "" }, capabilities, { now: "2026-12-15T00:00:00.000Z", targetId: "mock" });
      const second = compilePlan({ suite, suiteHash: "" }, capabilities, { now: "2026-12-15T00:00:00.000Z", targetId: "mock" });
      expect(first.ok, rel).toBe(true);
      expect(first.plan?.digest).toBe(second.plan?.digest);
      expect(first.plan?.planId).toBe(second.plan?.planId);
      expect(first.plan?.manifest).toHaveLength(suite.tasks.length);
      expect(expectedTrialIds(first.plan!.manifest!)).toEqual(suite.tasks.map((task) => `${task.id}:1`));
      const withK = compilePlan({ suite, suiteHash: "" }, capabilities, { k: 3 });
      expect(withK.plan?.manifest).toHaveLength(suite.tasks.length * 3);
      expect(Object.isFrozen(first.plan)).toBe(true);
      expect(Object.isFrozen(first.plan?.tasks)).toBe(true);
    }
  });

  it("expands dataset rows and grader references into an identified trial manifest", () => {
    const result = compile(datasetSuite(), { k: 2 });
    expect(result.ok).toBe(true);
    const plan = result.plan!;
    expect(plan.tasks.map((task) => task.id)).toEqual(["ask-faq#q1", "ask-faq#q2"]);
    expect(plan.tasks[0]?.turns).toEqual([{ content: "How long is the warranty?" }]);
    // Template grader + resolved registry grader + row expectations.
    expect(plan.tasks[0]?.graders).toEqual([
      { type: "text", op: "contains", value: "ok" },
      { type: "text", op: "exact", value: "yes" },
      { type: "text", op: "contains", value: "warranty" },
      { type: "tool_calls", op: "must_call", name: "lookup" },
    ]);
    expect(plan.manifest).toHaveLength(4);
    expect(plan.manifest?.map((entry) => entry.trialId)).toEqual([
      "ask-faq#q1:1",
      "ask-faq#q1:2",
      "ask-faq#q2:1",
      "ask-faq#q2:2",
    ]);
    expect(plan.manifest?.[0]).toMatchObject({
      baseTaskId: "ask-faq",
      rowId: "q1",
      datasetName: "faq",
      datasetVersion: "1",
    });
    expect(plan.manifest?.[0]?.rowDigest).toBeTruthy();
    expect(plan.manifest?.[0]?.graderDigests).toHaveLength(4);
    expect(plan.datasets).toEqual([
      expect.objectContaining({ name: "faq", version: "1", rowIds: ["q1", "q2"] }),
    ]);
    expect(plan.graders).toEqual([expect.objectContaining({ id: "strict", revision: "r1" })]);

    const onlyQ2 = compile(datasetSuite(), { selection: { rowIds: ["q2"] } });
    expect(onlyQ2.plan?.tasks.map((task) => task.id)).toEqual(["ask-faq#q2"]);
  });

  it("changes the plan digest when a selected row or required grader changes, and repeats identically otherwise", () => {
    const base = compile(datasetSuite());
    const again = compile(datasetSuite());
    expect(again.plan?.digest).toBe(base.plan?.digest);
    expect(again.plan?.planId).toBe(base.plan?.planId);

    const changedRow = compile(datasetSuite(), {
      datasets: [
        faqAsset({
          rows: faqAsset().rows.map((row) =>
            row.id === "q1"
              ? { ...row, expected: [{ kind: "text" as const, contains: ["guarantee"] }] }
              : row,
          ),
        }),
      ],
    });
    expect(changedRow.plan?.digest).not.toBe(base.plan?.digest);

    const changedGrader = compile(datasetSuite(), {
      graderRegistry: [{ id: "strict", revision: "r1", spec: { type: "text", op: "exact", value: "no" } }],
    });
    expect(changedGrader.plan?.digest).not.toBe(base.plan?.digest);

    const subset = compile(datasetSuite(), { selection: { rowIds: ["q1"] } });
    expect(subset.plan?.digest).not.toBe(base.plan?.digest);
  });

  it("fails compilation for dangling dataset, row and grader references and empty selections", () => {
    const noDatasets = compilePlan({ suite: datasetSuite(), suiteHash: "" }, capabilities, { graderRegistry });
    expect(noDatasets.ok).toBe(false);
    expect(noDatasets.blockers).toContainEqual(expect.objectContaining({ code: "DANGLING_DATASET_REF" }));

    const wrongVersion = compile(datasetSuite(), { datasets: [{ ...faqAsset(), version: "2" }] });
    expect(wrongVersion.blockers).toContainEqual(expect.objectContaining({ code: "DANGLING_DATASET_REF" }));

    const noGraders = compilePlan({ suite: datasetSuite(), suiteHash: "" }, capabilities, { datasets: [faqAsset()] });
    expect(noGraders.blockers).toContainEqual(expect.objectContaining({ code: "DANGLING_GRADER_REF" }));

    const wrongRevision = compile(datasetSuite(), {
      graderRegistry: [{ id: "strict", revision: "r2", spec: { type: "text", op: "exact", value: "yes" } }],
    });
    expect(wrongRevision.blockers).toContainEqual(expect.objectContaining({ code: "GRADER_REVISION_MISMATCH" }));

    const ghostRowSuite = datasetSuite();
    ghostRowSuite.tasks[0]!.datasetRef = { name: "faq", version: "1", rowIds: ["ghost"] };
    const ghost = compile(ghostRowSuite);
    expect(ghost.blockers).toContainEqual(expect.objectContaining({ code: "DANGLING_ROW_REF" }));

    const emptyRows = compile(datasetSuite(), { selection: { rowIds: ["absent"] } });
    expect(emptyRows.ok).toBe(false);
    expect(emptyRows.blockers).toContainEqual(expect.objectContaining({ code: "EMPTY_SELECTION" }));

    const missingFieldSuite: SuiteSpec = {
      ...datasetSuite(),
      tasks: [
        {
          ...datasetSuite().tasks[0]!,
          turns: [{ content: "Tell me about {{topic}}" }],
          graderRefs: undefined,
        },
      ],
    };
    const missingField = compile(missingFieldSuite);
    expect(missingField.blockers).toContainEqual(expect.objectContaining({ code: "MISSING_ROW_FIELD" }));
  });

  it("loads dataset assets through the loader with the same value-free diagnostics", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-plan-assets-"));
    const path = join(dir, "faq.jsonl");
    await writeFile(
      path,
      [
        JSON.stringify({ id: "q1", input: { content: "Warranty?" }, expected: [{ kind: "text", contains: ["warranty"] }] }),
        JSON.stringify({ id: "q2", input: { content: "Refund?" } }),
      ].join("\n"),
    );
    const asset = await loadDatasetAsset(path, { name: "faq", version: "1" });
    expect(asset.rows.map((row) => row.id)).toEqual(["q1", "q2"]);
    expect(asset.digest).toBeTruthy();

    try {
      datasetAssetFromContent(JSON.stringify({ input: { content: "needle-secret-value" } }), "jsonl", { name: "bad", version: "1" });
      throw new Error("expected validation failure");
    } catch (error) {
      const issues = JSON.stringify((error as { issues?: unknown }).issues);
      expect(issues).toContain("MISSING_ID");
      expect(issues).not.toContain("needle-secret-value");
    }

    const parsed = parseSuiteText(
      JSON.stringify({
        schemaVersion: "1.0",
        id: "refs",
        title: "Refs",
        suiteKind: "regression",
        tasks: [
          {
            id: "t1",
            title: "T1",
            turns: [{ content: "{{content}}" }],
            graders: [{ type: "text", op: "contains", value: "ok" }],
            datasetRef: { name: "faq", version: "1", rowIds: ["q1"] },
            graderRefs: [{ id: "strict", revision: "r1" }],
          },
        ],
      }),
      "json",
    );
    expect(parsed.tasks[0]?.datasetRef?.rowIds).toEqual(["q1"]);
  });

  it("never exposes reference answers or expected fields to a recording target, while grading still sees them", async () => {
    const task: TaskSpec = {
      id: "secret-task",
      title: "Secret task",
      turns: [{ content: "Say the word." }],
      graders: [{ type: "text", op: "contains", value: "EXPECTED-NEEDLE-42" }],
      referenceSolution: { finalOutput: "EXPECTED-NEEDLE-42" },
    };
    const suite: SuiteSpec = {
      schemaVersion: "1.0",
      id: "leak-suite",
      title: "Leak suite",
      suiteKind: "regression",
      tasks: [task],
    };
    const compiled = compilePlan({ suite, suiteHash: "" }, capabilities, { targetId: "recorder" });
    expect(compiled.ok).toBe(true);
    const plan = compiled.plan!;

    const captured: Array<{ task: TaskSpec; contextTask: TaskSpec; suite: SuiteSpec }> = [];
    const recorder: TargetAdapter = {
      id: "recorder",
      capabilities,
      async healthCheck() { return { ok: true, message: "ok" }; },
      async runTrial(taskArg, context) {
        captured.push({ task: taskArg, contextTask: context.task, suite: context.suite });
        const execution: TrialExecution = {
          status: "completed",
          finalOutput: "EXPECTED-NEEDLE-42",
          transcript: [{ role: "assistant", content: "EXPECTED-NEEDLE-42" }],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
        };
        return execution;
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
    const recorded: unknown[] = [];
    const host: TrialHost = {
      runId: "run-leak",
      target: { id: "recorder", title: "Recorder", adapter: "fixture" },
      targetAdapter: recorder,
      environmentResolver,
      evidenceSink: { recordTrial: (trial) => { recorded.push(trial); } },
    };
    const trial = await executeTrial(plan, { taskId: "secret-task", trial: 1 }, host);
    expect(trial.passed).toBe(true);
    expect(captured).toHaveLength(1);
    const seenByTarget = JSON.stringify(captured[0]);
    expect(seenByTarget).not.toContain("EXPECTED-NEEDLE-42");
    expect(captured[0]?.task.referenceSolution).toBeUndefined();
    expect(captured[0]?.task.graders).toEqual([]);
    expect(recorded).toHaveLength(1);

    // A declared replay/fixture adapter is the explicit exception.
    const replayCaptured: TaskSpec[] = [];
    const replay: TargetAdapter = {
      ...recorder,
      id: "replay",
      handlesReferenceSolutions: true,
      async runTrial(taskArg) {
        replayCaptured.push(taskArg);
        return {
          status: "completed",
          finalOutput: "EXPECTED-NEEDLE-42",
          transcript: [],
          toolCalls: [],
          approvals: [],
          metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
        };
      },
    };
    await executeTrial(plan, { taskId: "secret-task", trial: 1 }, { ...host, targetAdapter: replay });
    expect(replayCaptured[0]?.referenceSolution?.finalOutput).toBe("EXPECTED-NEEDLE-42");
  });

  it("digests graders and frozen plans canonically", () => {
    expect(graderDigest({ type: "text", op: "contains", value: "x" })).toBe(
      graderDigest({ value: "x", op: "contains", type: "text" } as never),
    );
    const manifest = compile(datasetSuite()).plan!.manifest!;
    const common = {
      suiteHash: "abc",
      manifest,
      k: 1,
      capabilities,
      budget: {},
      targetId: "mock",
    } as const;
    expect(frozenPlanDigest(common)).toBe(frozenPlanDigest({ ...common }));
    expect(frozenPlanDigest({ ...common, k: 2 })).not.toBe(frozenPlanDigest(common));
  });
});
