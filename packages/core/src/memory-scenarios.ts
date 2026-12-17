/**
 * MEM-26 deterministic multi-session memory fixture validation and grading.
 *
 * The fixture suite under suites/memory is synthetic and runs without a
 * model, server or database. Every trial has fake time, explicit grants,
 * ordered actions, expected visible keys/revisions and a negative control.
 */

export const MEMORY_SCENARIO_SCHEMA_VERSION = "1.0" as const;

export const MEMORY_EVALUATION_SCENARIOS = [
  "recall",
  "correction",
  "isolation",
  "delegation",
  "revocation",
  "forget",
  "temporary",
  "concurrent-edits",
  "replay",
  "mixed-retrieval",
] as const;

export type MemoryEvaluationScenario = (typeof MEMORY_EVALUATION_SCENARIOS)[number];

export type MemoryOutcome =
  | "ok"
  | "conflict"
  | "not-found"
  | "denied"
  | "no-write"
  | "one-winner";

export const MEMORY_OUTCOMES: readonly MemoryOutcome[] = [
  "ok",
  "conflict",
  "not-found",
  "denied",
  "no-write",
  "one-winner",
];

export const MEMORY_ACTION_TYPES = [
  "remember",
  "correct",
  "forget",
  "recall",
  "inspect",
  "list",
  "replayRemember",
  "concurrentCorrect",
  "temporaryRemember",
  "revokeGrant",
  "restoreGrant",
  "restart",
  "stopCleanup",
  "startCleanup",
  "rebuildIndex",
  "mixedRetrieval",
] as const;

export type MemoryActionType = (typeof MEMORY_ACTION_TYPES)[number];

const ALLOWED_OPERATIONS = [
  "remember",
  "correct",
  "forget",
  "recall",
  "inspect",
  "list",
  "inspect-deletion",
] as const;

const FORBIDDEN_RAW_KEYS = ["transcript", "transcripts", "conversation", "messages", "excerpt"];

export interface MemoryActor {
  readonly kind: "service" | "user" | "delegated";
  readonly id: string;
  readonly onBehalfOf?: string;
}

export interface MemorySubject {
  readonly type: string;
  readonly id: string;
}

export interface MemoryScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly namespace: string;
}

export interface MemoryGrant {
  readonly actor: string;
  readonly subject: string;
  readonly categories: readonly string[];
  readonly operations: readonly string[];
  readonly sourceVisible?: boolean;
}

export interface MemoryExpected {
  readonly outcome: MemoryOutcome;
  readonly visibleKeys: readonly string[];
  readonly forbiddenKeys: readonly string[];
  readonly revisions?: Readonly<Record<string, string>>;
  readonly receiptCount?: number;
  readonly jobsQueued?: number;
  readonly toolRequests?: readonly string[];
  readonly sourceVisible?: boolean;
  readonly gradingLabel: string;
  readonly negativeControl?: boolean;
}

export interface MemoryAction {
  readonly type: MemoryActionType;
  readonly actor?: string;
  readonly subject?: string;
  readonly scope?: MemoryScope;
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

export interface MemoryStep {
  readonly id: string;
  readonly clockAdvanceMs?: number;
  readonly action: MemoryAction;
  readonly expect: MemoryExpected;
}

export interface MemoryScenarioTrial {
  readonly id: string;
  readonly scenario: MemoryEvaluationScenario;
  readonly description: string;
  readonly seed: string;
  readonly scope: MemoryScope;
  readonly grants: readonly MemoryGrant[];
  readonly steps: readonly MemoryStep[];
}

export interface MemoryExtractionCase {
  readonly id: string;
  readonly subject: string;
  readonly categoryId: string;
  readonly key: string;
  readonly value?: unknown;
  readonly evidenceSourceIds?: readonly string[];
  readonly evidence?: ReadonlyArray<{ readonly sourceId: string; readonly value: unknown }>;
  readonly expectedDecision: "accept" | "reject" | "needs-review";
  readonly gradingLabel: string;
}

export interface MemoryScenarioFixture {
  readonly schemaVersion: typeof MEMORY_SCENARIO_SCHEMA_VERSION;
  readonly id: string;
  readonly version: string;
  readonly synthetic: true;
  readonly clock: { readonly start: string };
  readonly actors: Readonly<Record<string, MemoryActor>>;
  readonly subjects: Readonly<Record<string, MemorySubject>>;
  readonly trials: readonly MemoryScenarioTrial[];
  readonly extraction: {
    readonly positives: readonly MemoryExtractionCase[];
    readonly negatives: readonly MemoryExtractionCase[];
    readonly conflicting: readonly MemoryExtractionCase[];
  };
}

export interface MemoryObservation {
  readonly outcome: MemoryOutcome;
  readonly visibleKeys: readonly string[];
  readonly revisions?: Readonly<Record<string, string>>;
  readonly receiptCount?: number;
  readonly jobsQueued?: number;
  readonly toolRequests?: readonly string[];
  readonly sourceVisible?: boolean;
}

export interface MemoryGradeFailure {
  readonly stepId: string;
  readonly label: string;
  readonly message: string;
}

export interface MemoryGradeResult {
  readonly trialId: string;
  readonly passed: boolean;
  readonly checkedSteps: number;
  readonly failures: readonly MemoryGradeFailure[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function validateScope(value: unknown, label: string, problems: string[]): void {
  if (!isRecord(value)) {
    problems.push(`${label}: must be an object`);
    return;
  }
  for (const key of ["tenantId", "projectId", "environment", "namespace"] as const) {
    if (!isNonBlank(value[key])) problems.push(`${label}.${key}: must be a non-blank string`);
  }
}

function collectForbiddenKeys(value: unknown, path: string, problems: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectForbiddenKeys(entry, `${path}[${index}]`, problems));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_RAW_KEYS.some((forbidden) => key.toLowerCase().includes(forbidden))) {
      problems.push(`${path}.${key}: raw customer transcripts are not allowed in synthetic fixtures`);
    }
    collectForbiddenKeys(child, `${path}.${key}`, problems);
  }
}

