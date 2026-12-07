import "dotenv/config";
import { readFile } from "node:fs/promises";

type Json = Record<string, any>;

const base = (process.env.EVALS_API_URL ?? "http://127.0.0.1:4600").replace(/\/+$/, "");
const token = process.env.EVALS_OPERATOR_TOKEN?.trim();

function usage(): never {
  console.error(`Usage:
  evals run --dataset-version <id> --agent <ref> [--agent <ref>] [--k 1]
            [--judge-model deepseek/deepseek-v4.1-flash-1017] [--min-pass 0.8]
            [--print-run-ids]
  evals compare <runId> --baseline <runId>
  evals artifacts <runId> [<runId>...] [--all] [--limit 20]
  evals dataset import <file.json>
  evals prune [--days 30] [--dry-run]

Environment: EVALS_API_URL, EVALS_OPERATOR_TOKEN`);
  process.exit(2);
}

function parse(argv: string[]): {
  command: string;
  positional: string[];
  flags: Map<string, string[]>;
} {
  const [command, ...rest] = argv;
  if (!command) usage();
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!;
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = rest[index + 1];
    const flagValue = next && !next.startsWith("--") ? next : "true";
    if (next && !next.startsWith("--")) index += 1;
    flags.set(key, [...(flags.get(key) ?? []), flagValue]);
  }
  return { command, positional, flags };
}

function flag(flags: Map<string, string[]>, name: string): string | undefined {
  return flags.get(name)?.at(-1);
}

function flagAll(flags: Map<string, string[]>, name: string): string[] {
  return flags.get(name) ?? [];
}

async function request(path: string, init: RequestInit = {}): Promise<Json> {
  if (!token) {
    console.error("EVALS_OPERATOR_TOKEN is required");
    process.exit(2);
  }
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new Error(`Evaluation service is unreachable at ${base}`);
  }
  const raw = await response.text();
  let value: Json = {};
  try { value = raw ? JSON.parse(raw) as Json : {}; } catch { value = {}; }
  if (!response.ok) {
    throw new Error(String(value.error ?? `HTTP ${response.status}`));
  }
  return value;
}

