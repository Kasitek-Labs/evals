import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  validateAtifV2Ndjson,
  type EnvironmentHandle,
  type TargetConfig,
  type TaskSpec,
  type TrialContext,
} from "@kasitek/evals-contracts";
import { HttpJsonTargetAdapter } from "../src/index.js";

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

const fixturePath = join(import.meta.dirname, "fixtures/external/atif-v2-response.json");

async function listenResponse(payloadFor: (body: string) => unknown): Promise<{ baseUrl: string }> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payloadFor(Buffer.concat(chunks).toString("utf8"))));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { baseUrl: `http://127.0.0.1:${address.port}` };
}

function task(): TaskSpec {
  return {
    id: "balance",
    title: "Balance",
    turns: [{ content: "What is the balance for A-1?" }],
    graders: [{ type: "text", op: "contains", value: "42" }],
  };
}

async function context(config: TargetConfig): Promise<TrialContext> {
  const environment: EnvironmentHandle = {
    id: "env",
    provider: "none",
    env: {},
    async snapshot() { return { state: {}, sideEffects: [] }; },
    async teardown() {},
  };
  return {
    runId: "run",
    suite: { schemaVersion: "1.0", id: "suite", title: "Suite", suiteKind: "regression", tasks: [task()] },
    task: task(),
    trial: 1,
    environment,
    target: config,
    signal: new AbortController().signal,
  };
}

describe("external non-Nexus HTTP ATIF v2 import", () => {
  it("validates and imports structured ATIF v2 evidence from a plain HTTP target response", async () => {
    const payload = JSON.parse(await readFile(fixturePath, "utf8"));
    const { baseUrl } = await listenResponse(() => payload);
    const config: TargetConfig = {
      id: "external-http",
      title: "External non-Nexus HTTP agent",
      adapter: "http-json",
      baseUrl,
      request: { method: "POST", path: "/run" },
    };
    const execution = await new HttpJsonTargetAdapter(config).runTrial(task(), await context(config));
    expect(execution.status).toBe("completed");
    expect(execution.finalOutput).toBe("Balance is 42");
    expect(execution.toolCalls).toHaveLength(1);
    expect(execution.metrics).toMatchObject({
      modelCalls: 1,
      toolCalls: 1,
      inputTokens: 30,
      outputTokens: 10,
      totalTokens: 40,
      cacheReadTokens: 5,
      costUsd: 0.005,
      costSource: "reported",
    });
    expect(execution.atifV2).toMatchObject({
      source: "native",
      captureMode: "response",
      producer: "external-non-nexus-agent@1.0.0",
      coverage: {
        trajectory: "reported",
        events: "reported",
        model_calls: "reported",
        tools: "reported",
        tokens: "reported",
        cost: "reported",
      },
    });
    expect(execution.atifV2?.runs).toHaveLength(1);
    expect(execution.atifV2?.runs[0]?.runId).toBe("ext-run-1");
    expect(execution.atifV2?.runs[0]?.documents.map((document) => document.format)).toEqual([
      "trajectories",
      "events",
    ]);
    for (const document of execution.atifV2?.runs[0]?.documents ?? []) {
      const validation = validateAtifV2Ndjson(document.ndjson);
      expect(validation.valid, JSON.stringify(validation.issues.slice(0, 5))).toBe(true);
    }
    // The legacy ATIF v1.8 projection remains available for existing readers.
    expect(execution.trajectory?.schema_version).toBe("ATIF-v1.8");
  });

  it("uses validated evidence over conflicting endpoint metrics claims and records the disagreement", async () => {
    const payload = JSON.parse(await readFile(fixturePath, "utf8"));
    payload.metrics = { modelCalls: 5, inputTokens: 999, outputTokens: 1, costUsd: 0.5 };
    const { baseUrl } = await listenResponse(() => payload);
    const config: TargetConfig = {
      id: "external-http-mismatch",
      title: "External mismatch",
      adapter: "http-json",
      baseUrl,
      request: { method: "POST", path: "/run" },
    };
    const execution = await new HttpJsonTargetAdapter(config).runTrial(task(), await context(config));
    expect(execution.metrics.modelCalls).toBe(1);
    expect(execution.metrics.inputTokens).toBe(30);
    expect(execution.metrics.outputTokens).toBe(10);
    expect(execution.metrics.costUsd).toBe(0.005);
    expect(execution.atifV2?.warnings.some((warning) => /disagrees with validated ATIF v2 evidence/.test(warning))).toBe(true);
    expect(execution.atifV2?.losses?.some((loss) => /metric disagreement/.test(loss))).toBe(true);
  });

  it("reports malformed/missing telemetry explicitly while keeping plain HTTP grading functional", async () => {
    const payload = JSON.parse(await readFile(fixturePath, "utf8"));
    payload.atifV2.runs[0].documents[0].ndjson = [
      JSON.stringify({ type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" } }),
      JSON.stringify({ type: "step", trajectory_id: "x", step: { step_id: 1, source: "agent", extra: true } }),
    ].join("\n");
    const { baseUrl } = await listenResponse(() => payload);
    const config: TargetConfig = {
      id: "external-http-invalid",
      title: "External invalid",
      adapter: "http-json",
      baseUrl,
      request: { method: "POST", path: "/run" },
    };
    const execution = await new HttpJsonTargetAdapter(config).runTrial(task(), await context(config));
    expect(execution.status).toBe("completed");
    expect(execution.finalOutput).toBe("Balance is 42");
    // Accepted native events remain attributed while the rejected trajectory
    // document is surfaced through coverage/losses (no silent synthesis).
    expect(execution.atifV2?.source).toBe("native");
    expect(execution.atifV2?.coverage.trajectory).toBe("partial");
    expect(execution.atifV2?.coverage.events).toBe("reported");
    expect(execution.atifV2?.warnings.some((warning) => /trajectories ATIF v2 document rejected/.test(warning))).toBe(true);
    expect(execution.atifV2?.losses?.some((loss) => /trajectory ATIF v2 document/.test(loss))).toBe(true);
    // Valid events document remains persisted; invalid trajectory doc is not.
    expect(execution.atifV2?.runs[0]?.documents.map((document) => document.format)).toEqual(["events"]);
  });
});
