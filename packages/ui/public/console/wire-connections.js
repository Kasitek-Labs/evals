/* Wired console — connections and search. */
async function testConnection(id) {
  try {
    const res = await wireApi("/api/connections/health?id=" + encodeURIComponent(id) + "&fresh=1");
    const fresh = (res.connections || [])[0];
    const idx = connections.findIndex((c) => c.id === id);
    if (fresh && idx >= 0) connections[idx] = wireMapConnection(fresh);
    const c = connections.find((x) => x.id === id);
    toast(c ? c.name + ": " + (c.status === "healthy" ? "healthy" + (c.raw?.health?.agentCount != null ? " · " + c.raw.health.agentCount + " agent(s)" : "") : c.status + (c.error ? " · " + c.error : "")) : "Connection checked");
    render();
  } catch (e) { toast("Connection test failed: " + e.message); }
}
function connectionDetail(id) {
  const c = connections.find((x) => x.id === id); if (!c) return;
  const h = c.raw?.health || {};
  const statusText = c.status === "healthy" ? "Healthy" : c.status === "auth" ? "Authentication failed" : c.status === "offline" ? "Offline" : c.status === "error" ? "Error" : "Not checked";
  openModal(modalHead(c.name, c.type + " connection") + '<dl class="kv"><dt>Connection</dt><dd>' + esc(c.name) + '</dd><dt>Type</dt><dd>' + esc(c.type) + '</dd><dt>Base URL</dt><dd class="mono">' + esc(c.detail) + '</dd><dt>Health</dt><dd class="' + (c.status === "healthy" ? "good" : "warn") + '">' + esc(statusText) + " · " + esc(c.last) + (c.error ? " · " + esc(c.error) : "") + '</dd><dt>Agents visible</dt><dd class="mono">' + (h.agentCount != null ? h.agentCount : "—") + '</dd><dt>Tenant</dt><dd class="mono">' + esc(c.raw?.tenantId || h.tenantId || "—") + '</dd><dt>Store</dt><dd class="mono">' + esc(state._workspace?.connectionsFile || ".runtime/connections.json") + '</dd><dt>Secret reference</dt><dd class="mono">' + (c.raw?.hasApiKey ? "local-store:" + esc(c.id.slice(0, 8)) : "no API key stored") + '</dd></dl><div class="callout info tiny" style="margin-top:12px">' + i("Lock") + "<div>Secret values are read from the local connection store at run time. They are never written into suites, fixtures, trace exports or CI summaries.</div></div><div class=\"modal-actions\">" + btn(i("RefreshCw") + "Test connection", "testConnection('" + c.id + "');closeBox()", "btn") + btn("Close", "closeBox()", "btn primary") + "</div>", "medium");
}
function openConnectionModal() {
  openModal(modalHead("Add connection", "Connect a KasiTek Agents server to this local workspace. The API key is stored only in the local connection store.") +
    '<div class="form-grid"><div class="field"><label>Name</label><input id="nc-name" placeholder="e.g. Staging router"></div><div class="field"><label>Base URL</label><input id="nc-detail" placeholder="http://127.0.0.1:3100"></div><div class="field full"><label>API key</label><input id="nc-key" type="password" placeholder="Leave blank to use the server default dev key for local connections"></div></div>' +
    '<div class="callout warn tiny" style="margin-top:12px">' + i("Lock") + "<div>The server checks <span class=\"mono\">/health</span>, <span class=\"mono\">/v1/auth/me</span> and <span class=\"mono\">/v1/agents</span> before saving. Do not paste raw keys into suites or fixtures.</div></div>" +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("Plus") + "Save connection", "addConnection()", "btn primary") + "</div>", "medium");
}
async function addConnection() {
  const label = ($("nc-name")?.value || "").trim();
  const baseUrl = ($("nc-detail")?.value || "").trim();
  const apiKey = ($("nc-key")?.value || "").trim();
  if (!/^https?:\/\//.test(baseUrl)) { toast("Enter a valid http(s) base URL"); return; }
  try {
    const res = apiKey
      ? await wireApi("/api/connections", { method: "POST", body: { baseUrl, apiKey, ...(label ? { label } : {}) } })
      : await wireApi("/api/connections/local", { method: "POST", body: { baseUrl, ...(label ? { label } : {}) } });
    closeBox();
    toast("Connected · " + (res.connection?.label || label || baseUrl) + (res.agents ? " · " + res.agents.length + " agent(s)" : ""));
    const health = await wireApi("/api/connections/health");
    connections = (health.connections || []).map(wireMapConnection);
    render();
  } catch (e) { toast("Connection failed: " + e.message); }
}
function connectionsHTML() {
  const cards = connections.map((c) => {
    const st = c.status === "healthy" ? { cls: "good", label: "Healthy", ic: "CircleCheck" } : c.status === "auth" ? { cls: "bad", label: "Auth failed", ic: "CircleX" } : c.status === "offline" ? { cls: "warn", label: "Offline", ic: "AlertTriangle" } : c.status === "error" ? { cls: "bad", label: "Error", ic: "CircleX" } : { cls: "", label: "Not checked", ic: "CircleDashed" };
    const health = c.raw?.health || {};
    return '<div class="panel pad conn-card"><div class="rowflex" style="margin-bottom:11px"><span class="icon-tile">' + i(c.icon) + '</span><div class="grow"><div class="rowflex" style="gap:7px"><h3>' + esc(c.name) + '</h3><span class="badge">' + esc(c.type) + '</span></div><div class="cell-sub">' + esc(c.detail) + '</div></div><span class="badge ' + st.cls + '">' + i(st.ic) + st.label + '</span></div>' + (c.error ? '<div class="callout warn tiny" style="margin-bottom:10px">' + i("AlertTriangle") + "<div>" + esc(c.error) + "</div></div>" : "") + '<div class="divider" style="margin:10px 0"></div><div class="rowflex"><span class="tiny muted grow">' + esc(c.last) + (health.agentCount != null ? " · " + health.agentCount + " agent(s)" : "") + "</span>" + btn(i("RefreshCw") + "Test", "testConnection('" + c.id + "')", "btn sm") + btn("Details", "connectionDetail('" + c.id + "')", "btn sm ghost") + "</div></div>";
  }).join("");
  return '<header class="page-head"><div><h1>Connections</h1><p>Agents servers available to this local workspace. Target files reference these connections at run time.</p></div><div class="rowflex">' + btn(i("BookOpen") + "Connection guide", "openDoc('targets')", "btn") + btn(i("Plus") + "Add connection", "openConnectionModal()", "btn primary") + "</div></header>" +
    '<div class="callout info" style="margin-bottom:16px">' + i("Lock") + '<div><strong>Secrets stay in the local connection store only.</strong> They are never written to suites, fixtures, traces or exported evidence. Connection health is checked per workspace.</div>' + btn("Open target setup", "setTargetsView('setup');go('targets')", "btn sm") + "</div>" +
    (cards ? '<div class="grid2" style="margin-bottom:16px">' + cards + "</div>" : '<div class="empty">' + i("Link") + "<h3>No connections yet</h3><p>Connect an Agents server or create an HTTP/fixture target directly.</p>" + btn("Add connection", "openConnectionModal()", "btn primary") + "</div>") +
    '<div class="split even"><section class="panel"><div class="panel-head"><h2>Connection store</h2>' + gap + '<span class="badge good">' + i("ShieldCheck") + 'Local-only</span></div><div class="panel-body"><dl class="kv"><dt>Location</dt><dd class="mono">' + esc(state._workspace?.connectionsFile || ".runtime/connections.json") + '</dd><dt>Secret references</dt><dd>API keys or server default dev key for local connections</dd><dt>Redaction</dt><dd>Values masked in logs, traces, reports and errors</dd><dt>Workspace scope</dt><dd>Single local workspace root</dd></dl></div></section>' +
    '<section class="panel"><div class="panel-head"><h2>What runs use</h2></div><div class="panel-body"><div class="checklist"><div class="check">' + i("CircleCheck") + '<span><strong>Targets resolve credentials at run time</strong><span class="sub">A run records the connection reference and adapter, never the secret value.</span></span></div><div class="check">' + i("CircleCheck") + '<span><strong>Agents stay configured on the server</strong><span class="sub">The cockpit only reads the agent list and deployment metadata.</span></span></div><div class="check">' + i("CircleCheck") + '<span><strong>Export stays sanitized</strong><span class="sub">Portable evidence bundles never include connection files or environment dumps.</span></span></div></div></div></section></div>';
}
function openSearch() {
  const items = [];
  navList.forEach((n) => items.push({ type: "Page", name: n.name, sub: "Workspace destination", icon: n.icon, action: "closeBox();go('" + n.id + "')" }));
  runs.forEach((r) => items.push({ type: "Run", name: r.name, sub: r.suite + " · " + r.target + " · " + (r.passRate == null ? "running" : r.passRate + "%"), icon: "Play", action: "closeBox();openRun('" + r.id + "')" }));
  suites.forEach((s) => items.push({ type: "Suite", name: s.name, sub: "Suite revision r" + s.rev + " · " + s.cases.length + " cases", icon: "Layers", action: "closeBox();state.suiteId='" + s.id + "';state.suiteCase='" + (s.cases[0]?.id || "") + "';go('suites')" }));
  issues.forEach((x) => items.push({ type: "Regression", name: x.id.slice(0, 8) + " · " + x.title, sub: x.suite + " · " + x.status + " · " + x.owner, icon: "GitBranch", action: "closeBox();openIssue('" + x.id + "')" }));
  datasets.forEach((d) => items.push({ type: "Dataset", name: d.name, sub: "d" + d.rev + " · " + d.rows + " rows", icon: "Database", action: "closeBox();state.datasetSel='" + d.id + "';go('datasets')" }));
  state.targets.forEach((t) => items.push({ type: "Target", name: t.name, sub: t.id + " · " + (adapters[t.adapter]?.name || t.adapter), icon: "Crosshair", action: "closeBox();go('targets')" }));
  connections.forEach((c) => items.push({ type: "Connection", name: c.name, sub: c.detail + " · " + c.status, icon: "Link", action: "closeBox();go('connections')" }));
  const rows = items.map((x) => '<button class="search-res" data-search="' + esc((x.type + " " + x.name + " " + x.sub).toLowerCase()) + '" onclick="' + esc(x.action) + '"><span class="icon-tile sm">' + i(x.icon) + '</span><div class="grow"><div class="cell-main tiny">' + esc(x.name) + '</div><div class="cell-sub">' + esc(x.sub) + '</div></div><span class="badge">' + x.type + "</span></button>").join("");
  openModal(modalHead("Search", "Find pages, runs, suites, regressions, datasets, targets and connections") + '<div class="field" style="margin-bottom:12px"><input id="search-q" placeholder="Type to filter…" oninput="filterSearch(this.value)" autocomplete="off"></div><div class="search-list" id="search-results">' + rows + '</div><div class="empty" id="search-empty" hidden>' + i("Search") + '<h3>No matches</h3><p>Try a run, suite, target or regression ID.</p></div>', "medium");
  setTimeout(() => { const q = $("search-q"); if (q) q.focus(); }, 30);
}
