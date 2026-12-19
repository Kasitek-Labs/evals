/* Wired console — regressions, connections and search. */
function openIssue(id) { state.issueId = id; go("regression"); }
function regressionsHTML() {
  const counts = { all: issues.length };
  ["Open", "Triaging", "Accepted", "Resolved"].forEach((s) => { counts[s] = issues.filter((x) => x.status === s).length; });
  const tabs = [["all", "All"], ["Open", "Open"], ["Triaging", "Triaging"], ["Accepted", "Accepted"], ["Resolved", "Resolved"]].map(([id, label]) => '<button class="' + (state.issueFilter === id ? "active" : "") + '" onclick="setIssueFilter(\'' + id + '\')">' + label + ' <span class="tab-n">' + counts[id] + "</span></button>").join("");
  const list = issues.filter((x) => state.issueFilter === "all" || x.status === state.issueFilter);
  const rows = list.map((x) => '<tr class="clickable" onclick="openIssue(\'' + x.id + '\')"><td><div class="cell-main">' + esc(x.title) + '</div><div class="cell-sub mono">' + esc(x.id.slice(0, 8)) + " · opened " + esc(x.opened) + '</div></td><td><div class="cell-main">' + esc(x.suite) + '</div><div class="cell-sub">' + esc(x.caseName) + "</div></td><td>" + severityBadge(x.severity) + "</td><td>" + issueStatusBadge(x.status) + "</td><td>" + esc(x.owner) + '</td><td class="muted">' + esc(x.category) + '</td><td class="muted">' + i("ChevronRight") + "</td></tr>").join("");
  return '<header class="page-head"><div><h1>Regressions</h1><p>Track failures that matter across releases, with an owner, linked evidence and an auditable lifecycle.</p></div><div class="rowflex">' + btn(i("Download") + "Export regressions", "wireDownloadJson(issues.map(x=>x.raw||x),'regressions.json')", "btn") + btn(i("Plus") + "New regression", "toast('Regressions are recorded automatically by paired comparisons')", "btn") + "</div></header>" +
    '<div class="callout warn" style="margin-bottom:16px">' + i("GitBranch") + "<div><strong>" + openIssues() + " regressions still need attention.</strong> Resolving a regression records evidence and history; it does not rewrite a baseline on its own.</div>" + btn("Review baselines", "go('compare')", "btn sm") + "</div>" +
    '<section class="panel"><div class="panel-head"><div class="tabs">' + tabs + '</div>' + gap + '<span class="tiny muted">Lifecycle: Open → Triaging → Accepted → Resolved</span></div>' +
    (rows ? '<div class="table-wrap"><table class="tbl reg-table"><thead><tr><th>Regression</th><th>Suite &amp; case</th><th>Severity</th><th>Status</th><th>Owner</th><th>Category</th><th></th></tr></thead><tbody>' + rows + "</tbody></table></div>" : '<div class="empty">' + i("CircleCheck") + "<h3>Nothing here</h3><p>No regressions match this filter. Run a paired comparison to record regressions automatically.</p></div>") +
    "</section>";
}
async function setIssueStatus(val) {
  const iss = issueById(state.issueId); if (!iss || iss.status === val) return;
  const status = WIRE_STATUS_TO_REAL[val] || "open";
  try {
    await wireApi("/api/regressions/" + encodeURIComponent(iss.realId || iss.id), { method: "PATCH", body: { status } });
    toast(iss.id.slice(0, 8) + " moved to " + val);
    await wireLoadAllData();
    render();
  } catch (e) { toast("Status update failed: " + e.message); }
}
function setIssueOwner(val) {
  const iss = issueById(state.issueId); if (!iss || iss.owner === val) return;
  iss.owner = val;
  iss.history.push({ t: "Owner set to " + val, d: "Assignment updated from the regression detail.", when: "just now", who: "Local session" });
  toast(iss.id.slice(0, 8) + " assigned to " + val + " · local session only");
  render();
}
async function saveIssueNote() {
  const iss = issueById(state.issueId), el = $("issue-note"), v = el ? el.value.trim() : "";
  if (!iss) return;
  if (!v) { toast("Write a note before saving"); return; }
  try {
    await wireApi("/api/regressions/" + encodeURIComponent(iss.realId || iss.id), { method: "PATCH", body: { status: WIRE_STATUS_TO_REAL[iss.status] || "open", note: v } });
    toast("Note saved to " + iss.id.slice(0, 8));
    await wireLoadAllData();
    render();
  } catch (e) { toast("Note save failed: " + e.message); }
}
function wireIssueBundles(iss) {
  const cand = runs.find((r) => r.runId === iss.candidateRunId);
  const base = runs.find((r) => r.runId === iss.baselineRunId);
  return { candidate: cand?.id || "", baseline: base?.id || "", candRun: cand, baseRun: base };
}
async function wireLoadIssueTraces(iss) {
  if (!iss || iss._traces || iss._traceLoading) return;
  const b = wireIssueBundles(iss);
  if (!b.candidate || !b.baseline) { iss._traces = { baseline: [], candidate: [], diff: {} }; iss._traceError = "Run bundles for this regression are not present under results/"; return; }
  iss._traceLoading = true;
  try {
    const trialNum = Number(String(iss.trialId || "").split(":").pop()) || 1;
    const res = await wireApi(`/api/compare/trace?baseline=${encodeURIComponent(b.baseline)}&candidate=${encodeURIComponent(b.candidate)}&taskId=${encodeURIComponent(iss.caseName)}&trial=${trialNum}`);
    iss._traces = { baseline: wireTraceFromAtif(res.baseline), candidate: wireTraceFromAtif(res.candidate), diff: res.diff || {} };
  } catch (e) { iss._traceError = e.message; iss._traces = { baseline: [], candidate: [], diff: {} }; }
  finally { iss._traceLoading = false; if (state.page === "regression") render(); }
}
function regressionDetailHTML() {
  const iss = issues.find((x) => x.id === state.issueId) || issues[0];
  if (!iss) return '<div class="empty">' + i("GitBranch") + "<h3>No regressions recorded</h3><p>Compare two runs of the same suite to detect regressions.</p>" + btn("Open compare", "go('compare')", "btn primary") + "</div>";
  if (!state.issueId) state.issueId = iss.id;
  const b = wireIssueBundles(iss);
  const row = compareRows.find((r) => r.runId === b.candidate || r.baseRunId === b.candidate) || compareRows.find((r) => r.suiteId === b.candRun?.suiteId);
  if (!iss._traces && !iss._traceLoading) wireLoadIssueTraces(iss);
  const linkedRun = runs.find((r) => r.id === iss.runId);
  const hist = iss.history.map((h, k) => '<div class="timeline-item ' + (k === iss.history.length - 1 ? "active" : "") + '"><div class="t">' + esc(h.t) + '</div><div class="d">' + esc(h.d) + '</div><div class="d">' + esc(h.who) + " · " + esc(h.when) + "</div></div>").join("");
  const yaml = '<div class="codebox">id: ' + esc(iss.id) + "\nsuite: " + esc((iss.suite || "suite").toLowerCase().replace(/\s+/g, "-")) + "\ncase: " + esc(iss.caseName) + "\nclassification: " + esc(iss.classification || "regressed") + "\nbaseline_run: " + esc(iss.baselineRunId || "—") + "\ncandidate_run: " + esc(iss.candidateRunId || "—") + "\nstatus: " + esc((WIRE_STATUS_TO_REAL[iss.status] || "open")) + "</div>";
  const raw = iss.raw || {};
  const traceBlock = iss._traceLoading && !iss._traces
    ? '<div class="callout info tiny">' + i("CircleDashed") + "<div>Loading paired trial traces from <span class=\"mono\">/api/compare/trace</span>…</div></div>"
    : '<div class="diff-grid"><div class="diff-side"><div class="diff-head"><span class="badge">' + i("Layers") + "Baseline · " + esc((b.baseline || String(iss.baselineRunId || "").slice(0, 12))) + '</span><span class="badge ' + (raw.baselinePassed > 0 ? "good" : "bad") + '">' + i(raw.baselinePassed > 0 ? "CircleCheck" : "CircleX") + (raw.baselinePassed > 0 ? "Passed" : "Failed") + "</span></div>" + traceHTML(iss._traces?.baseline || []) + '</div><div class="diff-side candidate"><div class="diff-head"><span class="badge">' + i("Layers") + "Candidate · " + esc((b.candidate || String(iss.candidateRunId || "").slice(0, 12))) + '</span><span class="badge ' + (raw.candidatePassed > 0 ? "good" : "bad") + '">' + i(raw.candidatePassed > 0 ? "CircleCheck" : "CircleX") + (raw.candidatePassed > 0 ? "Passed" : "Failed") + "</span></div>" + traceHTML(iss._traces?.candidate || []) + "</div></div>" + (iss._traceError ? '<div class="callout warn tiny" style="margin-top:10px">' + i("AlertTriangle") + "<div>" + esc(iss._traceError) + "</div></div>" : "");
  return '<div class="crumbs">' + btn("Regressions", "go('regressions')") + i("ChevronRight") + "<span>" + esc(iss.id.slice(0, 8)) + '</span></div>' +
    '<header class="page-head"><div><div class="rowflex" style="margin-bottom:6px"><h1>' + esc(iss.title) + "</h1>" + issueStatusBadge(iss.status) + severityBadge(iss.severity) + '</div><p><span class="mono">' + esc(iss.id.slice(0, 8)) + "</span> · " + esc(iss.suite) + " · opened " + esc(iss.opened) + " · owner " + esc(iss.owner) + '</p></div><div class="rowflex">' + btn("All regressions", "go('regressions')", "btn") + (b.candidate ? btn(i("Play") + "Open failing run", "openRun('" + b.candidate + "','" + iss.trialId + "')", "btn primary") : "") + "</div></header>" +
    '<div class="split wide-left"><div class="stack">' +
    '<section class="panel"><div class="panel-head"><h2>What changed</h2>' + gap + '<span class="badge ' + (iss.status === "Resolved" ? "good" : "info") + '">' + (iss.status === "Resolved" ? "Verified fix" : "Needs decision") + '</span></div><div class="panel-body"><p style="margin-bottom:13px">' + esc(iss.description) + '</p><div class="grid2"><div class="callout good tiny">' + i("CircleCheck") + "<div><strong>Expected</strong><br>" + esc(iss.expected) + '</div></div><div class="callout bad tiny">' + i("CircleX") + "<div><strong>Observed</strong><br>" + esc(iss.observed) + "</div></div></div></div></section>" +
    '<section class="panel"><div class="panel-head"><div><h2>Trial evidence</h2><div class="cell-sub">' + esc(iss.caseName) + " · " + esc(iss.trialId) + ' · same case ID in both runs</div></div>' + gap + (b.candidate ? btn("Inspect failing trial", "openRun('" + b.candidate + "','" + iss.trialId + "')", "btn sm") : "") + '</div><div class="panel-body">' + traceBlock + "</div></section>" +
    '<section class="panel"><div class="panel-head"><h2>History</h2>' + gap + '<span class="badge">' + iss.history.length + ' events</span></div><div class="panel-body"><div class="timeline">' + hist + '</div><div class="divider"></div><div class="section-title">Add a note</div><div class="field"><textarea id="issue-note" placeholder="Record a triage decision, suspected cause or fix verification…">' + esc(iss.note || "") + '</textarea></div><div class="rowflex" style="margin-top:9px">' + btn(i("Save") + "Save note", "saveIssueNote()", "btn sm") + '<span class="tiny muted">Saved to the regression record in the local store.</span></div></div></section>' +
    '</div><div class="stack">' +
    '<section class="panel"><div class="panel-head"><h2>Details</h2></div><div class="panel-body"><div class="rowflex" style="margin-bottom:13px"><div class="field grow"><label>Lifecycle status</label><select onchange="setIssueStatus(this.value)">' + ["Open", "Triaging", "Accepted", "Resolved"].map((s) => "<option" + sel(s, iss.status) + ">" + s + "</option>").join("") + '</select></div><div class="field grow"><label>Owner (local session)</label><select onchange="setIssueOwner(this.value)">' + ["Unassigned", "Local owner"].map((s) => "<option" + sel(s, iss.owner) + ">" + s + "</option>").join("") + '</select></div></div><dl class="kv"><dt>Regression</dt><dd class="mono">' + esc(iss.id.slice(0, 8)) + "</dd><dt>Suite</dt><dd>" + esc(iss.suite) + "</dd><dt>Test case</dt><dd>" + esc(iss.caseName) + '</dd><dt>Failing trial</dt><dd>' + (b.candidate ? '<button class="text-link" onclick="openRun(\'' + b.candidate + "','" + iss.trialId + "')\">" + esc(iss.trialId) + " · open trial " + arrow + "</button>" : esc(iss.trialId)) + '</dd><dt>Linked run</dt><dd>' + (b.candidate ? '<button class="text-link" onclick="openRun(\'' + b.candidate + "')\">" + esc(linkedRun ? linkedRun.name : b.candidate) + " " + arrow + "</button>" : "Bundle not in results/") + '</dd><dt>Comparison</dt><dd>' + (row ? '<button class="text-link" onclick="state.compareRow=\'' + row.id + "';go('compare')\">" + esc(row.suite) + " diff " + arrow + "</button>" : "No paired comparison") + "</dd><dt>Classification</dt><dd>" + esc(iss.classification || "regressed") + "</dd><dt>Opened</dt><dd>" + esc(iss.opened) + "</dd></dl></div></section>" +
    '<section class="panel"><div class="panel-head"><h2>Portable reference</h2></div><div class="panel-body">' + yaml + '<p class="tiny muted" style="margin-top:10px">Regression references are portable across CLI and local UI. Evidence stays in the run bundle.</p></div></section>' +
    '<div class="callout ' + (iss.status === "Resolved" ? "good" : "info") + '">' + i(iss.status === "Resolved" ? "CircleCheck" : "ShieldCheck") + "<div><strong>" + (iss.status === "Resolved" ? "Resolution recorded" : "Gating rule") + "</strong><br>" + (iss.status === "Resolved" ? "This regression no longer blocks promotion in its scope. History remains intact." : "Open and triaging regressions linked to a candidate block suite baseline promotion in Evidence.") + "</div></div>" +
    "</div></div>";
}