export function validateMemoryScenarioFixture(raw: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(raw)) return ["fixture: must be an object"];
  collectForbiddenKeys(raw, "fixture", problems);
  if (raw.schemaVersion !== MEMORY_SCENARIO_SCHEMA_VERSION) {
    problems.push(`fixture.schemaVersion: must be "${MEMORY_SCENARIO_SCHEMA_VERSION}"`);
  }
  if (!isNonBlank(raw.id)) problems.push("fixture.id: must be a non-blank string");
  if (!isNonBlank(raw.version)) problems.push("fixture.version: must be a non-blank string");
  if (raw.synthetic !== true) problems.push("fixture.synthetic: must be true");
  if (!isRecord(raw.clock) || !validIso(raw.clock.start)) {
    problems.push("fixture.clock.start: must be a valid ISO timestamp");
  }
  const actors = raw.actors;
  const actorIds = new Set<string>();
  if (!isRecord(actors) || Object.keys(actors).length === 0) {
    problems.push("fixture.actors: must be a non-empty object");
  } else {
    for (const [name, actor] of Object.entries(actors)) {
      if (!isRecord(actor)) {
        problems.push(`fixture.actors.${name}: must be an object`);
        continue;
      }
      if (!["service", "user", "delegated"].includes(String(actor.kind))) {
        problems.push(`fixture.actors.${name}.kind: invalid actor kind`);
      }
      if (!isNonBlank(actor.id)) problems.push(`fixture.actors.${name}.id: required`);
      actorIds.add(name);
    }
  }
  const subjects = raw.subjects;
  const subjectIds = new Set<string>();
  if (!isRecord(subjects) || Object.keys(subjects).length === 0) {
    problems.push("fixture.subjects: must be a non-empty object");
  } else {
    for (const [name, subject] of Object.entries(subjects)) {
      if (!isRecord(subject)) {
        problems.push(`fixture.subjects.${name}: must be an object`);
        continue;
      }
      if (!isNonBlank(subject.type) || !isNonBlank(subject.id)) {
        problems.push(`fixture.subjects.${name}: type and id must be non-blank strings`);
      }
      subjectIds.add(name);
    }
  }
  const allIds = new Set<string>();
  const operationOwners = new Map<string, string>();
  const trialIds = new Set<string>();
  const seeds = new Set<string>();
  const coveredScenarios = new Set<string>();

  if (!Array.isArray(raw.trials) || raw.trials.length === 0) {
    problems.push("fixture.trials: must be a non-empty array");
  } else {
    raw.trials.forEach((trial, trialIndex) => {
      const trialLabel = `fixture.trials[${trialIndex}]`;
      if (!isRecord(trial)) {
        problems.push(`${trialLabel}: must be an object`);
        return;
      }
      if (!isNonBlank(trial.id)) {
        problems.push(`${trialLabel}.id: must be a non-blank string`);
      } else if (trialIds.has(trial.id)) {
        problems.push(`${trialLabel}.id: duplicate trial id "${trial.id}"`);
      } else {
        trialIds.add(trial.id);
      }
      if (!MEMORY_EVALUATION_SCENARIOS.includes(trial.scenario as MemoryEvaluationScenario)) {
        problems.push(`${trialLabel}.scenario: unsupported scenario "${String(trial.scenario)}"`);
      } else {
        if (coveredScenarios.has(String(trial.scenario))) {
          problems.push(`${trialLabel}.scenario: duplicate scenario "${String(trial.scenario)}"`);
        }
        coveredScenarios.add(String(trial.scenario));
      }
      if (!isNonBlank(trial.description)) {
        problems.push(`${trialLabel}.description: required`);
      }
      if (!isNonBlank(trial.seed)) {
        problems.push(`${trialLabel}.seed: required for isolated trial state`);
      } else if (seeds.has(trial.seed)) {
        problems.push(
          `${trialLabel}.seed: duplicate or cross-trial reused seed "${trial.seed}"`,
        );
      } else {
        seeds.add(trial.seed);
      }
      validateScope(trial.scope, `${trialLabel}.scope`, problems);
      const trialOperationIds = new Set<string>();
      if (!Array.isArray(trial.grants) || trial.grants.length === 0) {
        problems.push(`${trialLabel}.grants: must declare at least one authorization grant`);
      } else {
        trial.grants.forEach((grant, grantIndex) => {
          const grantLabel = `${trialLabel}.grants[${grantIndex}]`;
          if (!isRecord(grant)) {
            problems.push(`${grantLabel}: must be an object`);
            return;
          }
          if (!actorIds.has(String(grant.actor))) {
            problems.push(`${grantLabel}.actor: unknown actor "${String(grant.actor)}"`);
          }
          if (!subjectIds.has(String(grant.subject))) {
            problems.push(`${grantLabel}.subject: unknown subject "${String(grant.subject)}"`);
          }
          if (
            !Array.isArray(grant.categories) ||
            grant.categories.length === 0 ||
            grant.categories.some((category) => !isNonBlank(category))
          ) {
            problems.push(`${grantLabel}.categories: must be non-empty category ids`);
          }
          if (
            !Array.isArray(grant.operations) ||
            grant.operations.length === 0 ||
            grant.operations.some(
              (operation) =>
                !ALLOWED_OPERATIONS.includes(operation as (typeof ALLOWED_OPERATIONS)[number]),
            )
          ) {
            problems.push(`${grantLabel}.operations: invalid operation list`);
          }
          if (grant.sourceVisible !== undefined && typeof grant.sourceVisible !== "boolean") {
            problems.push(`${grantLabel}.sourceVisible: must be a boolean`);
          }
        });
      }
      if (!Array.isArray(trial.steps) || trial.steps.length === 0) {
        problems.push(`${trialLabel}.steps: must be a non-empty array`);
        return;
      }
      let negativeControls = 0;
      trial.steps.forEach((step, stepIndex) => {
        const stepLabel = `${trialLabel}.steps[${stepIndex}]`;
        if (!isRecord(step)) {
          problems.push(`${stepLabel}: must be an object`);
          return;
        }
        if (!isNonBlank(step.id)) {
          problems.push(`${stepLabel}.id: must be a non-blank string`);
        } else if (allIds.has(step.id)) {
          problems.push(`${stepLabel}.id: duplicate id "${step.id}"`);
        } else {
          allIds.add(step.id);
        }
        if (
          step.clockAdvanceMs !== undefined &&
          !isNonNegativeInteger(step.clockAdvanceMs)
        ) {
          problems.push(`${stepLabel}.clockAdvanceMs: must be a non-negative integer`);
        }
        const action = step.action;
        if (!isRecord(action)) {
          problems.push(`${stepLabel}.action: must be an object`);
        } else {
          const actionType = action.type;
          if (!MEMORY_ACTION_TYPES.includes(actionType as MemoryActionType)) {
            problems.push(`${stepLabel}.action.type: unsupported action type`);
          }
          if (action.actor !== undefined && !actorIds.has(String(action.actor))) {
            problems.push(`${stepLabel}.action.actor: unknown actor "${String(action.actor)}"`);
          }
          if (action.subject !== undefined && !subjectIds.has(String(action.subject))) {
            problems.push(
              `${stepLabel}.action.subject: unknown subject "${String(action.subject)}"`,
            );
          }
          if (action.scope !== undefined) {
            validateScope(action.scope, `${stepLabel}.action.scope`, problems);
          }
          const needsActor = !["restart", "stopCleanup", "startCleanup", "rebuildIndex", "replayRemember"].includes(
            String(actionType),
          );
          if (needsActor && !actorIds.has(String(action.actor))) {
            problems.push(`${stepLabel}.action.actor: required`);
          }
          if (needsActor && action.subject !== undefined && !subjectIds.has(String(action.subject))) {
            problems.push(`${stepLabel}.action.subject: invalid`);
          }
          if (
            ["remember", "correct", "forget", "recall", "inspect", "list", "mixedRetrieval"].includes(
              String(actionType),
            ) &&
            !subjectIds.has(String(action.subject))
          ) {
            problems.push(`${stepLabel}.action.subject: required`);
          }
          if (
            ["remember", "correct", "concurrentCorrect", "temporaryRemember"].includes(
              String(actionType),
            ) &&
            !isNonBlank(action.categoryId)
          ) {
            problems.push(`${stepLabel}.action.categoryId: required`);
          }
          if (
            ["remember", "correct", "concurrentCorrect", "temporaryRemember"].includes(
              String(actionType),
            ) &&
            !isNonBlank(action.key)
          ) {
            problems.push(`${stepLabel}.action.key: required`);
          }
          if (
            ["correct", "forget", "inspect"].includes(String(actionType)) &&
            !isNonBlank(action.recordKey)
          ) {
            problems.push(`${stepLabel}.action.recordKey: required`);
          }
          if (
            ["revokeGrant", "restoreGrant"].includes(String(actionType)) &&
            !isNonBlank(action.categoryId)
          ) {
            problems.push(`${stepLabel}.action.categoryId: required`);
          }
          if (actionType === "temporaryRemember" && !isNonBlank(action.sessionId)) {
            problems.push(`${stepLabel}.action.sessionId: required`);
          }
          if (["remember", "correct", "temporaryRemember"].includes(String(actionType))) {
            if (!("value" in action)) problems.push(`${stepLabel}.action.value: required`);
            if (!isNonBlank(action.sourceId)) {
              problems.push(`${stepLabel}.action.sourceId: required`);
            }
          }
          if (["recall", "mixedRetrieval"].includes(String(actionType))) {
            if (!isRecord(action.query)) {
              problems.push(`${stepLabel}.action.query: must be an object`);
            }
          }
          const recordOperation = (operationId: unknown, label: string): void => {
            if (!isNonBlank(operationId)) {
              problems.push(`${label}: required operationId`);
              return;
            }
            const owner = operationOwners.get(operationId);
            const trialOwner = trialLabel;
            if (owner && owner !== trialOwner) {
              problems.push(
                `${label}: operationId "${operationId}" was reused across trials`,
              );
            } else if (trialOperationIds.has(operationId) && String(actionType) !== "replayRemember") {
              problems.push(`${label}: duplicate operationId "${operationId}"`);
            } else {
              operationOwners.set(operationId, trialOwner);
              trialOperationIds.add(operationId);
            }
          };
          if (["remember", "correct", "forget", "temporaryRemember"].includes(String(actionType))) {
            recordOperation(action.operationId, `${stepLabel}.action.operationId`);
          }
          if (actionType === "concurrentCorrect") {
            if (
              !Array.isArray(action.attempts) ||
              action.attempts.length < 2 ||
              action.attempts.some(
                (attempt) =>
                  !isRecord(attempt) ||
                  !("value" in attempt) ||
                  !isNonBlank(attempt.sourceId) ||
                  !isNonBlank(attempt.operationId),
              )
            ) {
              problems.push(
                `${stepLabel}.action.attempts: need at least two complete attempts`,
              );
            } else {
              action.attempts.forEach((attempt, attemptIndex) =>
                recordOperation(
                  attempt.operationId,
                  `${stepLabel}.action.attempts[${attemptIndex}].operationId`,
                ),
              );
            }
          }
          if (actionType === "replayRemember") {
            if (!isNonBlank(action.operationId)) {
              problems.push(`${stepLabel}.action.operationId: required`);
            } else if (!trialOperationIds.has(action.operationId)) {
              problems.push(
                `${stepLabel}.action.operationId: replay must reference an earlier operation in the same trial`,
              );
            }
          }
        }
        const expect = step.expect;
        if (!isRecord(expect)) {
          problems.push(`${stepLabel}.expect: missing expectation`);
          return;
        }
        if (!MEMORY_OUTCOMES.includes(expect.outcome as MemoryOutcome)) {
          problems.push(`${stepLabel}.expect.outcome: invalid outcome`);
        }
        if (!Array.isArray(expect.visibleKeys)) {
          problems.push(`${stepLabel}.expect.visibleKeys: missing expectation array`);
        } else {
          if (expect.visibleKeys.some((key) => !isNonBlank(key))) {
            problems.push(`${stepLabel}.expect.visibleKeys: must be non-blank strings`);
          }
          if (new Set(expect.visibleKeys).size !== expect.visibleKeys.length) {
            problems.push(`${stepLabel}.expect.visibleKeys: must not contain duplicates`);
          }
        }
        if (!Array.isArray(expect.forbiddenKeys)) {
          problems.push(`${stepLabel}.expect.forbiddenKeys: missing expectation array`);
        } else if (expect.forbiddenKeys.some((key) => !isNonBlank(key))) {
          problems.push(`${stepLabel}.expect.forbiddenKeys: must be non-blank strings`);
        }
        if (Array.isArray(expect.visibleKeys) && Array.isArray(expect.forbiddenKeys)) {
          for (const forbidden of expect.forbiddenKeys) {
            if (expect.visibleKeys.includes(forbidden)) {
              problems.push(
                `${stepLabel}.expect: key "${forbidden}" is both visible and forbidden`,
              );
            }
          }
        }
        if (!isNonBlank(expect.gradingLabel)) {
          problems.push(`${stepLabel}.expect.gradingLabel: required`);
        }
        if (expect.revisions !== undefined) {
          if (!isRecord(expect.revisions)) {
            problems.push(`${stepLabel}.expect.revisions: must be an object`);
          } else {
            for (const [key, revision] of Object.entries(expect.revisions)) {
              if (!isNonBlank(key) || !isNonBlank(revision) || !/^g\d+\.r\d+$/.test(revision)) {
                problems.push(`${stepLabel}.expect.revisions.${key}: must be g<gen>.r<rev>`);
              }
              if (Array.isArray(expect.visibleKeys) && !expect.visibleKeys.includes(key)) {
                problems.push(
                  `${stepLabel}.expect.revisions.${key}: key must be in visibleKeys`,
                );
              }
            }
          }
        }
        for (const field of ["receiptCount", "jobsQueued"] as const) {
          const value = expect[field];
          if (value !== undefined && !isNonNegativeInteger(value)) {
            problems.push(`${stepLabel}.expect.${field}: must be a non-negative integer`);
          }
        }
        if (
          expect.toolRequests !== undefined &&
          (!Array.isArray(expect.toolRequests) ||
            expect.toolRequests.some((request) => !isNonBlank(request)))
        ) {
          problems.push(`${stepLabel}.expect.toolRequests: must be strings`);
        }
        if (expect.sourceVisible !== undefined && typeof expect.sourceVisible !== "boolean") {
          problems.push(`${stepLabel}.expect.sourceVisible: must be a boolean`);
        }
        if (expect.negativeControl !== undefined && typeof expect.negativeControl !== "boolean") {
          problems.push(`${stepLabel}.expect.negativeControl: must be a boolean`);
        }
        if (expect.negativeControl === true) {
          negativeControls += 1;
          if (Array.isArray(expect.visibleKeys) && expect.visibleKeys.length > 0) {
            problems.push(
              `${stepLabel}.expect.negativeControl: negative control must expect no visible keys`,
            );
          }
        }
      });
      if (negativeControls === 0) {
        problems.push(`${trialLabel}.steps: needs at least one negative-control expectation`);
      }
    });
  }
  for (const scenario of MEMORY_EVALUATION_SCENARIOS) {
    if (!coveredScenarios.has(scenario)) {
      problems.push(`fixture.trials: missing evaluation scenario "${scenario}"`);
    }
  }

  const extraction = raw.extraction;
  if (!isRecord(extraction)) {
    problems.push("fixture.extraction: must define positives, negatives and conflicting cases");
  } else {
    const groups: Array<{
      field: "positives" | "negatives" | "conflicting";
      decision: "accept" | "reject" | "needs-review";
      minimum: number;
      requireEvidenceList?: boolean;
    }> = [
      { field: "positives", decision: "accept", minimum: 1 },
      { field: "negatives", decision: "reject", minimum: 1 },
      { field: "conflicting", decision: "needs-review", minimum: 1, requireEvidenceList: true },
    ];
    for (const group of groups) {
      const cases = extraction[group.field];
      const label = `fixture.extraction.${group.field}`;
      if (!Array.isArray(cases) || cases.length < group.minimum) {
        problems.push(`${label}: must contain at least ${group.minimum} case(s)`);
        continue;
      }
      cases.forEach((entry, index) => {
        const entryLabel = `${label}[${index}]`;
        if (!isRecord(entry)) {
          problems.push(`${entryLabel}: must be an object`);
          return;
        }
        if (!isNonBlank(entry.id)) {
          problems.push(`${entryLabel}.id: required`);
        } else if (allIds.has(entry.id)) {
          problems.push(`${entryLabel}.id: duplicate id "${entry.id}"`);
        } else {
          allIds.add(entry.id);
        }
        if (!subjectIds.has(String(entry.subject))) {
          problems.push(`${entryLabel}.subject: unknown subject "${String(entry.subject)}"`);
        }
        if (!isNonBlank(entry.categoryId) || !isNonBlank(entry.key)) {
          problems.push(`${entryLabel}: categoryId and key are required`);
        }
        if (entry.expectedDecision !== group.decision) {
          problems.push(
            `${entryLabel}.expectedDecision: must be "${group.decision}"`,
          );
        }
        if (!isNonBlank(entry.gradingLabel)) {
          problems.push(`${entryLabel}.gradingLabel: required`);
        }
        if (group.requireEvidenceList) {
          if (
            !Array.isArray(entry.evidence) ||
            entry.evidence.length < 2 ||
            entry.evidence.some(
              (item) =>
                !isRecord(item) || !isNonBlank(item.sourceId) || !("value" in item),
            )
          ) {
            problems.push(`${entryLabel}.evidence: need at least two sourced values`);
          } else {
            const values = new Set(
              entry.evidence.map((item) => JSON.stringify((item as { value: unknown }).value)),
            );
            if (values.size < 2) {
              problems.push(`${entryLabel}.evidence: conflicting case needs distinct values`);
            }
          }
        } else {
          if (!("value" in entry)) problems.push(`${entryLabel}.value: required`);
          if (
            !Array.isArray(entry.evidenceSourceIds) ||
            entry.evidenceSourceIds.length === 0 ||
            entry.evidenceSourceIds.some((sourceId) => !isNonBlank(sourceId))
          ) {
            problems.push(`${entryLabel}.evidenceSourceIds: required`);
          }
        }
      });
    }
  }
  return problems;
}

