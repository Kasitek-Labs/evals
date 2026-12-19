# Contributing to KasiTek Labs Evals

Thanks for your interest in contributing to **KasiTek Labs Evals**.

This project follows the [KasiTek Labs Code of Conduct](https://github.com/Kasitek-Labs/.github/blob/main/CODE_OF_CONDUCT.md).

## Finding something to work on

- Browse open issues on the [contribute page](https://github.com/Kasitek-Labs/evals/contribute) (`good first issue` and `help wanted`).
- For questions, new grader/adapter ideas, or larger proposals, start a thread in [KasiTek Labs Discussions](https://github.com/orgs/Kasitek-Labs/discussions) before opening a large PR.
- Comment on an issue before starting work so efforts aren't duplicated.

## Local setup

Requires **Node.js 24+** and **pnpm 10+**.

```bash
git clone https://github.com/Kasitek-Labs/evals.git
cd evals
pnpm install
pnpm build
```

## Verification

Run the full verification suite before opening a pull request:

```bash
pnpm verify
```

This runs boundary checks (`pnpm check:boundaries`), TypeScript build and typechecking (`pnpm typecheck`), Vitest tests (`pnpm test`), and offline validation of the smoke, template, and regression suites.

To start the local headless API server during development:

```bash
pnpm serve
```

## Architecture & guidelines

- Read [architecture](docs/architecture.md) and [contracts and schemas](docs/contracts.md) before changing bundle formats or adapter interfaces.
- Keep credentials out of run bundles and committed files.
- Keep pull requests focused on one logical change and include tests for new graders, adapters, or CLI commands.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make your changes and run `pnpm verify`.
3. Open a pull request against `main` describing what changed, why, and how you verified it.

## Security

Do not open public issues for security vulnerabilities. See [SECURITY.md](SECURITY.md).
