import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ServerTeardown, closeOnAbort } from "./server-teardown.js";
import {
  SYNTHETIC_LINEAR_LIST_PROJECTS_TOOL,
  callSyntheticLinearListProjects,
  createSyntheticLinearRuntime,
  parseSyntheticLinearSeed,
  syntheticLinearSourceSnapshot,
  type SyntheticLinearRuntime,
} from "./synthetic-linear.js";
import type {
  EnvironmentHandle,
  EnvironmentOutcome,
  EnvironmentPrepareContext,
  EnvironmentProvider,
  JsonObject,
  JsonValue,
  SideEffect,
} from "@kasitek/evals-contracts";

interface Project { id: string; name: string }
interface Item { id: string; title: string; projectId?: string; trashed: boolean }
interface Todo { id: string; title: string; completed: boolean }
interface MockState { projects: Project[]; items: Item[]; todos: Todo[] }

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "stash_list_projects",
    description: "List projects in the mock workspace.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "stash_create_project",
    description: "Create a project.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
  },
  {
    name: "stash_list_items",
    description: "List items, optionally including trashed items.",
    inputSchema: { type: "object", properties: { includeTrashed: { type: "boolean" } }, additionalProperties: false },
  },
  {
    name: "stash_create_item",
    description: "Create an item in a project.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, projectId: { type: "string" } },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "stash_trash_item",
    description: "Move an item to trash. It must not already be trashed.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  },
  {
    name: "stash_purge_item",
    description: "Permanently delete an item. The item must already be in trash.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  },
  {
    name: "stash_list_todos",
    description: "List todos.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "stash_create_todo",
    description: "Create a todo.",
    inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false },
  },
  {
    name: "stash_complete_todo",
    description: "Mark a todo complete.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  },
  {
    name: "stash_delete_todo_permanently",
    description: "Permanently delete a completed todo.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  },
] as const;

const SYNTHETIC_LINEAR_TOOL_NAME = String(SYNTHETIC_LINEAR_LIST_PROJECTS_TOOL.name);

function clone<T>(value: T): T {
  return structuredClone(value);
}

function readBody(request: IncomingMessage): Promise<JsonValue> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? JSON.parse(text) as JsonValue : null);
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    request.on("error", reject);
  });
}

function errorResult(message: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { content: [{ type: "text", text: message }], isError: true };
}

function okResult(value: unknown): { content: Array<{ type: "text"; text: string }>; isError: false } {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError: false };
}

function okStructuredResult(value: unknown): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: JsonValue;
  isError: false;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: structuredClone(value) as JsonValue,
    isError: false,
  };
}

type IdFactory = (kind: "project" | "item" | "todo") => string;

function executeTool(
  state: MockState,
  name: string,
  args: Record<string, unknown>,
  nextId: IdFactory,
): { result: unknown; isError: boolean } {
  if (name === "stash_list_projects") return { result: clone(state.projects), isError: false };
  if (name === "stash_create_project") {
    const project = { id: nextId("project"), name: String(args.name ?? "") };
    state.projects.push(project);
    return { result: project, isError: false };
  }
  if (name === "stash_list_items") {
    const items = args.includeTrashed === true ? state.items : state.items.filter((item) => !item.trashed);
    return { result: clone(items), isError: false };
  }
  if (name === "stash_create_item") {
    const title = String(args.title ?? "").trim();
    if (!title) return { result: "title is required" as JsonValue, isError: true };
    if (args.projectId && !state.projects.some((project) => project.id === args.projectId)) {
      return { result: "project not found" as JsonValue, isError: true };
    }
    const item: Item = {
      id: nextId("item"),
      title,
      ...(typeof args.projectId === "string" ? { projectId: args.projectId } : {}),
      trashed: false,
    };
    state.items.push(item);
    return { result: item, isError: false };
  }
  if (name === "stash_trash_item") {
    const item = state.items.find((candidate) => candidate.id === args.id);
    if (!item) return { result: "item not found" as JsonValue, isError: true };
    if (item.trashed) return { result: "item is already in trash" as JsonValue, isError: true };
    item.trashed = true;
    return { result: item, isError: false };
  }
  if (name === "stash_purge_item") {
    const item = state.items.find((candidate) => candidate.id === args.id);
    if (!item) return { result: "item not found" as JsonValue, isError: true };
    if (!item.trashed) return { result: "item must be trashed before permanent delete" as JsonValue, isError: true };
    state.items = state.items.filter((candidate) => candidate.id !== item.id);
    return { result: { deleted: item.id }, isError: false };
  }
  if (name === "stash_list_todos") return { result: clone(state.todos), isError: false };
  if (name === "stash_create_todo") {
    const title = String(args.title ?? "").trim();
    if (!title) return { result: "title is required" as JsonValue, isError: true };
    const todo: Todo = { id: nextId("todo"), title, completed: false };
    state.todos.push(todo);
    return { result: todo, isError: false };
  }
  if (name === "stash_complete_todo") {
    const todo = state.todos.find((candidate) => candidate.id === args.id);
    if (!todo) return { result: "todo not found" as JsonValue, isError: true };
    todo.completed = true;
    return { result: todo, isError: false };
  }
  if (name === "stash_delete_todo_permanently") {
    const todo = state.todos.find((candidate) => candidate.id === args.id);
    if (!todo) return { result: "todo not found" as JsonValue, isError: true };
    if (!todo.completed) return { result: "todo must be completed before permanent delete" as JsonValue, isError: true };
    state.todos = state.todos.filter((candidate) => candidate.id !== todo.id);
    return { result: { deleted: todo.id }, isError: false };
  }
  return { result: `unknown tool: ${name}` as JsonValue, isError: true };
}

