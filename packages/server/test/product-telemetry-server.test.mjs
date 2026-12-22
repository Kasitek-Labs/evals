import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProductTelemetryClient } from "@kasitek/evals-core";
import { createEvalsServer, startEvalsServer } from "../server.mjs";

const dirs = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop(), { recursive: true, force: true });
});

async function makeStatePath() {
  const dir = await mkdtemp(join(tmpdir(), "evals-telemetry-srv-"));
  dirs.push(dir);
  return join(dir, "telemetry-state.json");
}

describe("evals server product telemetry", () => {
  it("exposes safe status on GET /api/telemetry without leaking statePath, endpoint or installId", async () => {
    const statePath = await makeStatePath();
    const productTelemetry = new ProductTelemetryClient({
      product: "evals-cli",
      version: "0.2.0",
      deployment: "local",
      endpoint: "https://telemetry.kasitek.test/v1/events",
      statePath,
      env: {},
    });
    const server = createEvalsServer({ autoImport: false, productTelemetry });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const response = await fetch(`http://127.0.0.1:${address.port}/api/telemetry`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        ok: true,
        data: {
          enabled: true,
          active: true,
          endpointConfigured: true,
          debug: false,
          docsUrl: "https://docs.kasitek.co.za/platform/telemetry/",
          optOutEnvVars: ["KASITEK_TELEMETRY=0", "DO_NOT_TRACK=1"],
        },
      });
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain(statePath);
      expect(serialized).not.toContain("telemetry.kasitek.test");
      expect(serialized).not.toContain("installId");
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });

  it("emits server.started on startup when configured and sends nothing when opted out", async () => {
    const statePath = await makeStatePath();
    const sent = [];
    const fetchImpl = async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 202 });
    };
    const enabledTelemetry = new ProductTelemetryClient({
      product: "evals-cli",
      version: "0.2.0",
      deployment: "local",
      endpoint: "https://telemetry.kasitek.test/v1/events",
      statePath,
      env: {},
      fetchImpl,
      logger: () => undefined,
    });
    const server = await startEvalsServer({ port: 0, autoImport: false, productTelemetry: enabledTelemetry });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(sent.some((event) => event.event === "server.started")).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
    }

    const disabledSent = [];
    const disabledTelemetry = new ProductTelemetryClient({
      product: "evals-cli",
      version: "0.2.0",
      deployment: "local",
      endpoint: "https://telemetry.kasitek.test/v1/events",
      statePath,
      env: { KASITEK_TELEMETRY: "0" },
      fetchImpl: async (_url, init) => {
        disabledSent.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status: 202 });
      },
      logger: () => undefined,
    });
    const server2 = await startEvalsServer({ port: 0, autoImport: false, productTelemetry: disabledTelemetry });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(disabledSent).toHaveLength(0);
    } finally {
      await new Promise((resolve) => server2.close(() => resolve()));
    }
  });
});
