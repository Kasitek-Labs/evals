import { spawn } from "node:child_process";
import type {
  CanonicalMessage,
  HealthCheckResult,
  JsonObject,
  JsonValue,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  ToolCallRecord,
  TrialContext,
  TrialExecution,
} from "@kasitek/evals-contracts";
import { asString, jsonObject } from "./template.js";
import { buildAtifTrajectory } from "./trajectory.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: false,
  cost: true,
};

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdin: string; timeoutMs: number; signal: AbortSignal },
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    const abort = () => child.kill("SIGKILL");
    options.signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.end(options.stdin);
  });
}

function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") events.push(parsed as Record<string, unknown>);
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  return events;
}

export class CliProcessTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities = capabilities;

  constructor(private readonly config: TargetConfig) {
    this.id = config.id;
  }

  private commandArgs(): string[] {
    return [...(this.config.args ?? [])];
  }

  async healthCheck(): Promise<HealthCheckResult> {
    try {
      const result = await runProcess(this.config.command!, ["--version"], {
        ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
        env: { ...process.env, ...(this.config.env ?? {}) },
        stdin: "",
        timeoutMs: 10_000,
        signal: AbortSignal.timeout(10_000),
      });
      return {
        ok: result.code === 0,
        message: result.code === 0 ? "CLI target is available" : result.stderr.trim() || `exit ${result.code}`,
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const started = Date.now();
    const prompt = task.turns.map((turn) => turn.content).join("\n\n");
    const promptMode = this.config.request?.promptMode ?? "stdin";
    let args = this.commandArgs().map((arg) => arg.replaceAll("${prompt}", prompt));
    let stdin = prompt;
    if (promptMode === "arg" && !this.commandArgs().some((arg) => arg.includes("${prompt}"))) {
      args = [...args, prompt];
      stdin = "";
    } else if (promptMode === "jsonl") {
      stdin = task.turns.map((turn) => JSON.stringify({ role: "user", content: turn.content })).join("\n") + "\n";
    }
    const result = await runProcess(this.config.command!, args, {
      ...(this.config.cwd ?? context.environment.cwd ? { cwd: this.config.cwd ?? context.environment.cwd } : {}),
      env: {
        ...process.env,
        ...(this.config.env ?? {}),
        ...context.environment.env,
      },
      stdin,
      timeoutMs: this.config.timeoutMs ?? 120_000,
      signal: context.signal,
    });
    const events = parseJsonLines(result.stdout);
    const transcript: CanonicalMessage[] = task.turns.map((turn) => ({ role: "user", content: turn.content }));
    const toolCalls: ToolCallRecord[] = [];
    let finalOutput = result.stdout.trim();
    let totalTokens: number | undefined;
    let costUsd: number | undefined;
    let cacheReadTokens: number | undefined;
    let cacheWriteTokens: number | undefined;
    let reasoningTokens: number | undefined;
    let costSource: string | undefined;
    let modelCalls: number | undefined;
    for (const event of events) {
      const type = asString(event.type);
      if (type === "message" || type === "assistant" || event.role === "assistant") {
        const content = asString(event.content ?? event.text);
        if (content) transcript.push({ role: "assistant", content });
      } else if (type === "tool_call" || type === "tool") {
        toolCalls.push({
          id: asString(event.id) || `call-${toolCalls.length + 1}`,
          name: asString(event.name),
          arguments: jsonObject(event.arguments),
          ...(event.result !== undefined ? { result: event.result as JsonValue } : {}),
          status: event.isError === true ? "error" : "ok",
        });
      } else if (type === "done" || type === "result") {
        const content = asString(event.output ?? event.content ?? event.text);
        if (content) finalOutput = content;
      }
      if (type === "model" || type === "model_call") modelCalls = (modelCalls ?? 0) + 1;
      const metrics = jsonObject(event.metrics ?? event.usage);
      if (typeof metrics.totalTokens === "number") {
        totalTokens = (totalTokens ?? 0) + metrics.totalTokens;
      } else if (typeof metrics.inputTokens === "number" || typeof metrics.outputTokens === "number") {
        totalTokens =
          (totalTokens ?? 0) +
          (typeof metrics.inputTokens === "number" ? metrics.inputTokens : 0) +
          (typeof metrics.outputTokens === "number" ? metrics.outputTokens : 0);
      }
      if (typeof metrics.cacheReadTokens === "number") {
        cacheReadTokens = (cacheReadTokens ?? 0) + metrics.cacheReadTokens;
      }
      if (typeof metrics.cacheWriteTokens === "number") {
        cacheWriteTokens = (cacheWriteTokens ?? 0) + metrics.cacheWriteTokens;
      }
      if (typeof metrics.reasoningTokens === "number") {
        reasoningTokens = (reasoningTokens ?? 0) + metrics.reasoningTokens;
      }
      if (typeof metrics.costUsd === "number") {
        costUsd = (costUsd ?? 0) + metrics.costUsd;
      }
      if (asString(metrics.costSource)) costSource = asString(metrics.costSource);
    }
    if (!events.length) {
      transcript.push({ role: "assistant", content: finalOutput });
    } else if (!transcript.some((message) => message.role === "assistant") && finalOutput) {
      transcript.push({ role: "assistant", content: finalOutput });
    }
    const metrics = {
      latencyMs: Date.now() - started,
      turns: task.turns.length,
      ...(modelCalls !== undefined ? { modelCalls } : {}),
      toolCalls: toolCalls.length,
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(costSource ? { costSource } : {}),
    };
    return {
      status: result.timedOut ? "failed" : result.code === 0 ? "completed" : "failed",
      finalOutput,
      transcript,
      toolCalls,
      approvals: [],
      metrics,
      environmentOutcome: { state: {}, sideEffects: [] },
      trajectory: buildAtifTrajectory({
        target: this.config,
        task,
        context,
        transcript,
        toolCalls,
        metrics,
      }),
      ...(result.timedOut ? { error: "CLI target timed out" } : result.code !== 0 ? { error: result.stderr.trim() || `exit ${result.code}` } : {}),
    };
  }
}
