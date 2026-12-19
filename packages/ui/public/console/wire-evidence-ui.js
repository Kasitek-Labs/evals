/* Wired console — evidence page rendering. */
function reportCardHTML(run) {
  const running = run.status === "running", failed = run.status === "failed", good = run.status === "passed";
  const verdict = running ? "Provisional" : failed ? "Failed" : "Passed";
  const sub = running ? "Run in progress · evidence not finalized" : run.passed + " of " + run.total + " trials passed · " + (run.passRate == null ? "—" : run.passRate + "%");
  const manifest = run._detail?.manifest || {};
  const summary = run._detail?.summary || run.raw?.summary || {};
  const redaction = manifest.redaction?.applied ? "Redaction applied" : "Local bundle";
  const dataset = manifest.dataset ? `${manifest.dataset.name || manifest.dataset.id || "dataset"} ${manifest.dataset.version || ""}`.trim() : run.dataset || "—";
  return '<section class="panel report-card"><div class="panel-head"><div class="rowflex"><span class="icon-tile sm">' + i("File") + '</span><div><h2>Evidence bundle</h2><div class="cell-sub">Portable local result directory · immutable after finalize</div></div></div>' + gap + '<span class="badge ' + (running ? "info" : good ? "good" : "bad") + '">' + (running ? "Provisional" : "Finalized") + "</span>" + btn("Preview", "previewReport(runById('" + run.id + "'))", "btn sm") + btn(i("Download") + "Export summary", "exportReport(runById('" + run.id + "'))", "btn sm primary") + '</div><div class="panel-body"><div class="report-hero"><div class="verdict-tile ' + (running ? "info" : good ? "good" : "bad") + '">' + i(running ? "CircleDashed" : good ? "CircleCheck" : "CircleX") + '</div><div class="grow"><div class="tiny muted" style="text-transform:uppercase;letter-spacing:.05em;margin-bottom:4px">Run verdict</div><h2 style="font-size:21px;margin-bottom:4px">' + esc(run.name) + " " + verdict.toLowerCase() + '</h2><div class="muted" style="font-size:13px">' + sub + '</div></div><div class="report-badges"><span class="badge">' + esc(run.suiteRev || "snapshot") + '</span><span class="badge">dataset ' + esc(run.datasetRev) + '</span><span class="badge good">' + i("ShieldCheck") + redaction + "</span></div></div>" +
    '<dl class="kv report-kv"><dt>Bundle</dt><dd class="mono">results/' + esc(run.id) + '</dd><dt>Run ID</dt><dd class="mono">' + esc(summary.runId || run.runId || "—") + '</dd><dt>Suite &amp; digest</dt><dd>' + esc(run.suite) + " " + esc(run.suiteRev) + " · <span class=\"hash\">" + esc(run.raw?.suiteHash ? String(run.raw.suiteHash).slice(0, 16) : "not recorded") + '</span></dd><dt>Dataset revision</dt><dd>' + esc(dataset) + '</dd><dt>Target</dt><dd>' + esc(run.target) + " · " + ({ agents: "KasiTek Agents", http: "HTTP JSON", model: "Model direct", fixture: "Offline fixture", cli: "CLI process" }[run.targetType] || "Target") + '</dd><dt>Hard gate violations</dt><dd class="mono">' + Number(summary.hardGateViolations ?? 0) + '</dd><dt>Timing</dt><dd>' + esc(run.started) + " · " + esc(run.duration) + " · " + esc(run.cost) + '</dd><dt>Git revision</dt><dd class="mono">' + esc(manifest.gitSha ? String(manifest.gitSha).slice(0, 12) : "not recorded") + '</dd></dl>' +
    '<div class="codebox" style="margin-top:14px">node packages/cli/dist/cli.js report show results/' + esc(run.id) + '/summary.json</div><div class="rowflex" style="margin-top:9px">' + btn(i("Copy") + "Copy CLI command", "copyCi(runById('" + run.id + "'))", "btn sm") + btn("Open run", "openRun('" + run.id + "')", "btn sm") + '<span class="tiny muted grow">CI verdict: ' + (running ? "do not gate yet" : failed ? "fail · review failed trials" : "pass · no failed trials in bundle") + "</span></div></div></section>";
}
function wireBundleFiles(run) {
  const files = run._detail?.files || [];
  return files.map((f) => [f.path, f.size]);
}
function manifestHTML(run) {
  const files = wireBundleFiles(run);
  const rows = files.map(([p, size]) => '<div class="artifact-row"><span class="file-ico">' + i(p.endsWith(".json") ? "Braces" : p.endsWith(".md") ? "FileText" : "File") + '</span><div class="grow"><div class="cell-main tiny">' + esc(p) + '</div><div class="cell-sub">' + (p === "manifest.json" ? "Bundle index, provenance and redaction metadata" : p === "summary.json" ? "Deterministic run summary and per-task totals" : p === "trials.jsonl" ? "One JSON record per trial with grader results" : p === "suite.snapshot.json" ? "Immutable suite snapshot used by the run" : p === "checksums.sha256" ? "SHA-256 checksums for bundle files" : "Immutable bundle file") + "</div></div><span class=\"tiny muted mono\">" + Number(size || 0).toLocaleString() + " B</span>" + btn(i("Download"), "wireDownload('/api/results/" + encodeURIComponent(run.id) + "/file?path=" + encodeURIComponent(p) + "','" + esc(p.split("/").pop()) + "')", "btn icon") + "</div>").join("") || '<div class="tiny muted">' + (run._detail ? "No files listed in this bundle." : "Open the run to load bundle files.") + "</div>";
  return '<section class="panel"><div class="panel-head"><div><h2>Bundle manifest</h2><div class="cell-sub">Verified local result directory · immutable after finalize</div></div>' + gap + '<span class="badge good">' + i("Check") + files.length + " files</span></div><div class=\"panel-body\">" + rows + '<div class="divider"></div><div class="section-title">Portable layout</div><div class="codebox">results/' + esc(run.id) + "/\n" + (files.length ? files.map(([p], k) => (k === files.length - 1 ? "└── " : "├── ") + p).join("\n") : "manifest.json\nsummary.json\ntrials.jsonl") + "</div></div></section>";
}
function capturesHTML(run) {
  if (!run._capturesLoaded) return '<section class="panel"><div class="panel-head"><div><h2>Sanitized capture review</h2><div class="cell-sub">Redaction runs before storage. Captures enter shared reports only after explicit approval.</div></div>' + gap + '<span class="badge info">' + i("CircleDashed") + "Loading…</span></div><div class=\"panel-body\"><div class=\"callout info tiny\">" + i("CircleDashed") + "<div>Loading sanitized captures from <span class=\"mono\">/api/captures/review</span> for failed trials in this run…</div></div></div></section>";
  const caps = capturesFor(run);
  const pending = caps.filter((c) => !state.captureStatus[c.id] || state.captureStatus[c.id] === "pending").length;
  let body;
  if (!caps.length) {
    body = '<div class="empty">' + i("ShieldCheck") + "<h3>No captures awaiting review</h3><p>" + (run.status === "running" ? "Captures arrive after failed trials finish and are redacted." : "This run has no failed trials. Passed-trial captures stay sealed unless explicitly exported.") + "</p></div>";
  } else {
    body = caps.map((c) => {
      const st = state.captureStatus[c.id] || "pending", acc = st === "accepted", rej = st === "rejected", prom = !!state.promotedCaptures[c.id];
      const badge = acc ? '<span class="badge good">' + i("CircleCheck") + "Approved</span>" : rej ? '<span class="badge bad">' + i("CircleX") + "Rejected</span>" : '<span class="badge warn">' + i("Clock") + "Pending review</span>";
      const suiteName = (suiteById(run.suiteId) || suites[0])?.name || "suite";
      return '<div class="capture-card ' + (rej ? "rejected" : "") + '"><div class="rowflex" style="margin-bottom:8px"><div class="grow"><div class="cell-main">' + esc(c.title) + '</div><div class="cell-sub">' + esc(c.sub) + " · " + esc(c.meta || "") + '</div></div>' + badge + '</div><div class="codebox capture-snippet">' + esc(c.snippet) + '</div><div class="rowflex" style="margin-top:9px"><span class="tiny muted grow">' + i("ShieldCheck") + " " + esc(c.rules) + '</span></div><div class="rowflex" style="margin-top:10px">' + (acc ? '<button class="btn sm mint" ' + (prom ? "disabled " : "") + 'onclick="addCaptureToSuite(\'' + esc(c.id) + "','" + esc(run.id) + "')\">" + i("Check") + "Add to suite as draft case</button>" + (prom ? '<span class="badge good">Added to ' + esc(suiteName) + "</span>" : "") : "") + (rej ? '<span class="tiny muted">Rejected captures are excluded from shared reports and cannot be promoted.</span>' : acc ? "" : "") + gap + (acc || rej ? '<button class="btn sm ghost"' + (acc ? " hidden" : "") + ' onclick="setCapture(\'' + esc(c.id) + "','accepted')\">Change to approve</button>" + '<button class="btn sm ghost"' + (rej ? " hidden" : "") + ' onclick="setCapture(\'' + esc(c.id) + "','rejected')\">Change to reject</button>" : btn(i("CircleCheck") + "Approve capture", "setCapture('" + esc(c.id) + "','accepted')", "btn sm mint") + btn(i("CircleX") + "Reject", "setCapture('" + esc(c.id) + "','rejected')", "btn sm danger")) + "</div></div>";
    }).join("");
  }
  return '<section class="panel"><div class="panel-head"><div><h2>Sanitized capture review</h2><div class="cell-sub">Redaction runs before storage. Captures enter shared reports only after explicit approval.</div></div>' + gap + '<span class="badge ' + (pending ? "warn" : "good") + '">' + (pending ? pending + " pending review" : caps.length + " reviewed") + '</span></div><div class="panel-body stack">' + body + "</div></section>";
}
function promotionHTML(run) {
  const scoped = wireScopedBaselinesForRun(run);
  const bl = scoped || wireBaselinesFor(run.suiteId);
  const active = bl.active, history = bl.history || [];
  const isActive = !!(active && active.runId === run.runId);
  const open = wireOpenIssuesForRun(run);
  const running = run.status === "running";
  const scopeLabel = scoped ? scoped.scopeKey : `suite:${run.suiteId}`;
  const scopeDescription = scoped
    ? "Baseline resolves per workspace, subject, axis, suite and controlled-input fingerprint."
    : "Legacy suite-only scope. Uncontrolled runs cannot be used for release decisions; add a controlled manifest via a regression plan.";
  let controls;
  if (isActive) {
    const prev = history.find((b) => b.id !== active.id);
    const timeline = history.map((b) => {
      const rr = runs.find((x) => x.runId === b.runId);
      return '<div class="timeline-item ' + (b.isActive ? "active" : "") + '"><div class="t">' + esc(b.label || String(b.runId).slice(0, 8)) + " " + (b.isActive ? '<span class="badge good">Active</span>' : '<span class="badge">Superseded</span>') + '</div><div class="d">' + esc(rr ? rr.id : String(b.runId).slice(0, 18)) + " · " + esc(wireDate(b.createdAt || b.updatedAt)) + (b.approvedBy ? " · by " + esc(b.approvedBy) : "") + (b.note ? " · " + esc(b.note) : "") + "</div></div>";
    }).join("");
    controls = '<div class="callout good" style="margin-bottom:13px">' + i("ShieldCheck") + "<div><strong>" + (scoped ? "Controlled-input baseline active." : "Legacy suite baseline active.") + "</strong><br>" + esc(active.label || active.runId) + ' · scope <span class="mono" style="word-break:break-all">' + esc(scopeLabel) + "</span> · promoted " + esc(wireDate(active.createdAt || active.updatedAt)) + "</div></div>" + '<div class="timeline">' + timeline + '</div><div class="rowflex" style="margin-top:13px">' + (prev ? btn("Roll back to previous baseline", "rollbackBaseline()", "btn sm danger") : "") + btn("Open compare", "go('compare')", "btn sm") + "</div>";
  } else {
    const checks = [
      { ok: !running, label: running ? "Run still in progress" : "Run bundle finalized", sub: running ? "Wait for the worker to finish writing evidence." : run.total + " trials · bundle " + run.id },
      { ok: open.length === 0, label: "No open regressions linked to this run", sub: open.length ? open.map((x) => x.id.slice(0, 8) + " " + x.title).join(" · ") : "Candidate has no unresolved regression records." },
      { ok: true, label: scoped ? "Controlled-input scope" : "Legacy suite scope", sub: scoped ? scopeLabel : "Applies to suite " + run.suite + " (" + run.suiteId + ") only; uncontrolled." },
      { ok: true, label: "Historical baselines preserved", sub: "Promotion inserts a new active snapshot; old snapshots stay read-only." }
    ];
    const blocked = running || open.length > 0;
    controls = (active ? '<div class="rowflex" style="margin-bottom:12px"><div class="grow"><div class="tiny muted">Current baseline</div><div class="cell-main">' + esc(active.label || String(active.runId).slice(0, 8)) + '</div></div>' + i("ChevronRight") + '<div class="grow"><div class="tiny muted">Candidate</div><div class="cell-main">' + esc(run.id) + "</div></div></div>" : '<div class="callout info tiny" style="margin-bottom:12px">' + i("Info") + "<div>No active baseline exists for scope <span class=\"mono\" style=\"word-break:break-all\">" + esc(scopeLabel) + "</span> yet.</div></div>") +
      '<div class="checklist" style="margin-bottom:13px">' + checks.map((c) => '<div class="check' + (c.ok ? "" : " bad") + '">' + i(c.ok ? "CircleCheck" : "CircleX") + "<span><strong>" + c.label + '</strong><span class="sub">' + esc(c.sub) + "</span></span></div>").join("") + "</div>" +
      (blocked ? '<div class="callout warn tiny" style="margin-bottom:12px">' + i("AlertTriangle") + "<div><strong>Promotion blocked.</strong> " + (running ? "The run is still running." : "Resolve linked regressions or choose a different candidate run.") + "</div></div>" : "") +
      (!scoped ? '<div class="callout warn tiny" style="margin-bottom:12px">' + i("AlertTriangle") + "<div>This run has no controlled manifest. Promote it only as a legacy suite baseline; release plans resolve baselines by controlled-input fingerprint.</div></div>" : "") +
      '<div class="rowflex"><button class="btn sm primary" onclick="confirmPromoteModal()"' + (blocked ? " disabled" : "") + ">" + i("ShieldCheck") + (scoped ? "Promote controlled baseline…" : "Promote legacy suite baseline…") + "</button>" + (open.length ? btn("Open " + open[0].id.slice(0, 8), "openIssue('" + open[0].id + "')", "btn sm danger") : "") + "</div>";
  }
  const badge = isActive ? '<span class="badge good">' + (scoped ? "Active controlled baseline" : "Active legacy baseline") + '</span>' : running ? '<span class="badge info">Running</span>' : open.length ? '<span class="badge bad">Blocked</span>' : '<span class="badge warn">Eligible</span>';
  return '<section class="panel"><div class="panel-head"><div><h2>Baseline promotion</h2><div class="cell-sub">' + esc(scopeDescription) + '</div></div>' + gap + badge + '</div><div class="panel-body">' + controls + "</div></section>";
}
function retentionHTML(run) {
  const manifest = run._detail?.manifest || {};
  const redaction = manifest.redaction || {};
  return '<section class="panel"><div class="panel-head"><h2>Retention &amp; privacy</h2>' + gap + '<span class="badge ' + (redaction.applied ? "good" : "warn") + '">' + i("ShieldCheck") + (redaction.applied ? "Redacted" : "Local files") + '</span></div><div class="panel-body"><dl class="kv"><dt>Storage</dt><dd class="mono">results/' + esc(run.id) + '</dd><dt>Retention</dt><dd>Not configured · bundle stays on disk until removed</dd><dt>Redaction</dt><dd>' + (redaction.applied ? "Applied before bundle finalize" : "No redaction metadata recorded") + '</dd><dt>Write policy</dt><dd>Written by the CLI runner · cockpit reads and downloads files</dd><dt>Tenant isolation</dt><dd class="warn">Not available in local mode</dd></dl><div class="callout warn tiny" style="margin-top:12px">' + i("AlertTriangle") + "<div><strong>Local-only workspace.</strong> Do not store confidential captures unless the workspace directory is protected and the retention policy fits your organization.</div></div></div></section>";
}
function evidenceHTML() {
  const run = evidenceRun();
  if (!run) return '<div class="empty">' + i("ShieldCheck") + "<h3>No runs yet</h3><p>Run a suite to create an evidence bundle.</p>" + btn("Open targets", "go('targets')", "btn primary") + "</div>";
  if (!run._detail && !run._detailLoading) {
    run._detailLoading = true;
    wireEnsureRunDetail(run).catch(() => {}).finally(() => { run._detailLoading = false; if (state.page === "evidence") render(); });
  }
  if (!run._capturesLoaded && !run._capturesLoading) wireLoadCaptures(run);
  return '<header class="page-head"><div><h1>Evidence &amp; reports</h1><p>Portable report, sanitized capture review and suite baseline promotion for a finalized run.</p></div><div class="rowflex"><select aria-label="Evidence run" onchange="setEvidenceRun(this.value)">' + runs.map((r) => '<option value="' + r.id + '"' + sel(r.id, run.id) + ">" + esc(r.name) + " · " + (r.status === "running" ? "running" : r.status) + "</option>").join("") + "</select>" + btn(i("Copy") + "Copy bundle ID", "navigator.clipboard?.writeText('" + esc(run.id) + "');toast('Bundle ID copied')", "btn") + btn(i("Download") + "Download summary", "exportReport(runById('" + run.id + "'))", "btn primary") + "</div></header>" +
    reportCardHTML(run) + '<div class="split wide-left" style="margin-top:16px"><div class="stack">' + capturesHTML(run) + manifestHTML(run) + '</div><div class="stack">' + promotionHTML(run) + retentionHTML(run) + "</div></div>";
}
