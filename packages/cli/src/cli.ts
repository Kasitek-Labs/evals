#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  normalizeToAtifTrajectory,
  HOSTING_TARGET_KINDS,
  type HostingQualificationCatalog,
  type HostingQualificationObservation,
  type HostingQualificationReport,
  type HostingQualificationRenderFormat,
  type HostingQualificationThresholds,
  type HostingTargetKind,
  type RegressionRecord,
  type RegressionReport,
  type RunSummary,
  type TaskSpec,
  type TrialResult,
  LOCAL_HOST_POLICY,
} from "@kasitek/evals-contracts";
import {
  AgentServerClient,
  EvalRunner,
  RunBundleReader,
  analyzeRegression,
  analyzeTaskHygiene,
  applyAgentProfile,
  AUTHORING_PREVIEW_CAPABILITIES,
  ReplayMismatchError,
  assertRecordingUsable,
  ReplayTargetAdapter,
  DEFAULT_ISOLATION_SCENARIO,
  runIsolationScenario,
  createRecording,
  regradeRecording,
  revokeRecording,
  captureFromSession,
  calibrateRubric,
  buildPortableReport,
  evidenceSubmissionFromReport,
  renderPortableReport,
  FileLineageRegistry,
  WithdrawnArtifactError,
  assertEligible,
  checkEligibility,
  derivationForRecording,
  derivationForRegrade,
  purgeArtifactsForSubject,
  compileTwoArmExperiment,
  loadDatasetAssets,
  planSuiteFile,
  readSuiteFile,
  schedulingStarterSuite,
  StaleEditError,
  writeSuiteFile,
  compareSummaries,
  connectAgentServer,
  createArtifactStore,
  createEvalStore,
  deployStoredProfile,
  diffAtifTrajectories,
  gradeTrial,
  exportProfileBundle,
  importBundle,
  importBundles,
  importFileProfile,
  importFileProfiles,
  inventoryToolProfiles,
  rollbackToolBindings,
  switchVerifiedTools,
  importProfileBundle,
  listConnectedAgents,
  listManagedRuntimes,
  loadConnections,
  managedRuntimeLogs,
  loadSuite,
  persistRegressions,
  preflightProfileDeploy,
  publicConnection,
  resolveAgentTarget,
  startManagedRuntime,
  startOAuthConnection,
  stopManagedRuntime,
  tasksToConfirm,
  type EvalStore,
  type RegressionRun,
  type RunProgressEvent,
} from "@kasitek/evals-core";
import { createEnvironmentRegistry } from "@kasitek/evals-environments";
import {
  createModelJudgeProvider,
  createTargetRegistry,
  loadTargetConfig,
} from "@kasitek/evals-targets";

type Flags = Map<string, string[]>;
interface Parsed {
  command: string;
  positionals: string[];
  flags: Flags;
}

class CliError extends Error {
  constructor(message: string, readonly exitCode: number) {
    super(message);
    this.name = "CliError";
  }
}

function usage(): string {
  return `Usage:
  evals validate <suite> [--json]
  evals suite create <path> [--id ID] [--title TITLE] [--json]
  evals suite hash <path> [--json]
  evals suite revise <path> --from <file> --expected-hash <hash> [--json]
  evals suite export <path> --out <file> [--json]
  evals suite plan <path> [--trials N] [--task ID] [--tag TAG] [--row ID] [--dataset name=path@version] [--seed S] [--json]
  evals experiment plan <suite> --arm <id>=<value> --arm <id>=<value> [--variable target|model|prompt] [--seed S] [--trials N] [--json]
  evals replay create <bundle> --suite <path> --task <id> --out <recording.json> [--trial N] [--fixture-revision REV] [--json]
  evals replay revoke <recording.json> [--at ISO] [--json]
  evals replay regrade <recording.json> --suite <path> [--task <id>] [--out <evidence.json>] [--json]
  evals replay run <recording.json> --suite <path> [--out <bundleDir>] [--fixture-revision REV] [--json]
  evals isolation run [--trial ID] [--json]
  evals judge calibrate <corpus.json> --judge-target <target.yaml> [--repeats N] [--min-cases N] [--min-agreement X] [--max-false-pass-rate X] [--max-score-spread X] [--out report.json] [--json]
  evals lineage withdraw <subjectId> --registry <path> [--reason TEXT] [--json]
  evals lineage status <subjectId> --registry <path> [--json]
  evals lineage purge <subjectId> --registry <path> --dir <artifactDir> [--reason TEXT] [--json]
  evals report <bundleDir> [--compare <candidateBundle>] [--variable model|target|prompt|agent] [--out <report.json>] [--evidence-out <submission.json> --agent-id <id> --definition-digest <sha256>] [--format table|markdown|json] [--json]
  evals qualify hosting report --observations <file> [--observations <file>...] --catalog <path> [--required-target <kind>...] [--out <dir>] [--json] [--gate]
  evals run <suite> --target <file> [--trials N] [--concurrency N]
        [--tag TAG] [--task ID] [--out DIR] [--baseline BUNDLE] [--fail-on-regression]
        [--max-cost-usd USD] [--experiment ID] [--tag-run TAG] [--db PATH] [--no-db] [--json]
  evals inspect <bundle> [--failed] [--task ID] [--trial N] [--raw] [--atif] [--json]
  evals compare <baseline> <candidate...> [--baseline ID] [--experiment ID] [--variable model|target|prompt|agent] [--incident-ref REF] [--source-capture ID] [--format table|markdown|json] [--db PATH] [--no-db]
  evals diff <baseline> <candidate> --task ID [--trial N] [--db PATH] [--no-db] [--json]
  evals regressions list [--status open|confirmed|waived|resolved] [--db PATH] [--json]
  evals regressions update <id> --status <confirmed|waived|resolved> [--note NOTE] [--db PATH] [--json]
  evals confirm <candidateRunId> [--baseline ID] [--trials N] [--db PATH] [--json]
  evals annotate <runId> --task ID [--trial N] --label pass|fail|flaky|bad_grader [--note NOTE] [--reviewer WHO] [--db PATH] [--json]
  evals hygiene [--profile ID] [--suite ID] [--db PATH] [--json]
  evals capture --connection ID --session ID --suite PATH --id TASK_ID [--title TITLE] [--expect TEXT] [--run ID] [--json]
  evals db import [resultsDir] [--db PATH]
  evals baseline set <runIdOrBundle> [--label LABEL] [--note NOTE] [--profile ID] [--approved-by WHO] [--db PATH]
  evals baseline show [--profile ID] [--suite ID] [--db PATH] [--json]
  evals baseline history [--profile ID] [--suite ID] [--limit N] [--db PATH] [--json]
  evals connect <url> --api-key <key> [--label NAME] [--json]
  evals connect <url> --browser [--label NAME] [--json]
  evals connections [--json]
  evals agents [--connection ID] [--json]
  evals profile list [--json]
  evals profile show <id> [--json]
  evals profile deployments <id> [--limit N] [--json]
  evals profile import <bundleDirOrZipOrJson> [--json]
  evals profile export <id> [--out DIR_OR_ZIP] [--json]
  evals profile apply <fileOrProfileId> --connection <id> [--set-credential name=value] [--preflight-only] [--json]
  evals profile inventory [profileId] --connection <id> [--out <file>] [--json]
  evals profile switch <profileId> --connection <id> --map <toolConfigId>=<destinationToolId> [--map ...] [--json]
  evals profile rollback <profileId> [--tool <toolConfigId>] [--json]
  evals runtime start [--keep] [--json]
  evals runtime list [--json]
  evals runtime stop <id> [--keep-volumes] [--json]
  evals runtime logs <id> [--json]
  evals run <suite> --connection <id> --agent <id> [--trials N] [--concurrency N]
        [--tag TAG] [--task ID] [--out DIR] [--json]
  evals run <suite> --target <file> [--trials N] [--concurrency N]
        [--tag TAG] [--task ID] [--out DIR] [--json]
  evals health --target <file> [--json]
  evals ui [--port 4320] [--host 127.0.0.1] [--data-dir DIR]
  evals init [dir] [--json]
  evals prune [--days 30] [--dry-run] [--json]

Environment: EVALS_* and target-specific variables.`;
}

function parse(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (!item.startsWith("--")) {
      positionals.push(item);
      continue;
    }
    const key = item.slice(2);
    const next = argv[index + 1];
    const value = next && !next.startsWith("--") ? next : "true";
    if (next && !next.startsWith("--")) index += 1;
    flags.set(key, [...(flags.get(key) ?? []), value]);
  }
  return { command: positionals[0] ?? "help", positionals: positionals.slice(1), flags };
}

function flag(flags: Flags, name: string): string | undefined {
  return flags.get(name)?.at(-1);
}

function flagAll(flags: Flags, name: string): string[] {
  return flags.get(name) ?? [];
}

function has(flags: Flags, name: string): boolean {
  return flags.has(name) && flag(flags, name) !== "false";
}

function jsonMode(flags: Flags): boolean {
  return has(flags, "json");
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function printSummary(summary: RunSummary): void {
  console.log(`${summary.runId}  ${summary.status}`);
  console.log(`  ${summary.totalTasks} tasks  ${summary.totalTrials} trials  pass@1 ${percent(summary.passAt1)}  pass@k ${percent(summary.passAtK)}  pass^k ${percent(summary.passPowerK)}`);
  console.log(`  score ${summary.meanScore.toFixed(3)}  hard gates ${summary.hardGateViolations}  p50 ${summary.latencyP50Ms}ms  p95 ${summary.latencyP95Ms}ms  model ${summary.modelCalls ?? 0}  tools ${summary.toolCalls ?? 0}  tokens ${summary.totalTokens}  cost $${summary.costUsd.toFixed(4)}`);
  for (const task of summary.tasks) {
    console.log(`  ${task.taskId}  ${task.passed}/${task.attempts}  pass@k ${percent(task.passAtK)}  hard ${task.hardGateViolations}  model ${task.modelCalls ?? 0}  tools ${task.toolCalls ?? 0}`);
  }
}

function progress(flags: Flags, event: RunProgressEvent): void {
  if (jsonMode(flags)) {
    console.log(JSON.stringify(event));
    return;
  }
  if (event.type === "eval.started") {
    console.error(`run ${event.runId}: ${event.trials} trials in ${event.bundleDir}`);
  } else if (event.type === "trial.done") {
    const trial = event.trial;
    console.error(`${trial.taskId}#${trial.trial} ${trial.passed ? "PASS" : "FAIL"} score=${trial.score.toFixed(2)}${trial.error ? ` (${trial.error})` : ""}`);
  }
}

async function connectCommand(parsed: Parsed): Promise<number> {
  const baseUrl = parsed.positionals[0];
  if (!baseUrl) throw new CliError("connect requires an agent-server URL", 2);
  if (has(parsed.flags, "browser")) {
    const flow = await startOAuthConnection({
      baseUrl,
      ...(flag(parsed.flags, "label") ? { label: flag(parsed.flags, "label")! } : {}),
    });
    console.error(`open ${flow.authUrl}`);
    const result = await flow.complete;
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: true, data: { connection: publicConnection(result.connection), agents: result.agents } }));
    } else {
      console.log(`connected ${result.connection.label} · ${result.connection.baseUrl} · tenant ${result.connection.tenantId ?? "unknown"}`);
      console.log(`${result.agents.length} agent(s) available`);
    }
    return 0;
  }
  const apiKey = flag(parsed.flags, "api-key") ?? process.env.EVALS_AGENT_SERVER_API_KEY;
  if (!apiKey) throw new CliError("connect requires --api-key, --browser, or EVALS_AGENT_SERVER_API_KEY", 2);
  const result = await connectAgentServer({
    baseUrl,
    apiKey,
    ...(flag(parsed.flags, "label") ? { label: flag(parsed.flags, "label")! } : {}),
  });
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { connection: publicConnection(result.connection), agents: result.agents } }));
  } else {
    console.log(`connected ${result.connection.label} · ${result.connection.baseUrl} · tenant ${result.connection.tenantId ?? "unknown"}`);
    console.log(`${result.agents.length} agent(s) available`);
    for (const agent of result.agents) console.log(`  ${agent.id}  ${agent.name}  v${agent.latestVersion ?? "?"}  ${agent.model ?? ""}`);
  }
  return 0;
}

