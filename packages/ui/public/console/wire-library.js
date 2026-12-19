/* Wired console — datasets, targets wizard, and graders library. */
async function wireReloadDatasets() {
  const res = await wireApi("/api/datasets");
  datasets = await wireLoadDatasets(res.datasets || []);
  if (!datasets.find((d) => d.id === state.datasetSel)) state.datasetSel = datasets[0]?.id || "";
}
function pinDataset() {
  const d = dsById(state.datasetSel);
  state.datasetPin = d.id;
  toast(d.name + " pinned at d" + d.rev + " for this planning session");
  render();
}
function datasetRevisionModal() { wireDatasetModal("revision"); }
function importDatasetModal() { wireDatasetModal("import"); }
function wireDatasetModal(mode) {
  const d = dsById(state.datasetSel);
  const isImport = mode === "import";
  const nextVersion = isImport ? 1 : d.rev + 1;
  const name = isImport ? (d.name + "-import") : d.name;
  openModal(modalHead(isImport ? "Import dataset revision" : "Create dataset revision", "Rows are validated by the shared importer and stored as an immutable versioned dataset.") +
    '<div class="callout info" style="margin-bottom:13px">' + i("Database") + "<div><strong>" + esc(name) + "</strong> · d" + d.rev + " → d" + nextVersion + "<br>" + d.rows + " rows currently · format " + esc(d.format) + "</div></div>" +
    '<div class="form-grid"><div class="field"><label>Dataset name</label><input id="ds-name" value="' + esc(name) + '"' + (isImport ? "" : " readonly") + '></div><div class="field"><label>Version</label><input id="ds-version" value="' + nextVersion + '"></div><div class="field"><label>Format</label><select id="ds-format"><option value="jsonl" selected>jsonl</option><option value="json">json</option><option value="csv">csv</option><option value="yaml">yaml</option></select></div></div>' +
    '<div class="field" style="margin-top:12px"><label>Rows content</label><textarea id="ds-content" style="min-height:190px" placeholder=\'{"id":"q1","input":{"content":"hello"},"expected":[{"kind":"text","contains":["ok"]}]}\'></textarea><span class="tiny muted">JSONL rows require id and input/content. CSV headers require id and content (optional expected_contains separated by ;).</span></div>' +
    '<div id="ds-preview" style="margin-top:10px"></div>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("CircleCheck") + "Preview", "wirePreviewDataset()", "btn") + btn(i("Save") + "Create revision d" + nextVersion, "confirmDatasetRevision()", "btn primary") + "</div>", "medium");
  if (d.available !== false) wireFetch("/api/datasets/" + encodeURIComponent(d.id) + "/download").then((r) => r.ok ? r.text() : "").then((text) => { const ta = $("ds-content"); if (ta && !ta.value) ta.value = text; }).catch(() => {});
}
async function wirePreviewDataset() {
  const box = $("ds-preview"); if (!box) return;
  const content = $("ds-content")?.value || "", format = $("ds-format")?.value || "jsonl";
  box.innerHTML = '<div class="callout info tiny">' + i("CircleDashed") + "<div>Validating rows…</div></div>";
  try {
    const res = await wireApi("/api/datasets/preview", { method: "POST", body: { content, format } });
    const p = res.preview || {};
    if (p.valid) box.innerHTML = '<div class="callout good tiny">' + i("CircleCheck") + "<div><strong>" + (p.rows?.length || 0) + " rows valid</strong> · row ids " + esc((p.rowIds || []).slice(0, 12).join(", ")) + ' · digest <span class="hash">' + esc(String(p.digest || "").slice(0, 16)) + "</span></div></div>";
    else box.innerHTML = '<div class="callout bad tiny">' + i("AlertTriangle") + "<div><strong>Validation failed</strong><br>" + esc((p.diagnostics || []).map((x) => "row " + x.row + " " + x.field + ": " + x.message).join("; ")) + "</div></div>";
  } catch (e) { box.innerHTML = '<div class="callout bad tiny">' + i("AlertTriangle") + "<div>" + esc(e.message) + "</div></div>"; }
}
async function confirmDatasetRevision() {
  const name = ($("ds-name")?.value || "").trim(), version = ($("ds-version")?.value || "").trim(), format = $("ds-format")?.value || "jsonl", content = $("ds-content")?.value || "";
  if (!name || !version || !content.trim()) { toast("Name, version and content are required"); return; }
  try {
    const res = await wireApi("/api/datasets", { method: "POST", body: { mode: "versioned", name, version, format, content } });
    closeBox(); toast("Dataset revision created · " + name + " d" + version);
    await wireReloadDatasets();
    state.datasetSel = res.dataset?.id || datasets.find((d) => d.name === name)?.id || state.datasetSel;
    render();
  } catch (e) {
    const diag = e.payload?.diagnostics ? " · " + e.payload.diagnostics.map((x) => "row " + x.row + " " + x.field + ": " + x.message).join("; ") : "";
    toast("Dataset import failed: " + e.message + diag);
  }
}
function confirmDatasetImport() { confirmDatasetRevision(); }
function datasetsHTML() {
  const d = dsById(state.datasetSel);
  if (!d) return '<div class="empty">' + i("Database") + "<h3>No datasets</h3><p>Import a versioned dataset to get started.</p>" + btn("Import rows", "importDatasetModal()", "btn primary") + "</div>";
  if (state.datasetSel !== d.id) state.datasetSel = d.id;
  const hist = d.history.map((h, k) => '<div class="timeline-item ' + (k === 0 ? "active" : "") + '"><div class="t">' + esc(h.rev) + " " + (k === 0 ? '<span class="badge good">Current</span>' : '<span class="badge">Previous</span>') + '</div><div class="d">' + esc(h.note) + '</div><div class="d">' + esc(h.who) + " · " + esc(h.when) + ' · <span class="hash">' + esc(h.digest) + "</span></div></div>").join("");
  const rows = d.preview.map((r) => '<tr><td class="mono strong">' + esc(r.id) + "</td><td>" + esc(r.input) + "</td><td>" + esc(r.expected) + '</td><td><span class="badge">' + esc(r.split) + "</span></td></tr>").join("") || '<tr><td colspan="4"><div class="empty">' + i("Database") + "<h3>No rows previewed</h3><p>" + (d.available === false ? "The dataset artifact is missing from the local store." : "Download returned no parseable rows.") + "</p></div></td></tr>";
  const pinned = state.datasetPin === d.id ? [...new Set([...d.pinnedBy, "This session"])] : d.pinnedBy;
  return '<header class="page-head"><div><h1>Datasets</h1><p>Versioned input rows and expected labels stored in the local artifact store. Suites can pin a dataset revision by name.</p></div><div class="rowflex">' + btn(i("Upload") + "Import rows", "importDatasetModal()", "btn") + btn(i("Plus") + "New revision", "datasetRevisionModal()", "btn primary") + "</div></header>" +
    '<div class="split wide-left"><section class="panel"><div class="panel-head"><div><h2>Dataset preview</h2><div class="cell-sub">Showing the first ' + d.preview.length + " of " + d.rows + ' rows · format ' + esc(d.format) + '</div></div>' + gap + '<select aria-label="Dataset" onchange="setDataset(this.value)">' + datasets.map((x) => '<option value="' + esc(x.id) + '"' + sel(x.id, d.id) + ">" + esc(x.name) + " · d" + x.rev + "</option>").join("") + '</select></div><div class="table-wrap"><table class="tbl ds-table"><thead><tr><th>Case</th><th>Input</th><th>Expected</th><th>Split</th></tr></thead><tbody>' + rows + '</tbody></table></div><div class="panel-foot tiny muted">Pinned by: ' + esc(pinned.join(", ")) + " · Stored in local artifact store · Read-only once published</div></section>" +
    '<div class="stack"><section class="panel"><div class="panel-head"><h2>' + esc(d.name) + "</h2>" + gap + (d.available === false ? '<span class="badge warn">' + i("AlertTriangle") + "Artifact missing</span>" : '<span class="badge good">' + i("Check") + "d" + d.rev + "</span>") + '</div><div class="panel-body"><p style="margin-bottom:12px">' + esc(d.description) + '</p><dl class="kv"><dt>Rows</dt><dd class="mono">' + d.rows + '</dd><dt>Columns</dt><dd class="mono">' + esc(d.columns.join(", ")) + '</dd><dt>Dataset record</dt><dd class="mono">' + esc(d.id) + '</dd><dt>Pinned by</dt><dd>' + esc(pinned.join(", ")) + '</dd><dt>Updated</dt><dd>' + esc(d.updated) + '</dd></dl><div class="rowflex" style="margin-top:13px">' + btn(i("Check") + "Pin d" + d.rev + " for new runs", "pinDataset()", "btn sm mint") + (d.available === false ? "" : btn(i("Download") + "Download rows", "wireDownload('/api/datasets/" + encodeURIComponent(d.id) + "/download','" + esc(d.name.replace(/[^a-z0-9._-]/gi, "-") + "-v" + d.rev + "." + d.format) + "')", "btn sm ghost")) + "</div></div></section>" +
    '<section class="panel"><div class="panel-head"><h2>Revision history</h2>' + gap + '<span class="badge">' + d.history.length + ' revisions</span></div><div class="panel-body"><div class="timeline">' + hist + "</div></div></section>" +
    '<div class="callout info tiny">' + i("Lock") + "<div>Rows are immutable per published revision. Creating a new revision stores new content; existing runs keep the dataset revision they referenced.</div></div></div></div>";
}

/* Targets */
function wireWizardCaps() { return wireCapsForType(state.wizard.type); }
function wireWizardRealCaps() { return wireRealCapsForAdapter(WIRE_PROTO_TO_ADAPTER[state.wizard.type] || state.wizard.type); }
function wireWizardValid() {
  const w = state.wizard;
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/.test(String(w.id || "").trim())) return false;
  if (!String(w.title || "").trim()) return false;
  if (w.type === "http") return /^https?:\/\//.test(w.endpoint || "");
  if (w.type === "agents") return /^https?:\/\//.test(w.endpoint || "") && !!String(w.agentId || "").trim();
  if (w.type === "model") return /^https?:\/\//.test(w.endpoint || "") && !!String(w.model || "").trim();
  if (w.type === "cli") return !!String(w.command || "").trim() && !!w.trust;
  return true;
}
state.wizardValid = wireWizardValid;
function wireWizardMissing() {
  const w = state.wizard, s = suiteById(w.suite), caps = wireWizardCaps();
  return (s?.requires || []).filter((k) => !caps.includes(k));
}
function setWizardType(t) {
  const w = state.wizard, map = { fixture: "fixture", agents: "agent-server", http: "http-json", model: "model-direct", cli: "cli-process" };
  w.type = t; w.obs = "none"; w.error = "";
  if (!String(w.id || "").trim() || /^target-/.test(w.id)) w.id = "target-" + t + "-" + Date.now().toString(36);
  if (!String(w.title || "").trim() || / target$/.test(w.title)) w.title = (adapters[t]?.name || t) + " target";
  if (t === "agents") { w.endpoint = w.endpoint || "http://127.0.0.1:3100"; w.agentId = w.agentId || ""; }
  if (t === "http") w.endpoint = w.endpoint || "http://127.0.0.1:4310/agent";
  if (t === "model") { w.provider = w.provider || "Anthropic"; w.endpoint = w.endpoint || "https://api.anthropic.com/v1"; w.model = w.model || "claude-sonnet-4-5"; }
  if (t === "cli") { w.command = w.command || "node agent.js --json"; w.cwd = w.cwd || "./agent"; }
  render();
}
function setWizardSelect(key, val) { state.wizard[key] = val; state.wizard.error = ""; render(); }
function setWizardTrust(v) { state.wizard.trust = v; state.wizard.error = ""; render(); }
function setWizardField(key, val) { state.wizard[key] = val; state.wizard.error = ""; }
function wizardStep(n) {
  const w = state.wizard;
  if (n === w.step) return;
  if (n === 1 && w.step === 0) {
    if (!String(w.id || "").trim()) w.id = "target-" + (w.type || "fixture") + "-" + Date.now().toString(36);
    if (!String(w.title || "").trim()) w.title = (adapters[w.type]?.name || w.type || "Target") + " target";
  }
  if (n > w.step) {
    if (w.step === 1 && !wireWizardValid()) {
      w.error = "Complete the target id, title and required connection fields before continuing.";
      render(); return;
    }
    w.error = "";
  }
  w.step = Math.max(0, Math.min(2, n)); render();
}
function wizardNext() { wizardStep(state.wizard.step + 1); }
function wizardBack() { wizardStep(state.wizard.step - 1); }
function wizConnectionFields(w) {
  const common = '<div class="form-grid"><div class="field"><label>Target ID</label><input value="' + esc(w.id) + '" placeholder="e.g. support-router" oninput="setWizardField(\'id\',this.value)"></div><div class="field"><label>Display title</label><input value="' + esc(w.title) + '" placeholder="e.g. Support router" oninput="setWizardField(\'title\',this.value)"></div>';
  if (w.type === "agents") return common + '<div class="field full"><label>Agents server base URL</label><input value="' + esc(w.endpoint) + '" placeholder="http://127.0.0.1:3100" oninput="setWizardField(\'endpoint\',this.value)"></div><div class="field"><label>Agent ID</label><input value="' + esc(w.agentId || "") + '" placeholder="Agent UUID on the server" oninput="setWizardField(\'agentId\',this.value)"></div><div class="field"><label>API key (optional)</label><input value="' + esc(w.apiKey || "") + '" placeholder="Uses env EVALS_AGENT_SERVER_API_KEY when blank" oninput="setWizardField(\'apiKey\',this.value)"></div></div><div class="callout info tiny" style="margin-top:12px">' + i("ShieldCheck") + "<div>Deployment resources and tools stay configured on the Agents server. The key is written to the local target YAML only if you enter it.</div></div>";
  if (w.type === "http") return common + '<div class="field full"><label>Endpoint URL</label><input value="' + esc(w.endpoint) + '" placeholder="https://agent.example.com/respond" oninput="setWizardField(\'endpoint\',this.value)"></div></div><div class="callout warn tiny" style="margin-top:12px">' + i("AlertTriangle") + "<div><strong>HTTP JSON adapter.</strong> " + esc(adapters.http.note) + "</div></div>";
  if (w.type === "model") return common + '<div class="field"><label>Provider</label><select onchange="setWizardSelect(\'provider\',this.value)">' + ["Anthropic", "OpenAI"].map((x) => "<option" + sel(x, w.provider) + ">" + x + "</option>").join("") + '</select></div><div class="field"><label>Model</label><input value="' + esc(w.model) + '" oninput="setWizardField(\'model\',this.value)"></div><div class="field full"><label>Provider base URL</label><input value="' + esc(w.endpoint) + '" oninput="setWizardField(\'endpoint\',this.value)"></div></div><div class="callout warn tiny" style="margin-top:12px">' + i("AlertTriangle") + "<div><strong>Direct model target.</strong> " + esc(adapters.model.note) + "</div></div>";
  if (w.type === "cli") return common + '<div class="field"><label>Command</label><input value="' + esc(w.command) + '" oninput="setWizardField(\'command\',this.value)"></div><div class="field"><label>Working directory</label><input value="' + esc(w.cwd || "./") + '" oninput="setWizardField(\'cwd\',this.value)"></div></div><label class="checkline" style="margin-top:13px"><input type="checkbox"' + (w.trust ? " checked" : "") + ' onchange="setWizardTrust(this.checked)"><span><strong>I trust this local command</strong><span class="sub">CLI targets execute on this host. Commands come from this local target file, never from a suite import.</span></span></label><div class="callout warn tiny" style="margin-top:12px">' + i("Terminal") + "<div>" + esc(adapters.cli.note) + "</div></div>";
  return common + '<div class="callout good tiny" style="margin-top:12px">' + i("FlaskConical") + "<div><strong>No credentials or network required.</strong> The fixture adapter runs hermetic reference responses and writes a verified local bundle.</div></div></div>";
}
function wizardHTML() {
  const w = state.wizard, a = adapters[w.type] || adapters.fixture;
  let body = "";
  if (w.step === 0) {
    body = '<div class="section-title">Choose how to reach the system under test</div><div class="target-opts">' + Object.entries(adapters).map(([id, x]) => '<button class="target-opt ' + (w.type === id ? "active" : "") + '" onclick="setWizardType(\'' + id + '\')">' + i(x.icon) + '<span class="name">' + x.name + '</span><span class="desc">' + x.desc + "</span></button>").join("") + '</div><div class="callout info" style="margin-top:16px">' + i("Sparkles") + "<div><strong>Evaluating something external?</strong> An HTTP agent works without a KasiTek account. No credentials at hand? Choose <strong>Offline fixture</strong> to finish setup with a real local run.</div></div><div class=\"wizard-actions\"><span class=\"tiny muted\">Step 1 of 3 · Target adapter</span>" + gap + btn("Cancel", "state.targetsView='list';render()", "btn") + btn("Continue to connection " + arrow, "wizardNext()", "btn primary") + "</div>";
  } else if (w.step === 1) {
    body = '<div class="rowflex" style="margin-bottom:13px"><span class="icon-tile">' + i(a.icon) + '</span><div><h3>' + a.name + '</h3><div class="cell-sub">' + a.desc + '</div></div>' + gap + '<span class="badge good">' + i("Check") + 'Local adapter</span></div>' + wizConnectionFields(w) + (w.error ? '<div class="callout bad" style="margin-top:13px">' + i("AlertTriangle") + "<div><strong>Connection incomplete.</strong> " + esc(w.error) + "</div></div>" : "") + '<div class="wizard-actions">' + btn("Back", "wizardBack()", "btn") + '<span class="tiny muted">Step 2 of 3 · Connection</span>' + gap + btn("Continue to capabilities " + arrow, "wizardNext()", "btn primary") + "</div>";
  } else {
    const caps = wireWizardCaps(), missing = wireWizardMissing(), s = suiteById(w.suite);
    const capRows = capsList.map(([k, label]) => '<div class="cap-row"><span>' + label + "</span>" + (caps.includes(k) ? '<span class="badge good">' + i("Check") + "Supported</span>" : '<span class="badge">Not available</span>') + "</div>").join("");
    const needRows = (s?.requires || []).map((k) => { const ok = caps.includes(k), label = (capsList.find((c) => c[0] === k) || [k, k])[1]; return '<div class="check' + (ok ? "" : " bad") + '">' + i(ok ? "CircleCheck" : "CircleX") + "<span><strong>" + label + '</strong><span class="sub">' + (ok ? "Can be observed by this target" : "Required by " + esc(s.name) + " — unsupported assertion") + "</span></span></div>"; }).join("");
    const blockers = [];
    if (!wireWizardValid()) blockers.push("Complete the connection fields before saving.");
    if (missing.length) blockers.push("This target does not support: " + missing.map((k) => (capsList.find((c) => c[0] === k) || [k, k])[1].toLowerCase()).join(", ") + ".");
    const fix = missing.length ? '<div class="rowflex" style="margin-top:10px">' + (w.type !== "fixture" ? btn("Switch to Offline fixture", "setWizardType('fixture')", "btn sm mint") : "") + btn("Manage suites", "state.targetsView='list';go('suites')", "btn sm") + "</div>" : "";
    body = '<div class="grid2"><div class="panel soft pad"><div class="section-title">Capability declaration</div><div style="margin-bottom:9px">' + capRows + '</div><p class="tiny muted">' + esc(a.note) + '</p></div><div class="panel soft pad"><div class="rowflex" style="margin-bottom:9px"><div class="section-title" style="margin:0">Suite compatibility</div>' + gap + '<select aria-label="Suite" onchange="setWizardSelect(\'suite\',this.value)" style="max-width:200px">' + suites.map((x) => '<option value="' + x.id + '"' + sel(x.id, w.suite) + ">" + esc(x.name) + "</option>").join("") + '</select></div><div class="checklist">' + (needRows || '<div class="tiny muted">No suites loaded.</div>') + "</div>" + fix + "</div></div>" +
      '<div class="plan-strip"><div><span class="obs-l">Target</span><span>' + esc(a.name) + '</span></div><div><span class="obs-l">Suite</span><span>' + esc(s?.name || "—") + " · " + (s?.cases?.length || 0) + ' cases</span></div><div><span class="obs-l">Planned trials</span><span>' + ((s?.cases?.length || 0) * Number(state.plan?.trials || 1)) + '</span></div><div><span class="obs-l">Estimated cost</span><span>' + (w.type === "fixture" ? "$0.00 · local" : "~$" + (((s?.cases?.length || 0) * 0.011).toFixed(2))) + "</span></div></div>" +
      (blockers.length ? '<div class="callout bad" style="margin-top:13px">' + i("AlertTriangle") + "<div><strong>Capability blockers.</strong><br>" + blockers.map(esc).join(" ") + "</div></div>" : '<div class="callout good" style="margin-top:13px">' + i("CircleCheck") + "<div><strong>Capability check passed.</strong> Every observation required by " + esc(s?.name || "the suite") + " is declared by this target.</div></div>") +
      '<div class="wizard-actions">' + btn("Back", "wizardBack()", "btn") + '<span class="tiny muted">Step 3 of 3 · Review</span>' + gap + btn("Save target", "saveWizardTarget(false)", "btn") + '<button class="btn primary" onclick="saveWizardTarget(true)"' + (blockers.length ? " disabled" : "") + ">" + i(w.type === "fixture" ? "FlaskConical" : "Play") + (w.type === "fixture" ? "Save & run fixture" : "Save & run") + "</button></div>";
  }
  return '<section class="panel wizard"><div class="panel-body">' + wizStepsHTML(w.step) + body + "</div></section>";
}
async function saveWizardTarget(runSample) {
  const w = state.wizard;
  if (!wireWizardValid()) { w.step = 1; w.error = "Complete the target id, title and required connection fields before saving."; render(); return; }
  const adapter = WIRE_PROTO_TO_ADAPTER[w.type] || "fixture";
  const config = { id: String(w.id).trim(), title: String(w.title).trim(), adapter };
  if (w.type === "agents") { config.baseUrl = String(w.endpoint).trim(); config.agentId = String(w.agentId || "").trim(); if (w.apiKey) config.apiKey = String(w.apiKey); }
  if (w.type === "http") config.baseUrl = String(w.endpoint).trim();
  if (w.type === "model") { config.provider = String(w.provider || "Anthropic").toLowerCase(); config.model = String(w.model || "").trim(); config.baseUrl = String(w.endpoint || "").trim(); if (w.apiKey) config.apiKey = String(w.apiKey); }
  if (w.type === "cli") { config.command = String(w.command || "").trim(); if (w.cwd) config.cwd = String(w.cwd); }
  try {
    const res = await wireApi("/api/targets", { method: "POST", body: { target: config } });
    await wireLoadAllData();
    const saved = state.targets.find((t) => t.id === res.target?.id);
    state.targetsView = "list"; w.step = 0; w.error = "";
    toast("Target saved · " + (res.target?.path || config.id));
    if (runSample) {
      const suite = suites.find((s) => s.id === state.plan?.suite) || suites.find((s) => s.id === w.suite) || suites[0];
      if (saved && suite) {
        state.plan = { suite: suite.id, target: saved.id, trials: "1", baseline: "none", _preview: null };
        state.targetsView = "list"; render();
        await startPlannedRun();
        return;
      }
    }
    render();
  } catch (e) { w.error = e.message; w.step = 2; render(); toast("Target save failed: " + e.message); }
}
async function testTarget(id) {
  const t = targetById(id); if (!t) return;
  if (!t.path) { toast(t.name + " has no target file path"); return; }
  try {
    const res = await wireApi("/api/health?target=" + encodeURIComponent(t.path));
    let detail = "";
    try { const parsed = JSON.parse(res.output || "{}"); detail = parsed.message || parsed.error || (parsed.ok ? "healthy" : ""); } catch { detail = (res.output || "").trim().slice(0, 120); }
    t.lastCheck = "checked " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    t.status = res.code === 0 ? "healthy" : "error";
    toast(t.name + ": " + (res.code === 0 ? "healthy" : "check failed") + (detail ? " · " + detail : ""));
    render();
  } catch (e) { t.lastCheck = "failed just now"; t.status = "error"; toast(t.name + " health check failed: " + e.message); render(); }
}
function useTargetInRun(id) {
  state.plan = { ...(state.plan || {}), suite: state.plan?.suite || suites[0]?.id || "", target: id, trials: state.plan?.trials || "1", baseline: state.plan?.baseline || "none", _preview: null };
  openNewRunModal(state.plan.suite, id);
}
function targetCardHTML(t) {
  const a = adapters[t.adapter] || adapters.fixture;
  const chips = capsList.map(([k, label]) => '<span class="cap-chip ' + (t.caps.includes(k) ? "on" : "") + '">' + i(t.caps.includes(k) ? "Check" : "X") + label + "</span>").join("");
  return '<div class="panel pad target-card"><div class="rowflex" style="margin-bottom:10px"><span class="icon-tile">' + i(a.icon) + '</span><div class="grow"><div class="rowflex" style="gap:7px"><h3>' + esc(t.name) + "</h3>" + (t.limited ? '<span class="badge warn">Limited</span>' : '<span class="badge good">Full</span>') + '</div><div class="cell-sub">' + esc(t.detail) + '</div></div><span class="dot-status ' + (t.status === "healthy" ? "good" : "warn") + '" title="' + esc(t.status) + '"></span></div><p class="tiny muted" style="margin-bottom:10px">' + esc(t.note) + '</p><div class="cap-chips">' + chips + '</div><div class="divider"></div><div class="rowflex"><span class="tiny muted grow">' + esc(a.name) + " · " + esc(t.id) + " · " + esc(t.lastCheck) + '</span>' + btn("Test", "testTarget('" + esc(t.id) + "')", "btn sm") + btn("Use in new run", "useTargetInRun('" + esc(t.id) + "')", "btn sm mint") + "</div></div>";
}
function targetsListHTML() {
  const types = ["agents", "http", "model", "cli", "fixture"];
  const matrix = '<div class="table-wrap"><table class="tbl cap-matrix"><thead><tr><th>Capability</th><th>KasiTek Agents</th><th>HTTP JSON</th><th>Model direct</th><th>CLI process</th><th>Offline fixture</th></tr></thead><tbody>' + capsList.map(([k, label]) => '<tr><td class="cell-main">' + label + "</td>" + types.map((a) => "<td>" + (wireCapsForType(a).includes(k) ? '<span class="good">' + i("CircleCheck") + "</span>" : '<span class="muted">' + i("CircleX") + "</span>") + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>";
  return '<div class="callout info" style="margin-bottom:16px">' + i("ShieldCheck") + '<div class="grow"><strong>Capabilities come from the adapter, not the suite.</strong> A response-only HTTP or model target shows a blocker before a run can start if a suite requires tool calls or backend observations.</div>' + btn(i("Plus") + "New target setup", "setTargetsView('setup')", "btn sm mint") + "</div>" +
    '<div class="grid2" style="margin-bottom:16px">' + (state.targets.map(targetCardHTML).join("") || '<div class="empty">' + i("Crosshair") + "<h3>No targets</h3><p>Create a target with the setup wizard.</p></div>") + "</div>" +
    '<section class="panel"><div class="panel-head"><div><h2>Target × grader compatibility</h2><div class="cell-sub">Generated from real adapter capability declarations</div></div>' + gap + '<span class="badge">6 capabilities</span></div>' + matrix + "</section>";
}
function targetsHTML() {
  const setup = state.targetsView === "setup";
  return '<header class="page-head"><div><h1>Targets</h1><p>Connect the agent, endpoint, CLI or model you want to evaluate. Target files live under targets/ and declare which observations they can prove.</p></div><div class="rowflex">' + btn(i("BookOpen") + "Adapter docs", "openDoc('targets')", "btn") + btn(setup ? "View connected targets (" + state.targets.length + ")" : "New target setup", setup ? "setTargetsView('list')" : "setTargetsView('setup')", "btn" + (setup ? "" : " primary")) + "</div></header>" +
    (setup ? '<div class="rowflex" style="margin-bottom:13px"><span class="badge mint">' + i("Sparkles") + 'Guided setup</span><span class="tiny muted">Creates a real target YAML file · no account needed for HTTP or fixture targets</span></div>' + wizardHTML() : targetsListHTML());
}

/* Graders */
function selectJudge(id) { state.judgeId = id; render(); }
function qualifyJudge() { toast("Judge qualification is not persisted by this local server"); }
function invalidateJudge() { toast("Judge qualification is not persisted by this local server"); }
function recalibrateJudge() { toast("No calibration store is available in this local workspace"); }
function newGraderModal() {
  openModal(modalHead("Grader library", "Graders are defined inside suite task specs and validated by the shared compiler.") + '<div class="callout info">' + i("Info") + "<div>Create or edit graders through the Suite editor (text assertions) or by editing the suite YAML/JSON directly. Non-text graders are preserved when you save from the cockpit.</div></div><div class=\"modal-actions\">" + btn("Close", "closeBox()", "btn primary") + btn("Open suites", "closeBox();go('suites')", "btn") + "</div>", "medium");
}
function addGrader() { toast("Create graders through suite specs"); closeBox(); }
function gradersHTML() {
  const j = judges.find((x) => x.id === state.judgeId) || judges[0];
  const grows = graders.map((g) => '<tr><td><div class="rowflex"><span class="icon-tile sm">' + i(g.icon) + '</span><div><div class="cell-main">' + esc(g.name) + '</div><div class="cell-sub">' + esc(g.desc) + "</div></div></div></td><td><span class=\"badge\">" + esc(g.kind) + '</span></td><td class="mono">' + esc(g.rev) + "</td><td>" + g.usedBy.length + " suite" + (g.usedBy.length === 1 ? "" : "s") + '<div class="cell-sub">' + esc(g.usedBy[0] || "Unused") + (g.usedBy.length > 1 ? " +" + (g.usedBy.length - 1) : "") + '</div></td><td><span class="badge">' + esc(g.status) + "</span></td><td>" + btn("Details", "graderDetail('" + g.id + "')", "btn sm ghost") + "</td></tr>").join("");
  const cards = judges.map((x) => '<button class="judge-card ' + (x.id === j.id ? "active" : "") + '" onclick="selectJudge(\'' + esc(x.id) + '\')"><div class="rowflex"><div class="grow"><div class="cell-main">' + esc(x.model) + '</div><div class="cell-sub">Rubric ' + esc(x.rubric) + (x.suite ? " · " + esc(x.suite) : "") + '</div></div><span class="badge warn">' + i("AlertTriangle") + 'Unqualified</span></div><div class="judge-stats"><span>Agreement <b class="mono">—</b></span><span>κ <b class="mono">—</b></span><span>Labels <b class="mono">0</b></span></div><div class="cell-sub">' + esc(x.note) + "</div></button>").join("");
  const qpanel = '<div class="panel-head"><div><h2>' + esc(j.model) + ' <span class="muted">· rubric ' + esc(j.rubric) + '</span></h2><div class="cell-sub">Judge qualification & calibration status</div></div>' + gap + '<span class="badge warn">' + i("AlertTriangle") + 'No qualification record</span></div><div class="panel-body"><div class="callout warn" style="margin-bottom:13px">' + i("AlertTriangle") + "<div><strong>No qualification store is available in this local workspace.</strong><br>Rubric grader scores cannot be marked gating-eligible here. Use the CLI/core qualification workflow before relying on rubric scores for release gates.</div></div><div class=\"judge-metrics\"><div><span class=\"obs-l\">Human agreement</span><span class=\"jnum mono\">—</span><span class=\"tiny muted\">threshold ≥ 85%</span></div><div><span class=\"obs-l\">Cohen’s kappa</span><span class=\"jnum mono\">—</span><span class=\"tiny muted\">threshold ≥ 0.75</span></div><div><span class=\"obs-l\">Calibration set</span><span class=\"jnum mono\">0</span><span class=\"tiny muted\">human-labelled cases</span></div><div><span class=\"obs-l\">Last calibrated</span><span class=\"jnum\" style=\"font-size:16px\">Never</span><span class=\"tiny muted\">No record</span></div></div>" + (j.prompt ? '<div class="section-title" style="margin-top:14px">Rubric prompt</div><div class="codebox capture-snippet">' + esc(String(j.prompt).slice(0, 1200)) + "</div>" : "") + '<div class="rowflex" style="margin-top:15px"><button class="btn sm" disabled>Run qualification</button><button class="btn sm" disabled>Invalidate judge</button>' + gap + '<span class="tiny muted">Disabled — not persisted by this server</span></div></div>';
  return '<header class="page-head"><div><h1>Graders</h1><p>Deterministic checks and model judges derived from real suite files. Every trial records the grader results from its bundle.</p></div><div class="rowflex">' + btn(i("BookOpen") + "Qualification policy", "qualificationPolicyModal()", "btn") + btn(i("Plus") + "New grader", "newGraderModal()", "btn primary") + "</div></header>" +
    '<section class="panel" style="margin-bottom:16px"><div class="panel-head"><div><h2>Grader library</h2><div class="cell-sub">Derived from the suite files in this workspace</div></div>' + gap + '<span class="badge">' + graders.length + ' graders</span></div><div class="table-wrap"><table class="tbl grader-table"><thead><tr><th>Grader</th><th>Kind</th><th>Revision</th><th>Used by</th><th>Status</th><th></th></tr></thead><tbody>' + grows + "</tbody></table></div></section>" +
    '<div class="split wide-left"><section class="panel"><div class="panel-head"><div><h2>Judge profiles</h2><div class="cell-sub">Select a judge to inspect its rubric and qualification status</div></div>' + gap + '<span class="badge">0 qualified</span></div><div class="panel-body"><div class="judge-list">' + cards + '</div><div class="callout info tiny" style="margin-top:13px">' + i("Info") + "<div>Judges score rubric assertions only. Deterministic output, tool and state checks never depend on a model judge.</div></div></div></section><section class=\"panel\">" + qpanel + "</section></div>";
}
