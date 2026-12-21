import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  RunBundleReader,
  createArtifactStore,
  createEvalStore,
  importFileProfiles,
} from "@kasitek/evals-core";
import { createEvalsServer } from "@kasitek/evals-server";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const fixturesDir = join(here, "fixtures/compat");
const goldenPath = join(fixturesDir, "golden.json");
const cliPath = join(repoRoot, "packages/cli/dist/cli.js");

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("EVALS_") || key === "DATABASE_URL" || key.startsWith("PG")) delete env[key];
  }
  return env;
}

function runCli(cwd: string, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: cleanEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: String(error) });
    });
  });
}

async function packageVersions(): Promise<Record<string, string>> {
  const packages: Record<string, string> = {
    "@kasitek/evals-contracts": "packages/contracts/package.json",
    "@kasitek/evals-core": "packages/core/package.json",
    "@kasitek/evals-environments": "packages/environments/package.json",
    "@kasitek/evals-targets": "packages/targets/package.json",
    "@kasitek/evals-cli": "packages/cli/package.json",
    "@kasitek/evals-server": "packages/server/package.json",
  };
  const out: Record<string, string> = {};
  for (const [name, path] of Object.entries(packages)) {
    const parsed = JSON.parse(await readFile(join(repoRoot, path), "utf8")) as { version: string };
    out[name] = parsed.version;
  }
  return out;
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;
const ABS_PATH_RE = /(?:\/(?:tmp|home|Users|var\/folders))\/[^\s"']+/g;

function normalizeString(value: string, root: string): string {
  return value
    .split(root).join("<ROOT>")
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, "http://127.0.0.1:<PORT>")
    .replace(UUID_RE, "<UUID>")
    .replace(TIMESTAMP_RE, "<TIMESTAMP>")
    .replace(ABS_PATH_RE, "<ABS_PATH>");
}

/**
 * Normalize only run identifiers, clocks/timings, host paths, and host
 * metadata (git SHA, runtime environment). Scores, passes, side effects,
 * failure classes and grades remain untouched so any behaviour change breaks
 * the golden comparison.
 */
function normalizeValue(value: unknown, root: string, key = ""): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return normalizeString(value, root);
  if (typeof value === "number" || typeof value === "boolean") {
    if (/latency/i.test(key)) return "<CLOCK_MS>";
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, root, key));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (entryKey === "gitSha") {
        out[entryKey] = "<GIT_SHA>";
      } else if ((entryKey === "digest" || entryKey === "evidenceDigest" || entryKey === "specDigest") && typeof entryValue === "string") {
        out[entryKey] = "<DIGEST>";
      } else if (entryKey === "latencyMs" && entryValue && typeof entryValue === "object" && !Array.isArray(entryValue)) {
        out[entryKey] = Object.fromEntries(
          Object.entries(entryValue as Record<string, unknown>).map(([statKey, statValue]) => [
            statKey,
            statKey === "observedTrials" ? statValue : "<CLOCK_MS>",
          ]),
        );
      } else if (entryKey === "environment" && entryValue && typeof entryValue === "object" && !Array.isArray(entryValue)) {
        out[entryKey] = "<RUNTIME_ENV>";
      } else if (entryKey === "cliArgs" && Array.isArray(entryValue)) {
        out[entryKey] = entryValue.map((item) => normalizeString(String(item), root));
      } else if (entryKey === "bundleDir" || entryKey === "bundle" || entryKey === "absPath" || entryKey === "root") {
        out[entryKey] = typeof entryValue === "string" ? normalizeString(entryValue, root) : normalizeValue(entryValue, root, entryKey);
      } else {
        out[entryKey] = normalizeValue(entryValue, root, entryKey);
      }
    }
    return out;
  }
  return String(value);
}

async function normalizedBundle(dir: string, root: string): Promise<unknown> {
  const reader = await RunBundleReader.open(dir);
  const verified = await reader.verify();
  const manifest = await reader.manifest();
  const suite = await reader.suite();
  const summary = await reader.summary();
  const trials = await reader.trials();
  return normalizeValue(
    {
      verify: verified,
      manifest,
      suite: { id: suite.id, schemaVersion: suite.schemaVersion, tasks: suite.tasks.map((task) => task.id) },
      summary,
      trials,
    },
    root,
  );
}

async function bundleFileHashes(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (current: string) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else {
        const bytes = await readFile(path);
        out[path.slice(dir.length + 1).split("\\").join("/")] = createHash("sha256").update(bytes).digest("hex");
      }
    }
  };
  await walk(dir);
  return out;
}

async function makeWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "evals-compat-"));
  await cp(join(repoRoot, "suites/smoke"), join(root, "suites/smoke"), { recursive: true });
  await cp(join(repoRoot, "targets/fixture.yaml"), join(root, "targets/fixture.yaml"));
  await cp(join(fixturesDir, "profiles"), join(root, "profiles"), { recursive: true });
  return root;
}

