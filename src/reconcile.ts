/**
 * The imperative shell: read, decide, act, repeat until nothing more happens.
 *
 * State is saved before effects run, so a crash between "decided to build" and
 * "build finished" leaves a record the next reconcile picks up and repeats.
 *
 * Reports and ejection comments are also recorded as unsent until GitHub takes
 * them, so the next reconcile sends the ones that did not go.
 */

import type { RepoConfig } from "./core/config";
import { applyBuildResult, applyLandResult, decide } from "./core/decide";
import { type Action, isIdle, type QueueState } from "./core/types";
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
	 * The first error from a report or comment that could not be sent. It does not
	 * stop the queue; the caller should fail the message so it is tried again soon.
	 */
	sendError?: unknown;
}

export async function reconcile(
	port: GitHubPort,
	store: QueueStore,
	config: RepoConfig,
	now: number,
	/** Told of each report or comment GitHub refused for good; it is not sent again. */
	onRefused: (refused: {
		effect: "report" | "comment";
		number: number;
		status: number;
	}) => void = () => {},
): Promise<ReconcileResult> {
	let state = await store.load();
	let strictChecks = false;
	const actions: ReconcileResult["actions"] = {};
	const count = (a: Action) => {
		actions[a.type] = (actions[a.type] ?? 0) + 1;
	};
	// Keyed by effect and PR, so a later pass that gets it through clears it.
	const unsent = new Map<string, unknown>();
	const done = (wakeAfterSeconds: number | null): ReconcileResult => ({
		wakeAfterSeconds,
		actions,
		batchId: state.batch?.id ?? null,
		strictChecks,
		...(unsent.size > 0 ? { sendError: unsent.values().next().value } : {}),
	});

	const save = async () => {
		// Nothing to remember: forget the queue rather than store an empty one.
		if (isIdle(state)) await store.discard();
		else await store.save(state);
	};

	// Saves `state` with every report in `list` marked unsent, runs `list`, then
	// saves again with what was sent. A crash in between sends one twice at worst.
	const runSimple = async (list: Action[]) => {
		const fingerprints: QueueState["reported"] = {};
		for (const a of list) {
			if (a.type !== "report") continue;
			const key = String(a.number);
			fingerprints[key] = state.reported[key] ?? "";
			state.reported[key] = "";
		}
		await save();

		let sent = false;
		const send = async (a: Extract<Action, { type: "report" | "comment" }>) => {
			const key = `${a.type}:${a.number}`;
			try {
				if (a.type === "report") await port.report(a);
				else await port.comment(a);
			} catch (error) {
				// The others still go out, and so do builds and lands.
				if (!(error instanceof SendRefused)) {
					unsent.set(key, error);
					return;
				}
				// Refused for good: trying again cannot work, so count it as done.
				onRefused({ effect: a.type, number: a.number, status: error.status });
			}
			unsent.delete(key);
			sent = true;
			if (a.type === "report") {
				state.reported[String(a.number)] = fingerprints[String(a.number)] ?? "";
			} else delete state.ejected[String(a.number)]?.unsentComment;
		};
		for (const a of list) {
			count(a);
			if (a.type === "deleteBranch") await port.deleteBranch(a.branch);
			else if (a.type === "cancelRuns") await port.cancelRuns(a.sha);
			else if (a.type === "report" || a.type === "comment") await send(a);
			else if (a.type === "openIssue") await port.openIssue(a);
		}
		if (sent) await save();
	};

	for (let pass = 0; pass < MAX_PASSES; pass++) {
		const read = await port.readQueue(config);
		const { baseSha, pulls, reviewRequirements } = read;
		strictChecks = read.strictChecks;
		const testing = state.batch?.status === "testing" ? state.batch.sha : null;
		const batchChecks = testing ? await port.readChecks(testing, config.requiredChecks) : null;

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
				const applied = applyLandResult(state, await port.land(a));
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
