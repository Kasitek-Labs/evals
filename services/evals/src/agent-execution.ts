import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { EvalsConfig } from "./config.js";
import {
  getSandbox,
  type AgentRef,
  type InteractiveSessionState,
} from "./store.js";
import { ownerRequest, readOwnerSession, type OwnerSession } from "./product-agents.js";
import {
  ProductChatError,
  type AgentTrace,
  type AgentTurnResult,
  type ProductChatMessage,
} from "./chat-types.js";
import { runApiTurn } from "./api-environments.js";

type Json = Record<string, any>;

const terminal = new Set([
  "completed",
  "failed",
  "cancelled",
  "cancel_requested",
  "incomplete",
  "refused",
  "uncertain",
  "waiting_review",
  "waiting_authority",
]);

export function failExecution(statusCode: number, code: string, message: string): never {
  throw new ProductChatError(statusCode, code, message);
}

export function sessionState(value: unknown): InteractiveSessionState {
  const state = String(value ?? "");
  if (state === "completed") return "completed";
  if (["cancelled", "cancel_requested"].includes(state)) return "cancelled";
  if (["failed", "incomplete", "uncertain", "refused"].includes(state)) return "failed";
  if (["waiting_review", "waiting_authority"].includes(state)) return "waiting_review";
  return "active";
}

function messagesFrom(value: Json): ProductChatMessage[] {
  const messages = Array.isArray(value.messages) ? value.messages as Json[] : [];
  return messages
    .filter((message) =>
      typeof message.id === "string" &&
      (message.role === "user" || message.role === "assistant") &&
      typeof message.text === "string")
    .map((message) => ({
      id: String(message.id),
      role: message.role,
      text: String(message.text),
      createdAt: String(message.createdAt ?? new Date().toISOString()),
      taskId: typeof message.taskId === "string" ? message.taskId : null,
      sources: Array.isArray(message.sources) ? message.sources as Array<Record<string, unknown>> : [],
    }));
}

/** Agents conversation reads return settled tasks, not a message list. */
function messagesFromTasks(value: Json): ProductChatMessage[] {
  const tasks = Array.isArray(value.tasks) ? value.tasks as Json[] : [];
  return tasks.flatMap((task) => {
    if (typeof task.id !== "string") return [];
    const createdAt = String(task.createdAt ?? new Date().toISOString());
    const updatedAt = String(task.updatedAt ?? createdAt);
    const messages: ProductChatMessage[] = [];
    if (typeof task.input === "string" && task.input.trim()) {
      messages.push({
        id: `${task.id}:user`,
        role: "user",
        text: task.input,
        createdAt,
        taskId: task.id,
        sources: [],
      });
    }
    if (typeof task.output === "string" && task.output.trim()) {
      messages.push({
        id: `${task.id}:assistant`,
        role: "assistant",
        text: task.output,
        createdAt: updatedAt,
        taskId: task.id,
        sources: [],
      });
    }
    return messages;
  });
}

async function waitForTask(
  request: () => Promise<Json>,
  taskId: string,
  timeoutMs = 120_000,
): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await request();
    const task = (value.task ?? value) as Json;
    const state = String(task.state ?? "");
    if (terminal.has(state)) return value;
    if (Date.now() >= deadline) {
      failExecution(504, "product_task_timeout", `Product task ${taskId} did not settle in time`);
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
}

async function growthMessages(
  session: OwnerSession,
  conversationId: string,
): Promise<ProductChatMessage[]> {
  const value = await ownerRequest(
    session,
    "kasitek_session",
    "GET",
    `/api/agents/conversations/${encodeURIComponent(conversationId)}`,
  );
  return messagesFrom(value);
}

async function agentsMessages(
  session: OwnerSession,
  conversationId: string,
): Promise<ProductChatMessage[]> {
  const value = await ownerRequest(
    session,
    "agents_session",
    "GET",
    `/api/organizations/${encodeURIComponent(session.organizationId)}/conversations/${encodeURIComponent(conversationId)}`,
  );
  const messages = messagesFrom(value);
  return messages.length ? messages : messagesFromTasks(value);
}

