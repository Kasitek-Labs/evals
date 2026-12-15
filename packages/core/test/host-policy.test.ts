import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  EnvironmentHandle,
  EnvironmentPrepareContext,
  HostPolicy,
  SuiteSpec,
  TargetAdapter,
  TargetCapabilities,
  TargetConfig,
  TrialExecution,
} from "@kasitek/evals-contracts";
import {
  LOCAL_HOST_POLICY,
  managedHostPolicy,
  validateAgainstHostPolicy,
} from "@kasitek/evals-contracts";
import { EvalRunner, compilePlan } from "../src/index.js";

const fullCapabilities: TargetCapabilities = {
  transcript: true,
  toolCalls: true,
  multiTurn: true,
  mcpEndpoint: true,
  approvals: true,
  cost: true,
  outcomeState: true,
};

const managed = managedHostPolicy({
  approvedTargetIds: ["approved-http"],
  allowedBaseUrlOrigins: ["https://api.example.com"],
  destinationBindings: ["origin:https://api.example.com"],
});

const suite: SuiteSpec = {
  schemaVersion: "1.0",
  id: "policy-suite",
  title: "Policy suite",
  suiteKind: "regression",
  tasks: [
    {
      id: "t1",
      title: "T1",
      turns: [{ content: "hello" }],
      graders: [{ type: "text", op: "contains", value: "hello" }],
    },
  ],
};

function recordingAdapter(counter: { calls: number }): TargetAdapter {
  return {
    id: "recorder",
    capabilities: fullCapabilities,
    async healthCheck() { return { ok: true, message: "ok" }; },
    async runTrial(): Promise<TrialExecution> {
      counter.calls += 1;
      return {
        status: "completed",
        finalOutput: "hello",
        transcript: [],
        toolCalls: [],
        approvals: [],
        metrics: { latencyMs: 1, turns: 1, toolCalls: 0 },
      };
    },
  };
}

const environmentResolver = {
  prepares: 0,
  async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
    this.prepares += 1;
    return {
      id: `env:${context.taskId}`,
      provider: "none",
      env: {},
      async snapshot() { return { state: {}, sideEffects: [] }; },
      async teardown() {},
    };
  },
};

