/**
 * The merge queue's decision core. Pure functions only.
 *
 * `decide` looks at everything known about one queue and returns the next
 * state plus the side effects to perform. Two effects (`build`, `land`) produce
 * results the queue needs; the shell feeds those back through
 * `applyBuildResult` / `applyLandResult` and calls `decide` again.
 *
 * Every function here is safe to re-run on the same input: a reconcile that
 * crashes half-way is repaired by the next one. See docs/DESIGN.md §4–§6.
 */

import type { RepoConfig } from "./config";
import type {
	Action,
	Batch,
	BuildResult,
	Command,
	EjectionPayload,
	EjectReason,
	Entry,
	LandResult,
	Member,
	MergeFailureKind,
	PullState,
	QueueState,
	Snapshot,
	Step,
} from "./types";
import { cleanupKey, isCleanup, NO_REVIEW_REQUIREMENTS } from "./types";

const UNRESOLVED = "unresolved review conversation";
const APPROVALS = "required approvals";
const STRICT_PAUSE = "queue paused:";
const STACKED_REFUSAL =
	"not queued: part of a stack, which the queue cannot merge. Merge the stack on GitHub, or unstack this pull request";

/**
 * True when a PR of this queue is waiting on something GitHub sends no webhook
 * for: its review rules, or `strict` on the base branch. Any look at the queue
 * may be the one that finds it cleared, so none should be skipped.
 */
export function waitsWithoutWebhook(state: QueueState): boolean {
	return Object.values(state.reported).some((r) =>
		[UNRESOLVED, APPROVALS, STRICT_PAUSE].some((why) => r.includes(why)),
	);
}

export function batchBranch(cfg: RepoConfig, baseBranch: string, id: number): string {
	return `${cfg.branchPrefix}/${baseBranch}/${id}`;
}

/** Deliberately outside `<prefix>/**` so the CI trigger does not match it. */
export function scratchBranch(cfg: RepoConfig, baseBranch: string, id: number): string {
	return `${cfg.branchPrefix}-build/${baseBranch}/${id}`;
}

function eject(
	st: QueueState,
	actions: Action[],
	member: Member,
	reason: EjectReason,
	payload: Omit<EjectionPayload, "reason">,
): void {
	st.ejected[String(member.number)] = {
		headSha: member.headSha,
		reason,
		unsentComment: payload,
	};
	st.entries = st.entries.filter((e) => e.number !== member.number);
	actions.push({ type: "comment", number: member.number, payload: { reason, ...payload } });
}

function landAction(cfg: RepoConfig, b: Batch): Action {
	// A fast-path batch has no batch commit: what CI tested is the PR's own head.
	const testedSha = b.sha ?? b.members[0]?.headSha ?? b.baseSha;
	return {
		type: "land",
		batchId: b.id,
		baseSha: b.baseSha,
		members: b.members,
		testedSha,
		mergeMethod: cfg.mergeMethod,
	};
}

const STALLED_BATCH_SECONDS = 30 * 60;

/** How many failed merges eject a PR. */
const MERGE_ATTEMPTS: Record<Exclude<MergeFailureKind, "final">, number> = {
	retry: 3,
	outage: 6,
};
/** The wait after the first, second, ... failed merge. The last one repeats. */
const MERGE_RETRY_SECONDS = [60, 5 * 60, 10 * 60];

/** A low-priority PR queued this long counts as normal, so it cannot wait for ever. */
const LOW_AGES_SECONDS = 4 * 60 * 60;

/** Priority levels; the lower one goes first. */
const HIGH = 0;
const NORMAL = 1;
const LOW = 2;