function objects(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.filter((item): item is Json =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

async function readAgentsTrace(
  session: OwnerSession,
  taskId: string,
): Promise<AgentTrace | null> {
  const orgBase = `/api/organizations/${encodeURIComponent(session.organizationId)}`;
  try {
    const [value, evidence] = await Promise.all([
      ownerRequest(
        session,
        "agents_session",
        "GET",
        `${orgBase}/tasks/${encodeURIComponent(taskId)}?operationsLimit=100&eventsLimit=100`,
      ),
      ownerRequest(
        session,
        "agents_session",
        "GET",
        `${orgBase}/tasks/${encodeURIComponent(taskId)}/evidence`,
      ).catch(() => null),
    ]);
    return {
      task: value.task && typeof value.task === "object" ? value.task as Json : null,
      operations: objects(value.operations),
      events: objects(value.events),
      artifacts: objects(value.artifacts),
      children: objects(value.children),
      webSources: objects(value.webSources),
      evidence: objects(evidence?.passages),
      actions: objects(value.actions),
      resources: objects(value.resources),
    };
  } catch {
    return null;
  }
}

async function readGrowthTrace(
  session: OwnerSession,
  taskId: string,
): Promise<AgentTrace | null> {
  try {
    const value = await ownerRequest(
      session,
      "kasitek_session",
      "GET",
      `/api/agents/tasks/${encodeURIComponent(taskId)}`,
    );
    return {
      task: value.task && typeof value.task === "object" ? value.task as Json : null,
      operations: objects(value.operations),
      events: objects(value.events),
      artifacts: objects(value.artifacts),
      children: objects(value.children),
      webSources: objects(value.webSources),
      actions: objects(value.actions),
      resources: objects(value.resources),
    };
  } catch {
    return null;
  }
}

function taskTokens(trace: AgentTrace | null): number | null {
  const task = trace?.task as Json | null | undefined;
  const value = Number(task?.tokensUsed ?? task?.tokens_used ?? Number.NaN);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Execute one turn in an Agents or Growth sandbox through the owner session. */
export async function runSandboxTurn(
  config: EvalsConfig,
  pool: Pool,
  sandboxId: string,
  agentRef: AgentRef,
  message: string,
  conversationId?: string,
): Promise<AgentTurnResult> {
  const detail = await getSandbox(pool, sandboxId);
  if (!detail) failExecution(404, "not_found", "Sandbox not found");
  const session = await readOwnerSession(config, detail);
  const started = Date.now();

  if (detail.sandbox.product === "growth") {
    let target = conversationId;
    if (!target) {
      const created = await ownerRequest(session, "kasitek_session", "POST", "/api/agents/conversations", {
        requestId: randomUUID(),
        featureId: agentRef.productAgentId,
        title: message.slice(0, 120),
      });
      target = String((created.conversation as Json | undefined)?.id ?? "");
      if (!target) failExecution(502, "conversation_missing", "Growth did not return a conversation");
    }
    const sent = await ownerRequest(
      session,
      "kasitek_session",
      "POST",
      `/api/agents/conversations/${encodeURIComponent(target)}/messages`,
      { requestId: randomUUID(), text: message },
    );
    const taskId = String((sent.task as Json | undefined)?.id ?? "");
    if (!taskId) failExecution(502, "task_missing", "Growth did not return a task");
    const settled = await waitForTask(
      () => ownerRequest(session, "kasitek_session", "GET", `/api/agents/tasks/${encodeURIComponent(taskId)}`),
      taskId,
    );
    const settledTask = (settled.task ?? {}) as Json;
    const messages = await growthMessages(session, target);
    const output = messages.find((item) => item.role === "assistant" && item.taskId === taskId)?.text
      ?? String(settledTask.output ?? "");
    const trace = await readGrowthTrace(session, taskId);
    return {
      state: String(settledTask.state ?? "unknown"),
      conversationId: target,
      taskId,
      output,
      messages,
      trace,
      latencyMs: Date.now() - started,
      tokens: taskTokens(trace),
    };
  }

  if (detail.sandbox.product !== "agents") {
    failExecution(400, "unsupported_product", `Unsupported sandbox product: ${detail.sandbox.product}`);
  }
  const orgBase = `/api/organizations/${encodeURIComponent(session.organizationId)}`;
  const sent = await ownerRequest(session, "agents_session", "POST", `${orgBase}/tasks`, {
    agentId: agentRef.productAgentId,
    input: message,
    requestKey: randomUUID(),
    ...(conversationId ? { conversationId } : {}),
  });
  const taskId = String((sent.task as Json | undefined)?.id ?? "");
  if (!taskId) failExecution(502, "task_missing", "Agents did not return a task");
  const settled = await waitForTask(
    () => ownerRequest(session, "agents_session", "GET", `${orgBase}/tasks/${encodeURIComponent(taskId)}`),
    taskId,
  );
  const settledTask = (settled.task ?? {}) as Json;
  const target = conversationId
    ?? String(settledTask.conversationId ?? settledTask.conversation_id ?? "");
  if (!target) failExecution(502, "conversation_missing", "Agents did not return a conversation");
  const [messages, trace] = await Promise.all([
    agentsMessages(session, target),
    readAgentsTrace(session, taskId),
  ]);
  const output = messages.find((item) => item.role === "assistant" && item.taskId === taskId)?.text
    ?? String(settledTask.output ?? "");
  const traceSources = [...(trace?.webSources ?? []), ...(trace?.evidence ?? [])];
  const enriched = traceSources.length
    ? messages.map((message) => message.role === "assistant" && message.taskId === taskId
        ? { ...message, sources: [...message.sources, ...traceSources] }
        : message)
    : messages;
  return {
    state: String(settledTask.state ?? "unknown"),
    conversationId: target,
    taskId,
    output,
    messages: enriched,
    trace,
    latencyMs: Date.now() - started,
    tokens: taskTokens(trace),
  };
}

export async function readSandboxMessages(
  config: EvalsConfig,
  pool: Pool,
  sandboxId: string,
  conversationId: string,
): Promise<ProductChatMessage[]> {
  const detail = await getSandbox(pool, sandboxId);
  if (!detail) failExecution(404, "not_found", "Sandbox not found");
  const session = await readOwnerSession(config, detail);
  if (detail.sandbox.product === "growth") return growthMessages(session, conversationId);
  if (detail.sandbox.product === "agents") return agentsMessages(session, conversationId);
  failExecution(400, "unsupported_product", `Unsupported sandbox product: ${detail.sandbox.product}`);
}

/**
 * Dispatch one turn to the right execution adapter. The eval runner and the
 * interactive chat both use this so transcripts and traces stay consistent.
 */
export async function runAgentTurn(
  config: EvalsConfig,
  pool: Pool,
  input: {
    sandboxId: string;
    agentRef: AgentRef;
    message: string;
    conversationId?: string;
  },
): Promise<AgentTurnResult> {
  const detail = await getSandbox(pool, input.sandboxId);
  if (!detail) failExecution(404, "not_found", "Environment not found");
  if (detail.sandbox.status === "provisioning") {
    failExecution(409, "sandbox_provisioning", "The environment is still provisioning");
  }
  if ((detail.sandbox.runtime as Json).kind === "api") {
    return runApiTurn(
      config,
      pool,
      input.sandboxId,
      input.agentRef,
      input.message,
      input.conversationId,
    );
  }
  return runSandboxTurn(
    config,
    pool,
    input.sandboxId,
    input.agentRef,
    input.message,
    input.conversationId,
  );
}