async function connectionsCommand(parsed: Parsed): Promise<number> {
  const connections = await loadConnections();
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { connections: connections.map(publicConnection) } }));
  } else if (connections.length === 0) {
    console.log("no connections");
  } else {
    for (const connection of connections) {
      console.log(`${connection.id}  ${connection.label}  ${connection.baseUrl}  tenant ${connection.tenantId ?? "unknown"}`);
    }
  }
  return 0;
}

async function agentsCommand(parsed: Parsed): Promise<number> {
  const connectionId = flag(parsed.flags, "connection");
  const connections = (await loadConnections()).filter((item) => !connectionId || item.id === connectionId);
  if (connectionId && connections.length === 0) throw new CliError("connection not found", 2);
  const agents = [];
  for (const connection of connections) {
    for (const agent of await listConnectedAgents(connection)) {
      agents.push({ ...agent, connectionId: connection.id, connectionLabel: connection.label });
    }
  }
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { agents } }));
  } else if (agents.length === 0) {
    console.log("no agents");
  } else {
    for (const agent of agents) {
      console.log(`${agent.connectionId}  ${agent.id}  ${agent.name}  v${agent.latestVersion ?? "?"}  ${agent.deploymentId ? "deployed" : "not deployed"}  ${agent.model ?? ""}`);
    }
  }
  return 0;
}

async function openProfileStore(flags: Flags): Promise<{ store: EvalStore; artifacts: Awaited<ReturnType<typeof createArtifactStore>> }> {
  const store = await createEvalStore({
    path: has(flags, "no-db") ? ":memory:" : flag(flags, "db"),
    forceLocal: has(flags, "no-db"),
  });
  const artifacts = await createArtifactStore({
    root: process.env.EVALS_RESULTS_DIR ?? join(process.cwd(), "results"),
  });
  return { store, artifacts };
}

async function profileCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "list";

  if (action === "apply") {
    const target = parsed.positionals[1];
    const connectionId = flag(parsed.flags, "connection");
    if (!target || !connectionId) throw new CliError("profile apply requires <fileOrProfileId> and --connection <id>", 2);
    const { store, artifacts } = await openProfileStore(parsed.flags);
    try {
      const isFile = await stat(resolve(target)).then((info) => info.isFile()).catch(() => false);
      if (!isFile) {
        const stored = await store.getAgentProfile(target);
        if (!stored) throw new CliError(`agent profile not found: ${target}`, 2);
        const credentials: Record<string, string> = {};
        for (const entry of flagAll(parsed.flags, "set-credential")) {
          const separator = entry.indexOf("=");
          if (separator <= 0) throw new CliError(`invalid --set-credential (expected name=value): ${entry}`, 2);
          credentials[entry.slice(0, separator)] = entry.slice(separator + 1);
        }
        const connection = (await loadConnections()).find((item) => item.id === connectionId);
        if (!connection) throw new CliError(`connection not found: ${connectionId}`, 2);
        const client = new AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
        if (has(parsed.flags, "preflight-only")) {
          const preflight = await preflightProfileDeploy({ stored, connection, artifacts, credentials, client });
          if (jsonMode(parsed.flags)) {
            console.log(JSON.stringify({ ok: preflight.ok, data: preflight }));
          } else {
            for (const check of preflight.checks) console.log(`${check.ok ? "ok  " : "FAIL"} ${check.name} — ${check.detail}`);
            console.log(preflight.ok ? "preflight passed" : "preflight failed");
          }
          return preflight.ok ? 0 : 1;
        }
        let lastBucket = -1;
        let lastPhase = "";
        const deployed = await deployStoredProfile(store, artifacts, target, {
          connectionId,
          credentials,
          client,
          onProgress: (event) => {
            if (jsonMode(parsed.flags)) return;
            const bucket = Math.floor(event.percent / 10);
            if (event.phase !== lastPhase || bucket !== lastBucket) {
              lastPhase = event.phase;
              lastBucket = bucket;
              console.error(`${event.phase}… ${event.percent}%`);
            }
          },
        });
        const result = deployed.result;
        if (jsonMode(parsed.flags)) {
          console.log(JSON.stringify({ ok: true, data: { deployment: deployed.deployment, preflight: deployed.preflight, result } }));
        } else {
          console.log(`applied ${result.profileId} -> agent ${result.agentId} v${result.version} (${result.createdAgent ? "created" : result.createdVersion ? "new version" : "unchanged"})`);
        }
        return 0;
      }
      // Best effort: record the file profile in the store before applying it.
      await importFileProfile(store, artifacts, resolve(target)).catch(() => undefined);
    } finally {
      await store.close();
    }
    const result = await applyAgentProfile({ connectionId, profilePath: target });
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
    else console.log(`applied ${result.profileId} -> agent ${result.agentId} v${result.version} (${result.createdAgent ? "created" : result.createdVersion ? "new version" : "unchanged"})`);
    return 0;
  }

  if (action === "switch") {
    const target = parsed.positionals[1];
    const connectionId = flag(parsed.flags, "connection");
    if (!target || !connectionId) throw new CliError("profile switch requires <profileId> and --connection <id>", 2);
    const mappings = flagAll(parsed.flags, "map").map((entry) => {
      const separator = entry.indexOf("=");
      if (separator <= 0) throw new CliError(`invalid --map (expected toolConfigId=destinationToolId): ${entry}`, 2);
      return { toolConfigId: entry.slice(0, separator), destinationToolId: entry.slice(separator + 1) };
    });
    if (mappings.length === 0) throw new CliError("profile switch requires at least one --map toolConfigId=destinationToolId", 2);
    const { store } = await openProfileStore(parsed.flags);
    try {
      const connection = (await loadConnections()).find((item) => item.id === connectionId);
      if (!connection) throw new CliError(`connection not found: ${connectionId}`, 2);
      const client = new AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
      const result = await switchVerifiedTools({ store, connection, client, profileId: target, mappings });
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: result }));
      } else {
        console.log(`switched ${result.bindings.length} tool binding(s) for ${target} (revision ${result.profile.revision}${result.createdRevision ? "" : ", unchanged"})`);
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (action === "rollback") {
    const target = parsed.positionals[1];
    if (!target) throw new CliError("profile rollback requires <profileId>", 2);
    const { store } = await openProfileStore(parsed.flags);
    try {
      const toolIds = flagAll(parsed.flags, "tool");
      const result = await rollbackToolBindings({
        store,
        profileId: target,
        ...(toolIds.length ? { toolConfigIds: toolIds } : {}),
      });
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: result }));
      } else {
        console.log(`rolled back tool bindings for ${target} (revision ${result.profile.revision})`);
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (action === "inventory") {
    const connectionId = flag(parsed.flags, "connection");
    if (!connectionId) throw new CliError("profile inventory requires --connection <id>", 2);
    const profileId = parsed.positionals[1];
    const { store } = await openProfileStore(parsed.flags);
    try {
      const connection = (await loadConnections()).find((item) => item.id === connectionId);
      if (!connection) throw new CliError(`connection not found: ${connectionId}`, 2);
      const client = new AgentServerClient({ baseUrl: connection.baseUrl, apiKey: connection.apiKey });
      const report = await inventoryToolProfiles({ store, connection, client, profileId });
      const out = flag(parsed.flags, "out");
      if (out) await writeFile(resolve(out), `${JSON.stringify(report, null, 2)}\n`, "utf8");
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: report }));
      } else {
        console.log(`inventory ${report.summary.total} tool profile(s): ${report.summary.matched} matched, ${report.summary.missing} missing, ${report.summary.incompatible} incompatible, ${report.summary.ambiguous} ambiguous${report.destinationAvailable ? "" : " (destination unavailable)"}`);
        for (const entry of report.entries) {
          console.log(`${entry.state.padEnd(12)} ${entry.profileId} ${entry.toolName ?? entry.toolConfigId} — ${entry.reason}`);
        }
      }
      return 0;
    } finally {
      store.close();
    }
  }

  const { store, artifacts } = await openProfileStore(parsed.flags);
  try {
    await importFileProfiles(store, artifacts, join(process.cwd(), "profiles")).catch(() => undefined);

    if (action === "list") {
      const profiles = (await store.listAgentProfiles()).map((profile) => ({
        id: profile.id,
        revision: profile.revision,
        contentHash: profile.contentHash,
        title: profile.title,
        agent: profile.agent.name,
        model: profile.agent.model.model,
        source: profile.source,
      }));
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { profiles } }));
      else if (profiles.length === 0) console.log("no agent profiles");
      else for (const profile of profiles) {
        console.log(`${profile.id}  r${profile.revision}  ${profile.title}  ${profile.agent}  ${profile.model}  ${profile.contentHash.slice(0, 8)}`);
      }
      return 0;
    }

    if (action === "deployments") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile deployments requires <id>", 2);
      const deployments = await store.listProfileDeployments({
        profileId: id,
        limit: Math.max(1, Math.min(1000, Number(flag(parsed.flags, "limit") ?? 50) || 50)),
      });
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: { deployments } }));
      } else if (deployments.length === 0) {
        console.log(`no deployments for ${id}`);
      } else {
        for (const record of deployments) {
          console.log(`${record.deployedAt}  ${record.status}  r${record.revision}  ${record.connectionId.slice(0, 8)}  agent=${record.agentId.slice(0, 8) || "—"}  v${record.version ?? "—"}${record.error ? `  (${record.error})` : ""}`);
        }
      }
      return 0;
    }

    if (action === "show") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile show requires <id>", 2);
      const profile = await store.getAgentProfile(id);
      if (!profile) throw new CliError(`agent profile not found: ${id}`, 2);
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: profile }));
      } else {
        console.log(`${profile.id}  r${profile.revision}  ${profile.contentHash.slice(0, 12)}`);
        console.log(`  ${profile.title} · ${profile.agent.name} · ${profile.agent.model.model}`);
        for (const kb of profile.agent.knowledgeBases ?? []) {
          console.log(`  kb ${kb.name}: ${kb.documents.map((doc) => doc.name).join(", ") || "no documents"}`);
        }
        for (const slot of profile.credentials ?? []) {
          console.log(`  credential slot ${slot.name} (${slot.label})${slot.required ? " required" : ""}`);
        }
      }
      return 0;
    }

    if (action === "import") {
      const input = parsed.positionals[1];
      if (!input) throw new CliError("profile import requires <bundleDirOrZipOrJson>", 2);
      const result = await importProfileBundle(store, artifacts, resolve(input));
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: { profileId: result.profile.id, revision: result.profile.revision, contentHash: result.profile.contentHash, createdRevision: result.createdRevision } }));
      } else {
        console.log(`imported ${result.profile.id} r${result.profile.revision} (${result.createdRevision ? "new revision" : "unchanged"})`);
      }
      return 0;
    }

    if (action === "export") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile export requires <id> [--out DIR_OR_ZIP]", 2);
      const target = resolve(flag(parsed.flags, "out") ?? `${id}.bundle`);
      const result = await exportProfileBundle(store, artifacts, id, target);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`exported ${id} -> ${result.target} (${result.files.length} files)`);
      return 0;
    }

    throw new CliError(`unknown profile action: ${action}`, 2);
  } finally {
    await store.close();
  }
}

