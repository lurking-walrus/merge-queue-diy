# Project context

What the code, README, ADRs and workflows in this repository show. "Unknown"
means nothing here records it; don't fill it in by assumption. This repository is
public: keep deployment values and private details out of this file.

## Ownership and purpose

- **Project owner:** the repository owner (copyright holder in [`LICENSE`](./LICENSE))
- **Technical owner:** unknown
- **Purpose and intended users:** a self-hosted GitHub App giving private
  repositories a batched merge queue where GitHub's own is not available. Each
  adopter registers their own App and deploys to their own AWS account
  ([`README.md`](./README.md), [`docs/DESIGN.md`](./docs/DESIGN.md)).
- **Primary value / success measure:** pull requests are tested together before
  they land, at about one CI run per pull request plus one per batch (README,
  "Why"). No numeric target is recorded.
- **Lifecycle:** running; the README reports it deployed and enforcing on a real
  private repository

## Data and security

- **Data classification:** the source is public (MIT). No classification of
  runtime data is recorded.
- **Sensitive data handled:** the GitHub App private key and the webhook secret,
  both `sst secret set` values, never committed
- **Systems of record:** GitHub (pull requests, checks, per-repository
  `.github/merge-queue.yml`); DynamoDB for queue state and for the record of
  re-run jobs
- **Authentication / authorization boundary:** webhooks must carry a valid
  signature and come from an allowed owner; fork pull requests are never queued;
  only owner, member and collaborator comments are commands
  ([`docs/DESIGN.md`](./docs/DESIGN.md) §12)
- **Security and privacy runbooks:** [`SECURITY.md`](./SECURITY.md) for reporting;
  no privacy runbook

## Authority boundaries

- **Approved external actions:** none recorded
- **Actions requiring explicit owner approval:** creating accounts, DNS records,
  paid or billable resources, public endpoints or production data changes
  ([`docs/agent.md`](./docs/agent.md), [`CLAUDE.md`](./CLAUDE.md))
- **Production change path:** [`deploy.yml`](./.github/workflows/deploy.yml)
  deploys on a push to `main` through GitHub OIDC, only when the repository
  variable `AWS_DEPLOY_ENABLED` is `true`. Operators may instead deploy a pinned
  commit from elsewhere. Rollback: [`docs/setup/README.md`](./docs/setup/README.md#rolling-back)
- **Incident owner and escalation path:** unknown

## Non-negotiable product rules

- The landed tree must equal the tested tree; if not, the queue freezes.
- `src/core` stays pure: no I/O, clock or randomness.
- Webhook events are hints; decisions use what is read back from GitHub.
- The app never clones, builds or runs repository code.
- No account ids, organization or repository names, domains, keys or tokens in
  source, tests or docs.

## Project-specific verification

- **Required checks:** locally `pnpm check`, `pnpm typecheck`, `pnpm test`;
  CI is [`ci.yml`](./.github/workflows/ci.yml),
  [`lockfile.yml`](./.github/workflows/lockfile.yml) and
  [`deploy-guards.yml`](./.github/workflows/deploy-guards.yml)
- **Production verification:** `pnpm queue:plan` is a read-only dry run;
  new repositories start in shadow mode
  ([`docs/setup/repository.md`](./docs/setup/repository.md)). No observation
  period is recorded.
- **Known risks / active constraints:** `strict` branch protection must be off on
  a queued branch, and nothing else may update or auto-merge pull requests there
  (README, "Requirements")