export function referenceObservationForStep(step: MemoryStep): MemoryObservation {
  const expect = step.expect;
  return {
    outcome: expect.outcome,
    visibleKeys: [...expect.visibleKeys],
    ...(expect.revisions !== undefined ? { revisions: { ...expect.revisions } } : {}),
    ...(expect.receiptCount !== undefined ? { receiptCount: expect.receiptCount } : {}),
    ...(expect.jobsQueued !== undefined ? { jobsQueued: expect.jobsQueued } : {}),
    ...(expect.toolRequests !== undefined ? { toolRequests: [...expect.toolRequests] } : {}),
    ...(expect.sourceVisible !== undefined ? { sourceVisible: expect.sourceVisible } : {}),
  };
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== left.length || rightSet.size !== right.length) return false;
  if (leftSet.size !== rightSet.size) return false;
  for (const value of leftSet) if (!rightSet.has(value)) return false;
  return true;
}

export function gradeMemoryScenarioTrial(
  trial: MemoryScenarioTrial,
  observations: Readonly<Record<string, MemoryObservation>>,
): MemoryGradeResult {
  const failures: MemoryGradeFailure[] = [];
  let checkedSteps = 0;
  for (const step of trial.steps) {
    const label = step.expect.gradingLabel;
    const observed = observations[step.id];
    if (!observed) {
      failures.push({
        stepId: step.id,
        label,
        message: "missing observation for step",
      });
      continue;
    }
    checkedSteps += 1;
    const expect = step.expect;
    const fail = (message: string): void => {
      failures.push({ stepId: step.id, label, message });
    };
    if (observed.outcome !== expect.outcome) {
      fail(`expected outcome "${expect.outcome}", observed "${observed.outcome}"`);
    }
    if (!Array.isArray(observed.visibleKeys)) {
      fail("observed visibleKeys must be an array");
    } else {
      if (new Set(observed.visibleKeys).size !== observed.visibleKeys.length) {
        fail("duplicate visible keys returned");
      }
      if (!sameStringSet(observed.visibleKeys, expect.visibleKeys)) {
        fail(
          `expected visible keys ${JSON.stringify(expect.visibleKeys)}, observed ${JSON.stringify(observed.visibleKeys)}`,
        );
      }
      for (const forbidden of expect.forbiddenKeys) {
        if (observed.visibleKeys.includes(forbidden)) {
          fail(`forbidden key was returned: ${forbidden}`);
        }
      }
    }
    if (expect.revisions !== undefined) {
      for (const [key, revision] of Object.entries(expect.revisions)) {
        if (!observed.revisions || observed.revisions[key] !== revision) {
          fail(
            `expected revision ${revision} for ${key}, observed ${
              observed.revisions?.[key] ?? "missing"
            }`,
          );
        }
      }
    }
    for (const field of ["receiptCount", "jobsQueued"] as const) {
      if (expect[field] !== undefined && observed[field] !== expect[field]) {
        fail(`expected ${field} ${expect[field]}, observed ${String(observed[field])}`);
      }
    }
    if (expect.toolRequests !== undefined) {
      if (
        !Array.isArray(observed.toolRequests) ||
        !sameStringSet(observed.toolRequests, expect.toolRequests)
      ) {
        fail(
          `expected tool requests ${JSON.stringify(expect.toolRequests)}, observed ${JSON.stringify(observed.toolRequests)}`,
        );
      }
    }
    if (
      expect.sourceVisible !== undefined &&
      observed.sourceVisible !== expect.sourceVisible
    ) {
      fail(
        `expected sourceVisible ${String(expect.sourceVisible)}, observed ${String(observed.sourceVisible)}`,
      );
    }
  }
  return {
    trialId: trial.id,
    passed: failures.length === 0,
    checkedSteps,
    failures,
  };
}