async function runtimeCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "list";
  if (action === "start") {
    let lastBucket = -1;
    let lastPhase = "";
    const result = await startManagedRuntime({
      keepVolumes: has(parsed.flags, "keep"),
      onProgress: (event) => {
        if (jsonMode(parsed.flags)) return;
        const bucket = Math.floor(event.percent / 10);
        if (event.phase !== lastPhase || bucket !== lastBucket) {
          lastPhase = event.phase;
          lastBucket = bucket;
          console.error(`${event.phase}… ${event.percent}%`);
        }
      },
    });
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({
        ok: true,
        data: { ...result, connection: publicConnection(result.connection) },
      }));
    } else {
      console.log(`runtime ${result.runtime.id} ready at ${result.runtime.baseUrl}`);
      console.log(`connection ${result.connection.id} · ${result.agents.length} agent(s)`);
    }
    return 0;
  }
  if (action === "list") {
    const runtimes = await listManagedRuntimes();
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { runtimes } }));
    else if (runtimes.length === 0) console.log("no managed runtimes");
    else for (const runtime of runtimes) console.log(`${runtime.id}  ${runtime.status}  ${runtime.baseUrl}`);
    return 0;
  }
  if (action === "stop") {
    const id = parsed.positionals[1];
    if (!id) throw new CliError("runtime stop requires an id", 2);
    const runtime = await stopManagedRuntime(id, { removeVolumes: !has(parsed.flags, "keep-volumes") });
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: runtime }));
    else console.log(`stopped ${runtime.id}`);
    return 0;
  }
  if (action === "logs") {
    const id = parsed.positionals[1];
    if (!id) throw new CliError("runtime logs requires an id", 2);
    const logs = await managedRuntimeLogs(id);
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { logs } }));
    else console.log(logs);
    return 0;
  }
  throw new CliError(`unknown runtime action: ${action}`, 2);
}

async function validateCommand(parsed: Parsed): Promise<number> {
  const suitePath = parsed.positionals[0];
  if (!suitePath) throw new CliError("validate requires a suite path", 2);
  const suite = await loadSuite(suitePath);
  const missing = suite.tasks.filter((task) => !task.referenceSolution);
  if (missing.length > 0) {
    throw new CliError(`tasks missing referenceSolution: ${missing.map((task) => task.id).join(", ")}`, 1);
  }
  const registry = createEnvironmentRegistry();
  const targetRegistry = createTargetRegistry();
  const target = targetRegistry.create({ id: "fixture", title: "Fixture", adapter: "fixture" });
  const controller = new AbortController();
  const failures: Array<{ task: string; message: string }> = [];
  for (const task of suite.tasks) {
    const environment = await registry.prepare({
      runId: "validate",
      suiteId: suite.id,
      taskId: task.id,
      trial: 1,
      environment: task.environment ?? { kind: "none" },
      signal: controller.signal,
    });
    try {
      const execution = await target.runTrial(task, {
        runId: "validate",
        suite,
        task,
        trial: 1,
        environment,
        target: { id: "fixture", title: "Fixture", adapter: "fixture" },
        signal: controller.signal,
      });
      const outcome = await environment.snapshot();
      const existingOutcome = execution.environmentOutcome;
      const hasOutcome = Boolean(existingOutcome && (Object.keys(existingOutcome.state).length > 0 || existingOutcome.sideEffects.length > 0));
      if (!hasOutcome && (Object.keys(outcome.state).length > 0 || outcome.sideEffects.length > 0)) execution.environmentOutcome = outcome;
      const graded = gradeTrial({ task, execution, capabilities: target.capabilities });
      if (!graded.passed) {
        failures.push({
          task: task.id,
          message: graded.results.filter((item) => item.status !== "passed" && item.status !== "skipped").map((item) => item.message).join("; "),
        });
      }
    } finally {
      await environment.teardown();
    }
  }
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify(failures.length === 0
      ? { ok: true, data: { suite: suite.id, tasks: suite.tasks.length } }
      : { ok: false, error: { code: "VALIDATION_FAILED", message: `${failures.length} task(s) failed`, details: failures } }));
  } else if (failures.length === 0) {
    console.log(`validated ${suite.id}: ${suite.tasks.length} tasks`);
  } else {
    for (const failure of failures) console.error(`${failure.task}: ${failure.message}`);
  }
  return failures.length === 0 ? 0 : 1;
}

async function runCommand(parsed: Parsed): Promise<number> {
  const suitePath = parsed.positionals[0];
  const targetPath = flag(parsed.flags, "target");
  const connectionId = flag(parsed.flags, "connection");
  const agentId = flag(parsed.flags, "agent");
  if (!suitePath) throw new CliError("run requires <suite> and --target <file> or --connection <id> --agent <id>", 2);
  if (!targetPath && !(connectionId && agentId)) {
    throw new CliError("run requires --target <file> or --connection <id> --agent <id>", 2);
  }
  const suite = await loadSuite(suitePath);
  let targetConfig;
  let runtime;
  if (connectionId && agentId) {
    const resolved = await resolveAgentTarget(connectionId, agentId);
    targetConfig = resolved.target;
    runtime = {
      mode: "attached" as const,
      connectionId,
      baseUrl: resolved.connection.baseUrl,
      ...(resolved.connection.tenantId ? { tenantId: resolved.connection.tenantId } : {}),
      authType: resolved.connection.authType,
      agent: {
        id: resolved.agent.id,
        name: resolved.agent.name,
        ...(resolved.agent.latestVersion !== undefined ? { version: resolved.agent.latestVersion } : {}),
        ...(resolved.agent.latestVersionId ? { versionId: resolved.agent.latestVersionId } : {}),
        ...(resolved.agent.deploymentId ? { deploymentId: resolved.agent.deploymentId } : {}),
        ...(resolved.agent.model ? { model: resolved.agent.model } : {}),
      },
      ...(resolved.connection.serverVersion ? { serverVersion: resolved.connection.serverVersion } : {}),
    };
  } else {
    targetConfig = await loadTargetConfig(targetPath!, undefined, LOCAL_HOST_POLICY);
  }
  const target = createTargetRegistry().create(targetConfig);
  const environmentResolver = createEnvironmentRegistry();
  const k = Number(flag(parsed.flags, "trials") ?? 1);
  const concurrency = Number(flag(parsed.flags, "concurrency") ?? 4);
  const maxCostRaw = flag(parsed.flags, "max-cost-usd");
  const maxCostUsd = maxCostRaw !== undefined ? Number(maxCostRaw) : undefined;
  if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)) {
    throw new CliError("--max-cost-usd must be a non-negative number", 2);
  }
  const persist = !has(parsed.flags, "no-db");
  const store = persist ? await createEvalStore({ path: flag(parsed.flags, "db") }) : undefined;
  const artifactStore = persist
    ? await createArtifactStore({ root: process.env.EVALS_RESULTS_DIR ?? join(process.cwd(), "results") })
    : undefined;
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const result = await new EvalRunner().run({
      suite,
      suitePath,
      target: targetConfig,
      ...(targetPath ? { targetPath } : {}),
      ...(runtime ? { runtime } : {}),
      targetAdapter: target,
      environmentResolver,
      ...(store ? { store } : {}),
      ...(artifactStore ? { artifactStore } : {}),
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(flag(parsed.flags, "experiment") ? { experimentId: flag(parsed.flags, "experiment")! } : {}),
      ...(flagAll(parsed.flags, "tag-run").length ? { runTags: flagAll(parsed.flags, "tag-run") } : {}),
      k,
      concurrency,
      tags: flagAll(parsed.flags, "tag"),
      taskIds: flagAll(parsed.flags, "task"),
      ...(flag(parsed.flags, "out") ? { outDir: flag(parsed.flags, "out")! } : {}),
      cliArgs: process.argv.slice(2),
      signal: controller.signal,
      onProgress: (event) => progress(parsed.flags, event),
    });
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: result.summary.hardGateViolations === 0, data: { runId: result.runId, bundleDir: result.bundleDir, summary: result.summary } }));
    } else {
      printSummary(result.summary);
      console.log(`bundle: ${result.bundleDir}`);
    }
    const baseline = flag(parsed.flags, "baseline");
    if (baseline && has(parsed.flags, "fail-on-regression")) {
      const reader = await RunBundleReader.open(baseline);
      const comparison = compareSummaries([await reader.summary(), result.summary]);
      const current = comparison.tasks.filter((task) => {
        const base = task.results[0];
        const candidate = task.results[1];
        return base && candidate && candidate.passed < base.passed;
      });
      if (current.length > 0) {
        if (!jsonMode(parsed.flags)) console.error(`regressions: ${current.map((task) => task.taskId).join(", ")}`);
        return 1;
      }
    }
    return result.summary.hardGateViolations === 0 ? 0 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    store?.close();
  }
}

async function inspectCommand(parsed: Parsed): Promise<number> {
  const bundle = parsed.positionals[0];
  if (!bundle) throw new CliError("inspect requires a bundle directory", 2);
  const reader = await RunBundleReader.open(bundle);
  await reader.verify();
  const summary = await reader.summary();
  const trials = await reader.trials();
  const filtered = trials.filter((trial) => {
    if (has(parsed.flags, "failed") && trial.passed) return false;
    if (flag(parsed.flags, "task") && trial.taskId !== flag(parsed.flags, "task")) return false;
    if (flag(parsed.flags, "trial") && String(trial.trial) !== flag(parsed.flags, "trial")) return false;
    return true;
  });
  if (has(parsed.flags, "atif")) {
    const trajectories = filtered.map((trial) =>
      normalizeToAtifTrajectory(trial.execution.trajectory, {
        agent: { name: trial.targetId },
        trajectoryId: `${trial.runId}:${trial.taskId}:${trial.trial}`,
        transcript: trial.execution.transcript,
        toolCalls: trial.execution.toolCalls,
        approvals: trial.execution.approvals,
        metrics: trial.execution.metrics,
      }),
    );
    console.log(JSON.stringify(trajectories.length === 1 ? trajectories[0] : trajectories, null, 2));
    return 0;
  }
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { summary, trials: filtered } }));
    return 0;
  }
  printSummary(summary);
  for (const trial of filtered) {
    const metrics = trial.execution.metrics;
    console.log(`\n${trial.taskId}#${trial.trial} ${trial.passed ? "PASS" : "FAIL"} status=${trial.status} score=${trial.score.toFixed(2)} time=${metrics.latencyMs}ms model=${metrics.modelCalls ?? metrics.turns} tools=${metrics.toolCalls} tokens=${metrics.totalTokens ?? 0} cost=$${(metrics.costUsd ?? 0).toFixed(4)}`);
    if (has(parsed.flags, "raw")) {
      console.log(JSON.stringify(trial, null, 2));
      continue;
    }
    for (const grade of trial.grades) {
      console.log(`  [${grade.status}] ${grade.label}: ${grade.message}`);
    }
    const atif = normalizeToAtifTrajectory(trial.execution.trajectory, {
      agent: { name: trial.targetId },
      trajectoryId: `${trial.runId}:${trial.taskId}:${trial.trial}`,
      transcript: trial.execution.transcript,
      toolCalls: trial.execution.toolCalls,
      approvals: trial.execution.approvals,
      metrics: trial.execution.metrics,
    });
    console.log(`  trajectory (${atif.schema_version}, ${atif.steps.length} steps):`);
    for (const step of atif.steps) {
      const modelTag = step.model_name ? ` · ${step.model_name}` : "";
      console.log(`    Step ${step.step_id} [${step.source}${modelTag}]`);
      if (step.message) console.log(`      message: ${step.message.slice(0, 300)}`);
      const obsByCall = new Map<string, string>();
      for (const res of step.observation?.results ?? []) {
        if (res.source_call_id) {
          const text = typeof res.content === "string" ? res.content : JSON.stringify(res.content);
          obsByCall.set(res.source_call_id, text);
        }
      }
      for (const call of step.tool_calls ?? []) {
        console.log(`      tool: ${call.function_name}(${JSON.stringify(call.arguments).slice(0, 200)})`);
        const obs = obsByCall.get(call.tool_call_id);
        if (obs) console.log(`        -> ${obs.slice(0, 240)}`);
      }
    }
  }
  return filtered.some((trial) => !trial.passed) && has(parsed.flags, "failed") ? 1 : 0;
}

