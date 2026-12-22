import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  sanitizeTelemetryError,
  sanitizeTelemetryEvent,
  sanitizeTelemetryProperties,
  telemetryNoticeText,
} from "@kasitek/evals-contracts";
import {
  ProductTelemetryClient,
  defaultProductTelemetryStatePath,
  resolveProductTelemetryConfig,
  type ProductTelemetryClientOptions,
} from "../src/product-telemetry.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kasitek-telemetry-"));
  dirs.push(dir);
  return join(dir, "telemetry-state.json");
}

const validInstallId = "11111111-1111-4111-8111-111111111111";

describe("anonymous product telemetry contract", () => {
  it("keeps only allowlisted fields and coarse properties", () => {
    const event = sanitizeTelemetryEvent({
      schemaVersion: "1",
      event: "eval.run.completed",
      installId: validInstallId,
      product: "evals-cli",
      version: "0.2.0",
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0", hostname: "private-host" },
      deployment: "local",
      properties: {
        adapter: "nexus",
        trialCountBucket: "1-5",
        success: true,
        command: "run",
        prompt: "customer prompt must never leave",
        output: "secret output",
        email: "owner@example.com",
        filePath: "/home/user/private",
        apiKey: "sk-secret",
        badEnum: "nope",
      },
      prompt: "top-level PII",
      workspaceId: "workspace-1",
    });
    expect(event).toEqual({
      schemaVersion: "1",
      event: "eval.run.completed",
      installId: validInstallId,
      product: "evals-cli",
      version: "0.2.0",
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0" },
      deployment: "local",
      properties: { adapter: "nexus", trialCountBucket: "1-5", success: true, command: "run" },
    });
    expect(JSON.stringify(event)).not.toContain("customer prompt");
    expect(JSON.stringify(event)).not.toContain("private-host");
    expect(sanitizeTelemetryProperties({ prompt: "x", adapter: "codex", success: false })).toEqual({
      adapter: "codex",
      success: false,
    });
  });

  it("rejects invalid event names, products, deployments and install IDs", () => {
    const base = {
      event: "server.started",
      installId: validInstallId,
      product: "agent-server",
      version: "0.1.0",
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0" },
      deployment: "self-hosted",
      properties: {},
    };
    expect(sanitizeTelemetryEvent({ ...base, event: "Customer Event" })).toBeNull();
    expect(sanitizeTelemetryEvent({ ...base, product: "unknown-product" })).toBeNull();
    expect(sanitizeTelemetryEvent({ ...base, deployment: "production" })).toBeNull();
    expect(sanitizeTelemetryEvent({ ...base, installId: "not-a-uuid" })).toBeNull();
    expect(sanitizeTelemetryEvent({ ...base, version: "not semver!" })?.version).toBe("unknown");
  });

  it("defaults runtime and version safely and uses the requested product in the notice", () => {
    const event = sanitizeTelemetryEvent(
      { event: "cli.command", installId: validInstallId, properties: { command: "run" } },
      { product: "evals-cli", deployment: "local", version: "0.2.0", runtime: { os: "testos", arch: "testarch", nodeVersion: "v24" } },
    );
    expect(event).toMatchObject({
      product: "evals-cli",
      deployment: "local",
      version: "0.2.0",
      runtime: { os: "testos", arch: "testarch", nodeVersion: "v24" },
    });
    const notice = telemetryNoticeText("evals-cli");
    expect(notice).toContain("evals-cli");
    expect(notice).toContain("KASITEK_TELEMETRY=0");
    expect(notice).toContain("DO_NOT_TRACK=1");
    expect(notice).not.toContain("workspace-1");
  });

  it("accepts allowlisted feature flags, buckets, and exact token/cost totals while rejecting invalid numbers", () => {
    const props = sanitizeTelemetryProperties({
      modelFamily: "claude-4",
      durationBucket: "5-30s",
      verdict: "passing",
      errorStage: "adapter",
      ciProvider: "github-actions",
      caseCountBucket: "6-20",
      repeatCountBucket: "2-3",
      usesMcp: true,
      usesApprovals: false,
      usesAtifV2: true,
      usesOtlp: true,
      usesGates: true,
      usesPrivateRunner: false,
      usesStreaming: true,
      inputTokens: 1234.4,
      outputTokens: 567,
      totalTokens: 1801,
      costUsd: 0.012345678,
    });
    expect(props).toEqual({
      modelFamily: "claude-4",
      durationBucket: "5-30s",
      verdict: "passing",
      errorStage: "adapter",
      ciProvider: "github-actions",
      caseCountBucket: "6-20",
      repeatCountBucket: "2-3",
      usesMcp: true,
      usesApprovals: false,
      usesAtifV2: true,
      usesOtlp: true,
      usesGates: true,
      usesPrivateRunner: false,
      usesStreaming: true,
      inputTokens: 1234,
      outputTokens: 567,
      totalTokens: 1801,
      costUsd: 0.012346,
    });

    const invalid = sanitizeTelemetryProperties({
      inputTokens: -5,
      outputTokens: Number.NaN,
      totalTokens: Number.POSITIVE_INFINITY,
      costUsd: -0.01,
      modelFamily: "ft:private-customer-model",
    });
    expect(invalid).toEqual({});
  });

  it("scrubs secrets, URLs, emails, IPs, and local paths from error messages and stack traces", () => {
    const err = new TypeError(
      "Request to https://user:pass@internal.acme.local:8443/v1/run?token=xyz failed with Bearer abc.def.ghi, key sk-proj-1234567890abcdef, api_key=mysecret123, email ops@acme.com, ip 10.24.0.8 at /Users/alice/private-repo/secret.ts",
    );
    err.stack = [
      `TypeError: ${err.message}`,
      "    at runAdapter (file:///home/enoch/aworkspace/kasitek-labs/evals/packages/core/src/runner.ts:42:10)",
      "    at execute (C:\\Users\\alice\\secret-client\\index.ts:18:5)",
      "    at Object.<anonymous> (/Users/alice/private-app/main.ts:9:1)",
    ].join("\n");

    const extracted = sanitizeTelemetryError(err);
    expect(extracted.errorName).toBe("TypeError");
    expect(extracted.errorMessage).toBeDefined();
    expect(extracted.errorStack).toBeDefined();

    const serialized = JSON.stringify(extracted);
    expect(serialized).not.toContain("internal.acme.local");
    expect(serialized).not.toContain("user:pass");
    expect(serialized).not.toContain("abc.def.ghi");
    expect(serialized).not.toContain("sk-proj-1234567890abcdef");
    expect(serialized).not.toContain("mysecret123");
    expect(serialized).not.toContain("ops@acme.com");
    expect(serialized).not.toContain("10.24.0.8");
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("/home/enoch");
    expect(serialized).not.toContain("C:\\\\Users\\\\alice");
    expect(extracted.errorStack).toContain("packages/core/src/runner.ts:42:10");
    expect(extracted.errorStack).toContain("<path>/index.ts:18:5");
    expect(extracted.errorStack).toContain("<path>/main.ts:9:1");
  });
});

