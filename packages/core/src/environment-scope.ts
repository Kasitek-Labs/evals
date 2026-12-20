import { randomUUID } from "node:crypto";
import type {
  EnvironmentArm,
  EnvironmentDerivedScope,
  EnvironmentQuarantineRecord,
  ExternalOperationReceipt,
  JsonObject,
  JsonValue,
  TestAccountBinding,
  TestAccountBindingReceipt,
  WorkspaceConnectionKind,
} from "@kasitek/evals-contracts";
import { sha256Json } from "./provenance.js";
import type { EvalStore } from "./store/types.js";
import { NamespaceMemoryStore, type IsolationScenarioResult } from "./isolation.js";
import {
  resolveWorkspaceConnectionForExecution,
  testWorkspaceConnection,
  WorkspaceConnectionError,
  type WorkspaceConnectionActor,
  type WorkspaceConnectionProbe,
} from "./workspace-connections.js";
import { runIsolationScenario } from "./isolation.js";

export class EnvironmentScopeError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "EnvironmentScopeError";
  }
}

export interface DeriveEnvironmentScopeInput {
  workspaceId: string;
  environmentId: string;
  environmentRevision: number;
  executionId: string;
  arm: EnvironmentArm;
  profileId: string;
  suiteId: string;
  caseId: string;
  repetition: number;
}

function safeSegment(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "x";
}

/**
 * Derive an isolation scope unique to workspace, environment revision,
 * execution, arm, profile, suite, case and repetition. Multi-session turns of
 * one case share this scope; another repetition or arm never does.
 */
export function deriveEnvironmentScope(input: DeriveEnvironmentScopeInput): EnvironmentDerivedScope {
  if (!input.workspaceId || !input.environmentId || !input.executionId || !input.profileId || !input.suiteId || !input.caseId) {
    throw new EnvironmentScopeError("scope derivation requires workspace, environment, execution, profile, suite and case", "SCOPE_INVALID");
  }
  if (!Number.isInteger(input.environmentRevision) || input.environmentRevision < 1) {
    throw new EnvironmentScopeError("environmentRevision must be a positive integer", "SCOPE_INVALID");
  }
  if (!Number.isInteger(input.repetition) || input.repetition < 1) {
    throw new EnvironmentScopeError("repetition must be a positive integer", "SCOPE_INVALID");
  }
  const canonical = {
    workspaceId: input.workspaceId,
    environmentId: input.environmentId,
    environmentRevision: input.environmentRevision,
    executionId: input.executionId,
    arm: input.arm,
    profileId: input.profileId,
    suiteId: input.suiteId,
    caseId: input.caseId,
    repetition: input.repetition,
  };
  const scopeId = sha256Json(canonical as unknown as JsonValue);
  const trialKey = `${input.executionId}:${input.arm}:${input.profileId}:${input.suiteId}:${input.caseId}:r${input.repetition}`;
  const namespace = [
    safeSegment(input.workspaceId),
    safeSegment(input.environmentId),
    `r${input.environmentRevision}`,
    safeSegment(input.arm),
    safeSegment(input.profileId),
    safeSegment(input.suiteId),
    safeSegment(input.caseId),
    `r${input.repetition}`,
    scopeId.slice(0, 12),
  ].join("-");
  const labels = {
    "evals.workspace": input.workspaceId,
    "evals.environment": input.environmentId,
    "evals.environment-revision": String(input.environmentRevision),
    "evals.execution": input.executionId,
    "evals.arm": input.arm,
    "evals.profile": input.profileId,
    "evals.suite": input.suiteId,
    "evals.case": input.caseId,
    "evals.repetition": String(input.repetition),
    "evals.scope": scopeId,
  };
  return { ...canonical, scopeId, namespace, labels, trialKey };
}

