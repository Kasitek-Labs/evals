import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalTrialFingerprint,
  compareHostedRuns,
  compileHostedPlan,
  executeHostedTrial,
  hostedTrialOutcome,
  type HostRuntimeOptions,
  type HostedRunSnapshot,
  type HostedSuite,
  type HostedTarget,
  type HostedTrialRecord,
} from "../src/index.js";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const cliScript = join(repoRoot, "packages/cli/dist/cli.js");

const RESPONSES: Record<string, string> = {
  equals: "HELLO THERE",
  contains: "Refunds available within 30 days.",
  regex: "ORDER-42",
  failing: "wrong answer",
};

interface FixtureAgent {
  url: string;
  requests: Array<{ path: string; input: string }>;
  waitForRequest: (predicate: (entry: { path: string; input: string }) => boolean) => Promise<void>;
  close: () => Promise<void>;
}

async function startFixtureAgent(): Promise<FixtureAgent> {
  const requests: Array<{ path: string; input: string }> = [];
  const waiters: Array<{ predicate: (entry: { path: string; input: string }) => boolean; resolve: () => void }> = [];
  const timers = new Set<NodeJS.Timeout>();
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let input = "";
      try {
        const payload = JSON.parse(body || "{}") as { input?: unknown };
        input = typeof payload.input === "string" ? payload.input : "";
      } catch {
        input = "";
      }
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const entry = { path, input };
      requests.push(entry);
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        if (waiters[index]!.predicate(entry)) {
          waiters[index]!.resolve();
          waiters.splice(index, 1);
        }
      }
      const respond = (status: number, payload?: unknown) => {
        if (res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };
      if (input === "slow") {
        const timer = setTimeout(() => {
          timers.delete(timer);
          respond(200, { output: "slow done" });
        }, 4000);
        timers.add(timer);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      if (input === "malformed") {
        respond(500);
        return;
      }
      if (input === "failing" && path === "/good") {
        respond(200, { output: "Hello there" });
        return;
      }
      respond(200, { output: RESPONSES[input] ?? "ok" });
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    waitForRequest(predicate) {
      const existing = requests.find(predicate);
      if (existing) return Promise.resolve();
      return new Promise<void>((resolveWait) => waiters.push({ predicate, resolve: resolveWait }));
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(cwd: string, args: string[], options: { env?: Record<string, string> } = {}): Promise<CliResult> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cliScript, ...args], {
      cwd,
      env: { ...process.env, EVALS_CLI_PATH: cliScript, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

function lastJsonLine(stdout: string): any {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]!);
    } catch {
      // progress event line; keep scanning backwards
    }
  }
  throw new Error(`No JSON output found: ${stdout.slice(0, 500)}`);
}

function paritySuiteYaml(id: string, title: string): string {
  return `schemaVersion: "1.0"
id: ${id}
title: ${title}
suiteKind: regression
tasks:
  - id: equals
    title: Equals case
    turns:
      - content: equals
    graders:
      - type: text
        op: exact
        value: Hello there
        caseSensitive: false
        label: equals:equals
  - id: contains
    title: Contains case
    turns:
      - content: contains
    graders:
      - type: text
        op: contains
        value: refund
        caseSensitive: false
        label: contains:contains
  - id: regex
    title: Regex case
    turns:
      - content: regex
    graders:
      - type: text
        op: regex
        value: "^order-[0-9]+$"
        flags: i
        label: regex:regex
  - id: failing
    title: Failing case
    turns:
      - content: failing
    graders:
      - type: text
        op: exact
        value: Hello there
        caseSensitive: false
        label: failing:equals
  - id: malformed
    title: Malformed case
    turns:
      - content: malformed
    graders:
      - type: text
        op: exact
        value: Hello there
        caseSensitive: false
        label: malformed:equals
`;
}

function cancelSuiteYaml(): string {
  return `schemaVersion: "1.0"
id: parity-cancel
title: Cancellation suite
suiteKind: regression
tasks:
  - id: slow
    title: Slow case
    turns:
      - content: slow
    graders:
      - type: text
        op: exact
        value: slow done
        caseSensitive: false
        label: slow:equals
`;
}

