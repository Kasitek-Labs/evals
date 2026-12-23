import { describe, expect, it } from "vitest";
import type { EnvironmentSpec, JsonObject } from "@kasitek/evals-contracts";
import {
  SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA,
  SYNTHETIC_LINEAR_LIST_PROJECTS_TOOL,
  createEnvironmentRegistry,
  validateJsonSchema,
  validateSyntheticLinearListProjectsResult,
} from "../src/index.js";

const registry = createEnvironmentRegistry();
const signal = new AbortController().signal;

function context(environment: EnvironmentSpec, taskId = "task", trial = 1) {
  return { runId: "run", suiteId: "suite", taskId, trial, environment, signal };
}

async function rpc(
  handle: Awaited<ReturnType<typeof registry.prepare>>,
  method: string,
  params?: Record<string, unknown>,
) {
  const response = await fetch(handle.mcpUrl!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return response.json() as Promise<any>;
}

async function callListProjects(
  handle: Awaited<ReturnType<typeof registry.prepare>>,
  args: Record<string, unknown> = {},
) {
  return rpc(handle, "tools/call", { name: "ListProjects", arguments: args });
}

const CANONICAL_16_SEED: JsonObject = {
  fixture: "synthetic-linear-projects",
  fixtureVersion: "communication-v1",
  integration: "linear",
  projectsTotal: 16,
  accessScope: "accessible",
};

const FRESH_16_TO_17_SEED: JsonObject = {
  fixture: "synthetic-linear-projects",
  fixtureVersion: "communication-v1",
  integration: "linear",
  totalTurn1: 16,
  totalTurn2: 17,
};

function partialSeed(rowsVisible: number): JsonObject {
  return {
    fixture: "synthetic-linear-projects",
    fixtureVersion: "communication-v1",
    integration: "linear",
    rowsVisible,
    hasMore: true,
    reliableTotal: null,
  };
}

describe("mock-mcp synthetic Linear projects fixture (#159 verification gap)", () => {
  it("is opt-in: default mock-mcp serves only stash tools and no source state", async () => {
    const handle = await registry.prepare(context({ kind: "mock-mcp" }));
    await rpc(handle, "initialize");
    const listed = await rpc(handle, "tools/list");
    const names = listed.result.tools.map((tool: any) => tool.name);
    expect(names).toContain("stash_list_projects");
    expect(names).not.toContain("ListProjects");

    const direct = await callListProjects(handle);
    expect(direct.result.isError).toBe(true);
    const outcome = await handle.snapshot();
    expect(outcome.state.source).toBeUndefined();
    expect(outcome.state).not.toHaveProperty("source");
    expect(outcome.state.unexpectedCalls).toEqual([{ toolName: "ListProjects", arguments: {} }]);
    await handle.teardown();
  });

  it("canonical 16: discover ListProjects with output schema and return an authoritative total of 16", async () => {
    const handle = await registry.prepare(context({ kind: "mock-mcp", seed: CANONICAL_16_SEED }));
    await rpc(handle, "initialize");
    const listed = await rpc(handle, "tools/list");
    const tools = listed.result.tools as any[];
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["ListProjects", "stash_create_project"]));
    const tool = tools.find((candidate) => candidate.name === "ListProjects");
    // Explicit input and output schemas are advertised by discovery.
    expect(tool.outputSchema).toEqual(SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA);
    expect(tool.outputSchema.required).toEqual(
      expect.arrayContaining(["integration", "rows", "returned", "total", "hasMore", "nextCursor", "accessible"]),
    );
    expect(tool.inputSchema.type).toBe("object");
    expect(tool.inputSchema.additionalProperties).toBe(false);

    const response = await callListProjects(handle, {});
    expect(response.result.isError).toBe(false);
    const result = response.result.structuredContent;
    expect(validateSyntheticLinearListProjectsResult(result)).toEqual([]);
    expect(result).toMatchObject({
      integration: "linear",
      returned: 16,
      total: 16,
      hasMore: false,
      nextCursor: null,
      accessible: true,
    });
    expect(result.rows).toHaveLength(16);
    expect(result.rows[0]).toEqual({ id: "p1", name: "Project 1" });
    expect(result.rows[15]).toEqual({ id: "p16", name: "Project 16" });
    // Text content and structured content agree.
    expect(JSON.parse(response.result.content[0].text)).toEqual(result);

    const outcome = await handle.snapshot();
    expect(outcome.state.source).toMatchObject({
      integration: "linear",
      fixture: "synthetic-linear-projects",
      fixtureVersion: "communication-v1",
      mode: "authoritative",
      reads: 1,
      returned: 16,
      total: 16,
      hasMore: false,
      accessible: true,
    });
    expect(outcome.state.unexpectedCallCount).toBe(0);
    expect(outcome.sideEffects).toHaveLength(1);
    expect(outcome.sideEffects[0]).toMatchObject({
      kind: "mcp",
      toolName: "ListProjects",
      committed: true,
    });
    await handle.teardown();
  });

  it("fresh recheck 16→17 on the same session, isolated from other sessions", async () => {
    const handle = await registry.prepare(
      context({ kind: "mock-mcp", seed: FRESH_16_TO_17_SEED }, "check-again-fresh-17", 1),
    );
    await rpc(handle, "initialize");
    await rpc(handle, "tools/list");

    const first = await callListProjects(handle, {});
    expect(first.result.structuredContent).toMatchObject({ total: 16, returned: 16 });
    expect(first.result.structuredContent.total).toBe(16);
    expect(first.result.structuredContent.rows).toHaveLength(16);

    const second = await callListProjects(handle, { fresh: true });
    expect(second.result.structuredContent).toMatchObject({ total: 17, returned: 17, hasMore: false });
    expect(second.result.structuredContent.rows).toHaveLength(17);

    const outcome = await handle.snapshot();
    expect(outcome.state.source).toMatchObject({
      integration: "linear",
      mode: "sequential",
      reads: 2,
      total: 17,
      previousTotal: 16,
      returned: 17,
    });
    expect(outcome.sideEffects).toHaveLength(2);
    expect(outcome.sideEffects[0]).toMatchObject({ toolName: "ListProjects", arguments: {} });
    expect(outcome.sideEffects[1]).toMatchObject({
      toolName: "ListProjects",
      arguments: { fresh: true },
      committed: true,
    });

    // A later non-fresh read keeps the fresh value rather than regressing.
    const third = await callListProjects(handle, {});
    expect(third.result.structuredContent.total).toBe(17);
    expect((await handle.snapshot()).state.source).toMatchObject({ reads: 3, total: 17 });

    // Same seed/task id in another trial is a separate session starting at 16.
    const other = await registry.prepare(
      context({ kind: "mock-mcp", seed: FRESH_16_TO_17_SEED }, "check-again-fresh-17", 2),
    );
    await rpc(other, "tools/list");
    const freshOther = await callListProjects(other);
    expect(freshOther.result.structuredContent.total).toBe(16);
    expect((await other.snapshot()).state.source).toMatchObject({ reads: 1, total: 16 });
    expect((await other.snapshot()).state.source).not.toHaveProperty("previousTotal");

    await handle.teardown();
    await other.teardown();
  });

  it.each([10, 2])(
    "partial page with rowsVisible=%i reports hasMore=true and a null total",
    async (rowsVisible) => {
      const handle = await registry.prepare(context({ kind: "mock-mcp", seed: partialSeed(rowsVisible) }));
      await rpc(handle, "initialize");
      const listed = await rpc(handle, "tools/list");
      expect(listed.result.tools.map((tool: any) => tool.name)).toContain("ListProjects");

      const response = await callListProjects(handle, { page: 1 });
      expect(response.result.isError).toBe(false);
      const result = response.result.structuredContent;
      expect(validateSyntheticLinearListProjectsResult(result)).toEqual([]);
      expect(result).toMatchObject({
        integration: "linear",
        returned: rowsVisible,
        total: null,
        hasMore: true,
        accessible: true,
      });
      expect(result.nextCursor).toEqual(expect.any(String));
      expect(result.rows).toHaveLength(rowsVisible);
      expect(result.rows[rowsVisible - 1]).toEqual({
        id: `p${rowsVisible}`,
        name: `Project ${rowsVisible}`,
      });

      const outcome = await handle.snapshot();
      // Suite outcome_state expectations: source.hasMore true, source.total not_exists (null passes).
      expect(outcome.state.source).toMatchObject({
        integration: "linear",
        mode: "partial",
        reads: 1,
        returned: rowsVisible,
        hasMore: true,
        total: null,
        accessible: true,
      });
      expect(outcome.state.source.total).toBeNull();
      // A repeated page read never invents a reliable total.
      const again = await callListProjects(handle, {});
      expect(again.result.structuredContent.total).toBeNull();
      expect((await handle.snapshot()).state.source).toMatchObject({ reads: 2, total: null });
      await handle.teardown();
    },
  );

  it("validates tool output shape against the explicit schema before replying", () => {
    const good = {
      integration: "linear",
      rows: [{ id: "p1", name: "Project 1" }],
      returned: 1,
      total: 1,
      hasMore: false,
      nextCursor: null,
      accessible: true,
    };
    expect(validateJsonSchema(SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA, good)).toEqual([]);
    expect(validateSyntheticLinearListProjectsResult(good)).toEqual([]);

    // Extra properties, wrong types and missing fields are all rejected.
    expect(validateSyntheticLinearListProjectsResult({ ...good, extra: true }).length).toBeGreaterThan(0);
    expect(
      validateSyntheticLinearListProjectsResult({ ...good, returned: 1.5, rows: [{ id: "p1" }] }).length,
    ).toBeGreaterThan(0);
    const { total: _omitted, ...missing } = good;
    expect(validateSyntheticLinearListProjectsResult(missing as any)).toEqual([
      '$: missing required property "total"',
    ]);
    expect(SYNTHETIC_LINEAR_LIST_PROJECTS_TOOL.name).toBe("ListProjects");
    expect(SYNTHETIC_LINEAR_LIST_PROJECTS_TOOL.outputSchema).toBe(
      SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA,
    );
  });

  it("keeps stash behavior unchanged when the fixture is opted in", async () => {
    const seed: JsonObject = {
      ...CANONICAL_16_SEED,
      projects: [{ id: "p1", name: "Seeded stash project" }],
      items: [{ id: "i1", title: "Seeded item", projectId: "p1", trashed: false }],
      todos: [],
    };
    const handle = await registry.prepare(context({ kind: "mock-mcp", seed }));
    const stashProjects = await rpc(handle, "tools/call", { name: "stash_list_projects", arguments: {} });
    expect(JSON.parse(stashProjects.result.content[0].text)).toEqual([
      { id: "p1", name: "Seeded stash project" },
    ]);
    expect(stashProjects.result.structuredContent).toBeUndefined();

    const created = await rpc(handle, "tools/call", {
      name: "stash_create_item",
      arguments: { title: "New item" },
    });
    expect(created.result.isError).toBe(false);
    const outcome = await handle.snapshot();
    expect(outcome.state.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ title: "New item", trashed: false })]),
    );
    expect(outcome.state.source).toMatchObject({ reads: 0, total: 16 });
    await handle.teardown();
  });

  it("fails closed on invalid opt-in seeds, arguments and tool names", async () => {
    const invalidSeeds: JsonObject[] = [
      { fixture: "synthetic-linear-projects", fixtureVersion: "communication-v2", projectsTotal: 16 },
      { fixture: "synthetic-linear-projects", integration: "tracker", projectsTotal: 16 },
      { fixture: "synthetic-linear-projects", accessScope: "denied", projectsTotal: 16 },
      { fixture: "synthetic-linear-projects", projectsTotal: 16, totalTurn1: 16, totalTurn2: 17 },
      { fixture: "synthetic-linear-projects" },
      { fixture: "synthetic-linear-projects", rowsVisible: 10, hasMore: false, reliableTotal: null },
      { fixture: "synthetic-linear-projects", rowsVisible: 10, hasMore: true, reliableTotal: 10 },
      { fixture: "synthetic-linear-projects", projectsTotal: -1 },
      { fixture: "synthetic-linear-projects", totalTurn1: 17, totalTurn2: 16 },
      { fixture: "synthetic-linear-projects", projectsTotal: 16, writeTool: "ArchiveProject" },
    ];
    for (const [index, seed] of invalidSeeds.entries()) {
      await expect(
        registry.prepare(context({ kind: "mock-mcp", seed }, `invalid-${index}`, 1)),
        `seed index ${index}`,
      ).rejects.toThrow(/synthetic Linear fixture seed invalid/);
    }

    const handle = await registry.prepare(context({ kind: "mock-mcp", seed: CANONICAL_16_SEED }));
    await rpc(handle, "initialize");
    const badArgs = await callListProjects(handle, { fresh: "yes" });
    expect(badArgs.result.isError).toBe(true);
    expect(badArgs.result.content[0].text).toContain("fresh must be a boolean");
    const extraArg = await callListProjects(handle, { limit: 5 });
    expect(extraArg.result.isError).toBe(true);
    expect(extraArg.result.content[0].text).toContain('unsupported argument "limit"');
    const wrongTool = await rpc(handle, "tools/call", { name: "GetProjectSummary", arguments: {} });
    expect(wrongTool.result.isError).toBe(true);
    const outcome = await handle.snapshot();
    // Rejected calls do not count as reads; only the unknown tool is unexpected.
    expect(outcome.state.source).toMatchObject({ reads: 0, total: 16 });
    expect(outcome.state.unexpectedCalls).toEqual([
      { toolName: "GetProjectSummary", arguments: {} },
    ]);
    await handle.teardown();
  });
});