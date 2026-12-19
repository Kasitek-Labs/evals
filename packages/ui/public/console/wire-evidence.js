/* Wired console — evidence, capture review and baseline promotion. */
async function openEvidence(id) {
  state.evidenceRunId = id;
  const run = evidenceRun();
  if (run && !run._capturesLoaded) await wireLoadCaptures(run);
  go("evidence");
}
function setEvidenceRun(id) {
  state.evidenceRunId = id;
  const run = runById(id);
  if (run && !run._capturesLoaded) wireLoadCaptures(run);
  render();
}
function capturesFor(run) { return run?._captures || []; }
function wireCaptureSnippet(exec) {
  const messages = (exec?.transcript || []).filter((m) => m.role !== "system").slice(-6);
  const out = { finalOutput: String(exec?.finalOutput ?? "").slice(0, 1500) };
  if (messages.length) out.transcript = messages;
  if (exec?.toolCalls?.length) out.toolCalls = exec.toolCalls.slice(0, 6);
  return JSON.stringify(out, null, 2).slice(0, 2600);
}
async function wireLoadCaptures(run) {
  if (!run || run._capturesLoading) return;
  run._capturesLoading = true;
  try {
    run._captures = [];
    try { await wireEnsureRunDetail(run); } catch {}
    if (!run.runId) return;
    const failed = (run._trials || []).filter((t) => t.failed).slice(0, 4);
    for (const t of failed) {
      const trial = t.raw || {};
      const taskId = trial.taskId || t.caseId, trialNum = Number(trial.trial ?? 1);
      const id = `${run.id}::${taskId}:${trialNum}`;
      let review = null, reviewError = "";
      try { review = await wireApi(`/api/captures/review?runId=${encodeURIComponent(run.runId)}&taskId=${encodeURIComponent(taskId)}&trial=${trialNum}`); } catch (e) { reviewError = e.message; }
      const exec = review?.execution || trial.execution || {};
      const report = Array.isArray(review?.report) ? review.report : [];
      const redactions = Number(review?.redactions ?? 0);
      const rules = reviewError ? "Capture review unavailable · " + reviewError : (redactions === 0 ? "0 redactions · no PII or secret keys detected" : `${redactions} redaction(s) applied across ${report.length} path(s)`);
      const detail = report.slice(0, 3).map((r) => `${r.kind} @ ${r.path} ×${r.count}`).join(" · ");
      run._captures.push({
        id, taskId, trial: trialNum, title: "Failed trial capture · " + t.id, sub: t.caseName,
        rules: rules + (detail ? " · " + detail : ""), snippet: wireCaptureSnippet(exec),
        meta: "Sanitized by core · " + t.duration, review
      });
    }
  } finally {
    run._capturesLoaded = true;
    run._capturesLoading = false;
  }
  if (state.page === "evidence") render();
}
async function setCapture(id, decision) {
  const run = runs.find((r) => (r._captures || []).some((c) => c.id === id)) || evidenceRun();
  const cap = (run?._captures || []).find((c) => c.id === id);
  try {
    await wireApi("/api/captures/decisions", { method: "POST", body: { id, decision, runId: run?.runId, taskId: cap?.taskId, trial: cap?.trial } });
    state.captureStatus[id] = decision;
    toast("Capture " + (decision === "accepted" ? "approved for reports" : decision === "rejected" ? "rejected · excluded from bundles" : "reset to pending review"));
    render();
  } catch (e) { toast("Capture decision failed: " + e.message); }
}
async function addCaptureToSuite(id, runId) {
  const run = runById(runId), cap = capturesFor(run).find((c) => c.id === id);
  const s = suiteById(run?.suiteId) || suites[0];
  if (!run || !cap || !s) { toast("No suite available for capture promotion"); return; }
  const newTaskId = `${cap.taskId}-capture-${Date.now().toString(36)}`;
  try {
    const res = await wireApi("/api/captures/trial", { method: "POST", body: { runId: run.runId, taskId: cap.taskId, trial: cap.trial, newTaskId, suitePath: s.path, title: cap.sub } });
    state.promotedCaptures[id] = true;
    toast("Sanitized failure saved into " + s.path + " as " + (res.capture?.task?.id || newTaskId));
    await wireLoadAllData();
    const fresh = runs.find((r) => r.bundle === run.bundle);
    if (fresh && !fresh._capturesLoaded) await wireLoadCaptures(fresh);
    render();
  } catch (e) { toast("Capture promotion failed: " + e.message + (e.payload?.paths ? " · " + e.payload.paths.join(", ") : "")); }
}
function copyCi(run) {
  const bundle = run?.id || "results/<bundle>";
  const cmd = `node packages/cli/dist/cli.js report show results/${bundle}/summary.json`;
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(cmd).then(() => toast("CI command copied")).catch(() => toast(cmd));
  else toast(cmd);
}
async function exportReport(run) {
  if (!run) return;
  try {
    await wireEnsureRunDetail(run);
    const files = run._detail?.files || [];
    const name = files.some((f) => f.path === "report.json") ? "report.json" : "summary.json";
    wireDownload(`/api/results/${encodeURIComponent(run.id)}/file?path=${encodeURIComponent(name)}`, `${run.id}-${name}`);
  } catch (e) { toast("Download failed: " + e.message); }
}
async function previewReport(run) {
  if (!run) return;
  try {
    await wireEnsureRunDetail(run);
    const payload = { manifest: run._detail?.manifest || {}, summary: run._detail?.summary || {} };
    const json = JSON.stringify(payload, null, 2).slice(0, 7000);
    openModal(modalHead("Evidence report · " + run.id, "Real bundle manifest.json + summary.json from results/" + run.id) +
      '<div class="callout info tiny" style="margin-bottom:11px">' + i("Info") + "<div>This local bundle stores <span class=\"mono\">manifest.json</span>, <span class=\"mono\">summary.json</span>, <span class=\"mono\">trials.jsonl</span>, <span class=\"mono\">suite.snapshot.json</span> and <span class=\"mono\">checksums.sha256</span>. The preview below is assembled directly from those immutable files.</div></div>" +
      '<div class="codebox capture-snippet" style="max-height:52vh">' + esc(json) + "</div>" +
      '<div class="modal-actions">' + btn("Close", "closeBox()", "btn") + btn(i("Download") + "Download summary.json", "closeBox();exportReport(runById('" + run.id + "'))", "btn primary") + "</div>", "wide");
  } catch (e) { toast("Preview failed: " + e.message); }
}
function wireRunBaselines(run) { return wireScopedBaselinesForRun(run) || wireBaselinesFor(run.suiteId); }
function wireOpenIssuesForRun(run) { return issues.filter((x) => x.candidateRunId === run.runId && x.status !== "Resolved"); }
function confirmPromoteModal() {
  const run = evidenceRun(); if (!run) return;
  const scoped = wireScopedBaselinesForRun(run);
  if (scoped) {
    wireOpenControlledPromote(run.runId, scoped.scopeKey, `${run.control?.profileId || "profile"}@r${run.control?.profileRevision ?? "?"} · ${run.control?.build?.buildId || run.id.slice(0, 12)}`);
    return;
  }
  const bl = wireBaselinesFor(run.suiteId), active = bl.active;
  openModal(modalHead("Promote suite baseline", "Create a new active baseline snapshot for " + run.suite + ".") +
    '<div class="callout warn" style="margin-bottom:13px">' + i("AlertTriangle") + "<div><strong>Scope: suite " + esc(run.suiteId) + " only.</strong> Other suites keep their own active baselines.</div></div>" +
    '<dl class="kv"><dt>Current baseline</dt><dd>' + esc(active ? (active.label || active.runId) : "none") + '</dd><dt>Candidate run</dt><dd><span class="mono">' + esc(run.id) + "</span></dd><dt>Suite pass rate</dt><dd>" + (run.passRate ?? 0) + "% · " + run.passed + " / " + run.total + ' trials</dd><dt>Scope key</dt><dd class="mono">suite:' + esc(run.suiteId) + '</dd></dl>' +
    '<div class="field" style="margin-top:12px"><label>Baseline label</label><input id="baseline-label" value="' + esc(run.id.slice(0, 18) + " · " + run.suite) + '"></div>' +
    '<div class="field" style="margin-top:10px"><label>Note (optional)</label><input id="baseline-note" placeholder="Why is this run the new reference?"></div>' +
    '<div class="callout info tiny" style="margin-top:12px">' + i("Lock") + "<div>Historical baselines are preserved read-only. Old runs and reports keep their original baseline references.</div></div>" +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("ShieldCheck") + "Promote suite baseline", "promoteScoped()", "btn primary") + "</div>", "medium");
}
async function promoteScoped() {
  const run = evidenceRun(); if (!run) return;
  if (wireScopedBaselinesForRun(run)) { toast("Controlled runs must be promoted through the scoped baseline resolver"); return; }
  const label = ($("baseline-label")?.value || "").trim() || run.id.slice(0, 18);
  const note = ($("baseline-note")?.value || "").trim();
  try {
    await wireApi("/api/baselines", { method: "POST", body: { suiteId: run.suiteId, runId: run.runId, label, ...(note ? { note } : {}) } });
    closeBox();
    const res = await wireApi("/api/baselines?all=1");
    state._baselines = res.baselines || [];
    toast("Suite baseline promoted · " + label);
    render();
  } catch (e) { toast("Baseline promotion failed: " + e.message); }
}
async function rollbackBaseline() {
  const run = evidenceRun(); if (!run) return;
  const scoped = wireScopedBaselinesForRun(run);
  if (scoped) { wireOpenControlledRollback(scoped.scopeKey); return; }
  const bl = wireBaselinesFor(run.suiteId);
  const prev = bl.history.find((b) => b.id !== bl.active?.id);
  if (!prev) { toast("No previous baseline in this suite's history"); return; }
  try {
    await wireApi("/api/baselines", { method: "POST", body: { suiteId: run.suiteId, runId: prev.runId, label: prev.label || String(prev.runId).slice(0, 8), note: "Rolled back from " + (bl.active?.label || bl.active?.runId || "current baseline") } });
    const res = await wireApi("/api/baselines?all=1"); state._baselines = res.baselines || [];
    toast("Rolled back to " + (prev.label || String(prev.runId).slice(0, 8)));
    render();
  } catch (e) { toast("Rollback failed: " + e.message); }
}