function targetYaml(id: string, baseUrl: string, path: string): string {
  return `id: ${id}
title: ${id}
adapter: http-json
baseUrl: ${baseUrl}
request:
  method: POST
  path: ${path}
  bodyTemplate:
    input: "\${prompt}"
response:
  outputPath: output
timeoutMs: 10000
`;
}

function hostedSuite(id: string, name: string, version = 1): HostedSuite {
  return {
    id,
    name,
    version,
    cases: [
      { id: "equals", title: "Equals case", input: "equals", expected: "Hello there", grader: { type: "equals" } },
      { id: "contains", title: "Contains case", input: "contains", expected: "refund", grader: { type: "contains" } },
      { id: "regex", title: "Regex case", input: "regex", expected: "^order-[0-9]+$", grader: { type: "regex" } },
      { id: "failing", title: "Failing case", input: "failing", expected: "Hello there", grader: { type: "equals" } },
      { id: "malformed", title: "Malformed case", input: "malformed", expected: "Hello there", grader: { type: "equals" } },
    ],
  };
}

function hostedTarget(id: string, url: string, path = "/agent"): HostedTarget {
  return {
    id,
    name: id,
    kind: "http-json",
    config: { url: `${url}${path}`, method: "POST", requestTemplate: '{"input":"{{input}}"}', outputPath: "output", timeoutMs: 10_000 },
  };
}

function runtime(): HostRuntimeOptions {
  return {
    storage: { recordTrial() {} },
    network: {
      policy: { allowHttpTargets: true, allowPrivateTargets: true, timeoutMs: 10_000 },
      fetch,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    },
    credentials: { async resolve() { return null; } },
  };
}

function semanticTrial(trial: any) {
  return {
    taskId: trial.taskId,
    taskTitle: trial.taskTitle,
    status: trial.status,
    passed: trial.passed,
    score: trial.score,
    hardGateViolations: trial.hardGateViolations,
    executionStatus: trial.execution.status,
    executionError: trial.execution.error ?? null,
    finalOutput: trial.execution.finalOutput,
    failureCategory: trial.failureCategory ?? null,
    grades: trial.grades.map((grade: any) => ({
      type: grade.type,
      label: grade.label,
      status: grade.status,
      score: grade.score,
      message: grade.message,
    })),
  };
}

function recordsForSuite(suite: HostedSuite, snapshot: HostedRunSnapshot, outcomes: any[]): HostedTrialRecord[] {
  return suite.cases.map((entry, index) => {
    const outcome = outcomes[index]!;
    return {
      caseId: entry.id,
      caseTitle: entry.title,
      input: entry.input,
      expected: entry.expected,
      ...(entry.grader ? { grader: entry.grader } : {}),
      status: outcome.status,
      actual: outcome.actual,
      error: outcome.error,
    };
  });
}

