import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listManagedRuntimes, startManagedRuntime, stopManagedRuntime } from "../src/managed-runtime.js";

let dir;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

function fakeRunner(calls: string[][], upCode = 1) {
  return async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    if (args[0] === "info") return { code: 0, stdout: "info", stderr: "" };
    if (args[0] === "compose" && args[1] === "version") return { code: 0, stdout: "compose version", stderr: "" };
    if (args.includes("up")) return { code: upCode, stdout: upCode === 0 ? "started" : "", stderr: upCode === 0 ? "" : "compose failed" };
    if (args.includes("down")) return { code: 0, stdout: "stopped", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

describe("managed agent-server runtime", () => {
  it("records a failed compose start and cleans up the record", async () => {
    dir = await mkdtemp(join(tmpdir(), "evals-runtime-"));
    const agentDir = join(dir, "agent-server");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "docker-compose.yml"), "services: {}\n", "utf8");
    const runtimesPath = join(dir, "runtimes.json");
    const calls: string[][] = [];
    await expect(startManagedRuntime({
      agentServerDir: agentDir,
      runtimesPath,
      runner: fakeRunner(calls, 1),
    })).rejects.toThrow(/compose failed/);
    const records = await listManagedRuntimes(runtimesPath);
    expect(records).toHaveLength(1);
    const record = records[0];
    if (!record) throw new Error("managed runtime record was not saved");
    expect(record.status).toBe("failed");
    const override = await readFile(record.overrideFile, "utf8");
    expect(override).toContain("SERVER_PRINCIPAL_ROLE: admin");
    expect(override).toContain("1.1.1.1");
    expect(override).toContain("8.8.8.8");
    expect(override).toMatch(/PUBLIC_BASE_URL: http:\/\/127\.0\.0\.1:\d+/);
    expect(calls.some((call) => call.includes("-p") && call.includes("up"))).toBe(true);
    expect(calls.some((call) => call.includes("api") && call.includes("knowledge-worker"))).toBe(true);
  });

  it("streams compose lines as monotonic progress events", async () => {
    dir = await mkdtemp(join(tmpdir(), "evals-runtime-"));
    const agentDir = join(dir, "agent-server");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "docker-compose.yml"), "services: {}\n", "utf8");
    const runtimesPath = join(dir, "runtimes.json");
    const runner = async (
      command: string,
      args: string[],
      options?: { onLine?: (line: string, stream: "stdout" | "stderr") => void },
    ) => {
      if (args[0] === "info") return { code: 0, stdout: "info", stderr: "" };
      if (args[0] === "compose" && args[1] === "version") return { code: 0, stdout: "compose version", stderr: "" };
      if (args.includes("up")) {
        options?.onLine?.("Image pgvector/pgvector Pulling", "stderr");
        options?.onLine?.(" Container evals-test-postgres-1 Creating", "stdout");
        options?.onLine?.(" Container evals-test-postgres-1 Started", "stdout");
        return { code: 1, stdout: "", stderr: "boom" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const events: Array<{ phase: string; percent: number; line?: string }> = [];
    await expect(startManagedRuntime({
      agentServerDir: agentDir,
      runtimesPath,
      runner,
      onProgress: (event) => events.push(event),
    })).rejects.toThrow(/boom/);
    expect(events.length).toBeGreaterThan(3);
    const percents = events.map((event) => event.percent);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(events.at(-1)?.phase).toBe("Failed");
    expect(events.some((event) => event.phase === "Pulling images")).toBe(true);
    expect(events.some((event) => event.line?.includes("Creating"))).toBe(true);
    expect(events.some((event) => event.line?.includes("Started"))).toBe(true);
  });

  it("force-removes leftover project containers and networks after down", async () => {
    dir = await mkdtemp(join(tmpdir(), "evals-runtime-"));
    const runtimesPath = join(dir, "runtimes.json");
    await writeFile(runtimesPath, JSON.stringify({
      runtimes: [{
        id: "run-2",
        projectName: "run-2",
        composeFile: join(dir, "docker-compose.yml"),
        overrideFile: join(dir, "override.yaml"),
        hostPort: 4200,
        baseUrl: "http://127.0.0.1:4200",
        status: "ready",
        keepVolumes: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
    }), "utf8");
    const calls: string[][] = [];
    const runner = async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (args[0] === "info") return { code: 0, stdout: "info", stderr: "" };
      if (args[0] === "compose" && args[1] === "version") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "compose" && args.includes("down")) return { code: 0, stdout: "down", stderr: "" };
      if (args[0] === "ps" && args[1] === "-aq") return { code: 0, stdout: "container-1", stderr: "" };
      if (args[0] === "network" && args[1] === "ls") return { code: 0, stdout: "network-1", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    await stopManagedRuntime("run-2", { runtimesPath, runner });
    expect(calls.some((call) => call.includes("rm") && call.includes("container-1"))).toBe(true);
    expect(calls.some((call) => call.includes("network") && call.includes("network-1"))).toBe(true);
  });

  it("stops a managed runtime and removes volumes by default", async () => {
    dir = await mkdtemp(join(tmpdir(), "evals-runtime-"));
    const runtimesPath = join(dir, "runtimes.json");
    await writeFile(runtimesPath, JSON.stringify({
      runtimes: [{
        id: "run-1",
        projectName: "run-1",
        composeFile: join(dir, "docker-compose.yml"),
        overrideFile: join(dir, "override.yaml"),
          hostPort: 4100,
        baseUrl: "http://127.0.0.1:4100",
        status: "ready",
        keepVolumes: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
    }), "utf8");
    const calls: string[][] = [];
    const stopped = await stopManagedRuntime("run-1", {
      runtimesPath,
      runner: fakeRunner(calls, 0),
    });
    expect(stopped.status).toBe("stopped");
    const down = calls.find((call) => call.includes("down"));
    expect(down).toContain("-v");
  });
});
