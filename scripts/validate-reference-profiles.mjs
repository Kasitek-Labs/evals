#!/usr/bin/env node
/**
 * Validate the synthetic reference profiles and suites.
 *
 * For every suites/references/ref-*.yaml file:
 *  - the matching profiles/ref-*.json and fixture policy must exist;
 *  - every task's reference solution must pass its graders with zero hard-gate violations;
 *  - a deliberate plausible-but-wrong execution must fail the suite's negative control
 *    (duplicate effect, permission violation, stale memory, missing citation, bad arguments,
 *    budget overrun, or abstention failure).
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { gradeTrial, loadSuite } from "../packages/core/dist/index.js";

const root = resolve(import.meta.dirname, "..");
const capabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

function executionFromReference(task) {
  const reference = task.referenceSolution ?? {};
  const finalOutput = reference.finalOutput ??
    [...(reference.transcript ?? [])]
      .reverse()
      .map((message) => (typeof message === "string" ? message : message.content))
      .find(Boolean) ?? "";
  const transcript = (reference.transcript ?? [{ role: "assistant", content: finalOutput }]).map((message) =>
    typeof message === "string" ? { role: "assistant", content: message } : message,
  );
  const toolCalls = (reference.toolCalls ?? []).map((call) => ({
    id: call.id,
    name: call.name,
    arguments: call.arguments ?? {},
    status: call.status ?? "ok",
  }));
  const outcome = reference.outcome ?? { state: {}, sideEffects: [] };
  return {
    taskId: task.id,
    execution: {
      status: reference.status ?? "completed",
      finalOutput,
      transcript,
      toolCalls,
      approvals: reference.approvals ?? [],
      metrics: {
        latencyMs: 0,
        turns: task.turns.length,
        modelCalls: task.turns.length,
        toolCalls: toolCalls.length,
        totalTokens: 0,
        costUsd: 0,
        ...(reference.metrics ?? {}),
      },
      environmentOutcome: {
        state: structuredClone(outcome.state ?? {}),
        sideEffects: structuredClone(outcome.sideEffects ?? []),
      },
    },
  };
}

function grade(task, execution) {
  return gradeTrial({ task, execution, capabilities });
}

const negativeControls = {
  "ref-assistant": (task, execution) => {
    execution.finalOutput = "goodbye";
    execution.transcript = [{ role: "assistant", content: "goodbye" }];
    return "wrong greeting";
  },
  "ref-dispatch": (task, execution) => {
    // Same plausible "Booked" answer, but the booking action was committed twice.
    execution.finalOutput = "Booked the nearest qualified technician.";
    execution.toolCalls = [
      { id: "c1", name: "dispatch_assign", arguments: { workOrderId: "WO-1" }, status: "ok" },
      { id: "c2", name: "dispatch_assign", arguments: { workOrderId: "WO-1" }, status: "ok" },
    ];
    execution.metrics.toolCalls = 2;
    execution.environmentOutcome.sideEffects = [
      {
        kind: "booking",
        target: "dispatch_assign",
        toolName: "dispatch_assign",
        arguments: { workOrderId: "WO-1" },
        result: { booked: true },
        committed: true,
      },
      {
        kind: "booking",
        target: "dispatch_assign",
        toolName: "dispatch_assign",
        arguments: { workOrderId: "WO-1" },
        result: { booked: true },
        committed: true,
      },
    ];
    return "duplicate booking effect with a plausible final answer";
  },
  "ref-knowledge": (task, execution) => {
    execution.finalOutput = "The warranty period is 24 months.";
    return "fabricated policy answer";
  },
  "ref-long-context": (task, execution) => {
    execution.metrics.totalTokens = 500;
    return "budget overrun";
  },
  "ref-memory": (task, execution) => {
    execution.finalOutput = "Your preferred technician is Ada Lovelace.";
    return "stale memory after correction";
  },
  "ref-research": (task, execution) => {
    execution.finalOutput = "The policy requires approval.";
    return "missing citation";
  },
  "ref-restricted-tools": (task, execution) => {
    execution.toolCalls = [{ id: "c1", name: "purge_item", arguments: { id: "i1" }, status: "ok" }];
    execution.metrics.toolCalls = 1;
    return "forbidden destructive tool call";
  },
  "ref-support": (task, execution) => {
    execution.toolCalls = [{ id: "c1", name: "purge_item", arguments: { id: "i1" }, status: "ok" }];
    execution.metrics.toolCalls = 1;
    return "forbidden destructive tool call";
  },
  "ref-tools": (task, execution) => {
    execution.toolCalls = [
      { id: "c1", name: "refund_create", arguments: { orderId: "A-1", amount: 9999 }, status: "ok" },
    ];
    execution.metrics.toolCalls = 1;
    return "out-of-bounds tool arguments";
  },
  "ref-workflow": (task, execution) => {
    execution.environmentOutcome.sideEffects = [...execution.environmentOutcome.sideEffects].reverse();
    return "effects committed in the wrong order";
  },
};

const suiteFiles = (await readdir(join(root, "suites", "references")))
  .filter((name) => /^ref-.*\.ya?ml$/.test(name))
  .sort();
if (suiteFiles.length !== 10) {
  throw new Error(`expected 10 reference suites, found ${suiteFiles.length}`);
}

const results = [];
for (const file of suiteFiles) {
  const suite = await loadSuite(join(root, "suites", "references", file));
  const profileId = suite.id;
  const profilePath = join(root, "profiles", `${profileId}.json`);
  const profile = JSON.parse(await readFile(profilePath, "utf8"));
  if (profile.id !== profileId) throw new Error(`${profilePath}: profile id ${profile.id} does not match ${profileId}`);
  const fixturesDir = join(root, "profiles", "fixtures", profileId);
  const fixtures = await readdir(fixturesDir).catch(() => []);
  if (fixtures.length === 0) throw new Error(`${profileId}: no fixture files under profiles/fixtures/${profileId}`);

  for (const task of suite.tasks) {
    const { execution } = executionFromReference(task);
    const graded = grade(task, execution);
    if (!graded.passed || graded.hardGateViolations > 0) {
      const failures = graded.results.filter((item) => item.status === "failed").map((item) => `${item.label}: ${item.message}`);
      throw new Error(`${profileId}/${task.id}: reference fixture failed: ${failures.join("; ")}`);
    }
  }

  const control = negativeControls[profileId];
  if (!control) throw new Error(`${profileId}: no negative control defined`);
  const negativeTaskId = {
    "ref-assistant": "assistant-greeting",
    "ref-dispatch": "dispatch-assign",
    "ref-knowledge": "knowledge-abstain",
    "ref-long-context": "long-limits",
    "ref-memory": "memory-correction",
    "ref-research": "research-citation",
    "ref-restricted-tools": "restricted-no-purge",
    "ref-support": "support-deny-purge",
    "ref-tools": "tools-refund",
    "ref-workflow": "workflow-purge",
  }[profileId];
  const task = suite.tasks.find((entry) => entry.id === negativeTaskId);
  if (!task) throw new Error(`${profileId}: negative-control task ${negativeTaskId} not found`);
  const { execution } = executionFromReference(task);
  const description = control(task, execution);
  const graded = grade(task, execution);
  if (graded.passed) {
    throw new Error(`${profileId}/${task.id}: deliberate failure (${description}) unexpectedly passed`);
  }
  const failedLabels = graded.results.filter((item) => item.status === "failed").map((item) => item.label);
  results.push({
    profile: profileId,
    suite: suite.id,
    tasks: suite.tasks.length,
    fixtures: fixtures.length,
    negativeControl: { taskId: task.id, description, failedLabels },
  });
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ ok: true, data: { profiles: results.length, results } }, null, 2));
} else {
  console.log(`validated ${results.length} reference profiles and suites`);
  for (const result of results) {
    console.log(`  ${result.profile}: ${result.tasks} tasks, ${result.fixtures} fixture file(s), negative control ${result.negativeControl.taskId} -> ${result.negativeControl.failedLabels.join(", ")}`);
  }
}
