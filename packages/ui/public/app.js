const state = {
  profiles: [],
  suites: [],
  connections: [],
  runtimes: [],
  results: [],
  profile: null,
  profileTab: "scenarios",
  selectedReleases: new Set(),
  detail: null,
  detailBundle: null,
  trials: [],
  trialFilter: "all",
  taskFilter: null,
  activeTrial: null,
  trajectoryView: "steps",
  runTab: "summary",
  artifactPreviewText: "",
  activeRun: null,
  activeRunTimer: null,
  toastTimer: null,
  provider: { connectionId: null, loading: false, error: null, data: null },
  overview: null,
  overviewDimension: "passAt1",
  annotations: [],
  releaseExperiment: "",
  authoringHash: "",
  agentProfiles: [],
  profileDeployments: {},
  chat: null,
  builder: null,
  builderSavedId: "",
  builderDirty: false,
  builderChoice: "",
  builderStep: "basics",
  providerPresets: [],
  serverProvider: null,
  vaultProviders: [],
  secretsConfigured: false,
  vaultModels: [],
  vaultModelsProviderConfigId: null,
  providerEditingId: "",
  vaultTools: [],
  toolEditingId: "",
  toolFormCredentials: [],
  toolFormRemoved: [],
  vaultWebSearch: [],
  vaultMcpConnections: [],
  serverMcpCatalogue: [],
  serverMcpConnections: [],
  webProviderEditing: "tavily",
  mcpEditingId: "",
  mcpSetupEntry: null,
  serverModels: [],
  serverModelsProvider: null,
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

function authToken() {
  try {
    return localStorage.getItem("evals-token") || "";
  } catch {
    return "";
  }
}

async function api(path, options = {}) {
  const token = authToken();
  const response = await fetch(path, {
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
    ...options,
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  if (response.status === 401 && !token) {
    const entered = window.prompt("Evals API token");
    if (entered) {
      localStorage.setItem("evals-token", entered);
      return api(path, options);
    }
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

async function optionalApi(path, fallback) {
  try {
    return await api(path);
  } catch {
    return fallback;
  }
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

function shortRunId(runId) {
  return String(runId || "").slice(0, 8) || "—";
}

function shortBundle(bundle) {
  return String(bundle || "").replace(/^.*-([a-z0-9]{8})$/i, "$1").slice(-12);
}

function displayServerLabel(connection) {
  if (connection?.id && (state.runtimes || []).some((runtime) => runtime.connectionId === connection.id)) {
    return "Local Docker server";
  }
  if (/^managed .* runtime$/i.test(String(connection?.label || "").trim())) {
    return "Local Docker server";
  }
  const label = String(connection?.label || connection?.baseUrl || "Server")
    .replace(/\bruntime\b/gi, "server")
    .replace(/\bmanaged\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : "Server";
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
  return item;
}

function dialog(id) {
  const element = $(id);
  return element && typeof element.showModal === "function" ? element : null;
}

function openDialog(id) {
  const element = dialog(id);
  if (element && !element.open) element.showModal();
}

function closeDialog(id) {
  const element = $(id);
  if (element?.open) element.close();
}

function showView(name) {
  for (const view of document.querySelectorAll(".view")) view.hidden = true;
  const target = $(`view-${name}`) || $("view-not-found");
  target.hidden = false;
  for (const link of document.querySelectorAll("[data-nav]")) {
    link.classList.toggle("active", link.dataset.nav === "agents");
  }
}

function parseRoute() {
  const raw = location.hash.replace(/^#/, "") || "/agents";
  const [pathPart, queryPart = ""] = raw.split("?");
  return {
    segments: pathPart.split("/").filter(Boolean),
    query: new URLSearchParams(queryPart),
  };
}

function navigate(path) {
  location.hash = path;
}

function deltaInfo(current, previous) {
  if (current === null || current === undefined || previous === null || previous === undefined) {
    return { text: "—", className: "" };
  }
  const points = Math.round((Number(current) - Number(previous)) * 100);
  if (points === 0) return { text: "0 pts", className: "" };
  return { text: `${points > 0 ? "+" : ""}${points} pts`, className: points > 0 ? "good" : "bad" };
}

function healthFor(latest, delta) {
  if (!latest) return { status: "", text: "No runs" };
  const summary = latest.summary;
  if ((summary.hardGateViolations ?? 0) > 0) return { status: "failed", text: "Gate failed" };
  if (summary.status !== "completed") return { status: summary.status, text: summary.status };
  if (delta !== null && delta < 0) return { status: "failed", text: "Regression" };
  if ((summary.passAt1 ?? 0) >= 1) return { status: "completed", text: "Passing" };
  return { status: "warning", text: "Needs work" };
}

function sparkline(values, width = 112, height = 28) {
  const points = (values || []).map((value) => Math.max(0, Math.min(1, Number(value) || 0)));
  if (points.length === 0) return '<span class="meta">—</span>';
  const pad = 3;
  const innerWidth = width - pad * 2;
  const innerHeight = height - pad * 2;
  const x = (index) => points.length === 1 ? width / 2 : pad + index * (innerWidth / (points.length - 1));
  const y = (value) => height - pad - value * innerHeight;
  const line = points.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`).join(" ");
  const dots = points.map((value, index) =>
    `<circle cx="${x(index).toFixed(1)}" cy="${y(value).toFixed(1)}" r="2.1"></circle>`,
  ).join("");
  return `<svg class="sparkline" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Score trend"><polyline points="${line}"></polyline>${dots}</svg>`;
}

function trendChart(points) {
  if (!points || points.length === 0) return '<p class="empty">No completed releases yet.</p>';
  const width = 720;
  const height = 190;
  const padding = { left: 38, right: 18, top: 14, bottom: 30 };
  const innerWidth = width - padding.left - padding.right;
  const innerHeight = height - padding.top - padding.bottom;
  const x = (index) => points.length === 1 ? padding.left + innerWidth / 2 : padding.left + index * (innerWidth / (points.length - 1));
  const y = (value) => padding.top + (1 - Math.max(0, Math.min(1, Number(value) || 0))) * innerHeight;
  const grid = [0, 0.25, 0.5, 0.75, 1].map((value) => {
    const lineY = y(value);
    return `<line class="trend-grid" x1="${padding.left}" y1="${lineY.toFixed(1)}" x2="${width - padding.right}" y2="${lineY.toFixed(1)}"></line><text class="trend-axis" x="${padding.left - 7}" y="${(lineY + 3).toFixed(1)}" text-anchor="end">${Math.round(value * 100)}%</text>`;
  }).join("");
  const line = points.map((point, index) => `${x(index).toFixed(1)},${y(point.passAt1).toFixed(1)}`).join(" ");
  const dots = points.map((point, index) => {
    const title = `${formatTime(point.completedAt)} · ${percent(point.passAt1)}`;
    return `<circle class="trend-dot" cx="${x(index).toFixed(1)}" cy="${y(point.passAt1).toFixed(1)}" r="3.4"><title>${title}</title></circle>`;
  }).join("");
  const labels = [];
  if (points.length === 1) {
    labels.push(`<text class="trend-label" x="${x(0)}" y="${height - 8}" text-anchor="middle">${formatTime(points[0].completedAt)}</text>`);
  } else {
    labels.push(`<text class="trend-label" x="${padding.left}" y="${height - 8}" text-anchor="start">${formatTime(points[0].completedAt)}</text>`);
    labels.push(`<text class="trend-label" x="${width - padding.right}" y="${height - 8}" text-anchor="end">${formatTime(points[points.length - 1].completedAt)}</text>`);
  }
  const last = points[points.length - 1];
  return `<svg class="trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Profile score trend">${grid}<polyline class="trend-line" points="${line}"></polyline>${dots}${labels.join("")}<text class="trend-last" x="${width - padding.right}" y="${padding.top + 2}" text-anchor="end">${percent(last.passAt1)}</text></svg>`;
}

function onlineConnections() {
  return state.connections.filter((connection) => connection.health?.status === "online");
}

function currentConnection() {
  const preferredId = state.profile?.settings?.connectionId;
  return state.connections.find((connection) => connection.id === preferredId && connection.health?.status === "online")
    || onlineConnections()[0];
}

function renderConnectStatus() {
  const online = onlineConnections();
  const current = currentConnection();
  const label = current
    ? `Connected · ${displayServerLabel(current)}`
    : (state.connections.length > 0 ? "Reconnect" : "Connect");
  const button = $("connect-open");
  $("connect-label").textContent = label;
  button.title = current ? current.baseUrl : "";
  $("connect-dot").className = `status-dot ${online.length > 0 ? "online" : ""}`;
  button.classList.toggle("primary", online.length === 0);
  button.classList.toggle("secondary", online.length > 0);
  if (!state.profile?.profile?.id) return;
  const selected = state.connections.find((connection) => connection.id === state.profile.settings?.connectionId) || current;
  const selectedOnline = selected?.health?.status === "online";
  $("agent-connect-label").textContent = selected
    ? (selectedOnline ? `Connected · ${displayServerLabel(selected)}` : "Reconnect")
    : (online.length > 0 ? "Connected" : "Connect");
  $("agent-connect-dot").className = `status-dot ${selectedOnline ? "online" : ""}`;
}

async function loadBase(options = {}) {
  const healthPath = options.freshHealth ? "/api/connections/health?fresh=1" : "/api/connections/health";
  const [profiles, suites, connectionPayload, runtimes, results, storedProfiles, vaultToolsPayload] = await Promise.all([
    optionalApi("/api/profiles", { profiles: [] }),
    optionalApi("/api/suites", { suites: [] }),
    optionalApi(healthPath, null),
    optionalApi("/api/runtimes", { runtimes: [] }),
    optionalApi("/api/results", { results: [] }),
    optionalApi("/api/agent-profiles", { profiles: [] }),
    optionalApi("/api/settings/tools", { tools: [] }),
  ]);
  const fallbackConnections = connectionPayload?.connections ? null : await optionalApi("/api/connections", { connections: [] });
  state.profiles = profiles.profiles || [];
  state.suites = suites.suites || [];
  state.connections = connectionPayload?.connections || fallbackConnections?.connections || [];
  state.runtimes = runtimes.runtimes || [];
  state.agentProfiles = storedProfiles?.profiles || [];
  state.vaultTools = vaultToolsPayload?.tools || [];
  state.results = results.results || [];
  const deploymentEntries = await Promise.all((state.agentProfiles || []).map(async (stored) => {
    const payload = await optionalApi(`/api/agent-profiles/${encodeURIComponent(stored.id)}/deployments`, { deployments: [] });
    const list = payload?.deployments || [];
    return [stored.id, list.find((entry) => entry.status === "deployed") || list[0] || null];
  }));
  state.profileDeployments = Object.fromEntries(deploymentEntries);
  renderConnectStatus();
}

function providerNameForModel(model) {
  const value = String(model || "").toLowerCase();
  if (value.includes("openrouter")) return "OpenRouter";
  if (value.includes("anthropic") || value.includes("claude")) return "Anthropic";
  if (value.includes("gemini") || value.includes("google")) return "Google Gemini";
  if (value.includes("deepseek")) return "DeepSeek";
  if (value.includes("opencode")) return "OpenCode";
  if (value.includes("openai") || value.startsWith("gpt")) return "OpenAI";
  return "The model provider";
}

function translateServerError(message, model) {
  const text = String(message || "").trim();
  if (!text) return "";
  if (/non-empty apiKey|api key.*required|requires a non-empty apiKey/i.test(text)) {
    const provider = providerNameForModel(model);
    if (provider === "OpenRouter") {
      return "OpenRouter has no credential on this server. Save an OpenRouter provider key in the agent server, or set OPENROUTER_API_KEY and restart.";
    }
    return `${provider} has no credential on this server. Configure a model provider in the agent server, then run again.`;
  }
  if (/401|403|unauthorized|forbidden|rejected the api key/i.test(text)) {
    return "The server rejected the API key. Reconnect it with a valid key.";
  }
  if (/ECONNREFUSED|fetch failed|ENOTFOUND|timed out|socket hang up|network/i.test(text)) {
    return "The server is offline. Start it or reconnect.";
  }
  return text;
}

function renderProfiles() {
  const grid = $("profiles-grid");
  grid.replaceChildren();
  $("profiles-empty").hidden = state.profiles.length > 0 || (state.agentProfiles || []).length > 0;

  for (const profile of state.profiles) {
    const card = el("article", "profile-card");
    if (profile.error) {
      card.appendChild(el("p", "kicker", "Invalid profile"));
      card.appendChild(el("h2", "", profile.path));
      card.appendChild(el("p", "profile-error", profile.error));
      grid.appendChild(card);
      continue;
    }

    const latest = profile.latest?.summary ?? null;
    const delta = profile.delta;
    const health = healthFor(profile.latest, delta);
    const head = el("div", "profile-card-head");
    const titleWrap = el("div");
    const title = el("a", "profile-title", profile.title);
    title.href = `#/agents/${encodeURIComponent(profile.id)}`;
    titleWrap.appendChild(title);
    titleWrap.appendChild(el("p", "profile-agent", `${profile.agent} · ${profile.model}`));
    head.appendChild(titleWrap);
    const status = pill(health.status, health.text);
    head.appendChild(status);
    card.appendChild(head);

    if (profile.description) card.appendChild(el("p", "profile-description", profile.description));

    const stats = el("div", "profile-stats");
    for (const [label, value] of [
      ["Latest", latest ? percent(latest.passAt1) : "—"],
      ["Delta", deltaInfo(latest?.passAt1, profile.trend?.length > 1 ? profile.trend[profile.trend.length - 2].passAt1 : null).text],
      ["Scenarios", String(profile.scenarioCount ?? 0)],
      ["Releases", String(profile.runCount ?? 0)],
    ]) {
      const stat = el("div", "profile-stat");
      stat.append(el("span", "", label), el("strong", "", value));
      stats.appendChild(stat);
    }
    card.appendChild(stats);

    const trend = el("div", "profile-trend");
    trend.innerHTML = sparkline((profile.trend || []).map((point) => point.passAt1));
    card.appendChild(trend);

    const meta = el("p", "profile-meta");
    meta.textContent = profile.suiteTitle
      ? `${profile.suiteTitle} · ${profile.scenarioCount} scenario${profile.scenarioCount === 1 ? "" : "s"}`
      : "No scenario suite bound";
    card.appendChild(meta);

    const actions = el("div", "row-actions profile-actions");
    const edit = el("a", "button secondary", "Edit");
    edit.href = `#/profiles/${encodeURIComponent(profile.id)}/edit`;
    actions.appendChild(edit);
    const open = el("a", "button secondary", "Open");
    open.href = `#/agents/${encodeURIComponent(profile.id)}`;
    actions.appendChild(open);
    const run = el("button", "button primary", "Run");
    run.type = "button";
    run.disabled = !profile.suiteId;
    run.title = profile.suiteId ? "Run this profile" : "Choose a scenario suite in Settings first";
    run.addEventListener("click", () => void openRunForProfile(profile.id));
    actions.appendChild(run);
    card.appendChild(actions);
    grid.appendChild(card);
  }

  for (const stored of state.agentProfiles || []) {
    if (state.profiles.some((profile) => profile.id === stored.id)) continue;
    const card = el("article", "profile-card");
    card.appendChild(el("p", "kicker", "Stored profile"));
    const title = el("a", "profile-title", stored.title || stored.id);
    title.href = `#/profiles/${encodeURIComponent(stored.id)}/edit`;
    card.appendChild(title);
    card.appendChild(el("p", "profile-agent", `${stored.agent?.name || stored.id} · ${stored.agent?.model?.model || ""}`));
    card.appendChild(el("p", "profile-meta", `Revision ${stored.revision} · ${String(stored.contentHash || "").slice(0, 8)} · ${stored.source || "stored"}`));
    const deployment = (state.profileDeployments || {})[stored.id];
    if (deployment?.status === "deployed") {
      const connection = (state.connections || []).find((item) => item.id === deployment.connectionId);
      const deployedAt = deployment.deployedAt ? new Date(deployment.deployedAt).toLocaleString() : "";
      card.appendChild(el("p", "profile-meta deployed-meta", `Deployed v${deployment.version ?? 1} · ${connection ? displayServerLabel(connection) : "server"}${deployedAt ? ` · ${deployedAt}` : ""}`));
    } else if (deployment?.status === "failed") {
      card.appendChild(el("p", "profile-meta failed-meta", "Last deploy failed"));
    }
    const actions = el("div", "row-actions profile-actions");
    const chatLink = el("a", "button secondary", "Chat");
    chatLink.href = `#/profiles/${encodeURIComponent(stored.id)}/chat`;
    actions.appendChild(chatLink);
    const run = el("button", "button primary", "Run");
    run.type = "button";
    run.title = "Deploy (if needed) and run an eval suite";
    run.addEventListener("click", () => void openStoredRunDialog(stored));
    actions.appendChild(run);
    const deploy = el("button", "button secondary", deployment?.status === "deployed" ? "Redeploy" : "Deploy");
    deploy.type = "button";
    deploy.addEventListener("click", () => void openDeployDialog(stored.id));
    actions.appendChild(deploy);
    const edit = el("a", "button secondary", "Edit");
    edit.href = `#/profiles/${encodeURIComponent(stored.id)}/edit`;
    actions.appendChild(edit);
    card.appendChild(actions);
    grid.appendChild(card);
  }

  renderUnassigned();
}

function renderUnassigned() {
  const panel = $("unassigned-panel");
  if (!panel) return;
  const assigned = new Set();
  for (const profile of state.profiles) {
    for (const point of profile.trend || []) assigned.add(point.bundle);
  }
  const unassigned = state.results.filter((result) => !assigned.has(result.bundle) && !result.profileId);
  panel.hidden = unassigned.length === 0;
  $("unassigned-count").textContent = unassigned.length ? `${unassigned.length}` : "";
  const body = $("unassigned-runs");
  body.replaceChildren();
  for (const result of unassigned) {
    const row = document.createElement("tr");
    const runCell = el("td", "row-title", shortBundle(result.bundle));
    const link = el("a", "row-sub", result.bundle);
    link.href = `#/runs/${encodeURIComponent(result.bundle)}`;
    runCell.appendChild(link);
    row.appendChild(runCell);
    row.appendChild(el("td", "", result.summary.suiteId));
    row.appendChild(el("td", "", `${percent(result.summary.passAt1)} (${result.summary.totalTrials})`));
    row.appendChild(el("td", "", formatTime(result.summary.completedAt)));
    const actions = el("td");
    const group = el("div", "row-actions");
    const open = el("a", "button secondary", "Open");
    open.href = `#/runs/${encodeURIComponent(result.bundle)}`;
    group.appendChild(open);
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
}

function connectionStatus(connection) {
  const health = connection.health || { status: "unknown" };
  if (health.status === "online") return { status: "completed", text: "Online", health };
  if (health.status === "auth") return { status: "warning", text: "Sign in", health };
  if (health.status === "offline") return { status: "failed", text: "Offline", health };
  if (health.status === "error") return { status: "failed", text: "Error", health };
  return { status: "", text: "Unknown", health };
}

async function useConnection(connection) {
  if (!state.profile?.profile?.id) {
    toast("Open a profile to choose its server.");
    return;
  }
  try {
    await api(`/api/profiles/${encodeURIComponent(state.profile.profile.id)}/settings`, {
      method: "PUT",
      body: { connectionId: connection.id },
    });
    await loadBase({ freshHealth: true });
    state.profile = await api(`/api/profiles/${encodeURIComponent(state.profile.profile.id)}`);
    renderAgent();
    renderConnectSheet();
    closeDialog("connect-dialog");
    toast(`Using ${displayServerLabel(connection)}.`);
  } catch (error) {
    toast(translateServerError(error.message));
  }
}

function showApiKeyForm() {
  $("connection-key-field").hidden = false;
  $("connection-submit").hidden = false;
  const toggle = $("connection-key-toggle");
  toggle.hidden = true;
  toggle.setAttribute("aria-expanded", "true");
  $("connection-key").focus();
}

function renderConnectSheet() {
  const list = $("server-list");
  if (!list) return;
  list.replaceChildren();
  const current = currentConnection();
  const runtimeByConnection = new Map(
    (state.runtimes || []).filter((runtime) => runtime.connectionId).map((runtime) => [runtime.connectionId, runtime]),
  );
  const entries = [];
  for (const connection of state.connections || []) {
    const runtime = runtimeByConnection.get(connection.id);
    if (runtime?.status === "stopped") continue;
    entries.push({ connection, runtime });
  }
  for (const runtime of state.runtimes || []) {
    if (runtime.status === "stopped") continue;
    if (!entries.some((entry) => entry.runtime === runtime)) entries.push({ connection: undefined, runtime });
  }

  for (const entry of entries) {
    const { connection, runtime } = entry;
    const selected = Boolean(connection && current?.id === connection.id);
    const row = el("div", `server-row${selected ? " selected" : ""}`);
    row.appendChild(el("span", `server-radio${selected ? " on" : ""}`));

    const main = el("div", "server-main");
    main.appendChild(el("div", "row-title", connection ? displayServerLabel(connection) : "Local Docker server"));
    let statusClass = "warning";
    let statusText = runtime ? runtime.status : "unknown";
    let agentsText = "";
    if (connection) {
      const status = connectionStatus(connection);
      statusClass = status.status;
      statusText = status.text;
      if (status.health?.agentCount !== undefined) {
        agentsText = `${status.health.agentCount} agent${status.health.agentCount === 1 ? "" : "s"}`;
      }
      if (status.health?.error && status.health.status !== "online") {
        main.appendChild(el("div", "row-sub row-error", translateServerError(status.health.error)));
      }
    } else if (runtime?.status === "ready") {
      statusClass = "completed";
      statusText = "Online";
    }
    const subline = [connection?.baseUrl || runtime?.baseUrl || "", statusText, agentsText].filter(Boolean).join(" · ");
    main.appendChild(el("div", "row-sub", subline));
    row.appendChild(main);

    const statusPill = pill(statusClass, statusText);
    if (connection?.health?.error) statusPill.title = connection.health.error;
    row.appendChild(statusPill);

    const removeConnection = async () => {
      try {
        await api(`/api/connections/${encodeURIComponent(connection.id)}`, { method: "DELETE" });
        toast("Server removed.");
        await loadBase({ freshHealth: true });
        renderConnectSheet();
        await refreshCurrentAgent();
      } catch (error) {
        toast(translateServerError(error.message));
      }
    };

    const group = el("div", "row-actions");
    if (connection?.health?.status === "online") {
      if (selected) {
        const inUse = el("button", "button primary", "In use");
        inUse.type = "button";
        inUse.disabled = true;
        group.appendChild(inUse);
        const disconnect = el("button", "button secondary", "Disconnect");
        disconnect.type = "button";
        disconnect.addEventListener("click", async () => {
          disconnect.disabled = true;
          disconnect.textContent = "Disconnecting…";
          await removeConnection();
        });
        group.appendChild(disconnect);
      } else if (state.profile?.profile?.id) {
        const use = el("button", "button secondary", "Use");
        use.type = "button";
        use.addEventListener("click", () => void useConnection(connection));
        group.appendChild(use);
      }
    }
    if (connection && connection.health?.status !== "online") {
      const reconnect = el("button", "button secondary", "Reconnect");
      reconnect.type = "button";
      reconnect.addEventListener("click", async () => {
        reconnect.disabled = true;
        reconnect.textContent = "Checking…";
        await loadBase({ freshHealth: true });
        renderConnectSheet();
        await refreshCurrentAgent();
        const updated = state.connections.find((item) => item.id === connection.id);
        if (updated?.health?.status === "online") {
          toast(`Connected to ${displayServerLabel(updated)}.`);
        } else {
          $("connection-url").value = connection.baseUrl;
          $("connection-panel").hidden = false;
          $("server-connect-toggle")?.setAttribute("aria-expanded", "true");
          showApiKeyForm();
          toast(translateServerError(updated?.health?.error) || "The server is still offline.");
        }
      });
      group.appendChild(reconnect);
    }

    const menuItems = [];
    if (runtime && runtime.status !== "stopped") {
      const stop = el("button", "menu-item", "Stop");
      stop.type = "button";
      stop.addEventListener("click", async () => {
        stop.disabled = true;
        stop.textContent = "Stopping…";
        try {
          await api(`/api/runtimes/${encodeURIComponent(runtime.id)}/stop`, { method: "POST" });
          await loadBase({ freshHealth: true });
          renderConnectSheet();
          await refreshCurrentAgent();
        } catch (error) {
          toast(translateServerError(error.message));
          stop.disabled = false;
          stop.textContent = "Stop";
        }
      });
      menuItems.push(stop);
    }
    let menu;
    if (runtime) {
      const logs = el("button", "menu-item", "Logs");
      logs.type = "button";
      logs.addEventListener("click", async () => {
        try {
          const result = await api(`/api/runtimes/${encodeURIComponent(runtime.id)}/logs`);
          const pre = $("runtime-logs");
          pre.hidden = false;
          pre.textContent = result.logs || "(no logs)";
          menu?.removeAttribute("open");
        } catch (error) {
          toast(error.message);
        }
      });
      menuItems.push(logs);
    }
    if (connection && !(selected && connection.health?.status === "online")) {
      const remove = el("button", "menu-item", connection.health?.status === "online" ? "Disconnect" : "Remove");
      remove.type = "button";
      remove.addEventListener("click", () => void removeConnection());
      menuItems.push(remove);
    }
    if (menuItems.length > 0) {
      menu = el("details", "row-menu");
      const summary = el("summary", "button secondary more", "···");
      summary.title = "More actions";
      const pop = el("div", "row-menu-pop");
      for (const item of menuItems) pop.appendChild(item);
      menu.append(summary, pop);
      group.appendChild(menu);
    }
    row.appendChild(group);
    list.appendChild(row);
  }

  $("server-empty").hidden = entries.length > 0;
  const dockerRunning = (state.runtimes || []).some((runtime) => runtime.status === "ready" || runtime.status === "starting");
  $("runtime-start").hidden = dockerRunning;
  const toggle = $("server-connect-toggle");
  if (toggle) toggle.textContent = entries.length > 0 ? "Connect another server URL ›" : "Connect a server URL ›";
}

async function openConnect() {
  const startCard = $("runtime-start-card");
  if (startCard) {
    startCard.hidden = true;
    startCard.classList.remove("done", "failed");
  }
  await loadBase();
  renderConnectSheet();
  openDialog("connect-dialog");
  void loadBase({ freshHealth: true }).then(async () => {
    renderConnectSheet();
    await refreshCurrentAgent();
  }).catch(() => {});
}

async function refreshCurrentAgent() {
  if (!state.profile?.profile?.id) return;
  try {
    state.profile = await api(`/api/profiles/${encodeURIComponent(state.profile.profile.id)}`);
    renderAgent();
  } catch {
    // The current profile may have been removed.
  }
}

async function openAgent(id, tab = "scenarios", query = new URLSearchParams()) {
  await loadBase();
  const detail = await api(`/api/profiles/${encodeURIComponent(id)}`);
  state.profile = detail;
  state.profileTab = ["scenarios", "releases", "settings"].includes(tab) ? tab : "scenarios";
  state.selectedReleases = new Set();
  const preselect = query.get("select");
  if (preselect) {
    state.selectedReleases.add(preselect);
    state.profileTab = "releases";
  }
  renderAgent();
  showView("agent");
  if (query.get("run") === "1") {
    openRunDialog();
  }
}

function selectedConnection(detail) {
  return state.connections.find((connection) => connection.id === detail?.settings?.connectionId);
}

function renderReadiness(detail) {
  const host = $("agent-readiness");
  host.replaceChildren();
  host.hidden = false;
  const suiteOk = Boolean(detail.suite);
  const online = onlineConnections();
  const selected = selectedConnection(detail);
  const selectedOnline = selected?.health?.status === "online";
  const latest = detail.runs?.[0] ?? null;
  const latestError = detail.latestError ? translateServerError(detail.latestError, detail.profile.agent.model.model) : "";
  const blocked = !suiteOk || online.length === 0;
  const attention = Boolean(latestError) || (online.length > 0 && !selectedOnline);
  if (!blocked && !attention) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }

  host.hidden = false;
  host.className = `readiness ${blocked ? "not-ready" : "attention"}`;
  const head = el("div", "readiness-head");
  head.appendChild(el("span", `status-dot ${blocked ? "" : "warn"}`));
  const copy = el("div");
  copy.appendChild(el("strong", "", latestError
    ? "Needs attention"
    : blocked
      ? "Not ready to run"
      : "Choose a server"));
  copy.appendChild(el("p", "", latestError
    ? "The last release failed. Fix the issue below, then run again."
    : !suiteOk
      ? "Bind a scenario suite before this profile can be evaluated."
      : online.length === 0
        ? "Connect a server before this profile can be evaluated."
        : "Choose an online server when you run this profile."));
  head.appendChild(copy);
  host.appendChild(head);

  const checks = el("ul", "readiness-checks");
  const addCheck = (status, text) => {
    const item = el("li", status);
    item.appendChild(el("span", "check-mark", status === "ok" ? "✓" : status === "warn" ? "!" : "✗"));
    item.appendChild(document.createTextNode(text));
    checks.appendChild(item);
  };
  addCheck(suiteOk ? "ok" : "fail", suiteOk ? `${detail.suite.title || detail.suite.id} · ${detail.scenarios.length} scenario${detail.scenarios.length === 1 ? "" : "s"}` : "No scenario suite bound");
  addCheck(selectedOnline ? "ok" : (online.length > 0 ? "warn" : "fail"), selectedOnline
    ? `Connected · ${displayServerLabel(selected)}`
    : (online.length > 0 ? "No default server selected" : "No server online"));
  if (latestError) addCheck("warn", `Last release failed: ${latestError}`);
  host.appendChild(checks);

  const actions = el("div", "readiness-actions");
  if (!suiteOk) {
    const settings = el("button", "button secondary", "Open Settings");
    settings.type = "button";
    settings.addEventListener("click", () => setAgentTab("settings"));
    actions.appendChild(settings);
  }
  if (online.length === 0 || !selectedOnline) {
    const connect = el("button", "button secondary", online.length === 0 ? "Connect a server" : "Choose a server");
    connect.type = "button";
    connect.addEventListener("click", () => void openConnect());
    actions.appendChild(connect);
  }
  if (latestError) {
    const configure = el("button", "button secondary", "Configure provider");
    configure.type = "button";
    configure.addEventListener("click", () => openProviderSettings());
    actions.appendChild(configure);
  }
  if (latestError && latest) {
    const open = el("a", "button secondary", "Open release");
    open.href = `#/agents/${encodeURIComponent(detail.profile.id)}/runs/${encodeURIComponent(latest.bundle)}`;
    actions.appendChild(open);
  }
  if (actions.childElementCount > 0) host.appendChild(actions);
}

function renderAgent() {
  const detail = state.profile;
  if (!detail) return;
  const profile = detail.profile;
  const runs = detail.runs || [];
  const latest = runs[0] ?? null;
  const previous = runs[1] ?? null;
  const delta = latest && previous ? Number(latest.summary.passAt1 ?? 0) - Number(previous.summary.passAt1 ?? 0) : null;
  const health = healthFor(latest, delta);

  $("agent-breadcrumb").textContent = profile.title;
  $("agent-title").textContent = profile.title;
  $("agent-sub").textContent = profile.description || `${profile.agent.name} · ${profile.agent.model.model}`;
  const pills = $("agent-pills");
  pills.replaceChildren();
  pills.appendChild(pill("", profile.agent.model.model));
  pills.appendChild(pill(detail.suite ? "" : "warning", detail.suite?.title || "No scenario suite"));
  pills.appendChild(pill("", `${detail.scenarios?.length ?? 0} scenarios`));
  pills.appendChild(pill(health.status, health.text));

  const metrics = $("agent-metrics");
  metrics.replaceChildren();
  for (const [label, value, note] of [
    ["Latest score", latest ? percent(latest.summary.passAt1) : "—", latest ? latest.summary.status : "no releases"],
    ["Delta", deltaInfo(latest?.summary.passAt1, previous?.summary.passAt1).text, "vs previous release"],
    ["Scenarios", String(detail.scenarios?.length ?? 0), detail.suite?.title || "no suite"],
    ["Releases", String(runs.length), latest ? formatTime(latest.summary.completedAt) : "not run"],
    ["Hard gates", latest ? String(latest.summary.hardGateViolations ?? 0) : "—", "latest release"],
    ["Last run", latest ? formatTime(latest.summary.completedAt) : "—", latest ? shortBundle(latest.bundle) : ""],
  ]) {
    const card = el("div", "metric-card");
    card.append(el("span", "", label), el("strong", "", value));
    if (note) card.appendChild(el("small", "", note));
    metrics.appendChild(card);
  }

  $("agent-trend-note").textContent = runs.length
    ? `${runs.length} release${runs.length === 1 ? "" : "s"} · latest ${percent(latest?.summary.passAt1)}`
    : "No runs yet";
  $("agent-trend").innerHTML = trendChart(detail.trend || []);
  const canRun = Boolean(detail.suite) && onlineConnections().length > 0;
  $("agent-run").disabled = !canRun;
  $("agent-run").title = !detail.suite
    ? "Choose a scenario suite in Settings first"
    : onlineConnections().length === 0
      ? "Connect a server first"
      : "Run this profile";

  renderReadiness(detail);
  renderConnectStatus();
  renderAgentTabs();
  renderScenarios();
  renderReleases();
  renderSettings();
  renderOverview();
  void loadProfileOverview(detail);
}

async function loadProfileOverview(detail) {
  const profileId = detail.profile.id;
  const suiteId = detail.suite?.id;
  const latestRunId = detail.runs?.[0]?.summary?.runId;
  const key = `${profileId}:${suiteId ?? ""}:${latestRunId ?? ""}`;
  if (state.overview?.key === key || state.overview?.loadingKey === key) return;
  state.overview = { key, loadingKey: key, trends: [], hygiene: null, baseline: null, report: null };
  const suffix = suiteId ? `?suite=${encodeURIComponent(suiteId)}` : "";
  const [baseline, trends, hygiene] = await Promise.all([
    optionalApi(`/api/profiles/${encodeURIComponent(profileId)}/baseline${suffix}`, { baseline: null }),
    optionalApi(`/api/profiles/${encodeURIComponent(profileId)}/trends${suffix}`, { trends: [] }),
    optionalApi(`/api/profiles/${encodeURIComponent(profileId)}/hygiene${suffix}`, { report: null }),
  ]);
  let report = null;
  if (baseline.baseline?.runId && latestRunId && baseline.baseline.runId !== latestRunId) {
    const payload = await optionalApi(
      `/api/compare/report?baseline=${encodeURIComponent(baseline.baseline.runId)}&candidate=${encodeURIComponent(latestRunId)}`,
      null,
    );
    report = payload?.report ?? null;
  }
  state.overview = {
    key,
    trends: trends.trends ?? [],
    hygiene: hygiene.report,
    baseline: baseline.baseline,
    report,
  };
  if (state.profile?.profile.id === profileId) {
    renderOverview();
    renderReleases();
  }
}


async function renderSetupStatus() {
  const panel = $("setup-panel");
  if (!panel) return;
  try {
    const status = await api("/api/setup/status");
    panel.hidden = Boolean(status.ready);
    $("setup-status-meta").textContent = status.ready ? "complete" : "offline workspace setup";
    const host = $("setup-steps");
    host.replaceChildren();
    for (const step of status.steps || []) {
      const row = el("div", "setup-step");
      row.appendChild(el("span", step.done ? "pill completed" : "pill", step.done ? "done" : "todo"));
      row.appendChild(el("span", "", step.label));
      row.appendChild(el("span", "meta", step.detail));
      host.appendChild(row);
    }
  } catch {
    panel.hidden = true;
  }
}

async function previewCapabilities() {
  const output = $("capability-preview-output");
  const suitePath = state.profile?.suite?.path || state.profile?.settings?.suitePath;
  if (!suitePath) {
    toast("Bind a scenario suite before previewing capabilities.");
    return;
  }
  const targetId = $("capability-target-select")?.value || undefined;
  output.hidden = false;
  output.textContent = "Negotiating capabilities…";
  try {
    const payload = await api("/api/targets/preview", {
      method: "POST",
      body: JSON.stringify({ suitePath, targetId }),
    });
    const lines = [
      payload.ready ? "ready: yes" : "ready: NO — blockers below",
      `target: ${payload.target?.id ?? "?"} (${payload.target?.adapter ?? "?"})`,
      `capabilities: ${JSON.stringify(payload.capabilities)}`,
    ];
    for (const blocker of payload.blockers || []) {
      lines.push(`BLOCKER ${blocker.path} [${blocker.code}] ${blocker.message}${blocker.remedy ? ` — ${blocker.remedy}` : ""}`);
    }
    for (const warning of payload.warnings || []) {
      lines.push(`warning ${warning.path} [${warning.code}] ${warning.message}`);
    }
    if (!payload.blockers?.length) lines.push("No blockers.");
    output.textContent = lines.join("\n");
  } catch (error) {
    output.textContent = `error: ${error.message}`;
  }
}

async function loadRevisionHistory() {
  const output = $("revision-history-output");
  output.hidden = false;
  output.textContent = "Loading revision history…";
  try {
    const suiteId = state.profile?.suite?.id || state.profile?.settings?.suiteId;
    const [datasets, suites] = await Promise.all([
      api("/api/datasets/revisions"),
      suiteId ? api(`/api/suites/${encodeURIComponent(suiteId)}/revisions`) : Promise.resolve(null),
    ]);
    const lines = [];
    lines.push("datasets:");
    for (const dataset of datasets.datasets || []) {
      lines.push(`- ${dataset.name}: ${(dataset.versions || []).map((v) => v.version).join(", ")}`);
    }
    if ((datasets.datasets || []).length === 0) lines.push("- (none published yet)");
    lines.push("", `suite revisions${suiteId ? ` for ${suiteId}` : ""}:`);
    for (const revision of suites?.revisions || []) {
      lines.push(`- ${String(revision.suiteHash).slice(0, 12)}… · ${revision.runCount} run(s) · first ${revision.firstRunAt}`);
    }
    if (!suites || (suites.revisions || []).length === 0) lines.push("- (no runs recorded for this suite yet)");
    output.textContent = lines.join("\n");
  } catch (error) {
    output.textContent = `error: ${error.message}`;
  }
}

async function loadCapabilityTargets() {
  const select = $("capability-target-select");
  if (!select) return;
  try {
    const payload = await api("/api/targets");
    select.replaceChildren();
    for (const entry of payload.targets || []) {
      if (!entry.id) continue;
      const option = document.createElement("option");
      option.value = entry.id;
      option.textContent = entry.title || entry.id;
      select.append(option);
    }
  } catch {
    // Preview button surfaces the error when used.
  }
}

function renderOverview() {
  void renderSetupStatus();
  void loadCapabilityTargets();
  const host = $("agent-overview");
  if (!host) return;
  const data = state.overview;
  const baselineMeta = $("overview-baseline");
  if (!data || data.loadingKey) {
    baselineMeta.textContent = "Loading…";
    return;
  }
  baselineMeta.textContent = data.baseline
    ? `baseline ${data.baseline.label} · ${shortRunId(data.baseline.runId)}`
    : "No active baseline";

  const transitions = $("overview-transitions");
  transitions.replaceChildren();
  const report = data.report;
  if (report) {
    const counts = report.counts || {};
    const entries = [
      ["regressed", counts.regressed, "failed"],
      ["security", counts.security_regression, "failed"],
      ["borderline", counts.borderline, "warning"],
      ["improved", counts.improved, "completed"],
      ["unchanged", (counts.unchanged_pass || 0) + (counts.unchanged_fail || 0), ""],
      ["infra", report.infraErrorCount, "warning"],
    ];
    for (const [label, value, tone] of entries) {
      if (!value) continue;
      transitions.appendChild(pill(tone, `${value} ${label}`));
    }
    for (const warning of (report.comparabilityWarnings || []).slice(0, 3)) {
      transitions.appendChild(pill("warning", warning));
    }
  } else {
    transitions.appendChild(el("span", "meta", data.baseline
      ? "Run a new release to compare against the active baseline."
      : "Set a baseline from Releases to track transitions."));
  }

  const failures = $("overview-failures");
  failures.replaceChildren();
  const latest = state.profile?.runs?.[0]?.summary;
  const buckets = latest?.failureBuckets || {};
  if (Object.keys(buckets).length === 0) {
    failures.appendChild(el("p", "empty", "No failure buckets in the latest release."));
  } else {
    for (const [bucket, count] of Object.entries(buckets)) {
      const card = el("div", "metric-card");
      card.append(el("span", "", bucket.replaceAll("_", " ")), el("strong", "", String(count)));
      failures.appendChild(card);
    }
  }

  const hygiene = $("overview-hygiene");
  hygiene.replaceChildren();
  const lists = [
    ["Flaky", data.hygiene?.flaky || []],
    ["Chronically failing", data.hygiene?.chronicallyFailing || []],
    ["Saturated", data.hygiene?.saturated || []],
  ];
  for (const [title, tasks] of lists) {
    const card = el("div", "overview-list");
    card.appendChild(el("h4", "", `${title} (${tasks.length})`));
    if (tasks.length === 0) card.appendChild(el("span", "meta", "none"));
    else {
      const list = el("ul");
      for (const task of tasks.slice(0, 6)) {
        list.appendChild(el("li", "", `${task.taskId} · ${percent(task.passRate)}`));
      }
      card.appendChild(list);
    }
    hygiene.appendChild(card);
  }

  const dimensions = $("overview-dimensions");
  dimensions.replaceChildren();
  const available = new Set(["passAt1"]);
  for (const trend of data.trends) {
    for (const key of Object.keys(trend.dimensions || {})) available.add(key);
  }
  const labels = { passAt1: "Pass rate" };
  for (const dimension of available) {
    const button = el("button", `dimension-chip${state.overviewDimension === dimension ? " active" : ""}`, labels[dimension] || dimension.replaceAll("_", " "));
    button.type = "button";
    button.addEventListener("click", () => {
      state.overviewDimension = dimension;
      renderOverview();
    });
    dimensions.appendChild(button);
  }

  $("overview-trend").innerHTML = dimensionTrendChart(data.trends, state.overviewDimension);
}

function dimensionTrendChart(points, dimension) {
  const series = (points || [])
    .map((point) => ({
      value: dimension === "passAt1" ? point.passAt1 : point.dimensions?.[dimension],
      at: point.completedAt || point.startedAt,
      runId: point.runId,
    }))
    .filter((point) => point.value !== null && point.value !== undefined && Number.isFinite(Number(point.value)));
  if (series.length === 0) return '<p class="empty">No dimension history yet.</p>';
  const width = 720;
  const height = 170;
  const padding = { left: 38, right: 18, top: 14, bottom: 30 };
  const innerWidth = width - padding.left - padding.right;
  const innerHeight = height - padding.top - padding.bottom;
  const x = (index) => series.length === 1 ? padding.left + innerWidth / 2 : padding.left + index * (innerWidth / (series.length - 1));
  const y = (value) => padding.top + (1 - Math.max(0, Math.min(1, Number(value) || 0))) * innerHeight;
  const grid = [0, 0.25, 0.5, 0.75, 1].map((value) => {
    const lineY = y(value);
    return `<line class="trend-grid" x1="${padding.left}" y1="${lineY.toFixed(1)}" x2="${width - padding.right}" y2="${lineY.toFixed(1)}"></line><text class="trend-axis" x="${padding.left - 7}" y="${(lineY + 3).toFixed(1)}" text-anchor="end">${Math.round(value * 100)}%</text>`;
  }).join("");
  const line = series.map((point, index) => `${x(index).toFixed(1)},${y(point.value).toFixed(1)}`).join(" ");
  const dots = series.map((point, index) =>
    `<circle class="trend-dot" cx="${x(index).toFixed(1)}" cy="${y(point.value).toFixed(1)}" r="3.4"><title>${formatTime(point.at)} · ${percent(point.value)}</title></circle>`,
  ).join("");
  return `<svg class="trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${dimension} trend">${grid}<polyline class="trend-line" points="${line}"></polyline>${dots}</svg>`;
}

function renderAgentTabs() {
  for (const button of document.querySelectorAll("[data-agent-tab]")) {
    button.classList.toggle("active", button.dataset.agentTab === state.profileTab);
  }
  for (const panel of document.querySelectorAll("[data-agent-panel]")) {
    panel.hidden = panel.dataset.agentPanel !== state.profileTab;
  }
}

function setAgentTab(tab, options = {}) {
  if (!["scenarios", "releases", "settings"].includes(tab)) return;
  state.profileTab = tab;
  renderAgentTabs();
  if (tab === "settings" && state.profile) {
    renderProviderPanel(state.profile);
    void ensureProviderConfig(state.profile, options.forceProvider === true);
  }
}

function renderScenarios() {
  const detail = state.profile;
  if (!detail) return;
  const body = $("agent-scenarios");
  body.replaceChildren();
  const scenarios = detail.scenarios || [];
  const hasSuite = Boolean(detail.suite);
  $("agent-scenarios-empty").hidden = hasSuite;
  $("agent-scenarios-table").hidden = !hasSuite;
  $("agent-validate").disabled = !hasSuite;
  $("agent-scenarios-meta").textContent = hasSuite
    ? `${scenarios.length} scenario${scenarios.length === 1 ? "" : "s"}`
    : "";

  for (const scenario of scenarios) {
    const row = document.createElement("tr");
    const titleCell = el("td");
    titleCell.appendChild(el("div", "row-title", scenario.title));
    titleCell.appendChild(el("div", "row-sub", scenario.id));
    row.appendChild(titleCell);

    const graders = el("td");
    const chips = el("div", "grader-chips");
    for (const grader of scenario.graders || []) chips.appendChild(el("span", "grader-chip", grader));
    graders.appendChild(chips);
    row.appendChild(graders);

    const lastCell = el("td");
    if (scenario.last) {
      lastCell.appendChild(pill(scenario.last.passed > 0 ? "completed" : "failed", scenario.last.passed > 0 ? "passed" : "failed"));
      lastCell.appendChild(el("span", "scenario-result", ` ${scenario.last.passed}/${scenario.last.attempts}`));
    } else {
      lastCell.appendChild(el("span", "meta", "Not run"));
    }
    row.appendChild(lastCell);

    const trendCell = el("td");
    trendCell.innerHTML = sparkline((scenario.history || []).map((point) => point.passAtK));
    row.appendChild(trendCell);

    const actions = el("td");
    const group = el("div", "row-actions");
    if (scenario.last) {
      const open = el("a", "button secondary", "Open release");
      open.href = `#/agents/${encodeURIComponent(detail.profile.id)}/runs/${encodeURIComponent(scenario.last.bundle)}`;
      group.appendChild(open);
    }
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
}

function renderReleases() {
  const detail = state.profile;
  if (!detail) return;
  const runs = detail.runs || [];
  const body = $("agent-releases");
  body.replaceChildren();
  const known = new Set(runs.map((run) => run.bundle));
  for (const bundle of [...state.selectedReleases]) {
    if (!known.has(bundle)) state.selectedReleases.delete(bundle);
  }
  const experimentSelect = $("release-experiment");
  if (experimentSelect) {
    const experiments = [...new Set(runs.map((run) => run.experimentId).filter(Boolean))].sort();
    experimentSelect.replaceChildren(option(experimentSelect, "", "All experiments"));
    for (const experiment of experiments) option(experimentSelect, experiment, experiment);
    experimentSelect.value = state.releaseExperiment || "";
    experimentSelect.onchange = () => {
      state.releaseExperiment = experimentSelect.value;
      renderReleases();
    };
  }
  const visible = state.releaseExperiment
    ? runs.filter((run) => run.experimentId === state.releaseExperiment)
    : runs;
  $("agent-releases-empty").hidden = runs.length > 0;
  $("agent-releases-table").hidden = runs.length === 0;
  const baselineId = state.overview?.baseline?.runId;

  visible.forEach((run, index) => {
    const summary = run.summary;
    const previous = visible[index + 1];
    const delta = previous
      ? deltaInfo(summary.passAt1, previous.summary.passAt1)
      : { text: "—", className: "" };
    const isBaseline = Boolean(baselineId && summary.runId === baselineId);
    const row = document.createElement("tr");

    const checkCell = document.createElement("td");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = state.selectedReleases.has(run.bundle);
    check.addEventListener("change", () => {
      if (check.checked) state.selectedReleases.add(run.bundle);
      else state.selectedReleases.delete(run.bundle);
      updateReleaseSelection();
    });
    checkCell.appendChild(check);
    row.appendChild(checkCell);

    const releaseCell = el("td");
    const releaseLink = el("a", "row-title", formatTime(summary.completedAt));
    releaseLink.href = `#/agents/${encodeURIComponent(detail.profile.id)}/runs/${encodeURIComponent(run.bundle)}`;
    releaseCell.appendChild(releaseLink);
    releaseCell.appendChild(el("div", "row-sub", shortBundle(run.bundle)));
    row.appendChild(releaseCell);

    const statusCell = el("td");
    statusCell.appendChild(pill(summary.status));
    row.appendChild(statusCell);
    const baselineCell = el("td");
    if (isBaseline) baselineCell.appendChild(pill("completed", "baseline"));
    else baselineCell.appendChild(el("span", "meta", "—"));
    row.appendChild(baselineCell);
    row.appendChild(el("td", "row-sub", run.experimentId || "—"));
    row.appendChild(el("td", "", `${percent(summary.passAt1)} (${summary.totalTrials})`));
    const deltaCell = el("td", delta.className, delta.text);
    row.appendChild(deltaCell);
    row.appendChild(el("td", "", String(summary.hardGateViolations ?? 0)));
    row.appendChild(el("td", "", formatTime(summary.completedAt)));

    const actions = el("td");
    const group = el("div", "row-actions");
    const open = el("a", "button secondary", "Open");
    open.href = `#/agents/${encodeURIComponent(detail.profile.id)}/runs/${encodeURIComponent(run.bundle)}`;
    group.appendChild(open);
    if (!isBaseline && summary.runId) {
      const setBaseline = el("button", "button secondary", "Set baseline");
      setBaseline.type = "button";
      setBaseline.addEventListener("click", async () => {
        const suffix = detail.suite?.id ? `?suite=${encodeURIComponent(detail.suite.id)}` : "";
        try {
          await api(`/api/profiles/${encodeURIComponent(detail.profile.id)}/baseline${suffix}`, {
            method: "POST",
            body: { runId: summary.runId, label: shortBundle(run.bundle) },
          });
          toast("Baseline updated.");
          state.overview = null;
          renderReleases();
          void loadProfileOverview(detail);
        } catch (error) {
          toast(error.message);
        }
      });
      group.appendChild(setBaseline);
    }
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  });
  updateReleaseSelection();
}

function updateReleaseSelection() {
  $("release-selection").textContent = `${state.selectedReleases.size} selected`;
  $("release-compare").disabled = state.selectedReleases.size < 2;
}

function providerConnection(detail) {
  const selected = selectedConnection(detail);
  if (selected?.health?.status === "online") return selected;
  return onlineConnections()[0];
}

function renderProviderPanel(detail) {
  const current = $("provider-current");
  const hint = $("provider-hint");
  const form = $("provider-form");
  if (!current || !hint || !form) return;
  const connection = providerConnection(detail);
  if (!connection) {
    current.textContent = "No server";
    hint.textContent = "Connect a server to configure a model provider.";
    form.hidden = true;
    return;
  }
  if (state.provider.connectionId !== connection.id || state.provider.loading) {
    current.textContent = "Loading…";
    hint.textContent = `Loading provider settings from ${displayServerLabel(connection)}…`;
    form.hidden = true;
    return;
  }
  if (state.provider.error) {
    current.textContent = "Unavailable";
    hint.textContent = state.provider.error;
    form.hidden = true;
    return;
  }
  const data = state.provider.data;
  if (!data) {
    current.textContent = "Unavailable";
    hint.textContent = "Provider settings are not available.";
    form.hidden = true;
    return;
  }

  const saved = data.provider;
  const presets = Array.isArray(data.presets) ? data.presets : [];
  const presetSelect = $("provider-preset");
  presetSelect.replaceChildren();
  option(presetSelect, "", "Choose a provider");
  for (const preset of presets) option(presetSelect, preset.id, preset.name || preset.id);
  presetSelect.value = saved?.provider || "";

  const preset = presets.find((item) => item.id === presetSelect.value);
  $("provider-base-url").value = saved?.baseUrl || preset?.defaultBaseUrl || "";
  $("provider-model").value = saved?.model || detail.profile.agent.model.model || "";
  $("provider-api-key").value = "";
  $("provider-api-key").placeholder = saved?.hasApiKey ? "Leave blank to keep the saved key" : "Provider API key";
  $("provider-status").textContent = "";
  current.textContent = saved
    ? `${saved.name || saved.provider} · ${saved.model || "no model"}${saved.hasApiKey ? " · key saved" : ""}`
    : "Not configured";
  hint.textContent = `Credentials are stored on ${displayServerLabel(connection)} for this tenant. This profile requests ${detail.profile.agent.model.model}.`;
  form.hidden = false;
}

async function ensureProviderConfig(detail, force = false) {
  const connection = providerConnection(detail);
  if (!connection) {
    state.provider = { connectionId: null, loading: false, error: null, data: null };
    renderProviderPanel(detail);
    return;
  }
  if (!force && state.provider.connectionId === connection.id) {
    renderProviderPanel(detail);
    return;
  }
  if (connection.health?.role && connection.health.role !== "admin") {
    state.provider = {
      connectionId: connection.id,
      loading: false,
      error: "This server key does not have admin access to provider settings. Use an admin API key or configure the provider in the agent server UI.",
      data: null,
    };
    renderProviderPanel(detail);
    return;
  }
  state.provider = { connectionId: connection.id, loading: true, error: null, data: null };
  renderProviderPanel(detail);
  try {
    const data = await api(`/api/connections/${encodeURIComponent(connection.id)}/provider`);
    if (state.profile?.profile?.id !== detail.profile.id) return;
    state.provider = { connectionId: connection.id, loading: false, error: null, data };
  } catch (error) {
    if (state.profile?.profile?.id !== detail.profile.id) return;
    state.provider = {
      connectionId: connection.id,
      loading: false,
      error: translateServerError(error.message),
      data: null,
    };
  }
  if (state.profile?.profile?.id === detail.profile.id) renderProviderPanel(detail);
}

async function saveProvider(event) {
  event.preventDefault();
  const detail = state.profile;
  const connection = providerConnection(detail);
  if (!detail || !connection) {
    toast("Connect a server first.");
    return;
  }
  const provider = $("provider-preset").value;
  if (!provider) {
    toast("Choose a provider.");
    return;
  }
  const status = $("provider-status");
  status.classList.remove("warn");
  status.textContent = "Saving…";
  try {
    const result = await api(`/api/connections/${encodeURIComponent(connection.id)}/provider`, {
      method: "PUT",
      body: {
        provider,
        baseUrl: $("provider-base-url").value.trim(),
        model: $("provider-model").value.trim(),
        apiKey: $("provider-api-key").value.trim(),
      },
    });
    state.provider = {
      connectionId: connection.id,
      loading: false,
      error: null,
      data: { ...state.provider.data, provider: result.provider },
    };
    renderProviderPanel(detail);
    toast("Model provider saved.");
  } catch (error) {
    status.classList.add("warn");
    status.textContent = translateServerError(error.message, detail.profile.agent.model.model);
  }
}

async function testProvider() {
  const detail = state.profile;
  const connection = providerConnection(detail);
  if (!detail || !connection) {
    toast("Connect a server first.");
    return;
  }
  const provider = $("provider-preset").value;
  if (!provider) {
    toast("Choose a provider.");
    return;
  }
  const status = $("provider-status");
  status.classList.remove("warn");
  status.textContent = "Testing…";
  try {
    const result = await api(`/api/connections/${encodeURIComponent(connection.id)}/provider/test`, {
      method: "POST",
      body: {
        provider,
        baseUrl: $("provider-base-url").value.trim(),
        model: $("provider-model").value.trim(),
        apiKey: $("provider-api-key").value.trim(),
      },
    });
    status.textContent = `Provider reachable${Number.isFinite(result.models) ? ` · ${result.models} models` : ""}.`;
  } catch (error) {
    status.classList.add("warn");
    status.textContent = translateServerError(error.message, detail.profile.agent.model.model);
  }
}

function openProviderSettings() {
  setAgentTab("settings", { forceProvider: true });
  requestAnimationFrame(() => $("provider-panel")?.scrollIntoView({ behavior: "smooth", block: "start" }));
}

function renderSettings() {
  const detail = state.profile;
  if (!detail) return;
  const profile = detail.profile;

  const suiteSelect = $("setting-suite");
  suiteSelect.replaceChildren();
  option(suiteSelect, "", "No scenario suite");
  for (const suite of state.suites) {
    if (suite.error) continue;
    option(suiteSelect, suite.path, `${suite.title || suite.id} · ${suite.taskCount} tasks`);
  }
  suiteSelect.value = detail.settings?.suitePath || "";

  const connectionSelect = $("setting-connection");
  connectionSelect.replaceChildren();
  option(connectionSelect, "", "No default server");
  for (const connection of state.connections) {
    const online = connection.health?.status === "online";
    option(connectionSelect, connection.id, `${displayServerLabel(connection)}${online ? "" : " (offline)"}`);
  }
  connectionSelect.value = detail.settings?.connectionId || "";

  $("setting-trials").value = String(detail.settings?.trials || 1);
  $("setting-concurrency").value = String(detail.settings?.concurrency || 4);

  const config = $("agent-config");
  config.replaceChildren();
  const add = (label, value) => {
    config.appendChild(el("dt", "", label));
    const dd = el("dd");
    if (value instanceof Node) dd.appendChild(value);
    else dd.textContent = value || "—";
    config.appendChild(dd);
  };
  add("Profile id", profile.id);
  add("Agent", profile.agent.name);
  add("Model", profile.agent.model.model);
  add("Scenario suite", detail.suite?.title || "Not bound");
  add("Tools", String(profile.agent.tools?.length ?? profile.agent.builtinTools?.length ?? 0));
  add("Knowledge bases", (profile.agent.knowledgeBases || []).map((kb) => kb.name).join(", ") || "None");
  const instructions = document.createElement("details");
  instructions.appendChild(el("summary", "", "Instructions"));
  instructions.appendChild(el("pre", "code", profile.agent.instructions));
  add("Instructions", instructions);
  const metadata = document.createElement("details");
  metadata.appendChild(el("summary", "", "Metadata"));
  metadata.appendChild(el("pre", "code", JSON.stringify(profile.agent.metadata || {}, null, 2)));
  add("Metadata", metadata);
  $("agent-path").textContent = profile.path || "";

  const deploySelect = $("deploy-connection");
  deploySelect.replaceChildren();
  for (const connection of state.connections) {
    const online = connection.health?.status === "online";
    const item = option(deploySelect, connection.id, `${displayServerLabel(connection)}${online ? "" : " (offline)"}`);
    item.disabled = !online;
  }
  if (onlineConnections().length === 0) option(deploySelect, "", "No server online");
  const preferredServer = state.connections.find((connection) =>
    connection.id === detail.settings?.connectionId && connection.health?.status === "online",
  );
  deploySelect.value = preferredServer?.id || onlineConnections()[0]?.id || "";
  $("agent-deploy").disabled = onlineConnections().length === 0;

  renderProviderPanel(detail);
  if (state.profileTab === "settings") void ensureProviderConfig(detail);
}

function chatErrorText(error) {
  if (!error) return "";
  const raw = typeof error === "string"
    ? error
    : typeof error === "object"
      ? String(error.message || error.code || JSON.stringify(error))
      : String(error);
  if (/UNAUTHORIZED|agent key is invalid|revoked/i.test(raw)) {
    return `${raw} — the MCP credential baked into this deployed version expired or was revoked. Redeploy the profile (or give that MCP connection a long-lived API key) to refresh it.`;
  }
  return raw;
}

function chatBasePath() {
  return `/api/agent-profiles/${encodeURIComponent(state.chat.profileId)}/chat/sessions`;
}

function stopChatPolling() {
  stopChatStream();
  if (state.chat?.timer) {
    clearTimeout(state.chat.timer);
    state.chat.timer = null;
  }
}

function resetChatConversation() {
  if (!state.chat) return;
  stopChatPolling();
  stopChatStream();
  state.chat.lanes = new Map();
  state.chat.seenEvents = new Set();
  state.chat.draft = null;
  state.chat.rootRunId = "";
  state.chat.terminal = false;
  state.chat.activityUserExpanded = null;
  state.chat.lifecycleSeen = new Set();
  state.chat.sessionId = "";
  state.chat.messages = [];
  state.chat.activity = [];
  state.chat.activityAfter = "";
  state.chat.approvals = [];
  state.chat.contextUsage = null;
  state.chat.pendingUser = "";
  state.chat.sessionModel = null;
  try {
    history.replaceState(null, "", `#/profiles/${state.chat.profileId}/chat`);
  } catch {}
  renderChatMessages();
  renderChatActivity();
  renderChatApprovals();
  renderChatContext();
  const stop = $("chat-stop");
  if (stop) stop.hidden = true;
}

async function openChat(profileId, sessionIdFromQuery = "") {
  stopChatPolling();
  await loadBase();
  let profile;
  try {
    profile = (await api(`/api/agent-profiles/${encodeURIComponent(profileId)}`)).profile;
  } catch (error) {
    toast(error.message);
    navigate("/agents");
    return;
  }
  let deployments = [];
  try {
    deployments = (await api(`/api/agent-profiles/${encodeURIComponent(profileId)}/deployments`)).deployments || [];
  } catch {
    deployments = [];
  }
  const deployedRecords = deployments.filter((entry) => entry.status === "deployed");
  const deploymentByConnection = new Map();
  for (const record of deployedRecords) {
    if (!deploymentByConnection.has(record.connectionId)) deploymentByConnection.set(record.connectionId, record);
  }

  state.chat = {
    profileId,
    profile,
    deployments: deployedRecords,
    connectionId: deploymentByConnection.keys().next().value || "",
    sessionId: sessionIdFromQuery || "",
    messages: [],
    activity: [],
    activityAfter: "",
    approvals: [],
    contextUsage: null,
    pendingUser: "",
    sessionModel: null,
    timer: null,
    sending: false,
    lanes: new Map(),
    seenEvents: new Set(),
    draft: null,
    source: null,
    workTimer: null,
    rootRunId: "",
    terminal: false,
    lifecycleSeen: new Set(),
    activityUserExpanded: null,
    streamError: false,
  };

  $("chat-title").textContent = profile.title || profileId;
  $("chat-breadcrumb").textContent = profile.title || profileId;
  $("chat-back-edit").href = `#/profiles/${encodeURIComponent(profileId)}/edit`;

  const serverSelect = $("chat-server");
  serverSelect.replaceChildren();
  if (deploymentByConnection.size === 0) option(serverSelect, "", "No deployed server");
  for (const connectionId of deploymentByConnection.keys()) {
    const connection = (state.connections || []).find((item) => item.id === connectionId);
    option(serverSelect, connectionId, connection ? displayServerLabel(connection) : connectionId);
  }
  serverSelect.value = state.chat.connectionId;
  serverSelect.disabled = deploymentByConnection.size <= 1;

  const hasDeployment = deploymentByConnection.size > 0;
  $("chat-empty").hidden = hasDeployment;
  $("chat-layout").hidden = !hasDeployment;
  $("chat-context").hidden = !hasDeployment;
  if (!hasDeployment) {
    $("chat-empty-text").textContent = "This profile is not deployed anywhere yet. Deploy it, then come back to chat with the deployed agent.";
    $("chat-sub").textContent = "Not deployed yet";
    return;
  }
  updateChatHeader();
  await populateChatModels();
  if (state.chat.sessionId) {
    await pollChatOnce().catch(() => undefined);
    startChatStream();
  }
  renderChatMessages();
  renderChatActivity();
  try {
    const draftText = localStorage.getItem(`evals-chat-draft:${profileId}`);
    if (draftText) $("chat-input").value = draftText;
  } catch {}
  $("chat-input")?.focus();
}

function updateChatHeader() {
  const deployment = (state.chat.deployments || []).find((entry) => entry.connectionId === state.chat.connectionId);
  const connection = (state.connections || []).find((item) => item.id === state.chat.connectionId);
  const parts = [];
  if (deployment) parts.push(`Deployed v${deployment.version ?? 1} · ${String(deployment.contentHash || "").slice(0, 8)}`);
  if (connection) parts.push(displayServerLabel(connection));
  parts.push(state.chat.profile.agent?.model?.model || "model");
  $("chat-sub").textContent = parts.join(" · ");
}

async function populateChatModels() {
  const select = $("chat-model");
  if (!select || !state.chat) return;
  const defaultModel = state.chat.profile.agent?.model?.model || "";
  select.replaceChildren(option(select, "", `Deployed: ${defaultModel}`));
  let models = [];
  try {
    const providerConfigId = state.chat.profile.agent?.model?.providerConfigId;
    if (providerConfigId) {
      models = (await api(`/api/settings/providers/${encodeURIComponent(providerConfigId)}/models`)).models || [];
    } else {
      models = (await api(`/api/connections/${encodeURIComponent(state.chat.connectionId)}/models`)).models || [];
    }
  } catch {
    models = [];
  }
  for (const model of models) {
    const label = model.name && model.name !== model.id ? `${model.name} (${model.id})` : String(model.id);
    option(select, String(model.id), `${label}${model.free ? " · free" : ""}${model.contextLength ? ` · ${model.contextLength} ctx` : ""}`);
  }
  select.value = state.chat.sessionModel || "";
}

async function ensureChatSession() {
  if (state.chat.sessionId) return state.chat.sessionId;
  const model = $("chat-model")?.value || "";
  const result = await api(chatBasePath(), {
    method: "POST",
    body: {
      connectionId: state.chat.connectionId,
      ...(model ? { model } : {}),
    },
  });
  const session = result.session || {};
  state.chat.sessionId = session.sessionId || session.id || "";
  state.chat.sessionModel = model || null;
  try {
    history.replaceState(null, "", `#/profiles/${state.chat.profileId}/chat?session=${encodeURIComponent(state.chat.sessionId)}`);
  } catch {}
  return state.chat.sessionId;
}

function normalizeChatMessage(message) {
  const raw = message?.content ?? message?.text ?? "";
  const content = typeof raw === "string"
    ? raw
    : Array.isArray(raw)
      ? raw.map((part) => (typeof part === "string" ? part : part?.text || "")).join("")
      : "";
  return {
    id: String(message?.id || message?.messageId || ""),
    role: String(message?.role || "assistant"),
    content,
  };
}

function renderChatMessages() {
  const host = $("chat-messages");
  if (!host || !state.chat) return;
  host.replaceChildren();
  const messages = state.chat.messages || [];
  const pendingCovered = state.chat.pendingUser
    && messages.some((message) => message.role === "user" && message.content === state.chat.pendingUser);
  if (messages.length === 0 && !state.chat.pendingUser && !state.chat.draft?.text) {
    host.appendChild(el("p", "empty", "No messages yet. Say hello to the deployed agent."));
    return;
  }
  let previousAssistant = "";
  for (const message of messages) {
    const trimmed = (message.content || "").trim();
    if (message.role === "assistant" && trimmed && trimmed === previousAssistant) continue;
    previousAssistant = message.role === "assistant" ? trimmed : "";
    const bubble = el("div", `chat-msg ${message.role === "user" ? "user" : message.role === "system" ? "system" : "assistant"}`, message.content);
    host.appendChild(bubble);
  }
  if (state.chat.pendingUser && !pendingCovered) {
    host.appendChild(el("div", "chat-msg user", state.chat.pendingUser));
  }
  if (state.chat.draft?.text) {
    host.appendChild(el("div", "chat-msg assistant", state.chat.draft.text));
  }
  host.scrollTop = host.scrollHeight;
}

function formatChatTokens(value) {
  const tokens = Number(value) || 0;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  return tokens.toLocaleString();
}

function renderChatContext() {
  const panel = $("chat-context");
  const usage = state.chat?.contextUsage;
  if (!panel) return;
  if (!usage || !Number.isFinite(Number(usage.usageRatio))) {
    const label = $("chat-context-label");
    if (label) label.textContent = "—";
    const detail = $("chat-context-detail");
    if (detail) detail.textContent = "";
    return;
  }
  const ratio = Math.max(0, Math.min(1, Number(usage.usageRatio)));
  const percent = Math.round(ratio * 100);
  const windowTokens = Number(usage.effectiveContextWindow ?? usage.contextWindow ?? 0);
  const modelWindow = Number(usage.contextWindow ?? windowTokens);
  const usableTokens = Number(usage.usableTokens || windowTokens);
  const usedTokens = Number(usage.estimatedInputTokens ?? 0);
  const reserveTokens = Math.max(0, windowTokens - usableTokens);
  panel.hidden = false;
  panel.dataset.level = percent >= 95 ? "critical" : percent >= 80 ? "high" : percent >= 50 ? "medium" : "low";
  const label = $("chat-context-label");
  if (label) label.textContent = `${ratio > 0 && ratio < 0.01 ? "<1" : percent}% used`;
  $("chat-context-fill").style.width = `${ratio * 100}%`;
  const trigger = usage.trigger && usage.trigger !== "none" ? String(usage.trigger).replace(/_/g, " ") : "";
  const detail = $("chat-context-detail");
  if (!detail) return;
  detail.textContent = [
    `${usedTokens.toLocaleString()} / ${windowTokens.toLocaleString()} tokens`,
    modelWindow !== windowTokens ? `model window ${modelWindow.toLocaleString()}` : "",
    reserveTokens ? `reserve ${reserveTokens.toLocaleString()}` : "",
    trigger,
  ].filter(Boolean).join(" · ");
}

function chatUsageTotals(events) {
  const totals = { input: 0, output: 0, total: 0, cost: 0, seen: false };
  for (const event of events || []) {
    if (event.type === "context.usage") continue;
    const data = event.data || {};
    const usage = data.usage && typeof data.usage === "object" ? data.usage : data;
    for (const [key, field] of [["input", "inputTokens"], ["output", "outputTokens"], ["total", "totalTokens"], ["cost", "costUsd"]]) {
      const value = Number(usage[field]);
      if (Number.isFinite(value) && value > 0) {
        totals[key] += value;
        totals.seen = true;
      }
    }
  }
  return totals;
}

function renderChatUsage() {
  const host = $("chat-usage");
  if (!host || !state.chat) return;
  const totals = chatUsageTotals(state.chat.activity);
  const parts = [];
  if (totals.seen) {
    if (totals.total) parts.push(`${formatChatTokens(totals.total)} tokens`);
    else if (totals.input || totals.output) parts.push(`${formatChatTokens(totals.input + totals.output)} tokens`);
    if (totals.cost) parts.push(`$${totals.cost.toFixed(4)}`);
  }
  host.textContent = parts.join(" · ");
  host.hidden = parts.length === 0;
}

function chatActivitySummary(event, data) {
  if (event.type === "tool.catalog.loaded") return `Catalog loaded: ${Array.isArray(data.tools) ? data.tools.length : 0} tools`;
  if (event.type === "tool.search") return `Searching tools: ${data.query || "all"}`;
  if (event.type === "tool.loaded") return `Loaded ${Array.isArray(data.tools) ? data.tools.length : 0} tools`;
  if (event.type === "run.completed") return "Completed";
  if (event.type === "run.failed") return `Failed: ${data.message || "unknown error"}`;
  if (event.type === "run.cancelled") return `Cancelled${data.reason ? `: ${data.reason}` : ""}`;
  if (event.type === "tool.requested") return `Calling ${data.toolName || "tool"}`;
  if (event.type === "tool.completed") return data.isError ? `${data.toolName || "Tool"} failed` : `${data.toolName || "Tool"} completed`;
  if (event.type === "tool.denied") return `${data.toolName || "Tool"} denied`;
  if (event.type === "tool.timed_out") return `${data.toolName || "Tool"} timed out`;
  if (event.type === "tool.retried") return `Retrying ${data.toolName || "tool"}`;
  if (event.type === "context.usage") return `Context ${Math.round((Number(data.usageRatio) || 0) * 100)}% used`;
  if (event.type === "context.compacted") return "Context compacted";
  if (event.type === "context.maintained") return "Context maintained";
  if (event.type === "approval.requested") return `Approval requested: ${data.request?.toolName || "tool"}`;
  if (event.type === "approval.decided") return `Approval ${data.approved ? "approved" : "denied"}`;
  if (event.type === "approval.escalated") return "Approval escalated";
  if (event.type === "approval.expired") return "Approval expired";
  if (event.type === "run.delegated") return "Delegated to sub-agent";
  if (event.type === "session.spawned") return "Sub-session spawned";
  return String(data.summary || data.message || data.error || event.type);
}

function chatLaneKeyFor(event) {
  if (event.runId) return `run:${event.runId}`;
  if (event.sessionId) return `session:${event.sessionId}`;
  return `run:${state.chat.rootRunId || "root"}`;
}

function ensureChatLane(key, patch = {}) {
  if (!state.chat.lanes) state.chat.lanes = new Map();
  let lane = state.chat.lanes.get(key);
  if (!lane) {
    lane = {
      key,
      parentKey: null,
      runId: patch.runId || "",
      sessionId: patch.sessionId || "",
      agentId: patch.agentId || "",
      status: "running",
      startedAt: patch.startedAt || new Date().toISOString(),
      endedAt: "",
      steps: [],
      stepByKey: new Map(),
    };
    state.chat.lanes.set(key, lane);
  }
  if (patch.parentKey && !lane.parentKey) lane.parentKey = patch.parentKey;
  if (patch.runId && !lane.runId) lane.runId = patch.runId;
  if (patch.sessionId && !lane.sessionId) lane.sessionId = patch.sessionId;
  if (patch.agentId && !lane.agentId) lane.agentId = patch.agentId;
  if (patch.startedAt && (!lane.startedAt || patch.startedAt < lane.startedAt)) lane.startedAt = patch.startedAt;
  return lane;
}

function addChatStep(lane, step) {
  const existing = lane.stepByKey.get(step.key);
  if (existing) {
    Object.assign(existing, step, { startedAt: existing.startedAt || step.startedAt });
    return existing;
  }
  lane.stepByKey.set(step.key, step);
  lane.steps.push(step);
  return step;
}

function chatActivityDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function ingestChatEvent(event) {
  if (!state.chat || !event?.type) return;
  if (!state.chat.seenEvents) state.chat.seenEvents = new Set();
  const id = String(event.id ?? "");
  if (id) {
    if (state.chat.seenEvents.has(id)) return;
    state.chat.seenEvents.add(id);
    state.chat.activityAfter = id;
  }
  const ev = { ...event, createdAt: event.createdAt || event.created_at || "" };
  const data = ev.data || {};
  if (ev.type === "context.usage") {
    state.chat.contextUsage = { ...data };
    renderChatContext();
  }
  if (ev.type === "message.started") {
    state.chat.draft = { runId: data.runId || ev.runId || "", messageId: data.messageId || "", text: "" };
    renderChatMessages();
    return;
  }
  if (ev.type === "text.delta") {
    const messageId = data.messageId || state.chat.draft?.messageId || "";
    if (!state.chat.draft || state.chat.draft.messageId !== messageId) {
      state.chat.draft = { runId: data.runId || ev.runId || "", messageId, text: "" };
    }
    state.chat.draft.text += data.delta || "";
    renderChatMessages();
    return;
  }
  if (ev.type === "message.completed") {
    if (state.chat.draft && (!data.messageId || state.chat.draft.messageId === data.messageId)) {
      state.chat.draft = null;
      renderChatMessages();
    }
    void pollChatOnce().catch(() => undefined);
    return;
  }
  if (ev.runId && !state.chat.rootRunId) state.chat.rootRunId = ev.runId;
  const knownRunIds = new Set([...state.chat.lanes.values()].map((lane) => lane.runId).filter(Boolean));
  if (state.chat.rootRunId) knownRunIds.add(state.chat.rootRunId);
  const belongs = !ev.runId
    || knownRunIds.has(ev.runId)
    || (ev.parentRunId && knownRunIds.has(ev.parentRunId))
    || ev.type === "run.delegated";
  if (!belongs) return;

  if (!state.chat.lifecycleSeen) state.chat.lifecycleSeen = new Set();
  const lifecycleKey = `${ev.type}:${ev.runId || ""}:${data.turn ?? ""}`;
  if (["tool.catalog.loaded", "run.started", "run.completed", "run.failed", "run.cancelled", "context.usage"].includes(ev.type)) {
    if (state.chat.lifecycleSeen.has(lifecycleKey)) return;
    state.chat.lifecycleSeen.add(lifecycleKey);
  }
  state.chat.activity.push(ev);
  const parentLane = ev.parentRunId
    ? [...state.chat.lanes.values()].find((lane) => lane.runId === ev.parentRunId)
    : null;
  const lane = ensureChatLane(chatLaneKeyFor(ev), {
    runId: ev.runId || "",
    sessionId: ev.sessionId || "",
    agentId: ev.agentId || data.agentId || data.childAgentId || "",
    parentKey: parentLane?.key || null,
    startedAt: ev.createdAt || "",
  });
  if (ev.type === "run.delegated" && data.childRunId) {
    ensureChatLane(`run:${data.childRunId}`, { runId: data.childRunId, agentId: data.childAgentId || "", parentKey: lane.key, startedAt: ev.createdAt || "" });
  }
  if (ev.type === "approval.requested") lane.status = "waiting";
  else if (ev.type === "run.completed") { lane.status = "completed"; lane.endedAt = ev.createdAt; }
  else if (ev.type === "run.failed") { lane.status = "failed"; lane.endedAt = ev.createdAt; }
  else if (ev.type === "run.cancelled") { lane.status = "cancelled"; lane.endedAt = ev.createdAt; }
  else if (lane.status === "completed" || lane.status === "failed" || lane.status === "cancelled") lane.status = "running";

  if (ev.type === "run.started") {
    lane.status = "running";
    renderChatActivity();
    return;
  }
  const callId = data.callId || ev.id;
  if (String(ev.type).startsWith("tool.")) {
    const existing = lane.stepByKey.get(`tool:${callId}`);
    addChatStep(lane, {
      key: `tool:${callId}`,
      summary: chatActivitySummary(ev, data),
      status: ev.type === "tool.requested" ? "running" : ev.type === "tool.completed" && !data.isError ? "completed" : ev.type === "tool.retried" ? "running" : ["tool.catalog.loaded", "tool.search", "tool.loaded"].includes(ev.type) ? "completed" : "failed",
      at: ev.createdAt || existing?.at || "",
      data: { ...(existing?.data || {}), ...data },
    });
  } else if (ev.type === "context.usage") {
    const key = `context.usage:${ev.runId || ""}:${data.turn ?? ""}`;
    if (!lane.stepByKey.has(key)) {
      addChatStep(lane, { key, summary: chatActivitySummary(ev, data), status: "completed", at: ev.createdAt || "", data });
    }
  } else if (ev.type === "tool.catalog.loaded") {
    const key = `tool.catalog.loaded:${ev.runId || ""}`;
    if (!lane.stepByKey.has(key)) {
      addChatStep(lane, { key, summary: chatActivitySummary(ev, data), status: "completed", at: ev.createdAt || "", data });
    }
  } else if (!String(ev.type).startsWith("model.")) {
    addChatStep(lane, {
      key: String(ev.id || `${ev.type}:${lane.steps.length}`),
      summary: chatActivitySummary(ev, data),
      status: ev.type === "approval.requested" ? "waiting" : ev.type.endsWith("failed") || ev.type === "approval.expired" ? "failed" : "completed",
      at: ev.createdAt || "",
      data,
    });
  } else {
    addChatStep(lane, {
      key: String(ev.id || `${ev.type}:${lane.steps.length}`),
      summary: chatActivitySummary(ev, data),
      status: "completed",
      at: ev.createdAt || "",
      data,
    });
  }

  const isRootTerminal = ["run.completed", "run.failed", "run.cancelled"].includes(ev.type) && ev.runId === state.chat.rootRunId;
  if (isRootTerminal) {
    state.chat.terminal = true;
    if (state.chat.workTimer) { clearInterval(state.chat.workTimer); state.chat.workTimer = null; }
  }
  renderChatActivity();
  renderChatUsage();
}

function stopChatStream() {
  if (state.chat?.source) {
    state.chat.source.close();
    state.chat.source = null;
  }
  if (state.chat?.workTimer) {
    clearInterval(state.chat.workTimer);
    state.chat.workTimer = null;
  }
}

const CHAT_STREAM_EVENT_TYPES = [
  "message.started", "text.delta", "message.completed",
  "context.usage", "context.compacted", "context.maintained",
  "tool.requested", "tool.completed", "tool.denied", "tool.timed_out", "tool.retried",
  "tool.catalog.loaded", "tool.search", "tool.loaded",
  "approval.requested", "approval.decided", "approval.escalated", "approval.expired",
  "run.started", "run.completed", "run.failed", "run.cancelled", "run.delegated", "run.wrapup_started",
  "session.spawned",
];

function startChatStream() {
  stopChatStream();
  if (!state.chat?.sessionId) return;
  const url = `${chatBasePath()}/${encodeURIComponent(state.chat.sessionId)}/events/stream?connectionId=${encodeURIComponent(state.chat.connectionId)}`;
  let source;
  try {
    source = new EventSource(url);
  } catch {
    return;
  }
  state.chat.source = source;
  const handle = (message) => {
    try {
      const frame = JSON.parse(message.data);
      const row = frame && typeof frame === "object" ? frame : {};
      ingestChatEvent({
        ...row,
        id: String(row.id ?? ""),
        type: message.type || row.type || "",
        runId: row.runId || row.data?.runId || "",
        sessionId: row.sessionId || row.data?.sessionId || "",
        parentRunId: row.parentRunId || "",
        createdAt: row.createdAt || row.created_at || "",
        data: row.data && typeof row.data === "object" ? row.data : row,
      });
    } catch {
      // Ignore malformed frames.
    }
  };
  for (const type of CHAT_STREAM_EVENT_TYPES) source.addEventListener(type, handle);
  source.onopen = () => {
    if (state.chat) state.chat.streamError = false;
    renderChatActivity();
  };
  source.onerror = () => {
    if (state.chat) state.chat.streamError = true;
    renderChatActivity();
  };
  state.chat.workTimer = setInterval(() => renderChatActivity(), 1000);
}

function renderChatActivity() {
  const card = $("chat-activity-card");
  const host = $("chat-activity");
  if (!card || !host || !state.chat) return;
  if (!state.chat.lanes) state.chat.lanes = new Map();
  const lanes = [...state.chat.lanes.values()];
  const stepCount = lanes.reduce((count, lane) => count + lane.steps.length, 0);
  const runningLanes = lanes.filter((lane) => lane.status === "running" || lane.status === "waiting");
  const active = !state.chat.terminal && runningLanes.length > 0;
  card.hidden = stepCount === 0 && !active;
  if (card.hidden) return;

  const rootLane = lanes.find((lane) => lane.runId === state.chat.rootRunId) || lanes[0];
  const started = rootLane?.startedAt ? new Date(rootLane.startedAt).getTime() : 0;
  const ended = rootLane?.endedAt ? new Date(rootLane.endedAt).getTime() : active ? Date.now() : 0;
  const durationMs = started && ended ? ended - started : 0;
  const waiting = runningLanes.some((lane) => lane.status === "waiting");
  const failed = rootLane?.status === "failed";
  const cancelled = rootLane?.status === "cancelled";
  const workingSeconds = active && started ? Math.max(0, Math.round((Date.now() - started) / 1000)) : 0;
  $("chat-activity-title").textContent = active
    ? waiting ? `Waiting for approval${workingSeconds ? ` · ${workingSeconds}s` : ""}` : `Working${workingSeconds ? ` · ${workingSeconds}s` : ""}`
    : failed ? "Run failed" : cancelled ? "Run cancelled" : durationMs ? `Worked for ${chatActivityDuration(durationMs)}` : "Completed";
  const childCount = lanes.filter((lane) => lane.parentKey).length;
  $("chat-activity-meta").textContent = [
    stepCount ? `${stepCount} step${stepCount === 1 ? "" : "s"}` : "",
    childCount ? `${childCount} subagent${childCount === 1 ? "" : "s"}` : "",
    state.chat.streamError ? "reconnecting…" : "",
  ].filter(Boolean).join(" · ");

  const expanded = state.chat.activityUserExpanded ?? !state.chat.terminal;
  $("chat-activity-toggle").setAttribute("aria-expanded", String(expanded));
  host.replaceChildren();
  if (!expanded) return;
  const renderLane = (lane, depth) => {
    if (depth > 4) return;
    const wrap = el("div", "");
    if (depth > 0) wrap.style.marginLeft = `${depth * 14}px`;
    const header = el("div", "chat-trace-row");
    const deployment = (state.chat.deployments || []).find((entry) => entry.connectionId === state.chat.connectionId);
    const laneName = lane.agentId && deployment && lane.agentId === deployment.agentId ? (state.chat.profile.agent?.name || "Agent") : lane.agentId ? lane.agentId.slice(0, 8) : "Agent";
    header.append(el("span", "trace-summary", laneName), el("span", "row-sub", lane.status));
    wrap.appendChild(header);
    for (const step of lane.steps) {
      const row = el("div", "chat-trace-row");
      row.style.marginLeft = `${depth * 14}px`;
      const dot = el("span", `chat-step-dot ${step.status || "completed"}`);
      const body = el("span", "trace-summary");
      body.appendChild(el("span", "", step.summary));
      const detailSource = step.data?.result ?? step.data?.arguments ?? step.data?.args;
      if (detailSource !== undefined) {
        const details = document.createElement("details");
        details.appendChild(el("summary", "", "Details"));
        details.appendChild(el("pre", "", JSON.stringify(detailSource, null, 2).slice(0, 600)));
        body.appendChild(details);
      }
      const metaParts = [step.at ? new Date(step.at).toLocaleTimeString() : "", step.status].filter(Boolean);
      row.append(dot, body, el("span", "row-sub", metaParts.join(" · ")));
      wrap.appendChild(row);
    }
    for (const child of lanes.filter((item) => item.parentKey === lane.key)) renderLane(child, depth + 1);
    host.appendChild(wrap);
  };
  if (rootLane) renderLane(rootLane, 0);
  for (const lane of lanes) {
    if (lane !== rootLane && !lane.parentKey) renderLane(lane, 0);
  }
}

function renderChatApprovals() {
  const host = $("chat-approvals");
  if (!host || !state.chat) return;
  host.replaceChildren();
  for (const approval of state.chat.approvals || []) {
    const toolName = approval.tool_name || approval.toolName || approval.request?.toolName || "tool";
    const card = el("div", "chat-approval");
    card.append(
      el("div", "", `Approval needed: ${toolName}`),
      el("span", "row-sub", [approval.risk ? `risk ${approval.risk}` : "", approval.status || "pending"].filter(Boolean).join(" · ")),
    );
    const actions = el("div", "row-actions");
    const approve = el("button", "button primary", "Approve");
    approve.type = "button";
    approve.addEventListener("click", () => void decideChatApproval(approval.id, true));
    const deny = el("button", "button secondary", "Deny");
    deny.type = "button";
    deny.addEventListener("click", () => void decideChatApproval(approval.id, false));
    actions.append(approve, deny);
    card.appendChild(actions);
    host.appendChild(card);
  }
}

async function decideChatApproval(approvalId, approved) {
  try {
    await api(`/api/agent-profiles/${encodeURIComponent(state.chat.profileId)}/chat/approvals/${encodeURIComponent(approvalId)}/decision`, {
      method: "POST",
      body: { connectionId: state.chat.connectionId, approved },
    });
    await pollChatOnce().catch(() => undefined);
  } catch (error) {
    toast(error.message);
  }
}

async function pollChatOnce() {
  if (!state.chat?.sessionId) return false;
  const { profileId, connectionId, sessionId } = state.chat;
  const base = `/api/agent-profiles/${encodeURIComponent(profileId)}/chat/sessions/${encodeURIComponent(sessionId)}`;
  const [detail, events, approvalsPayload] = await Promise.all([
    api(`${base}?connectionId=${encodeURIComponent(connectionId)}&limit=100`),
    (state.chat.source && state.chat.source.readyState === 1)
      ? Promise.resolve({ events: [] })
      : api(`${base}/activity?connectionId=${encodeURIComponent(connectionId)}&limit=200${state.chat.activityAfter ? `&after=${encodeURIComponent(state.chat.activityAfter)}` : ""}`).catch(() => ({ events: [] })),
    api(`/api/agent-profiles/${encodeURIComponent(profileId)}/chat/approvals?connectionId=${encodeURIComponent(connectionId)}&sessionId=${encodeURIComponent(sessionId)}`).catch(() => ({ approvals: [] })),
  ]);
  state.chat.messages = (detail.messages || []).map(normalizeChatMessage);
  const sessionModel = detail.session?.model ?? detail.session?.descriptor?.model ?? null;
  if (sessionModel !== undefined && sessionModel !== state.chat.sessionModel) {
    state.chat.sessionModel = sessionModel;
    const select = $("chat-model");
    if (select) select.value = sessionModel || "";
  }
  for (const event of events.events || []) ingestChatEvent(event);
  state.chat.approvals = approvalsPayload.approvals || [];
  renderChatMessages();
  renderChatActivity();
  renderChatApprovals();
  renderChatContext();
  renderChatUsage();
  const chatError = $("chat-error");
  if (chatError) {
    const message = detail.latestRun?.status === "failed" ? chatErrorText(detail.latestRun.error) : "";
    chatError.hidden = !message;
    const errorText = $("chat-error-text");
    if (errorText) errorText.textContent = message;
    const redeploy = $("chat-redeploy");
    if (redeploy) redeploy.hidden = !message;
  }
  const runStatus = String(detail.latestRun?.status || "");
  const running = ["running", "queued", "pending"].includes(runStatus);
  const stop = $("chat-stop");
  if (stop) stop.hidden = !running;
  const traceStatus = $("chat-trace-status");
  if (traceStatus) traceStatus.textContent = running ? `${detail.latestRun?.phase || runStatus}` : runStatus;
  return running;
}

function startChatPolling() {
  stopChatPolling();
  let attempts = 0;
  const tick = async () => {
    attempts += 1;
    let running = false;
    try {
      running = await pollChatOnce();
    } catch {
      running = false;
    }
    if (!state.chat) return;
    const replied = (state.chat.messages || []).some((message) => message.role === "assistant" && message.content.trim());
    if ((!running && attempts >= 3 && replied) || attempts >= 60) {
      stopChatPolling();
      return;
    }
    state.chat.timer = setTimeout(tick, 900);
  };
  void tick();
}

async function sendChatMessage(text) {
  const content = text.trim();
  if (!content || state.chat?.sending) return;
  state.chat.sending = true;
  const sendBtn = $("chat-send");
  if (sendBtn) sendBtn.disabled = true;
  try {
    const sessionId = await ensureChatSession();
    state.chat.pendingUser = content;
    renderChatMessages();
    const result = await api(`${chatBasePath()}/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: { connectionId: state.chat.connectionId, content, idempotencyKey: crypto.randomUUID() },
    });
    state.chat.pendingUser = "";
    state.chat.rootRunId = result.runId || state.chat.rootRunId;
    state.chat.lanes = new Map();
    state.chat.activity = [];
    state.chat.terminal = false;
    state.chat.draft = null;
    startChatStream();
    startChatPolling();
  } catch (error) {
    state.chat.pendingUser = "";
    renderChatMessages();
    toast(translateServerError(error.message, state.chat.profile?.agent?.model?.model));
  } finally {
    state.chat.sending = false;
    if (sendBtn) sendBtn.disabled = false;
  }
}

async function openStoredRunDialog(stored) {
  const suiteId = stored?.agent?.metadata?.evalSuite || "";
  await loadBase();
  let suiteDetail = null;
  if (suiteId) {
    try {
      suiteDetail = (await api(`/api/suites/${encodeURIComponent(suiteId)}`)).suite;
    } catch (error) {
      toast(error.message);
      return;
    }
  }
  const deployment = (state.profileDeployments || {})[stored.id];
  state.runStoredProfileId = stored.id;
  state.profile = {
    profile: { id: stored.id, title: stored.title || stored.id, agent: { name: stored.agent?.name || stored.id, model: stored.agent?.model || {} } },
    suite: suiteDetail ? { id: suiteDetail.id, title: suiteDetail.title } : { id: "", title: "No suite chosen" },
    scenarios: suiteDetail?.tasks || [],
    settings: { connectionId: deployment?.status === "deployed" ? deployment.connectionId : "", trials: 1, concurrency: 4 },
  };
  const suiteSelect = $("run-suite-select");
  if (suiteSelect) {
    suiteSelect.replaceChildren(option(suiteSelect, "", "Choose a suite"));
    for (const entry of state.suites || []) {
      if (entry?.id) option(suiteSelect, String(entry.id), entry.title ? `${entry.title} (${entry.id})` : String(entry.id));
    }
    suiteSelect.value = suiteId;
    suiteSelect.onchange = () => {
      const next = suiteSelect.value;
      if (next) void openStoredRunDialog({ ...stored, agent: { ...stored.agent, metadata: { ...(stored.agent?.metadata || {}), evalSuite: next } } });
    };
  }
  openRunDialog();
}

async function openRunForProfile(id) {
  state.runStoredProfileId = "";
  if (!state.profile || state.profile.profile.id !== id) {
    state.profile = await api(`/api/profiles/${encodeURIComponent(id)}`);
  }
  if (!state.profile.suite) {
    navigate(`/agents/${encodeURIComponent(id)}/settings`);
    toast("Choose a scenario suite before running this profile.");
    return;
  }
  openRunDialog();
}

function openRunDialog() {
  const detail = state.profile;
  if (!detail) return;
  if (!detail.suite) {
    toast("Choose a scenario suite in Settings first.");
    return;
  }
  $("run-profile-name").textContent = detail.profile.title;
  const suiteField = $("run-suite-field");
  if (suiteField) suiteField.hidden = !state.runStoredProfileId;
  $("run-suite-label").textContent = `${detail.suite.title || detail.suite.id} · ${detail.scenarios.length} scenario${detail.scenarios.length === 1 ? "" : "s"}`;

  const picker = $("run-scenarios");
  picker.replaceChildren();
  const updatePreflight = () => {
    const selected = [...picker.querySelectorAll("input[type=checkbox]:checked")].length;
    const connection = state.connections.find((item) => item.id === $("run-connection").value);
    const online = onlineConnections();
    const preflight = $("run-preflight");
    const hint = $("run-connection-hint");
    let canRun = Boolean(connection && connection.health?.status === "online" && selected > 0);
    $("run-open-connect").hidden = online.length > 0;
    $("run-start").disabled = !canRun;
    if (!connection) {
      preflight.textContent = online.length > 0
        ? "Choose a server to deploy and run this profile."
        : "No server is online. Start a local server or reconnect one.";
      hint.textContent = "";
      return;
    }
    if (connection.health?.status !== "online") {
      preflight.textContent = "This server is offline.";
      hint.textContent = translateServerError(connection.health?.error);
      return;
    }
    if (selected === 0) {
      preflight.textContent = "Select at least one scenario.";
      hint.textContent = "";
      return;
    }
    preflight.textContent = `Will deploy ${detail.profile.agent.name} to ${displayServerLabel(connection)} and run ${selected} scenario${selected === 1 ? "" : "s"}.`;
    hint.textContent = "The profile is applied or updated before the run.";
  };

  if (detail.scenarios.length === 0) {
    picker.appendChild(el("p", "empty", "This suite has no scenarios."));
  } else {
    const toolbar = el("div", "scenario-toolbar");
    toolbar.appendChild(el("span", "meta", "Scenarios"));
    const all = el("button", "button secondary", "All");
    all.type = "button";
    all.addEventListener("click", () => {
      for (const input of picker.querySelectorAll("input[type=checkbox]")) input.checked = true;
      updatePreflight();
    });
    const none = el("button", "button secondary", "None");
    none.type = "button";
    none.addEventListener("click", () => {
      for (const input of picker.querySelectorAll("input[type=checkbox]")) input.checked = false;
      updatePreflight();
    });
    toolbar.appendChild(all);
    toolbar.appendChild(none);
    picker.appendChild(toolbar);
    for (const scenario of detail.scenarios) {
      const label = el("label", "scenario-option");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = scenario.id;
      input.checked = true;
      input.addEventListener("change", updatePreflight);
      label.appendChild(input);
      const text = el("span");
      text.appendChild(el("strong", "", scenario.title));
      text.appendChild(el("small", "", scenario.id));
      label.appendChild(text);
      picker.appendChild(label);
    }
  }

  const connectionSelect = $("run-connection");
  const populateConnections = () => {
    const current = connectionSelect.value;
    connectionSelect.replaceChildren();
    option(connectionSelect, "", "Choose a server");
    for (const connection of state.connections) {
      const online = connection.health?.status === "online";
      const item = option(connectionSelect, connection.id, `${displayServerLabel(connection)}${online ? "" : " (offline)"}`);
      item.disabled = !online;
    }
    const preferred = state.connections.find((connection) =>
      connection.id === detail.settings?.connectionId && connection.health?.status === "online",
    );
    const currentConnection = state.connections.find((connection) => connection.id === current);
    connectionSelect.value = currentConnection?.id || preferred?.id || onlineConnections()[0]?.id || "";
    updatePreflight();
  };
  populateConnections();
  $("run-trials").value = String(detail.settings?.trials || 1);
  $("run-concurrency").value = String(detail.settings?.concurrency || 4);
  connectionSelect.onchange = updatePreflight;

  $("run-start").textContent = "Start run";
  updatePreflight();
  openDialog("run-dialog");
  if (onlineConnections().length === 0) {
    void loadBase({ freshHealth: true })
      .then(() => {
        if ($("run-dialog")?.open) populateConnections();
      })
      .catch(() => undefined);
  }
}

async function startProfileRun(event) {
  event.preventDefault();
  const detail = state.profile;
  if (!detail) return;
  const connectionId = $("run-connection").value;
  const connection = state.connections.find((item) => item.id === connectionId);
  if (!connection) {
    toast("Choose a server first.");
    return;
  }
  if (connection.health?.status !== "online") {
    toast(translateServerError(connection.health?.error) || "This server is offline.");
    return;
  }
  const selected = [...document.querySelectorAll("#run-scenarios input[type=checkbox]:checked")].map((input) => input.value);
  if (selected.length === 0) {
    toast("Select at least one scenario.");
    return;
  }
  const all = selected.length === detail.scenarios.length;
  const button = $("run-start");
  button.disabled = true;
  button.textContent = "Deploying and starting…";
  try {
    const isStored = Boolean(state.runStoredProfileId) || !state.profiles.some((item) => item.id === detail.profile.id);
    const run = await api(isStored
      ? `/api/agent-profiles/${encodeURIComponent(detail.profile.id)}/run`
      : `/api/profiles/${encodeURIComponent(detail.profile.id)}/run`, {
      method: "POST",
      body: {
        ...(isStored ? { suiteId: detail.suite?.id || $("run-suite-select")?.value || "" } : {}),
        connectionId,
        taskIds: all ? [] : selected,
        trials: Number($("run-trials").value) || 1,
        concurrency: Number($("run-concurrency").value) || 4,
      },
    });
    state.activeRun = {
      id: run.id,
      status: "running",
      log: "Deploying profile and starting…",
      profileId: detail.profile.id,
      profileTitle: detail.profile.title,
    };
    closeDialog("run-dialog");
    if (state.activeRunTimer) clearInterval(state.activeRunTimer);
    state.activeRunTimer = setInterval(() => void pollActiveRun(), 700);
    renderActiveRun();
    void pollActiveRun();
  } catch (error) {
    toast(translateServerError(error.message, detail.profile.agent.model.model));
    button.disabled = false;
    button.textContent = "Start run";
  }
}

function renderActiveRun() {
  const card = $("active-run");
  if (!state.activeRun) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const title = state.activeRun.profileTitle
    ? `${state.activeRun.profileTitle} · ${state.activeRun.id.slice(0, 8)}`
    : `Run ${state.activeRun.id.slice(0, 8)}`;
  $("active-run-title").textContent = title;
  $("active-run-status").className = `pill ${state.activeRun.status}`;
  $("active-run-status").textContent = state.activeRun.status;
  $("active-run-log").textContent = state.activeRun.log || "Starting…";
  $("active-run-log").scrollTop = $("active-run-log").scrollHeight;
  $("active-run-stop").disabled = state.activeRun.status !== "running";
}

async function pollActiveRun() {
  if (!state.activeRun) return;
  try {
    const run = await api(`/api/runs/${state.activeRun.id}`);
    state.activeRun = {
      ...state.activeRun,
      status: run.status,
      log: run.log || "",
      summary: run.summary,
      bundle: run.bundle,
      profileId: run.profileId || state.activeRun.profileId,
    };
    renderActiveRun();
    if (run.summary) {
      clearInterval(state.activeRunTimer);
      state.activeRunTimer = null;
      const bundle = run.bundle;
      const profileId = state.activeRun.profileId;
      let failureMessage = "";
      if (run.summary.status === "failed" && bundle) {
        try {
          const detail = await api(`/api/results/${encodeURIComponent(bundle)}`);
          const failed = (detail.trials || []).find((trial) => trial.execution?.error || trial.error);
          failureMessage = translateServerError(
            failed?.execution?.error || failed?.error || "",
            state.profile?.profile?.agent?.model?.model,
          );
        } catch {
          // Keep the generic status message.
        }
      }
      await loadBase();
      state.activeRun = null;
      renderActiveRun();
      toast(failureMessage ? `Run failed: ${failureMessage}` : `Run ${run.status}.`);
      if (profileId && bundle) navigate(`/agents/${encodeURIComponent(profileId)}/runs/${encodeURIComponent(bundle)}`);
      else if (bundle) navigate(`/runs/${encodeURIComponent(bundle)}`);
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

function updateReleaseCompare() {
  if (state.selectedReleases.size < 2 || !state.profile) return;
  const params = new URLSearchParams();
  for (const bundle of state.selectedReleases) params.append("bundles", bundle);
  navigate(`/agents/${encodeURIComponent(state.profile.profile.id)}/compare?${params}`);
}

async function renderCompare(profileId, query) {
  const bundles = query.getAll("bundles");
  const back = profileId ? `#/agents/${encodeURIComponent(profileId)}/releases` : "#/agents";
  $("compare-back").href = back;
  $("compare-back-button").href = back;
  const host = $("compare-body");
  host.replaceChildren();
  host.classList.remove("empty");
  if (bundles.length < 2) {
    host.className = "empty";
    host.textContent = "Select at least two releases from a profile.";
    $("compare-sub").textContent = "Select two or more releases.";
    return;
  }
  try {
    const payload = await api("/api/compare", { method: "POST", body: { bundles } });
    const comparison = payload.data;
    $("compare-sub").textContent = `${comparison.runs.length} releases compared`;
    const table = el("table", "data-table");
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of ["Task", ...bundles.map((bundle) => shortBundle(bundle))]) headRow.appendChild(el("th", "", label));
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
    const baselineRunId = state.results.find((result) => result.bundle === bundles[0])?.summary?.runId;
    const candidateRunId = state.results.find((result) => result.bundle === bundles[1])?.summary?.runId;
    if (baselineRunId && candidateRunId) {
      const payload = await optionalApi(
        `/api/compare/report?baseline=${encodeURIComponent(baselineRunId)}&candidate=${encodeURIComponent(candidateRunId)}`,
        null,
      );
      if (payload?.report) {
        renderCompareReport(payload.report);
        const task = payload.report.transitions.find((transition) =>
          ["regressed", "borderline", "security_regression"].includes(transition.classification)
        ) || payload.report.transitions[0];
        if (task) {
          const trace = await optionalApi(
            `/api/compare/trace?baseline=${encodeURIComponent(baselineRunId)}&candidate=${encodeURIComponent(candidateRunId)}&taskId=${encodeURIComponent(task.taskId)}&trial=1`,
            null,
          );
          if (trace) renderTraceDiff(trace, task);
        }
      }
    }
  } catch (error) {
    host.className = "empty";
    host.textContent = error.message;
  }
}

function renderCompareReport(report) {
  $("compare-report-panel").hidden = false;
  $("compare-report-meta").textContent = `${shortRunId(report.baselineRunId)} → ${shortRunId(report.candidateRunId)} · ${formatTime(report.generatedAt)}`;
  const provenance = $("compare-provenance");
  provenance.replaceChildren();
  const changes = Object.entries(report.provenanceDiff || {});
  if (changes.length === 0) provenance.appendChild(el("span", "meta", "No provenance changes."));
  for (const [key, value] of changes) {
    const item = el("div", "provenance-item");
    item.appendChild(el("strong", "", key.replaceAll("_", " ")));
    item.appendChild(document.createTextNode(`${String(value.baseline ?? "none")} → ${String(value.candidate ?? "none")}`));
    provenance.appendChild(item);
  }
  for (const warning of report.comparabilityWarnings || []) {
    const item = el("div", "provenance-item");
    item.appendChild(el("strong", "", "warning"));
    item.appendChild(document.createTextNode(warning));
    provenance.appendChild(item);
  }

  const cards = $("compare-transitions");
  cards.replaceChildren();
  const counts = report.counts || {};
  for (const [label, value, tone] of [
    ["regressed", counts.regressed, "failed"],
    ["security", counts.security_regression, "failed"],
    ["borderline", counts.borderline, "warning"],
    ["improved", counts.improved, "completed"],
    ["unchanged", (counts.unchanged_pass || 0) + (counts.unchanged_fail || 0), ""],
    ["infra errors", report.infraErrorCount, "warning"],
  ]) {
    const card = el("div", "metric-card");
    card.append(el("span", "", label), el("strong", tone, String(value ?? 0)));
    cards.appendChild(card);
  }

  const dimensions = $("compare-dimensions");
  dimensions.replaceChildren();
  for (const [dimension, delta] of Object.entries(report.dimensionDeltas || {})) {
    dimensions.appendChild(el("span", `dimension-chip${delta < 0 ? " active" : ""}`, `${dimension} ${delta >= 0 ? "+" : ""}${Number(delta).toFixed(3)}`));
  }

  const table = $("compare-regression-table");
  const body = $("compare-regressions");
  body.replaceChildren();
  table.hidden = (report.transitions || []).length === 0;
  for (const transition of report.transitions || []) {
    const row = document.createElement("tr");
    row.appendChild(el("td", "", transition.title || transition.taskId));
    row.appendChild(el("td", "", `${transition.baselinePassed}/${transition.baselineAttempts}`));
    row.appendChild(el("td", "", `${transition.candidatePassed}/${transition.candidateAttempts}`));
    row.appendChild(el("td", transition.deltaPp < 0 ? "bad" : "good", `${transition.deltaPp >= 0 ? "+" : ""}${transition.deltaPp.toFixed(1)}pp`));
    row.appendChild(el("td", "", transition.pValue !== undefined ? transition.pValue.toFixed(3) : "—"));
    row.appendChild(el("td", "", transition.classification));
    const actions = el("td");
    const group = el("div", "row-actions");
    const isNegative = ["regressed", "borderline", "security_regression"].includes(transition.classification);
    if (isNegative) {
      const confirm = el("button", "button secondary", "Re-run");
      confirm.type = "button";
      confirm.addEventListener("click", async () => {
        confirm.disabled = true;
        confirm.textContent = "Re-running…";
        try {
          const payload = await api(`/api/runs/${encodeURIComponent(report.candidateRunId)}/confirm`, { method: "POST", body: { trials: 10 } });
          const confirmedRunId = payload?.data?.runId;
          toast(confirmedRunId ? `Confirmation run complete · ${shortRunId(confirmedRunId)}` : "Confirmation run complete.");
        } catch (error) {
          confirm.disabled = false;
          confirm.textContent = "Re-run";
          toast(error.message);
        }
      });
      group.appendChild(confirm);
    }
    actions.appendChild(group);
    row.appendChild(actions);
    body.appendChild(row);
  }
}

function renderTraceDiff(payload, transition) {
  $("compare-trace-panel").hidden = false;
  $("compare-trace-meta").textContent = `${transition.title || transition.taskId} · ${payload.diff.classification}`;
  const host = $("compare-trace");
  host.replaceChildren();
  const summary = el("div", "pill-row");
  for (const [label, value] of [
    ["steps", payload.diff.stepDelta],
    ["tools", payload.diff.toolCallDelta],
    ["errors", payload.diff.toolErrorDelta],
    ["tokens", payload.diff.tokenDelta],
    ["latency", payload.diff.latencyDeltaMs],
  ]) {
    summary.appendChild(pill(value < 0 ? "completed" : value > 0 ? "warning" : "", `${label} ${value >= 0 ? "+" : ""}${value}`));
  }
  if (payload.diff.firstDivergence) {
    summary.appendChild(pill("warning", `diverges at step ${payload.diff.firstDivergence.step}: ${payload.diff.firstDivergence.reason}`));
  }
  host.appendChild(summary);
  const columns = el("div", "trace-columns");
  const renderTrace = (trace, title) => {
    const column = el("div", "trace-column");
    column.appendChild(el("h4", "", title));
    for (const step of trace.steps || []) {
      const row = el("div", "trace-step");
      row.appendChild(el("span", "meta", `Step ${step.step_id} · ${step.source}`));
      if (step.message) row.appendChild(el("div", "", String(step.message).slice(0, 300)));
      for (const call of step.tool_calls || []) {
        row.appendChild(el("div", "trace-tool", `${call.function_name}(${JSON.stringify(call.arguments).slice(0, 160)})`));
      }
      for (const observation of step.observation?.results || []) {
        const status = observation.extra?.status || "ok";
        row.appendChild(el("div", `trace-tool${status === "error" || status === "denied" ? " bad" : ""}`, `${status}: ${String(observation.content).slice(0, 180)}`));
      }
      column.appendChild(row);
    }
    return column;
  };
  columns.appendChild(renderTrace(payload.baseline, "Baseline"));
  columns.appendChild(renderTrace(payload.candidate, "Candidate"));
  host.appendChild(columns);
  const changes = el("div", "panel");
  changes.appendChild(el("h4", "", "Argument and observation changes"));
  for (const change of payload.diff.argumentChanges || []) {
    changes.appendChild(el("div", "trace-tool", `${change.toolName}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}`));
  }
  for (const change of payload.diff.observationChanges || []) {
    changes.appendChild(el("div", "trace-tool", `${change.toolCallId}: ${change.before || "none"} → ${change.after || "none"}`));
  }
  if ((payload.diff.argumentChanges || []).length === 0 && (payload.diff.observationChanges || []).length === 0) {
    changes.appendChild(el("span", "meta", "No argument or observation changes."));
  }
  host.appendChild(changes);
}

function confirmAction({ title = "Are you sure?", message = "", confirmLabel = "OK", cancelLabel = "Cancel", kicker = "Confirm" } = {}) {
  return new Promise((resolve) => {
    const dialog = $("confirm-dialog");
    $("confirm-kicker").textContent = kicker;
    $("confirm-title").textContent = title;
    $("confirm-message").textContent = message;
    const cancel = $("confirm-cancel");
    const ok = $("confirm-ok");
    cancel.textContent = cancelLabel;
    ok.textContent = confirmLabel;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.oncancel = null;
      closeDialog("confirm-dialog");
      resolve(value);
    };
    cancel.onclick = () => finish(false);
    $("confirm-x").onclick = () => finish(false);
    ok.onclick = () => finish(true);
    dialog.oncancel = (event) => {
      event.preventDefault();
      finish(false);
    };
    openDialog("confirm-dialog");
  });
}

async function deleteBundle(bundle, profileId) {
  const confirmed = await confirmAction({
    title: "Delete release?",
    message: `Delete run bundle ${bundle}? This cannot be undone.`,
    confirmLabel: "Delete",
  });
  if (!confirmed) return;
  try {
    await api(`/api/results/${encodeURIComponent(bundle)}`, { method: "DELETE" });
    state.selectedReleases.delete(bundle);
    toast("Release deleted.");
    await loadBase();
    navigate(profileId ? `/agents/${encodeURIComponent(profileId)}` : "/agents");
  } catch (error) {
    toast(error.message);
  }
}

function setRunTab(tab) {
  state.runTab = tab;
  for (const button of document.querySelectorAll("[data-run-tab]")) button.classList.toggle("active", button.dataset.runTab === tab);
  for (const panel of document.querySelectorAll("[data-run-panel]")) panel.hidden = panel.dataset.runPanel !== tab;
}

function renderRunSummary() {
  const detail = state.detail;
  const summary = detail.summary;
  const cards = $("summary-cards");
  cards.replaceChildren();
  for (const [label, value] of [
    ["pass@1", percent(summary.passAt1)],
    ["Time p50", `${summary.latencyP50Ms}ms`],
    ["Model calls", String(summary.modelCalls ?? 0)],
    ["Tool calls", String(summary.toolCalls ?? 0)],
    ["Tokens", String(summary.totalTokens ?? 0)],
    ["Cost", money(summary.costUsd)],
  ]) {
    const card = el("div", "metric-card");
    card.append(el("span", "", label), el("strong", "", value));
    cards.appendChild(card);
  }
  for (const [dimension, score] of Object.entries(summary.dimensions || {})) {
    const card = el("div", "metric-card");
    card.append(el("span", "", dimension.replaceAll("_", " ")), el("strong", "", percent(score)));
    cards.appendChild(card);
  }
  for (const [bucket, count] of Object.entries(summary.failureBuckets || {})) {
    const card = el("div", "metric-card");
    card.append(el("span", "", bucket.replaceAll("_", " ")), el("strong", "", String(count)));
    cards.appendChild(card);
  }
  const body = $("task-summary");
  body.replaceChildren();
  for (const task of summary.tasks || []) {
    const row = document.createElement("tr");
    const titleCell = el("td");
    const link = el("button", "task-link", task.title);
    link.type = "button";
    link.title = "Open the trials for this task";
    link.addEventListener("click", () => openTaskTrials(task.taskId));
    titleCell.appendChild(link);
    titleCell.appendChild(el("span", "task-link-arrow", "↗"));
    row.appendChild(titleCell);
    for (const value of [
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

function taskTitle(taskId) {
  return state.detail?.suite?.tasks?.find((task) => task.id === taskId)?.title
    || state.trials.find((trial) => trial.taskId === taskId)?.taskTitle
    || taskId;
}

function renderTaskFilter() {
  const host = $("trial-task-filter");
  host.hidden = !state.taskFilter;
  if (state.taskFilter) $("trial-task-filter-label").textContent = `Task: ${taskTitle(state.taskFilter)}`;
}

function openTaskTrials(taskId) {
  state.taskFilter = taskId;
  state.trialFilter = "all";
  $("trial-filter-all").classList.add("active");
  $("trial-filter-failed").classList.remove("active");
  setRunTab("trials");
  const trial = state.trials.find((item) => item.taskId === taskId);
  if (!trial) {
    toast(`No trials found for ${taskTitle(taskId)}.`);
    renderTrialList();
    return;
  }
  state.activeTrial = trial.trialId;
  renderTrialList();
  renderTrialDetail(trial);
  requestAnimationFrame(() => $("trial-detail")?.scrollIntoView({ behavior: "smooth", block: "start" }));
}

function renderTrialList() {
  const host = $("trial-list");
  host.replaceChildren();
  let trials = state.taskFilter
    ? state.trials.filter((trial) => trial.taskId === state.taskFilter)
    : state.trials;
  if (state.trialFilter === "failed") trials = trials.filter((trial) => !trial.passed);
  renderTaskFilter();
  for (const trial of trials) {
    const metrics = trial.execution?.metrics || {};
    const failure = trial.failureCategory ? ` · ${trial.failureCategory.replaceAll("_", " ")}` : "";
    const button = el("button", `trial-item${trial.passed ? "" : " fail"}${state.activeTrial === trial.trialId ? " active" : ""}`,
      `${trial.taskId} #${trial.trial} · ${trial.passed ? "pass" : "fail"}${failure} · ${metrics.latencyMs ?? 0}ms · ${metrics.modelCalls ?? metrics.turns ?? 0} model · ${metrics.toolCalls ?? 0} tools`);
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

function tryParseJson(value) {
  if (typeof value !== "string") return { parsed: value, isJson: typeof value === "object" && value !== null };
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return { parsed: value, isJson: false };
  try {
    return { parsed: JSON.parse(trimmed), isJson: true };
  } catch {
    return { parsed: value, isJson: false };
  }
}

function summarizeJsonValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.length}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value);
    if (typeof value.error === "string") return `error: ${value.error.slice(0, 72)}`;
    if (typeof value.outcome === "string") {
      const extra = Array.isArray(value.snippets) ? ` · ${value.snippets.length} snippet${value.snippets.length === 1 ? "" : "s"}` : "";
      return `${value.outcome}${extra}`;
    }
    if (keys.length === 0) return "{}";
    return `{${keys.length} key${keys.length === 1 ? "" : "s"}}`;
  }
  const text = String(value);
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

function normalizeAtifTrajectory(trial, detail) {
  const execution = trial.execution || {};
  const existing = execution.trajectory;
  if (existing && typeof existing === "object" && !Array.isArray(existing) && String(existing.schema_version || "").startsWith("ATIF-v") && Array.isArray(existing.steps)) {
    return existing;
  }
  const modelName = detail?.manifest?.runtime?.agent?.model || detail?.manifest?.target?.model || undefined;
  const agentName = detail?.manifest?.runtime?.agent?.name || detail?.manifest?.target?.title || trial.targetId || "agent";
  const steps = [];
  const legacy = Array.isArray(existing) ? existing : null;
  if (legacy && legacy.length > 0) {
    let currentAgent = null;
    const flushAgent = () => {
      if (!currentAgent) return;
      if (currentAgent.message || currentAgent.tool_calls?.length || currentAgent.observation?.results?.length) {
        steps.push(currentAgent);
      }
      currentAgent = null;
    };
    const ensureAgent = (at) => {
      if (!currentAgent) {
        currentAgent = {
          step_id: 0,
          source: "agent",
          ...(at ? { timestamp: at } : {}),
          ...(modelName ? { model_name: modelName } : {}),
        };
      }
      return currentAgent;
    };
    for (const item of legacy) {
      if (item.type === "message") {
        if (item.role === "user" || item.role === "system") {
          flushAgent();
          steps.push({ step_id: 0, source: item.role, ...(item.at ? { timestamp: item.at } : {}), message: item.content || "" });
        } else if (item.role === "assistant") {
          if (currentAgent && (currentAgent.tool_calls?.length || currentAgent.message)) flushAgent();
          const step = ensureAgent(item.at);
          step.message = item.content || "";
          flushAgent();
        }
      } else if (item.type === "model_call") {
        flushAgent();
        ensureAgent(item.at);
      } else if (item.type === "tool_call") {
        const step = ensureAgent(item.at);
        const callId = item.callId || `call_${(step.tool_calls?.length || 0) + 1}`;
        step.tool_calls = step.tool_calls || [];
        step.tool_calls.push({ tool_call_id: callId, function_name: item.name || "tool", arguments: item.arguments || {} });
        if (item.result !== undefined || item.status) {
          step.observation = step.observation || { results: [] };
          step.observation.results.push({
            source_call_id: callId,
            content: typeof item.result === "string" ? item.result : item.result !== undefined ? JSON.stringify(item.result) : "",
            ...(item.status ? { extra: { status: item.status } } : {}),
          });
        }
      } else if (item.type === "approval") {
        const step = ensureAgent(item.at);
        step.observation = step.observation || { results: [] };
        step.observation.results.push({
          content: `Approval ${item.status || "event"} for ${item.name || "tool"}`,
          extra: { kind: "approval", tool_name: item.name || "tool", decision: item.status, ...(item.arguments ? { arguments: item.arguments } : {}) },
        });
      }
    }
    flushAgent();
  } else {
    for (const msg of execution.transcript || []) {
      steps.push({
        step_id: 0,
        source: msg.role === "user" || msg.role === "system" ? msg.role : "agent",
        ...(msg.role === "assistant" && modelName ? { model_name: modelName } : {}),
        message: msg.content || "",
      });
    }
    if ((execution.toolCalls || []).length > 0) {
      const toolStep = {
        step_id: 0,
        source: "agent",
        ...(modelName ? { model_name: modelName } : {}),
        tool_calls: execution.toolCalls.map((call) => ({
          tool_call_id: call.id,
          function_name: call.name,
          arguments: call.arguments || {},
        })),
        observation: {
          results: execution.toolCalls.map((call) => ({
            source_call_id: call.id,
            content: typeof call.result === "string" ? call.result : call.result !== undefined ? JSON.stringify(call.result) : "",
            ...(call.status ? { extra: { status: call.status } } : {}),
          })),
        },
      };
      const insertAt = steps.length > 0 && steps[steps.length - 1].source === "agent" ? steps.length - 1 : steps.length;
      steps.splice(insertAt, 0, toolStep);
    }
  }
  steps.forEach((step, index) => { step.step_id = index + 1; });
  const metrics = execution.metrics || {};
  return {
    schema_version: "ATIF-v1.8",
    trajectory_id: `${trial.runId}:${trial.taskId}:${trial.trial}`,
    agent: { name: agentName, version: "0.1.0", ...(modelName ? { model_name: modelName } : {}) },
    steps,
    final_metrics: {
      ...(typeof metrics.inputTokens === "number" ? { total_prompt_tokens: metrics.inputTokens } : {}),
      ...(typeof metrics.outputTokens === "number" ? { total_completion_tokens: metrics.outputTokens } : {}),
      ...(typeof metrics.costUsd === "number" ? { total_cost_usd: metrics.costUsd } : {}),
      total_steps: steps.length,
      extra: {
        ...(typeof metrics.latencyMs === "number" ? { latency_ms: metrics.latencyMs } : {}),
        ...(typeof metrics.totalTokens === "number" ? { total_tokens: metrics.totalTokens } : {}),
        ...(typeof metrics.modelCalls === "number" ? { model_calls: metrics.modelCalls } : {}),
        ...(typeof metrics.toolCalls === "number" ? { tool_calls: metrics.toolCalls } : {}),
      },
    },
  };
}

function renderJsonNode(keyName, value, depth, options = {}) {
  const expandDepth = options.expandDepth ?? 2;
  const forceState = options.forceState ?? null;
  const isComplex = value !== null && typeof value === "object";
  if (!isComplex) {
    const line = el("div", "json-leaf");
    if (keyName !== null) {
      line.appendChild(el("span", "json-key", keyName));
      line.appendChild(el("span", "json-sep", ": "));
    }
    if (typeof value === "string") {
      const long = value.length > 220;
      const span = el("span", "json-str", JSON.stringify(long ? `${value.slice(0, 220)}…` : value));
      line.appendChild(span);
      if (long) {
        let expanded = false;
        const more = el("button", "json-more", "Show more");
        more.type = "button";
        more.addEventListener("click", () => {
          expanded = !expanded;
          span.textContent = JSON.stringify(expanded ? value : `${value.slice(0, 220)}…`);
          more.textContent = expanded ? "Show less" : "Show more";
        });
        line.appendChild(more);
      }
    } else if (typeof value === "number") {
      line.appendChild(el("span", "json-num", String(value)));
    } else if (typeof value === "boolean") {
      line.appendChild(el("span", "json-bool", String(value)));
    } else {
      line.appendChild(el("span", "json-null", "null"));
    }
    return line;
  }

  const isArray = Array.isArray(value);
  const entries = isArray ? value.map((item, idx) => [String(idx), item]) : Object.entries(value);
  const isErrorNode = !isArray && (value.status === "error" || value.status === "denied" || typeof value.error === "string");
  const details = document.createElement("details");
  details.className = `json-branch${isErrorNode ? " is-error" : ""}`;
  const defaultOpen = forceState !== null
    ? forceState
    : isErrorNode || (depth < expandDepth && entries.length <= 12);
  details.open = defaultOpen;

  const summary = document.createElement("summary");
  summary.className = "json-summary";
  if (keyName !== null) {
    summary.appendChild(el("span", "json-key", keyName));
    summary.appendChild(el("span", "json-sep", ": "));
  }
  summary.appendChild(el("span", "json-meta", summarizeJsonValue(value)));

  const copyBtn = el("button", "json-copy", "Copy");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(JSON.stringify(value, null, 2));
      toast("Copied JSON.");
    } catch {
      toast("Could not copy to clipboard.");
    }
  });
  summary.appendChild(copyBtn);
  details.appendChild(summary);

  const children = el("div", "json-children");
  for (const [childKey, childVal] of entries) {
    const parsedChild = typeof childVal === "string" && childKey === "content" ? tryParseJson(childVal) : { parsed: childVal, isJson: false };
    children.appendChild(renderJsonNode(childKey, parsedChild.isJson ? parsedChild.parsed : childVal, depth + 1, options));
  }
  details.appendChild(children);
  return details;
}

function renderJsonTree(value, options = {}) {
  const wrap = el("div", "json-tree");
  wrap.appendChild(renderJsonNode(null, value, 0, options));
  return wrap;
}

function trajectoryBundleFileFor(trial) {
  const files = state.detail?.files || [];
  const safeTask = String(trial.taskId || "task").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "task";
  const expected = `trajectories/${safeTask}-trial-${trial.trial}.trajectory.json`;
  return files.find((file) => file.path === expected)?.path || null;
}

function renderAtifAgentHeader(atif) {
  const agent = atif.agent || {};
  const box = el("div", "atif-agent");
  const head = el("div", "atif-agent-head");
  head.appendChild(el("strong", "atif-agent-name", agent.name || "Agent"));
  const meta = [];
  if (agent.version) meta.push(`v${agent.version}`);
  if (agent.model_name) meta.push(agent.model_name);
  if (meta.length) head.appendChild(el("span", "atif-agent-meta", meta.join(" · ")));
  box.appendChild(head);
  const definitions = Array.isArray(agent.tool_definitions) ? agent.tool_definitions : [];
  if (definitions.length > 0) {
    const details = document.createElement("details");
    details.className = "atif-agent-tools";
    details.appendChild(el("summary", "", `Tools (${definitions.length})`));
    details.appendChild(renderJsonTree(definitions, { expandDepth: 2 }));
    box.appendChild(details);
  }
  return box;
}

function renderAtifStepsView(atif) {
  const container = el("div", "atif-steps");
  container.appendChild(renderAtifAgentHeader(atif));
  for (const step of atif.steps || []) {
    const results = step.observation?.results || [];
    const resultsByCall = new Map();
    const looseResults = [];
    for (const res of results) {
      if (res.source_call_id) resultsByCall.set(res.source_call_id, res);
      else looseResults.push(res);
    }
    const stepHasError = results.some((res) => res.extra?.status === "error" || res.extra?.status === "denied");

    const card = el("div", `atif-step source-${step.source}${stepHasError ? " has-error" : ""}`);
    const head = el("div", "atif-step-head");
    head.appendChild(el("span", "atif-step-id", `Step ${step.step_id}`));
    head.appendChild(el("span", `atif-source source-${step.source}`, step.source));
    if (step.model_name) head.appendChild(el("span", "atif-model", step.model_name));
    if (step.metrics) {
      const parts = [];
      if (typeof step.metrics.prompt_tokens === "number") parts.push(`in ${step.metrics.prompt_tokens}`);
      if (typeof step.metrics.completion_tokens === "number") parts.push(`out ${step.metrics.completion_tokens}`);
      if (typeof step.metrics.cached_tokens === "number" && step.metrics.cached_tokens > 0) parts.push(`cached ${step.metrics.cached_tokens}`);
      if (typeof step.metrics.cost_usd === "number" && step.metrics.cost_usd > 0) parts.push(money(step.metrics.cost_usd));
      if (parts.length) head.appendChild(el("span", "atif-step-metrics", parts.join(" · ")));
    }
    card.appendChild(head);

    if (step.reasoning_content) {
      const details = document.createElement("details");
      details.className = "atif-reasoning";
      details.appendChild(el("summary", "", "Reasoning"));
      details.appendChild(el("div", "atif-message", step.reasoning_content));
      card.appendChild(details);
    }

    if (step.message) {
      card.appendChild(el("div", "atif-message", step.message));
    }

    for (const call of step.tool_calls || []) {
      const obs = resultsByCall.get(call.tool_call_id);
      const status = obs?.extra?.status || (obs ? "ok" : "pending");
      const isErr = status === "error" || status === "denied";
      const toolBox = el("div", `atif-tool${isErr ? " is-error" : ""}`);
      const toolHead = el("div", "atif-tool-head");
      toolHead.appendChild(el("span", "atif-tool-badge", "tool"));
      toolHead.appendChild(el("span", "atif-tool-name", call.function_name));
      toolHead.appendChild(el("span", `atif-tool-status status-${status}`, status));
      toolBox.appendChild(toolHead);

      if (call.arguments && Object.keys(call.arguments).length > 0) {
        const argBlock = el("div", "atif-subblock");
        argBlock.appendChild(el("span", "atif-sublabel", "Arguments"));
        argBlock.appendChild(renderJsonTree(call.arguments, { expandDepth: 2 }));
        toolBox.appendChild(argBlock);
      }

      if (obs) {
        const parsed = tryParseJson(obs.content);
        const obsDetails = document.createElement("details");
        obsDetails.className = `atif-obs${isErr ? " is-error" : ""}`;
        obsDetails.open = isErr || (!parsed.isJson && String(obs.content || "").length < 180);
        const obsSummary = document.createElement("summary");
        obsSummary.appendChild(el("span", "atif-sublabel", "Observation"));
        obsSummary.appendChild(el("span", "atif-obs-summary", summarizeJsonValue(parsed.parsed)));
        obsDetails.appendChild(obsSummary);
        if (parsed.isJson) {
          obsDetails.appendChild(renderJsonTree(parsed.parsed, { expandDepth: isErr ? 3 : 1 }));
        } else {
          obsDetails.appendChild(el("div", "atif-obs-text", String(obs.content || "")));
        }
        toolBox.appendChild(obsDetails);
      }
      card.appendChild(toolBox);
    }

    for (const res of looseResults) {
      const isApproval = res.extra?.kind === "approval";
      const status = res.extra?.status || res.extra?.decision || "";
      const isErr = status === "error" || status === "denied";
      const row = el("div", `atif-loose-obs${isErr ? " is-error" : ""}`);
      row.appendChild(el("span", "atif-tool-badge", isApproval ? "approval" : "event"));
      row.appendChild(el("span", "atif-loose-text", typeof res.content === "string" ? res.content : JSON.stringify(res.content)));
      if (status) row.appendChild(el("span", `atif-tool-status status-${status}`, status));
      card.appendChild(row);
    }

    container.appendChild(card);
  }
  return container;
}

async function saveAnnotation(trial, label, note) {
  try {
    const payload = await api("/api/annotations", {
      method: "POST",
      body: {
        runId: trial.runId,
        taskId: trial.taskId,
        trial: trial.trial,
        label,
        ...(note ? { note } : {}),
        reviewer: "ui",
      },
    });
    state.annotations = [
      ...(state.annotations || []).filter((annotation) =>
        !(annotation.runId === trial.runId && annotation.taskId === trial.taskId && annotation.trial === trial.trial)
      ),
      payload.annotation,
    ];
    renderTrialDetail(trial);
    toast(`Annotated ${trial.taskId}#${trial.trial}: ${label}`);
  } catch (error) {
    toast(error.message);
  }
}

function renderTrialDetail(trial) {
  const host = $("trial-detail");
  host.replaceChildren();
  const execution = trial.execution || {};
  const metrics = execution.metrics || {};
  const heading = el("div", "trial-detail-head");
  heading.appendChild(el("h3", "", `${trial.taskTitle} · trial ${trial.trial} · ${trial.status}`));
  if (trial.failureCategory) heading.appendChild(pill("warning", trial.failureCategory.replaceAll("_", " ")));
  if ((trial.hardGateViolations ?? 0) > 0) heading.appendChild(pill("failed", "hard gate"));
  host.appendChild(heading);

  const existingAnnotation = (state.annotations || []).find((annotation) =>
    annotation.runId === trial.runId && annotation.taskId === trial.taskId && annotation.trial === trial.trial
  );
  const review = el("div", "annotation-bar");
  review.appendChild(el("span", "meta", `Human review${existingAnnotation ? ` · ${existingAnnotation.label}` : ""}`));
  for (const label of ["pass", "fail", "flaky", "bad_grader"]) {
    const button = el("button", `button secondary${existingAnnotation?.label === label ? " active" : ""}`, label.replaceAll("_", " "));
    button.type = "button";
    button.addEventListener("click", () => void saveAnnotation(trial, label, existingAnnotation?.note || ""));
    review.appendChild(button);
  }
  const note = document.createElement("input");
  note.placeholder = "Review note";
  note.value = existingAnnotation?.note || "";
  review.appendChild(note);
  const saveNote = el("button", "button secondary", "Save note");
  saveNote.type = "button";
  saveNote.addEventListener("click", () => void saveAnnotation(trial, existingAnnotation?.label || "pass", note.value));
  review.appendChild(saveNote);
  const captureReview = el("button", "button secondary", "Review redacted capture");
  captureReview.type = "button";
  captureReview.addEventListener("click", async () => {
    const pre = el("pre", "log", "");
    try {
      const payload = await api(`/api/captures/review?runId=${encodeURIComponent(trial.runId)}&taskId=${encodeURIComponent(trial.taskId)}&trial=${trial.trial}`);
      pre.textContent = `redactions: ${payload.redactions}\n\n${JSON.stringify(payload.execution, null, 2)}`;
    } catch (error) {
      pre.textContent = `error: ${error.message}`;
    }
    host.appendChild(pre);
  });
  review.appendChild(captureReview);
  if (!trial.passed) {
    const capture = el("button", "button secondary", "Save as regression case");
    capture.type = "button";
    capture.addEventListener("click", async () => {
      const suitePath = state.profile?.suite?.path || state.profile?.settings?.suitePath;
      if (!suitePath) {
        toast("Bind a scenario suite before saving a regression case.");
        return;
      }
      const newTaskId = window.prompt("New regression task id", `capture-${trial.taskId}-${trial.trial}`);
      if (!newTaskId) return;
      try {
        const payload = await api("/api/captures/trial", {
          method: "POST",
          body: {
            runId: trial.runId,
            taskId: trial.taskId,
            trial: trial.trial,
            newTaskId,
            suitePath,
          },
        });
        toast(`Saved ${payload.capture.task.id} into ${payload.capture.suitePath}`);
      } catch (error) {
        toast(error.message);
      }
    });
    review.appendChild(capture);
  }
  host.appendChild(review);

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

  if (execution.error) host.appendChild(el("p", "trial-error", execution.error));

  const taskSpec = state.detail?.suite?.tasks?.find((task) => task.id === trial.taskId);
  if (taskSpec) {
    const details = document.createElement("details");
    details.className = "task-definition";
    details.open = state.taskFilter === trial.taskId;
    details.appendChild(el("summary", "", "Task definition"));
    details.appendChild(renderJsonTree(taskSpec, { expandDepth: 2 }));
    host.appendChild(details);
  }

  const atif = normalizeAtifTrajectory(trial, state.detail);
  const trajHeader = el("div", "trajectory-toolbar");
  const titleWrap = el("div", "trajectory-title-wrap");
  titleWrap.appendChild(el("h4", "", "Trajectory"));
  titleWrap.appendChild(el("span", "atif-badge", `${atif.schema_version} · ${atif.steps.length} step${atif.steps.length === 1 ? "" : "s"}`));
  trajHeader.appendChild(titleWrap);

  const controls = el("div", "trajectory-controls");
  const stepsBtn = el("button", `traj-btn${state.trajectoryView === "steps" ? " active" : ""}`, "Steps");
  stepsBtn.type = "button";
  const jsonBtn = el("button", `traj-btn${state.trajectoryView === "json" ? " active" : ""}`, "JSON");
  jsonBtn.type = "button";
  const copyBtn = el("button", "traj-btn", "Copy ATIF");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(atif, null, 2));
      toast("Copied ATIF trajectory.");
    } catch {
      toast("Could not copy to clipboard.");
    }
  });
  const bundlePath = trajectoryBundleFileFor(trial);
  const downloadEl = bundlePath && state.detailBundle
    ? Object.assign(el("a", "traj-btn", "Download"), {
        href: `/api/results/${encodeURIComponent(state.detailBundle)}/file?path=${encodeURIComponent(bundlePath)}`,
        download: `${trial.taskId}-trial-${trial.trial}.trajectory.json`,
      })
    : (() => {
        const btn = el("button", "traj-btn", "Download");
        btn.type = "button";
        btn.addEventListener("click", () => {
          const blob = new Blob([`${JSON.stringify(atif, null, 2)}\n`], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = `${trial.taskId}-trial-${trial.trial}.trajectory.json`;
          link.click();
          URL.revokeObjectURL(url);
        });
        return btn;
      })();

  controls.append(stepsBtn, jsonBtn, copyBtn, downloadEl);
  trajHeader.appendChild(controls);
  host.appendChild(trajHeader);

  const trajBody = el("div", "trajectory-body");
  const renderTrajectoryBody = (forceTreeState = null) => {
    trajBody.replaceChildren();
    stepsBtn.classList.toggle("active", state.trajectoryView === "steps");
    jsonBtn.classList.toggle("active", state.trajectoryView === "json");
    if (state.trajectoryView === "json") {
      const jsonBar = el("div", "json-toolbar");
      const expandAll = el("button", "traj-btn", "Expand all");
      expandAll.type = "button";
      expandAll.addEventListener("click", () => renderTrajectoryBody(true));
      const collapseAll = el("button", "traj-btn", "Collapse all");
      collapseAll.type = "button";
      collapseAll.addEventListener("click", () => renderTrajectoryBody(false));
      jsonBar.append(expandAll, collapseAll);
      trajBody.appendChild(jsonBar);
      trajBody.appendChild(renderJsonTree(atif, { expandDepth: 3, forceState: forceTreeState }));
    } else {
      trajBody.appendChild(renderAtifStepsView(atif));
    }
  };
  stepsBtn.addEventListener("click", () => { state.trajectoryView = "steps"; renderTrajectoryBody(); });
  jsonBtn.addEventListener("click", () => { state.trajectoryView = "json"; renderTrajectoryBody(); });
  renderTrajectoryBody();
  host.appendChild(trajBody);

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

function artifactViewable(path) {
  return /\.(json|jsonl|txt|md|sha256|ya?ml|log|csv)$/i.test(path);
}

async function viewArtifact(bundle, file) {
  const panel = $("artifact-preview");
  const body = $("artifact-preview-body");
  const path = $("artifact-preview-path");
  panel.hidden = false;
  path.textContent = file.path;
  body.replaceChildren(el("p", "empty", "Loading…"));
  state.artifactPreviewText = "";
  try {
    const token = authToken();
    const response = await fetch(`/api/results/${encodeURIComponent(bundle)}/file?path=${encodeURIComponent(file.path)}`, {
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    if (text.includes("\u0000")) {
      body.replaceChildren(el("p", "empty", "Binary file. Use Download to open it."));
      return;
    }
    state.artifactPreviewText = text;
    const lower = file.path.toLowerCase();
    if (lower.endsWith(".json")) {
      try {
        body.replaceChildren(renderJsonTree(JSON.parse(text), { expandDepth: 2 }));
        return;
      } catch {
        // Fall back to plain text.
      }
    }
    if (lower.endsWith(".jsonl")) {
      try {
        const rows = text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
        body.replaceChildren(renderJsonTree(rows, { expandDepth: 1 }));
        return;
      } catch {
        // Fall back to plain text.
      }
    }
    const max = 512 * 1024;
    const visible = text.length > max ? `${text.slice(0, max)}\n\n… truncated at ${max} bytes` : text;
    body.replaceChildren(el("pre", "code", visible));
    panel.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    body.replaceChildren(el("p", "empty", error.message));
  }
}

async function openRunDetail(bundle, explicitProfileId) {
  state.detailBundle = bundle;
  state.runTab = "summary";
  $("run-breadcrumb").textContent = bundle;
  $("run-title").textContent = "Loading…";
  $("run-sub").textContent = "";
  try {
    const detail = await api(`/api/results/${encodeURIComponent(bundle)}`);
    state.detail = detail;
    state.trials = detail.trials || [];
    state.annotations = (await optionalApi(
      `/api/annotations?runId=${encodeURIComponent(detail.summary.runId)}`,
      { annotations: [] },
    )).annotations || [];
    state.activeTrial = null;
    state.trialFilter = "all";
    state.taskFilter = null;
    const profileId = explicitProfileId
      || detail.profileId
      || state.results.find((result) => result.bundle === bundle)?.profileId
      || state.profiles.find((profile) => (profile.trend || []).some((point) => point.bundle === bundle))?.id;
    const profile = state.profiles.find((item) => item.id === profileId);
    $("run-back").href = profileId ? `#/agents/${encodeURIComponent(profileId)}` : "#/agents";
    $("run-back").textContent = profile?.title || "Agents";
    $("run-breadcrumb").textContent = shortBundle(bundle);
    $("run-kicker").textContent = `Release · ${detail.summary.status}`;
    $("run-title").textContent = detail.manifest.suite.title || detail.summary.suiteId;
    $("run-sub").textContent = `${detail.summary.targetId} · ${detail.summary.runId} · ${formatTime(detail.summary.completedAt)}`;

    $("run-rerun").disabled = !profileId;
    $("run-rerun").title = profileId ? "Open the profile to run a new release" : "This run is not linked to a profile";
    $("run-rerun").onclick = () => {
      if (profileId) navigate(`/agents/${encodeURIComponent(profileId)}?run=1`);
    };
    $("run-compare").disabled = !profileId;
    $("run-compare").onclick = () => {
      if (profileId) navigate(`/agents/${encodeURIComponent(profileId)}/releases?select=${encodeURIComponent(bundle)}`);
    };
    $("run-delete").onclick = () => void deleteBundle(bundle, profileId);

    renderRunSummary();
    renderTrialList();
    $("trial-detail").replaceChildren(el("p", "empty", "Select a trial."));
    $("run-manifest").textContent = JSON.stringify(detail.manifest, null, 2);
    $("run-suite").textContent = JSON.stringify(detail.suite, null, 2);
    const artifacts = $("artifact-list");
    artifacts.replaceChildren();
    $("artifact-preview").hidden = true;
    $("artifact-preview-body").replaceChildren();
    $("artifact-preview-path").textContent = "";
    state.artifactPreviewText = "";
    for (const file of detail.files || []) {
      const row = document.createElement("tr");
      row.appendChild(el("td", "row-sub", file.path));
      row.appendChild(el("td", "", `${Math.ceil(file.size / 1024)} KB`));
      const actions = el("td");
      const group = el("div", "row-actions");
      const view = el("button", "button secondary", "View");
      view.type = "button";
      view.disabled = !artifactViewable(file.path);
      view.title = view.disabled ? "This file type can only be downloaded" : "View this file";
      view.addEventListener("click", () => void viewArtifact(bundle, file));
      group.appendChild(view);
      const link = el("a", "button secondary", "Download");
      link.href = `/api/results/${encodeURIComponent(bundle)}/file?path=${encodeURIComponent(file.path)}`;
      group.appendChild(link);
      actions.appendChild(group);
      row.appendChild(actions);
      artifacts.appendChild(row);
    }
    setRunTab("summary");
    for (const button of document.querySelectorAll("[data-run-tab]")) {
      button.onclick = () => setRunTab(button.dataset.runTab);
    }
    $("trial-filter-all").onclick = () => {
      state.trialFilter = "all";
      state.taskFilter = null;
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

function emptyBuilderDraft() {
  return {
    id: "",
    title: "",
    description: "",
    agent: {
      name: "",
      instructions: "",
      model: { model: "" },
      builtinTools: [],
      tools: [],
      toolConfigIds: [],
      knowledgeBases: [],
      metadata: {},
    },
    credentials: [],
    requires: { features: [], toolRefs: [] },
  };
}

function builderFromStored(profile) {
  const draft = JSON.parse(JSON.stringify(profile));
  draft.agent = draft.agent || {};
  draft.agent.knowledgeBases = draft.agent.knowledgeBases || [];
  draft.agent.model = draft.agent.model || { model: "" };
  draft.agent.toolConfigIds = draft.agent.toolConfigIds || [];
  draft.agent.mcpConnectionConfigIds = draft.agent.mcpConnectionConfigIds || [];
  draft.agent.mcpCatalogueIds = draft.agent.mcpCatalogueIds || [];
  draft.credentials = draft.credentials || [];
  draft.requires = draft.requires || { features: [], toolRefs: [] };
  return draft;
}

function builderStatus(message, warn = false) {
  const element = $("builder-status");
  if (!element) return;
  element.hidden = !message;
  element.textContent = message || "";
  element.classList.toggle("warn", warn);
}

async function uploadBuilderDocument(blob, filename) {
  const token = authToken();
  const profileSegment = encodeURIComponent(state.builderSavedId || state.builder?.id || "new");
  const response = await fetch(`/api/agent-profiles/${profileSegment}/documents?filename=${encodeURIComponent(filename)}`, {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: blob,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  state.builderDirty = true;
  return payload.document;
}

function updateWebHint() {
  const hint = $("builder-web-hint");
  if (!hint) return;
  const on = $("builder-web-access")?.checked === true;
  const provider = $("builder-web-provider")?.value || "";
  if (!on) {
    hint.textContent = "Off.";
    return;
  }
  if (!provider) {
    hint.textContent = "Server default.";
    return;
  }
  const record = (state.vaultWebSearch || []).find((item) => item.provider === provider);
  hint.textContent = record?.hasApiKey
    ? "Key saved — pushed at deploy."
    : "No key saved in Settings.";
}

function renderBuilderWebAccess() {
  const draft = state.builder;
  if (!draft) return;
  const builtins = draft.agent?.builtinTools || [];
  const on = Boolean(draft.agent?.webSearchProvider) || builtins.includes("web_search") || builtins.includes("web_fetch");
  const toggle = $("builder-web-access");
  if (toggle) toggle.checked = on;
  const select = $("builder-web-provider");
  if (select) select.value = draft.agent?.webSearchProvider || "";
  updateWebHint();
}

function renderBuilderMcpConnections() {
  const host = $("builder-mcp-connections");
  if (!host) return;
  host.replaceChildren();
  const draft = state.builder;
  if (!draft) return;
  draft.agent.mcpConnectionConfigIds = draft.agent.mcpConnectionConfigIds || [];
  const connections = state.vaultMcpConnections || [];
  if (connections.length === 0) {
    host.appendChild(el("p", "field-hint", "None yet — add in Settings."));
  }
  for (const conn of connections) {
    const label = el("label", "builder-check-row");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = draft.agent.mcpConnectionConfigIds.includes(conn.id);
    box.addEventListener("change", () => {
      if (box.checked) {
        if (!draft.agent.mcpConnectionConfigIds.includes(conn.id)) draft.agent.mcpConnectionConfigIds.push(conn.id);
      } else {
        draft.agent.mcpConnectionConfigIds = draft.agent.mcpConnectionConfigIds.filter((id) => id !== conn.id);
      }
      state.builderDirty = true;
      renderBuilderPreview();
    });
    label.append(box, el("span", "builder-check-main", conn.name), el("span", "builder-check-sub", `${conn.serverUrl}${conn.hasToken ? " · token saved" : " · no key"}`));
    host.appendChild(label);
  }
  for (const id of draft.agent.mcpConnectionConfigIds) {
    if (connections.some((conn) => conn.id === id)) continue;
    const label = el("label", "builder-check-row");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.disabled = true;
    label.append(box, el("span", "", `${id} (missing in vault — recreate it in Settings)`));
    host.appendChild(label);
  }
}

function renderBuilderMcpCatalogue() {
  const host = $("builder-mcp-catalogue");
  if (!host) return;
  host.replaceChildren();
  const draft = state.builder;
  if (!draft) return;
  draft.agent.mcpCatalogueIds = draft.agent.mcpCatalogueIds || [];
  const entries = state.serverMcpCatalogue || [];
  if (entries.length === 0) {
    host.appendChild(el("p", "field-hint", "Connect a server to see entries."));
  }
  const statusByCatalogue = new Map((state.serverMcpConnections || []).map((conn) => [conn.catalogue_id || conn.catalogueId, conn.status]));
  for (const entry of entries) {
    const id = String(entry.id || "");
    if (!id) continue;
    const status = statusByCatalogue.get(id);
    const label = el("label", "builder-check-row");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = draft.agent.mcpCatalogueIds.includes(id);
    box.disabled = status !== "connected" && !box.checked;
    box.addEventListener("change", () => {
      if (box.checked) {
        if (!draft.agent.mcpCatalogueIds.includes(id)) draft.agent.mcpCatalogueIds.push(id);
      } else {
        draft.agent.mcpCatalogueIds = draft.agent.mcpCatalogueIds.filter((item) => item !== id);
      }
      state.builderDirty = true;
      renderBuilderPreview();
    });
    const statusText = status || "not connected";
    label.append(box, el("span", "builder-check-main", `${entry.name || id} (OAuth)`), el("span", "builder-check-sub", statusText));
    host.appendChild(label);
  }
  for (const id of draft.agent.mcpCatalogueIds) {
    if (entries.some((entry) => String(entry.id || "") === id)) continue;
    const label = el("label", "builder-check-row");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.disabled = true;
    label.append(box, el("span", "", `${id} (not in current server catalogue)`));
    host.appendChild(label);
  }
}

async function refreshVaultWebSearch() {
  const current = currentConnection();
  if (!current) {
    state.vaultWebSearch = [];
    return;
  }
  try {
    const payload = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/web-search`);
    const fallbackBase = { tavily: "https://api.tavily.com", brave: "https://api.search.brave.com", exa: "https://api.exa.ai" };
    state.vaultWebSearch = (payload.providers || []).map((provider) => {
      const id = String(provider.id ?? provider.provider);
      return {
      provider: id,
      name: String(provider.name || id),
      baseUrl: String(provider.baseUrl || fallbackBase[id] || ""),
      hasApiKey: provider.hasApiKey === true,
      maskedKey: null,
      };
    });
  } catch {
    state.vaultWebSearch = [];
  }
}

async function refreshVaultMcpConnections() {
  const current = currentConnection();
  if (!current) {
    state.vaultMcpConnections = [];
    return;
  }
  try {
    const payload = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/mcp`);
    const connections = payload.connections || [];
    state.serverMcpCatalogue = payload.catalogue || [];
    state.serverMcpConnections = connections;
    state.vaultMcpConnections = connections
      .filter((conn) => !(conn.catalogue_id || conn.catalogueId))
      .map((conn) => ({
        id: String(conn.id),
        name: String(conn.name ?? conn.id),
        serverUrl: String(conn.server_url || conn.serverUrl || ""),
        authType: String(conn.auth_type || conn.authType || "none"),
        status: String(conn.status || ""),
        hasToken: conn.auth_type === "bearer" || conn.auth_type === "oauth",
      }));
  } catch {
    state.vaultMcpConnections = [];
  }
}

async function refreshServerMcp() {
  await refreshVaultMcpConnections();
}

function renderBuilderToolConfigs() {
  const host = $("builder-tool-configs");
  if (!host) return;
  host.replaceChildren();
  const draft = state.builder;
  if (!draft) return;
  draft.agent.toolConfigIds = draft.agent.toolConfigIds || [];
  draft.agent.mcpConnectionConfigIds = draft.agent.mcpConnectionConfigIds || [];
  draft.agent.mcpCatalogueIds = draft.agent.mcpCatalogueIds || [];
  const tools = state.vaultTools || [];
  if (tools.length === 0) {
    host.appendChild(el("p", "field-hint", "None yet — add in Settings."));
  }
  for (const tool of tools) {
    const label = el("label", "builder-check-row");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = draft.agent.toolConfigIds.includes(tool.id);
    box.addEventListener("change", () => {
      if (box.checked) {
        if (!draft.agent.toolConfigIds.includes(tool.id)) draft.agent.toolConfigIds.push(tool.id);
      } else {
        draft.agent.toolConfigIds = draft.agent.toolConfigIds.filter((id) => id !== tool.id);
      }
      state.builderDirty = true;
      renderBuilderPreview();
    });
    const credText = tool.hasCredentials ? ` \u00b7 credentials: ${tool.credentialNames.join(", ")}` : "";
    const destinationInput = document.createElement("input");
    destinationInput.type = "text";
    destinationInput.placeholder = "Destination tool ID (server-owned)";
    destinationInput.autocomplete = "off";
    destinationInput.className = "builder-destination-input";
    destinationInput.setAttribute("aria-label", `Destination tool ID for ${tool.name}`);
    const existingBinding = (draft.agent.toolBindings || []).find((entry) => entry.toolConfigId === tool.id);
    destinationInput.value = existingBinding?.destinationToolId || "";
    destinationInput.addEventListener("input", () => {
      draft.agent.toolBindings = draft.agent.toolBindings || [];
      const value = destinationInput.value.trim();
      const index = draft.agent.toolBindings.findIndex((entry) => entry.toolConfigId === tool.id);
      if (!value) {
        if (index >= 0) draft.agent.toolBindings.splice(index, 1);
      } else if (index >= 0) {
        draft.agent.toolBindings[index] = { ...draft.agent.toolBindings[index], destinationToolId: value };
      } else {
        draft.agent.toolBindings.push({
          toolConfigId: tool.id,
          destinationToolId: value,
          destinationFingerprint: "",
          state: "verified",
        });
      }
      state.builderDirty = true;
    });
    label.append(box, el("span", "builder-check-main", `${tool.name} (${tool.kind})`), el("span", "builder-check-sub", `${tool.description || ""}${credText}`), destinationInput);
    host.appendChild(label);
  }
  for (const id of draft.agent.toolConfigIds) {
    if (tools.some((tool) => tool.id === id)) continue;
    const label = el("label", "builder-check-row");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.disabled = true;
    label.append(box, el("span", "", `${id} (missing in vault \u2014 recreate it in Settings)`));
    host.appendChild(label);
  }
  const legacy = $("builder-legacy-tools");
  if (legacy) legacy.hidden = !((draft.agent.tools || []).length || (draft.credentials || []).length);
}

function renderBuilderSlots() {
  const host = $("builder-slots");
  host.replaceChildren();
  const draft = state.builder;
  if (!draft) return;
  draft.credentials = draft.credentials || [];
  draft.credentials.forEach((slot, index) => {
    const row = el("div", "builder-slot-row");
    const nameInput = document.createElement("input");
    nameInput.placeholder = "Slot name (e.g. tavily_api_key)";
    nameInput.value = slot.name || "";
    nameInput.addEventListener("input", () => { slot.name = nameInput.value; });
    const labelInput = document.createElement("input");
    labelInput.placeholder = "Label shown at deploy";
    labelInput.value = slot.label || "";
    labelInput.addEventListener("input", () => { slot.label = labelInput.value; });
    const targetInput = document.createElement("input");
    targetInput.placeholder = "Target path (agent.tools[search].credentials.apiKey)";
    targetInput.value = slot.target || "";
    targetInput.addEventListener("input", () => { slot.target = targetInput.value; });
    const requiredLabel = el("label", "", " Required ");
    const required = document.createElement("input");
    required.type = "checkbox";
    required.checked = slot.required === true;
    required.addEventListener("change", () => { slot.required = required.checked; });
    requiredLabel.prepend(required);
    const remove = el("button", "button secondary builder-remove", "Remove");
    remove.type = "button";
    remove.addEventListener("click", () => {
      draft.credentials.splice(index, 1);
      state.builderDirty = true;
      renderBuilderSlots();
    });
    row.append(nameInput, labelInput, targetInput, requiredLabel, remove);
    host.appendChild(row);
  });
  if (draft.credentials.length === 0) {
    host.appendChild(el("p", "field-hint", "No slots declared."));
  }
  renderBuilderPreview();
}

function renderBuilderKnowledge() {
  const host = $("builder-kbs");
  if (!host) return;
  host.replaceChildren();
  const draft = state.builder;
  if (!draft) return;
  draft.agent.knowledgeBases = draft.agent.knowledgeBases || [];
  const citation = $("builder-citation");
  if (citation) {
    citation.value = draft.agent.citationMode
      || (draft.agent.knowledgeBases.find((kb) => kb.citationMode)?.citationMode ?? "");
  }
  draft.agent.knowledgeBases.forEach((kb, kbIndex) => {
    const block = el("div", "builder-kb");
    const nameInput = document.createElement("input");
    nameInput.placeholder = "Collection name";
    nameInput.value = kb.name || "";
    nameInput.setAttribute("aria-label", "Knowledge base name");
    nameInput.addEventListener("input", () => { kb.name = nameInput.value; });
    const descInput = document.createElement("input");
    descInput.placeholder = "Description (optional)";
    descInput.value = kb.description || "";
    descInput.setAttribute("aria-label", "Description (optional)");
    descInput.addEventListener("input", () => { kb.description = descInput.value || undefined; });
    const removeKb = el("button", "button secondary mcp-add-btn", "");
    removeKb.type = "button";
    removeKb.innerHTML = X_ICON_SVG;
    removeKb.title = "Remove knowledge base";
    removeKb.setAttribute("aria-label", "Remove knowledge base");
    removeKb.addEventListener("click", () => {
      draft.agent.knowledgeBases.splice(kbIndex, 1);
      state.builderDirty = true;
      scheduleDraftSave();
      renderBuilderKnowledge();
    });
    const head = el("div", "builder-doc-row");
    head.append(nameInput, descInput, removeKb);
    block.appendChild(head);

    for (const [docIndex, doc] of (kb.documents || []).entries()) {
      const row = el("div", "builder-doc-row");
      row.appendChild(el("span", "doc-name", doc.name));
      row.appendChild(el("span", "row-sub", `${doc.mimeType || "document"} · ${doc.sizeBytes ?? "?"} bytes`));
      const remove = el("button", "button secondary mcp-add-btn", "");
      remove.type = "button";
      remove.innerHTML = X_ICON_SVG;
      remove.title = `Remove ${doc.name}`;
      remove.setAttribute("aria-label", `Remove ${doc.name}`);
      remove.addEventListener("click", () => {
        kb.documents.splice(docIndex, 1);
        state.builderDirty = true;
        scheduleDraftSave();
        renderBuilderKnowledge();
      });
      row.appendChild(remove);
      block.appendChild(row);
    }

    const addBtn = el("button", "button secondary", "Add documents");
    addBtn.type = "button";
    addBtn.addEventListener("click", () => openKbDocDialog(kbIndex));
    block.appendChild(addBtn);
    host.appendChild(block);
  });
  if (draft.agent.knowledgeBases.length === 0) {
    host.appendChild(el("p", "field-hint", "None yet."));
  }
  renderBuilderPreview();
}

let kbDocFiles = [];

function kbDocStatus(message, warn = false) {
  const element = $("kb-doc-status");
  if (!element) return;
  element.hidden = !message;
  element.textContent = message || "";
  element.classList.toggle("warn", warn);
}

function setKbDocTab(textMode) {
  $("kb-doc-panel-files").hidden = textMode;
  $("kb-doc-panel-text").hidden = !textMode;
  const filesTab = $("kb-doc-tab-files");
  const textTab = $("kb-doc-tab-text");
  filesTab.classList.toggle("active", !textMode);
  textTab.classList.toggle("active", textMode);
  filesTab.setAttribute("aria-selected", String(!textMode));
  textTab.setAttribute("aria-selected", String(textMode));
}

function openKbDocDialog(kbIndex) {
  state.kbDocIndex = kbIndex;
  kbDocFiles = [];
  const kb = state.builder?.agent?.knowledgeBases?.[kbIndex];
  $("kb-doc-dest").textContent = kb?.name || "New collection";
  $("kb-doc-file").value = "";
  $("kb-doc-files").replaceChildren();
  $("kb-doc-name").value = "";
  $("kb-doc-text").value = "";
  kbDocStatus("");
  setKbDocTab(false);
  openDialog("kb-doc-dialog");
}

async function submitKbDocDialog(event) {
  event.preventDefault();
  const kb = state.builder?.agent?.knowledgeBases?.[state.kbDocIndex];
  if (!kb) return;
  kb.documents = kb.documents || [];
  try {
    if (!$("kb-doc-panel-text").hidden) {
      const text = $("kb-doc-text").value;
      if (!text.trim()) { kbDocStatus("Paste some text first.", true); return; }
      const rawName = $("kb-doc-name").value.trim() || "pasted-text";
      const name = /\.[a-z0-9]{1,5}$/i.test(rawName) ? rawName : `${rawName}.md`;
      kb.documents.push(await uploadBuilderDocument(new Blob([text], { type: "text/plain" }), name));
    } else {
      if (kbDocFiles.length === 0) { kbDocStatus("Choose at least one file.", true); return; }
      for (const file of kbDocFiles) {
        kb.documents.push(await uploadBuilderDocument(file, file.name));
      }
    }
  } catch (error) {
    kbDocStatus(error.message, true);
    return;
  }
  state.builderDirty = true;
  scheduleDraftSave();
  closeDialog("kb-doc-dialog");
  renderBuilderKnowledge();
  builderStatus(`Added document(s) to ${kb.name || "knowledge base"}.`);
}

function slugifyProfileId(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

const BUILDER_STEPS = ["basics", "tools", "knowledge", "options"];

function setBuilderStep(step, focus = true) {
  state.builderStep = step;
  const stepIndex = BUILDER_STEPS.indexOf(step);
  const back = $("builder-back");
  const next = $("builder-next");
  if (back) back.hidden = stepIndex <= 0;
  if (next) {
    next.hidden = false;
    next.textContent = stepIndex >= BUILDER_STEPS.length - 1 ? "Complete" : "Next";
  }
  for (const section of document.querySelectorAll(".builder-step")) {
    section.hidden = section.dataset.step !== step;
  }
  for (const button of document.querySelectorAll("[data-builder-step]")) {
    const active = button.dataset.builderStep === step;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  }
  if (focus) {
    const section = document.querySelector(`.builder-step[data-step="${step}"]`);
    section?.querySelector("input, textarea, select")?.focus();
  }
}

function previewSection(title, step) {
  const section = el("div", "builder-preview-section");
  const head = el("div", "builder-preview-head");
  head.appendChild(el("strong", "", title));
  const edit = el("button", "button secondary builder-preview-edit", "Edit");
  edit.type = "button";
  edit.addEventListener("click", () => {
    setBuilderStep(step);
    closeDialog("builder-preview-dialog");
  });
  head.appendChild(edit);
  section.appendChild(head);
  return section;
}

function previewRow(section, label, value) {
  const row = el("div", "builder-preview-row");
  row.appendChild(el("span", "builder-preview-label", label));
  row.appendChild(el("span", "builder-preview-value", value || "—"));
  section.appendChild(row);
  return row;
}

function previewField(section, label, input) {
  const row = el("div", "builder-preview-row");
  row.appendChild(el("span", "builder-preview-label", label));
  row.appendChild(input);
  section.appendChild(row);
  return row;
}

function renderBuilderPreview() {
  const host = $("builder-preview-body");
  const draft = state.builder;
  if (!host || !draft) return;
  host.replaceChildren();
  $("builder-preview-revision").textContent = state.builderSavedId ? `revision ${draft.revision ?? "—"}` : "unsaved";

  // Identity — Agent/Model/Instructions are editable right in the preview.
  const identity = previewSection("Identity", "basics");
  const derivedId = () => state.builderSavedId || slugifyProfileId($("builder-agent-name")?.value || "") || draft.id || "—";
  const agentInput = document.createElement("input");
  agentInput.value = $("builder-agent-name")?.value || "";
  agentInput.placeholder = "Agent name";
  agentInput.addEventListener("input", () => {
    $("builder-agent-name").value = agentInput.value;
    state.builderDirty = true;
    idValue.textContent = derivedId();
  });
  const modelInput = document.createElement("select");
  fillModelSelect(modelInput, currentBuilderModelId());
  modelInput.addEventListener("change", () => {
    setBuilderModelValue(modelInput.value);
    state.builderDirty = true;
  });
  const instructionsInput = document.createElement("textarea");
  instructionsInput.rows = 4;
  instructionsInput.value = $("builder-instructions")?.value || "";
  instructionsInput.addEventListener("input", () => {
    $("builder-instructions").value = instructionsInput.value;
    state.builderDirty = true;
  });
  const idRow = previewRow(identity, "Profile ID", derivedId());
  const idValue = idRow.querySelector(".builder-preview-value");
  previewField(identity, "Agent name", agentInput);
  previewRow(identity, "Provider", $("builder-provider")?.selectedOptions?.[0]?.textContent || "—");
  previewField(identity, "Model", modelInput);
  previewField(identity, "Instructions", instructionsInput);
  previewRow(identity, "Description", $("builder-description")?.value || "—");
  host.appendChild(identity);

  const tools = previewSection("Tools & credentials", "tools");
  previewRow(tools, "Built-in tools", $("builder-builtin-health")?.checked ? "system_health" : "—");
  const catalogIds = draft.agent?.toolConfigIds || [];
  const catalogNames = catalogIds.map((id) => (state.vaultTools || []).find((tool) => tool.id === id)?.name || id);
  previewRow(tools, "Catalog tools", catalogNames.length ? catalogNames.join(", ") : "None selected");
  const webOn = $("builder-web-access")?.checked === true;
  const webProviderLabel = $("builder-web-provider")?.selectedOptions?.[0]?.textContent || "Server default";
  previewRow(tools, "Web access", webOn ? `On (${webProviderLabel})` : "Off");
  const mcpNames = (draft.agent?.mcpConnectionConfigIds || []).map((id) => (state.vaultMcpConnections || []).find((conn) => conn.id === id)?.name || id);
  previewRow(tools, "MCP servers", mcpNames.length ? mcpNames.join(", ") : "None");
  previewRow(tools, "MCP catalogue", (draft.agent?.mcpCatalogueIds || []).join(", ") || "None");
  if ((draft.agent?.tools || []).length) {
    let customCount = "—";
    try {
      const parsedTools = JSON.parse($("builder-tools-json")?.value || "[]");
      customCount = Array.isArray(parsedTools) ? `${parsedTools.length} custom tool(s)` : "Not an array";
    } catch {
      customCount = "Invalid JSON";
    }
    previewRow(tools, "Custom tools (legacy inline)", customCount);
  }
  const slots = draft.credentials || [];
  previewRow(tools, "Credential slots", slots.length ? slots.map((slot) => `${slot.label || slot.name}${slot.required ? " (required)" : ""}`).join(", ") : "None declared");
  host.appendChild(tools);

  const knowledge = previewSection("Knowledge", "knowledge");
  const bases = draft.agent?.knowledgeBases || [];
  if (bases.length === 0) previewRow(knowledge, "Knowledge bases", "None yet");
  for (const kb of bases) {
    previewRow(knowledge, kb.name || "Unnamed knowledge base", (kb.documents || []).map((doc) => doc.name).join(", ") || "No documents");
  }
  host.appendChild(knowledge);

  const options = previewSection("Options", "options");
  previewRow(options, "Eval suite", $("builder-eval-suite")?.value || "—");
  const derivedFeatures = [];
  if ((draft.agent?.knowledgeBases || []).length) derivedFeatures.push("knowledge_bases");
  if ($("builder-web-access")?.checked || (draft.agent?.toolConfigIds || []).length || (draft.agent?.mcpConnectionConfigIds || []).length || (draft.agent?.mcpCatalogueIds || []).length || $("builder-builtin-health")?.checked) derivedFeatures.push("tools");
  previewRow(options, "Required features", derivedFeatures.join(", ") || "None");
  previewRow(options, "Limits", ($("builder-limit-cost")?.value.trim() || $("builder-limit-tokens")?.value.trim()) ? "Set" : "Not set");
  host.appendChild(options);
}

async function refreshBuilderProviders() {
  const fallback = [
    { id: "openrouter", name: "OpenRouter" },
    { id: "openai", name: "OpenAI" },
    { id: "anthropic", name: "Anthropic" },
    { id: "custom", name: "Custom OpenAI-compatible" },
  ];
  const current = currentConnection();
  if (!current) {
    state.providerPresets = fallback;
    state.serverProvider = null;
    state.serverModels = [];
    state.serverModelsProvider = null;
    return;
  }
  try {
    const payload = await api(`/api/connections/${encodeURIComponent(current.id)}/provider`);
    state.providerPresets = Array.isArray(payload.presets) && payload.presets.length > 0 ? payload.presets : fallback;
    state.serverProvider = payload.provider || null;
  } catch {
    state.providerPresets = fallback;
    state.serverProvider = null;
    state.serverModels = [];
    state.serverModelsProvider = null;
  }
}

async function refreshVaultProviders() {
  const current = currentConnection();
  state.serverProviderConfig = null;
  state.vaultProviders = [];
  if (!current) return;
  try {
    const payload = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/providers`);
    state.providerPresets = Array.isArray(payload.presets) && payload.presets.length > 0 ? payload.presets : state.providerPresets;
    const provider = payload.provider;
    if (provider) {
      state.serverProviderConfig = provider;
      state.vaultProviders = [{
        id: String(provider.provider),
        preset: String(provider.provider),
        name: String(provider.name || provider.provider),
        baseUrl: String(provider.baseUrl || ""),
        hasApiKey: provider.hasApiKey === true,
      }];
    }
  } catch {
    state.serverProviderConfig = null;
    state.vaultProviders = [];
  }
}

function populateBuilderProviders() {
  const select = $("builder-provider");
  if (!select) return;
  const provider = state.serverProviderConfig;
  const wanted = state.builder?.agent?.model?.provider || "";
  select.replaceChildren(option(select, "", provider ? `Server: ${provider.provider}` : "No provider configured on this server"));
  if (provider) {
    option(select, String(provider.provider), `${provider.provider}${provider.hasApiKey === false ? " (no key)" : ""}`);
  }
  select.value = wanted && [...select.options].some((item) => item.value === wanted) ? wanted : "";
  void populateBuilderModels();
}

function builderModelOptions() {
  if (!state.serverProviderConfig) return [];
  return (state.vaultModels || []).map((model) => ({
    value: model.id,
    label: model.name && model.name !== model.id ? `${model.name} (${model.id})${model.free ? " · free" : ""}` : `${model.id}${model.free ? " · free" : ""}`,
  }));
}

function fillModelSelect(select, currentId) {
  const provider = $("builder-provider")?.value || "";
  const options = builderModelOptions();
  select.replaceChildren();
  if (options.length === 0) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = provider ? `No models loaded for ${provider}` : "Select a provider first";
    select.appendChild(placeholder);
    select.value = "";
    return;
  }
  for (const model of options) option(select, model.value, model.label);
  select.value = options.some((model) => model.value === currentId) ? currentId : "";
}

function currentBuilderModelId() {
  return $("builder-model")?.value || "";
}

function setBuilderModelValue(modelId) {
  const select = $("builder-model");
  if (!select) return;
  select.value = [...select.options].some((item) => item.value === modelId) ? modelId : "";
}

function updateModelHint() {
  const hint = $("builder-model-hint");
  if (!hint) return;
  const provider = state.serverProviderConfig;
  hint.textContent = !provider
    ? "No model provider configured on this server — add one in Settings."
    : builderModelOptions().length > 0
      ? `Live models from ${provider.provider}.`
      : `No models returned by ${provider.provider} — check its API key.`;
}

async function populateBuilderModels() {
  const select = $("builder-model");
  if (!select) return;
  const current = currentConnection();
  fillModelSelect(select, state.builder?.agent?.model?.model || "");
  updateModelHint();
  if (!current || !state.serverProviderConfig) {
    state.vaultModels = [];
    return;
  }
  try {
    const payload = await api(`/api/connections/${encodeURIComponent(current.id)}/models`);
    state.vaultModels = payload.models || [];
  } catch {
    state.vaultModels = [];
  }
  fillModelSelect(select, state.builder?.agent?.model?.model || "");
  updateModelHint();
  renderBuilderPreview();
}

function populateSuiteSelect(current) {
  const select = $("builder-eval-suite");
  if (!select) return;
  select.replaceChildren(option(select, "", "None"));
  for (const suite of state.suites || []) {
    if (suite?.id) option(select, String(suite.id), suite.title ? `${suite.title} (${suite.id})` : String(suite.id));
  }
  if (current && ![...select.options].some((item) => item.value === current)) {
    option(select, current, current);
  }
  select.value = current || "";
}

function renderBuilder() {
  const draft = state.builder;
  if (!draft) return;
  const savedId = state.builderSavedId || "";
  $("builder-title").textContent = savedId ? (draft.title || savedId) : "New profile";
  $("builder-breadcrumb").textContent = savedId ? (draft.title || savedId) : "New profile";
  $("builder-sub").textContent = savedId
    ? `Revision ${draft.revision ?? "—"} · ${String(draft.contentHash || "").slice(0, 12)} · stored in evals`
    : "New profile.";
  $("builder-agent-name").value = draft.agent?.name || "";
  populateBuilderProviders();
  $("builder-instructions").value = draft.agent?.instructions || "";
  $("builder-description").value = draft.description || "";
  const healthBox = $("builder-builtin-health");
  if (healthBox) healthBox.checked = (draft.agent?.builtinTools || []).includes("system_health");
  $("builder-tools-json").value = draft.agent?.tools?.length ? JSON.stringify(draft.agent.tools, null, 2) : "";
  $("builder-limit-cost").value = draft.agent?.limits?.maxCostUsd ?? "";
  $("builder-limit-tokens").value = draft.agent?.limits?.maxTotalTokens ?? "";
  populateSuiteSelect(draft.agent?.metadata?.evalSuite || "");
  // Required features/tool refs are derived at collect time (legacy refs preserved).
  const choosing = !savedId && state.builderChoice !== "manual";
  $("builder-chooser").hidden = !choosing;
  $("builder-preview-btn").hidden = choosing;
  $("builder-form").hidden = choosing;
  $("builder-import-label").hidden = choosing;
  $("builder-validate").hidden = choosing;
  $("builder-save").hidden = choosing;
  $("builder-export").hidden = !savedId;
  $("builder-export").disabled = !savedId;
  $("builder-chat").hidden = !savedId;
  $("builder-run").hidden = !savedId;
  $("builder-deploy").hidden = !savedId;
  $("builder-deploy").disabled = !savedId;
  renderBuilderWebAccess();
  renderBuilderToolConfigs();
  renderBuilderMcpConnections();
  renderBuilderMcpCatalogue();
  renderBuilderSlots();
  renderBuilderKnowledge();
  $("builder-layout").hidden = choosing;
  $("builder-steps").hidden = choosing;
  setBuilderStep(state.builderStep || "basics", false);
  renderBuilderPreview();
}

function collectBuilderDraft() {
  const draft = state.builder;
  if (!draft) throw new Error("No profile is being edited.");
  const parseJsonField = (id, label) => {
    const text = $(id).value.trim();
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${label} is not valid JSON.`);
    }
  };
  const tools = parseJsonField("builder-tools-json", "Custom tools");
  if (tools !== undefined && !Array.isArray(tools)) throw new Error("Custom tools must be a JSON array.");
  const limits = { ...(draft.agent?.limits || {}) };
  const costValue = Number.parseFloat($("builder-limit-cost")?.value ?? "");
  if (Number.isFinite(costValue) && costValue > 0) limits.maxCostUsd = costValue;
  else delete limits.maxCostUsd;
  const tokensValue = Number.parseInt($("builder-limit-tokens")?.value ?? "", 10);
  if (Number.isFinite(tokensValue) && tokensValue > 0) limits.maxTotalTokens = tokensValue;
  else delete limits.maxTotalTokens;
  const sessionPolicy = draft.agent?.sessionPolicy;
  const evalSuite = $("builder-eval-suite").value.trim();
  const metadata = { ...(draft.agent?.metadata || {}) };
  if (evalSuite) metadata.evalSuite = evalSuite;
  else delete metadata.evalSuite;
  const toolConfigIds = [...(draft.agent?.toolConfigIds || [])];
  const mcpConnectionConfigIds = [...(draft.agent?.mcpConnectionConfigIds || [])];
  const mcpCatalogueIds = [...(draft.agent?.mcpCatalogueIds || [])];
  const webOn = $("builder-web-access")?.checked === true;
  const webSearchProvider = webOn ? ($("builder-web-provider")?.value || undefined) : undefined;
  const builtinTools = $("builder-builtin-health")?.checked ? ["system_health"] : [];
  if (webOn) builtinTools.push("web_search", "web_fetch");
  const features = [];
  if ((draft.agent?.knowledgeBases || []).length > 0) features.push("knowledge_bases");
  if (builtinTools.length > 0 || toolConfigIds.length > 0 || mcpConnectionConfigIds.length > 0 || mcpCatalogueIds.length > 0) features.push("tools");
  const toolRefs = [...(draft.requires?.toolRefs || [])];
  return {
    id: state.builderSavedId || slugifyProfileId($("builder-agent-name").value),
    title: draft.title?.trim() ? draft.title.trim() : $("builder-agent-name").value.trim(),
    description: $("builder-description").value.trim() || undefined,
    agent: {
      name: $("builder-agent-name").value.trim(),
      instructions: $("builder-instructions").value,
      model: {
        model: currentBuilderModelId(),
        ...($("builder-provider")?.value ? { provider: $("builder-provider").value } : {}),
      },
      builtinTools,
      ...($("builder-citation")?.value ? { citationMode: $("builder-citation").value } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(toolConfigIds.length ? { toolConfigIds } : {}),
      ...(webSearchProvider ? { webSearchProvider } : {}),
      ...(mcpConnectionConfigIds.length ? { mcpConnectionConfigIds } : {}),
      ...(mcpCatalogueIds.length ? { mcpCatalogueIds } : {}),
      knowledgeBases: draft.agent.knowledgeBases || [],
      ...(limits !== undefined ? { limits } : {}),
      ...(sessionPolicy !== undefined ? { sessionPolicy } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    },
    credentials: draft.credentials || [],
    requires: { features, toolRefs },
  };
}

let builderDraftTimer = null;

function builderDraftKey(id) {
  return `evals-builder-draft:${id || "new"}`;
}

function scheduleDraftSave() {
  if (builderDraftTimer) clearTimeout(builderDraftTimer);
  builderDraftTimer = setTimeout(saveBuilderDraft, 400);
}

function saveBuilderDraft() {
  if (!state.builder) return;
  try {
    const draft = collectBuilderDraft();
    const key = builderDraftKey(state.builderSavedId || "new");
    localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), step: state.builderStep, choice: state.builderChoice, draft }));
  } catch {
    // Invalid in-progress JSON etc. — keep the last good draft.
  }
}

function clearBuilderDraft(id) {
  try {
    localStorage.removeItem(builderDraftKey(id || state.builderSavedId || "new"));
    localStorage.removeItem(builderDraftKey("new"));
  } catch {}
}

function loadBuilderDraft(id) {
  try {
    const raw = localStorage.getItem(builderDraftKey(id || "new"));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.draft || !parsed.savedAt || Date.now() - parsed.savedAt > 24 * 3600_000) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function saveBuilderProfile() {
  const saveBtn = $("builder-save");
  const nextBtn = $("builder-next");
  if (saveBtn) saveBtn.disabled = true;
  if (nextBtn) { nextBtn.disabled = true; nextBtn.textContent = "Saving…"; }
  try {
    const draft = collectBuilderDraft();
    const result = await api("/api/agent-profiles", { method: "POST", body: { draft } });
    state.builder = builderFromStored(result.profile);
    state.builderSavedId = result.profile.id;
    state.builderDirty = false;
    clearBuilderDraft(result.profile.id);
    renderBuilder();
    builderStatus(`Saved ${result.profile.id} revision ${result.profile.revision}.`);
    toast(`Saved ${result.profile.id} r${result.profile.revision}.`);
    await loadBase();
    return true;
  } catch (error) {
    builderStatus(error.message, true);
    return false;
  } finally {
    if (saveBtn) saveBtn.disabled = false;
    if (nextBtn) { nextBtn.disabled = false; setBuilderStep(state.builderStep, false); }
  }
}

async function openProfileBuilder(id) {
  state.builderDirty = false;
  state.builderChoice = "";
  state.builderStep = "basics";
  state.builderIdTouched = false;
  if (id) {
    try {
      const payload = await api(`/api/agent-profiles/${encodeURIComponent(id)}`);
      state.builder = builderFromStored(payload.profile);
      state.builderSavedId = payload.profile.id;
    } catch (error) {
      state.builder = emptyBuilderDraft();
      state.builderSavedId = "";
      setTimeout(() => builderStatus(error.message, true), 0);
    }
  } else {
    state.builder = emptyBuilderDraft();
    state.builderSavedId = "";
  }
  const recovered = loadBuilderDraft(id);
  if (recovered) {
    state.builder = builderFromStored(recovered.draft);
    if (!id) state.builderSavedId = "";
    state.builderChoice = recovered.choice || "manual";
    state.builderStep = recovered.step || "basics";
    state.builderDirty = true;
    setTimeout(() => builderStatus("Draft recovered."), 0);
  }
  await refreshBuilderProviders().catch(() => undefined);
  await refreshVaultTools().catch(() => undefined);
  await refreshVaultWebSearch().catch(() => undefined);
  await refreshVaultMcpConnections().catch(() => undefined);
  await refreshServerMcp().catch(() => undefined);
  renderBuilder();
  void refreshDeployStateLine();
}

function renderBuilderDeployments(deployments) {
  const host = $("builder-deployments");
  if (!host) return;
  host.replaceChildren();
  if (!deployments?.length) return;
  host.appendChild(el("p", "field-hint", "Deployment history"));
  for (const record of deployments.slice(0, 10)) {
    const row = el("div", "builder-deployment-row");
    const connection = (state.connections || []).find((item) => item.id === record.connectionId);
    const statusText = record.status === "deployed" ? `Deployed v${record.version ?? "—"}` : "Failed";
    row.appendChild(el("div", "", `${statusText} · revision ${record.revision} · ${String(record.contentHash || "").slice(0, 8)}`));
    row.appendChild(el("span", "row-sub", `${connection ? displayServerLabel(connection) : `server ${String(record.connectionId || "").slice(0, 8)}`} · ${record.deployedAt || ""} · agent ${String(record.agentId || "—").slice(0, 8)}`));
    if (record.error) row.appendChild(el("span", "row-sub row-error", record.error));
    host.appendChild(row);
  }
}

async function refreshDeployStateLine() {
  const line = $("deploy-state");
  const builderLine = $("builder-deploy-state");
  const profileId = state.deployProfileId || state.builderSavedId;
  if (!line || !profileId) {
    if (builderLine) builderLine.hidden = true;
    return;
  }
  try {
    const payload = await api(`/api/agent-profiles/${encodeURIComponent(profileId)}/deployments`);
    const deployments = payload.deployments || [];
    renderBuilderDeployments(deployments);
    const describe = (record) => {
      if (!record) return "Not deployed yet.";
      const current = state.deployProfile || state.builder;
      const drifted = current && record.contentHash !== current.contentHash;
      return drifted
        ? `Drifted — deployed hash ${String(record.contentHash || "").slice(0, 8)} differs from stored revision ${current.revision ?? "—"}. Redeploy to update.`
        : `Deployed v${record.version ?? "—"} · ${String(record.contentHash || "").slice(0, 8)} · ${record.deployedAt || ""}`;
    };
    if (line && state.deployProfileId) {
      const selectedServer = $("deploy-server")?.value;
      const record = deployments.find((item) => item.connectionId === selectedServer && item.status === "deployed")
        || deployments.find((item) => item.status === "deployed");
      line.hidden = false;
      line.classList.toggle("warn", Boolean(record && state.deployProfile && record.contentHash !== state.deployProfile.contentHash));
      line.textContent = record ? describe(record) : "Not deployed to this server yet.";
    }
    if (builderLine && state.builderSavedId === profileId) {
      const current = currentConnection();
      const record = deployments.find((item) => item.connectionId === current?.id && item.status === "deployed")
        || deployments.find((item) => item.status === "deployed");
      builderLine.hidden = false;
      builderLine.classList.toggle("warn", Boolean(record && state.builder && record.contentHash !== state.builder.contentHash));
      builderLine.textContent = record ? describe(record) : "Not deployed yet — use Deploy to install it on a server.";
    }
  } catch {
    // Deployment state is decorative; the dialog remains usable without it.
  }
}

function setDeployHint(message) {
  const hint = $("deploy-hint");
  if (!hint) return;
  hint.hidden = !message;
  hint.textContent = message || "";
}

function resetDeployPreflight() {
  state.deployPreflightOk = false;
  setDeployHint("Check readiness first — Deploy unlocks when all checks pass.");
  $("deploy-checks").replaceChildren();
  $("deploy-start").disabled = true;
  const card = $("deploy-progress-card");
  card.hidden = true;
  card.classList.remove("done", "failed");
}

function collectDeployCredentials() {
  const credentials = {};
  for (const input of document.querySelectorAll("#deploy-credentials input[data-slot]")) {
    if (input.value) credentials[input.dataset.slot] = input.value;
  }
  return credentials;
}

function renderDeployCredentials() {
  const host = $("deploy-credentials");
  host.replaceChildren();
  for (const slot of state.deployProfile?.credentials || []) {
    const label = el("label", "field", slot.label || slot.name);
    const input = document.createElement("input");
    input.type = "password";
    input.autocomplete = "off";
    input.dataset.slot = slot.name;
    input.placeholder = slot.required ? "Required" : "Optional";
    label.appendChild(input);
    host.appendChild(label);
  }
}

async function openDeployDialog(profileId) {
  if (!profileId) return;
  try {
    const payload = await api(`/api/agent-profiles/${encodeURIComponent(profileId)}`);
    state.deployProfileId = profileId;
    state.deployProfile = payload.profile;
  } catch (error) {
    toast(error.message);
    return;
  }
  $("deploy-title").textContent = `Deploy ${state.deployProfile.title || profileId}`;
  const select = $("deploy-server");
  select.replaceChildren();
  const online = onlineConnections();
  if (online.length === 0) option(select, "", "No server online");
  for (const connection of online) {
    option(select, connection.id, `${displayServerLabel(connection)} — ${connection.baseUrl}`);
  }
  const current = currentConnection();
  select.value = current?.id || "";
  renderDeployCredentials();
  resetDeployPreflight();
  $("deploy-state").hidden = true;
  openDialog("deploy-dialog");
  void refreshDeployStateLine();
}

async function runDeployPreflight() {
  const button = $("deploy-preflight-btn");
  const connectionId = $("deploy-server").value;
  if (!state.deployProfileId || !connectionId) {
    toast("Choose a server first.");
    return;
  }
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    const payload = await api(`/api/agent-profiles/${encodeURIComponent(state.deployProfileId)}/preflight`, {
      method: "POST",
      body: { connectionId, credentials: collectDeployCredentials() },
    });
    const preflight = payload.preflight;
    const list = $("deploy-checks");
    list.replaceChildren();
    for (const check of preflight.checks || []) {
      list.appendChild(el("li", check.ok ? "ok" : "fail", `${check.ok ? "✓" : "✗"} ${check.name} — ${check.detail}`));
    }
    state.deployPreflightOk = preflight.ok === true;
    $("deploy-start").disabled = !state.deployPreflightOk;
    setDeployHint(state.deployPreflightOk ? "" : "Fix the ✗ items above, then check readiness again.");
    if (!state.deployPreflightOk) toast("Some checks failed — fix the items above.");
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
    button.textContent = "Check readiness";
  }
}

async function startDeployFromDialog() {
  const profileId = state.deployProfileId;
  const connectionId = $("deploy-server").value;
  if (!profileId || !connectionId) return;
  const button = $("deploy-start");
  const card = $("deploy-progress-card");
  const phaseEl = $("deploy-phase");
  const percentEl = $("deploy-percent");
  const bar = $("deploy-bar");
  const logs = $("deploy-logs");
  button.disabled = true;
  button.textContent = "Deploying 0%";
  button.style.backgroundImage = "linear-gradient(90deg, rgba(255,255,255,0.35) 0%, rgba(255,255,255,0) 0%)";
  card.hidden = false;
  card.classList.remove("done", "failed");
  logs.hidden = true;
  $("deploy-progress-toggle").setAttribute("aria-expanded", "false");
  logs.textContent = "";
  phaseEl.textContent = "Preflight…";
  percentEl.textContent = "0%";
  bar.style.width = "0%";
  let finishedReady = false;
  try {
    const started = await api(`/api/agent-profiles/${encodeURIComponent(profileId)}/deploy`, {
      method: "POST",
      body: { connectionId, credentials: collectDeployCredentials() },
    });
    let job;
    for (;;) {
      job = await api(`/api/agent-profile-deployments/${encodeURIComponent(started.jobId)}`);
      button.textContent = job.status === "ready" ? "Deployed" : `Deploying ${job.percent}%`;
      button.style.backgroundImage = `linear-gradient(90deg, rgba(255,255,255,0.35) ${job.percent}%, rgba(255,255,255,0) ${job.percent}%)`;
      phaseEl.textContent = job.status === "error" ? `Failed — ${job.error || "see logs"}` : job.status === "ready" ? "Ready" : `${job.phase}…`;
      percentEl.textContent = `${job.percent}%`;
      bar.style.width = `${job.percent}%`;
      logs.textContent = (job.lines || []).join("\n");
      if (!logs.hidden) logs.scrollTop = logs.scrollHeight;
      if (job.status === "ready" || job.status === "error") break;
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    if (job.status === "ready") {
      finishedReady = true;
      card.classList.add("done");
      toast(`Deployed ${profileId} v${job.deployment?.version ?? "—"}.`);
      await loadBase({ freshHealth: true });
      renderConnectSheet();
      await refreshDeployStateLine();
      await refreshCurrentAgent().catch(() => undefined);
      setTimeout(() => { card.hidden = true; }, 1500);
    } else {
      card.classList.add("failed");
      logs.hidden = false;
      $("deploy-progress-toggle").setAttribute("aria-expanded", "true");
      toast(job.error || "Deploy failed.");
    }
  } catch (error) {
    card.classList.add("failed");
    phaseEl.textContent = "Failed";
    toast(translateServerError(error.message));
  } finally {
    button.disabled = finishedReady ? true : !state.deployPreflightOk;
    if (!finishedReady) { button.textContent = "Deploy"; button.style.backgroundImage = ""; }
  }
}

function providerStatus(message, warn = false) {
  const element = $("settings-provider-status");
  if (!element) return;
  element.hidden = !message;
  element.textContent = message || "";
  element.classList.toggle("warn", warn);
}

const FALLBACK_PROVIDER_PRESETS = [
  { id: "openrouter", name: "OpenRouter", defaultBaseUrl: "https://openrouter.ai/api/v1" },
  { id: "openai", name: "OpenAI", defaultBaseUrl: "https://api.openai.com/v1" },
  { id: "anthropic", name: "Anthropic", defaultBaseUrl: "https://api.anthropic.com" },
  { id: "google", name: "Google Gemini", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  { id: "deepseek", name: "DeepSeek", defaultBaseUrl: "https://api.deepseek.com/v1" },
  { id: "custom", name: "Custom OpenAI-compatible", defaultBaseUrl: "" },
];

function populateSettingsPresets() {
  const select = $("settings-prov-preset");
  if (!select) return;
  const current = select.value;
  const presets = (state.providerPresets || []).length > 0 ? state.providerPresets : FALLBACK_PROVIDER_PRESETS;
  select.replaceChildren(option(select, "", "Choose a provider"));
  for (const preset of presets) {
    option(select, String(preset.id), String(preset.name || preset.id));
  }
  if (current && [...select.options].some((item) => item.value === current)) select.value = current;
}

function renderSettingsProviders() {
  const host = $("settings-providers");
  if (!host) return;
  host.replaceChildren();
  const warning = $("settings-secrets-warning");
  if (warning) warning.hidden = true;
  const current = currentConnection();
  if (!current) {
    host.appendChild(el("p", "empty", "Connect a server to configure its model provider."));
    return;
  }
  const provider = state.serverProviderConfig;
  if (!provider) {
    host.appendChild(el("p", "empty", `No model provider configured on ${displayServerLabel(current)} yet.`));
    return;
  }
  const row = el("div", "settings-provider-row");
  const main = el("div", "server-main");
  main.appendChild(el("div", "row-title", String(provider.name || provider.provider)));
  main.appendChild(el("span", "row-sub", `${provider.provider} · ${provider.baseUrl || "—"} · ${provider.hasApiKey ? "key saved" : "no key"}`));
  row.appendChild(main);
  const actions = el("div", "row-actions");
  const test = el("button", "button secondary", "Test");
  test.type = "button";
  test.addEventListener("click", async () => {
    try {
      const result = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/providers/test`, {
        method: "POST",
        body: { provider: provider.provider, baseUrl: provider.baseUrl || "" },
      });
      providerStatus(`Connection OK — ${result.models ?? 0} model(s) available.`, false);
    } catch (error) {
      providerStatus(error.message, true);
    }
  });
  const edit = el("button", "button secondary", "Edit");
  edit.type = "button";
  edit.addEventListener("click", () => openProviderForm(provider));
  actions.append(test, edit);
  row.appendChild(actions);
  host.appendChild(row);
}

function openProviderForm(record) {
  state.providerEditingId = record?.provider || "";
  populateSettingsPresets();
  $("settings-prov-preset").value = record?.provider || "";
  $("settings-prov-baseurl").value = record?.baseUrl || "";
  const keyInput = $("settings-prov-key");
  keyInput.value = "";
  keyInput.placeholder = record?.hasApiKey ? "Leave blank to keep the saved key" : "API key";
  $("vault-provider-form").hidden = false;
  providerStatus(record ? "Blank key = keep saved key." : "");
  $("settings-prov-preset").focus();
}

async function saveProviderForm() {
  const current = currentConnection();
  if (!current) {
    providerStatus("Connect a server first.", true);
    return;
  }
  const presetId = $("settings-prov-preset").value;
  if (!presetId) {
    providerStatus("Choose a provider.", true);
    return;
  }
  const apiKey = $("settings-prov-key").value;
  try {
    await api(`/api/connections/${encodeURIComponent(current.id)}/settings/providers`, {
      method: "PUT",
      body: {
        provider: presetId,
        baseUrl: $("settings-prov-baseurl").value.trim(),
        ...(apiKey ? { apiKey } : {}),
      },
    });
    $("vault-provider-form").hidden = true;
    state.providerEditingId = "";
    providerStatus(`Saved ${presetId} on ${displayServerLabel(current)}.`);
    toast(`Provider saved on ${displayServerLabel(current)}.`);
    await refreshVaultProviders();
    renderSettingsProviders();
    populateBuilderProviders();
  } catch (error) {
    providerStatus(error.message, true);
  }
}

async function testProviderForm() {
  const current = currentConnection();
  if (!current) {
    providerStatus("Connect a server first.", true);
    return;
  }
  try {
    const result = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/providers/test`, {
      method: "POST",
      body: {
        provider: $("settings-prov-preset").value,
        baseUrl: $("settings-prov-baseurl").value.trim(),
        apiKey: $("settings-prov-key").value,
      },
    });
    providerStatus(result.ok ? `Connection OK — ${result.models ?? 0} model(s) available.` : "Provider test failed — check the details and try again.", !result.ok);
  } catch (error) {
    providerStatus(error.message, true);
  }
}

async function refreshVaultTools() {
  try {
    const payload = await api("/api/settings/tools");
    state.vaultTools = payload.tools || [];
    if (payload.secretsConfigured === true) state.secretsConfigured = true;
  } catch {
    state.vaultTools = [];
  }
}

function toolStatus(message, warn = false) {
  const element = $("settings-tool-status");
  if (!element) return;
  element.hidden = !message;
  element.textContent = message || "";
  element.classList.toggle("warn", warn);
}

function renderSettingsTools() {
  const host = $("settings-tools");
  if (!host) return;
  host.replaceChildren();
  const list = state.vaultTools || [];
  if (list.length === 0) {
    host.appendChild(el("p", "empty", "No tools configured yet. Add one to pick it in profiles."));
    return;
  }
  for (const tool of list) {
    const row = el("div", "settings-provider-row");
    const main = el("div", "server-main");
    main.appendChild(el("div", "row-title", tool.name));
    const credText = tool.hasCredentials
      ? tool.credentialNames.map((name) => `${name}=${tool.maskedCredentials?.[name] || "saved"}`).join(", ")
      : "no credentials";
    main.appendChild(el("span", "row-sub", `${tool.kind} · ${tool.url || "no URL"} · ${credText}`));
    row.appendChild(main);
    const actions = el("div", "row-actions");
    const edit = el("button", "button secondary", "Edit");
    edit.type = "button";
    edit.addEventListener("click", () => openToolForm(tool));
    const remove = el("button", "button secondary", "Delete");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      const confirmed = await confirmAction({
        title: "Delete tool?",
        message: `Delete tool config ${tool.name}? Profiles referencing it will fail preflight until updated.`,
        confirmLabel: "Delete",
      });
      if (!confirmed) return;
      try {
        await api(`/api/settings/tools/${encodeURIComponent(tool.id)}`, { method: "DELETE" });
        await refreshVaultTools();
        renderSettingsTools();
        renderBuilderToolConfigs();
        toast("Tool deleted.");
      } catch (error) {
        toolStatus(error.message, true);
      }
    });
    actions.append(edit, remove);
    row.appendChild(actions);
    host.appendChild(row);
  }
}

function renderToolCredentialRows() {
  const host = $("settings-tool-credentials");
  if (!host) return;
  host.replaceChildren();
  state.toolFormCredentials.forEach((cred, index) => {
    const row = el("div", "tool-cred-row");
    const nameInput = document.createElement("input");
    nameInput.placeholder = "Credential name (e.g. apiKey)";
    nameInput.value = cred.name || "";
    nameInput.disabled = cred.existing === true;
    nameInput.addEventListener("input", () => { cred.name = nameInput.value; });
    const valueInput = document.createElement("input");
    valueInput.type = "password";
    valueInput.value = cred.value || "";
    valueInput.placeholder = cred.existing ? "Leave blank to keep the saved value" : "Value";
    valueInput.setAttribute("autocomplete", "off");
    valueInput.addEventListener("input", () => { cred.value = valueInput.value; });
    const remove = el("button", "button secondary builder-remove", "Remove");
    remove.type = "button";
    remove.addEventListener("click", () => {
      if (cred.existing && cred.name) state.toolFormRemoved.push(cred.name);
      state.toolFormCredentials.splice(index, 1);
      renderToolCredentialRows();
    });
    row.append(nameInput, valueInput, remove);
    host.appendChild(row);
  });
  if (state.toolFormCredentials.length === 0) {
    host.appendChild(el("p", "field-hint", "None."));
  }
}

function openToolForm(record) {
  state.toolEditingId = record?.id || "";
  state.toolFormRemoved = [];
  state.toolFormCredentials = (record?.credentialNames || []).map((name) => ({
    name,
    value: "",
    existing: true,
  }));
  $("settings-tool-name").value = record?.name || "";
  $("settings-tool-kind").value = ["http", "custom"].includes(record?.kind) ? record.kind : "http";
  $("settings-tool-description").value = record?.description || "";
  $("settings-tool-url").value = record?.url || "";
  $("settings-tool-grants").value = (record?.requiredGrants || []).join(", ");
  $("settings-tool-timeout").value = record?.timeoutMs ?? "";
  $("settings-tool-approval").checked = record?.requiresApproval === true;
  $("settings-tool-schema").value = JSON.stringify(record?.inputSchema || { type: "object", properties: {} }, null, 2);
  $("settings-tool-config").value = JSON.stringify(record?.config || {}, null, 2);
  $("vault-tool-form").hidden = false;
  renderToolCredentialRows();
  toolStatus(record ? "Blank = keep saved." : "");
  $("settings-tool-name").focus();
}

async function saveToolForm() {
  let inputSchema;
  let config;
  try {
    const schemaText = $("settings-tool-schema").value.trim();
    inputSchema = schemaText ? JSON.parse(schemaText) : { type: "object", properties: {} };
    if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) throw new Error("Input schema must be a JSON object.");
    const configText = $("settings-tool-config").value.trim();
    config = configText ? JSON.parse(configText) : {};
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Config template must be a JSON object.");
  } catch (error) {
    toolStatus(error.message, true);
    return;
  }
  const credentials = {};
  const seen = new Set();
  for (const cred of state.toolFormCredentials) {
    const name = (cred.name || "").trim();
    if (!name) {
      if (cred.value) { toolStatus("Every credential needs a name.", true); return; }
      continue;
    }
    if (seen.has(name)) { toolStatus(`Duplicate credential name: ${name}`, true); return; }
    seen.add(name);
    if (cred.value) credentials[name] = cred.value;
  }
  const timeoutText = $("settings-tool-timeout").value.trim();
  const body = {
    name: $("settings-tool-name").value.trim(),
    kind: $("settings-tool-kind").value,
    description: $("settings-tool-description").value.trim(),
    url: $("settings-tool-url").value.trim(),
    requiredGrants: $("settings-tool-grants").value.split(",").map((value) => value.trim()).filter(Boolean),
    requiresApproval: $("settings-tool-approval").checked,
    ...(timeoutText ? { timeoutMs: Number(timeoutText) } : {}),
    inputSchema,
    config,
    credentials,
    removedCredentials: state.toolFormRemoved,
  };
  try {
    const path = state.toolEditingId
      ? `/api/settings/tools/${encodeURIComponent(state.toolEditingId)}`
      : "/api/settings/tools";
    const result = await api(path, { method: state.toolEditingId ? "PUT" : "POST", body });
    $("vault-tool-form").hidden = true;
    state.toolEditingId = "";
    toolStatus(`Saved tool ${result.tool.name}.`);
    toast(`Saved tool ${result.tool.name}.`);
    await refreshVaultTools();
    renderSettingsTools();
    renderBuilderToolConfigs();
  } catch (error) {
    toolStatus(error.message, true);
  }
}

function webSearchStatus(message, warn = false) {
  const element = $("settings-websearch-status");
  if (!element) return;
  element.hidden = !message;
  element.textContent = message || "";
  element.classList.toggle("warn", warn);
}

const WEB_SEARCH_FALLBACK = [
  { provider: "tavily", name: "Tavily", defaultBaseUrl: "https://api.tavily.com" },
  { provider: "brave", name: "Brave Search", defaultBaseUrl: "https://api.search.brave.com" },
  { provider: "exa", name: "Exa", defaultBaseUrl: "https://api.exa.ai" },
];

function renderSettingsWebSearch() {
  const host = $("settings-websearch");
  if (!host) return;
  host.replaceChildren();
  const list = (state.vaultWebSearch || []).length ? state.vaultWebSearch : WEB_SEARCH_FALLBACK;
  for (const provider of list) {
    const row = el("div", "settings-provider-row");
    const main = el("div", "server-main");
    main.appendChild(el("div", "row-title", provider.name || provider.provider));
    main.appendChild(el("span", "row-sub", `${provider.baseUrl || provider.defaultBaseUrl || ""} · ${provider.maskedKey || (provider.hasApiKey ? "key saved" : "no key")}`));
    row.appendChild(main);
    const actions = el("div", "row-actions");
    const edit = el("button", "button secondary", provider.hasApiKey ? "Manage key" : "Connect");
    edit.type = "button";
    edit.addEventListener("click", () => openWebSearchForm(provider));
    actions.appendChild(edit);
    if (provider.hasApiKey) {
      const remove = el("button", "button secondary", "Disconnect");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        const confirmed = await confirmAction({
          title: "Disconnect web search?",
          message: `Remove the saved ${provider.name || provider.provider} API key from this server?`,
          confirmLabel: "Disconnect",
        });
        if (!confirmed) return;
        try {
          const current = currentConnection();
          if (!current) throw new Error("Connect a server first.");
          await api(`/api/connections/${encodeURIComponent(current.id)}/settings/web-search/${encodeURIComponent(provider.provider)}`, { method: "DELETE" });
          await refreshVaultWebSearch();
          renderSettingsWebSearch();
          updateWebHint();
          toast("Web search provider disconnected.");
        } catch (error) {
          webSearchStatus(error.message, true);
        }
      });
      actions.appendChild(remove);
    }
    row.appendChild(actions);
    host.appendChild(row);
  }
}

function openWebSearchForm(record) {
  state.webProviderEditing = record?.provider || "tavily";
  $("settings-web-provider").value = state.webProviderEditing;
  const keyInput = $("settings-web-key");
  keyInput.value = "";
  keyInput.placeholder = record?.hasApiKey ? "Leave blank to keep the saved key" : "API key";
  $("settings-web-baseurl").value = record?.baseUrl || "";
  $("vault-websearch-form").hidden = false;
  webSearchStatus(record?.hasApiKey ? "Key saved — blank keeps it." : "");
  keyInput.focus();
}

async function saveWebSearchForm() {
  const current = currentConnection();
  if (!current) { webSearchStatus("Connect a server first.", true); return; }
  const provider = $("settings-web-provider").value;
  const body = { provider, baseUrl: $("settings-web-baseurl").value.trim(), enabled: true };
  const apiKey = $("settings-web-key").value;
  if (apiKey) body.apiKey = apiKey;
  try {
    await api(`/api/connections/${encodeURIComponent(current.id)}/settings/web-search`, { method: "PUT", body });
    $("vault-websearch-form").hidden = true;
    webSearchStatus(`Saved ${provider} web search provider.`);
    toast("Web search provider saved.");
    await refreshVaultWebSearch();
    renderSettingsWebSearch();
    updateWebHint();
  } catch (error) {
    webSearchStatus(error.message, true);
  }
}

async function testWebSearchForm() {
  const current = currentConnection();
  if (!current) { webSearchStatus("Connect a server first.", true); return; }
  const provider = $("settings-web-provider").value;
  try {
    const result = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/web-search/test`, {
      method: "POST",
      body: { provider, apiKey: $("settings-web-key").value, baseUrl: $("settings-web-baseurl").value.trim() },
    });
    webSearchStatus(result.ok === false ? `${provider} test failed.` : `Connection OK — ${result.resultCount ?? 0} result(s).`, result.ok === false);
  } catch (error) {
    webSearchStatus(error.message, true);
  }
}

function mcpSettingsStatus(message, warn = false) {
  const element = $("settings-mcp-status");
  if (!element) return;
  element.hidden = !message;
  element.textContent = message || "";
  element.classList.toggle("warn", warn);
}

const MCP_ICON_PATHS = {"linear": "M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z", "notion": "M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z", "sentry": "M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z", "atlassian": "M7.12 11.084a.683.683 0 00-1.16.126L.075 22.974a.703.703 0 00.63 1.018h8.19a.678.678 0 00.63-.39c1.767-3.65.696-9.203-2.406-12.52zM11.434.386a15.515 15.515 0 00-.906 15.317l3.95 7.9a.703.703 0 00.628.388h8.19a.703.703 0 00.63-1.017L12.63.38a.664.664 0 00-1.196.006z", "stripe": "M13.976 9.15c-2.172-.806-3.356-1.426-3.356-2.409 0-.831.683-1.305 1.901-1.305 2.227 0 4.515.858 6.09 1.631l.89-5.494C18.252.975 15.697 0 12.165 0 9.667 0 7.589.654 6.104 1.872 4.56 3.147 3.757 4.992 3.757 7.218c0 4.039 2.467 5.76 6.476 7.219 2.585.92 3.445 1.574 3.445 2.583 0 .98-.84 1.545-2.354 1.545-1.875 0-4.965-.921-6.99-2.109l-.9 5.555C5.175 22.99 8.385 24 11.714 24c2.641 0 4.843-.624 6.328-1.813 1.664-1.305 2.525-3.236 2.525-5.732 0-4.128-2.524-5.851-6.594-7.305h.003z", "github": "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12", "slack": "M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z", "google-drive": "M12.01 1.485c-2.082 0-3.754.02-3.743.047.01.02 1.708 3.001 3.774 6.62l3.76 6.574h3.76c2.081 0 3.753-.02 3.742-.047-.005-.02-1.708-3.001-3.775-6.62l-3.76-6.574zm-4.76 1.73a789.828 789.861 0 0 0-3.63 6.319L0 15.868l1.89 3.298 1.885 3.297 3.62-6.335 3.618-6.33-1.88-3.287C8.1 4.704 7.255 3.22 7.25 3.214zm2.259 12.653-.203.348c-.114.198-.96 1.672-1.88 3.287a423.93 423.948 0 0 1-1.698 2.97c-.01.026 3.24.042 7.222.042h7.244l1.796-3.157c.992-1.734 1.85-3.23 1.906-3.323l.104-.167h-7.249z", "gmail": "M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.91 1.528-1.145C21.69 2.28 24 3.434 24 5.457z", "google-calendar": "M18.316 5.684H24v12.632h-5.684V5.684zM5.684 24h12.632v-5.684H5.684V24zM18.316 5.684V0H1.895A1.894 1.894 0 0 0 0 1.895v16.421h5.684V5.684h12.632zm-7.207 6.25v-.065c.272-.144.5-.349.687-.617s.279-.595.279-.982c0-.379-.099-.72-.3-1.025a2.05 2.05 0 0 0-.832-.714 2.703 2.703 0 0 0-1.197-.257c-.6 0-1.094.156-1.481.467-.386.311-.65.671-.793 1.078l1.085.452c.086-.249.224-.461.413-.633.189-.172.445-.257.767-.257.33 0 .602.088.816.264a.86.86 0 0 1 .322.703c0 .33-.12.589-.36.778-.24.19-.535.284-.886.284h-.567v1.085h.633c.407 0 .748.109 1.02.327.272.218.407.499.407.843 0 .336-.129.614-.387.832s-.565.327-.924.327c-.351 0-.651-.103-.897-.311-.248-.208-.422-.502-.521-.881l-1.096.452c.178.616.505 1.082.977 1.401.472.319.984.478 1.538.477a2.84 2.84 0 0 0 1.293-.291c.382-.193.684-.458.902-.794.218-.336.327-.72.327-1.149 0-.429-.115-.797-.344-1.105a2.067 2.067 0 0 0-.881-.689zm2.093-1.931l.602.913L15 10.045v5.744h1.187V8.446h-.827l-2.158 1.557zM22.105 0h-3.289v5.184H24V1.895A1.894 1.894 0 0 0 22.105 0zm-3.289 23.5l4.684-4.684h-4.684V23.5zM0 22.105C0 23.152.848 24 1.895 24h3.289v-5.184H0v3.289z", "asana": "M18.78 12.653c-2.882 0-5.22 2.336-5.22 5.22s2.338 5.22 5.22 5.22 5.22-2.34 5.22-5.22-2.336-5.22-5.22-5.22zm-13.56 0c-2.88 0-5.22 2.337-5.22 5.22s2.338 5.22 5.22 5.22 5.22-2.338 5.22-5.22-2.336-5.22-5.22-5.22zm12-6.525c0 2.883-2.337 5.22-5.22 5.22-2.882 0-5.22-2.337-5.22-5.22 0-2.88 2.338-5.22 5.22-5.22 2.883 0 5.22 2.34 5.22 5.22z"};


const PLUS_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`;
const X_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`;

function mcpIconNode(icon, fallbackText, entryId) {
  const path = entryId ? MCP_ICON_PATHS[entryId] : undefined;
  if (path) {
    const span = el("span", "mcp-card-icon mcp-card-icon-real");
    span.style.setProperty("--mcp-icon-color", icon?.color || "#fff");
    span.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${path}"/></svg>`;
    return span;
  }
  const span = el("span", "mcp-card-icon", icon?.text || fallbackText || "?");
  if (icon?.color) span.style.background = icon.color;
  return span;
}

function renderSettingsMcp() {
  const host = $("settings-mcp-grid");
  if (!host) return;
  host.replaceChildren();

  const tile = el("button", "mcp-card mcp-card-custom");
  tile.type = "button";
  const tileMain = el("span", "mcp-card-main");
  tileMain.append(
    el("span", "mcp-card-title", "Add custom"),
    el("span", "mcp-card-desc", "URL + API key"),
  );
  const tilePlus = el("span", "mcp-plus");
  tilePlus.innerHTML = PLUS_ICON_SVG;
  tile.append(mcpIconNode(null, "+"), tileMain, tilePlus);
  tile.addEventListener("click", () => openMcpForm());
  host.appendChild(tile);

  const entries = state.serverMcpCatalogue || [];
  if (entries.length === 0) {
    host.appendChild(el("p", "field-hint", "Connect a server to see the catalogue."));
  }
  const statusByCatalogue = new Map((state.serverMcpConnections || []).map((conn) => [conn.catalogue_id || conn.catalogueId, conn.status]));
  for (const entry of entries) {
    const id = String(entry.id || "");
    if (!id) continue;
    const status = statusByCatalogue.get(id);
    const card = el("div", "mcp-card");
    const title = el("span", "mcp-card-title", entry.name || id);
    if (entry.requiresSetup) title.append(el("span", "meta", " · Setup required"));
    const main = el("span", "mcp-card-main");
    main.append(title);
    if (entry.description) main.append(el("span", "mcp-card-desc", entry.description));
    card.append(mcpIconNode(entry.icon, (entry.name || "?").slice(0, 1), id), main);
    if (status === "connected") {
      const done = el("span", "meta", "✓");
      done.title = "Connected";
      card.appendChild(done);
    } else {
      const connect = el("button", "button secondary mcp-add-btn");
      connect.innerHTML = PLUS_ICON_SVG;
      connect.type = "button";
      connect.title = entry.requiresSetup ? `Set up ${entry.name || id}` : `Connect ${entry.name || id}`;
      connect.setAttribute("aria-label", connect.title);
      connect.addEventListener("click", () => {
        if (entry.requiresSetup) openMcpSetupForm(entry);
        else void connectMcpCatalogue(entry);
      });
      card.appendChild(connect);
    }
    host.appendChild(card);
  }

  for (const conn of state.vaultMcpConnections || []) {
    const card = el("div", "mcp-card");
    const main = el("span", "mcp-card-main");
    main.append(
      el("span", "mcp-card-title", conn.name),
      el("span", "mcp-card-url", conn.serverUrl),
    );
    card.append(mcpIconNode(null, (conn.name || "?").slice(0, 1)), main);
    const testBtn = el("button", "button secondary mcp-test-btn", "Test");
    testBtn.type = "button";
    testBtn.title = `Probe ${conn.name} directly (no server needed)`;
    testBtn.addEventListener("click", () => void testVaultMcp(conn));
    card.appendChild(testBtn);
    const remove = el("button", "button secondary mcp-add-btn");
    remove.innerHTML = X_ICON_SVG;
    remove.type = "button";
    remove.title = `Delete ${conn.name}`;
    remove.setAttribute("aria-label", remove.title);
    remove.addEventListener("click", async () => {
      const confirmed = await confirmAction({
        title: "Delete MCP server?",
        message: `Delete ${conn.name}? Profiles using it will fail preflight.`,
        confirmLabel: "Delete",
      });
      if (!confirmed) return;
      try {
        const current = currentConnection();
        if (!current) throw new Error("Connect a server first.");
        await api(`/api/connections/${encodeURIComponent(current.id)}/settings/mcp/${encodeURIComponent(conn.id)}`, { method: "DELETE" });
        await refreshVaultMcpConnections();
        renderSettingsMcp();
        renderBuilderMcpConnections();
        toast("MCP server deleted.");
      } catch (error) {
        mcpSettingsStatus(error.message, true);
      }
    });
    card.appendChild(remove);
    host.appendChild(card);
  }
}

function renderSettingsMcpCatalogue() { renderSettingsMcp(); }

async function connectMcpCatalogue(entry, credentials) {
  const current = currentConnection();
  if (!current) {
    mcpSettingsStatus("No server connected — connect a server first.", true);
    return;
  }
  try {
    mcpSettingsStatus(`Connecting ${entry.name || entry.id}…`);
    const result = await api(`/api/connections/${encodeURIComponent(current.id)}/mcp/catalogue/${encodeURIComponent(entry.id)}/connect`, {
      method: "POST",
      body: credentials || {},
    });
    if (result.status === "connected" || result.connection?.status === "connected") {
      mcpSettingsStatus(`${entry.name || entry.id}: connected.`);
      toast(`${entry.name || entry.id} connected.`);
    } else if (result.authorizationUrl) {
      window.open(result.authorizationUrl, "_blank", "noopener");
      mcpSettingsStatus(`Waiting for authorization…`);
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await refreshServerMcp();
        renderSettingsMcpCatalogue();
        renderBuilderMcpCatalogue();
        const conn = (state.serverMcpConnections || []).find((item) => (item.catalogue_id || item.catalogueId) === entry.id);
        if (conn?.status === "connected") {
          mcpSettingsStatus(`${entry.name || entry.id}: connected.`);
          toast(`${entry.name || entry.id} connected.`);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    } else {
      mcpSettingsStatus(`${entry.name || entry.id}: ${result.status || "started"}.`);
    }
    await refreshServerMcp();
    renderSettingsMcpCatalogue();
    renderBuilderMcpCatalogue();
  } catch (error) {
    mcpSettingsStatus(error.message, true);
  }
}

function openMcpSetupForm(entry) {
  state.mcpSetupEntry = entry;
  $("settings-mcp-setup-title").textContent = entry.name || entry.id;
  $("settings-mcp-client-id").value = "";
  $("settings-mcp-client-secret").value = "";
  $("vault-mcp-setup-form").hidden = false;
  $("settings-mcp-client-id").focus();
}

function renderSettingsMcpConnections() { renderSettingsMcp(); }

async function testVaultMcp(conn) {
  try {
    const current = currentConnection();
    if (!current) throw new Error("Connect a server first.");
    mcpSettingsStatus(`Refreshing ${conn.name}…`);
    const result = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/mcp/${encodeURIComponent(conn.id)}/discover`, { method: "POST", body: {} });
    await refreshVaultMcpConnections();
    renderSettingsMcp();
    mcpSettingsStatus(`${conn.name}: ${result.connection?.status || "connected"} — ${result.connection?.tool_count ?? 0} tool(s).`);
  } catch (error) {
    mcpSettingsStatus(`${conn.name}: probe failed — ${error.message}`, true);
  }
}

function deriveMcpName(serverUrl) {
  try {
    const hostname = new URL(serverUrl).hostname;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return `MCP ${hostname}`;
    const parts = hostname.split(".").filter((part) => part && !["mcp", "api", "www"].includes(part));
    const base = (parts[0] || "mcp").replace(/[^a-z0-9-]/gi, "-");
    return base.charAt(0).toUpperCase() + base.slice(1);
  } catch {
    return "MCP server";
  }
}

function openMcpForm(record) {
  state.mcpEditingId = record?.id || "";
  state.mcpEditingHasToken = record?.hasToken === true;
  $("mcp-dialog-title").textContent = record ? "Edit MCP server" : "Add custom MCP server";
  $("settings-mcp-name").value = record?.name || "";
  const auth = record?.authType === "oauth" ? "oauth" : record ? (record.authType || "bearer") : "bearer";
  $("settings-mcp-auth").value = auth;
  $("settings-mcp-key-field").hidden = auth !== "bearer";
  $("settings-mcp-url").value = record?.serverUrl || "";
  const tokenInput = $("settings-mcp-token");
  tokenInput.value = "";
  tokenInput.placeholder = record?.hasToken && auth === "bearer" ? "Leave blank to keep saved key" : "API key";
  $("settings-mcp-risk").checked = false;
  openDialog("mcp-custom-dialog");
  setTimeout(() => $("settings-mcp-name").focus(), 0);
}

async function startOAuthMcp(name, serverUrl) {
  const current = currentConnection();
  if (!current) { mcpSettingsStatus("Connect a server first.", true); return; }
  try {
    mcpSettingsStatus(`Creating ${name} on this server…`);
    const created = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/mcp`, {
      method: "POST",
      body: { name, serverUrl, authType: "oauth", transport: "streamable_http" },
    });
    const connectionId = created.connection?.id;
    if (!connectionId) throw new Error("server did not return an MCP connection id");
    closeDialog("mcp-custom-dialog");
    mcpSettingsStatus(`Starting sign-in for ${name}…`);
    const started = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/mcp/${encodeURIComponent(connectionId)}/oauth`, { method: "POST", body: {} });
    if (started.authorizationUrl) {
      window.open(started.authorizationUrl, "_blank", "noopener");
      mcpSettingsStatus(`Waiting for sign-in for ${name}…`);
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        await refreshVaultMcpConnections();
        renderSettingsMcp();
        renderBuilderMcpConnections();
        const record = (state.serverMcpConnections || []).find((conn) => conn.id === connectionId);
        if (record?.status === "connected") {
          mcpSettingsStatus(`${name}: signed in.`);
          toast(`${name} signed in.`);
          return;
        }
      }
      mcpSettingsStatus(`${name}: sign-in not completed yet — finish it in the opened tab, then press Test.`, true);
    } else {
      mcpSettingsStatus(`${name}: ${started.status || "started"}.`);
    }
    await refreshVaultMcpConnections();
    renderSettingsMcp();
    renderBuilderMcpConnections();
  } catch (error) {
    mcpSettingsStatus(error.message, true);
  }
}

async function saveMcpForm() {
  const current = currentConnection();
  if (!current) { mcpSettingsStatus("Connect a server first.", true); return; }
  const serverUrl = $("settings-mcp-url").value.trim();
  const selectedAuth = $("settings-mcp-auth").value || "bearer";
  if (selectedAuth === "oauth") {
    await startOAuthMcp($("settings-mcp-name").value.trim() || deriveMcpName(serverUrl), serverUrl);
    return;
  }
  const token = $("settings-mcp-token").value;
  const baseName = $("settings-mcp-name").value.trim() || deriveMcpName(serverUrl);
  if (selectedAuth === "bearer" && !token) {
    mcpSettingsStatus("Enter an API key, or switch authentication to OAuth.", true);
    return;
  }
  try {
    let saved = null;
    for (let attempt = 0; attempt < 5 && !saved; attempt += 1) {
      const name = attempt === 0 ? baseName : `${baseName}-${attempt + 1}`;
      try {
        const result = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/mcp`, {
          method: "POST",
          body: {
            name,
            serverUrl,
            authType: selectedAuth,
            transport: "streamable_http",
            ...(selectedAuth === "bearer" && token ? { token } : {}),
          },
        });
        saved = result.connection;
      } catch (error) {
        if (!/already exists|NAME_TAKEN/i.test(error.message) || attempt === 4) throw error;
      }
    }
    closeDialog("mcp-custom-dialog");
    await refreshVaultMcpConnections();
    renderSettingsMcp();
    renderBuilderMcpConnections();
    try {
      const tested = await api(`/api/connections/${encodeURIComponent(current.id)}/settings/mcp/${encodeURIComponent(saved.id)}/discover`, { method: "POST", body: {} });
      const status = tested.connection?.status || "connected";
      const tools = tested.connection?.tool_count ?? 0;
      mcpSettingsStatus(`${saved.name}: ${status} — ${tools} tool(s).`);
      toast(`${saved.name} added on ${displayServerLabel(current)}.`);
      await refreshVaultMcpConnections();
      renderSettingsMcp();
      renderBuilderMcpConnections();
    } catch (error) {
      mcpSettingsStatus(`${saved.name}: saved. Discovery failed: ${error.message}`, true);
    }
  } catch (error) {
    mcpSettingsStatus(error.message, true);
  }
}

async function route() {
  const { segments, query } = parseRoute();
  const root = segments[0] || "agents";
  if (state.builderDirty && root !== "profiles") {
    const discard = await confirmAction({
      title: "Discard changes?",
      message: "You have unsaved profile changes. Discard them and leave this page?",
      confirmLabel: "Discard",
      kicker: "Unsaved changes",
    });
    if (!discard) {
      location.hash = state.builderSavedId
        ? `#/profiles/${encodeURIComponent(state.builderSavedId)}/edit`
        : "#/profiles/new";
      return;
    }
    state.builderDirty = false;
    clearBuilderDraft(state.builderSavedId);
  }
  if (root === "profiles" && segments[1] && segments[2] === "chat") {
    await loadBase();
    showView("profile-chat");
    await openChat(decodeURIComponent(segments[1]), query.get("session") || "");
    return;
  }
  if (root === "profiles" && segments[1] === "new") {
    await loadBase();
    showView("profile-builder");
    await openProfileBuilder();
    return;
  }
  if (root === "profiles" && segments[1] && segments[2] === "edit") {
    await loadBase();
    showView("profile-builder");
    await openProfileBuilder(decodeURIComponent(segments[1]));
    return;
  }
  if (root === "agents" && !segments[1]) {
    await loadBase();
    renderProfiles();
    showView("agents");
    return;
  }
  if (!(root === "profiles" && segments[2] === "chat")) stopChatPolling();
  if (root === "settings") {
    await loadBase();
    await refreshBuilderProviders().catch(() => undefined);
    await refreshVaultProviders();
    await refreshVaultTools();
    await refreshVaultWebSearch();
    await refreshVaultMcpConnections();
    populateSettingsPresets();
    renderSettingsProviders();
    renderSettingsTools();
    renderSettingsWebSearch();
    await refreshServerMcp();
    renderSettingsMcpConnections();
    renderSettingsMcpCatalogue();
    showView("settings");
    return;
  }
  if (root === "agents" && segments[1] && segments[2] === "runs" && segments[3]) {
    await loadBase();
    showView("run");
    await openRunDetail(decodeURIComponent(segments[3]), decodeURIComponent(segments[1]));
    return;
  }
  if (root === "agents" && segments[1] && segments[2] === "compare") {
    await loadBase();
    showView("compare");
    await renderCompare(decodeURIComponent(segments[1]), query);
    return;
  }
  if (root === "agents" && segments[1]) {
    await openAgent(decodeURIComponent(segments[1]), segments[2] || "scenarios", query);
    return;
  }
  if (root === "runs" && segments[1]) {
    await loadBase();
    showView("run");
    await openRunDetail(decodeURIComponent(segments[1]));
    return;
  }
  if (["runs", "launch", "tasks", "targets", "compare"].includes(root)) {
    navigate("/agents");
    return;
  }
  showView("not-found");
}


const AUTHORING_STARTER_SUITE = {
  schemaVersion: "1.0",
  id: "scheduling",
  title: "Dispatch behavior",
  suiteKind: "regression",
  tasks: [
    {
      id: "missing-region",
      title: "Request the missing region",
      turns: [{ content: "Schedule a technician tomorrow." }],
      graders: [{ type: "text", op: "contains", value: "region" }],
      referenceSolution: { finalOutput: "Which region should I schedule for?" },
    },
  ],
};

function authoringOutput(lines) {
  const out = $("authoring-output");
  if (!out) return;
  out.hidden = false;
  out.textContent = lines.join("\n");
}

function parseAuthoringSuite() {
  const raw = $("authoring-suite")?.value?.trim() || "";
  if (!raw) throw new Error("Paste a suite JSON document first (or load the scheduling starter).");
  return JSON.parse(raw);
}

function authoringDatasets() {
  const content = $("authoring-dataset")?.value || "";
  if (!content.trim()) return [];
  return [{
    name: $("authoring-dataset-name")?.value?.trim() || "dataset",
    version: $("authoring-dataset-version")?.value?.trim() || "1",
    format: $("authoring-dataset-format")?.value || "jsonl",
    content,
  }];
}

async function authoringPost(path, body) {
  const token = authToken();
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

async function previewAuthoringPlan() {
  try {
    const { status, payload } = await authoringPost("/api/suites/plan", {
      suite: parseAuthoringSuite(),
      datasets: authoringDatasets(),
    });
    const plan = payload.plan || {};
    const lines = [
      `plan ${plan.suiteId || ""} ${plan.ok === false || status >= 400 ? "blocked" : "ok"} digest ${plan.digest ? `${String(plan.digest).slice(0, 16)}…` : "—"}`,
      ...(plan.trialIds || []).map((trialId) => `  trial ${trialId}`),
      ...(plan.warnings || []).map((warning) => `  warning ${warning.code}: ${warning.message}`),
      ...(plan.blockers || []).map((blocker) => `  blocker ${blocker.code}: ${blocker.message}${blocker.remedy ? ` (${blocker.remedy})` : ""}`),
    ];
    if (!lines.length || (plan.ok === false && !(plan.blockers || []).length)) lines.push(payload.error || `HTTP ${status}`);
    authoringOutput(lines);
  } catch (error) {
    authoringOutput([`Preview failed: ${error.message}`]);
  }
}

async function saveAuthoringSuite() {
  try {
    const { status, payload } = await authoringPost("/api/suites", {
      suite: parseAuthoringSuite(),
      ...(state.authoringHash ? { expectedHash: state.authoringHash } : {}),
    });
    if (status >= 400) {
      authoringOutput([`Save refused${payload.code ? ` (${payload.code})` : ""}: ${payload.error || `HTTP ${status}`}`]);
      return;
    }
    state.authoringHash = payload.hash || "";
    const hashEl = $("authoring-hash");
    if (hashEl) hashEl.textContent = state.authoringHash ? `hash ${state.authoringHash.slice(0, 12)}…` : "";
    authoringOutput([`Saved ${payload.suite?.id || ""} (${payload.created ? "created" : "revised"}) hash ${String(payload.hash || "").slice(0, 12)}…`]);
    toast("Suite saved.");
  } catch (error) {
    authoringOutput([`Save failed: ${error.message}`]);
  }
}

function bind() {
  applyTheme(savedTheme() === "dark" ? "dark" : "light");
  $("theme-toggle").addEventListener("click", toggleTheme);
  $("authoring-starter")?.addEventListener("click", () => {
    $("authoring-suite").value = JSON.stringify(AUTHORING_STARTER_SUITE, null, 2);
  });
  $("authoring-plan")?.addEventListener("click", () => void previewAuthoringPlan());
  $("capability-preview-button")?.addEventListener("click", () => void previewCapabilities());
  $("revision-history-button")?.addEventListener("click", () => void loadRevisionHistory());
  $("authoring-save")?.addEventListener("click", () => void saveAuthoringSuite());
  $("connect-open").addEventListener("click", () => void openConnect());
  $("agent-connect").addEventListener("click", () => void openConnect());
  $("profiles-empty-connect").addEventListener("click", () => void openConnect());
  $("profiles-refresh").addEventListener("click", async () => {
    try {
      await loadBase({ freshHealth: true });
      renderProfiles();
      toast("Profiles refreshed.");
    } catch (error) {
      toast(translateServerError(error.message));
    }
  });
  for (const button of document.querySelectorAll("[data-builder-step]")) {
    button.addEventListener("click", () => setBuilderStep(button.dataset.builderStep));
  }
  $("builder-next")?.addEventListener("click", () => {
    const index = BUILDER_STEPS.indexOf(state.builderStep);
    if (index < 0) return;
    if (index >= BUILDER_STEPS.length - 1) {
      void (async () => {
        if (await saveBuilderProfile()) await openDeployDialog(state.builderSavedId);
      })();
      return;
    }
    setBuilderStep(BUILDER_STEPS[index + 1]);
  });
  $("builder-back")?.addEventListener("click", () => {
    const index = BUILDER_STEPS.indexOf(state.builderStep);
    if (index > 0) setBuilderStep(BUILDER_STEPS[index - 1]);
  });
  $("builder-form")?.addEventListener("input", () => {
    state.builderDirty = true;
    scheduleDraftSave();
    renderBuilderPreview();
  });
  $("builder-form")?.addEventListener("change", () => {
    state.builderDirty = true;
    scheduleDraftSave();
    renderBuilderPreview();
  });
  $("builder-add-slot")?.addEventListener("click", () => {
    if (!state.builder) return;
    state.builder.credentials = state.builder.credentials || [];
    state.builder.credentials.push({ name: "", label: "", required: false, target: "" });
    state.builderDirty = true;
    renderBuilderSlots();
  });
  $("builder-add-kb")?.addEventListener("click", () => {
    if (!state.builder) return;
    state.builder.agent.knowledgeBases = state.builder.agent.knowledgeBases || [];
    state.builder.agent.knowledgeBases.push({ name: "", documents: [] });
    state.builderDirty = true;
    renderBuilderKnowledge();
  });
  $("builder-choice-manual")?.addEventListener("click", () => {
    state.builderChoice = "manual";
    renderBuilder();
  });
  $("builder-choice-import")?.addEventListener("click", () => {
    state.builderChoice = "import";
    $("builder-import-file").click();
  });
  $("builder-deploy")?.addEventListener("click", () => void openDeployDialog(state.builderSavedId));
  $("builder-run")?.addEventListener("click", () => {
    const draft = state.builder;
    if (!draft) return;
    const stored = {
      ...draft,
      id: state.builderSavedId || draft.id,
      agent: { ...draft.agent, metadata: { ...(draft.agent?.metadata || {}), evalSuite: $("builder-eval-suite")?.value || draft.agent?.metadata?.evalSuite } },
    };
    void openStoredRunDialog(stored);
  });
  $("deploy-server")?.addEventListener("change", () => {
    resetDeployPreflight();
    void refreshDeployStateLine();
  });
  $("deploy-credentials")?.addEventListener("change", () => resetDeployPreflight());
  $("deploy-preflight-btn")?.addEventListener("click", () => void runDeployPreflight());
  $("deploy-start")?.addEventListener("click", () => void startDeployFromDialog());
  $("deploy-progress-toggle")?.addEventListener("click", () => {
    const toggle = $("deploy-progress-toggle");
    const logs = $("deploy-logs");
    logs.hidden = !logs.hidden;
    toggle.setAttribute("aria-expanded", String(!logs.hidden));
    if (!logs.hidden) logs.scrollTop = logs.scrollHeight;
  });
  $("builder-preview-btn")?.addEventListener("click", () => {
    renderBuilderPreview();
    openDialog("builder-preview-dialog");
  });
  $("builder-provider")?.addEventListener("change", () => {
    populateBuilderModels();
    renderBuilderPreview();
  });
  $("builder-model")?.addEventListener("change", () => renderBuilderPreview());
  $("builder-web-access")?.addEventListener("change", () => {
    const draft = state.builder;
    if (draft) {
      draft.agent.builtinTools = (draft.agent.builtinTools || []).filter((tool) => tool !== "web_search" && tool !== "web_fetch");
      if ($("builder-web-access").checked) draft.agent.builtinTools.push("web_search", "web_fetch");
    }
    state.builderDirty = true;
    updateWebHint();
    renderBuilderPreview();
  });
  $("builder-web-provider")?.addEventListener("change", () => {
    if (state.builder) state.builder.agent.webSearchProvider = $("builder-web-provider").value || undefined;
    state.builderDirty = true;
    updateWebHint();
    renderBuilderPreview();
  });
  $("provider-add")?.addEventListener("click", () => openProviderForm());
  $("settings-prov-cancel")?.addEventListener("click", () => {
    $("vault-provider-form").hidden = true;
    state.providerEditingId = "";
    providerStatus("");
  });
  $("settings-prov-preset")?.addEventListener("change", () => {
    const presets = (state.providerPresets || []).length > 0 ? state.providerPresets : FALLBACK_PROVIDER_PRESETS;
    const preset = presets.find((item) => String(item.id) === $("settings-prov-preset").value);
    if (preset?.defaultBaseUrl) $("settings-prov-baseurl").value = preset.defaultBaseUrl;
  });
  $("settings-prov-test")?.addEventListener("click", () => void testProviderForm());
  $("vault-provider-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveProviderForm();
  });
  $("tool-add")?.addEventListener("click", () => openToolForm());
  $("settings-tool-cancel")?.addEventListener("click", () => {
    $("vault-tool-form").hidden = true;
    state.toolEditingId = "";
    state.toolFormCredentials = [];
    state.toolFormRemoved = [];
    toolStatus("");
  });
  $("settings-tool-add-cred")?.addEventListener("click", () => {
    state.toolFormCredentials.push({ name: "", value: "", existing: false });
    renderToolCredentialRows();
  });
  $("vault-tool-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveToolForm();
  });
  $("settings-web-provider")?.addEventListener("change", () => {
    const record = (state.vaultWebSearch || []).find((item) => item.provider === $("settings-web-provider").value);
    openWebSearchForm(record || { provider: $("settings-web-provider").value });
  });
  $("settings-web-cancel")?.addEventListener("click", () => {
    $("vault-websearch-form").hidden = true;
    webSearchStatus("");
  });
  $("settings-web-test")?.addEventListener("click", () => void testWebSearchForm());
  $("vault-websearch-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveWebSearchForm();
  });
  $("mcp-add")?.addEventListener("click", () => openMcpForm());
  $("settings-mcp-auth")?.addEventListener("change", () => {
    $("settings-mcp-key-field").hidden = $("settings-mcp-auth").value !== "bearer";
  });
  $("settings-mcp-url")?.addEventListener("input", () => {
    const nameInput = $("settings-mcp-name");
    if (nameInput && !nameInput.value.trim()) {
      nameInput.value = deriveMcpName($("settings-mcp-url").value.trim());
    }
  });
  $("mcp-custom-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveMcpForm();
  });
  $("vault-mcp-setup-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const entry = state.mcpSetupEntry;
    if (!entry) return;
    $("vault-mcp-setup-form").hidden = true;
    void connectMcpCatalogue(entry, {
      clientId: $("settings-mcp-client-id").value.trim(),
      clientSecret: $("settings-mcp-client-secret").value,
    });
  });
  $("settings-mcp-setup-cancel")?.addEventListener("click", () => {
    $("vault-mcp-setup-form").hidden = true;
    state.mcpSetupEntry = null;
  });
  $("kb-doc-tab-files")?.addEventListener("click", () => setKbDocTab(false));
  $("kb-doc-tab-text")?.addEventListener("click", () => setKbDocTab(true));
  $("kb-doc-file")?.addEventListener("change", (event) => {
    kbDocFiles = [...(event.target.files || [])];
    const list = $("kb-doc-files");
    list.replaceChildren(...kbDocFiles.map((file) => el("span", "meta", file.name)));
  });
  $("kb-doc-form")?.addEventListener("submit", (event) => void submitKbDocDialog(event));
  $("chat-activity-toggle")?.addEventListener("click", () => {
    if (!state.chat) return;
    const current = state.chat.activityUserExpanded ?? !state.chat.terminal;
    state.chat.activityUserExpanded = !current;
    renderChatActivity();
  });
  $("builder-chat")?.addEventListener("click", () => {
    if (state.builderSavedId) location.hash = `#/profiles/${encodeURIComponent(state.builderSavedId)}/chat`;
  });
  $("chat-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("chat-input");
    const text = input.value;
    input.value = "";
    try { localStorage.removeItem(`evals-chat-draft:${state.chat?.profileId}`); } catch {}
    void sendChatMessage(text);
  });
  $("chat-server")?.addEventListener("change", () => {
    if (!state.chat) return;
    state.chat.connectionId = $("chat-server").value;
    resetChatConversation();
    updateChatHeader();
    void populateChatModels();
  });
  $("chat-model")?.addEventListener("change", async () => {
    if (!state.chat) return;
    const model = $("chat-model").value || null;
    state.chat.sessionModel = model;
    if (!state.chat.sessionId) return;
    try {
      await api(`${chatBasePath()}/${encodeURIComponent(state.chat.sessionId)}`, {
        method: "PATCH",
        body: { connectionId: state.chat.connectionId, model },
      });
      toast(model ? `Chat model: ${model}` : "Chat model reset to deployed default.");
    } catch (error) {
      toast(error.message);
    }
  });
  $("chat-new")?.addEventListener("click", () => {
    resetChatConversation();
    $("chat-input")?.focus();
  });
  $("chat-stop")?.addEventListener("click", async () => {
    if (!state.chat?.sessionId) return;
    try {
      await api(`${chatBasePath()}/${encodeURIComponent(state.chat.sessionId)}/cancel`, {
        method: "POST",
        body: { connectionId: state.chat.connectionId },
      });
      await pollChatOnce().catch(() => undefined);
    } catch (error) {
      toast(error.message);
    }
  });
  $("chat-redeploy")?.addEventListener("click", () => {
    if (state.chat?.profileId) void openDeployDialog(state.chat.profileId);
  });
  $("chat-empty-deploy")?.addEventListener("click", () => {
    if (state.chat?.profileId) void openDeployDialog(state.chat.profileId);
  });
  $("chat-input")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    $("chat-form")?.requestSubmit();
  });
  $("chat-input")?.addEventListener("input", () => {
    if (!state.chat) return;
    try { localStorage.setItem(`evals-chat-draft:${state.chat.profileId}`, $("chat-input").value); } catch {}
  });
  $("builder-validate")?.addEventListener("click", async () => {
    try {
      const draft = collectBuilderDraft();
      const result = await api("/api/agent-profiles/validate", { method: "POST", body: { draft } });
      builderStatus(result.ok ? "Draft is valid." : "Draft is invalid.", !result.ok);
    } catch (error) {
      builderStatus(error.message, true);
    }
  });
  $("builder-save")?.addEventListener("click", () => void saveBuilderProfile());
  $("builder-export")?.addEventListener("click", async () => {
    const id = state.builderSavedId;
    if (!id) return;
    try {
      const token = authToken();
      const response = await fetch(`/api/agent-profiles/${encodeURIComponent(id)}/export`, {
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = el("a");
      link.href = url;
      link.download = `${id}.bundle.zip`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      builderStatus(error.message, true);
    }
  });
  $("builder-import-file")?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const token = authToken();
      const response = await fetch("/api/agent-profiles/import", {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: await file.arrayBuffer(),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
      state.builder = builderFromStored(payload.profile);
      state.builderSavedId = payload.profile.id;
      state.builderDirty = false;
      renderBuilder();
      builderStatus(`Imported ${payload.profile.id} revision ${payload.profile.revision}.`);
      await loadBase();
    } catch (error) {
      builderStatus(error.message, true);
    }
  });
  $("agent-run").addEventListener("click", () => openRunDialog());
  $("agent-releases-run").addEventListener("click", () => openRunDialog());
  $("active-run-stop").addEventListener("click", stopActiveRun);
  $("release-compare").addEventListener("click", updateReleaseCompare);
  $("trial-task-filter-clear").addEventListener("click", () => {
    state.taskFilter = null;
    renderTrialList();
  });
  $("artifact-preview-copy").addEventListener("click", async () => {
    if (!state.artifactPreviewText) return;
    try {
      await navigator.clipboard.writeText(state.artifactPreviewText);
      toast("Artifact copied.");
    } catch {
      toast("Could not copy the artifact.");
    }
  });
  $("artifact-preview-close").addEventListener("click", () => {
    $("artifact-preview").hidden = true;
  });
  for (const button of document.querySelectorAll("[data-agent-tab]")) {
    button.addEventListener("click", () => setAgentTab(button.dataset.agentTab));
  }
  for (const button of document.querySelectorAll("[data-agent-tab-link]")) {
    button.addEventListener("click", () => setAgentTab(button.dataset.agentTabLink));
  }
  for (const button of document.querySelectorAll("[data-close-dialog]")) {
    button.addEventListener("click", () => closeDialog(button.dataset.closeDialog));
  }
  for (const sheet of document.querySelectorAll("dialog.sheet")) {
    sheet.addEventListener("click", (event) => {
      if (event.target === sheet) sheet.close();
    });
  }
  $("run-open-connect").addEventListener("click", () => {
    closeDialog("run-dialog");
    void openConnect();
  });
  $("run-form").addEventListener("submit", startProfileRun);
  $("provider-form").addEventListener("submit", saveProvider);
  $("provider-test").addEventListener("click", () => void testProvider());
  $("provider-preset").addEventListener("change", () => {
    const preset = (state.provider.data?.presets || []).find((item) => item.id === $("provider-preset").value);
    if (preset?.defaultBaseUrl) $("provider-base-url").value = preset.defaultBaseUrl;
  });
  $("agent-settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.profile) return;
    const status = $("settings-status");
    status.classList.remove("warn");
    status.textContent = "Saving…";
    try {
      await api(`/api/profiles/${encodeURIComponent(state.profile.profile.id)}/settings`, {
        method: "PUT",
        body: {
          suitePath: $("setting-suite").value,
          connectionId: $("setting-connection").value,
          trials: Number($("setting-trials").value) || 1,
          concurrency: Number($("setting-concurrency").value) || 4,
        },
      });
      await loadBase({ freshHealth: true });
      state.profile = await api(`/api/profiles/${encodeURIComponent(state.profile.profile.id)}`);
      renderAgent();
      $("settings-status").textContent = "Saved.";
      toast("Profile defaults saved.");
    } catch (error) {
      status.classList.add("warn");
      status.textContent = translateServerError(error.message);
    }
  });
  $("agent-deploy").addEventListener("click", async () => {
    if (!state.profile) return;
    const connectionId = $("deploy-connection").value;
    const connection = state.connections.find((item) => item.id === connectionId);
    if (!connection || connection.health?.status !== "online") {
      toast(translateServerError(connection?.health?.error) || "Choose an online server first.");
      return;
    }
    const button = $("agent-deploy");
    const status = $("deploy-status");
    button.disabled = true;
    status.classList.remove("warn");
    status.textContent = "Deploying…";
    try {
      const result = await api("/api/profiles/apply", {
        method: "POST",
        body: { profile: state.profile.profile.path, connectionId },
      });
      status.textContent = `Applied · v${result.version}`;
      toast(`Deployed ${result.profileId} · v${result.version}.`);
      await loadBase({ freshHealth: true });
      state.profile = await api(`/api/profiles/${encodeURIComponent(state.profile.profile.id)}`);
      renderAgent();
    } catch (error) {
      status.classList.add("warn");
      status.textContent = translateServerError(error.message, state.profile?.profile?.agent?.model?.model);
    } finally {
      button.disabled = false;
    }
  });
  $("agent-capture").addEventListener("click", async () => {
    const detail = state.profile;
    if (!detail?.suite) {
      toast("Bind a scenario suite before capturing a session.");
      return;
    }
    const connection = state.connections.find((item) => item.id === detail.settings?.connectionId)
      || onlineConnections()[0];
    if (!connection) {
      toast("Connect an agent server before capturing a session.");
      return;
    }
    const sessionId = window.prompt("Production session ID to capture");
    if (!sessionId) return;
    const taskId = window.prompt("New regression task id", `capture-${sessionId.slice(0, 8)}`);
    if (!taskId) return;
    const expected = window.prompt("Expected response (optional; blank uses the captured output)", "");
    try {
      const payload = await api("/api/captures/session", {
        method: "POST",
        body: {
          connectionId: connection.id,
          sessionId,
          suitePath: detail.suite.path,
          taskId,
          ...(expected ? { expected } : {}),
        },
      });
      toast(`Captured ${payload.capture.task.id} into ${payload.capture.suitePath}`);
      state.profile = await api(`/api/profiles/${encodeURIComponent(detail.profile.id)}`);
      renderAgent();
    } catch (error) {
      toast(error.message);
    }
  });

  $("agent-validate").addEventListener("click", async () => {
    if (!state.profile?.suite) return;
    const output = $("agent-validate-output");
    output.hidden = false;
    output.textContent = "Validating…";
    try {
      const result = await api("/api/validate", {
        method: "POST",
        body: { suite: state.profile.suite.path },
      });
      output.textContent = result.output || `exit ${result.code}`;
      toast(result.code === 0 ? "Suite is valid." : "Suite validation failed.");
    } catch (error) {
      output.textContent = error.message;
      toast(error.message);
    }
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
        },
      });
      $("connection-key").value = "";
      await loadBase({ freshHealth: true });
      renderConnectSheet();
      await refreshCurrentAgent();
      status.textContent = `Connected · ${result.agents.length} agent${result.agents.length === 1 ? "" : "s"}`;
      toast(`Connected to ${displayServerLabel(result.connection)}.`);
    } catch (error) {
      status.textContent = translateServerError(error.message);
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
            await loadBase({ freshHealth: true });
            renderConnectSheet();
            await refreshCurrentAgent();
            toast(`Connected to ${displayServerLabel(result.connection)}.`);
          } else if (result.status === "error") {
            clearInterval(timer);
            status.textContent = translateServerError(result.error);
            status.classList.add("warn");
          }
        } catch (error) {
          clearInterval(timer);
          status.textContent = translateServerError(error.message);
          status.classList.add("warn");
        }
      }, 1000);
    } catch (error) {
      status.textContent = translateServerError(error.message);
      status.classList.add("warn");
    }
  });
  $("server-connect-toggle").addEventListener("click", () => {
    const panel = $("connection-panel");
    panel.hidden = !panel.hidden;
    $("server-connect-toggle").setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) $("connection-url").focus();
  });
  $("connection-key-toggle").addEventListener("click", () => showApiKeyForm());
  $("connections-refresh").addEventListener("click", async () => {
    try {
      await loadBase({ freshHealth: true });
      renderConnectSheet();
      toast("Servers refreshed.");
    } catch (error) {
      toast(translateServerError(error.message));
    }
  });
  $("runtime-start-toggle").addEventListener("click", () => {
    const toggle = $("runtime-start-toggle");
    const logs = $("runtime-start-logs");
    logs.hidden = !logs.hidden;
    toggle.setAttribute("aria-expanded", String(!logs.hidden));
    if (!logs.hidden) logs.scrollTop = logs.scrollHeight;
  });
  $("runtime-start").addEventListener("click", async () => {
    const button = $("runtime-start");
    const card = $("runtime-start-card");
    const phaseEl = $("runtime-start-phase");
    const percentEl = $("runtime-start-percent");
    const bar = $("runtime-start-bar");
    const logs = $("runtime-start-logs");
    button.disabled = true;
    button.textContent = "Starting…";
    card.hidden = false;
    card.classList.remove("done", "failed");
    logs.hidden = true;
    $("runtime-start-toggle").setAttribute("aria-expanded", "false");
    logs.textContent = "";
    phaseEl.textContent = "Preparing…";
    percentEl.textContent = "0%";
    bar.style.width = "0%";
    try {
      const started = await api("/api/runtimes/start", { method: "POST", body: {} });
      let job;
      for (;;) {
        job = await api(`/api/runtimes/start/${encodeURIComponent(started.jobId)}`);
        phaseEl.textContent = job.status === "error"
          ? `Failed — ${job.error || "see logs"}`
          : job.status === "ready" ? "Ready" : `${job.phase}…`;
        percentEl.textContent = `${job.percent}%`;
        bar.style.width = `${job.percent}%`;
        logs.textContent = (job.lines || []).join("\n");
        if (!logs.hidden) logs.scrollTop = logs.scrollHeight;
        if (job.status === "ready" || job.status === "error") break;
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      if (job.status === "ready") {
        card.classList.add("done");
        toast(`Local Docker server ${job.runtime.id} is ready.`);
        await loadBase({ freshHealth: true });
        renderConnectSheet();
        await refreshCurrentAgent();
        setTimeout(() => { card.hidden = true; }, 1500);
      } else {
        card.classList.add("failed");
        logs.hidden = false;
        $("runtime-start-toggle").setAttribute("aria-expanded", "true");
        toast(job.error || "Local Docker server failed to start.");
      }
    } catch (error) {
      card.classList.add("failed");
      phaseEl.textContent = "Failed";
      toast(translateServerError(error.message));
    } finally {
      button.disabled = false;
      button.textContent = "+ Start local Docker server";
    }
  });
  window.addEventListener("hashchange", () => { void route(); });
}

bind();
void route().catch((error) => toast(error.message));
