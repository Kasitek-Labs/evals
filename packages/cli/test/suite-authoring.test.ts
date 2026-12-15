import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planSuiteFile } from "@kasitek/evals-core";
import { main } from "../src/cli.js";

const logs: string[] = [];
const errors: string[] = [];
const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });

afterEach(() => {
  logs.length = 0;
  errors.length = 0;
});

void logSpy;
void errorSpy;

function jsonLogs(): any {
  const line = [...logs].reverse().find((entry) => entry.trim().startsWith("{"));
  return line ? JSON.parse(line) : undefined;
}

const targetYaml = `id: fixture
title: Fixture
adapter: fixture
`;

describe("evals suite/experiment authoring CLI (EVL-08)", () => {
  it("creates, plans, exports and revises a scheduling suite with CAS protection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-suite-cli-"));
    const suitePath = join(dir, "scheduling.yaml");

    expect(await main(["suite", "create", suitePath])).toBe(0);
    expect(existsSync(suitePath)).toBe(true);

    expect(await main(["suite", "hash", suitePath, "--json"])).toBe(0);
    const hash = jsonLogs().data.hash as string;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    expect(await main(["suite", "plan", suitePath, "--json"])).toBe(0);
    const planned = jsonLogs();
    expect(planned.ok).toBe(true);
    expect(planned.data.trialIds).toEqual(["missing-region:1"]);
    // CLI digest matches the shared core file plan exactly.
    const corePlan = await planSuiteFile(suitePath);
    expect(planned.data.digest).toBe(corePlan.digest);

    const exported = join(dir, "exported", "scheduling.json");
    expect(await main(["suite", "export", suitePath, "--out", exported])).toBe(0);
    expect(await readFile(exported, "utf8")).toContain("missing-region");
    expect(await main(["suite", "plan", exported, "--json"])).toBe(0);
    expect(jsonLogs().data.digest).toBe(planned.data.digest);

    // Stale revise is refused; correct hash revises.
    const revisedSuite = join(dir, "revised.yaml");
    const original = await readFile(suitePath, "utf8");
    await writeFile(revisedSuite, original.replace("Dispatch behavior", "Dispatch behavior v2"));
    await expect(
      main(["suite", "revise", suitePath, "--from", revisedSuite, "--expected-hash", "0".repeat(64)]),
    ).rejects.toThrow(/stale/);
    expect(await readFile(suitePath, "utf8")).toBe(original);

    expect(await main(["suite", "revise", suitePath, "--from", revisedSuite, "--expected-hash", hash])).toBe(0);
    expect(await readFile(suitePath, "utf8")).toContain("Dispatch behavior v2");
  });

  it("plans a two-arm experiment with matching arm selections", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-experiment-cli-"));
    const suitePath = join(dir, "scheduling.yaml");
    expect(await main(["suite", "create", suitePath])).toBe(0);
    expect(
      await main([
        "experiment", "plan", suitePath,
        "--arm", "control=target-a",
        "--arm", "candidate=target-b",
        "--seed", "seed-7",
        "--json",
      ]),
    ).toBe(0);
    const data = jsonLogs().data;
    expect(data.arms).toHaveLength(2);
    expect(data.arms[0].trialIds).toEqual(data.arms[1].trialIds);
    expect(data.arms[0].digest).not.toBe(data.arms[1].digest);
    expect([...data.order].sort()).toEqual(["candidate", "control"]);
  });

  it("selects a scoped baseline without an Agents installation, immune to later suite edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-baseline-cli-"));
    const suitePath = join(dir, "scheduling.yaml");
    const targetPath = join(dir, "fixture.yaml");
    const bundle = join(dir, "bundle");
    const db = join(dir, "evals.db");
    await writeFile(targetPath, targetYaml);
    expect(await main(["suite", "create", suitePath])).toBe(0);
    expect(await main(["suite", "hash", suitePath, "--json"])).toBe(0);
    const hash = jsonLogs().data.hash as string;

    expect(await main(["run", suitePath, "--target", targetPath, "--out", bundle, "--db", db])).toBe(0);
    expect(await main(["baseline", "set", bundle, "--db", db, "--json"])).toBe(0);
    const baseline = jsonLogs().data;
    expect(baseline.suiteId).toBe("scheduling");

    // Revise the suite file; the scoped baseline must not silently change.
    const revisedSuite = join(dir, "revised.yaml");
    await writeFile(revisedSuite, (await readFile(suitePath, "utf8")).replace("Dispatch behavior", "Dispatch behavior v2"));
    expect(await main(["suite", "revise", suitePath, "--from", revisedSuite, "--expected-hash", hash])).toBe(0);

    expect(await main(["baseline", "show", "--suite", "scheduling", "--db", db, "--json"])).toBe(0);
    const shown = jsonLogs().data;
    const records = Array.isArray(shown) ? shown : [shown];
    expect(records).toEqual(expect.arrayContaining([expect.objectContaining({ runId: baseline.runId, suiteId: "scheduling" })]));
  });
});
