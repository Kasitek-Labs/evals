/* Wired console — saved regression plans, presets, matrix previews and plan executions. */
let planPresets = [];
function wireVerdictForExecution(ex) {
  return ex?.gateVerdict || gateVerdicts.find((v) => v.planExecutionId === ex.id) || null;
}
function wireVerdictBadge(v) {
  if (!v) return '<span class="badge">No verdict</span>';
  return '<span class="badge ' + (v.verdict === "pass" ? "good" : v.verdict === "fail" ? "bad" : "warn") + '">' + i(v.verdict === "pass" ? "CircleCheck" : v.verdict === "fail" ? "CircleX" : "AlertTriangle") + esc(v.verdict) + "</span>";
}
function wirePlanStatusBadge(rec) {
  const status = rec.status || "published";
  return '<span class="badge ' + (status === "published" ? "good" : status === "archived" ? "" : "warn") + '">' + esc(status) + "</span>";
}
function wirePlanFreshnessHTML(rec) {
  const f = rec.freshness || {};
  const staleProfiles = f.staleProfiles || [], staleSuites = f.staleSuites || [];
  if (!staleProfiles.length && !staleSuites.length) return '<span class="badge good">Fresh</span>';
  return '<span class="badge warn">' + (staleProfiles.length + staleSuites.length) + " stale</span>";
}
function plansHTML() {
  const rows = regressionPlans.map((rec) => {
    const p = rec.plan || {};
    const profilesLabel = (p.profiles || []).map((e) => e.profileId + (e.profileRevision ? "@r" + e.profileRevision : "")).join(", ");
    const suitesLabel = [...new Set((p.profiles || []).flatMap((e) => e.suites || []))].join(", ");
    return '<tr class="clickable" onclick="wireOpenPlan(\'' + esc(p.id) + '\')"><td><div class="cell-main">' + esc(p.name || p.id) + '</div><div class="cell-sub mono">' + esc(p.id) + " · r" + esc(rec.revision || 1) + '</div></td><td><span class="badge ' + (p.comparisonMode === "agent-change" ? "info" : "") + '">' + esc(p.comparisonMode || "platform-release") + '</span></td><td>' + esc(p.target?.targetId || p.target?.targetPath || "—") + '</td><td><div class="cell-sub">' + esc(profilesLabel || "—") + '</div><div class="tiny muted mono">' + esc(suitesLabel || "") + '</div></td><td>' + wirePlanFreshnessHTML(rec) + '</td><td>' + wirePlanStatusBadge(rec) + '</td><td class="muted">' + i("ChevronRight") + "</td></tr>";
  }).join("");
  const executions = planExecutions.slice(0, 25).map((ex) => {
    const verdict = wireVerdictForExecution(ex);
    const jobs = ex.jobs || [];
    const done = jobs.filter((j) => j.status === "completed").length;
    const failed = jobs.filter((j) => j.status === "failed").length;
    const statusTone = ex.status === "completed" ? "good" : ex.status === "failed" ? "bad" : ex.status === "cancelled" ? "warn" : "info";
    return '<tr class="clickable" onclick="wireOpenExecution(\'' + esc(ex.id) + '\')"><td><div class="cell-main mono">' + esc(ex.id.slice(0, 16)) + '</div><div class="cell-sub">' + esc(ex.planId) + " · r" + esc(ex.planRevision) + (ex.parentExecutionId ? " · rerun of " + esc(String(ex.parentExecutionId).slice(0, 8)) : "") + '</div></td><td><span class="badge ' + statusTone + '">' + esc(ex.status) + '</span></td><td class="mono">' + done + "/" + jobs.length + (failed ? ' <span class="bad">· ' + failed + " failed</span>" : "") + '</td><td>' + wireVerdictBadge(verdict) + '</td><td class="tiny muted">' + esc(wireDate(ex.createdAt)) + '</td><td class="muted">' + i("ChevronRight") + "</td></tr>";
  }).join("");
  return '<header class="page-head"><div><h1>Regression plans</h1><p>Saved, versioned plans map profiles to suites and release rules. Each execution runs isolated jobs and persists a gate verdict.</p></div><div class="rowflex">' + btn(i("Upload") + "Import plan", "wireOpenPlanImport()", "btn") + btn(i("Plus") + "New from preset", "wireOpenPresetModal()", "btn primary") + "</div></header>" +
    '<div class="callout info" style="margin-bottom:16px">' + i("FlaskConical") + "<div><strong>Two controlled axes.</strong> Platform release fixes profiles and suites while varying the platform build; agent change fixes the platform build while varying the profile revision. Baselines are resolved per controlled-input fingerprint and never auto-promoted.</div>" + btn("Run quick smoke", "wireRunQuickSmoke()", "btn sm") + "</div>" +
    '<section class="panel" style="margin-bottom:16px"><div class="panel-head"><div><h2>Saved plans</h2><div class="cell-sub">' + regressionPlans.length + ' plan revisions · presets available for smoke, release, memory/runtime/tools, model change and nightly</div></div>' + gap + '<span class="badge">' + regressionPlans.length + ' plans</span></div>' +
    (rows ? '<div class="table-wrap"><table class="tbl"><thead><tr><th>Plan</th><th>Mode</th><th>Target</th><th>Profiles &amp; suites</th><th>Freshness</th><th>Status</th><th></th></tr></thead><tbody>' + rows + "</tbody></table></div>" : '<div class="empty">' + i("FlaskConical") + "<h3>No regression plans yet</h3><p>Create one from a preset to get a controlled matrix and gate rules.</p>" + btn("New from preset", "wireOpenPresetModal()", "btn primary") + "</div>") + "</section>" +
    '<section class="panel"><div class="panel-head"><div><h2>Plan executions</h2><div class="cell-sub">Isolated per-case runs · resumable and cancellable · gate verdicts persisted</div></div>' + gap + btn(i("RefreshCw") + "Refresh", "wireRefreshPlans()", "btn sm") + "</div>" +
    (executions ? '<div class="table-wrap"><table class="tbl"><thead><tr><th>Execution</th><th>Status</th><th>Jobs</th><th>Gate</th><th>Created</th><th></th></tr></thead><tbody>' + executions + "</tbody></table></div>" : '<div class="empty">' + i("Play") + "<h3>No plan executions yet</h3><p>Open a plan and run it to create an isolated matrix execution.</p></div>") + "</section>";
}
async function wireRefreshPlans() {
  try { await wireLoadAllData(); toast("Plans and executions refreshed"); render(); } catch (e) { toast("Refresh failed: " + e.message); }
}
function wireScheduleExecutionPoll() {
  if (state._planPollTimer) return;
  const active = planExecutions.some((ex) => ex.status === "queued" || ex.status === "running");
  if (!active) return;
  state._planPollTimer = setTimeout(async () => {
    state._planPollTimer = null;
    try { await wireLoadAllData(); if (state.page === "plans") render(); } catch {}
    wireScheduleExecutionPoll();
  }, 1800);
}
function wireOpenPresetModal() {
  const cards = planPresets.map((preset) => '<div class="capture-card"><div class="rowflex" style="margin-bottom:6px"><div class="grow"><div class="cell-main">' + esc(preset.name) + '</div><div class="cell-sub mono">' + esc(preset.id) + " · " + esc(preset.comparisonMode) + (preset.schedule ? " · schedule " + esc(preset.schedule) : "") + '</div></div><span class="badge">' + ((preset.plan?.profiles || []).length) + ' profiles</span></div><p class="tiny muted" style="margin-bottom:9px">' + esc(preset.description || "") + '</p><div class="rowflex">' + btn(i("Plus") + "Create from preset", "wireCreatePlanFromPreset('" + esc(preset.id) + "')", "btn sm primary") + "</div></div>").join("");
  openModal(modalHead("New regression plan from preset", "Presets include quick smoke, full release, memory/runtime/tools, model change and nightly schedule.") + (cards || '<div class="tiny muted">Loading presets…</div>') + '<div class="modal-actions">' + btn("Close", "closeBox()", "btn") + "</div>", "wide");
  if (!planPresets.length) wireApi("/api/regression-plans/presets").then((res) => { planPresets = res.presets || []; if (state.page === "plans") wireOpenPresetModal(); }).catch(() => {});
}
async function wireCreatePlanFromPreset(presetId) {
  try {
    const res = await wireApi("/api/regression-plans", { method: "POST", body: { preset: presetId, actor: "local-owner" } });
    closeBox(); await wireLoadAllData();
    toast("Plan created · " + (res.record?.plan?.id || presetId));
    render();
  } catch (e) { toast("Plan create failed: " + e.message); }
}
function wireOpenPlanImport() {
  openModal(modalHead("Import regression plan", "Paste an exported plan JSON document.") +
    '<div class="field"><label>Plan export JSON</label><textarea id="plan-import-json" style="min-height:240px" placeholder=\'{"schemaVersion":"1.0","plan":{...}}\'></textarea></div>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("Upload") + "Import plan", "wireImportPlanJson()", "btn primary") + "</div>", "medium");
}
async function wireImportPlanJson() {
  let parsed;
  try { parsed = JSON.parse($("plan-import-json")?.value || ""); } catch { toast("Plan JSON is invalid"); return; }
  try {
    await wireApi("/api/regression-plans/import", { method: "POST", body: { export: parsed, actor: "local-owner" } });
    closeBox(); await wireLoadAllData(); toast("Plan imported"); render();
  } catch (e) { toast("Plan import failed: " + e.message); }
}
async function wireOpenPlan(id) {
  try {
    const [detail, previewRes] = await Promise.all([
      wireApi("/api/regression-plans/" + encodeURIComponent(id)),
      wireApi("/api/regression-plans/" + encodeURIComponent(id) + "/preview").catch(() => ({ preview: null }))
    ]);
    const rec = detail.record || detail;
    const preview = previewRes.preview || null;
    state._planDetail = { record: rec, preview };
    wirePlanDetailModal(rec, preview);
  } catch (e) { toast("Plan detail failed: " + e.message); }
}
function wirePlanDetailModal(rec, preview) {
  const p = rec.plan || rec;
  const blockers = preview?.missingSetup || [], warnings = preview?.warnings || [];
  const matrixRows = (preview?.matrix || []).slice(0, 40).map((j) => '<tr><td class="mono">' + esc(j.profileId) + "@r" + esc(j.profileRevision) + '</td><td class="mono">' + esc(j.suiteId) + '</td><td class="mono">' + esc(j.caseId) + '</td><td class="mono">' + esc(j.repetition) + '</td><td>' + (j.mandatory ? '<span class="badge">mandatory</span>' : "") + (j.critical ? ' <span class="badge bad">critical</span>' : "") + "</td></tr>").join("");
  const staleProfiles = preview?.staleProfiles || [], staleSuites = preview?.staleSuites || [];
  openModal(modalHead("Plan · " + esc(p.name || p.id), "r" + esc(rec.revision || 1) + " · " + esc(p.comparisonMode) + " · target " + esc(p.target?.targetId || p.target?.targetPath || "—")) +
    '<div class="rowflex" style="margin-bottom:10px"><span class="badge ' + (p.comparisonMode === "agent-change" ? "info" : "good") + '">' + esc(p.comparisonMode) + '</span><span class="badge">axis ' + esc(preview?.axis || (p.comparisonMode === "agent-change" ? "agent" : "platform")) + '</span><span class="badge">' + esc(rec.contentHash?.slice(0, 16) || "") + '</span>' + wirePlanStatusBadge(rec) + gap + (preview ? '<span class="badge ' + (preview.ok ? "good" : "bad") + '">' + (preview.ok ? "Ready" : "Blocked") + "</span>" : "") + "</div>" +
    (preview ? '<div class="metrics" style="margin-bottom:12px"><div class="metric"><div class="label">Matrix jobs</div><div class="num">' + esc(preview.counts?.executions ?? 0) + '</div><div class="sub">' + esc(preview.counts?.cases ?? 0) + " cases · " + esc(preview.counts?.profiles ?? 0) + " profiles</div></div><div class=\"metric\"><div class=\"label\">Suites</div><div class=\"num\">" + esc(preview.counts?.suites ?? 0) + '</div><div class="sub">' + esc(preview.comparisonMode) + '</div></div><div class="metric"><div class="label">Estimated cost</div><div class="num">$' + Number(preview.estimatedCostUsd || 0).toFixed(2) + '</div><div class="sub">max cost ' + (p.maxCostUsd != null ? "$" + Number(p.maxCostUsd).toFixed(2) : "not set") + '</div></div><div class="metric"><div class="label">Gate rules</div><div class="num">' + esc(p.gateRules?.minGradableCoverage != null ? Math.round(p.gateRules.minGradableCoverage * 100) + "%" : "—") + '</div><div class="sub">coverage · max drop ' + esc(p.gateRules?.maxPassRateDropPp ?? "—") + ' pts</div></div></div>' : "") +
    (blockers.length ? '<div class="callout bad tiny" style="margin-bottom:10px">' + i("AlertTriangle") + "<div><strong>Setup blockers:</strong> " + esc(blockers.map((b) => b.message || b.code).join("; ")) + "</div></div>" : "") +
    (warnings.length ? '<div class="callout warn tiny" style="margin-bottom:10px">' + i("AlertTriangle") + "<div><strong>Warnings:</strong> " + esc(warnings.map((b) => b.message || b.code).join("; ")) + "</div></div>" : "") +
    ((staleProfiles.length || staleSuites.length) ? '<div class="callout warn tiny" style="margin-bottom:10px">' + i("History") + "<div><strong>Stale references:</strong> " + esc([...staleProfiles.map((s) => s.profileId + " planned r" + s.plannedRevision + " latest r" + s.latestRevision), ...staleSuites.map((s) => s.suiteId + " hash changed")].join("; ")) + "</div></div>" : "") +
    '<div class="split even"><div class="stack"><div class="section-title">Plan definition</div><div class="codebox" style="max-height:240px">' + esc(JSON.stringify(p, null, 2)) + "</div>" +
    '<div class="rowflex" style="margin-top:9px">' + btn(i("Play") + "Run plan", "wireLaunchPlan('" + esc(p.id) + "')", "btn sm primary") + btn("Validate", "wireValidatePlan('" + esc(p.id) + "')", "btn sm") + btn("Export", "wireDownload('/api/regression-plans/" + encodeURIComponent(p.id) + "/export','plan-" + esc(p.id) + ".json')", "btn sm") + btn("Duplicate", "wireDuplicatePlan('" + esc(p.id) + "')", "btn sm ghost") + (rec.status === "archived" ? "" : btn("Archive", "wireArchivePlan('" + esc(p.id) + "')", "btn sm danger")) + "</div></div>" +
    '<div class="stack"><div class="section-title">Matrix preview' + (preview?.matrix?.length > 40 ? " (first 40)" : "") + '</div>' + (matrixRows ? '<div class="table-wrap" style="max-height:300px;overflow:auto"><table class="tbl"><thead><tr><th>Profile</th><th>Suite</th><th>Case</th><th>Rep</th><th>Flags</th></tr></thead><tbody>' + matrixRows + "</tbody></table></div>" : '<div class="tiny muted">' + (preview ? "No matrix jobs." : "Preview unavailable.") + "</div>") +
    '<div class="callout info tiny" style="margin-top:10px">' + i("Lock") + "<div>Every job runs in an isolated child run with its own control manifest. Baselines resolve per controlled-input fingerprint; promotion is always explicit.</div></div></div></div>" +
    '<div class="modal-actions">' + btn("Close", "closeBox()", "btn") + "</div>", "wide");
}
async function wireValidatePlan(id) {
  try {
    const res = await wireApi("/api/regression-plans/preview", { method: "POST", body: { id } });
    const preview = res.preview || {};
    toast(preview.ok ? "Plan valid · " + (preview.counts?.executions ?? 0) + " jobs" : "Plan blocked · " + (preview.missingSetup || []).map((b) => b.message).join("; ").slice(0, 120));
    if (state._planDetail?.record) { state._planDetail.preview = preview; wirePlanDetailModal(state._planDetail.record, preview); }
  } catch (e) { toast("Validation failed: " + e.message); }
}
async function wireDuplicatePlan(id) {
  const newId = window.prompt("New plan ID", id + "-copy");
  if (!newId) return;
  try {
    await wireApi("/api/regression-plans/" + encodeURIComponent(id) + "/duplicate", { method: "POST", body: { newId, actor: "local-owner" } });
    closeBox(); await wireLoadAllData(); toast("Plan duplicated · " + newId); render();
  } catch (e) { toast("Duplicate failed: " + e.message); }
}
async function wireArchivePlan(id) {
  try {
    await wireApi("/api/regression-plans/" + encodeURIComponent(id) + "/archive", { method: "POST", body: { actor: "local-owner" } });
    closeBox(); await wireLoadAllData(); toast("Plan archived"); render();
  } catch (e) { toast("Archive failed: " + e.message); }
}
function wireRunQuickSmoke() {
  const rec = regressionPlans.find((entry) => entry.plan?.preset === "quick-smoke" || entry.plan?.id === "plan-quick-smoke" || entry.plan?.id === "quick-smoke");
  if (rec) return wireLaunchPlan(rec.plan.id);
  wireOpenPresetModal();
}

async function wireLaunchPlan(id, extra = {}) {
  try {
    const res = await wireApi("/api/plan-executions", { method: "POST", body: { planId: id, actor: "local-owner", ...extra } });
    closeBox();
    await wireLoadAllData();
    toast(res.existing ? "Existing execution reused · " + String(res.executionId).slice(0, 12) : "Plan execution queued · " + String(res.executionId).slice(0, 12));
    render();
    wireScheduleExecutionPoll();
  } catch (e) {
    const detail = e.payload?.preview?.missingSetup ? " · " + e.payload.preview.missingSetup.map((b) => b.message).join("; ") : "";
    toast("Plan launch failed: " + e.message + detail);
  }
}
async function wireOpenExecution(id) {
  try {
    const res = await wireApi("/api/plan-executions/" + encodeURIComponent(id));
    wireExecutionModal(res.execution);
  } catch (e) { toast("Execution detail failed: " + e.message); }
}
function wireExecutionModal(ex) {
  const verdict = wireVerdictForExecution(ex);
  const jobs = ex.jobs || [];
  const jobRows = jobs.map((j) => {
    const attempts = (j.attempts || []).map((a) => "attempt " + a.attempt + ": " + a.status + (a.error ? " (" + a.error + ")" : "") + (a.runId ? " · run " + String(a.runId).slice(0, 12) : "")).join("; ");
    return '<tr><td class="mono">' + esc(j.job.jobId) + '</td><td><span class="badge ' + (j.status === "completed" ? "good" : j.status === "failed" ? "bad" : j.status === "cancelled" ? "warn" : "info") + '">' + esc(j.status) + '</span></td><td class="tiny muted">' + esc(attempts || "—") + '</td></tr>';
  }).join("");
  const reasons = (verdict?.reasons || []).map((r) => '<div class="check ' + (r.severity === "blocker" ? "bad" : "") + '">' + i(r.severity === "blocker" ? "CircleX" : r.severity === "inconclusive" ? "AlertTriangle" : "Info") + '<span><strong>' + esc(r.code) + '</strong><span class="sub">' + esc(r.message) + "</span></span></div>").join("");
  const pins = (ex.baselinePins || []).map((pin) => '<tr><td class="mono">' + esc(pin.profileId) + " / " + esc(pin.suiteId) + '</td><td><span class="badge ' + (pin.status === "resolved" ? "good" : "warn") + '">' + esc(pin.status) + '</span></td><td class="tiny muted mono">' + esc(pin.scopeKey || "") + (pin.baselineId ? " · " + esc(String(pin.baselineId).slice(0, 12)) : "") + "</td></tr>").join("");
  const failedIds = jobs.filter((j) => j.status === "failed" || j.status === "cancelled").map((j) => j.job.jobId);
  openModal(modalHead("Plan execution · " + esc(ex.id.slice(0, 16)), ex.planId + " r" + ex.planRevision + " · " + ex.comparisonMode + " · " + ex.status) +
    '<div class="rowflex" style="margin-bottom:10px"><span class="badge ' + (ex.status === "completed" ? "good" : ex.status === "failed" ? "bad" : ex.status === "cancelled" ? "warn" : "info") + '">' + esc(ex.status) + '</span>' + wireVerdictBadge(verdict) + '<span class="badge">' + esc(ex.actor || "local-owner") + '</span>' + (ex.idempotencyKey ? '<span class="badge mono">idempotent</span>' : "") + gap + '<span class="tiny muted">' + esc(wireDate(ex.createdAt)) + (ex.completedAt ? " → " + esc(wireDate(ex.completedAt)) : "") + "</span></div>" +
    (verdict ? '<div class="callout ' + (verdict.verdict === "pass" ? "good" : verdict.verdict === "fail" ? "bad" : "warn") + ' tiny" style="margin-bottom:10px">' + i(verdict.verdict === "pass" ? "CircleCheck" : verdict.verdict === "fail" ? "CircleX" : "AlertTriangle") + "<div><strong>Gate verdict: " + esc(verdict.verdict) + '</strong> · coverage ' + Number(verdict.coverage?.attempted || 0) + "/" + Number(verdict.coverage?.expected || 0) + " · attempted " + Number(verdict.attempted || 0) + " · gradable " + Number(verdict.gradable || 0) + (verdict.blockRelease ? " · blocks release" : "") + "</div></div>" : "") +
    (ex.error ? '<div class="callout bad tiny" style="margin-bottom:10px">' + i("AlertTriangle") + "<div>" + esc(ex.error) + "</div></div>" : "") +
    '<div class="split even"><div class="stack"><div class="section-title">Jobs · ' + jobs.length + '</div><div class="table-wrap" style="max-height:260px;overflow:auto"><table class="tbl"><thead><tr><th>Job</th><th>Status</th><th>Attempts</th></tr></thead><tbody>' + (jobRows || '<tr><td colspan="3"><span class="tiny muted">No jobs recorded.</span></td></tr>') + "</tbody></table></div>" +
    '<div class="rowflex" style="margin-top:9px">' + (ex.status === "queued" || ex.status === "running" ? btn("Cancel", "wireCancelExecution('" + esc(ex.id) + "')", "btn sm danger") : "") + (ex.status !== "completed" ? btn(i("Play") + "Resume", "wireResumeExecution('" + esc(ex.id) + "')", "btn sm") : "") + btn(i("RefreshCw") + "Rerun failed", "wireRerunExecution('" + esc(ex.id) + "'," + JSON.stringify(failedIds) + ")", "btn sm") + btn("Rerun all", "wireRerunExecution('" + esc(ex.id) + "',[])", "btn sm ghost") + "</div></div>" +
    '<div class="stack"><div class="section-title">Gate reasons &amp; coverage</div><div class="checklist" style="margin-bottom:10px">' + (reasons || '<div class="tiny muted">No gate reasons recorded yet.</div>') + "</div>" +
    (verdict?.flaky?.length ? '<div class="callout warn tiny" style="margin-bottom:10px">' + i("AlertTriangle") + "<div><strong>Flaky confirmation:</strong> " + esc(verdict.flaky.map((f) => f.taskId + " " + f.passed + "/" + f.attempts + (f.confirmed ? " confirmed" : " unconfirmed")).join("; ")) + "</div></div>" : "") +
    (pins ? '<div class="section-title">Baseline pins</div><div class="table-wrap"><table class="tbl"><thead><tr><th>Scope</th><th>Status</th><th>Fingerprint</th></tr></thead><tbody>' + pins + "</tbody></table></div>" : "") +
    '<div class="callout info tiny" style="margin-top:10px">' + i("ShieldCheck") + "<div>Reruns create a child execution linked to this parent; targeted reruns merge parent evidence when evaluating the gate.</div></div></div></div>" +
    '<div class="modal-actions">' + btn("Close", "closeBox()", "btn") + "</div>", "wide");
}
async function wireCancelExecution(id) {
  try {
    await wireApi("/api/plan-executions/" + encodeURIComponent(id) + "/cancel", { method: "POST", body: { actor: "local-owner", reason: "Cancelled from console" } });
    toast("Cancellation requested"); await wireLoadAllData(); closeBox(); render();
  } catch (e) { toast("Cancel failed: " + e.message); }
}
async function wireResumeExecution(id) {
  try {
    const res = await wireApi("/api/plan-executions/" + encodeURIComponent(id) + "/resume", { method: "POST", body: { actor: "local-owner" } });
    toast("Resume queued · " + String(res.executionId || id).slice(0, 12));
    await wireLoadAllData(); closeBox(); render(); wireScheduleExecutionPoll();
  } catch (e) { toast("Resume failed: " + e.message); }
}
async function wireRerunExecution(id, jobIds) {
  try {
    const res = await wireApi("/api/plan-executions/" + encodeURIComponent(id) + "/rerun", { method: "POST", body: { actor: "local-owner", ...(Array.isArray(jobIds) && jobIds.length ? { jobIds } : {}) } });
    toast("Rerun queued · " + String(res.executionId || "").slice(0, 12));
    await wireLoadAllData(); closeBox(); render(); wireScheduleExecutionPoll();
  } catch (e) { toast("Rerun failed: " + e.message); }
}