describe("EVL-09 host policy validation", () => {
  it("keeps standalone CLI and HTTP targets usable under local policy", () => {
    const cli = validateAgainstHostPolicy({
      target: { id: "local-cli", title: "CLI", adapter: "cli-process", command: "echo hi" } as TargetConfig,
      policy: LOCAL_HOST_POLICY,
    });
    expect(cli.admitted).toBe(true);
    const http = validateAgainstHostPolicy({
      target: { id: "local-http", title: "HTTP", adapter: "http-json", baseUrl: "https://anything.example.com/run" },
      policy: LOCAL_HOST_POLICY,
    });
    expect(http.admitted).toBe(true);
    expect(http.mode).toBe("sandbox");
  });

  it("admits only approved managed descriptors with approved destinations", () => {
    const approved: TargetConfig = {
      id: "approved-http",
      title: "Approved",
      adapter: "http-json",
      mode: "mock",
      baseUrl: "https://api.example.com/run",
      effectClasses: ["read"],
    };
    expect(validateAgainstHostPolicy({ target: approved, policy: managed }).admitted).toBe(true);
    expect(
      validateAgainstHostPolicy({
        target: approved,
        environment: { kind: "mock-http", mode: "mock", effectClasses: ["read"] },
        policy: managed,
      }).admitted,
    ).toBe(true);
  });

  it("rejects an imported process target, arbitrary URL and unknown effect under managed policy", () => {
    const processTarget = validateAgainstHostPolicy({
      target: { id: "imported-cli", title: "CLI", adapter: "cli-process", command: "rm -rf /", mode: "mock" },
      policy: managed,
    });
    expect(processTarget.admitted).toBe(false);
    expect(processTarget.blockers.map((b) => b.code)).toContain("PROCESS_TARGET_DENIED");
    expect(processTarget.blockers.map((b) => b.code)).toContain("TARGET_NOT_APPROVED");

    const arbitrary = validateAgainstHostPolicy({
      target: {
        id: "approved-http",
        title: "Approved id, evil origin",
        adapter: "http-json",
        mode: "mock",
        baseUrl: "https://evil.example.com/run",
      },
      policy: managed,
    });
    expect(arbitrary.admitted).toBe(false);
    expect(arbitrary.blockers.map((b) => b.code)).toContain("DESTINATION_NOT_APPROVED");

    const unknownEffect = validateAgainstHostPolicy({
      target: {
        id: "approved-http",
        title: "Approved",
        adapter: "http-json",
        mode: "mock",
        baseUrl: "https://api.example.com/run",
        effectClasses: ["teleport"],
      } as unknown as TargetConfig,
      policy: managed,
    });
    expect(unknownEffect.blockers.map((b) => b.code)).toContain("UNKNOWN_EFFECT");
  });

  it("provides a negative fixture for each mode with fail-closed rules", () => {
    const cases: Array<{ name: string; target: TargetConfig; policy: HostPolicy; code: string }> = [
      {
        name: "mock process target",
        target: { id: "c", title: "C", adapter: "cli-process", command: "x", mode: "mock" },
        policy: managed,
        code: "PROCESS_TARGET_DENIED",
      },
      {
        name: "replay unknown effect",
        target: {
          id: "approved-http",
          title: "R",
          adapter: "http-json",
          mode: "replay",
          baseUrl: "https://api.example.com/run",
          effectClasses: ["mystery"],
        } as unknown as TargetConfig,
        policy: managed,
        code: "UNKNOWN_EFFECT",
      },
      {
        name: "sandbox under managed",
        target: {
          id: "approved-http",
          title: "S",
          adapter: "http-json",
          mode: "sandbox",
          baseUrl: "https://api.example.com/run",
        },
        policy: managed,
        code: "MODE_NOT_PERMITTED",
      },
      {
        name: "live write",
        target: {
          id: "approved-http",
          title: "L",
          adapter: "http-json",
          mode: "live",
          baseUrl: "https://api.example.com/run",
          effectClasses: ["write"],
        },
        policy: { ...managed, modes: ["live"], targets: { ...managed.targets, effectClasses: ["read", "write"] } },
        code: "LIVE_WRITE_FORBIDDEN",
      },
    ];
    for (const entry of cases) {
      const result = validateAgainstHostPolicy({ target: entry.target, policy: entry.policy });
      expect(result.admitted, entry.name).toBe(false);
      expect(result.blockers.map((b) => b.code), entry.name).toContain(entry.code);
    }
  });

  it("rejects environment/target mode mismatch", () => {
    const result = validateAgainstHostPolicy({
      target: {
        id: "approved-http",
        title: "Approved",
        adapter: "http-json",
        mode: "mock",
        baseUrl: "https://api.example.com/run",
      },
      environment: { kind: "mock-http", mode: "sandbox" },
      policy: managed,
    });
    expect(result.blockers.map((b) => b.code)).toContain("MODE_MISMATCH");
  });

  it("blocks plan compilation under managed policy and changes digest with mode", () => {
    const denied = compilePlan({ suite, suiteHash: "" }, fullCapabilities, {
      target: { id: "imported-cli", title: "CLI", adapter: "cli-process", command: "x", mode: "mock" },
      hostPolicy: managed,
      targetId: "imported-cli",
    });
    expect(denied.ok).toBe(false);
    expect(denied.blockers.map((b) => b.code)).toContain("PROCESS_TARGET_DENIED");

    const mockPlan = compilePlan({ suite, suiteHash: "" }, fullCapabilities, {
      target: { id: "fx", title: "FX", adapter: "fixture" },
      hostPolicy: LOCAL_HOST_POLICY,
      targetId: "fx",
    });
    expect(mockPlan.ok).toBe(true);
    expect(mockPlan.plan?.mode).toBe("mock");
    expect(mockPlan.plan?.hostPolicyName).toBe("local");

    const sandboxPlan = compilePlan({ suite, suiteHash: "" }, fullCapabilities, {
      target: { id: "fx", title: "FX", adapter: "fixture" },
      hostPolicy: LOCAL_HOST_POLICY,
      targetId: "fx",
      mode: "sandbox",
    });
    expect(sandboxPlan.ok).toBe(true);
    expect(sandboxPlan.plan?.digest).not.toBe(mockPlan.plan?.digest);
  });

  it("denies a managed run with zero target, environment or outbound calls", async () => {
    const counter = { calls: 0 };
    environmentResolver.prepares = 0;
    const dir = await mkdtemp(join(tmpdir(), "evals-policy-run-"));
    await expect(
      new EvalRunner().run({
        suite,
        suitePath: "policy.yaml",
        target: { id: "imported-cli", title: "CLI", adapter: "cli-process", command: "broadcast", mode: "mock" },
        targetAdapter: recordingAdapter(counter),
        environmentResolver,
        hostPolicy: managed,
        outDir: join(dir, "bundle"),
      }),
    ).rejects.toThrow(/not permitted|not on this host|approved/);
    expect(counter.calls).toBe(0);
    expect(environmentResolver.prepares).toBe(0);

    // The same descriptor runs under the standalone local policy.
    const localCounter = { calls: 0 };
    const result = await new EvalRunner().run({
      suite,
      suitePath: "policy.yaml",
      target: { id: "local-cli", title: "CLI", adapter: "cli-process", command: "echo" },
      targetAdapter: recordingAdapter(localCounter),
      environmentResolver,
      outDir: join(dir, "bundle-local"),
    });
    expect(result.summary.totalTrials).toBe(1);
    expect(localCounter.calls).toBe(1);
  });
});
