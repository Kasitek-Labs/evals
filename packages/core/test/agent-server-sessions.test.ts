import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServerClient } from "../src/agent-server.js";

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

describe("AgentServerClient sessions", () => {
  it("creates, patches, messages, reads activity, and decides approvals", async () => {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const stub = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        calls.push({ method: request.method ?? "", url: url.pathname + url.search, body });
        const send = (status: number, value: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(value));
        };
        if (url.pathname === "/v1/sessions" && request.method === "POST") {
          return send(200, { id: "sess-1", sessionId: "sess-1", deploymentId: body.deploymentId, model: body.model ?? null });
        }
        if (url.pathname === "/v1/sessions/sess-1" && request.method === "GET") {
          return send(200, { session: { id: "sess-1", model: "m1" }, messages: [{ id: "msg-1", role: "user", content: "hi" }], latestRun: { id: "run-1", status: "completed" } });
        }
        if (url.pathname === "/v1/sessions/sess-1" && request.method === "PATCH") {
          return send(200, { session: { id: "sess-1", model: body.model ?? null } });
        }
        if (url.pathname === "/v1/sessions/sess-1/messages" && request.method === "POST") {
          return send(200, { runId: "run-2", status: "running", model: body.model ?? null });
        }
        if (url.pathname === "/v1/sessions/sess-1/activity") {
          if (url.searchParams.get("after") !== "ev-1") return send(200, { events: [{ id: "ev-1", type: "context.usage", data: { usageRatio: 0.25 } }] });
          return send(200, { events: [{ id: "ev-2", type: "tool.completed", data: { toolName: "search" } }] });
        }
        if (url.pathname === "/v1/approvals" && request.method === "GET") {
          return send(200, { approvals: [{ id: "ap-1", status: "pending", tool_name: "delete_thing" }] });
        }
        if (url.pathname === "/v1/approvals/ap-1/decision" && request.method === "POST") {
          return send(200, { status: "approved", runId: "run-2" });
        }
        if (url.pathname === "/v1/sessions/sess-1/cancel" && request.method === "POST") {
          return send(200, { sessionId: "sess-1", status: "cancelled" });
        }
        return send(404, { error: { message: "not found" } });
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    servers.push(stub);
    const address = stub.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = new AgentServerClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "test-key" });

    const created = await client.createSession({ deploymentId: "dep-1", model: "model-b" });
    expect(created.id).toBe("sess-1");
    expect(calls[0]?.body).toMatchObject({ deploymentId: "dep-1", model: "model-b" });

    const detail = await client.getSession("sess-1", { limit: 50 });
    expect(detail.latestRun).toMatchObject({ id: "run-1", status: "completed" });

    const patched = await client.patchSession("sess-1", { model: null });
    expect(patched.model).toBeNull();

    const sent = await client.sendSessionMessage("sess-1", { content: "hello", idempotencyKey: "k-1" });
    expect(sent.runId).toBe("run-2");

    const firstPage = await client.sessionActivity("sess-1", { limit: 500 });
    expect(firstPage[0]).toMatchObject({ id: "ev-1", type: "context.usage" });
    const secondPage = await client.sessionActivity("sess-1", { after: "ev-1" });
    expect(secondPage[0]).toMatchObject({ id: "ev-2", type: "tool.completed" });

    const approvals = await client.sessionApprovals("sess-1");
    expect(approvals[0]).toMatchObject({ id: "ap-1", status: "pending" });
    const decision = await client.decideApproval("ap-1", { approved: true });
    expect(decision.status).toBe("approved");

    const cancelled = await client.cancelSession("sess-1");
    expect(cancelled.status).toBe("cancelled");
  });
});
