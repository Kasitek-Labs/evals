import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { FlaskConical, Plus, X } from "lucide-react";
import type { EvalAgent, EvalDataset, EvalRun, JudgeModel } from "../../../shared/types";
import { api, errorMessage, formatDate, shortId } from "../api";
import { EmptyState, ErrorBox, Loading, PageHeader, StatCard, StatusBadge } from "../components";

const defaultJudge = "deepseek/deepseek-v4.1-flash-1017";

export default function RunsPage() {
  const navigate = useNavigate();
  const [runs, setRuns] = useState<EvalRun[] | null>(null);
  const [datasets, setDatasets] = useState<EvalDataset[]>([]);
  const [agents, setAgents] = useState<EvalAgent[]>([]);
  const [judgeModels, setJudgeModels] = useState<JudgeModel[]>([
    { id: defaultJudge, name: "DeepSeek V4.1 Flash 1017", contextLength: null, promptPrice: null, completionPrice: null },
  ]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [form, setForm] = useState({
    datasetVersionId: "",
    agentRefIds: [] as string[],
    k: 1,
    judgeModel: defaultJudge,
  });
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api<{ runs: EvalRun[] }>("/api/eval-runs"),
      api<{ datasets: EvalDataset[] }>("/api/eval-datasets"),
      api<{ agents: EvalAgent[] }>("/api/eval-agents"),
      api<{ models: JudgeModel[]; defaultModel: string }>("/api/judge-models").catch(() => null),
    ])
      .then(([runValue, datasetValue, agentValue, judgeValue]) => {
        if (cancelled) return;
        setRuns(runValue.runs);
        setDatasets(datasetValue.datasets);
        setAgents(agentValue.agents);
        if (judgeValue?.models.length) setJudgeModels(judgeValue.models);
        setError(null);
      })
      .catch((value) => { if (!cancelled) setError(errorMessage(value)); });
    return () => { cancelled = true; };
  }, [refresh]);

  useEffect(() => {
    if (!runs?.some((run) => run.status === "pending" || run.status === "running")) return;
    const timer = setTimeout(() => setRefresh((value) => value + 1), 2_500);
    return () => clearTimeout(timer);
  }, [runs]);

  const versions = datasets.flatMap((dataset) =>
    dataset.latestVersionId
      ? [{
          id: dataset.latestVersionId,
          label: `${dataset.name} · v${dataset.latestVersion ?? "?"}`,
        }]
      : []);
  const grouped = useMemo(() => {
    const groups = new Map<string, { name: string; agents: EvalAgent[] }>();
    for (const agent of agents) {
      const group = groups.get(agent.environmentId) ?? { name: agent.environmentName, agents: [] };
      group.agents.push(agent);
      groups.set(agent.environmentId, group);
    }
    return [...groups.values()];
  }, [agents]);

  function openCreate() {
    setForm({
      datasetVersionId: versions[0]?.id ?? "",
      agentRefIds: [],
      k: 1,
      judgeModel: defaultJudge,
    });
    setFormError(null);
    setOpen(true);
  }

  function toggleAgent(agentRefId: string) {
    setForm((current) => ({
      ...current,
      agentRefIds: current.agentRefIds.includes(agentRefId)
        ? current.agentRefIds.filter((id) => id !== agentRefId)
        : [...current.agentRefIds, agentRefId],
    }));
  }

  async function start(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !form.datasetVersionId || !form.agentRefIds.length) return;
    setBusy(true);
    setFormError(null);
    try {
      const result = await api<{ batchId: string; runs: EvalRun[] }>("/api/eval-runs", {
        method: "POST",
        body: JSON.stringify({
          datasetVersionId: form.datasetVersionId,
          agentRefIds: form.agentRefIds,
          k: form.k,
          judgeModel: form.judgeModel,
        }),
      });
      setOpen(false);
      setRefresh((value) => value + 1);
      if (result.runs.length === 1) navigate(`/runs/${result.runs[0]!.id}`);
    } catch (value) {
      setFormError(errorMessage(value));
    } finally {
      setBusy(false);
    }
  }

  if (error) return <ErrorBox message={error} />;
  if (!runs) return <Loading label="Loading jobs" />;

  return (
    <>
      <PageHeader
        eyebrow="Evaluation"
        title="Jobs"
        description="Evaluation jobs against sandbox and API agents."
        actions={<button className="button" onClick={openCreate} disabled={!versions.length}><Plus size={15} /> New run</button>}
      />
      <section className="stat-grid">
        <StatCard label="Jobs" value={runs.length} hint={`${runs.filter((run) => run.status === "running").length} running`} icon={<FlaskConical size={16} />} />
        <StatCard label="Baselines" value={runs.filter((run) => run.baseline).length} hint="Comparison anchors" icon={<FlaskConical size={16} />} />
      </section>
      {runs.length === 0 ? (
        <section className="panel"><EmptyState title="No jobs yet" /></section>
      ) : (
        <section className="panel">
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Job</th><th>Batch</th><th>Agent</th><th>Dataset</th><th>k</th><th>Status</th><th>Created</th></tr></thead>
              <tbody>
                {runs.map((run) => {
                  const dataset = run.manifest.dataset as Record<string, unknown> | undefined;
                  const agent = run.manifest.agent as Record<string, unknown> | undefined;
                  return (
                    <tr key={run.id}>
                      <td>
                        <Link className="mono-link" to={`/runs/${run.id}`}>{shortId(run.id)}</Link>
                        {run.baseline && <span className="ref-chip">baseline</span>}
                      </td>
                      <td className="mono muted">{shortId(run.batchId)}</td>
                      <td className="mono muted">{typeof agent?.name === "string" ? agent.name : agent?.productAgentId ? shortId(String(agent.productAgentId)) : shortId(run.agentRefId)}</td>
                      <td className="mono muted">{dataset?.version == null ? "—" : `v${dataset.version}`}</td>
                      <td className="mono">{run.k}</td>
                      <td><StatusBadge status={run.status} /></td>
                      <td className="muted">{formatDate(run.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {open && (
        <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !busy) setOpen(false); }}>
          <section className="modal profile-modal" role="dialog" aria-modal="true" aria-labelledby="new-run-title">
            <div className="modal-head">
              <div><div className="eyebrow">Evaluation</div><h2 id="new-run-title">New run</h2></div>
              <button className="icon-button" onClick={() => setOpen(false)} disabled={busy} aria-label="Close"><X size={17} /></button>
            </div>
            <form onSubmit={start}>
              <div className="modal-body">
                <label className="field">
                  <span className="field-label">Dataset</span>
                  <select className="select" value={form.datasetVersionId} onChange={(event) => setForm((current) => ({ ...current, datasetVersionId: event.target.value }))} disabled={busy}>
                    {versions.map((version) => <option key={version.id} value={version.id}>{version.label}</option>)}
                  </select>
                </label>
                <div className="field">
                  <span className="field-label">Agents</span>
                  <div className="profile-config-checks">
                    {grouped.map((group) => (
                      <div key={group.name}>
                        <div className="muted small">{group.name}</div>
                        {group.agents.map((agent) => (
                          <label className="check-row" key={agent.agentRefId}>
                            <input type="checkbox" checked={form.agentRefIds.includes(agent.agentRefId)} onChange={() => toggleAgent(agent.agentRefId)} disabled={busy} />
                            <span>{agent.name}{agent.versionNumber ? ` · v${agent.versionNumber}` : ""}</span>
                          </label>
                        ))}
                      </div>
                    ))}
                    {!grouped.length && <span className="field-hint">No ready agents.</span>}
                  </div>
                </div>
                <div className="config-grid">
                  <label className="field">
                    <span className="field-label">Attempts per case</span>
                    <input className="input mono" type="number" min={1} max={10} value={form.k} onChange={(event) => setForm((current) => ({ ...current, k: Number(event.target.value) }))} disabled={busy} />
                  </label>
                  <label className="field">
                    <span className="field-label">Judge model</span>
                    <input
                      className="input mono"
                      list="judge-model-options"
                      value={form.judgeModel}
                      onChange={(event) => setForm((current) => ({ ...current, judgeModel: event.target.value }))}
                      placeholder={defaultJudge}
                      disabled={busy}
                    />
                    <datalist id="judge-model-options">
                      {judgeModels.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                    </datalist>
                    <span className="field-hint">{judgeModels.find((model) => model.id === form.judgeModel)?.name ?? "Search or paste a model id."}</span>
                  </label>
                </div>
                {formError && <ErrorBox message={formError} />}
              </div>
              <div className="modal-actions">
                <button className="button ghost" type="button" onClick={() => setOpen(false)} disabled={busy}>Cancel</button>
                <button className="button" type="submit" disabled={busy || !form.datasetVersionId || !form.agentRefIds.length}>
                  {busy ? "Starting…" : "Start run"}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </>
  );
}
