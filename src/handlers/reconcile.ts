/**
 * The reconcile function: an SQS FIFO consumer, plus the 10-minute sweep.
 *
 * A poke for one base branch is reconciled. A poke for "every base" (check
 * events and comments name no base) is only fanned out into per-base pokes,
 * each in its own message group, so state for a queue is only ever touched
 * from that queue's group.
 *
 * Failure handling is the core's: state is saved before effects run and
 * every effect is safe to repeat, so a message that throws is simply left for
 * SQS to redeliver. That includes a report, comment or clean-up that did not
 * go through.
 * Nothing here retries GitHub calls.
 *
 * A message that could never succeed (its repository was renamed or left the
 * installation, or its base branch was deleted) is settled instead of thrown:
 * the sweep would otherwise send it again for ever.
 */

import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import type { RepoConfig } from "../core/config";
import { applyCommand, waitsWithoutWebhook } from "../core/decide";
import { type Command, isIdle, type QueueState } from "../core/types";
import { BaseBranchMissing, RestGitHub } from "../github/adapter";
import { type ConfigResult, loadRepoConfig } from "../github/config";
import { httpStatus, type Kit } from "../github/octokit";
import { LostJobs, type LostJobsConfig } from "../lostjobs/rerun";
import { type QueueStore, SendRefused } from "../ports";
import { reconcile } from "../reconcile";
import { type QueueKey, type StoredQueue, VersionConflict } from "../store/dynamo";
import { errorDetail, reconcileLogLine } from "./log";
import {
	DEFER_SECONDS,
	MAX_DEFERRALS,
	MAX_RECEIVES,
	type Outbox,
	type QueueMessage,
	type Waker,
} from "./messages";

/** A version conflict means a concurrent attempt; re-running a couple of times settles it. */
const MAX_ATTEMPTS = 3;

export interface QueueTable {
	queue(key: QueueKey, installationId: number): QueueStore;
	bases(owner: string, repo: string): Promise<string[]>;
	all(): Promise<StoredQueue[]>;
}

export interface ReconcileDeps {
	appId: number;
	allowedOwners: string[];
	table: QueueTable;
	/** A client authenticated for exactly this repository. */
	github(installationId: number, repo: string): Promise<Kit>;
	/** The repository's `owner/name` today, null if the installation cannot see it. */
	currentName(installationId: number, owner: string, repo: string): Promise<string | null>;
	outbox: Outbox;
	waker: Waker;
	/** Epoch seconds. */
	now(): number;
	log(line: Record<string, unknown>): void;
	/** Remembers repositories with no config file for a few minutes; see MissingConfigCache. */
	configCache?: MissingConfigCache;
	/** Re-running jobs whose machine went away. Absent: off. */
	lostJobs?: LostJobsConfig;
}

/** How long "this repository has no `.github/merge-queue.yml`" is believed without asking again. */
export const MISSING_CONFIG_TTL_SECONDS = 5 * 60;

/**
 * Most repositories the App is installed on have no queue, yet every finished
 * check in them is a poke. Asking GitHub for the config file each time was most
 * of what those pokes cost. Only a MISSING file is remembered, and only for
 * MISSING_CONFIG_TTL_SECONDS: a repository that adds one is picked up within
 * that long, and a present or invalid file is always read fresh.
 */
export class MissingConfigCache {
	private readonly missingUntil = new Map<string, number>();
	constructor(private readonly now: () => number) {}

	async load(kit: Kit, owner: string, repo: string): Promise<ConfigResult> {
		const key = `${owner}/${repo}`.toLowerCase();
		const until = this.missingUntil.get(key);
		if (until !== undefined && until > this.now()) return { kind: "missing" };
		const config = await loadRepoConfig(kit, owner, repo);
		if (config.kind === "missing")
			this.missingUntil.set(key, this.now() + MISSING_CONFIG_TTL_SECONDS);
		else this.missingUntil.delete(key);
		return config;
	}
}

function repoConfig(deps: ReconcileDeps, kit: Kit, owner: string, repo: string) {
	return deps.configCache
		? deps.configCache.load(kit, owner, repo)
		: loadRepoConfig(kit, owner, repo);
}