function percent(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${Math.round(value * 100)}%`
    : "—";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRun(runId: string, timeoutSeconds: number): Promise<Json> {
  const deadline = Date.now() + timeoutSeconds * 1_000;
  while (true) {
    const value = await request(`/v1/eval-runs/${encodeURIComponent(runId)}`);
    const run = value.run as Json;
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      return run;
    }
    if (Date.now() >= deadline) throw new Error(`Run ${runId} did not settle in ${timeoutSeconds}s`);
    await sleep(2_000);
  }
}

function printRun(run: Json): void {
  const summary = run.summary as Json;
  console.log(`${run.id}  ${run.status}`);
  console.log(`  cases ${summary.cases}  attempts ${summary.attempts}  pass ${percent(summary.passRate)}  pass@k ${percent(summary.passAtK)}  pass^k ${percent(summary.passPowerK)}`);
  console.log(`  latency p50 ${summary.latencyP50 ?? "—"}ms  tokens ${summary.tokens}`);
  for (const attempt of (run.attempts ?? []) as Json[]) {
    const failed = (attempt.grades ?? []).filter((grade: Json) => !grade.passed);
    if (!failed.length && attempt.status === "completed") continue;
    console.log(`  FAIL ${attempt.caseKey} try ${attempt.attempt}: ${attempt.error ?? failed.map((grade: Json) => grade.criterion).join(", ")}`);
  }
}

async function runCommand(flags: Map<string, string[]>): Promise<number> {
  const datasetVersionId = flag(flags, "dataset-version");
  const agentRefIds = flagAll(flags, "agent");
  if (!datasetVersionId || !agentRefIds.length) usage();
  const k = Number(flag(flags, "k") ?? 1);
  const judgeModel = flag(flags, "judge-model") ?? "deepseek/deepseek-v4.1-flash-1017";
  const minPass = Number(flag(flags, "min-pass") ?? 0);
  const timeoutSeconds = Number(flag(flags, "timeout") ?? 300);
  const created = await request("/v1/eval-runs", {
    method: "POST",
    body: JSON.stringify({ datasetVersionId, agentRefIds, k, judgeModel }),
  });
  const runs = (created.runs ?? []) as Json[];
  console.log(`Started ${runs.length} run${runs.length === 1 ? "" : "s"} in batch ${created.batchId}`);
  if (flag(flags, "print-run-ids") === "true") {
    for (const run of runs) console.log(`RUN_ID ${run.id}`);
  }
  let failed = false;
  for (const run of runs) {
    const detail = await waitForRun(String(run.id), timeoutSeconds);
    printRun(detail);
    const summary = detail.summary as Json;
    const passRate = summary?.passRate;
    const failedAttempts = Number(summary?.failed ?? 0);
    if (detail.status !== "completed" || failedAttempts > 0 ||
        (typeof passRate === "number" && passRate < minPass)) {
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

async function compareCommand(positional: string[], flags: Map<string, string[]>): Promise<number> {
  const candidateId = positional[0];
  const baselineId = flag(flags, "baseline");
  if (!candidateId || !baselineId) usage();
  const value = await request(
    `/v1/eval-runs/${encodeURIComponent(candidateId)}/compare?baseline=${encodeURIComponent(baselineId)}`,
  );
  const comparison = value.comparison as Json;
  console.log(`baseline ${comparison.baselineRunId}  pass ${percent((comparison.baseline as Json).passRate)}`);
  console.log(`candidate ${comparison.candidateRunId}  pass ${percent((comparison.candidate as Json).passRate)}`);
  console.log(`fixed ${comparison.fixed}  regressed ${comparison.regressed}  unchanged ${comparison.unchanged}  new ${comparison.newCases}  missing ${comparison.missingCases}`);
  for (const item of (comparison.cases ?? []) as Json[]) {
    if (item.status === "regressed" || item.status === "fixed") {
      console.log(`  ${String(item.status).toUpperCase()} ${item.caseKey}`);
    }
  }
  return Number(comparison.regressed ?? 0) > 0 ? 1 : 0;
}

async function datasetCommand(positional: string[]): Promise<number> {
  if (positional[0] !== "import" || !positional[1]) usage();
  const file = positional[1]!;
  const raw = JSON.parse(await readFile(file, "utf8")) as Json;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const product = typeof raw.product === "string" ? raw.product.trim() : "agents";
  const description = typeof raw.description === "string" ? raw.description : null;
  if (!name || !Array.isArray(raw.cases) || !raw.cases.length) {
    throw new Error("Dataset import requires a name and a non-empty cases array");
  }
  const listed = await request("/v1/eval-datasets");
  const existing = ((listed.datasets ?? []) as Json[]).find((dataset) => dataset.name === name);
  let datasetId: string;
  let versionId: string;
  let version: number;
  if (!existing) {
    const created = await request("/v1/eval-datasets", {
      method: "POST",
      body: JSON.stringify({ name, product, ...(description ? { description } : {}) }),
    });
    const dataset = created.dataset as Json;
    datasetId = String(dataset.id);
    const detail = await request(`/v1/eval-datasets/${encodeURIComponent(datasetId)}`);
    const first = (detail.dataset as Json).versions[0] as Json;
    versionId = String(first.id);
    version = Number(first.version);
  } else {
    datasetId = String(existing.id);
    const detail = await request(`/v1/eval-datasets/${encodeURIComponent(datasetId)}`);
    const latest = (detail.dataset as Json).versions[0] as Json;
    const created = await request(`/v1/eval-datasets/${encodeURIComponent(datasetId)}/versions`, {
      method: "POST",
      body: JSON.stringify({ copyFromVersionId: latest.id }),
    });
    const next = created.dataset as Json;
    versionId = String(created.versionId ?? (next.versions[0] as Json).id);
    version = Number(created.version ?? (next.versions[0] as Json).version);
  }
  let createdCases = 0;
  let updatedCases = 0;
  const detail = await request(`/v1/eval-datasets/${encodeURIComponent(datasetId)}`);
  const current = ((detail.dataset as Json).versions as Json[])
    .find((item) => item.id === versionId) as Json;
  const byKey = new Map(((current.cases ?? []) as Json[]).map((item) => [String(item.key), item]));
  for (const item of raw.cases as Json[]) {
    const key = String(item.key ?? "");
    if (!key) throw new Error("Every imported case requires a key");
    const payload = JSON.stringify({
      key,
      name: item.name,
      turns: item.turns,
      graders: item.graders ?? [],
      tags: item.tags ?? [],
      severity: item.severity ?? "medium",
    });
    const known = byKey.get(key);
    if (known) {
      await request(`/v1/eval-cases/${encodeURIComponent(String(known.id))}`, {
        method: "PATCH",
        body: payload,
      });
      updatedCases += 1;
    } else {
      await request(`/v1/eval-dataset-versions/${encodeURIComponent(versionId)}/cases`, {
        method: "POST",
        body: payload,
      });
      createdCases += 1;
    }
  }
  console.log(`Imported ${name} v${version} (${createdCases} created, ${updatedCases} updated)`);
  console.log(`  dataset ${datasetId}`);
  console.log(`  version ${versionId}`);
  return 0;
}

async function artifactsCommand(positional: string[], flags: Map<string, string[]>): Promise<number> {
  const all = flag(flags, "all") === "true";
  const limit = Number(flag(flags, "limit") ?? 20);
  if (!all && !positional.length) usage();
  let targets = positional;
  if (all) {
    const value = await request(`/v1/eval-runs?limit=${encodeURIComponent(String(limit))}`);
    targets = ((value.runs ?? []) as Json[])
      .filter((run) => ["completed", "failed", "cancelled"].includes(String(run.status)))
      .map((run) => String(run.id));
  }
  let failures = 0;
  for (const runId of targets) {
    try {
      const value = await request(`/v1/eval-runs/${encodeURIComponent(runId)}/artifacts`, {
        method: "POST",
      });
      const artifacts = value.artifacts as Json;
      console.log(`${runId}  ${artifacts.jobName}  ${(artifacts.files as Json[] | undefined)?.length ?? 0} files`);
      console.log(`  ${artifacts.directory}`);
    } catch (error) {
      failures += 1;
      console.error(`${runId}  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failures ? 1 : 0;
}

