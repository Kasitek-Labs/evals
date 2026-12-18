/* Wired console — agent profile lifecycle: drafts, revisions, suites, preflight and export. */
function wireProfileBadge(p) {
  if (p.status === "archived") return '<span class="badge">Archived</span>';
  if (p.hasDraft) return '<span class="badge warn">Draft pending</span>';
  return '<span class="badge good">Published</span>';
}
function wireProfileFiltered() {
  const q = String(state._profileQuery || "").trim().toLowerCase();
  const filter = state._profileFilter || "all";
  return profiles.filter((p) => {
    if (filter === "archived" && p.status !== "archived") return false;
    if (filter === "draft" && !p.hasDraft) return false;
    if (filter === "published" && (p.status === "archived" || p.hasDraft)) return false;
    if (!q) return true;
    return [p.id, p.title, p.agent, p.revision, p.baselineStatus, (p.suites || []).join(" "), (p.affectedPlans || []).join(" ")]
      .some((value) => String(value ?? "").toLowerCase().includes(q));
  });
}
function wireProfileRowsHTML(list) {
  if (!list.length) {
    return '<tr><td colspan="8"><div class="empty" style="padding:28px">' + i("Search") + "<h3>No profiles match</h3><p>Adjust the search or lifecycle filter, or create a new profile.</p>" + btn("New profile", "wireOpenProfileCreate()", "btn primary") + "</div></td></tr>";
  }
  return list.map((p) => {
    const last = p.lastRunId ? '<button class="text-link" onclick="event.stopPropagation();openRun(\'' + esc(runs.find((r) => r.runId === p.lastRunId)?.id || p.lastRunId) + '\')">' + esc(String(p.lastRunId).slice(0, 12)) + " " + arrow + "</button>" : '<span class="tiny muted">No runs</span>';
    return '<tr class="clickable" onclick="wireOpenProfile(\'' + esc(p.id) + '\')"><td><div class="cell-main">' + esc(p.title) + '</div><div class="cell-sub mono">' + esc(p.id) + "</div></td><td class=\"mono\">r" + esc(p.revision || 0) + "</td><td>" + wireProfileBadge(p) + '</td><td>' + (p.suites.length ? p.suites.map((s) => '<span class="badge">' + esc(s) + "</span>").join(" ") : '<span class="tiny muted">—</span>') + '</td><td><span class="badge ' + (p.baselineStatus === "active" ? "good" : p.baselineStatus === "stale" ? "warn" : "") + '">' + esc(p.baselineStatus) + '</span></td><td>' + last + '</td><td>' + (p.affectedPlans.length ? p.affectedPlans.map((id) => '<span class="badge info">' + esc(id) + "</span>").join(" ") : '<span class="tiny muted">—</span>') + '</td><td class="muted">' + i("ChevronRight") + "</td></tr>";
  }).join("");
}
function wireRenderProfileRows() {
  const list = wireProfileFiltered();
  const body = $("profile-rows");
  if (body) body.innerHTML = wireProfileRowsHTML(list);
  const count = $("profile-count");
  if (count) count.textContent = list.length + " of " + profiles.length + " profiles";
}
function profilesHTML() {
  const list = wireProfileFiltered();
  const rows = wireProfileRowsHTML(list);
  const filter = state._profileFilter || "all";
  const option = (value, label) => '<option value="' + value + '"' + (filter === value ? " selected" : "") + ">" + label + "</option>";
  return '<header class="page-head"><div><h1>Agent profiles</h1><p>Portable profile definitions with drafts, immutable revisions, suite attachments and deploy preflight. Profiles never grant tool access.</p></div><div class="rowflex">' + btn(i("Upload") + "Import profile", "wireOpenProfileImport()", "btn") + btn(i("Plus") + "New profile", "wireOpenProfileCreate()", "btn primary") + "</div></header>" +
    '<div class="callout info" style="margin-bottom:16px">' + i("ShieldCheck") + "<div><strong>Profiles are controlled inputs.</strong> Publishing a revision changes the controlled-input fingerprint for agent-change plans; platform-release comparisons hold the profile fixed.</div>" + btn("Open regression plans", "go('plans')", "btn sm") + "</div>" +
    '<section class="panel"><div class="panel-head"><div><h2>Profile inventory</h2><div class="cell-sub">' + profiles.length + ' profiles in this workspace · click a row to manage drafts, revisions and preflight</div></div>' + gap + '<span class="badge">' + profiles.filter((p) => p.status === "published").length + ' published</span></div>' +
    '<div class="rowflex" style="margin-bottom:12px"><input id="profile-search" placeholder="Search profiles by name, id, suite, plan or baseline…" value="' + esc(state._profileQuery || "") + '" oninput="state._profileQuery=this.value;wireRenderProfileRows()" style="flex:1;min-width:240px"><select id="profile-filter" onchange="state._profileFilter=this.value;wireRenderProfileRows()">' + option("all", "All profiles") + option("published", "Published") + option("draft", "Draft pending") + option("archived", "Archived") + '</select><span class="badge" id="profile-count">' + list.length + " of " + profiles.length + " profiles</span></div>" +
    (profiles.length ? '<div class="table-wrap"><table class="tbl"><thead><tr><th>Profile</th><th>Revision</th><th>Lifecycle</th><th>Suites</th><th>Baseline</th><th>Last run</th><th>Plans</th><th></th></tr></thead><tbody id="profile-rows">' + rows + "</tbody></table></div>" : '<div class="empty">' + i("Bot") + "<h3>No profiles yet</h3><p>Create a portable profile or import one from a bundle.</p>" + btn("New profile", "wireOpenProfileCreate()", "btn primary") + "</div>") + "</section>";
}
function wireOpenProfileCreate() {
  openModal(modalHead("New agent profile", "Creates a draft and optionally publishes revision 1.") +
    '<div class="form-grid"><div class="field"><label>Profile ID</label><input id="np-id" placeholder="e.g. support-agent"></div><div class="field"><label>Title</label><input id="np-title" placeholder="Support agent"></div><div class="field full"><label>Model</label><input id="np-model" value="openrouter/free"></div><div class="field full"><label>Instructions</label><textarea id="np-instructions" style="min-height:120px" placeholder="System instructions for the candidate agent…"></textarea></div></div>' +
    '<label class="checkline" style="margin-top:12px"><input id="np-publish" type="checkbox" checked><span><strong>Publish revision 1</strong><span class="sub">Uncheck to keep the profile as a draft only.</span></span></label>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("Save") + "Create profile", "wireCreateProfile()", "btn primary") + "</div>", "medium");
}
async function wireCreateProfile() {
  const id = ($("np-id")?.value || "").trim(), title = ($("np-title")?.value || "").trim();
  const model = ($("np-model")?.value || "").trim() || "openrouter/free", instructions = ($("np-instructions")?.value || "").trim();
  if (!id || !title) { toast("Profile ID and title are required"); return; }
  try {
    await wireApi("/api/agent-profiles/create", { method: "POST", body: {
      publish: $("np-publish")?.checked !== false, actor: "local-owner",
      draft: { id, title, description: "", agent: { name: title, instructions: instructions || "Help the user.", model: { model } }, version: "1.0.0", source: "local" }
    }});
    closeBox();
    await wireLoadAllData();
    toast("Profile created · " + id);
    render();
  } catch (e) { toast("Profile create failed: " + e.message); }
}
function wireOpenProfileImport() {
  openModal(modalHead("Import profile", "Import a portable profile JSON or bundle with explicit conflict handling.") +
    '<div class="field"><label>Profile JSON</label><textarea id="pi-json" style="min-height:220px" placeholder=\'{"id":"support-agent","title":"Support agent","agent":{"name":"Support","instructions":"Help.","model":{"model":"openrouter/free"}}}\'></textarea></div>' +
    '<div class="form-grid" style="margin-top:10px"><div class="field"><label>On conflict</label><select id="pi-conflict"><option value="reject">Reject</option><option value="new-revision">Create new revision</option><option value="overwrite-draft">Overwrite draft</option><option value="skip">Skip</option></select></div></div>' +
    '<div class="modal-actions">' + btn("Cancel", "closeBox()", "btn") + btn(i("Upload") + "Import", "wireImportProfileJson()", "btn primary") + "</div>", "medium");
}
async function wireImportProfileJson() {
  let parsed;
  try { parsed = JSON.parse($("pi-json")?.value || ""); } catch { toast("Profile JSON is invalid"); return; }
  try {
    await wireApi("/api/agent-profiles/import", { method: "POST", body: { profile: parsed, onConflict: $("pi-conflict")?.value || "reject" } });
    closeBox(); await wireLoadAllData(); toast("Profile imported"); render();
  } catch (e) { toast("Profile import failed: " + e.message); }
}
async function wireOpenProfile(id) {
  try {
    const detail = await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/detail");
    state._profileDetail = detail;
    state._profilePreflight = null;
    wireProfileDetailModal(detail);
  } catch (e) { toast("Profile detail failed: " + e.message); }
}
function wireProfileDetailModal(detail) {
  const p = detail.profile || detail.draft || {}, lifecycle = detail.lifecycle || {};
  const source = detail.draft || p;
  const editJson = JSON.stringify(source, null, 2);
  const revisions = detail.revisions || [];
  const revisionOptions = revisions.map((r) => `<option value="${r.revision}">r${r.revision} · ${esc(r.contentHash?.slice(0, 10) || "")}</option>`).join("");
  const preflight = state._profilePreflight;
  const preflightText = preflight
    ? (preflight.blockers || preflight.checks || []).map((b) => typeof b === "string" ? b : (b.message || b.code || JSON.stringify(b))).join("; ") || "No blockers."
    : "";
  const preflightHTML = preflight
    ? `<div class="callout ${preflight.ok ? "good" : "bad"} tiny" style="margin-top:10px">${i(preflight.ok ? "CircleCheck" : "AlertTriangle")}<div><strong>Preflight ${preflight.ok ? "passed" : "blocked"}.</strong> ${esc(preflightText)}</div></div>`
    : "";
  const lifecycleBadge = `<span class="badge ${lifecycle.status === "archived" ? "" : lifecycle.status === "draft" ? "warn" : "good"}">${esc(lifecycle.status || "published")}</span>`;
  const suitesHTML = (lifecycle.suites || []).map((suiteId) => `<span class="badge">${esc(suiteId)} <button class="btn icon" title="Detach suite" onclick="wireDetachProfileSuite('${esc(p.id)}','${esc(suiteId)}')">×</button></span>`).join(" ") || '<span class="tiny muted">No suites attached.</span>';
  const suiteOptions = suites.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("");
  const revisionItems = revisions.map((r) => `<div class="timeline-item ${r.revision === p.revision ? "active" : ""}"><div class="t">r${r.revision} <span class="badge ${r.revision === p.revision ? "good" : ""}">${r.revision === p.revision ? "Current" : "Historical"}</span></div><div class="d">${esc(wireDate(r.createdAt))} · ${esc(r.title || "")} · <span class="hash">${esc(String(r.contentHash || "").slice(0, 16))}</span></div></div>`).join("") || '<div class="tiny muted">No revisions recorded.</div>';
  const profileIssues = (typeof issues !== "undefined" ? issues : []).filter((issue) => {
    const run = (typeof runs !== "undefined" ? runs : []).find((r) => r.id === issue.runId);
    return run && run.profileId === p.id;
  }).slice(0, 5);
  const regressionsHTML = profileIssues.length
    ? profileIssues.map((issue) => `<div class="timeline-item"><div class="t">${esc(issue.title)} <span class="badge ${issue.status === "Resolved" || issue.status === "Waived" ? "good" : "warn"}">${esc(issue.status)}</span></div><div class="d">${esc(issue.caseName)} · ${esc(issue.classification || "regressed")} · ${esc(issue.updatedAt || "")}</div></div>`).join("")
    : '<div class="tiny muted">No regressions recorded for this profile\'s runs.</div>';
  const html = `<div class="rowflex" style="margin-bottom:10px">${lifecycleBadge}<span class="badge mono">${esc(p.id)}</span><span class="badge mono">r${esc(p.revision ?? lifecycle.publishedRevision ?? 0)}</span>${detail.draft ? '<span class="badge warn">Draft pending</span>' : ""}${gap}<span class="tiny muted">${esc(p.contentHash?.slice(0, 16) || "")}</span>${btn("Run profile", `wireOpenProfileRun('${esc(p.id)}')`, "btn sm primary")}${btn("Open compare", "closeBox();go('compare')", "btn sm")}</div>
    <div class="split even"><div class="stack"><div class="section-title">Configuration · profile JSON (editable draft)</div><textarea id="profile-json" style="min-height:300px;font-family:monospace;font-size:12px">${esc(editJson)}</textarea>
    <div class="rowflex" style="margin-top:8px">${btn(i("Save") + "Save draft", `wireSaveProfileDraft('${esc(p.id)}')`, "btn sm")}${btn(i("CircleCheck") + "Publish draft", `wirePublishProfile('${esc(p.id)}')`, "btn sm primary")}${btn("Discard draft", `wireDiscardProfileDraft('${esc(p.id)}')`, "btn sm ghost")}</div>
    <div class="divider"></div><div class="section-title">Suites</div><div class="rowflex" style="margin-bottom:8px">${suitesHTML}</div><div class="rowflex"><select id="profile-suite-add">${suiteOptions}</select>${btn(i("Plus") + "Attach suite", `wireAttachProfileSuite('${esc(p.id)}')`, "btn sm")}</div></div>
    <div class="stack"><div class="section-title">History · revisions</div><div class="timeline">${revisionItems}</div>
    <div class="rowflex" style="margin-top:10px"><select id="profile-restore-rev">${revisionOptions}</select>${btn("Restore revision", `wireRestoreProfile('${esc(p.id)}')`, "btn sm")}</div>
    <div class="divider"></div><div class="section-title">Regressions</div><div class="timeline">${regressionsHTML}</div>${btn("Open triage", "closeBox();go('triage')", "btn sm ghost")}
    <div class="divider"></div><div class="section-title">Deploy preflight</div><div class="rowflex"><input id="profile-preflight-conn" placeholder="Connection ID" style="flex:1">${btn("Run preflight", `wirePreflightProfile('${esc(p.id)}')`, "btn sm")}</div>${preflightHTML}
    <div class="divider"></div><div class="section-title">Lifecycle &amp; export</div><div class="rowflex">${btn("Export bundle", `wireDownload('/api/agent-profiles/${encodeURIComponent(p.id)}/export','${esc(p.id)}.bundle.zip')`, "btn sm")}${btn("Duplicate", `wireDuplicateProfile('${esc(p.id)}')`, "btn sm")}${lifecycle.status === "archived" ? btn("Unarchive", `wireArchiveProfile('${esc(p.id)}',false)`, "btn sm mint") : btn("Archive", `wireArchiveProfile('${esc(p.id)}',true)`, "btn sm danger")}</div>
    <div class="callout info tiny" style="margin-top:10px">${i("Lock")}<div>Publishing creates a new immutable revision. Historical runs keep the profile revision and controlled-input fingerprint they ran with.</div></div></div></div>
    <div class="modal-actions">${btn("Close", "closeBox()", "btn")}</div>`;
  openModal(modalHead("Profile · " + esc(p.title || p.id || detail.profile?.id), "Controlled input definition and revision lifecycle") + html, "wide");
}
function wireOpenProfileRun(id) {
  const detail = state._profileDetail || {};
  const p = detail.profile || detail.draft || { id };
  const attached = (detail.lifecycle && detail.lifecycle.suites) || [];
  const orderedSuites = [...new Set([...attached, ...suites.map((s) => s.id)])].map((suiteId) => suites.find((s) => s.id === suiteId) || { id: suiteId, name: suiteId });
  const suiteOptions = orderedSuites.map((s) => `<option value="${esc(s.id)}">${esc(s.name || s.id)}${attached.includes(s.id) ? " · attached" : ""}</option>`).join("");
  const connectionOptions = connections.map((c) => `<option value="${esc(c.id)}">${esc(c.name || c.id)}</option>`).join("");
  const body = !connections.length
    ? '<div class="callout warn">' + i("AlertTriangle") + "<div>No Agents test connection is configured in this workspace. Connect a target first, then return here to run the profile.</div></div>"
    : (!orderedSuites.length
      ? '<div class="callout warn">' + i("AlertTriangle") + "<div>No suites are available in this workspace. Add a suite, attach it to the profile, then run it.</div></div>"
      : '<div class="form-grid"><div class="field"><label>Suite</label><select id="profile-run-suite">' + suiteOptions + '</select></div><div class="field"><label>Test target connection</label><select id="profile-run-connection">' + connectionOptions + '</select></div><div class="field"><label>Trials</label><input id="profile-run-trials" type="number" min="1" max="50" value="1"></div></div><div class="callout info tiny" style="margin-top:10px">' + i("ShieldCheck") + "<div>Running a profile applies the current published revision to the selected test target, then executes the chosen suite. It never edits a live customer agent.</div></div>");
  openModal(modalHead("Run profile · " + esc(p.title || id), "Deploy the current revision to an Agents test target and run one suite.") + body +
    '<div class="modal-actions">' + btn("Cancel", "wireOpenProfile('" + esc(id) + "')", "btn") + (connections.length && orderedSuites.length ? btn(i("Play") + "Run profile", "wireRunProfile('" + esc(id) + "')", "btn primary") : "") + "</div>", "medium");
}
async function wireRunProfile(id) {
  const suiteId = $("profile-run-suite")?.value;
  const connectionId = $("profile-run-connection")?.value;
  const trials = Math.max(1, Math.min(50, Number($("profile-run-trials")?.value || 1) || 1));
  if (!suiteId || !connectionId) { toast("Choose a suite and connection"); return; }
  try {
    const res = await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/run", { method: "POST", body: { suiteId, connectionId, trials } });
    closeBox();
    toast("Profile run started · " + String(res.id || "").slice(0, 12));
    await wireLoadAllData();
    render();
  } catch (e) { toast("Profile run failed: " + e.message); }
}
async function wireRefreshProfileModal(id) {
  const detail = await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/detail");
  state._profileDetail = detail;
  await wireLoadAllData();
  wireProfileDetailModal(detail);
}
async function wireSaveProfileDraft(id) {
  let draft;
  try { draft = JSON.parse($("profile-json")?.value || ""); } catch { toast("Profile JSON is invalid"); return; }
  try {
    await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/draft", { method: "PUT", body: { draft, actor: "local-owner" } });
    toast("Draft saved"); await wireRefreshProfileModal(id); render();
  } catch (e) { toast("Save draft failed: " + e.message); }
}
async function wirePublishProfile(id) {
  try {
    await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/publish", { method: "POST", body: { actor: "local-owner", note: "Published from console" } });
    toast("Profile revision published"); await wireRefreshProfileModal(id); render();
  } catch (e) { toast("Publish failed: " + e.message); }
}
async function wireDiscardProfileDraft(id) {
  try {
    await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/draft", { method: "DELETE" });
    toast("Draft discarded"); await wireRefreshProfileModal(id); render();
  } catch (e) { toast("Discard failed: " + e.message); }
}
async function wireRestoreProfile(id) {
  const revision = Number($("profile-restore-rev")?.value || 0);
  if (!revision) { toast("Select a revision"); return; }
  try {
    await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/restore", { method: "POST", body: { revision, actor: "local-owner" } });
    toast("Restored as new revision from r" + revision); await wireRefreshProfileModal(id); render();
  } catch (e) { toast("Restore failed: " + e.message); }
}
async function wireArchiveProfile(id, archive) {
  try {
    await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + (archive ? "/archive" : "/unarchive"), { method: "POST", body: { actor: "local-owner" } });
    toast(archive ? "Profile archived" : "Profile unarchived"); await wireRefreshProfileModal(id); render();
  } catch (e) { toast("Lifecycle update failed: " + e.message); }
}
async function wireDuplicateProfile(id) {
  const newId = window.prompt("New profile ID", id + "-copy");
  if (!newId) return;
  try {
    await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/duplicate", { method: "POST", body: { newId, actor: "local-owner" } });
    closeBox(); await wireLoadAllData(); toast("Duplicated profile · " + newId); render();
  } catch (e) { toast("Duplicate failed: " + e.message); }
}
async function wireAttachProfileSuite(id) {
  const suiteId = $("profile-suite-add")?.value;
  if (!suiteId) return;
  try {
    await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/suites", { method: "POST", body: { suiteId } });
    toast("Suite attached"); await wireRefreshProfileModal(id); render();
  } catch (e) { toast("Attach suite failed: " + e.message); }
}
async function wireDetachProfileSuite(id, suiteId) {
  try {
    await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/suites/" + encodeURIComponent(suiteId), { method: "DELETE" });
    toast("Suite detached"); await wireRefreshProfileModal(id); render();
  } catch (e) { toast("Detach suite failed: " + e.message); }
}
async function wirePreflightProfile(id) {
  const connectionId = ($("profile-preflight-conn")?.value || "").trim();
  if (!connectionId) { toast("Enter a connection ID"); return; }
  try {
    const res = await wireApi("/api/agent-profiles/" + encodeURIComponent(id) + "/preflight-revision", { method: "POST", body: { connectionId } });
    state._profilePreflight = res.preflight || res;
    if (state._profileDetail) wireProfileDetailModal(state._profileDetail);
    toast("Preflight " + (res.ok ? "passed" : "blocked"));
  } catch (e) { toast("Preflight failed: " + e.message); }
}
