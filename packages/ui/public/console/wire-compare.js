/* Wired console — real controlled comparisons from /api/compare and release baselines. */
function wireTraceFromAtif(trace) {
  const out = [];
  for (const step of (trace?.steps || [])) {
    if (step.message) out.push([step.source === "user" ? "user" : step.source === "tool" ? "tool" : "assistant", String(step.message)]);
    for (const call of (step.tool_calls || [])) {
      const results = step.observation?.results || [];
      const matched = results.find((r) => r.source_call_id === call.tool_call_id);
      const status = matched?.extra?.status || (matched ? "ok" : "");
      const content = matched?.content ? " · " + String(matched.content).slice(0, 400) + (String(matched.content).length > 400 ? "…" : "") : "";
      out.push(["tool", `${call.function_name || "tool"}(${JSON.stringify(call.arguments || {})})${status ? " → " + status : ""}${content}`]);
    }
  }
  return out;
}
function wireDownloadJson(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob), a = document.createElement("a");
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast("Downloaded " + filename);
}
function wireActiveBaselineForScope(scopeKey) {
  return (state._baselines || []).find((b) => b.scopeKey === scopeKey && b.isActive) || null;
}
async function wireRefreshBaselines() {
  const res = await wireApi("/api/baselines?all=1").catch(() => ({ baselines: [] }));
  state._baselines = Array.isArray(res.baselines) ? res.baselines : [];
}
async function wireEnsureCompareReport(row) {
  if (!row || row._report || row._loadingReport || row._reportError) return;
  row._loadingReport = true;
  try {
    const reportPath = "/api/compare/report?baseline=" + encodeURIComponent(row.baseRunId) + "&candidate=" + encodeURIComponent(row.runId) + "&enriched=1";
    const [res, history] = await Promise.all([
      wireApi(reportPath),
      row.scopeKey ? wireApi("/api/baselines/history?scopeKey=" + encodeURIComponent(row.scopeKey)).catch(() => null) : Promise.resolve(null)
    ]);
    row._report = res.report || res;
    row._regressions = res.regressions || [];
    row._enriched = res.enriched || null;
    row._gate = res.enriched?.gate || null;
    row._controlled = res.enriched?.controlled || res.report?.controlled || null;
    row._baselineResolution = res.enriched?.baselineResolution || null;
    row._baselineHistory = history;
    const trans = row._report.transitions || [];
    const order = { security_regression: 0, regressed: 1, borderline: 2, improved: 3, unchanged_fail: 4, unchanged_pass: 5 };
    const sorted = [...trans].sort((a, b) => (order[a.classification] ?? 9) - (order[b.classification] ?? 9));
    if (!row._selectedTask) row._selectedTask = sorted[0]?.taskId || null;
    const c = row._report.counts || {};
    let bPass = 0, bAtt = 0, cPass = 0, cAtt = 0;
    for (const t of trans) {
      bPass += Number(t.baselinePassed || 0); bAtt += Number(t.baselineAttempts || 0);
      cPass += Number(t.candidatePassed || 0); cAtt += Number(t.candidateAttempts || 0);
    }
    if (bAtt && cAtt) {
      row.base = Math.round((bPass / bAtt) * 1000) / 10;
      row.cand = Math.round((cPass / cAtt) * 1000) / 10;
      row.delta = Math.round((row.cand - row.base) * 10) / 10;
      row.tone = row.delta > 0 ? "good" : row.delta < 0 ? "bad" : "muted";
      row.status = row.delta > 0 ? "Improved" : row.delta < 0 ? "Regressed" : "Unchanged";
    }
    if (row._controlled && row._controlled.controlled === false) {
      row.status = "Not controlled";
      row.tone = "bad";
    } else if (!row._controlled) {
      row.status = "Uncontrolled";
      row.tone = "warn";
    }
    row.costLatency = row._report.costLatency || null;
    row.counts = c;
  } catch (e) { row._reportError = e.message; }
  finally { row._loadingReport = false; }
}
async function wireLoadCompareTrace(row, taskId) {
  if (!row || !taskId || row._traceLoading) return;
  if (row._trace && row._trace.taskId === taskId) return;
  row._traceLoading = true; row._traceError = null;
  try {
    let res = null;
    for (const trial of [1, 0, 2]) {
      try { res = await wireApi("/api/compare/trace?baseline=" + encodeURIComponent(row.baseRunId) + "&candidate=" + encodeURIComponent(row.runId) + "&taskId=" + encodeURIComponent(taskId) + "&trial=" + trial); break; }
      catch (e) { if (e.status !== 404) throw e; }
    }
    if (!res) throw new Error("No paired trial found for this task");
    row._trace = { taskId, baseline: wireTraceFromAtif(res.baseline), candidate: wireTraceFromAtif(res.candidate), diff: res.diff || {} };
  } catch (e) { row._traceError = e.message; }
  finally { row._traceLoading = false; }
}
function wireRetryCompareReport(id) {
  const row = compareRows.find((r) => r.id === id);
  if (!row) return;
  row._reportError = null; row._loadingReport = false;
  wireEnsureCompareReport(row).then(() => { if (state.page === "compare") render(); });
  render();
}
function selectCompareRow(id) {
  state.compareRow = id;
  const row = compareRows.find((r) => r.id === id);
  if (row && !row._report && !row._reportError) wireEnsureCompareReport(row).then(() => { if (state.page === "compare") render(); });
  render();
}
function wireSelectCompareTask(taskId) {
  const row = compareRows.find((r) => r.id === state.compareRow) || compareRows[0];
  if (!row) return;
  row._selectedTask = taskId;
  wireLoadCompareTrace(row, taskId).then(() => { if (state.page === "compare") render(); });
  render();
}
async function wireExportCompare() {
  const row = compareRows.find((r) => r.id === state.compareRow) || compareRows[0];
  if (!row) { toast("Nothing to export"); return; }
  try {
    await wireEnsureCompareReport(row);
    wireDownloadJson({ exportedAt: new Date().toISOString(), baselineRunId: row.baseRunId, candidateRunId: row.runId, scopeKey: row.scopeKey, report: row._report, enriched: row._enriched }, `compare-${row.suiteId || "suite"}.json`);
  } catch (e) { toast("Export failed: " + e.message); }
}
function wireOpenControlledPromote(runId, scopeKey, labelDefault) {
  const active = wireActiveBaselineForScope(scopeKey);
  openModal(modalHead("Promote scoped baseline", "Create a new active baseline for the controlled-input fingerprint scope.") +
    '<div class="callout warn" style="margin-bottom:13px">' + i("AlertTriangle") + "<div><strong>Scope is pinned to this controlled-input fingerprint.</strong> Unrelated builds, profiles or suite revisions will never resolve to this baseline.</div></div>" +
    '<dl class="kv"><dt>Run</dt><dd class="mono">' + esc(runId) + '</dd><dt>Current baseline</dt><dd>' + esc(active ? (active.label || active.runId) : "none") + '</dd><dt>Scope key</dt><dd class="mono" style="word-break:break-all">' + esc(scopeKey || "—") + '</dd></dl>' +
    '<div class="field" style="margin-top:12px"><label>Reason (required)</label><input id="promote-reason" placeholder="Why is this run the new reference?"></div>' +
    '<div class="field" style="margin-top:10px"><label>Baseline label (optional)</label><input id="promote-label" value="' + esc(labelDefault || "") + '"></div>' +
    '<div class="field" style="margin-top:10px"><label>Note (optional)</label><input id="promote-note" placeholder="Release note or context"></div>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("ShieldCheck") + "Promote baseline", "wireConfirmControlledPromote('" + esc(runId) + "','" + esc(scopeKey || "") + "')", "btn primary") + "</div>", "medium");
}
async function wireConfirmControlledPromote(runId, scopeKey) {
  const reason = ($("promote-reason")?.value || "").trim();
  if (!reason) { toast("A reason is required for baseline changes"); return; }
  const label = ($("promote-label")?.value || "").trim();
  const note = ($("promote-note")?.value || "").trim();
  try {
    await wireApi("/api/baselines/promote", { method: "POST", body: { runId, reason, actor: "local-owner", ...(label ? { label } : {}), ...(note ? { note } : {}) } });
    closeBox();
    await wireRefreshBaselines();
    await wireLoadAllData();
    toast("Scoped baseline promoted for " + (scopeKey ? scopeKey.slice(0, 42) + "…" : runId.slice(0, 12)));
    render();
  } catch (e) { toast("Baseline promotion failed: " + e.message); }
}
function wireOpenControlledRollback(scopeKey) {
  const active = wireActiveBaselineForScope(scopeKey);
  const history = (state._baselines || []).filter((b) => b.scopeKey === scopeKey).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  const prev = history.find((b) => b.id !== active?.id);
  if (!active) { toast("No active baseline for this scope"); return; }
  if (!prev) { toast("No previous baseline in this scope to roll back to"); return; }
  openModal(modalHead("Roll back baseline", "Restore the previous baseline snapshot in this controlled scope.") +
    '<dl class="kv"><dt>Active</dt><dd>' + esc(active.label || active.runId) + '</dd><dt>Roll back to</dt><dd>' + esc(prev.label || prev.runId) + '</dd><dt>Scope key</dt><dd class="mono" style="word-break:break-all">' + esc(scopeKey) + '</dd></dl>' +
    '<div class="field" style="margin-top:12px"><label>Reason (required)</label><input id="rollback-reason" placeholder="Why are you rolling back?"></div>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn("Roll back", "wireConfirmControlledRollback('" + esc(scopeKey) + "','" + esc(prev.id) + "')", "btn danger") + "</div>", "medium");
}
async function wireConfirmControlledRollback(scopeKey, toBaselineId) {
  const reason = ($("rollback-reason")?.value || "").trim();
  if (!reason) { toast("A reason is required for baseline changes"); return; }
  try {
    await wireApi("/api/baselines/rollback", { method: "POST", body: { scopeKey, toBaselineId, reason, actor: "local-owner" } });
    closeBox();
    await wireRefreshBaselines();
    await wireLoadAllData();
    toast("Baseline rolled back");
    render();
  } catch (e) { toast("Rollback failed: " + e.message); }
}
function compareDetailHTML(row) {
  if (!row) return "";
  if (row._reportError) return '<div class="compare-detail"><div class="callout bad">' + i("AlertTriangle") + "<div><strong>Could not load comparison.</strong> " + esc(row._reportError) + "</div>" + btn("Retry", "wireRetryCompareReport('" + row.id + "')", "btn sm") + "</div></div>";
  if (!row._report) return '<div class="compare-detail"><div class="callout info">' + i("CircleDashed") + "<div>Loading real comparison report from <span class=\"mono\">/api/compare/report</span>…</div></div></div>";
  const rep = row._report, trans = rep.transitions || [], counts = rep.counts || {};
  const selectedTask = row._selectedTask || trans[0]?.taskId;
  const tr = trans.find((t) => t.taskId === selectedTask);
  const pairedTrace = !tr || (tr.classification !== "removed" && tr.classification !== "added" && (tr.baselineAttempts ?? 1) > 0 && (tr.candidateAttempts ?? 1) > 0);
  if (selectedTask && pairedTrace && (!row._trace || row._trace.taskId !== selectedTask) && !row._traceLoading && !row._traceError) {
    wireLoadCompareTrace(row, selectedTask).then(() => { if (state.page === "compare") render(); });
  }
  const order = { security_regression: 0, regressed: 1, borderline: 2, improved: 3, unchanged_fail: 4, unchanged_pass: 5 };
  const sorted = [...trans].sort((a, b) => (order[a.classification] ?? 9) - (order[b.classification] ?? 9));
  const trows = sorted.map((t) => {
    const cls = t.classification, bad = cls === "regressed" || cls === "security_regression", good = cls === "improved", warn = cls === "borderline";
    return '<tr class="clickable ' + (t.taskId === selectedTask ? "selected" : "") + '" onclick="wireSelectCompareTask(\'' + esc(t.taskId) + '\')"><td><div class="cell-main">' + esc(t.title || t.taskId) + '</div><div class="cell-sub mono">' + esc(t.taskId) + '</div></td><td class="mono">' + Math.round((t.baselineRate ?? 0) * 100) + '%</td><td class="mono">' + Math.round((t.candidateRate ?? 0) * 100) + '%</td><td class="mono ' + (bad ? "bad" : good ? "good" : warn ? "warn" : "muted") + '">' + (t.deltaPp > 0 ? "+" : "") + Number(t.deltaPp || 0).toFixed(0) + ' pts</td><td><span class="badge ' + (bad ? "bad" : good ? "good" : warn ? "warn" : "") + '">' + esc(cls.replace(/_/g, " ")) + "</span></td></tr>";
  }).join("");
  let diffBlock = "";
  if (!selectedTask) diffBlock = '<div class="callout info tiny">' + i("Info") + "<div>No transitions in this comparison.</div></div>";
  else if (!pairedTrace) diffBlock = '<div class="callout info tiny">' + i("Info") + "<div><strong>No paired trial.</strong> Task <span class=\"mono\">" + esc(selectedTask) + "</span> was " + esc(tr?.classification === "removed" ? "removed from the candidate run" : "added in the candidate run") + ", so there is no side-by-side trace.</div></div>";
  else if (row._traceError) diffBlock = '<div class="callout bad tiny">' + i("AlertTriangle") + "<div><strong>Trace unavailable.</strong> " + esc(row._traceError) + "</div></div>";
  else if (!row._trace || row._trace.taskId !== selectedTask) diffBlock = '<div class="callout info tiny">' + i("CircleDashed") + "<div>Loading paired trace for <span class=\"mono\">" + esc(selectedTask) + "</span>…</div></div>";
  else {
    const d = row._trace.diff || {};
    const fd = d.firstDivergence;
    const fdText = fd && typeof fd === "object"
      ? "first divergence at step " + (fd.step ?? "?") + (fd.reason ? " (" + fd.reason + ")" : "")
      : (fd !== undefined && fd !== null ? "first divergence at step " + fd : "");
    const note = [
      d.classification ? "classification " + String(d.classification).replace(/_/g, " ") : "",
      fdText,
      d.stepDelta ? "step delta " + d.stepDelta : "",
      d.toolCallDelta ? "tool call delta " + d.toolCallDelta : "",
      d.latencyDeltaMs ? "latency delta " + d.latencyDeltaMs + "ms" : "",
      d.tokenDelta ? "token delta " + d.tokenDelta : ""
    ].filter(Boolean).join(" · ");
    diffBlock = '<div class="diff-grid"><div class="diff-side"><div class="diff-head"><span class="badge">' + i("Layers") + "Baseline · " + esc(row.baseRunId.slice(0, 18)) + '</span><span class="badge ' + (tr?.baselinePassed > 0 ? "good" : "bad") + '">' + i(tr?.baselinePassed > 0 ? "CircleCheck" : "CircleX") + (tr?.baselinePassed > 0 ? "Passed" : "Failed") + '</span></div>' + traceHTML(row._trace.baseline) + '</div><div class="diff-side candidate"><div class="diff-head"><span class="badge">' + i("Layers") + "Candidate · " + esc(row.runId.slice(0, 18)) + '</span><span class="badge ' + (tr?.candidatePassed > 0 ? "good" : "bad") + '">' + i(tr?.candidatePassed > 0 ? "CircleCheck" : "CircleX") + (tr?.candidatePassed > 0 ? "Passed" : "Failed") + '</span></div>' + traceHTML(row._trace.candidate) + '</div></div>' +
      '<div class="diff-note">' + i("Info") + "<span>Paired by task ID and trial from real bundles. " + esc(note || "Trajectories are shown side by side for the selected task.") + "</span></div>";
  }
  const linkedIssue = issues.find((x) => x.caseName === selectedTask && (x.candidateRunId === runs.find((r) => r.id === row.runId)?.runId || x.runId === row.runId));
  const gate = row._gate;
  const gateBlock = gate ? '<div class="callout ' + (gate.verdict === "pass" ? "good" : gate.verdict === "fail" ? "bad" : "warn") + ' tiny" style="margin-bottom:12px">' + i(gate.verdict === "pass" ? "CircleCheck" : gate.verdict === "fail" ? "CircleX" : "AlertTriangle") + '<div><strong>Gate preview: ' + esc(gate.verdict) + '</strong> · coverage ' + Number(gate.coverage?.attempted || 0) + '/' + Number(gate.coverage?.expected || 0) + ' · ' + (gate.reasons || []).slice(0, 3).map((r) => esc(r.code)).join(", ") + '</div></div>' : "";
  return '<div class="compare-detail"><div class="rowflex" style="margin-bottom:11px"><div><div class="section-title" style="margin-bottom:4px">Paired diff · ' + esc(row.suite) + '</div><h3>' + esc(tr?.title || selectedTask || row.suite) + '</h3></div>' + gap + '<span class="badge ' + (row.delta > 0 ? "good" : row.delta < 0 ? "bad" : "") + '">' + (row.delta > 0 ? "+" : "") + row.delta.toFixed(1) + ' pts</span><span class="badge">' + trans.length + " tasks</span></div>" +
    gateBlock +
    '<div class="obs-grid" style="margin-bottom:12px"><div><span class="obs-l">Regressed</span><span class="mono bad">' + (counts.regressed || 0) + '</span></div><div><span class="obs-l">Improved</span><span class="mono good">' + (counts.improved || 0) + '</span></div><div><span class="obs-l">Borderline</span><span class="mono warn">' + (counts.borderline || 0) + '</span></div><div><span class="obs-l">Security</span><span class="mono bad">' + (counts.security_regression || 0) + '</span></div><div><span class="obs-l">Unchanged pass</span><span class="mono">' + (counts.unchanged_pass || 0) + '</span></div><div><span class="obs-l">Missing pairs</span><span class="mono">' + (rep.missingPairs?.length || 0) + "</span></div></div>" +
    (trans.length ? '<div class="table-wrap" style="margin-bottom:12px"><table class="tbl"><thead><tr><th>Task</th><th>Baseline</th><th>Candidate</th><th>Δ</th><th>Classification</th></tr></thead><tbody>' + trows + "</tbody></table></div>" : "") + diffBlock +
    '<div class="rowflex" style="margin-top:12px">' + (linkedIssue ? btn(i("GitBranch") + "Open regression " + linkedIssue.id.slice(0, 8), "openIssue('" + linkedIssue.id + "')", "btn sm danger") : "") + btn("Inspect candidate run", "openRun('" + row.runId + "')", "btn sm") + btn("Inspect baseline run", "openRun('" + row.baseRunId + "')", "btn sm") + btn("Evidence", "openEvidence('" + row.runId + "')", "btn sm ghost") + "</div></div>";
}
function compareHTML() {
  if (!compareRows.length) {
    return '<header class="page-head"><div><h1>Compare</h1><p>Controlled release comparisons grouped by workspace, subject, axis, suite and controlled-input fingerprint.</p></div><div class="rowflex">' + btn(i("Layers") + "Open plans", "go('plans')", "btn primary") + "</div></header>" +
      '<div class="empty">' + i("GitCompare") + "<h3>No controlled comparisons yet</h3><p>Run a regression plan or a controlled manifest run twice (for example build A then build B) to create a comparable pair. Uncontrolled suite-only runs are never silently paired.</p>" + btn("Open plans", "go('plans')", "btn primary") + btn("Open runs", "go('runs')", "btn") + "</div>";
  }
  let selected = compareRows.find((r) => r.id === state.compareRow) || compareRows[0];
  if (!state.compareRow) state.compareRow = selected.id;
  if (!selected._report && !selected._loadingReport && !selected._reportError) wireEnsureCompareReport(selected).then(() => { if (state.page === "compare") render(); });
  const rows = compareRows.map((r) => {
    const tone = r.tone === "good" ? "good" : r.tone === "bad" ? "bad" : r.tone === "warn" ? "warn" : "muted";
    return '<tr class="clickable ' + (r.id === selected.id ? "selected" : "") + '" onclick="selectCompareRow(\'' + esc(r.id) + '\')"><td><div class="cell-main">' + esc(r.suite) + '</div><div class="cell-sub">' + esc(r.axis || "controlled") + " · " + esc(r.baselineBuild || "build ?") + " → " + esc(r.candidateBuild || "build ?") + '</div></td><td class="mono">' + r.base.toFixed(1) + '%</td><td class="mono">' + r.cand.toFixed(1) + '%</td><td class="mono ' + tone + '"><strong>' + (r.delta > 0 ? "+" : "") + r.delta.toFixed(1) + ' pts</strong></td><td><span class="badge ' + (r.tone === "good" ? "good" : r.tone === "bad" ? "bad" : r.tone === "warn" ? "warn" : "") + '">' + r.status + '</span></td><td class="muted">' + i("ChevronRight") + "</td></tr>";
  }).join("");
  const rep = selected._report;
  const ctrl = selected._controlled;
  const gate = selected._gate;
  const resolution = selected._baselineResolution;
  const controlled = rep ? (() => {
    const c = ctrl || rep.controlled || {};
    const warnings = rep.comparabilityWarnings || [];
    const missing = rep.missingPairs || [];
    const prov = Object.keys(rep.provenanceDiff || {});
    const blockers = (c.blockers || []).map((b) => typeof b === "string" ? b : (b.message || b.code || String(b)));
    const isControlled = c.controlled === true;
    const resBadge = resolution ? '<span class="badge ' + (resolution.status === "resolved" ? "good" : resolution.status === "missing" ? "warn" : "bad") + '">' + esc(resolution.status) + '</span>' : "";
    return '<div class="panel-head"><h2>Controlled comparison</h2>' + gap + '<span class="badge ' + (isControlled ? "good" : "bad") + '">' + i(isControlled ? "Lock" : "AlertTriangle") + esc(isControlled ? (c.label || "controlled") : "Not controlled") + '</span></div><div class="panel-body">' +
      '<div class="cap-row"><span>Axis</span><span class="badge">' + esc(selected.axis || c.variable || "—") + '</span></div>' +
      '<div class="cap-row"><span>Variable</span><span class="mono">' + esc(c.variable || selected.axis || "—") + '</span></div>' +
      '<div class="cap-row"><span>Controlled-input fingerprint</span><span class="mono">' + esc(String(selected.fingerprint || "").slice(0, 16)) + '…</span></div>' +
      '<div class="cap-row"><span>Baseline build</span><span class="mono">' + esc(selected.baselineBuild || "—") + '</span></div>' +
      '<div class="cap-row"><span>Candidate build</span><span class="mono">' + esc(selected.candidateBuild || "—") + '</span></div>' +
      '<div class="cap-row"><span>Baseline resolver</span>' + (resBadge || '<span class="mono">—</span>') + '</div>' +
      '<div class="cap-row"><span>Changed dimensions</span><span class="badge ' + ((rep.changedDimensions || []).length ? "warn" : "good") + '">' + ((rep.changedDimensions || []).length ? esc(rep.changedDimensions.join(", ")) : "None") + '</span></div>' +
      '<div class="cap-row"><span>Provenance differences</span><span class="badge ' + (prov.length ? "warn" : "good") + '">' + (prov.length ? esc(prov.join(", ")) : "Identical") + '</span></div>' +
      '<div class="cap-row"><span>Comparability warnings</span><span class="mono">' + warnings.length + '</span></div>' +
      '<div class="cap-row"><span>Unpaired trials</span><span class="mono">' + missing.length + '</span></div>' +
      (gate ? '<div class="cap-row"><span>Gate verdict</span><span class="badge ' + (gate.verdict === "pass" ? "good" : gate.verdict === "fail" ? "bad" : "warn") + '">' + esc(gate.verdict) + '</span></div><div class="cap-row"><span>Gate coverage</span><span class="mono">' + Number(gate.coverage?.attempted || 0) + ' / ' + Number(gate.coverage?.expected || 0) + '</span></div>' : "") +
      (blockers.length ? '<div class="callout bad tiny" style="margin-top:10px">' + i("AlertTriangle") + "<div>" + esc(blockers.join("; ")) + "</div></div>" : "") +
      (warnings.length ? '<div class="callout warn tiny" style="margin-top:10px">' + i("AlertTriangle") + "<div>" + esc(warnings.map((w) => w.message || w.code || String(w)).join(" ")) + "</div></div>" : "") +
      (resolution?.reason ? '<div class="callout info tiny" style="margin-top:10px">' + i("Info") + "<div>Baseline resolver: " + esc(resolution.reason) + "</div></div>" : "") +
      '<div class="callout info tiny" style="margin-top:12px">' + i("ShieldCheck") + "<div>Only runs sharing this scope key are paired. Suite-only grouping and latest-pair fallback are not used for release decisions.</div></div></div>";
  })() : '<div class="panel-head"><h2>Controlled comparison</h2>' + gap + '<span class="badge info">Loading…</span></div><div class="panel-body"><div class="tiny muted">Loading report from /api/compare/report…</div></div>';
  const bh = selected._baselineHistory;
  const historyRecords = bh?.baselines || (state._baselines || []).filter((b) => b.scopeKey === selected.scopeKey);
  const timeline = historyRecords.map((b) => {
    const run = runs.find((r) => r.runId === b.runId || r.id === b.runId);
    return '<div class="timeline-item ' + (b.isActive ? "active" : "") + '"><div class="t">' + esc(b.label || String(b.runId || "").slice(0, 8)) + ' <span class="badge ' + (b.isActive ? "good" : "") + '">' + (b.isActive ? "Active baseline" : "Superseded") + '</span></div><div class="d">' + esc(b.suiteId || selected.suiteId) + " · " + esc(wireDate(b.updatedAt || b.createdAt)) + (run ? " · run " + esc(run.id.slice(0, 18)) : "") + (b.approvedBy ? " · by " + esc(b.approvedBy) : "") + (b.note ? " · " + esc(b.note) : "") + "</div></div>";
  }).join("") || '<div class="tiny muted">No baseline approved for this controlled scope yet. Approve the candidate or an earlier run to pin a reference.</div>';
  const active = historyRecords.find((b) => b.isActive);
  const historyActions = '<div class="rowflex" style="margin-top:11px">' + btn(i("ShieldCheck") + "Promote candidate", "wireOpenControlledPromote('" + esc(selected.runId) + "','" + esc(selected.scopeKey || "") + "','" + esc(selected.candidateBuild || selected.runId.slice(0, 12)) + "')", "btn sm primary") + (active ? btn("Roll back", "wireOpenControlledRollback('" + esc(selected.scopeKey || "") + "')", "btn sm danger") : "") + btn("Evidence " + arrow, "openEvidence('" + selected.runId + "')", "btn sm ghost") + "</div>";
  const history = '<div class="panel-head"><h2>Scoped baseline history</h2>' + gap + '<span class="badge">' + historyRecords.length + ' snapshots</span></div><div class="panel-body"><div class="tiny muted mono" style="margin-bottom:8px;word-break:break-all">' + esc(selected.scopeKey || "—") + '</div><div class="timeline">' + timeline + '</div>' + historyActions + '<div class="divider"></div><p class="tiny muted">Historical snapshots are immutable. Promotion and rollback are scoped to this controlled-input fingerprint and recorded with an actor and reason.</p></div>';
  const cl = rep?.costLatency;
  const signals = gate ? (gate.verdict === "pass" ? 0 : gate.verdict === "fail" ? 1 : 1) : (rep ? ((rep.counts?.regressed || 0) + (rep.counts?.borderline || 0) + (rep.counts?.security_regression || 0)) : "—");
  const paired = compareRows.reduce((n, r) => n + (r.paired || 0), 0);
  const metrics = '<div class="metrics" style="margin-bottom:16px"><div class="metric"><div class="label">Average pass rate</div><div class="num">' + overallBase.toFixed(1) + '% <span class="muted" style="font-size:15px">→</span> ' + overallCand.toFixed(1) + '%</div><div class="sub ' + (overallCand < overallBase ? "bad" : overallCand > overallBase ? "good" : "") + '">' + (overallCand - overallBase > 0 ? "+" : "") + (overallCand - overallBase).toFixed(1) + " pts across " + compareRows.length + ' controlled pairs</div></div><div class="metric"><div class="label">Pairing</div><div class="num">' + paired + '</div><div class="sub">' + compareRows.length + " scopes · " + (rep ? (rep.missingPairs?.length || 0) : "—") + ' missing pairs</div></div><div class="metric"><div class="label">Gate verdict</div><div class="num">' + (gate ? esc(gate.verdict) : "—") + '</div><div class="sub">' + (gate ? "coverage " + Number(gate.coverage?.attempted || 0) + "/" + Number(gate.coverage?.expected || 0) : "Loading report…") + '</div></div><div class="metric"><div class="label">Cost per trial</div><div class="num">' + (cl ? "$" + Number(cl.baseline?.costUsd || 0).toFixed(3) + " → $" + Number(cl.candidate?.costUsd || 0).toFixed(3) : "—") + '</div><div class="sub">' + (cl ? "latency p50 " + (Number(cl.baseline?.latencyP50Ms || 0) / 1000).toFixed(1) + "s → " + (Number(cl.candidate?.latencyP50Ms || 0) / 1000).toFixed(1) + "s" : "Loading report…") + "</div></div></div>";
  const badge = ctrl ? '<span class="badge ' + (ctrl.controlled ? "good" : "bad") + '">' + i("Check") + (ctrl.controlled ? (ctrl.label || "Controlled") : "Not controlled") + "</span>" : '<span class="badge">Loading…</span>';
  return '<header class="page-head"><div><h1>Compare</h1><p>Controlled comparisons from saved release plans and control manifests, with real provenance, gate verdicts and scoped baselines.</p></div><div class="rowflex">' + btn(i("Download") + "Export comparison", "wireExportCompare()", "btn") + btn(i("ShieldCheck") + "Evidence", "openEvidence('" + selected.runId + "')", "btn mint") + "</div></header>" +
    '<div class="rowflex" style="margin-bottom:14px"><span class="badge">' + i("Layers") + "Baseline · " + esc(selected.baselineBuild || selected.baseRunId.slice(0, 18)) + "</span>" + i("ChevronRight") + '<span class="badge info">' + i("Layers") + "Candidate · " + esc(selected.candidateBuild || selected.runId.slice(0, 18)) + "</span>" + (selected.axis ? '<span class="badge">' + esc(selected.axis) + '</span>' : "") + badge + "</div>" +
    '<div class="callout info" style="margin-bottom:16px">' + i("ShieldCheck") + "<div><strong>Controlled release comparison.</strong> Paired by controlled-input fingerprint <span class=\"mono\">" + esc(String(selected.fingerprint || "").slice(0, 16)) + "</span> on axis <strong>" + esc(selected.axis || "—") + "</strong>. " + (rep ? "Controlled: " + (ctrl?.controlled ? "yes" : "no") + " · " + (rep.missingPairs?.length || 0) + " missing pairs." : "Loading report…") + "</div></div>" +
    metrics + '<div class="split wide-left"><div class="stack"><section class="panel"><div class="panel-head"><div><h2>Controlled comparison matrix</h2><div class="cell-sub">One row per controlled-input scope and comparable build/profile pair · click a row to inspect the paired diff</div></div>' + gap + '<span class="badge">' + compareRows.length + ' pairs</span></div><div class="table-wrap"><table class="tbl compare-table"><thead><tr><th>Suite</th><th>Baseline</th><th>Candidate</th><th>Δ</th><th>Status</th><th></th></tr></thead><tbody>' + rows + "</tbody></table></div>" + compareDetailHTML(selected) + '</section></div><div class="stack">' + controlled + history + "</div></div>";
}
