import { describe, expect, it } from "vitest";
import type { RunSummary } from "@kasitek/evals-contracts";
import type { ArtifactStore, StoredArtifact } from "../src/artifacts/types.js";
import {
  ScopedArtifactStore,
  TrustDomainError,
  resolveCorpusMount,
  sanitizeSummaryForExport,
} from "../src/trust-domains.js";

const CANARY_PRIVATE = "CANARY-PRIVATE-7f3a-never-export";
const CANARY_CUSTOMER = "CANARY-CUSTOMER-91bc-never-export";

class MemoryArtifactStore implements ArtifactStore {
  readonly data = new Map<string, Uint8Array>();

  async put(key: string, content: Uint8Array | string): Promise<StoredArtifact> {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    this.data.set(key, bytes);
    return { key, uri: `memory://${key}`, size: bytes.length, sha256: "x".repeat(64) };
  }

  async get(key: string): Promise<Uint8Array> {
    const found = this.data.get(key);
    if (!found) throw new Error(`not found: ${key}`);
    return found;
  }

  async list(prefix?: string): Promise<string[]> {
    return [...this.data.keys()].filter((key) => !prefix || key.startsWith(prefix)).sort();
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key);
  }

  uri(key: string): string {
    return `memory://${key}`;
  }
}

function fakeSummary(): RunSummary {
  return {
    schemaVersion: "1.0" as RunSummary["schemaVersion"],
    runId: "run-1",
    targetId: "fixture",
    suiteId: `private-suite-${CANARY_PRIVATE}`,
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    totalTasks: 2,
    totalTrials: 4,
    passAt1: 0.5,
    passAtK: 0.5,
    passPowerK: 0.5,
    meanScore: 0.5,
    hardGateViolations: 1,
    latencyP50Ms: 1,
    latencyP95Ms: 2,
    modelCalls: 4,
    toolCalls: 0,
    totalTokens: 40,
    costUsd: 0.1,
    costPerPassedTask: 0.1,
    tasks: [
      {
        taskId: `task-${CANARY_PRIVATE}`,
        title: `Secret task ${CANARY_PRIVATE}`,
        attempts: 2,
        passed: 1,
        passAtK: 0.5,
        passPowerK: 0.5,
        meanScore: 0.5,
        hardGateViolations: 1,
        latencyP50Ms: 1,
        latencyP95Ms: 1,
        modelCalls: 2,
        toolCalls: 0,
        totalTokens: 20,
        costUsd: 0.05,
      },
      {
        taskId: "open-task",
        title: "Open task",
        attempts: 2,
        passed: 2,
        passAtK: 1,
        passPowerK: 1,
        meanScore: 1,
        hardGateViolations: 0,
        latencyP50Ms: 1,
        latencyP95Ms: 1,
        modelCalls: 2,
        toolCalls: 0,
        totalTokens: 20,
        costUsd: 0.05,
      },
    ],
  } as RunSummary;
}

describe("EVL-28 trust domains", () => {
  it("requires scoped identities for customer and private mounts", () => {
    const pub = resolveCorpusMount({ domain: "public", prefixRoot: "corpora" });
    expect(pub.prefix).toBe("corpora/public");
    expect(pub.identity).toBeNull();
    expect(pub.baselineScope).toBe("public:public");

    expect(() => resolveCorpusMount({ domain: "private", prefixRoot: "corpora" })).toThrow(TrustDomainError);
    expect(() =>
      resolveCorpusMount({ domain: "private", prefixRoot: "corpora", identity: "anonymous" }),
    ).toThrow(/scoped identity/);
    expect(() => resolveCorpusMount({ domain: "customer", prefixRoot: "corpora" })).toThrow(TrustDomainError);

    const priv = resolveCorpusMount({ domain: "private", prefixRoot: "corpora", identity: "job-42", jobId: "run-9" });
    expect(priv.prefix).toBe("corpora/private/job-42");
    expect(priv.baselineScope).toBe("private:job-42");
    expect(priv.cacheNamespace).toBe("corpora/private/job-42/run-9");

    const customer = resolveCorpusMount({ domain: "customer", prefixRoot: "corpora", identity: "acme" });
    expect(customer.baselineScope).toBe("customer:acme");
    expect(new Set([pub.baselineScope, priv.baselineScope, customer.baselineScope]).size).toBe(3);
  });

  it("confines artifact access to the mount prefix across swapped prefixes", async () => {
    const inner = new MemoryArtifactStore();
    const pubMount = resolveCorpusMount({ domain: "public", prefixRoot: "corpora" });
    const privMount = resolveCorpusMount({ domain: "private", prefixRoot: "corpora", identity: "job-42" });
    const pub = new ScopedArtifactStore(inner, pubMount);
    const priv = new ScopedArtifactStore(inner, privMount);

    await pub.put("corpora/public/suite.yaml", "public suite");
    await priv.put("corpora/private/job-42/suite.yaml", `private ${CANARY_PRIVATE}`);

    await expect(pub.put("corpora/private/job-42/evil.yaml", "x")).rejects.toThrow(TrustDomainError);
    await expect(pub.get("corpora/private/job-42/suite.yaml")).rejects.toThrow(/outside this mount/);
    await expect(priv.get("corpora/public/suite.yaml")).rejects.toThrow(/outside this mount/);

    expect(await pub.list()).toEqual(["corpora/public/suite.yaml"]);
    expect(await priv.list()).toEqual(["corpora/private/job-42/suite.yaml"]);
    // Relative subprefixes stay inside the mount (empty, never leaked);
    // traversal attempts are denied outright.
    expect(await pub.list("private/job-42")).toEqual([]);
    await expect(pub.list("../private/job-42")).rejects.toThrow(TrustDomainError);
    await expect(pub.get("corpora/public/../private/job-42/suite.yaml")).rejects.toThrow(TrustDomainError);

    const pubKey1 = pub.cacheKey("runs/r1/summary.json");
    const privKey1 = priv.cacheKey("runs/r1/summary.json");
    const customerMount = resolveCorpusMount({ domain: "customer", prefixRoot: "corpora", identity: "acme", jobId: "run-9" });
    const customer = new ScopedArtifactStore(inner, customerMount);
    expect(new Set([pubKey1, privKey1, customer.cacheKey("runs/r1/summary.json")]).size).toBe(3);
  });

  it("emits only allowlisted aggregates and never canary markers", () => {
    const mount = resolveCorpusMount({ domain: "private", prefixRoot: "corpora", identity: "job-42" });
    const exported = sanitizeSummaryForExport(fakeSummary(), mount, {
      canaryValues: [CANARY_PRIVATE, CANARY_CUSTOMER],
    });
    expect(Object.keys(exported).sort()).toEqual(
      ["domain", "hardGateViolations", "meanScore", "passAt1", "passedTasks", "passedTrials", "status", "tasks", "trials"].sort(),
    );
    expect(exported).toMatchObject({ domain: "private", passAt1: 0.5, tasks: 2, passedTasks: 2, trials: 4, passedTrials: 3 });
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain(CANARY_PRIVATE);
    expect(serialized).not.toContain(CANARY_CUSTOMER);
    expect(serialized).not.toContain("private-suite");
    expect(serialized).not.toContain("Secret task");
  });
});