describe("opt-out telemetry client", () => {
  function client(statePath: string, overrides: Partial<ProductTelemetryClientOptions> = {}) {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("{}", { status: 202, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const instance = new ProductTelemetryClient({
      product: "evals-cli",
      version: "0.2.0",
      deployment: "local",
      endpoint: "https://telemetry.kasitek.test/v1/events",
      statePath,
      fetchImpl,
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0" },
      ...overrides,
    });
    return { instance, sent };
  }

  it("honors env, DO_NOT_TRACK, CI and local config opt-outs without network calls", async () => {
    expect(
      resolveProductTelemetryConfig({
        env: { DO_NOT_TRACK: "1", KASITEK_TELEMETRY: "1" },
        endpoint: "https://telemetry.example/v1/events",
      }),
    ).toMatchObject({ enabled: false, reason: "do_not_track" });
    expect(
      resolveProductTelemetryConfig({ env: { KASITEK_TELEMETRY: "false" }, endpoint: "https://telemetry.example" }),
    ).toMatchObject({ enabled: false, reason: "env_disabled" });
    expect(
      resolveProductTelemetryConfig({ env: { CI: "true" }, endpoint: "https://telemetry.example" }),
    ).toMatchObject({ enabled: false, reason: "ci" });
    expect(
      resolveProductTelemetryConfig({
        env: { CI: "true", KASITEK_TELEMETRY_ALLOW_CI: "1" },
        endpoint: "https://telemetry.example",
      }),
    ).toMatchObject({ enabled: true });
    expect(
      resolveProductTelemetryConfig({ env: {}, endpoint: "https://telemetry.example", config: { telemetry: false } }),
    ).toMatchObject({ enabled: false, reason: "config_disabled" });
    expect(
      resolveProductTelemetryConfig({
        env: { KASITEK_TELEMETRY: "1" },
        endpoint: "https://telemetry.example",
        config: { telemetry: false },
      }),
    ).toMatchObject({ enabled: true });

    const statePath = await stateDir();
    await writeFile(statePath, JSON.stringify({ telemetry: false }), "utf8");
    const disabled = client(statePath, { env: {} });
    expect(await disabled.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(disabled.sent).toHaveLength(0);

    const envDisabled = client(statePath, { env: { KASITEK_TELEMETRY: "0" } });
    expect(await envDisabled.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(envDisabled.sent).toHaveLength(0);

    const dnt = client(statePath, { env: { DO_NOT_TRACK: "1", KASITEK_TELEMETRY: "1" } });
    expect(await dnt.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(dnt.sent).toHaveLength(0);

    const ci = client(statePath, { env: { CI: "true" } });
    expect(await ci.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(ci.sent).toHaveLength(0);
  });

  it("does nothing while no ingestion endpoint is configured", async () => {
    const statePath = await stateDir();
    const { instance, sent } = client(statePath, { endpoint: undefined, env: {} });
    expect(await instance.status()).toMatchObject({ enabled: false, endpoint: null });
    expect(await instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("sends sanitized payloads, persists an anonymous install ID and sends only allowlisted properties", async () => {
    const statePath = await stateDir();
    const first = client(statePath, { env: {} });
    expect(
      await first.instance.emit("eval.run.completed", {
        adapter: "nexus",
        trialCountBucket: "1-5",
        success: true,
        prompt: "never sent",
        workspaceName: "private-workspace",
        email: "person@example.com",
        filePath: "/tmp/private",
      } as never),
    ).toBe(true);
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]!.url).toBe("https://telemetry.kasitek.test/v1/events");
    const payload = first.sent[0]!.body;
    expect(payload).toMatchObject({
      schemaVersion: "1",
      event: "eval.run.completed",
      product: "evals-cli",
      version: "0.2.0",
      runtime: { os: "linux", arch: "x64", nodeVersion: "v24.0.0" },
      deployment: "local",
      properties: { adapter: "nexus", trialCountBucket: "1-5", success: true },
    });
    expect(payload.installId).toMatch(/^[0-9a-f-]{36}$/);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("never sent");
    expect(serialized).not.toContain("private-workspace");
    expect(serialized).not.toContain("person@example.com");
    expect(serialized).not.toContain("/tmp/private");
    const stored = JSON.parse(await readFile(statePath, "utf8")) as { installId: string };
    expect(stored.installId).toBe(payload.installId);

    const second = client(statePath, { env: {} });
    expect(await second.instance.emit("cli.command", { command: "serve" })).toBe(true);
    expect(second.sent[0]!.body.installId).toBe(payload.installId);
  });

  it("supports debug mode without sending any network request", async () => {
    const statePath = await stateDir();
    const logs: string[] = [];
    const debug = client(statePath, {
      endpoint: undefined,
      env: { KASITEK_TELEMETRY_DEBUG: "1" },
      debugLogger: (line) => logs.push(line),
    });
    expect(await debug.instance.emit("server.started", { db: "postgres", adapter: "nexus" })).toBe(true);
    expect(debug.sent).toHaveLength(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("[kasitek-telemetry]");
    const logged = JSON.parse(logs[0]!.replace("[kasitek-telemetry] ", "")) as Record<string, unknown>;
    expect(logged.event).toBe("server.started");
    expect(logged.installId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("never throws or blocks when the network fails, returns an error or hangs", async () => {
    const statePath = await stateDir();
    const throwClient = client(statePath, {
      env: {},
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    expect(await throwClient.instance.emit("cli.command", { command: "run" })).toBe(false);

    const errorClient = client(statePath, {
      env: {},
      fetchImpl: (async () => new Response("denied", { status: 503 })) as unknown as typeof fetch,
    });
    expect(await errorClient.instance.emit("cli.command", { command: "run" })).toBe(false);

    const hanging = client(statePath, {
      env: {},
      timeoutMs: 60,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        })) as unknown as typeof fetch,
    });
    const started = Date.now();
    expect(await hanging.instance.emit("cli.command", { command: "run" })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("prints the first-run notice once and honors opt-out", async () => {
    const statePath = await stateDir();
    const logs: string[] = [];
    const first = client(statePath, { env: {}, logger: (line) => logs.push(line) });
    expect(await first.instance.maybePrintNotice()).toBe(true);
    const notice = logs[0]!;
    expect(notice).toContain("KASITEK_TELEMETRY=0");
    expect(notice).toContain("DO_NOT_TRACK=1");
    expect(notice).toContain("docs/product-telemetry.md");
    expect(await first.instance.maybePrintNotice()).toBe(false);
    expect(logs).toHaveLength(1);
    const stored = JSON.parse(await readFile(statePath, "utf8")) as { noticeShown?: boolean };
    expect(stored.noticeShown).toBe(true);

    const disabledPath = await stateDir();
    const disabledLogs: string[] = [];
    const disabled = client(disabledPath, { env: { DO_NOT_TRACK: "1" }, logger: (line) => disabledLogs.push(line) });
    expect(await disabled.instance.maybePrintNotice()).toBe(false);
    expect(disabledLogs).toHaveLength(0);
  });

  it("derives a product-scoped state path when none is provided", () => {
    expect(defaultProductTelemetryStatePath({ KASITEK_TELEMETRY_STATE_PATH: "/explicit/state.json" })).toBe("/explicit/state.json");
    expect(
      defaultProductTelemetryStatePath({ HOME: "/home/test", XDG_STATE_HOME: "/state" }),
    ).toContain("kasitek");
  });
});