export function decide(snap: Snapshot): Step {
	const { config: cfg, now } = snap;
	const st = structuredClone(snap.state);
	const actions: Action[] = [];
	let wake: number | null = null;
	const wakeIn = (seconds: number) => {
		const s = Math.max(1, Math.ceil(seconds));
		wake = wake === null ? s : Math.min(wake, s);
	};

	if (!cfg.enabled) return { state: st, actions, wakeAfterSeconds: null };

	const pulls = new Map(snap.pulls.map((p) => [p.number, p]));

	// --- Forget what no longer applies -------------------------------------
	// An ejection is tied to a head commit: a new push gets a fresh attempt.
	for (const key of Object.keys(st.ejected)) {
		const p = pulls.get(Number(key));
		if (!p || p.headSha !== st.ejected[key]?.headSha) delete st.ejected[key];
	}
	st.held = st.held.filter((n) => pulls.has(n));
	st.requested = st.requested.filter((n) => pulls.has(n));

	// What has been put forward for the queue, whether or not it can go in.
	const asked = (p: PullState): boolean => {
		if (p.draft || p.fromFork || st.held.includes(p.number)) return false;
		if (cfg.enqueue === "label") return p.labels.includes(cfg.queueLabel);
		if (cfg.enqueue === "comment") return st.requested.includes(p.number);
		return true;
	};
	const wanted = (p: PullState): boolean => asked(p) && !p.stacked;
	const isEjected = (n: number) => st.ejected[String(n)] !== undefined;

	// What GitHub would refuse a merge for, beyond checks: the base branch's
	// review rules. Null when the PR meets them.
	const required =
		cfg.reviewRequirements === "none" ? NO_REVIEW_REQUIREMENTS : snap.reviewRequirements;
	const reviewsBlocking = (p: PullState): string | null => {
		const why: string[] = [];
		const open = p.reviews.unresolvedConversations;
		if (required.resolvedConversations && open > 0) {
			why.push(`${open} ${UNRESOLVED}${open === 1 ? "" : "s"}`);
		}
		if (p.reviews.approvals < required.approvals) {
			why.push(`${p.reviews.approvals} of ${required.approvals} ${APPROVALS}`);
		}
		return why.length > 0 ? why.join(", ") : null;
	};

	// `strict` makes GitHub refuse every merge of a batch after the first, so
	// enforce mode pauses while it is on and resumes by itself once it is off.
	const pausedByStrict = cfg.mode === "enforce" && snap.strictChecks;
	const active = cfg.mode === "enforce" && st.frozen === null && !pausedByStrict;

	const abandon = (b: Batch) => {
		if (b.sha) actions.push({ type: "cancelRuns", sha: b.sha });
		if (b.branch) actions.push({ type: "deleteBranch", branch: b.branch });
		st.batch = null;
	};

	// A batch waiting to retry a merge is let go when the queue stops, or when a
	// member is pushed to or taken out. One no longer open may have merged.
	const entryOf = (n: number) => st.entries.find((e) => e.number === n);
	if (st.batch?.status === "landing") {
		const members = st.batch.members;
		const changed = members.some((m) => {
			const p = pulls.get(m.number);
			return p && (p.headSha !== m.headSha || !wanted(p) || reviewsBlocking(p) !== null);
		});
		if (members.some((m) => entryOf(m.number)?.mergeFailures) && (!active || changed)) {
			abandon(st.batch);
		}
	}

	// --- Sync the queue with the open pull requests ------------------------
	// Members of a landing batch are exempt: they disappear from the open list
	// one by one as they merge, and that must not look like a dequeue.
	const landing = new Set(
		st.batch?.status === "landing" ? st.batch.members.map((m) => m.number) : [],
	);
	st.entries = st.entries.filter((e) => {
		if (landing.has(e.number)) return true;
		const p = pulls.get(e.number);
		return p !== undefined && p.headSha === e.headSha && wanted(p) && reviewsBlocking(p) === null;
	});
	const queued = new Set(st.entries.map((e) => e.number));
	const byNumber = [...pulls.values()].sort((a, b) => a.number - b.number);
	for (const p of byNumber) {
		if (queued.has(p.number) || !wanted(p) || isEjected(p.number)) continue;
		if (p.checks.state !== "success" || reviewsBlocking(p) !== null) continue;
		st.entries.push({ number: p.number, headSha: p.headSha, enqueuedAt: now });
		queued.add(p.number);
	}
	// Read from the labels on every pass, so a change applies to a PR already
	// waiting. With both labels, high wins.
	const level = (e: Entry) => {
		const labels = pulls.get(e.number)?.labels ?? [];
		if (labels.includes(cfg.jumpLabel)) return HIGH;
		const aged = now - e.enqueuedAt >= LOW_AGES_SECONDS;
		return labels.includes(cfg.lowLabel) && !aged ? LOW : NORMAL;
	};
	// By arrival within a level, so removing a label puts a PR back where it was.
	st.entries.sort(
		(a, b) => level(a) - level(b) || a.enqueuedAt - b.enqueuedAt || a.number - b.number,
	);

	// Switched to shadow, frozen or paused, with a batch in flight: stop paying for it.
	if (!active && st.batch && st.batch.status !== "landing") abandon(st.batch);

	// --- Advance the batch in flight ---------------------------------------
	if (active && st.batch) {
		const b = st.batch;
		const intact = b.members.every((m) =>
			st.entries.some((e) => e.number === m.number && e.headSha === m.headSha),
		);
		if (b.status === "landing") {
			// Re-emitted until a result comes back; the lander refuses a moved base.
			const retryAt = Math.max(0, ...b.members.map((m) => entryOf(m.number)?.retryAt ?? 0));
			if (retryAt > now) wakeIn(retryAt - now);
			else actions.push(landAction(cfg, b));
		} else if (!intact) {
			// A member was pushed to, closed or dequeued. What was tested no longer
			// describes what would land, and the split plan no longer applies.
			abandon(b);
			st.pending = [];
		} else if (snap.baseSha !== b.baseSha) {
			abandon(b);
		} else if (b.status === "building") {
			actions.push(buildAction(cfg, snap.baseBranch, b));
		} else if (snap.batchChecks?.state === "success") {
			b.status = "landing";
			actions.push(landAction(cfg, b));
		} else if (snap.batchChecks?.state === "failure") {
			const only = b.members.length === 1 ? b.members[0] : undefined;
			if (only) {
				eject(st, actions, only, "checks_failed", {
					failed_checks: snap.batchChecks.failed,
					batch: b.id,
				});
			} else {
				const numbers = b.members.map((m) => m.number);
				const mid = Math.ceil(numbers.length / 2);
				const groups =
					cfg.onFailure === "bisect"
						? [numbers.slice(0, mid), numbers.slice(mid)]
						: numbers.map((n) => [n]);
				st.pending = [...groups, ...st.pending];
			}
			// Other jobs on the batch commit may still be running; they are moot.
			abandon(b);
		}
	}

	// --- Start the next batch ----------------------------------------------
	if (active && !st.batch) {
		const settledAt = (e: Entry) => (pulls.get(e.number)?.headUpdatedAt ?? now) + cfg.settleSeconds;
		let group: Entry[] = [];
		// A PR whose merge is to be retried later does not hold up the others.
		const cooling = (e: Entry) => (e.retryAt ?? 0) > now;
		const ready = st.entries.filter((e) => !cooling(e));
		for (const e of st.entries) if (cooling(e)) wakeIn((e.retryAt ?? now) - now);

		// A failed batch's halves go first, in order, before anything new. Only a
		// high-priority PR goes ahead of a half that holds none.
		const high = ready.filter((e) => level(e) === HIGH).map((e) => e.number);
		while (group.length === 0 && st.pending.length > 0) {
			if (high.length > 0 && !st.pending[0]?.some((n) => high.includes(n))) break;
			const numbers = st.pending.shift() ?? [];
			group = ready.filter((e) => numbers.includes(e.number));
		}

		if (group.length === 0) {
			const unsettled = ready.filter((e) => settledAt(e) > now);
			for (const e of unsettled) wakeIn(settledAt(e) - now);
			// A batch holds one level, the best one queued: nothing lower shares its
			// risk of failing, or starts while it is still settling.
			const first = ready[0];
			const top = first ? level(first) : NORMAL;
			group = ready.filter((e) => level(e) === top && settledAt(e) <= now).slice(0, cfg.batchSize);

			// A high-priority batch does not wait to fill up.
			if (top !== HIGH && group.length > 0 && group.length < cfg.batchSize) {
				// Only wait for a fuller batch if something could actually join it.
				const incoming =
					unsettled.length > 0 ||
					byNumber.some(
						(p) =>
							!queued.has(p.number) &&
							wanted(p) &&
							!isEjected(p.number) &&
							p.checks.state === "pending",
					);
				const waited = now - Math.min(...group.map((e) => e.enqueuedAt));
				if (incoming && waited < cfg.maxWaitSeconds) {
					wakeIn(cfg.maxWaitSeconds - waited);
					group = [];
				}
			}
		}

		if (group.length > 0) {
			const id = st.nextBatchId++;
			const members = group.map((e) => ({ number: e.number, headSha: e.headSha }));
			const only = group.length === 1 ? pulls.get(members[0]?.number ?? -1) : undefined;
			const prCiCoversBatchCi = cfg.requiredChecks.every((c) => cfg.prChecks.includes(c));
			if (only?.upToDate && only.checks.state === "success" && prCiCoversBatchCi) {
				// Fast path: the PR's own CI already ran on exactly what would land.
				st.batch = {
					id,
					baseSha: snap.baseSha,
					members,
					sha: null,
					branch: null,
					status: "landing",
				};
				actions.push(landAction(cfg, st.batch));
			} else {
				st.batch = {
					id,
					baseSha: snap.baseSha,
					members,
					sha: null,
					branch: batchBranch(cfg, snap.baseBranch, id),
					status: "building",
				};
				actions.push(buildAction(cfg, snap.baseBranch, st.batch));
			}
		}
	}

	const testing = st.batch?.status === "testing" ? st.batch : null;
	let stalledBatch: Extract<Action, { type: "report" }>["stalledBatch"];
	if (testing?.sha && snap.batchChecks?.state === "pending") {
		testing.testingSince ??= now;
		const remaining = STALLED_BATCH_SECONDS - (now - testing.testingSince);
		if (remaining > 0) wakeIn(remaining);
		else stalledBatch = { sha: testing.sha, checks: snap.batchChecks.pending ?? [] };
	}

	// --- Report each PR's status, only when it changed ---------------------
	const inBatch = new Set(st.batch?.members.map((m) => m.number) ?? []);
	const waitingLine = st.entries.filter((e) => !inBatch.has(e.number));
	const prefix = cfg.mode === "shadow" ? "[shadow] would be " : "";
	for (const key of Object.keys(st.reported)) {
		if (!pulls.has(Number(key))) delete st.reported[key];
	}
	for (const p of byNumber) {
		let report: Pick<
			Extract<Action, { type: "report" }>,
			"state" | "summary" | "stalledBatch"
		> | null = null;
		const position = waitingLine.findIndex((e) => e.number === p.number);
		if (p.stacked && asked(p)) {
			// Not stored as an ejection: once unstacked it is queued, with no new push.
			report = { state: "ejected", summary: STACKED_REFUSAL };
		} else if (st.frozen !== null) {
			if (wanted(p)) report = { state: "waiting", summary: `queue frozen: ${st.frozen}` };
		} else if (pausedByStrict && !(inBatch.has(p.number) && st.batch?.status === "landing")) {
			if (wanted(p)) report = { state: "waiting", summary: strictSummary(snap.baseBranch) };
		} else if (inBatch.has(p.number) && st.batch) {
			const failures = entryOf(p.number)?.mergeFailures;
			report =
				st.batch.status === "landing"
					? {
							state: "landing",
							summary: failures
								? `merge attempt ${failures} failed, retrying with batch ${st.batch.id}`
								: `landing with batch ${st.batch.id}`,
						}
					: {
							state: "testing",
							summary: stalledBatch
								? `batch ${st.batch.id} has waited at least 30 minutes for required checks`
								: `testing in batch ${st.batch.id}`,
							...(stalledBatch ? { stalledBatch } : {}),
						};
		} else if (position >= 0) {
			const entry = waitingLine[position];
			const priority = entry ? level(entry) : NORMAL;
			let note = priority === HIGH ? ", high priority" : priority === LOW ? ", low priority" : "";
			if (entry?.mergeFailures) note += `, merge attempt ${entry.mergeFailures} failed`;
			report = {
				state: "queued",
				summary: `${prefix}queued (#${position + 1} of ${waitingLine.length}${note})`,
			};
		} else if (isEjected(p.number)) {
			report = { state: "ejected", summary: `ejected: ${st.ejected[String(p.number)]?.reason}` };
		} else if (st.held.includes(p.number)) {
			report = { state: "held", summary: "held by /dequeue" };
		} else if (wanted(p)) {
			const blocking = reviewsBlocking(p);
			report = {
				state: "waiting",
				summary:
					p.checks.state === "failure"
						? `waiting: own checks failing (${p.checks.failed.join(", ")})`
						: p.checks.state === "success" && blocking
							? `waiting: ${blocking}`
							: "waiting for own checks",
			};
		}
		const key = String(p.number);
		if (!report) {
			delete st.reported[key];
			continue;
		}
		const shadow = cfg.mode === "shadow";
		// Every shadow report says so, not only "would be queued".
		if (shadow && !report.summary.startsWith("[shadow]")) {
			report.summary = `[shadow] ${report.summary}`;
		}
		// The shadow flag is part of what was reported (it decides how the check
		// is shown), so a report sent before it existed is sent once more.
		const fingerprint = `${p.headSha}|${report.state}|${report.summary}|${shadow ? "shadow" : "enforce"}${report.stalledBatch ? JSON.stringify(report.stalledBatch) : ""}`;
		if (st.reported[key] === fingerprint) continue;
		st.reported[key] = fingerprint;
		actions.push({ type: "report", number: p.number, headSha: p.headSha, ...report, shadow });
	}

	// An ejection comment that did not send is sent again, until the ejection is
	// forgotten. One decided in this pass is already in the list.
	if (cfg.mode === "enforce") {
		for (const [key, { reason, unsentComment }] of Object.entries(st.ejected)) {
			const number = Number(key);
			if (!unsentComment || actions.some((a) => a.type === "comment" && a.number === number)) {
				continue;
			}
			actions.push({ type: "comment", number, payload: { reason, ...unsentComment } });
		}
	}

	// A clean-up that did not go through is run again, in either mode: leaving
	// enforce mode is itself what abandons a batch.
	const decided = new Set(actions.filter(isCleanup).map(cleanupKey));
	for (const c of st.cleanup ?? []) {
		// An unfrozen queue no longer needs an issue saying it has stopped.
		if (c.type === "openIssue" && st.frozen === null) continue;
		if (!decided.has(cleanupKey(c))) actions.push(c);
	}
	if (st.frozen === null && st.cleanup) {
		st.cleanup = st.cleanup.filter((c) => c.type !== "openIssue");
		if (st.cleanup.length === 0) delete st.cleanup;
	}

	return { state: st, actions, wakeAfterSeconds: wake };
}