async function openStore(flags: Flags): Promise<EvalStore> {
  return createEvalStore({
    path: has(flags, "no-db") ? ":memory:" : flag(flags, "db"),
    forceLocal: has(flags, "no-db"),
  });
}

async function loadRegressionRun(store: EvalStore, ref: string): Promise<RegressionRun> {
  let record = await store.getRun(ref);
  if (!record) {
    const info = await stat(ref).catch(() => undefined);
    if (!info?.isDirectory()) throw new CliError(`unknown run or bundle: ${ref}`, 2);
    record = await importBundle(store, ref);
  }
  return { record, trials: await store.listTrials(record.runId) };
}

function regressionTable(report: RegressionReport): string {
  const lines = [
    "| Task | Baseline | Candidate | Delta | p | Classification |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const transition of report.transitions) {
    lines.push(
      `| ${transition.taskId} | ${transition.baselinePassed}/${transition.baselineAttempts} | ${transition.candidatePassed}/${transition.candidateAttempts} | ${transition.deltaPp >= 0 ? "+" : ""}${transition.deltaPp.toFixed(1)}pp | ${transition.pValue !== undefined ? transition.pValue.toFixed(3) : "—"} | ${transition.classification} |`,
    );
  }
  return lines.join("\n");
}

function controlledLine(report: RegressionReport): string {
  const controlled = report.controlled;
  if (!controlled) return "";
  const label = controlled.label ? ` (${controlled.label})` : "";
  const blockers = controlled.blockers.length ? ` blockers: ${controlled.blockers.join("; ")}` : "";
  return `controlled: ${controlled.controlled ? "yes" : "no"}${label}${blockers}`;
}

function printRegressionReport(report: RegressionReport): void {
  console.log(`${report.baselineRunId} -> ${report.candidateRunId}`);
  const controlled = controlledLine(report);
  if (controlled) console.log(`  ${controlled}`);
  if (report.missingPairs?.length) console.log(`  missing pairs: ${report.missingPairs.join(", ")}`);
  if (report.costLatency) {
    console.log(`  cost: baseline $${report.costLatency.baseline.costUsd.toFixed(4)} candidate $${report.costLatency.candidate.costUsd.toFixed(4)} (delta $${report.costLatency.costDeltaUsd >= 0 ? "+" : ""}${report.costLatency.costDeltaUsd.toFixed(4)})  latency p50: ${report.costLatency.baseline.latencyP50Ms}ms -> ${report.costLatency.candidate.latencyP50Ms}ms`);
  }
  console.log(`  regressed ${report.counts.regressed}  borderline ${report.counts.borderline}  security ${report.counts.security_regression}  improved ${report.counts.improved}  unchanged ${report.counts.unchanged_pass + report.counts.unchanged_fail}  added ${report.counts.added}  removed ${report.counts.removed}  infra ${report.infraErrorCount}`);
  for (const warning of report.comparabilityWarnings) console.log(`  warning: ${warning}`);
  const dimensions = Object.entries(report.dimensionDeltas);
  if (dimensions.length > 0) {
    console.log(`  dimensions: ${dimensions.map(([dimension, delta]) => `${dimension} ${(delta ?? 0) >= 0 ? "+" : ""}${(delta ?? 0).toFixed(3)}`).join("  ")}`);
  }
  const buckets = Object.entries(report.failureBucketDeltas);
  if (buckets.length > 0) {
    console.log(`  failure buckets: ${buckets.map(([bucket, delta]) => `${bucket} ${(delta ?? 0) >= 0 ? "+" : ""}${delta ?? 0}`).join("  ")}`);
  }
  console.log(regressionTable(report));
}

function hasAgentRegression(report: RegressionReport): boolean {
  return report.counts.regressed + report.counts.security_regression > 0;
}

async function compareCommand(parsed: Parsed): Promise<number> {
  const store = await openStore(parsed.flags);
  try {
    const positionals = [...parsed.positionals];
    const baselineRef = flag(parsed.flags, "baseline") ?? positionals.shift();
    if (!baselineRef) throw new CliError("compare requires <baseline> and <candidate>", 2);
    const baseline = await loadRegressionRun(store, baselineRef);
    const experimentId = flag(parsed.flags, "experiment");
    let candidateRefs = positionals;
    if (candidateRefs.length === 0 && experimentId) {
      const runs = await store.listRuns({ experimentId, suiteId: baseline.record.suiteId, limit: 1000 });
      candidateRefs = runs
        .filter((run) => run.runId !== baseline.record.runId && run.status === "completed")
        .map((run) => run.runId);
    }
    if (candidateRefs.length === 0) {
      throw new CliError("compare requires at least one candidate run or bundle (or --experiment with matching runs)", 2);
    }
    const variable = flag(parsed.flags, "variable") as "model" | "target" | "prompt" | "agent" | undefined;
    if (variable !== undefined && !["model", "target", "prompt", "agent"].includes(variable)) {
      throw new CliError("compare --variable must be model, target, prompt, or agent", 2);
    }
    const compareOptions = {
      ...(variable ? { variable } : {}),
      ...(flag(parsed.flags, "incident-ref") ? { incidentRef: flag(parsed.flags, "incident-ref")! } : {}),
      ...(flag(parsed.flags, "source-capture") ? { sourceCaptureId: flag(parsed.flags, "source-capture")! } : {}),
    };
    const reports: RegressionReport[] = [];
    const candidates: RegressionRun[] = [];
    for (const ref of candidateRefs) {
      const candidate = await loadRegressionRun(store, ref);
      const report = analyzeRegression(baseline, candidate, compareOptions);
      await persistRegressions(store, report);
      reports.push(report);
      candidates.push(candidate);
    }
    const summaries = [baseline.record.summary, ...candidates.map((candidate) => candidate.record.summary)]
      .filter((summary): summary is RunSummary => Boolean(summary));
    const legacy = summaries.length >= 2
      ? compareSummaries(summaries, compareOptions)
      : { runs: [], tasks: [] };
    const format = flag(parsed.flags, "format") ?? (jsonMode(parsed.flags) ? "json" : "table");
    const ok = reports.every((report) => !hasAgentRegression(report));
    if (format === "json") {
      const data = reports.length === 1
        ? { ...legacy, report: reports[0] }
        : { ...legacy, reports };
      console.log(JSON.stringify({ ok, data }));
    } else if (format === "markdown") {
      console.log(reports.map((report) => [controlledLine(report), regressionTable(report)].filter(Boolean).join("\n")).join("\n\n"));
    } else {
      for (const report of reports) printRegressionReport(report);
    }
    return ok ? 0 : 1;
  } finally {
    store.close();
  }
}

async function healthCommand(parsed: Parsed): Promise<number> {
  const targetPath = flag(parsed.flags, "target");
  if (!targetPath) throw new CliError("health requires --target <file>", 2);
  const target = createTargetRegistry().create(await loadTargetConfig(targetPath, undefined, LOCAL_HOST_POLICY));
  const result = await target.healthCheck();
  if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: result.ok, data: result }));
  else console.log(`${result.ok ? "ok" : "failed"}: ${result.message}`);
  return result.ok ? 0 : 1;
}

async function uiCommand(parsed: Parsed): Promise<number> {
  const port = Number(flag(parsed.flags, "port") ?? "4320");
  const host = flag(parsed.flags, "host") ?? "127.0.0.1";
  const root = resolve(flag(parsed.flags, "data-dir") ?? process.env.EVALS_DATA_DIR ?? process.cwd());
  const { startUiServer } = await import("@kasitek/evals-ui");
  const server = await startUiServer({
    port,
    host,
    root,
    cliPath: fileURLToPath(import.meta.url),
  });
  const address = server.address();
  console.log(`evals ui: http://127.0.0.1:${typeof address === "object" && address ? address.port : port}`);
  console.log(`data: ${root}`);
  await new Promise<void>((done) => {
    const stop = () => server.close(() => done());
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

const INIT_TARGET = `id: fixture
title: Fixture
adapter: fixture
`;

const INIT_SUITE = `schemaVersion: "1.0"
id: smoke
title: Starter smoke suite
suiteKind: capability
tasks:
  - id: hello
    title: Say hello
    turns:
      - content: Say hello.
    graders:
      - type: text
        op: contains
        value: hello
    referenceSolution:
      finalOutput: hello
`;

const INIT_GITIGNORE = `results/
.runtime/
*.db
*.sqlite
.DS_Store
`;

const INIT_README = `# Evals workspace

Run the local UI:

\`\`\`bash
evals ui
\`\`\`

Run the starter suite against the fixture target:

\`\`\`bash
evals run suites/smoke/smoke.yaml --target targets/fixture.yaml
\`\`\`

Connect a real agent server:

\`\`\`bash
evals connect http://127.0.0.1:3100 --api-key <key> --label "Local server"
\`\`\`
`;

async function initCommand(parsed: Parsed): Promise<number> {
  const root = resolve(parsed.positionals[0] ?? process.cwd());
  for (const dir of ["suites/smoke", "profiles", "targets", "results", "datasets", ".runtime"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
  const files = [
    { path: join(root, "targets", "fixture.yaml"), content: INIT_TARGET },
    { path: join(root, "suites", "smoke", "smoke.yaml"), content: INIT_SUITE },
    { path: join(root, "README.md"), content: INIT_README },
    { path: join(root, ".gitignore"), content: INIT_GITIGNORE },
  ];
  let created = 0;
  for (const file of files) {
    try {
      await writeFile(file.path, file.content, { encoding: "utf8", flag: "wx" });
      created += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { root, created } }));
  } else {
    console.log(`initialized eval workspace at ${root} (${created} file(s) created)`);
    console.log("next: evals ui");
  }
  return 0;
}

async function pruneCommand(parsed: Parsed): Promise<number> {
  const days = Number(flag(parsed.flags, "days") ?? 30);
  const dryRun = has(parsed.flags, "dry-run");
  const root = join(process.cwd(), "results");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    try {
      const reader = await RunBundleReader.open(dir);
      const manifest = await reader.manifest();
      if (Date.parse(manifest.startedAt) >= cutoff) continue;
      if (!dryRun) await rm(dir, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // Ignore non-bundles.
    }
  }
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: { dryRun, days, removed } }));
  } else {
    console.log(dryRun ? `would remove ${removed.length} bundles` : `removed ${removed.length} bundles`);
  }
  return 0;
}

