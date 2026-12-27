#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  normalizeToAtifTrajectory,
  HOSTING_TARGET_KINDS,
  PRODUCT_TELEMETRY_PROPERTY_ALLOWLIST,
  type HostingQualificationCatalog,
  type HostingQualificationObservation,
  type HostingQualificationReport,
  type HostingQualificationRenderFormat,
  type HostingQualificationThresholds,
  type HostingTargetKind,
  type ProductTelemetryPropertyKey,
  type ProductTelemetryPropertyValue,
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
  diffTrialExecutions,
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
  createProfile,
  saveProfileDraft,
  discardProfileDraft,
  publishProfile,
  restoreProfileRevision,
  diffProfileRevisions,
  duplicateProfile,
  archiveProfile,
  restoreProfile,
  updateProfileOrganization,
  attachSuite,
  detachSuite,
  listProfileSummaries,
  getProfileDetail,
  importProfileWithPolicy,
  preflightProfileRevision,
  saveRegressionPlan,
  saveEvaluationEnvironment,
  archiveEvaluationEnvironment,
  listEvaluationEnvironmentRevisions,
  createWorkspaceConnection,
  updateWorkspaceConnection,
  rotateWorkspaceConnectionSecret,
  reauthorizeWorkspaceConnection,
  revokeWorkspaceConnection,
  deleteWorkspaceConnection,
  testWorkspaceConnection,
  findWorkspaceConnectionDependencies,
  publicWorkspaceConnection,
  resolveEnvironmentConnections,
  loadHostCapabilities,
  loadHostBindings,
  normalizeEvaluationEnvironmentDefinition,
  normalizeRegressionPlan,
  planContentHash,
  duplicateRegressionPlan,
  archiveRegressionPlan,
  listRegressionPlansWithFreshness,
  previewRegressionPlan,
  regressionPlanPresets,
  createPlanFromPreset,
  exportRegressionPlan,
  importRegressionPlan,
  resolveBaseline,
  resolveBaselineForRun,
  approveBaseline,
  approveBaselineForRun,
  promoteBaseline,
  promoteBaselineForRun,
  rollbackBaseline,
  baselineHistory,
  baselineScopeKey,
  baselineScopeForControl,
  buildControlManifest,
  normalizeBuildInfo,
  planAxis,
  runPlanExecution,
  resumePlanExecution,
  rerunPlanExecution,
  cancelPlanExecution,
  regressionTriageQueue,
  triageRegression,
  ensureRegressionTriage,
  gateSummaryLine,
  executionSummaryLine,
  DefaultEnvironmentExecutionRuntime,
  EnvironmentHostManager,
  PersistentServerManager,
  createBuiltInEnvironmentHostManager,
  createNexusPersistentServers,
  containerRuntimeEnvFromProcess,
  createExternalServiceAdapterFromConfig,
  ExternalOperationTracker,
  loadExternalServiceConfigs,
  matchExternalServiceForRun,
  seedConfiguredExternalOperations,
  loadNexusPersistentServerConfigs,
  persistentServersFile,
  LocalContainerHostAdapter,
  ConnectedEnvironmentHostAdapter,
  ProductTelemetryClient,
  bucketCaseCount,
  bucketDurationMs,
  bucketRepeatCount,
  bucketToolCount,
  bucketTrialCount,
  classifyModelFamily,
  classifyProviderType,
  detectCiProvider,
  detectTelemetryDeployment,
  sanitizeTelemetryError,
  runEnvironmentPlanJob,
  resolveWorkspaceConnectionForExecution,
  type EvalStore,
  type EnvironmentExecutionRuntime,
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
  evals baseline resolve <runIdOrBundle> [--json]
  evals baseline approve <runId> --actor WHO --reason TEXT [--label LABEL] [--note NOTE] [--expected-active ID] [--db PATH] [--json]
  evals baseline promote <runId> --actor WHO --reason TEXT [--expected-active ID] [--db PATH] [--json]
  evals baseline rollback --scope-key KEY --actor WHO --reason TEXT [--to-baseline ID] [--to-run ID] [--expected-active ID] [--db PATH] [--json]
  evals baseline history [--scope-key KEY] [--profile ID] [--suite ID] [--limit N] [--db PATH] [--json]
  evals profile lifecycle [--include-archived] [--json]
  evals profile create <file> [--draft] [--suite ID] [--tag TAG] [--actor WHO] [--json]
  evals profile draft <id> <file> [--base-revision N] [--actor WHO] [--json]
  evals profile publish <id> [--note NOTE] [--actor WHO] [--json]
  evals profile discard <id> [--json]
  evals profile diff <id> [--from N] [--to N|draft] [--json]
  evals profile restore <id> <revision> [--actor WHO] [--json]
  evals profile archive <id> [--reason TEXT] [--actor WHO] [--json]
  evals profile unarchive <id> [--actor WHO] [--json]
  evals profile duplicate <id> <newId> [--title TITLE] [--draft] [--actor WHO] [--json]
  evals profile attach-suite <id> <suiteId> [--json]
  evals profile detach-suite <id> <suiteId> [--json]
  evals profile preflight-revision <id> --connection ID [--revision N] [--json]
  evals environment save <file> [--workspace ID] [--actor WHO] [--note TEXT] [--status draft|published] [--expected-revision N] [--json]
  evals environment list [--workspace ID] [--include-archived] [--json]
  evals environment show <id> [--revision N] [--json]
  evals environment revisions <id> [--json]
  evals environment preflight <id> [--revision N] [--plan ID] [--json]
  evals environment archive <id> [--actor WHO] [--reason TEXT] [--json]
  evals environment leases [--execution ID] [--phase PHASE] [--cleanup-status STATUS] [--json]
  evals environment lease <leaseId> [--json]
  evals environment lease-cancel <leaseId> [--epoch N] [--reason TEXT] [--actor WHO] [--json]
  evals environment lease-retry-cleanup <leaseId> [--actor WHO] [--json]
  evals environment inventory [--json]
  evals environment reconcile [--actor WHO] [--json]
  evals environment quarantine list [--status active|released] [--json]
  evals environment quarantine show <quarantineId> [--json]
  evals environment quarantine retry-reset <quarantineId> [--actor WHO] [--json]
  evals plan list [--include-archived] [--json]
  evals plan show <id> [--revision N] [--json]
  evals plan presets [--json]
  evals plan create --preset ID [--id ID] [--name NAME] [--schedule CRON] [--json]
  evals plan save <file> [--actor WHO] [--json]
  evals plan validate <idOrFile> [--json]
  evals plan preview <id> [--json]
  evals plan run <id> [--target FILE|--connection ID --agent ID] [--build-id ID] [--build-component KEY=VALUE]... [--max-cost-usd USD] [--actor WHO] [--idempotency-key KEY] [--execution-id ID] [--db PATH] [--json]
  evals plan baseline <id> [--target FILE|--connection ID --agent ID] [--build-id ID] [--build-component KEY=VALUE]... [--actor WHO] [--db PATH] [--json]
  evals plan executions [--plan ID] [--status STATUS] [--json]
  evals plan status <executionId> [--json]
  evals plan cancel <executionId> [--reason TEXT] [--actor WHO] [--json]
  evals plan resume <executionId> [--target FILE|--connection ID --agent ID] [--db PATH] [--json]
  evals plan rerun <executionId> [--job JOB_ID]... [--target FILE|--connection ID --agent ID] [--idempotency-key KEY] [--execution-id ID] [--db PATH] [--json]
  evals plan export <id> --out FILE [--revision N] [--json]
  evals plan import <file> [--actor WHO] [--json]
  evals gate list [--execution ID] [--verdict pass|fail|inconclusive] [--json]
  evals gate show <verdictId> [--json]
  evals triage list [--status open|confirmed|waived|resolved] [--json]
  evals triage update <regressionId> --action open|confirm|resolve|waive|reopen|note|link_fix [--note TEXT] [--actor WHO] [--owner WHO] [--severity low|medium|high|critical] [--linked-fix RUN_ID] [--json]
  evals connect <url> --api-key <key> [--label NAME] [--json]
  evals connect <url> --browser [--label NAME] [--json]
  evals connections [--json]
  evals workspace-connection save <file> [--workspace ID] [--actor WHO] [--json]
  evals workspace-connection list [--workspace ID] [--all] [--kind KIND] [--json]
  evals workspace-connection show <id> [--json]
  evals workspace-connection update <id> <file> [--actor WHO] [--json]
  evals workspace-connection rotate <id> --secret-file FILE [--actor WHO] [--json]
  evals workspace-connection reauthorize <id> [<file>] [--secret-file FILE] [--actor WHO] [--json]
  evals workspace-connection test <id> [--allowed-destination HOST]... [--timeout-ms N] [--actor WHO] [--json]
  evals workspace-connection revoke <id> [--reason TEXT] [--actor WHO] [--json]
  evals workspace-connection delete <id> [--force] [--actor WHO] [--json]
  evals workspace-connection dependencies <id> [--json]
  evals workspace-connection audit [<id>] [--json]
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
  evals serve [--port 4320] [--host 127.0.0.1] [--data-dir DIR] [--public-url URL]
  evals pairing init --issuer URL --workspace ID --permissions read,run[,write,manage] [--ttl SECONDS] [--server-url URL] [--data-dir DIR] [--json]
  evals pairing enroll --issuer URL [--permissions read,run[,write,manage]] [--server-url URL] [--name NAME] [--data-dir DIR] [--token-stdin] [--yes] [--json]
  evals pairing status [--data-dir DIR] [--json]
  evals pairing revoke <pairingId> [--reason TEXT] [--data-dir DIR] [--json]
  evals pairing revoke-code <codeId> [--data-dir DIR] [--json]
  evals pairing rotate-key [--data-dir DIR] [--json]
  evals telemetry [status|on|off] [--json]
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
  console.log(`  score ${summary.meanScore.toFixed(3)}  hard gates ${summary.hardGateViolations}  p50 ${summary.latencyP50Ms}ms  p95 ${summary.latencyP95Ms}ms  model ${summary.modelCalls ?? "unknown"}  tools ${summary.toolCalls}  tokens ${summary.totalTokens ?? "unknown"}  cost ${summary.costUsd !== undefined ? `$${summary.costUsd.toFixed(4)}` : "unknown"}`);
  for (const task of summary.tasks) {
    const reliability = task.reliability;
    const reliabilityLabel = reliability
      ? `  flaky ${reliability.flaky}  latency ±${reliability.latencyMs.stdDev.toFixed(1)}ms${reliability.costUsd ? `  cost ±$${reliability.costUsd.stdDev.toFixed(4)}` : ""}`
      : "";
    console.log(`  ${task.taskId}  ${task.passed}/${task.attempts}  pass@k ${percent(task.passAtK)}  hard ${task.hardGateViolations}  model ${task.modelCalls ?? "unknown"}  tools ${task.toolCalls}${reliabilityLabel}`);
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

async function resolveHostSecretRef(input: {
  store: EvalStore;
  workspaceId: string;
  actor: string;
  ref: string;
}): Promise<string | undefined> {
  if (input.ref.startsWith("env:")) {
    const name = input.ref.slice(4).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
    const value = process.env[name];
    return value && value.length > 0 ? value : undefined;
  }
  if (input.ref.startsWith("connection:")) {
    const connectionId = input.ref.slice("connection:".length).trim();
    if (!connectionId) return undefined;
    const resolved = await resolveWorkspaceConnectionForExecution(input.store, {
      connectionId,
      actor: { workspaceId: input.workspaceId, actor: input.actor },
      requirement: "persistent evaluation server",
    });
    return resolved.secret || undefined;
  }
  return undefined;
}

async function loadPersistentServerEntriesForCli(input: {
  store: EvalStore;
  workspaceId: string;
  actor: string;
}): Promise<ReturnType<typeof createNexusPersistentServers>> {
  let configs: Awaited<ReturnType<typeof loadNexusPersistentServerConfigs>>;
  try {
    configs = await loadNexusPersistentServerConfigs();
  } catch (error) {
    throw new CliError(`persistent server configuration is invalid: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  const resolved = new Map<string, string | undefined>();
  return createNexusPersistentServers({
    configs,
    resolveSecret: async (ref) => {
      if (!resolved.has(ref)) {
        resolved.set(ref, await resolveHostSecretRef({
          store: input.store,
          workspaceId: input.workspaceId,
          actor: input.actor,
          ref,
        }).catch(() => undefined));
      }
      return resolved.get(ref);
    },
  });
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

async function loadEnvironmentHostOptions(): Promise<{
  hostCapabilities?: import("@kasitek/evals-contracts").EvaluationHostCapability[];
  hostBindings?: import("@kasitek/evals-contracts").EvaluationEnvironmentHostBinding[];
}> {
  const [hostCapabilities, hostBindings] = await Promise.all([
    loadHostCapabilities().catch(() => []),
    loadHostBindings().catch(() => []),
  ]);
  return {
    ...(hostCapabilities.length ? { hostCapabilities } : {}),
    ...(hostBindings.length ? { hostBindings } : {}),
  };
}

async function readSecretFromFile(path: string): Promise<string> {
  const secret = (await readFile(resolve(path), "utf8")).trim();
  if (!secret) throw new CliError(`secret file is empty: ${path}`, 2);
  return secret;
}

async function workspaceConnectionCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0];
  const flags = parsed.flags;
  const workspaceId = flag(flags, "workspace") ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local";
  const actorName = flag(flags, "actor") ?? process.env.EVALS_ACTOR?.trim() ?? "local-owner";
  const permissions = flagAll(flags, "permission").flatMap((item) => item.split(",")).map((item) => item.trim()).filter(Boolean) as Array<"manage" | "use">;
  const actor = { workspaceId, actor: actorName, ...(permissions.length ? { permissions } : {}) };
  const { store } = await openProfileStore(flags);
  try {
    if (action === "save") {
      const file = parsed.positionals[1];
      if (!file) throw new CliError("workspace-connection save requires <file>", 2);
      const raw = await readJsonInput(file) as Record<string, unknown>;
      const result = await createWorkspaceConnection(store, { ...raw, workspaceId: raw.workspaceId ?? workspaceId }, { workspaceId, actor: actorName });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`saved connection ${result.record.id} (${result.record.kind}, secret v${result.record.secretVersion})`);
      return 0;
    }
    if (action === "list") {
      const connections = await store.listWorkspaceConnections({
        workspaceId,
        ...(flag(flags, "kind") ? { kind: flag(flags, "kind") as import("@kasitek/evals-contracts").WorkspaceConnectionKind } : {}),
        includeAllStatuses: has(flags, "all"),
      });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { connections: connections.map(publicWorkspaceConnection) } }));
      else if (connections.length === 0) console.log("no workspace connections");
      else for (const connection of connections) {
        console.log(`${connection.id}  ${connection.kind}  ${connection.status}  ${connection.health.status}  ${connection.name}  ${connection.destination}  secret v${connection.secretVersion}`);
      }
      return 0;
    }
    if (action === "show") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("workspace-connection show requires <id>", 2);
      const record = await store.getWorkspaceConnection(id);
      if (!record || record.workspaceId !== workspaceId) throw new CliError(`workspace connection not found: ${id}`, 2);
      const publicRecord = publicWorkspaceConnection(record);
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { connection: publicRecord } }));
      else {
        console.log(`${publicRecord.id} r${publicRecord.revision} ${publicRecord.kind} ${publicRecord.status} ${publicRecord.name}`);
        console.log(`  destination: ${publicRecord.destination}`);
        console.log(`  auth: ${publicRecord.authType} secretRef=${publicRecord.secretRef ?? "—"} secretVersion=${publicRecord.secretVersion} hasSecret=${publicRecord.hasSecret}`);
        if (publicRecord.accountId) console.log(`  account: ${publicRecord.accountId}${publicRecord.tenantId ? ` tenant=${publicRecord.tenantId}` : ""}`);
        if (publicRecord.scopes?.length) console.log(`  scopes: ${publicRecord.scopes.join(", ")}`);
        if (publicRecord.allowedTools?.length) console.log(`  allowedTools: ${publicRecord.allowedTools.join(", ")}`);
        console.log(`  health: ${publicRecord.health.status}${publicRecord.health.message ? ` (${publicRecord.health.message})` : ""}`);
        console.log(`  fingerprint: ${publicRecord.configFingerprint}`);
      }
      return 0;
    }
    if (action === "update") {
      const id = parsed.positionals[1];
      const file = parsed.positionals[2];
      if (!id || !file) throw new CliError("workspace-connection update requires <id> <file>", 2);
      const raw = await readJsonInput(file) as Record<string, unknown>;
      const result = await updateWorkspaceConnection(store, id, raw as unknown as Parameters<typeof updateWorkspaceConnection>[2], actor);
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`updated connection ${result.record.id} r${result.record.revision}`);
      return 0;
    }
    if (action === "rotate") {
      const id = parsed.positionals[1];
      const secretFile = flag(flags, "secret-file");
      if (!id || !secretFile) throw new CliError("workspace-connection rotate requires <id> --secret-file <file>", 2);
      const secret = await readSecretFromFile(secretFile);
      const result = await rotateWorkspaceConnectionSecret(store, id, { secret, actor });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`rotated connection ${result.record.id} to secret v${result.record.secretVersion}`);
      return 0;
    }
    if (action === "reauthorize") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("workspace-connection reauthorize requires <id>", 2);
      const file = parsed.positionals[2];
      const raw = file ? await readJsonInput(file) as Record<string, unknown> : {};
      const secretFile = flag(flags, "secret-file");
      const secret = secretFile ? await readSecretFromFile(secretFile) : (typeof raw.secret === "string" ? raw.secret : undefined);
      const result = await reauthorizeWorkspaceConnection(store, id, {
        actor,
        ...(secret ? { secret } : {}),
        ...(Array.isArray(raw.scopes) ? { scopes: raw.scopes.map(String) } : {}),
        ...(raw.expiresAt === null ? { expiresAt: null } : typeof raw.expiresAt === "string" ? { expiresAt: raw.expiresAt } : {}),
        ...(typeof raw.accountId === "string" ? { accountId: raw.accountId } : {}),
        ...(typeof raw.tenantId === "string" ? { tenantId: raw.tenantId } : {}),
      });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`reauthorized connection ${result.record.id} r${result.record.revision}`);
      return 0;
    }
    if (action === "test") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("workspace-connection test requires <id>", 2);
      const timeoutRaw = flag(flags, "timeout-ms");
      const timeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined;
      if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) throw new CliError("--timeout-ms must be a positive integer", 2);
      const allowedDestinations = flagAll(flags, "allowed-destination");
      const result = await testWorkspaceConnection(store, id, {
        actor,
        ...(allowedDestinations.length ? { allowedDestinations } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: result.ok, data: result }));
      else {
        console.log(`${result.ok ? "ok" : "failed"} connection ${result.connectionId}`);
        for (const check of result.checks) console.log(`  ${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`);
        if (result.blockers.length) console.log(`  blockers: ${result.blockers.join(", ")}`);
        console.log(`  fingerprint: ${result.fingerprint}`);
      }
      return result.ok ? 0 : 1;
    }
    if (action === "revoke") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("workspace-connection revoke requires <id>", 2);
      const result = await revokeWorkspaceConnection(store, id, {
        actor,
        ...(flag(flags, "reason") ? { reason: flag(flags, "reason")! } : {}),
      });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`revoked connection ${result.record.id}`);
      return 0;
    }
    if (action === "delete") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("workspace-connection delete requires <id>", 2);
      const result = await deleteWorkspaceConnection(store, id, { actor, force: has(flags, "force") });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`deleted connection ${id}`);
      return 0;
    }
    if (action === "dependencies") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("workspace-connection dependencies requires <id>", 2);
      const record = await store.getWorkspaceConnection(id);
      if (!record || record.workspaceId !== workspaceId) throw new CliError(`workspace connection not found: ${id}`, 2);
      const dependencies = await findWorkspaceConnectionDependencies(store, workspaceId, id);
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { dependencies } }));
      else if (dependencies.length === 0) console.log(`connection ${id} has no dependencies`);
      else for (const dependency of dependencies) console.log(`${dependency.type} ${dependency.id}${dependency.revision ? ` r${dependency.revision}` : ""} ${dependency.reference}`);
      return 0;
    }
    if (action === "audit") {
      const id = parsed.positionals[1];
      const events = await store.listWorkspaceConnectionAudits({
        workspaceId,
        ...(id ? { connectionId: id } : {}),
      });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { events } }));
      else if (events.length === 0) console.log("no connection audit events");
      else for (const event of events) console.log(`${event.at}  ${event.action}  ${event.connectionId}  actor=${event.actor}${event.fingerprint ? `  fp=${event.fingerprint.slice(0, 12)}` : ""}`);
      return 0;
    }
    throw new CliError("usage: evals workspace-connection save|list|show|update|rotate|reauthorize|test|revoke|delete|dependencies|audit", 2);
  } finally {
    await store.close();
  }
}

async function environmentCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0];
  const flags = parsed.flags;
  const workspaceId = flag(flags, "workspace") ?? process.env.EVALS_WORKSPACE_ID?.trim() ?? "local";
  const actor = flag(flags, "actor") ?? process.env.EVALS_ACTOR?.trim() ?? "local-owner";
  const { store } = await openProfileStore(flags);
  try {
    if (action === "save") {
      const file = parsed.positionals[1];
      if (!file) throw new CliError("environment save requires <file>", 2);
      const raw = await readJsonInput(file);
      const status = flag(flags, "status");
      if (status && status !== "draft" && status !== "published") throw new CliError("--status must be draft or published", 2);
      const expectedRevisionRaw = flag(flags, "expected-revision");
      const expectedRevision = expectedRevisionRaw !== undefined ? Number(expectedRevisionRaw) : undefined;
      if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 1)) {
        throw new CliError("--expected-revision must be a positive integer", 2);
      }
      const result = await saveEvaluationEnvironment(store, raw, {
        workspaceId,
        actor,
        ...(flag(flags, "note") ? { note: flag(flags, "note")! } : {}),
        ...(status ? { status: status as "draft" | "published" } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { record: result.record, createdRevision: result.createdRevision } }));
      if (!jsonMode(flags)) {
        console.log(`${result.createdRevision ? "saved" : "unchanged"} environment ${result.record.id} r${result.record.revision} (${result.record.status})`);
      }
      return 0;
    }
    if (action === "list") {
      const includeArchived = has(flags, "include-archived");
      const records = await store.listEvaluationEnvironments({ workspaceId, includeArchived });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { environments: records } }));
      if (!jsonMode(flags)) {
        if (records.length === 0) console.log("no evaluation environments");
        for (const record of records) {
          console.log(`${record.id} r${record.revision} ${record.status} ${record.definition.lifecycle} ${record.definition.adapter.id} ${record.definition.name}`);
        }
      }
      return 0;
    }
    if (action === "show") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("environment show requires <id>", 2);
      const revisionRaw = flag(flags, "revision");
      const revision = revisionRaw !== undefined ? Number(revisionRaw) : undefined;
      if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) throw new CliError("--revision must be a positive integer", 2);
      const record = await store.getEvaluationEnvironment(id, revision);
      if (!record || record.workspaceId !== workspaceId) throw new CliError(`evaluation environment not found: ${id}`, 2);
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { record } }));
      if (!jsonMode(flags)) {
        console.log(`${record.id} r${record.revision} ${record.status} ${record.definition.lifecycle}`);
        console.log(`  name: ${record.definition.name}`);
        console.log(`  workspace: ${record.workspaceId}`);
        console.log(`  adapter: ${record.definition.adapter.id}`);
        if (record.definition.runtimeRef) console.log(`  runtime: ${record.definition.runtimeRef} @ ${record.definition.runtimeDigest ?? "unpinned"}`);
        if (record.definition.connectionRef) console.log(`  connection: ${record.definition.connectionRef}`);
        console.log(`  contentHash: ${record.contentHash}`);
      }
      return 0;
    }
    if (action === "revisions") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("environment revisions requires <id>", 2);
      const revisions = await listEvaluationEnvironmentRevisions(store, id);
      if (revisions.length === 0 || revisions[0]!.workspaceId !== workspaceId) throw new CliError(`evaluation environment not found: ${id}`, 2);
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { revisions } }));
      if (!jsonMode(flags)) {
        for (const record of revisions) console.log(`${record.id} r${record.revision} ${record.status} ${record.contentHash}`);
      }
      return 0;
    }
    if (action === "archive") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("environment archive requires <id>", 2);
      const record = await archiveEvaluationEnvironment(store, id, {
        actor,
        workspaceId,
        ...(flag(flags, "reason") ? { reason: flag(flags, "reason")! } : {}),
      });
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { record } }));
      if (!jsonMode(flags)) console.log(`archived environment ${record.id} at r${record.revision}`);
      return 0;
    }
    if (action === "preflight") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("environment preflight requires <id>", 2);
      const revisionRaw = flag(flags, "revision");
      const revision = revisionRaw !== undefined ? Number(revisionRaw) : undefined;
      if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) throw new CliError("--revision must be a positive integer", 2);
      const record = await store.getEvaluationEnvironment(id, revision);
      if (!record) throw new CliError(`evaluation environment not found: ${id}`, 2);
      if (record.workspaceId !== workspaceId && !flag(flags, "plan")) {
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: false, data: { blockers: [{ code: "environment_workspace_mismatch", message: `environment ${id} belongs to another workspace` }] } }));
        if (!jsonMode(flags)) console.log(`environment ${id} belongs to another workspace`);
        return 1;
      }
      let definition;
      try {
        definition = normalizeEvaluationEnvironmentDefinition(record.definition, { workspaceId: record.workspaceId });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: false, error: message }));
        if (!jsonMode(flags)) console.log(`environment ${id} is invalid: ${message}`);
        return 1;
      }
      const planId = flag(flags, "plan");
      if (planId) {
        const planRecord = await store.getRegressionPlan(planId);
        if (!planRecord) throw new CliError(`regression plan not found: ${planId}`, 2);
        const { suites } = await loadWorkspaceSuiteMap();
        const hostOptions = await loadEnvironmentHostOptions();
        const preview = await previewRegressionPlan(store, {
          ...planRecord,
          plan: { ...planRecord.plan, environment: { id, ...(revision !== undefined ? { revision } : {}) } },
        }, { suites, workspaceId, connections: await loadConnections().catch(() => []), ...hostOptions });
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: preview.ok, data: { preflight: preview.environment, preview } }));
        if (!jsonMode(flags)) {
          const env = preview.environment;
          if (env) {
            console.log(`environment ${env.environmentId}${env.environmentRevision ? ` r${env.environmentRevision}` : ""} ${env.lifecycle ?? ""} runner ${env.runner?.runnerId ?? "none"}`);
            for (const blocker of env.blockers) console.log(`  BLOCK ${blocker.code}: ${blocker.message}`);
            for (const warning of env.warnings) console.log(`  WARN ${warning.code}: ${warning.message}`);
          }
        }
        return preview.ok ? 0 : 1;
      }
      const capabilities = await loadHostCapabilities().catch(() => []);
      const bindings = await loadHostBindings().catch(() => []);
      const scopedCapabilities = capabilities
        .filter((capability) => !capability.workspaceId || capability.workspaceId === record.workspaceId)
        .sort((a, b) => a.runnerId.localeCompare(b.runnerId));
      const compatible = scopedCapabilities.filter((capability) =>
        capability.adapters.includes(definition.adapter.id)
        && capability.lifecycles.includes(definition.lifecycle)
        && (definition.adapter.capabilities ?? []).every((required) => (capability.capabilities ?? []).includes(required)));
      const availableCompatible = compatible.filter((capability) => capability.available);
      const blockers: Array<{ code: string; message: string }> = [];
      if (record.status === "archived") blockers.push({ code: "environment_archived", message: "environment is archived" });
      else if (record.status === "draft") blockers.push({ code: "environment_not_published", message: "environment is a draft" });
      if (record.workspaceId !== workspaceId) blockers.push({ code: "environment_workspace_mismatch", message: `environment belongs to workspace ${record.workspaceId}` });
      if (scopedCapabilities.length === 0) blockers.push({ code: "host_capabilities_missing", message: "no host capabilities are declared for this host" });
      else if (compatible.length === 0) blockers.push({ code: "runner_not_found", message: "no approved runner supports this lifecycle, adapter and capabilities" });
      else if (availableCompatible.length === 0) blockers.push({ code: "runner_unavailable", message: "no compatible approved runner is available" });
      else if (availableCompatible.length > 1) blockers.push({ code: "runner_ambiguous", message: `multiple approved runners (${availableCompatible.map((capability) => capability.runnerId).join(", ")}) support this environment; run plan preflight with a runner pin` });
      const runners = availableCompatible.length ? availableCompatible : compatible;
      if (definition.lifecycle === "persistent" && !runners.some((capability) => (capability.resetModes ?? []).includes("verified-reset"))) {
        blockers.push({ code: "reset_unsupported", message: "no compatible runner can verify reset" });
      }
      if (definition.lifecycle !== "connected" && definition.runtimeDigest && !runners.some((capability) => (capability.approvedImages ?? []).includes(definition.runtimeDigest!))) {
        blockers.push({ code: "image_not_approved", message: `runtime digest ${definition.runtimeDigest} is not approved` });
      }
      if (definition.lifecycle !== "connected" && definition.runtimeRef && !runners.some((capability) => (capability.approvedRuntimeRefs ?? []).includes(definition.runtimeRef!))) {
        blockers.push({ code: "runtime_not_approved", message: `runtime reference ${definition.runtimeRef} is not approved` });
      }
      if (definition.lifecycle === "connected" && !runners.some((capability) => (capability.approvedConnections ?? []).includes(definition.connectionRef!))) {
        blockers.push({ code: "connection_not_approved", message: `connection ${definition.connectionRef} is not approved` });
      }
      const revisionBindings = bindings.filter((entry) => entry.environmentId === record.id && (entry.environmentRevision === undefined || entry.environmentRevision === record.revision));
      if (bindings.some((entry) => entry.environmentId === record.id) && revisionBindings.length === 0) {
        blockers.push({ code: "host_binding_revision_mismatch", message: `no host binding matches revision ${record.revision}` });
      } else if (revisionBindings.length > 1) {
        blockers.push({ code: "host_binding_ambiguous", message: "multiple host bindings match this environment revision" });
      }
      const binding = revisionBindings.length === 1 ? revisionBindings[0] : undefined;
      if (binding?.approved === false) blockers.push({ code: "host_binding_not_approved", message: "host binding is not approved" });
      if (binding?.adapter && binding.adapter !== definition.adapter.id) blockers.push({ code: "host_binding_adapter_mismatch", message: `host binding adapter ${binding.adapter} does not match ${definition.adapter.id}` });
      if (binding?.imageDigest && definition.runtimeDigest && binding.imageDigest !== definition.runtimeDigest) blockers.push({ code: "runtime_pin_mismatch", message: "host binding digest does not match the environment pin" });
      if (binding?.connectionRef && definition.connectionRef && binding.connectionRef !== definition.connectionRef) blockers.push({ code: "host_binding_connection_mismatch", message: "host binding connection does not match the environment" });
      for (const secretRef of binding?.secretRefs ?? []) {
        if (!runners.some((capability) => (capability.availableSecretRefs ?? []).includes(secretRef))) {
          blockers.push({ code: "secret_missing", message: `secret reference ${secretRef} is not available on a compatible runner` });
        }
      }
      const connectionResult = await resolveEnvironmentConnections({
        store,
        definition,
        profiles: [],
        workspaceId: record.workspaceId,
        capability: runners[0],
        binding,
        environmentId: record.id,
      });
      blockers.push(...connectionResult.blockers.map((item) => ({ code: item.code, message: item.message })));
      if (jsonMode(flags)) console.log(JSON.stringify({ ok: blockers.length === 0, data: { record, compatibleRunners: runners.map((capability) => capability.runnerId), blockers, connections: connectionResult.connections } }));
      if (!jsonMode(flags)) {
        if (blockers.length === 0) console.log(`environment ${id} r${record.revision} is ready on ${runners.map((capability) => capability.runnerId).join(", ")}`);
        for (const blocker of blockers) console.log(`  BLOCK ${blocker.code}: ${blocker.message}`);
      }
      return blockers.length === 0 ? 0 : 1;
    }
    if (["leases", "lease", "lease-cancel", "lease-retry-cleanup", "inventory", "reconcile", "quarantine"].includes(action ?? "")) {
      const [capabilities, bindings] = await Promise.all([
        loadHostCapabilities().catch(() => []),
        loadHostBindings().catch(() => []),
      ]);
      const runtimeEnv = containerRuntimeEnvFromProcess();
      const manager = createBuiltInEnvironmentHostManager({
        store,
        workspaceId,
        actor,
        capabilities,
        bindings,
        ...(process.env.EVALS_CONTAINER_COMMAND?.trim() ? { containerCommand: process.env.EVALS_CONTAINER_COMMAND.trim() } : {}),
        ...(process.env.EVALS_ALLOW_UNAPPROVED_LOCAL_BUILD === "true" ? { allowUnapprovedLocalBuild: true } : {}),
        ...(runtimeEnv ? { runtimeEnv } : {}),
      });
      if (action === "leases") {
        const leases = await manager.listLeases({
          ...(flag(flags, "execution") ? { executionId: flag(flags, "execution")! } : {}),
          ...(flag(flags, "phase") ? { phase: flag(flags, "phase") as import("@kasitek/evals-contracts").EnvironmentLeaseRecord["phase"] } : {}),
          ...(flag(flags, "cleanup-status") ? { cleanupStatus: flag(flags, "cleanup-status") as import("@kasitek/evals-contracts").EnvironmentLeaseRecord["cleanupStatus"] } : {}),
        });
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { leases } }));
        else {
          if (leases.length === 0) console.log("no environment leases");
          for (const lease of leases) {
            console.log(`${lease.id} ${lease.provider} ${lease.phase} cleanup=${lease.cleanupStatus} arm=${lease.arm} env=${lease.environmentId}@r${lease.environmentRevision} scope=${lease.scopeId.slice(0, 12)} expires=${lease.expiresAt}`);
          }
        }
        return 0;
      }
      if (action === "lease") {
        const id = parsed.positionals[1];
        if (!id) throw new CliError("environment lease requires <leaseId>", 2);
        const lease = await manager.getLease(id);
        if (!lease || lease.workspaceId !== workspaceId) throw new CliError(`environment lease not found: ${id}`, 2);
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { lease } }));
        else {
          console.log(`${lease.id} ${lease.provider} ${lease.phase} cleanup=${lease.cleanupStatus} epoch=${lease.leaseEpoch}`);
          console.log(`  environment ${lease.environmentId}@r${lease.environmentRevision} lifecycle=${lease.lifecycle ?? "ephemeral"}`);
          console.log(`  execution=${lease.executionId} job=${lease.jobId} arm=${lease.arm} attempt=${lease.attempt} owner=${lease.owner}`);
          console.log(`  scope=${lease.scopeId}`);
          console.log(`  resources=${lease.resources.length} heartbeat=${lease.heartbeatAt} expires=${lease.expiresAt}`);
          if (lease.error) console.log(`  error: ${lease.error}`);
          if (lease.quarantineId) console.log(`  quarantine: ${lease.quarantineId}`);
        }
        return 0;
      }
      if (action === "lease-cancel") {
        const id = parsed.positionals[1];
        if (!id) throw new CliError("environment lease-cancel requires <leaseId>", 2);
        const epochRaw = flag(flags, "epoch");
        const epoch = epochRaw !== undefined ? Number(epochRaw) : undefined;
        if (epoch !== undefined && (!Number.isInteger(epoch) || epoch < 1)) throw new CliError("--epoch must be a positive integer", 2);
        const existing = await manager.getLease(id);
        if (!existing || existing.workspaceId !== workspaceId) throw new CliError(`environment lease not found: ${id}`, 2);
        const result = await manager.cancelLease({
          leaseId: id,
          ...(epoch !== undefined ? { epoch } : {}),
          actor,
          ...(flag(flags, "reason") ? { reason: flag(flags, "reason")! } : {}),
        });
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: result }));
        else console.log(`cancelled lease ${result.lease.id} cleanup=${result.lease.cleanupStatus}`);
        return 0;
      }
      if (action === "lease-retry-cleanup") {
        const id = parsed.positionals[1];
        if (!id) throw new CliError("environment lease-retry-cleanup requires <leaseId>", 2);
        const existing = await manager.getLease(id);
        if (!existing || existing.workspaceId !== workspaceId) throw new CliError(`environment lease not found: ${id}`, 2);
        const result = await manager.retryCleanup({ leaseId: id, actor });
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: result.released, data: result }));
        else console.log(`${result.released ? "released" : "cleanup still failing"} lease ${result.lease.id} cleanup=${result.lease.cleanupStatus}`);
        return result.released ? 0 : 1;
      }
      if (action === "inventory") {
        const inventory = await manager.inventory();
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: inventory }));
        else {
          console.log(`active leases ${inventory.activeLeases}/${inventory.totalLeases} · resources ${inventory.resources.length} · leaked ${inventory.leakedResources.length} · active quarantines ${inventory.quarantines.length}`);
          for (const resource of inventory.leakedResources) console.log(`  LEAK ${resource.kind} ${resource.resourceId} lease=${resource.leaseId} cleanup=${resource.cleanupStatus}`);
          for (const quarantine of inventory.quarantines) console.log(`  QUARANTINE ${quarantine.id} ${quarantine.provider} ${quarantine.resourceId} ${quarantine.reason}`);
        }
        return inventory.leakedResources.length === 0 ? 0 : 1;
      }
      if (action === "reconcile") {
        const result = await manager.reconcile();
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: result }));
        else {
          console.log(`reconciled ${result.reconciledLeaseIds.length} · released ${result.releasedLeaseIds.length} · quarantined ${result.quarantinedLeaseIds.length} · leaked ${result.leakedResources.length}`);
          for (const quarantineId of result.quarantinedLeaseIds) console.log(`  quarantined lease ${quarantineId}`);
        }
        return result.leakedResources.length === 0 ? 0 : 1;
      }
      const quarantineAction = parsed.positionals[1] ?? "list";
      if (quarantineAction === "list") {
        const status = flag(flags, "status");
        if (status && status !== "active" && status !== "released") throw new CliError("--status must be active or released", 2);
        const quarantines = await store.listEnvironmentQuarantines({
          workspaceId,
          ...(status ? { status: status as "active" | "released" } : {}),
          limit: Number(flag(flags, "limit") ?? 100),
        });
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { quarantines } }));
        else {
          if (quarantines.length === 0) console.log("no environment quarantines");
          for (const record of quarantines) console.log(`${record.id} ${record.status} ${record.provider} ${record.resourceId} ${record.reason}`);
        }
        return 0;
      }
      if (quarantineAction === "show") {
        const id = parsed.positionals[2];
        if (!id) throw new CliError("environment quarantine show requires <quarantineId>", 2);
        const record = await store.getEnvironmentQuarantine(id);
        if (!record || record.workspaceId !== workspaceId) throw new CliError(`environment quarantine not found: ${id}`, 2);
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: true, data: { quarantine: record } }));
        else {
          console.log(`${record.id} ${record.status} ${record.provider} ${record.resourceId}`);
          console.log(`  scope=${record.scopeId} lease=${record.leaseId ?? "—"} cleanupVerified=${record.cleanupVerified}`);
          console.log(`  reason: ${record.reason}`);
          if (record.resolution) console.log(`  resolution: ${record.resolution}`);
        }
        return 0;
      }
      if (quarantineAction === "retry-reset") {
        const id = parsed.positionals[2];
        if (!id) throw new CliError("environment quarantine retry-reset requires <quarantineId>", 2);
        const record = await store.getEnvironmentQuarantine(id);
        if (!record || record.workspaceId !== workspaceId) throw new CliError(`environment quarantine not found: ${id}`, 2);
        if (record.provider.startsWith("persistent:")) {
          const serverId = record.provider.slice("persistent:".length);
          const entries = await loadPersistentServerEntriesForCli({ store, workspaceId, actor });
          const entry = entries.find((candidate) => candidate.registration.serverId === serverId);
          if (!entry) {
            throw new CliError(
              `persistent quarantine reset requires a host-injected persistent-server driver; no registered test-only server "${serverId}" was found in ${persistentServersFile()} (fail closed)`,
              2,
            );
          }
          const persistentManager = new PersistentServerManager({ store, workspaceId });
          await persistentManager.register(entry.registration, entry.driver, { allowQuarantined: true });
          const result = await persistentManager.retryReset({
            quarantineId: record.id,
            driver: entry.driver,
            actor,
            ...(record.scopeId ? { scopeId: record.scopeId } : {}),
          });
          if (jsonMode(flags)) console.log(JSON.stringify({ ok: result.released, data: result }));
          else console.log(`${result.released ? "released" : "reset still failing"} quarantine ${record.id}${result.detail ? ` (${result.detail})` : ""}`);
          return result.released ? 0 : 1;
        }
        let externalConfigs: Awaited<ReturnType<typeof loadExternalServiceConfigs>> = [];
        try {
          externalConfigs = await loadExternalServiceConfigs();
        } catch (error) {
          throw new CliError(`external services configuration is invalid: ${error instanceof Error ? error.message : String(error)}`, 2);
        }
        const externalConfig = externalConfigs.find((config) =>
          config.service === record.provider || config.provider === record.provider);
        if (externalConfig) {
          if (!record.scopeId) {
            throw new CliError(`external quarantine ${id} has no trial scope id to reconcile cleanup (fail closed)`, 2);
          }
          if (record.provider !== externalConfig.service && record.provider !== (externalConfig.provider ?? externalConfig.service)) {
            throw new CliError(`quarantine ${id} provider ${record.provider} does not match external service ${externalConfig.service}`, 2);
          }
          const adapter = await createExternalServiceAdapterFromConfig(externalConfig, (ref) =>
            resolveLocalHostSecretRef({ store, workspaceId, actor, ref, requirement: "external service cleanup" }));
          const tracker = new ExternalOperationTracker({
            store,
            workspaceId,
            adapter,
            ...(externalConfig.limits ? { limits: externalConfig.limits } : {}),
          });
          const cleanup = await tracker.cleanupScope({
            scopeId: record.scopeId,
            accountId: record.resourceId,
            provider: record.provider,
          });
          const released = cleanup.failed.length === 0;
          const data = { released, cleanup, quarantineId: record.id };
          if (jsonMode(flags)) console.log(JSON.stringify({ ok: released, data }));
          else console.log(`${released ? "released" : "external cleanup still failing"} quarantine ${record.id}${cleanup.failed.length ? ` (${cleanup.failed.join(", ")})` : ""}`);
          return released ? 0 : 1;
        }
        if (!record.leaseId) throw new CliError(`quarantine ${id} has no linked lease to clean up; manual resource verification is required`, 2);
        const result = await manager.retryCleanup({ leaseId: record.leaseId, actor });
        if (jsonMode(flags)) console.log(JSON.stringify({ ok: result.released, data: result }));
        else console.log(`${result.released ? "released" : "cleanup still failing"} lease ${result.lease.id}`);
        return result.released ? 0 : 1;
      }
      throw new CliError("environment quarantine requires list, show or retry-reset", 2);
    }
    throw new CliError("usage: evals environment save|list|show|revisions|preflight|archive|leases|lease|lease-cancel|lease-retry-cleanup|inventory|reconcile|quarantine", 2);
  } finally {
    await store.close();
  }
}

async function walkWorkspaceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walkWorkspaceFiles(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

async function loadWorkspaceSuiteMap(root = process.cwd()): Promise<{ suites: Map<string, import("@kasitek/evals-contracts").SuiteSpec>; paths: Map<string, string> }> {
  const suites = new Map<string, import("@kasitek/evals-contracts").SuiteSpec>();
  const paths = new Map<string, string>();
  for (const path of await walkWorkspaceFiles(join(root, "suites"))) {
    if (![".yaml", ".yml", ".json"].includes(path.slice(path.lastIndexOf(".")))) continue;
    try {
      const loaded = await readSuiteFile(path);
      suites.set(loaded.suite.id, loaded.suite);
      paths.set(loaded.suite.id, path);
    } catch {
      // Ignore unrelated or invalid files; plan preview reports missing suites.
    }
  }
  return { suites, paths };
}

function readJsonInput(path: string): Promise<unknown> {
  return readFile(resolve(path), "utf8").then((text) => JSON.parse(text));
}

async function resolvePlanRunTarget(plan: import("@kasitek/evals-contracts").RegressionPlan, parsed: Parsed): Promise<{
  targetConfig: import("@kasitek/evals-contracts").TargetConfig;
  targetPath?: string;
  runtime?: import("@kasitek/evals-contracts").RunRuntimeMetadata;
  targetBuild?: Partial<import("@kasitek/evals-contracts").PlatformBuildInfo>;
}> {
  const flags = parsed.flags;
  const targetOverride = flag(flags, "target");
  const connectionId = flag(flags, "connection") ?? plan.target.connectionId;
  const agentId = flag(flags, "agent");
  const buildOverride: Partial<import("@kasitek/evals-contracts").PlatformBuildInfo> = {};
  if (flag(flags, "build-id")) buildOverride.buildId = flag(flags, "build-id")!;
  if (flag(flags, "build-commit")) buildOverride.commit = flag(flags, "build-commit")!;
  if (flag(flags, "build-version")) buildOverride.agentsVersion = flag(flags, "build-version")!;
  if (flag(flags, "build-runtime-version")) buildOverride.runtimeVersion = flag(flags, "build-runtime-version")!;
  if (flag(flags, "build-image-digest")) buildOverride.imageDigest = flag(flags, "build-image-digest")!;
  const buildComponents: Record<string, string> = {};
  for (const entry of flagAll(flags, "build-component")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) throw new CliError("--build-component must be key=value", 2);
    buildComponents[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  if (Object.keys(buildComponents).length) buildOverride.components = buildComponents;
  const mergeBuild = (base?: Partial<import("@kasitek/evals-contracts").PlatformBuildInfo>) => {
    if (!base && Object.keys(buildOverride).length === 0) return undefined;
    const merged: Partial<import("@kasitek/evals-contracts").PlatformBuildInfo> = { ...(base ?? {}), ...buildOverride };
    if (base?.components || buildOverride.components) merged.components = { ...(base?.components ?? {}), ...(buildOverride.components ?? {}) };
    return merged;
  };
  let targetPath = targetOverride ?? plan.target.targetPath;
  if (!targetPath && plan.target.targetId && !connectionId) {
    for (const ext of [".yaml", ".yml", ".json"]) {
      const candidate = resolve(join("targets", `${plan.target.targetId}${ext}`));
      if (await stat(candidate).then((info) => info.isFile()).catch(() => false)) {
        targetPath = candidate;
        break;
      }
    }
  }
  if (targetPath) {
    const abs = resolve(targetPath);
    const targetConfig = await loadTargetConfig(abs, undefined, LOCAL_HOST_POLICY);
    const build = targetConfig.options && typeof targetConfig.options === "object"
      ? (targetConfig.options as Record<string, unknown>).build
      : undefined;
    const targetBuild = mergeBuild(build && typeof build === "object" && !Array.isArray(build) ? build as Partial<import("@kasitek/evals-contracts").PlatformBuildInfo> : undefined);
    return {
      targetConfig,
      targetPath: abs,
      ...(targetBuild ? { targetBuild } : {}),
    };
  }
  if (connectionId && agentId) {
    const resolved = await resolveAgentTarget(connectionId, agentId);
    const runtime: import("@kasitek/evals-contracts").RunRuntimeMetadata = {
      mode: "attached",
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
    const targetBuild = mergeBuild();
    return { targetConfig: resolved.target, runtime, ...(targetBuild ? { targetBuild } : {}) };
  }
  if (connectionId && !agentId) {
    throw new CliError("plan target uses a connection; pass --agent <id> or override with --target <file>", 2);
  }
  const fixture = resolve("targets/fixture.yaml");
  if (await stat(fixture).then((info) => info.isFile()).catch(() => false)) {
    const targetBuild = mergeBuild();
    return { targetConfig: await loadTargetConfig(fixture, undefined, LOCAL_HOST_POLICY), targetPath: fixture, ...(targetBuild ? { targetBuild } : {}) };
  }
  throw new CliError("plan has no target and no targets/fixture.yaml exists; pass --target <file>", 2);
}

async function resolveLocalHostSecretRef(input: {
  store: EvalStore;
  workspaceId: string;
  actor: string;
  ref: string;
  requirement?: string;
}): Promise<string | undefined> {
  if (input.ref.startsWith("env:")) {
    const name = input.ref.slice(4).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
    const value = process.env[name];
    return value && value.length > 0 ? value : undefined;
  }
  if (input.ref.startsWith("connection:")) {
    const connectionId = input.ref.slice("connection:".length).trim();
    if (!connectionId) return undefined;
    const resolved = await resolveWorkspaceConnectionForExecution(input.store, {
      connectionId,
      actor: { workspaceId: input.workspaceId, actor: input.actor },
      requirement: input.requirement ?? "profile credential",
    });
    return resolved.secret || undefined;
  }
  return undefined;
}

async function buildEnvironmentPlanRuntime(input: {
  store: EvalStore;
  artifacts: Awaited<ReturnType<typeof createArtifactStore>>;
  workspaceId: string;
  actor: string;
  plan: import("@kasitek/evals-contracts").RegressionPlan;
}): Promise<{
  runtime: EnvironmentExecutionRuntime;
  environment: import("@kasitek/evals-contracts").EvaluationEnvironmentRecord;
  binding?: import("@kasitek/evals-contracts").EvaluationEnvironmentHostBinding;
}> {
  const reference = input.plan.environment;
  if (!reference) throw new CliError("plan has no environment reference", 2);
  const record = await input.store.getEvaluationEnvironment(reference.id, reference.revision);
  if (!record) {
    throw new CliError(`evaluation environment not found: ${reference.id}${reference.revision !== undefined ? ` r${reference.revision}` : ""}`, 2);
  }
  if (record.status !== "published") {
    throw new CliError(`evaluation environment ${record.id} is ${record.status} and cannot be launched`, 2);
  }
  if (record.workspaceId !== input.workspaceId) {
    throw new CliError(`evaluation environment ${record.id} belongs to another workspace`, 2);
  }
  const [capabilities, bindings] = await Promise.all([
    loadHostCapabilities().catch(() => []),
    loadHostBindings().catch(() => []),
  ]);
  const envBindings = bindings.filter((entry) => entry.environmentId === record.id
    && (entry.environmentRevision === undefined || entry.environmentRevision === record.revision));
  if (envBindings.length > 1) throw new CliError(`multiple host bindings match environment ${record.id} revision ${record.revision}`, 2);
  const binding = envBindings[0];
  if (binding?.approved === false) throw new CliError(`host binding for environment ${record.id} is not approved`, 2);
  const definition = record.definition;
  const scopedCapabilities = capabilities
    .filter((capability) => !capability.workspaceId || capability.workspaceId === input.workspaceId)
    .sort((a, b) => a.runnerId.localeCompare(b.runnerId));
  const requestedRunnerId = reference.runnerId ?? binding?.runnerId;
  let capability = requestedRunnerId
    ? scopedCapabilities.find((entry) => entry.runnerId === requestedRunnerId)
    : undefined;
  if (!capability) {
    const compatible = scopedCapabilities.filter((entry) =>
      entry.available
      && entry.lifecycles.includes(definition.lifecycle)
      && entry.adapters.includes(definition.adapter.id));
    if (compatible.length === 1) capability = compatible[0];
    else if (requestedRunnerId) throw new CliError(`runner ${requestedRunnerId} is not declared for this workspace`, 2);
    else throw new CliError("no single compatible approved host runner is declared; pin environment.runnerId or a host binding", 2);
  }
  if (!capability.available) throw new CliError(`host runner ${capability.runnerId} is unavailable`, 2);
  if (!capability.lifecycles.includes(definition.lifecycle)) {
    throw new CliError(`host runner ${capability.runnerId} does not support lifecycle ${definition.lifecycle}`, 2);
  }
  if (!capability.adapters.includes(definition.adapter.id)) {
    throw new CliError(`host runner ${capability.runnerId} does not support adapter ${definition.adapter.id}`, 2);
  }
  const adapters: import("@kasitek/evals-contracts").EnvironmentHostAdapter[] = [];
  let persistentRuntime: ConstructorParameters<typeof DefaultEnvironmentExecutionRuntime>[0]["persistent"];
  if (definition.lifecycle === "connected") {
    const agentIds: Record<string, string> = {};
    if (binding?.agentId) {
      agentIds[record.id] = binding.agentId;
      if (definition.connectionRef) agentIds[definition.connectionRef] = binding.agentId;
    }
    adapters.push(new ConnectedEnvironmentHostAdapter({
      store: input.store,
      workspaceId: input.workspaceId,
      actor: { workspaceId: input.workspaceId, actor: input.actor, permissions: ["use"] },
      approvedConnections: capability.approvedConnections ?? [],
      ...(Object.keys(agentIds).length ? { agentIds } : {}),
      runnerId: capability.runnerId,
      ...(definition.adapter.id === "nexus-agent-server" ? {} : { adapters: [definition.adapter.id] }),
    }));
  } else if (definition.lifecycle === "ephemeral") {
    if (definition.adapter.id !== "nexus-agent-server") {
      throw new CliError(`local container execution does not implement runtime adapter ${definition.adapter.id}; use a host runner that provides it`, 2);
    }
    const command = process.env.EVALS_CONTAINER_COMMAND?.trim();
    let runtimeEnv: Record<string, string> | undefined;
    try {
      runtimeEnv = containerRuntimeEnvFromProcess();
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error), 2);
    }
    adapters.push(new LocalContainerHostAdapter({
      ...(command ? { command } : {}),
      approvedImages: capability.approvedImages ?? [],
      approvedRuntimeRefs: capability.approvedRuntimeRefs ?? [],
      ...(capability.postgresImage ? { postgresImage: capability.postgresImage } : {}),
      ...(capability.postgresImageDigest ? { postgresImageDigest: capability.postgresImageDigest } : {}),
      runnerId: capability.runnerId,
      ...(capability.maxConcurrency !== undefined ? { maxConcurrency: capability.maxConcurrency } : {}),
      ...(process.env.EVALS_ALLOW_UNAPPROVED_LOCAL_BUILD === "true" ? { allowUnapprovedLocalBuild: true } : {}),
      ...(runtimeEnv ? { runtimeEnv } : {}),
    }));
  } else {
    if (!(capability.resetModes ?? []).includes("verified-reset")) {
      throw new CliError(`host runner ${capability.runnerId} cannot verify reset for persistent environment ${record.id}`, 2);
    }
    const servers = await loadPersistentServerEntriesForCli({
      store: input.store,
      workspaceId: input.workspaceId,
      actor: input.actor,
    });
    if (servers.length === 0) {
      throw new CliError(
        `persistent environment ${record.id} requires a registered test-only Nexus server in ${persistentServersFile()} (fail closed)`,
        2,
      );
    }
    const matching = servers.find((candidate) => {
      const registration = candidate.registration;
      return (binding?.persistentServerId && registration.serverId === binding.persistentServerId)
        || (definition.connectionRef && registration.connectionRef === definition.connectionRef)
        || (definition.runtimeRef && registration.runtimeRef === definition.runtimeRef)
        || registration.serverId === record.id;
    });
    if (!matching) {
      throw new CliError(
        `persistent environment ${record.id} has no matching registered test-only server in ${persistentServersFile()} (fail closed)`,
        2,
      );
    }
    if (definition.runtimeDigest && matching.registration.runtimeDigest && definition.runtimeDigest !== matching.registration.runtimeDigest) {
      throw new CliError(`persistent server ${matching.registration.serverId} runtime digest does not match environment pin ${definition.runtimeDigest}`, 2);
    }
    persistentRuntime = {
      manager: new PersistentServerManager({ store: input.store, workspaceId: input.workspaceId }),
      servers,
      ...(matching.seed ? { seedFor: () => matching.seed } : {}),
    };
  }
  const host = new EnvironmentHostManager({
    store: input.store,
    adapters,
    workspaceId: input.workspaceId,
    owner: input.actor,
    runnerId: capability.runnerId,
  });
  let externalConfigs: Awaited<ReturnType<typeof loadExternalServiceConfigs>> = [];
  try {
    externalConfigs = await loadExternalServiceConfigs();
  } catch (error) {
    throw new CliError(`external services configuration is invalid: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  const resolveHostSecret = async (ref: string, context: { workspaceId: string; actor: string }): Promise<string | undefined> => {
    if (ref.startsWith("env:")) {
      const name = ref.slice(4).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
      const value = process.env[name];
      return value && value.length > 0 ? value : undefined;
    }
    if (ref.startsWith("connection:")) {
      const connectionId = ref.slice("connection:".length).trim();
      const resolved = await resolveWorkspaceConnectionForExecution(input.store, {
        connectionId,
        actor: { workspaceId: context.workspaceId, actor: context.actor },
        requirement: "profile credential",
      });
      return resolved.secret || undefined;
    }
    return undefined;
  };
  const runtime = new DefaultEnvironmentExecutionRuntime({
    store: input.store,
    artifacts: input.artifacts,
    host,
    ...(persistentRuntime ? { persistent: persistentRuntime } : {}),
    ...(externalConfigs.length > 0 ? {
      externalOperations: {
        resolve: async (run) => {
          const config = matchExternalServiceForRun(externalConfigs, {
            environmentId: run.environment.id,
            profileId: run.profile.id,
          });
          if (!config) return undefined;
          const adapter = await createExternalServiceAdapterFromConfig(config, (ref) =>
            resolveHostSecret(ref, { workspaceId: run.workspaceId, actor: run.actor }));
          return {
            adapter,
            accountId: config.accountId,
            provider: config.provider ?? config.service,
            ...(config.limits ? { limits: config.limits } : {}),
            seed: async ({ tracker, scope }) => {
              await seedConfiguredExternalOperations({ config, tracker, scopeId: scope.scopeId });
            },
          };
        },
      },
    } : {}),
    resolveSecretRef: async (ref, context) => resolveHostSecret(ref, context),
  });
  return { runtime, environment: record, ...(binding ? { binding } : {}) };
}

async function makePlanJobRunner(input: {
  store: EvalStore;
  artifacts: Awaited<ReturnType<typeof createArtifactStore>>;
  suites: Map<string, import("@kasitek/evals-contracts").SuiteSpec>;
  suitePaths: Map<string, string>;
  plan: import("@kasitek/evals-contracts").RegressionPlan;
  parsed: Parsed;
  workspaceId: string;
  actor: string;
}): Promise<{
  runJob: (ctx: import("@kasitek/evals-core").PlanJobContext) => Promise<{ runId: string; bundleDir?: string; summary?: RunSummary; baselineRunId?: string; environmentExecutions?: import("@kasitek/evals-contracts").EnvironmentArmExecutionRecord[] }>;
  targetBuild?: Partial<import("@kasitek/evals-contracts").PlatformBuildInfo>;
}> {
  const environmentResolver = createEnvironmentRegistry();
  if (input.plan.environment) {
    const envRuntime = await buildEnvironmentPlanRuntime({
      store: input.store,
      artifacts: input.artifacts,
      workspaceId: input.workspaceId,
      actor: input.actor,
      plan: input.plan,
    });
    const runJob = async (ctx: import("@kasitek/evals-core").PlanJobContext) => {
      const result = await runEnvironmentPlanJob({
        ctx,
        store: input.store,
        runtime: envRuntime.runtime,
        environment: envRuntime.environment,
        ...(envRuntime.binding ? { binding: envRuntime.binding } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        runArm: async (arm) => {
          const targetConfig = arm.session.targetConfig;
          if (!targetConfig) {
            throw new Error(`environment arm ${arm.arm} did not produce a target configuration`);
          }
          const targetAdapter = createTargetRegistry().create(targetConfig);
          const result = await new EvalRunner().run({
            suite: ctx.suite,
            suitePath: input.suitePaths.get(ctx.suite.id) ?? ctx.suite.id,
            target: targetConfig,
            targetAdapter,
            environmentResolver,
            store: input.store,
            artifactStore: input.artifacts,
            k: 1,
            concurrency: 1,
            taskIds: [ctx.job.caseId],
            control: arm.control,
            profileId: arm.profile.id,
            experimentId: `plan:${ctx.executionId}:${arm.arm}`,
            runTags: ["plan", ctx.plan.id, `arm:${arm.arm}`],
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            cliArgs: process.argv.slice(2),
          });
          return { runId: result.runId, bundleDir: result.bundleDir, summary: result.summary };
        },
      });
      return result;
    };
    return { runJob };
  }
  const resolved = await resolvePlanRunTarget(input.plan, input.parsed);
  const runJob = async (ctx: import("@kasitek/evals-core").PlanJobContext) => {
    const targetAdapter = createTargetRegistry().create(resolved.targetConfig);
    const result = await new EvalRunner().run({
      suite: ctx.suite,
      suitePath: input.suitePaths.get(ctx.suite.id) ?? ctx.suite.id,
      target: resolved.targetConfig,
      ...(resolved.targetPath ? { targetPath: resolved.targetPath } : {}),
      ...(resolved.runtime ? { runtime: resolved.runtime } : {}),
      targetAdapter,
      environmentResolver,
      store: input.store,
      artifactStore: input.artifacts,
      k: 1,
      concurrency: 1,
      taskIds: [ctx.job.caseId],
      control: ctx.control,
      profileId: ctx.job.profileId,
      experimentId: `plan:${ctx.executionId}`,
      runTags: ["plan", ctx.plan.id],
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      cliArgs: process.argv.slice(2),
    });
    return { runId: result.runId, bundleDir: result.bundleDir, summary: result.summary };
  };
  return { runJob, ...(resolved.targetBuild ? { targetBuild: resolved.targetBuild } : {}) };
}
function printPlanExecution(execution: import("@kasitek/evals-contracts").PlanExecutionRecord): void {
  console.log(executionSummaryLine(execution));
  if (execution.gateVerdict) {
    console.log(`  verdict ${execution.gateVerdict.verdict.toUpperCase()} blockRelease=${execution.gateVerdict.blockRelease}`);
    for (const reason of execution.gateVerdict.reasons.slice(0, 20)) console.log(`  - [${reason.severity}] ${reason.code}: ${reason.message}`);
    for (const failure of execution.gateVerdict.behavioralFailures.slice(0, 20)) console.log(`  x ${failure.suiteId}/${failure.taskId}: ${failure.message}`);
    for (const item of execution.gateVerdict.unavailable.slice(0, 20)) console.log(`  ? ${item.taskId ?? "execution"} [${item.kind}]: ${item.message}`);
  }
}

function planExitCode(execution: import("@kasitek/evals-contracts").PlanExecutionRecord): number {
  const verdict = execution.gateVerdict?.verdict;
  if (verdict === "pass") return 0;
  if (verdict === "fail") return 1;
  return 3;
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

    const actor = flag(parsed.flags, "actor") ?? process.env.EVALS_ACTOR ?? "local-owner";
    const jsonOut = (data: unknown, ok = true) => {
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok, data }));
    };

    if (action === "lifecycle") {
      const summaries = await listProfileSummaries(store, { includeArchived: has(parsed.flags, "include-archived") });
      jsonOut({ summaries });
      if (!jsonMode(parsed.flags)) {
        if (summaries.length === 0) console.log("no agent profiles");
        for (const summary of summaries) {
          console.log(`${summary.profile.id}  r${summary.profile.revision}  ${summary.lifecycle.status}${summary.hasDraft ? " +draft" : ""}  baseline=${summary.baselineStatus}  suites=${summary.suites.join(",") || "—"}  ${summary.profile.title}`);
        }
      }
      return 0;
    }

    if (action === "create") {
      const file = parsed.positionals[1];
      if (!file) throw new CliError("profile create requires <file>", 2);
      const raw = await readJsonInput(file);
      const created = await createProfile(store, raw, {
        publish: !has(parsed.flags, "draft"),
        suites: flagAll(parsed.flags, "suite"),
        tags: flagAll(parsed.flags, "tag"),
        actor,
      });
      jsonOut(created);
      if (!jsonMode(parsed.flags)) console.log(`created ${(created.profile ?? created.draft)!.id} ${created.profile ? `r${created.profile.revision}` : "draft"}`);
      return 0;
    }

    if (action === "draft") {
      const id = parsed.positionals[1];
      const file = parsed.positionals[2];
      if (!id || !file) throw new CliError("profile draft requires <id> <file>", 2);
      const raw = await readJsonInput(file);
      const baseRaw = flag(parsed.flags, "base-revision");
      const result = await saveProfileDraft(store, id, raw, {
        ...(baseRaw !== undefined ? { baseRevision: Number(baseRaw) } : {}),
        actor,
      });
      jsonOut(result);
      if (!jsonMode(parsed.flags)) console.log(`draft saved for ${id} (base r${result.baseRevision ?? "new"})`);
      return 0;
    }

    if (action === "publish") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile publish requires <id>", 2);
      const result = await publishProfile(store, id, {
        ...(flag(parsed.flags, "note") ? { note: flag(parsed.flags, "note")! } : {}),
        actor,
      });
      jsonOut(result);
      if (!jsonMode(parsed.flags)) console.log(`published ${id} r${result.profile.revision}${result.createdRevision ? " (new revision)" : " (unchanged)"}`);
      return 0;
    }

    if (action === "discard") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile discard requires <id>", 2);
      const result = await discardProfileDraft(store, id);
      jsonOut(result);
      if (!jsonMode(parsed.flags)) console.log(result.discarded ? `discarded draft for ${id}` : `no draft for ${id}`);
      return 0;
    }

    if (action === "diff") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile diff requires <id>", 2);
      const fromRaw = flag(parsed.flags, "from");
      const toRaw = flag(parsed.flags, "to");
      const diff = await diffProfileRevisions(store, id, {
        ...(fromRaw !== undefined ? { fromRevision: fromRaw === "none" ? null : Number(fromRaw) } : {}),
        ...(toRaw !== undefined ? { toRevision: toRaw === "draft" ? "draft" : Number(toRaw) } : {}),
      });
      jsonOut(diff);
      if (!jsonMode(parsed.flags)) {
        console.log(`${diff.summary}`);
        for (const change of diff.changes) console.log(`  ${change.path}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`);
      }
      return 0;
    }

    if (action === "restore") {
      const id = parsed.positionals[1];
      const revision = Number(parsed.positionals[2]);
      if (!id || !Number.isInteger(revision) || revision < 1) throw new CliError("profile restore requires <id> <revision>", 2);
      const result = await restoreProfileRevision(store, id, revision, { actor });
      jsonOut(result);
      if (!jsonMode(parsed.flags)) console.log(`restored ${id} r${revision} into draft; publish to create a new revision`);
      return 0;
    }

    if (action === "archive") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile archive requires <id>", 2);
      const result = await archiveProfile(store, id, {
        actor,
        ...(flag(parsed.flags, "reason") ? { reason: flag(parsed.flags, "reason")! } : {}),
      });
      jsonOut(result);
      if (!jsonMode(parsed.flags)) console.log(`archived ${id}${result.affectedPlans.length ? ` (${result.affectedPlans.length} plan(s) affected)` : ""}`);
      return 0;
    }

    if (action === "unarchive") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile unarchive requires <id>", 2);
      const result = await restoreProfile(store, id, { actor });
      jsonOut(result);
      if (!jsonMode(parsed.flags)) console.log(`restored ${id} (${result.lifecycle.status})`);
      return 0;
    }

    if (action === "duplicate") {
      const id = parsed.positionals[1];
      const newId = parsed.positionals[2];
      if (!id || !newId) throw new CliError("profile duplicate requires <id> <newId>", 2);
      const result = await duplicateProfile(store, id, newId, {
        ...(flag(parsed.flags, "title") ? { title: flag(parsed.flags, "title")! } : {}),
        publish: !has(parsed.flags, "draft"),
        actor,
      });
      jsonOut(result);
      if (!jsonMode(parsed.flags)) console.log(`duplicated ${id} -> ${newId}`);
      return 0;
    }

    if (action === "attach-suite" || action === "detach-suite") {
      const id = parsed.positionals[1];
      const suiteId = parsed.positionals[2];
      if (!id || !suiteId) throw new CliError(`profile ${action} requires <id> <suiteId>`, 2);
      const lifecycle = action === "attach-suite"
        ? await attachSuite(store, id, suiteId)
        : await detachSuite(store, id, suiteId);
      jsonOut({ lifecycle });
      if (!jsonMode(parsed.flags)) console.log(`${id} suites: ${lifecycle.suites.join(", ") || "—"}`);
      return 0;
    }

    if (action === "organization") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile organization requires <id>", 2);
      const lifecycle = await updateProfileOrganization(store, id, {
        ...(flagAll(parsed.flags, "suite").length ? { suites: flagAll(parsed.flags, "suite") } : {}),
        ...(flagAll(parsed.flags, "tag").length ? { tags: flagAll(parsed.flags, "tag") } : {}),
      });
      jsonOut({ lifecycle });
      if (!jsonMode(parsed.flags)) console.log(`${id} organization updated`);
      return 0;
    }

    if (action === "preflight-revision") {
      const id = parsed.positionals[1];
      const connectionId = flag(parsed.flags, "connection");
      if (!id || !connectionId) throw new CliError("profile preflight-revision requires <id> --connection <id>", 2);
      const revisionRaw = flag(parsed.flags, "revision");
      const result = await preflightProfileRevision(store, artifacts, id, {
        connectionId,
        ...(revisionRaw !== undefined ? { revision: Number(revisionRaw) } : {}),
      });
      jsonOut(result, result.ok);
      if (!jsonMode(parsed.flags)) {
        for (const check of result.checks) console.log(`${check.ok ? "ok  " : "FAIL"} ${check.name} — ${check.detail}`);
        console.log(result.ok ? "preflight passed" : "preflight failed");
      }
      return result.ok ? 0 : 1;
    }

    if (action === "detail") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("profile detail requires <id>", 2);
      const detail = await getProfileDetail(store, id);
      jsonOut(detail);
      if (!jsonMode(parsed.flags)) console.log(`${id} ${detail.lifecycle?.status ?? "unknown"} revisions=${detail.revisions.map((entry) => entry.revision).join(",")}`);
      return 0;
    }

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
      const onConflict = flag(parsed.flags, "on-conflict");
      if (onConflict) {
        if (!["new-revision", "skip", "error", "duplicate"].includes(onConflict)) {
          throw new CliError("--on-conflict must be new-revision, skip, error, or duplicate", 2);
        }
        const result = await importProfileWithPolicy(store, artifacts, resolve(input), {
          onConflict: onConflict as "new-revision" | "skip" | "error" | "duplicate",
          ...(flag(parsed.flags, "new-id") ? { newId: flag(parsed.flags, "new-id")! } : {}),
          actor,
        });
        jsonOut({ profileId: result.profile.id, revision: result.profile.revision, contentHash: result.profile.contentHash, createdRevision: result.createdRevision, action: result.action });
        if (!jsonMode(parsed.flags)) console.log(`imported ${result.profile.id} r${result.profile.revision} (${result.action})`);
        return 0;
      }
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