export function strictSummary(baseBranch: string): string {
	return `${STRICT_PAUSE} ${baseBranch} requires branches to be up to date before merging (strict); turn that off in its ruleset, the queue tests each batch against the latest ${baseBranch} instead`;
}

function buildAction(cfg: RepoConfig, baseBranch: string, b: Batch): Action {
	return {
		type: "build",
		batchId: b.id,
		baseSha: b.baseSha,
		members: b.members,
		branch: b.branch ?? batchBranch(cfg, baseBranch, b.id),
		scratchBranch: scratchBranch(cfg, baseBranch, b.id),
		mergeMethod: cfg.mergeMethod,
	};
}

/** Fold the outcome of a `build` action into the state. */
export function applyBuildResult(state: QueueState, res: BuildResult): Step {
	const st = structuredClone(state);
	const actions: Action[] = [];
	const b = st.batch;
	// A result for a batch that was abandoned meanwhile is simply stale.
	if (!b || b.id !== res.batchId || b.status !== "building") {
		return { state: st, actions, wakeAfterSeconds: null };
	}
	for (const c of res.conflicts) {
		const member = b.members.find((m) => m.number === c.number);
		if (!member) continue;
		eject(st, actions, member, "conflict", { conflicts_with: c.conflictsWith, batch: b.id });
	}
	const conflicted = new Set(res.conflicts.map((c) => c.number));
	b.members = b.members.filter((m) => !conflicted.has(m.number));
	if (b.members.length === 0 || res.sha === null) {
		if (b.branch) actions.push({ type: "deleteBranch", branch: b.branch });
		st.batch = null;
	} else {
		b.sha = res.sha;
		b.status = "testing";
	}
	return { state: st, actions, wakeAfterSeconds: null };
}

