import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { EvalsConfig } from "./config.js";
import {
  appendInteractiveTurn,
  createInteractiveSession,
  getAgentRef,
  getInteractiveSession,
  getSandbox,
  type AgentRef,
  type InteractiveSession,
  type InteractiveTurn,
} from "./store.js";
import {
  ProductChatError,
  type ProductChatMessage,
} from "./chat-types.js";
import {
  readSandboxMessages,
  runSandboxTurn,
  sessionState,
} from "./agent-execution.js";
import { ownerRequest, readOwnerSession } from "./product-agents.js";

export { ProductChatError };
export type { ProductChatMessage };

export interface ProductChatResult {
  session: InteractiveSession;
  turn: InteractiveTurn;
  messages: ProductChatMessage[];
  productTaskState: string;
}

type Json = Record<string, any>;

function fail(statusCode: number, code: string, message: string): never {
  throw new ProductChatError(statusCode, code, message);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function recordTurn(
  pool: Pool,
  sandboxId: string,
  agentRef: AgentRef,
  input: {
    sessionId?: string;
    conversationId: string;
    taskId: string;
    message: string;
    output: string;
    state: ReturnType<typeof sessionState>;
  },
): Promise<{ session: InteractiveSession; turn: InteractiveTurn }> {
  if (input.sessionId) {
    const recorded = await appendInteractiveTurn(pool, sandboxId, input.sessionId, {
      productTaskId: input.taskId,
      inputDigest: digest(input.message),
      ...(input.output ? { outputDigest: digest(input.output) } : {}),
      state: input.state,
    });
    return { session: recorded.session, turn: recorded.turn };
  }
  const recorded = await createInteractiveSession(pool, sandboxId, {
    workspaceRefId: agentRef.workspaceRefId,
    agentRefId: agentRef.id,
    productConversationId: input.conversationId,
    productTaskId: input.taskId,
    inputDigest: digest(input.message),
    ...(input.output ? { outputDigest: digest(input.output) } : {}),
    state: input.state,
  });
  return { session: recorded.session, turn: recorded.turn };
}

export async function chatWithProductAgent(
  config: EvalsConfig,
  pool: Pool,
  input: {
    sandboxId: string;
    agentRefId: string;
    sessionId?: string;
    message: string;
  },
): Promise<ProductChatResult> {
  const detail = await getSandbox(pool, input.sandboxId);
  if (!detail) fail(404, "not_found", "Sandbox not found");
  if (detail.sandbox.status === "provisioning") {
    fail(409, "sandbox_provisioning", "Sandbox is still provisioning");
  }
  const agentRef = await getAgentRef(pool, input.sandboxId, input.agentRefId);
  if (!agentRef) fail(404, "agent_not_found", "Agent reference not found");
  if (detail.sandbox.product === "agents" && agentRef.productVersionId.startsWith("draft-")) {
    fail(409, "agent_not_published", "Publish the agent before chatting");
  }

  const existing = input.sessionId
    ? await getInteractiveSession(pool, input.sandboxId, input.sessionId)
    : null;
  if (input.sessionId && !existing) fail(404, "session_not_found", "Session not found");
  if (existing && existing.session.agentRefId !== agentRef.id) {
    fail(409, "session_agent_mismatch", "Session belongs to a different agent");
  }

  const turn = await runSandboxTurn(
    config,
    pool,
    input.sandboxId,
    agentRef,
    input.message,
    existing?.session.productConversationId,
  );
  const recorded = await recordTurn(pool, input.sandboxId, agentRef, {
    sessionId: existing?.session.id,
    conversationId: turn.conversationId,
    taskId: turn.taskId,
    message: input.message,
    output: turn.output,
    state: sessionState(turn.state),
  });
  return {
    ...recorded,
    messages: turn.messages,
    productTaskState: turn.state,
  };
}

export async function productMessages(
  config: EvalsConfig,
  pool: Pool,
  sandboxId: string,
  sessionId: string,
): Promise<ProductChatMessage[]> {
  const detail = await getSandbox(pool, sandboxId);
  if (!detail) fail(404, "not_found", "Sandbox not found");
  const existing = await getInteractiveSession(pool, sandboxId, sessionId);
  if (!existing) fail(404, "session_not_found", "Session not found");
  return readSandboxMessages(
    config,
    pool,
    sandboxId,
    existing.session.productConversationId,
  );
}

export interface ProductActivity {
  task: Json | null;
  operations: Json[];
  events: Json[];
  operationsNextCursor: string | null;
  eventsNextCursor: string | null;
}

/**
 * Read the raw product task record for the agent's latest turn.
 *
 * The Evals UI polls this while a chat request is in flight. The product task
 * list is newest-first, so no Evals session row is required before the first
 * turn has settled.
 */
export async function productAgentActivity(
  config: EvalsConfig,
  pool: Pool,
  sandboxId: string,
  agentRefId: string,
  taskId?: string,
): Promise<ProductActivity> {
  const detail = await getSandbox(pool, sandboxId);
  if (!detail) fail(404, "not_found", "Sandbox not found");
  const agentRef = await getAgentRef(pool, sandboxId, agentRefId);
  if (!agentRef) fail(404, "agent_not_found", "Agent reference not found");
  if (detail.sandbox.product !== "agents") {
    fail(400, "unsupported_product", `Unsupported sandbox product: ${detail.sandbox.product}`);
  }
  const session = await readOwnerSession(config, detail);
  const orgBase = `/api/organizations/${encodeURIComponent(session.organizationId)}`;
  let targetTaskId = taskId;
  if (!targetTaskId) {
    const listed = await ownerRequest(
      session,
      "agents_session",
      "GET",
      `${orgBase}/tasks?agentId=${encodeURIComponent(agentRef.productAgentId)}&limit=1`,
    );
    const tasks = Array.isArray(listed.tasks) ? listed.tasks as Json[] : [];
    targetTaskId = typeof tasks[0]?.id === "string" ? String(tasks[0].id) : undefined;
  }
  if (!targetTaskId) {
    return {
      task: null,
      operations: [],
      events: [],
      operationsNextCursor: null,
      eventsNextCursor: null,
    };
  }
  const value = await ownerRequest(
    session,
    "agents_session",
    "GET",
    `${orgBase}/tasks/${encodeURIComponent(targetTaskId)}?operationsLimit=100&eventsLimit=100`,
  );
  return {
    task: value.task && typeof value.task === "object" ? value.task as Json : null,
    operations: Array.isArray(value.operations) ? value.operations as Json[] : [],
    events: Array.isArray(value.events) ? value.events as Json[] : [],
    operationsNextCursor: typeof value.operationsNextCursor === "string" ? value.operationsNextCursor : null,
    eventsNextCursor: typeof value.eventsNextCursor === "string" ? value.eventsNextCursor : null,
  };
}
