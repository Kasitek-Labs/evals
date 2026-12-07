const state = {
  suites: [],
  targets: [],
  results: [],
  selected: new Set(),
  activeRun: null,
  pollTimer: null,
  detail: null,
  trials: [],
  filter: "all",
  activeTrial: null,
};

const $ = (id) => document.getElementById(id);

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

function setLog(text) {
  $("log").textContent = text;
  $("log").scrollTop = $("log").scrollHeight;
}

function appendLog(text) {
  $("log").textContent += `${$("log").textContent.endsWith("\n") ? "" : "\n"}${text}`;
  $("log").scrollTop = $("log").scrollHeight;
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
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function setRunStatus(status) {
  const element = $("run-status");
  element.textContent = status || "idle";
  element.className = `status ${status || "idle"}`;
  $("stop").disabled = status !== "running";
  $("start").disabled = status === "running";
}

function option(select, value, label) {
  const item = document.createElement("option");
  item.value = value;
  item.textContent = label;
  select.appendChild(item);
}

function renderSelects() {
  const suite = $("suite");
  const target = $("target");
  const suiteValue = suite.value;
  const targetValue = target.value;
  suite.replaceChildren();
  target.replaceChildren();
  for (const item of state.suites) {
    if (item.error) continue;
    option(suite, item.path, `${item.title || item.id} (${item.taskCount} tasks)`);
  }
  for (const item of state.targets) {
    if (item.error) continue;
    option(target, item.path, `${item.title || item.id} · ${item.adapter}`);
  }
  if ([...suite.options].some((item) => item.value === suiteValue)) suite.value = suiteValue;
  else {
    const preferred = state.suites.find((item) => item.id === "smoke" || item.path.includes("/smoke/"));
    if (preferred && !preferred.error) suite.value = preferred.path;
  }
  if ([...target.options].some((item) => item.value === targetValue)) target.value = targetValue;
  else {
    const preferred = state.targets.find((item) => item.adapter === "fixture");
    if (preferred && !preferred.error) target.value = preferred.path;
  }
}

function renderResults() {
  const host = $("results");
  host.replaceChildren();
  if (state.results.length === 0) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 11;
    cell.className = "empty";
    cell.textContent = "No results yet.";
    row.appendChild(cell);
    host.appendChild(row);
    return;
  }
  for (const item of state.results) {
    const summary = item.summary;
    const row = document.createElement("tr");
    row.dataset.bundle = item.bundle;

    const selectCell = document.createElement("td");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = state.selected.has(item.bundle);
    check.addEventListener("click", (event) => event.stopPropagation());
    check.addEventListener("change", () => {
      if (check.checked) state.selected.add(item.bundle);
      else state.selected.delete(item.bundle);
      $("compare-button").disabled = state.selected.size < 2;
    });
    selectCell.appendChild(check);

    const cells = [
      selectCell,
      formatTime(summary.completedAt),
      summary.targetId,
      summary.suiteId,
      `${summary.totalTasks} / ${summary.totalTrials}`,
      percent(summary.passAt1),
      percent(summary.passAtK),
      percent(summary.passPowerK),
      String(summary.hardGateViolations),
      `${summary.latencyP50Ms}ms`,
      money(summary.costPerPassedTask),
    ];
    for (const value of cells) {
      if (value instanceof HTMLElement) row.appendChild(value);
      else {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.appendChild(cell);
      }
    }
    row.addEventListener("click", () => void openInspector(item.bundle));
    host.appendChild(row);
  }
}

function renderCompare(comparison) {
  const host = $("compare-body");
  host.replaceChildren();
  host.classList.remove("empty");
  const table = document.createElement("table");
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Task", ...comparison.runs.map((run) => run.targetId)]) {
    const th = document.createElement("th");
    th.textContent = label;
    headRow.appendChild(th);
  }
  head.appendChild(headRow);
  table.appendChild(head);
  const body = document.createElement("tbody");
  for (const task of comparison.tasks) {
    const row = document.createElement("tr");
    const name = document.createElement("td");
    name.textContent = task.title;
    row.appendChild(name);
    for (const result of task.results) {
      const cell = document.createElement("td");
      cell.textContent = `${result.passed}/${result.attempts}${result.hardGateViolations ? " ⚠" : ""}`;
      row.appendChild(cell);
    }
    body.appendChild(row);
  }
  table.appendChild(body);
  host.appendChild(table);
  $("compare-status").textContent = `${comparison.runs.length} runs compared`;
}

async function loadResults() {
  const payload = await api("/api/results");
  state.results = payload.results || [];
  renderResults();
}

async function loadStatic() {
  const [suites, targets] = await Promise.all([api("/api/suites"), api("/api/targets")]);
  state.suites = suites.suites || [];
  state.targets = targets.targets || [];
  renderSelects();
  renderHealthButtons();
}

function renderHealthButtons() {
  const host = $("health-buttons");
  host.replaceChildren();
  for (const target of state.targets) {
    if (target.error) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.textContent = target.title || target.id;
    button.addEventListener("click", () => void checkHealth(target));
    host.appendChild(button);
  }
}

async function checkHealth(target) {
  const log = $("health-log");
  log.textContent = `Checking ${target.title || target.id}…`;
  try {
    const payload = await api(`/api/health?target=${encodeURIComponent(target.path)}`);
    log.textContent = payload.output || `exit ${payload.code}`;
  } catch (error) {
    log.textContent = error.message;
  }
}

function startPolling(runId) {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.activeRun = runId;
  const tick = async () => {
    try {
      const run = await api(`/api/runs/${runId}`);
      setLog(run.log || "Running…");
      setRunStatus(run.status);
      if (run.summary) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        setRunStatus(run.status);
        await loadResults();
      } else if (run.status === "failed" || run.status === "cancelled") {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
    } catch (error) {
      setLog(error.message);
    }
  };
  void tick();
  state.pollTimer = setInterval(tick, 600);
}