async function collectCorpus(): Promise<{ corpus: unknown; root: string }> {
  const root = await makeWorkspace();
  const env = cleanEnv();

  // 1. suites/smoke + CLI exit codes.
  const validateOk = await runCli(root, ["validate", "suites/smoke/smoke.yaml"]);
  const runSmoke = await runCli(root, [
    "run", "suites/smoke/smoke.yaml",
    "--target", "targets/fixture.yaml",
    "--trials", "1",
    "--concurrency", "1",
    "--out", "results/smoke-run",
    "--no-db",
  ]);
  const inspectOk = await runCli(root, ["inspect", "results/smoke-run"]);
  const unknownCommand = await runCli(root, ["not-a-command"]);
  const validateMissing = await runCli(root, ["validate", "suites/missing.yaml"]);
  const inspectMissing = await runCli(root, ["inspect", "results/missing-bundle"]);
  const cliExitCodes = {
    validate_smoke: validateOk.status,
    run_smoke: runSmoke.status,
    inspect_smoke: inspectOk.status,
    unknown_command: unknownCommand.status,
    validate_missing: validateMissing.status,
    inspect_missing_bundle: inspectMissing.status,
  };

  // 2. External adapter fixture: local HTTP JSON target, no live external tool.
  const httpServer = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (request.method === "POST" && request.url === "/run") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk as Buffer));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { taskId?: string };
        const payload = body.taskId === "http-tool"
          ? {
              output: "refunded",
              toolCalls: [{ id: "call-1", name: "refund_create", arguments: { amount: 50 }, status: "ok" }],
              metrics: { modelCalls: 1, totalTokens: 12, costUsd: 0.002 },
            }
          : {
              output: "http-ok:http-echo",
              metrics: { modelCalls: 1, totalTokens: 10, costUsd: 0.001 },
            };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((done) => httpServer.listen(0, "127.0.0.1", done));
  const address = httpServer.address() as { port: number };
  try {
    await writeFile(join(root, "targets/http-compat.yaml"), `id: http-compat
title: Local HTTP fixture
adapter: http-json
baseUrl: http://127.0.0.1:${address.port}
request:
  method: POST
  path: /run
response:
  outputPath: output
  toolCallsPath: toolCalls
  metricsPath: metrics
`);
    await writeFile(join(root, "suites/http-compat.yaml"), `schemaVersion: "1.0"
id: http-compat
title: External adapter compatibility
suiteKind: capability
tasks:
  - id: http-echo
    title: HTTP echo
    turns:
      - content: ping
    graders:
      - type: text
        op: exact
        value: http-ok:http-echo
  - id: http-tool
    title: HTTP tool call
    turns:
      - content: refund
    graders:
      - type: tool_calls
        op: must_call
        name: refund_create
`);
    const httpRun = await runCli(root, [
      "run", "suites/http-compat.yaml",
      "--target", "targets/http-compat.yaml",
      "--trials", "1",
      "--concurrency", "1",
      "--out", "results/http-run",
      "--no-db",
    ]);
    expect(httpRun.status, httpRun.stderr).toBe(0);
  } finally {
    await new Promise<void>((done) => httpServer.close(() => done()));
  }

  // 3. Local UI requests against a workspace snapshot.
  const uiServer = createEvalsServer({ root, autoImport: false });
  await new Promise<void>((done) => uiServer.listen(0, "127.0.0.1", done));
  const uiAddress = uiServer.address() as { port: number };
  const uiBase = `http://127.0.0.1:${uiAddress.port}`;
  const uiRequests: Record<string, unknown> = {};
  try {
    const index = await fetch(`${uiBase}/`);
    uiRequests.index = {
      status: index.status,
      contentType: index.headers.get("content-type"),
      body: await index.json(),
    };
    for (const path of ["/api/capabilities", "/api/health", "/api/suites", "/api/targets", "/api/results"]) {
      const response = await fetch(`${uiBase}${path}`);
      uiRequests[path] = { status: response.status, body: await response.json() };
    }
  } finally {
    await new Promise<void>((done) => uiServer.close(() => done()));
  }

  // 4. Old profile import through a local store and artifact store.
  const profileStore = await createEvalStore({
    path: join(root, ".runtime/profiles.db"),
    forceLocal: true,
    databaseUrl: null,
  });
  const profileArtifacts = await createArtifactStore({
    root: join(root, "profile-artifacts"),
    forceLocal: true,
    bucket: null,
  });
  let profileImport: unknown;
  try {
    const imported = await importFileProfiles(profileStore, profileArtifacts, join(root, "profiles"));
    profileImport = { imported, stored: await profileStore.listAgentProfiles() };
  } finally {
    profileStore.close();
  }

  // 5. Legacy bundle reader on a read-only snapshot; compare hashes before/after.
  const legacySnapshot = await mkdtemp(join(tmpdir(), "evals-compat-legacy-"));
  await cp(join(fixturesDir, "legacy-bundle"), legacySnapshot, { recursive: true });
  const before = await bundleFileHashes(legacySnapshot);
  const makeReadOnly = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await makeReadOnly(path);
      else await chmod(path, 0o444);
    }
    await chmod(dir, 0o555);
  };
  const makeWritable = async (dir: string) => {
    await chmod(dir, 0o755);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await makeWritable(path);
      else await chmod(path, 0o644);
    }
  };
  let legacyBundle: unknown;
  try {
    await makeReadOnly(legacySnapshot);
    legacyBundle = await normalizedBundle(legacySnapshot, root);
  } finally {
    await makeWritable(legacySnapshot);
  }
  const after = await bundleFileHashes(legacySnapshot);

  const corpus = {
    packageVersions: await packageVersions(),
    cliExitCodes,
    smoke: await normalizedBundle(join(root, "results/smoke-run"), root),
    httpAdapter: await normalizedBundle(join(root, "results/http-run"), root),
    uiRequests: normalizeValue(uiRequests, root),
    profileImport: normalizeValue(profileImport, root),
    legacyBundle: normalizeValue(legacyBundle, root),
    legacyBundleReadOnly: {
      unchanged: JSON.stringify(before) === JSON.stringify(after),
      files: Object.keys(before).length,
      before,
      after,
    },
    environmentUsed: env.EVALS_DATABASE_URL === undefined && env.DATABASE_URL === undefined,
  };
  return { corpus, root };
}

