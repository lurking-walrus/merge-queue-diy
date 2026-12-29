# AGENTS.md

This project's agent guidance lives in [`CLAUDE.md`](./CLAUDE.md) — read it first.

[`PROJECT_CONTEXT.md`](./PROJECT_CONTEXT.md) records this project's purpose, data,
authority boundaries and verification. Read it before changing anything.

Quick pointers for any coding agent:

- **What this is:** a merge queue GitHub App. Design in `docs/DESIGN.md`.
- **Before committing:** `pnpm check:fix && pnpm test`. A commit hook enforces this.
- **`src/core` stays pure** — no I/O, no clock. New behaviour gets a scenario
  in `src/sim/scenarios.test.ts`.
- **Public repository:** no account ids, org names, domains, keys or tokens in
  source, tests or docs. Add new env vars to both `src/env.ts` and `.env.example`.
- **Foundational changes:** read the relevant ADR in `docs/adr/` first; add a
  superseding ADR when you change a decision.
- **Archive:** `docs/archive/` is historical record, not current truth.
- **Infrastructure:** read `docs/agent.md` before adding cloud resources.

## AWS access

Never ask the owner to sign in to AWS, and never use a stored access key. Reach AWS through GitHub Actions with OIDC.

This repository is public, and so are its Actions logs. Never commit or print an account ID, role ARN, key or token: keep them in repository secrets.
