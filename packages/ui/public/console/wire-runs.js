/* Wired console — runs, trial inspector and new-run workflow. */
function buildTrials(run) { return run?._trials || []; }
function runsHTML() {
  const counts = { all: runs.length, passed: runs.filter((r) => r.status === "passed").length, failed: runs.filter((r) => r.status === "failed").length, running: runs.filter((r) => r.status === "running").length };
  const tabs = [["all", "All"], ["passed", "Passed"], ["failed", "Failed"], ["running", "Running"]].map(([id, label]) => '<button class="' + (state.runFilter === id ? "active" : "") + '" onclick="setRunFilter(\'' + id + '\')">' + label + ' <span class="tab-n">' + counts[id] + "</span></button>").join("");
  const rows = runs.map((r) => {
    const score = r.status === "running"
      ? '<div class="cell-main muted">—</div><div class="cell-sub">' + r.passed + " / " + r.total + " trials done</div>"
      : '<div class="rowflex" style="gap:8px"><span class="track" style="width:70px"><div style="width:' + (r.passRate ?? 0) + '%"></div></span><span class="mono ' + (r.status === "failed" ? "bad" : "") + '">' + (r.passRate ?? 0) + '%</span></div><div class="cell-sub">' + r.passed + " of " + r.total + " passed</div>";
    const note = r.regression ? '<span class="badge bad">' + i("TrendingUp") + esc(r.regression) + "</span>" : "";
    return '<tr class="clickable" data-status="' + r.status + '" data-search="' + esc((r.name + " " + r.suite + " " + r.target + " " + r.id + " " + r.owner).toLowerCase()) + '" onclick="openRun(\'' + r.id + '\')">' +
      '<td><div class="cell-main">' + esc(r.name) + " " + note + '</div><div class="cell-sub mono">' + esc(r.id) + " · " + esc(r.when) + "</div></td>" +
      '<td><div class="cell-main">' + esc(r.suite) + '</div><div class="cell-sub">' + esc(r.suiteRev) + " · dataset " + esc(r.datasetRev) + "</div></td>" +
      '<td><div class="cell-main">' + esc(r.target) + '</div><div class="cell-sub">' + ({ agents: "KasiTek Agents", http: "HTTP JSON", model: "Model direct", fixture: "Offline fixture", cli: "CLI process" }[r.targetType] || "Target") + "</div></td>" +
      "<td>" + runStatusBadge(r) + "</td><td>" + score + '</td><td class="mono">' + r.duration + '</td><td><div class="cell-sub" style="margin:0">' + r.started + '</div></td><td class="muted">' + i("ChevronRight") + "</td></tr>";
  }).join("");
  return '<header class="page-head"><div><h1>Runs</h1><p>Every evaluation run in this local workspace, with the config revisions and target used.</p></div><div class="rowflex">' + btn(i("Download") + "Export index", "wireDownloadJson(runs.map(r=>r.raw||{bundle:r.id,summary:r.raw?.summary}),'runs.json')", "btn") + btn(i("Plus") + "New run", "modalNewRun()", "btn primary") + "</div></header>" +
    '<div class="callout info" style="margin-bottom:16px">' + i("ShieldCheck") + '<div class="grow"><strong>Runs are immutable once finalized.</strong> Evidence bundles stay in the workspace; compare a candidate run against a scoped baseline before promoting it.</div>' + btn("Open compare", "go('compare')", "btn sm") + "</div>" +
    '<section class="panel"><div class="panel-head table-tools"><div class="tabs">' + tabs + "</div>" + gap + '<input class="input run-search" aria-label="Search runs" placeholder="Search runs, suites, targets" value="' + esc(state.runSearch) + '" oninput="state.runSearch=this.value;applyRunFilters()"></div>' +
    '<div class="table-wrap"><table class="tbl" id="runs-table"><thead><tr><th>Run</th><th>Suite &amp; revisions</th><th>Target</th><th>Status</th><th>Pass rate</th><th>Duration</th><th>Started</th><th></th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
    '<div class="empty" id="runs-empty" hidden>' + i("Search") + "<h3>No runs match</h3><p>Try a different status or clear the search.</p></div></section>";
}
function wireTraceFromExecution(exec) {
  const out = [];
  const push = (who, msg) => { const text = String(msg ?? "").trim(); if (text) out.push([who, text.length > 4000 ? text.slice(0, 4000) + "…" : text]); };
  const traj = Array.isArray(exec?.trajectory) ? exec.trajectory : [];
  if (traj.length) {
    for (const step of traj) {
      if (step.type === "message" || (step.role && step.content !== undefined && !step.type)) { push(step.role === "user" ? "user" : step.role === "tool" ? "tool" : "assistant", step.content); continue; }
      if (step.role && step.content !== undefined) { push(step.role === "user" ? "user" : "assistant", step.content); continue; }
      if (step.type === "tool_call" || (step.name && step.callId)) {
        const args = step.arguments !== undefined ? JSON.stringify(step.arguments) : "{}";
        push("tool", `${step.name || "tool"}(${args}) → ${step.status || (step.result ? "ok" : "done")}`);
      }
    }
    if (out.length) return out;
  }
  for (const m of (exec?.transcript || [])) {
    if (m.role === "system") continue;
    push(m.role === "user" ? "user" : m.role === "tool" ? "tool" : "assistant", m.content);
  }
  for (const call of (exec?.toolCalls || [])) push("tool", `${call.name || call.function_name || "tool"}(${JSON.stringify(call.arguments || {})}) → ${call.status || call.result?.outcome || "ok"}`);
  return out;
}
function wireTrialsFromDetail(run, detail) {
  const list = (detail.trials || []).map((trial, idx) => {
    const exec = trial.execution || {}, metrics = exec.metrics || {};
    const grades = Array.isArray(trial.grades) ? trial.grades : [];
    const checks = grades.map((g) => ({
      name: g.label || g.type || "grader", kind: (g.type || "grader") + (g.hardGate ? " · hard gate" : ""),
      status: (g.status === "passed" || g.passed === true || (g.status === undefined && Number(g.score) >= 1)) ? "pass" : "fail",
      score: g.score !== undefined && g.score !== null ? (typeof g.score === "number" ? String(Math.round(g.score * 100) / 100) : String(g.score)) : (g.status === "passed" ? "pass" : "fail"),
      detail: g.message || (g.evidence ? JSON.stringify(g.evidence) : "")
    }));
    const latency = Number(metrics.latencyMs ?? 0);
    return {
      id: trial.trialId || `${trial.taskId}:${trial.trial}`, idx, caseName: trial.taskTitle || trial.taskId,
      status: trial.passed ? "Passed" : "Failed", failed: !trial.passed, checks,
      trace: wireTraceFromExecution(exec), duration: latency ? (latency / 1000).toFixed(1) + "s" : "—",
      cost: "$" + Number(metrics.costUsd || 0).toFixed(4), tokens: Number(metrics.totalTokens || 0),
      toolCalls: Number(metrics.toolCalls ?? (exec.toolCalls || []).length), score: trial.score !== undefined ? String(trial.score) : (trial.passed ? "Pass" : "Fail"),
      caseId: trial.taskId, turns: Array.isArray(exec.transcript) ? Math.max(1, exec.transcript.filter((m) => m.role === "user").length) : 1,
      raw: trial
    };
  });
  run._trials = list;
  run._trialTotal = list.length;
  return list;
}
async function wireEnsureRunDetail(run) {
  if (!run) return null;
  if (run._detail) return run._detail;
  if (run._detailPromise) return run._detailPromise;
  const bundle = run.bundle || run.id;
  run._detailPromise = (async () => {
    const detail = await wireApi("/api/results/" + encodeURIComponent(bundle));
    run._detail = detail;
    wireTrialsFromDetail(run, detail);
    const m = detail.manifest || {};
    if (m.dataset) { run.dataset = m.dataset.name || m.dataset.id || "dataset"; run.datasetRev = m.dataset.version || m.dataset.digest || "—"; }
    if (detail.files) run._files = detail.files;
    return detail;
  })();
  try { return await run._detailPromise; } finally { run._detailPromise = null; }
}
async function openRun(id, trialId) {
  let run = runs.find((r) => r.id === id) || runs.find((r) => r.bundle === id);
  if (!run) { toast("Run not found: " + id); return; }
  try { await wireEnsureRunDetail(run); } catch (e) { toast("Could not load run detail: " + e.message); }
  const list = buildTrials(run);
  state.runId = run.id;
  let pick = trialId ? list.find((t) => t.id === trialId || t.caseId === trialId) : null;
  if (!pick && trialId) pick = list.find((t) => t.caseId === trialId && t.failed) || null;
  state.trialId = (pick || list.find((t) => t.failed) || list[0])?.id || null;
  state.checkIndex = 0; state.trialFilter = "all";
  go("run");
}
function currentRun() { return runs.find((r) => r.id === state.runId) || runs[0]; }
function currentTrial() {
  const run = currentRun(); if (!run) return null;
  const list = buildTrials(run); return list.find((t) => t.id === state.trialId) || list[0] || null;
}
function runCallout(r) {
  if (r.status === "running") return '<div class="callout info" style="margin-bottom:16px">' + i("CircleDashed") + "<div><strong>Run in progress.</strong> " + r.passed + " of " + r.total + " trials complete. Evidence is provisional until the worker reports.</div></div>";
  if (r.issueId) {
    const iss = issues.find((x) => x.id === r.issueId);
    if (iss && iss.status !== "Resolved") return '<div class="callout warn" style="margin-bottom:16px">' + i("AlertTriangle") + '<div class="grow"><strong>Linked regression: ' + esc(iss.title) + ".</strong> " + esc(iss.description) + "</div>" + btn("Open regression", "openIssue('" + iss.id + "')", "btn sm") + btn("Compare", "go('compare')", "btn sm") + "</div>";
  }
  if (r.status === "failed" && !r.issueId) return '<div class="callout warn" style="margin-bottom:16px">' + i("AlertTriangle") + "<div><strong>Some trials failed.</strong> Open a failed trial to inspect grader checks and the captured trace.</div></div>";
  return "";
}
function trialListHTML(r, trials) {
  const opts = r.status === "running" ? [["all", "All"], ["passed", "Passed"], ["queued", "Queued"]] : [["all", "All"], ["failed", "Failed"], ["passed", "Passed"]];
  const counts = { all: trials.length, failed: trials.filter((t) => t.status === "Failed").length, passed: trials.filter((t) => t.status === "Passed").length, queued: 0 };
  const tabs = opts.map(([id, label]) => '<button class="' + (state.trialFilter === id ? "active" : "") + '" onclick="setTrialFilter(\'' + id + '\')">' + label + ' <span class="tab-n">' + counts[id] + "</span></button>").join("");
  const shown = trials.filter((t) => state.trialFilter === "all" || t.status.toLowerCase() === state.trialFilter);
  const rows = shown.map((t) => {
    const pc = t.checks.filter((c) => c.status === "pass").length;
    return '<tr class="clickable ' + (t.id === state.trialId ? "selected " : "") + (t.failed ? "fail" : "") + '" onclick="selectTrial(\'' + esc(t.id) + '\')"><td class="mono strong">' + esc(t.id) + '</td><td><div class="cell-main">' + esc(t.caseName) + '</div><div class="cell-sub mono">' + esc(t.caseId) + " · " + t.turns + ' turn' + (t.turns === 1 ? "" : "s") + "</div></td><td>" + trialBadge(t) + '</td><td><div class="cell-main">' + (t.checks.length ? pc + " of " + t.checks.length + " passed" : "—") + '</div><div class="cell-sub">' + (t.checks.length ? t.checks.filter((c) => c.status === "fail").map((c) => c.name).join(", ") || "All checks passed" : "No grader records") + '</div></td><td class="mono">' + t.duration + '</td><td class="muted">' + i("ChevronRight") + "</td></tr>";
  }).join("");
  return '<section class="panel trial-panel"><div class="panel-head trial-head"><div><h2>Trials</h2><div class="cell-sub">' + r.passed + " of " + r.total + ' passed in full run</div></div>' + gap + '<div class="tabs">' + tabs + '</div></div><div class="table-wrap"><table class="tbl trial-list"><thead><tr><th>Trial</th><th>Test case</th><th>Verdict</th><th>Grader checks</th><th>Latency</th><th></th></tr></thead><tbody>' + (rows || '<tr><td colspan="6"><div class="empty">' + i("CircleDashed") + "<h3>No trials recorded</h3><p>This bundle has no trial rows.</p></div></td></tr>") + '</tbody></table></div><div class="panel-foot tiny muted">Showing ' + shown.length + " of " + r.total + " trials · Real bundle " + esc(r.id) + "</div></section>";
}
function trialInspectorHTML(r, t) {
  if (!t) return '<aside class="panel trial-inspector"><div class="panel-body"><div class="empty">' + i("CircleDashed") + "<h3>No trial selected</h3><p>Open a run with recorded trials to inspect evidence.</p></div></div></aside>";
  const head = '<div class="panel-head"><div><div class="tiny mono muted">Trial ' + esc(t.id) + " · " + (t.idx + 1) + " of " + r.total + "</div><h2>" + esc(t.caseName) + "</h2></div>" + gap + trialBadge(t) + "</div>";
  const prov = '<div class="callout prov tiny"><div><strong>Provenance</strong><br>Bundle <span class="hash">' + esc(r.id) + "</span> · suite " + esc(r.suite) + " " + esc(r.suiteRev) + " · target " + esc(r.target) + " · run " + esc(r.runId || "—") + "</div></div>";
  const selected = t.checks[state.checkIndex] || t.checks[0];
  const checks = t.checks.map((c, k) => { const ok = c.status === "pass"; return '<button class="check-row ' + (k === state.checkIndex ? "active " : "") + (ok ? "ok" : "fail") + '" onclick="selectCheck(' + k + ')"><span class="check-ic">' + i(ok ? "CircleCheck" : "CircleX") + '</span><span class="grow"><span class="check-name">' + esc(c.name) + '</span><span class="check-kind">' + esc(c.kind) + '</span></span><span class="check-score mono">' + esc(c.score) + "</span>" + i("ChevronRight") + "</button>"; }).join("") || '<div class="tiny muted">No grader results recorded for this trial.</div>';
  const detail = selected ? '<div class="callout ' + (selected.status === "pass" ? "good" : "bad") + ' tiny" style="margin-top:8px">' + i(selected.status === "pass" ? "CircleCheck" : "AlertTriangle") + "<div><strong>" + esc(selected.name) + "</strong> · " + esc(selected.detail || "No detail recorded") + "</div></div>" : "";
  const files = (r._detail?.files || []).slice(0, 12);
  const artifacts = files.map((f) => '<div class="artifact-row"><span class="file-ico">' + i(f.path.endsWith(".json") || f.path.endsWith(".jsonl") ? "Braces" : "File") + '</span><div class="grow"><div class="cell-main tiny">' + esc(f.path) + '</div><div class="cell-sub">' + f.size + " bytes · immutable bundle file</div></div>" + btn(i("Download"), "wireDownload('/api/results/" + encodeURIComponent(r.id) + "/file?path=" + encodeURIComponent(f.path) + "','" + esc(f.path.split("/").pop()) + "')", "btn icon") + "</div>").join("") || '<div class="tiny muted">No bundle files listed.</div>';
  const rawExec = t.raw?.execution || {};
  const finalOutput = rawExec.finalOutput ? '<div><div class="section-title">Final output</div><div class="codebox capture-snippet">' + esc(String(rawExec.finalOutput).slice(0, 2000)) + "</div></div>" : "";
  return '<aside class="panel trial-inspector">' + head + '<div class="panel-body stack" style="gap:15px">' +
    '<div class="rowflex"><span class="badge">' + i("Layers") + esc(r.target) + '</span><span class="badge">' + t.turns + ' turns</span><span class="badge ' + (t.failed ? "bad" : "good") + '">' + esc(t.score) + "</span></div>" +
    '<div><div class="section-title">Grader checks</div>' + checks + detail + "</div>" +
    '<div><div class="section-title">' + i("MessageSquare") + "Trace · " + t.trace.length + ' steps</div>' + traceHTML(t.trace) + "</div>" +
    '<div><div class="section-title">Observations</div><div class="obs-grid"><div><span class="obs-l">Duration</span><span class="mono">' + t.duration + '</span></div><div><span class="obs-l">Tokens</span><span class="mono">' + Number(t.tokens || 0).toLocaleString() + '</span></div><div><span class="obs-l">Cost</span><span class="mono">' + t.cost + '</span></div><div><span class="obs-l">Tool calls</span><span class="mono">' + t.toolCalls + "</span></div></div></div>" +
    finalOutput +
    '<div><div class="section-title">Artifacts</div>' + artifacts + "</div>" + prov +
    '<div class="rowflex">' + (t.failed && r.issueId ? btn(i("GitBranch") + "Open regression", "openIssue('" + r.issueId + "')", "btn sm danger") : "") + btn(i("ShieldCheck") + "Capture review", "openEvidence('" + r.id + "')", "btn sm mint") + btn(i("GitCompare") + "Compare", "go('compare')", "btn sm") + "</div></div></aside>";
}
function runDetailHTML() {
  const r = currentRun();
  if (!r) return '<div class="empty">' + i("Play") + "<h3>No runs yet</h3><p>Start a run from the top bar.</p></div>";
  const trials = buildTrials(r), t = currentTrial();
  const pr = r.status === "running" ? Math.round((r.passed / Math.max(1, r.total)) * 100) : (r.passRate ?? 0);
  const summary = r.raw?.summary || {};
  const metrics = '<div class="metrics">' +
    '<div class="metric"><div class="label">' + (r.status === "running" ? "Progress" : "Pass rate") + '</div><div class="num ' + (r.status === "failed" ? "bad" : r.status === "running" ? "" : "good") + '">' + (r.status === "running" ? pr + "%" : (r.passRate ?? 0) + "%") + '</div><div class="sub">' + r.passed + " of " + r.total + ' trials passed</div></div>' +
    '<div class="metric"><div class="label">Trials</div><div class="num">' + r.total + '</div><div class="sub">' + trials.length + ' recorded in bundle</div></div>' +
    '<div class="metric"><div class="label">Avg latency</div><div class="num">' + r.latency + '</div><div class="sub">p95 ' + ((Number(summary.latencyP95Ms || 0)) / 1000).toFixed(1) + "s</div></div>" +
    '<div class="metric"><div class="label">' + (r.status === "running" ? "Cost so far" : "Run cost") + '</div><div class="num">' + r.cost + '</div><div class="sub">' + r.avgCost + ' avg · ' + Number(summary.totalTokens || 0).toLocaleString() + ' tokens</div></div></div>';
  const active = state._activeRun && state._activeRun.bundle === r.id ? state._activeRun : null;
  return '<div class="crumbs">' + btn("Runs", "go('runs')") + i("ChevronRight") + "<span>" + esc(r.name) + "</span></div>" +
    '<header class="page-head"><div><div class="rowflex" style="margin-bottom:6px"><h1>' + esc(r.name) + "</h1>" + runStatusBadge(r) + "</div><p>" + esc(r.suite) + " " + esc(r.suiteRev) + " · " + esc(r.target) + " · dataset " + esc(r.datasetRev) + " · " + esc(r.started) + "</p></div><div class=\"rowflex\">" +
    (active ? btn(i("CircleX") + "Cancel run", "wireStopActiveRun()", "btn danger") : "") +
    btn(i("ShieldCheck") + "Open report", "openEvidence('" + r.id + "')", "btn") +
    btn(i("RefreshCw") + "Re-run", "modalNewRun('" + esc(r.suiteId) + "','" + esc(r.targetId) + "')", "btn primary") + "</div></header>" +
    runCallout(r) + metrics +
    '<div class="split wide-left" style="margin-top:16px">' + trialListHTML(r, trials) + '<div id="inspector">' + trialInspectorHTML(r, t) + "</div></div>";
}
async function wireStopActiveRun() {
  const a = state._activeRun; if (!a) return;
  try { await wireApi("/api/runs/" + encodeURIComponent(a.id) + "/stop", { method: "POST", body: {} }); toast("Cancellation requested"); } catch (e) { toast("Stop failed: " + e.message); }
}
function planInfo() {
  const p = state.plan || {}, s = suiteById(p.suite), t = targetById(p.target);
  const missing = (s?.requires || []).filter((k) => !(t?.caps || []).includes(k));
  const labels = missing.map((k) => (capsList.find((c) => c[0] === k) || [k, k])[1]);
  const taskCount = s?.cases?.length || 0, trials = taskCount * Number(p.trials || 1);
  const cost = !t || t.adapter === "fixture" ? 0 : trials * 0.011, sec = !t || t.adapter === "fixture" ? trials * 0.7 : trials * 2.4;
  return { s, t, ds: datasets[0] || null, missing, labels, trials, cost, sec, dur: sec >= 60 ? Math.floor(sec / 60) + "m " + Math.round(sec % 60) + "s" : Math.round(sec) + "s", preview: state.plan?._preview || null };
}
async function wireRefreshPlanPreview() {
  const d = planInfo();
  if (!d.s?.path || !d.t?.path) return;
  const reqId = (state.plan._previewReq = (state.plan._previewReq || 0) + 1);
  try {
    const capabilities = d.t.raw?.capabilities || wireRealCapsForAdapter(d.t.raw?.adapter || WIRE_PROTO_TO_ADAPTER[d.t.adapter]) || {};
    const res = await wireApi("/api/targets/preview", { method: "POST", body: { suitePath: d.s.path, targetId: d.t.id, capabilities } });
    if (reqId !== state.plan._previewReq) return;
    state.plan._preview = res;
    const box = $("plan-preview"); if (box && state.page !== "run") box.innerHTML = planPreviewHTML();
  } catch (e) { if (reqId === state.plan._previewReq) { state.plan._preview = { ok: false, blockers: [{ message: e.message }], warnings: [] }; const box = $("plan-preview"); if (box) box.innerHTML = planPreviewHTML(); } }
}
function planPreviewHTML() {
  const d = planInfo(), p = state.plan;
  const serverBlockers = (d.preview?.blockers || []).map((b) => typeof b === "string" ? b : (b.message || b.code || JSON.stringify(b)));
  const blocked = d.missing.length > 0 || serverBlockers.length > 0;
  const warnings = (d.preview?.warnings || []).map((w) => typeof w === "string" ? w : (w.message || JSON.stringify(w)));
  const bases = ["none", ...((state._baselines || []).filter((b) => b.isActive && (!b.suiteId || b.suiteId === d.s?.id)).map((b) => b.label || b.runId))];
  return '<div class="plan-strip" style="margin-top:14px"><div><span class="obs-l">Planned trials</span><span class="mono">' + d.trials + '</span></div><div><span class="obs-l">Estimated cost</span><span class="mono">$' + d.cost.toFixed(2) + '</span></div><div><span class="obs-l">Estimated duration</span><span class="mono">' + d.dur + '</span></div><div><span class="obs-l">Suite cases</span><span>' + (d.s?.cases?.length || 0) + " cases · r" + (d.s?.rev || 0) + "</span></div></div>" +
    '<div style="margin-top:13px">' + (blocked
      ? '<div class="callout bad">' + i("AlertTriangle") + "<div><strong>" + (d.missing.length || serverBlockers.length) + ' capability blocker' + ((d.missing.length || serverBlockers.length) > 1 ? "s" : "") + ".</strong> " + esc(d.s?.name || "Suite") + (d.missing.length ? " requires " + esc(d.labels.join(", ").toLowerCase()) + ", which " + esc(d.t?.name || "target") + " does not declare." : "") + (serverBlockers.length ? " " + esc(serverBlockers.join(" ")) : "") + "</div></div>" +
        '<div class="rowflex" style="margin-top:10px">' + (d.t?.adapter !== "fixture" ? btn("Switch to Offline fixture", "setPlan('target','" + esc(state.targets.find((x) => x.adapter === "fixture")?.id || "") + "')", "btn sm mint") : "") + btn("Open target setup", "closeBox();state.targetsView='setup';go('targets')", "btn sm") + "</div>"
      : '<div class="callout good">' + i("CircleCheck") + "<div><strong>Plan validated.</strong> All " + (d.s?.requires?.length || 0) + " required observations are supported by " + esc(d.t?.name || "target") + (d.t?.adapter === "fixture" ? " · no credentials or network needed." : ".") + "</div></div>") + "</div>" +
    (warnings.length ? '<div class="callout warn tiny" style="margin-top:10px">' + i("AlertTriangle") + "<div>" + esc(warnings.join(" ")) + "</div></div>" : "") +
    '<div class="checklist" style="margin-top:13px"><div class="check">' + i("CircleCheck") + "<span><strong>Suite file · " + esc(d.s?.name || "—") + " r" + (d.s?.rev || 0) + '</strong><span class="sub">' + (d.s?.cases?.length || 0) + ' authored cases · digest <span class="hash">' + esc((d.s?.hash || "").slice(0, 12) || "—") + '</span></span></span></div><div class="check">' + i("CircleCheck") + "<span><strong>Target file · " + esc(d.t?.name || "—") + '</strong><span class="sub">' + esc(d.t?.path || "—") + " · " + (d.t?.caps?.length || 0) + " of 6 capabilities</span></span></div><div class=\"check" + (blocked ? " bad" : "") + '">' + i(blocked ? "CircleX" : "CircleCheck") + "<span><strong>" + (blocked ? "Capability check blocked" : "Capability check passed") + '</strong><span class="sub">' + esc(d.preview ? "Server plan preview checked" : "Local capability check") + "</span></span></div></div>" +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn("Save plan", "closeBox();toast('Plan preview closed · no draft stored by the server')", "btn") + '<button class="btn primary" onclick="startPlannedRun()"' + (blocked ? " disabled" : "") + ">" + i(d.t?.adapter === "fixture" ? "FlaskConical" : "Play") + (d.t?.adapter === "fixture" ? "Run offline fixture" : "Start run") + "</button></div>";
}
function newRunModalHTML() {
  const p = state.plan || {};
  const suitesOpt = suites.map((s) => '<option value="' + s.id + '"' + sel(s.id, p.suite) + ">" + esc(s.name) + " · r" + s.rev + "</option>").join("");
  const targs = state.targets.map((t) => '<option value="' + t.id + '"' + sel(t.id, p.target) + ">" + esc(t.name) + " · " + (adapters[t.adapter]?.name || t.adapter) + (t.limited ? " (limited)" : "") + "</option>").join("");
  const bases = ["none", ...((state._baselines || []).filter((b) => b.isActive).map((b) => b.label || b.runId))];
  return modalHead("New run", "Draft a bounded experiment against real workspace files. Nothing runs until you confirm.") + '<div class="form-grid"><div class="field"><label>Suite</label><select onchange="setPlan(\'suite\',this.value)">' + suitesOpt + '</select></div><div class="field"><label>Target</label><select onchange="setPlan(\'target\',this.value)">' + targs + '</select></div><div class="field"><label>Baseline (reference only)</label><select onchange="setPlan(\'baseline\',this.value)">' + bases.map((b) => '<option value="' + esc(b) + '"' + sel(b, p.baseline || "none") + ">" + esc(b === "none" ? "No baseline (exploratory)" : b) + "</option>").join("") + '</select></div><div class="field"><label>Trials per case</label><select onchange="setPlan(\'trials\',this.value)"><option value="1"' + (p.trials === "1" ? " selected" : "") + '>1 · deterministic</option><option value="2"' + (p.trials === "2" ? " selected" : "") + '>2 · repeated sample</option><option value="3"' + (p.trials === "3" ? " selected" : "") + ">3 · repeated sample</option></select></div></div>" + '<div id="plan-preview">' + planPreviewHTML() + "</div>";
}
function openNewRunModal(suiteId, targetId) {
  const suite = suiteId && suites.find((s) => s.id === suiteId) ? suiteId : (state.plan?.suite || suites[0]?.id || "");
  const target = targetId && state.targets.find((t) => t.id === targetId) ? targetId : (state.plan?.target || state.targets.find((t) => t.adapter === "fixture")?.id || state.targets[0]?.id || "");
  state.plan = { suite, target, trials: state.plan?.trials || "1", baseline: state.plan?.baseline || "none", _preview: null };
  openModal(newRunModalHTML(), "wide");
  wireRefreshPlanPreview();
}
function modalNewRun(suiteId, targetId) { openNewRunModal(suiteId, targetId); }
function setPlan(key, val) {
  state.plan[key] = val; state.plan._preview = null;
  const box = $("plan-preview"); if (box) box.innerHTML = planPreviewHTML();
  wireRefreshPlanPreview();
}
async function startPlannedRun() {
  const d = planInfo();
  if (!d.s || !d.t) { toast("Choose a suite and target"); return; }
  if (d.missing.length) { toast("Resolve capability blockers before starting the run"); return; }
  if (d.preview && d.preview.blockers && d.preview.blockers.length) { toast("Server plan preview has blockers"); return; }
  const trials = Number(state.plan.trials || 1);
  try {
    const launched = await wireApi("/api/runs", { method: "POST", body: { suite: d.s.path, target: d.t.path, trials } });
    const runId = launched.id;
    let status = await wireApi("/api/runs/" + encodeURIComponent(runId)).catch(() => null);
    const bundle = status?.bundle || ("run-" + runId.slice(0, 8));
    const placeholder = {
      id: bundle, bundle, runId, name: `${d.s.name} · ${d.t.name}`, suite: d.s.name, suiteId: d.s.id, suiteRev: "r" + d.s.rev,
      dataset: "—", datasetRev: "—", target: d.t.name, targetType: d.t.adapter, targetId: d.t.id,
      status: "running", passRate: null, passed: 0, total: d.trials, duration: "—", cost: "$0.00", avgCost: "$0.000",
      latency: "—", started: "just now", when: "just now", owner: "Local", baseline: state.plan.baseline || "—",
      regression: null, issueId: null, category: "Other", failNote: "", failed: [], cases: d.s.cases.map((c) => c.name), prompts: {},
      raw: { summary: { status: "running", startedAt: new Date().toISOString(), totalTrials: d.trials, tasks: [] } }, _detail: null, _trials: [], _activeRunId: runId
    };
    runs.unshift(placeholder);
    state._activeRun = { id: runId, bundle, suiteId: d.s.id, targetId: d.t.id };
    closeBox(); state.runFilter = "all"; state.runId = bundle; state.trialId = null;
    go("run");
    toast("Run started · " + d.trials + " trials · " + d.t.name);
    wirePollActiveRun(runId, bundle);
  } catch (e) { toast("Could not start run: " + e.message); }
}
async function wirePollActiveRun(runId, bundle) {
  const deadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    let s; try { s = await wireApi("/api/runs/" + encodeURIComponent(runId)); } catch { break; }
    if (s.status !== "running" && s.status !== "stopping") {
      const prev = runs.find((r) => r.id === bundle);
      if (state._activeRun?.id === runId) state._activeRun = null;
      await wireLoadAllData();
      const fresh = runs.find((r) => r.bundle === s.bundle || r.id === s.bundle) || runs.find((r) => r.runId === runId) || runs.find((r) => r.id === bundle);
      if (fresh) { state.runId = fresh.id; try { await wireEnsureRunDetail(fresh); } catch {} state.trialId = (buildTrials(fresh).find((t) => t.failed) || buildTrials(fresh)[0])?.id || null; }
      render();
      toast(s.status === "completed" ? "Run completed · bundle loaded" : "Run ended with status " + s.status);
      return;
    }
    const prev = runs.find((r) => r.id === bundle);
    if (prev && s.summary) { prev.total = s.summary.totalTrials || prev.total; }
  }
}
