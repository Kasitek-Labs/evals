/* Wired console — shell, overview, settings, docs and workspace surfaces. */
async function refreshData() {
  try {
    await wireLoadAllData();
    render();
    toast("Workspace refreshed from local data");
  } catch (e) { toast("Refresh failed: " + e.message); }
}
function accountModal() {
  const root = state._workspace?.root || "local workspace";
  openModal(modalHead("Local owner", "Local-only workspace") +
    '<p class="muted" style="margin-bottom:14px">This cockpit reads and writes the local Evals workspace at <span class="mono">' + esc(root) + '</span>. No hosted account or tenant isolation is configured.</p>' +
    '<div class="workspace-menu">' + btn(i("Settings") + "Workspace settings", "closeBox();go('settings')") + btn(i("BookOpen") + "Documentation", "closeBox();go('docs')") + btn(i("ExternalLink") + "CLI quickstart", "closeBox();go('docs')") + "</div>", "medium");
}
function workspaceModal() {
  const ws = state._workspace || {};
  openModal(modalHead("Workspaces", "This local server exposes one workspace rooted at the data directory.") +
    '<div class="workspace-menu"><div class="ws-item">' + i("CircleCheck") + '<div class="grow"><div class="cell-main">' + esc(ws.name || state.workspace) + ' <span class="badge good">Active</span></div><div class="cell-sub mono">' + esc(ws.root || "") + " · " + runs.length + " runs · " + openIssues() + " open regressions</div></div><span class=\"tiny muted\">Current</span></div></div>" +
    '<div class="callout info" style="margin-top:13px">' + i("Info") + "<div>Workspace switching is not available in local-only mode. Point the server at another data directory to change workspaces.</div></div>", "medium");
}
function switchWorkspace() { closeBox(); toast("Local-only mode exposes a single workspace"); }
function renderSidebar() {
  const cur = activeMap[state.page] || state.page;
  $("side").innerHTML = '<div class="brand">' + i("Layers") + "<span>KasiTek Evals</span>" + gap + btn(i("PanelLeft"), "toggleNav()", "btn icon side-toggle") + "</div>" +
    btn(i("Search") + "<span>Search</span>" + gap + "<kbd>⌘K</kbd>", "openSearch()", "flex search") +
    navGroups.map((g) => '<div class="nav-label">' + g.label + "</div><nav>" + g.items.map(([id, name, ic]) =>
      '<button class="' + (cur === id ? "active" : "") + '" onclick="go(\'' + id + '\')">' + i(ic) + "<span>" + name + "</span>" + (id === "regressions" && openIssues() ? '<span class="nav-count">' + openIssues() + "</span>" : "") + "</button>").join("") + "</nav>").join("") +
    '<footer><button class="' + (cur === "settings" ? "active" : "") + '" onclick="go(\'settings\')">' + i("Settings") + "<span>Settings</span></button><button class=\"" + (cur === "docs" ? "active" : "") + "\" onclick=\"go('docs')\">" + i("BookOpen") + "<span>Documentation</span></button><button onclick=\"accountModal()\" class=\"foot-user\"><span class=\"avatar\">LO</span><span class=\"foot-user-txt\">Local owner<small>" + esc(state._workspace?.mode || "Local-only workspace") + "</small></span>" + gap + i("EllipsisVertical") + "</button></footer>";
}
function topbar() {
  const wsName = state._workspace?.name || state.workspace || "workspace";
  return '<div class="topbar">' + btn(i("Menu") + '<span class="menu-txt">Menu</span>', "toggleNav()", "chip menu") +
    btn(i("Globe") + '<span class="ws-name">' + esc(wsName) + '</span><span class="dot"></span>', "workspaceModal()", "chip workspace") +
    '<span class="badge hide">Local data</span>' + gap + '<span class="time hide">' + esc(state.updated) + "</span>" +
    btn(i("RefreshCw"), "refreshData()", "chip icon-only") + btn(i("Plus") + "New run", "modalNewRun()", "chip white") + "</div>";
}