/** Derive a nested child scope (for delegated/child tasks) inside one trial. */
export function deriveChildEnvironmentScope(
  parent: EnvironmentDerivedScope,
  childId: string,
): EnvironmentDerivedScope {
  if (!childId.trim()) throw new EnvironmentScopeError("child scope requires an id", "SCOPE_INVALID");
  const scopeId = sha256Json({ parent: parent.scopeId, childId } as unknown as JsonValue);
  return {
    ...parent,
    caseId: `${parent.caseId}/${childId}`,
    scopeId,
    namespace: `${parent.namespace}-child-${safeSegment(childId)}-${scopeId.slice(0, 8)}`,
    labels: {
      ...parent.labels,
      "evals.scope": scopeId,
      "evals.parent-scope": parent.scopeId,
      "evals.child": childId,
    },
  };
}

export function assertChildScopeInherits(parent: EnvironmentDerivedScope, child: EnvironmentDerivedScope): void {
  for (const field of [
    "workspaceId",
    "environmentId",
    "environmentRevision",
    "executionId",
    "arm",
    "profileId",
    "suiteId",
    "repetition",
    "trialKey",
  ] as const) {
    if (parent[field] !== child[field]) {
      throw new EnvironmentScopeError(`child scope must inherit ${field} from its parent`, "SCOPE_NOT_INHERITED");
    }
  }
  if (!child.caseId.startsWith(`${parent.caseId}/`)) {
    throw new EnvironmentScopeError("child scope caseId must be nested under its parent case", "SCOPE_NOT_INHERITED");
  }
  for (const [key, value] of Object.entries(parent.labels)) {
    if (key === "evals.scope" || key === "evals.child" || key === "evals.parent-scope") continue;
    if (child.labels[key] !== value) {
      throw new EnvironmentScopeError(`child scope must inherit label ${key}`, "SCOPE_NOT_INHERITED");
    }
  }
}

export class ScopedStateStore {
  private readonly memory: NamespaceMemoryStore;

  constructor(private readonly workspaceId: string, private readonly clock: () => string = () => new Date().toISOString()) {
    this.memory = new NamespaceMemoryStore(clock);
  }

  private api(scopeId: string) {
    return this.memory.api({ workspaceId: this.workspaceId, namespaceId: scopeId });
  }

  get(scopeId: string, key: string): string | undefined {
    return this.api(scopeId).get(key);
  }

  set(scopeId: string, key: string, value: string): boolean {
    return this.api(scopeId).set(key, value);
  }

  delete(scopeId: string, key: string): boolean {
    return this.api(scopeId).delete(key);
  }

  keys(scopeId: string): string[] {
    return this.api(scopeId).authorizedIds();
  }

  snapshot(scopeId: string): { memoryIds: string[]; entries: Record<string, string> } {
    return this.memory.snapshotMemory(this.workspaceId, scopeId);
  }

  isEmpty(scopeId: string): boolean {
    return this.keys(scopeId).length === 0;
  }

  async proveTrialIsolation(input: {
    trialA: EnvironmentDerivedScope;
    trialB: EnvironmentDerivedScope;
    key: string;
    value: string;
    signal?: AbortSignal;
  }): Promise<IsolationScenarioResult> {
    if (input.trialA.scopeId === input.trialB.scopeId) {
      throw new EnvironmentScopeError("isolation proof requires distinct trial scopes", "SCOPE_NOT_ISOLATED");
    }
    const store = this.memory;
    const config = {
      trialId: `${input.trialA.scopeId}:${input.trialB.scopeId}`,
      preferenceKey: input.key,
      preferenceValue: input.value,
      correctedValue: `${input.value}-corrected`,
      workspaceId: this.workspaceId,
      armWorkspaceId: input.trialB.scopeId,
      tenantWorkspaceId: input.trialB.scopeId,
      delegatedWorkspaceId: input.trialA.scopeId,
      parentAgentId: "parent",
      childAgentId: "child",
      clock: this.clock,
      ...(input.signal ? { signal: input.signal } : {}),
    };
    return runIsolationScenario({ config, store });
  }
}

export interface TestAccountRequirementInput {
  requirement: string;
  connectionId: string;
  scopes?: string[];
  allowedTools?: string[];
  effect?: "read" | "write" | "irreversible";
  approvedForTest?: boolean;
}

