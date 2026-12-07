import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, Plus, X } from "lucide-react";
import type { EvalCase, EvalDatasetDetail, EvalDatasetVersion, EvalGraderSpec } from "../../../shared/types";
import { api, errorMessage, formatDate } from "../api";
import { ConfirmDialog, EmptyState, ErrorBox, Loading, PageHeader } from "../components";

const defaultForm = {
  key: "",
  name: "",
  turns: "",
  graders: "[]",
  tags: "",
  severity: "medium" as "low" | "medium" | "high",
};

export default function DatasetDetailPage() {
  const { id = "" } = useParams();
  const [detail, setDetail] = useState<EvalDatasetDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [versionId, setVersionId] = useState<string>("");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<EvalCase | null>(null);
  const [form, setForm] = useState(defaultForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [versionBusy, setVersionBusy] = useState(false);
  const [versionError, setVersionError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<EvalCase | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api<{ dataset: EvalDatasetDetail }>(`/api/eval-datasets/${encodeURIComponent(id)}`)
      .then((value) => {
        if (cancelled) return;
        setDetail(value.dataset);
        setError(null);
        setVersionId((current) =>
          value.dataset.versions.some((version) => version.id === current)
            ? current
            : value.dataset.versions[0]?.id ?? "");
      })
      .catch((value) => { if (!cancelled) setError(errorMessage(value)); });
    return () => { cancelled = true; };
  }, [id, refresh]);

  const version: EvalDatasetVersion | undefined =
    detail?.versions.find((item) => item.id === versionId) ?? detail?.versions[0];

  function openCreate() {
    setEditing(null);
    setForm(defaultForm);
    setFormError(null);
    setOpen(true);
  }

  function openEdit(evalCase: EvalCase) {
    setEditing(evalCase);
    setForm({
      key: evalCase.key,
      name: evalCase.name,
      turns: evalCase.turns.join("\n"),
      graders: JSON.stringify(evalCase.graders, null, 2),
      tags: evalCase.tags.join(", "),
      severity: evalCase.severity,
    });
    setFormError(null);
    setOpen(true);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving || !version) return;
    const turns = form.turns.split("\n").map((turn) => turn.trim()).filter(Boolean);
    if (!form.key.trim() || !form.name.trim() || !turns.length) {
      setFormError("Key, name and at least one turn are required");
      return;
    }
    let graders: EvalGraderSpec[];
    try {
      const parsed = JSON.parse(form.graders || "[]") as unknown;
      if (!Array.isArray(parsed)) throw new Error("graders must be a JSON array");
      graders = parsed as EvalGraderSpec[];
    } catch (value) {
      setFormError(errorMessage(value));
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const body = JSON.stringify({
        key: form.key.trim(),
        name: form.name.trim(),
        turns,
        graders,
        tags: form.tags.split(",").map((tag) => tag.trim()).filter(Boolean),
        severity: form.severity,
      });
      if (editing) {
        await api(`/api/eval-cases/${encodeURIComponent(editing.id)}`, { method: "PATCH", body });
      } else {
        await api(`/api/eval-dataset-versions/${encodeURIComponent(version.id)}/cases`, {
          method: "POST",
          body,
        });
      }
      setOpen(false);
      setRefresh((value) => value + 1);
    } catch (value) {
      setFormError(errorMessage(value));
    } finally {
      setSaving(false);
    }
  }

  async function newVersion() {
    if (!detail || versionBusy) return;
    setVersionBusy(true);
    setVersionError(null);
    try {
      const result = await api<{ dataset: EvalDatasetDetail }>(
        `/api/eval-datasets/${encodeURIComponent(detail.id)}/versions`,
        {
          method: "POST",
          body: JSON.stringify(version ? { copyFromVersionId: version.id } : {}),
        },
      );
      setDetail(result.dataset);
      setVersionId(result.dataset.versions[0]?.id ?? "");
    } catch (value) {
      setVersionError(errorMessage(value));
    } finally {
      setVersionBusy(false);
    }
  }

  async function remove() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api(`/api/eval-cases/${encodeURIComponent(deleteTarget.id)}`, { method: "DELETE" });
      setDeleteTarget(null);
      setRefresh((value) => value + 1);
    } catch (value) {
      setDeleteError(errorMessage(value));
    } finally {
      setDeleting(false);
    }
  }

  if (error) return <ErrorBox message={error} />;
  if (!detail) return <Loading label="Loading dataset" />;

  return (
    <>
      <PageHeader
        eyebrow={`${detail.product} dataset`}
        title={detail.name}
        description={detail.description ?? undefined}
        actions={
          <>
            <Link className="button ghost" to="/datasets"><ArrowLeft size={15} /> Datasets</Link>
            <button className="button" onClick={newVersion} disabled={versionBusy}>
              <Plus size={15} /> {versionBusy ? "Creating…" : "New version"}
            </button>
          </>
        }
      />
      {versionError && <ErrorBox message={versionError} />}
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Cases</h2>
            <p className="muted">One conversation per case. Versions are immutable once a run uses them.</p>
          </div>
          <button className="button" onClick={openCreate} disabled={!version}><Plus size={15} /> New case</button>
        </div>
        <label className="field" style={{ maxWidth: 320 }}>
          <span className="field-label">Version</span>
          <select className="select" value={version?.id ?? ""} onChange={(event) => setVersionId(event.target.value)}>
            {detail.versions.map((item) => (
              <option key={item.id} value={item.id}>v{item.version} · {item.cases.length} cases</option>
            ))}
          </select>
        </label>
        {!version || version.cases.length === 0 ? (
          <EmptyState title="No cases in this version" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Case</th><th>Turns</th><th>Graders</th><th>Severity</th><th>Tags</th><th>Created</th><th></th></tr></thead>
              <tbody>
                {version.cases.map((evalCase) => (
                  <tr key={evalCase.id}>
                    <td>
                      <span>{evalCase.name}</span>
                      <div className="muted small mono">{evalCase.key}</div>
                    </td>
                    <td className="mono">{evalCase.turns.length}</td>
                    <td className="mono muted">{evalCase.graders.map((grader) => grader.type).join(", ") || "—"}</td>
                    <td>{evalCase.severity}</td>
                    <td className="muted">{evalCase.tags.join(", ") || "—"}</td>
                    <td className="muted">{formatDate(evalCase.createdAt)}</td>
                    <td>
                      <div className="button-row">
                        <button className="button ghost" onClick={() => openEdit(evalCase)}>Edit</button>
                        <button className="button ghost destructive" onClick={() => { setDeleteTarget(evalCase); setDeleteError(null); }}>Delete</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {open && (
        <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !saving) setOpen(false); }}>
          <section className="modal profile-modal" role="dialog" aria-modal="true" aria-labelledby="case-title">
            <div className="modal-head">
              <div><div className="eyebrow">Case</div><h2 id="case-title">{editing ? "Edit case" : "New case"}</h2></div>
              <button className="icon-button" onClick={() => setOpen(false)} disabled={saving} aria-label="Close"><X size={17} /></button>
            </div>
            <form onSubmit={save}>
              <div className="modal-body">
                <div className="config-grid">
                  <label className="field">
                    <span className="field-label">Key</span>
                    <input className="input mono" value={form.key} onChange={(event) => setForm((current) => ({ ...current, key: event.target.value }))} placeholder="branches-sandton" autoFocus disabled={saving} />
                  </label>
                  <label className="field">
                    <span className="field-label">Name</span>
                    <input className="input" value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder="Sandton branch" disabled={saving} />
                  </label>
                </div>
                <label className="field">
                  <span className="field-label">Turns</span>
                  <textarea className="textarea" value={form.turns} onChange={(event) => setForm((current) => ({ ...current, turns: event.target.value }))} rows={4} placeholder="One user message per line" disabled={saving} />
                  <span className="field-hint">Each line is one user turn in a fresh conversation.</span>
                </label>
                <label className="field">
                  <span className="field-label">Graders</span>
                  <textarea className="textarea mono json-editor" value={form.graders} onChange={(event) => setForm((current) => ({ ...current, graders: event.target.value }))} rows={8} spellCheck={false} disabled={saving} />
                  <span className="field-hint">JSON array. Example: <code>{'[{"type":"contains","value":["Sandton"]}]'}</code></span>
                </label>
                <div className="config-grid">
                  <label className="field">
                    <span className="field-label">Tags</span>
                    <input className="input" value={form.tags} onChange={(event) => setForm((current) => ({ ...current, tags: event.target.value }))} placeholder="branches, grounding" disabled={saving} />
                  </label>
                  <label className="field">
                    <span className="field-label">Severity</span>
                    <select className="select" value={form.severity} onChange={(event) => setForm((current) => ({ ...current, severity: event.target.value as typeof form.severity }))} disabled={saving}>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                  </label>
                </div>
                {formError && <ErrorBox message={formError} />}
              </div>
              <div className="modal-actions">
                <button className="button ghost" type="button" onClick={() => setOpen(false)} disabled={saving}>Cancel</button>
                <button className="button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save case"}</button>
              </div>
            </form>
          </section>
        </div>
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={`Delete ${deleteTarget.name}?`}
          description="This removes the case from this dataset version. Cases used by a run cannot be removed."
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={deleting}
          error={deleteError}
          onConfirm={remove}
          onCancel={() => { if (!deleting) { setDeleteTarget(null); setDeleteError(null); } }}
        />
      )}
    </>
  );
}