async function startRun(event) {
  event?.preventDefault();
  const suite = $("suite").value;
  const target = $("target").value;
  if (!suite || !target) return;
  const tags = $("tags").value.split(",").map((item) => item.trim()).filter(Boolean);
  try {
    setRunStatus("running");
    setLog("Starting run…");
    const payload = await api("/api/runs", {
      method: "POST",
      body: {
        suite,
        target,
        trials: Number($("trials").value) || 1,
        concurrency: Number($("concurrency").value) || 4,
        tags,
      },
    });
    startPolling(payload.id);
  } catch (error) {
    setRunStatus("failed");
    setLog(error.message);
  }
}

async function stopRun() {
  if (!state.activeRun) return;
  try {
    await api(`/api/runs/${state.activeRun}/stop`, { method: "POST" });
  } catch (error) {
    appendLog(error.message);
  }
}

async function validateSuite() {
  const suite = $("suite").value;
  if (!suite) return;
  try {
    setLog("Validating suite…");
    const payload = await api("/api/validate", { method: "POST", body: { suite } });
    setLog(payload.output || `exit ${payload.code}`);
  } catch (error) {
    setLog(error.message);
  }
}

async function compareSelected() {
  if (state.selected.size < 2) return;
  try {
    const payload = await api("/api/compare", {
      method: "POST",
      body: { bundles: [...state.selected] },
    });
    renderCompare(payload.data);
  } catch (error) {
    $("compare-body").textContent = error.message;
  }
}

function renderTrialList() {
  const host = $("trial-list");
  host.replaceChildren();
  const trials = state.filter === "failed" ? state.trials.filter((trial) => !trial.passed) : state.trials;
  for (const trial of trials) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `trial-item${trial.passed ? "" : " fail"}${state.activeTrial === trial.trialId ? " active" : ""}`;
    button.textContent = `${trial.taskId} #${trial.trial} · ${trial.passed ? "pass" : "fail"} · ${Math.round((trial.score || 0) * 100)}%`;
    button.addEventListener("click", () => {
      state.activeTrial = trial.trialId;
      renderTrialList();
      renderTrialDetail(trial);
    });
    host.appendChild(button);
  }
  if (trials.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "No trials in this view.";
    host.appendChild(empty);
  }
}

function renderTrialDetail(trial) {
  const host = $("trial-detail");
  host.replaceChildren();
  const title = document.createElement("h3");
  title.textContent = `${trial.taskTitle} · trial ${trial.trial} · ${trial.status}`;
  host.appendChild(title);
  const grades = document.createElement("div");
  grades.className = "grades";
  for (const grade of trial.grades || []) {
    const row = document.createElement("div");
    row.className = "grade";
    const status = document.createElement("span");
    status.className = `grade-status ${grade.status}`;
    status.textContent = grade.status;
    const message = document.createElement("span");
    message.textContent = `${grade.label}: ${grade.message}`;
    row.append(status, message);
    grades.appendChild(row);
  }
  host.appendChild(grades);
  const transcript = document.createElement("div");
  transcript.className = "transcript";
  for (const message of trial.execution?.transcript || []) {
    const row = document.createElement("div");
    row.className = "message-row";
    const role = document.createElement("strong");
    role.textContent = message.role;
    const content = document.createElement("div");
    content.textContent = message.content;
    row.append(role, content);
    transcript.appendChild(row);
  }
  host.appendChild(transcript);
  if (trial.execution?.environmentOutcome) {
    const pre = document.createElement("pre");
    pre.className = "raw";
    pre.textContent = JSON.stringify(trial.execution.environmentOutcome, null, 2);
    host.appendChild(pre);
  }
}

async function openInspector(bundle) {
  try {
    const detail = await api(`/api/results/${encodeURIComponent(bundle)}`);
    state.detail = detail;
    state.trials = detail.trials || [];
    state.activeTrial = null;
    $("inspector-empty").hidden = true;
    $("inspector-content").hidden = false;
    $("inspector-title").textContent = bundle;
    const summary = detail.summary;
    $("inspector-summary").textContent = `${summary.status} · ${summary.totalTasks} tasks · ${summary.totalTrials} trials · pass@1 ${percent(summary.passAt1)} · pass@k ${percent(summary.passAtK)} · pass^k ${percent(summary.passPowerK)}`;
    $("filter-all").classList.toggle("active", state.filter === "all");
    $("filter-failed").classList.toggle("active", state.filter === "failed");
    renderTrialList();
    $("trial-detail").replaceChildren();
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Select a trial.";
    $("trial-detail").appendChild(empty);
  } catch (error) {
    $("inspector-title").textContent = error.message;
  }
}

function bind() {
  $("run-form").addEventListener("submit", startRun);
  $("stop").addEventListener("click", stopRun);
  $("validate").addEventListener("click", validateSuite);
  $("refresh").addEventListener("click", () => void loadResults());
  $("compare-button").addEventListener("click", compareSelected);
  $("filter-all").addEventListener("click", () => {
    state.filter = "all";
    $("filter-all").classList.add("active");
    $("filter-failed").classList.remove("active");
    renderTrialList();
  });
  $("filter-failed").addEventListener("click", () => {
    state.filter = "failed";
    $("filter-failed").classList.add("active");
    $("filter-all").classList.remove("active");
    renderTrialList();
  });
}

async function boot() {
  bind();
  try {
    await Promise.all([loadStatic(), loadResults()]);
  } catch (error) {
    setLog(`Failed to load: ${error.message}`);
  }
}

void boot();
