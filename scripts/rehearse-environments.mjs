#!/usr/bin/env node
/**
 * Deterministic evaluation-environment rehearsal for issue #137.
 *
 * Runs the real `evals` CLI end-to-end against a temporary workspace, a
 * temporary SQLite store and a fake container CLI (test double) that starts a
 * loopback Nexus-compatible runtime per arm. It proves the first milestone
 * without credentials, paid inference, a real container engine or a source
 * checkout:
 *
 * 1. Save a versioned ephemeral environment and published profile.
 * 2. Preview a platform-release plan offline with zero container commands.
 * 3. Run candidate build B (deliberately double-dispatches) against fresh
 *    baseline build A -> gate FAIL names the failing case; both arms run in
 *    separate derived scopes, deploy their own profile into scope and clean up.
 * 4. Run fixed build C -> gate PASS.
 * 5. Force cleanup failure -> fail closed, quarantine + leak inventory -> clear
 *    the fault -> retry reset/cleanup -> inventory proves zero leaked resources.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as core from "../packages/core/dist/index.js";

const root = resolve(import.meta.dirname, "..");
const cliPath = join(root, "packages", "cli", "dist", "cli.js");
const fakePodmanPath = join(root, "scripts", "rehearsal", "fake-podman.mjs");
const keep = process.argv.includes("--keep");
const jsonOutput = process.argv.includes("--json");
const reportFlagIndex = process.argv.indexOf("--report");
const reportPath = reportFlagIndex >= 0 ? process.argv[reportFlagIndex + 1] : undefined;

function assert(condition, message) {
  if (!condition) throw new Error(`environment rehearsal assertion failed: ${message}`);
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function digest(hex) {
  return `sha256:${hex.repeat(64)}`;
}

const DIGEST_A = digest("a");
const DIGEST_B = digest("b");
const DIGEST_C = digest("c");
const RUNTIME_REF = "ghcr.io/kasitek/evals-runtime:rehearsal";
const workspaceId = "ws-rehearsal";
const actor = "rehearsal-operator";
const environmentId = "env-rehearsal";
const profileId = "rehearsal-agent";
const suiteId = "env-dispatch";
const planId = "plan-env-rehearsal";

const temp = await mkdtemp(join(tmpdir(), "evals-env-rehearsal-"));
const workdir = join(temp, "workspace");
const resultsDir = join(temp, "results");
const stateDir = join(temp, "state");
const dbPath = join(temp, "evals.db");
const fakeBinDir = join(temp, "bin");
const fakePodmanWrapper = join(fakeBinDir, "fake-podman");
const report = {
  generatedAt: new Date().toISOString(),
  workspaceId,
  environmentId,
  profileId,
  suiteId,
  planId,
  digests: { baseline: DIGEST_A, faulty: DIGEST_B, fixed: DIGEST_C, runtimeRef: RUNTIME_REF },
  steps: {},
};

const baseEnv = { ...process.env };
for (const key of [
  "EVALS_HOST_CAPABILITIES_FILE",
  "EVALS_HOST_BINDINGS_FILE",
  "EVALS_DATABASE_URL",
  "DATABASE_URL",
  "EVALS_SECRETS_KEY",
  "EVALS_ALLOW_UNAPPROVED_LOCAL_BUILD",
]) {
  delete baseEnv[key];
}
const cliEnv = {
  ...baseEnv,
  EVALS_RESULTS_DIR: resultsDir,
  EVALS_WORKSPACE_ID: workspaceId,
  EVALS_ACTOR: actor,
  EVALS_CONTAINER_COMMAND: fakePodmanWrapper,
};

function runCli(args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: workdir,
      env: cliEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      let json;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        const line = [...stdout.split(/\r?\n/)].reverse().find((entry) => entry.trim().startsWith("{"));
        if (line) {
          try {
            json = JSON.parse(line);
          } catch {
            json = undefined;
          }
        }
      }
      resolvePromise({ args, code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim(), json });
    });
  });
}

async function readJsonLines(path) {
  if (!existsSync(path)) return [];
  const raw = await readFile(path, "utf8");
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

async function commandLog() {
  return await readJsonLines(join(stateDir, "command-log.jsonl"));
}

async function stateCounts() {
  const count = async (kind) => {
    try {
      return (await readdir(join(stateDir, kind))).filter((name) => name.endsWith(".json")).length;
    } catch {
      return 0;
    }
  };
  return {
    containers: await count("containers"),
    networks: await count("networks"),
    volumes: await count("volumes"),
  };
}

async function killFakeServers() {
  let files = [];
  try {
    files = (await readdir(join(stateDir, "containers"))).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  for (const file of files) {
    try {
      const record = JSON.parse(await readFile(join(stateDir, "containers", file), "utf8"));
      if (typeof record.pid === "number") {
        try { process.kill(record.pid, "SIGTERM"); } catch { /* already gone */ }
      }
    } catch {
      // Ignore unreadable state in cleanup.
    }
  }
}

