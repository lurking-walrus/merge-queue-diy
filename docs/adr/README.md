# Architecture Decision Records

An ADR captures a single architectural decision: its context, the choice made,
and the consequences. They give future maintainers (human or AI) the _why_, so
decisions aren't silently undone.

## Format

Each record uses a short [MADR](https://adr.github.io/madr/)-style template:

```
# ADR-NNNN: Title

- Status: Proposed | Accepted | Superseded by ADR-XXXX
- Date: YYYY-MM-DD

## Context
## Decision
## Consequences
```

## Process

1. Copy the format above into `NNNN-short-title.md` (next number).
2. Open it as `Proposed` in a PR; mark `Accepted` when merged.
3. Never edit an `Accepted` ADR's decision — supersede it with a new ADR.
4. Add the new file to the Index table below. CI
   (`scripts/check-adr-index.sh`) fails the PR if two files share a number or
   if any file is missing from the index.

## Index

| ADR | Title | Status |
|-----|-------|--------|
| [0001](./0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](./0002-package-manager-pnpm-pinned.md) | Pin the package manager (pnpm 10.x via `packageManager`) | Superseded by ADR-0028 |
| [0003](./0003-node-version-pinning.md) | Pin Node.js 24 LTS via `.nvmrc` and `engines` | Accepted |
| [0004](./0004-biome-for-lint-and-format.md) | Use Biome for linting and formatting | Accepted |
| [0005](./0005-data-layer-drizzle-neon.md) | Use Drizzle ORM with Neon serverless Postgres | Superseded by ADR-0026 |
| [0006](./0006-type-safe-env.md) | Validate environment variables at the boundary | Superseded by ADR-0026 |
| [0007](./0007-server-actions-next-safe-action.md) | Use next-safe-action for Server Actions | Superseded by ADR-0026 |
| [0008](./0008-e2e-local-only.md) | Run Playwright E2E locally, not in CI | Superseded by ADR-0017 |
| [0009](./0009-security-headers.md) | Set baseline HTTP security headers | Superseded by ADR-0026 |
| [0010](./0010-unit-testing-vitest.md) | Unit test with Vitest in a Node environment | Accepted |
| [0011](./0011-local-postgres-neon-dual-driver.md) | Local Postgres in dev, Neon in prod (dual driver) | Superseded by ADR-0026 |
| [0012](./0012-auth-better-auth.md) | Authentication with better-auth (self-hosted) | Superseded by ADR-0026 |
| [0013](./0013-stripe-billing.md) | Stripe subscription billing, feature-flagged by env | Superseded by ADR-0026 |
| [0014](./0014-content-security-policy.md) | Add a nonce-based Content-Security-Policy in middleware | Superseded by ADR-0026 |
| [0015](./0015-legal-disclosures-scaffolding.md) | Legal-disclosure page scaffolding (ToS, Privacy, AUP, AI Disclosure, Cookies) | Superseded by ADR-0026 |
| [0016](./0016-database-migration-automation.md) | Automated migration deploy, CI validation, and optional Neon preview branches | Superseded by ADR-0026 |
| [0017](./0017-e2e-in-ci-for-dependabot.md) | Run E2E in CI for Dependabot PRs (auto-merge safety net) | Superseded by ADR-0024 |
| [0018](./0018-reusable-ci-workflows.md) | Centralize CI & Dependabot automation in reusable workflows | Accepted |
| [0019](./0019-subdomain-default-domains.md) | New apps default to a subdomain of one shared zone | Superseded by ADR-0026 |
| [0020](./0020-design-system.md) | UI on the @kornorg/design-system package | Superseded by ADR-0026 |
| [0021](./0021-production-render-smoke.md) | Production-render smoke test in CI | Superseded by ADR-0026 |
| [0022](./0022-ai-model-access-tiers.md) | AI model access — subscription CLIs for local dev, API keys for deployment | Superseded by ADR-0026 |
| [0023](./0023-aws-sst-deploy.md) | Deploy to AWS with SST v4 + OpenNext instead of Vercel | Accepted |
| [0024](./0024-e2e-local-only.md) | Run Playwright E2E locally, never in GitHub Actions | Superseded by ADR-0026 |
| [0025](./0025-typescript-7.md) | TypeScript 7 (native compiler) and its tsconfig conventions | Accepted |
| [0026](./0026-merge-queue-service-architecture.md) | Merge queue as an event-driven Lambda service, not a Next.js app | Accepted |
| [0027](./0027-wake-ups-and-queue-fan-out.md) | Wake-ups through EventBridge Scheduler; "every base" pokes are only fanned out | Accepted (sweep paragraph superseded by ADR-0029) |
| [0028](./0028-package-manager-pnpm-12.md) | Pin pnpm 12.x via `packageManager` | Proposed |
| [0029](./0029-sweep-pokes-each-repository-once.md) | The sweep pokes each repository once | Accepted |
| [0030](./0030-rerun-lost-jobs.md) | Re-run a CI job once when its machine went away | Accepted |
| [0031](./0031-skip-unwatched-checks.md) | A check no queue waits for is not fanned out | Accepted |