async function planCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "list";
  const flags = parsed.flags;
  const actor = flag(flags, "actor") ?? process.env.EVALS_ACTOR ?? "local-owner";
  const workspaceId = process.env.EVALS_WORKSPACE_ID ?? "local";
  const { store, artifacts } = await openProfileStore(flags);
  try {
    await importFileProfiles(store, artifacts, join(process.cwd(), "profiles")).catch(() => undefined);
    const jsonOut = (data: unknown, ok = true) => {
      if (jsonMode(flags)) console.log(JSON.stringify({ ok, data }));
    };

    if (action === "presets") {
      const presets = regressionPlanPresets();
      jsonOut({ presets });
      if (!jsonMode(flags)) for (const preset of presets) console.log(`${preset.id}  ${preset.comparisonMode}  ${preset.name}${preset.schedule ? `  schedule=${preset.schedule}` : ""}`);
      return 0;
    }

    if (action === "list") {
      const plans = await listRegressionPlansWithFreshness(store, { includeArchived: has(flags, "include-archived"), workspaceId });
      jsonOut({ plans });
      if (!jsonMode(flags)) {
        if (plans.length === 0) console.log("no regression plans");
        for (const record of plans) {
          const stale = record.freshness.staleProfiles.length + record.freshness.staleSuites.length;
          console.log(`${record.id}  r${record.revision}  ${record.status}  ${record.plan.comparisonMode}  ${record.plan.profiles.length} profile(s)  ${record.plan.name}${stale ? `  (${stale} stale)` : ""}`);
        }
      }
      return 0;
    }

    if (action === "show") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan show requires <id>", 2);
      const rev = flag(flags, "revision");
      const record = await store.getRegressionPlan(id, rev !== undefined ? Number(rev) : undefined);
      if (!record) throw new CliError(`regression plan not found: ${id}`, 2);
      jsonOut(record);
      if (!jsonMode(flags)) console.log(`${record.id} r${record.revision} ${record.status} ${record.plan.name} (${record.plan.comparisonMode})`);
      return 0;
    }

    if (action === "create") {
      const preset = flag(flags, "preset");
      if (!preset) throw new CliError("plan create requires --preset <id>", 2);
      const record = await createPlanFromPreset(store, preset, {
        ...(flag(flags, "id") ? { id: flag(flags, "id")! } : {}),
        ...(flag(flags, "name") ? { name: flag(flags, "name")! } : {}),
        ...(flag(flags, "schedule") ? { schedule: flag(flags, "schedule")! } : {}),
        workspaceId,
        actor,
      });
      jsonOut({ record });
      if (!jsonMode(flags)) console.log(`saved plan ${record.id} r${record.revision} from preset ${preset}`);
      return 0;
    }

    if (action === "save") {
      const file = parsed.positionals[1];
      if (!file) throw new CliError("plan save requires <file>", 2);
      const raw = await readJsonInput(file);
      const result = await saveRegressionPlan(store, raw, { actor, workspaceId });
      jsonOut(result);
      if (!jsonMode(flags)) console.log(`saved plan ${result.record.id} r${result.record.revision}${result.createdRevision ? "" : " (unchanged)"}`);
      return 0;
    }

    if (action === "validate") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("plan validate requires <idOrFile>", 2);
      const { suites } = await loadWorkspaceSuiteMap();
      let planInput: unknown;
      let source: "store" | "file" = "file";
      const record = await store.getRegressionPlan(target).catch(() => undefined);
      if (record) {
        planInput = record;
        source = "store";
      } else {
        planInput = await readJsonInput(target).catch(() => undefined);
        if (planInput && typeof planInput === "object" && "plan" in (planInput as Record<string, unknown>)) {
          planInput = (planInput as Record<string, unknown>).plan;
        }
      }
      if (!planInput) throw new CliError(`plan not found: ${target}`, 2);
      const normalized = source === "store" ? (planInput as import("@kasitek/evals-contracts").RegressionPlanRecord).plan : normalizeRegressionPlan(planInput);
      const hostOptions = await loadEnvironmentHostOptions();
      const preview = await previewRegressionPlan(store, source === "store" ? planInput as import("@kasitek/evals-contracts").RegressionPlanRecord : normalized, {
        suites,
        workspaceId,
        connections: await loadConnections().catch(() => []),
        ...hostOptions,
      });
      jsonOut({ valid: true, preview }, preview.ok);
      if (!jsonMode(flags)) {
        console.log(`plan ${preview.planId} ${preview.comparisonMode}: ${preview.counts.executions} execution(s), ${preview.counts.cases} case(s)`);
        for (const blocker of preview.missingSetup) console.log(`  BLOCK ${blocker.code}: ${blocker.message}`);
        for (const warning of preview.warnings) console.log(`  WARN ${warning.code}: ${warning.message}`);
        console.log(preview.ok ? "plan is ready" : "plan has blockers");
      }
      return preview.ok ? 0 : 1;
    }

    if (action === "preview") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan preview requires <id>", 2);
      const record = await store.getRegressionPlan(id);
      if (!record) throw new CliError(`regression plan not found: ${id}`, 2);
      const { suites } = await loadWorkspaceSuiteMap();
      const hostOptions = await loadEnvironmentHostOptions();
      const preview = await previewRegressionPlan(store, record, {
        suites,
        workspaceId,
        connections: await loadConnections().catch(() => []),
        ...hostOptions,
      });
      jsonOut({ preview }, preview.ok);
      if (!jsonMode(flags)) {
        console.log(`${preview.planId}@${preview.planRevision ?? "?"} ${preview.comparisonMode}: ${preview.counts.executions} execution(s), est $${preview.estimatedCostUsd.toFixed(4)}`);
        if (preview.environment) {
          const env = preview.environment;
          console.log(`  environment ${env.environmentId}${env.environmentRevision ? ` r${env.environmentRevision}` : ""} ${env.lifecycle ?? ""} runner ${env.runner ? `${env.runner.runnerId} (${env.runner.placement})` : "none"}`);
          if (env.comparisons.baseline.build) console.log(`  baseline build ${env.comparisons.baseline.build.buildId} · candidate build ${env.comparisons.candidate.build?.buildId ?? "?"}`);
          for (const tool of env.toolPolicy) console.log(`  tool ${tool.name} mode=${tool.mode} status=${tool.status}`);
        }
        for (const blocker of preview.missingSetup) console.log(`  BLOCK ${blocker.code}: ${blocker.message}`);
        for (const warning of preview.warnings) console.log(`  WARN ${warning.code}: ${warning.message}`);
        for (const job of preview.matrix.slice(0, 40)) console.log(`  ${job.jobId}`);
      }
      return preview.ok ? 0 : 1;
    }

    if (action === "run") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan run requires <id>", 2);
      const record = await store.getRegressionPlan(id);
      if (!record) throw new CliError(`regression plan not found: ${id}`, 2);
      const { suites, paths } = await loadWorkspaceSuiteMap();
      const { runJob, targetBuild } = await makePlanJobRunner({ store, artifacts, suites, suitePaths: paths, plan: record.plan, parsed, workspaceId, actor });
      const maxCostRaw = flag(flags, "max-cost-usd");
      const maxCostUsd = maxCostRaw !== undefined ? Number(maxCostRaw) : undefined;
      if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)) {
        throw new CliError("--max-cost-usd must be a non-negative number", 2);
      }
      const controller = new AbortController();
      const onSignal = () => controller.abort();
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        const hostOptions = await loadEnvironmentHostOptions();
        const execution = await runPlanExecution({
          store,
          plan: record,
          actor,
          workspaceId,
          suites,
          runJob,
          ...(targetBuild ? { targetBuild } : {}),
          ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
          ...(flag(flags, "idempotency-key") ? { idempotencyKey: flag(flags, "idempotency-key")! } : {}),
          ...(flag(flags, "execution-id") ? { executionId: flag(flags, "execution-id")! } : {}),
          ...hostOptions,
          signal: controller.signal,
        });
        jsonOut({ execution });
        if (!jsonMode(flags)) printPlanExecution(execution);
        return planExitCode(execution);
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
    }

    if (action === "baseline") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan baseline requires <id>", 2);
      const record = await store.getRegressionPlan(id);
      if (!record) throw new CliError(`regression plan not found: ${id}`, 2);
      const { suites, paths } = await loadWorkspaceSuiteMap();
      const hostOptions = await loadEnvironmentHostOptions();
      const preview = await previewRegressionPlan(store, record, { suites, workspaceId, allowMissingBaseline: true, ...hostOptions });
      if (!preview.ok) {
        throw new CliError(`plan is not ready: ${preview.missingSetup.map((blocker) => blocker.message).join("; ")}`, 1);
      }
      if (record.plan.environment) {
        throw new CliError("plan baseline is not applicable to environment-backed plans: plan run executes fresh baseline and candidate arms in isolated scopes", 2);
      }
      const resolved = await resolvePlanRunTarget(record.plan, parsed);
      const build = normalizeBuildInfo(
        { ...(record.plan.target.build ?? {}), ...(resolved.targetBuild ?? {}) },
        record.plan.id,
      );
      const axis = planAxis(record.plan);
      const seen = new Set<string>();
      const runs: Array<Record<string, unknown>> = [];
      const environmentResolver = createEnvironmentRegistry();
      for (const job of preview.matrix) {
        const key = `${job.profileId}@${job.profileRevision}:${job.suiteId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const profile = await store.getAgentProfile(job.profileId, job.profileRevision);
        const suite = suites.get(job.suiteId);
        if (!profile || !suite) throw new CliError(`profile or suite not found for ${key}`, 2);
        const control = buildControlManifest({
          workspaceId,
          axis,
          planId: record.plan.id,
          planRevision: record.revision,
          planHash: record.contentHash,
          profile,
          suite,
          build,
          sampling: { repetitions: record.plan.repetitions, ...(record.plan.seed ? { seed: record.plan.seed } : {}) },
          evaluatorVersion: "0.2.0",
        });
        const scopeKey = baselineScopeKey(baselineScopeForControl(control));
        const targetAdapter = createTargetRegistry().create(resolved.targetConfig);
        const result = await new EvalRunner().run({
          suite,
          suitePath: paths.get(suite.id) ?? suite.id,
          target: resolved.targetConfig,
          ...(resolved.targetPath ? { targetPath: resolved.targetPath } : {}),
          ...(resolved.runtime ? { runtime: resolved.runtime } : {}),
          targetAdapter,
          environmentResolver,
          store,
          artifactStore: artifacts,
          k: Math.max(1, record.plan.repetitions),
          concurrency: Math.max(1, record.plan.concurrency),
          control,
          profileId: profile.id,
          experimentId: `plan-baseline:${record.plan.id}`,
          runTags: ["plan-baseline", record.plan.id],
          cliArgs: process.argv.slice(2),
        });
        runs.push({
          profileId: profile.id,
          profileRevision: profile.revision,
          suiteId: suite.id,
          runId: result.runId,
          bundleDir: result.bundleDir,
          scopeKey,
          summary: result.summary,
        });
      }
      const allGreen = runs.every((entry) => {
        const summary = entry.summary as RunSummary;
        return summary.status === "completed"
          && summary.passAt1 >= 1
          && (summary.hardGateViolations ?? 0) === 0
          && (summary.infraErrorCount ?? 0) === 0;
      });
      jsonOut({ planId: record.plan.id, planRevision: record.revision, build, runs }, allGreen);
      if (!jsonMode(flags)) {
        console.log(`baseline candidate runs for ${record.plan.id} r${record.revision} (build ${build.buildId})`);
        for (const entry of runs) {
          console.log(`  ${entry.profileId}@r${entry.profileRevision} / ${entry.suiteId}: ${entry.runId}  scope=${entry.scopeKey}`);
          console.log(`    approve: evals baseline approve ${entry.runId} --actor ${actor} --reason "initial known-good ${build.buildId}"`);
        }
      }
      return allGreen ? 0 : 1;
    }

    if (action === "executions") {
      const executions = await store.listPlanExecutions({
        ...(flag(flags, "plan") ? { planId: flag(flags, "plan")! } : {}),
        ...(flag(flags, "status") ? { status: flag(flags, "status") as import("@kasitek/evals-contracts").PlanExecutionRecord["status"] } : {}),
        limit: Number(flag(flags, "limit") ?? 50),
      });
      jsonOut({ executions });
      if (!jsonMode(flags)) {
        if (executions.length === 0) console.log("no plan executions");
        for (const execution of executions) console.log(executionSummaryLine(execution));
      }
      return 0;
    }

    if (action === "status") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan status requires <executionId>", 2);
      const execution = await store.getPlanExecution(id);
      if (!execution) throw new CliError(`plan execution not found: ${id}`, 2);
      jsonOut({ execution });
      if (!jsonMode(flags)) printPlanExecution(execution);
      return planExitCode(execution);
    }

    if (action === "cancel") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan cancel requires <executionId>", 2);
      const execution = await cancelPlanExecution(store, id, {
        actor,
        ...(flag(flags, "reason") ? { reason: flag(flags, "reason")! } : {}),
      });
      jsonOut({ execution });
      if (!jsonMode(flags)) console.log(`cancelled ${execution.id}`);
      return 0;
    }

    if (action === "resume") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan resume requires <executionId>", 2);
      const execution = await store.getPlanExecution(id);
      if (!execution) throw new CliError(`plan execution not found: ${id}`, 2);
      const { suites, paths } = await loadWorkspaceSuiteMap();
      const { runJob, targetBuild } = await makePlanJobRunner({ store, artifacts, suites, suitePaths: paths, plan: execution.plan, parsed, workspaceId: execution.workspaceId, actor });
      const hostOptions = await loadEnvironmentHostOptions();
      const resumed = await resumePlanExecution({
        store,
        executionId: id,
        actor,
        workspaceId: execution.workspaceId,
        suites,
        runJob,
        ...(targetBuild ? { targetBuild } : {}),
        ...hostOptions,
      });
      jsonOut({ execution: resumed });
      if (!jsonMode(flags)) printPlanExecution(resumed);
      return planExitCode(resumed);
    }

    if (action === "rerun") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan rerun requires <executionId>", 2);
      const execution = await store.getPlanExecution(id);
      if (!execution) throw new CliError(`plan execution not found: ${id}`, 2);
      const { suites, paths } = await loadWorkspaceSuiteMap();
      const { runJob, targetBuild } = await makePlanJobRunner({ store, artifacts, suites, suitePaths: paths, plan: execution.plan, parsed, workspaceId: execution.workspaceId, actor });
      const jobIds = flagAll(flags, "job");
      const hostOptions = await loadEnvironmentHostOptions();
      const rerun = await rerunPlanExecution({
        store,
        executionId: id,
        ...(jobIds.length ? { jobIds } : {}),
        actor,
        workspaceId: execution.workspaceId,
        suites,
        runJob,
        ...(targetBuild ? { targetBuild } : {}),
        ...(flag(flags, "idempotency-key") ? { idempotencyKey: flag(flags, "idempotency-key")! } : {}),
        ...(flag(flags, "execution-id") ? { newExecutionId: flag(flags, "execution-id")! } : {}),
        ...hostOptions,
      });
      jsonOut({ execution: rerun });
      if (!jsonMode(flags)) printPlanExecution(rerun);
      return planExitCode(rerun);
    }

    if (action === "export") {
      const id = parsed.positionals[1];
      const out = flag(flags, "out");
      if (!id || !out) throw new CliError("plan export requires <id> --out <file>", 2);
      const rev = flag(flags, "revision");
      const result = await exportRegressionPlan(store, id, rev !== undefined ? Number(rev) : undefined, out);
      jsonOut(result);
      if (!jsonMode(flags)) console.log(`exported ${id} -> ${result.path}`);
      return 0;
    }

    if (action === "import") {
      const file = parsed.positionals[1];
      if (!file) throw new CliError("plan import requires <file>", 2);
      const result = await importRegressionPlan(store, resolve(file), { actor, workspaceId });
      jsonOut(result);
      if (!jsonMode(flags)) console.log(`imported plan ${result.record.id} r${result.record.revision}`);
      return 0;
    }

    if (action === "duplicate") {
      const id = parsed.positionals[1];
      const newId = parsed.positionals[2];
      if (!id || !newId) throw new CliError("plan duplicate requires <id> <newId>", 2);
      const result = await duplicateRegressionPlan(store, id, newId, { ...(flag(flags, "name") ? { name: flag(flags, "name")! } : {}), actor });
      jsonOut(result);
      if (!jsonMode(flags)) console.log(`duplicated plan ${id} -> ${newId}`);
      return 0;
    }

    if (action === "archive") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("plan archive requires <id>", 2);
      const record = await archiveRegressionPlan(store, id, { actor });
      jsonOut({ record });
      if (!jsonMode(flags)) console.log(`archived plan ${id}`);
      return 0;
    }

    throw new CliError("plan requires a subcommand: list, show, presets, create, save, validate, preview, run, baseline, executions, status, cancel, resume, rerun, export, import, duplicate, archive", 2);
  } finally {
    store.close();
  }
}

async function gateCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "list";
  const store = await openStore(parsed.flags);
  try {
    if (action === "list") {
      const verdicts = await store.listGateVerdicts({
        ...(flag(parsed.flags, "execution") ? { planExecutionId: flag(parsed.flags, "execution")! } : {}),
        ...(flag(parsed.flags, "verdict") ? { verdict: flag(parsed.flags, "verdict") as import("@kasitek/evals-contracts").GateVerdict["verdict"] } : {}),
        limit: Number(flag(parsed.flags, "limit") ?? 50),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: { verdicts } }));
      else if (verdicts.length === 0) console.log("no gate verdicts");
      else for (const verdict of verdicts) console.log(`${verdict.id}  ${gateSummaryLine(verdict)}${verdict.planExecutionId ? `  execution=${verdict.planExecutionId}` : ""}`);
      return 0;
    }
    if (action === "show") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("gate show requires <verdictId>", 2);
      const verdict = await store.getGateVerdict(id);
      if (!verdict) throw new CliError(`gate verdict not found: ${id}`, 2);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: verdict }));
      else {
        console.log(gateSummaryLine(verdict));
        for (const reason of verdict.reasons) console.log(`  [${reason.severity}] ${reason.code}: ${reason.message}`);
        for (const failure of verdict.behavioralFailures) console.log(`  FAIL ${failure.suiteId}/${failure.taskId}: ${failure.message}`);
        for (const item of verdict.unavailable) console.log(`  UNAVAILABLE ${item.taskId ?? "execution"} [${item.kind}]: ${item.message}`);
      }
      return verdict.verdict === "pass" ? 0 : verdict.verdict === "fail" ? 1 : 3;
    }
    throw new CliError("gate requires a subcommand: list, show", 2);
  } finally {
    store.close();
  }
}

async function triageCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "list";
  const store = await openStore(parsed.flags);
  try {
    if (action === "list") {
      const status = flag(parsed.flags, "status");
      const queue = await regressionTriageQueue(store, {
        ...(status ? { status: status as import("@kasitek/evals-contracts").RegressionRecord["status"] } : {}),
        limit: Number(flag(parsed.flags, "limit") ?? 200),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: queue }));
      else {
        console.log(`open=${queue.counts.open} confirmed=${queue.counts.confirmed} waived=${queue.counts.waived} resolved=${queue.counts.resolved}`);
        for (const item of queue.items) {
          console.log(`${item.regression.id}  ${item.regression.status.padEnd(9)}  ${item.regression.classification.padEnd(10)}  ${item.regression.taskId}  age=${item.ageDays}d${item.stale ? " STALE" : ""}${item.regression.owner ? `  owner=${item.regression.owner}` : ""}`);
        }
      }
      return 0;
    }
    if (action === "update") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("triage update requires <regressionId>", 2);
      const actionRaw = flag(parsed.flags, "action") ?? "note";
      if (!["open", "confirm", "resolve", "waive", "reopen", "note", "link_fix"].includes(actionRaw)) {
        throw new CliError("--action must be open, confirm, resolve, waive, reopen, note, or link_fix", 2);
      }
      const severity = flag(parsed.flags, "severity");
      const result = await triageRegression(store, id, {
        action: actionRaw as import("@kasitek/evals-contracts").RegressionTriageUpdate["action"],
        ...(flag(parsed.flags, "note") ? { note: flag(parsed.flags, "note")! } : {}),
        actor: flag(parsed.flags, "actor") ?? process.env.EVALS_ACTOR ?? "local-owner",
        ...(flag(parsed.flags, "owner") ? { owner: flag(parsed.flags, "owner")! } : {}),
        ...(severity ? { severity: severity as NonNullable<import("@kasitek/evals-contracts").RegressionTriageRecord["severity"]> } : {}),
        ...(flag(parsed.flags, "linked-fix") ? { linkedFixRunId: flag(parsed.flags, "linked-fix")! } : {}),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`${id} -> ${result.regression.status} (reopened ${result.triage.reopenedCount}x)`);
      return 0;
    }
    if (action === "open") {
      const id = parsed.positionals[1];
      if (!id) throw new CliError("triage open requires <regressionId>", 2);
      const result = await ensureRegressionTriage(store, id, {
        actor: flag(parsed.flags, "actor") ?? process.env.EVALS_ACTOR ?? "local-owner",
        ...(flag(parsed.flags, "note") ? { note: flag(parsed.flags, "note")! } : {}),
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`${id} triage record ready (${result.triage.history.length} event(s))`);
      return 0;
    }
    throw new CliError("triage requires a subcommand: list, update, open", 2);
  } finally {
    store.close();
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

const CLI_VERSION = "0.2.0";
const TELEMETRY_COMMANDS = new Set<string>(PRODUCT_TELEMETRY_PROPERTY_ALLOWLIST.command);
const TELEMETRY_ADAPTERS = new Set<string>(PRODUCT_TELEMETRY_PROPERTY_ALLOWLIST.adapter);

function createCliTelemetry(env: Record<string, string | undefined> = process.env): ProductTelemetryClient {
  return new ProductTelemetryClient({
    product: "evals-cli",
    version: CLI_VERSION,
    deployment: detectTelemetryDeployment(env, "local"),
    env,
    timeoutMs: 1_000,
  });
}

function telemetryCommandName(command: string): ProductTelemetryPropertyValue {
  return TELEMETRY_COMMANDS.has(command) ? command : "other";
}

function telemetryAdapterName(adapter: string | undefined): ProductTelemetryPropertyValue {
  return adapter && TELEMETRY_ADAPTERS.has(adapter) ? adapter : "other";
}

async function telemetryCommand(parsed: Parsed, telemetry: ProductTelemetryClient): Promise<number> {
  const action = parsed.positionals[0] ?? "status";
  if (action === "status") {
    const status = await telemetry.publicStatus();
    const statePath = telemetry.getStatePath();
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: true, data: { ...status, statePath } }));
    } else {
      const stateLabel = status.active
        ? "active"
        : status.enabled
          ? "enabled (inactive: no endpoint configured)"
          : `disabled (${status.reason ?? "opt-out"})`;
      console.log(`telemetry: ${stateLabel}`);
      console.log(`endpoint configured: ${status.endpointConfigured ? "yes" : "no"}`);
      console.log(`debug mode: ${status.debug ? "on" : "off"}`);
      console.log(`state: ${statePath}`);
      console.log(`docs: ${status.docsUrl}`);
    }
    return 0;
  }
  if (action === "on" || action === "off") {
    const nextEnabled = action === "on";
    await telemetry.setLocalEnabled(nextEnabled);
    const status = await telemetry.publicStatus();
    const statePath = telemetry.getStatePath();
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok: true, data: { ...status, statePath } }));
    } else if (nextEnabled) {
      console.log(`telemetry: local preference set to on (${statePath})`);
      if (!status.enabled) {
        console.log(`note: telemetry remains disabled by environment (${status.reason ?? "opt-out"})`);
      } else if (!status.endpointConfigured && !status.debug) {
        console.log("note: no ingestion endpoint configured; zero outbound requests will be sent");
      }
    } else {
      console.log(`telemetry: disabled (${statePath})`);
    }
    return 0;
  }
  throw new CliError(`unknown telemetry action: ${action} (expected status|on|off)`, 2);
}

async function runCommand(parsed: Parsed, telemetry: ProductTelemetryClient): Promise<number> {
  const runStartedAt = Date.now();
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
    let regressed = false;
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
        regressed = true;
        if (!jsonMode(parsed.flags)) console.error(`regressions: ${current.map((task) => task.taskId).join(", ")}`);
      }
    }
    const exitCode = result.summary.hardGateViolations === 0 && !regressed ? 0 : 1;
    const runProps: Partial<Record<ProductTelemetryPropertyKey, ProductTelemetryPropertyValue>> = {
      adapter: telemetryAdapterName(targetConfig.adapter),
      providerType: classifyProviderType((targetConfig as { provider?: string }).provider),
      modelFamily: classifyModelFamily((targetConfig as { model?: string }).model ?? runtime?.agent?.model),
      caseCountBucket: bucketCaseCount(result.summary.totalTasks),
      trialCountBucket: bucketTrialCount(result.summary.totalTrials),
      toolCountBucket: bucketToolCount(result.summary.toolCalls),
      repeatCountBucket: bucketRepeatCount(k),
      durationBucket: bucketDurationMs(Date.now() - runStartedAt),
      verdict: exitCode === 0 ? "passing" : "failing",
      success: exitCode === 0,
      usesGates: Boolean(has(parsed.flags, "fail-on-regression") || result.summary.hardGateViolations > 0),
      usesAtifV2: ["agent-server", "codex", "opencode"].includes(targetConfig.adapter),
      ciProvider: detectCiProvider(process.env),
      ...(result.summary.totalTokens !== undefined && Number.isFinite(result.summary.totalTokens)
        ? { totalTokens: result.summary.totalTokens }
        : {}),
      ...(result.summary.costUsd !== undefined && Number.isFinite(result.summary.costUsd)
        ? { costUsd: result.summary.costUsd }
        : {}),
    };
    await telemetry.emit("eval.run.completed", runProps);
    return exitCode;
  } catch (error) {
    await telemetry.emit("eval.run.completed", {
      adapter: telemetryAdapterName(targetConfig.adapter),
      durationBucket: bucketDurationMs(Date.now() - runStartedAt),
      verdict: "error",
      success: false,
      errorCode: "internal",
      errorStage: "adapter",
      ciProvider: detectCiProvider(process.env),
      ...sanitizeTelemetryError(error),
    });
    throw error;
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
    console.log(`\n${trial.taskId}#${trial.trial} ${trial.passed ? "PASS" : "FAIL"} status=${trial.status} score=${trial.score.toFixed(2)} time=${metrics.latencyMs}ms model=${metrics.modelCalls ?? "unknown"} tools=${metrics.toolCalls} tokens=${metrics.totalTokens ?? "unknown"} cost=${metrics.costUsd !== undefined ? `$${metrics.costUsd.toFixed(4)}` : "unknown"}`);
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

async function readEnrollmentTokenFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const token = Buffer.concat(chunks).toString("utf8").trim();
  if (!token) throw new CliError("enrollment token read from stdin is empty", 2);
  return token;
}