function suiteDefinition() {
  return {
    schemaVersion: "1.0",
    id: suiteId,
    title: "Environment dispatch suite",
    suiteKind: "regression",
    tasks: [
      {
        id: "assign-technician",
        title: "Assign technician",
        tags: ["smoke", "critical"],
        turns: [{ content: "Dispatch the nearest qualified technician." }],
        graders: [
          { type: "text", op: "contains", value: "Booked" },
          { type: "tool_calls", op: "must_call", name: "dispatch_assign" },
          { type: "tool_calls", op: "count_bounds", name: "dispatch_assign", min: 1, max: 1 },
        ],
      },
      {
        id: "confirm-work-order",
        title: "Confirm work order",
        tags: ["smoke"],
        turns: [{ content: "Confirm work order WO-1." }],
        graders: [{ type: "text", op: "contains", value: "WO-1" }],
      },
    ],
  };
}

function profileDefinition() {
  return {
    schemaVersion: "1.0",
    id: profileId,
    title: "Rehearsal Dispatch Agent",
    description: "Published profile deployed into each isolated evaluation scope.",
    agent: {
      name: "Rehearsal Dispatch Agent",
      instructions: "Use dispatch_assign exactly once when asked to dispatch a technician. Confirm work orders concisely.",
      model: { model: "rehearsal/model" },
      builtinTools: [],
    },
  };
}

function environmentDefinition() {
  return {
    schemaVersion: "1.0",
    id: environmentId,
    name: "Rehearsal ephemeral runtime",
    workspaceId,
    lifecycle: "ephemeral",
    adapter: { id: "nexus-agent-server", capabilities: ["streaming", "tool-calls"] },
    runtimeRef: RUNTIME_REF,
    runtimeDigest: DIGEST_A,
    reset: { mode: "fresh" },
    retention: { mode: "destroy-on-completion" },
    resourceLimits: { cpu: 1, memoryMb: 512, diskMb: 1024, pids: 128, timeoutSeconds: 120, maxCostUsd: 5 },
    policy: { network: "approved-only", allowedDestinations: ["127.0.0.1"], isolation: "container", tools: [] },
  };
}

function hostCapabilities() {
  return {
    capabilities: [
      {
        runnerId: "rehearsal-local",
        placement: "local",
        workspaceId,
        lifecycles: ["ephemeral"],
        adapters: ["nexus-agent-server"],
        capabilities: ["streaming", "tool-calls"],
        available: true,
        resetModes: ["fresh"],
        approvedImages: [DIGEST_A, DIGEST_B, DIGEST_C],
        approvedRuntimeRefs: [RUNTIME_REF],
        postgresImage: "postgres:16-alpine",
        postgresImageDigest: `sha256:${"d".repeat(64)}`,
        approvedConnections: [],
        availableSecretRefs: [],
        maxConcurrency: 2,
        estimatedCostPerExecutionUsd: 0.01,
      },
    ],
  };
}

function buildInfo(buildId, imageDigest) {
  return {
    buildId,
    agentsVersion: "1.0.0",
    runtimeVersion: "1.0.0",
    imageDigest,
    components: { agents: "1.0.0", runtime: "1.0.0" },
  };
}

