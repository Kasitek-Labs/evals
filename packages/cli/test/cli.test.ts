import { mkdtemp, writeFile } from "node:fs/promises";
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

const suite = `schemaVersion: "1.0"
id: cli-smoke
title: CLI smoke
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

const target = `id: fixture
title: Fixture
adapter: fixture
`;

async function writeFixtures(): Promise<{ suite: string; target: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "evals-cli-test-"));
  const suitePath = join(dir, "suite.yaml");
  const targetPath = join(dir, "target.yaml");
  await writeFile(suitePath, suite, "utf8");
  await writeFile(targetPath, target, "utf8");
  return { suite: suitePath, target: targetPath, dir };
}

describe("kasitek-evals CLI", () => {
  it("validates a suite", async () => {
    const { suite } = await writeFixtures();
    expect(await main(["validate", suite])).toBe(0);
    expect(logs.join("\n")).toContain("validated cli-smoke");
  });

  it("runs, inspects and compares bundles", async () => {
    const { suite, target, dir } = await writeFixtures();
    const first = join(dir, "run-a");
    const second = join(dir, "run-b");
    expect(await main(["run", suite, "--target", target, "--trials", "1", "--out", first])).toBe(0);
    expect(await main(["run", suite, "--target", target, "--trials", "1", "--out", second])).toBe(0);
    expect(await main(["inspect", first])).toBe(0);
    expect(logs.join("\n")).toContain("100%");
    expect(await main(["compare", first, second])).toBe(0);
    expect(logs.join("\n")).toContain("| hello |");
  });

  it("checks target health and reports usage errors", async () => {
    const { target } = await writeFixtures();
    expect(await main(["health", "--target", target])).toBe(0);
    expect(logs.join("\n")).toContain("fixture target is always available");
    await expect(main(["run"])).rejects.toThrow(/requires <suite>/);
  });

  it("emits JSON envelopes", async () => {
    const { suite } = await writeFixtures();
    expect(await main(["validate", suite, "--json"])).toBe(0);
    const payload = JSON.parse(logs.at(-1)!);
    expect(payload.ok).toBe(true);
    expect(payload.data.suite).toBe("cli-smoke");
  });
});

// Keep spies alive for the module lifetime.
void logSpy;
void errorSpy;
