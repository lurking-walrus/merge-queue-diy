/**
 * Data model for the merge queue's decision core.
 *
 * Everything in `src/core` is pure: no I/O, no clock, no randomness. The shell
 * reads GitHub and the store into a {@link Snapshot}, calls `decide`, and
 * executes the {@link Action}s it returns. See docs/DESIGN.md §4.
 */

import type { RepoConfig } from "./config";

/** Rolled-up result of a set of named checks on one commit. */
export interface Rollup {
	state: "pending" | "success" | "failure";
	/** Names of the checks that failed; empty unless `state` is `failure`. */
	failed: string[];
	/** Required checks without a passing or failing result yet. */
	pending?: string[];
}

/** An open pull request targeting the queue's base branch, as GitHub reports it. */
export interface PullState {
	number: number;
	headSha: string;
	/** Epoch seconds of the last push to the head branch. Drives the settle timer. */
	headUpdatedAt: number;
	draft: boolean;
	/** Fork pull requests are never queued: a batch branch runs with repository secrets. */
	fromFork: boolean;
	/** Part of a GitHub stack. The merge API cannot merge it, so it is never queued. */
	stacked?: boolean;
	labels: string[];
	/** Rollup of `config.prChecks` on the head commit. */
	checks: Rollup;
	/** True when the head already contains the current tip of the base branch. */
	upToDate: boolean;
	/** Review state that the base branch's rules can require. */
	reviews: ReviewCounts;
}

export interface ReviewCounts {
	/** Review conversations not yet marked resolved. */
	unresolvedConversations: number;
	/** Reviewers whose latest review approves. */
	approvals: number;
}

/**
 * What the base branch's rules require of a pull request's reviews before it
 * may merge. A PR that does not meet them cannot land, so it is not queued.
 */
export interface ReviewRequirements {
	resolvedConversations: boolean;
	approvals: number;
}

export const NO_REVIEW_REQUIREMENTS: ReviewRequirements = {
	resolvedConversations: false,
	approvals: 0,
};

export interface Entry {
	number: number;
	headSha: string;
	/** Epoch seconds. Drives `maxWaitSeconds`. */
	enqueuedAt: number;
	/** Merges of this head that failed for a reason that may pass. Absent: none. */
	mergeFailures?: number;
	/** Epoch seconds before which the merge is not tried again. */
	retryAt?: number;
}

export interface Member {
	number: number;
	headSha: string;
}

export type BatchStatus = "building" | "testing" | "landing";

export interface Batch {
	id: number;
	/** Tip of the base branch this batch was built on. */
	baseSha: string;
	members: Member[];
	/** Head of the batch branch. Null while building, and for a fast-path landing. */
	sha: string | null;
	/** The branch CI runs on. Null for a fast-path landing, which has none. */
	branch: string | null;
	status: BatchStatus;
	/** Epoch seconds, initialized on the first testing reconcile. */
	testingSince?: number;
}

export type EjectReason = "conflict" | "checks_failed" | "merge_failed";

export interface Ejection {
	headSha: string;
	reason: EjectReason;
	/** The ejection comment still to be posted. The shell removes it once it is sent. */
	unsentComment?: Omit<EjectionPayload, "reason">;
}

/** The persisted state of one queue (one repository + base branch). */
export interface QueueState {
	/** In queue order. Members of the active batch stay here until they land. */
	entries: Entry[];
	batch: Batch | null;
	/** Groups left to test after a failed batch was split, in order. */
	pending: number[][];
	nextBatchId: number;
	/** Keyed by PR number. Cleared when the PR's head changes. */
	ejected: Record<string, Ejection>;
	/** PRs queued by a `/queue` comment (`enqueue: comment`). */
	requested: number[];
	/** PRs taken out by a `/dequeue` comment. */
	held: number[];
	/**
	 * Last status reported per PR, so unchanged statuses are not re-sent. The
	 * shell stores `""` until a report has been sent, so it is emitted again.
	 */
	reported: Record<string, string>;
	/** Set when landed and tested trees differ. Nothing moves until a human clears it. */
	frozen: string | null;
	/** Since when `frozen` has had this reason, so an older unfreeze cannot clear it. */
	frozenSince?: { reason: string; at: number };
	/** Per PR number, when the last applied `/queue` or `/dequeue` was written. */
	commandedAt?: Record<string, number>;
	/**
	 * Branch deletions, run cancellations and the freeze issue still to be done.
	 * The shell removes each one once GitHub takes it. Absent when there are none.
	 */
	cleanup?: Cleanup[];
}

export function emptyState(): QueueState {
	return {
		entries: [],
		batch: null,
		pending: [],
		nextBatchId: 1,
		ejected: {},
		requested: [],
		held: [],
		reported: {},
		frozen: null,
	};
}

/**
 * True when a queue holds nothing worth keeping: no PRs, no batch, no
 * commands, no freeze, and it has never built a batch (so batch ids and
 * branch names cannot be reused). Such a queue is forgotten, not stored: a
 * repository with hundreds of branches would otherwise accumulate one stored
 * queue per branch ever pushed, and every check event fans out to all of them.
 */
