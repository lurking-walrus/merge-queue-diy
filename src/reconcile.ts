/**
 * The imperative shell: read, decide, act, repeat until nothing more happens.
 *
 * State is saved before effects run, so a crash between "decided to build" and
 * "build finished" leaves a record the next reconcile picks up and repeats.
 *
 * Reports, ejection comments, branch deletions, run cancellations and the freeze
 * issue are also recorded until GitHub takes them, so the next reconcile does
 * the ones that did not go through.
 */

import type { RepoConfig } from "./core/config";
import { applyBuildResult, applyLandResult, decide } from "./core/decide";
import {
	type Action,
	type Cleanup,
	cleanupKey,
	isCleanup,
	isIdle,
	type QueueState,
} from "./core/types";
import { type GitHubPort, type QueueStore, SendRefused } from "./ports";

/** Builds and lands feed back into the state, so one poke can take several passes. */
const MAX_PASSES = 20;

export interface ReconcileResult {
	/** Reconcile again after this many seconds even if no webhook arrives. */
	wakeAfterSeconds: number | null;
	/** How many of each effect were executed, e.g. `{ report: 3, build: 1 }`. For logs. */
	actions: Partial<Record<Action["type"], number>>;
	/** The batch in flight when this reconcile ended, if any. */
	batchId: number | null;
	/** The base branch requires branches to be up to date (`strict`), as last read. */
	strictChecks: boolean;
	/**
	 * The first error from a report, comment or clean-up that did not go through.
	 * It does not stop the queue; the caller should fail the message so it is
	 * tried again soon.
	 */
	sendError?: unknown;
}

/** Runs one effect that hands nothing back to the queue. */
function perform(port: GitHubPort, a: Exclude<Action, { type: "build" | "land" }>): Promise<void> {
	switch (a.type) {
		case "deleteBranch":
			return port.deleteBranch(a.branch);
		case "cancelRuns":
			return port.cancelRuns(a.sha);
		case "report":
			return port.report(a);
		case "comment":
			return port.comment(a);
		case "openIssue":
			return port.openIssue(a);
	}
}

export async function reconcile(
	port: GitHubPort,
	store: QueueStore,
	config: RepoConfig,
	now: number,
	/** Told of each effect GitHub refused for good; it is not tried again. */
	onRefused: (refused: {
		effect: "report" | "comment" | Cleanup["type"];
		/** The PR, for a report or comment. */
		number?: number;
		status: number;
	}) => void = () => {},
): Promise<ReconcileResult> {
	let state = await store.load();
	let strictChecks = false;
	const actions: ReconcileResult["actions"] = {};
	const count = (a: Action) => {
		actions[a.type] = (actions[a.type] ?? 0) + 1;
	};
	// Keyed by effect and target, so a later pass that gets it through clears it.
	const unsent = new Map<string, unknown>();
	const done = (wakeAfterSeconds: number | null): ReconcileResult => ({
		wakeAfterSeconds,
		actions,
		batchId: state.batch?.id ?? null,
		strictChecks,
		...(unsent.size > 0 ? { sendError: unsent.values().next().value } : {}),
	});

	const save = async () => {
		if (state.frozen === null) delete state.frozenSince;
		else if (state.frozenSince?.reason !== state.frozen) {
			state.frozenSince = { reason: state.frozen, at: now };
		}
		// Nothing to remember: forget the queue rather than store an empty one.
		if (isIdle(state)) await store.discard();
		else await store.save(state);
	};

	// Saves `state` with every report in `list` marked unsent and every clean-up
	// recorded, runs `list`, then saves again with what went through. A crash in
	// between repeats one at worst.
	const runSimple = async (list: Action[]) => {
		const fingerprints: QueueState["reported"] = {};
		for (const a of list) {
			if (isCleanup(a)) {
				state.cleanup = [...without(a), a];
				continue;
			}
			if (a.type !== "report") continue;
			const key = String(a.number);
			fingerprints[key] = state.reported[key] ?? "";
			state.reported[key] = "";
		}
		await save();

		let sent = false;
		const send = async (a: Exclude<Action, { type: "build" | "land" }>) => {
			const key = isCleanup(a) ? cleanupKey(a) : `${a.type}:${a.number}`;
			try {
				await perform(port, a);
			} catch (error) {
				// The others still go out, and so do builds and lands.
				if (!(error instanceof SendRefused)) {
					unsent.set(key, error);
					return;
				}
				// Refused for good: trying again cannot work, so count it as done.
				onRefused({
					effect: a.type,
					...(isCleanup(a) ? {} : { number: a.number }),
					status: error.status,
				});
			}
			unsent.delete(key);
			sent = true;
			if (isCleanup(a)) {
				const left = without(a);
				if (left.length > 0) state.cleanup = left;
				else delete state.cleanup;
			} else if (a.type === "report") {
				state.reported[String(a.number)] = fingerprints[String(a.number)] ?? "";
			} else delete state.ejected[String(a.number)]?.unsentComment;
		};
		for (const a of list) {
			if (a.type === "build" || a.type === "land") continue;
			count(a);
			await send(a);
		}
		if (sent) await save();
	};

	/** The recorded clean-ups other than `c`. */
	const without = (c: Cleanup) =>
		(state.cleanup ?? []).filter((other) => cleanupKey(other) !== cleanupKey(c));

	for (let pass = 0; pass < MAX_PASSES; pass++) {
		const read = await port.readQueue(config);
		const { baseSha, pulls, reviewRequirements } = read;
		strictChecks = read.strictChecks;
		const testing = state.batch?.status === "testing" ? state.batch.sha : null;
		const batchChecks = testing ? await port.readBatchChecks(testing, config.requiredChecks) : null;

		const step = decide({
			now,
			config,
			baseBranch: port.baseBranch,
			baseSha,
			pulls,
			reviewRequirements,
			strictChecks,
			state,
			batchChecks,
		});
		state = step.state;

		// Reports and clean-ups first: a report decided in this pass describes the
		// state before the build or land below. Sent after it, a "landing" report
		// would overwrite the green "landed" check of a PR that has just merged.
		await runSimple(step.actions.filter((a) => a.type !== "build" && a.type !== "land"));
		let fedBack = false;
		for (const a of step.actions) {
			if (a.type === "build") {
				count(a);
				const applied = applyBuildResult(state, await port.build(a));
				state = applied.state;
				await runSimple(applied.actions);
				fedBack = true;
			} else if (a.type === "land") {
				count(a);
				const applied = applyLandResult(state, await port.land(a), now);
				state = applied.state;
				await runSimple(applied.actions);
				fedBack = true;
			}
		}
		if (!fedBack) return done(step.wakeAfterSeconds);
	}
	// Still moving after MAX_PASSES: yield and come straight back.
	return done(1);
}