export interface Outcome {
	kind:
		| "reconciled"
		| "fanned-out"
		| "unwatched-check"
		| "idle"
		| "disabled"
		| "invalid-config"
		| "not-allowed"
		| "renamed"
		| "unreachable"
		| "base-deleted"
		| "run-checked";
	/** The repository's new `owner/name`, when `renamed`. */
	renamedTo?: string;
	/** Why GitHub refused, when `unreachable`. */
	error?: string;
	/** Lost jobs found in a failed run, and how many were (or would be) re-run. */
	lostJobs?: { lost: number; rerun: number };
	wakeAfterSeconds?: number | null;
	bases?: string[];
	/** Effects executed, by type. */
	actions?: Partial<Record<string, number>>;
	batchId?: number | null;
	/** The base branch requires branches to be up to date (`strict`); see log.ts. */
	strictChecks?: boolean;
}

export async function handleMessage(deps: ReconcileDeps, m: QueueMessage): Promise<Outcome> {
	// Ingest already filtered owners; a scheduled or hand-sent message gets the same check.
	if (!deps.allowedOwners.includes(m.owner.toLowerCase())) return { kind: "not-allowed" };
	let kit: Kit;
	try {
		kit = await deps.github(m.installationId, m.repo);
	} catch (e) {
		return tokenRefused(deps, m, e);
	}
	const lostJobs = lostJobsFor(deps, kit, m);
	if (m.run) {
		// For every repository the App is on, with or without a queue.
		return {
			kind: "run-checked",
			lostJobs: (await lostJobs?.handleRun(m.run)) ?? { lost: 0, rerun: 0 },
		};
	}
	if (m.base === null) {
		const config = await repoConfig(deps, kit, m.owner, m.repo);
		// A repository without a queue has nothing to fan out to: settle it here,
		// before listing its PRs and sending a poke per base that would each find
		// the same missing file.
		if (config.kind === "missing") return { kind: "disabled" };
		// Most finished checks are ones no queue waits for: they change no decision.
		if (!m.command && config.kind === "ok" && m.checks && !watches(config.config, m.checks)) {
			return unwatchedCheck(deps, m);
		}
		return fanOut(deps, kit, m);
	}

	const base = m.base;
	const key = { owner: m.owner, repo: m.repo, base };

	// Most pokes name a branch no queue lives on: every push to every branch
	// is one. With nothing stored and no open PR targeting it, one cheap read
	// settles it, and a stale stored queue for it is forgotten.
	if (!m.command) {
		const store = deps.table.queue(key, m.installationId);
		if (isIdle(await store.load())) {
			const { data: open } = await kit.rest.pulls.list({
				owner: m.owner,
				repo: m.repo,
				state: "open",
				base,
				per_page: 1,
			});
			if (open.length === 0) {
				await store.discard();
				return { kind: "idle" };
			}
		}
	}

	const config = await repoConfig(deps, kit, m.owner, m.repo);
	if (config.kind === "missing") return { kind: "disabled" };
	const port = new RestGitHub({
		octokit: kit,
		owner: m.owner,
		repo: m.repo,
		baseBranch: base,
		appId: deps.appId,
		...(lostJobs ? { heldChecks: (sha, failed) => lostJobs.heldChecks(sha, failed) } : {}),
	});
	if (config.kind === "invalid") {
		await port.reportDisabled(config.reason);
		return { kind: "invalid-config" };
	}

	for (let attempt = 1; ; attempt++) {
		const store = deps.table.queue(key, m.installationId);
		try {
			if (m.command) await applyStoredCommand(store, m.command);
			const { wakeAfterSeconds, actions, batchId, strictChecks, sendError } = await reconcile(
				port,
				store,
				config.config,
				deps.now(),
				(refused) =>
					deps.log({
						level: "warn",
						msg: "GitHub refused an effect for good; not retrying",
						repo: `${m.owner}/${m.repo}`,
						base,
						...refused,
					}),
			);
			if (wakeAfterSeconds !== null) {
				await deps.waker.wakeAt(
					{ ...m, command: undefined, id: `wake:${deps.now() + wakeAfterSeconds}` },
					deps.now() + wakeAfterSeconds,
				);
			}
			// Thrown only now, after the wake-up is set: SQS redelivers, which resends.
			if (sendError !== undefined) throw sendError;
			return {
				kind: "reconciled",
				wakeAfterSeconds,
				actions,
				batchId,
				...(strictChecks ? { strictChecks } : {}),
			};
		} catch (e) {
			// Someone else wrote this queue meanwhile: reload and decide again, never overwrite.
			if (e instanceof VersionConflict && attempt < MAX_ATTEMPTS) continue;
			if (e instanceof BaseBranchMissing) return baseDeleted(deps, kit, port, m, base, e);
			throw e;
		}
	}
}

