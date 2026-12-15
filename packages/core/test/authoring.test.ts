import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SuiteSpec } from "@kasitek/evals-contracts";
import {
  StaleEditError,
  compileTwoArmExperiment,
  loadDatasetAssets,
  planSuiteFile,
  planSuiteObject,
  readSuiteFile,
  schedulingStarterSuite,
  writeSuiteFile,
} from "../src/authoring.js";
import { loadSuite } from "../src/loader.js";

function schedulingSuite(overrides: Partial<SuiteSpec> = {}): SuiteSpec {
  return {
    schemaVersion: "1.0",
    id: "scheduling",
    title: "Dispatch behavior",
    suiteKind: "regression",
    tasks: [
      {
        id: "missing-region",
        title: "Request the missing region",
        turns: [{ content: "Schedule a technician tomorrow." }],
        graders: [{ type: "text", op: "contains", value: "region" }],
        referenceSolution: { finalOutput: "Which region should I schedule for?" },
      },
    ],
    ...overrides,
  };
}

describe("EVL-08 standalone authoring", () => {
  it("creates, hashes and revises suite files with stale-edit protection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-authoring-"));
    const path = join(dir, "suites", "scheduling.json");

    const created = await writeSuiteFile(path, schedulingSuite());
    expect(created.created).toBe(true);
    const onDisk = await loadSuite(path);
    expect(onDisk.id).toBe("scheduling");
    const { hash } = await readSuiteFile(path);
    expect(hash).toBe(created.hash);

    // Create over an existing file without a hash is refused.
    await expect(writeSuiteFile(path, schedulingSuite({ title: "Overwrite" }))).rejects.toBeInstanceOf(StaleEditError);

    // Stale hash cannot replace the published revision.
    await expect(
      writeSuiteFile(path, schedulingSuite({ title: "Stale overwrite" }), { expectedHash: "0".repeat(64) }),
    ).rejects.toBeInstanceOf(StaleEditError);

    // Correct hash revises.
    const revised = await writeSuiteFile(path, schedulingSuite({ title: "Dispatch v2" }), { expectedHash: hash });
    expect(revised.created).toBe(false);
    expect(revised.hash).not.toBe(hash);
    expect((await loadSuite(path)).title).toBe("Dispatch v2");
  });

  it("produces matching plan digests for file and object surfaces, including dataset expansion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-authoring-plan-"));
    const datasetPath = join(dir, "faq.jsonl");
    await writeFile(
      datasetPath,
      [
        JSON.stringify({ id: "q1", input: { content: "Warranty length?" }, expected: [{ kind: "text", contains: ["warranty"] }] }),
        JSON.stringify({ id: "q2", input: { content: "Refund window?" }, expected: [{ kind: "text", contains: ["refund"] }] }),
      ].join("\n"),
    );
    const datasets = await loadDatasetAssets([{ path: datasetPath, name: "faq", version: "1" }]);

    const suite: SuiteSpec = {
      schemaVersion: "1.0",
      id: "scheduling",
      title: "Dispatch behavior",
      suiteKind: "regression",
      tasks: [
        {
          id: "ask",
          title: "Ask",
          turns: [{ content: "{{content}}" }],
          graders: [{ type: "text", op: "contains", value: "ok" }],
          datasetRef: { name: "faq", version: "1" },
        },
      ],
    };
    const suitePath = join(dir, "scheduling.yaml");
    await writeFile(suitePath, JSON.stringify(suite));

    const fromObject = planSuiteObject(suite, { datasets, k: 2 });
    const fromFile = await planSuiteFile(suitePath, { datasets, k: 2 });
    expect(fromObject.ok).toBe(true);
    expect(fromFile.digest).toBe(fromObject.digest);
    expect(fromFile.trialIds).toEqual(["ask#q1:1", "ask#q1:2", "ask#q2:1", "ask#q2:2"]);
    expect(await readFile(suitePath, "utf8")).toContain("scheduling");
  });

  it("compiles a two-arm experiment with a fixed selection and seeded order", () => {
    const suite = schedulingSuite();
    const config = {
      id: "dispatch-ab",
      variable: "target" as const,
      seed: "seed-42",
      arms: [
        { id: "control", targetId: "target-a" },
        { id: "candidate", targetId: "target-b" },
      ],
    };
    const first = compileTwoArmExperiment({ suite, config });
    const second = compileTwoArmExperiment({ suite, config });
    expect(first.blockers).toEqual([]);
    expect(first.order).toEqual(second.order);
    expect([...first.order].sort()).toEqual(["candidate", "control"]);
    expect(first.arms[0]?.trialIds).toEqual(first.arms[1]?.trialIds);
    expect(first.arms[0]?.digest).not.toBe(first.arms[1]?.digest);
    expect(first.digest).toBe(second.digest);

    const sameTarget = compileTwoArmExperiment({
      suite,
      config: { ...config, arms: [{ id: "a", targetId: "same" }, { id: "b", targetId: "same" }] },
    });
    expect(sameTarget.blockers).toContainEqual(expect.objectContaining({ code: "EXPERIMENT_VARIABLE_UNCHANGED" }));

    const oneArm = compileTwoArmExperiment({ suite, config: { ...config, arms: [{ id: "only", targetId: "x" }] } });
    expect(oneArm.blockers).toContainEqual(expect.objectContaining({ code: "EXPERIMENT_ARMS" }));
  });

  it("starts from the scheduling starter suite and plans it", () => {
    const suite = schedulingStarterSuite();
    expect(suite.id).toBe("scheduling");
    expect(suite.tasks[0]?.id).toBe("missing-region");
    const plan = planSuiteObject(suite);
    expect(plan.ok).toBe(true);
    expect(plan.trialIds).toEqual(["missing-region:1"]);
  });
});