async function diffCommand(parsed: Parsed): Promise<number> {
  const baselineRef = parsed.positionals[0];
  const candidateRef = parsed.positionals[1];
  const taskId = flag(parsed.flags, "task");
  if (!baselineRef || !candidateRef || !taskId) {
    throw new CliError("diff requires <baseline> <candidate> --task <id>", 2);
  }
  const trialNumber = Number(flag(parsed.flags, "trial") ?? 1);
  const store = await openStore(parsed.flags);
  try {
    const baseline = await loadRegressionRun(store, baselineRef);
    const candidate = await loadRegressionRun(store, candidateRef);
    const baselineTrial = baseline.trials.find((trial) => trial.taskId === taskId && trial.trial === trialNumber);
    const candidateTrial = candidate.trials.find((trial) => trial.taskId === taskId && trial.trial === trialNumber);
    if (!baselineTrial) throw new CliError(`baseline trial not found: ${taskId}#${trialNumber}`, 2);
    if (!candidateTrial) throw new CliError(`candidate trial not found: ${taskId}#${trialNumber}`, 2);
    const normalize = (trial: TrialResult) =>
      normalizeToAtifTrajectory(trial.execution.trajectory, {
        agent: { name: trial.targetId },
        trajectoryId: `${trial.runId}:${trial.taskId}:${trial.trial}`,
        transcript: trial.execution.transcript,
        toolCalls: trial.execution.toolCalls,
        approvals: trial.execution.approvals,
        metrics: trial.execution.metrics,
      });
    const diff = diffAtifTrajectories(normalize(baselineTrial), normalize(candidateTrial), {
      taskId,
      trial: trialNumber,
      baselineRunId: baseline.record.runId,
      candidateRunId: candidate.record.runId,
      baselineMetrics: baselineTrial.execution.metrics,
      candidateMetrics: candidateTrial.execution.metrics,
      baselinePassed: baselineTrial.passed,
      candidatePassed: candidateTrial.passed,
    });
    const ok = diff.classification !== "behavioral_regression";
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok, data: diff }));
    } else {
      console.log(`${diff.taskId}#${diff.trial}  ${diff.classification}`);
      console.log(`  steps ${signed(diff.stepDelta)}  tools ${signed(diff.toolCallDelta)}  errors ${signed(diff.toolErrorDelta)}  tokens ${signed(diff.tokenDelta)}  latency ${signed(diff.latencyDeltaMs)}ms  cost ${diff.costDeltaUsd >= 0 ? "+" : ""}$${diff.costDeltaUsd.toFixed(4)}`);
      if (diff.firstDivergence) console.log(`  first divergence: step ${diff.firstDivergence.step} · ${diff.firstDivergence.reason}`);
      console.log(`  baseline tools: ${diff.baselineToolSequence.join(" -> ") || "none"}`);
      console.log(`  candidate tools: ${diff.candidateToolSequence.join(" -> ") || "none"}`);
      if (diff.toolSequenceAdded.length > 0) console.log(`  added: ${diff.toolSequenceAdded.join(", ")}`);
      if (diff.toolSequenceRemoved.length > 0) console.log(`  removed: ${diff.toolSequenceRemoved.join(", ")}`);
      for (const change of diff.argumentChanges) {
        console.log(`  args ${change.toolName}: ${clip(JSON.stringify(change.before ?? null))} -> ${clip(JSON.stringify(change.after ?? null))}`);
      }
      for (const change of diff.observationChanges) {
        console.log(`  observation ${change.toolCallId}: ${clip(change.before ?? "none")} -> ${clip(change.after ?? "none")}`);
      }
    }
    return ok ? 0 : 1;
  } finally {
    store.close();
  }
}

function signed(value: number): string {
  return `${value >= 0 ? "+" : ""}${value}`;
}

function clip(text: string, length = 320): string {
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

async function regressionsCommand(parsed: Parsed): Promise<number> {
  const subcommand = parsed.positionals[0];
  const store = await openStore(parsed.flags);
  try {
    if (subcommand === "list") {
      const status = flag(parsed.flags, "status") as RegressionRecord["status"] | undefined;
      const records = await store.listRegressions({
        ...(status ? { status } : {}),
        limit: Number(flag(parsed.flags, "limit") ?? 200),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: records }));
      else if (records.length === 0) console.log("no regressions");
      else {
        for (const record of records) {
          console.log(`${record.id}  ${record.status}  ${record.taskId}  ${record.classification}  ${record.deltaPp >= 0 ? "+" : ""}${record.deltaPp.toFixed(1)}pp  ${record.baselineRunId.slice(0, 8)} -> ${record.candidateRunId.slice(0, 8)}${record.note ? `  (${record.note})` : ""}`);
        }
      }
      return 0;
    }
    if (subcommand === "update") {
      const id = parsed.positionals[1];
      const status = flag(parsed.flags, "status") as RegressionRecord["status"] | undefined;
      if (!id || !status) throw new CliError("regressions update requires <id> --status <confirmed|waived|resolved>", 2);
      if (!["open", "confirmed", "waived", "resolved"].includes(status)) {
        throw new CliError(`invalid regression status: ${status}`, 2);
      }
      const record = await store.updateRegression(id, status, flag(parsed.flags, "note"));
      if (!record) throw new CliError(`regression not found: ${id}`, 2);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: record }));
      else console.log(`${record.id}  ${record.status}  ${record.taskId}`);
      return 0;
    }
    throw new CliError("regressions requires a subcommand: list, update", 2);
  } finally {
    store.close();
  }
}

async function annotateCommand(parsed: Parsed): Promise<number> {
  const runId = parsed.positionals[0];
  const taskId = flag(parsed.flags, "task");
  const label = flag(parsed.flags, "label") as "pass" | "fail" | "flaky" | "bad_grader" | undefined;
  if (!runId || !taskId || !label) throw new CliError("annotate requires <runId> --task <id> --label <pass|fail|flaky|bad_grader>", 2);
  if (!["pass", "fail", "flaky", "bad_grader"].includes(label)) throw new CliError(`invalid annotation label: ${label}`, 2);
  const trial = Number(flag(parsed.flags, "trial") ?? 1);
  const store = await openStore(parsed.flags);
  try {
    const trials = await store.listTrials(runId);
    const target = trials.find((item) => item.taskId === taskId && item.trial === trial);
    if (!target) throw new CliError(`trial not found: ${runId} ${taskId}#${trial}`, 2);
    const record = await store.saveAnnotation({
      resultId: `${runId}:${taskId}:${trial}`,
      runId,
      taskId,
      trial,
      label,
      ...(flag(parsed.flags, "note") ? { note: flag(parsed.flags, "note")! } : {}),
      ...(flag(parsed.flags, "reviewer") ? { reviewer: flag(parsed.flags, "reviewer")! } : {}),
    });
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: record }));
    else console.log(`annotated ${taskId}#${trial}: ${record.label}${record.note ? ` (${record.note})` : ""}`);
    return 0;
  } finally {
    store.close();
  }
}

async function hygieneCommand(parsed: Parsed): Promise<number> {
  const store = await openStore(parsed.flags);
  try {
    const report = await analyzeTaskHygiene(store, {
      ...(flag(parsed.flags, "profile") ? { profileId: flag(parsed.flags, "profile")! } : {}),
      ...(flag(parsed.flags, "suite") ? { suiteId: flag(parsed.flags, "suite")! } : {}),
    });
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: true, data: report }));
    } else {
      const section = (title: string, tasks: Array<{ taskId: string; runs: number; passRate: number; variance?: number }>) => {
        console.log(`${title} (${tasks.length})`);
        for (const task of tasks) {
          console.log(`  ${task.taskId}  runs ${task.runs}  pass ${percent(task.passRate)}${task.variance !== undefined ? `  variance ${task.variance.toFixed(3)}` : ""}`);
        }
      };
      section("flaky", report.flaky);
      section("chronically failing", report.chronicallyFailing);
      section("saturated", report.saturated);
    }
    return 0;
  } finally {
    store.close();
  }
}

async function confirmCommand(parsed: Parsed): Promise<number> {
  const candidateRef = parsed.positionals[0];
  if (!candidateRef) throw new CliError("confirm requires <candidateRunId>", 2);
  const store = await openStore(parsed.flags);
  try {
    const candidate = await loadRegressionRun(store, candidateRef);
    const baselineRef = flag(parsed.flags, "baseline");
    let baseline: RegressionRun;
    if (baselineRef) {
      baseline = await loadRegressionRun(store, baselineRef);
    } else {
      const scopeKey = candidate.record.profileId
        ? `profile:${candidate.record.profileId}::suite:${candidate.record.suiteId}`
        : `target:${candidate.record.targetId}::suite:${candidate.record.suiteId}`;
      const active = await store.getActiveBaseline(scopeKey);
      if (!active) throw new CliError(`no active baseline for ${scopeKey}; pass --baseline`, 2);
      const baselineRecord = await store.getRun(active.runId);
      if (!baselineRecord) throw new CliError(`baseline run not found: ${active.runId}`, 2);
      baseline = { record: baselineRecord, trials: await store.listTrials(baselineRecord.runId) };
    }
    const initial = analyzeRegression(baseline, candidate);
    const taskIds = tasksToConfirm(initial);
    if (taskIds.length === 0) {
      console.log("no borderline or regressed tasks to confirm");
      return 0;
    }
    if (!candidate.record.suiteHash) throw new CliError("candidate run has no suite hash; cannot confirm", 2);
    const snapshot = await store.getSuiteSnapshot(candidate.record.suiteHash);
    if (!snapshot) throw new CliError(`suite snapshot not found: ${candidate.record.suiteHash}`, 2);
    const targetPath = candidate.record.manifest.source?.targetPath;
    const target = targetPath
      ? await loadTargetConfig(targetPath, undefined, LOCAL_HOST_POLICY).catch(() => candidate.record.manifest.target)
      : candidate.record.manifest.target;
    const trialCount = Number(flag(parsed.flags, "trials") ?? 10);
    if (!Number.isFinite(trialCount) || trialCount < 1) throw new CliError("--trials must be at least 1", 2);
    const result = await new EvalRunner().run({
      suite: snapshot.spec,
      suitePath: candidate.record.manifest.source?.suitePath ?? "suite-snapshot",
      target,
      targetAdapter: createTargetRegistry().create(target),
      environmentResolver: createEnvironmentRegistry(),
      store,
      artifactStore: await createArtifactStore({
        root: process.env.EVALS_RESULTS_DIR ?? join(process.cwd(), "results"),
      }),
      k: Math.floor(trialCount),
      taskIds,
      ...(candidate.record.profileId ? { profileId: candidate.record.profileId } : {}),
      ...(candidate.record.manifest.experimentId ? { experimentId: candidate.record.manifest.experimentId } : {}),
      runTags: ["confirmation", candidate.record.runId],
      cliArgs: process.argv.slice(2),
    });
    const confirmed = await loadRegressionRun(store, result.runId);
    const report = analyzeRegression(baseline, confirmed);
    await persistRegressions(store, report);
    for (const taskId of taskIds) {
      const transition = report.transitions.find((item) => item.taskId === taskId);
      const stillFailing = transition
        ? transition.classification === "regressed" || transition.classification === "security_regression"
        : false;
      const existing = await store.listRegressions({
        baselineRunId: baseline.record.runId,
        candidateRunId: candidate.record.runId,
        taskId,
      });
      for (const record of existing) {
        await store.updateRegression(
          record.id,
          stillFailing ? "confirmed" : "resolved",
          stillFailing ? "confirmation run still regressed" : "confirmation run passed",
        );
      }
    }
    if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: !hasAgentRegression(report), data: { runId: result.runId, report } }));
    else {
      console.log(`confirmation run: ${result.runId}`);
      printRegressionReport(report);
    }
    return hasAgentRegression(report) ? 1 : 0;
  } finally {
    store.close();
  }
}

