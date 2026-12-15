import type { RunSummary } from "@kasitek/evals-contracts";
import type { ArtifactStore, StoredArtifact } from "./artifacts/types.js";

/**
 * Trust-domain separation for corpora (EVL-28): a private corpus mount
 * contract resolving per-job identities, independent baseline scopes and
 * artifact prefixes per domain, plus an export allowlist that emits only
 * sanitized aggregates. Public CI runs on synthetic corpora with no
 * identity; customer/private mounts require an explicit scoped identity,
 * and no mount can list, load or infer another domain's artifacts through
 * prefix swaps or cache keys.
 */

export type TrustDomain = "public" | "customer" | "private";

export class TrustDomainError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TrustDomainError";
    this.code = code;
  }
}

export interface CorpusMount {
  domain: TrustDomain;
  identity: string | null;
  /** Artifact prefix owned exclusively by this mount. */
  prefix: string;
  /** Independent baseline scope (never shared across domains/identities). */
  baselineScope: string;
  /** Per-job cache namespace; keys from different mounts never collide. */
  cacheNamespace: string;
}

const FORBIDDEN_IDENTITIES = new Set(["", "public", "anonymous", "none", "default"]);

export function resolveCorpusMount(input: {
  domain: TrustDomain;
  prefixRoot: string;
  identity?: string | null;
  jobId?: string | null;
}): CorpusMount {
  const root = input.prefixRoot.replace(/^\/+|\/+$/g, "");
  if (!root) throw new TrustDomainError("INVALID_MOUNT", "prefixRoot is required");
  const identity = input.identity?.trim() ? input.identity.trim() : null;
  if (input.domain !== "public") {
    if (!identity || FORBIDDEN_IDENTITIES.has(identity.toLowerCase())) {
      throw new TrustDomainError(
        "PRIVATE_IDENTITY_REQUIRED",
        `${input.domain} corpus mounts require an explicit scoped identity`,
      );
    }
  }
  const prefix = identity ? `${root}/${input.domain}/${identity}` : `${root}/${input.domain}`;
  return {
    domain: input.domain,
    identity,
    prefix,
    baselineScope: `${input.domain}:${identity ?? "public"}`,
    cacheNamespace: `${prefix}/${input.jobId?.trim() ? input.jobId.trim() : "default"}`,
  };
}

function assertKeyInMount(mount: CorpusMount, key: string): void {
  const normalized = key.replace(/^\/+/, "");
  if (normalized.split("/").includes("..")) {
    throw new TrustDomainError("ARTIFACT_PREFIX_DENIED", `artifact key "${key}" escapes its mount prefix`);
  }
  if (normalized !== mount.prefix && !normalized.startsWith(`${mount.prefix}/`)) {
    throw new TrustDomainError(
      "ARTIFACT_PREFIX_DENIED",
      `artifact key "${key}" is outside this mount's prefix "${mount.prefix}"`,
    );
  }
}

/** Artifact store confined to one corpus mount's prefix. */
export class ScopedArtifactStore implements ArtifactStore {
  constructor(
    private readonly inner: ArtifactStore,
    readonly mount: CorpusMount,
  ) {}

  async put(key: string, content: Uint8Array | string): Promise<StoredArtifact> {
    assertKeyInMount(this.mount, key);
    return this.inner.put(key, content);
  }

  async get(key: string): Promise<Uint8Array> {
    assertKeyInMount(this.mount, key);
    return this.inner.get(key);
  }

  async list(prefix?: string): Promise<string[]> {
    const effective = prefix ? `${this.mount.prefix}/${prefix.replace(/^\/+/, "")}` : this.mount.prefix;
    assertKeyInMount(this.mount, effective);
    const keys = await this.inner.list(effective);
    return keys.filter((key) => key === this.mount.prefix || key.startsWith(`${this.mount.prefix}/`));
  }

  async remove(key: string): Promise<void> {
    assertKeyInMount(this.mount, key);
    return this.inner.remove(key);
  }

  uri(key: string): string {
    assertKeyInMount(this.mount, key);
    return this.inner.uri(key);
  }

  /** Cache key inside this mount's per-job namespace (never cross-domain). */
  cacheKey(artifact: string): string {
    const clean = artifact.replace(/^\/+/, "");
    return `${this.mount.cacheNamespace}/${clean}`;
  }
}

export interface SanitizedSummaryExport {
  domain: TrustDomain;
  status: string;
  passAt1: number;
  meanScore: number;
  hardGateViolations: number;
  tasks: number;
  passedTasks: number;
  trials: number;
  passedTrials: number;
}

/**
 * Export allowlist projection: only aggregate, non-identifying fields
 * survive. Task titles, prompts, transcripts and suite contents are dropped
 * by construction; registered canary markers are verified absent afterwards.
 */
export function sanitizeSummaryForExport(
  summary: RunSummary,
  mount: CorpusMount,
  options: { canaryValues?: string[] } = {},
): SanitizedSummaryExport {
  const tasks = summary.tasks ?? [];
  const exported: SanitizedSummaryExport = {
    domain: mount.domain,
    status: summary.status,
    passAt1: summary.passAt1,
    meanScore: summary.meanScore,
    hardGateViolations: summary.hardGateViolations,
    tasks: summary.totalTasks,
    passedTasks: tasks.filter((task) => task.passed > 0).length,
    trials: summary.totalTrials,
    passedTrials: tasks.reduce((sum, task) => sum + task.passed, 0),
  };
  const serialized = JSON.stringify(exported);
  for (const canary of options.canaryValues ?? []) {
    if (canary && serialized.includes(canary)) {
      throw new TrustDomainError("EXPORT_MARKER_LEAK", "canary marker survived sanitized export");
    }
  }
  return exported;
}
