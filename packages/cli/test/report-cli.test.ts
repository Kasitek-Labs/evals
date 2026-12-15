import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const logs: string[] = [];
const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

afterEach(() => {
  logs.length = 0;
});

void logSpy;
void errorSpy;

function jsonLogs(): any {
  const line = [...logs].reverse().find((entry) => entry.trim().startsWith("{"));
  return line ? JSON.parse(line) : undefined;
}

const suiteYaml = `schemaVersion: "1.0"
id: report-suite
title: Report suite
suiteKind: regression
tasks:
  - id: hello
    title: Hello
    turns:
      - content: Say hello.
    graders:
      - type: text
        op: contains
        value: hello
    referenceSolution:
      finalOutput: hello
`;

const targetYaml = `id: fixture
title: Fixture
adapter: fixture
`;

describe("evals report CLI (EVL-21)", () => {
  it("emits a portable passed verdict for a committed fixture bundle and agrees in table form", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-report-cli-"));
    const suitePath = join(dir, "suite.yaml");
    const targetPath = join(dir, "fixture.yaml");
    const bundle = join(dir, "bundle");
    const bundle2 = join(dir, "bundle-2");
    await writeFile(suitePath, suiteYaml);
    await writeFile(targetPath, targetYaml);
    expect(await main(["run", suitePath, "--target", targetPath, "--out", bundle, "--no-db"])).toBe(0);
    expect(await main(["run", suitePath, "--target", targetPath, "--out", bundle2, "--no-db"])).toBe(0);

    const out = join(dir, "report.json");
    expect(await main(["report", bundle, "--compare", bundle2, "--out", out, "--json"])).toBe(0);
    const data = jsonLogs().data;
    expect(data.verdict).toBe("passed");
    expect(data.exitCode).toBe(0);
    expect(data.qualificationSummary.suiteId).toBe("report-suite");
    expect(data.evidence.commitDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(data.comparison.controlled.controlled).toBe(true);
    const written = JSON.parse(await readFile(out, "utf8"));
    expect(written.verdict).toBe("passed");

    logs.length = 0;
    expect(await main(["report", bundle])).toBe(0);
    expect(logs.join("\n")).toContain("verdict: passed (exit 0)");
    expect(logs.join("\n")).toContain("qualification:");
  });

  it("returns invalid (exit 2) for tampered bundles without leaking content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-report-tamper-"));
    const suitePath = join(dir, "suite.yaml");
    const targetPath = join(dir, "fixture.yaml");
    const bundle = join(dir, "bundle");
    await writeFile(suitePath, suiteYaml);
    await writeFile(targetPath, targetYaml);
    expect(await main(["run", suitePath, "--target", targetPath, "--out", bundle, "--no-db"])).toBe(0);
    await writeFile(join(bundle, "trials.jsonl"), "{}\n");
    const code = await main(["report", bundle, "--json"]);
    expect(code).toBe(2);
    expect(jsonLogs().data.verdict).toBe("invalid");
    expect(jsonLogs().data.invalidReasons.join(" ")).toContain("not committed release evidence");
  });
});
