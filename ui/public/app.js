const state = {
  suites: [],
  targets: [],
  tasks: [],
  agents: [],
  connections: [],
  profiles: [],
  runtimes: [],
  selectedTasks: new Map(),
  taskSearch: "",
  results: [],
  selected: new Set(),
  activeRun: null,
  activeRunTimer: null,
  launchMode: "suite",
  taskEditorTab: "form",
  taskJsonDirty: false,
  detail: null,
  detailBundle: null,
  trials: [],
  trialFilter: "all",
  activeTrial: null,
  runTab: "summary",
  toastTimer: null,
};

const $ = (id) => document.getElementById(id);

function savedTheme() {
  try {
    return localStorage.getItem("evals-theme");
  } catch {
    return null;
  }
}

function applyTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const button = $("theme-toggle");
  if (!button) return;
  button.textContent = dark ? "Light" : "Dark";
  button.setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
  button.setAttribute("aria-pressed", String(dark));
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  try {
    localStorage.setItem("evals-theme", next);
  } catch {}
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    ...options,
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

function toast(message) {
  const element = $("toast");
  element.textContent = message;
  element.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { element.hidden = true; }, 4500);
}

function percent(value) {
  return `${Math.round((Number(value) || 0) * 100)}%`;
}

function money(value) {
  const number = Number(value) || 0;
  return number === 0 ? "$0" : `$${number.toFixed(4)}`;
}

function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

