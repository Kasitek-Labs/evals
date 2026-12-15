import { createServer } from "node:http";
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

async function startJudgeServer(mode: "stable" | "biased") {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const user = String(body.messages?.[1]?.content ?? "");
    const score = mode === "biased" ? 0.99 : user.includes("good") ? 0.9 : 0.1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ score }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

const corpus = {
  rubric: { rubric: "Be helpful and concise.", rubricId: "helpfulness", rubricRevision: "r3", min: 0.7 },
  cases: [
    { id: "g1", output: "good answer one", expectedLabel: "pass" },
    { id: "g2", output: "good answer two", expectedLabel: "pass" },
    { id: "g3", output: "good answer three", expectedLabel: "pass" },
    { id: "b1", output: "bad answer one", expectedLabel: "fail" },
    { id: "b2", output: "bad answer two", expectedLabel: "fail" },
    { id: "b3", output: "bad answer three", expectedLabel: "fail" },
  ],
};

describe("evals judge calibrate CLI (EVL-17)", () => {
  it("qualifies a stable judge and rejects a biased one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-judge-cli-"));
    const corpusPath = join(dir, "corpus.json");
    await writeFile(corpusPath, JSON.stringify(corpus));
    for (const [mode, expectedCode, expectedQualified] of [
      ["stable", 0, true],
      ["biased", 1, false],
    ] as const) {
      const { server, baseUrl } = await startJudgeServer(mode);
      try {
        const targetPath = join(dir, `judge-${mode}.yaml`);
        await writeFile(
          targetPath,
          `id: judge-${mode}\ntitle: Judge ${mode}\nadapter: model-direct\nprovider: openai\nmodel: judge-model\nbaseUrl: ${baseUrl}/v1\napiKey: test\n`,
        );
        const out = join(dir, `report-${mode}.json`);
        const code = await main(["judge", "calibrate", corpusPath, "--judge-target", targetPath, "--out", out, "--repeats", "1", "--json"]);
        expect(code, mode).toBe(expectedCode);
        const report = JSON.parse(await readFile(out, "utf8"));
        expect(report.qualified, mode).toBe(expectedQualified);
        expect(report.qualification.rubricRevision).toBe("r3");
        expect(jsonLogs().data.qualified).toBe(expectedQualified);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
});