function lostJobsFor(deps: ReconcileDeps, kit: Kit, m: QueueMessage): LostJobs | null {
	if (!deps.lostJobs || deps.lostJobs.mode === "off") return null;
	return new LostJobs({
		...deps.lostJobs,
		kit,
		owner: m.owner,
		repo: m.repo,
		sibling: (repo) => deps.github(m.installationId, repo),
		now: deps.now,
		log: deps.log,
	});
}

/**
 * No token for this repository. Only two refusals are final: 404 (the
 * installation is gone) and 422 (it has no repository of this name). Anything
 * else is thrown, so SQS redelivers. Stored state is forgotten only when the
 * repository is known to answer to another name.
 */
async function tokenRefused(deps: ReconcileDeps, m: QueueMessage, e: unknown): Promise<Outcome> {
	const status = httpStatus(e);
	if (status !== 404 && status !== 422) throw e;
	const unreachable: Outcome = { kind: "unreachable", error: errorDetail(e) };
	if (status === 404) return unreachable;
	const name = await deps.currentName(m.installationId, m.owner, m.repo);
	if (name === null) return unreachable;
	// Reachable under this very name: whatever refused the token may pass.
	if (name.toLowerCase() === `${m.owner}/${m.repo}`.toLowerCase()) throw e;

	if (m.base !== null) {
		await forgetQueue(deps, m, m.base);
		return { kind: "renamed", renamedTo: name };
	}
	// State is only touched from its own message group (ADR-0027).
	const bases = await deps.table.bases(m.owner, m.repo);
	for (const base of bases) {
		await deps.outbox.send({ ...m, command: undefined, base, id: `${m.id}>${base}` });
	}
	return { kind: "renamed", renamedTo: name, bases };
}

/**
 * The base branch is gone. With no open PR targeting it there is nothing left
 * to queue: drop the batch in flight, if any, and forget the queue.
 */
async function baseDeleted(
	deps: ReconcileDeps,
	kit: Kit,
	port: RestGitHub,
	m: QueueMessage,
	base: string,
	cause: BaseBranchMissing,
): Promise<Outcome> {
	const at = { owner: m.owner, repo: m.repo };
	const { data: open } = await kit.rest.pulls.list({ ...at, state: "open", base, per_page: 1 });
	if (open.length > 0) throw cause;
	await forgetQueue(deps, m, base, async ({ batch, cleanup = [] }) => {
		// Nothing will look at this queue again, so what it still owes is done now.
		const owed = cleanup.flatMap((c) => {
			if (c.type === "cancelRuns") return [() => port.cancelRuns(c.sha)];
			if (c.type === "deleteBranch") return [() => port.deleteBranch(c.branch)];
			return [];
		});
		const sha = batch?.sha;
		const branch = batch?.branch;
		if (sha) owed.push(() => port.cancelRuns(sha));
		if (branch) owed.push(() => port.deleteBranch(branch));
		for (const effect of owed) {
			try {
				await effect();
			} catch (e) {
				if (!(e instanceof SendRefused)) throw e;
			}
		}
	});
	return { kind: "base-deleted" };
}

/** A frozen queue is kept: only a human clears that. */
async function forgetQueue(
	deps: ReconcileDeps,
	m: QueueMessage,
	base: string,
	before?: (state: QueueState) => Promise<void>,
): Promise<void> {
	const store = deps.table.queue({ owner: m.owner, repo: m.repo, base }, m.installationId);
	const state = await store.load();
	if (state.frozen !== null) return;
	await before?.(state);
	await store.discard();
}

async function applyStoredCommand(store: QueueStore, command: Command): Promise<void> {
	const state: QueueState = await store.load();
	await store.save(applyCommand(state, command));
}

/** `decide` reads these names and no others, on a PR's head and on a batch commit. */
function watches(config: RepoConfig, checks: string[]): boolean {
	return checks.some((c) => config.prChecks.includes(c) || config.requiredChecks.includes(c));
}

/**
 * Nothing this check says can change a decision. It is still a chance to notice
 * what no webhook announces, such as a resolved review conversation, so queues
 * waiting on that are looked at as before.
 */
async function unwatchedCheck(deps: ReconcileDeps, m: QueueMessage): Promise<Outcome> {
	const bases: string[] = [];
	for (const base of await deps.table.bases(m.owner, m.repo)) {
		const store = deps.table.queue({ owner: m.owner, repo: m.repo, base }, m.installationId);
		if (waitsWithoutWebhook(await store.load())) bases.push(base);
	}
	if (bases.length === 0) return { kind: "unwatched-check" };
	await sendToBases(deps, m, bases);
	return { kind: "fanned-out", bases };
}