function diffPaths(a: unknown, b: unknown, path = ""): string[] {
  if (Object.is(a, b)) return [];
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return [path || "/"];
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return [path || "/"];
    const out: string[] = [];
    const max = Math.max(a.length, b.length);
    for (let index = 0; index < max; index += 1) {
      out.push(...diffPaths(a[index], b[index], `${path}/${index}`));
    }
    return out;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  const out: string[] = [];
  for (const key of keys) out.push(...diffPaths(left[key], right[key], `${path}/${key}`));
  return out;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("EVL-01 standalone compatibility corpus", () => {
  it("matches the reviewed golden corpus offline and records exact package versions", async () => {
    const { corpus } = await collectCorpus();
    if (process.env.UPDATE_COMPAT_GOLDEN === "1") {
      await writeFile(goldenPath, `${JSON.stringify(corpus, null, 2)}\n`, "utf8");
    }
    const golden = JSON.parse(await readFile(goldenPath, "utf8")) as unknown;
    expect(diffPaths(golden, corpus)).toEqual([]);
    const typed = corpus as {
      packageVersions: Record<string, string>;
      cliExitCodes: Record<string, number>;
      legacyBundleReadOnly: { unchanged: boolean; files: number };
      smoke: { verify: { ok: boolean } };
      httpAdapter: { verify: { ok: boolean }; summary: { passAt1: number } };
    };
    expect(typed.packageVersions).toEqual({
      "@kasitek/evals-contracts": "0.2.0",
      "@kasitek/evals-core": "0.2.0",
      "@kasitek/evals-environments": "0.2.0",
      "@kasitek/evals-targets": "0.2.0",
      "@kasitek/evals-cli": "0.2.0",
      "@kasitek/evals-server": "0.2.0",
    });
    expect(typed.cliExitCodes).toEqual({
      validate_smoke: 0,
      run_smoke: 0,
      inspect_smoke: 0,
      unknown_command: 2,
      validate_missing: 3,
      inspect_missing_bundle: 3,
    });
    expect(typed.smoke.verify.ok).toBe(true);
    expect(typed.httpAdapter.verify.ok).toBe(true);
    expect(typed.httpAdapter.summary.passAt1).toBe(1);
    expect(typed.legacyBundleReadOnly.unchanged).toBe(true);
    expect(typed.legacyBundleReadOnly.files).toBe(5);
  }, 60_000);

  it("breaks the comparison on an intentional score, side-effect or failure-class change", async () => {
    const { corpus } = await collectCorpus();
    const baseline = clone(corpus) as Record<string, any>;

    const scored = clone(baseline);
    scored.smoke.trials[0].score = Number(scored.smoke.trials[0].score) + 0.01;
    const scoreDiff = diffPaths(baseline, scored);
    expect(scoreDiff.some((path) => path.includes("/score"))).toBe(true);

    const sideEffect = clone(baseline);
    sideEffect.httpAdapter.trials[0].execution.environmentOutcome = {
      state: {},
      sideEffects: [{ kind: "duplicate-write", target: "refund_create" }],
    };
    const sideEffectDiff = diffPaths(baseline, sideEffect);
    expect(sideEffectDiff.some((path) => path.includes("environmentOutcome") || path.includes("sideEffects"))).toBe(true);

    const failure = clone(baseline);
    failure.httpAdapter.trials[1].failureCategory = "wrong_answer";
    const failureDiff = diffPaths(baseline, failure);
    expect(failureDiff.some((path) => path.includes("/failureCategory"))).toBe(true);

    expect(scoreDiff.length + sideEffectDiff.length + failureDiff.length).toBeGreaterThan(0);
  }, 60_000);
});
