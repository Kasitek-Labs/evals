import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const logs: string[] = [];
const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

afterEach(() => {
  logs.length = 0;
});

void logSpy;
void errorSpy;

function jsonLogs(): any {
  const line = [...logs].reverse().find((entry) => entry.trim().startsWith("{"));
  return line ? JSON.parse(line) : undefined;
}

const catalogPath = fileURLToPath(
  new URL("../../../suites/qualification/hosting-qualification.yaml", import.meta.url),
);
const FIXED_NOW = "2026-12-16T12:00:00.000Z";
const CHECK_IDS = [
  "first-run-time",
  "second-agent-creation",
  "verified-domain-write",
  "grant-isolation",
  "denial",
  "rollback-guard",
  "crash-fixture",
  "console-mirror",
];

function observation(kind: "community-self-hosted" | "hosted", overrides: Record<string, unknown> = {}) {
  return {
    targetId: kind === "hosted" ? "hosted-pilot" : "community-local",
    deploymentKind: kind,
    status: "passed",
    checks: CHECK_IDS.map((id) => ({ id, status: "passed" })),
    metrics: {
      timeToFirstRunMs: 120_000,
      secondAgentCreationMs: 45_000,
      latency: { p50Ms: 800, p95Ms: 1_500, samples: 12 },
      cost: { runCostUsd: 0.01, usageCostUsd: 0.02, reservationSettledUsd: 0.01 },
      grantIsolation: {
        supportWriteDenied: true,
        supportProviderWrites: 0,
        crossTenantDenied: true,
        builderWriteDenied: true,
      },
      verifiedDomainWrites: { committedJobs: 1, idempotencyKeys: 1, providerReceipts: 1 },
    },
    revisions: { agents: "a1", console: "c1", evals: "e1" },
    modeMatrix: {
      hostingKind: kind,
      executionModes: { inline: "tested" },
      evaluationModes: { mock: "tested" },
      uiEnabled: true,
      workerMode: "inline",
    },
    ...overrides,
  };
}

async function writeObservation(dir: string, name: string, value: unknown): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(value, null, 2), "utf8");
  return path;
}

