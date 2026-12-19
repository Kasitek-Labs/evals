/* Wired console — suite authoring backed by real suite files. */
async function wireReloadSuites() {
  const res = await wireApi("/api/suites?enriched=1");
  const entries = (res.suites || []).filter((s) => s && s.id && s.path && Number(s.taskCount) > 0);
  const details = await Promise.all(entries.map(async (entry) => {
    const [detail, revs] = await Promise.all([
      wireApi("/api/suites/" + encodeURIComponent(entry.id)).catch(() => null),
      wireApi("/api/suites/" + encodeURIComponent(entry.id) + "/revisions").catch(() => ({ revisions: [] }))
    ]);
    return detail ? wireBuildSuite(detail, revs.revisions || [], entry) : null;
  }));
  suites = details.filter(Boolean);
  const gj = wireDeriveGraders(suites);
  graders = gj.graders; judges = gj.judges;
  const cur = suites.find((s) => s.id === state.suiteId) || suites[0];
  if (cur) {
    state.suiteId = cur.id;
    if (!cur.cases.find((c) => c.id === state.suiteCase)) { state.suiteCase = cur.cases[0]?.id || ""; state.suiteTurn = 0; }
  }
  if (!suites.find((s) => s.id === state.wizard?.suite)) state.wizard.suite = suites[0]?.id || "";
  if (!suites.find((s) => s.id === state.plan?.suite)) state.plan.suite = suites[0]?.id || "";
}
function wireSuiteSpecFromDraft(s) {
  const tasks = s.cases.map((c) => {
    const base = c._rawTask ? JSON.parse(JSON.stringify(c._rawTask)) : {};
    const oldTurns = Array.isArray(base.turns) ? base.turns : [];
    const turns = c.turns.map((content, i) => (i < oldTurns.length ? { ...oldTurns[i], content } : { content }));
    const graders = [...(c._assertionGraders || []).map((g) => JSON.parse(JSON.stringify(g))), ...(c._otherGraders || []).map((g) => JSON.parse(JSON.stringify(g)))];
    return { ...base, id: c.id, title: String(c.name || "").trim() || c.id, turns, graders };
  });
  return { ...(s.raw || {}), schemaVersion: s.raw?.schemaVersion || "1.0", id: s.id, title: String(s.name || "").trim() || s.id, suiteKind: s.raw?.suiteKind || "capability", tasks };
}
function suiteChecks(s) {
  const c = curCase();
  const server = s._validation;
  const serverOk = !server || server.ok;
  return [
    { ok: !!String(s.name || "").trim() && s.cases.length > 0, label: "Suite schema valid", sub: s.cases.length + " test cases · " + s.cases.reduce((n, x) => n + x.turns.length, 0) + " turns" },
    { ok: !!String(c.name || "").trim() && c.turns.length > 0 && c.turns.every((t) => String(t).trim()), label: "Selected case complete", sub: String(c.name || "").trim() ? c.turns.length + " turn" + (c.turns.length > 1 ? "s" : "") + " with user messages" : "Add a case name" },
    { ok: (c.assertions.length + (c._otherGraders || []).length) > 0, label: "Graders present on case", sub: (c.assertions.length + (c._otherGraders || []).length) > 0 ? c.assertions.length + " text assertion" + (c.assertions.length === 1 ? "" : "s") + ((c._otherGraders || []).length ? " · " + c._otherGraders.length + " non-text grader" + (c._otherGraders.length === 1 ? "" : "s") : "") : "Add at least one assertion" },
    { ok: s.cases.every((x) => (x.assertions.length + (x._otherGraders || []).length) > 0), label: "Every case has a grader", sub: "Tasks without graders fail suite validation" },
    { ok: serverOk, label: "Shared plan compiler", sub: server ? (server.ok ? "Validation passed · " + (server.blockers?.length || 0) + " blockers · " + (server.warnings?.length || 0) + " warnings" : "Validation failed · " + esc((server.blockers || []).map((b) => b.message || b.code).join("; ") || (server.errors || []).join("; "))) : "Not validated yet — click Validate to compile with the CLI core" },
    { ok: true, label: "File digest", sub: '<span class="hash">' + esc((s.hash || "").slice(0, 16) || "not written") + "</span>" }
  ];
}
function validationInnerHTML(s) {
  const cs = suiteChecks(s);
  return '<div class="checklist">' + cs.map((c) => '<div class="check' + (c.ok ? "" : " bad") + '">' + i(c.ok ? "CircleCheck" : "CircleX") + "<span><strong>" + c.label + '</strong><span class="sub">' + c.sub + "</span></span></div>").join("") + "</div>";
}
function markSuiteDirty(s) {
  s.dirty = true; s._validation = null;
  const b = $("dirty-badge"); if (b) b.innerHTML = '<span class="badge warn">' + i("Clock") + "Unsaved draft</span>";
  const v = $("validation-box"); if (v) v.innerHTML = validationInnerHTML(s);
  const p = $("suite-publish"); if (p) p.classList.add("primary");
}
async function wireAutoValidateSuite(s) {
  if (!s || s.dirty || s._validation || s._validating) return;
  s._validating = true;
  try {
    const res = await wireApi("/api/suites/plan", { method: "POST", body: { suite: wireSuiteSpecFromDraft(s) } });
    s._validation = { ok: res.ok === true, blockers: res.plan?.blockers || [], warnings: res.plan?.warnings || [], plan: res.plan };
  } catch (e) {
    const p = e.payload || {};
    s._validation = { ok: false, blockers: p.plan?.blockers || [], warnings: p.plan?.warnings || [], errors: p.issues || [p.error || e.message] };
  } finally {
    s._validating = false;
    if (state.page === "suites" && state.suiteId === s.id) {
      const v = $("validation-box"); if (v) v.innerHTML = validationInnerHTML(s);
    }
  }
}
function editSuiteName(v) { curSuite().name = v; markSuiteDirty(curSuite()); }
function editCaseName(v) { curCase().name = v; markSuiteDirty(curSuite()); }
function editPrompt(v) { const c = curCase(); c.turns[state.suiteTurn] = v; markSuiteDirty(curSuite()); }
function addAssertion() {
  const el = $("new-assert"), v = el ? el.value.trim() : "";
  if (!v) { toast("Type an assertion first"); return; }
  const c = curCase(); c.assertions.push(v); c._assertionGraders.push({ type: "text", op: "contains", value: v });
  markSuiteDirty(curSuite()); render();
}
function removeAssertion(k) {
  const c = curCase(); c.assertions.splice(k, 1); c._assertionGraders.splice(k, 1);
  markSuiteDirty(curSuite()); render();
}
function addTurn() {
  const c = curCase();
  if (c.turns.length >= 4) { toast("Limit: up to 4 turns per case in this editor"); return; }
  c.turns.push(""); state.suiteTurn = c.turns.length - 1; markSuiteDirty(curSuite()); render();
}
function toggleSuiteGrader() { toast("Graders are preserved from the suite file; edit text assertions or use the CLI for other grader types"); }
function switchSuite(id) {
  if (!suites.find((s) => s.id === id)) return;
  state.suiteId = id; state.suiteCase = suiteById(id).cases[0]?.id || ""; state.suiteTurn = 0; render();
}
function selectSuiteCase(id) { state.suiteCase = id; state.suiteTurn = 0; render(); }
function selectSuiteTurn(k) { state.suiteTurn = k; render(); }
function addSuiteCase() {
  const s = curSuite(), id = "case-" + Date.now().toString(36);
  const c = { id, name: "New test case", turns: [""], assertions: [], _assertionGraders: [], _otherGraders: [], _rawTask: null };
  s.cases.push(c); state.suiteCase = id; state.suiteTurn = 0; markSuiteDirty(s); render();
  toast("Draft case added · add a prompt and assertion before publishing");
}
function duplicateSuiteCase() {
  const s = curSuite(), src = curCase(), copy = JSON.parse(JSON.stringify(src));
  copy.id = "case-" + Date.now().toString(36); copy.name = src.name + " copy"; copy._rawTask = null;
  s.cases.push(copy); state.suiteCase = copy.id; state.suiteTurn = 0; markSuiteDirty(s); render();
  toast("Case duplicated as a draft");
}
function deleteSuiteCase() {
  const s = curSuite();
  if (s.cases.length <= 1) { toast("A suite needs at least one case"); return; }
  s.cases = s.cases.filter((c) => c.id !== state.suiteCase);
  state.suiteCase = s.cases[0].id; state.suiteTurn = 0; markSuiteDirty(s); render();
  toast("Case removed from draft");
}
async function wirePutSuite(s, successMessage) {
  const spec = wireSuiteSpecFromDraft(s);
  try {
    const res = await wireApi("/api/suites/" + encodeURIComponent(s.id), { method: "PUT", body: { suite: spec, expectedHash: s.hash } });
    toast(successMessage.replace("{hash}", String(res.hash || "").slice(0, 12)));
    await wireLoadAllData();
    closeBox(); render();
    return res;
  } catch (e) {
    if (e.status === 409) {
      toast("Stale edit · the suite file changed on disk. Reloaded the latest version.");
      await wireReloadSuites(); closeBox(); render();
    } else {
      const issues = e.payload?.issues ? " · " + e.payload.issues.map((x) => x.message || x).join("; ") : "";
      toast("Save failed: " + e.message + issues);
      const s2 = curSuite(); s2._validation = { ok: false, blockers: [], warnings: [], errors: e.payload?.issues || [e.message] };
      const v = $("validation-box"); if (v) v.innerHTML = validationInnerHTML(s2);
    }
    return null;
  }
}
async function saveSuiteDraft() {
  const s = curSuite();
  const res = await wirePutSuite(s, "Draft saved to {hash} · file written to " + s.path);
  if (res) { const cur = suiteById(s.id); if (cur) { cur.dirty = false; } }
}
async function validateSuite() {
  const s = curSuite();
  const spec = wireSuiteSpecFromDraft(s);
  try {
    const res = await wireApi("/api/suites/plan", { method: "POST", body: { suite: spec } });
    s._validation = { ok: res.ok === true, blockers: res.plan?.blockers || [], warnings: res.plan?.warnings || [], plan: res.plan };
    toast(res.ok ? "Validation passed · " + (res.plan?.trialIds?.length || 0) + " planned trials" : "Validation found blockers");
  } catch (e) {
    const p = e.payload || {};
    s._validation = { ok: false, blockers: (p.plan?.blockers || []), warnings: (p.plan?.warnings || []), errors: (p.issues || [p.error || e.message]) };
    toast("Validation failed: " + e.message);
  }
  const v = $("validation-box"); if (v) v.innerHTML = validationInnerHTML(s);
  render();
}
function publishSuite() {
  const s = curSuite();
  if (!suiteValid(s)) { toast("Fix validation issues before publishing"); return; }
  openModal(modalHead("Publish suite revision", "Write the current draft to the suite file on disk. The CLI and cockpit share this file.") +
    '<div class="callout info" style="margin-bottom:13px">' + i("Layers") + "<div><strong>" + esc(s.name) + "</strong> · <span class=\"mono\">" + esc(s.path) + "</span><br>Publishing writes the validated suite file with a new content hash. Existing runs keep their recorded suite hash.</div></div>" +
    '<dl class="kv"><dt>Cases</dt><dd>' + s.cases.length + '</dd><dt>Turns</dt><dd>' + s.cases.reduce((n, c) => n + c.turns.length, 0) + '</dd><dt>Grader types</dt><dd>' + esc([...new Set(s.cases.flatMap((c) => [...(c._assertionGraders || []).map((g) => g.type), ...(c._otherGraders || []).map((g) => g.type)]))].join(", ") || "none") + '</dd><dt>Current digest</dt><dd><span class="hash">' + esc((s.hash || "").slice(0, 16)) + '</span></dd></dl>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("Upload") + "Publish revision", "confirmPublishSuite()", "btn primary") + "</div>", "medium");
}
async function confirmPublishSuite() {
  const s = curSuite();
  closeBox();
  const res = await wirePutSuite(s, "Suite published · digest {hash}");
  if (res) { const cur = suiteById(s.id); if (cur) cur.dirty = false; render(); }
}
function importSuiteModal() {
  openModal(modalHead("Import suite", "Import a portable suite JSON object. It is validated by the server and written under suites/<id>.json.") +
    '<div class="callout warn" style="margin-bottom:13px">' + i("AlertTriangle") + "<div>Imported definitions are validated against the schema. Commands and executable code are never accepted from suite imports.</div></div>" +
    '<div class="field"><label>Suite JSON</label><textarea id="suite-import-json" placeholder=\'{"schemaVersion":"1.0","id":"my-suite","title":"My suite","suiteKind":"capability","tasks":[...]}\'></textarea></div>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("Upload") + "Import suite", "confirmImportSuite()", "btn primary") + "</div>", "medium");
}
async function confirmImportSuite() {
  const text = ($("suite-import-json")?.value || "").trim();
  if (!text) { toast("Paste suite JSON first"); return; }
  let suite;
  try { suite = JSON.parse(text); } catch (e) { toast("Invalid JSON: " + e.message); return; }
  try {
    const res = await wireApi("/api/suites", { method: "POST", body: { suite } });
    closeBox(); toast("Suite imported · " + res.suite.path);
    await wireLoadAllData();
    state.suiteId = res.suite.id; state.suiteCase = suiteById(res.suite.id)?.cases[0]?.id || ""; state.suiteTurn = 0;
    go("suites");
  } catch (e) {
    toast("Import failed: " + e.message + (e.payload?.issues ? " · " + e.payload.issues.map((x) => x.message || x).join("; ") : ""));
  }
}
function exportSuite() {
  const s = curSuite();
  wireDownloadJson(wireSuiteSpecFromDraft(s), `${s.id}.json`);
}
function suitesHTML() {
  const s = curSuite();
  if (!s) return '<div class="empty">' + i("Layers") + "<h3>No suites found</h3><p>Add a suite file under suites/ or import one.</p>" + btn("Import suite", "importSuiteModal()", "btn primary") + "</div>";
  if (!s.dirty && !s._validation && !s._validating) wireAutoValidateSuite(s);
  const c = curCase();
  const caseBtns = s.cases.map((x, k) => '<button class="case-btn ' + (x.id === c.id ? "active" : "") + '" onclick="selectSuiteCase(\'' + esc(x.id) + '\')"><span class="case-num mono">' + String(k + 1).padStart(2, "0") + '</span><span class="grow"><span class="case-name">' + esc(x.name || "Untitled case") + '</span><span class="case-meta">' + x.turns.length + " turn" + (x.turns.length > 1 ? "s" : "") + " · " + (x.assertions.length + (x._otherGraders || []).length) + " grader" + ((x.assertions.length + (x._otherGraders || []).length) === 1 ? "" : "s") + '</span></span>' + ((x.assertions.length + (x._otherGraders || []).length) ? '<span class="dot-status good"></span>' : '<span class="dot-status warn"></span>') + "</button>").join("");
  const turns = c.turns.map((t, k) => '<button class="' + (state.suiteTurn === k ? "active" : "") + '" onclick="selectSuiteTurn(' + k + ')">Turn ' + (k + 1) + "</button>").join("");
  const assertPills = c.assertions.map((a, k) => '<span class="assert-pill">' + i("Check") + "<span>" + esc(a) + "</span>" + btn(i("X"), "removeAssertion(" + k + ")", "pill-x") + "</span>").join("") || (c._otherGraders?.length ? "" : '<span class="tiny muted">No text assertions yet — add at least one.</span>');
  const otherChips = (c._otherGraders || []).map((g) => '<span class="cap-chip on">' + i("Check") + esc(g.type.replace(/_/g, " ")) + "</span>").join("");
  const hist = s.history.map((h, k) => '<div class="rev-item"><div class="rowflex"><span class="badge">' + esc(h.rev) + '</span><span class="cell-main grow">' + esc(h.note) + "</span>" + (k === 0 ? '<span class="badge good">Current</span>' : "") + '</div><div class="cell-sub" style="margin-top:4px">' + esc(h.who) + " · " + esc(h.when) + ' · <span class="hash">' + esc(h.digest) + "</span></div></div>").join("");
  const suiteOptions = suites.map((x) => '<option value="' + x.id + '"' + sel(x.id, s.id) + ">" + esc(x.name) + " · " + esc(x.path) + "</option>").join("");
  return '<header class="page-head"><div><h1>Suites</h1><p>Author multi-turn test cases, bind graders and save immutable revisions. The CLI and cockpit share suite files and validation.</p></div><div class="rowflex"><select aria-label="Suite" onchange="switchSuite(this.value)">' + suiteOptions + "</select>" + btn(i("Upload") + "Import", "importSuiteModal()", "btn") + btn(i("Download") + "Export", "exportSuite()", "btn") + btn(i("CircleCheck") + "Validate", "validateSuite()", "btn") + "</div></header>" +
    '<section class="panel suite-editor"><div class="suite-cases"><div class="rowflex" style="margin-bottom:9px"><span class="section-title" style="margin:0">Test cases</span>' + gap + '<span class="badge">' + s.cases.length + '</span></div><div class="case-list">' + caseBtns + '</div>' + btn(i("Plus") + "Add case", "addSuiteCase()", "btn sm dash") + '<div class="divider"></div><div class="tiny muted">Suite file<br><span class="mono">' + esc(s.path) + '</span><br>Kind: ' + esc(s.suiteKind) + '</div></div>' +
    '<div class="suite-case-pane"><div class="rowflex" style="margin-bottom:13px;flex-wrap:wrap;gap:8px">' + btn(i("BookOpen") + "Suites", "go('suites')", "btn sm ghost") + i("ChevronRight") + '<span class="heading-sm">' + esc(s.name) + '</span><span class="badge">r' + s.rev + '</span><span id="dirty-badge">' + (s.dirty ? '<span class="badge warn">' + i("Clock") + "Unsaved draft</span>" : '<span class="badge good">' + i("CircleCheck") + "Saved</span>") + "</span>" + gap + btn(i("Save") + "Save draft", "saveSuiteDraft()", "btn sm") + btn(i("Upload") + "Publish revision", "publishSuite()", "btn sm primary") + "</div>" +
    '<div class="form-grid" style="margin-bottom:13px"><div class="field"><label>Suite name</label><input value="' + esc(s.name) + '" oninput="editSuiteName(this.value)"></div><div class="field"><label>Test case name</label><input value="' + esc(c.name) + '" oninput="editCaseName(this.value)"></div></div>' +
    '<div class="rowflex" style="margin-bottom:9px;flex-wrap:wrap;gap:8px"><div class="tabs">' + turns + "</div>" + btn(i("Plus") + "Add turn", "addTurn()", "btn sm ghost") + gap + '<span class="tiny muted">Multi-turn conversation</span></div>' +
    '<div class="field"><label>User message · turn ' + (state.suiteTurn + 1) + '</label><textarea oninput="editPrompt(this.value)" placeholder="Write the user message for this turn…">' + esc(c.turns[state.suiteTurn] || "") + "</textarea></div>" +
    '<div style="margin-top:13px"><div class="section-title">Expected assertions · text graders</div><div class="assert-list">' + assertPills + otherChips + '</div><div class="rowflex" style="margin-top:9px"><input class="input grow" id="new-assert" placeholder="Add a text assertion, e.g. Output contains 30 days" onkeydown="if(event.key===\'Enter\')addAssertion()"><button class="btn sm" onclick="addAssertion()">' + i("Plus") + "Add assertion</button></div></div>" +
    '<div style="margin-top:14px"><div class="section-title">Graders & scoring</div><div class="rowflex" style="gap:7px;flex-wrap:wrap">' + (c.assertions.length ? '<span class="cap-chip on">' + i("Check") + c.assertions.length + " text grader" + (c.assertions.length === 1 ? "" : "s") + "</span>" : "") + otherChips + '</div><div class="tiny muted" style="margin-top:8px">Non-text graders are preserved exactly as stored in the suite file. Use the CLI or edit the suite JSON for advanced grader options. ' + btn("Manage graders " + arrow, "go('graders')", "text-link") + "</div></div>" +
    '<div class="divider"></div><div class="rowflex"><span class="tiny muted grow">Editing creates a draft. Saving writes the validated suite file atomically with a stale-edit hash check.</span>' + btn(i("Copy") + "Duplicate case", "duplicateSuiteCase()", "btn sm") + btn(i("Trash2") + "Delete case", "deleteSuiteCase()", "btn sm danger") + "</div></div></section>" +
    '<div class="grid2" style="margin-top:16px"><section class="panel"><div class="panel-head"><h2>Validation</h2>' + gap + '<span class="badge">Shared with CLI</span></div><div class="panel-body" id="validation-box">' + validationInnerHTML(s) + "</div></section>" +
    '<section class="panel"><div class="panel-head"><div><h2>Revision history</h2><div class="cell-sub">' + esc(s.name) + " · updated " + esc(s.updated) + '</div></div>' + gap + '<span class="badge">' + s.history.length + ' revisions</span></div><div class="panel-body"><div class="rev-list">' + hist + "</div></div></section></div>";
}
