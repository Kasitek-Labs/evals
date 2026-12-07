const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function shortId(value: string): string {
  return value.slice(0, 8);
}

/** Compact UUID-like identifiers to their short form before making a file slug. */
export function compact(value: string): string {
  return UUID.test(value) ? shortId(value) : value;
}

export function slug(value: string, fallback: string): string {
  const cleaned = compact(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || fallback;
}

export function agentNameFromManifest(manifest: Record<string, unknown>): string {
  const agent = manifest.agent && typeof manifest.agent === "object" && !Array.isArray(manifest.agent)
    ? manifest.agent as Record<string, unknown>
    : {};
  for (const value of [agent.name, agent.productAgentId, agent.refId]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "agent";
}

export function jobName(datasetName: string, manifest: Record<string, unknown>, runId: string): string {
  return `${slug(datasetName, "dataset")}__${slug(agentNameFromManifest(manifest), "agent")}__${shortId(runId)}`;
}

export function trialName(caseKey: string, manifest: Record<string, unknown>, attempt: number): string {
  return `${slug(caseKey, "case")}__${slug(agentNameFromManifest(manifest), "agent")}__attempt-${attempt}`;
}