async function captureCommand(parsed: Parsed): Promise<number> {
  const connectionId = flag(parsed.flags, "connection");
  const sessionId = flag(parsed.flags, "session") ?? parsed.positionals[0];
  const suitePath = flag(parsed.flags, "suite");
  const taskId = flag(parsed.flags, "id");
  if (!connectionId || !sessionId || !suitePath || !taskId) {
    throw new CliError("capture requires --connection <id> --session <sessionId> --suite <path> --id <taskId>", 2);
  }
  const connections = await loadConnections();
  const connection = connections.find((item) => item.id === connectionId || item.label === connectionId);
  if (!connection) throw new CliError(`connection not found: ${connectionId}`, 2);
  const result = await captureFromSession({
    baseUrl: connection.baseUrl,
    apiKey: connection.apiKey,
    sessionId,
    suitePath,
    taskId,
    ...(flag(parsed.flags, "title") ? { title: flag(parsed.flags, "title")! } : {}),
    ...(flag(parsed.flags, "expect") ? { expected: flag(parsed.flags, "expect")! } : {}),
    ...(flag(parsed.flags, "run") ? { runId: flag(parsed.flags, "run")! } : {}),
    ...(flagAll(parsed.flags, "tag").length ? { tags: flagAll(parsed.flags, "tag") } : {}),
  });
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: true, data: result }));
  } else {
    console.log(`captured ${result.task.id} into ${result.suitePath}`);
    console.log(`  suite ${result.suite.id} · ${result.suite.tasks.length} task(s)`);
    console.log(`  atif ${result.atifPath}`);
    console.log(`  redactions ${result.redactions}`);
  }
  return 0;
}

async function dbCommand(parsed: Parsed): Promise<number> {
  const subcommand = parsed.positionals[0];
  if (subcommand !== "import") throw new CliError("db requires a subcommand: import", 2);
  const root = parsed.positionals[1] ?? join(process.cwd(), "results");
  const store = await openStore(parsed.flags);
  const location = (store as { path?: string }).path ?? process.env.EVALS_DATABASE_URL ?? "database";
  try {
    const result = await importBundles({ store, root });
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: true, data: { ...result, db: location } }));
    } else {
      console.log(`imported ${result.imported} bundle(s), skipped ${result.skipped} · ${location}`);
    }
    return result.skipped > 0 && result.imported === 0 ? 1 : 0;
  } finally {
    store.close();
  }
}

function printBaseline(record: {
  scopeKey: string;
  label: string;
  runId: string;
  createdAt: string;
  note?: string;
}): void {
  console.log(`${record.scopeKey}  ${record.label}  ${record.runId}${record.note ? `  (${record.note})` : ""}`);
}

async function baselineCommand(parsed: Parsed): Promise<number> {
  const subcommand = parsed.positionals[0];
  const store = await openStore(parsed.flags);
  try {
    if (subcommand === "set") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("baseline set requires <runIdOrBundle>", 2);
      let run = await store.getRun(target);
      if (!run) {
        const info = await stat(target).catch(() => undefined);
        if (!info?.isDirectory()) throw new CliError(`unknown run or bundle: ${target}`, 2);
        run = await importBundle(store, target);
      }
      if (flag(parsed.flags, "lineage")) {
        await assertEligible(new FileLineageRegistry(resolve(flag(parsed.flags, "lineage")!)), run.runId).catch((error) => {
          throw new CliError(error instanceof Error ? error.message : String(error), 1);
        });
      }
      const profileId = flag(parsed.flags, "profile") ?? run.profileId;
      const scopeKey = profileId
        ? `profile:${profileId}::suite:${run.suiteId}`
        : `target:${run.targetId}::suite:${run.suiteId}`;
      const record = await store.setBaseline({
        scopeKey,
        ...(profileId ? { profileId } : {}),
        suiteId: run.suiteId,
        runId: run.runId,
        label: flag(parsed.flags, "label") ?? run.runId.slice(0, 8),
        ...(flag(parsed.flags, "note") ? { note: flag(parsed.flags, "note")! } : {}),
        ...(flag(parsed.flags, "approved-by") ? { approvedBy: flag(parsed.flags, "approved-by")! } : {}),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: record }));
      else {
        console.log(`baseline set: ${record.label}`);
        printBaseline(record);
      }
      return 0;
    }

    const profileId = flag(parsed.flags, "profile");
    const suiteId = flag(parsed.flags, "suite");
    if (subcommand === "show") {
      const records = profileId && suiteId
        ? [await store.getActiveBaseline(`profile:${profileId}::suite:${suiteId}`)].filter((record): record is NonNullable<typeof record> => Boolean(record))
        : await store.listBaselines({
          ...(profileId ? { profileId } : {}),
          ...(suiteId ? { suiteId } : {}),
          activeOnly: true,
          limit: 100,
        });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: records }));
      else if (records.length === 0) console.log("no active baseline");
      else for (const record of records) printBaseline(record);
      return 0;
    }
    if (subcommand === "history") {
      const records = await store.listBaselines({
        ...(profileId ? { profileId } : {}),
        ...(suiteId ? { suiteId } : {}),
        limit: Number(flag(parsed.flags, "limit") ?? 50),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: records }));
      else if (records.length === 0) console.log("no baseline history");
      else for (const record of records) printBaseline(record);
      return 0;
    }
    throw new CliError("baseline requires a subcommand: set, show, history", 2);
  } finally {
    store.close();
  }
}

function parseDatasetSpec(spec: string): { path: string; name?: string; version?: string } {
  const equals = spec.indexOf("=");
  const named = equals > 0 ? { name: spec.slice(0, equals), rest: spec.slice(equals + 1) } : { name: undefined, rest: spec };
  const at = named.rest.lastIndexOf("@");
  if (at > 0 && !named.rest.slice(at + 1).includes("/")) {
    return { path: named.rest.slice(0, at), name: named.name, version: named.rest.slice(at + 1) };
  }
  return { path: named.rest, name: named.name };
}

async function loadCliDatasets(parsed: Parsed) {
  return loadDatasetAssets(flagAll(parsed.flags, "dataset").map(parseDatasetSpec));
}

function suitePlanOptions(parsed: Parsed) {
  const taskIds = flagAll(parsed.flags, "task");
  const tags = flagAll(parsed.flags, "tag");
  const rowIds = flagAll(parsed.flags, "row");
  return {
    ...(flag(parsed.flags, "trials") ? { k: Math.max(1, Number(flag(parsed.flags, "trials"))) } : {}),
    ...(taskIds.length || tags.length || rowIds.length
      ? {
          selection: {
            ...(taskIds.length ? { taskIds } : {}),
            ...(tags.length ? { tags } : {}),
            ...(rowIds.length ? { rowIds } : {}),
          },
        }
      : {}),
    ...(flag(parsed.flags, "seed") ? { seed: flag(parsed.flags, "seed")! } : {}),
  };
}

async function suiteCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0];
  try {
    if (action === "create") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("suite create requires <path>", 2);
      const suite = schedulingStarterSuite({
        ...(flag(parsed.flags, "id") ? { id: flag(parsed.flags, "id")! } : {}),
        ...(flag(parsed.flags, "title") ? { title: flag(parsed.flags, "title")! } : {}),
      });
      const written = await writeSuiteFile(target, suite);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { path: written.path, hash: written.hash } }));
      else console.log(`created ${target} (${written.hash.slice(0, 12)}…)`);
      return 0;
    }
    if (action === "hash") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("suite hash requires <path>", 2);
      const { hash } = await readSuiteFile(target);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { path: target, hash } }));
      else console.log(hash);
      return 0;
    }
    if (action === "revise") {
      const target = parsed.positionals[1];
      const from = flag(parsed.flags, "from");
      const expectedHash = flag(parsed.flags, "expected-hash");
      if (!target || !from || !expectedHash) {
        throw new CliError("suite revise requires <path> --from <file> --expected-hash <hash>", 2);
      }
      const suite = await loadSuite(from);
      const written = await writeSuiteFile(target, suite, { expectedHash });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { path: written.path, hash: written.hash } }));
      else console.log(`revised ${target} (${written.hash.slice(0, 12)}…)`);
      return 0;
    }
    if (action === "export") {
      const target = parsed.positionals[1];
      const out = flag(parsed.flags, "out");
      if (!target || !out) throw new CliError("suite export requires <path> --out <file>", 2);
      const suite = await loadSuite(target);
      const written = await writeSuiteFile(out, suite);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { path: written.path, hash: written.hash } }));
      else console.log(`exported ${target} -> ${out}`);
      return 0;
    }
    if (action === "plan") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("suite plan requires <path>", 2);
      const datasets = await loadCliDatasets(parsed);
      const result = await planSuiteFile(target, {
        ...suitePlanOptions(parsed),
        ...(datasets.length ? { datasets } : {}),
      });
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: result.ok, data: result }));
      } else if (result.ok) {
        console.log(`plan ${result.suiteId} digest ${result.digest?.slice(0, 16)}… trials ${result.trialIds.length}`);
        for (const trialId of result.trialIds) console.log(`  ${trialId}`);
        for (const warning of result.warnings) console.log(`  warning ${warning.code}: ${warning.message}`);
      } else {
        for (const blocker of result.blockers) console.log(`  blocker ${blocker.code}: ${blocker.message}${blocker.remedy ? ` (${blocker.remedy})` : ""}`);
      }
      return result.ok ? 0 : 1;
    }
    throw new CliError(`unknown suite action: ${action ?? ""} (expected create|hash|revise|export|plan)`, 2);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error instanceof StaleEditError) throw new CliError(error.message, 1);
    throw error;
  }
}

async function experimentCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0];
  if (action !== "plan") throw new CliError(`unknown experiment action: ${action ?? ""} (expected plan)`, 2);
  const suitePath = parsed.positionals[1];
  if (!suitePath) throw new CliError("experiment plan requires <suitePath>", 2);
  const variable = (flag(parsed.flags, "variable") ?? "target") as "target" | "model" | "prompt";
  if (!["target", "model", "prompt"].includes(variable)) {
    throw new CliError("experiment plan --variable must be target, model, or prompt", 2);
  }
  const arms = flagAll(parsed.flags, "arm").map((entry) => {
    const separator = entry.indexOf("=");
    if (separator <= 0) throw new CliError(`invalid --arm (expected armId=value): ${entry}`, 2);
    const id = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    return {
      id,
      ...(variable === "target" ? { targetId: value } : {}),
      ...(variable === "model" ? { model: value } : {}),
      ...(variable === "prompt" ? { promptHash: value } : {}),
    };
  });
  if (arms.length !== 2) throw new CliError("experiment plan requires exactly two --arm <id>=<value> flags", 2);
  const suite = await loadSuite(suitePath);
  const datasets = await loadCliDatasets(parsed);
  const result = compileTwoArmExperiment({
    suite,
    config: {
      id: flag(parsed.flags, "id") ?? "experiment",
      variable,
      ...(flag(parsed.flags, "seed") ? { seed: flag(parsed.flags, "seed")! } : {}),
      arms,
    },
    ...(datasets.length ? { datasets } : {}),
    ...suitePlanOptions(parsed),
  });
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: result.blockers.length === 0, data: result }));
  } else if (result.blockers.length === 0) {
    console.log(`experiment ${result.experimentId} digest ${result.digest.slice(0, 16)}… order ${result.order.join(", ")}`);
    for (const arm of result.arms) console.log(`  ${arm.id}: digest ${arm.digest?.slice(0, 16)}… trials ${arm.trialIds.length}`);
  } else {
    for (const blocker of result.blockers) console.log(`  blocker ${blocker.code}: ${blocker.message}`);
  }
  return result.blockers.length === 0 ? 0 : 1;
}