/** Fold the outcome of a `land` action into the state. */
export function applyLandResult(state: QueueState, res: LandResult, now: number): Step {
	const st = structuredClone(state);
	const actions: Action[] = [];
	const b = st.batch;
	if (!b || b.id !== res.batchId || b.status !== "landing") {
		return { state: st, actions, wakeAfterSeconds: null };
	}
	st.entries = st.entries.filter((e) => !res.merged.includes(e.number));

	// Whatever did not merge stays queued, except a PR GitHub refused for good or
	// too often: retrying the same commit would loop forever.
	const failed = res.failed;
	let retrySame = false;
	const member = failed && b.members.find((m) => m.number === failed.number);
	if (failed && member) {
		const entry = st.entries.find((e) => e.number === member.number);
		const failures = (entry?.mergeFailures ?? 0) + 1;
		if (entry && failed.kind !== "final" && failures < MERGE_ATTEMPTS[failed.kind]) {
			const wait = MERGE_RETRY_SECONDS[failures - 1] ?? MERGE_RETRY_SECONDS.at(-1) ?? 0;
			entry.mergeFailures = failures;
			entry.retryAt = now + wait;
			// With nothing merged the base has not moved: what CI tested still stands.
			retrySame = res.merged.length === 0;
		} else {
			eject(st, actions, member, "merge_failed", {
				message: failed.message,
				batch: b.id,
				...(failed.kind === "final" ? {} : { attempts: failures }),
				...(failed.stacked ? { stacked: true } : {}),
			});
		}
	}
	if (!retrySame) {
		if (b.branch) actions.push({ type: "deleteBranch", branch: b.branch });
		st.batch = null;
	}

	if (res.treeMatches === false) {
		// The one thing the queue promises did not hold. Stop rather than guess.
		st.frozen = `batch ${b.id} landed a tree that differs from the tree CI tested`;
		st.pending = [];
		actions.push({
			type: "openIssue",
			title: "Merge queue frozen: landed tree differs from tested tree",
			body: [
				`Batch ${b.id} (${res.merged.map((n) => `#${n}`).join(", ")}) was merged, but the`,
				"resulting tree on the base branch is not the tree CI passed on.",
				"",
				"The queue has stopped. Inspect the base branch, then comment",
				"`/queue unfreeze` on any pull request to resume.",
			].join("\n"),
		});
	}
	return { state: st, actions, wakeAfterSeconds: null };
}