export function isIdle(s: QueueState): boolean {
	return (
		s.entries.length === 0 &&
		s.batch === null &&
		s.pending.length === 0 &&
		Object.keys(s.ejected).length === 0 &&
		s.requested.length === 0 &&
		s.held.length === 0 &&
		Object.keys(s.reported).length === 0 &&
		s.frozen === null &&
		!s.cleanup?.length &&
		s.nextBatchId === 1
	);
}

export interface Snapshot {
	/** Epoch seconds. */
	now: number;
	config: RepoConfig;
	/** Name of the base branch, e.g. `main`. */
	baseBranch: string;
	/** Current tip of the base branch. */
	baseSha: string;
	pulls: PullState[];
	/** What the base branch's rules require of reviews, as GitHub reports them. */
	reviewRequirements: ReviewRequirements;
	/**
	 * The base branch's rules require branches to be up to date before merging
	 * (`strict`). The queue cannot land under it: every PR after a batch's first
	 * would be behind. Enforce mode pauses while it is on.
	 */
	strictChecks: boolean;
	state: QueueState;
	/** Rollup of `config.requiredChecks` on the active batch's commit, when it is testing. */
	batchChecks: Rollup | null;
}

export type ReportState = "waiting" | "queued" | "testing" | "landing" | "ejected" | "held";

export type Action =
	| {
			type: "build";
			batchId: number;
			baseSha: string;
			members: Member[];
			/** Created once, at the final commit, so CI runs exactly once. */
			branch: string;
			/** Where the merges happen; no workflow triggers on it. */
			scratchBranch: string;
			mergeMethod: RepoConfig["mergeMethod"];
	  }
	| {
			type: "land";
			batchId: number;
			/** Landing is refused if the base branch is no longer here. */
			baseSha: string;
			members: Member[];
			/** The commit CI passed on. The landed tree must equal this commit's tree. */
			testedSha: string;
			mergeMethod: RepoConfig["mergeMethod"];
	  }
	| { type: "deleteBranch"; branch: string }
	| { type: "cancelRuns"; sha: string }
	| {
			type: "report";
			number: number;
			headSha: string;
			state: ReportState;
			summary: string;
			stalledBatch?: { sha: string; checks: string[] };
			/** Shadow mode: informational only, so the check is shown as finished. */
			shadow: boolean;
	  }
	| { type: "comment"; number: number; payload: EjectionPayload }
	| { type: "openIssue"; title: string; body: string };

/** An effect nothing in the queue would decide again, so state keeps it until it is done. */
export type Cleanup = Extract<Action, { type: "deleteBranch" | "cancelRuns" | "openIssue" }>;

export function isCleanup(a: Action): a is Cleanup {
	return a.type === "deleteBranch" || a.type === "cancelRuns" || a.type === "openIssue";
}

/** What makes two clean-ups the same one. */
export function cleanupKey(c: Cleanup): string {
	const target = c.type === "deleteBranch" ? c.branch : c.type === "cancelRuns" ? c.sha : c.title;
	return `${c.type}:${target}`;
}

/** Machine-readable body of an ejection comment (docs/DESIGN.md §8). */
export interface EjectionPayload {
	reason: EjectReason;
	conflicts_with?: number[];
	failed_checks?: string[];
	batch?: number;
	message?: string;
	/** Set when the queue gave up after this many failed merge attempts. */
	attempts?: number;
	/** GitHub refused because the PR is part of a stack. */
	stacked?: boolean;
}

export interface BuildResult {
	batchId: number;
	/** Head of the batch branch, or null when no member could be merged. */
	sha: string | null;
	/** Members that did not merge cleanly. Empty `conflictsWith` means the base itself. */
	conflicts: { number: number; conflictsWith: number[] }[];
}

/**
 * `final`: it cannot fix itself. `retry`: it might. `outage`: GitHub did not
 * answer, answered 5xx or limited the rate, so it is given longer.
 */
export type MergeFailureKind = "final" | "retry" | "outage";

export interface MergeFailure {
	number: number;
	message: string;
	kind: MergeFailureKind;
	stacked?: boolean;
}

export interface LandResult {
	batchId: number;
	/** The base branch had moved, so nothing was attempted. */
	baseMoved: boolean;
	/** PRs merged, in order. May be a prefix of the batch. */
	merged: number[];
	/** The first PR that could not be merged, if any. */
	failed: MergeFailure | null;
	/** Whether the landed tree equals the tested tree. Null when landing was partial. */
	treeMatches: boolean | null;
}

export interface Step {
	state: QueueState;
	actions: Action[];
	/** Reconcile again after this many seconds even if no webhook arrives. */
	wakeAfterSeconds: number | null;
}

export type Command = ({ kind: "queue" | "dequeue"; number: number } | { kind: "unfreeze" }) & {
	/** When the comment was written, epoch seconds. Absent: not known. */
	at?: number;
};