describe("cross-host canonical parity", () => {
  let agent: FixtureAgent;
  let work: string;
  let directServer: any;
  let directBase: string;

  beforeAll(async () => {
    agent = await startFixtureAgent();
    work = await mkdtemp(join(tmpdir(), "evals-cross-host-"));
    await mkdir(join(work, "suites"), { recursive: true });
    await mkdir(join(work, "targets"), { recursive: true });
    await mkdir(join(work, "results"), { recursive: true });
    await writeFile(join(work, "suites/parity.yaml"), paritySuiteYaml("parity-suite", "Cross-host parity suite"), "utf8");
    await writeFile(join(work, "suites/parity-v2.yaml"), paritySuiteYaml("parity-suite-v2", "Cross-host parity suite v2"), "utf8");
    await writeFile(join(work, "suites/cancel.yaml"), cancelSuiteYaml(), "utf8");
    await writeFile(join(work, "targets/parity-agent.yaml"), targetYaml("parity-agent", agent.url, "/agent"), "utf8");
    await writeFile(join(work, "targets/parity-baseline.yaml"), targetYaml("parity-baseline", agent.url, "/good"), "utf8");
    const serverModule: any = await import("../../server/server.mjs");
    directServer = serverModule.createEvalsServer({ root: work, autoImport: false, cliPath: cliScript });
    await new Promise<void>((resolveListen) => directServer.listen(0, "127.0.0.1", resolveListen));
    const address = directServer.address() as { port: number };
    directBase = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (directServer) {
      directServer.closeAllConnections?.();
      await new Promise<void>((resolveClose) => directServer.close(() => resolveClose()));
    }
    await agent?.close();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("matches CLI, direct server and hosted adapter trials for passing, failing and malformed cases", async () => {
    // 1. CLI run over the deterministic HTTP fixture.
    const cli = await runCli(work, [
      "run", "suites/parity.yaml",
      "--target", "targets/parity-agent.yaml",
      "--trials", "1",
      "--concurrency", "1",
      "--out", "results/cli-parity",
      "--no-db",
      "--json",
    ]);
    expect(cli.code, cli.stderr).toBe(0);
    const cliPayload = lastJsonLine(cli.stdout);
    expect(cliPayload.ok).toBe(true);
    const cliSummary = cliPayload.data.summary;
    expect(cliSummary.totalTrials).toBe(5);
    const cliTrials = (await readFile(join(work, "results/cli-parity/trials.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(cliTrials).toHaveLength(5);

    // 2. Direct eval server runs the identical suite/target in a subprocess.
    const directStart = await fetch(`${directBase}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suite: "suites/parity.yaml", target: "targets/parity-agent.yaml", trials: 1, concurrency: 1 }),
    });
    expect(directStart.status).toBe(202);
    const directRun = await directStart.json() as { id: string };
    let directStatus: any;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      directStatus = await (await fetch(`${directBase}/api/runs/${directRun.id}/status`)).json();
      if (directStatus.status !== "running" && directStatus.status !== "queued") break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
    expect(directStatus.status).not.toBe("running");
    expect(directStatus.summary?.totalTrials).toBe(5);
    const directResult = await (await fetch(`${directBase}/api/results/${directStatus.bundle}`)).json();
    expect(directResult.manifest).toBeTruthy();
    expect(directResult.files.some((file: any) => file.path === "trials.jsonl")).toBe(true);
    expect(directResult.trials).toHaveLength(5);

    // 3. Hosted adapter (used by managed and private execution paths) against the same fixture.
    const suite = hostedSuite("parity-suite", "Cross-host parity suite");
    const target = hostedTarget("parity-agent", agent.url);
    const compiled = compileHostedPlan({ suite, target, now: "2026-12-15T00:00:00.000Z", k: 1 });
    expect(compiled.ok).toBe(true);
    const hostedTrials: any[] = [];
    for (const entry of suite.cases) {
      hostedTrials.push(await executeHostedTrial(runtime(), {
        plan: compiled.plan!,
        runId: "hosted-parity-run",
        suite,
        target,
        taskId: entry.id,
        trial: 1,
        now: () => "2026-12-15T00:00:01.000Z",
      }));
    }

    const byTask = (trials: any[]) => new Map(trials.map((trial) => [trial.taskId ?? trial.caseId, trial]));
    const cliByTask = byTask(cliTrials);
    const directByTask = byTask(directResult.trials);
    const hostedByTask = byTask(hostedTrials);
    const expectedStatuses: Record<string, { passed: boolean; status: string; hostedStatus: string }> = {
      equals: { passed: true, status: "completed", hostedStatus: "passed" },
      contains: { passed: true, status: "completed", hostedStatus: "passed" },
      regex: { passed: true, status: "completed", hostedStatus: "passed" },
      failing: { passed: false, status: "completed", hostedStatus: "failed" },
      malformed: { passed: false, status: "failed", hostedStatus: "error" },
    };

    for (const [taskId, expected] of Object.entries(expectedStatuses)) {
      const cliTrial = cliByTask.get(taskId);
      const directTrial = directByTask.get(taskId);
      const hostedTrial = hostedByTask.get(taskId);
      expect(cliTrial, taskId).toBeTruthy();
      expect(directTrial, taskId).toBeTruthy();
      expect(hostedTrial, taskId).toBeTruthy();
      expect(cliTrial.status).toBe(expected.status);
      expect(cliTrial.passed).toBe(expected.passed);
      expect(directTrial.status).toBe(expected.status);
      expect(directTrial.passed).toBe(expected.passed);
      expect(hostedTrial.status).toBe(expected.status === "completed" ? "completed" : "failed");
      expect(hostedTrial.passed).toBe(expected.passed);
      expect(cliTrial.score).toBe(hostedTrial.score);
      expect(directTrial.score).toBe(hostedTrial.score);
      const outcome = hostedTrialOutcome(hostedTrial);
      expect(outcome.status).toBe(expected.hostedStatus);
      expect(outcome.passed).toBe(expected.passed);
      expect(outcome.score).toBe(cliTrial.score);

      // Semantic projection + canonical fingerprint equality across CLI, direct and hosted.
      expect(semanticTrial(hostedTrial)).toEqual(semanticTrial(cliTrial));
      expect(semanticTrial(directTrial)).toEqual(semanticTrial(cliTrial));
      expect(canonicalTrialFingerprint(directTrial)).toBe(canonicalTrialFingerprint(cliTrial));
      expect(canonicalTrialFingerprint(hostedTrial)).toBe(canonicalTrialFingerprint(cliTrial));
    }

    // Malformed responses carry the canonical http-json error text across hosts.
    const malformed = cliByTask.get("malformed");
    expect(malformed.execution.error).toBe("HTTP target returned 500");
    expect(hostedByTask.get("malformed").execution.error).toBe("HTTP target returned 500");
    expect(directByTask.get("malformed").execution.error).toBe("HTTP target returned 500");

    // Hosted run-comparison parity: passing baseline vs candidate with one regression.
    const goodTarget = hostedTarget("parity-baseline", agent.url, "/good");
    const baselineCompiled = compileHostedPlan({ suite, target: goodTarget, now: "2026-12-15T00:00:00.000Z", k: 1 });
    const baselineCanonical: any[] = [];
    for (const entry of suite.cases) {
      baselineCanonical.push(await executeHostedTrial(runtime(), {
        plan: baselineCompiled.plan!,
        runId: "hosted-baseline-run",
        suite,
        target: goodTarget,
        taskId: entry.id,
        trial: 1,
      }));
    }
    const baselineOutcomes = baselineCanonical.map((trial) => hostedTrialOutcome(trial));
    const candidateOutcomes = hostedTrials.map((trial) => hostedTrialOutcome(trial));
    const snapshot = (id: string, suiteSnapshot: HostedSuite, suiteId: string, outcomes: any[]): HostedRunSnapshot => ({
      id,
      suiteId,
      status: "completed",
      suiteVersion: suiteSnapshot.version,
      passRate: outcomes.filter((outcome) => outcome.status === "passed").length / outcomes.length,
      passedCases: outcomes.filter((outcome) => outcome.status === "passed").length,
      completedCases: outcomes.length,
      suiteSnapshot: { id: suiteSnapshot.id, name: suiteSnapshot.name, version: suiteSnapshot.version, cases: suiteSnapshot.cases },
      targetSnapshot: { id: "parity", name: "parity", kind: "fixture", config: { variant: "good" } },
    });
    const baselineSnapshot = snapshot("baseline", suite, suite.id, baselineOutcomes);
    const candidateSnapshot = snapshot("candidate", suite, suite.id, candidateOutcomes);
    const comparison = compareHostedRuns({
      candidateRun: candidateSnapshot,
      candidateTrials: recordsForSuite(suite, candidateSnapshot, candidateOutcomes),
      baselineRun: baselineSnapshot,
      baselineTrials: recordsForSuite(suite, baselineSnapshot, baselineOutcomes),
    });
    expect(comparison.compatible).toBe(true);
    expect(comparison.summary.regressed).toBe(1);
    expect(comparison.cases.find((entry) => entry.caseId === "failing")?.classification).toBe("regressed");
    expect(comparison.cases.find((entry) => entry.caseId === "malformed")?.classification).toBe("unchanged_fail");

    // CLI comparison exit codes and direct comparison agree: regression exits 1.
    const baselineCli = await runCli(work, [
      "run", "suites/parity.yaml",
      "--target", "targets/parity-baseline.yaml",
      "--trials", "1",
      "--concurrency", "1",
      "--out", "results/cli-baseline",
      "--no-db",
      "--json",
    ]);
    expect(baselineCli.code, baselineCli.stderr).toBe(0);
    const cliCompare = await runCli(work, [
      "compare", "results/cli-baseline", "results/cli-parity", "--format", "json", "--no-db",
    ]);
    expect(cliCompare.code).toBe(1);
    const cliComparePayload = lastJsonLine(cliCompare.stdout);
    expect(cliComparePayload.ok).toBe(false);
    expect(cliComparePayload.data.report.transitions.find((entry: any) => entry.taskId === "failing")?.classification).toBe("regressed");
    const directCompareResponse = await fetch(`${directBase}/api/compare`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundles: ["cli-baseline", statusBundle(directStatus)] }),
    });
    expect(directCompareResponse.status).toBe(200);
    const directComparePayload = await directCompareResponse.json() as any;
    expect(directComparePayload.ok).toBe(false);
    expect(directComparePayload.data.report.transitions.find((entry: any) => entry.taskId === "failing")?.classification).toBe("regressed");

    // Incompatible suites: hosted compare rejects compatibility; CLI/direct report controlled=false.
    const v2 = await runCli(work, [
      "run", "suites/parity-v2.yaml",
      "--target", "targets/parity-agent.yaml",
      "--trials", "1",
      "--concurrency", "1",
      "--out", "results/cli-v2",
      "--no-db",
      "--json",
    ]);
    expect(v2.code, v2.stderr).toBe(0);
    const incompatibleCli = await runCli(work, [
      "compare", "results/cli-parity", "results/cli-v2", "--format", "json", "--no-db",
    ]);
    // Incompatible suites are not a regression; the report exits 0 but marks the comparison uncontrolled.
    expect(incompatibleCli.code).toBe(0);
    const incompatiblePayload = lastJsonLine(incompatibleCli.stdout);
    expect(incompatiblePayload.data.controlled.controlled).toBe(false);
    expect(incompatiblePayload.data.controlled.blockers.join(" ")).toMatch(/suite changed|suiteHash/);
    const incompatibleDirect = await (await fetch(`${directBase}/api/compare`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundles: [statusBundle(directStatus), "cli-v2"] }),
    })).json() as any;
    expect(incompatibleDirect.data.controlled.controlled).toBe(false);
    expect(incompatibleDirect.data.controlled.blockers.length).toBeGreaterThan(0);

    const suiteV2 = hostedSuite("parity-suite-v2", "Cross-host parity suite v2", 2);
    const incompatibleHosted = compareHostedRuns({
      candidateRun: snapshot("candidate-v2", suiteV2, suiteV2.id, candidateOutcomes),
      candidateTrials: recordsForSuite(suiteV2, candidateSnapshot, candidateOutcomes),
      baselineRun: baselineSnapshot,
      baselineTrials: recordsForSuite(suite, baselineSnapshot, baselineOutcomes),
    });
    expect(incompatibleHosted.compatible).toBe(false);
    expect(incompatibleHosted.canonical.controlled).toBe(false);
    expect(incompatibleHosted.reasons.length).toBeGreaterThan(0);
    expect(incompatibleHosted.cases.every((entry) => entry.classification === "incompatible")).toBe(true);
  });

  it("records cancelled runs consistently across CLI, direct server and hosted adapter", async () => {
    // CLI cancellation via SIGINT during an in-flight HTTP trial.
    const cliProcess = spawn(process.execPath, [
      cliScript, "run", "suites/cancel.yaml",
      "--target", "targets/parity-agent.yaml",
      "--out", "results/cli-cancel",
      "--no-db",
      "--json",
    ], { cwd: work, env: { ...process.env, EVALS_CLI_PATH: cliScript }, stdio: ["ignore", "pipe", "pipe"] });
    let cliStdout = "";
    cliProcess.stdout.on("data", (chunk) => {
      cliStdout += chunk.toString();
    });
    const cliDone = new Promise<number | null>((resolveClose) => cliProcess.on("close", (code) => resolveClose(code)));
    await agent.waitForRequest((entry) => entry.path === "/agent" && entry.input === "slow");
    cliProcess.kill("SIGINT");
    const cliExit = await cliDone;
    expect(cliExit).toBe(0);
    const cliCancelSummary = JSON.parse(await readFile(join(work, "results/cli-cancel/summary.json"), "utf8"));
    expect(cliCancelSummary.status).toBe("cancelled");
    const cliCancelTrial = JSON.parse(
      (await readFile(join(work, "results/cli-cancel/trials.jsonl"), "utf8")).split("\n").filter(Boolean)[0]!,
    );
    expect(cliCancelTrial.status).toBe("cancelled");
    expect(cliCancelTrial.passed).toBe(false);
    void cliStdout;

    // Direct server /stop cancellation.
    const directStart = await fetch(`${directBase}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suite: "suites/cancel.yaml", target: "targets/parity-agent.yaml", trials: 1, concurrency: 1 }),
    });
    expect(directStart.status).toBe(202);
    const directRun = await directStart.json() as { id: string };
    const before = agent.requests.length;
    await agent.waitForRequest((entry) => entry.path === "/agent" && entry.input === "slow" && agent.requests.indexOf(entry) >= before);
    const stopResponse = await fetch(`${directBase}/api/runs/${directRun.id}/stop`, { method: "POST" });
    await stopResponse.text();
    expect(stopResponse.status).toBe(202);
    let directStatus: any;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      directStatus = await (await fetch(`${directBase}/api/runs/${directRun.id}/status`)).json();
      if (directStatus.status !== "running" && directStatus.status !== "stopping") break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
    expect(directStatus.status).toBe("cancelled");
    const directResult = await (await fetch(`${directBase}/api/results/${directStatus.bundle}`)).json();
    expect(directResult.summary.status).toBe("cancelled");
    expect(directResult.trials[0].status).toBe("cancelled");
    expect(directResult.trials[0].passed).toBe(false);
    expect(semanticTrial(directResult.trials[0])).toEqual(semanticTrial(cliCancelTrial));

    // Hosted adapter cancellation via AbortController.
    const cancelSuite: HostedSuite = {
      id: "parity-cancel",
      name: "Cancellation suite",
      version: 1,
      cases: [{ id: "slow", title: "Slow case", input: "slow", expected: "slow done", grader: { type: "equals" } }],
    };
    const cancelTarget = hostedTarget("parity-agent", agent.url);
    const compiled = compileHostedPlan({ suite: cancelSuite, target: cancelTarget, now: "2026-12-15T00:00:00.000Z", k: 1 });
    const controller = new AbortController();
    const pending = executeHostedTrial(runtime(), {
      plan: compiled.plan!,
      runId: "hosted-cancel-run",
      suite: cancelSuite,
      target: cancelTarget,
      taskId: "slow",
      trial: 1,
      signal: controller.signal,
    });
    const hostedBefore = agent.requests.length;
    await agent.waitForRequest((entry) =>
      entry.path === "/agent" && entry.input === "slow" && agent.requests.indexOf(entry) >= hostedBefore,
    );
    controller.abort();
    const hostedCancelTrial = await pending;
    expect(hostedCancelTrial.status).toBe("cancelled");
    expect(hostedCancelTrial.passed).toBe(false);
    expect(hostedCancelTrial.score).toBe(0);
    const hostedCancelOutcome = hostedTrialOutcome(hostedCancelTrial);
    expect(hostedCancelOutcome.status).toBe("error");
    expect(hostedCancelOutcome.error).toBe(cliCancelTrial.execution.error);
    expect(canonicalTrialFingerprint(hostedCancelTrial)).toBe(canonicalTrialFingerprint(cliCancelTrial));
  });
});

function statusBundle(directStatus: any): string {
  return String(directStatus.bundle);
}