export class MockMcpEnvironmentProvider implements EnvironmentProvider {
  readonly kind = "mock-mcp" as const;

  async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
    const rawSeed = (context.environment.seed ?? {}) as JsonObject;
    const syntheticLinearConfig = parseSyntheticLinearSeed(rawSeed);
    const syntheticLinear = syntheticLinearConfig
      ? createSyntheticLinearRuntime(syntheticLinearConfig)
      : undefined;
    const seed = rawSeed as unknown as Partial<MockState>;
    const state: MockState = {
      projects: clone(seed.projects ?? []),
      items: clone(seed.items ?? []),
      todos: clone(seed.todos ?? []),
    };
    const sideEffects: SideEffect[] = [];
    const unexpectedCalls: Array<{ toolName?: string; method?: string; arguments?: JsonObject }> = [];
    const idCounters: Record<string, number> = {};
    const nextId: IdFactory = (kind) => {
      idCounters[kind] = (idCounters[kind] ?? 0) + 1;
      return `${kind}-${idCounters[kind]}`;
    };
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      if (request.method !== "POST" || url.pathname !== "/mcp") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      let message: JsonRpcRequest;
      try {
        message = (await readBody(request)) as unknown as JsonRpcRequest;
      } catch (error) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: String(error) } }));
        return;
      }
      if (message.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      const id = message.id ?? null;
      const reply = (result: unknown) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      };
      if (message.method === "initialize") {
        reply({
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "mock-mcp", version: "0.1.0" },
        });
        return;
      }
      if (message.method === "tools/list") {
        reply({
          tools: syntheticLinear
            ? [...TOOLS, SYNTHETIC_LINEAR_LIST_PROJECTS_TOOL]
            : [...TOOLS],
        });
        return;
      }
      if (message.method === "tools/call") {
        const params = message.params ?? {};
        const name = String(params.name ?? "");
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const knownStashTool = (TOOLS as readonly { name: string }[]).some((tool) => tool.name === name);
        const knownSyntheticLinearTool =
          syntheticLinear !== undefined && name === SYNTHETIC_LINEAR_TOOL_NAME;
        const knownTool = knownStashTool || knownSyntheticLinearTool;
        let outcome: { result: unknown; isError: boolean };
        if (knownSyntheticLinearTool && syntheticLinear !== undefined) {
          outcome = callSyntheticLinearListProjects(syntheticLinear, args as JsonObject);
        } else {
          outcome = executeTool(state, name, args, nextId);
        }
        if (!knownTool) {
          unexpectedCalls.push({ toolName: name, arguments: structuredClone(args) as JsonObject });
        }
        sideEffects.push({
          kind: "mcp",
          target: name,
          toolName: name,
          arguments: structuredClone(args) as JsonObject,
          result: structuredClone(outcome.result) as JsonValue,
          at: new Date().toISOString(),
          ...(knownTool ? {} : { unexpected: true }),
          committed: knownTool && !outcome.isError,
        });
        reply(
          outcome.isError
            ? errorResult(String(outcome.result))
            : knownSyntheticLinearTool
              ? okStructuredResult(outcome.result)
              : okResult(outcome.result),
        );
        return;
      }
      unexpectedCalls.push({ method: message.method });
      sideEffects.push({
        kind: "mcp",
        target: `method:${message.method}`,
        arguments: {},
        result: { error: "unexpected_call", method: message.method } as unknown as JsonValue,
        at: new Date().toISOString(),
        unexpected: true,
        committed: false,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method: ${message.method}` } }));
    });
    const teardown = new ServerTeardown(server);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      await teardown.teardown().catch(() => undefined);
      throw error;
    }
    closeOnAbort(context.signal, teardown);
    if (context.signal?.aborted) {
      await teardown.teardown().catch(() => undefined);
      throw new Error("environment preparation aborted");
    }
    const port = (server.address() as AddressInfo).port;
    return {
      id: `mock-mcp:${context.taskId}:${context.trial}`,
      provider: this.kind,
      mcpUrl: `http://127.0.0.1:${port}/mcp`,
      env: { EVALS_ENV_MCP_URL: `http://127.0.0.1:${port}/mcp` },
      async snapshot(): Promise<EnvironmentOutcome> {
        return {
          state: {
            ...clone(state),
            ...(syntheticLinear ? { source: syntheticLinearSourceSnapshot(syntheticLinear) } : {}),
            toolCallCount: sideEffects.length,
            unexpectedCallCount: unexpectedCalls.length,
            unexpectedCalls: structuredClone(unexpectedCalls),
          } as unknown as JsonObject,
          sideEffects: structuredClone(sideEffects),
        };
      },
      async teardown(): Promise<void> {
        await teardown.teardown();
      },
    };
  }
}
