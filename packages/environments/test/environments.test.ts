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
