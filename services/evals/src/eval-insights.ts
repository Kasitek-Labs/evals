import type { EvalRunDetail } from "./eval-store.js";
import { summarizeRun, type EvalRunSummary } from "./eval-summary.js";
import { attemptIsGraded, attemptPassed } from "./eval-attempt.js";

type Json = Record<string, unknown>;
export type EvalAttemptRecord = EvalRunDetail["attempts"][number];

export interface EvalCaseInsight {
  caseKey: string;
  caseName: string;
  severity: string;
  tags: string[];
  attempts: number;
  graded: number;
  passed: number;
  failed: number;
  passRate: number | null;
  passAtK: boolean | null;
  passPowerK: boolean | null;
  averageScore: number | null;
  averageLatencyMs: number | null;
  tokens: number;
  turns: number;
  toolCalls: number;
}

export interface EvalGraderInsight {
  criterion: string;
  graderType: string;
  passed: number;
  failed: number;
  averageScore: number | null;
  representativeFailure: string | null;
}

export interface EvalToolInsight {
  name: string;
  calls: number;
  failed: number;
}

export interface EvalFailureInsight {
  caseKey: string;
  caseName: string;
  attempt: number;
  attemptId: string;
  criterion: string;
  graderType: string;
  score: number | null;
  rationale: string | null;
  evidence: Json;
}

export interface EvalRunInsights {
  summary: EvalRunSummary;
  outcomes: {
    casesPassed: number;
    casesTotal: number;
    attemptsPassed: number;
    attemptsGraded: number;
    averageScore: number | null;
    passRateInterval: { low: number; high: number; confidence: 0.95 } | null;
  };
  totals: {
    turns: number;
    operations: number;
    toolCalls: number;
    modelCalls: number;
    failedOperations: number;
    events: number;
  };
  cases: EvalCaseInsight[];
  graders: EvalGraderInsight[];
  tools: EvalToolInsight[];
  failures: EvalFailureInsight[];
}

interface AttemptStats {
  attempt: EvalAttemptRecord;
  graded: boolean;
  passed: boolean;
  scores: number[];
  turns: number;
  operations: number;
  events: number;
  toolCalls: number;
  modelCalls: number;
  failedOperations: number;
}

