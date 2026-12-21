import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const suiteYaml = `schemaVersion: "1.0"
id: replay-suite
title: Replay suite
suiteKind: regression
tasks:
  - id: book
    title: Book slots
    turns:
      - content: Book slot A then slot B.
    graders:
      - type: text
        op: contains
        value: booked
      - type: tool_calls
        op: must_call
        name: book
    referenceSolution:
      finalOutput: booked both
      toolCalls:
        - id: c1
          name: book
          arguments: { slot: A }
          status: ok
        - id: c2
          name: book
          arguments: { slot: B }
          status: ok
`;

const targetYaml = `id: fixture
title: Fixture
adapter: fixture
`;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "evals-replay-cli-"));
  const suitePath = join(dir, "suite.yaml");
  const targetPath = join(dir, "fixture.yaml");
  const bundle = join(dir, "bundle");
  await writeFile(suitePath, suiteYaml);
  await writeFile(targetPath, targetYaml);
  expect(await main(["run", suitePath, "--target", targetPath, "--out", bundle, "--no-db"])).toBe(0);
  return { dir, suitePath, targetPath, bundle };
}

describe("evals replay CLI (EVL-11)", () => {
  it("records, regrades offline into new evidence, and replays without touching the recording", async () => {
    const { dir, suitePath, bundle } = await setup();
    const recordingPath = join(dir, "recording.json");
    expect(
      await main(["replay", "create", bundle, "--suite", suitePath, "--task", "book", "--out", recordingPath, "--fixture-revision", "fx-1", "--json"]),
    ).toBe(0);
    const recording = jsonLogs().data;
    expect(recording.calls).toHaveLength(2);
    const recordingBefore = await readFile(recordingPath, "utf8");

    const evidencePath = join(dir, "evidence.json");
    expect(await main(["replay", "regrade", recordingPath, "--suite", suitePath, "--out", evidencePath, "--json"])).toBe(0);
    const evidence = jsonLogs().data;
    expect(evidence.passed).toBe(true);
    expect(evidence.verifications).toHaveLength(2);
    expect(evidence.verifications[0]).toMatchObject({
      schemaVersion: "1.0",
      status: "passed",
      expected: expect.stringContaining("final output contains"),
      verifier: expect.objectContaining({ version: "0.2.0", type: "text" }),
      source: expect.objectContaining({ kind: "recording", id: recording.recordingId }),
    });
    expect(evidence.verifications[1]).toMatchObject({
      status: "passed",
      source: expect.objectContaining({ kind: "recording", id: recording.recordingId }),
    });
    expect(await readFile(recordingPath, "utf8")).toBe(recordingBefore);

    // A stricter suite regrades to failed evidence; prior evidence is untouched.
    const stricterPath = join(dir, "stricter.yaml");
    await writeFile(stricterPath, suiteYaml.replace("value: booked", "value: cancelled"));
    // Turns are unchanged, so regrade remains usable under the stricter grader.
    expect(await main(["replay", "regrade", recordingPath, "--suite", stricterPath, "--json"])).toBe(0);
    expect(jsonLogs().data.passed).toBe(false);
    expect(jsonLogs().data.verifications[0]).toMatchObject({
      status: "failed",
      errorCategory: "assertion_failed",
    });
    expect(JSON.parse(await readFile(evidencePath, "utf8")).passed).toBe(true);

    const replayBundle = join(dir, "replay-bundle");
    expect(
      await main(["replay", "run", recordingPath, "--suite", suitePath, "--out", replayBundle, "--fixture-revision", "fx-1", "--json"]),
    ).toBe(0);
    const manifest = JSON.parse(await readFile(join(replayBundle, "manifest.json"), "utf8"));
    expect(manifest.mode).toBe("replay");
    expect(existsSync(join(replayBundle, "trials.jsonl"))).toBe(true);
    expect(await readFile(recordingPath, "utf8")).toBe(recordingBefore);
  });

  it("rejects swapped turns and revoked recordings before dispatch, with zero live effects", async () => {
    const { dir, suitePath, bundle } = await setup();
    const recordingPath = join(dir, "recording.json");
    expect(
      await main(["replay", "create", bundle, "--suite", suitePath, "--task", "book", "--out", recordingPath, "--fixture-revision", "fx-1"]),
    ).toBe(0);

    const swappedSuite = join(dir, "swapped.yaml");
    await writeFile(swappedSuite, suiteYaml.replace("Book slot A then slot B.", "Book slot B then slot A."));
    const swappedOut = join(dir, "swapped-bundle");
    await expect(
      main(["replay", "run", recordingPath, "--suite", swappedSuite, "--out", swappedOut]),
    ).rejects.toThrow(/turns do not match/);
    expect(existsSync(swappedOut)).toBe(false);

    expect(await main(["replay", "revoke", recordingPath, "--at", "2026-01-02T00:00:00.000Z"])).toBe(0);
    await expect(main(["replay", "regrade", recordingPath, "--suite", suitePath])).rejects.toThrow(/withdrawn/);
    await expect(
      main(["replay", "run", recordingPath, "--suite", suitePath, "--out", join(dir, "revoked-bundle")]),
    ).rejects.toThrow(/withdrawn/);
    expect(existsSync(join(dir, "revoked-bundle"))).toBe(false);
  });

  it("rejects a tampered recording with a missing observation", async () => {
    const { dir, suitePath, bundle } = await setup();
    const recordingPath = join(dir, "recording.json");
    expect(
      await main(["replay", "create", bundle, "--suite", suitePath, "--task", "book", "--out", recordingPath]),
    ).toBe(0);
    const recording = JSON.parse(await readFile(recordingPath, "utf8"));
    recording.execution.toolCalls = recording.execution.toolCalls.slice(0, 1);
    await writeFile(recordingPath, JSON.stringify(recording));
    await expect(main(["replay", "regrade", recordingPath, "--suite", suitePath])).rejects.toThrow(/digest|bindings/);
  });
});

