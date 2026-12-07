import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Pool } from "pg";
import type { EvalsConfig } from "./config.js";
import { jobName, trialName } from "./eval-artifact-names.js";
import { attemptIsGraded, attemptPassed } from "./eval-attempt.js";
import { readStagedArtifacts } from "./eval-artifact-collector.js";
import { getJobHistory, type EvalJobHistory } from "./eval-history.js";
import { buildRunInsights, traceTurns, type EvalAttemptRecord } from "./eval-insights.js";
import {
  getDatasetVersion,
  getJudgeCalibration,
  getRunDetail,
  type EvalCase,
  type EvalDataset,
  type EvalDatasetVersion,
  type EvalRunDetail,
} from "./eval-store.js";
import type { EvalRunSummary } from "./eval-summary.js";

export interface EvalArtifactFile {
  path: string;
  size: number;
}

export interface EvalArtifactIndex {
  runId: string;
  jobName: string;
  directory: string;
  generatedAt: string | null;
  files: EvalArtifactFile[];
}

export interface EvalArtifactContent {
  content: Buffer;
  contentType: string;
}

interface DatasetSnapshot {
  dataset: EvalDataset;
  version: EvalDatasetVersion;
  cases: EvalCase[];
}

interface CalibrationSnapshot {
  judgeGrades: Array<{
    gradeId: string;
    passed: boolean;
    score: number | null;
    review: { reviewer: string; agrees: boolean; note: string | null; createdAt: string } | null;
  }>;
  reviewed: number;
  agreed: number;
  agreement: number | null;
}

interface JobIdentity {
  detail: EvalRunDetail;
  snapshot: DatasetSnapshot;
  jobName: string;
  directory: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const writing = new Set<string>();

function safeRunId(runId: string): string {
  if (!UUID.test(runId)) throw new Error("Invalid run id");
  return runId;
}

async function identity(
  config: EvalsConfig,
  pool: Pool,
  runId: string,
): Promise<JobIdentity | null> {
  const id = safeRunId(runId);
  const detail = await getRunDetail(pool, id);
  if (!detail) return null;
  const snapshot = await getDatasetVersion(pool, detail.datasetVersionId);
  if (!snapshot) return null;
  const name = jobName(snapshot.dataset.name, detail.manifest, detail.id);
  return {
    detail,
    snapshot,
    jobName: name,
    directory: join(config.jobDir, name),
  };
}

function percent(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${Math.round(value * 100)}%`
    : "—";
}

function interval(value: { low: number; high: number } | null | undefined): string {
  return value
    ? `${Math.round(value.low * 100)}%–${Math.round(value.high * 100)}%`
    : "—";
}

function duration(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value < 1_000) return `${Math.round(value)}ms`;
  return `${(value / 1_000).toFixed(1)}s`;
}

function score(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "—";
}

function md(value: unknown): string {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function table(headers: string[], rows: Array<Array<unknown>>): string {
  if (!rows.length) return "_No rows._";
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(md).join(" | ")} |`),
  ].join("\n");
}

function quote(text: string): string {
  return text.split("\n").map((line) => `> ${line}`).join("\n");
}