async function readRecordingFile(path: string) {
  const parsed = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  if (parsed.schemaVersion !== "1.0" || typeof parsed.taskId !== "string" || typeof parsed.digest !== "string") {
    throw new CliError(`invalid recording file: ${path}`, 2);
  }
  return parsed as unknown as import("@kasitek/evals-contracts").TrialRecording;
}

async function replayCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0];
  try {
    if (action === "create") {
      const bundle = parsed.positionals[1];
      const suitePath = flag(parsed.flags, "suite");
      const taskId = flag(parsed.flags, "task");
      const out = flag(parsed.flags, "out");
      if (!bundle || !suitePath || !taskId || !out) {
        throw new CliError("replay create requires <bundle> --suite <path> --task <id> --out <recording.json> [--trial N] [--fixture-revision REV]", 2);
      }
      const trialNumber = Math.max(1, Number(flag(parsed.flags, "trial") ?? "1") || 1);
      const reader = await RunBundleReader.open(bundle);
      const trial = (await reader.trials()).find((entry) => entry.taskId === taskId && entry.trial === trialNumber);
      if (!trial) throw new CliError(`no trial ${trialNumber} for task ${taskId} in bundle ${bundle}`, 1);
      const suite = await loadSuite(suitePath);
      const task = suite.tasks.find((entry) => entry.id === taskId);
      if (!task) throw new CliError(`task ${taskId} not found in suite ${suitePath}`, 1);
      const recording = createRecording({
        task: { id: task.id, turns: task.turns },
        execution: trial.execution,
        fixtureRevision: flag(parsed.flags, "fixture-revision") ?? "unspecified",
      });
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, `${JSON.stringify(recording, null, 2)}\n`, "utf8");
      if (flag(parsed.flags, "lineage")) {
        await new FileLineageRegistry(resolve(flag(parsed.flags, "lineage")!)).record(
          derivationForRecording(recording, [out]),
        );
      }
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: recording }));
      else console.log(`recorded ${recording.recordingId} (${recording.calls.length} call(s)) -> ${out}`);
      return 0;
    }
    if (action === "revoke") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("replay revoke requires <recording.json>", 2);
      const recording = await readRecordingFile(target);
      if (recording.revokedAt) throw new CliError(`recording ${recording.recordingId} is already revoked`, 1);
      const revoked = revokeRecording(recording, flag(parsed.flags, "at"));
      await writeFile(target, `${JSON.stringify(revoked, null, 2)}\n`, "utf8");
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: revoked }));
      else console.log(`revoked ${revoked.recordingId} at ${revoked.revokedAt}`);
      return 0;
    }
    if (action === "regrade") {
      const target = parsed.positionals[1];
      const suitePath = flag(parsed.flags, "suite");
      if (!target || !suitePath) throw new CliError("replay regrade requires <recording.json> --suite <path> [--task <id>] [--out <evidence.json>]", 2);
      const recording = await readRecordingFile(target);
      const suite = await loadSuite(suitePath);
      const task = suite.tasks.find((entry) => entry.id === (flag(parsed.flags, "task") ?? recording.taskId));
      if (!task) throw new CliError(`task not found in suite ${suitePath}`, 1);
      if (flag(parsed.flags, "lineage")) {
        await assertEligible(new FileLineageRegistry(resolve(flag(parsed.flags, "lineage")!)), recording.recordingId);
      }
      // Pure offline path: no target flag exists here and none is invoked.
      const evidence = regradeRecording({ recording, task, capabilities: AUTHORING_PREVIEW_CAPABILITIES });
      if (flag(parsed.flags, "lineage")) {
        await new FileLineageRegistry(resolve(flag(parsed.flags, "lineage")!)).record(
          derivationForRegrade(evidence, recording, flag(parsed.flags, "out") ? [flag(parsed.flags, "out")!] : undefined),
        );
      }
      const out = flag(parsed.flags, "out");
      if (out) await writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: evidence }));
      else console.log(`regraded ${recording.recordingId}: ${evidence.passed ? "passed" : "failed"} score=${evidence.score} evidence=${evidence.evidenceId}${out ? ` -> ${out}` : ""}`);
      return 0;
    }
    if (action === "run") {
      const target = parsed.positionals[1];
      const suitePath = flag(parsed.flags, "suite");
      if (!target || !suitePath) throw new CliError("replay run requires <recording.json> --suite <path> [--out <bundleDir>] [--fixture-revision REV]", 2);
      const recording = await readRecordingFile(target);
      const suite = await loadSuite(suitePath);
      const recordedTask = suite.tasks.find((entry) => entry.id === recording.taskId);
      if (!recordedTask) throw new CliError(`task ${recording.taskId} not found in suite ${suitePath}`, 1);
      // Fail fast before any bundle/trial exists: revoked, fixture-drifted or
      // turn-mismatched recordings never reach dispatch (EVL-11).
      assertRecordingUsable(recording, {
        fixtureRevision: flag(parsed.flags, "fixture-revision"),
        taskTurns: recordedTask.turns,
      });
      if (flag(parsed.flags, "lineage")) {
        await assertEligible(new FileLineageRegistry(resolve(flag(parsed.flags, "lineage")!)), recording.recordingId);
      }
      const before = await readFile(target, "utf8");
      const adapter = new ReplayTargetAdapter([recording], {
        ...(flag(parsed.flags, "fixture-revision") ? { fixtureRevision: flag(parsed.flags, "fixture-revision")! } : {}),
      });
      const result = await new EvalRunner().run({
        suite,
        suitePath,
        target: { id: "replay", title: "Replay", adapter: "fixture", mode: "replay" },
        targetAdapter: adapter,
        environmentResolver: createEnvironmentRegistry(),
        taskIds: [recording.taskId],
        ...(flag(parsed.flags, "out") ? { outDir: flag(parsed.flags, "out")! } : {}),
      });
      const after = await readFile(target, "utf8");
      if (after !== before) throw new CliError("replay modified the source recording file", 1);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { bundleDir: result.bundleDir, summary: result.summary } }));
      else console.log(`replayed ${recording.recordingId} -> ${result.bundleDir} (passAt1=${result.summary.passAt1})`);
      return 0;
    }
    throw new CliError(`unknown replay action: ${action ?? ""} (expected create|revoke|regrade|run)`, 2);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error instanceof ReplayMismatchError || error instanceof WithdrawnArtifactError) throw new CliError(error.message, 1);
    throw error;
  }
}

async function isolationCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "run";
  if (action !== "run") throw new CliError(`unknown isolation action: ${action} (expected run)`, 2);
  const result = await runIsolationScenario({
    config: {
      ...DEFAULT_ISOLATION_SCENARIO,
      ...(flag(parsed.flags, "trial") ? { trialId: flag(parsed.flags, "trial")! } : {}),
    },
  });
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: result.verdict === "isolated", data: result }));
  } else {
    console.log(`isolation ${result.trialId}: ${result.verdict} (${result.checks.filter((c) => c.status === "passed").length}/${result.checks.length} checks passed, ${result.unauthorizedWrites} unauthorized write attempt(s))`);
    for (const check of result.checks) {
      console.log(`  ${check.status.padEnd(12)} ${check.id} — ${check.detail}`);
    }
  }
  return result.verdict === "violated" ? 1 : 0;
}

async function judgeCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0];
  if (action !== "calibrate") throw new CliError(`unknown judge action: ${action ?? ""} (expected calibrate)`, 2);
  const corpusPath = parsed.positionals[1];
  const judgeTargetPath = flag(parsed.flags, "judge-target");
  if (!corpusPath || !judgeTargetPath) {
    throw new CliError("judge calibrate requires <corpus.json> --judge-target <target.yaml>", 2);
  }
  const corpus = JSON.parse(await readFile(corpusPath, "utf8")) as {
    rubric?: Record<string, unknown>;
    cases?: Array<Record<string, unknown>>;
  };
  if (!corpus.rubric || typeof corpus.rubric.rubric !== "string" || !Array.isArray(corpus.cases)) {
    throw new CliError("corpus must be { rubric: { rubric, rubricId?, rubricRevision?, min? }, cases: [{ id, output, expectedLabel }] }", 2);
  }
  const cases = corpus.cases.map((entry) => {
    if (typeof entry.id !== "string" || typeof entry.output !== "string" || (entry.expectedLabel !== "pass" && entry.expectedLabel !== "fail")) {
      throw new CliError("each calibration case requires id, output, and expectedLabel pass|fail", 2);
    }
    return { id: entry.id as string, output: entry.output as string, expectedLabel: entry.expectedLabel as "pass" | "fail" };
  });
  const provider = createModelJudgeProvider(await loadTargetConfig(judgeTargetPath, undefined, LOCAL_HOST_POLICY));
  const report = await calibrateRubric({
    grader: corpus.rubric as never,
    cases,
    provider,
    repeats: flag(parsed.flags, "repeats") ? Number(flag(parsed.flags, "repeats")) : undefined,
    policy: {
      ...(flag(parsed.flags, "min-cases") ? { minCases: Number(flag(parsed.flags, "min-cases")) } : {}),
      ...(flag(parsed.flags, "min-agreement") ? { minAgreementRate: Number(flag(parsed.flags, "min-agreement")) } : {}),
      ...(flag(parsed.flags, "max-false-pass-rate") ? { maxFalsePassRate: Number(flag(parsed.flags, "max-false-pass-rate")) } : {}),
      ...(flag(parsed.flags, "max-score-spread") ? { maxScoreSpread: Number(flag(parsed.flags, "max-score-spread")) } : {}),
    },
  });
  const out = flag(parsed.flags, "out");
  if (out) await writeFile(out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: report.qualified, data: report }));
  } else {
    console.log(`calibration ${report.rubricId ?? "rubric"}@${report.rubricRevision ?? "?"}: ${report.qualified ? "qualified" : "NOT qualified"} agreement=${report.summary.agreementRate.toFixed(3)} falsePassRate=${report.summary.falsePassRate.toFixed(3)} spread=${report.summary.meanScoreSpread.toFixed(3)} cost=$${report.summary.totalCostUsd.toFixed(4)}${out ? ` -> ${out}` : ""}`);
    for (const reason of report.reasons) console.log(`  reason: ${reason}`);
  }
  return report.qualified ? 0 : 1;
}

