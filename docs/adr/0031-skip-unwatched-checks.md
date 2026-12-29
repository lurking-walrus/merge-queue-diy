# ADR-0031: A check no queue waits for is not fanned out

- Status: Accepted
- Date: 2026-12-29
- Supersedes: [ADR-0027](./0027-wake-ups-and-queue-fan-out.md) in part (what a check's "every base" poke does)

## Context

A finished check names no base branch, so it becomes a `base: null` poke that
is fanned out into one reconcile per base. `decide` reads only the checks named
in `pr_checks` and `required_checks`, yet every finished check was fanned out.

Sampled on one deployment on 2026-12-29 (the latest PR heads of its ten busiest
repositories), about half of all completed check runs carried other names:
secret and license scans, preview-database jobs, test shards behind a summary
job, deploy and release jobs.

## Decision

Ingest names the check on the poke (`checks`). Reconcile already reads the
config file before fanning out; when none of the names is in `pr_checks` or
`required_checks`, it stops there (`unwatched-check`).

- A poke without names (PR, push, sweep, wake-up, command, a status with no
  context) behaves as before, and so does every poke while the config file is
  invalid. One that stands in for others in its batch answers for all their
  names, or for none if any had none.
- What no webhook announces (a resolved conversation, an approval, `strict`
  turned off) used to be noticed by whichever check finished next. A queue with
  a PR waiting on one of those is still looked at for every finished check.
- Ingest does not filter: it makes no GitHub calls and has no config.

## Alternatives

- **Delay the queue and deduplicate check pokes by time window.** SQS FIFO has
  only a queue-wide delay, so every message would be delayed, commands included,
  and in the same sample only 10 to 24% of check completions fell into a window
  shared with another one (2 to 8 seconds).

## Consequences

- Events that can change a decision are handled with no added delay.
- A base other than the default one, after a config change, and a queue whose
  last awaited check was read before GitHub showed it finished, can no longer
  be helped along by an unrelated check. The sweep covers both within 10 minutes.
- A poke that stops here still costs one invocation and the config read.