function pill(status, text = status) {
  const element = document.createElement("span");
  element.className = `pill ${status || ""}`;
  element.textContent = text;
  return element;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function option(select, value, label) {
  const item = document.createElement("option");
  item.value = value;
  item.textContent = label;
  select.appendChild(item);
}

function showView(name) {
  for (const view of document.querySelectorAll(".view")) view.hidden = true;
  const target = $(`view-${name}`) || $("view-not-found");
  target.hidden = false;
  for (const link of document.querySelectorAll("[data-nav]")) {
    link.classList.toggle("active", link.dataset.nav === name);
  }
}

function parseRoute() {
  const raw = location.hash.replace(/^#/, "") || "/runs";
  const [pathPart, queryPart = ""] = raw.split("?");
  return {
    segments: pathPart.split("/").filter(Boolean),
    query: new URLSearchParams(queryPart),
  };
}

function navigate(path) {
  location.hash = path;
}

async function loadStatic() {
  const [suites, targets, tasks, agentPayload, profilePayload, runtimePayload] = await Promise.all([
    api("/api/suites"),
    api("/api/targets"),
    api("/api/tasks"),
    api("/api/agents"),
    api("/api/profiles"),
    api("/api/runtimes"),
  ]);
  state.suites = suites.suites || [];
  state.targets = targets.targets || [];
  state.tasks = tasks.tasks || [];
  state.agents = agentPayload.agents || [];
  state.connections = agentPayload.connections || [];
  state.profiles = profilePayload.profiles || [];
  state.runtimes = runtimePayload.runtimes || [];
  populateSelects();
  renderAgents();
  renderProfiles();
  renderRuntimes();
  renderTaskPicker();
  renderTasks();
  renderTargets();
}

function taskKey(task) {
  return `${task.suitePath}::${task.id}`;
}

function canRerun(source, runtime) {
  return Boolean(source?.suitePath && (source?.targetPath || (runtime?.connectionId && runtime?.agent?.id)));
}

function localPath(path) {
  if (!path) return path;
  const normalized = String(path).replaceAll("\\", "/");
  if (normalized.startsWith(".runtime/")) return normalized;
  for (const marker of ["/.runtime/", "/suites/", "/targets/"]) {
    const index = normalized.indexOf(marker);
    if (index >= 0) return normalized.slice(index + 1);
  }
  return path;
}

async function loadResults() {
  const payload = await api("/api/results");
  state.results = payload.results || [];
  renderRuns();
}

function populateSelects() {
  const suiteSelect = $("launch-suite");
  const targetSelect = $("launch-target");
  const currentSuite = suiteSelect.value;
  const currentTarget = targetSelect.value;
  suiteSelect.replaceChildren();
  targetSelect.replaceChildren();
  for (const item of state.suites) {
    if (item.error) continue;
    option(suiteSelect, item.path, `${item.title || item.id} · ${item.taskCount} tasks`);
  }
  for (const agent of state.agents) {
    option(targetSelect, `${agent.connectionId}::${agent.id}`, `${agent.name} · ${agent.connectionLabel}`);
  }
  targetSelect.disabled = state.agents.length === 0;
  if (state.agents.length === 0) option(targetSelect, "", "No connected agent");
  const preferredSuite = state.suites.find((item) => item.id === "smoke" || item.path.includes("/smoke/"));
  const preferredAgent = state.agents[0];
  if (currentSuite) suiteSelect.value = currentSuite;
  else if (preferredSuite) suiteSelect.value = preferredSuite.path;
  if (currentTarget && state.agents.some((agent) => `${agent.connectionId}::${agent.id}` === currentTarget)) targetSelect.value = currentTarget;
  else if (preferredAgent) targetSelect.value = `${preferredAgent.connectionId}::${preferredAgent.id}`;
  else targetSelect.value = "";
  updateTargetHint();
  updateTaskSelection();
}

function selectedAgent() {
  const [connectionId, agentId] = $("launch-target").value.split("::");
  if (!connectionId || !agentId) return undefined;
  return state.agents.find((agent) => agent.connectionId === connectionId && agent.id === agentId);
}

function updateTargetHint() {
  const hint = $("target-hint");
  if (!hint) return;
  const agent = selectedAgent();
  hint.classList.remove("warn");
  if (!agent) {
    hint.textContent = "No agent selected. Connect an agent server on the Agents page, then choose an agent.";
    hint.classList.add("warn");
    return;
  }
  hint.textContent = `${agent.name} · ${agent.connectionLabel}${agent.model ? ` · ${agent.model}` : ""}${agent.deploymentId ? " · deployed" : " · not deployed"}`;
}

function updateSelection() {
  $("selection-label").textContent = `${state.selected.size} selected`;
  $("compare-selected").disabled = state.selected.size < 2;
  $("clear-selection").disabled = state.selected.size === 0;
}

function renderActiveRun() {
  const card = $("active-run");
  if (!state.activeRun) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  $("active-run-title").textContent = `Run ${state.activeRun.id.slice(0, 8)}`;
  $("active-run-status").className = `pill ${state.activeRun.status}`;
  $("active-run-status").textContent = state.activeRun.status;
  $("active-run-log").textContent = state.activeRun.log || "Starting…";
  $("active-run-log").scrollTop = $("active-run-log").scrollHeight;
  $("active-run-stop").disabled = state.activeRun.status !== "running";
}

function renderRuns() {
  const body = $("results");
  body.replaceChildren();
  $("runs-empty").hidden = state.results.length > 0;
  for (const item of state.results) {
    const summary = item.summary;
    const row = document.createElement("tr");
    const checkCell = document.createElement("td");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = state.selected.has(item.bundle);
    check.addEventListener("change", () => {
      if (check.checked) state.selected.add(item.bundle);
      else state.selected.delete(item.bundle);
      updateSelection();
    });
    checkCell.appendChild(check);
    row.appendChild(checkCell);

    const runCell = document.createElement("td");
    const runLink = el("a", "row-title", item.bundle);
    runLink.href = `#/runs/${encodeURIComponent(item.bundle)}`;
    runCell.append(runLink, el("div", "row-sub", summary.runId.slice(0, 8)));
    row.appendChild(runCell);

    const statusCell = document.createElement("td");
    statusCell.appendChild(pill(summary.status));
    row.appendChild(statusCell);
    row.appendChild(el("td", "", summary.targetId));
    row.appendChild(el("td", "", summary.totalTasks === 1 ? `Task: ${summary.tasks[0]?.title ?? summary.suiteId}` : summary.suiteId));
    row.appendChild(el("td", "", `${percent(summary.passAt1)} (${summary.totalTrials})`));
    row.appendChild(el("td", "", String(summary.toolCalls ?? 0)));
    row.appendChild(el("td", "", String(summary.modelCalls ?? 0)));
    row.appendChild(el("td", "", String(summary.hardGateViolations)));
    row.appendChild(el("td", "", `${summary.latencyP50Ms}ms`));
    row.appendChild(el("td", "", formatTime(summary.completedAt)));

    const actions = document.createElement("td");
    const group = el("div", "row-actions");
    const open = el("a", "button secondary", "Open");
    open.href = `#/runs/${encodeURIComponent(item.bundle)}`;
    group.appendChild(open);
    const rerun = el("button", "button secondary", "Re-run");
    rerun.type = "button";
    rerun.disabled = !canRerun(item.source, item.runtime);
    rerun.title = rerun.disabled ? "Original suite and target paths are not available" : "Re-run this suite against the same target";
    rerun.addEventListener("click", () => rerunBundle(item));
    group.appendChild(rerun);
    const remove = el("button", "button danger", "Delete");
    remove.type = "button";
    remove.addEventListener("click", () => void deleteBundle(item.bundle));
    group.appendChild(remove);
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
  updateSelection();
  renderActiveRun();
}

function rerunBundle(item) {
  if (!canRerun(item?.source, item?.runtime)) {
    toast("This run cannot be recreated from Launch.");
    return;
  }
  const params = new URLSearchParams({ suite: localPath(item.source.suitePath) });
  if (item.runtime?.connectionId && item.runtime?.agent?.id) {
    params.set("connection", item.runtime.connectionId);
    params.set("agent", item.runtime.agent.id);
  } else {
    params.set("target", localPath(item.source.targetPath));
  }
  navigate(`/launch?${params}`);
}

async function deleteBundle(bundle) {
  if (!window.confirm(`Delete run bundle ${bundle}?`)) return;
  try {
    await api(`/api/results/${encodeURIComponent(bundle)}`, { method: "DELETE" });
    state.selected.delete(bundle);
    toast("Run deleted.");
    await loadResults();
    if (state.detailBundle === bundle) navigate("/runs");
  } catch (error) {
    toast(error.message);
  }
}

async function startRun(payload) {
  const run = await api("/api/runs", { method: "POST", body: payload });
  state.activeRun = { id: run.id, status: "running", log: "Starting…" };
  if (state.activeRunTimer) clearInterval(state.activeRunTimer);
  state.activeRunTimer = setInterval(() => void pollActiveRun(), 700);
  renderActiveRun();
  void pollActiveRun();
  return run;
}

async function pollActiveRun() {
  if (!state.activeRun) return;
  try {
    const run = await api(`/api/runs/${state.activeRun.id}`);
    state.activeRun = { ...state.activeRun, status: run.status, log: run.log || "", summary: run.summary, bundle: run.bundle };
    renderActiveRun();
    if (run.summary) {
      clearInterval(state.activeRunTimer);
      state.activeRunTimer = null;
      await loadResults();
      const bundle = run.bundle;
      state.activeRun = null;
      renderActiveRun();
      toast(`Run ${run.status}.`);
      if (bundle && (parseRoute().segments[0] === "runs" || parseRoute().segments[0] === "launch")) {
        navigate(`/runs/${encodeURIComponent(bundle)}`);
      }
    } else if (run.status === "failed" || run.status === "cancelled") {
      clearInterval(state.activeRunTimer);
      state.activeRunTimer = null;
    }
  } catch (error) {
    state.activeRun.log += `\n${error.message}`;
    renderActiveRun();
  }
}

async function stopActiveRun() {
  if (!state.activeRun) return;
  try {
    await api(`/api/runs/${state.activeRun.id}/stop`, { method: "POST" });
    toast("Stopping run…");
  } catch (error) {
    toast(error.message);
  }
}

function compareSelected() {
  if (state.selected.size < 2) return;
  const params = new URLSearchParams();
  for (const bundle of state.selected) params.append("bundles", bundle);
  navigate(`/compare?${params}`);
}

async function renderCompare() {
  const { query } = parseRoute();
  const bundles = query.getAll("bundles");
  const host = $("compare-body");
  host.replaceChildren();
  host.classList.remove("empty");
  if (bundles.length < 2) {
    host.className = "empty";
    host.textContent = "Select at least two runs from the Runs page.";
    $("compare-sub").textContent = "Select two or more runs.";
    return;
  }
  try {
    const payload = await api("/api/compare", { method: "POST", body: { bundles } });
    const comparison = payload.data;
    $("compare-sub").textContent = `${comparison.runs.length} runs compared`;
    const table = el("table", "data-table");
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of ["Task", ...comparison.runs.map((run) => run.targetId)]) headRow.appendChild(el("th", "", label));
    head.appendChild(headRow);
    table.appendChild(head);
    const body = document.createElement("tbody");
    for (const task of comparison.tasks) {
      const row = document.createElement("tr");
      row.appendChild(el("td", "", task.title));
      for (const result of task.results) {
        const cell = el("td", "", `${result.passed}/${result.attempts}${result.hardGateViolations ? " ⚠" : ""}`);
        if (result.hardGateViolations) cell.style.color = "var(--bad)";
        row.appendChild(cell);
      }
      body.appendChild(row);
    }
    table.appendChild(body);
    host.appendChild(table);
  } catch (error) {
    host.className = "empty";
    host.textContent = error.message;
  }
}

function parseJsonField(id, fallback) {
  const text = $(id).value.trim();
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${id.replace("task-", "").replaceAll("-", " ")} is not valid JSON: ${error.message}`);
  }
}

function buildTaskFromForm() {
  const id = $("task-id").value.trim() || slugify($("task-title").value);
  const title = $("task-title").value.trim();
  if (!id || !title) throw new Error("Task id and title are required.");
  const turns = $("task-prompt").value
    .split(/\n\s*\n/)
    .map((content) => content.trim())
    .filter(Boolean)
    .map((content) => ({ content }));
  if (turns.length === 0) throw new Error("Add at least one turn.");
  const graders = [];
  const expected = $("task-expected").value.trim();
  if (expected) graders.push({ type: "text", op: "contains", value: expected });
  const graderJson = parseJsonField("task-graders-json", []);
  if (!Array.isArray(graderJson)) throw new Error("Graders JSON must be an array.");
  graders.push(...graderJson);
  const limits = {
    ...(Number($("task-max-turns").value) > 0 ? { maxTurns: Number($("task-max-turns").value) } : {}),
    ...(Number($("task-max-tools").value) >= 0 && $("task-max-tools").value !== "" ? { maxToolCalls: Number($("task-max-tools").value) } : {}),
    ...(Number($("task-max-tokens").value) > 0 ? { maxTotalTokens: Number($("task-max-tokens").value) } : {}),
    ...(Number($("task-max-latency").value) > 0 ? { maxLatencyMs: Number($("task-max-latency").value) } : {}),
    ...(Number($("task-max-cost").value) > 0 ? { maxCostUsd: Number($("task-max-cost").value) } : {}),
  };
  if (Object.keys(limits).length > 0) graders.push({ type: "transcript_limits", ...limits });
  if (graders.length === 0) throw new Error("Add an expected text or at least one grader.");
  const envKind = $("task-env").value;
  const envSeed = parseJsonField("task-env-seed", {});
  if (typeof envSeed !== "object" || Array.isArray(envSeed) || envSeed === null) throw new Error("Environment seed must be a JSON object.");
  const reference = parseJsonField("task-reference", {});
  const task = {
    id,
    title,
    ...( $("task-description").value.trim() ? { description: $("task-description").value.trim() } : {}),
    ...( $("task-tags").value.trim() ? { tags: $("task-tags").value.split(",").map((tag) => tag.trim()).filter(Boolean) } : {}),
    ...( $("task-polarity").value === "negative" ? { polarity: "negative" } : {}),
    turns,
    graders,
    ...(envKind !== "none" ? { environment: { kind: envKind, seed: envSeed } } : {}),
    ...( $("task-scoring").value !== "all" || $("task-threshold").value
      ? { scoring: { mode: $("task-scoring").value, ...( $("task-threshold").value ? { passThreshold: Number($("task-threshold").value) } : {}) } }
      : {}),
    ...(Object.keys(reference).length > 0
      ? { referenceSolution: reference }
      : expected ? { referenceSolution: { finalOutput: expected } } : {}),
  };
  return task;
}

function currentTaskFromEditor() {
  if (state.taskEditorTab === "json") {
    const parsed = parseJsonField("task-json", null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Task JSON must be an object.");
    return parsed;
  }
  return buildTaskFromForm();
}

function syncTaskJsonFromForm({ quiet = false } = {}) {
  try {
    $("task-json").value = JSON.stringify(buildTaskFromForm(), null, 2);
    state.taskJsonDirty = false;
  } catch (error) {
    if (!quiet) toast(error.message);
  }
}

function setTaskEditorTab(tab) {
  state.taskEditorTab = tab;
  $("task-form-panel").hidden = tab !== "form";
  $("task-json-panel").hidden = tab !== "json";
  for (const button of document.querySelectorAll("[data-task-editor]")) button.classList.toggle("active", button.dataset.taskEditor === tab);
  if (tab === "json" && !state.taskJsonDirty) syncTaskJsonFromForm({ quiet: true });
}

function updateTaskSelection() {
  const count = state.selectedTasks.size;
  $("task-selection-count").textContent = count === 0
    ? "No tasks selected."
    : `${count} task${count === 1 ? "" : "s"} selected.`;
  const hasTarget = Boolean($("launch-target").value);
  if (!hasTarget) {
    $("launch-run").textContent = "Connect agent";
  } else if (state.launchMode === "tasks") {
    $("launch-run").textContent = count === 0 ? "Select a task" : count === 1 ? "Run 1 task" : `Run ${count} tasks`;
  } else if (state.launchMode === "new") {
    $("launch-run").textContent = "Create and run";
  } else {
    $("launch-run").textContent = "Start run";
  }
  $("launch-run").disabled = !hasTarget || (state.launchMode === "tasks" && count === 0);
}

function filteredTasks() {
  const needle = state.taskSearch.trim().toLowerCase();
  return state.tasks.filter((task) =>
    !needle ||
    String(task.title).toLowerCase().includes(needle) ||
    String(task.id).toLowerCase().includes(needle) ||
    String(task.suiteTitle).toLowerCase().includes(needle) ||
    task.tags.some((tag) => String(tag).toLowerCase().includes(needle)) ||
    String(task.source ?? "").toLowerCase().includes(needle),
  );
}

function taskCheckbox(task) {
  const check = document.createElement("input");
  check.type = "checkbox";
  check.checked = state.selectedTasks.has(taskKey(task));
  check.addEventListener("click", (event) => event.stopPropagation());
  check.addEventListener("change", () => {
    if (check.checked) state.selectedTasks.set(taskKey(task), { suitePath: task.suitePath, taskId: task.id });
    else state.selectedTasks.delete(taskKey(task));
    check.closest("tr")?.classList.toggle("selected", check.checked);
    updateTaskSelection();
  });
  return check;
}

function renderTaskPicker() {
  const host = $("task-picker");
  if (!host) return;
  const scrollHost = host.closest(".task-table-wrap");
  if (scrollHost) scrollHost.scrollTop = 0;
  host.replaceChildren();
  const tasks = filteredTasks();
  for (const task of tasks) {
    const row = document.createElement("tr");
    row.className = "task-row";
    row.dataset.key = taskKey(task);
    if (state.selectedTasks.has(taskKey(task))) row.classList.add("selected");
    if (task.description) row.title = task.description;
    const checkCell = el("td", "task-check");
    const check = taskCheckbox(task);
    checkCell.appendChild(check);
    row.appendChild(checkCell);
    const name = el("td", "task-name");
    name.appendChild(el("strong", "", task.title || task.id));
    const tags = (task.tags ?? []).filter((tag) => tag !== "template");
    name.appendChild(el("small", "", `${task.id}${tags.length ? ` · ${tags.slice(0, 4).join(", ")}` : ""}`));
    row.appendChild(name);
    const source = el("td", "task-source");
    const sourceLabel = task.source === "template" ? "Template" : task.source === "imported" ? "Imported" : task.source === "manual" ? "Manual" : "Suite";
    source.appendChild(el("span", `source-badge ${task.source ?? "suite"}`, sourceLabel));
    source.appendChild(el("small", "", task.suiteTitle || task.suiteId || ""));
    row.appendChild(source);
    row.appendChild(el("td", "num", String(task.turns ?? 0)));
    row.appendChild(el("td", "", task.environment && task.environment !== "none" ? task.environment : "—"));
    const graders = el("td", "task-graders");
    for (const grader of task.graders ?? []) graders.appendChild(el("span", "grader-chip", grader));
    if ((task.graders ?? []).length === 0) graders.textContent = "—";
    row.appendChild(graders);
    row.addEventListener("click", (event) => {
      if (event.target.closest("input")) return;
      check.checked = !check.checked;
      check.dispatchEvent(new Event("change"));
    });
    host.appendChild(row);
  }
  if (tasks.length === 0) {
    const row = document.createElement("tr");
    const cell = el("td", "empty", "No tasks match that filter.");
    cell.colSpan = 6;
    row.appendChild(cell);
    host.appendChild(row);
  }
  updateTaskSelection();
}

function renderImportStatus(message, isError = false) {
  const status = $("task-import-status");
  status.hidden = !message;
  status.textContent = message || "";
  status.classList.toggle("error", isError);
}

async function importTaskFiles(files) {
  const selected = [...files];
  if (selected.length === 0) return;
  renderImportStatus(`Importing ${selected.length} file${selected.length === 1 ? "" : "s"}…`);
  try {
    const payload = await Promise.all(selected.map(async (file) => ({
      name: file.name,
      content: await file.text(),
    })));
    const result = await api("/api/tasks/import", { method: "POST", body: { files: payload } });
    const imported = result.imported ?? [];
    await loadStatic();
    for (const item of imported) {
      for (const taskId of item.taskIds ?? []) {
        state.selectedTasks.set(`${item.path}::${taskId}`, { suitePath: item.path, taskId });
      }
    }
    renderTaskPicker();
    const first = imported[0];
    const firstTaskId = first?.taskIds?.[0];
    if (first && firstTaskId) {
      const row = [...document.querySelectorAll("#task-picker tr.task-row")]
        .find((item) => item.dataset.key === `${first.path}::${firstTaskId}`);
      row?.scrollIntoView({ block: "nearest" });
    }
    const taskCount = imported.reduce((total, item) => total + (item.taskIds?.length ?? 0), 0);
    renderImportStatus(`Imported ${taskCount} task${taskCount === 1 ? "" : "s"} from ${imported.length} file${imported.length === 1 ? "" : "s"}.`);
    toast(`Imported ${taskCount} task${taskCount === 1 ? "" : "s"}.`);
  } catch (error) {
    renderImportStatus(error.message, true);
    toast(error.message);
  } finally {
    $("task-file-input").value = "";
  }
}

function setLaunchMode(mode) {
  state.launchMode = mode;
  for (const tab of document.querySelectorAll(".source-tab")) tab.classList.toggle("active", tab.dataset.source === mode);
  $("suite-source").hidden = mode !== "suite";
  $("tasks-source").hidden = mode !== "tasks";
  $("new-source").hidden = mode !== "new";
  $("launch-validate").disabled = mode !== "suite";
  $("launch-intro-copy").textContent = mode === "tasks"
    ? "Pick one or many task files. Templates, imported files, and suite tasks run the same way."
    : mode === "new"
      ? "Manual fallback: write a task in the Form or paste JSON. It is written to suites/tasks/ and run immediately."
      : "A suite is a versioned set of tasks and graders. Choose one, pick a target, and run k trials.";
  updateTaskSelection();
}

function renderLaunch() {
  const { query } = parseRoute();
  populateSelects();
  const requestedSuite = query.get("suite");
  if (requestedSuite) {
    if (![...$("launch-suite").options].some((option) => option.value === requestedSuite)) {
      option($("launch-suite"), requestedSuite, `Generated task run · ${requestedSuite.split("/").pop()}`);
    }
    $("launch-suite").value = requestedSuite;
  }
  const requestedTarget = query.get("target");
  const requestedConnection = query.get("connection");
  const requestedAgent = query.get("agent");
  const requestedValue = requestedConnection && requestedAgent ? `${requestedConnection}::${requestedAgent}` : requestedTarget;
  if (requestedValue && [...$("launch-target").options].some((item) => item.value === requestedValue)) {
    $("launch-target").value = requestedValue;
  }
  updateTargetHint();
  const mode = query.get("mode");
  const defaultMode = requestedSuite ? "suite" : "tasks";
  setLaunchMode(mode === "suite" ? "suite" : mode === "new" || mode === "single" ? "new" : defaultMode);
  $("launch-log").hidden = true;
  renderTaskPicker();
}

function slugify(value) {
  return value.toLowerCase().trim().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

async function submitLaunch(event) {
  event.preventDefault();
  const agent = selectedAgent();
  if (!agent) { toast("Connect an agent server and choose an agent."); return; }
  let suite = $("launch-suite").value;
  try {
    const base = {
      connectionId: agent.connectionId,
      agentId: agent.id,
      trials: Number($("launch-trials").value) || 1,
      concurrency: Number($("launch-concurrency").value) || 4,
      tags: $("launch-tags").value.split(",").map((item) => item.trim()).filter(Boolean),
    };
    let payload;
    if (state.launchMode === "tasks") {
      const taskSelections = [...state.selectedTasks.values()];
      if (taskSelections.length === 0) { toast("Select at least one task."); return; }
      payload = { ...base, taskSelections };
    } else if (state.launchMode === "new") {
      const task = currentTaskFromEditor();
      const created = await api("/api/tasks", {
        method: "POST",
        body: { task, tags: ["single-task"] },
      });
      suite = created.path;
      await loadStatic();
      payload = { ...base, suite };
    } else {
      payload = { ...base, suite };
    }
    const run = await startRun(payload);
    toast(`Run ${run.id.slice(0, 8)} started.`);
    navigate("/runs");
  } catch (error) {
    $("launch-log").hidden = false;
    $("launch-log").textContent = error.message;
  }
}

async function validateCurrentSuite() {
  const suite = $("launch-suite").value;
  if (!suite) return;
  $("launch-log").hidden = false;
  $("launch-log").textContent = "Validating…";
  try {
    const result = await api("/api/validate", { method: "POST", body: { suite } });
    $("launch-log").textContent = result.output || `exit ${result.code}`;
    toast(result.code === 0 ? "Suite valid." : "Suite validation failed.");
  } catch (error) {
    $("launch-log").textContent = error.message;
  }
}

function renderTasks() {
  const body = $("tasks-list");
  body.replaceChildren();
  for (const suite of state.suites) {
    const row = document.createElement("tr");
    row.appendChild(el("td", "row-title", suite.title || suite.id || suite.path));
    row.appendChild(el("td", "", suite.suiteKind || "—"));
    row.appendChild(el("td", "", String(suite.taskCount ?? "—")));
    row.appendChild(el("td", "", (suite.tags || []).join(", ") || "—"));
    row.appendChild(el("td", "row-sub", suite.path));
    const actions = document.createElement("td");
    const group = el("div", "row-actions");
    const run = el("a", "button secondary", "Run");
    run.href = `#/launch?suite=${encodeURIComponent(suite.path)}`;
    group.appendChild(run);
    const validate = el("button", "button secondary", "Validate");
    validate.type = "button";
    validate.addEventListener("click", async () => {
      try {
        const result = await api("/api/validate", { method: "POST", body: { suite: suite.path } });
        toast(result.code === 0 ? "Suite valid." : "Suite validation failed.");
      } catch (error) {
        toast(error.message);
      }
    });
    group.appendChild(validate);
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
}

function renderAgents() {
  const body = $("agents-list");
  if (!body) return;
  body.replaceChildren();
  for (const agent of state.agents) {
    const row = document.createElement("tr");
    row.appendChild(el("td", "row-title", agent.name));
    row.appendChild(el("td", "row-sub", `${agent.connectionLabel} · ${agent.connectionId.slice(0, 8)}`));
    row.appendChild(el("td", "", agent.latestVersion !== undefined ? `v${agent.latestVersion}` : "—"));
    row.appendChild(el("td", "", agent.deploymentId ? "deployed" : "not deployed"));
    row.appendChild(el("td", "row-sub", agent.model || "—"));
    const actions = el("td");
    const group = el("div", "row-actions");
    const use = el("a", "button secondary", "Use in Launch");
    use.href = `#/launch?connection=${encodeURIComponent(agent.connectionId)}&agent=${encodeURIComponent(agent.id)}`;
    group.appendChild(use);
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
  $("agents-empty").hidden = state.agents.length > 0;

  const connections = $("connection-list");
  connections.replaceChildren();
  for (const connection of state.connections) {
    const row = document.createElement("tr");
    row.appendChild(el("td", "row-title", connection.label));
    row.appendChild(el("td", "row-sub", connection.baseUrl));
    row.appendChild(el("td", "", connection.tenantId || "unknown"));
    row.appendChild(el("td", "", connection.authType === "oauth" ? "OAuth" : "API key"));
    const actions = el("td");
    const group = el("div", "row-actions");
    const disconnect = el("button", "button secondary", "Disconnect");
    disconnect.type = "button";
    disconnect.addEventListener("click", async () => {
      try {
        await api(`/api/connections/${encodeURIComponent(connection.id)}`, { method: "DELETE" });
        toast("Connection removed.");
        await loadStatic();
      } catch (error) {
        toast(error.message);
      }
    });
    group.appendChild(disconnect);
    actions.appendChild(group);
    row.appendChild(actions);
    connections.appendChild(row);
  }
  if (state.connections.length === 0) {
    const row = document.createElement("tr");
    const cell = el("td", "empty", "No agent server connections.");
    cell.colSpan = 5;
    row.appendChild(cell);
    connections.appendChild(row);
  }
  $("agents-refresh").disabled = state.connections.length === 0;
}

function renderProfiles() {
  const body = $("profiles-list");
  if (!body) return;
  body.replaceChildren();
  for (const profile of state.profiles) {
    const row = document.createElement("tr");
    row.appendChild(el("td", "row-title", profile.error ? profile.path : profile.title));
    row.appendChild(el("td", "row-sub", profile.error ? profile.error : profile.agent));
    row.appendChild(el("td", "row-sub", profile.error ? "—" : profile.model));
    const actions = el("td");
    const group = el("div", "row-actions");
    if (!profile.error) {
      const select = document.createElement("select");
      select.className = "inline-select";
      for (const connection of state.connections) option(select, connection.id, connection.label);
      group.appendChild(select);
      const apply = el("button", "button secondary", "Apply");
      apply.type = "button";
      apply.disabled = state.connections.length === 0;
      apply.addEventListener("click", async () => {
        apply.disabled = true;
        apply.textContent = "Applying…";
        try {
          const result = await api("/api/profiles/apply", {
            method: "POST",
            body: { profile: profile.path, connectionId: select.value },
          });
          toast(`Applied ${result.profileId} → v${result.version}.`);
          await loadStatic();
        } catch (error) {
          apply.disabled = false;
          apply.textContent = "Apply";
          toast(error.message);
        }
      });
      group.appendChild(apply);
    }
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
  $("profiles-empty").hidden = state.profiles.length > 0;
  $("profiles-refresh").disabled = false;
}

function renderRuntimes() {
  const body = $("runtime-list");
  if (!body) return;
  body.replaceChildren();
  for (const runtime of state.runtimes) {
    const row = document.createElement("tr");
    row.appendChild(el("td", "row-title", runtime.id));
    row.appendChild(el("td", "", runtime.profile));
    row.appendChild(el("td", "", runtime.status));
    row.appendChild(el("td", "row-sub", runtime.baseUrl));
    const actions = el("td");
    const group = el("div", "row-actions");
    if (runtime.status === "ready") {
      const use = el("a", "button secondary", "Agents");
      use.href = "#/agents";
      group.appendChild(use);
    }
    if (runtime.status !== "stopped") {
      const stop = el("button", "button secondary", "Stop");
      stop.type = "button";
      stop.addEventListener("click", async () => {
        stop.disabled = true;
        stop.textContent = "Stopping…";
        try {
          await api(`/api/runtimes/${encodeURIComponent(runtime.id)}/stop`, { method: "POST" });
          await loadStatic();
        } catch (error) {
          toast(error.message);
          stop.disabled = false;
          stop.textContent = "Stop";
        }
      });
      group.appendChild(stop);
    }
    const logs = el("button", "button secondary", "Logs");
    logs.type = "button";
    logs.addEventListener("click", async () => {
      try {
        const result = await api(`/api/runtimes/${encodeURIComponent(runtime.id)}/logs`);
        const pre = $("runtime-logs");
        pre.hidden = false;
        pre.textContent = result.logs || "(no logs)";
      } catch (error) {
        toast(error.message);
      }
    });
    group.appendChild(logs);
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
  if (state.runtimes.length === 0) {
    const row = document.createElement("tr");
    const cell = el("td", "empty", "No managed runtimes.");
    cell.colSpan = 5;
    row.appendChild(cell);
    body.appendChild(row);
  }
}

function renderTargets() {
  const body = $("targets-list");
  body.replaceChildren();
  for (const target of state.targets) {
    const row = document.createElement("tr");
    const title = el("td", "row-title");
    title.appendChild(document.createTextNode(target.title || target.id || target.path));
    if (target.internal) title.appendChild(el("small", "target-kind", "internal validation"));
    else if (target.example) title.appendChild(el("small", "target-kind", "example config"));
    row.appendChild(title);
    row.appendChild(el("td", "", target.adapter || "—"));
    row.appendChild(el("td", "row-sub", target.path));
    const healthCell = el("td", "", target.error ? "invalid" : "unknown");
    if (target.error) healthCell.style.color = "var(--bad)";
    row.appendChild(healthCell);
    const actions = document.createElement("td");
    const group = el("div", "row-actions");
    const health = el("button", "button secondary", "Health");
    health.type = "button";
    health.addEventListener("click", async () => {
      healthCell.textContent = "checking…";
      try {
        const result = await api(`/api/health?target=${encodeURIComponent(target.path)}`);
        healthCell.textContent = result.code === 0 ? "ok" : "failed";
        healthCell.style.color = result.code === 0 ? "var(--good)" : "var(--bad)";
        $("health-log").textContent = result.output || `exit ${result.code}`;
      } catch (error) {
        healthCell.textContent = "failed";
        healthCell.style.color = "var(--bad)";
        $("health-log").textContent = error.message;
      }
    });
    group.appendChild(health);
    if (!target.internal && !target.example) {
      const run = el("a", "button secondary", "Run");
      run.href = `#/launch?target=${encodeURIComponent(target.path)}`;
      group.appendChild(run);
    }
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
}

function renderTrialList() {
  const host = $("trial-list");
  host.replaceChildren();
  const trials = state.trialFilter === "failed" ? state.trials.filter((trial) => !trial.passed) : state.trials;
  for (const trial of trials) {
    const metrics = trial.execution?.metrics || {};
    const button = el("button", `trial-item${trial.passed ? "" : " fail"}${state.activeTrial === trial.trialId ? " active" : ""}`,
      `${trial.taskId} #${trial.trial} · ${trial.passed ? "pass" : "fail"} · ${metrics.latencyMs ?? 0}ms · ${metrics.modelCalls ?? metrics.turns ?? 0} model · ${metrics.toolCalls ?? 0} tools`);
    button.type = "button";
    button.addEventListener("click", () => {
      state.activeTrial = trial.trialId;
      renderTrialList();
      renderTrialDetail(trial);
    });
    host.appendChild(button);
  }
  if (trials.length === 0) host.appendChild(el("p", "empty", "No trials in this view."));
}

function renderTrialDetail(trial) {
  const host = $("trial-detail");
  host.replaceChildren();
  const execution = trial.execution || {};
  const metrics = execution.metrics || {};
  host.appendChild(el("h3", "", `${trial.taskTitle} · trial ${trial.trial} · ${trial.status}`));

  const chips = el("div", "metric-chips");
  for (const [label, value] of [
    ["Time", `${metrics.latencyMs ?? 0}ms`],
    ["Model calls", String(metrics.modelCalls ?? metrics.turns ?? 0)],
    ["Tool calls", String(metrics.toolCalls ?? 0)],
    ["Tokens", String(metrics.totalTokens ?? 0)],
    ["Cost", money(metrics.costUsd ?? 0)],
  ]) {
    const chip = el("div", "metric-chip");
    chip.append(el("span", "", label), el("strong", "", value));
    chips.appendChild(chip);
  }
  host.appendChild(chips);

  if (execution.error) {
    host.appendChild(el("p", "trial-error", execution.error));
  }

  const trajectory = execution.trajectory?.length
    ? execution.trajectory
    : [
        ...(execution.transcript || []).map((message) => ({ type: "message", role: message.role, content: message.content })),
        ...(execution.toolCalls || []).map((call) => ({ type: "tool_call", name: call.name, callId: call.id, arguments: call.arguments, result: call.result, status: call.status })),
        ...(execution.approvals || []).map((approval) => ({ type: "approval", name: approval.toolName, status: approval.decision, arguments: approval.arguments })),
      ];

  host.appendChild(el("h4", "", "Trajectory"));
  const steps = el("div", "trajectory");
  for (const step of trajectory) {
    const row = el("div", `trajectory-step ${step.type}`);
    const head = el("div", "trajectory-head");
    head.appendChild(el("span", "trajectory-kind", step.type === "tool_call" ? "tool" : step.type === "model_call" ? "model" : step.type));
    if (step.role) head.appendChild(el("span", "trajectory-role", step.role));
    if (step.name) head.appendChild(el("span", "trajectory-name", step.name));
    if (step.status) head.appendChild(el("span", "trajectory-status", step.status));
    row.appendChild(head);
    if (step.content) row.appendChild(el("div", "trajectory-content", step.content));
    if (step.arguments && Object.keys(step.arguments).length) {
      row.appendChild(el("pre", "trajectory-json", JSON.stringify(step.arguments, null, 2)));
    }
    if (step.result !== undefined) {
      row.appendChild(el("pre", "trajectory-json", JSON.stringify(step.result, null, 2)));
    }
    steps.appendChild(row);
  }
  host.appendChild(steps);

  if ((trial.grades || []).length) {
    host.appendChild(el("h4", "", "Graders"));
    for (const grade of trial.grades || []) {
      const row = el("div", "grade");
      row.appendChild(el("span", `grade-status ${grade.status}`, grade.status));
      row.appendChild(el("span", "", `${grade.label}: ${grade.message}`));
      host.appendChild(row);
    }
  }

  const files = execution.environmentOutcome?.state?.files;
  if (files && typeof files === "object") {
    host.appendChild(el("h4", "", "Output files"));
    for (const [path, content] of Object.entries(files)) {
      const details = document.createElement("details");
      details.className = "output-file";
      details.appendChild(el("summary", "", path));
      details.appendChild(el("pre", "code", String(content)));
      host.appendChild(details);
    }
  }

  if (execution.environmentOutcome) {
    const details = document.createElement("details");
    details.className = "output-file";
    details.appendChild(el("summary", "", "Environment outcome"));
    details.appendChild(el("pre", "code", JSON.stringify(execution.environmentOutcome, null, 2)));
    host.appendChild(details);
  }
}

function renderRunSummary() {
  const detail = state.detail;
  const summary = detail.summary;
  const cards = $("summary-cards");
  cards.replaceChildren();
  const metrics = [
    ["pass@1", percent(summary.passAt1)],
    ["Time p50", `${summary.latencyP50Ms}ms`],
    ["Model calls", String(summary.modelCalls ?? 0)],
    ["Tool calls", String(summary.toolCalls ?? 0)],
    ["Tokens", String(summary.totalTokens ?? 0)],
    ["Cost", money(summary.costUsd)],
  ];
  for (const [label, value] of metrics) {
    const card = el("div", "metric-card");
    card.append(el("span", "", label), el("strong", "", value));
    cards.appendChild(card);
  }
  const body = $("task-summary");
  body.replaceChildren();
  for (const task of summary.tasks) {
    const row = document.createElement("tr");
    for (const value of [
      task.title,
      `${task.passed}/${task.attempts}`,
      percent(task.passAtK),
      percent(task.passPowerK),
      String(task.hardGateViolations),
      `${task.latencyP50Ms}ms`,
      String(task.toolCalls ?? 0),
      String(task.modelCalls ?? 0),
      money(task.costUsd),
    ]) row.appendChild(el("td", "", value));
    body.appendChild(row);
  }
}

function setRunTab(tab) {
  state.runTab = tab;
  for (const button of document.querySelectorAll("[data-run-tab]")) button.classList.toggle("active", button.dataset.runTab === tab);
  for (const panel of document.querySelectorAll("[data-run-panel]")) panel.hidden = panel.dataset.runPanel !== tab;
}

async function openRunDetail(bundle) {
  state.detailBundle = bundle;
  state.runTab = "summary";
  $("run-breadcrumb").textContent = bundle;
  $("run-title").textContent = "Loading…";
  try {
    const detail = await api(`/api/results/${encodeURIComponent(bundle)}`);
    state.detail = detail;
    state.trials = detail.trials || [];
    state.activeTrial = null;
    state.trialFilter = "all";
    $("run-kicker").textContent = `Run · ${detail.summary.status}`;
    $("run-title").textContent = detail.manifest.suite.title || detail.summary.suiteId;
    $("run-sub").textContent = `${detail.summary.targetId} · ${detail.summary.runId} · ${formatTime(detail.summary.completedAt)}`;
    $("run-rerun").disabled = !canRerun(detail.manifest.source, detail.manifest.runtime);
    $("run-rerun").onclick = () => rerunBundle({ source: detail.manifest.source, runtime: detail.manifest.runtime });
    $("run-compare").onclick = () => {
      state.selected = new Set([bundle]);
      navigate("/runs");
      toast("Select another run and choose Compare.");
    };
    $("run-delete").onclick = () => void deleteBundle(bundle);
    renderRunSummary();
    renderTrialList();
    $("trial-detail").replaceChildren(el("p", "empty", "Select a trial."));
    $("run-manifest").textContent = JSON.stringify(detail.manifest, null, 2);
    $("run-suite").textContent = JSON.stringify(detail.suite, null, 2);
    const artifacts = $("artifact-list");
    artifacts.replaceChildren();
    for (const file of detail.files || []) {
      const row = document.createElement("tr");
      row.appendChild(el("td", "row-sub", file.path));
      row.appendChild(el("td", "", `${Math.ceil(file.size / 1024)} KB`));
      const linkCell = document.createElement("td");
      const link = el("a", "button secondary", "Download");
      link.href = `/api/results/${encodeURIComponent(bundle)}/file?path=${encodeURIComponent(file.path)}`;
      linkCell.appendChild(link);
      row.appendChild(linkCell);
      artifacts.appendChild(row);
    }
    setRunTab("summary");
    for (const button of document.querySelectorAll("[data-run-tab]")) {
      button.onclick = () => setRunTab(button.dataset.runTab);
    }
    $("trial-filter-all").onclick = () => {
      state.trialFilter = "all";
      $("trial-filter-all").classList.add("active");
      $("trial-filter-failed").classList.remove("active");
      renderTrialList();
    };
    $("trial-filter-failed").onclick = () => {
      state.trialFilter = "failed";
      $("trial-filter-failed").classList.add("active");
      $("trial-filter-all").classList.remove("active");
      renderTrialList();
    };
  } catch (error) {
    $("run-title").textContent = "Run not found";
    $("run-sub").textContent = error.message;
  }
}

async function route() {
  const { segments, query } = parseRoute();
  const root = segments[0] || "runs";
  if (root === "runs" && segments[1]) {
    showView("run");
    await openRunDetail(decodeURIComponent(segments[1]));
    return;
  }
  if (root === "runs") {
    showView("runs");
    await loadResults();
    return;
  }
  if (root === "launch") {
    showView("launch");
    await loadStatic();
    renderLaunch();
    return;
  }
  if (root === "agents") {
    showView("agents");
    await loadStatic();
    renderAgents();
    return;
  }
  if (root === "tasks") {
    showView("tasks");
    await loadStatic();
    renderTasks();
    return;
  }
  if (root === "targets") {
    showView("targets");
    await loadStatic();
    renderTargets();
    return;
  }
  if (root === "compare") {
    showView("compare");
    await loadStatic();
    await renderCompare();
    return;
  }
  showView("not-found");
}

function bind() {
  applyTheme(savedTheme() === "dark" ? "dark" : "light");
  $("theme-toggle").addEventListener("click", toggleTheme);
  $("refresh-runs").addEventListener("click", () => void loadResults());
  $("compare-selected").addEventListener("click", compareSelected);
  $("clear-selection").addEventListener("click", () => {
    state.selected.clear();
    renderRuns();
  });
  $("active-run-stop").addEventListener("click", stopActiveRun);
  $("launch-form").addEventListener("submit", submitLaunch);
  $("launch-validate").addEventListener("click", validateCurrentSuite);
  $("launch-target").addEventListener("change", () => {
    updateTargetHint();
    updateTaskSelection();
  });
  $("connection-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const status = $("connection-status");
    status.hidden = false;
    status.classList.remove("warn");
    status.textContent = "Connecting…";
    try {
      const result = await api("/api/connections", {
        method: "POST",
        body: {
          baseUrl: $("connection-url").value.trim(),
          apiKey: $("connection-key").value.trim(),
          label: $("connection-label").value.trim(),
        },
      });
      $("connection-key").value = "";
      await loadStatic();
      status.textContent = `Connected · ${result.agents.length} agent${result.agents.length === 1 ? "" : "s"}`;
      toast(`Connected to ${result.connection.label}.`);
    } catch (error) {
      status.textContent = error.message;
      status.classList.add("warn");
    }
  });
  $("connection-local").addEventListener("click", async () => {
    const status = $("connection-status");
    status.hidden = false;
    status.classList.remove("warn");
    status.textContent = "Connecting to the local agent server…";
    try {
      const result = await api("/api/connections/local", {
        method: "POST",
        body: {
          baseUrl: $("connection-url").value.trim(),
          label: $("connection-label").value.trim(),
        },
      });
      await loadStatic();
      status.textContent = `Connected · ${result.agents.length} agent${result.agents.length === 1 ? "" : "s"}`;
      toast(`Connected to ${result.connection.label}.`);
    } catch (error) {
      status.textContent = error.message;
      status.classList.add("warn");
    }
  });
  $("connection-oauth").addEventListener("click", async () => {
    const status = $("connection-status");
    status.hidden = false;
    status.classList.remove("warn");
    status.textContent = "Starting browser authorization…";
    try {
      const started = await api("/api/connections/oauth/start", {
        method: "POST",
        body: {
          baseUrl: $("connection-url").value.trim(),
          label: $("connection-label").value.trim(),
        },
      });
      const windowRef = window.open(started.authUrl, "_blank", "noopener,noreferrer");
      status.replaceChildren(document.createTextNode("Waiting for authorization… "));
      const link = el("a", "", "Open authorization page");
      link.href = started.authUrl;
      link.target = "_blank";
      link.rel = "noreferrer";
      status.appendChild(link);
      if (!windowRef) status.appendChild(document.createTextNode(" (popup blocked)"));
      const timer = setInterval(async () => {
        try {
          const result = await api(`/api/connections/oauth/status?session=${encodeURIComponent(started.sessionId)}`);
          if (result.status === "ready") {
            clearInterval(timer);
            status.textContent = "Connected.";
            await loadStatic();
            toast(`Connected to ${result.connection.label}.`);
          } else if (result.status === "error") {
            clearInterval(timer);
            status.textContent = result.error;
            status.classList.add("warn");
          }
        } catch (error) {
          clearInterval(timer);
          status.textContent = error.message;
          status.classList.add("warn");
        }
      }, 1000);
    } catch (error) {
      status.textContent = error.message;
      status.classList.add("warn");
    }
  });
  $("agents-refresh").addEventListener("click", async () => {
    try {
      await loadStatic();
      toast("Agents refreshed.");
    } catch (error) {
      toast(error.message);
    }
  });
  $("runtime-start").addEventListener("click", async () => {
    const button = $("runtime-start");
    button.disabled = true;
    button.textContent = "Starting…";
    try {
      const result = await api("/api/runtimes/start", {
        method: "POST",
        body: { profile: $("runtime-profile").value },
      });
      toast(`Runtime ${result.runtime.id} ready.`);
      await loadStatic();
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
      button.textContent = "Start stack";
    }
  });
  $("runtime-refresh").addEventListener("click", async () => {
    try {
      await loadStatic();
      toast("Runtimes refreshed.");
    } catch (error) {
      toast(error.message);
    }
  });
  $("profiles-refresh").addEventListener("click", async () => {
    try {
      await loadStatic();
      toast("Agent profiles refreshed.");
    } catch (error) {
      toast(error.message);
    }
  });
  for (const tab of document.querySelectorAll(".source-tab")) {
    tab.addEventListener("click", () => setLaunchMode(tab.dataset.source));
  }
  for (const tab of document.querySelectorAll("[data-task-editor]")) {
    tab.addEventListener("click", () => setTaskEditorTab(tab.dataset.taskEditor));
  }
  $("task-json").addEventListener("input", () => { state.taskJsonDirty = true; });
  $("task-json-sync").addEventListener("click", () => syncTaskJsonFromForm());
  $("task-search").addEventListener("input", (event) => {
    state.taskSearch = event.target.value;
    renderTaskPicker();
  });
  $("task-select-all").addEventListener("click", () => {
    for (const task of filteredTasks()) {
      state.selectedTasks.set(taskKey(task), { suitePath: task.suitePath, taskId: task.id });
    }
    renderTaskPicker();
  });
  $("task-clear").addEventListener("click", () => {
    state.selectedTasks.clear();
    renderTaskPicker();
  });
  $("task-import").addEventListener("click", () => $("task-file-input").click());
  $("task-file-input").addEventListener("change", (event) => void importTaskFiles(event.target.files ?? []));
  $("task-title").addEventListener("input", () => {
    if (!$("task-id").value.trim()) $("task-id").placeholder = slugify($("task-title").value) || "task-id";
  });
  window.addEventListener("hashchange", () => { void route(); });
}

bind();
void route().catch((error) => toast(error.message));