async function pruneCommand(flags: Map<string, string[]>): Promise<number> {
  const days = flag(flags, "days");
  const dryRun = flag(flags, "dry-run") === "true";
  const value = await request("/v1/eval-artifacts/prune", {
    method: "POST",
    body: JSON.stringify({
      ...(days ? { days: Number(days) } : {}),
      dryRun,
    }),
  });
  const prune = value.prune as Json;
  const entries = (prune.deleted ?? []) as Json[];
  console.log(`${dryRun ? "Would delete" : "Deleted"} ${entries.length} director${entries.length === 1 ? "y" : "ies"} · ${Number(prune.bytes ?? 0).toLocaleString()} bytes · older than ${String(prune.cutoff)}`);
  for (const entry of entries) {
    console.log(`  ${String(entry.path)} (${Number(entry.bytes ?? 0).toLocaleString()} bytes)`);
  }
  const failed = (prune.failed ?? []) as Json[];
  for (const entry of failed) {
    console.error(`  FAILED ${String(entry.path)}: ${String(entry.error)}`);
  }
  return failed.length ? 1 : 0;
}

const parsed = parse(process.argv.slice(2));
try {
  let code: number;
  if (parsed.command === "run") code = await runCommand(parsed.flags);
  else if (parsed.command === "compare") code = await compareCommand(parsed.positional, parsed.flags);
  else if (parsed.command === "artifacts") code = await artifactsCommand(parsed.positional, parsed.flags);
  else if (parsed.command === "dataset") code = await datasetCommand(parsed.positional);
  else if (parsed.command === "prune") code = await pruneCommand(parsed.flags);
  else usage();
  process.exit(code);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
