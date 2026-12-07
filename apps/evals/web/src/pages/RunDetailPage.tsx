import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, CheckCircle2, Download, RefreshCw } from "lucide-react";
import type {
  EvalArtifactFile,
  EvalArtifactIndex,
  EvalComparison,
  EvalJobHistory,
  EvalRun,
  EvalRunDetail,
  EvalRunInsights,
  JudgeCalibration,
  ProductActivity,
} from "../../../shared/types";
import { ActivityPanel } from "../ActivityPanel";
import { Markdown } from "../Markdown";
import { api, errorMessage, formatDate, shortId } from "../api";
import { ConfirmDialog, EmptyState, ErrorBox, Loading, PageHeader, StatusBadge } from "../components";

type JobView = "summary" | "trials" | "compare" | "calibration" | "config" | "artifacts";
type TrialView = "trajectory" | "verifier" | "transcript" | "config" | "artifacts";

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
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function artifactTable(runId: string, files: EvalArtifactFile[]) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead><tr><th>File</th><th>Size</th><th>Download</th></tr></thead>
        <tbody>
          {files.map((file) => (
            <tr key={file.path}>
              <td className="mono">{file.path}</td>
              <td className="mono muted">{bytes(file.size)}</td>
              <td>
                <a
                  className="mono-link"
                  href={`/api/eval-runs/${encodeURIComponent(runId)}/artifacts/file?path=${encodeURIComponent(file.path)}`}
                >
                  <Download size={13} /> Download
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function RunDetailPage() {
  const { id = "" } = useParams();
  const [run, setRun] = useState<EvalRunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [baselineBusy, setBaselineBusy] = useState(false);
  const [baselineError, setBaselineError] = useState<string | null>(null);
  const [runs, setRuns] = useState<EvalRun[]>([]);
  const [baselineId, setBaselineId] = useState("");
  const [comparison, setComparison] = useState<EvalComparison | null>(null);
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [calibration, setCalibration] = useState<JudgeCalibration | null>(null);
  const [calibrationError, setCalibrationError] = useState<string | null>(null);
  const [insights, setInsights] = useState<EvalRunInsights | null>(null);
  const [history, setHistory] = useState<EvalJobHistory | null>(null);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<EvalArtifactIndex | null>(null);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [artifactBusy, setArtifactBusy] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [trajectoryTurn, setTrajectoryTurn] = useState(0);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [caseBusy, setCaseBusy] = useState(false);
  const [caseError, setCaseError] = useState<string | null>(null);
  const [savedCase, setSavedCase] = useState<{ datasetId: string; caseKey: string } | null>(null);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [view, setView] = useState<JobView>("summary");
  const [attemptView, setAttemptView] = useState<TrialView>("trajectory");
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api<{ run: EvalRunDetail }>(`/api/eval-runs/${encodeURIComponent(id)}`)
      .then((value) => {
        if (cancelled) return;
        setRun(value.run);
        setError(null);
        setSelected((current) => {
          if (current && value.run.attempts.some((attempt) => attempt.id === current)) return current;
          return value.run.attempts.find((attempt) =>
            attempt.grades.some((grade) => !grade.passed))?.id
            ?? value.run.attempts[0]?.id
            ?? null;
        });
      })
      .catch((value) => { if (!cancelled) setError(errorMessage(value)); });
    return () => { cancelled = true; };
  }, [id, refresh]);

  useEffect(() => {
    if (!run || (run.status !== "pending" && run.status !== "running")) return;
    const timer = setTimeout(() => setRefresh((value) => value + 1), 2_000);
    return () => clearTimeout(timer);
  }, [run]);

  useEffect(() => {
    let cancelled = false;
    api<{ runs: EvalRun[] }>("/api/eval-runs")
      .then((value) => {
        if (cancelled) return;
        const candidates = value.runs.filter((item) =>
          item.id !== id && item.status === "completed");
        setRuns(candidates);
        setBaselineId((current) =>
          candidates.some((item) => item.id === current) ? current : candidates[0]?.id ?? "");
      })
      .catch(() => { if (!cancelled) setRuns([]); });
    return () => { cancelled = true; };
  }, [id, refresh]);

  useEffect(() => {
    let cancelled = false;
    api<{ calibration: JudgeCalibration }>(`/api/eval-runs/${encodeURIComponent(id)}/calibration`)
      .then((value) => { if (!cancelled) { setCalibration(value.calibration); setCalibrationError(null); } })
      .catch((value) => { if (!cancelled) setCalibrationError(errorMessage(value)); });
    return () => { cancelled = true; };
  }, [id, refresh]);

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([
      api<{ insights: EvalRunInsights }>(`/api/eval-runs/${encodeURIComponent(id)}/insights`),
      api<{ history: EvalJobHistory }>(`/api/eval-runs/${encodeURIComponent(id)}/history?limit=10`),
    ]).then(([insightResult, historyResult]) => {
      if (cancelled) return;
      if (insightResult.status === "fulfilled") {
        setInsights(insightResult.value.insights);
        setInsightsError(null);
      } else {
        setInsightsError(errorMessage(insightResult.reason));
      }
      if (historyResult.status === "fulfilled") {
        setHistory(historyResult.value.history);
        setHistoryError(null);
      } else {
        setHistoryError(errorMessage(historyResult.reason));
      }
    });
    return () => { cancelled = true; };
  }, [id, refresh]);

  useEffect(() => {
    let cancelled = false;
    api<{ artifacts: EvalArtifactIndex }>(`/api/eval-runs/${encodeURIComponent(id)}/artifacts`)
      .then((value) => { if (!cancelled) { setArtifacts(value.artifacts); setArtifactsError(null); } })
      .catch((value) => { if (!cancelled) setArtifactsError(errorMessage(value)); });
    return () => { cancelled = true; };
  }, [id, refresh]);

  const attempt = useMemo(
    () => run?.attempts.find((item) => item.id === selected) ?? null,
    [run, selected],
  );
  const visibleAttempts = useMemo(
    () => (run?.attempts ?? []).filter((item) =>
      !failuresOnly || item.status === "failed" || item.grades.some((grade) => !grade.passed)),
    [run, failuresOnly],
  );
  const traceTurns = attempt?.trace?.turns ?? [];
  const activeTrajectoryTurn = Math.min(trajectoryTurn, Math.max(0, traceTurns.length - 1));
  useEffect(() => {
    setTrajectoryTurn(Math.max(0, (attempt?.trace?.turns?.length ?? 1) - 1));
  }, [attempt?.id, attempt?.trace?.turns?.length]);
  const activity = useMemo((): ProductActivity | null => {
    const turn = traceTurns[Math.min(activeTrajectoryTurn, Math.max(0, traceTurns.length - 1))];
    return turn
      ? {
          task: turn.task as unknown as ProductActivity["task"],
          operations: turn.operations as unknown as ProductActivity["operations"],
          events: turn.events as unknown as ProductActivity["events"],
          operationsNextCursor: null,
          eventsNextCursor: null,
        }
      : null;
  }, [traceTurns, activeTrajectoryTurn]);
  const artifactGroups = useMemo(() => {
    const groups = new Map<string, EvalArtifactFile[]>();
    for (const file of artifacts?.files ?? []) {
      const group = file.path.includes("/") ? file.path.split("/")[0]! : "";
      groups.set(group, [...(groups.get(group) ?? []), file]);
    }
    return [...groups.entries()].sort(([left], [right]) =>
      left === "" ? -1 : right === "" ? 1 : left.localeCompare(right));
  }, [artifacts]);
  const trialArtifactPrefix = useMemo(() => {
    if (!attempt) return null;
    return artifactGroups.find(([group]) =>
      group.startsWith(`${attempt.caseKey}__`) &&
      group.endsWith(`attempt-${attempt.attempt}`))?.[0] ?? null;
  }, [artifactGroups, attempt]);
  const trialArtifacts = useMemo(() => {
    if (!trialArtifactPrefix) return [];
    return (artifacts?.files ?? []).filter((file) =>
      file.path.startsWith(`${trialArtifactPrefix}/artifacts/`));
  }, [artifacts, trialArtifactPrefix]);

  async function markBaseline() {
    if (!run || baselineBusy) return;
    setBaselineBusy(true);
    setBaselineError(null);
    try {
      await api(`/api/eval-runs/${encodeURIComponent(run.id)}/baseline`, { method: "POST" });
      setRefresh((value) => value + 1);
    } catch (value) {
      setBaselineError(errorMessage(value));
    } finally {
      setBaselineBusy(false);
    }
  }

  async function review(gradeId: string, agrees: boolean) {
    if (reviewing) return;
    setReviewing(gradeId);
    setCalibrationError(null);
    try {
      await api(`/api/eval-grades/${encodeURIComponent(gradeId)}/review`, {
        method: "POST",
        body: JSON.stringify({ agrees }),
      });
      setRefresh((value) => value + 1);
    } catch (value) {
      setCalibrationError(errorMessage(value));
    } finally {
      setReviewing(null);
    }
  }

  async function saveCase() {
    if (!attempt || caseBusy) return;
    setCaseBusy(true);
    setCaseError(null);
    setSavedCase(null);
    try {
      const value = await api<{ dataset: { id: string }; case: { key: string } }>(
        `/api/eval-runs/${encodeURIComponent(id)}/attempts/${encodeURIComponent(attempt.id)}/case`,
        { method: "POST" },
      );
      setSavedCase({ datasetId: value.dataset.id, caseKey: value.case.key });
    } catch (value) {
      setCaseError(errorMessage(value));
    } finally {
      setCaseBusy(false);
    }
  }

  async function compare() {
    if (!baselineId || comparing) return;
    setComparing(true);
    setCompareError(null);
    try {
      const result = await api<{ comparison: EvalComparison }>(
        `/api/eval-runs/${encodeURIComponent(id)}/compare?baseline=${encodeURIComponent(baselineId)}`,
      );
      setComparison(result.comparison);
    } catch (value) {
      setCompareError(errorMessage(value));
    } finally {
      setComparing(false);
    }
  }

  async function cancelJob() {
    if (!run || cancelBusy) return;
    setCancelBusy(true);
    setCancelError(null);
    try {
      await api(`/api/eval-runs/${encodeURIComponent(run.id)}/cancel`, { method: "POST" });
      setCancelOpen(false);
      setRefresh((value) => value + 1);
    } catch (value) {
      setCancelError(errorMessage(value));
    } finally {
      setCancelBusy(false);
    }
  }

  async function generateArtifacts() {
    if (artifactBusy || !run) return;
    setArtifactBusy(true);
    setArtifactsError(null);
    try {
      const value = await api<{ artifacts: EvalArtifactIndex }>(
        `/api/eval-runs/${encodeURIComponent(run.id)}/artifacts`,
        { method: "POST" },
      );
      setArtifacts(value.artifacts);
    } catch (value) {
      setArtifactsError(errorMessage(value));
    } finally {
      setArtifactBusy(false);
    }
  }

  if (error) return <ErrorBox message={error} />;
  if (!run) return <Loading label="Loading job" />;

  const summary = run.summary;
  const agent = run.manifest.agent as Record<string, unknown> | undefined;
  const environment = run.manifest.environment as Record<string, unknown> | undefined;
  const agentName = typeof agent?.name === "string" && agent.name.trim()
    ? agent.name
    : shortId(run.agentRefId);
  const calibrationAvailable = Boolean(calibration?.judgeGrades.length);
  const compareAvailable = runs.length > 0;
  const activeView: JobView =
    (view === "compare" && !compareAvailable) ||
    (view === "calibration" && !calibrationAvailable)
      ? "summary"
      : view;
  const jobConfig = {
    schemaVersion: "kasitek-eval-job-config.v1",
    runId: run.id,
    batchId: run.batchId,
    datasetVersionId: run.datasetVersionId,
    agent: run.manifest.agent,
    judgeModel: run.judgeModel,
    k: run.k,
    createdAt: run.createdAt,
  };
  const jobLock = {
    schemaVersion: "kasitek-eval-job-lock.v1",
    runId: run.id,
    batchId: run.batchId,
    datasetVersionId: run.datasetVersionId,
    sandboxId: run.sandboxId,
    agentRefId: run.agentRefId,
    environment: run.manifest.environment,
    agent: run.manifest.agent,
    judgeModel: run.judgeModel,
    k: run.k,
    status: run.status,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
  };
  const trialConfig = attempt ? {
    schemaVersion: "kasitek-eval-trial-config.v1",
    runId: run.id,
    attemptId: attempt.id,
    attempt: attempt.attempt,
    case: {
      key: attempt.caseKey,
      name: attempt.caseName,
      turns: attempt.turns,
      graders: attempt.graders,
      tags: attempt.tags,
      severity: attempt.severity,
    },
    agent: run.manifest.agent,
    environment: run.manifest.environment,
    judgeModel: run.judgeModel,
    k: run.k,
  } : null;

  return (
    <>
      <PageHeader
        eyebrow="Evaluation job"
        title={`Job ${shortId(run.id)}`}
        description={[
          `${summary.cases} ${summary.cases === 1 ? "case" : "cases"}`,
          `k=${run.k}`,
          String(environment?.kind ?? "environment"),
          `agent ${agentName}`,
          `judge ${run.judgeModel ?? "deterministic only"}`,
          formatDate(run.createdAt),
        ].join(" · ")}
        actions={
          <>
            <Link className="button ghost" to="/runs"><ArrowLeft size={15} /> Jobs</Link>
            {(run.status === "pending" || run.status === "running") && (
              <button className="button ghost destructive" onClick={() => setCancelOpen(true)} disabled={cancelBusy}>
                Cancel run
              </button>
            )}
            <button className="button ghost" onClick={markBaseline} disabled={baselineBusy || run.baseline}>
              <CheckCircle2 size={15} /> {run.baseline ? "Baseline" : baselineBusy ? "Saving…" : "Mark baseline"}
            </button>
            <StatusBadge status={run.status} />
          </>
        }
      />
      {baselineError && <ErrorBox message={baselineError} />}
      {run.error && <ErrorBox message={run.error} />}

      <section className="run-summary" aria-label="Job summary">
        <div className="run-metric">
          <span className="run-metric-label">Trials</span>
          <strong className="run-metric-value">{summary.attempts}</strong>
          <span className="run-metric-hint">{summary.cases} cases</span>
        </div>
        <div className="run-metric">
          <span className="run-metric-label">Pass rate</span>
          <strong className="run-metric-value">{percent(summary.passRate)}</strong>
          <span className="run-metric-hint">
            {insights?.outcomes.passRateInterval
              ? `95% CI ${interval(insights.outcomes.passRateInterval)}`
              : `${summary.passed}/${summary.graded} graded`}
          </span>
        </div>
        {run.k > 1 && (
          <div className="run-metric">
            <span className="run-metric-label">pass@k</span>
            <strong className="run-metric-value">{percent(summary.passAtK)}</strong>
            <span className="run-metric-hint">One trial passes</span>
          </div>
        )}
        {run.k > 1 && (
          <div className="run-metric">
            <span className="run-metric-label">pass^k</span>
            <strong className="run-metric-value">{percent(summary.passPowerK)}</strong>
            <span className="run-metric-hint">Every trial passes</span>
          </div>
        )}
        <div className="run-metric">
          <span className="run-metric-label">Latency</span>
          <strong className="run-metric-value">{duration(summary.latencyP50)}</strong>
          <span className="run-metric-hint">p95 {duration(summary.latencyP95)}</span>
        </div>
        <div className="run-metric">
          <span className="run-metric-label">Tokens</span>
          <strong className="run-metric-value">{summary.tokens.toLocaleString()}</strong>
          <span className="run-metric-hint">All trials</span>
        </div>
      </section>

      <div className="tabs run-tabs" role="tablist" aria-label="Job views">
        <button type="button" role="tab" aria-selected={activeView === "summary"} className={`tab${activeView === "summary" ? " active" : ""}`} onClick={() => setView("summary")}>
          Summary
        </button>
        <button type="button" role="tab" aria-selected={activeView === "trials"} className={`tab${activeView === "trials" ? " active" : ""}`} onClick={() => setView("trials")}>
          Trials <span className="tab-count">{summary.attempts}</span>
        </button>
        {compareAvailable && (
          <button type="button" role="tab" aria-selected={activeView === "compare"} className={`tab${activeView === "compare" ? " active" : ""}`} onClick={() => setView("compare")}>
            Compare
          </button>
        )}
        {calibrationAvailable && (
          <button type="button" role="tab" aria-selected={activeView === "calibration"} className={`tab${activeView === "calibration" ? " active" : ""}`} onClick={() => setView("calibration")}>
            Calibration <span className="tab-count">{calibration!.reviewed}/{calibration!.judgeGrades.length}</span>
          </button>
        )}
        <button type="button" role="tab" aria-selected={activeView === "config"} className={`tab${activeView === "config" ? " active" : ""}`} onClick={() => setView("config")}>
          Config
        </button>
        <button type="button" role="tab" aria-selected={activeView === "artifacts"} className={`tab${activeView === "artifacts" ? " active" : ""}`} onClick={() => setView("artifacts")}>
          Artifacts {artifacts?.files.length ? <span className="tab-count">{artifacts.files.length}</span> : null}
        </button>
      </div>

      {activeView === "summary" && (
        <>
          {insightsError && <ErrorBox message={insightsError} />}
          {!insights ? (
            insightsError ? null : <Loading label="Loading summary" />
          ) : (
            <>
              <section className="panel">
                <div className="panel-head">
                  <h2>Cases</h2>
                  <span className="muted small">{insights.outcomes.casesPassed}/{insights.outcomes.casesTotal} passed every trial</span>
                </div>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Case</th><th>Severity</th><th>Trials</th><th>Passed</th><th>Pass rate</th><th>pass@k</th><th>pass^k</th><th>Avg score</th><th>Latency</th><th>Tokens</th><th>Turns</th><th>Tools</th></tr></thead>
                    <tbody>
                      {insights.cases.map((item) => (
                        <tr key={item.caseKey}>
                          <td><span>{item.caseName}</span><div className="muted small mono">{item.caseKey}</div></td>
                          <td>{item.severity}</td>
                          <td className="mono">{item.attempts}</td>
                          <td className="mono">{item.passed}/{item.graded}</td>
                          <td className="mono">{percent(item.passRate)}</td>
                          <td className="mono">{item.passAtK == null ? "—" : item.passAtK ? "yes" : "no"}</td>
                          <td className="mono">{item.passPowerK == null ? "—" : item.passPowerK ? "yes" : "no"}</td>
                          <td className="mono">{item.averageScore == null ? "—" : item.averageScore.toFixed(2)}</td>
                          <td className="mono">{duration(item.averageLatencyMs)}</td>
                          <td className="mono">{item.tokens.toLocaleString()}</td>
                          <td className="mono">{item.turns}</td>
                          <td className="mono">{item.toolCalls}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="panel">
                <div className="panel-head"><h2>Verifiers</h2></div>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Criterion</th><th>Type</th><th>Passed</th><th>Failed</th><th>Avg score</th><th>Example failure</th></tr></thead>
                    <tbody>
                      {insights.graders.map((item) => (
                        <tr key={`${item.graderType}:${item.criterion}`}>
                          <td className="mono">{item.criterion}</td>
                          <td>{item.graderType}</td>
                          <td className="mono">{item.passed}</td>
                          <td className="mono">{item.failed}</td>
                          <td className="mono">{item.averageScore == null ? "—" : item.averageScore.toFixed(2)}</td>
                          <td className="muted">{item.representativeFailure ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="panel">
                <div className="panel-head"><h2>Tools</h2></div>
                {insights.tools.length === 0 ? <p className="muted small">No tool calls.</p> : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th>Tool</th><th>Calls</th><th>Failed</th></tr></thead>
                      <tbody>
                        {insights.tools.map((item) => (
                          <tr key={item.name}>
                            <td className="mono">{item.name}</td>
                            <td className="mono">{item.calls}</td>
                            <td className="mono">{item.failed}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="panel">
                <div className="panel-head">
                  <h2>Failures</h2>
                  <span className="muted small">{insights.failures.length} failed grades</span>
                </div>
                {insights.failures.length === 0 ? <p className="muted small">No failed grades.</p> : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th>Case</th><th>Try</th><th>Criterion</th><th>Score</th><th>Rationale</th><th>Evidence</th></tr></thead>
                      <tbody>
                        {insights.failures.map((failure) => (
                          <tr key={`${failure.attemptId}:${failure.criterion}`}>
                            <td><span>{failure.caseName}</span><div className="muted small mono">{failure.caseKey}</div></td>
                            <td className="mono">{failure.attempt}</td>
                            <td className="mono">{failure.criterion}</td>
                            <td className="mono">{failure.score == null ? "—" : failure.score.toFixed(2)}</td>
                            <td className="muted">{failure.rationale ?? "—"}</td>
                            <td><code className="small">{JSON.stringify(failure.evidence)}</code></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="panel">
                <div className="panel-head">
                  <h2>History</h2>
                  {history && <span className="muted small">{history.total} jobs for this dataset and agent</span>}
                </div>
                {historyError && <ErrorBox message={historyError} />}
                {!history ? <Loading label="Loading history" /> : history.jobs.length === 0 ? (
                  <p className="muted small">No job history.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th>Job</th><th>Status</th><th>k</th><th>Cases</th><th>Trials</th><th>Pass rate</th><th>pass^k</th><th>Created</th></tr></thead>
                      <tbody>
                        {history.jobs.map((item) => (
                          <tr key={item.runId}>
                            <td><Link className="mono-link" to={`/runs/${item.runId}`}>{shortId(item.runId)}</Link></td>
                            <td><StatusBadge status={item.status} /></td>
                            <td className="mono">{item.k}</td>
                            <td className="mono">{item.cases}</td>
                            <td className="mono">{item.attempts}</td>
                            <td className="mono">{percent(item.passRate)}</td>
                            <td className="mono">{percent(item.passPowerK)}</td>
                            <td className="muted">{formatDate(item.createdAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </>
      )}

      {activeView === "trials" && (
        <>
          {run.attempts.length !== 1 && (
            <section className="panel">
              <div className="panel-head">
                <h2>Trials</h2>
                <button className={`button ghost${failuresOnly ? " active" : ""}`} onClick={() => setFailuresOnly((value) => !value)}>
                  Failures only
                </button>
              </div>
              {visibleAttempts.length === 0 ? <EmptyState title={failuresOnly ? "No failing trials" : "No trials yet"} /> : (
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Case</th><th>Try</th><th>State</th><th>Latency</th><th>Tokens</th><th>Verifier</th><th>Error</th></tr></thead>
                    <tbody>
                      {visibleAttempts.map((item) => {
                        const passed = item.grades.filter((grade) => grade.passed).length;
                        return (
                          <tr
                            key={item.id}
                            className={item.id === selected ? "selected" : undefined}
                            onClick={() => setSelected(item.id)}
                            style={{ cursor: "pointer" }}
                          >
                            <td>
                              <span>{item.caseName}</span>
                              <div className="muted small mono">{item.caseKey}</div>
                            </td>
                            <td className="mono">{item.attempt}</td>
                            <td><StatusBadge status={item.status} /></td>
                            <td className="mono">{duration(item.latencyMs)}</td>
                            <td className="mono">{item.tokens == null ? "—" : item.tokens.toLocaleString()}</td>
                            <td className="mono">{item.grades.length ? `${passed}/${item.grades.length}` : "—"}</td>
                            <td className="muted small">{item.error ?? ""}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {attempt ? (
            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>{attempt.caseName}</h2>
                  <p className="muted">Trial {attempt.attempt} · {attempt.state ?? attempt.status} · {duration(attempt.latencyMs)} · {attempt.tokens == null ? "—" : `${attempt.tokens.toLocaleString()} tokens`}</p>
                </div>
                <div className="button-row">
                  <button className="button ghost" onClick={saveCase} disabled={caseBusy}>
                    {caseBusy ? "Saving…" : "Save as case"}
                  </button>
                  <StatusBadge status={attempt.status} />
                </div>
              </div>
              {caseError && <ErrorBox message={caseError} />}
              {savedCase && (
                <p className="muted small">
                  Saved <Link to={`/datasets/${savedCase.datasetId}`}>{savedCase.caseKey}</Link> in a new dataset version.
                </p>
              )}
              {attempt.error && <ErrorBox message={attempt.error} />}

              <div className="tabs attempt-tabs" role="tablist" aria-label="Trial views">
                <button type="button" role="tab" aria-selected={attemptView === "trajectory"} className={`tab${attemptView === "trajectory" ? " active" : ""}`} onClick={() => setAttemptView("trajectory")}>
                  Trajectory
                </button>
                <button type="button" role="tab" aria-selected={attemptView === "verifier"} className={`tab${attemptView === "verifier" ? " active" : ""}`} onClick={() => setAttemptView("verifier")}>
                  Verifier <span className="tab-count">{attempt.grades.length}</span>
                </button>
                <button type="button" role="tab" aria-selected={attemptView === "transcript"} className={`tab${attemptView === "transcript" ? " active" : ""}`} onClick={() => setAttemptView("transcript")}>
                  Transcript
                </button>
                <button type="button" role="tab" aria-selected={attemptView === "config"} className={`tab${attemptView === "config" ? " active" : ""}`} onClick={() => setAttemptView("config")}>
                  Config
                </button>
                <button type="button" role="tab" aria-selected={attemptView === "artifacts"} className={`tab${attemptView === "artifacts" ? " active" : ""}`} onClick={() => setAttemptView("artifacts")}>
                  Artifacts {trialArtifacts.length > 0 ? <span className="tab-count">{trialArtifacts.length}</span> : null}
                </button>
              </div>

              {attemptView === "trajectory" && (
                <div className="attempt-tab-content">
                  {traceTurns.length > 1 && (
                    <div className="trajectory-turns" role="tablist" aria-label="Trajectory turns">
                      {traceTurns.map((_turn, index) => (
                        <button
                          key={index}
                          type="button"
                          className={`button ghost${index === activeTrajectoryTurn ? " active" : ""}`}
                          onClick={() => setTrajectoryTurn(index)}
                        >
                          Turn {index + 1}
                        </button>
                      ))}
                    </div>
                  )}
                  <ActivityPanel
                    activity={activity}
                    error={null}
                    live={false}
                    emptyText="No trajectory recorded for this trial."
                  />
                </div>
              )}

              {attemptView === "verifier" && (
                attempt.grades.length === 0 ? <EmptyState title="No verifier grades" /> : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th>Criterion</th><th>Result</th><th>Score</th><th>Rationale</th><th>Evidence</th><th>Review</th></tr></thead>
                      <tbody>
                        {attempt.grades.map((grade) => (
                          <tr key={grade.id}>
                            <td className="mono">{grade.criterion}</td>
                            <td><StatusBadge status={grade.passed ? "passed" : "failed"} /></td>
                            <td className="mono">{grade.score == null ? "—" : grade.score.toFixed(2)}</td>
                            <td className="muted">{grade.rationale ?? "—"}</td>
                            <td><code className="small">{JSON.stringify(grade.evidence)}</code></td>
                            <td>
                              {grade.graderType !== "judge" ? <span className="muted">—</span> : grade.review ? (
                                <span className={`badge ${grade.review.agrees ? "passed" : "failed"}`}>
                                  {grade.review.agrees ? "agrees" : "disagrees"}
                                </span>
                              ) : (
                                <div className="button-row">
                                  <button className="button ghost" onClick={() => void review(grade.id, true)} disabled={reviewing === grade.id}>Agree</button>
                                  <button className="button ghost destructive" onClick={() => void review(grade.id, false)} disabled={reviewing === grade.id}>Disagree</button>
                                </div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}

              {attemptView === "transcript" && (
                <div className="chat-thread attempt-transcript">
                  {attempt.transcript.map((message) => (
                    <div className={`message ${message.role}`} key={message.id}>
                      {message.role === "assistant" ? <Markdown text={message.text} /> : message.text}
                    </div>
                  ))}
                </div>
              )}

              {attemptView === "artifacts" && (
                <div className="attempt-tab-content">
                  {trialArtifacts.length === 0 ? (
                    <EmptyState
                      title="No trial artifacts"
                      description="Artifacts appear after the environment exports files for this trial."
                    />
                  ) : (
                    artifactTable(run.id, trialArtifacts)
                  )}
                </div>
              )}

              {attemptView === "config" && trialConfig && (
                <>
                  <div className="meta-grid">
                    <div className="meta-card"><span>Case</span><strong>{attempt.caseKey}</strong></div>
                    <div className="meta-card"><span>Attempt</span><strong>{attempt.attempt}</strong></div>
                    <div className="meta-card"><span>Agent</span><strong>{agentName}</strong></div>
                    <div className="meta-card"><span>Judge</span><strong>{run.judgeModel ?? "deterministic only"}</strong></div>
                  </div>
                  <p className="muted small" style={{ marginTop: 16 }}>Input turns</p>
                  <ol className="trial-turns">
                    {attempt.turns.map((turn, index) => <li key={index}>{turn}</li>)}
                  </ol>
                  <details className="advanced-config">
                    <summary>trial config.json</summary>
                    <pre className="code-block">{JSON.stringify(trialConfig, null, 2)}</pre>
                  </details>
                </>
              )}
            </section>
          ) : (
            <section className="panel"><EmptyState title="No trials yet" /></section>
          )}
        </>
      )}

      {activeView === "compare" && (
        <section className="panel">
          <div className="panel-head">
            <h2>Compare</h2>
            {comparison && (
              <span className="muted small">
                {comparison.regressed} regressed · {comparison.fixed} fixed · {comparison.unchanged} unchanged
              </span>
            )}
          </div>
          <div className="compare-controls">
            <label className="field">
              <span className="field-label">Baseline</span>
              <select className="select" value={baselineId} onChange={(event) => { setBaselineId(event.target.value); setComparison(null); }}>
                {runs.map((item) => <option key={item.id} value={item.id}>{shortId(item.id)} · {formatDate(item.createdAt)}</option>)}
              </select>
            </label>
            <label className="field">
              <span className="field-label">&nbsp;</span>
              <button className="button" onClick={compare} disabled={!baselineId || comparing}>
                {comparing ? "Comparing…" : "Compare"}
              </button>
            </label>
          </div>
          {runs.length === 0 && <p className="muted small">No completed jobs to compare.</p>}
          {compareError && <ErrorBox message={compareError} />}
          {comparison && (
            <div className="table-wrap" style={{ marginTop: 12 }}>
              <table className="table">
                <thead><tr><th>Case</th><th>Baseline</th><th>Candidate</th><th>Judge Δ</th><th>Status</th></tr></thead>
                <tbody>
                  {comparison.cases.map((item) => (
                    <tr key={item.caseKey}>
                      <td><span>{item.caseName}</span><div className="muted small mono">{item.caseKey}</div></td>
                      <td>{item.baseline}</td>
                      <td>{item.candidate}</td>
                      <td className="mono">{item.judgeDelta == null ? "—" : `${item.judgeDelta >= 0 ? "+" : ""}${item.judgeDelta.toFixed(2)}`}</td>
                      <td>
                        <span className={`badge ${item.status === "fixed" ? "passed" : item.status === "regressed" ? "failed" : item.status === "new" ? "running" : "neutral"}`}>
                          {item.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {activeView === "calibration" && calibrationAvailable && calibration && (
        <section className="panel">
          <div className="panel-head">
            <div><h2>Calibration</h2><p className="muted">Human agreement with judge verdicts.</p></div>
            <span className="muted small">
              {calibration.reviewed}/{calibration.judgeGrades.length} reviewed · {percent(calibration.agreement)} agreement
            </span>
          </div>
          {calibrationError && <ErrorBox message={calibrationError} />}
          <p className="muted small">Review judge verdicts in a trial's Verifier tab.</p>
        </section>
      )}

      {activeView === "config" && (
        <section className="panel">
          <div className="panel-head">
            <div><h2>Config</h2><p className="muted">Resolved job configuration and lock.</p></div>
            <span className="muted small mono">{run.batchId}</span>
          </div>
          <div className="meta-grid">
            <div className="meta-card"><span>Dataset version</span><strong>{run.datasetVersionId}</strong></div>
            <div className="meta-card"><span>Agent</span><strong>{agentName}</strong></div>
            <div className="meta-card"><span>Agent ref</span><strong>{run.agentRefId}</strong></div>
            <div className="meta-card"><span>Environment</span><strong>{String(environment?.kind ?? "—")}</strong></div>
            <div className="meta-card"><span>Judge</span><strong>{run.judgeModel ?? "deterministic only"}</strong></div>
            <div className="meta-card"><span>k</span><strong>{run.k}</strong></div>
            <div className="meta-card"><span>Created</span><strong>{formatDate(run.createdAt)}</strong></div>
            <div className="meta-card"><span>Status</span><strong>{run.status}</strong></div>
          </div>
          <details className="advanced-config">
            <summary>config.json</summary>
            <pre className="code-block">{JSON.stringify(jobConfig, null, 2)}</pre>
          </details>
          <details className="advanced-config">
            <summary>lock.json</summary>
            <pre className="code-block">{JSON.stringify(jobLock, null, 2)}</pre>
          </details>
        </section>
      )}

      {cancelOpen && (
        <ConfirmDialog
          title="Cancel job?"
          description="Pending trials will be skipped and partial artifacts will be exported."
          confirmLabel="Cancel job"
          busy={cancelBusy}
          busyLabel="Cancelling…"
          error={cancelError}
          onConfirm={cancelJob}
          onCancel={() => setCancelOpen(false)}
        />
      )}

      {activeView === "artifacts" && (
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Artifacts</h2>
              <p className="muted">
                {artifacts?.generatedAt
                  ? `Generated ${formatDate(artifacts.generatedAt)}`
                  : "Job bundle and collected agent files."}
              </p>
            </div>
            <button
              className="button"
              onClick={generateArtifacts}
              disabled={artifactBusy || run.status === "pending" || run.status === "running"}
            >
              <RefreshCw size={15} /> {artifactBusy ? "Generating…" : artifacts?.files.length ? "Regenerate" : "Generate"}
            </button>
          </div>
          {artifactsError && <ErrorBox message={artifactsError} />}
          {(run.status === "pending" || run.status === "running") && (
            <p className="muted small">Artifacts are generated when the job completes.</p>
          )}
          {!artifacts ? <Loading label="Loading artifacts" /> : artifacts.files.length === 0 ? (
            <EmptyState
              title="No artifacts yet"
              description="Generate the job bundle with trajectories, verifier evidence and metrics."
              action={<button className="button" onClick={generateArtifacts} disabled={artifactBusy || run.status === "pending" || run.status === "running"}>{artifactBusy ? "Generating…" : "Generate artifacts"}</button>}
            />
          ) : (
            <>
              <p className="muted small mono artifact-path">{artifacts.directory}</p>
              <p className="muted small">Job: {artifacts.jobName}</p>
              {artifactGroups.map(([group, files]) => group === "" ? (
                <div key="root" style={{ marginTop: 12 }}>{artifactTable(run.id, files)}</div>
              ) : (
                <details className="advanced-config" key={group}>
                  <summary>{group} · {files.length} files</summary>
                  {artifactTable(run.id, files)}
                </details>
              ))}
            </>
          )}
        </section>
      )}
    </>
  );
}