async function promptHiddenEnrollmentToken(): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new CliError("enrollment token required: pass --token-stdin or set EVALS_ENROLL_TOKEN", 2);
  }
  const stdin = process.stdin;
  const stderr = process.stderr;
  stderr.write("Enrollment token: ");
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode?.(true);
  stdin.resume();
  return await new Promise<string>((resolveToken, rejectToken) => {
    let value = "";
    const finish = (err?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      stderr.write("\n");
      if (err) rejectToken(err);
      else resolveToken(value.trim());
    };
    const onData = (buffer: Buffer | string) => {
      const text = buffer.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          finish(new CliError("enrollment cancelled", 130));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          if (!value.trim()) {
            finish(new CliError("enrollment token is empty", 2));
            return;
          }
          finish();
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function confirmEnrollmentPrompt(): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question("Proceed with enrollment? [y/N] ")).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

function scrubEnrollmentSecret(message: string, token: string): string {
  let text = String(message ?? "");
  if (token) text = text.split(token).join("[redacted]");
  return text.replace(/spe_[A-Za-z0-9._~-]+/g, "[redacted]");
}

async function pairingCommand(parsed: Parsed): Promise<number> {
  const action = parsed.positionals[0] ?? "status";
  const root = resolve(flag(parsed.flags, "data-dir") ?? process.env.EVALS_DATA_DIR ?? process.cwd());
  const server = await import("@kasitek/evals-server");
  let enrollmentToken = "";
  try {
    if (action === "init") {
      const issuer = flag(parsed.flags, "issuer");
      const workspaceId = flag(parsed.flags, "workspace");
      const permissions = flag(parsed.flags, "permissions");
      if (!issuer || !workspaceId || !permissions) {
        throw new CliError("pairing init requires --issuer URL --workspace ID --permissions read,run[,write,manage]", 2);
      }
      const ttlRaw = flag(parsed.flags, "ttl");
      const result = await server.createPairingCode(root, {
        issuer,
        workspaceId,
        permissions,
        ...(ttlRaw ? { ttlSeconds: Number(ttlRaw) } : {}),
        ...(flag(parsed.flags, "server-url") ? { serverUrl: flag(parsed.flags, "server-url") } : {}),
        ...(flag(parsed.flags, "server-name") ? { serverName: flag(parsed.flags, "server-name") } : {}),
      });
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: result }));
      } else {
        console.log(`pairing code: ${result.code}`);
        console.log(`expires: ${result.expiresAt}`);
        console.log(`server: ${result.serverName} (${result.serverId}) at ${result.serverUrl ?? flag(parsed.flags, "server-url") ?? "request URL"}`);
        console.log(`issuer: ${result.issuer}`);
        console.log(`workspace: ${result.workspaceId}`);
        console.log(`local permission ceiling: ${result.permissions.join(", ")}`);
        console.log("Enter this one-time code in Spectra while signed in to that workspace. It is shown once and expires.");
      }
      return 0;
    }
    if (action === "enroll") {
      const issuer = flag(parsed.flags, "issuer") ?? process.env.EVALS_ENROLL_ISSUER?.trim();
      if (!issuer) throw new CliError("pairing enroll requires --issuer URL", 2);
      const tokenStdin = has(parsed.flags, "token-stdin");
      const envToken = process.env.EVALS_ENROLL_TOKEN?.trim();
      enrollmentToken = tokenStdin
        ? await readEnrollmentTokenFromStdin()
        : envToken
          ? envToken
          : await promptHiddenEnrollmentToken();
      const status = await server.pairingStatus(root);
      const serverUrl = flag(parsed.flags, "server-url") ?? status.publicUrl ?? process.env.EVALS_PUBLIC_URL?.trim();
      if (!serverUrl) {
        throw new server.PairingError(400, "SERVER_URL_REQUIRED", "A reachable server URL is required (pass --server-url or set EVALS_PUBLIC_URL)");
      }
      const inspected = await server.inspectSpectraEnrollment({ issuer, token: enrollmentToken });
      const permissionsFlag = flag(parsed.flags, "permissions");
      const approvedPermissions = server.normalizePairingPermissions(permissionsFlag ?? inspected.requestedPermissions);
      const serverName = flag(parsed.flags, "name") ?? flag(parsed.flags, "server-name");
      if (!jsonMode(parsed.flags)) {
        console.log(`product: ${inspected.product}`);
        console.log(`workspace: ${inspected.workspaceName} (${inspected.workspaceId})`);
        if (inspected.name) console.log(`requested name: ${inspected.name}`);
        console.log(`requested permissions: ${inspected.requestedPermissions.join(", ")}`);
        console.log(`approved permissions: ${approvedPermissions.join(", ")}`);
        console.log(`server URL: ${serverUrl}`);
        console.log(`expires: ${inspected.expiresAt}`);
      }
      if (!has(parsed.flags, "yes")) {
        if (!process.stdin.isTTY) {
          throw new CliError("pairing enroll requires --yes in non-interactive mode", 2);
        }
        const confirmed = await confirmEnrollmentPrompt();
        if (!confirmed) {
          if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: false, error: { code: "ENROLLMENT_CANCELLED", message: "Enrollment cancelled" } }));
          else console.error("enrollment cancelled");
          return 1;
        }
      }
      const result = await server.enrollWithSpectra(root, {
        issuer,
        token: enrollmentToken,
        permissions: approvedPermissions,
        serverUrl,
        ...(serverName ? { serverName } : {}),
        serverVersion: server.SERVER_VERSION,
      });
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: result }));
      } else {
        console.log(`enrolled ${result.serverName} (${result.serverId}) for ${result.workspaceName} (${result.workspaceId})`);
        console.log(`status: ${result.status}`);
        console.log(`permissions: ${result.approvedPermissions.join(", ")}`);
        console.log(`server URL: ${result.serverUrl}`);
        console.log(`expires: ${result.expiresAt}`);
        console.log(`approve in Spectra: ${result.approvalUrl}`);
      }
      return 0;
    }
    if (action === "status" || action === "list") {
      const result = await server.pairingStatus(root);
      if (jsonMode(parsed.flags)) {
        console.log(JSON.stringify({ ok: true, data: result }));
      } else {
        console.log(`pairing ${result.enabled ? "enabled" : "not configured"}; server ${result.serverId ?? "uninitialized"} (${result.serverName})`);
        if (result.keyThumbprint) console.log(`server identity key thumbprint: ${result.keyThumbprint}`);
        console.log(`pending codes: ${result.pendingCodes.length}`);
        for (const entry of result.pendingCodes) {
          console.log(`  ${entry.id}  ${entry.usedAt ? "used" : entry.revokedAt ? "revoked" : "pending"}  expires ${entry.expiresAt}  workspace ${entry.workspaceId}  permissions ${entry.permissions.join(",")}`);
        }
        const pendingEnrollments = result.pendingEnrollments ?? [];
        if (pendingEnrollments.length > 0) {
          console.log(`pending enrollments: ${pendingEnrollments.length}`);
          for (const entry of pendingEnrollments) {
            console.log(`  ${entry.enrollmentId}  ${entry.consumedAt ? "consumed" : "awaiting_confirmation"}  expires ${entry.expiresAt}  workspace ${entry.workspaceId}  permissions ${entry.approvedPermissions.join(",")}`);
          }
        }
        console.log(`pairings: ${result.pairings.length}`);
        for (const entry of result.pairings) {
          console.log(`  ${entry.pairingId}  ${entry.status}  ${entry.email}  workspace ${entry.workspaceId}  permissions ${entry.permissions.join(",")}  issuer ${entry.issuer}`);
        }
      }
      return 0;
    }
    if (action === "revoke") {
      const pairingId = parsed.positionals[1];
      if (!pairingId) throw new CliError("pairing revoke requires <pairingId>", 2);
      const result = await server.revokeLocalPairing(root, {
        pairingId,
        ...(flag(parsed.flags, "reason") ? { reason: flag(parsed.flags, "reason") } : {}),
        actor: flag(parsed.flags, "actor") ?? "local-admin",
      });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`revoked pairing ${result.pairingId} at ${result.revokedAt}`);
      return 0;
    }
    if (action === "revoke-code") {
      const codeId = parsed.positionals[1];
      if (!codeId) throw new CliError("pairing revoke-code requires <codeId>", 2);
      const result = await server.revokePendingPairingCode(root, { codeId });
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else console.log(`revoked pairing code ${result.id}`);
      return 0;
    }
    if (action === "rotate-key" || action === "rotate-server-key") {
      const result = await server.rotateServerIdentityKey(root);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
      else {
        console.log(`rotated server identity key: ${result.previousKeyThumbprint} -> ${result.keyThumbprint}`);
        console.log("Paired Spectra sessions refresh this public key automatically on their next renewal.");
      }
      return 0;
    }
    throw new CliError("usage: evals pairing init|enroll|status|revoke|revoke-code|rotate-key", 2);
  } catch (error) {
    if (error instanceof Error && error.name === "PairingError") {
      const status = error as Error & { code?: string; statusCode?: number };
      const message = scrubEnrollmentSecret(error.message, enrollmentToken);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: false, error: { code: status.code ?? "PAIRING_ERROR", message } }));
      else console.error(message);
      return 1;
    }
    if (error instanceof Error && enrollmentToken) {
      error.message = scrubEnrollmentSecret(error.message, enrollmentToken);
    }
    throw error;
  }
}