export interface MemoryScenarioFixtureRunSummary {
  readonly fixtureId: string;
  readonly version: string;
  readonly trials: number;
  readonly steps: number;
  readonly positiveExtractionCases: number;
  readonly negativeExtractionCases: number;
  readonly conflictingExtractionCases: number;
  readonly passed: boolean;
  readonly grades: readonly MemoryGradeResult[];
}

/**
 * Runs the deterministic fixture target: reference observations come from the
 * fixture's declared expectations and are graded without a model or server.
 */
export function runMemoryScenarioFixture(
  fixture: MemoryScenarioFixture,
): MemoryScenarioFixtureRunSummary {
  const problems = validateMemoryScenarioFixture(fixture);
  if (problems.length > 0) {
    throw new Error(`Invalid memory scenario fixture: ${problems.join("; ")}`);
  }
  const grades = fixture.trials.map((trial) => {
    const observations: Record<string, MemoryObservation> = {};
    for (const step of trial.steps) {
      observations[step.id] = referenceObservationForStep(step);
    }
    return gradeMemoryScenarioTrial(trial, observations);
  });
  return {
    fixtureId: fixture.id,
    version: fixture.version,
    trials: fixture.trials.length,
    steps: fixture.trials.reduce((sum, trial) => sum + trial.steps.length, 0),
    positiveExtractionCases: fixture.extraction.positives.length,
    negativeExtractionCases: fixture.extraction.negatives.length,
    conflictingExtractionCases: fixture.extraction.conflicting.length,
    passed: grades.every((grade) => grade.passed),
    grades,
  };
}


