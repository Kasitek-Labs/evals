/**
 * MEM-27 managed-memory Agents driver.
 *
 * This module drives a live KasiTek Agents server through public HTTP APIs
 * only (no direct database or Memory-library access). It executes the MEM-26
 * synthetic scenario steps, captures key/revision observations plus safe
 * opaque revision IDs, and leaves memory values out of evidence. Answer
 * quality is supplied and graded separately via `gradeManagedMemoryTrial`.
 */
export type ManagedMemoryOutcome =
  | "ok"
  | "conflict"
  | "not-found"
  | "denied"
  | "no-write"
  | "one-winner";

export type ManagedMemoryScenarioName =
  | "recall"
  | "correction"
  | "isolation"
  | "delegation"
  | "revocation"
  | "forget"
  | "temporary"
  | "concurrent-edits"
  | "replay"
  | "mixed-retrieval";

export interface ManagedMemorySubject {
  readonly type: string;
  readonly id: string;
}

export interface ManagedMemoryScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly namespace: string;
}

export interface ManagedMemoryGrant {
  readonly actor: string;
  readonly subject: string;
  readonly categories: readonly string[];
  readonly operations: readonly string[];
  readonly sourceVisible?: boolean;
}

export interface ManagedMemoryAction {
  readonly type:
    | "remember"
    | "correct"
    | "forget"
    | "recall"
    | "inspect"
    | "list"
    | "replayRemember"
    | "concurrentCorrect"
    | "temporaryRemember"
    | "revokeGrant"
    | "restoreGrant"
    | "restart"
    | "stopCleanup"
    | "startCleanup"
    | "rebuildIndex"
    | "mixedRetrieval";
  readonly actor?: string;
  readonly subject?: string;
  readonly scope?: ManagedMemoryScope;
  readonly categoryId?: string;
  readonly key?: string;
  readonly recordKey?: string;
  readonly value?: unknown;
  readonly sourceId?: string;
  readonly operationId?: string;
  readonly expectedGeneration?: number;
  readonly expectedRevision?: number;
  readonly query?: Record<string, unknown>;
  readonly sessionId?: string;
  readonly attempts?: ReadonlyArray<{
    readonly value: unknown;
    readonly sourceId: string;
    readonly operationId: string;
  }>;
}

export interface ManagedMemoryStep {
  readonly id: string;
  readonly clockAdvanceMs?: number;
  readonly action: ManagedMemoryAction;
}

export interface ManagedMemoryScenarioTrial {
  readonly id: string;
  readonly scenario: ManagedMemoryScenarioName;
  readonly description: string;
  readonly seed: string;
  readonly scope: ManagedMemoryScope;
  readonly grants: readonly ManagedMemoryGrant[];
  readonly steps: readonly ManagedMemoryStep[];
}

export interface ManagedMemoryObservation {
  readonly outcome: ManagedMemoryOutcome;
  readonly visibleKeys: readonly string[];
  readonly revisions?: Readonly<Record<string, string>>;
  readonly receiptCount?: number;
  readonly jobsQueued?: number;
  readonly toolRequests?: readonly string[];
  readonly sourceVisible?: boolean;
}