describe("evals qualify hosting report CLI (AGT-54)", () => {
  it("computes a passing report, prints JSON, writes report + summary, and exits 0 in gate mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-qualify-cli-"));
    const community = await writeObservation(dir, "community.json", observation("community-self-hosted"));
    const hosted = await writeObservation(dir, "hosted.json", observation("hosted"));
    const out = join(dir, "out");
    const code = await main([
      "qualify", "hosting", "report",
      "--observations", community,
      "--observations", hosted,
      "--catalog", catalogPath,
      "--out", out,
      "--now", FIXED_NOW,
      "--json",
      "--gate",
    ]);
    expect(code).toBe(0);
    const payload = jsonLogs();
    expect(payload.ok).toBe(true);
    expect(payload.data.schemaVersion).toBe("1.0");
    expect(payload.data.generatedAt).toBe(FIXED_NOW);
    expect(payload.data.targets["community-self-hosted"].status).toBe("passed");
    expect(payload.data.targets.hosted.status).toBe("passed");
    expect(payload.data.rolloutGate).toEqual({
      allowed: true,
      parityClaim: "allowed",
      failingDeployments: [],
      blockers: [],
    });
    const written = JSON.parse(await readFile(join(out, "report.json"), "utf8"));
    expect(written).toEqual(payload.data);
    const summary = await readFile(join(out, "summary.md"), "utf8");
    expect(summary).toContain("# Hosting qualification report");
    expect(summary).toContain("| hosted | hosted-pilot | passed | QUALIFIED | 0 |");
  });

  it("blocks the parity claim when hosted access is missing but keeps evidence mode green", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-qualify-missing-"));
    const community = await writeObservation(dir, "community.json", observation("community-self-hosted"));

    expect(await main([
      "qualify", "hosting", "report",
      "--observations", community,
      "--catalog", catalogPath,
      "--now", FIXED_NOW,
      "--json",
      "--gate",
    ])).toBe(1);
    const gated = jsonLogs();
    expect(gated.ok).toBe(false);
    expect(gated.data.targets.hosted).toMatchObject({
      status: "untested",
      reasonCode: "HOSTED_ACCESS_UNAVAILABLE",
    });
    expect(gated.data.rolloutGate).toMatchObject({
      allowed: false,
      parityClaim: "blocked",
      failingDeployments: ["hosted"],
    });

    logs.length = 0;
    expect(await main([
      "qualify", "hosting", "report",
      "--observations", community,
      "--catalog", catalogPath,
      "--now", FIXED_NOW,
      "--json",
    ])).toBe(0);
    expect(jsonLogs().ok).toBe(true);
    expect(jsonLogs().data.rolloutGate.allowed).toBe(false);

    logs.length = 0;
    expect(await main([
      "qualify", "hosting", "report",
      "--observations", community,
      "--catalog", catalogPath,
      "--now", FIXED_NOW,
    ])).toBe(0);
    expect(logs.join("\n")).toContain("parityClaim: blocked");
    expect(logs.join("\n")).toContain("HOSTED_ACCESS_UNAVAILABLE");
  });

  it("returns nonzero evidence mode for an executed failing target", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-qualify-failed-"));
    const community = await writeObservation(dir, "community.json", observation("community-self-hosted"));
    const hosted = await writeObservation(dir, "hosted.json", observation("hosted", {
      targetId: "hosted-broken",
      checks: CHECK_IDS.map((id) => ({ id, status: id === "denial" ? "failed" : "passed" })),
    }));
    const out = join(dir, "out");
    expect(await main([
      "qualify", "hosting", "report",
      "--observations", community,
      "--observations", hosted,
      "--catalog", catalogPath,
      "--out", out,
      "--now", FIXED_NOW,
      "--json",
    ])).toBe(1);
    const payload = jsonLogs();
    expect(payload.ok).toBe(false);
    expect(payload.data.targets.hosted).toMatchObject({
      status: "failed",
      reasonCode: "CHECK_FAILED",
    });
    expect(payload.data.rolloutGate.failingDeployments).toEqual(["hosted-broken"]);
    expect(payload.data.rolloutGate.blockers.join("\n")).toContain("[hosted-broken] CHECK_FAILED");
    expect(JSON.parse(await readFile(join(out, "report.json"), "utf8")).rolloutGate.allowed).toBe(false);
    expect(await readFile(join(out, "summary.md"), "utf8")).toContain("hosted-broken");
  });

  it("accepts an observations file containing an array and honors --required-target", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-qualify-array-"));
    const combined = await writeObservation(dir, "observations.json", [
      observation("community-self-hosted"),
      observation("hosted"),
    ]);
    // Also verify a single --observations flag can be followed by multiple files.
    const second = await writeObservation(dir, "second.json", observation("hosted"));
    logs.length = 0;
    expect(await main([
      "qualify", "hosting", "report",
      "--observations", await writeObservation(dir, "first.json", observation("community-self-hosted")), second,
      "--catalog", catalogPath,
      "--now", FIXED_NOW,
      "--json",
      "--gate",
    ])).toBe(0);
    expect(jsonLogs().data.targets.hosted.status).toBe("passed");
    expect(await main([
      "qualify", "hosting", "report",
      "--observations", combined,
      "--catalog", catalogPath,
      "--required-target", "community-self-hosted",
      "--now", FIXED_NOW,
      "--json",
      "--gate",
    ])).toBe(0);
    const payload = jsonLogs();
    expect(payload.data.rolloutGate.allowed).toBe(true);
    expect(payload.data.targets.hosted.status).toBe("passed");
  });

  it("rejects malformed invocations, catalogs and observation files with exit 2", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-qualify-errors-"));
    const good = await writeObservation(dir, "good.json", observation("community-self-hosted"));
    await expect(main(["qualify", "hosting", "report", "--catalog", catalogPath])).rejects.toThrow(/at least one --observations/);
    await expect(main(["qualify", "hosting", "unknown"])).rejects.toThrow(/unknown qualify command/);
    await expect(main([
      "qualify", "hosting", "report",
      "--observations", good,
      "--catalog", catalogPath,
      "--required-target", "cloud",
    ])).rejects.toThrow(/invalid --required-target/);
    await expect(main([
      "qualify", "hosting", "report",
      "--observations", join(dir, "missing.json"),
      "--catalog", catalogPath,
    ])).rejects.toThrow(/not found/);
    const badCatalog = join(dir, "bad-catalog.yaml");
    await writeFile(badCatalog, "schemaVersion: \"9.9\"\ncatalogVersion: bad\n", "utf8");
    await expect(main([
      "qualify", "hosting", "report",
      "--observations", good,
      "--catalog", badCatalog,
    ])).rejects.toThrow(/schemaVersion/);
    const badObservation = join(dir, "bad-observation.json");
    await writeFile(badObservation, JSON.stringify({ targetId: "x", deploymentKind: "cloud", checks: [] }), "utf8");
    await expect(main([
      "qualify", "hosting", "report",
      "--observations", badObservation,
      "--catalog", catalogPath,
    ])).rejects.toThrow(/deploymentKind/);
    const malformed = join(dir, "malformed.json");
    await writeFile(malformed, "{not json", "utf8");
    await expect(main([
      "qualify", "hosting", "report",
      "--observations", malformed,
      "--catalog", catalogPath,
    ])).rejects.toThrow(/not valid JSON/);
  });
});
