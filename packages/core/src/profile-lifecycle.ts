import { randomUUID } from "node:crypto";
import type {
  JsonValue,
  ProfileDeploymentRecord,
  ProfileFieldChange,
  ProfileLifecycleRecord,
  ProfileRevisionDiff,
  ProfileSummaryRecord,
  RegressionPlanRecord,
  StoredAgentProfile,
} from "@kasitek/evals-contracts";
import type { ArtifactStore } from "./artifacts/types.js";
import type { AgentConnection } from "./connections.js";
import { preflightProfileDeploy, type ProfilePreflightResult } from "./profile-deploy.js";
import {
  importProfileBundle,
  storedProfileHash,
  validateStoredProfileDraft,
  type StoredAgentProfileDraft,
} from "./profile-bundle.js";
import { profileHash, validateAgentProfile } from "./profiles.js";
import type { EvalStore } from "./store/types.js";

function nowIso(): string {
  return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function draftHash(draft: StoredAgentProfileDraft): string {
  return storedProfileHash({
    id: draft.id,
    title: draft.title,
    ...(draft.description ? { description: draft.description } : {}),
    agent: draft.agent,
    ...(draft.credentials ? { credentials: draft.credentials } : {}),
    ...(draft.requires ? { requires: draft.requires } : {}),
  });
}

function storedFromDraft(draft: StoredAgentProfileDraft, existing: StoredAgentProfile | undefined, revision: number, now: string, source?: StoredAgentProfile["source"]): StoredAgentProfile {
  return {
    id: draft.id,
    revision,
    contentHash: draftHash(draft),
    title: draft.title,
    ...(draft.description ? { description: draft.description } : {}),
    agent: draft.agent,
    ...(draft.credentials ? { credentials: draft.credentials } : {}),
    ...(draft.requires ? { requires: draft.requires } : {}),
    source: source ?? existing?.source ?? "manual",
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

function draftFromStored(stored: StoredAgentProfile): StoredAgentProfileDraft {
  return {
    id: stored.id,
    title: stored.title,
    ...(stored.description ? { description: stored.description } : {}),
    agent: stored.agent,
    ...(stored.credentials ? { credentials: stored.credentials } : {}),
    ...(stored.requires ? { requires: stored.requires } : {}),
  };
}

export async function ensureProfileLifecycle(store: EvalStore, profile: StoredAgentProfile): Promise<ProfileLifecycleRecord> {
  const existing = await store.getProfileLifecycle(profile.id);
  const now = nowIso();
  if (existing) {
    if (existing.publishedRevision === null && profile.revision >= 1) {
      const updated: ProfileLifecycleRecord = {
        ...existing,
        publishedRevision: profile.revision,
        status: existing.status === "archived" ? "archived" : "published",
        updatedAt: now,
      };
      await store.saveProfileLifecycle(updated);
      return updated;
    }
    return existing;
  }
  const metadata = profile.agent.metadata ?? {};
  const suites = Array.isArray(metadata.evalSuites)
    ? metadata.evalSuites.map(String).filter(Boolean)
    : typeof metadata.evalSuite === "string" && metadata.evalSuite ? [metadata.evalSuite] : [];
  const tags = Array.isArray(metadata.tags) ? metadata.tags.map(String).filter(Boolean) : [];
  const lifecycle: ProfileLifecycleRecord = {
    profileId: profile.id,
    status: "published",
    draftRevision: null,
    publishedRevision: profile.revision,
    suites,
    tags,
    createdAt: profile.createdAt,
    updatedAt: now,
  };
  await store.saveProfileLifecycle(lifecycle);
  return lifecycle;
}

export interface CreateProfileOptions {
  publish?: boolean;
  suites?: string[];
  tags?: string[];
  actor?: string;
  now?: string;
}

export async function createProfile(
  store: EvalStore,
  rawDraft: unknown,
  options: CreateProfileOptions = {},
): Promise<{ profile?: StoredAgentProfile; draft?: StoredAgentProfile; lifecycle: ProfileLifecycleRecord; created: boolean }> {
  const draft = validateStoredProfileDraft(rawDraft);
  const existing = await store.getAgentProfile(draft.id);
  const existingDraft = await store.getProfileDraft(draft.id);
  if (existing || existingDraft) {
    const error = new Error(`agent profile already exists: ${draft.id}`) as Error & { code?: string };
    error.code = "PROFILE_EXISTS";
    throw error;
  }
  const now = options.now ?? nowIso();
  const lifecycle: ProfileLifecycleRecord = {
    profileId: draft.id,
    status: options.publish === false ? "draft" : "published",
    draftRevision: null,
    publishedRevision: options.publish === false ? null : 1,
    suites: [...new Set(options.suites ?? (draft.agent.metadata?.evalSuite ? [String(draft.agent.metadata.evalSuite)] : []))],
    tags: [...new Set(options.tags ?? [])],
    createdAt: now,
    updatedAt: now,
    ...(options.actor ? { createdBy: options.actor } : {}),
  };
  if (options.publish === false) {
    const draftRecord: StoredAgentProfile = storedFromDraft(draft, undefined, 0, now, "manual");
    await store.saveProfileDraft({ profileId: draft.id, baseRevision: null, draft: draftRecord, updatedAt: now });
    await store.saveProfileLifecycle(lifecycle);
    return { draft: draftRecord, lifecycle, created: true };
  }
  const record = storedFromDraft(draft, undefined, 1, now, "manual");
  await store.saveAgentProfile(record);
  await store.saveProfileLifecycle(lifecycle);
  return { profile: record, lifecycle, created: true };
}

export async function saveProfileDraft(
  store: EvalStore,
  profileId: string,
  rawDraft: unknown,
  options: { baseRevision?: number; actor?: string; now?: string } = {},
): Promise<{ draft: StoredAgentProfile; lifecycle: ProfileLifecycleRecord; baseRevision: number | null }> {
  const validated = validateStoredProfileDraft(rawDraft);
  if (validated.id !== profileId) {
    throw new Error(`draft id ${validated.id} does not match profile id ${profileId}`);
  }
  const latest = await store.getAgentProfile(profileId);
  const existingLifecycle = latest ? await ensureProfileLifecycle(store, latest) : undefined;
  const existingDraft = await store.getProfileDraft(profileId);
  const baseRevision = options.baseRevision
    ?? existingDraft?.baseRevision
    ?? latest?.revision
    ?? null;
  if (baseRevision !== null) {
    const base = await store.getAgentProfile(profileId, baseRevision);
    if (!base) throw new Error(`profile ${profileId} has no revision ${baseRevision}`);
  }
  const now = options.now ?? nowIso();
  const draft = storedFromDraft(validated, latest, baseRevision ?? 0, now, latest?.source ?? "manual");
  await store.saveProfileDraft({ profileId, baseRevision, draft, updatedAt: now });
  const lifecycle: ProfileLifecycleRecord = existingLifecycle
    ? {
        ...existingLifecycle,
        status: existingLifecycle.status === "archived" ? "archived" : (existingLifecycle.publishedRevision ? "published" : "draft"),
        draftRevision: baseRevision,
        updatedAt: now,
      }
    : {
        profileId,
        status: "draft",
        draftRevision: null,
        publishedRevision: null,
        suites: [],
        tags: [],
        createdAt: now,
        updatedAt: now,
        ...(options.actor ? { createdBy: options.actor } : {}),
      };
  await store.saveProfileLifecycle(lifecycle);
  return { draft, lifecycle, baseRevision };
}

export async function discardProfileDraft(store: EvalStore, profileId: string): Promise<{ discarded: boolean; lifecycle?: ProfileLifecycleRecord }> {
  const discarded = await store.deleteProfileDraft(profileId);
  const lifecycle = await store.getProfileLifecycle(profileId);
  if (lifecycle) {
    const updated: ProfileLifecycleRecord = {
      ...lifecycle,
      draftRevision: null,
      status: lifecycle.status === "archived" ? "archived" : (lifecycle.publishedRevision ? "published" : "draft"),
      updatedAt: nowIso(),
    };
    await store.saveProfileLifecycle(updated);
    return { discarded, lifecycle: updated };
  }
  return { discarded };
}

export async function publishProfile(
  store: EvalStore,
  profileId: string,
  options: { note?: string; actor?: string; now?: string } = {},
): Promise<{ profile: StoredAgentProfile; lifecycle: ProfileLifecycleRecord; createdRevision: boolean; diff?: ProfileRevisionDiff }> {
  const latest = await store.getAgentProfile(profileId);
  const draft = await store.getProfileDraft(profileId);
  if (!draft) {
    if (latest) {
      const lifecycle = await ensureProfileLifecycle(store, latest);
      return { profile: latest, lifecycle, createdRevision: false };
    }
    throw new Error(`no draft to publish for profile: ${profileId}`);
  }
  const validated = validateStoredProfileDraft(draft.draft);
  const hash = draftHash(validated);
  const now = options.now ?? nowIso();
  const existingLifecycle = latest
    ? await ensureProfileLifecycle(store, latest)
    : await store.getProfileLifecycle(profileId);
  if (latest && latest.contentHash === hash) {
    await store.deleteProfileDraft(profileId);
    const lifecycle: ProfileLifecycleRecord = {
      ...(existingLifecycle ?? await ensureProfileLifecycle(store, latest)),
      status: "published",
      draftRevision: null,
      publishedRevision: latest.revision,
      updatedAt: now,
    };
    await store.saveProfileLifecycle(lifecycle);
    return { profile: latest, lifecycle, createdRevision: false };
  }
  const revision = (latest?.revision ?? 0) + 1;
  // A revision published through the lifecycle is authored in the store. Mark it
  // manual so background legacy file imports never overwrite it with a stale file.
  const record = storedFromDraft(validated, latest, revision, now, "manual");
  await store.saveAgentProfile(record);
  await store.deleteProfileDraft(profileId);
  const lifecycle: ProfileLifecycleRecord = {
    ...(existingLifecycle ?? {
      profileId,
      status: "published",
      draftRevision: null,
      publishedRevision: revision,
      suites: [],
      tags: [],
      createdAt: now,
      updatedAt: now,
    }),
    status: "published",
    draftRevision: null,
    publishedRevision: revision,
    updatedAt: now,
    ...(options.actor && !existingLifecycle?.createdBy ? { createdBy: options.actor } : {}),
  };
  delete lifecycle.archivedAt;
  delete lifecycle.archivedFromStatus;
  await store.saveProfileLifecycle(lifecycle);
  const diff = latest ? diffStoredProfiles(profileId, latest, record) : undefined;
  return { profile: record, lifecycle, createdRevision: true, ...(diff ? { diff } : {}) };
}

export async function restoreProfileRevision(
  store: EvalStore,
  profileId: string,
  revision: number,
  options: { actor?: string; now?: string } = {},
): Promise<{ draft: StoredAgentProfile; lifecycle: ProfileLifecycleRecord; baseRevision: number | null }> {
  const target = await store.getAgentProfile(profileId, revision);
  if (!target) throw new Error(`profile ${profileId} has no revision ${revision}`);
  return saveProfileDraft(store, profileId, draftFromStored(target), options);
}

function flatten(prefix: string, value: JsonValue | undefined, out: Record<string, JsonValue | undefined>): void {
  if (value === undefined) return;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      out[prefix] = value;
      return;
    }
    for (const [key, child] of entries) flatten(prefix ? `${prefix}.${key}` : key, child as JsonValue, out);
    return;
  }
  out[prefix] = value;
}

const FIELD_LABELS: Record<string, string> = {
  title: "Title",
  description: "Description",
  "agent.name": "Agent name",
  "agent.instructions": "Instructions",
  "agent.model": "Model",
  "agent.model.model": "Model",
  "agent.model.provider": "Model provider",
  "agent.builtinTools": "Built-in tools",
  "agent.tools": "Tools",
  "agent.toolConfigIds": "Vault tools",
  "agent.toolBindings": "Tool bindings",
  "agent.webSearchProvider": "Web search provider",
  "agent.mcpConnectionConfigIds": "MCP connections",
  "agent.mcpCatalogueIds": "MCP catalogue connections",
  "agent.knowledgeBases": "Knowledge bases",
  "agent.citationMode": "Citation mode",
  "agent.sessionPolicy": "Session policy",
  "agent.limits": "Budgets and limits",
  "agent.metadata": "Metadata",
  credentials: "Credential slots",
  requires: "Feature requirements",
};

function labelFor(path: string): string {
  if (FIELD_LABELS[path]) return FIELD_LABELS[path];
  const parts = path.split(".");
  if (parts[0] === "agent" && parts.length >= 2) return `${FIELD_LABELS[`agent.${parts[1]}`] ?? parts[1]} · ${parts.slice(2).join(".")}`;
  return path;
}

export function diffStoredProfiles(profileId: string, from: StoredAgentProfile | undefined, to: StoredAgentProfile): ProfileRevisionDiff {
  const beforeFlat: Record<string, JsonValue | undefined> = {};
  const afterFlat: Record<string, JsonValue | undefined> = {};
  if (from) {
    flatten("", {
      title: from.title,
      ...(from.description !== undefined ? { description: from.description } : {}),
      agent: from.agent as unknown as JsonValue,
      ...(from.credentials ? { credentials: from.credentials as unknown as JsonValue } : {}),
      ...(from.requires ? { requires: from.requires as unknown as JsonValue } : {}),
    }, beforeFlat);
  }
  flatten("", {
    title: to.title,
    ...(to.description !== undefined ? { description: to.description } : {}),
    agent: to.agent as unknown as JsonValue,
    ...(to.credentials ? { credentials: to.credentials as unknown as JsonValue } : {}),
    ...(to.requires ? { requires: to.requires as unknown as JsonValue } : {}),
  }, afterFlat);
  const keys = [...new Set([...Object.keys(beforeFlat), ...Object.keys(afterFlat)])].sort();
  const changes: ProfileFieldChange[] = [];
  for (const path of keys) {
    if (JSON.stringify(beforeFlat[path] ?? null) === JSON.stringify(afterFlat[path] ?? null)) continue;
    changes.push({
      path,
      label: labelFor(path),
      ...(beforeFlat[path] !== undefined ? { before: beforeFlat[path] } : {}),
      ...(afterFlat[path] !== undefined ? { after: afterFlat[path] } : {}),
    });
  }
  // Collapse noisy per-key nested entries into the owning field when many keys changed.
  const changed = changes.length > 0;
  const summary = changed
    ? `${changes.length} change${changes.length === 1 ? "" : "s"}: ${[...new Set(changes.map((change) => change.label))].slice(0, 6).join(", ")}${changes.length > 6 ? "…" : ""}`
    : "No changes";
  return {
    profileId,
    fromRevision: from?.revision ?? null,
    toRevision: to.revision > 0 ? to.revision : null,
    changed,
    changes,
    summary,
  };
}

export async function diffProfileRevisions(
  store: EvalStore,
  profileId: string,
  options: { fromRevision?: number | null; toRevision?: number | "draft" } = {},
): Promise<ProfileRevisionDiff> {
  const revisions = await store.listAgentProfileRevisions(profileId);
  if (revisions.length === 0) {
    const draft = await store.getProfileDraft(profileId);
    if (!draft) throw new Error(`agent profile not found: ${profileId}`);
    return diffStoredProfiles(profileId, undefined, draft.draft);
  }
  const latest = revisions[revisions.length - 1]!;
  const to = options.toRevision === "draft"
    ? (await store.getProfileDraft(profileId))?.draft
    : options.toRevision !== undefined
      ? await store.getAgentProfile(profileId, options.toRevision)
      : (await store.getProfileDraft(profileId))?.draft ?? latest;
  if (!to) throw new Error(`profile ${profileId} revision ${String(options.toRevision)} not found`);
  const fromRevision = options.fromRevision === undefined
    ? (options.toRevision === "draft" || (options.toRevision === undefined && await store.getProfileDraft(profileId))
        ? (await store.getProfileDraft(profileId))?.baseRevision ?? (latest.revision > 0 ? latest.revision : null)
        : revisions.length > 1 ? revisions[revisions.length - 2]!.revision : null)
    : options.fromRevision;
  const from = fromRevision === null ? undefined : await store.getAgentProfile(profileId, fromRevision);
  return diffStoredProfiles(profileId, from, to);
}

export async function duplicateProfile(
  store: EvalStore,
  sourceId: string,
  newId: string,
  options: { title?: string; publish?: boolean; actor?: string; now?: string } = {},
): Promise<{ profile?: StoredAgentProfile; draft?: StoredAgentProfile; lifecycle: ProfileLifecycleRecord; created: boolean }> {
  const source = await store.getAgentProfile(sourceId);
  if (!source) throw new Error(`agent profile not found: ${sourceId}`);
  const sourceLifecycle = await ensureProfileLifecycle(store, source);
  const draft = draftFromStored(source);
  const copy: StoredAgentProfileDraft = {
    ...draft,
    id: newId,
    title: options.title?.trim() || `${source.title} (copy)`,
    agent: {
      ...draft.agent,
      metadata: {
        ...(draft.agent.metadata ?? {}),
        duplicatedFrom: source.id,
        duplicatedFromRevision: source.revision,
      },
    },
  };
  return createProfile(store, copy, {
    publish: options.publish !== false,
    suites: sourceLifecycle.suites,
    tags: sourceLifecycle.tags,
    ...(options.actor ? { actor: options.actor } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

export async function listAffectedPlans(store: EvalStore, profileId: string): Promise<RegressionPlanRecord[]> {
  const plans = await store.listRegressionPlans({ includeArchived: false, limit: 1000 });
  return plans.filter((record) => record.plan.profiles.some((entry) => entry.profileId === profileId));
}

export async function archiveProfile(
  store: EvalStore,
  profileId: string,
  options: { actor?: string; reason?: string; now?: string } = {},
): Promise<{ lifecycle: ProfileLifecycleRecord; affectedPlans: Array<{ id: string; revision: number }>; reason?: string; actor?: string }> {
  const latest = await store.getAgentProfile(profileId);
  const draft = await store.getProfileDraft(profileId);
  if (!latest && !draft) throw new Error(`agent profile not found: ${profileId}`);
  const lifecycle = latest
    ? await ensureProfileLifecycle(store, latest)
    : (await store.getProfileLifecycle(profileId)) ?? {
        profileId,
        status: "draft" as const,
        draftRevision: null,
        publishedRevision: null,
        suites: [],
        tags: [],
        createdAt: options.now ?? nowIso(),
        updatedAt: options.now ?? nowIso(),
      };
  if (lifecycle.status === "archived") {
    const affected = await listAffectedPlans(store, profileId);
    return {
      lifecycle,
      affectedPlans: affected.map((plan) => ({ id: plan.id, revision: plan.revision })),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.actor ? { actor: options.actor } : {}),
    };
  }
  const now = options.now ?? nowIso();
  const updated: ProfileLifecycleRecord = {
    ...lifecycle,
    status: "archived",
    archivedAt: now,
    archivedFromStatus: lifecycle.status === "published" ? "published" : "draft",
    updatedAt: now,
  };
  await store.saveProfileLifecycle(updated);
  const affected = await listAffectedPlans(store, profileId);
  return {
    lifecycle: updated,
    affectedPlans: affected.map((plan) => ({ id: plan.id, revision: plan.revision })),
    ...(options.reason ? { reason: options.reason } : {}),
    ...(options.actor ? { actor: options.actor } : {}),
  };
}

export async function restoreProfile(
  store: EvalStore,
  profileId: string,
  options: { actor?: string; now?: string } = {},
): Promise<{ lifecycle: ProfileLifecycleRecord; affectedPlans: Array<{ id: string; revision: number }> }> {
  const latest = await store.getAgentProfile(profileId);
  const draft = await store.getProfileDraft(profileId);
  if (!latest && !draft) throw new Error(`agent profile not found: ${profileId}`);
  const lifecycle = latest
    ? await ensureProfileLifecycle(store, latest)
    : (await store.getProfileLifecycle(profileId))!;
  if (lifecycle.status !== "archived") {
    const affected = await listAffectedPlans(store, profileId);
    return { lifecycle, affectedPlans: affected.map((plan) => ({ id: plan.id, revision: plan.revision })) };
  }
  const now = options.now ?? nowIso();
  const updated: ProfileLifecycleRecord = {
    ...lifecycle,
    status: lifecycle.publishedRevision ? "published" : "draft",
    updatedAt: now,
  };
  delete updated.archivedAt;
  delete updated.archivedFromStatus;
  await store.saveProfileLifecycle(updated);
  const affected = await listAffectedPlans(store, profileId);
  return { lifecycle: updated, affectedPlans: affected.map((plan) => ({ id: plan.id, revision: plan.revision })) };
}

export async function updateProfileOrganization(
  store: EvalStore,
  profileId: string,
  patch: { suites?: string[]; tags?: string[] },
): Promise<ProfileLifecycleRecord> {
  const latest = await store.getAgentProfile(profileId);
  const draft = await store.getProfileDraft(profileId);
  if (!latest && !draft) throw new Error(`agent profile not found: ${profileId}`);
  const lifecycle = latest
    ? await ensureProfileLifecycle(store, latest)
    : (await store.getProfileLifecycle(profileId))!;
  const updated: ProfileLifecycleRecord = {
    ...lifecycle,
    ...(patch.suites ? { suites: [...new Set(patch.suites.map(String).filter(Boolean))] } : {}),
    ...(patch.tags ? { tags: [...new Set(patch.tags.map(String).filter(Boolean))] } : {}),
    updatedAt: nowIso(),
  };
  await store.saveProfileLifecycle(updated);
  return updated;
}

export async function attachSuite(store: EvalStore, profileId: string, suiteId: string): Promise<ProfileLifecycleRecord> {
  const lifecycle = (await store.getProfileLifecycle(profileId)) ?? await ensureProfileLifecycle(store, (await store.getAgentProfile(profileId))!);
  if (!lifecycle) throw new Error(`agent profile not found: ${profileId}`);
  return updateProfileOrganization(store, profileId, { suites: [...lifecycle.suites, suiteId] });
}

export async function detachSuite(store: EvalStore, profileId: string, suiteId: string): Promise<ProfileLifecycleRecord> {
  const lifecycle = (await store.getProfileLifecycle(profileId)) ?? await ensureProfileLifecycle(store, (await store.getAgentProfile(profileId))!);
  if (!lifecycle) throw new Error(`agent profile not found: ${profileId}`);
  return updateProfileOrganization(store, profileId, { suites: lifecycle.suites.filter((id) => id !== suiteId) });
}

export async function listProfileSummaries(
  store: EvalStore,
  options: { includeArchived?: boolean; connections?: AgentConnection[] } = {},
): Promise<ProfileSummaryRecord[]> {
  const profiles = await store.listAgentProfiles();
  const draftProfiles: StoredAgentProfile[] = [];
  // Drafts without a published revision are listed from the lifecycle table.
  const lifecycles = await store.listProfileLifecycles();
  for (const lifecycle of lifecycles) {
    if (lifecycle.publishedRevision === null && !profiles.some((profile) => profile.id === lifecycle.profileId)) {
      const draft = await store.getProfileDraft(lifecycle.profileId);
      if (draft) draftProfiles.push(draft.draft);
    }
  }
  const all = [...profiles, ...draftProfiles].sort((a, b) => a.id.localeCompare(b.id));
  const runs = await store.listRuns({ limit: 1000 });
  const baselines = await store.listBaselines({ activeOnly: true, limit: 1000 });
  const deployments = await store.listProfileDeployments({ limit: 1000 });
  const plans = await store.listRegressionPlans({ includeArchived: false, limit: 1000 });
  const summaries: ProfileSummaryRecord[] = [];
  for (const profile of all) {
    const lifecycle = await ensureProfileLifecycle(store, profile);
    if (lifecycle.status === "archived" && !options.includeArchived) continue;
    const draft = await store.getProfileDraft(profile.id);
    const revisions = (await store.listAgentProfileRevisions(profile.id)).map((entry) => entry.revision);
    const profileRuns = runs.filter((run) => run.profileId === profile.id);
    const lastRun = profileRuns[0];
    const activeBaselines = baselines.filter((baseline) => baseline.profileId === profile.id);
    const baselineStatus: ProfileSummaryRecord["baselineStatus"] = activeBaselines.length === 0
      ? "none"
      : activeBaselines.some((baseline) => {
          const control = profileRuns.find((run) => run.runId === baseline.runId)?.manifest.control;
          if (!control) return true;
          return control.profileRevision === profile.revision && control.profileContentHash === profile.contentHash;
        })
        ? "active"
        : "stale";
    const latestDeployments = deployments.filter((deployment) => deployment.profileId === profile.id);
    const connectionReady = options.connections
      ? latestDeployments.some((deployment) =>
          deployment.status === "deployed"
          && deployment.revision === profile.revision
          && options.connections!.some((connection) => connection.id === deployment.connectionId))
      : latestDeployments.some((deployment) => deployment.status === "deployed" && deployment.revision === profile.revision);
    const affectedPlans = plans
      .filter((record) => record.plan.profiles.some((entry) => entry.profileId === profile.id))
      .map((record) => record.id);
    summaries.push({
      profile,
      lifecycle,
      hasDraft: Boolean(draft),
      ...(draft ? { draftUpdatedAt: draft.updatedAt } : {}),
      revisions,
      suites: lifecycle.suites,
      ...(lastRun ? {
        lastRunId: lastRun.runId,
        lastRunStatus: lastRun.status,
        ...(lastRun.summary ? { lastRunPassAt1: lastRun.summary.passAt1 } : {}),
      } : {}),
      baselineStatus,
      baselineScopeKeys: activeBaselines.map((baseline) => baseline.scopeKey),
      connectionReady,
      affectedPlans,
    });
  }
  return summaries;
}

export async function getProfileDetail(
  store: EvalStore,
  profileId: string,
): Promise<{
  profile?: StoredAgentProfile;
  draft?: StoredAgentProfile;
  lifecycle?: ProfileLifecycleRecord;
  revisions: StoredAgentProfile[];
  diff?: ProfileRevisionDiff;
  deployments: ProfileDeploymentRecord[];
  affectedPlans: Array<{ id: string; revision: number; name: string }>;
}> {
  const revisions = await store.listAgentProfileRevisions(profileId);
  const draft = await store.getProfileDraft(profileId);
  const profile = revisions[revisions.length - 1] ?? draft?.draft;
  if (!profile) throw new Error(`agent profile not found: ${profileId}`);
  const lifecycle = revisions.length > 0
    ? await ensureProfileLifecycle(store, profile)
    : (await store.getProfileLifecycle(profileId)) ?? {
        profileId,
        status: "draft" as const,
        draftRevision: null,
        publishedRevision: null,
        suites: [],
        tags: [],
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
      };
  const diff = draft ? diffStoredProfiles(profileId, revisions[revisions.length - 1], draft.draft) : undefined;
  const affected = await listAffectedPlans(store, profileId);
  return {
    ...(revisions.length > 0 ? { profile: revisions[revisions.length - 1] } : {}),
    ...(draft ? { draft: draft.draft } : {}),
    lifecycle,
    revisions,
    ...(diff ? { diff } : {}),
    deployments: await store.listProfileDeployments({ profileId, limit: 100 }),
    affectedPlans: affected.map((record) => ({ id: record.id, revision: record.revision, name: record.plan.name })),
  };
}

export interface ImportProfilePolicyOptions {
  onConflict?: "new-revision" | "skip" | "error" | "duplicate";
  newId?: string;
  actor?: string;
  now?: string;
}

export async function importProfileWithPolicy(
  store: EvalStore,
  artifacts: ArtifactStore,
  input: string | Uint8Array,
  options: ImportProfilePolicyOptions = {},
): Promise<{ profile: StoredAgentProfile; createdRevision: boolean; action: "imported" | "skipped" | "duplicated" | "new-revision" }> {
  const conflict = options.onConflict ?? "new-revision";
  // Read bundle contents first to know the incoming id without mutating the store.
  const { readProfileBundle } = await import("./profile-bundle.js");
  const contents = await readProfileBundle(input);
  const incomingId = contents.profile.id;
  const existing = await store.getAgentProfile(incomingId);
  if (existing && conflict === "error") {
    const error = new Error(`agent profile already exists: ${incomingId}`) as Error & { code?: string };
    error.code = "PROFILE_EXISTS";
    throw error;
  }
  if (existing && conflict === "skip") {
    return { profile: existing, createdRevision: false, action: "skipped" };
  }
  if (conflict === "duplicate") {
    const targetId = options.newId?.trim() || `${incomingId}-copy`;
    const draft = validateStoredProfileDraft({
      id: targetId,
      title: contents.profile.title,
      ...(contents.profile.description ? { description: contents.profile.description } : {}),
      agent: contents.profile.agent,
    });
    const created = await createProfile(store, draft, { publish: true, ...(options.actor ? { actor: options.actor } : {}), ...(options.now ? { now: options.now } : {}) });
    return { profile: created.profile!, createdRevision: true, action: "duplicated" };
  }
  const result = await importProfileBundle(store, artifacts, input, {
    ...(options.now ? { now: options.now } : {}),
  });
  await ensureProfileLifecycle(store, result.profile);
  if (result.createdRevision && existing) {
    // Preserve lifecycle metadata across revisions.
    const lifecycle = await store.getProfileLifecycle(result.profile.id);
    if (lifecycle) {
      await store.saveProfileLifecycle({
        ...lifecycle,
        publishedRevision: result.profile.revision,
        status: lifecycle.status === "archived" ? "archived" : "published",
        updatedAt: options.now ?? nowIso(),
      });
    }
  }
  return {
    profile: result.profile,
    createdRevision: result.createdRevision,
    action: result.createdRevision ? (existing ? "new-revision" : "imported") : "skipped",
  };
}

export async function preflightProfileRevision(
  store: EvalStore,
  artifacts: ArtifactStore,
  profileId: string,
  options: { revision?: number; connectionId: string; credentials?: Record<string, string>; connectionsPath?: string; client?: import("./agent-server.js").AgentServerClient },
): Promise<ProfilePreflightResult> {
  const stored = await store.getAgentProfile(profileId, options.revision);
  if (!stored) throw new Error(`agent profile not found: ${profileId}${options.revision !== undefined ? ` revision ${options.revision}` : ""}`);
  const connection = await import("./connections.js").then((module) => module.getConnection(options.connectionId, options.connectionsPath));
  if (!connection) throw new Error("connection not found");
  return preflightProfileDeploy({
    stored,
    connection,
    artifacts,
    ...(options.credentials ? { credentials: options.credentials } : {}),
    ...(options.client ? { client: options.client } : {}),
    store,
  });
}

export function profileContentHash(profile: { id: string; title: string; description?: string; agent: StoredAgentProfile["agent"]; credentials?: StoredAgentProfile["credentials"]; requires?: StoredAgentProfile["requires"] }): string {
  return storedProfileHash(profile);
}

export function validateProfileDraft(raw: unknown): StoredAgentProfileDraft {
  return validateStoredProfileDraft(raw);
}

/** Normalize a legacy/file agent profile into the stored draft shape. */
export function draftFromLegacyProfile(raw: unknown): StoredAgentProfileDraft {
  const profile = validateAgentProfile(raw);
  return validateStoredProfileDraft({
    id: profile.id,
    title: profile.title,
    ...(profile.description ? { description: profile.description } : {}),
    agent: profile.agent,
  });
}

export function agentProfileHash(profile: unknown): string {
  return profileHash(validateAgentProfile(profile));
}

export function newProfileId(prefix = "profile"): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export function isProfileDraftInput(value: unknown): value is StoredAgentProfileDraft {
  return isRecord(value) && typeof value.id === "string" && isRecord(value.agent);
}
