import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { connectAgentServer, type AgentConnection } from "./connections.js";

export type RuntimeProfile = "lite" | "full";

export interface ManagedRuntimeRecord {
  id: string;
  projectName: string;
  composeFile: string;
  overrideFile: string;
  profile: RuntimeProfile;
  hostPort: number;
  baseUrl: string;
  connectionId?: string;
  status: "starting" | "ready" | "stopped" | "failed";
  keepVolumes: boolean;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RuntimeStartProgress {
  phase: string;
  percent: number;
  line?: string;
  elapsedMs: number;
}

type CommandRunner = (
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; onLine?: (line: string, stream: "stdout" | "stderr") => void },
) => Promise<CommandResult>;

function runtimeFile(): string {
  return process.env.EVALS_RUNTIMES_FILE ?? join(process.cwd(), ".runtime", "runtimes.json");
}

async function loadRecords(path = runtimeFile()): Promise<ManagedRuntimeRecord[]> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as { runtimes?: ManagedRuntimeRecord[] };
    return Array.isArray(parsed.runtimes) ? parsed.runtimes : [];
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

async function saveRecords(records: ManagedRuntimeRecord[], path = runtimeFile()): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ runtimes: records }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

function defaultRunner(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; onLine?: (line: string, stream: "stdout" | "stderr") => void },
): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const buffers: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
    const feed = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const text = chunk.toString();
      if (stream === "stdout") stdout += text;
      else stderr += text;
      buffers[stream] += text;
      const lines = buffers[stream].split(/\r?\n/);
      buffers[stream] = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) options.onLine?.(line, stream);
      }
    };
    child.stdout.on("data", feed("stdout"));
    child.stderr.on("data", feed("stderr"));
    child.on("error", reject);
    child.on("close", (code) => {
      for (const stream of ["stdout", "stderr"] as const) {
        const rest = buffers[stream].trim();
        if (rest) options.onLine?.(rest, stream);
      }
      resolvePromise({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

async function findCommand(runner: CommandRunner): Promise<string> {
  if (!process.env.DOCKER_HOST && existsSync("/var/run/docker.sock")) {
    process.env.DOCKER_HOST = "unix:///var/run/docker.sock";
  }
  const configured = process.env.EVALS_CONTAINER_COMMAND;
  if (configured) return configured;
  for (const command of ["docker", "podman"]) {
    try {
      const info = await runner(command, ["info"], {});
      if (info.code !== 0) continue;
      const compose = await runner(command, ["compose", "version"], {});
      if (compose.code === 0) return command;
    } catch {
      // Try the next one.
    }
  }
  throw new Error("Docker or Podman is required and its daemon must be running for managed runtimes");
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("could not allocate a port"));
        return;
      }
      const port = address.port;
      server.close(() => resolvePromise(port));
    });
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 180_000): Promise<void> {
  const started = Date.now();
  let lastError = "not ready";
  while (Date.now() - started < timeoutMs) {
    try {
      const health = await fetch(new URL("/health", baseUrl));
      if (health.ok) {
        const ready = await fetch(new URL("/ready", baseUrl));
        if (ready.ok) return;
        lastError = `ready returned ${ready.status}`;
      } else {
        lastError = `health returned ${health.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
  }
  throw new Error(`managed agent server did not become ready: ${lastError}`);
}

async function forceRemoveProject(
  runner: CommandRunner,
  command: string,
  projectName: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<void> {
  const containers = await runner(command, ["ps", "-aq", "--filter", `label=com.docker.compose.project=${projectName}`], { env, cwd });
  const ids = containers.stdout.split(/\s+/).filter(Boolean);
  if (ids.length > 0) await runner(command, ["rm", "-f", ...ids], { env, cwd }).catch(() => undefined);
  const networks = await runner(command, ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`], { env, cwd });
  for (const network of networks.stdout.split(/\s+/).filter(Boolean)) {
    await runner(command, ["network", "rm", network], { env, cwd }).catch(() => undefined);
  }
}

async function writeOverride(file: string, port: number, profile: RuntimeProfile): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const executionMode = profile === "full" ? "engine" : "inline";
  const workerInline = profile === "full" ? "true" : "false";
  const environment = `environment:
      SERVER_API_KEY: \${EVALS_RUNTIME_API_KEY}
      SERVER_TENANT_ID: \${EVALS_RUNTIME_TENANT_ID}
      SERVER_TENANT_NAME: Evals managed runtime
      SERVER_PRINCIPAL_ID: evals
      SERVER_PRINCIPAL_ROLE: admin
      REGISTRATION_MODE: closed
      EXECUTION_MODE: ${executionMode}
      WORKER_INLINE: "${workerInline}"
      KNOWLEDGE_WORKER_INLINE: "false"`;
  const content = `services:\n  api:\n    ports: !override\n      - "${port}:3100"\n    ${environment.replace(/\n/g, "\n    ")}\n  worker:\n    ${environment.replace(/\n/g, "\n    ")}\n  engine:\n    ports: !override []\n`;
  await writeFile(file, content, "utf8");
}