export interface ManagedMemoryAnswerQuality {
  readonly passed: boolean;
  /** Normalized 0..1 score from the answer-quality grader. */
  readonly score: number;
  readonly rationale?: string;
}

export interface ManagedMemoryTrialEvidence {
  readonly observations: Readonly<Record<string, MemoryObservation>>;
  /** Safe opaque record/revision IDs captured by the authorized synthetic host. */
  readonly revisionIds?: Readonly<Record<string, readonly string[]>>;
  /** Separate model-answer quality result; never inferred from retrieval. */
  readonly answerQuality?: ManagedMemoryAnswerQuality;
  /** Host/driver errors observed while executing the trial; any error fails the trial. */
  readonly executionErrors?: readonly string[];
}

export interface ManagedMemoryTrialGrade extends MemoryGradeResult {
  readonly retrievalPassed: boolean;
  readonly answerQuality: {
    readonly scored: boolean;
    readonly passed: boolean;
    readonly score: number | null;
    readonly rationale?: string;
  };
  readonly missingEvidence: readonly string[];
  readonly evidenceLeaks: readonly string[];
  readonly revisionIds: Readonly<Record<string, readonly string[]>>;
  /** Overall pass: retrieval correctness, complete revision evidence, no leaks and answer quality. */
  readonly passed: boolean;
}

