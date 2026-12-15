import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const logs: string[] = [];
const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });

afterEach(() => {
  logs.length = 0;
});

void logSpy;

function jsonLogs(): any {
  const line = [...logs].reverse().find((entry) => entry.trim().startsWith("{"));
  return line ? JSON.parse(line) : undefined;
}

describe("evals isolation CLI (EVL-12)", () => {
  it("runs the default isolation fixture scenario", async () => {
    expect(await main(["isolation", "run", "--json"])).toBe(0);
    const data = jsonLogs().data;
    expect(data.verdict).toBe("isolated");
    expect(data.checks).toHaveLength(9);
    expect(data.checks.every((check: { status: string }) => check.status === "passed")).toBe(true);
  });
});