function profileServices(profile: RuntimeProfile): string[] {
  return profile === "full"
    ? ["postgres", "api", "worker", "knowledge-worker", "engine"]
    : ["postgres", "api", "worker", "knowledge-worker"];
}

export async function startManagedRuntime(options: {
  profile?: RuntimeProfile;
  agentServerDir?: string;
  label?: string;
  keepVolumes?: boolean;
  env?: NodeJS.ProcessEnv;
  runtimesPath?: string;
  connectionsPath?: string;
  runner?: CommandRunner;
  timeoutMs?: number;
  onProgress?: (event: RuntimeStartProgress) => void;
} = {}): Promise<{ runtime: ManagedRuntimeRecord; connection: AgentConnection; agents: Awaited<ReturnType<typeof connectAgentServer>>["agents"] }> {
  const runner = options.runner ?? defaultRunner;
  const profile = options.profile ?? "lite";
  const progressStartedAt = Date.now();
  let percent = 0;
  let phase = "Preparing";
  const emit = (nextPhase: string, target: number, line?: string) => {
    phase = nextPhase;
    percent = target >= 100 ? 100 : Math.max(percent, Math.min(99, target));
    options.onProgress?.({
      phase,
      percent,
      ...(line ? { line } : {}),
      elapsedMs: Date.now() - progressStartedAt,
    });
  };
  const handleComposeLine = (line: string) => {
    let target = percent;
    if (/pull|download/i.test(line)) {
      phase = "Pulling images";
      target = Math.max(target, 30);
    } else if (/build|bake/i.test(line)) {
      phase = "Building images";
      target = Math.max(target, 58);
    } else if (/creat/i.test(line)) {
      phase = "Creating containers";
      target = Math.max(target, 76);
    } else if (/start|running|healthy/i.test(line)) {
      phase = "Starting containers";
      target = Math.max(target, 89);
    } else {
      target = Math.min(57, target + 1);
    }
    emit(phase, target, line);
  };
  emit("Preparing", 5);
  const explicitDir = options.agentServerDir ?? process.env.AGENT_SERVER_DIR;
  let agentServerDir: string;
  if (explicitDir) {
    agentServerDir = resolve(explicitDir);
  } else {
    const renamedDir = resolve(join(process.cwd(), "..", "agents"));
    const legacyDir = resolve(join(process.cwd(), "..", "agent-server"));
    agentServerDir = await access(join(renamedDir, "docker-compose.yml")).then(() => renamedDir).catch(() => legacyDir);
  }
  const composeFile = join(agentServerDir, "docker-compose.yml");
  await access(composeFile).catch(() => {
    throw new Error(`agent-server compose file not found: ${composeFile}`);
  });
  const command = await findCommand(runner);
  const port = await freePort();
  const projectName = `evals-${randomUUID().slice(0, 8)}`;
  const overrideFile = join(process.cwd(), ".runtime", "compose", `${projectName}.yaml`);
  const apiKey = `sk_eval_bootstrap_${randomUUID().replace(/-/g, "")}`;
  await writeOverride(overrideFile, port, profile);
  const tenantId = `eval-${projectName}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    AGENT_API_PORT: String(port),
    EVALS_RUNTIME_API_KEY: apiKey,
    EVALS_RUNTIME_TENANT_ID: tenantId,
    WORKER_INLINE: profile === "full" ? "true" : "false",
    KNOWLEDGE_WORKER_INLINE: "false",
    UI_SESSION_SECRET: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
    SECRETS_KEY: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
  };
  const record: ManagedRuntimeRecord = {
    id: projectName,
    projectName,
    composeFile,
    overrideFile,
    profile,
    hostPort: port,
    baseUrl: `http://127.0.0.1:${port}`,
    status: "starting",
    keepVolumes: options.keepVolumes ?? false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const records = await loadRecords(options.runtimesPath);
  await saveRecords([...records, record], options.runtimesPath);
  emit("Building images", 10);
  const up = await runner(command, [
    "compose",
    "-f", composeFile,
    "-f", overrideFile,
    "-p", projectName,
    "up", "-d", "--build",
    ...profileServices(profile),
  ], { env, cwd: agentServerDir, onLine: handleComposeLine });
  if (up.code !== 0) {
    record.status = "failed";
    record.error = up.stderr || up.stdout || "docker compose up failed";
    emit("Failed", percent, (record.error.split("\n").filter(Boolean).at(-1) ?? "").slice(0, 300));
    record.updatedAt = new Date().toISOString();
    await saveRecords([...records.filter((item) => item.id !== record.id), record], options.runtimesPath);
    await runner(command, ["compose", "-f", composeFile, "-f", overrideFile, "-p", projectName, "down", "-v"], { env, cwd: agentServerDir }).catch(() => undefined);
    await forceRemoveProject(runner, command, projectName, env, agentServerDir);
    throw new Error(record.error);
  }
  try {
    emit("Waiting for health", 92);
    await waitForHealth(record.baseUrl, options.timeoutMs);
    emit("Connecting", 97);
    const connected = await connectAgentServer({
      baseUrl: record.baseUrl,
      apiKey,
      label: options.label ?? "Local Docker server",
      authType: "apiKey",
      ...(options.connectionsPath ? { path: options.connectionsPath } : {}),
    });
    record.status = "ready";
    record.connectionId = connected.connection.id;
    record.updatedAt = new Date().toISOString();
    await saveRecords([...records.filter((item) => item.id !== record.id), record], options.runtimesPath);
    emit("Ready", 100);
    return { runtime: record, connection: connected.connection, agents: connected.agents };
  } catch (error) {
    record.status = "failed";
    record.error = error instanceof Error ? error.message : String(error);
    emit("Failed", percent, record.error.slice(0, 300));
    record.updatedAt = new Date().toISOString();
    await saveRecords([...records.filter((item) => item.id !== record.id), record], options.runtimesPath);
    await runner(command, ["compose", "-f", composeFile, "-f", overrideFile, "-p", projectName, "down", "-v"], { env, cwd: agentServerDir }).catch(() => undefined);
    throw error;
  }
}

