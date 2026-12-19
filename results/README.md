# Run results

Generated Run Bundles are written here by `evals run` (or copied from the artifact store). The directory is git-ignored except for this file, so local evaluation evidence is never committed accidentally.

Each bundle is a self-contained directory:

- `manifest.json` — target configuration with credentials redacted, suite identity, harness version, CLI arguments, git revision and runtime environment.
- `suite.snapshot.json` — immutable snapshot of the suite used for the run.
- `trials.jsonl` — one redacted trial record per line, including execution, grades, dimensions and trajectory.
- `trajectories/` — per-trial ATIF-v1.8 trajectory files.
- `summary.json` — aggregate and per-task scores, coverage, eligibility, failure buckets, latency and cost.
- `qualification-summary.json` — qualification projection for the run.
- `checksums.sha256` and `commit.json` — integrity checksums and the commit marker used by `evals report` to verify release evidence.

Runs also persist metadata to the local SQLite store at `.runtime/evals.db` by default (override with `--db`, disable with `--no-db`). `EVALS_RESULTS_DIR` changes the results root, and hosted deployments copy bundles to the configured artifact store (local filesystem or S3-compatible). Secrets are redacted before bundles are written; capture and redaction boundaries are described in [docs/architecture.md](../docs/architecture.md). Use `evals inspect <bundle>` to read a bundle and `evals report <bundle>` for a portable verdict with deterministic exit codes.