function objects(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.filter((item): item is Json => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

export function traceTurns(attempt: EvalAttemptRecord): Array<{
  task: Json | null;
  operations: Json[];
  events: Json[];
}> {
  const trace = attempt.trace as { turns?: unknown } | null;
  return objects(trace?.turns).map((turn) => ({
    task: turn.task && typeof turn.task === "object" && !Array.isArray(turn.task)
      ? turn.task as Json
      : null,
    operations: objects(turn.operations),
    events: objects(turn.events),
  }));
}

function average(values: number[]): number | null {
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
}

function attemptStats(attempt: EvalAttemptRecord): AttemptStats {
  const turns = traceTurns(attempt);
  const operations = turns.flatMap((turn) => turn.operations);
  const scores = attempt.grades
    .map((grade) => grade.score)
    .filter((score): score is number => typeof score === "number" && Number.isFinite(score));
  const toolCalls = operations.filter((operation) =>
    String(operation.kind ?? "").toLowerCase() === "tool").length;
  const modelCalls = operations.filter((operation) =>
    String(operation.kind ?? "").toLowerCase() === "model").length;
  const failedOperations = operations.filter((operation) =>
    ["failed", "error", "uncertain", "incomplete", "refused"].includes(
      String(operation.state ?? "").toLowerCase(),
    )).length;
  return {
    attempt,
    graded: attemptIsGraded(attempt),
    passed: attemptPassed(attempt),
    scores,
    turns: turns.length,
    operations: operations.length,
    events: turns.reduce((total, turn) => total + turn.events.length, 0),
    toolCalls,
    modelCalls,
    failedOperations,
  };
}

function caseInsights(stats: AttemptStats[]): EvalCaseInsight[] {
  const groups = new Map<string, AttemptStats[]>();
  for (const item of stats) {
    const key = item.attempt.caseKey;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.entries()].map(([caseKey, items]) => {
    const first = items[0]!.attempt;
    const graded = items.filter((item) => item.graded);
    const passed = graded.filter((item) => item.passed).length;
    const scores = graded.flatMap((item) => item.scores);
    const latencies = items
      .map((item) => item.attempt.latencyMs)
      .filter((value): value is number => typeof value === "number");
    return {
      caseKey,
      caseName: first.caseName,
      severity: first.severity,
      tags: first.tags,
      attempts: items.length,
      graded: graded.length,
      passed,
      failed: graded.length - passed,
      passRate: graded.length ? passed / graded.length : null,
      passAtK: graded.length ? passed > 0 : null,
      passPowerK: graded.length ? passed === graded.length : null,
      averageScore: average(scores),
      averageLatencyMs: average(latencies),
      tokens: items.reduce((total, item) => total + (item.attempt.tokens ?? 0), 0),
      turns: items.reduce((total, item) => total + item.turns, 0),
      toolCalls: items.reduce((total, item) => total + item.toolCalls, 0),
    };
  }).sort((left, right) => left.caseKey.localeCompare(right.caseKey));
}

function graderInsights(stats: AttemptStats[]): EvalGraderInsight[] {
  const groups = new Map<string, {
    criterion: string;
    graderType: string;
    passed: number;
    failed: number;
    scores: number[];
    representativeFailure: string | null;
  }>();
  for (const item of stats) {
    for (const grade of item.attempt.grades) {
      const key = `${grade.graderType}\u0000${grade.criterion}`;
      const group = groups.get(key) ?? {
        criterion: grade.criterion,
        graderType: grade.graderType,
        passed: 0,
        failed: 0,
        scores: [],
        representativeFailure: null,
      };
      if (grade.passed) group.passed += 1;
      else {
        group.failed += 1;
        if (group.representativeFailure == null && grade.rationale) {
          group.representativeFailure = grade.rationale;
        }
      }
      if (typeof grade.score === "number" && Number.isFinite(grade.score)) {
        group.scores.push(grade.score);
      }
      groups.set(key, group);
    }
  }
  return [...groups.values()]
    .map((group) => ({
      criterion: group.criterion,
      graderType: group.graderType,
      passed: group.passed,
      failed: group.failed,
      averageScore: average(group.scores),
      representativeFailure: group.representativeFailure,
    }))
    .sort((left, right) =>
      right.failed - left.failed ||
      right.passed - left.passed ||
      left.criterion.localeCompare(right.criterion));
}

function toolInsights(stats: AttemptStats[]): EvalToolInsight[] {
  const groups = new Map<string, { calls: number; failed: number }>();
  for (const item of stats) {
    for (const turn of traceTurns(item.attempt)) {
      for (const operation of turn.operations) {
        if (String(operation.kind ?? "").toLowerCase() !== "tool") continue;
        const name = String(operation.name ?? operation.label ?? "unknown");
        const group = groups.get(name) ?? { calls: 0, failed: 0 };
        group.calls += 1;
        if (["failed", "error", "uncertain", "incomplete", "refused"].includes(
          String(operation.state ?? "").toLowerCase(),
        )) {
          group.failed += 1;
        }
        groups.set(name, group);
      }
    }
  }
  return [...groups.entries()]
    .map(([name, group]) => ({ name, calls: group.calls, failed: group.failed }))
    .sort((left, right) => right.calls - left.calls || left.name.localeCompare(right.name));
}

function failures(stats: AttemptStats[]): EvalFailureInsight[] {
  const items: EvalFailureInsight[] = [];
  for (const item of stats) {
    if (item.attempt.status === "skipped") continue;
    for (const grade of item.attempt.grades) {
      if (grade.passed) continue;
      items.push({
        caseKey: item.attempt.caseKey,
        caseName: item.attempt.caseName,
        attempt: item.attempt.attempt,
        attemptId: item.attempt.id,
        criterion: grade.criterion,
        graderType: grade.graderType,
        score: grade.score,
        rationale: grade.rationale,
        evidence: grade.evidence,
      });
    }
  }
  return items.sort((left, right) =>
    left.caseKey.localeCompare(right.caseKey) ||
    left.attempt - right.attempt ||
    left.criterion.localeCompare(right.criterion));
}

export function wilsonInterval(
  successes: number,
  total: number,
  z = 1.96,
): { low: number; high: number; confidence: 0.95 } | null {
  if (!Number.isFinite(successes) || !Number.isFinite(total) || total <= 0) return null;
  if (successes < 0 || successes > total) return null;
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denominator;
  const margin = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total)) / denominator;
  return {
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
    confidence: 0.95,
  };
}

export function buildRunInsights(detail: EvalRunDetail): EvalRunInsights {
  const stats = detail.attempts.map(attemptStats);
  const scores = stats.flatMap((item) => item.scores);
  const cases = caseInsights(stats);
  const gradedAttempts = stats.filter((item) => item.graded);
  return {
    summary: summarizeRun(detail),
    outcomes: {
      casesPassed: cases.filter((item) => item.passPowerK === true).length,
      casesTotal: cases.length,
      attemptsPassed: gradedAttempts.filter((item) => item.graded && item.passed).length,
      attemptsGraded: gradedAttempts.length,
      averageScore: average(scores),
      passRateInterval: wilsonInterval(
        gradedAttempts.filter((item) => item.graded && item.passed).length,
        gradedAttempts.length,
      ),
    },
    totals: {
      turns: stats.reduce((total, item) => total + item.turns, 0),
      operations: stats.reduce((total, item) => total + item.operations, 0),
      toolCalls: stats.reduce((total, item) => total + item.toolCalls, 0),
      modelCalls: stats.reduce((total, item) => total + item.modelCalls, 0),
      failedOperations: stats.reduce((total, item) => total + item.failedOperations, 0),
      events: stats.reduce((total, item) => total + item.events, 0),
    },
    cases,
    graders: graderInsights(stats),
    tools: toolInsights(stats),
    failures: failures(stats),
  };
}