export async function listManagedRuntimes(path = runtimeFile()): Promise<ManagedRuntimeRecord[]> {
  return loadRecords(path);
}

export async function getManagedRuntime(id: string, path = runtimeFile()): Promise<ManagedRuntimeRecord | undefined> {
  return (await loadRecords(path)).find((item) => item.id === id);
}

export async function stopManagedRuntime(id: string, options: {
  removeVolumes?: boolean;
  runtimesPath?: string;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<ManagedRuntimeRecord> {
  const runner = options.runner ?? defaultRunner;
  const records = await loadRecords(options.runtimesPath);
  const record = records.find((item) => item.id === id);
  if (!record) throw new Error("managed runtime not found");
  const command = await findCommand(runner);
  const env = { ...process.env, ...options.env, AGENT_API_PORT: String(record.hostPort) };
  const down = await runner(command, [
    "compose",
    "-f", record.composeFile,
    "-f", record.overrideFile,
    "-p", record.projectName,
    "down",
    ...((options.removeVolumes ?? !record.keepVolumes) ? ["-v"] : []),
  ], { env: env, cwd: dirname(record.composeFile) });
  if (down.code !== 0) throw new Error(down.stderr || down.stdout || "docker compose down failed");
  await forceRemoveProject(runner, command, record.projectName, env, dirname(record.composeFile));
  record.status = "stopped";
  record.updatedAt = new Date().toISOString();
  await saveRecords(records.map((item) => item.id === record.id ? record : item), options.runtimesPath);
  return record;
}

export async function managedRuntimeLogs(id: string, options: {
  lines?: number;
  runtimesPath?: string;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<string> {
  const runner = options.runner ?? defaultRunner;
  const record = await getManagedRuntime(id, options.runtimesPath);
  if (!record) throw new Error("managed runtime not found");
  const command = await findCommand(runner);
  const result = await runner(command, [
    "compose",
    "-f", record.composeFile,
    "-f", record.overrideFile,
    "-p", record.projectName,
    "logs", "--no-color", "--tail", String(options.lines ?? 200),
  ], { env: { ...process.env, ...options.env, AGENT_API_PORT: String(record.hostPort) }, cwd: dirname(record.composeFile) });
  return [result.stdout, result.stderr].filter(Boolean).join("\n");
}
