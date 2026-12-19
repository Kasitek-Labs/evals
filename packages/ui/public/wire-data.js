/* Wired console — API helpers and real workspace data adapters. */
const WIRE_ADAPTER_TO_PROTO = { fixture: "fixture", "agent-server": "agents", "http-json": "http", "model-direct": "model", "cli-process": "cli" };
const WIRE_PROTO_TO_ADAPTER = { fixture: "fixture", agents: "agent-server", http: "http-json", model: "model-direct", cli: "cli-process" };
const WIRE_DEFAULT_CAPS = {
  fixture: { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true, outcomeState: true },
  "agent-server": { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: true, cost: true },
  "http-json": { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: false, cost: true },
  "cli-process": { transcript: true, toolCalls: true, multiTurn: true, mcpEndpoint: true, approvals: false, cost: true },
  "model-direct": { transcript: true, toolCalls: false, multiTurn: true, mcpEndpoint: false, approvals: false, cost: true }
};
const WIRE_CAP_ORDER = ["output", "tools", "toolResults", "state", "multiTurn", "trace"];
const WIRE_ISSUE_STATUS = { open: "Open", confirmed: "Triaging", waived: "Accepted", resolved: "Resolved" };
const WIRE_STATUS_TO_REAL = { Open: "open", Triaging: "confirmed", Accepted: "waived", Resolved: "resolved" };
let profiles = [];
let regressionPlans = [];
let planExecutions = [];
let gateVerdicts = [];
let triageQueue = { items: [], counts: { open: 0, confirmed: 0, waived: 0, resolved: 0 } };
function wireScopeKeyForControl(control) {
  if (!control || !control.controlledFingerprint) return "";
  return `ws:${control.workspaceId}::subject:${control.subjectId}::axis:${control.axis}::suite:${control.suiteId}::fp:${control.controlledFingerprint}`;
}
function wireMapProfile(summary) {
  const p = summary.profile || {};
  const lifecycle = summary.lifecycle || {};
  return {
    id: p.id || summary.profileId, title: p.title || p.id, description: p.description || "",
    revision: p.revision ?? lifecycle.publishedRevision ?? 0, contentHash: p.contentHash || "",
    status: lifecycle.status || "published", hasDraft: !!summary.hasDraft, draftUpdatedAt: summary.draftUpdatedAt || null,
    revisions: summary.revisions || (p.revision ? [p.revision] : []), suites: summary.suites || [], tags: summary.tags || [],
    baselineStatus: summary.baselineStatus || "none", baselineScopeKeys: summary.baselineScopeKeys || [],
    lastRunId: summary.lastRunId || null, lastRunStatus: summary.lastRunStatus || null,
    lastRunPassAt1: summary.lastRunPassAt1 ?? null, connectionReady: summary.connectionReady,
    affectedPlans: summary.affectedPlans || [], raw: summary, profile: p
  };
}
function wireMapPlan(record) {
  const plan = record.plan || record;
  return { ...record, plan, freshness: record.freshness || { staleProfiles: [], staleSuites: [] } };
}