async function serveCommand(parsed: Parsed): Promise<number> {
  const port = Number(flag(parsed.flags, "port") ?? process.env.EVALS_API_PORT ?? "4320");
  const host = flag(parsed.flags, "host") ?? "127.0.0.1";
  const root = resolve(flag(parsed.flags, "data-dir") ?? process.env.EVALS_DATA_DIR ?? process.cwd());
  if (flag(parsed.flags, "public-url")) process.env.EVALS_PUBLIC_URL = flag(parsed.flags, "public-url");
  const { startEvalsServer } = await import("@kasitek/evals-server");
  const server = await startEvalsServer({
    port,
    host,
    root,
    cliPath: fileURLToPath(import.meta.url),
  });
  const address = server.address();
  console.log(`evals serve: http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${typeof address === "object" && address ? address.port : port}`);
  console.log(`data: ${root}`);
  console.log("headless API only; connect a hosted frontend or use the REST API");
  console.log("pair a Spectra workspace with: evals pairing init --issuer <url> --workspace <id> --permissions read,run");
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

Start the headless API server:

\`\`\`bash
evals serve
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
    console.log("next: evals serve");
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
    const { diff, baselineView, candidateView } = diffTrialExecutions(baselineTrial, candidateTrial);
    const ok = diff.classification !== "behavioral_regression";
    if (jsonMode(parsed.flags)) {
      console.log(JSON.stringify({ ok, data: diff }));
    } else {
      console.log(`${diff.taskId}#${diff.trial}  ${diff.classification}`);
      console.log(`  steps ${signed(diff.stepDelta)}  tools ${signed(diff.toolCallDelta)}  errors ${signed(diff.toolErrorDelta)}  tokens ${signed(diff.tokenDelta)}  latency ${signed(diff.latencyDeltaMs)}ms  cost ${diff.costDeltaUsd >= 0 ? "+" : ""}$${diff.costDeltaUsd.toFixed(4)}`);
      if (diff.firstDivergence) console.log(`  first divergence: step ${diff.firstDivergence.step} · ${diff.firstDivergence.reason}`);
      console.log(`  sources: baseline ${baselineView.sourceFormat} (${baselineView.sourceKind})  candidate ${candidateView.sourceFormat} (${candidateView.sourceKind})`);
      for (const warning of diff.warnings ?? []) console.log(`  warning: ${warning}`);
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

async function resolveRunArg(store: EvalStore, target: string): Promise<import("@kasitek/evals-contracts").StoredRunRecord> {
  let run = await store.getRun(target);
  if (!run) {
    const info = await stat(target).catch(() => undefined);
    if (!info?.isDirectory()) throw new CliError(`unknown run or bundle: ${target}`, 2);
    run = await importBundle(store, target);
  }
  return run;
}

function scopeFromBaselineRecord(record: import("@kasitek/evals-contracts").BaselineRecord): import("@kasitek/evals-contracts").BaselineScope {
  if (!record.workspaceId || !record.subjectId || !record.axis || !record.fingerprint) {
    throw new CliError("baseline has no controlled scope metadata; resolve it from a controlled run first", 2);
  }
  return {
    workspaceId: record.workspaceId,
    subjectId: record.subjectId,
    axis: record.axis,
    suiteId: record.suiteId,
    fingerprint: record.fingerprint,
    ...(record.profileId ? { profileId: record.profileId } : {}),
  };
}

async function baselineCommand(parsed: Parsed): Promise<number> {
  const subcommand = parsed.positionals[0];
  const store = await openStore(parsed.flags);
  try {
    if (subcommand === "set") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("baseline set requires <runIdOrBundle>", 2);
      const run = await resolveRunArg(store, target);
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

    if (subcommand === "resolve") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError("baseline resolve requires <runIdOrBundle>", 2);
      const run = await resolveRunArg(store, target);
      if (!run.manifest.control) throw new CliError("run has no controlled manifest; re-run it with a plan or control manifest", 1);
      const resolution = await resolveBaselineForRun(store, run);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: resolution.status === "resolved", data: resolution }));
      else {
        console.log(`${resolution.status.toUpperCase()}  ${resolution.scopeKey}`);
        if (resolution.baseline) console.log(`  active baseline: ${resolution.baseline.label}  run=${resolution.baseline.runId}`);
        if (resolution.reason) console.log(`  ${resolution.reason}`);
        for (const suggestion of resolution.suggestions ?? []) console.log(`  suggestion: ${suggestion.runId}  ${suggestion.label ?? ""}`);
      }
      return resolution.status === "resolved" ? 0 : 3;
    }

    if (subcommand === "approve" || subcommand === "promote") {
      const target = parsed.positionals[1];
      if (!target) throw new CliError(`baseline ${subcommand} requires <runId>`, 2);
      const run = await resolveRunArg(store, target);
      if (!run.manifest.control) throw new CliError("run has no controlled manifest; cannot approve a controlled baseline", 1);
      const actor = flag(parsed.flags, "actor") ?? process.env.EVALS_ACTOR ?? "local-owner";
      const reason = flag(parsed.flags, "reason");
      if (!reason) throw new CliError(`baseline ${subcommand} requires --reason`, 2);
      const input = {
        runId: run.runId,
        actor,
        reason,
        ...(flag(parsed.flags, "label") ? { label: flag(parsed.flags, "label")! } : {}),
        ...(flag(parsed.flags, "note") ? { note: flag(parsed.flags, "note")! } : {}),
        ...(flag(parsed.flags, "expected-active") ? { expectedActiveId: flag(parsed.flags, "expected-active")! } : {}),
        ...(has(parsed.flags, "allow-failing-checks") ? { requirePassingChecks: false } : {}),
      };
      try {
        const result = subcommand === "approve" ? await approveBaselineForRun(store, input) : await promoteBaselineForRun(store, input);
        if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
        else {
          console.log(`baseline ${subcommand}d: ${result.baseline.label}`);
          printBaseline(result.baseline);
          console.log(`  event: ${result.event.action} by ${result.event.actor} — ${result.event.reason ?? ""}`);
        }
        return 0;
      } catch (error) {
        const code = (error as { code?: string }).code;
        const blockers = (error as { blockers?: string[] }).blockers ?? [];
        if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), code, blockers }));
        else {
          console.error(error instanceof Error ? error.message : String(error));
          for (const blocker of blockers) console.error(`  - ${blocker}`);
        }
        return code === "BASELINE_CONFLICT" ? 4 : 1;
      }
    }

    if (subcommand === "rollback") {
      const scopeKey = flag(parsed.flags, "scope-key");
      if (!scopeKey) throw new CliError("baseline rollback requires --scope-key", 2);
      const active = await store.getActiveBaseline(scopeKey);
      if (!active) throw new CliError(`no active baseline for scope: ${scopeKey}`, 1);
      const scope = scopeFromBaselineRecord(active);
      const actor = flag(parsed.flags, "actor") ?? process.env.EVALS_ACTOR ?? "local-owner";
      const reason = flag(parsed.flags, "reason");
      if (!reason) throw new CliError("baseline rollback requires --reason", 2);
      try {
        const result = await rollbackBaseline(store, {
          scope,
          actor,
          reason,
          ...(flag(parsed.flags, "to-baseline") ? { toBaselineId: flag(parsed.flags, "to-baseline")! } : {}),
          ...(flag(parsed.flags, "to-run") ? { toRunId: flag(parsed.flags, "to-run")! } : {}),
          ...(flag(parsed.flags, "expected-active") ? { expectedActiveId: flag(parsed.flags, "expected-active")! } : {}),
        });
        if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: result }));
        else {
          console.log(`rolled back baseline to: ${result.baseline.label}`);
          printBaseline(result.baseline);
        }
        return 0;
      } catch (error) {
        if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        else console.error(error instanceof Error ? error.message : String(error));
        return (error as { code?: string }).code === "BASELINE_CONFLICT" ? 4 : 1;
      }
    }

    if (subcommand === "history" && flag(parsed.flags, "scope-key")) {
      const history = await baselineHistory(store, flag(parsed.flags, "scope-key")!);
      if (jsonMode(parsed.flags)) console.log(JSON.stringify({ ok: true, data: history }));
      else {
        console.log(`scope ${history.scopeKey}`);
        console.log(`active: ${history.active ? `${history.active.label} (${history.active.runId})` : "none"}`);
        for (const event of history.events) console.log(`${event.createdAt}  ${event.action}  ${event.baselineId.slice(0, 8)}  run=${event.runId.slice(0, 8)}  ${event.actor}  ${event.reason ?? ""}`);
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
    throw new CliError("baseline requires a subcommand: set, resolve, approve, promote, rollback, show, history", 2);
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
  const telemetry = createCliTelemetry();
  if (parsed.command !== "telemetry" && !jsonMode(parsed.flags)) {
    await telemetry.maybePrintNotice();
  }
  const startedAt = Date.now();
  const skipCommandEmit = parsed.command === "telemetry" && parsed.positionals[0] === "off";
  const dispatch = async (): Promise<number> => {
    switch (parsed.command) {
      case "telemetry":
        return telemetryCommand(parsed, telemetry);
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
        return runCommand(parsed, telemetry);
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
      case "environment":
        return environmentCommand(parsed);
      case "workspace-connection":
        return workspaceConnectionCommand(parsed);
      case "plan":
        return planCommand(parsed);
      case "gate":
        return gateCommand(parsed);
      case "triage":
        return triageCommand(parsed);
      case "health":
        return healthCommand(parsed);
      case "pairing":
        return pairingCommand(parsed);
      case "serve":
        return serveCommand(parsed);
      case "init":
        return initCommand(parsed);
      case "prune":
        return pruneCommand(parsed);
      default:
        throw new CliError(`unknown command: ${parsed.command}\n${usage()}`, 2);
    }
  };
  try {
    const exitCode = await dispatch();
    if (!skipCommandEmit) {
      await telemetry.emit("cli.command", {
        command: telemetryCommandName(parsed.command),
        durationBucket: bucketDurationMs(Date.now() - startedAt),
        ciProvider: detectCiProvider(process.env),
        success: exitCode === 0,
        ...(exitCode !== 0 ? { errorCode: "unknown" } : {}),
      });
    }
    return exitCode;
  } catch (error) {
    if (!skipCommandEmit) {
      await telemetry.emit("cli.command", {
        command: telemetryCommandName(parsed.command),
        durationBucket: bucketDurationMs(Date.now() - startedAt),
        ciProvider: detectCiProvider(process.env),
        success: false,
        errorCode: error instanceof CliError ? "invalid_input" : "internal",
        errorStage: "unknown",
        ...sanitizeTelemetryError(error),
      });
    }
    throw error;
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