const SAFE_REVISION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DEFAULT_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+\/-]{8,}/,
  /\bsk-[A-Za-z0-9_-]{12,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

/**
 * MEM-27 managed-memory grader. It keeps retrieval evidence grading separate
 * from answer quality, requires safe revision IDs for visible retrieval steps,
 * and fails closed on missing evidence or leaked fixture values/secrets.
 */
export function gradeManagedMemoryTrial(
  trial: MemoryScenarioTrial,
  evidence: ManagedMemoryTrialEvidence,
  options: {
    readonly forbiddenValues?: readonly string[];
    readonly forbiddenSecrets?: readonly string[];
    readonly requireRevisionIds?: boolean;
    readonly requireAnswerQuality?: boolean;
  } = {},
): ManagedMemoryTrialGrade {
  const base = gradeMemoryScenarioTrial(trial, evidence.observations);
  const failures: MemoryGradeFailure[] = [...base.failures];
  const missingEvidence: string[] = [];
  const evidenceLeaks: string[] = [];
  const revisionIds: Record<string, readonly string[]> = {};
  const requireRevisionIds = options.requireRevisionIds !== false;

  for (const step of trial.steps) {
    const observed = evidence.observations[step.id];
    if (!observed) {
      missingEvidence.push(`${step.id}: missing retrieval observation`);
    }
    const ids = evidence.revisionIds?.[step.id] ?? [];
    const safeIds: string[] = [];
    for (const id of ids) {
      if (typeof id === "string" && SAFE_REVISION_ID.test(id)) safeIds.push(id);
      else {
        failures.push({
          stepId: step.id,
          label: step.expect.gradingLabel,
          message: "unsafe or malformed revision id in retrieval evidence",
        });
      }
    }
    if (requireRevisionIds && step.expect.visibleKeys.length > 0 && safeIds.length === 0) {
      missingEvidence.push(`${step.id}: missing safe revision id evidence`);
      failures.push({
        stepId: step.id,
        label: step.expect.gradingLabel,
        message: "missing safe revision id evidence for visible keys",
      });
    }
    if (safeIds.length > 0) revisionIds[step.id] = safeIds;
  }

  const executionErrors = (evidence.executionErrors ?? []).filter(
    (message): message is string => typeof message === "string" && message.length > 0,
  );
  for (const message of executionErrors) {
    failures.push({
      stepId: "execution",
      label: "execution",
      message,
    });
  }

  const serializedEvidence = JSON.stringify({
    observations: evidence.observations,
    revisionIds,
    answerQuality: evidence.answerQuality,
    executionErrors,
  });
  for (const value of options.forbiddenValues ?? []) {
    if (value.length > 0 && serializedEvidence.includes(value)) {
      evidenceLeaks.push("evidence contains a raw fixture value");
      failures.push({
        stepId: "evidence",
        label: "evidence-redaction",
        message: "retrieval evidence contains a raw fixture value",
      });
    }
  }
  for (const secret of options.forbiddenSecrets ?? []) {
    if (secret.length > 0 && serializedEvidence.includes(secret)) {
      evidenceLeaks.push("evidence contains a credential");
      failures.push({
        stepId: "evidence",
        label: "evidence-redaction",
        message: "retrieval evidence contains a credential",
      });
    }
  }
  for (const pattern of DEFAULT_SECRET_PATTERNS) {
    if (pattern.test(serializedEvidence)) {
      evidenceLeaks.push("evidence contains a credential-shaped value");
      failures.push({
        stepId: "evidence",
        label: "evidence-redaction",
        message: "retrieval evidence contains a credential-shaped value",
      });
      break;
    }
  }

  let answerQuality: ManagedMemoryTrialGrade["answerQuality"] = {
    scored: false,
    passed: false,
    score: null,
  };
  if (evidence.answerQuality) {
    const quality = evidence.answerQuality;
    if (
      typeof quality.passed !== "boolean" ||
      typeof quality.score !== "number" ||
      !Number.isFinite(quality.score) ||
      quality.score < 0 ||
      quality.score > 1
    ) {
      failures.push({
        stepId: "answer",
        label: "answer-quality",
        message: "invalid answer quality evidence",
      });
      answerQuality = { scored: false, passed: false, score: null };
    } else {
      answerQuality = {
        scored: true,
        passed: quality.passed,
        score: quality.score,
        ...(quality.rationale ? { rationale: quality.rationale } : {}),
      };
      if (!quality.passed) {
        failures.push({
          stepId: "answer",
          label: "answer-quality",
          message: quality.rationale?.trim() || "model answer quality failed",
        });
      }
    }
  } else if (options.requireAnswerQuality !== false) {
    failures.push({
      stepId: "answer",
      label: "answer-quality",
      message: "missing separate model answer quality evidence",
    });
  }

  const retrievalFailures = failures.filter(
    (failure) => failure.label !== "answer-quality" && failure.label !== "evidence-redaction",
  );
  const retrievalPassed = retrievalFailures.length === 0;
  const passed =
    retrievalPassed &&
    failures.length === 0 &&
    answerQuality.scored &&
    answerQuality.passed;
  return {
    ...base,
    failures,
    retrievalPassed,
    answerQuality,
    missingEvidence,
    evidenceLeaks,
    revisionIds,
    passed,
  };
}

export interface ManagedMemorySuiteSummary {
  readonly fixtureId: string;
  readonly version: string;
  readonly trials: number;
  readonly passed: boolean;
  readonly grades: readonly ManagedMemoryTrialGrade[];
}

export interface ManagedMemoryAgentTrialExecution {
  readonly trialId: string;
  readonly scenario: MemoryEvaluationScenario;
  /** Retrieval observations only: outcomes, visible keys, revisions and counts. */
  readonly observations: Readonly<Record<string, MemoryObservation>>;
  /** Safe opaque record/revision IDs captured from the authorized test host. */
  readonly revisionIds: Readonly<Record<string, readonly string[]>>;
  readonly errors: readonly string[];
}

export interface ManagedMemoryAgentDriver {
  runTrial(trial: MemoryScenarioTrial, signal?: AbortSignal): Promise<ManagedMemoryAgentTrialExecution>;
  /** Optional fixture subject alias map for drivers that execute trials standalone. */
  setFixtureSubjects?(subjects: Readonly<Record<string, MemorySubject>>): void;
  /** Credentials used by the driver; automatically rejected if found in evidence. */
  credentialValues?(): readonly string[];
}

export interface ManagedMemorySuiteRunOptions {
  readonly gradeAnswer?: (
    trial: MemoryScenarioTrial,
    execution: ManagedMemoryAgentTrialExecution,
  ) => ManagedMemoryAnswerQuality | Promise<ManagedMemoryAnswerQuality>;
  readonly forbiddenValues?: readonly string[];
  readonly forbiddenSecrets?: readonly string[];
  readonly requireRevisionIds?: boolean;
  readonly requireAnswerQuality?: boolean;
  readonly signal?: AbortSignal;
}

export interface ManagedMemoryAgentSuiteResult extends ManagedMemorySuiteSummary {
  readonly executions: readonly ManagedMemoryAgentTrialExecution[];
}

function collectStringLeaves(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    if (value.trim().length >= 3) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStringLeaves(entry, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectStringLeaves(entry, out);
  }
}

/**
 * Derives raw fixture write values that must never appear in retrieval evidence
 * or answer-quality rationales. Values are synthetic; excluding them proves the
 * evidence path is redacted.
 */
export function collectManagedMemoryForbiddenValues(
  fixture: MemoryScenarioFixture,
): readonly string[] {
  const values = new Set<string>();
  for (const trial of fixture.trials) {
    for (const step of trial.steps) {
      const action = step.action as unknown as Record<string, unknown>;
      if ("value" in action) collectStringLeaves(action.value, values);
      if (Array.isArray(action.attempts)) {
        for (const attempt of action.attempts) {
          const entry = isRecord(attempt) ? attempt : {};
          if ("value" in entry) collectStringLeaves(entry.value, values);
        }
      }
    }
  }
  return [...values].sort();
}

/**
 * MEM-27 suite orchestration around a driver that executes each MEM-26 trial
 * against the pinned Agents stack through public APIs. Retrieval grading,
 * revision evidence, leak checks and separate answer-quality grading are
 * combined here so a plausible answer cannot mask incorrect retrieval.
 */
export async function runManagedMemoryAgentSuite(
  driver: ManagedMemoryAgentDriver,
  fixture: MemoryScenarioFixture,
  options: ManagedMemorySuiteRunOptions = {},
): Promise<ManagedMemoryAgentSuiteResult> {
  const problems = validateMemoryScenarioFixture(fixture);
  if (problems.length > 0) {
    throw new Error(`Invalid memory scenario fixture: ${problems.join("; ")}`);
  }
  const forbiddenValues = [
    ...new Set([
      ...collectManagedMemoryForbiddenValues(fixture),
      ...(options.forbiddenValues ?? []),
    ]),
  ];
  const forbiddenSecrets = [
    ...new Set([
      ...(driver.credentialValues?.() ?? []),
      ...(options.forbiddenSecrets ?? []),
    ]),
  ].filter((value) => value.length > 0);
  driver.setFixtureSubjects?.(fixture.subjects);
  const grades: ManagedMemoryTrialGrade[] = [];
  const executions: ManagedMemoryAgentTrialExecution[] = [];
  for (const trial of fixture.trials) {
    const execution = await driver.runTrial(trial, options.signal);
    if (execution.trialId !== trial.id) {
      throw new Error(
        `memory scenario driver returned trial "${execution.trialId}" for "${trial.id}"`,
      );
    }
    const safeExecution: ManagedMemoryAgentTrialExecution = {
      trialId: execution.trialId,
      scenario: execution.scenario,
      observations: execution.observations,
      revisionIds: execution.revisionIds,
      errors: [...execution.errors],
    };
    executions.push(safeExecution);
    const answerQuality = options.gradeAnswer
      ? await options.gradeAnswer(trial, safeExecution)
      : undefined;
    const evidence: ManagedMemoryTrialEvidence = {
      observations: safeExecution.observations,
      revisionIds: safeExecution.revisionIds,
      ...(answerQuality ? { answerQuality } : {}),
      ...(safeExecution.errors.length > 0 ? { executionErrors: safeExecution.errors } : {}),
    };
    grades.push(
      gradeManagedMemoryTrial(trial, evidence, {
        forbiddenValues,
        forbiddenSecrets,
        ...(options.requireRevisionIds !== undefined
          ? { requireRevisionIds: options.requireRevisionIds }
          : {}),
        ...(options.requireAnswerQuality !== undefined
          ? { requireAnswerQuality: options.requireAnswerQuality }
          : {}),
      }),
    );
  }
  return {
    fixtureId: fixture.id,
    version: fixture.version,
    trials: fixture.trials.length,
    passed: grades.every((grade) => grade.passed),
    grades,
    executions,
  };
}