async function sendToBases(deps: ReconcileDeps, m: QueueMessage, bases: Iterable<string>) {
	const { checks: _, ...poke } = m;
	for (const base of bases) await deps.outbox.send({ ...poke, base, id: `${m.id}>${base}` });
}

async function fanOut(deps: ReconcileDeps, kit: Kit, m: QueueMessage): Promise<Outcome> {
	const at = { owner: m.owner, repo: m.repo };
	const bases = new Set<string>();
	if (m.command && m.command.kind !== "unfreeze") {
		// `/queue` and `/dequeue` belong to the queue of the PR they were posted on.
		const { data: pull } = await kit.rest.pulls.get({ ...at, pull_number: m.command.number });
		bases.add(pull.base.ref);
	} else {
		for (const b of await deps.table.bases(m.owner, m.repo)) bases.add(b);
		if (!m.command) {
			const open = await kit.paginate(kit.rest.pulls.list, { ...at, state: "open", per_page: 100 });
			for (const p of open) bases.add(p.base.ref);
		}
	}
	await sendToBases(deps, m, bases);
	return { kind: "fanned-out", bases: [...bases] };
}

/**
 * Every 10 minutes: look at every known queue, in case a webhook was missed.
 *
 * One "every base" poke per repository with a stored queue. Its fan-out sends
 * a poke to each stored base and each base with an open PR, so every known
 * queue is still looked at, once. The sweep used to poke each stored queue
 * directly as well, which reconciled every queue twice per sweep: in December
 * 2026 that duplicate was about a third of the function's compute.
 */
export async function sweep(deps: ReconcileDeps): Promise<number> {
	const id = `sweep:${deps.now()}`;
	const repos = new Map<string, StoredQueue>();
	for (const q of await deps.table.all()) repos.set(`${q.owner}/${q.repo}`.toLowerCase(), q);
	for (const q of repos.values()) {
		await deps.outbox.send({
			installationId: q.installationId,
			owner: q.owner,
			repo: q.repo,
			base: null,
			id,
		});
	}
	return repos.size;
}

/**
 * Process a batch in order. After a failure, that message and every later one
 * in the same message group are reported back to SQS, which FIFO requires to
 * keep ordering. Other groups carry on: handing theirs back too would use up
 * their receives on another queue's failure until they were dead-lettered.
 */
/**
 * No message is started this long after a batch began: half of the function's
 * timeout in sst.config.ts. A timeout redelivers the whole batch, the finished
 * messages included.
 */
export const START_WITHIN_SECONDS = 45;

export function createReconcileHandler(deps: ReconcileDeps) {
	return async (event: SQSEvent): Promise<SQSBatchResponse> => {
		const began = deps.now();
		const failed = new Set<string>();
		const failedGroups = new Set<string>();
		const superseded = supersededInBatch(event.Records);
		const checks = checksCovered(event.Records, superseded);
		for (const record of event.Records) {
			// Unknown group: treated as one group, the cautious reading.
			const group = record.attributes?.MessageGroupId ?? "";
			if (failedGroups.has(group)) {
				// Not processed, but the receive counts against it all the same.
				if (!(await deferred(deps, record))) failed.add(record.messageId);
				continue;
			}
			if (superseded.has(record.messageId)) continue;
			if (deps.now() - began >= START_WITHIN_SECONDS) {
				failedGroups.add(group);
				if (!(await deferred(deps, record))) failed.add(record.messageId);
				continue;
			}
			let m: QueueMessage;
			try {
				m = JSON.parse(record.body) as QueueMessage;
			} catch {
				// Unparseable can never succeed; dropping it is the only way forward.
				deps.log({
					level: "error",
					msg: "dropping malformed message",
					messageId: record.messageId,
				});
				continue;
			}
			if (checks.has(record.messageId)) m = { ...m, checks: checks.get(record.messageId) };
			const started = performance.now();
			try {
				const outcome = await handleMessage(deps, m);
				deps.log({ ...reconcileLogLine(m, outcome, performance.now() - started) });
			} catch (e) {
				deps.log({
					level: "error",
					msg: "reconcile failed; SQS will redeliver",
					repo: `${m.owner}/${m.repo}`,
					base: m.base,
					error: e instanceof Error ? e.name : "unknown",
					status: httpStatus(e),
					detail: errorDetail(e),
					receiveCount: Number(record.attributes?.ApproximateReceiveCount) || undefined,
					durationMs: Math.round(performance.now() - started),
				});
				failedGroups.add(group);
				if (!(await deferred(deps, record))) failed.add(record.messageId);
			}
		}
		// A skipped message is done only if the one standing in for it is.
		for (const [messageId, by] of superseded) {
			if (failed.has(by)) failed.add(messageId);
			else if (!failed.has(messageId)) deps.log({ level: "info", msg: "coalesced", messageId });
		}
		return {
			batchItemFailures: event.Records.filter((r) => failed.has(r.messageId)).map((r) => ({
				itemIdentifier: r.messageId,
			})),
		};
	};
}

