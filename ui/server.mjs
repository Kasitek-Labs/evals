import http from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC = join(ROOT, "ui", "public");
const SUITES = join(ROOT, "suites");
const TARGETS = join(ROOT, "targets");
const RESULTS = join(ROOT, "results");
const RUNS = new Map();
const OAUTH_FLOWS = new Map();
const MAX_BODY = 1_000_000;

function inside(base, candidate) {
  const root = resolve(base);
  const path = resolve(candidate);
  return path === root || path.startsWith(`${root}${sep}`);
}

async function jsonFile(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

function parseData(text, extension) {
  return extension === ".json" ? JSON.parse(text) : parseYaml(text);
}

async function validateSuiteForUi(suite) {
  try {
    const module = await import(new URL("../packages/core/dist/index.js", import.meta.url).href);
    module.validateSuite(suite);
  } catch (error) {
    if (error?.issues) {
      throw Object.assign(new Error(`Task validation failed: ${error.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`), { statusCode: 400 });
    }
    if (String(error?.message ?? "").includes("Cannot find")) return;
    throw Object.assign(new Error(`Task validation failed: ${error instanceof Error ? error.message : String(error)}`), { statusCode: 400 });
  }
}

function importSlug(name) {
  const raw = basename(String(name ?? "task"), extname(String(name ?? "")));
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, 80);
  return slug || "task";
}

