#!/usr/bin/env node
import { fileURLToPath } from "node:url";

export const REQUIRED_CI_JOBS = ["verify", "integration", "compose"];

function latestRun(runs) {
  return [...runs].sort((a, b) => {
    const created = String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
    return created !== 0 ? created : Number(b.id ?? 0) - Number(a.id ?? 0);
  })[0];
}

export function evaluateCiEvidence(runs, jobsByRun = {}) {
  const successes = [];
  const failed = [];
  const pending = [];
  // A newer failed or running attempt must not be masked by historical success.
  const latest = latestRun(runs);
  for (const run of latest ? [latest] : []) {
    if (run.status !== "completed") {
      pending.push(run);
      continue;
    }
    if (run.conclusion !== "success") {
      failed.push({ run, reason: `CI run concluded ${run.conclusion}` });
      continue;
    }
    const jobs = jobsByRun[run.id] ?? [];
    const missingJobs = REQUIRED_CI_JOBS.filter(
      (name) => !jobs.some((job) => job.name === name && job.conclusion === "success"),
    );
    if (missingJobs.length === 0) {
      successes.push(run);
    } else {
      failed.push({ run, reason: `CI run is missing successful required job(s): ${missingJobs.join(", ")}` });
    }
  }
  if (successes.length > 0) return { state: "success", run: latestRun(successes) };
  if (pending.length > 0) return { state: "pending", run: latestRun(pending) };
  if (failed.length > 0) return { state: "failed", ...failed.sort((a, b) => Number(b.run.id ?? 0) - Number(a.run.id ?? 0))[0] };
  return { state: "missing", run: null };
}

function parseArgs(argv) {
  const options = { dispatchMissing: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--sha") options.sha = argv[++index];
    else if (arg === "--tag") options.tag = argv[++index];
    else if (arg === "--repo") options.repo = argv[++index];
    else if (arg === "--dispatch-missing") options.dispatchMissing = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

async function githubFetch(url, token, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GitHub API ${init.method ?? "GET"} ${url} failed (${response.status}): ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

export async function checkReleaseCi({ sha, tag, repo, token, apiUrl = process.env.GITHUB_API_URL || "https://api.github.com", dispatchMissing = false, fetchImpl = githubFetch }) {
  if (!sha || !repo) throw new Error("--sha and --repo (or GITHUB_REPOSITORY) are required");
  if (!token) throw new Error("GITHUB_TOKEN or GH_TOKEN is required to verify CI evidence");
  const runsPayload = await fetchImpl(
    `${apiUrl}/repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`,
    token,
  );
  const runs = (runsPayload.workflow_runs ?? []).filter((run) => run.head_sha === sha);
  const jobsByRun = {};
  for (const run of runs) {
    if (run.status !== "completed" || run.conclusion !== "success") continue;
    const jobsPayload = await fetchImpl(
      `${apiUrl}/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
      token,
    );
    jobsByRun[run.id] = jobsPayload.jobs ?? [];
  }
  const evidence = evaluateCiEvidence(runs, jobsByRun);
  if (evidence.state === "success") {
    return evidence;
  }
  if (evidence.state === "pending") {
    throw new Error(
      `CI is still running for exact commit ${sha}: ${evidence.run.html_url}. Wait for it to complete, then rerun this release workflow.`,
    );
  }
  if (evidence.state === "failed") {
    throw new Error(
      `Existing CI failed for exact commit ${sha}: ${evidence.reason} (${evidence.run.html_url}). Retry the failed CI jobs or fix the failure; this workflow will not blindly repeat the full suite.`,
    );
  }
  if (dispatchMissing && tag) {
    await fetchImpl(`${apiUrl}/repos/${repo}/actions/workflows/ci.yml/dispatches`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: tag }),
    });
    throw new Error(
      `No existing CI run was found for exact commit ${sha}. Dispatched CI once for ${tag}; wait for it to finish, then rerun this release workflow to reuse its evidence.`,
    );
  }
  throw new Error(
    `No successful CI run exists for exact commit ${sha}. Run CI once for the tagged commit (workflow_dispatch on ci.yml at ${tag ?? sha}), then rerun this release workflow.`,
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const repo = options.repo || process.env.GITHUB_REPOSITORY;
  const evidence = await checkReleaseCi({
    sha: options.sha,
    tag: options.tag,
    repo,
    token,
    dispatchMissing: options.dispatchMissing,
  });
  console.log(
    JSON.stringify(
      {
        ok: true,
        sha: options.sha,
        workflow: "CI",
        runId: evidence.run.id,
        conclusion: evidence.run.conclusion,
        url: evidence.run.html_url,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
