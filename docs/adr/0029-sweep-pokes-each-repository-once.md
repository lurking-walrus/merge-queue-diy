# ADR-0029: The sweep pokes each repository once

- Status: Accepted
- Date: 2026-12-24
- Supersedes: [ADR-0027](./0027-wake-ups-and-queue-fan-out.md) in part (its sweep paragraph)

## Context

ADR-0027 had the 10-minute sweep poke every stored queue directly, and every
stored repository once with `base: null` so that bases with new PRs are found.
The `base: null` fan-out already sends a poke to every stored base as well as
every base with an open PR, so each stored queue was reconciled twice per sweep
(`sweep:<epoch>` and `sweep:<epoch>><base>` are different messages).

Measured on one deployment over Dec 21 to 24, 2026: sweep reconciles were 69%
of the Reconcile function's time, and the function was more than half of the
account's free Lambda compute.

## Decision

The sweep sends one `base: null` poke per repository that has a stored queue,
and nothing else. Its fan-out reaches every stored queue once.

## Consequences

- Every known queue is still looked at every 10 minutes; a missed webhook is
  still repaired within one sweep.
- A repository whose config file has been removed is settled by its fan-out
  (`disabled`) instead of by one poke per stored queue, with the same effect:
  stored state is left untouched.
- About half the sweep's reconciles go away.
