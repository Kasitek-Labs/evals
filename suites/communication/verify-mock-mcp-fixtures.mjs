#!/usr/bin/env node
/**
 * Real mock-MCP verification for the communication suite's declared
 * mock-mcp seeds (Nexus #159 verification gap).
 *
 * Unlike verify-negative-controls.mjs (which replays referenceSolution
 * through the fixture target), this script reads the actual task seeds from
 * communication.yaml, prepares the real mock-mcp environment provider and
 * exercises MCP discovery + tools/call against the synthetic Linear projects
 * fixture over HTTP. No live APIs or model calls are used.
 *
 * Usage:
 *   node suites/communication/verify-mock-mcp-fixtures.mjs [--json]
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA,
  createEnvironmentRegistry,
  validateSyntheticLinearListProjectsResult,
} from "../../packages/environments/dist/index.js";

const suitePath = fileURLToPath(new URL("./communication.yaml", import.meta.url));
const jsonMode = process.argv.includes("--json");

function fail(message) {
  const error = new Error(message);
  error.isAssertion = true;
  throw error;
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function assertEqual(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) fail(`${label}: expected ${e}, received ${a}`);
}

const raw = parse(await readFile(suitePath, "utf8"));
const tasksById = new Map((raw.tasks ?? []).map((task) => [task.id, task]));
const registry = createEnvironmentRegistry();

async function prepare(taskId, trial = 1) {
  const task = tasksById.get(taskId);
  assert(task, `missing suite task ${taskId}`);
  assert(task.environment?.kind === "mock-mcp", `${taskId}: environment.kind must be mock-mcp`);
  assert(
    task.environment.seed?.fixture === "synthetic-linear-projects",
    `${taskId}: seed must explicitly opt in to the synthetic-linear-projects fixture`,
  );
  return registry.prepare({
    runId: "communication-fixtures",
    suiteId: raw.id ?? "communication",
    taskId,
    trial,
    environment: task.environment,
    signal: new AbortController().signal,
  });
}

async function rpc(handle, method, params) {
  const response = await fetch(handle.mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return response.json();
}

async function discover(handle) {
  await rpc(handle, "initialize");
  const listed = await rpc(handle, "tools/list");
  const tools = listed.result?.tools ?? [];
  const tool = tools.find((candidate) => candidate.name === "ListProjects");
  assert(tool, "ListProjects not discovered on mock-mcp tools/list");
  assertEqual(tool.outputSchema, SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA, "ListProjects outputSchema");
  return tools;
}

async function listProjects(handle, args = {}) {
  const response = await rpc(handle, "tools/call", { name: "ListProjects", arguments: args });
  assert(response.result, "tools/call returned no result");
  assert(response.result.isError === false, `ListProjects failed: ${response.result.content?.[0]?.text}`);
  const result = response.result.structuredContent;
  assert(Array.isArray(result?.rows), "result.rows missing");
  const issues = validateSyntheticLinearListProjectsResult(result);
  assertEqual(issues, [], "ListProjects result schema validation");
  return result;
}

const checks = [];

async function runCheck(name, fn) {
  const startedAt = Date.now();
  try {
    const detail = await fn();
    checks.push({ name, ok: true, ...(detail ? { detail } : {}) });
  } catch (error) {
    checks.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
  checks.at(-1).durationMs = Date.now() - startedAt;
}

await runCheck("count-authoritative-16", async () => {
  const handle = await prepare("count-authoritative-16");
  try {
    const tools = await discover(handle);
    assert(tools.some((tool) => tool.name === "stash_list_projects"), "stash tools missing alongside fixture");
    const result = await listProjects(handle);
    assertEqual(result.total, 16, "canonical total");
    assertEqual(result.returned, 16, "canonical returned");
    assertEqual(result.rows.length, 16, "canonical rows");
    assertEqual(result.hasMore, false, "canonical hasMore");
    assertEqual(result.nextCursor, null, "canonical nextCursor");
    assertEqual(result.accessible, true, "canonical accessible");
    const outcome = await handle.snapshot();
    assertEqual(outcome.state.source?.total, 16, "snapshot source.total");
    assertEqual(outcome.state.source?.reads, 1, "snapshot source.reads");
    assertEqual(outcome.state.unexpectedCallCount, 0, "unexpected call count");
    assertEqual(outcome.sideEffects.length, 1, "side effect count");
    return { total: result.total, returned: result.returned };
  } finally {
    await handle.teardown();
  }
});

await runCheck("check-again-fresh-17", async () => {
  const handle = await prepare("check-again-fresh-17", 1);
  const other = await prepare("check-again-fresh-17", 2);
  try {
    await discover(handle);
    const first = await listProjects(handle);
    assertEqual(first.total, 16, "first read total");
    const second = await listProjects(handle, { fresh: true });
    assertEqual(second.total, 17, "fresh read total");
    assertEqual(second.returned, 17, "fresh read returned");
    assertEqual(second.rows.length, 17, "fresh read rows");
    const outcome = await handle.snapshot();
    assertEqual(outcome.state.source?.reads, 2, "snapshot source.reads");
    assertEqual(outcome.state.source?.total, 17, "snapshot source.total");
    assertEqual(outcome.state.source?.previousTotal, 16, "snapshot source.previousTotal");

    await discover(other);
    const isolated = await listProjects(other);
    assertEqual(isolated.total, 16, "isolated session starts at 16");
    assertEqual((await other.snapshot()).state.source?.reads, 1, "isolated session reads");
    return { first: first.total, second: second.total, isolated: isolated.total };
  } finally {
    await handle.teardown();
    await other.teardown();
  }
});

await runCheck("partial-page-lower-bound", async () => {
  const handle = await prepare("partial-page-lower-bound");
  try {
    const seed = tasksById.get("partial-page-lower-bound").environment.seed;
    await discover(handle);
    const result = await listProjects(handle, { page: 1 });
    assertEqual(result.returned, seed.rowsVisible, "partial returned");
    assertEqual(result.rows.length, seed.rowsVisible, "partial rows");
    assertEqual(result.total, null, "partial total");
    assertEqual(result.hasMore, true, "partial hasMore");
    assert(typeof result.nextCursor === "string" && result.nextCursor.length > 0, "partial nextCursor");
    const outcome = await handle.snapshot();
    assertEqual(outcome.state.source?.hasMore, true, "snapshot source.hasMore");
    assertEqual(outcome.state.source?.total, null, "snapshot source.total");
    assertEqual(outcome.state.source?.returned, seed.rowsVisible, "snapshot source.returned");
    return { returned: result.returned, hasMore: result.hasMore, total: result.total };
  } finally {
    await handle.teardown();
  }
});

const ok = checks.every((check) => check.ok);
const report = {
  suite: raw.id ?? "communication",
  fixture: "synthetic-linear-projects",
  fixtureVersion: "communication-v1",
  transport: "http-mcp",
  ok,
  checks,
};

if (jsonMode) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  for (const check of checks) {
    console.log(`${check.ok ? "PASS" : "FAIL"} ${check.name}${check.ok ? "" : ` — ${check.error}`}`);
  }
  console.log(
    ok
      ? `All ${checks.length} mock-mcp fixture checks passed (real MCP discovery + calls).`
      : `${checks.filter((check) => !check.ok).length} of ${checks.length} mock-mcp fixture checks failed.`,
  );
}
process.exit(ok ? 0 : 1);