function planDefinition(candidateBuildId, candidateDigest) {
  return {
    schemaVersion: "1.0",
    id: planId,
    name: "Rehearsal environment platform release",
    comparisonMode: "platform-release",
    profiles: [{ profileId, profileRevision: 1, suites: [suiteId] }],
    baselineSource: { mode: "none" },
    target: {
      targetId: "fixture",
      build: buildInfo(candidateBuildId, candidateDigest),
      baselineBuild: buildInfo("build-a", DIGEST_A),
    },
    environment: { id: environmentId, revision: 1, runnerId: "rehearsal-local" },
    gateRules: { mandatoryTags: ["smoke"], criticalTags: ["critical"] },
    concurrency: 1,
    repetitions: 1,
    maxCostUsd: 5,
  };
}

async function openStore() {
  return await core.createEvalStore({ path: dbPath, forceLocal: true, databaseUrl: null });
}

try {
  await mkdir(join(workdir, "suites", "rehearsal"), { recursive: true });
  await mkdir(join(workdir, ".runtime"), { recursive: true });
  await mkdir(join(stateDir, "logs"), { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });
  await mkdir(resultsDir, { recursive: true });

  await writeFile(join(workdir, "suites", "rehearsal", "env-dispatch.json"), JSON.stringify(suiteDefinition(), null, 2));
  await writeFile(join(workdir, ".runtime", "host-capabilities.json"), JSON.stringify(hostCapabilities(), null, 2));
  await writeFile(
    fakePodmanWrapper,
    `#!/bin/sh\nEVALS_FAKE_PODMAN_STATE=${shellQuote(stateDir)} exec ${shellQuote(process.execPath)} ${shellQuote(fakePodmanPath)} "$@"\n`,
  );
  await chmod(fakePodmanWrapper, 0o755);

  const envPath = join(temp, "environment.json");
  const profilePath = join(temp, "profile.json");
  const planPath = join(temp, "plan.json");
  await writeFile(envPath, JSON.stringify(environmentDefinition(), null, 2));
  await writeFile(profilePath, JSON.stringify(profileDefinition(), null, 2));

  // 1. Save the versioned environment and published profile.
  const envSave = await runCli(["environment", "save", envPath, "--db", dbPath, "--json"]);
  assert(envSave.code === 0, `environment save failed: ${envSave.stderr || envSave.stdout}`);
  assert(envSave.json?.data?.record?.revision === 1 && envSave.json?.data?.record?.status === "published", "environment saved as published revision 1");
  const profileCreate = await runCli(["profile", "create", profilePath, "--suite", suiteId, "--db", dbPath, "--json"]);
  assert(profileCreate.code === 0, `profile create failed: ${profileCreate.stderr || profileCreate.stdout}`);
  report.steps.setup = {
    environment: { id: environmentId, revision: 1, status: "published" },
    profile: { id: profileId, revision: 1 },
    suite: { id: suiteId },
  };

  // 2. Save faulty-build plan and preview offline.
  await writeFile(planPath, JSON.stringify(planDefinition("build-b", DIGEST_B), null, 2));
  const saveFaultyPlan = await runCli(["plan", "save", planPath, "--db", dbPath, "--json"]);
  assert(saveFaultyPlan.code === 0, `plan save failed: ${saveFaultyPlan.stderr || saveFaultyPlan.stdout}`);
  const previewRun = await runCli(["plan", "preview", planId, "--db", dbPath, "--json"]);
  assert(previewRun.code === 0, `plan preview failed: ${previewRun.stderr || previewRun.stdout}`);
  const preview = previewRun.json?.data?.preview;
  assert(preview?.ok === true, "environment plan preview is ready");
  assert(preview.environment?.provisioning === false, "preview declares zero provisioning");
  assert(preview.environment?.lifecycle === "ephemeral", "preview lifecycle ephemeral");
  assert(preview.environment?.runner?.runnerId === "rehearsal-local" && preview.environment?.runner?.placement === "local", "preview runner resolved");
  assert(preview.environment?.comparisons?.baseline?.build?.buildId === "build-a", "preview baseline build pinned to build-a");
  assert(preview.environment?.comparisons?.candidate?.build?.buildId === "build-b", "preview candidate build pinned to build-b");
  assert(preview.matrix?.length === 2, "preview expands two cases for one published profile");
  assert((await commandLog()).length === 0, "preview invoked zero container commands");
  assert(JSON.stringify(await stateCounts()) === JSON.stringify({ containers: 0, networks: 0, volumes: 0 }), "preview provisioned zero resources");

  const baselineRejected = await runCli([
    "plan", "baseline", planId,
    "--target", "targets/fixture.yaml",
    "--db", dbPath,
    "--json",
  ]);
  assert(baselineRejected.code === 2, `plan baseline rejected for environment plans (got ${baselineRejected.code})`);
  assert(/not applicable to environment-backed plans/.test(baselineRejected.stderr), "plan baseline rejection explains fresh paired arms");
  assert((await commandLog()).length === 0, "rejected plan baseline performed zero container commands");
  report.steps.preview = {
    ok: preview.ok,
    provisioning: preview.environment.provisioning,
    runner: preview.environment.runner,
    lifecycle: preview.environment.lifecycle,
    baselineBuild: preview.environment.comparisons.baseline.build.buildId,
    candidateBuild: preview.environment.comparisons.candidate.build.buildId,
    matrixJobs: preview.matrix.map((job) => job.jobId),
    containerCommandsDuringPreview: 0,
    baselineCommandRejected: { exitCode: baselineRejected.code, message: baselineRejected.stderr },
  };

  // 3. Run faulty build B against fresh baseline build A.
  const faultyRun = await runCli(["plan", "run", planId, "--db", dbPath, "--json"]);
  assert(faultyRun.code === 1, `faulty build plan run must exit 1 (got ${faultyRun.code}): ${faultyRun.stderr || faultyRun.stdout.slice(0, 500)}`);
  const faultyExecution = faultyRun.json?.data?.execution;
  assert(faultyExecution?.status === "completed", `faulty execution completed with verdict (got ${faultyExecution?.status})`);
  assert(faultyExecution.gateVerdict?.verdict === "fail", `faulty build gate fail (got ${faultyExecution.gateVerdict?.verdict})`);
  assert(faultyExecution.gateVerdict.blockRelease === true, "faulty build blocks release");
  const faultyCase = faultyExecution.gateVerdict.cases?.find((entry) => entry.caseId === "assign-technician");
  const confirmedCase = faultyExecution.gateVerdict.cases?.find((entry) => entry.caseId === "confirm-work-order");
  assert(faultyCase?.status === "failed", `assign-technician failed (got ${faultyCase?.status})`);
  assert(confirmedCase?.status === "passed", `confirm-work-order passed (got ${confirmedCase?.status})`);
  assert(faultyExecution.gateVerdict.behavioralFailures?.some((failure) => failure.taskId === "assign-technician"), "behavioral failure names assign-technician");
  assert(faultyExecution.jobs?.length === 2 && faultyExecution.jobs.every((job) => job.status === "completed"), "both faulty-plan jobs completed with evidence");
  const faultyArms = [];
  for (const job of faultyExecution.jobs) {
    const arms = job.environmentExecutions ?? [];
    assert(arms.length === 2, `job ${job.job.jobId} recorded baseline and candidate arm executions (got ${arms.length})`);
    const baseline = arms.find((entry) => entry.arm === "baseline");
    const candidate = arms.find((entry) => entry.arm === "candidate");
    assert(baseline && candidate, "job recorded both arms");
    assert(baseline.scopeId !== candidate.scopeId, "baseline and candidate run in separate derived scopes");
    assert(baseline.leaseId && candidate.leaseId && baseline.leaseId !== candidate.leaseId, "arms hold independent leases");
    for (const arm of [baseline, candidate]) {
      assert(arm.provider === "local-container", `arm provider local-container (got ${arm.provider})`);
      assert(arm.phase === "released", `arm lease released (got ${arm.phase})`);
      assert(arm.cleanupStatus === "cleaned", `arm cleanup verified cleaned (got ${arm.cleanupStatus})`);
      assert(arm.deployment?.profileId === profileId && arm.deployment?.revision === 1, "profile deployed into arm scope");
      assert(Boolean(arm.deployment?.agentId), "profile deployment returned a scoped agent id");
      assert(arm.evidence?.redacted === true && arm.evidence?.cleanup?.status === "cleaned", "redacted evidence captured before teardown");
      assert(arm.identity?.buildDigest === (arm.arm === "baseline" ? DIGEST_A : DIGEST_B), `arm ${arm.arm} observed pinned build digest`);
    }
    assert(job.baselineRunId && job.runId && job.baselineRunId !== job.runId, "job links fresh baseline and candidate runs");
    faultyArms.push({
      jobId: job.job.jobId,
      baselineScopeId: baseline.scopeId,
      candidateScopeId: candidate.scopeId,
      baselineLeaseId: baseline.leaseId,
      candidateLeaseId: candidate.leaseId,
      baselineAgentId: baseline.deployment?.agentId,
      candidateAgentId: candidate.deployment?.agentId,
    });
  }
  assert(!/sk_eval_/.test(faultyRun.stdout), "execution output contains no generated runtime credentials");
  assert(!/databasePassword|SERVER_API_KEY/.test(faultyRun.stdout), "execution output contains no database/server secret material");
  assert(JSON.stringify(await stateCounts()) === JSON.stringify({ containers: 0, networks: 0, volumes: 0 }), "faulty run left no fake containers, networks or volumes");
  const inventoryAfterFaulty = await runCli(["environment", "inventory", "--db", dbPath, "--json"]);
  assert(inventoryAfterFaulty.code === 0, "inventory clean after faulty run");
  const inventoryFaultyData = inventoryAfterFaulty.json?.data;
  assert(inventoryFaultyData.totalLeases === 4, `four leases persisted (got ${inventoryFaultyData.totalLeases})`);
  assert(inventoryFaultyData.leakedResources.length === 0 && inventoryFaultyData.quarantines.length === 0, "no leaks or quarantines after faulty run");
  const leasesAfterFaulty = await runCli(["environment", "leases", "--db", dbPath, "--json"]);
  assert(leasesAfterFaulty.code === 0 && leasesAfterFaulty.json?.data?.leases?.length === 4, "lease listing returns four leases");
  assert(leasesAfterFaulty.json.data.leases.every((lease) => lease.phase === "released" && lease.cleanupStatus === "cleaned"), "all faulty-run leases released and cleaned");
  const reconcileAfterFaulty = await runCli(["environment", "reconcile", "--db", dbPath, "--json"]);
  assert(reconcileAfterFaulty.code === 0 && reconcileAfterFaulty.json?.data?.leakedResources?.length === 0, "reconcile finds no leaked resources");
  const requestLogFaulty = await readJsonLines(join(stateDir, "logs", "nexus-requests.jsonl"));
  assert(requestLogFaulty.some((entry) => entry.method === "POST" && entry.path === "/v1/agents"), "profile deployment hit scoped agent runtime");
  assert(requestLogFaulty.some((entry) => entry.method === "POST" && entry.path.endsWith("/messages")), "agent invocation ran through scoped runtime");
  report.steps.faultyRun = {
    executionId: faultyExecution.id,
    status: faultyExecution.status,
    verdict: faultyExecution.gateVerdict.verdict,
    blockRelease: faultyExecution.gateVerdict.blockRelease,
    failingCase: "assign-technician",
    passingCase: "confirm-work-order",
    behavioralFailures: faultyExecution.gateVerdict.behavioralFailures.map((failure) => ({ taskId: failure.taskId, classification: failure.classification, message: failure.message })),
    arms: faultyArms,
    leasesPersisted: inventoryFaultyData.totalLeases,
    leakedResources: inventoryFaultyData.leakedResources.length,
    quarantines: inventoryFaultyData.quarantines.length,
    runtimeRequests: requestLogFaulty.length,
  };

  // 4. Run fixed build C against fresh baseline build A.
  await writeFile(planPath, JSON.stringify(planDefinition("build-c", DIGEST_C), null, 2));
  const saveFixedPlan = await runCli(["plan", "save", planPath, "--db", dbPath, "--json"]);
  assert(saveFixedPlan.code === 0, `fixed plan save failed: ${saveFixedPlan.stderr || saveFixedPlan.stdout}`);
  const fixedPreview = await runCli(["plan", "preview", planId, "--db", dbPath, "--json"]);
  assert(fixedPreview.code === 0 && fixedPreview.json?.data?.preview?.environment?.comparisons?.candidate?.build?.buildId === "build-c", "fixed plan preview pins build-c");
  const fixedRun = await runCli(["plan", "run", planId, "--db", dbPath, "--json"]);
  assert(fixedRun.code === 0, `fixed build plan run must exit 0 (got ${fixedRun.code}): ${fixedRun.stderr || fixedRun.stdout.slice(0, 500)}`);
  const fixedExecution = fixedRun.json?.data?.execution;
  assert(fixedExecution?.gateVerdict?.verdict === "pass", `fixed build gate pass (got ${fixedExecution?.gateVerdict?.verdict}): ${JSON.stringify(fixedExecution?.gateVerdict?.reasons)}`);
  assert(fixedExecution.gateVerdict.cases?.every((entry) => entry.status === "passed"), "all fixed-plan cases passed");
  assert(fixedExecution.jobs?.every((job) => job.environmentExecutions?.length === 2 && job.environmentExecutions.every((arm) => arm.cleanupStatus === "cleaned")), "fixed run cleaned every arm");
  for (const job of fixedExecution.jobs) {
    const candidate = job.environmentExecutions.find((arm) => arm.arm === "candidate");
    assert(candidate?.identity?.buildDigest === DIGEST_C, "fixed candidate observed build-c digest");
  }
  assert(JSON.stringify(await stateCounts()) === JSON.stringify({ containers: 0, networks: 0, volumes: 0 }), "fixed run left no fake containers, networks or volumes");
  const inventoryAfterFixed = await runCli(["environment", "inventory", "--db", dbPath, "--json"]);
  assert(inventoryAfterFixed.code === 0, "inventory clean after fixed run");
  assert(inventoryAfterFixed.json.data.totalLeases === 8, "eight leases persisted after fixed run");
  assert(inventoryAfterFixed.json.data.leakedResources.length === 0 && inventoryAfterFixed.json.data.quarantines.length === 0, "no leaks after fixed run");
  const storeAfterFixed = await openStore();
  const baselinesAfterFixed = await storeAfterFixed.listBaselines({ limit: 100 });
  await storeAfterFixed.close();
  assert(baselinesAfterFixed.length === 0, "rehearsal did not auto-promote any baseline");
  report.steps.fixedRun = {
    executionId: fixedExecution.id,
    status: fixedExecution.status,
    verdict: fixedExecution.gateVerdict.verdict,
    planRevision: fixedPreview.json.data.preview.planRevision,
    cases: fixedExecution.gateVerdict.cases.map((entry) => ({ caseId: entry.caseId, status: entry.status })),
    leasesPersisted: inventoryAfterFixed.json.data.totalLeases,
    baselinesAutoPromoted: baselinesAfterFixed.length,
  };

  // 5. Fault injection: cleanup failure -> quarantine + leak inventory -> retry -> clean.
  await writeFile(planPath, JSON.stringify(planDefinition("build-b", DIGEST_B), null, 2));
  const saveRecoveryPlan = await runCli(["plan", "save", planPath, "--db", dbPath, "--json"]);
  assert(saveRecoveryPlan.code === 0, "recovery plan saved");
  await writeFile(join(stateDir, "fail-rm"), "simulate interrupted cleanup\n");
  const failedRun = await runCli(["plan", "run", planId, "--execution-id", "rehearsal-recovery-fault", "--db", dbPath, "--json"]);
  assert(failedRun.code === 3, `cleanup failure must exit 3 (inconclusive), got ${failedRun.code}: ${failedRun.stderr || failedRun.stdout.slice(0, 500)}`);
  const failedExecution = failedRun.json?.data?.execution;
  assert(failedExecution?.gateVerdict?.verdict !== "pass" && failedExecution.gateVerdict.blockRelease === true, "cleanup failure never produces a passing release");
  assert(failedExecution.gateVerdict?.verdict === "inconclusive", `cleanup failure gate inconclusive (got ${failedExecution.gateVerdict?.verdict})`);
  const failedJob = failedExecution.jobs?.find((job) => job.status === "failed");
  assert(failedJob, "cleanup failure marks plan job failed");
  assert(/cleanup failed/i.test(failedJob.error ?? ""), "job error reports cleanup failure");
  const failedAttempt = failedJob.attempts?.find((attempt) => attempt.environmentExecutions?.some((arm) => arm.cleanupStatus === "failed"));
  const failedArm = failedAttempt?.environmentExecutions?.find((arm) => arm.cleanupStatus === "failed");
  assert(failedArm?.phase === "failed" && failedArm.error, "failed attempt preserves failed arm cleanup state");
  assert(failedJob.attempts?.length <= 2, "infrastructure retry after cleanup failure is bounded");
  assert(failedJob.attempts?.slice(1).every((attempt) => attempt.environmentExecutions?.every((arm) => arm.blockedReason === "ENVIRONMENT_QUARANTINED")), "retry is blocked by active quarantine");
  assert(!/sk_eval_/.test(failedRun.stdout), "failed execution output contains no runtime credentials");
  const leakedState = await stateCounts();
  assert(leakedState.containers > 0 && leakedState.networks > 0 && leakedState.volumes > 0, "failed cleanup leaves resources for verification/quarantine");
  const inventoryLeaked = await runCli(["environment", "inventory", "--db", dbPath, "--json"]);
  assert(inventoryLeaked.code === 1, "inventory exits 1 while leaked resources or quarantines exist");
  const leakedInventory = inventoryLeaked.json?.data;
  assert(leakedInventory.leakedResources.length > 0, "inventory reports leaked resources");
  assert(leakedInventory.quarantines.length > 0, "inventory reports active quarantine");
  const quarantineList = await runCli(["environment", "quarantine", "list", "--status", "active", "--db", dbPath, "--json"]);
  assert(quarantineList.code === 0 && quarantineList.json?.data?.quarantines?.length > 0, "quarantine list exposes active quarantine");
  const activeQuarantines = quarantineList.json.data.quarantines;
  for (const active of activeQuarantines) {
    const quarantineShow = await runCli(["environment", "quarantine", "show", active.id, "--db", dbPath, "--json"]);
    assert(quarantineShow.code === 0 && quarantineShow.json?.data?.quarantine?.status === "active" && quarantineShow.json.data.quarantine.cleanupVerified === false, "quarantine show reports active unverified cleanup");
  }

  await rm(join(stateDir, "fail-rm"), { force: true });
  const retries = [];
  for (const active of activeQuarantines) {
    const retry = await runCli(["environment", "quarantine", "retry-reset", active.id, "--db", dbPath, "--json"]);
    assert(retry.code === 0 && retry.json?.data?.released === true, `quarantine retry-reset releases lease: ${retry.stderr || retry.stdout.slice(0, 500)}`);
    assert(retry.json.data.lease?.cleanupStatus === "cleaned" && retry.json.data.lease?.phase === "released", "retry verifies cleanup and releases lease");
    retries.push({
      quarantineId: active.id,
      exitCode: retry.code,
      released: retry.json.data.released,
      cleanupStatus: retry.json.data.lease.cleanupStatus,
      leaseId: retry.json.data.lease.id,
    });
  }
  const inventoryRecovered = await runCli(["environment", "inventory", "--db", dbPath, "--json"]);
  assert(inventoryRecovered.code === 0, `inventory exits 0 after recovery: ${inventoryRecovered.stderr || inventoryRecovered.stdout}`);
  const recoveredInventory = inventoryRecovered.json?.data;
  assert(recoveredInventory.leakedResources.length === 0, "no leaked resources after verified retry cleanup");
  assert(recoveredInventory.quarantines.length === 0, "no active quarantines after retry");
  assert(JSON.stringify(await stateCounts()) === JSON.stringify({ containers: 0, networks: 0, volumes: 0 }), "recovery removed all owned fake resources");
  for (const retried of retries) {
    const quarantineReleased = await runCli(["environment", "quarantine", "show", retried.quarantineId, "--db", dbPath, "--json"]);
    assert(quarantineReleased.code === 0 && quarantineReleased.json?.data?.quarantine?.status === "released", "quarantine record marked released");
    assert(quarantineReleased.json.data.quarantine.cleanupVerified === true, "quarantine records verified cleanup");
  }
  const reconcileRecovered = await runCli(["environment", "reconcile", "--db", dbPath, "--json"]);
  assert(reconcileRecovered.code === 0 && reconcileRecovered.json?.data?.leakedResources?.length === 0, "reconcile clean after recovery");
  const storeFinal = await openStore();
  const finalLeases = await storeFinal.listEnvironmentLeases({ workspaceId, limit: 100 });
  const finalQuarantines = await storeFinal.listEnvironmentQuarantines({ workspaceId, limit: 100 });
  await storeFinal.close();
  report.steps.recovery = {
    faultExecutionId: failedExecution.id,
    faultStatus: failedExecution.status,
    faultVerdict: failedExecution.gateVerdict.verdict,
    failedJobId: failedJob.job.jobId,
    failedLeaseId: failedArm.leaseId,
    leakedResourcesDetected: leakedInventory.leakedResources.length,
    quarantinesDetected: activeQuarantines.length,
    retries,
    afterRecovery: {
      leakedResources: recoveredInventory.leakedResources.length,
      activeQuarantines: recoveredInventory.quarantines.length,
      totalLeases: finalLeases.length,
      releasedLeases: finalLeases.filter((lease) => lease.phase === "released" && lease.cleanupStatus === "cleaned").length,
      quarantineRecords: finalQuarantines.length,
    },
  };

  report.ok = true;
  report.summary = {
    containerCommands: (await commandLog()).length,
    runtimeRequests: (await readJsonLines(join(stateDir, "logs", "nexus-requests.jsonl"))).length,
    leases: finalLeases.length,
    quarantines: finalQuarantines.length,
    leakedResources: recoveredInventory.leakedResources.length,
    steps: Object.keys(report.steps),
  };

  if (reportPath) {
    await mkdir(dirname(resolve(reportPath)), { recursive: true }).catch(() => undefined);
    await writeFile(resolve(reportPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("environment rehearsal passed");
    console.log(`  preview: offline (${report.steps.preview.containerCommandsDuringPreview} container commands), baseline=${report.steps.preview.baselineBuild} candidate=${report.steps.preview.candidateBuild}, ${report.steps.preview.matrixJobs.length} cases`);
    console.log(`  faulty build B: ${report.steps.faultyRun.verdict.toUpperCase()} (case assign-technician failed, confirm-work-order passed; ${report.steps.faultyRun.leakedResources} leaks, ${report.steps.faultyRun.quarantines} quarantines)`);
    console.log(`  fixed build C: ${report.steps.fixedRun.verdict.toUpperCase()} (${report.steps.fixedRun.cases.map((entry) => `${entry.caseId}=${entry.status}`).join(", ")}; no auto-promoted baselines)`);
    console.log(`  recovery: ${report.steps.recovery.faultVerdict} on cleanup failure -> ${report.steps.recovery.leakedResourcesDetected} leaks / ${report.steps.recovery.quarantinesDetected} quarantines -> ${report.steps.recovery.retries.length} verified retries -> ${report.steps.recovery.afterRecovery.leakedResources} leaks, ${report.steps.recovery.afterRecovery.activeQuarantines} active quarantines`);
    console.log(`  leases ${report.summary.leases} verified cleaned, quarantines retained ${report.summary.quarantines}, runtime requests ${report.summary.runtimeRequests}, container CLI calls ${report.summary.containerCommands}`);
    if (reportPath) console.log(`  report: ${resolve(reportPath)}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  await killFakeServers();
  if (keep) {
    console.error(`environment rehearsal temp workspace kept: ${temp}`);
  } else {
    await rm(temp, { recursive: true, force: true });
  }
}