describe("evals compare controlled agreement (EVL-15)", () => {
  it("reports identical arms as controlled in both JSON and table formats", async () => {
    const { dir, suitePath, bundle } = await setup();
    const second = join(dir, "bundle-2");
    const targetPath = join(dir, "fixture.yaml");
    expect(await main(["run", suitePath, "--target", targetPath, "--out", second, "--no-db"])).toBe(0);

    expect(await main(["compare", bundle, second, "--no-db", "--json"])).toBe(0);
    const json = jsonLogs();
    expect(json.data.report.controlled).toMatchObject({ controlled: true, label: "identical" });
    expect(json.data.controlled).toMatchObject({ controlled: true });

    logs.length = 0;
    expect(await main(["compare", bundle, second, "--no-db"])).toBe(0);
    expect(logs.join("\n")).toContain("controlled: yes (identical)");
  });
});

describe("evals lineage withdrawal gates replay (EVL-20)", () => {
  it("records lineage on create, then denies regrade after withdrawal", async () => {
    const { dir, suitePath, bundle } = await setup();
    const recordingPath = join(dir, "recording.json");
    const registryPath = join(dir, "lineage.json");
    expect(
      await main(["replay", "create", bundle, "--suite", suitePath, "--task", "book", "--out", recordingPath, "--fixture-revision", "fx-1", "--lineage", registryPath, "--json"]),
    ).toBe(0);
    const recordingId = jsonLogs().data.recordingId as string;
    expect(await main(["replay", "regrade", recordingPath, "--suite", suitePath, "--lineage", registryPath, "--json"])).toBe(0);
    expect(jsonLogs().data.passed).toBe(true);

    expect(await main(["lineage", "withdraw", recordingId, "--registry", registryPath, "--reason", "fixture recalled", "--json"])).toBe(0);
    await expect(
      main(["replay", "regrade", recordingPath, "--suite", suitePath, "--lineage", registryPath]),
    ).rejects.toThrow(/withdrawn/);
    expect(await main(["lineage", "status", recordingId, "--registry", registryPath, "--json"])).toBe(0);
    expect(jsonLogs().data.withdrawn.reason).toBe("fixture recalled");
    expect(jsonLogs().data.eligibility.eligible).toBe(false);
  });
});