function wireCapsToProto(real) {
  const c = real || {}, out = [];
  for (const k of WIRE_CAP_ORDER) {
    if (k === "output") out.push(k);
    else if (k === "tools" || k === "toolResults") { if (c.toolCalls) out.push(k); }
    else if (k === "state") { if (c.outcomeState) out.push(k); }
    else if (k === "multiTurn") { if (c.multiTurn) out.push(k); }
    else if (k === "trace") { if (c.transcript) out.push(k); }
  }
  return out;
}
function wireRealCapsForAdapter(adapter) { return WIRE_DEFAULT_CAPS[adapter] || {}; }
function wireCapsForType(type) { return wireCapsToProto(wireRealCapsForAdapter(WIRE_PROTO_TO_ADAPTER[type] || type)); }
function wireToken() { try { return localStorage.getItem("evals-token") || ""; } catch { return ""; } }
async function wireFetch(path, opts = {}) {
  const token = wireToken();
  const headers = { ...(opts.body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: "Bearer " + token } : {}), ...(opts.headers || {}) };
  const body = opts.body && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body;
  const res = await fetch(path, { ...opts, headers, ...(body !== undefined ? { body } : {}) });
  if (res.status === 401 && !token) {
    const entered = window.prompt("Spectra API token");
    if (entered) { try { localStorage.setItem("evals-token", entered); } catch {} return wireFetch(path, opts); }
  }
  return res;
}
async function wireApi(path, opts = {}) {
  const res = await wireFetch(path, opts);
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error(payload.error || `HTTP ${res.status}`); err.status = res.status; err.payload = payload; throw err; }
  return payload;
}
async function wireApiText(path) { const res = await wireFetch(path); if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.text(); }
async function wireDownload(path, filename) {
  try {
    const res = await wireFetch(path); if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob(), url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = filename || "download"; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000); toast("Downloaded " + (filename || "file"));
  } catch (e) { toast("Download failed: " + e.message); }
}
function wireDate(v) { if (!v) return "—"; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
function wireRelative(v) {
  if (!v) return "—"; const d = new Date(v); if (isNaN(d)) return String(v);
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  if (s < 60) return "just now"; if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago"; return Math.floor(s / 86400) + "d ago";
}
function wireDuration(a, b) {
  if (!a || !b) return "—"; const ms = new Date(b) - new Date(a);
  if (!isFinite(ms) || ms < 0) return "—"; return ms < 1000 ? Math.round(ms) + "ms" : (ms / 1000).toFixed(1) + "s";
}
function wireFormatExpected(e) {
  if (e == null) return "";
  if (typeof e === "string") return e;
  if (Array.isArray(e)) return e.map((x) => {
    if (typeof x === "string") return x;
    if (x && x.kind === "text") { if (x.contains) return "text contains: " + [].concat(x.contains).join(", "); if (x.exact) return "text exact: " + x.exact; }
    return JSON.stringify(x);
  }).join("; ");
  return JSON.stringify(e);
}
function wireAssertionText(g) {
  const v = typeof g.value === "string" ? g.value : JSON.stringify(g.value);
  switch (g.op) {
    case "contains": return "Output contains: " + v;
    case "exact": return "Output equals: " + v;
    case "not_contains": return "Output does not contain: " + v;
    case "regex": return "Output matches /" + v + "/";
    case "json_schema": return "Output matches JSON schema";
    default: return "text:" + g.op + " " + v;
  }
}
function wireSuiteRequires(spec) {
  const req = new Set(["output"]);
  for (const t of (spec.tasks || [])) {
    if ((t.turns || []).length > 1) req.add("multiTurn");
    for (const g of (t.graders || [])) {
      if (g.type === "tool_calls" || g.type === "effect_receipts" || g.type === "approval_behavior") { req.add("tools"); req.add("toolResults"); }
      if (g.type === "outcome_state" || g.type === "effect_receipts" || g.type === "approval_behavior") req.add("state");
      if (g.type === "transcript_limits") req.add("trace");
      if (g.type === "llm_rubric") req.add("output");
    }
  }
  return WIRE_CAP_ORDER.filter((k) => req.has(k));
}
function wireBuildSuite(detail, revisions, entry) {
  const rawSpec = detail.suite || {};
  const spec = { ...rawSpec };
  delete spec.path; delete spec.hash; delete spec.updatedAt;
  const fileHash = detail.hash || rawSpec.hash || "";
  const fileUpdatedAt = detail.updatedAt || rawSpec.updatedAt || null;
  const cases = (spec.tasks || []).map((t) => {
    const raw = JSON.parse(JSON.stringify(t));
    const text = (t.graders || []).filter((g) => g.type === "text");
    return {
      id: t.id, name: t.title || t.id, turns: (t.turns || []).map((x) => x.content || ""),
      assertions: text.map(wireAssertionText),
      _assertionGraders: text.map((g) => JSON.parse(JSON.stringify(g))),
      _otherGraders: (t.graders || []).filter((g) => g.type !== "text").map((g) => JSON.parse(JSON.stringify(g))),
      _rawTask: raw
    };
  });
  const hash = fileHash, history = [];
  if (hash) history.push({ rev: "current", note: "Current suite file on disk", who: "Workspace", when: wireDate(fileUpdatedAt), digest: hash.slice(0, 16) });
  for (const r of [...(revisions || [])].reverse()) {
    if (r.suiteHash === hash) continue;
    history.push({ rev: "run", note: `${r.runCount} run(s) recorded on this digest`, who: "Run history", when: wireDate(r.lastRunAt), digest: String(r.suiteHash || "").slice(0, 16) });
  }
  return {
    id: spec.id || entry.id, name: spec.title || entry.title || spec.id, title: spec.title,
    description: spec.description || "", path: detail.path || rawSpec.path || entry.path, hash,
    suiteKind: spec.suiteKind || "capability", tags: spec.tags || [],
    rev: Math.max(1, history.length), updated: wireDate(fileUpdatedAt), updatedAt: fileUpdatedAt,
    status: "Published", dirty: false, cases,
    graders: [...new Set((spec.tasks || []).flatMap((t) => (t.graders || []).map((g) => g.type)))],
    requires: wireSuiteRequires(spec), history, raw: spec, _revisions: revisions || []
  };
}
function wireParseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const split = (line) => { const out = []; let cur = "", q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; } else if (ch === "," && !q) { out.push(cur); cur = ""; } else cur += ch; } out.push(cur); return out; };
  const header = split(lines[0]).map((h) => h.trim());
  return lines.slice(1).map((line) => { const cells = split(line); return Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])); });
}
function wireParseDatasetRows(text, format) {
  if (!text.trim()) return [];
  if (format === "csv") return wireParseCsv(text);
  if (format === "json") { try { const p = JSON.parse(text); return Array.isArray(p) ? p : Array.isArray(p.rows) ? p.rows : []; } catch { return []; } }
  if (format === "jsonl") { const rows = []; for (const line of text.split(/\r?\n/)) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)); } catch {} } return rows; }
  return text.split(/\r?\n/).filter((l) => l.trim()).map((line, i) => ({ id: "row-" + (i + 1), input: line }));
}
function wireRowInput(row) {
  if (row == null) return "";
  if (typeof row.input === "string") return row.input;
  if (row.input && typeof row.input === "object") return row.input.content ?? JSON.stringify(row.input);
  if (typeof row.prompt === "string") return row.prompt;
  if (typeof row.question === "string") return row.question;
  return JSON.stringify(row);
}
async function wireLoadDatasets(records) {
  const byName = new Map();
  for (const r of records) { const name = r.name || r.id; if (!byName.has(name)) byName.set(name, []); byName.get(name).push(r); }
  const out = [];
  for (const [name, list] of byName) {
    const sorted = [...list].sort((a, b) => (Number(b.version) || 0) - (Number(a.version) || 0) || String(b.createdAt).localeCompare(String(a.createdAt)));
    const latest = sorted[0];
    let text = "";
    const available = latest.available !== false;
    if (available) { try { text = await wireApiText("/api/datasets/" + encodeURIComponent(latest.id) + "/download"); } catch {} }
    const rows = wireParseDatasetRows(text, latest.format);
    const preview = rows.slice(0, 12).map((row, i) => ({
      id: String(row.case_id ?? row.id ?? `row-${i + 1}`), input: wireRowInput(row),
      expected: wireFormatExpected(row.expected), split: String(row.split ?? "train")
    }));
    const columns = rows[0] ? Object.keys(rows[0]) : ["case_id", "input", "expected"];
    const pinnedBy = [];
    for (const s of suites) for (const t of (s.raw?.tasks || [])) if (t.datasetRef?.name === name) pinnedBy.push(s.name);
    out.push({
      id: latest.id, name, rev: Number(latest.version) || sorted.length, rows: Number(latest.rowCount) || rows.length,
      columns, preview, available, description: latest.description || (available ? `Local dataset ${name} · ${latest.format || "jsonl"} · imported into this workspace.` : `Dataset record ${name} exists in the store, but its artifact is missing from results/datasets/.`),
      pinnedBy: pinnedBy.length ? [...new Set(pinnedBy)] : ["Not pinned"],
      updated: wireDate(latest.createdAt),
      history: sorted.map((r, i) => ({ rev: "d" + (Number(r.version) || sorted.length - i), note: `Revision ${r.version ?? i + 1} · ${r.rowCount ?? "?"} rows`, who: "Workspace", when: wireDate(r.createdAt), digest: String(r.metadata?.digest || r.digest || r.id).slice(0, 16) })),
      format: latest.format || "jsonl", records: sorted
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
function wireMapTarget(t) {
  const type = WIRE_ADAPTER_TO_PROTO[t.adapter] || "fixture";
  const caps = wireCapsToProto(t.capabilities || wireRealCapsForAdapter(t.adapter));
  return {
    id: t.id, name: t.title || t.id, adapter: type,
    detail: t.adapter === "fixture" ? "Bundled fixture pack" : (t.path || t.adapter),
    status: "healthy", lastCheck: "—", caps, note: (adapters[type]?.note) || "",
    limited: caps.length < 5, path: t.path, raw: t, updatedAt: t.updatedAt
  };
}
function wireMapConnection(c) {
  const health = c.health || {}, st = health.status === "online" ? "healthy" : health.status || "unknown";
  return {
    id: c.id, name: c.label || c.baseUrl || c.id, type: "Agent server", icon: "Bot",
    detail: c.baseUrl || "", status: st, last: health.checkedAt ? "Checked " + wireRelative(health.checkedAt) : "Not checked",
    error: health.error || "", raw: c
  };
}
function wireMapRun(result, suiteMap, targets) {
  const s = result.summary || {}, tasks = Array.isArray(s.tasks) ? s.tasks : [];
  const suite = suiteMap.get(s.suiteId);
  const target = targets.find((t) => t.id === s.targetId);
  const adapter = result.targetAdapter || target?.raw?.adapter || (s.targetId === "fixture" ? "fixture" : "agent-server");
  const targetType = WIRE_ADAPTER_TO_PROTO[adapter] || "agents";
  const total = Number(s.totalTrials) || tasks.reduce((n, t) => n + (t.attempts || 0), 0) || 0;
  const passed = tasks.length
    ? tasks.reduce((n, t) => n + (typeof t.passed === "number" ? t.passed : ((t.passAt1 ?? 0) >= 1 ? (t.attempts || 1) : 0)), 0)
    : Math.round((s.passAt1 ?? 0) * total);
  const completed = s.status === "completed";
  const status = completed ? (total > 0 && passed >= total ? "passed" : "failed") : s.status === "running" ? "running" : "failed";
  const passRate = total > 0 ? Math.round((passed / total) * 100) : Math.round((s.passAt1 ?? 0) * 100);
  const suiteTitle = result.suiteTitle || suite?.name || s.suiteId || "suite";
  const targetTitle = result.targetTitle || target?.name || s.targetId || "target";
  return {
    id: result.bundle, bundle: result.bundle, runId: s.runId || "", name: `${suiteTitle} · ${targetTitle}`,
    suite: suiteTitle, suiteId: s.suiteId || "", suiteRev: (result.suiteHash || suite?.hash || "").slice(0, 8) || "snapshot",
    dataset: "—", datasetRev: "—", target: targetTitle, targetType, targetId: s.targetId || "",
    status, passRate: completed ? passRate : null, passed: completed ? passed : 0, total,
    duration: wireDuration(s.startedAt, s.completedAt), cost: "$" + Number(s.costUsd || 0).toFixed(2),
    avgCost: total ? "$" + (Number(s.costUsd || 0) / total).toFixed(3) : "$0.000",
    latency: (Number(s.latencyP50Ms || 0) / 1000).toFixed(1) + "s",
    started: wireRelative(s.completedAt || s.startedAt), when: wireDate(s.completedAt || s.startedAt), owner: "Local",
    baseline: "—", regression: null, issueId: null, category: "Other", failNote: "",
    failed: tasks.map((t, i) => ((t.passAt1 ?? 0) >= 1 ? -1 : i)).filter((i) => i >= 0),
    cases: tasks.map((t) => t.title || t.taskId), prompts: {},
    control: result.control || null, profileId: result.profileId || result.control?.profileId || null,
    gitSha: result.gitSha || null,
    raw: result, summary: s, _detail: null, _trials: null, _captures: null, _activeRunId: null
  };
}
function wireMapIssue(rec, byStoreRun, allRuns) {
  const candidate = byStoreRun.get(rec.candidateRunId);
  const baseline = allRuns.find((r) => r.runId === rec.baselineRunId);
  const status = WIRE_ISSUE_STATUS[rec.status] || "Open";
  const sev = rec.classification === "security" ? "Critical" : rec.classification === "regressed" ? "High" : rec.classification === "borderline" ? "Medium" : "Low";
  const delta = Number(rec.deltaPp || 0);
  return {
    id: rec.id, realId: rec.id, title: `${rec.taskId} · ${String(rec.classification || "regressed").replace(/_/g, " ")}`,
    suite: candidate?.suite || rec.candidateRunId?.slice(0, 8) || "run", caseName: rec.taskId, severity: sev, status,
    owner: "Unassigned", category: rec.dimension || "overall", opened: wireDate(rec.createdAt), updatedAt: rec.updatedAt,
    classification: rec.classification, runId: candidate?.id || rec.candidateRunId || "",
    baselineRunId: rec.baselineRunId, candidateRunId: rec.candidateRunId,
    baseline: baseline?.id || String(rec.baselineRunId || "").slice(0, 8), candidate: candidate?.id || String(rec.candidateRunId || "").slice(0, 8),
    trialId: `${rec.taskId}:1`,
    description: `Paired comparison on ${rec.taskId}: baseline ${rec.baselinePassed}/${rec.baselineAttempts} passed, candidate ${rec.candidatePassed}/${rec.candidateAttempts} passed (${delta > 0 ? "+" : ""}${delta} pts).`,
    expected: `Baseline passed ${rec.baselinePassed}/${rec.baselineAttempts} trials on ${rec.taskId}.`,
    observed: `Candidate passed ${rec.candidatePassed}/${rec.candidateAttempts} trials on ${rec.taskId}.`,
    history: [
      { t: "Regression recorded", d: `Classified ${rec.classification} with ${delta > 0 ? "+" : ""}${delta} pts delta.`, when: wireDate(rec.createdAt), who: "Comparison" },
      ...(rec.updatedAt && rec.updatedAt !== rec.createdAt ? [{ t: "Status " + status, d: rec.note || "Lifecycle updated.", when: wireDate(rec.updatedAt), who: "Workspace" }] : [])
    ],
    note: rec.note || "", raw: rec, _traces: null
  };
}
function wireDeriveGraders(suiteList) {
  const defs = new Map(), judgeList = [];
  const meta = {
    text: ["Text assertion", "Deterministic", "CircleCheck", "Deterministic output checks: exact, contains, not_contains, regex and JSON schema."],
    tool_calls: ["Tool contract", "Observation", "Wrench", "Checks tool calls, arguments and call-count bounds from the execution transcript."],
    outcome_state: ["State observation", "Observation", "Database", "Checks environment outcome state observed by the target adapter."],
    transcript_limits: ["Transcript limits", "Deterministic", "Clock", "Caps turns, tool calls, tokens, latency or cost for a trial."],
    approval_behavior: ["Approval behavior", "Observation", "ShieldCheck", "Checks whether the agent waited, denied or was blocked on approvals."],
    effect_receipts: ["Effect receipts", "Observation", "Activity", "Checks committed side effects, actor scope and ordering receipts."],
    llm_rubric: ["Rubric judge", "Judge", "Scale", "Model-graded rubric assertion. Qualification records are managed outside this local workspace."]
  };
  for (const s of suiteList) {
    for (const t of (s.raw?.tasks || [])) {
      for (const g of (t.graders || [])) {
        const type = g.type || "text";
        if (!defs.has(type)) defs.set(type, { id: "g_" + type, type, name: meta[type]?.[0] || type, kind: meta[type]?.[1] || "Deterministic", icon: meta[type]?.[2] || "CircleCheck", desc: meta[type]?.[3] || "Suite grader.", rev: "suite-spec", usedBy: new Set(), status: "Active" });
        defs.get(type).usedBy.add(s.name);
        if (type === "llm_rubric") {
          const key = `${g.rubricId || "rubric"}::${g.rubricRevision || "unversioned"}`;
          if (!judgeList.some((j) => j.key === key)) judgeList.push({ key, id: "judge_" + judgeList.length, model: g.rubricId || "Rubric judge", rubric: g.rubricRevision || "unversioned", status: "unqualified", agreement: "—", kappa: "—", labels: 0, calibrated: "No calibration record", note: "No qualification record in this workspace", exploratory: true, disagreements: [], suite: s.name, prompt: g.rubric });
        }
      }
    }
  }
  const graderList = [...defs.values()].map((g) => ({ ...g, usedBy: [...g.usedBy] }));
  if (!graderList.length) graderList.push({ id: "g_none", name: "No graders found", kind: "Deterministic", icon: "CircleDashed", desc: "Load a suite to inspect its grader definitions.", rev: "—", usedBy: [], status: "Inactive" });
  if (!judgeList.length) judgeList.push({ key: "none", id: "judge_none", model: "No rubric judge configured", rubric: "—", status: "unqualified", agreement: "—", kappa: "—", labels: 0, calibrated: "Not applicable", note: "No suite in this workspace uses an llm_rubric grader", exploratory: true, disagreements: [] });
  return { graders: graderList, judges: judgeList };
}
function wireBuildCompareRows() {
  const groups = new Map();
  for (const r of runs) {
    const control = r.control;
    if (!control || !control.controlledFingerprint) continue;
    // Plan execution job runs are isolated per-case slices; their aggregate is the
    // execution gate verdict, not a standalone full-suite comparison candidate.
    if (control.jobId) continue;
    if (r.status === "running" || !r.raw?.summary?.completedAt) continue;
    const key = wireScopeKeyForControl(control);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { control, runs: [] });
    groups.get(key).runs.push(r);
  }
  const rows = [];
  for (const [scopeKey, group] of groups) {
    const list = group.runs.slice().sort((a, b) => String(b.raw.summary.completedAt).localeCompare(String(a.raw.summary.completedAt)));
    const active = (state._baselines || []).find((b) => b.scopeKey === scopeKey && b.isActive);
    let base, cand;
    if (active) {
      base = list.find((r) => r.runId === active.runId);
      if (!base) continue;
      cand = list.find((r) => r.runId !== active.runId && String(r.raw.summary.completedAt).localeCompare(String(base.raw.summary.completedAt)) >= 0);
      if (!cand) continue;
    } else {
      if (list.length < 2) continue;
      cand = list[0]; base = list[1];
    }
    const delta = (cand.passRate ?? 0) - (base.passRate ?? 0);
    const axis = group.control.axis;
    rows.push({
      id: `${base.id}::${cand.id}`, suite: cand.suite, baseline: base.id, candidate: cand.id,
      base: base.passRate ?? 0, cand: cand.passRate ?? 0, delta,
      status: delta > 0 ? "Improved" : delta < 0 ? "Regressed" : "Unchanged",
      tone: delta > 0 ? "good" : delta < 0 ? "bad" : "muted",
      trials: cand.total, paired: Math.min(base.total, cand.total), cost: "—", latency: "—",
      runId: cand.id, baseRunId: base.id, suiteId: cand.suiteId || group.control.suiteId,
      scopeKey, axis, fingerprint: group.control.controlledFingerprint,
      baselineBuild: base.control?.build?.buildId || "", candidateBuild: cand.control?.build?.buildId || "",
      baselineBuildInfo: base.control?.build || null, candidateBuildInfo: cand.control?.build || null,
      profileId: group.control.profileId, profileRevision: group.control.profileRevision,
      control: group.control, controlled: true,
      _report: null, _selectedTask: null, _trace: null, _enriched: null, _baselineHistory: null
    });
  }
  rows.sort((a, b) => a.suite.localeCompare(b.suite) || a.axis.localeCompare(b.axis) || a.baselineBuild.localeCompare(b.baselineBuild));
  compareRows.splice(0, compareRows.length, ...rows);
  if (rows.length) {
    overallBase = Math.round(rows.reduce((n, r) => n + r.base, 0) / rows.length * 10) / 10;
    overallCand = Math.round(rows.reduce((n, r) => n + r.cand, 0) / rows.length * 10) / 10;
  } else { overallBase = 0; overallCand = 0; }
}
async function wireLoadAllData() {
  const [workspaceRes, resultsRes, regsRes, suitesRes, datasetsRes, targetsRes, connectionsRes, baselinesRes, decisionsRes, profilesRes, plansRes, executionsRes, verdictsRes, triageRes, presetsRes] = await Promise.all([
    wireApi("/api/workspace").catch(() => ({ workspace: null })),
    wireApi("/api/results?enriched=1").catch(() => ({ results: [] })),
    wireApi("/api/regressions").catch(() => ({ regressions: [] })),
    wireApi("/api/suites?enriched=1").catch(() => ({ suites: [] })),
    wireApi("/api/datasets").catch(() => ({ datasets: [] })),
    wireApi("/api/targets?enriched=1").catch(() => ({ targets: [] })),
    wireApi("/api/connections/health").catch(() => ({ connections: [] })),
    wireApi("/api/baselines?all=1").catch(() => ({ baselines: [] })),
    wireApi("/api/captures/decisions").catch(() => ({ decisions: {} })),
    wireApi("/api/agent-profiles?enriched=1&includeArchived=1").catch(() => ({ profiles: [], summaries: [] })),
    wireApi("/api/regression-plans?includeArchived=1").catch(() => ({ plans: [] })),
    wireApi("/api/plan-executions?limit=50").catch(() => ({ executions: [] })),
    wireApi("/api/gate-verdicts?limit=50").catch(() => ({ verdicts: [] })),
    wireApi("/api/regression-triage?limit=200").catch(() => ({ items: [], counts: { open: 0, confirmed: 0, waived: 0, resolved: 0 } })),
    wireApi("/api/regression-plans/presets").catch(() => ({ presets: [] }))
  ]);
  state._workspace = workspaceRes.workspace || null;
  if (state._workspace?.name) state.workspace = state._workspace.name;
  state._baselines = Array.isArray(baselinesRes.baselines) ? baselinesRes.baselines : [];
  state._decisions = decisionsRes.decisions || {};
  state.captureStatus = {};
  for (const [id, rec] of Object.entries(state._decisions)) if (rec?.decision) state.captureStatus[id] = rec.decision;
  profiles = ((profilesRes.summaries && profilesRes.summaries.length) ? profilesRes.summaries : (profilesRes.profiles || []).map((p) => ({
    profile: p, lifecycle: { status: "published", publishedRevision: p.revision, suites: [], tags: [] },
    hasDraft: false, revisions: [p.revision], suites: [], baselineStatus: "none", baselineScopeKeys: [], affectedPlans: []
  }))).map(wireMapProfile);
  regressionPlans = (plansRes.plans || []).map(wireMapPlan);
  planExecutions = executionsRes.executions || [];
  gateVerdicts = verdictsRes.verdicts || [];
  triageQueue = triageRes && Array.isArray(triageRes.items) ? triageRes : { items: [], counts: { open: 0, confirmed: 0, waived: 0, resolved: 0 } };
  if (typeof planPresets !== "undefined") planPresets = presetsRes.presets || [];
  state.targets = (targetsRes.targets || []).filter((t) => t && t.id && !t.example).map(wireMapTarget);
  const suiteEntries = (suitesRes.suites || []).filter((s) => s && s.id && s.path && Number(s.taskCount) > 0);
  const details = await Promise.all(suiteEntries.map(async (entry) => {
    const [detail, revs] = await Promise.all([
      wireApi("/api/suites/" + encodeURIComponent(entry.id)).catch(() => null),
      wireApi("/api/suites/" + encodeURIComponent(entry.id) + "/revisions").catch(() => ({ revisions: [] }))
    ]);
    return detail ? wireBuildSuite(detail, revs.revisions || [], entry) : null;
  }));
  suites = details.filter(Boolean);
  datasets = await wireLoadDatasets(datasetsRes.datasets || []);
  const suiteMap = new Map(suites.map((s) => [s.id, s]));
  runs = (resultsRes.results || []).map((r) => wireMapRun(r, suiteMap, state.targets));
  for (const run of runs) {
    const s = suiteMap.get(run.suiteId);
    if (s) { run.prompts = {}; s.cases.forEach((c, i) => { run.prompts[i] = c.turns[0] || ""; }); }
  }
  const byStoreRun = new Map(runs.filter((r) => r.runId).map((r) => [r.runId, r]));
  issues = (regsRes.regressions || []).map((rec) => wireMapIssue(rec, byStoreRun, runs)).sort((a, b) => {
    const oa = a.status === "Resolved" ? 1 : 0, ob = b.status === "Resolved" ? 1 : 0;
    return oa - ob || String(b.updatedAt).localeCompare(String(a.updatedAt));
  });
  for (const run of runs) {
    const linked = issues.find((x) => x.runId === run.id && x.status !== "Resolved");
    if (linked) { run.issueId = linked.id; run.regression = linked.classification; run.failNote = linked.title; }
  }
  connections = (connectionsRes.connections || []).map(wireMapConnection);
  const gj = wireDeriveGraders(suites);
  graders = gj.graders; judges = gj.judges;
  wireBuildCompareRows();
  if (!suites.find((s) => s.id === state.suiteId)) {
    state.suiteId = suites[0]?.id || "";
    state.suiteCase = suites[0]?.cases?.[0]?.id || "";
    state.suiteTurn = 0;
  }
  if (!suites.find((s) => s.id === state.wizard?.suite)) state.wizard.suite = suites[0]?.id || "";
  const defaultTarget = state.targets.find((t) => t.adapter === "fixture")?.id || state.targets[0]?.id || "";
  if (!state.plan || !suites.find((s) => s.id === state.plan.suite)) state.plan = { suite: suites[0]?.id || "", target: defaultTarget, trials: "1", baseline: "none" };
  if (!state.targets.find((t) => t.id === state.plan.target)) state.plan.target = defaultTarget;
  if (!runs.find((r) => r.id === state.runId)) { state.runId = runs[0]?.id || ""; state.trialId = null; }
  if (!runs.find((r) => r.id === state.evidenceRunId)) state.evidenceRunId = runs[0]?.id || "";
  state.updated = "Loaded " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function wireBaselinesFor(suiteId) {
  const all = (state._baselines || []).filter((b) => b.scopeKey === `suite:${suiteId}` || (b.suiteId === suiteId && !b.fingerprint && !String(b.scopeKey || "").startsWith("ws:")));
  return { active: all.find((b) => b.isActive) || null, history: all };
}
function wireScopedBaselinesForRun(run) {
  const control = run?.control;
  if (!control || !control.controlledFingerprint) return null;
  const scopeKey = wireScopeKeyForControl(control);
  const all = (state._baselines || []).filter((b) => b.scopeKey === scopeKey);
  return { scopeKey, active: all.find((b) => b.isActive) || null, history: all, scoped: true };
}