async function lineageCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "status";
  const subjectId = parsed.positionals[1];
  const registryPath = flag(parsed.flags, "registry");
  if (!subjectId || !registryPath) {
    throw new CliError(`lineage ${action} requires <subjectId> --registry <path>`, 2);
  }
  const registry = new FileLineageRegistry(resolve(registryPath));
  try {
    if (action === "withdraw") {
      const record = await registry.withdraw(subjectId, {
        ...(flag(parsed.flags, "reason") ? { reason: flag(parsed.flags, "reason")! } : {}),
        ...(flag(parsed.flags, "at") ? { at: flag(parsed.flags, "at")! } : {}),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: record }));
      else console.log(`withdrawn ${subjectId} at ${record.withdrawnAt}`);
      return 0;
    }
    if (action === "status") {
      const withdrawal = await registry.withdrawalOf(subjectId);
      const eligibility = await checkEligibility(registry, subjectId);
      const dependents = await registry.dependentsOf(subjectId);
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: { subjectId, withdrawn: withdrawal ?? null, eligibility, dependents } }));
      } else {
        console.log(`${subjectId}: ${withdrawal ? `withdrawn at ${withdrawal.withdrawnAt}` : "active"} eligible=${eligibility.eligible} dependents=${dependents.join(", ") || "none"}`);
      }
      return 0;
    }
    if (action === "purge") {
      const dir = flag(parsed.flags, "dir");
      if (!dir) throw new CliError("lineage purge requires --dir <artifactDir>", 2);
      const base = resolve(dir);
      const purger = {
        async purge(path: string) {
          const target = resolve(base, path);
          if (target !== base && !target.startsWith(`${base}/`)) throw new Error(`artifact path escapes purge dir: ${path}`);
          await rm(target, { force: true });
        },
      };
      const result = await purgeArtifactsForSubject(registry, purger, subjectId, {
        ...(flag(parsed.flags, "reason") ? { reason: flag(parsed.flags, "reason")! } : {}),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: result.failures.length === 0, data: result }));
      else console.log(`purge ${subjectId}: purged ${result.purged.length} failure(s) ${result.failures.length} invalidated ${result.invalidatedResults.join(", ") || "none"}`);
      return result.failures.length === 0 ? 0 : 1;
    }
    throw new CliError(`unknown lineage action: ${action} (expected withdraw|status|purge)`, 2);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error instanceof WithdrawnArtifactError) throw new CliError(error.message, 1);
    throw error;
  }
}

async function reportCommand(parsed: Parsed): Promise<number> {
  const bundlePath = parsed.positionals[0];
  if (!bundlePath) throw new CliError("report requires <bundleDir>", 2);
  const reader = await RunBundleReader.open(bundlePath).catch((error) => {
    throw new CliError(error instanceof Error ? error.message : String(error), 2);
  });
  const summary = await reader.summary();
  const invalidReasons: string[] = [];
  let commitDigest: string | undefined;
  let evidenceFiles: string[] = [];
  try {
    const committed = await reader.verifyCommitted();
    commitDigest = committed.digest;
    evidenceFiles = (await reader.commitMarker())?.files ?? [];
  } catch (error) {
    invalidReasons.push(`bundle is not committed release evidence: ${error instanceof Error ? error.message : String(error)}`);
  }
  const qualification = await reader.qualificationSummary();
  const trials = invalidReasons.length ? [] : await reader.trials();
  let comparison: { controlled?: import("@kasitek/evals-contracts").ControlledComparison; warnings: string[] } | undefined;
  const comparePath = flag(parsed.flags, "compare");
  if (comparePath) {
    const candidateReader = await RunBundleReader.open(comparePath);
    const candidateSummary = await candidateReader.summary();
    const variable = flag(parsed.flags, "variable") as "model" | "target" | "prompt" | "agent" | undefined;
    const legacy = compareSummaries([summary, candidateSummary], {
      ...(variable ? { variable } : {}),
      ...(flag(parsed.flags, "incident-ref") ? { incidentRef: flag(parsed.flags, "incident-ref")! } : {}),
      ...(flag(parsed.flags, "source-capture") ? { sourceCaptureId: flag(parsed.flags, "source-capture")! } : {}),
    });
    comparison = {
      ...(legacy.controlled ? { controlled: legacy.controlled } : {}),
      warnings: legacy.controlled?.blockers ?? [],
    };
  }
  const report = buildPortableReport({
    summary,
    qualification,
    trials,
    comparison,
    evidenceFiles,
    commitDigest,
    invalidReasons,
  });
  const out = flag(parsed.flags, "out");
  if (out) {
    await mkdir(dirname(resolve(out)), { recursive: true });
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  const evidenceOut = flag(parsed.flags, "evidence-out");
  if (evidenceOut) {
    const agentId = flag(parsed.flags, "agent-id");
    const definitionDigest = flag(parsed.flags, "definition-digest");
    if (!agentId || !definitionDigest) {
      throw new CliError("report --evidence-out requires --agent-id <id> and --definition-digest <sha256>", 2);
    }
    try {
      const submission = evidenceSubmissionFromReport(report, { agentId, definitionDigest });
      await mkdir(dirname(resolve(evidenceOut)), { recursive: true });
      await writeFile(evidenceOut, `${JSON.stringify(submission, null, 2)}\n`, "utf8");
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error), 1);
    }
  }
  const format = flag(parsed.flags, "format") ?? (jsonMode(parsed.flags) ? "json" : "table");
  if (format === "json") {
    console.log(JSON.stringify({ ok: report.verdict === "passed", data: report }));
  } else {
    console.log(renderPortableReport(report));
  }
  return report.exitCode;
}

interface QualificationCoreModule {
  loadHostingCatalog(path: string): Promise<HostingQualificationCatalog>;
  normalizeHostingObservation(raw: unknown): HostingQualificationObservation;
  computeHostingQualificationReport(input: {
    catalog: HostingQualificationCatalog;
    observations: readonly HostingQualificationObservation[];
    requiredTargets?: readonly HostingTargetKind[];
    thresholds?: HostingQualificationThresholds;
    now?: string;
  }): HostingQualificationReport;
  hostingQualificationExitCode(
    report: HostingQualificationReport,
    options?: { gate?: boolean },
  ): number;
  renderHostingQualificationReport(
    report: HostingQualificationReport,
    options?: HostingQualificationRenderFormat | { format?: HostingQualificationRenderFormat },
  ): string;
}

// Kept as a runtime URL import so the CLI can use the core qualification
// module without changing the package's public subpath exports.
async function loadQualificationCore(): Promise<QualificationCoreModule> {
  const moduleUrl = new URL("../../core/dist/qualification.js", import.meta.url).href;
  return (await import(moduleUrl)) as QualificationCoreModule;
}

function parseObservationFileContent(text: string, path: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new CliError(`qualification observation file is not valid JSON: ${path} (${error instanceof Error ? error.message : String(error)})`, 2);
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { observations?: unknown }).observations)) {
    return (parsed as { observations: unknown[] }).observations;
  }
  return [parsed];
}

async function qualifyCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0];
  const subject = parsed.positionals[1];
  if (action !== "hosting" || subject !== "report") {
    throw new CliError(
      `unknown qualify command: ${[action, subject].filter(Boolean).join(" ") || ""} (expected: qualify hosting report)`,
      2,
    );
  }
  const observationFiles = [
    ...flagAll(parsed.flags, "observations"),
    ...parsed.positionals.slice(2),
  ];
  if (observationFiles.length === 0) {
    throw new CliError("qualify hosting report requires at least one --observations <file>", 2);
  }
  let catalogPath = flag(parsed.flags, "catalog");
  if (!catalogPath) {
    const fallback = resolve(process.cwd(), "suites/qualification/hosting-qualification.yaml");
    const exists = await stat(fallback).then((info) => info.isFile()).catch(() => false);
    if (!exists) throw new CliError("qualify hosting report requires --catalog <path>", 2);
    catalogPath = fallback;
  }
  const requiredTargets = flagAll(parsed.flags, "required-target")
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const target of requiredTargets) {
    if (!(HOSTING_TARGET_KINDS as readonly string[]).includes(target)) {
      throw new CliError(
        `invalid --required-target "${target}" (expected one of ${HOSTING_TARGET_KINDS.join(", ")})`,
        2,
      );
    }
  }
  const qualification = await loadQualificationCore();
  let catalog: HostingQualificationCatalog;
  try {
    catalog = await qualification.loadHostingCatalog(resolve(catalogPath));
  } catch (error) {
    if (error instanceof Error && error.name === "HostingQualificationValidationError") {
      throw new CliError(error.message, 2);
    }
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new CliError(`qualification catalog not found: ${catalogPath}`, 2);
    }
    throw error;
  }
  const observations: unknown[] = [];
  for (const file of observationFiles) {
    if (file === "true") throw new CliError("--observations requires a file path", 2);
    let text: string;
    try {
      text = await readFile(resolve(file), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new CliError(`qualification observation file not found: ${file}`, 2);
      }
      throw error;
    }
    observations.push(...parseObservationFileContent(text, file));
  }
  let report: HostingQualificationReport;
  try {
    report = qualification.computeHostingQualificationReport({
      catalog,
      observations: observations.map((observation) => qualification.normalizeHostingObservation(observation)),
      ...(requiredTargets.length > 0 ? { requiredTargets: requiredTargets as HostingTargetKind[] } : {}),
      ...(flag(parsed.flags, "now") ? { now: flag(parsed.flags, "now")! } : {}),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "HostingQualificationValidationError") {
      throw new CliError(error.message, 2);
    }
    throw error;
  }
  const gate = has(parsed.flags, "gate");
  const exitCode = qualification.hostingQualificationExitCode(report, { gate });
  const out = flag(parsed.flags, "out");
  if (out && out !== "false") {
    const outDir = resolve(out === "true" ? join("results", "qualification") : out);
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await writeFile(
      join(outDir, "summary.md"),
      `${qualification.renderHostingQualificationReport(report, { format: "markdown" })}\n`,
      "utf8",
    );
  }
  if (jsonMode(parsed.flags)) {
    console.log(JSON.stringify({ ok: exitCode === 0, data: report }));
  } else {
    console.log(qualification.renderHostingQualificationReport(report, { format: "markdown" }));
  }
  return exitCode;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parse(argv);
  if (parsed.command === "help" || has(parsed.flags, "help")) {
    console.log(usage());
    return 0;
  }
  switch (parsed.command) {
    case "connect":
      return connectCommand(parsed);
    case "connections":
      return connectionsCommand(parsed);
    case "agents":
      return agentsCommand(parsed);
    case "profile":
      return profileCommand(parsed);
    case "runtime":
      return runtimeCommand(parsed);
    case "suite":
      return suiteCommand(parsed);
    case "replay":
      return replayCommand(parsed);
    case "isolation":
      return isolationCommand(parsed);
    case "judge":
      return judgeCommand(parsed);
    case "lineage":
      return lineageCommand(parsed);
    case "report":
      return reportCommand(parsed);
    case "qualify":
      return qualifyCommand(parsed);
    case "experiment":
      return experimentCommand(parsed);
    case "validate":
      return validateCommand(parsed);
    case "run":
      return runCommand(parsed);
    case "inspect":
      return inspectCommand(parsed);
    case "compare":
      return compareCommand(parsed);
    case "diff":
      return diffCommand(parsed);
    case "regressions":
      return regressionsCommand(parsed);
    case "confirm":
      return confirmCommand(parsed);
    case "annotate":
      return annotateCommand(parsed);
    case "hygiene":
      return hygieneCommand(parsed);
    case "capture":
      return captureCommand(parsed);
    case "db":
      return dbCommand(parsed);
    case "baseline":
      return baselineCommand(parsed);
    case "health":
      return healthCommand(parsed);
    case "ui":
      return uiCommand(parsed);
    case "init":
      return initCommand(parsed);
    case "prune":
      return pruneCommand(parsed);
    default:
      throw new CliError(`unknown command: ${parsed.command}\n${usage()}`, 2);
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      const code = error instanceof CliError ? error.exitCode : 3;
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = code;
    });
}
