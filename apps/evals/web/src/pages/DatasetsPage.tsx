import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Database, Plus, X } from "lucide-react";
import type { EvalDataset } from "../../../shared/types";
import { api, errorMessage, formatDate } from "../api";
import { EmptyState, ErrorBox, Loading, PageHeader, StatCard } from "../components";

export default function DatasetsPage() {
  const [datasets, setDatasets] = useState<EvalDataset[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", product: "agents", description: "" });
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api<{ datasets: EvalDataset[] }>("/api/eval-datasets")
      .then((value) => { if (!cancelled) { setDatasets(value.datasets); setError(null); } })
      .catch((value) => { if (!cancelled) setError(errorMessage(value)); });
    return () => { cancelled = true; };
  }, [refresh]);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !form.name.trim()) return;
    setBusy(true);
    setFormError(null);
    try {
      await api("/api/eval-datasets", {
        method: "POST",
        body: JSON.stringify({
          name: form.name.trim(),
          product: form.product,
          ...(form.description.trim() ? { description: form.description.trim() } : {}),
        }),
      });
      setOpen(false);
      setForm({ name: "", product: "agents", description: "" });
      setRefresh((value) => value + 1);
    } catch (value) {
      setFormError(errorMessage(value));
    } finally {
      setBusy(false);
    }
  }

  if (error) return <ErrorBox message={error} />;
  if (!datasets) return <Loading label="Loading datasets" />;

  return (
    <>
      <PageHeader
        eyebrow="Evaluation"
        title="Datasets"
        description="Versioned cases and their graders."
        actions={<button className="button" onClick={() => { setOpen(true); setFormError(null); }}><Plus size={15} /> New dataset</button>}
      />
      <section className="stat-grid">
        <StatCard label="Datasets" value={datasets.length} hint="Versioned case sets" icon={<Database size={16} />} />
        <StatCard label="Cases" value={datasets.reduce((total, item) => total + (item.caseCount ?? 0), 0)} hint="Latest versions" icon={<Database size={16} />} />
      </section>
      {datasets.length === 0 ? (
        <section className="panel"><EmptyState title="No datasets yet" /></section>
      ) : (
        <section className="panel">
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Dataset</th><th>Product</th><th>Version</th><th>Cases</th><th>Updated</th></tr></thead>
              <tbody>
                {datasets.map((dataset) => (
                  <tr key={dataset.id}>
                    <td>
                      <Link className="mono-link" to={`/datasets/${dataset.id}`}>{dataset.name}</Link>
                      <div className="muted small">{dataset.description ?? ""}</div>
                    </td>
                    <td>{dataset.product}</td>
                    <td className="mono">{dataset.latestVersion == null ? "—" : `v${dataset.latestVersion}`}</td>
                    <td className="mono">{dataset.caseCount ?? 0}</td>
                    <td className="muted">{formatDate(dataset.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {open && (
        <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !busy) setOpen(false); }}>
          <section className="modal" role="dialog" aria-modal="true" aria-labelledby="new-dataset-title">
            <div className="modal-head">
              <div><div className="eyebrow">Evaluation</div><h2 id="new-dataset-title">New dataset</h2></div>
              <button className="icon-button" onClick={() => setOpen(false)} disabled={busy} aria-label="Close"><X size={17} /></button>
            </div>
            <form onSubmit={create}>
              <div className="modal-body">
                <label className="field">
                  <span className="field-label">Name</span>
                  <input className="input" value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder="Support cases" autoFocus disabled={busy} />
                </label>
                <label className="field">
                  <span className="field-label">Product</span>
                  <select className="select" value={form.product} onChange={(event) => setForm((current) => ({ ...current, product: event.target.value }))} disabled={busy}>
                    <option value="agents">Agents</option>
                    <option value="growth">Growth</option>
                    <option value="agency">Agency</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Description</span>
                  <textarea className="textarea" value={form.description} onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))} rows={2} disabled={busy} />
                </label>
                {formError && <ErrorBox message={formError} />}
              </div>
              <div className="modal-actions">
                <button className="button ghost" type="button" onClick={() => setOpen(false)} disabled={busy}>Cancel</button>
                <button className="button" type="submit" disabled={busy || !form.name.trim()}>{busy ? "Creating…" : "Create dataset"}</button>
              </div>
            </form>
          </section>
        </div>
      )}
    </>
  );
}
