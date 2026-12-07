# KasiTek Evals Harness (`kasitek-evals-harness`)

Standalone repository for the KasiTek agent evaluation control plane (`services/evals`) and evaluation web UI (`apps/evals`), separated from the `kastek` monorepo.

## Packages

- [`services/evals`](./services/evals) (`@kasitek/evals-service`) — Evaluation control-plane API, PostgreSQL migrations (`evals.*`), sandbox/environment registry, dataset & attempt runner, deterministic + LLM judge graders, Harbor-style job bundle exporter, CLI, and release gate.
- [`apps/evals`](./apps/evals) (`@kasitek/evals`) — React/Vite evaluation dashboard and proxy server for managing environments/sandboxes, datasets, runs, interactive agent chat, and outcomes.

## Quick Commands

```sh
pnpm install
pnpm typecheck
pnpm build
pnpm test
```