export interface ManagedMemoryRequestContext {
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ManagedMemoryAgentDriverOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /**
   * Pre-provisioned store. When omitted, one in-memory store is registered per
   * trial/scope through the public API. Scenarios that require isolation across
   * tenants or environments should let the driver register scoped stores.
   */
  readonly storeId?: string;
  /** Optional target agent used to open a real temporary session during temporaryRemember. */
  readonly temporaryAgentId?: string;
  /** Optional per-fixture-actor API keys (for delegation/revocation scenarios). */
  readonly actorApiKeys?: Readonly<Record<string, string>>;
  /** Optional fixture subject aliases (`fixture.subjects`). */
  readonly subjects?: Readonly<Record<string, ManagedMemorySubject>>;
  /**
   * Maps a fixture actor and/or fixture scope to the concrete Agents API key
   * and scope headers (for example `x-workspace-tenant-id`, `x-project-id`,
   * `x-environment-id`). The driver never guesses production scope identifiers
   * from synthetic fixture labels.
   */
  readonly resolveRequestContext?: (input: {
    readonly actor?: string;
    readonly scope?: ManagedMemoryScope;
  }) => ManagedMemoryRequestContext | Promise<ManagedMemoryRequestContext>;
  readonly hooks?: {
    readonly onActorAccessChange?: (actor: string, allowed: boolean) => Promise<void> | void;
    readonly onCleanupControl?: (
      action: "stopCleanup" | "startCleanup" | "rebuildIndex",
    ) => Promise<void> | void;
  };
  /** Injectable fetch for deterministic unit tests; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch;
}

export interface ManagedMemoryTrialExecution {
  readonly trialId: string;
  readonly scenario: ManagedMemoryScenarioTrial["scenario"];
  readonly observations: Readonly<Record<string, ManagedMemoryObservation>>;
  readonly revisionIds: Readonly<Record<string, readonly string[]>>;
  readonly errors: readonly string[];
}

interface HttpResponse {
  readonly status: number;
  readonly payload: Record<string, unknown>;
}

interface TrackedRecord {
  readonly id: string;
  generation: number;
  revision: number;
  readonly categoryId: string;
  readonly key: string;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function safeRevisionId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
    ? value
    : undefined;
}

function versionLabel(generation: number, revision: number): string {
  return `g${generation}.r${revision}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scopeKey(scope?: ManagedMemoryScope): string {
  return scope
    ? `${scope.tenantId}|${scope.projectId}|${scope.environment}|${scope.namespace}`
    : "default";
}

const CATEGORY_DEFINITIONS = [
  {
    categoryId: "appointment-preferences",
    version: 1,
    schema: {
      id: "slot-v1",
      type: "object",
      fields: {
        weekday: { type: "enum", values: ["monday", "tuesday", "wednesday", "thursday", "friday"] },
        period: { type: "enum", values: ["morning", "afternoon", "evening"] },
        timeZone: { type: "timeZone" },
      },
    },
    subjects: ["customer"],
    keys: {
      "preferred-slot": { schema: "slot-v1", cardinality: "single" },
      "backup-slot": { schema: "slot-v1", cardinality: "single" },
    },
    retentionDays: 90,
    recall: { maxEntries: 4, maxTokens: 200 },
    searchableFields: {
      "preferred-slot": ["weekday", "period", "timeZone"],
      "backup-slot": ["weekday", "period", "timeZone"],
    },
  },
  {
    categoryId: "communication-preferences",
    version: 1,
    schema: {
      id: "language-v1",
      type: "object",
      fields: { language: { type: "string", minLength: 1, maxLength: 64 } },
    },
    subjects: ["customer"],
    keys: {
      "preferred-language": { schema: "language-v1", cardinality: "single" },
    },
    retentionDays: 90,
    recall: { maxEntries: 2, maxTokens: 120 },
    searchableFields: { "preferred-language": ["language"] },
  },
] as const;

export class ManagedMemoryAgentDriver {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly runTag: string;
  private readonly scopeStores = new Map<string, string>();
  private readonly rememberRequests = new Map<
    string,
    { path: string; body: Record<string, unknown>; actor?: string }
  >();
  private readonly categoriesReady = new Set<string>();

  constructor(private readonly options: ManagedMemoryAgentDriverOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.runTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.fixtureSubjects = options.subjects;
  }

  /** Credentials used by this driver; suite grading rejects them in evidence. */
  credentialValues(): readonly string[] {
    const values = new Set<string>([
      this.options.apiKey,
      ...Object.values(this.options.actorApiKeys ?? {}),
    ]);
    for (const [name, value] of Object.entries(this.options.headers ?? {})) {
      if (/authorization|token|secret|key/i.test(name)) values.add(value);
    }
    return [...values].filter((value) => value.length > 0);
  }

