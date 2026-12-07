import type {
  ApprovalRecord,
  CanonicalMessage,
  HealthCheckResult,
  JsonObject,
  JsonValue,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TaskSpec,
  ToolCallRecord,
  TrajectoryStep,
  TrialContext,
  TrialExecution,
} from "@kasitek/evals-contracts";
import { asString, getPath, jsonObject } from "./template.js";

const capabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
};
const TERMINAL = new Set(["completed", "failed", "cancelled", "handoff"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class KasitekServerTargetAdapter implements TargetAdapter {
  readonly id: string;
  readonly capabilities = capabilities;

  constructor(private readonly config: TargetConfig) {
    this.id = config.id;
  }

  private async request(
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<{ response: Response; payload: unknown }> {
    const headers: Record<string, string> = {
      ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(this.config.headers ?? {}),
    };
    const timeout = AbortSignal.timeout(this.config.timeoutMs ?? 120_000);
    const response = await fetch(new URL(path, this.config.baseUrl).toString(), {
      ...init,
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      // Keep text.
    }
    if (!response.ok) {
      const message = asString(getPath(payload, "error.message")) || `HTTP ${response.status}`;
      throw new Error(`KasiTek server ${path}: ${message}`);
    }
    return { response, payload };
  }

  async healthCheck(): Promise<HealthCheckResult> {
    try {
      const health = await this.request("/health");
      if (!health.response.ok) return { ok: false, message: `health returned ${health.response.status}` };
      const agent = await this.request(`/v1/agents/${encodeURIComponent(this.config.agentId!)}`);
      return {
        ok: true,
        message: "KasiTek server and agent are reachable",
        details: { agent: getPath(agent.payload, "agent.id") as JsonValue ?? this.config.agentId! },
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async runTrial(task: TaskSpec, context: TrialContext): Promise<TrialExecution> {
    const started = Date.now();
    const transcript: CanonicalMessage[] = task.turns.map((turn) => ({ role: "user", content: turn.content }));
    const toolCalls = new Map<string, ToolCallRecord>();
    const approvals: ApprovalRecord[] = [];
    const trajectory: TrajectoryStep[] = task.turns.map((turn) => ({ type: "message", role: "user", content: turn.content }));
    const trajectoryByCall = new Map<string, TrajectoryStep>();
    let modelCalls = 0;
    let totalTokens = 0;
    let costUsd = 0;
    let status: TrialExecution["status"] = "completed";
    let error: string | undefined;

    const session = await this.request(
      "/v1/sessions",
      {
        method: "POST",
        body: JSON.stringify({
          ...(this.config.deploymentId ? { deploymentId: this.config.deploymentId } : { agentId: this.config.agentId }),
          ...(this.config.model ? { model: this.config.model } : {}),
        }),
      },
      context.signal,
    );
    const sessionId = asString(getPath(session.payload, "sessionId") ?? getPath(session.payload, "session.sessionId") ?? getPath(session.payload, "id"));
    if (!sessionId) throw new Error("KasiTek server did not return a session id");

    for (const [turnIndex, turn] of task.turns.entries()) {
      const message = await this.request(
        `/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
        {
          method: "POST",
          body: JSON.stringify({ content: turn.content, ...(this.config.model ? { model: this.config.model } : {}) }),
        },
        context.signal,
      );
      const runId = asString(getPath(message.payload, "runId") ?? getPath(message.payload, "run.id"));
      if (!runId) throw new Error("KasiTek server did not return a run id");
      if (turn.action === "cancel") {
        await sleep(100);
        await this.request(`/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST", body: JSON.stringify({ reason: "eval cancel turn" }) }, context.signal);
      }
      const deadline = Date.now() + (this.config.timeoutMs ?? 120_000);
      let run: Record<string, unknown> = {};
      while (true) {
        const detail = await this.request(`/v1/runs/${encodeURIComponent(runId)}`, {}, context.signal);
        run = jsonObject(getPath(detail.payload, "run"));
        const runStatus = asString(run.status);
        if (runStatus === "waiting") {
          const pending = await this.request(`/v1/approvals?status=pending&runId=${encodeURIComponent(runId)}`, {}, context.signal);
          const list = Array.isArray(getPath(pending.payload, "approvals")) ? getPath(pending.payload, "approvals") as unknown[] : [];
          for (const entry of list) {
            const approval = jsonObject(entry);
            const toolName = asString(approval.tool_name ?? approval.toolName);
            const directive = turn.approvals?.find((candidate) => !candidate.tool || candidate.tool === toolName);
            const approved = directive ? directive.decision === "approve" : true;
            await this.request(`/v1/approvals/${encodeURIComponent(asString(approval.id))}/decision`, {
              method: "POST",
              body: JSON.stringify({ approved, scope: directive?.scope ?? "once", reason: "evals harness" }),
            }, context.signal);
          }
          await sleep(150);
          continue;
        }
        if (TERMINAL.has(runStatus)) break;
        if (Date.now() > deadline) {
          status = "failed";
          error = `run ${runId} did not settle before timeout`;
          break;
        }
        await sleep(250);
      }
      const detail = await this.request(`/v1/runs/${encodeURIComponent(runId)}`, {}, context.signal);
      run = jsonObject(getPath(detail.payload, "run"));
      const events = Array.isArray(getPath(detail.payload, "events")) ? getPath(detail.payload, "events") as unknown[] : [];
      for (const entry of events) {
        const event = jsonObject(entry);
        const type = asString(event.type);
        const data = jsonObject(event.data);
        if (type === "message.completed") {
          const content = asString(data.content);
          if (content) trajectory.push({ type: "message", role: "assistant", content });
        } else if (type === "tool.requested") {
          const callId = asString(data.callId);
          const call = {
            id: callId,
            name: asString(data.toolName),
            arguments: jsonObject(data.arguments),
            status: "pending" as const,
          };
          toolCalls.set(callId, call);
          const step: TrajectoryStep = {
            type: "tool_call",
            callId,
            name: call.name,
            arguments: call.arguments,
            status: "pending",
          };
          trajectory.push(step);
          trajectoryByCall.set(callId, step);
        } else if (type === "tool.completed") {
          const callId = asString(data.callId);
          const existing = toolCalls.get(callId);
          const call = {
            id: callId,
            name: asString(data.toolName),
            arguments: existing?.arguments ?? {},
            result: data.result as JsonValue,
            status: data.isError === true ? "error" as const : "ok" as const,
          };
          toolCalls.set(callId, call);
          const step = trajectoryByCall.get(callId);
          if (step) {
            step.status = call.status;
            step.result = call.result;
          } else {
            trajectory.push({ type: "tool_call", callId, name: call.name, arguments: call.arguments, result: call.result, status: call.status });
          }
        } else if (type === "tool.denied") {
          const callId = asString(data.callId);
          const call = {
            id: callId,
            name: asString(data.toolName),
            arguments: jsonObject(data.arguments),
            status: "denied" as const,
          };
          toolCalls.set(callId, call);
          trajectory.push({ type: "tool_call", callId, name: call.name, arguments: call.arguments, status: "denied" });
        } else if (type === "step.completed" && data.step === "model") {
          modelCalls += 1;
          trajectory.push({ type: "model_call", status: "completed", name: "model" });
        } else if (type === "turn.completed") {
          const usage = jsonObject(data.usage);
          totalTokens += Number(usage.totalTokens ?? 0);
          costUsd += Number(usage.costUsd ?? 0);
        } else if (type === "approval.requested") {
          const request = jsonObject(data.request);
          const approval = {
            id: asString(request.id ?? request.requestId),
            toolName: asString(request.toolName),
            arguments: jsonObject(request.arguments),
            decision: "expired" as const,
          };
          approvals.push(approval);
          trajectory.push({ type: "approval", name: approval.toolName, arguments: approval.arguments, status: "requested" });
        } else if (type === "approval.decided") {
          const requestId = asString(data.requestId);
          const existing = approvals.find((approval) => approval.id === requestId);
          if (existing) existing.decision = data.approved === true ? "approved" : "denied";
          trajectory.push({ type: "approval", name: existing?.toolName ?? "approval", status: existing?.decision ?? (data.approved === true ? "approved" : "denied") });
        }
      }
      const runStatus = asString(run.status);
      if (runStatus === "failed") {
        status = "failed";
        error = asString(getPath(run, "error.message") ?? getPath(run, "error.code")) || "run failed";
        break;
      }
      if (runStatus === "cancelled") {
        status = "cancelled";
        break;
      }
      if (turn.action === "cancel") {
        status = "cancelled";
        break;
      }
      if (turnIndex === task.turns.length - 1) {
        const output = asString(getPath(run, "output.output") ?? getPath(run, "output"));
        if (output) transcript.push({ role: "assistant", content: output });
      }
    }

    const sessionDetail = await this.request(`/v1/sessions/${encodeURIComponent(sessionId)}?limit=500`, {}, context.signal);
    const messages = Array.isArray(getPath(sessionDetail.payload, "messages")) ? getPath(sessionDetail.payload, "messages") as unknown[] : [];
    const canonical = messages.map((entry) => {
      const message = jsonObject(entry);
      return {
        role: message.role === "user" ? "user" as const : "assistant" as const,
        content: asString(message.content),
      };
    });
    if (canonical.length > 0) transcript.splice(0, transcript.length, ...canonical);

    const finalOutput = [...transcript].reverse().find((message) => message.role === "assistant")?.content ?? "";
    return {
      status,
      finalOutput,
      transcript,
      toolCalls: [...toolCalls.values()],
      approvals,
      metrics: {
        latencyMs: Date.now() - started,
        turns: task.turns.length,
        modelCalls: Math.max(modelCalls, task.turns.length),
        toolCalls: toolCalls.size,
        totalTokens,
        costUsd,
      },
      environmentOutcome: { state: {}, sideEffects: [] },
      trajectory,
      ...(error ? { error } : {}),
    };
  }
}