function csv(value: unknown): string {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function average(values: number[]): number | null {
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
}

function attemptScores(attempt: EvalAttemptRecord): number[] {
  return attempt.grades
    .map((grade) => grade.score)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}

function failedCriteria(attempt: EvalAttemptRecord): string {
  return attempt.grades.filter((grade) => !grade.passed).map((grade) => grade.criterion).join("; ");
}

function trialDirectories(detail: EvalRunDetail): Map<string, string> {
  return new Map(detail.attempts.map((attempt) => [
    attempt.id,
    trialName(attempt.caseKey, detail.manifest, attempt.attempt),
  ]));
}

function trialResult(detail: EvalRunDetail, attempt: EvalAttemptRecord, name: string): Record<string, unknown> {
  return {
    schemaVersion: "kasitek-eval-trial-result.v1",
    trialName: name,
    runId: detail.id,
    attemptId: attempt.id,
    caseKey: attempt.caseKey,
    caseName: attempt.caseName,
    attempt: attempt.attempt,
    status: attempt.status,
    state: attempt.state,
    passed: attemptPassed(attempt),
    score: average(attemptScores(attempt)),
    grades: {
      passed: attempt.grades.filter((grade) => grade.passed).length,
      total: attempt.grades.length,
    },
    latencyMs: attempt.latencyMs,
    tokens: attempt.tokens,
    error: attempt.error,
    startedAt: attempt.startedAt,
    completedAt: attempt.completedAt,
  };
}

function renderTranscript(attempt: EvalAttemptRecord, name: string): string {
  return [
    `# Transcript — ${attempt.caseKey} · attempt ${attempt.attempt}`,
    "",
    `- Trial: \`${name}\``,
    `- Attempt: \`${attempt.id}\``,
    `- Status: ${attempt.status}`,
    `- State: ${attempt.state ?? "—"}`,
    `- Latency: ${duration(attempt.latencyMs)}`,
    `- Tokens: ${attempt.tokens ?? "—"}`,
    ...(attempt.error ? [`- Error: ${attempt.error}`] : []),
    "",
    "## Conversation",
    "",
    ...attempt.transcript.flatMap((message) => {
      const role = String(message.role ?? "unknown");
      const text = String(message.text ?? "");
      return [`**${role}**`, "", quote(text), ""];
    }),
    "## Verifier",
    "",
    table(
      ["Criterion", "Type", "Result", "Score", "Rationale"],
      attempt.grades.map((grade) => [
        grade.criterion,
        grade.graderType,
        grade.passed ? "pass" : "fail",
        grade.score == null ? "—" : grade.score.toFixed(2),
        grade.rationale ?? "—",
      ]),
    ),
    "",
    ...attempt.grades.flatMap((grade) => [
      `### ${grade.criterion}`,
      "",
      "```json",
      JSON.stringify(grade.evidence, null, 2),
      "```",
      "",
    ]),
  ].join("\n");
}

function renderTrajectory(attempt: EvalAttemptRecord, name: string): string {
  const turns = traceTurns(attempt);
  return [
    `# Trajectory — ${attempt.caseKey} · attempt ${attempt.attempt}`,
    "",
    `- Trial: \`${name}\``,
    `- Attempt: \`${attempt.id}\``,
    `- Status: ${attempt.status}`,
    `- Latency: ${duration(attempt.latencyMs)}`,
    `- Tokens: ${attempt.tokens ?? "—"}`,
    ...(attempt.error ? [`- Error: ${attempt.error}`] : []),
    "",
    ...turns.flatMap((turn, turnIndex) => {
      const task = turn.task ?? {};
      return [
        `## Turn ${turnIndex + 1}`,
        "",
        `- Task: \`${String(task.id ?? "—")}\``,
        `- State: ${String(task.state ?? "—")}`,
        `- Elapsed: ${duration(typeof task.elapsedMs === "number" ? task.elapsedMs : null)}`,
        `- Model calls: ${String(task.modelCalls ?? "—")}`,
        `- Tool calls: ${String(task.toolCalls ?? "—")}`,
        `- Tokens: ${String(task.tokensUsed ?? "—")}`,
        "",
        "### Operations",
        "",
        table(
          ["Time", "Kind", "Name", "State", "Duration", "Tokens"],
          turn.operations.map((operation) => [
            operation.startedAt == null ? "—" : String(operation.startedAt),
            operation.kind ?? "—",
            operation.label && operation.label !== operation.name
              ? `${String(operation.label)} · ${String(operation.name)}`
              : operation.name ?? "—",
            operation.state ?? "—",
            duration(typeof operation.durationMs === "number" ? operation.durationMs : null),
            operation.accountedTokens ?? "",
          ]),
        ),
        "",
        "### Events",
        "",
        ...(turn.events.length
          ? turn.events.flatMap((event, eventIndex) => {
              const payload = JSON.stringify(event.payload ?? {}, null, 2);
              return [
                `#### ${eventIndex + 1}. ${String(event.kind ?? "event")}`,
                "",
                `- Sequence: ${String(event.sequence ?? "—")}`,
                `- Time: ${String(event.createdAt ?? "—")}`,
                "",
                "```json",
                payload.length > 4_000 ? `${payload.slice(0, 4_000)}\n…` : payload,
                "```",
                "",
              ];
            })
          : ["_No events recorded._", ""]),
      ];
    }),
  ].join("\n");
}

function renderSummary(
  detail: EvalRunDetail,
  identityValue: JobIdentity,
  summary: EvalRunSummary,
  calibration: CalibrationSnapshot,
  history: EvalJobHistory,
  files: Array<{ path: string; size: number | null }>,
): string {
  const insights = buildRunInsights(detail);
  const agent = detail.manifest.agent as Record<string, unknown> | undefined;
  const environment = detail.manifest.environment as Record<string, unknown> | undefined;
  const names = trialDirectories(detail);
  return [
    `# Job ${detail.id.slice(0, 8)}`,
    "",
    `Generated ${new Date().toISOString()}`,
    "",
    "## Job",
    "",
    table(
      ["Field", "Value"],
      [
        ["Job", detail.id],
        ["Job directory", identityValue.jobName],
        ["Batch", detail.batchId],
        ["Dataset", `${identityValue.snapshot.dataset.name} v${identityValue.snapshot.version.version}`],
        ["Dataset version", identityValue.snapshot.version.id],
        ["Agent", agent?.name ?? detail.agentRefId],
        ["Agent ref", detail.agentRefId],
        ["Agent version", agent?.productVersionId ?? "—"],
        ["Environment", environment?.kind ?? "—"],
        ["Judge model", detail.judgeModel ?? "deterministic only"],
        ["Status", detail.status],
        ["k", detail.k],
        ["Created", detail.createdAt],
        ["Started", detail.startedAt ?? "—"],
        ["Completed", detail.completedAt ?? "—"],
        ["Error", detail.error ?? "—"],
      ],
    ),
    "",
    "## Results",
    "",
    table(
      ["Metric", "Value"],
      [
        ["Cases", summary.cases],
        ["Trials", summary.attempts],
        ["Graded trials", summary.graded],
        ["Passed trials", summary.passed],
        ["Pass rate", percent(summary.passRate)],
        ["Pass rate 95% CI", interval(insights.outcomes.passRateInterval)],
        ["pass@k", percent(summary.passAtK)],
        ["pass^k", percent(summary.passPowerK)],
        ["Cases passed on every trial", `${insights.outcomes.casesPassed}/${insights.outcomes.casesTotal}`],
        ["Average verifier score", score(insights.outcomes.averageScore)],
        ["Latency p50", duration(summary.latencyP50)],
        ["Latency p95", duration(summary.latencyP95)],
        ["Tokens", summary.tokens],
        ["Turns", insights.totals.turns],
        ["Tool calls", insights.totals.toolCalls],
        ["Model calls", insights.totals.modelCalls],
        ["Failed operations", insights.totals.failedOperations],
        ["Events", insights.totals.events],
      ],
    ),
    "",
    "## Cases",
    "",
    table(
      ["Case", "Severity", "Tags", "Trials", "Passed", "Pass rate", "Avg score", "Latency", "Tokens", "Turns", "Tools"],
      insights.cases.map((item) => [
        item.caseKey,
        item.severity,
        item.tags.join(", "),
        item.attempts,
        `${item.passed}/${item.graded}`,
        percent(item.passRate),
        score(item.averageScore),
        duration(item.averageLatencyMs),
        item.tokens,
        item.turns,
        item.toolCalls,
      ]),
    ),
    "",
    "## Verifiers",
    "",
    table(
      ["Criterion", "Type", "Passed", "Failed", "Avg score", "Representative failure"],
      insights.graders.map((item) => [
        item.criterion,
        item.graderType,
        item.passed,
        item.failed,
        score(item.averageScore),
        item.representativeFailure ?? "—",
      ]),
    ),
    "",
    "## Tools",
    "",
    table(
      ["Tool", "Calls", "Failed"],
      insights.tools.map((item) => [item.name, item.calls, item.failed]),
    ),
    "",
    "## Failures",
    "",
    ...(insights.failures.length
      ? insights.failures.flatMap((failure) => [
          `### ${failure.caseKey} · attempt ${failure.attempt} · ${failure.criterion}`,
          "",
          `- Verifier: ${failure.graderType}`,
          `- Score: ${failure.score == null ? "—" : failure.score.toFixed(2)}`,
          `- Rationale: ${failure.rationale ?? "—"}`,
          "",
          "```json",
          JSON.stringify(failure.evidence, null, 2),
          "```",
          "",
        ])
      : ["No failed grades.", ""]),
    "## Calibration",
    "",
    ...(calibration.judgeGrades.length
      ? [
          `${calibration.reviewed}/${calibration.judgeGrades.length} judge grades reviewed · ${percent(calibration.agreement)} agreement.`,
          "",
        ]
      : ["No judge grades in this job.", ""]),
    "## History",
    "",
    table(
      ["Job", "Created", "Status", "k", "Pass rate", "pass^k"],
      history.jobs.map((item) => [
        item.runId,
        item.createdAt,
        item.status,
        item.k,
        percent(item.passRate),
        percent(item.passPowerK),
      ]),
    ),
    "",
    `Total jobs for this dataset and agent: ${history.total}.`,
    "",
    "## Trials",
    "",
    table(
      ["Trial", "Case", "Attempt", "Status", "Passed", "Score", "Latency", "Tokens"],
      detail.attempts.map((attempt) => [
        names.get(attempt.id) ?? "",
        attempt.caseKey,
        attempt.attempt,
        attempt.status,
        attemptIsGraded(attempt) ? (attemptPassed(attempt) ? "yes" : "no") : "—",
        score(average(attemptScores(attempt))),
        duration(attempt.latencyMs),
        attempt.tokens ?? 0,
      ]),
    ),
    "",
    "## Files",
    "",
    table(
      ["File", "Bytes"],
      files.map((file) => [file.path, file.size == null ? "—" : file.size]),
    ),
    "",
    "Start with this summary, then read each trial's agent/transcript.md and agent/trajectory.md.",
    "",
  ].join("\n");
}

function trialsCsv(detail: EvalRunDetail, names: Map<string, string>, job: string): string {
  const header = [
    "job_name",
    "trial_name",
    "run_id",
    "case_key",
    "case_name",
    "attempt",
    "status",
    "passed",
    "score",
    "grades_passed",
    "grades_total",
    "latency_ms",
    "tokens",
    "turns",
    "tool_calls",
    "failed_criteria",
    "error",
  ];
  const rows = detail.attempts.map((attempt) => {
    const turns = traceTurns(attempt);
    const toolCalls = turns.reduce((total, turn) => total + turn.operations.filter((operation) =>
      String(operation.kind ?? "").toLowerCase() === "tool").length, 0);
    return [
      job,
      names.get(attempt.id) ?? "",
      detail.id,
      attempt.caseKey,
      attempt.caseName,
      attempt.attempt,
      attempt.status,
      attemptIsGraded(attempt) ? attemptPassed(attempt) : "",
      average(attemptScores(attempt)),
      attempt.grades.filter((grade) => grade.passed).length,
      attempt.grades.length,
      attempt.latencyMs ?? "",
      attempt.tokens ?? "",
      turns.length,
      toolCalls,
      failedCriteria(attempt),
      attempt.error ?? "",
    ];
  });
  return [header, ...rows].map((row) => row.map(csv).join(",")).join("\n") + "\n";
}

async function walk(root: string, current = root): Promise<EvalArtifactFile[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: EvalArtifactFile[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const absolute = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walk(root, absolute));
      continue;
    }
    if (!entry.isFile()) continue;
    const info = await stat(absolute);
    files.push({
      path: relative(root, absolute).split(sep).join("/"),
      size: info.size,
    });
  }
  return files;
}

