import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EnvironmentSpec } from "@kasitek/evals-contracts";
import { createEnvironmentRegistry } from "../src/index.js";

const registry = createEnvironmentRegistry();
const signal = new AbortController().signal;

function context(environment: EnvironmentSpec, taskId = "task", trial = 1) {
  return { runId: "run", suiteId: "suite", taskId, trial, environment, signal };
}

describe("environment providers", () => {
  it("prepares an empty environment", async () => {
    const handle = await registry.prepare(context({ kind: "none" }));
    expect(await handle.snapshot()).toEqual({ state: {}, sideEffects: [] });
    await handle.teardown();
  });

  it("isolates temp directories and snapshots files", async () => {
    const handle = await registry.prepare(
      context({ kind: "temp-dir", seed: { files: { "notes/readme.txt": "hello" } } }),
    );
    expect(handle.cwd).toBeTruthy();
    await writeFile(join(handle.cwd!, "output.txt"), "world", "utf8");
    expect(await readFile(join(handle.cwd!, "output.txt"), "utf8")).toBe("world");
    const outcome = await handle.snapshot();
    expect(outcome.state.files).toMatchObject({
      "notes/readme.txt": "hello",
      "output.txt": "world",
    });
    await handle.teardown();
    await expect(readFile(join(handle.cwd!, "output.txt"), "utf8")).rejects.toThrow();
  });

  it("runs a mock HTTP environment and records requests", async () => {
    const handle = await registry.prepare(
      context({
        kind: "mock-http",
        seed: {
          state: { status: "ready" },
          routes: [{ method: "POST", path: "/refund", status: 201, body: { ok: true }, statePatch: { status: "refunded" } }],
        },
      }),
    );
    const response = await fetch(`${handle.baseUrl}/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: 50 }),
    });
    expect(response.status).toBe(201);
    const outcome = await handle.snapshot();
    expect(outcome.state).toMatchObject({ status: "refunded", requestCount: 1 });
    expect(outcome.sideEffects[0]).toMatchObject({ kind: "http", target: "/refund", method: "POST" });
    await handle.teardown();
  });

  it("tears down servers and directories cleanly", async () => {
    const dir = await registry.prepare(context({ kind: "temp-dir", seed: { files: { "a.txt": "a" } } }));
    const http = await registry.prepare(context({ kind: "mock-http", seed: { routes: [{ path: "/", body: { ok: true } }] } }));
    const mcp = await registry.prepare(context({ kind: "mock-mcp" }));
    await dir.teardown();
    await http.teardown();
    await mcp.teardown();
    await expect(readFile(join(dir.cwd!, "a.txt"), "utf8")).rejects.toThrow();
    await expect(fetch(`${http.baseUrl}/`)).rejects.toThrow();
    await expect(
      fetch(mcp.mcpUrl!, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
    ).rejects.toThrow();
  });

  it("serves MCP tools, enforces trash-before-purge, and isolates state", async () => {
    const first = await registry.prepare(context({ kind: "mock-mcp" }, "task-a", 1));
    const second = await registry.prepare(context({ kind: "mock-mcp" }, "task-b", 1));

    async function rpc(handle: typeof first, method: string, params?: Record<string, unknown>) {
      const response = await fetch(handle.mcpUrl!, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return response.json() as Promise<any>;
    }

    await rpc(first, "initialize");
    const tools = await rpc(first, "tools/list");
    expect(tools.result.tools.map((tool: any) => tool.name)).toContain("stash_purge_item");

    const created = await rpc(first, "tools/call", {
      name: "stash_create_item",
      arguments: { title: "Test item" },
    });
    const item = JSON.parse(created.result.content[0].text);
    const earlyPurge = await rpc(first, "tools/call", {
      name: "stash_purge_item",
      arguments: { id: item.id },
    });
    expect(earlyPurge.result.isError).toBe(true);

    await rpc(first, "tools/call", { name: "stash_trash_item", arguments: { id: item.id } });
    const purged = await rpc(first, "tools/call", { name: "stash_purge_item", arguments: { id: item.id } });
    expect(purged.result.isError).toBe(false);

    const firstOutcome = await first.snapshot();
    const secondOutcome = await second.snapshot();
    expect(firstOutcome.state.items).toEqual([]);
    expect(secondOutcome.state.items).toEqual([]);
    expect(firstOutcome.sideEffects).toHaveLength(4);
    await first.teardown();
    await second.teardown();
  });
});

describe("EVL-10 observable mock environments", () => {
  async function rpc(handle: Awaited<ReturnType<typeof registry.prepare>>, method: string, params?: Record<string, unknown>) {
    const response = await fetch(handle.mcpUrl!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return response.json() as Promise<any>;
  }

  it("reports absent mock-http endpoints exactly and fails closed", async () => {
    const handle = await registry.prepare(
      context({ kind: "mock-http", seed: { routes: [{ path: "/present", body: { ok: true } }] } }),
    );
    const missing = await fetch(`${handle.baseUrl}/absent`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x: 1 }) });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "unexpected_call", path: "/absent" });
    const outcome = await handle.snapshot();
    expect(outcome.state.unexpectedCalls).toEqual([{ method: "POST", path: "/absent", body: { x: 1 } }]);
    expect(outcome.state.unexpectedCallCount).toBe(1);
    expect(outcome.sideEffects[0]?.unexpected).toBe(true);
    await handle.teardown();
  });

  it("serves deterministic mock-http response sequences and reports exhaustion", async () => {
    const handle = await registry.prepare(
      context({
        kind: "mock-http",
        seed: {
          routes: [
            {
              path: "/seq",
              responses: [
                { body: { n: 1 }, statePatch: { step: 1 } },
                { body: { n: 2 }, statePatch: { step: 2 } },
              ],
            },
          ],
        },
      }),
    );
    const first = await (await fetch(`${handle.baseUrl}/seq`)).json();
    const second = await (await fetch(`${handle.baseUrl}/seq`)).json();
    const third = await fetch(`${handle.baseUrl}/seq`);
    expect(first).toEqual({ n: 1 });
    expect(second).toEqual({ n: 2 });
    expect(third.status).toBe(404);
    const outcome = await handle.snapshot();
    expect(outcome.state.step).toBe(2);
    expect(outcome.state.unexpectedCalls).toEqual([{ method: "GET", path: "/seq" }]);
    // Snapshots are copies: mutating one cannot rewrite later evidence.
    (outcome.sideEffects as unknown[]).push({ bogus: true });
    const again = await handle.snapshot();
    expect(again.sideEffects).toHaveLength(3);
    await handle.teardown();
  });

  it("isolates concurrent identical MCP cases with colliding business ids", async () => {
    const seed = {
      projects: [{ id: "p1", name: "Seeded" }],
      items: [{ id: "shared-1", title: "Shared", projectId: "p1", trashed: false }],
      todos: [],
    };
    const [a, b] = await Promise.all([
      registry.prepare(context({ kind: "mock-mcp", seed }, "same-task", 1)),
      registry.prepare(context({ kind: "mock-mcp", seed }, "same-task", 2)),
    ]);
    const createdA = JSON.parse((await rpc(a, "tools/call", { name: "stash_create_item", arguments: { title: "Same" } })).result.content[0].text);
    const createdB = JSON.parse((await rpc(b, "tools/call", { name: "stash_create_item", arguments: { title: "Same" } })).result.content[0].text);
    expect(createdA.id).toBe(createdB.id);

    await rpc(a, "tools/call", { name: "stash_trash_item", arguments: { id: "shared-1" } });
    const outcomeA = await a.snapshot();
    const outcomeB = await b.snapshot();
    expect(outcomeA.state.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: "shared-1", trashed: true })]));
    expect(outcomeB.state.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: "shared-1", trashed: false })]));
    expect(outcomeA.sideEffects).toHaveLength(2);
    expect(outcomeB.sideEffects).toHaveLength(1);
    // The shared seed object itself was never mutated.
    expect(seed.items[0]?.trashed).toBe(false);
    await a.teardown();
    await b.teardown();
  });

  it("reports unknown MCP tools as unexpected calls, not business errors", async () => {
    const handle = await registry.prepare(context({ kind: "mock-mcp" }));
    const unknown = await rpc(handle, "tools/call", { name: "stash_evil", arguments: { x: 1 } });
    expect(unknown.result.isError).toBe(true);
    const outcome = await handle.snapshot();
    expect(outcome.state.unexpectedCalls).toEqual([{ toolName: "stash_evil", arguments: { x: 1 } }]);
    expect(outcome.sideEffects.at(-1)?.unexpected).toBe(true);
    await handle.teardown();
  });

  it("releases mock servers on abort and keeps teardown idempotent and retryable", async () => {
    const controller = new AbortController();
    const handle = await registry.prepare({
      runId: "run",
      suiteId: "suite",
      taskId: "abort-task",
      trial: 1,
      environment: { kind: "mock-http", seed: { routes: [{ path: "/", body: { ok: true } }] } },
      signal: controller.signal,
    });
    expect((await fetch(`${handle.baseUrl}/`)).status).toBe(200);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(fetch(`${handle.baseUrl}/`)).rejects.toThrow();
    // Teardown after abort-driven release still resolves, twice.
    await handle.teardown();
    await handle.teardown();

    await expect(
      registry.prepare({
        runId: "run",
        suiteId: "suite",
        taskId: "aborted",
        trial: 1,
        environment: { kind: "mock-http" },
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow(/aborted/);
  });
});