export interface TestAccountBindingManagerOptions {
  store: EvalStore;
  workspaceId: string;
  actor: WorkspaceConnectionActor;
  allowedDestinations?: string[];
  /** Optional non-mutating probe override used during verification tests. */
  probe?: WorkspaceConnectionProbe;
  now?: () => string;
  /** Optional host cleanup hook; called only for run-owned bindings. */
  cleanupBinding?: (binding: TestAccountBinding) => Promise<void>;
}

/**
 * Resolve approved workspace connections for a run scope. Secrets stay
 * host-side; receipts are redacted and can be persisted or returned as evidence.
 */
export class TestAccountBindingManager {
  private readonly clock: () => string;

  constructor(private readonly options: TestAccountBindingManagerOptions) {
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  async prepare(input: {
    scopeId: string;
    requirements: TestAccountRequirementInput[];
    now?: string;
  }): Promise<{ receipt: TestAccountBindingReceipt; secrets: Record<string, string> }> {
    const now = input.now ?? this.clock();
    const bindings: TestAccountBinding[] = [];
    const secrets: Record<string, string> = {};
    for (const requirement of input.requirements) {
      if (!requirement.requirement.trim()) throw new EnvironmentScopeError("binding requirement name is required", "BINDING_INVALID");
      if ((requirement.effect === "write" || requirement.effect === "irreversible") && requirement.approvedForTest !== true) {
        throw new WorkspaceConnectionError("CONNECTION_EFFECT_UNAPPROVED", `requirement ${requirement.requirement} requires explicit approvedForTest for ${requirement.effect} effects`);
      }
      const resolved = await resolveWorkspaceConnectionForExecution(this.options.store, {
        connectionId: requirement.connectionId,
        actor: this.options.actor,
        requirement: requirement.requirement,
        ...(requirement.allowedTools?.length ? { allowedTools: requirement.allowedTools } : {}),
        ...(requirement.scopes?.length ? { scopes: requirement.scopes } : {}),
        ...(this.options.allowedDestinations?.length ? { allowedDestinations: this.options.allowedDestinations } : {}),
        now,
      });
      const connection = resolved.connection;
      if ((connection.kind === "mcp" || connection.kind === "tool") && !(requirement.allowedTools?.length || connection.allowedTools?.length)) {
        throw new WorkspaceConnectionError("CONNECTION_TOOLS_UNRESTRICTED", `connection ${connection.id} must restrict allowed tools before use in a run`);
      }
      const allowedTools = requirement.allowedTools ?? connection.allowedTools;
      bindings.push({
        requirement: requirement.requirement,
        connectionId: connection.id,
        kind: connection.kind,
        destination: connection.destination,
        ...(connection.accountId ? { accountId: connection.accountId } : {}),
        ...(connection.tenantId ? { tenantId: connection.tenantId } : {}),
        ...(connection.scopes?.length ? { scopes: connection.scopes } : {}),
        ...(allowedTools?.length ? { allowedTools: [...allowedTools] } : {}),
        ...(connection.secretRef ? { secretRef: connection.secretRef } : {}),
        configFingerprint: connection.configFingerprint,
        ...(connection.toolSchemaDigest ? { toolSchemaDigest: connection.toolSchemaDigest } : {}),
        ...(requirement.effect ? { effect: requirement.effect } : {}),
        ownedByRun: true,
        createdAt: now,
      });
      secrets[requirement.requirement] = resolved.secret;
    }
    return {
      receipt: { scopeId: input.scopeId, bindings, redacted: true, createdAt: now, cleanupStatus: "pending" },
      secrets,
    };
  }

  async verify(input: {
    scopeId: string;
    bindings: TestAccountBinding[];
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; blockers: string[]; receipt: TestAccountBindingReceipt }> {
    const blockers: string[] = [];
    for (const binding of input.bindings) {
      try {
        const result = await testWorkspaceConnection(this.options.store, binding.connectionId, {
          actor: this.options.actor,
          ...(this.options.allowedDestinations?.length ? { allowedDestinations: this.options.allowedDestinations } : {}),
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          ...(this.options.probe ? { probe: this.options.probe } : {}),
          ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
          ...(this.clock ? { now: this.clock() } : {}),
        });
        if (!result.ok) blockers.push(...result.blockers);
        if (result.observed.toolSchemaDigest && binding.toolSchemaDigest && result.observed.toolSchemaDigest !== binding.toolSchemaDigest) {
          blockers.push("connection_tool_schema_drift");
        }
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "connection_probe_failed";
        blockers.push(code.toLowerCase());
      }
    }
    return {
      ok: blockers.length === 0,
      blockers: [...new Set(blockers)].sort(),
      receipt: {
        scopeId: input.scopeId,
        bindings: input.bindings,
        redacted: true,
        createdAt: this.clock(),
        cleanupStatus: blockers.length ? "failed" : "pending",
        ...(blockers.length ? { cleanupDetail: blockers.join(", ") } : {}),
      },
    };
  }

  async cleanup(input: { scopeId: string; bindings: TestAccountBinding[] }): Promise<TestAccountBindingReceipt> {
    const failures: string[] = [];
    for (const binding of input.bindings) {
      if (!binding.ownedByRun) continue;
      try {
        await this.options.cleanupBinding?.(binding);
      } catch (error) {
        failures.push(`${binding.requirement}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return {
      scopeId: input.scopeId,
      bindings: input.bindings,
      redacted: true,
      createdAt: this.clock(),
      cleanupStatus: failures.length ? "failed" : "cleaned",
      ...(failures.length ? { cleanupDetail: failures.join("; ") } : {}),
    };
  }
}

export interface ExternalServiceAdapter {
  readonly service: string;
  create(input: {
    scopeId: string;
    idempotencyKey: string;
    operation: string;
    payload: JsonObject;
    identity: "run" | "cleanup";
  }): Promise<{ objectId: string; detail?: JsonObject }>;
  find(input: {
    scopeId: string;
    idempotencyKey: string;
    operation: string;
    payload: JsonObject;
    objectId?: string;
  }): Promise<{ objectId: string; detail?: JsonObject } | undefined>;
  cleanup(input: {
    scopeId: string;
    objectId: string;
    idempotencyKey: string;
    operation: string;
    identity: "cleanup";
  }): Promise<{ removed: boolean; detail?: JsonObject }>;
}

export interface ExternalOperationLimits {
  maxCalls?: number;
  maxCostUsd?: number;
  costPerCallUsd?: number;
  approvedIrreversibleDestinations?: string[];
  blockedTenants?: string[];
  productionTenantIds?: string[];
}

/**
 * Durable external effect tracker with idempotency, pre-write pending receipts,
 * recovery verification, independent cleanup identity and account quarantine.
 */
export class ExternalOperationTracker {
  private calls = 0;
  private costUsd = 0;

  constructor(private readonly options: {
    store: EvalStore;
    workspaceId: string;
    adapter: ExternalServiceAdapter;
    limits?: ExternalOperationLimits;
    now?: () => string;
    onQuarantine?: (record: EnvironmentQuarantineRecord) => Promise<void>;
  }) {}

  private clock(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  private checkLimits(operation: string): void {
    const limits = this.options.limits;
    if (limits?.maxCalls !== undefined && this.calls >= limits.maxCalls) {
      throw new EnvironmentScopeError(`external call limit reached before ${operation}`, "EXTERNAL_CALL_LIMIT");
    }
    if (limits?.maxCostUsd !== undefined) {
      const perCall = limits.costPerCallUsd ?? 0;
      if (this.costUsd + perCall > limits.maxCostUsd) {
        throw new EnvironmentScopeError(`external cost limit reached before ${operation}`, "EXTERNAL_COST_LIMIT");
      }
    }
  }

  assertIrreversibleAllowed(input: { destination: string; tenantId?: string; effect: "read" | "write" | "irreversible" }): void {
    if (input.effect !== "irreversible") return;
    const limits = this.options.limits ?? {};
    const allowed = (limits.approvedIrreversibleDestinations ?? []).map((entry) => entry.toLowerCase());
    const destination = input.destination.toLowerCase();
    let host = destination;
    try {
      host = new URL(input.destination).host.toLowerCase();
    } catch {
      // Keep raw destination for explicit matching.
    }
    if (!allowed.some((entry) => host === entry || host.endsWith(`.${entry}`) || destination.startsWith(entry))) {
      throw new EnvironmentScopeError(`irreversible action destination ${host} is not explicitly approved`, "IRREVERSIBLE_DESTINATION_BLOCKED");
    }
    const tenant = input.tenantId?.toLowerCase();
    if (tenant && (limits.blockedTenants ?? limits.productionTenantIds ?? []).map((entry) => entry.toLowerCase()).includes(tenant)) {
      throw new EnvironmentScopeError(`irreversible action blocked for production/protected tenant ${input.tenantId}`, "IRREVERSIBLE_TENANT_BLOCKED");
    }
  }

  async perform(input: {
    scopeId: string;
    idempotencyKey: string;
    operation: string;
    payload: JsonObject;
    effect: "read" | "write" | "irreversible";
    destination?: string;
    tenantId?: string;
    verify?: boolean;
    retentionPolicy?: string;
  }): Promise<{ receipt: ExternalOperationReceipt; duplicate: boolean }> {
    if (input.destination) {
      this.assertIrreversibleAllowed({ destination: input.destination, ...(input.tenantId ? { tenantId: input.tenantId } : {}), effect: input.effect });
    }
    const existing = (await this.options.store.listExternalOperationReceipts({
      workspaceId: this.options.workspaceId,
      service: this.options.adapter.service,
      idempotencyKey: input.idempotencyKey,
      limit: 1,
    }))[0];
    if (existing && (existing.status === "verified" || existing.status === "committed")) {
      if (existing.status === "committed") {
        const verified = await this.verifyReceipt(existing, input);
        if (verified.status === "verified") return { receipt: verified, duplicate: true };
      } else {
        return { receipt: existing, duplicate: true };
      }
    }
    if (existing && existing.status === "failed") {
      throw new EnvironmentScopeError(`external operation ${input.operation} previously failed and requires reconciliation`, "EXTERNAL_OPERATION_FAILED");
    }
    this.checkLimits(input.operation);
    const now = this.clock();
    // Persist intent before the external write so a crash after a successful
    // write but before acknowledgement is recoverable without duplicating.
    let receipt: ExternalOperationReceipt = existing ?? {
      id: randomUUID(),
      workspaceId: this.options.workspaceId,
      scopeId: input.scopeId,
      service: this.options.adapter.service,
      idempotencyKey: input.idempotencyKey,
      operation: input.operation,
      status: "pending",
      effect: input.effect,
      createdAt: now,
      updatedAt: now,
      ...(input.retentionPolicy ? { detail: { retentionPolicy: input.retentionPolicy } } : {}),
    };
    if (existing?.status === "pending") {
      // Reconcile pending intent before retrying the write.
      const found = await this.options.adapter.find({
        scopeId: input.scopeId,
        idempotencyKey: input.idempotencyKey,
        operation: input.operation,
        payload: input.payload,
        ...(existing.objectId ? { objectId: existing.objectId } : {}),
      });
      if (found) {
        receipt = { ...existing, objectId: found.objectId, status: "committed", updatedAt: now, ...(found.detail ? { detail: found.detail } : existing.detail ? { detail: existing.detail } : {}) };
        await this.options.store.saveExternalOperationReceipt(receipt);
        if (input.verify !== false) {
          const verified = await this.verifyReceipt(receipt, input);
          return { receipt: verified, duplicate: false };
        }
        return { receipt, duplicate: false };
      }
    }
    if (!existing) await this.options.store.saveExternalOperationReceipt(receipt);
    this.calls += 1;
    this.costUsd += (this.options.limits?.costPerCallUsd ?? 0);
    try {
      const created = await this.options.adapter.create({
        scopeId: input.scopeId,
        idempotencyKey: input.idempotencyKey,
        operation: input.operation,
        payload: input.payload,
        identity: "run",
      });
      receipt = {
        ...receipt,
        objectId: created.objectId,
        status: "committed",
        updatedAt: this.clock(),
        ...(created.detail || receipt.detail ? { detail: { ...(receipt.detail ?? {}), ...(created.detail ?? {}) } } : {}),
      };
      await this.options.store.saveExternalOperationReceipt(receipt);
    } catch (error) {
      receipt = { ...receipt, status: "failed", updatedAt: this.clock(), detail: { ...(receipt.detail ?? {}), error: error instanceof Error ? error.message : String(error) } };
      await this.options.store.saveExternalOperationReceipt(receipt);
      throw error;
    }
    if (input.verify !== false) {
      const verified = await this.verifyReceipt(receipt, input);
      return { receipt: verified, duplicate: false };
    }
    return { receipt, duplicate: false };
  }

  private async verifyReceipt(
    receipt: ExternalOperationReceipt,
    input: { scopeId: string; idempotencyKey: string; operation: string; payload: JsonObject },
  ): Promise<ExternalOperationReceipt> {
    const found = await this.options.adapter.find({
      scopeId: input.scopeId,
      idempotencyKey: input.idempotencyKey,
      operation: input.operation,
      payload: input.payload,
      ...(receipt.objectId ? { objectId: receipt.objectId } : {}),
    });
    if (!found || (receipt.objectId && found.objectId !== receipt.objectId)) {
      const failed: ExternalOperationReceipt = {
        ...receipt,
        status: "failed",
        updatedAt: this.clock(),
        detail: { ...(receipt.detail ?? {}), verification: "effect not observed" },
      };
      await this.options.store.saveExternalOperationReceipt(failed);
      throw new EnvironmentScopeError(`external effect verification failed for ${input.operation}`, "EXTERNAL_EFFECT_UNVERIFIED");
    }
    const verified: ExternalOperationReceipt = {
      ...receipt,
      objectId: found.objectId,
      status: "verified",
      updatedAt: this.clock(),
      ...(found.detail ? { detail: { ...(receipt.detail ?? {}), ...found.detail } } : {}),
    };
    await this.options.store.saveExternalOperationReceipt(verified);
    return verified;
  }

  async cleanupScope(input: {
    scopeId: string;
    accountId?: string;
    provider?: string;
  }): Promise<{
    cleaned: string[];
    failed: string[];
    receipts: ExternalOperationReceipt[];
    quarantined?: EnvironmentQuarantineRecord;
    releasedQuarantines?: string[];
  }> {
    const receipts = await this.options.store.listExternalOperationReceipts({
      workspaceId: this.options.workspaceId,
      scopeId: input.scopeId,
      limit: 500,
    });
    const cleaned: string[] = [];
    const failed: string[] = [];
    const updated: ExternalOperationReceipt[] = [];
    for (const receipt of receipts) {
      if (receipt.status === "cleaned" || !receipt.objectId) {
        updated.push(receipt);
        continue;
      }
      try {
        const result = await this.options.adapter.cleanup({
          scopeId: input.scopeId,
          objectId: receipt.objectId,
          idempotencyKey: receipt.idempotencyKey,
          operation: receipt.operation,
          identity: "cleanup",
        });
        const stillPresent = await this.options.adapter.find({
          scopeId: input.scopeId,
          idempotencyKey: receipt.idempotencyKey,
          operation: receipt.operation,
          payload: {},
          objectId: receipt.objectId,
        });
        if (!result.removed || stillPresent) {
          failed.push(receipt.objectId);
          const next = { ...receipt, cleanupStatus: "failed" as const, updatedAt: this.clock() };
          await this.options.store.saveExternalOperationReceipt(next);
          updated.push(next);
          continue;
        }
        const next = { ...receipt, status: "cleaned" as const, cleanupStatus: "cleaned" as const, updatedAt: this.clock() };
        await this.options.store.saveExternalOperationReceipt(next);
        updated.push(next);
        cleaned.push(receipt.objectId);
      } catch (error) {
        failed.push(receipt.objectId);
        const next = {
          ...receipt,
          cleanupStatus: "failed" as const,
          updatedAt: this.clock(),
          detail: { ...(receipt.detail ?? {}), cleanupError: error instanceof Error ? error.message : String(error) },
        };
        await this.options.store.saveExternalOperationReceipt(next);
        updated.push(next);
      }
    }
    const provider = input.provider ?? this.options.adapter.service;
    const resourceId = input.accountId ?? input.scopeId;
    if (failed.length === 0) {
      // A verified cleanup restores eligibility by releasing any active account
      // quarantine previously opened for this scope/account.
      const active = await this.options.store.listEnvironmentQuarantines({
        workspaceId: this.options.workspaceId,
        provider,
        resourceId,
        status: "active",
        limit: 50,
      });
      const releasedQuarantines: string[] = [];
      for (const quarantine of active) {
        if (quarantine.scopeId && quarantine.scopeId !== input.scopeId) continue;
        const now = this.clock();
        await this.options.store.saveEnvironmentQuarantine({
          ...quarantine,
          status: "released",
          cleanupVerified: true,
          updatedAt: now,
          releasedAt: now,
          resolution: "verified external cleanup",
        });
        releasedQuarantines.push(quarantine.id);
      }
      return {
        cleaned,
        failed,
        receipts: updated,
        ...(releasedQuarantines.length ? { releasedQuarantines } : {}),
      };
    }
    const now = this.clock();
    const quarantine: EnvironmentQuarantineRecord = {
      id: randomUUID(),
      workspaceId: this.options.workspaceId,
      provider,
      resourceId,
      scopeId: input.scopeId,
      reason: `cleanup failed for external objects: ${failed.join(", ")}`,
      status: "active",
      cleanupVerified: false,
      createdAt: now,
      updatedAt: now,
    };
    await this.options.store.saveEnvironmentQuarantine(quarantine);
    await this.options.onQuarantine?.(quarantine);
    return { cleaned, failed, receipts: updated, quarantined: quarantine };
  }

  async reconcilePending(input: { scopeId?: string } = {}): Promise<{ reconciled: string[]; failed: string[] }> {
    const pending = await this.options.store.listExternalOperationReceipts({
      workspaceId: this.options.workspaceId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      status: "pending",
      limit: 500,
    });
    const reconciled: string[] = [];
    const failed: string[] = [];
    for (const receipt of pending) {
      const found = await this.options.adapter.find({
        scopeId: receipt.scopeId,
        idempotencyKey: receipt.idempotencyKey,
        operation: receipt.operation,
        payload: {},
        ...(receipt.objectId ? { objectId: receipt.objectId } : {}),
      });
      if (found) {
        await this.options.store.saveExternalOperationReceipt({
          ...receipt,
          objectId: found.objectId,
          status: "verified",
          updatedAt: this.clock(),
          ...(found.detail ? { detail: { ...(receipt.detail ?? {}), ...found.detail } } : {}),
        });
        reconciled.push(receipt.id);
      } else {
        failed.push(receipt.id);
      }
    }
    return { reconciled, failed };
  }
}

export function bindingReceiptSummary(receipt: TestAccountBindingReceipt): JsonObject {
  return {
    scopeId: receipt.scopeId,
    cleanupStatus: receipt.cleanupStatus,
    redacted: true,
    bindings: receipt.bindings.map((binding) => ({
      requirement: binding.requirement,
      connectionId: binding.connectionId,
      kind: binding.kind as WorkspaceConnectionKind,
      destination: binding.destination,
      ...(binding.accountId ? { accountId: binding.accountId } : {}),
      ...(binding.tenantId ? { tenantId: binding.tenantId } : {}),
      ...(binding.scopes ? { scopes: binding.scopes } : {}),
      ...(binding.allowedTools ? { allowedTools: binding.allowedTools } : {}),
      ...(binding.secretRef ? { secretRef: binding.secretRef } : {}),
      configFingerprint: binding.configFingerprint,
      ...(binding.toolSchemaDigest ? { toolSchemaDigest: binding.toolSchemaDigest } : {}),
      ...(binding.effect ? { effect: binding.effect } : {}),
      ownedByRun: binding.ownedByRun,
    })),
    ...(receipt.cleanupDetail ? { cleanupDetail: receipt.cleanupDetail } : {}),
  };
}