function wireSpark(values, k) {
  const a = values.length > 1 ? values : [values[0] ?? 0, values[0] ?? 0];
  const min = Math.min(...a), max = Math.max(...a), span = Math.max(1, max - min), step = 300 / (a.length - 1);
  const y = (v) => 90 - ((v - min) / span) * 72;
  let d = "M0 " + y(a[0]).toFixed(1);
  for (let n = 1; n < a.length; n++) d += " L" + (n * step).toFixed(1) + " " + y(a[n]).toFixed(1);
  return '<svg class="spark" viewBox="0 0 300 100" preserveAspectRatio="none"><defs><linearGradient id="g' + k + '" x2="0" y2="1"><stop stop-color="#66deaf" stop-opacity=".22"/><stop offset="1" stop-color="#66deaf" stop-opacity=".02"/></linearGradient></defs><path d="' + d + ' V100 H0Z" fill="url(#g' + k + ')"/><path d="' + d + '" fill="none" stroke="#66deaf" vector-effect="non-scaling-stroke"/></svg>';
}
function wireRunsInWindow(days) {
  const cutoff = Date.now() - days * 86400000;
  return runs.filter((r) => { const t = new Date(r.raw?.summary?.completedAt || r.raw?.summary?.startedAt || 0).getTime(); return !t || t >= cutoff; });
}
function overviewHTML() {
  const days = Number(state.overviewDays) || 30, scoped = wireRunsInWindow(days);
  const completed = scoped.filter((r) => r.status !== "running" && r.passRate != null);
  const avgRate = completed.length ? Math.round(completed.reduce((n, r) => n + r.passRate, 0) / completed.length * 10) / 10 : 0;
  const totalTrials = scoped.reduce((n, r) => n + (r.total || 0), 0), passedTrials = scoped.reduce((n, r) => n + (r.passed || 0), 0);
  const openList = issues.filter((x) => x.status !== "Resolved");
  const openCount = openList.length;
  const recentSeries = [...scoped].slice(0, 10).reverse().map((r) => r.passRate ?? 0);
  const vals = [String(scoped.length), avgRate + "%", totalTrials ? Math.round((passedTrials / totalTrials) * 1000) / 10 + "%" : "—"];
  const subs = [
    scoped.filter((r) => r.status === "passed").length + " passed · " + scoped.filter((r) => r.status === "failed").length + " failed",
    completed.length + " completed runs",
    passedTrials + " of " + totalTrials + " trials passed"
  ];
  const cards = [0, 1, 2].map((k) => btn(
    '<span class="flex">' + ["Runs", "Pass rate", "Coverage"][k] + gap + arrow + '</span><span class="value">' + vals[k] + '</span><span>' + esc(subs[k]) + "</span>" + wireSpark(k === 1 ? recentSeries : k === 0 ? scoped.slice(0, 10).map((_, n) => n + 1) : scoped.slice(0, 10).map((r) => r.passRate ?? 0), k),
    "go('" + (k === 1 ? "compare" : "runs") + "')", "panel card")).join("");
  const top3 = openList.slice(0, 3).map((x) => '<button class="mini" onclick="openIssue(\'' + x.id + '\')">' + i("GitBranch") + '<span class="grow">' + esc(x.title) + "</span>" + arrow + "</button>").join("") || '<div class="tiny muted">No open regressions in this workspace.</div>';
  const regCard = '<div class="panel card"><button class="card-top" onclick="go(\'regressions\')">Open regressions' + gap + arrow + '</button><span class="value">' + openCount + '</span><div class="reg-list">' + top3 + "</div></div>";
  const recentList = (state.overviewFailedOnly ? scoped.filter((r) => r.status === "failed") : scoped).slice(0, 6);
  const recent = recentList.map(recentRunRow).join("") || (state.overviewFailedOnly ? '<div class="empty">' + i("CircleCheck") + "<h3>No failed runs in this range</h3><p>Switch the range or show all recent runs.</p></div>" : '<div class="empty">' + i("Play") + "<h3>No runs in this range</h3><p>Start a run from the top bar or Targets.</p></div>");
  const openByClass = new Map();
  for (const x of openList) { const k = x.classification === "security" ? "Security" : x.classification === "regressed" ? "Regressed" : x.classification === "borderline" ? "Borderline" : "Other"; openByClass.set(k, (openByClass.get(k) || 0) + 1); }
  const totalIssues = [...openByClass.values()].reduce((a, b) => a + b, 0) || 1;
  const palette = { Regressed: "#ff8067", Security: "#c49ac2", Borderline: "#ffb07d", Other: "#66deaf" };
  const cats = ["Regressed", "Security", "Borderline", "Other"].map((k) => [k, Math.round(((openByClass.get(k) || 0) / totalIssues) * 100), palette[k]]);
  const stripe = cats.map((c) => '<div style="width:' + c[1] + "%;background:" + c[2] + '"></div>').join("");
  const legend = cats.map((c) => '<span><i style="background:' + c[2] + '"></i>' + c[0] + " " + c[1] + "%</span>").join("");
  const activeBaselines = [...(state._baselines || [])].filter((b) => b.isActive).sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || ""))).slice(0, 3);
  const bl = activeBaselines.map((b) => {
    const run = runs.find((r) => r.runId === b.runId || r.id === b.runId);
    return '<div class="change flex">' + i("Layers") + '<div class="grow"><div class="strong">' + esc(b.label || String(b.runId || "").slice(0, 8)) + ' <span class="muted">· ' + esc(b.suiteId || "") + '</span></div><div class="tiny muted" style="margin-top:3px">' + (run ? "Run " + esc(run.id) : "Run " + esc(String(b.runId || "").slice(0, 8))) + (b.note ? " · " + esc(b.note) : "") + '</div></div><span class="tiny muted">' + esc(wireRelative(b.updatedAt || b.createdAt)) + "</span></div>";
  }).join("") || '<div class="tiny muted">No suite-scoped baselines promoted yet. Open a finalized run in Evidence to promote one.</div>';
  return '<header class="page-head"><div><h1>Overview</h1><p>Workspace health across real local runs, baselines and regressions.</p></div><div class="rowflex"><select aria-label="Date range" onchange="state.overviewDays=+this.value;render()"><option value="30"' + (days === 30 ? " selected" : "") + '>Last 30 days</option><option value="7"' + (days === 7 ? " selected" : "") + '>Last 7 days</option><option value="3650"' + (days === 3650 ? " selected" : "") + ">All time</option></select></div></header>" +
    '<div class="grid stats">' + cards + regCard + "</div>" +
    '<section class="panel section"><div class="section-head"><h2>Recent runs</h2>' + gap + btn(state.overviewFailedOnly ? "Show all" : i("Filter") + "Failed only", "toggleFailedOnly()", "btn sm" + (state.overviewFailedOnly ? " mint" : "")) + btn("View all " + arrow, "go('runs')", "btn sm ghost") + '</div><div class="row head"><span>Suite</span><span>Target</span><span>Result</span><span>Pass rate</span><span>Duration</span><span>Started</span></div><div id="recent-rows">' + recent + "</div></section>" +
    '<div class="grid lower"><section class="panel section"><div class="section-head"><h2>Open regressions by class</h2></div><div class="stripe">' + stripe + '</div><div class="legend">' + legend + '</div></section><section class="panel section"><div class="section-head"><h2>Active baselines</h2>' + gap + btn("Compare " + arrow, "go('compare')", "btn sm ghost") + "</div>" + bl + "</section></div>";
}
function recentRunRow(r) {
  const run = r.status === "running", bad = r.status === "failed";
  const res = '<span class="flex"><span class="' + (bad ? "bad" : run ? "warn" : "good") + '">' + i(run ? "CircleDashed" : bad ? "CircleX" : "CircleCheck") + "</span>" + (run ? "Running" : bad ? "Failed" : "Passed") + "</span>";
  const pct = r.passRate == null ? (r.total ? Math.round((r.passed / r.total) * 100) : 0) + "%" : r.passRate + "%";
  const w = r.passRate == null ? Math.round((r.passed / Math.max(1, r.total)) * 100) : r.passRate;
  return '<button class="row' + (bad ? " failed-row" : "") + '" data-failed="' + (bad ? "1" : "0") + '"' + (state.overviewFailedOnly && !bad ? " hidden" : "") + ' onclick="openRun(\'' + r.id + '\')"><span class="flex">' + i("Layers") + esc(r.name) + "</span><span>" + esc(r.target) + "</span>" + res + '<span class="flex"><span class="track"><div style="width:' + w + '%"></div></span>' + pct + "</span><span>" + r.duration + "</span><span>" + r.started + "</span></button>";
}
function toggleFailedOnly() {
  state.overviewFailedOnly = !state.overviewFailedOnly;
  render();
}
function setShade(v) {
  state.shade = +v;
  const t = $("tint"); if (t) t.textContent = ".panel{background:rgba(0,0,0," + (state.shade / 100) + ") !important}";
  const s = $("shade-val"); if (s) s.textContent = v + "%";
  try { localStorage.setItem("evals-console-shade", String(v)); } catch {}
}
function resetSettings() {
  state.shade = 100; const t = $("tint"); if (t) t.textContent = "";
  const r = $("shade-range"); if (r) r.value = 100; const s = $("shade-val"); if (s) s.textContent = "100%";
  try { localStorage.removeItem("evals-console-shade"); } catch {}
  toast("Appearance reset to defaults");
}
function settingChanged(label, value) { toast(label + " set to " + value + " · local session only"); }
function settingsHTML() {
  const ws = state._workspace || {}, shade = state.shade || 100;
  const active = (state._baselines || []).filter((b) => b.isActive);
  return '<header class="page-head"><div><h1>Settings</h1><p>Real workspace location, storage paths and local-only constraints for this Evals server.</p></div><div class="rowflex">' + btn("Switch workspace...", "workspaceModal()", "btn") + btn(i("RefreshCw") + "Reset appearance", "resetSettings()", "btn") + "</div></header>" +
    '<div class="callout warn" style="margin-bottom:16px">' + i("AlertTriangle") + "<div><strong>Local-only mode.</strong> This workspace has no tenant isolation, hosted access control or centralized retention. Protect the data directory and keep confidential datasets scoped to this machine.</div></div>" +
    '<div class="split wide-left"><div class="stack">' +
    '<section class="panel"><div class="panel-head"><h2>Workspace</h2>' + gap + '<span class="badge good">' + i("Globe") + esc(ws.name || state.workspace) + '</span></div><div class="panel-body"><div class="form-grid"><div class="field"><label>Workspace name</label><input value="' + esc(ws.name || state.workspace) + '" readonly></div><div class="field"><label>Data directory</label><input value="' + esc(ws.root || "—") + '" readonly></div><div class="field"><label>Mode</label><input value="' + esc(ws.mode || "local-only") + ' · single user" readonly></div><div class="field"><label>Active baselines</label><input value="' + esc(active.length ? active.map((b) => `${b.suiteId}: ${b.label}`).join(", ") : "none") + '" readonly></div></div><div class="callout info tiny" style="margin-top:12px">' + i("Info") + "<div>The server exposes a single local workspace. Workspace switching is not implemented; restart the server with a different data root to change it.</div></div></div></section>" +
    '<section class="panel"><div class="panel-head"><h2>Evaluation defaults</h2></div><div class="panel-body"><div class="form-grid"><div class="field"><label>Default suite</label><select onchange="settingChanged(\'Default suite\',this.value)">' + suites.map((s) => "<option" + sel(s.id, state.plan?.suite) + ">" + esc(s.name) + "</option>").join("") + '</select></div><div class="field"><label>Default target</label><select onchange="settingChanged(\'Default target\',this.value)">' + state.targets.map((t) => "<option" + sel(t.id, state.plan?.target) + ">" + esc(t.name) + "</option>").join("") + '</select></div><div class="field"><label>Trials per case</label><select onchange="settingChanged(\'Trials per case\',this.value)"><option>1 · deterministic</option><option>2 · repeated sample</option><option>3 · repeated sample</option></select></div><div class="field"><label>Budget cap per run</label><input value="$2.00" readonly></div></div><div class="callout info tiny" style="margin-top:12px">' + i("Info") + "<div>Run defaults are chosen per run in the New run dialog; these controls are not persisted by the local server.</div></div></div></section>" +
    '<section class="panel"><div class="panel-head"><h2>Appearance</h2>' + gap + '<span class="badge">Geist Sans + Geist Mono</span></div><div class="panel-body"><div class="form-grid"><div class="field"><label>Panel opacity · <span id="shade-val">' + shade + '%</span></label><input id="shade-range" type="range" min="40" max="100" value="' + shade + '" oninput="setShade(this.value)" style="padding:0"><span class="tiny muted">Lower values let the charcoal background show through cards. Saved in this browser.</span></div><div class="field"><label>Code &amp; hashes</label><select onchange="settingChanged(\'Code font\',this.value)"><option>Geist Mono</option></select></div></div></div></section>' +
    '</div><div class="stack">' +
    '<section class="panel"><div class="panel-head"><h2>Data &amp; retention</h2></div><div class="panel-body"><dl class="kv"><dt>Run bundles</dt><dd class="mono">' + esc(ws.resultsDir || "results/") + '</dd><dt>Suites</dt><dd class="mono">' + esc(ws.suitesDir || "suites/") + '</dd><dt>Targets</dt><dd class="mono">' + esc(ws.targetsDir || "targets/") + '</dd><dt>Connections</dt><dd class="mono">' + esc(ws.connectionsFile || ".runtime/connections.json") + '</dd><dt>Baselines</dt><dd class="mono">SQLite store (.runtime/evals.db)</dd></dl><div class="callout warn tiny" style="margin-top:12px">' + i("AlertTriangle") + "<div>Retention and prune policies are not configurable from this local server. Bundles remain on disk until removed manually.</div></div></div></section>" +
    '<section class="panel"><div class="panel-head"><h2>Judge policy</h2>' + gap + '<span class="badge warn">No qualification store</span></div><div class="panel-body"><dl class="kv"><dt>Minimum agreement</dt><dd class="mono">85%</dd><dt>Minimum Cohen’s κ</dt><dd class="mono">0.75</dd><dt>Minimum labels</dt><dd class="mono">40</dd><dt>Qualification records</dt><dd>Not stored by this server</dd></dl><div class="rowflex" style="margin-top:13px">' + btn("Open qualification policy", "qualificationPolicyModal()", "btn sm") + btn("Manage judges", "go('graders')", "btn sm ghost") + "</div></div></section>" +
    '<section class="panel"><div class="panel-head"><h2>Advanced</h2></div><div class="panel-body"><dl class="kv"><dt>CLI binary</dt><dd class="mono">packages/cli/dist/cli.js</dd><dt>Report schema</dt><dd class="mono">kasitek.evals.report/v1</dd><dt>Workspace API</dt><dd class="mono">/api/workspace</dd></dl><div class="rowflex" style="margin-top:13px">' + btn(i("Copy") + "Copy CLI command", "navigator.clipboard?.writeText('evals run suites/faq/faq.yaml --target targets/fixture.yaml');toast('CLI command copied')", "btn sm") + btn("Refresh workspace", "refreshData()", "btn sm ghost") + "</div></div></section>" +
    "</div></div>";
}
function docsHTML() {
  const cards = [["quickstart", "Sparkles", "Quickstart · offline sample", "Run your first evaluation with no credentials.", "5 min"], ["targets", "Crosshair", "Targets & capability blockers", "Adapters, observations and supported assertions.", "4 min"], ["suites", "Layers", "Suites & dataset revisions", "Author cases, validate and publish immutable revisions.", "6 min"], ["grading", "Scale", "Graders & judge qualification", "Deterministic checks, calibration and invalidation.", "5 min"], ["compare", "GitCompare", "Controlled comparisons", "Paired diffs, provenance rules and regressions.", "5 min"], ["evidence", "ShieldCheck", "Evidence & baseline promotion", "Reports, sanitized captures, retention and rollback.", "4 min"], ["cli", "Terminal", "CLI reference", "Run, validate, compare and promote from the terminal.", "Reference"]].map(([id, ic, t, d, time]) => '<button class="doc-card" data-search="' + esc((t + " " + d + " " + id).toLowerCase()) + '" onclick="openDoc(\'' + id + '\')"><span class="icon-tile">' + i(ic) + '</span><div class="grow"><div class="cell-main" style="font-size:13px">' + t + '</div><div class="cell-sub" style="margin-top:3px">' + d + '</div></div><span class="tiny muted" style="white-space:nowrap">' + time + "</span></button>").join("");
  return '<header class="page-head"><div><h1>Documentation</h1><p>How KasiTek Evals works across the CLI, local cockpit and CI. The standalone product does not require an Agents installation.</p></div><div class="rowflex">' + btn(i("Terminal") + "CLI reference", "openDoc('cli')", "btn") + btn(i("FlaskConical") + "Run offline sample", "setTargetsView('setup');go('targets')", "btn primary") + "</div></header>" +
    '<div class="docs-layout"><section class="panel"><div class="panel-body"><div class="rowflex" style="margin-bottom:10px"><span class="badge good">' + i("Sparkles") + 'Start here</span><span class="tiny muted">5 minutes · no account needed</span></div><h2 style="margin-bottom:8px">Your first evaluation, entirely local</h2><p style="margin-bottom:13px">Pick the Offline fixture target, choose a real suite from this workspace (for example <span class="mono">smoke</span> or <span class="mono">faq</span>) and run it. The bundle lands in <span class="mono">results/</span> and opens in the cockpit.</p><div class="codebox">node packages/cli/dist/cli.js run suites/smoke/smoke.yaml --target targets/fixture.yaml --trials 1</div><div class="rowflex" style="margin-top:13px">' + btn(i("FlaskConical") + "Open first-run setup", "setTargetsView('setup');go('targets')", "btn primary") + btn("Read quickstart", "openDoc('quickstart')", "btn") + '</div></div></section>' +
    '<section class="panel"><div class="panel-head"><h2>Guides</h2>' + gap + '<input class="input" style="width:200px" aria-label="Search documentation" placeholder="Search guides" oninput="filterDocs(this.value)"></div><div class="panel-body"><div class="doc-grid" id="doc-grid">' + cards + '</div><div class="empty" id="docs-empty" hidden>' + i("Search") + '<h3>No guides match</h3><p>Try “judge”, “baseline” or “targets”.</p></div></div></section></div>' +
    '<div class="callout info" style="margin-top:16px">' + i("ShieldCheck") + "<div><strong>Standalone by design.</strong> KasiTek Evals evaluates agents, models, HTTP endpoints and CLI processes from any framework. It is not an agent-profile builder, and portable suites never carry executable code or credentials.</div></div>";
}
try {
  if (typeof docArticles === "object" && docArticles) {
    if (docArticles.quickstart) docArticles.quickstart.body = '<div class="checklist" style="margin-bottom:13px"><div class="check"><span><strong>1. Open Targets and choose Offline fixture</strong><span class="sub">No account, credentials or network connection are required.</span></span></div><div class="check"><span><strong>2. Pick a real suite</strong><span class="sub">The compatibility panel reads grader requirements from the suite spec.</span></span></div><div class="check"><span><strong>3. Run the suite</strong><span class="sub">The run bundle lands under results/ and opens in the cockpit.</span></span></div><div class="check"><span><strong>4. Inspect evidence and compare</strong><span class="sub">Open a failed trial, review a sanitized capture and compare paired runs.</span></span></div></div><div class="codebox">node packages/cli/dist/cli.js run suites/smoke/smoke.yaml --target targets/fixture.yaml --trials 1</div>';
    if (docArticles.cli) docArticles.cli.body = '<div class="codebox">node packages/cli/dist/cli.js run suites/smoke/smoke.yaml --target targets/fixture.yaml --trials 1\nnode packages/cli/dist/cli.js validate suites/smoke/smoke.yaml\nnode packages/cli/dist/cli.js compare --baseline <run> --candidate <run> --fail-on regression\nnode packages/cli/dist/cli.js report show results/<bundle>/summary.json</div><p class="tiny muted" style="margin-top:11px">The CLI and local cockpit operate on one workspace and produce matching plan digests.</p>';
  }
} catch {}
