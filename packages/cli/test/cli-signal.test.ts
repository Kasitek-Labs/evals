import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

async function waitFor(path: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe("CLI signal cleanup", () => {
  it("flushes a cancelled bundle on SIGINT", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-cli-signal-"));
    const script = join(dir, "hang.mjs");
    await writeFile(script, "process.stdin.resume(); setInterval(() => {}, 1000);\n", "utf8");
    const suite = join(dir, "suite.yaml");
    await writeFile(suite, `schemaVersion: "1.0"
id: signal
title: Signal
suiteKind: regression
tasks:
  - id: hang
    title: Hang
    turns:
      - content: wait
    graders:
      - type: text
        op: contains
        value: never
    referenceSolution:
      finalOutput: never
`, "utf8");
    const target = join(dir, "target.yaml");
    await writeFile(target, `id: hang-cli
title: Hang CLI
adapter: cli-process
command: ${JSON.stringify(process.execPath)}
args: [${JSON.stringify(script)}]
timeoutMs: 60000
`, "utf8");
    const out = join(dir, "bundle");
    const child = spawn(process.execPath, [
      join(process.cwd(), "packages/cli/dist/cli.js"),
      "run",
      suite,
      "--target",
      target,
      "--out",
      out,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    await waitFor(join(out, "manifest.json"));
    child.kill("SIGINT");
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
    const summary = JSON.parse(await readFile(join(out, "summary.json"), "utf8"));
    expect(summary.status).toBe("cancelled");
    await access(join(out, "checksums.sha256"));
  }, 30_000);
});
