# ADR-0030: Re-run a CI job once when its machine went away

- Status: Accepted
- Date: 2026-12-28

## Context

On self-hosted runners, a machine that sleeps, loses power or drops off the
network takes its running jobs with it. GitHub does not move a running job. It
marks the job failed about ten minutes after the runner's last contact, and a
person has to press "re-run". A lost job on a batch branch also looked like a
failed batch, so the queue split the batch or ejected a pull request that had
nothing wrong with it.

A job that was assigned but never picked up is different: GitHub gives that one
to another runner by itself.

## Decision

This service re-runs the lost job. It already hears about finished runs, may
already re-run them (Actions: write), does not run on the machines it is
watching, and the batch rule below has to live in the queue anyway. A scheduled
workflow would wait for the same missing machines, and a second service would
need a second copy of the App's private key.

A `workflow_run` event with conclusion `failure` becomes a message in its own
SQS group per repository, so it never blocks a queue. It applies to every
repository the App is installed on, with or without `.github/merge-queue.yml`.
As everywhere here, the event is a hint: everything is read back from GitHub.

**Recognising a lost job** (`src/lostjobs/evidence.ts`). The job concluded
`failure` on a runner, no step failed, and GitHub's own failure annotation says
the runner lost communication, received a shutdown signal, or that its operating
system was shutting down. Test failures and killed commands have a failed step.
Cancelled and timed-out jobs conclude `cancelled`.

**Only jobs that cannot change anything outside CI** (`src/lostjobs/workflow.ts`).
The job's definition, in the workflow file or the reusable workflow it calls,
must have no deployment environment, no secret other than `GITHUB_TOKEN`, and no
write permission beyond `checks`, `statuses` and `security-events`. Neither the
job nor its workflow may be named like a deploy, release, publish, provision,
promote, rollback or apply. Re-running a job also runs every job that needs it,
so those must pass too. The run must come from a push or a pull request. What
cannot be read or matched is refused.

**Once.** A DynamoDB item per repository, commit, workflow and job is written,
conditionally, before the re-run is requested. A second loss is reported.
Nothing is re-run for a commit that is no longer the head of its branch or of an
open pull request.

**Only what was lost.** `POST /actions/jobs/{id}/rerun` re-runs one job and what
needs it. When every failure in the run is a lost job (or follows from one),
"re-run failed jobs" takes them together. Otherwise they go one at a time, since
GitHub accepts a re-run only after the run has ended.

**Batches wait.** A failed check on a batch commit counts as pending while it,
or a job it needs, is due a re-run or has just been given one. The wait for a
re-run to appear is at most 15 minutes; then the failure counts.

**Limits and reports.** At most `LOST_JOBS_MAX_PER_HOUR` (20) re-runs per clock
hour over all repositories. Every refusal (a deploy, a second loss, the limit,
GitHub saying no) goes into one open issue in the repository concerned.

**Modes.** `LOST_JOBS_MODE` is `off`, `dry-run` or `live`. The default,
`dry-run`, writes one `lost job` log line per decision and changes nothing.

## Consequences

- A lost check costs its ten-minute detection plus one more run, and nobody has
  to do anything.
- Lost deploys are not repeated. The machine may have been half-way through one,
  or may still finish it after waking up.
- Memory running out so badly that the runner itself dies is reported by GitHub
  in the same words as a lost machine, so it can cause one extra run per commit.
- A workflow that declares no `permissions` gets the repository's default, which
  the App cannot read. Keep that default read-only (docs/setup/github-app.md).
- A lost `workflow_run` webhook means no re-run: the sweep does not look for
  these.
- Ten minutes is GitHub's own limit. Its API will not remove a runner that is
  busy, and cancelling the run early would throw away its healthy jobs, so
  nothing here tries to shorten it.