/** Longer than a message can live: 14 days in the dead-letter queue. */
const COMMAND_MEMORY_SECONDS = 15 * 24 * 60 * 60;

/**
 * Apply a `/queue`, `/dequeue` or `/queue unfreeze` comment. A command can
 * arrive late, so one written before what it would undo changes nothing.
 */
export function applyCommand(state: QueueState, cmd: Command): QueueState {
	const st = structuredClone(state);
	if (cmd.kind === "unfreeze") {
		const since = st.frozenSince;
		if (cmd.at !== undefined && since?.reason === st.frozen && cmd.at <= since.at) return st;
		st.frozen = null;
		delete st.frozenSince;
		return st;
	}
	if (cmd.at !== undefined) {
		const key = String(cmd.number);
		const last = st.commandedAt?.[key];
		// Times are whole seconds: on a tie the safe one, /dequeue, wins.
		if (last !== undefined && (cmd.at < last || (cmd.at === last && cmd.kind === "queue"))) {
			return st;
		}
		const since = cmd.at - COMMAND_MEMORY_SECONDS;
		const recent = Object.entries(st.commandedAt ?? {}).filter(([, at]) => at > since);
		st.commandedAt = { ...Object.fromEntries(recent), [key]: cmd.at };
	}
	const without = (xs: number[]) => xs.filter((n) => n !== cmd.number);
	if (cmd.kind === "queue") {
		st.held = without(st.held);
		st.requested = [...without(st.requested), cmd.number];
		// An explicit request retries a PR that was ejected at this same head.
		delete st.ejected[String(cmd.number)];
	} else {
		st.requested = without(st.requested);
		st.held = [...without(st.held), cmd.number];
	}
	return st;
}