/**
 * On its last receive, schedules a message that the sweep cannot recreate to
 * come again later, so that an outage does not lose it: a command, or a failed
 * run, or any poke for a repository with no stored queue, which the sweep does
 * not visit. A `/queue` or unfreeze that does not say when it was written is
 * left out, because arriving late it could overrule something newer. True when
 * the message is taken care of.
 */
async function deferred(deps: ReconcileDeps, record: SQSEvent["Records"][number]) {
	// No count (NaN) is not the last receive.
	if (!(Number(record.attributes?.ApproximateReceiveCount) >= MAX_RECEIVES)) return false;
	let m: QueueMessage;
	try {
		m = JSON.parse(record.body) as QueueMessage;
	} catch {
		return false;
	}
	const deferrals = (m.deferrals ?? 0) + 1;
	const c = m.command;
	if (deferrals > MAX_DEFERRALS) return false;
	const about = { repo: `${m.owner}/${m.repo}`, id: m.id, deferrals };
	try {
		const replayable = c
			? c.kind === "dequeue" || c.at !== undefined
			: m.run || (await deps.table.bases(m.owner, m.repo)).length === 0;
		if (!replayable) return false;
		// Deferred pokes of one queue replace each other, so none may be narrow.
		await deps.waker.wakeAt({ ...m, checks: undefined, deferrals }, deps.now() + DEFER_SECONDS);
	} catch (e) {
		deps.log({ level: "error", msg: "could not defer", ...about, detail: errorDetail(e) });
		return false;
	}
	deps.log({ level: "warn", msg: "deferred instead of dead-lettering", ...about });
	return true;
}

/**
 * Messages a later message in the same batch makes redundant.
 *
 * A poke without a command only says "look at this queue"; the reconcile
 * re-reads everything from GitHub. So when a later poke in the batch names the
 * same queue and also carries no command, looking now and looking again a
 * moment later can only differ in that the later look sees newer state, and the
 * earlier one is skipped. A burst of finished checks after one push used to
 * reconcile the same queue once per check.
 *
 * A failed run's message is about that run alone, so it is left out too.
 * Commands are never skipped and never make anything else skippable: a
 * `/queue` names one PR's base, so it cannot stand in for a look at every base.
 * Returns each skipped message's id with the id of the later one covering it.
 * A skipped message is acknowledged only if that one succeeds.
 */
export function supersededInBatch(records: SQSEvent["Records"]): Map<string, string> {
	const skip = new Map<string, string>();
	const lastLook = new Map<string, string>();
	for (let i = records.length - 1; i >= 0; i--) {
		const record = records[i];
		if (!record) continue;
		let m: QueueMessage;
		try {
			m = JSON.parse(record.body) as QueueMessage;
		} catch {
			continue;
		}
		if (m.command || m.run) continue;
		const key = JSON.stringify([
			m.installationId,
			m.owner.toLowerCase(),
			m.repo.toLowerCase(),
			m.base,
		]);
		const later = lastLook.get(key);
		if (later === undefined) lastLook.set(key, record.messageId);
		else skip.set(record.messageId, later);
	}
	return skip;
}

/**
 * For each message standing in for others, the `checks` it must answer for: all
 * of theirs, or none at all (undefined: look whatever the names) when any of
 * them was not about checks only.
 */
function checksCovered(
	records: SQSEvent["Records"],
	superseded: Map<string, string>,
): Map<string, string[] | undefined> {
	const checksOf = new Map<string, string[] | undefined>();
	for (const r of records) {
		try {
			checksOf.set(r.messageId, (JSON.parse(r.body) as QueueMessage).checks);
		} catch {
			// Never superseded nor standing in: see supersededInBatch.
		}
	}
	const out = new Map<string, string[] | undefined>();
	for (const [messageId, by] of superseded) {
		const mine = out.has(by) ? out.get(by) : checksOf.get(by);
		const theirs = checksOf.get(messageId);
		out.set(by, mine && theirs ? [...new Set([...mine, ...theirs])] : undefined);
	}
	return out;
}