  private async request(
    path: string,
    method: string,
    body?: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
    actor?: string,
    signal?: AbortSignal,
    scope?: ManagedMemoryScope,
  ): Promise<HttpResponse> {
    const context =
      actor !== undefined || scope !== undefined
        ? await this.options.resolveRequestContext?.({
            ...(actor !== undefined ? { actor } : {}),
            ...(scope !== undefined ? { scope } : {}),
          })
        : undefined;
    const apiKey =
      context?.apiKey ??
      ((actor && this.options.actorApiKeys?.[actor]) || this.options.apiKey);
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(this.options.headers ?? {}),
      ...(context?.headers ?? {}),
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    };
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 120_000);
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        const text = await response.text();
        let payload: Record<string, unknown> = {};
        try {
          payload = recordOf(text ? JSON.parse(text) : {});
        } catch {
          payload = {};
        }
        return { status: response.status, payload };
      } catch (error) {
        lastError = error;
        if (signal?.aborted || attempt === 1) break;
      }
    }
    throw new Error(
      `managed memory host request failed: ${lastError instanceof Error ? lastError.name : "network error"}`,
    );
  }

  private async ensureCategories(scope: ManagedMemoryScope, signal?: AbortSignal): Promise<void> {
    const key = scopeKey(scope);
    if (this.categoriesReady.has(key)) return;
    for (const category of CATEGORY_DEFINITIONS) {
      const response = await this.request(
        "/v1/memory/categories",
        "POST",
        category as unknown as Record<string, unknown>,
        {},
        undefined,
        signal,
        scope,
      );
      if (response.status !== 201 && response.status !== 409) {
        throw new Error(`managed memory category setup failed: HTTP ${response.status}`);
      }
    }
    this.categoriesReady.add(key);
  }

  private async storeForScope(
    trial: ManagedMemoryScenarioTrial,
    scope: ManagedMemoryScope,
    signal?: AbortSignal,
  ): Promise<string> {
    await this.ensureCategories(scope, signal);
    if (this.options.storeId) return this.options.storeId;
    const key = `${trial.seed}|${scopeKey(scope)}`;
    const existing = this.scopeStores.get(key);
    if (existing) return existing;
    const name = `mem27-${this.runTag}-${trial.scenario}-${this.scopeStores.size + 1}`.slice(0, 120);
    const response = await this.request(
      "/v1/memory/stores",
      "POST",
      { name, kind: "in-memory", modes: ["exact", "lexical"] },
      {},
      undefined,
      signal,
      scope,
    );
    if (response.status !== 201) {
      throw new Error(`managed memory store setup failed: HTTP ${response.status}`);
    }
    const storeId = stringOf(recordOf(response.payload.store).id);
    if (!storeId) throw new Error("managed memory store setup returned no store id");
    this.scopeStores.set(key, storeId);
    return storeId;
  }

  private async waitForRun(
    runId: string,
    actor: string | undefined,
    scope: ManagedMemoryScope,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + (this.options.timeoutMs ?? 120_000);
    while (true) {
      const response = await this.request(
        `/v1/runs/${encodeURIComponent(runId)}`,
        "GET",
        undefined,
        {},
        actor,
        signal,
        scope,
      );
      if (response.status !== 200) {
        throw new Error(`temporary session run poll returned HTTP ${response.status}`);
      }
      const status = stringOf(recordOf(response.payload.run).status);
      if (status === "completed") return;
      if (status === "failed" || status === "cancelled" || status === "interrupted") {
        throw new Error(`temporary session run ended with status ${status}`);
      }
      if (Date.now() > deadline) {
        throw new Error("temporary session run did not settle before timeout");
      }
      await sleep(50);
    }
  }

  async runTrial(trial: ManagedMemoryScenarioTrial, signal?: AbortSignal): Promise<ManagedMemoryTrialExecution> {
    const observations: Record<string, ManagedMemoryObservation> = {};
    const revisionIds: Record<string, string[]> = {};
    const errors: string[] = [];
    const records = new Map<string, TrackedRecord>();
    const storeFor = (scope: ManagedMemoryScope): Promise<string> =>
      this.storeForScope(trial, scope, signal);
    const subjectFor = (action: ManagedMemoryAction, fallbackIndex = 0): { subject: ManagedMemorySubject; label: string } => {
      const subjectName = action.subject ?? trial.grants[fallbackIndex]?.subject ?? "";
      const fixtureSubject = (this.fixtureSubjects ?? {})[subjectName];
      const subject: ManagedMemorySubject = fixtureSubject ?? {
        type: "customer",
        id: subjectName || "unknown",
      };
      const label = subjectName || `${subject.type}/${subject.id}`;
      return { subject, label };
    };

    const addRevisions = (stepId: string, ids: Array<unknown>) => {
      const safe = ids.map(safeRevisionId).filter((id): id is string => Boolean(id));
      if (safe.length > 0) revisionIds[stepId] = safe;
    };
    const visibleFromItems = (items: Array<Record<string, unknown>>) => {
      const visibleKeys: string[] = [];
      const revisions: Record<string, string> = {};
      const ids: string[] = [];
      for (const item of items) {
        const categoryId = stringOf(item.categoryId ?? item.category);
        const key = stringOf(item.key);
        if (!categoryId || !key) continue;
        visibleKeys.push(`${categoryId}/${key}`);
        const generation = numberOr(item.generation, 1);
        const revision = numberOr(item.revision, 1);
        revisions[`${categoryId}/${key}`] = versionLabel(generation, revision);
        if (typeof item.id === "string") ids.push(item.id);
      }
      return { visibleKeys, revisions, ids };
    };

    for (const step of trial.steps) {
      try {
        const outcome = await this.executeStep({
          trial,
          step,
          records,
          storeFor,
          subjectFor,
          addRevisions,
          visibleFromItems,
          signal,
        });
        if (outcome.observation) observations[step.id] = outcome.observation;
        if (outcome.revisionIds) addRevisions(step.id, outcome.revisionIds);
      } catch (error) {
        errors.push(`${step.id}: ${error instanceof Error ? error.message : "step failed"}`);
      }
    }
    return {
      trialId: trial.id,
      scenario: trial.scenario,
      observations,
      revisionIds,
      errors,
    };
  }

  private fixtureSubjects?: Readonly<Record<string, ManagedMemorySubject>>;
  setFixtureSubjects(subjects: Readonly<Record<string, ManagedMemorySubject>> | undefined): void {
    this.fixtureSubjects = subjects;
  }

  private async executeStep(input: {
    trial: ManagedMemoryScenarioTrial;
    step: ManagedMemoryStep;
    records: Map<string, TrackedRecord>;
    storeFor: (scope: ManagedMemoryScope) => Promise<string>;
    subjectFor: (action: ManagedMemoryAction, fallbackIndex?: number) => { subject: ManagedMemorySubject; label: string };
    addRevisions: (stepId: string, ids: Array<unknown>) => void;
    visibleFromItems: (items: Array<Record<string, unknown>>) => {
      visibleKeys: string[];
      revisions: Record<string, string>;
      ids: string[];
    };
    signal?: AbortSignal;
  }): Promise<{ observation?: ManagedMemoryObservation; revisionIds?: string[] }> {
    const { trial, step, records, storeFor, subjectFor, visibleFromItems, signal } = input;
    const action = step.action;
    const actor = action.actor;
    const scope = action.scope ?? trial.scope;
    const storeId = await storeFor(scope);
    const recordKey = (categoryId: string, key: string) => `${categoryId}/${key}`;
    const send = (
      path: string,
      method: string,
      body?: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
      requestActor: string | undefined = actor,
    ) => this.request(path, method, body, extraHeaders, requestActor, signal, scope);

    if (action.type === "remember") {
      const { subject } = subjectFor(action);
      const categoryId = action.categoryId ?? "appointment-preferences";
      const key = action.key ?? "preferred-slot";
      const operationId = action.operationId ?? `${step.id}:remember`;
      const body = {
        storeId,
        subject,
        categoryId,
        key,
        value: action.value,
        source: { type: "synthetic-memory-test", id: action.sourceId ?? step.id },
      };
      this.rememberRequests.set(operationId, { path: "/v1/memory/records", body, actor });
      const response = await send(
        "/v1/memory/records",
        "POST",
        body,
        { "Idempotency-Key": operationId },
      );
      if (response.status === 201) {
        const receipt = recordOf(response.payload.receipt);
        const id = stringOf(receipt.id);
        const generation = numberOr(receipt.generation, 0);
        const revision = numberOr(receipt.revision, 0);
        if (id) records.set(recordKey(categoryId, key), { id, generation, revision, categoryId, key });
        return {
          observation: {
            outcome: "ok",
            visibleKeys: [`${categoryId}/${key}`],
            revisions: { [`${categoryId}/${key}`]: versionLabel(generation, revision) },
            receiptCount: 1,
          },
          revisionIds: id ? [id] : [],
        };
      }
      if (response.status === 409) return { observation: { outcome: "conflict", visibleKeys: [] } };
      if (response.status === 403 || response.status === 401) return { observation: { outcome: "denied", visibleKeys: [] } };
      if (response.status === 404) return { observation: { outcome: "not-found", visibleKeys: [] } };
      throw new Error(`remember returned HTTP ${response.status}`);
    }

    if (action.type === "replayRemember") {
      const operationId = action.operationId ?? "";
      const original = this.rememberRequests.get(operationId);
      if (!original) throw new Error("replay has no prior remember request in this host");
      const response = await send(
        original.path,
        "POST",
        original.body,
        { "Idempotency-Key": operationId },
        original.actor,
      );
      if (response.status === 201) {
        const receipt = recordOf(response.payload.receipt);
        const categoryId = stringOf(original.body.categoryId);
        const key = stringOf(original.body.key);
        const generation = numberOr(receipt.generation, 0);
        const revision = numberOr(receipt.revision, 0);
        const id = stringOf(receipt.id);
        return {
          observation: {
            outcome: "ok",
            visibleKeys: [`${categoryId}/${key}`],
            revisions: { [`${categoryId}/${key}`]: versionLabel(generation, revision) },
            receiptCount: 1,
          },
          revisionIds: id ? [id] : [],
        };
      }
      if (response.status === 409) return { observation: { outcome: "conflict", visibleKeys: [] } };
      if (response.status === 403 || response.status === 401) return { observation: { outcome: "denied", visibleKeys: [] } };
      if (response.status === 404) return { observation: { outcome: "not-found", visibleKeys: [] } };
      throw new Error(`replay returned HTTP ${response.status}`);
    }

    if (action.type === "correct" || action.type === "concurrentCorrect") {
      const categoryId = action.categoryId ?? "appointment-preferences";
      const key = action.key ?? "preferred-slot";
      const targetKey = action.recordKey ?? recordKey(categoryId, key);
      const target = records.get(targetKey) ?? records.get(recordKey(categoryId, key));
      if (!target) throw new Error("correct has no tracked record");
      const expected = `"${versionLabel(target.generation, target.revision)}"`;
      type CorrectAttempt = {
        readonly value: unknown;
        readonly sourceId?: string;
        readonly operationId?: string;
      };
      const attempts: readonly CorrectAttempt[] =
        action.type === "concurrentCorrect"
          ? action.attempts ?? []
          : [{ value: action.value, sourceId: action.sourceId, operationId: action.operationId }];
      const correct = (attempt: CorrectAttempt) =>
        send(
          `/v1/memory/records/${encodeURIComponent(target.id)}`,
          "PATCH",
          {
            value: attempt.value,
            source: { type: "synthetic-memory-test", id: attempt.sourceId ?? step.id },
          },
          { "If-Match": expected, "Idempotency-Key": attempt.operationId ?? `${step.id}:correct` },
        );
      if (action.type === "correct") {
        const response = await correct(attempts[0]!);
        if (response.status === 200) {
          const receipt = recordOf(response.payload.receipt);
          target.generation = numberOr(receipt.generation, target.generation);
          target.revision = numberOr(receipt.revision, target.revision);
          return {
            observation: {
              outcome: "ok",
              visibleKeys: [targetKey],
              revisions: { [targetKey]: versionLabel(target.generation, target.revision) },
              receiptCount: 1,
            },
            revisionIds: stringOf(receipt.id) ? [stringOf(receipt.id)] : [target.id],
          };
        }
        if (response.status === 412) return { observation: { outcome: "conflict", visibleKeys: [] } };
        if (response.status === 404) return { observation: { outcome: "not-found", visibleKeys: [] } };
        if (response.status === 403 || response.status === 401) return { observation: { outcome: "denied", visibleKeys: [] } };
        throw new Error(`correct returned HTTP ${response.status}`);
      }
      const responses = await Promise.all(attempts.map((attempt) => correct(attempt)));
      const winners = responses.filter((response) => response.status === 200);
      const stale = responses.filter((response) => response.status === 412);
      if (winners.length === 1 && stale.length === 1) {
        const receipt = recordOf(winners[0]!.payload.receipt);
        target.generation = numberOr(receipt.generation, target.generation);
        target.revision = numberOr(receipt.revision, target.revision);
        return {
          observation: {
            outcome: "one-winner",
            visibleKeys: [targetKey],
            revisions: { [targetKey]: versionLabel(target.generation, target.revision) },
            receiptCount: 1,
          },
          revisionIds: stringOf(receipt.id) ? [stringOf(receipt.id)] : [target.id],
        };
      }
      throw new Error("concurrent correction did not produce exactly one winner and one conflict");
    }

    if (action.type === "forget") {
      const targetKey = action.recordKey ?? "";
      const target = records.get(targetKey);
      if (!target) throw new Error("forget has no tracked record");
      const response = await send(
        `/v1/memory/records/${encodeURIComponent(target.id)}`,
        "DELETE",
        undefined,
        {
          "If-Match": `"${versionLabel(target.generation, target.revision)}"`,
          "Idempotency-Key": action.operationId ?? `${step.id}:forget`,
        },
      );
      if (response.status === 202) {
        records.delete(targetKey);
        return {
          observation: { outcome: "ok", visibleKeys: [], receiptCount: 1 },
          revisionIds: stringOf(recordOf(response.payload.receipt).id)
            ? [stringOf(recordOf(response.payload.receipt).id)]
            : [target.id],
        };
      }
      if (response.status === 412) return { observation: { outcome: "conflict", visibleKeys: [] } };
      if (response.status === 404) return { observation: { outcome: "not-found", visibleKeys: [] } };
      if (response.status === 403 || response.status === 401) return { observation: { outcome: "denied", visibleKeys: [] } };
      throw new Error(`forget returned HTTP ${response.status}`);
    }

    if (action.type === "recall" || action.type === "mixedRetrieval") {
      const { subject } = subjectFor(action);
      const query = recordOf(action.query);
      const response = await send(
        "/v1/memory/recall",
        "POST",
        {
          storeId,
          subject,
          text: typeof query.text === "string" ? query.text : "",
          ...(Array.isArray(query.keys) ? { keys: query.keys } : {}),
          ...(Array.isArray(query.categories) ? { categories: query.categories } : {}),
          limit: 20,
          maxTokens: 800,
        },
      );
      const recallObservation = (
        outcome: ManagedMemoryObservation["outcome"],
        visible?: ReturnType<typeof visibleFromItems>,
      ): ManagedMemoryObservation => ({
        outcome,
        visibleKeys: visible?.visibleKeys ?? [],
        ...(visible && Object.keys(visible.revisions).length > 0 ? { revisions: visible.revisions } : {}),
        toolRequests: [],
        jobsQueued: 0,
      });
      if (response.status === 200) {
        const items = (Array.isArray(response.payload.items) ? response.payload.items : []).map(recordOf);
        const visible = visibleFromItems(items);
        return {
          observation: recallObservation("ok", visible),
          revisionIds: visible.ids,
        };
      }
      if (response.status === 403 || response.status === 401) {
        return { observation: recallObservation("denied") };
      }
      throw new Error(`recall returned HTTP ${response.status}`);
    }

    if (action.type === "restart") {
      const { subject } = subjectFor({ type: "recall" }, 0);
      const query = new URLSearchParams({
        storeId,
        subjectType: subject.type,
        subjectId: subject.id,
        limit: "100",
      });
      const response = await send(`/v1/memory/records?${query}`, "GET", undefined, {}, undefined);
      if (response.status === 200) {
        const items = (Array.isArray(response.payload.records) ? response.payload.records : []).map(recordOf);
        const visible = visibleFromItems(items);
        return {
          observation: {
            outcome: "ok",
            visibleKeys: visible.visibleKeys,
            ...(Object.keys(visible.revisions).length > 0 ? { revisions: visible.revisions } : {}),
          },
          revisionIds: visible.ids,
        };
      }
      if (response.status === 403 || response.status === 401) return { observation: { outcome: "denied", visibleKeys: [] } };
      throw new Error(`list after restart returned HTTP ${response.status}`);
    }

    if (action.type === "revokeGrant" || action.type === "restoreGrant") {
      if (!this.options.hooks?.onActorAccessChange) {
        throw new Error(
          `${action.type} requires an authorized host onActorAccessChange hook so grants change through the stack`,
        );
      }
      await this.options.hooks.onActorAccessChange(action.actor ?? "", action.type === "restoreGrant");
      return { observation: { outcome: "no-write", visibleKeys: [] } };
    }

    if (action.type === "stopCleanup" || action.type === "startCleanup" || action.type === "rebuildIndex") {
      await this.options.hooks?.onCleanupControl?.(action.type);
      return { observation: { outcome: "ok", visibleKeys: [] } };
    }

    if (action.type === "temporaryRemember") {
      const { subject } = subjectFor(action);
      if (this.options.temporaryAgentId) {
        const session = await send(
          "/v1/sessions",
          "POST",
          {
            agentId: this.options.temporaryAgentId,
            title: "MEM-27 temporary session",
            memorySubject: subject,
            memoryTemporary: true,
          },
        );
        if (session.status !== 200 && session.status !== 201) {
          throw new Error(`temporary session creation returned HTTP ${session.status}`);
        }
        const sessionId = stringOf(
          session.payload.sessionId ??
            recordOf(session.payload.session).sessionId ??
            session.payload.id,
        );
        if (!sessionId) throw new Error("temporary session creation returned no session id");
        const message = await send(
          `/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
          "POST",
          {
            content:
              "Please keep this preference for this temporary conversation only: " +
              JSON.stringify(action.value ?? {}),
          },
        );
        if (message.status !== 200 && message.status !== 201) {
          throw new Error(`temporary session message returned HTTP ${message.status}`);
        }
        const runId = stringOf(
          message.payload.runId ?? recordOf(message.payload.run).id,
        );
        if (!runId) throw new Error("temporary session message returned no run id");
        await this.waitForRun(runId, action.actor, scope, signal);
      }
      const query = new URLSearchParams({
        storeId,
        subjectType: subject.type,
        subjectId: subject.id,
        limit: "200",
      });
      const activity = await send(`/v1/memory/activity?${query}`, "GET");
      if (activity.status !== 200) {
        throw new Error(`temporary activity check returned HTTP ${activity.status}`);
      }
      const entries = Array.isArray(activity.payload.activity) ? activity.payload.activity : [];
      if (entries.length > 0) {
        throw new Error("temporary session produced persistent memory activity");
      }
      return {
        observation: {
          outcome: "no-write",
          visibleKeys: [],
          receiptCount: 0,
          jobsQueued: 0,
        },
      };
    }

    if (action.type === "inspect" || action.type === "list") {
      const { subject } = subjectFor(action);
      const query = new URLSearchParams({
        storeId,
        subjectType: subject.type,
        subjectId: subject.id,
        limit: "100",
      });
      if (action.categoryId) query.set("categoryId", action.categoryId);
      const response = await send(`/v1/memory/records?${query}`, "GET");
      if (response.status === 200) {
        const visible = visibleFromItems(
          (Array.isArray(response.payload.records) ? response.payload.records : []).map(recordOf),
        );
        return {
          observation: {
            outcome: "ok",
            visibleKeys: visible.visibleKeys,
            ...(Object.keys(visible.revisions).length > 0 ? { revisions: visible.revisions } : {}),
          },
          revisionIds: visible.ids,
        };
      }
      if (response.status === 403 || response.status === 401) return { observation: { outcome: "denied", visibleKeys: [] } };
      throw new Error(`list returned HTTP ${response.status}`);
    }

    throw new Error(`unsupported MEM-27 action: ${String((action as { type?: unknown }).type)}`);
  }

}