async function indexDirectory(identityValue: JobIdentity): Promise<EvalArtifactIndex> {
  let generatedAt: string | null = null;
  try {
    generatedAt = (await stat(identityValue.directory)).mtime.toISOString();
  } catch {
    return {
      runId: identityValue.detail.id,
      jobName: identityValue.jobName,
      directory: identityValue.directory,
      generatedAt: null,
      files: [],
    };
  }
  return {
    runId: identityValue.detail.id,
    jobName: identityValue.jobName,
    directory: identityValue.directory,
    generatedAt,
    files: await walk(identityValue.directory),
  };
}

export async function listRunArtifacts(
  config: EvalsConfig,
  pool: Pool,
  runId: string,
): Promise<EvalArtifactIndex | null> {
  const identityValue = await identity(config, pool, runId);
  if (!identityValue) return null;
  return indexDirectory(identityValue);
}

export async function writeRunArtifacts(
  config: EvalsConfig,
  pool: Pool,
  runId: string,
): Promise<EvalArtifactIndex | null> {
  const id = safeRunId(runId);
  if (writing.has(id)) throw new Error("Job generation already in progress");
  writing.add(id);
  try {
    const identityValue = await identity(config, pool, id);
    if (!identityValue) return null;
    const { detail, snapshot, jobName: name, directory } = identityValue;
    const calibration = await getJudgeCalibration(pool, id);
    const history = await getJobHistory(pool, id) ?? { total: 0, jobs: [] };
    const insights = buildRunInsights(detail);
    const summary = insights.summary;
    const generatedAt = new Date().toISOString();
    const names = trialDirectories(detail);
    const files = new Map<string, string | Buffer>();

    for (const attempt of detail.attempts) {
      const trial = names.get(attempt.id)!;
      const base = trial;
      const evalCase = snapshot.cases.find((item) => item.id === attempt.caseId) ?? null;
      files.set(`${base}/config.json`, JSON.stringify({
        schemaVersion: "kasitek-eval-trial-config.v1",
        trialName: trial,
        runId: detail.id,
        attemptId: attempt.id,
        attempt: attempt.attempt,
        case: evalCase,
        agent: detail.manifest.agent,
        environment: detail.manifest.environment,
        judgeModel: detail.judgeModel,
        k: detail.k,
      }, null, 2));
      files.set(`${base}/result.json`, JSON.stringify(
        trialResult(detail, attempt, trial),
        null,
        2,
      ));
      files.set(`${base}/agent/trajectory.json`, JSON.stringify({
        schemaVersion: "kasitek-eval-trajectory.v1",
        runId: detail.id,
        attemptId: attempt.id,
        trialName: trial,
        caseKey: attempt.caseKey,
        caseName: attempt.caseName,
        attempt: attempt.attempt,
        status: attempt.status,
        state: attempt.state,
        latencyMs: attempt.latencyMs,
        tokens: attempt.tokens,
        error: attempt.error,
        turns: traceTurns(attempt),
      }, null, 2));
      files.set(`${base}/agent/transcript.md`, renderTranscript(attempt, trial));
      files.set(`${base}/agent/trajectory.md`, renderTrajectory(attempt, trial));
      files.set(`${base}/verifier/grades.json`, JSON.stringify({
        schemaVersion: "kasitek-eval-verifier.v1",
        trialName: trial,
        attemptId: attempt.id,
        passed: attemptPassed(attempt),
        score: average(attemptScores(attempt)),
        grades: attempt.grades,
      }, null, 2));
      files.set(`${base}/verifier/reward.txt`, `${attemptPassed(attempt) ? 1 : 0}\n`);
      const staged = await readStagedArtifacts(config, attempt.id);
      if (staged) {
        for (const file of staged.files) {
          files.set(`${base}/artifacts/${file.path}`, file.content);
        }
        files.set(`${base}/artifacts/manifest.json`, JSON.stringify(staged.manifest, null, 2));
        if (staged.nativeExport) {
          files.set(`${base}/agent/native-export.json`, staged.nativeExport);
        }
      } else {
        files.set(`${base}/artifacts/manifest.json`, JSON.stringify({
          schemaVersion: "kasitek-eval-artifacts.v1",
          trialName: trial,
          status: "not_configured",
          entries: [],
          note: "Artifact collection was not recorded for this job.",
        }, null, 2));
      }
    }

    files.set("config.json", JSON.stringify({
      schemaVersion: "kasitek-eval-job-config.v1",
      runId: detail.id,
      batchId: detail.batchId,
      datasetVersionId: detail.datasetVersionId,
      dataset: {
        id: snapshot.dataset.id,
        name: snapshot.dataset.name,
        product: snapshot.dataset.product,
        version: snapshot.version.version,
      },
      agent: detail.manifest.agent,
      judgeModel: detail.judgeModel,
      k: detail.k,
      createdAt: detail.createdAt,
    }, null, 2));
    files.set("lock.json", JSON.stringify({
      schemaVersion: "kasitek-eval-job-lock.v1",
      runId: detail.id,
      batchId: detail.batchId,
      datasetVersionId: detail.datasetVersionId,
      sandboxId: detail.sandboxId,
      agentRefId: detail.agentRefId,
      environment: detail.manifest.environment,
      agent: detail.manifest.agent,
      judgeModel: detail.judgeModel,
      k: detail.k,
      status: detail.status,
      createdAt: detail.createdAt,
      startedAt: detail.startedAt,
      completedAt: detail.completedAt,
      artifactSchemaVersion: "kasitek-eval-job.v1",
    }, null, 2));
    files.set("dataset.json", JSON.stringify({
      schemaVersion: "kasitek-eval-dataset.v1",
      dataset: snapshot.dataset,
      version: snapshot.version,
      cases: snapshot.cases,
    }, null, 2));
    files.set("metrics.json", JSON.stringify({
      schemaVersion: "kasitek-eval-metrics.v1",
      generatedAt,
      ...insights,
    }, null, 2));
    if (calibration.judgeGrades.length) {
      files.set("calibration.json", JSON.stringify({
        schemaVersion: "kasitek-eval-calibration.v1",
        ...calibration,
      }, null, 2));
    }
    files.set("history.json", JSON.stringify({
      schemaVersion: "kasitek-eval-history.v1",
      generatedAt,
      ...history,
    }, null, 2));
    files.set("result.json", JSON.stringify({
      schemaVersion: "kasitek-eval-job-result.v1",
      generatedAt,
      run: {
        id: detail.id,
        batchId: detail.batchId,
        datasetVersionId: detail.datasetVersionId,
        sandboxId: detail.sandboxId,
        agentRefId: detail.agentRefId,
        k: detail.k,
        status: detail.status,
        manifest: detail.manifest,
        judgeModel: detail.judgeModel,
        createdAt: detail.createdAt,
        startedAt: detail.startedAt,
        completedAt: detail.completedAt,
        error: detail.error,
      },
      summary,
      outcomes: insights.outcomes,
      totals: insights.totals,
      cases: insights.cases,
      trials: detail.attempts.map((attempt) => ({
        trialName: names.get(attempt.id),
        caseKey: attempt.caseKey,
        caseName: attempt.caseName,
        attempt: attempt.attempt,
        status: attempt.status,
        passed: attemptPassed(attempt),
        score: average(attemptScores(attempt)),
        latencyMs: attempt.latencyMs,
        tokens: attempt.tokens,
        error: attempt.error,
      })),
      failures: insights.failures,
      calibration: {
        reviewed: calibration.reviewed,
        agreed: calibration.agreed,
        agreement: calibration.agreement,
        judgeGrades: calibration.judgeGrades.length,
      },
      history: {
        total: history.total,
        jobs: history.jobs,
      },
    }, null, 2));
    files.set("trials.csv", trialsCsv(detail, names, name));

    const topLevel = [...files.entries()]
      .filter(([path]) => !path.includes("/"))
      .map(([path, content]) => ({
        path,
        size: (typeof content === "string"
          ? Buffer.byteLength(content, "utf8")
          : content.byteLength) as number | null,
      }));
    topLevel.push({ path: "summary.md", size: null });
    topLevel.sort((left, right) => left.path.localeCompare(right.path));
    files.set("summary.md", renderSummary(
      detail,
      identityValue,
      summary,
      calibration,
      history,
      topLevel,
    ));

    const temporary = `${directory}.tmp-${process.pid}-${Date.now()}`;
    await mkdir(config.jobDir, { recursive: true, mode: 0o700 });
    await rm(temporary, { recursive: true, force: true });
    try {
      for (const [path, content] of files) {
        if (path.startsWith("/") || path.split("/").includes("..")) {
          throw new Error(`Invalid artifact path: ${path}`);
        }
        const target = join(temporary, path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        if (typeof content === "string") await writeFile(target, content, "utf8");
        else await writeFile(target, content);
      }
      await rm(directory, { recursive: true, force: true });
      await rename(temporary, directory);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    return indexDirectory(identityValue);
  } finally {
    writing.delete(id);
  }
}

export async function readRunArtifact(
  config: EvalsConfig,
  pool: Pool,
  runId: string,
  path: string,
): Promise<EvalArtifactContent | null> {
  if (!path || path.includes("\0")) return null;
  const identityValue = await identity(config, pool, runId);
  if (!identityValue) return null;
  const root = identityValue.directory;
  const target = resolve(root, path);
  const relativePath = relative(root, target);
  if (!relativePath || relativePath.startsWith("..") || relativePath.includes("\0")) {
    return null;
  }
  try {
    const linkInfo = await lstat(target);
    if (linkInfo.isSymbolicLink()) return null;
    const rootReal = await realpath(root);
    const targetReal = await realpath(target);
    const realRelative = relative(rootReal, targetReal);
    if (!realRelative || realRelative.startsWith("..")) return null;
    const info = await stat(targetReal);
    if (!info.isFile()) return null;
    const extension = targetReal.slice(targetReal.lastIndexOf(".")).toLowerCase();
    const contentType =
      extension === ".json" ? "application/json; charset=utf-8"
        : extension === ".md" ? "text/markdown; charset=utf-8"
          : extension === ".csv" ? "text/csv; charset=utf-8"
            : extension === ".txt" ? "text/plain; charset=utf-8"
              : "application/octet-stream";
    return { content: await readFile(targetReal), contentType };
  } catch {
    return null;
  }
}

export function artifactDownloadName(path: string): string {
  return basename(path).replace(/["\r\n]/g, "");
}
