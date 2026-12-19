/* Wired console — regression triage queue with auditable transitions. */
function wireTriageItems() {
  const items = triageQueue?.items || [];
  const filter = state.triageFilter || "all";
  return items.filter((item) => filter === "all" || item.regression?.status === filter);
}
function triageHTML() {
  const counts = triageQueue?.counts || { open: 0, confirmed: 0, waived: 0, resolved: 0 };
  const filters = [["all", "All"], ["open", "Open"], ["confirmed", "Triaging"], ["waived", "Accepted"], ["resolved", "Resolved"]];
  const tabs = filters.map(([id, label]) => '<button class="' + ((state.triageFilter || "all") === id ? "active" : "") + '" onclick="setTriageFilter(\'' + id + '\')">' + label + ' <span class="tab-n">' + (id === "all" ? (triageQueue?.items || []).length : counts[id] || 0) + "</span></button>").join("");
  const items = wireTriageItems();
  const rows = items.map((item) => {
    const r = item.regression || {}, triage = item.triage || {};
    const statusLabel = { open: "Open", confirmed: "Triaging", waived: "Accepted", resolved: "Resolved" }[r.status] || r.status;
    const actions = [];
    if (r.status === "open") actions.push(btn("Confirm", "wireOpenTriageModal('" + esc(r.id) + "','confirm')", "btn sm mint"));
    if (r.status === "open" || r.status === "confirmed") {
      actions.push(btn("Resolve", "wireOpenTriageModal('" + esc(r.id) + "','resolve')", "btn sm"));
      actions.push(btn("Waive", "wireOpenTriageModal('" + esc(r.id) + "','waive')", "btn sm ghost"));
    }
    if (r.status === "resolved" || r.status === "waived") actions.push(btn("Reopen", "wireOpenTriageModal('" + esc(r.id) + "','reopen')", "btn sm"));
    actions.push(btn("Note", "wireOpenTriageModal('" + esc(r.id) + "','note')", "btn sm ghost"));
    return '<tr><td><div class="cell-main">' + esc(r.taskId || "—") + '</div><div class="cell-sub mono">' + esc(String(r.id || "").slice(0, 12)) + " · " + esc(r.classification || "regressed") + '</div></td><td><span class="badge ' + (r.status === "resolved" ? "good" : r.status === "confirmed" ? "warn" : r.status === "waived" ? "" : "bad") + '">' + esc(statusLabel) + '</span>' + (item.stale ? ' <span class="badge warn">Stale</span>' : "") + '</td><td>' + esc(triage.owner || r.owner || "Unassigned") + '</td><td class="mono">' + esc(item.ageDays ?? "—") + 'd</td><td class="mono">' + (Number(r.deltaPp || 0) > 0 ? "+" : "") + esc(r.deltaPp ?? 0) + ' pts</td><td>' + ((triage.history || r.history || []).length) + ' events' + (triage.linkedFixRunId ? '<div class="tiny muted mono">fix ' + esc(String(triage.linkedFixRunId).slice(0, 12)) + "</div>" : "") + '</td><td><div class="rowflex" style="gap:5px">' + actions.join("") + "</div></td><td>" + btn("Open", "openIssue('" + esc(r.id) + "')", "btn sm ghost") + "</td></tr>";
  }).join("");
  return '<header class="page-head"><div><h1>Regression triage</h1><p>Prioritize regressions by severity and age, confirm or waive with a recorded reason, resolve with a note or linked fix run, and reopen if needed.</p></div><div class="rowflex">' + btn(i("RefreshCw") + "Refresh queue", "wireRefreshTriage()", "btn") + btn("Compare", "go('compare')", "btn primary") + "</div></header>" +
    '<div class="metrics" style="margin-bottom:16px"><div class="metric"><div class="label">Open</div><div class="num">' + (counts.open || 0) + '</div><div class="sub">needs first review</div></div><div class="metric"><div class="label">Triaging</div><div class="num">' + (counts.confirmed || 0) + '</div><div class="sub">confirmed regressions</div></div><div class="metric"><div class="label">Accepted</div><div class="num">' + (counts.waived || 0) + '</div><div class="sub">waived with reason</div></div><div class="metric"><div class="label">Resolved</div><div class="num">' + (counts.resolved || 0) + '</div><div class="sub">verified fixes</div></div></div>' +
    '<section class="panel"><div class="panel-head"><div class="tabs">' + tabs + '</div>' + gap + '<span class="tiny muted">Queue age and stale flags come from the regression store</span></div>' +
    (rows ? '<div class="table-wrap"><table class="tbl"><thead><tr><th>Regression</th><th>Status</th><th>Owner</th><th>Age</th><th>Delta</th><th>History</th><th>Actions</th><th></th></tr></thead><tbody>' + rows + "</tbody></table></div>" : '<div class="empty">' + i("CircleCheck") + "<h3>Nothing to triage</h3><p>No regressions match this filter. Paired controlled comparisons record regressions automatically.</p>" + btn("Open compare", "go('compare')", "btn primary") + "</div>") + "</section>";
}
function setTriageFilter(value) { state.triageFilter = value; render(); }
async function wireRefreshTriage() {
  try { await wireLoadAllData(); toast("Triage queue refreshed"); render(); } catch (e) { toast("Refresh failed: " + e.message); }
}
function wireOpenTriageModal(id, action) {
  const item = (triageQueue?.items || []).find((x) => x.regression?.id === id);
  const r = item?.regression || {};
  const titles = { confirm: "Confirm regression", resolve: "Resolve regression", waive: "Waive regression", reopen: "Reopen regression", note: "Add triage note", link_fix: "Link fix run" };
  const noteRequired = action === "resolve" || action === "waive";
  openModal(modalHead(titles[action] || "Triage regression", (r.taskId || id) + " · " + (r.classification || "regressed")) +
    '<dl class="kv" style="margin-bottom:10px"><dt>Regression</dt><dd class="mono">' + esc(id) + '</dd><dt>Current status</dt><dd>' + esc(r.status || "open") + '</dd><dt>Candidate run</dt><dd class="mono">' + esc(r.candidateRunId || "—") + '</dd></dl>' +
    '<div class="field"><label>Note' + (noteRequired ? " (required)" : " (optional)") + '</label><textarea id="triage-note" placeholder="Reason, evidence or next step…"></textarea></div>' +
    '<div class="form-grid" style="margin-top:10px"><div class="field"><label>Owner (optional)</label><input id="triage-owner" placeholder="Local owner"></div>' + (action === "resolve" || action === "link_fix" ? '<div class="field"><label>Linked fix run ID (optional)</label><input id="triage-fix" placeholder="run_…"></div>' : "") + '</div>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("Save") + "Apply " + esc(action), "wireConfirmTriage('" + esc(id) + "','" + esc(action) + "')", "btn primary") + "</div>", "medium");
}
async function wireConfirmTriage(id, action) {
  const note = ($("triage-note")?.value || "").trim();
  const owner = ($("triage-owner")?.value || "").trim();
  const linkedFixRunId = ($("triage-fix")?.value || "").trim();
  if ((action === "resolve" || action === "waive") && !note) { toast("A note is required for this triage action"); return; }
  try {
    await wireApi("/api/regression-triage/" + encodeURIComponent(id), { method: "POST", body: {
      action, actor: "local-owner", ...(note ? { note } : {}), ...(owner ? { owner } : {}), ...(linkedFixRunId ? { linkedFixRunId } : {})
    }});
    closeBox(); await wireLoadAllData(); toast("Triage updated · " + action); render();
  } catch (e) { toast("Triage update failed: " + e.message); }
}