async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function send(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

let coreModulePromise;
function coreModule() {
  coreModulePromise ??= import(new URL("../packages/core/dist/index.js", import.meta.url).href);
  return coreModulePromise;
}

function connectionsPath(root) {
  return join(root, ".runtime", "connections.json");
}

function cliPath(root) {
  return join(root, "packages", "cli", "dist", "cli.js");
}

function spawnCli(root, args) {
  return spawn(process.execPath, [cliPath(root), ...args], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function runCliJson(root, args) {
  const child = spawnCli(root, args);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function serveStatic(request, response) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const path = url.pathname === "/" ? "/index.html" : url.pathname;
  const file = join(PUBLIC, path);
  if (!inside(PUBLIC, file)) {
    response.writeHead(403);
    response.end("forbidden");
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    const content = await readFile(file);
    const type = extname(file) === ".html" ? "text/html; charset=utf-8" : extname(file) === ".css" ? "text/css; charset=utf-8" : extname(file) === ".js" ? "text/javascript; charset=utf-8" : "application/octet-stream";
    response.writeHead(200, { "content-type": type });
    response.end(content);
  } catch {
    response.writeHead(404);
    response.end("not found");
  }
}

export function createUiServer(options = {}) {
  const root = options.root ?? ROOT;
  const publicDir = join(root, "ui", "public");
  const resultsDir = join(root, "results");
  const runs = options.runs ?? RUNS;
  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    try {
      if (url.pathname === "/api/suites" && request.method === "GET") return send(response, 200, { suites: await listSuitesFor(root) });
      if (url.pathname === "/api/tasks" && request.method === "GET") return send(response, 200, { tasks: await listTasksFor(root) });
      if (url.pathname === "/api/runtimes" && request.method === "GET") {
        const core = await coreModule();
        return send(response, 200, { runtimes: await core.listManagedRuntimes() });
      }
      if (url.pathname === "/api/runtimes/start" && request.method === "POST") {
        const input = await body(request);
        const core = await coreModule();
        const result = await core.startManagedRuntime({
          profile: input.profile === "full" ? "full" : "lite",
          keepVolumes: input.keep === true,
          connectionsPath: connectionsPath(root),
        });
        return send(response, 201, {
          runtime: result.runtime,
          connection: core.publicConnection(result.connection),
          agents: result.agents,
        });
      }
      if (url.pathname.startsWith("/api/runtimes/") && url.pathname.endsWith("/stop") && request.method === "POST") {
        const id = decodeURIComponent(url.pathname.slice("/api/runtimes/".length, -"/stop".length));
        const core = await coreModule();
        return send(response, 200, { runtime: await core.stopManagedRuntime(id) });
      }
      if (url.pathname.startsWith("/api/runtimes/") && url.pathname.endsWith("/logs") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/runtimes/".length, -"/logs".length));
        const core = await coreModule();
        return send(response, 200, { logs: await core.managedRuntimeLogs(id) });
      }
      if (url.pathname === "/api/profiles" && request.method === "GET") {
        const core = await coreModule();
        const profiles = [];
        for (const path of await walk(join(root, "profiles"))) {
          if (extname(path) !== ".json") continue;
          try {
            const profile = core.validateAgentProfile(JSON.parse(await readFile(path, "utf8")));
            profiles.push({
              path: relative(root, path),
              id: profile.id,
              title: profile.title,
              agent: profile.agent.name,
              model: profile.agent.model.model,
              description: profile.description ?? "",
            });
          } catch (error) {
            profiles.push({ path: relative(root, path), error: error instanceof Error ? error.message : String(error) });
          }
        }
        return send(response, 200, { profiles: profiles.sort((a, b) => a.path.localeCompare(b.path)) });
      }
      if (url.pathname === "/api/profiles/apply" && request.method === "POST") {
        const input = await body(request);
        const profilePath = resolve(root, String(input.profile ?? ""));
        if (!inside(join(root, "profiles"), profilePath)) throw Object.assign(new Error("profile is outside the allowed directory"), { statusCode: 400 });
        const connectionId = String(input.connectionId ?? "");
        if (!connectionId) throw Object.assign(new Error("connectionId is required"), { statusCode: 400 });
        const core = await coreModule();
        const result = await core.applyAgentProfile({
          connectionId,
          profilePath,
          connectionsPath: connectionsPath(root),
        });
        return send(response, 201, result);
      }
      if (url.pathname === "/api/connections/oauth/start" && request.method === "POST") {
        const input = await body(request);
        const core = await coreModule();
        const flow = await core.startOAuthConnection({
          baseUrl: String(input.baseUrl ?? ""),
          ...(input.label ? { label: String(input.label) } : {}),
          connectionsPath: connectionsPath(root),
          openBrowser: false,
        });
        const id = randomUUID();
        const entry = { id, status: "pending", authUrl: flow.authUrl, error: null, connection: null, agents: [] };
        OAUTH_FLOWS.set(id, entry);
        flow.complete.then((result) => {
          entry.status = "ready";
          entry.connection = core.publicConnection(result.connection);
          entry.agents = result.agents;
        }).catch((error) => {
          entry.status = "error";
          entry.error = error instanceof Error ? error.message : String(error);
        });
        return send(response, 202, { sessionId: id, authUrl: flow.authUrl });
      }
      if (url.pathname === "/api/connections/oauth/status" && request.method === "GET") {
        const id = url.searchParams.get("session") ?? "";
        const entry = OAUTH_FLOWS.get(id);
        if (!entry) throw Object.assign(new Error("OAuth session not found"), { statusCode: 404 });
        return send(response, 200, {
          status: entry.status,
          authUrl: entry.authUrl,
          error: entry.error,
          connection: entry.connection,
          agents: entry.agents,
        });
      }
      if (url.pathname === "/api/connections" && request.method === "GET") {
        const core = await coreModule();
        const connections = await core.loadConnections(connectionsPath(root));
        return send(response, 200, { connections: connections.map(core.publicConnection) });
      }
      if (url.pathname === "/api/connections/local" && request.method === "POST") {
        const input = await body(request);
        const core = await coreModule();
        const result = await core.connectAgentServer({
          baseUrl: String(input.baseUrl ?? "http://127.0.0.1:3100"),
          apiKey: process.env.EVALS_AGENT_SERVER_API_KEY ?? "dev-key",
          label: String(input.label ?? "Local agent server"),
          path: connectionsPath(root),
        });
        return send(response, 201, {
          connection: core.publicConnection(result.connection),
          agents: result.agents,
        });
      }
      if (url.pathname === "/api/connections" && request.method === "POST") {
        const input = await body(request);
        const core = await coreModule();
        const result = await core.connectAgentServer({
          baseUrl: String(input.baseUrl ?? ""),
          apiKey: String(input.apiKey ?? ""),
          ...(input.label ? { label: String(input.label) } : {}),
          path: connectionsPath(root),
        });
        return send(response, 201, {
          connection: core.publicConnection(result.connection),
          agents: result.agents,
        });
      }
      if (url.pathname.startsWith("/api/connections/") && url.pathname.endsWith("/agents") && request.method === "GET") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length, -"/agents".length));
        const core = await coreModule();
        const connection = await core.getConnection(id, connectionsPath(root));
        if (!connection) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        return send(response, 200, {
          connection: core.publicConnection(connection),
          agents: await core.listConnectedAgents(connection),
        });
      }
      if (url.pathname.startsWith("/api/connections/") && request.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.slice("/api/connections/".length));
        const core = await coreModule();
        const removed = await core.removeConnection(id, connectionsPath(root));
        if (!removed) throw Object.assign(new Error("connection not found"), { statusCode: 404 });
        return send(response, 200, { removed: true });
      }
      if (url.pathname === "/api/agents" && request.method === "GET") {
        const core = await coreModule();
        const connections = await core.loadConnections(connectionsPath(root));
        const agents = [];
        for (const connection of connections) {
          try {
            for (const agent of await core.listConnectedAgents(connection)) {
              agents.push({
                ...agent,
                connectionId: connection.id,
                connectionLabel: connection.label,
                baseUrl: connection.baseUrl,
                tenantId: connection.tenantId,
              });
            }
          } catch {
            // Keep other connections usable.
          }
        }
        return send(response, 200, { agents, connections: connections.map(core.publicConnection) });
      }
      if (url.pathname === "/api/targets" && request.method === "GET") return send(response, 200, { targets: await listTargetsFor(root) });
      if (url.pathname === "/api/results" && request.method === "GET") return send(response, 200, { results: await listResultsFor(root) });
      if (url.pathname.startsWith("/api/results/") && url.pathname.endsWith("/file") && request.method === "GET") {
        const bundle = decodeURIComponent(url.pathname.slice("/api/results/".length, -"/file".length));
        const file = url.searchParams.get("path") ?? "";
        if (basename(bundle) !== bundle || bundle.includes("..")) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
        const bundleDir = join(resultsDir, bundle);
        const filePath = join(bundleDir, file);
        if (!inside(bundleDir, filePath) || file.includes("..")) throw Object.assign(new Error("invalid file"), { statusCode: 400 });
        const content = await readFile(filePath);
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${basename(file)}"`,
        });
        response.end(content);
        return;
      }
      if (url.pathname.startsWith("/api/results/") && request.method === "GET") {
        const bundle = decodeURIComponent(url.pathname.slice("/api/results/".length));
        return send(response, 200, await resultDetailFor(root, bundle));
      }
      if (url.pathname.startsWith("/api/results/") && request.method === "DELETE") {
        const bundle = decodeURIComponent(url.pathname.slice("/api/results/".length));
        if (basename(bundle) !== bundle || bundle.includes("..")) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
        const dir = join(resultsDir, bundle);
        if (!inside(resultsDir, dir)) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
        await rm(dir, { recursive: true, force: true });
        return send(response, 200, { deleted: bundle });
      }
      if (url.pathname === "/api/tasks" && request.method === "POST") {
        const input = await body(request);
        const rawTask = input.task && typeof input.task === "object" ? input.task : {
          id: input.id,
          title: input.title,
          turns: [{ content: input.prompt }],
          graders: [{ type: "text", op: "contains", value: input.expectedContains }],
          ...(input.expectedContains ? { referenceSolution: { finalOutput: input.expectedContains } } : {}),
        };
        const slug = String(rawTask.id ?? input.id ?? "").trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9._-]{0,80}$/.test(slug)) throw Object.assign(new Error("task id must use letters, digits, dots, dashes or underscores"), { statusCode: 400 });
        if (!rawTask.title || !Array.isArray(rawTask.turns) || rawTask.turns.length === 0) {
          throw Object.assign(new Error("task title and at least one turn are required"), { statusCode: 400 });
        }
        const suite = {
          schemaVersion: "1.0",
          id: `task-${slug}`,
          title: String(rawTask.title),
          description: String(input.description ?? rawTask.description ?? "Task created from the Evals UI"),
          suiteKind: "capability",
          tags: Array.isArray(input.tags) ? input.tags.map(String) : (Array.isArray(rawTask.tags) ? rawTask.tags : ["single-task"]),
          tasks: [{ ...rawTask, id: slug }],
        };
        await validateSuiteForUi(suite);
        const tasksDir = join(root, "suites", "tasks");
        await mkdir(tasksDir, { recursive: true });
        const path = join(tasksDir, `${slug}.yaml`);
        if (!inside(join(root, "suites"), path)) throw Object.assign(new Error("invalid task path"), { statusCode: 400 });
        try {
          await stat(path);
          throw Object.assign(new Error("a task with that id already exists"), { statusCode: 409 });
        } catch (error) {
          if (error.statusCode) throw error;
        }
        await writeFile(path, stringifyYaml(suite), "utf8");
        return send(response, 201, { path: relative(root, path), suite });
      }
      if (url.pathname === "/api/tasks/import" && request.method === "POST") {
        const input = await body(request);
        const files = Array.isArray(input.files) ? input.files : [];
        if (files.length === 0) throw Object.assign(new Error("choose at least one task file"), { statusCode: 400 });
        if (files.length > 20) throw Object.assign(new Error("import at most 20 files at a time"), { statusCode: 400 });
        const prepared = [];
        for (const file of files) {
          const name = String(file?.name ?? "");
          const extension = extname(name).toLowerCase();
          if (![".yaml", ".yml", ".json"].includes(extension)) {
            throw Object.assign(new Error(`${name || "file"} must be .yaml, .yml, or .json`), { statusCode: 400 });
          }
          const content = String(file?.content ?? "");
          if (!content.trim()) throw Object.assign(new Error(`${name} is empty`), { statusCode: 400 });
          let data;
          try {
            data = parseData(content, extension);
          } catch (error) {
            throw Object.assign(new Error(`could not parse ${name}: ${error instanceof Error ? error.message : String(error)}`), { statusCode: 400 });
          }
          if (!data || typeof data !== "object" || Array.isArray(data)) {
            throw Object.assign(new Error(`${name} must contain a task or suite object`), { statusCode: 400 });
          }
          const slug = importSlug(name);
          let suite;
          if (Array.isArray(data.tasks)) {
            suite = data;
          } else if (data.id && data.title && Array.isArray(data.turns) && Array.isArray(data.graders)) {
            suite = {
              schemaVersion: "1.0",
              id: `import-${slug}`,
              title: String(data.title),
              description: String(data.description ?? `Imported from ${name}`),
              suiteKind: "capability",
              tags: [...new Set(["imported", ...(Array.isArray(data.tags) ? data.tags : [])])],
              tasks: [data],
            };
          } else {
            throw Object.assign(new Error(`${name} is not a task or suite definition`), { statusCode: 400 });
          }
          await validateSuiteForUi(suite);
          prepared.push({ name, suite });
        }
        const importedDir = join(root, "suites", "imported");
        await mkdir(importedDir, { recursive: true });
        const imported = [];
        for (const item of prepared) {
          const base = importSlug(item.name);
          let path = join(importedDir, `${base}.yaml`);
          let index = 2;
          while (true) {
            try {
              await stat(path);
              path = join(importedDir, `${base}-${index}.yaml`);
              index += 1;
            } catch {
              break;
            }
          }
          if (!inside(join(root, "suites"), path)) throw Object.assign(new Error("invalid task path"), { statusCode: 400 });
          await writeFile(path, stringifyYaml(item.suite), "utf8");
          imported.push({
            path: relative(root, path),
            suiteId: item.suite.id,
            taskIds: item.suite.tasks.map((task) => task.id),
          });
        }
        return send(response, 201, { imported });
      }
      if (url.pathname === "/api/compare" && request.method === "POST") {
        const input = await body(request);
        if (!Array.isArray(input.bundles) || input.bundles.length < 2) throw Object.assign(new Error("bundles must contain at least two ids"), { statusCode: 400 });
        const bundles = input.bundles.map((id) => {
          if (typeof id !== "string" || basename(id) !== id || id.includes("..")) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
          return join(resultsDir, id);
        });
        const result = await runCliJson(root, ["compare", ...bundles, "--format", "json"]);
        if (result.code !== 0) throw Object.assign(new Error(result.stderr || "compare failed"), { statusCode: 500 });
        return send(response, 200, JSON.parse(result.stdout));
      }
      if (url.pathname === "/api/validate" && request.method === "POST") {
        const input = await body(request);
        const suitePath = String(input.suite ?? "");
        const suiteAbs = resolve(root, suitePath);
        if (!inside(join(root, "suites"), suiteAbs)) throw Object.assign(new Error("suite is outside the allowed directory"), { statusCode: 400 });
        const result = await runCliJson(root, ["validate", suiteAbs, "--json"]);
        return send(response, 200, { code: result.code, output: result.stdout || result.stderr });
      }
      if (url.pathname === "/api/runs" && request.method === "POST") {
        if ([...runs.values()].some((run) => run.status === "running")) throw Object.assign(new Error("a run is already active"), { statusCode: 409 });
        const input = await body(request);
        let suitePath = String(input.suite ?? "");
        const targetPath = String(input.target ?? "");
        const connectionId = String(input.connectionId ?? "");
        const agentId = String(input.agentId ?? "");
        const selections = Array.isArray(input.taskSelections) ? input.taskSelections : [];
        if (selections.length > 0) {
          const selected = [];
          const ids = new Set();
          for (const selection of selections) {
            const sourcePath = resolve(root, String(selection.suitePath ?? ""));
            if (!inside(join(root, "suites"), sourcePath)) {
              throw Object.assign(new Error("task source is outside the allowed directory"), { statusCode: 400 });
            }
            const data = parseData(await readFile(sourcePath, "utf8"), extname(sourcePath));
            const task = Array.isArray(data.tasks) ? data.tasks.find((candidate) => candidate.id === selection.taskId) : undefined;
            if (!task) throw Object.assign(new Error(`task not found: ${selection.taskId}`), { statusCode: 400 });
            let id = String(task.id);
            let suffix = 2;
            while (ids.has(id)) id = `${task.id}-${suffix++}`;
            ids.add(id);
            selected.push({ ...task, id });
          }
          if (selected.length === 0) throw Object.assign(new Error("no tasks selected"), { statusCode: 400 });
          const runtimeDir = join(root, ".runtime", "suites");
          await mkdir(runtimeDir, { recursive: true });
          const combinedPath = join(runtimeDir, `${randomUUID()}.json`);
          await writeFile(combinedPath, JSON.stringify({
            schemaVersion: "1.0",
            id: "selected-tasks",
            title: selected.length === 1 ? String(selected[0].title ?? selected[0].id) : `Selected tasks (${selected.length})`,
            description: "Tasks selected in the Evals UI",
            suiteKind: "capability",
            tags: ["selected"],
            tasks: selected,
          }, null, 2), "utf8");
          suitePath = relative(root, combinedPath);
        }
        if (!suitePath) throw Object.assign(new Error("suite or task selection is required"), { statusCode: 400 });
        if (!connectionId && !targetPath) throw Object.assign(new Error("agent connection or target is required"), { statusCode: 400 });
        const suiteAbs = resolve(root, suitePath);
        if (!(inside(join(root, "suites"), suiteAbs) || inside(join(root, ".runtime", "suites"), suiteAbs))) {
          throw Object.assign(new Error("suite is outside the allowed directory"), { statusCode: 400 });
        }
        if (connectionId && agentId) {
          const core = await coreModule();
          await core.resolveAgentTarget(connectionId, agentId, connectionsPath(root));
        }
        let targetAbs;
        if (targetPath) {
          targetAbs = resolve(root, targetPath);
          if (!inside(join(root, "targets"), targetAbs)) throw Object.assign(new Error("target is outside the allowed directory"), { statusCode: 400 });
        }
        const id = randomUUID();
        const out = join(resultsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${id.slice(0, 8)}`);
        const args = [
          "run", relative(root, suiteAbs),
          ...(connectionId && agentId
            ? ["--connection", connectionId, "--agent", agentId]
            : ["--target", relative(root, targetAbs)]),
          "--trials", String(Number(input.trials ?? 1)),
          "--concurrency", String(Number(input.concurrency ?? 4)),
          "--out", out,
          "--json",
        ];
        for (const tag of Array.isArray(input.tags) ? input.tags : []) args.push("--tag", String(tag));
        for (const task of Array.isArray(input.tasks) ? input.tasks : []) args.push("--task", String(task));
        const child = spawnCli(root, args);
        const run = { id, status: "running", log: "", summary: null, bundle: basename(out), child };
        runs.set(id, run);
        const append = (chunk) => {
          run.log += chunk.toString();
          if (run.log.length > 200_000) run.log = run.log.slice(-200_000);
        };
        child.stdout.on("data", append);
        child.stderr.on("data", append);
        child.on("close", async (code) => {
          run.status = code === 0 ? "completed" : "failed";
          try {
            run.summary = await jsonFile(join(out, "summary.json"));
            run.status = run.summary.status === "cancelled" ? "cancelled" : run.summary.status;
          } catch {
            // Keep process status.
          }
        });
        return send(response, 202, { id });
      }
      if (url.pathname.startsWith("/api/runs/") && request.method === "GET") {
        const id = url.pathname.slice("/api/runs/".length);
        const run = runs.get(id);
        if (!run) return send(response, 404, { error: "run not found" });
        return send(response, 200, { id: run.id, status: run.status, log: run.log, summary: run.summary, bundle: run.bundle });
      }
      if (url.pathname.startsWith("/api/runs/") && url.pathname.endsWith("/stop") && request.method === "POST") {
        const id = url.pathname.slice("/api/runs/".length, -"/stop".length);
        const run = runs.get(id);
        if (!run) return send(response, 404, { error: "run not found" });
        run.child.kill("SIGINT");
        return send(response, 202, { id, status: "stopping" });
      }
      if (url.pathname === "/api/health" && request.method === "GET") {
        const target = url.searchParams.get("target") ?? "";
        const targetAbs = resolve(root, target);
        if (!inside(join(root, "targets"), targetAbs)) throw Object.assign(new Error("target is outside the allowed directory"), { statusCode: 400 });
        const result = await runCliJson(root, ["health", "--target", targetAbs, "--json"]);
        return send(response, 200, { code: result.code, output: result.stdout || result.stderr });
      }
      if (url.pathname.startsWith("/api/")) return send(response, 404, { error: "not found" });
      return await serveStaticFor(publicDir, request, response);
    } catch (error) {
      send(response, error.statusCode ?? 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

async function listSuitesFor(root) {
  const suites = [];
  for (const path of await walk(join(root, "suites"))) {
    if (![".yaml", ".yml", ".json"].includes(extname(path))) continue;
    try {
      const data = parseData(await readFile(path, "utf8"), extname(path));
      suites.push({ path: relative(root, path), id: data.id, title: data.title, suiteKind: data.suiteKind, taskCount: Array.isArray(data.tasks) ? data.tasks.length : 0, tags: Array.isArray(data.tags) ? data.tags : [] });
    } catch (error) {
      suites.push({ path: relative(root, path), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return suites.sort((a, b) => String(a.path).localeCompare(String(b.path)));
}

async function listTasksFor(root) {
  const tasks = [];
  for (const path of await walk(join(root, "suites"))) {
    if (![".yaml", ".yml", ".json"].includes(extname(path))) continue;
    try {
      const data = parseData(await readFile(path, "utf8"), extname(path));
      const suiteTags = Array.isArray(data.tags) ? data.tags : [];
      const suitePath = relative(root, path);
      const source = suitePath.startsWith("suites/imported/") || suiteTags.includes("imported")
        ? "imported"
        : suitePath.startsWith("suites/tasks/")
          ? "manual"
          : suiteTags.includes("templates")
            ? "template"
            : "suite";
      for (const task of Array.isArray(data.tasks) ? data.tasks : []) {
        tasks.push({
          suitePath,
          suiteId: data.id,
          suiteTitle: data.title,
          suiteKind: data.suiteKind,
          source,
          id: task.id,
          title: task.title,
          description: task.description ?? "",
          turns: Array.isArray(task.turns) ? task.turns.length : 0,
          environment: task.environment?.kind ?? "none",
          graders: [...new Set((Array.isArray(task.graders) ? task.graders : []).map((grader) => grader.type))],
          scoring: task.scoring?.mode ?? "all",
          tags: Array.isArray(task.tags) ? task.tags : [],
          polarity: task.polarity ?? "positive",
          hasReferenceSolution: Boolean(task.referenceSolution),
        });
      }
    } catch {
      // Ignore malformed suites in the picker; they remain visible in Tasks.
    }
  }
  const rank = { template: 0, imported: 1, manual: 2, suite: 3 };
  return tasks.sort((a, b) =>
    rank[a.source] - rank[b.source] ||
    `${a.suiteTitle}:${a.title}`.localeCompare(`${b.suiteTitle}:${b.title}`),
  );
}

async function listTargetsFor(root) {
  const targets = [];
  for (const path of await walk(join(root, "targets"))) {
    if (![".yaml", ".yml", ".json"].includes(extname(path))) continue;
    try {
      const data = parseData(await readFile(path, "utf8"), extname(path));
      targets.push({
        path: relative(root, path),
        id: data.id,
        title: data.title,
        adapter: data.adapter,
        internal: data.adapter === "fixture",
        example: basename(path).includes(".example."),
      });
    } catch (error) {
      targets.push({ path: relative(root, path), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return targets.sort((a, b) => String(a.path).localeCompare(String(b.path)));
}

async function listResultsFor(root) {
  const out = [];
  for (const entry of await readdir(join(root, "results"), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    try {
      const summary = await jsonFile(join(root, "results", entry.name, "summary.json"));
      let source;
      let runtime;
      try {
        const manifest = await jsonFile(join(root, "results", entry.name, "manifest.json"));
        source = manifest.source;
        runtime = manifest.runtime;
      } catch {
        // Optional for older bundles.
      }
      out.push({ bundle: entry.name, summary, ...(source ? { source } : {}), ...(runtime ? { runtime } : {}) });
    } catch {
      // Incomplete bundle.
    }
  }
  return out.sort((a, b) => String(b.summary.completedAt).localeCompare(String(a.summary.completedAt)));
}

async function resultDetailFor(root, bundle) {
  if (basename(bundle) !== bundle || bundle.includes("..")) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
  const dir = join(root, "results", bundle);
  if (!inside(join(root, "results"), dir)) throw Object.assign(new Error("invalid bundle"), { statusCode: 400 });
  const files = [];
  for (const path of await walk(dir)) {
    const info = await stat(path);
    files.push({ path: relative(dir, path).split(sep).join("/"), size: info.size });
  }
  return {
    manifest: await jsonFile(join(dir, "manifest.json")),
    summary: await jsonFile(join(dir, "summary.json")),
    suite: await jsonFile(join(dir, "suite.snapshot.json")).catch(() => null),
    trials: (await readFile(join(dir, "trials.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

async function serveStaticFor(publicDir, request, response) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const path = url.pathname === "/" ? "/index.html" : url.pathname;
  const file = join(publicDir, path);
  if (!inside(publicDir, file)) {
    response.writeHead(403);
    response.end("forbidden");
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not found");
    const content = await readFile(file);
    const type = extname(file) === ".html" ? "text/html; charset=utf-8" : extname(file) === ".css" ? "text/css; charset=utf-8" : extname(file) === ".js" ? "text/javascript; charset=utf-8" : "application/octet-stream";
    response.writeHead(200, { "content-type": type });
    response.end(content);
  } catch {
    response.writeHead(404);
    response.end("not found");
  }
}

export async function startUiServer({ port = Number(process.env.EVALS_UI_PORT ?? 4320), host = "127.0.0.1", root = ROOT } = {}) {
  const server = createUiServer({ root });
  await new Promise((resolve) => server.listen(port, host, resolve));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startUiServer();
  const address = server.address();
  console.log(`kasitek-evals ui: http://127.0.0.1:${typeof address === "object" && address ? address.port : process.env.EVALS_UI_PORT ?? 4320}`);
}
