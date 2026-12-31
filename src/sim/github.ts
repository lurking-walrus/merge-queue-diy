/**
 * An in-memory GitHub, just detailed enough to exercise the queue end to end:
 * commits with trees, three-way merges that can conflict, pull requests, and a
 * CI that runs when a PR head or a batch branch appears.
 *
 * It implements the same {@link GitHubPort} as the production adapter, so the
 * scenarios in `scenarios.test.ts` run the real core and the real reconcile
 * loop. It is test support, not a GitHub emulator: only what the queue touches
 * is modelled.
 */

import { createHash } from "node:crypto";
import type { RepoConfig } from "../core/config";
import type {
	Action,
	BuildResult,
	LandResult,
	PullState,
	QueueState,
	ReviewRequirements,
	Rollup,
} from "../core/types";
import { emptyState, NO_REVIEW_REQUIREMENTS } from "../core/types";
import { mergeFailure } from "../github/adapter";
import type { GitHubPort, QueueRead, QueueStore } from "../ports";

type ActionOf<T extends Action["type"]> = Extract<Action, { type: T }>;

/** Path → content. A `null` in a change set deletes the path. */
export type Tree = Record<string, string>;
export type Changes = Record<string, string | null>;
export type CiFn = (tree: Tree) => Record<string, "success" | "failure">;

interface SimCommit {
	tree: Tree;
	parents: string[];
}

interface SimPull {
	number: number;
	headSha: string;
	/** The base-branch commit the PR branched from; the merge base for every merge. */
	forkBase: string;
	draft: boolean;
	fromFork: boolean;
	stacked?: boolean;
	labels: string[];
	headUpdatedAt: number;
	state: "open" | "merged" | "closed";
	/** One entry per review conversation: true once resolved. */
	conversations: boolean[];
	approvers: Set<string>;
}

/** How GitHub answers a PR merge it does not do. No `status`: no answer at all. */
export interface MergeRefusal {
	status?: number;
	message: string;
	/** Refuse this many times; absent: every time. */
	times?: number;
}

export interface CiRun {
	sha: string;
	kind: "pr" | "batch";
}

export function apply(tree: Tree, changes: Changes): Tree {
	const next = { ...tree };
	for (const [path, content] of Object.entries(changes)) {
		if (content === null) delete next[path];
		else next[path] = content;
	}
	return next;
}

export function treeId(tree: Tree): string {
	const sorted = Object.keys(tree)
		.sort()
		.map((k) => [k, tree[k]]);
	return createHash("sha1").update(JSON.stringify(sorted)).digest("hex");
}

/** Per-path three-way merge. Returns null when both sides changed a path differently. */
export function merge3(ancestor: Tree, ours: Tree, theirs: Tree): Tree | null {
	const out: Tree = {};
	for (const path of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
		const a = ancestor[path];
		const o = ours[path];
		const t = theirs[path];
		let pick: string | undefined;
		if (o === t) pick = o;
		else if (o === a) pick = t;
		else if (t === a) pick = o;
		else return null;
		if (pick !== undefined) out[path] = pick;
	}
	return out;
}

export class SimGitHub implements GitHubPort {
	readonly baseBranch = "main";
	/** Epoch seconds; tests advance it. */
	now = 1_000_000;

	readonly ciRuns: CiRun[] = [];
	readonly cancelled: string[] = [];
	readonly reports: ActionOf<"report">[] = [];
	/** The `merge-queue` check's current title per head commit, as GitHub would show it. */
	private readonly queueCheckTitles = new Map<string, string>();
	readonly comments: ActionOf<"comment">[] = [];
	readonly issues: ActionOf<"openIssue">[] = [];

	private readonly commits = new Map<string, SimCommit>();
	private readonly branches = new Map<string, string>();
	private readonly pulls = new Map<number, SimPull>();
	private readonly results = new Map<string, Record<string, "success" | "failure">>();
	private readonly pendingCi = new Set<string>();
	/** Commits whose CI was lost with its machine and is due a re-run. */
	private readonly awaitingRerun = new Set<string>();
	private counter = 0;
	private reviewRules: ReviewRequirements = { ...NO_REVIEW_REQUIREMENTS };
	private strict = false;
	private readonly refusals = new Map<number, MergeRefusal>();

	constructor(private readonly opts: { ci?: CiFn; branchPrefix?: string; initial?: Tree } = {}) {
		this.branches.set("main", this.commit(opts.initial ?? { "README.md": "hello" }, []));
	}

	// --- What a test does to the repository ---------------------------------

	openPull(
		changes: Changes,
		o: { draft?: boolean; fromFork?: boolean; labels?: string[] } = {},
	): number {
		const base = this.main();
		const number = this.pulls.size + 1;
		const headSha = this.commit(apply(this.tree(base), changes), [base]);
		this.pulls.set(number, {
			number,
			headSha,
			forkBase: base,
			draft: o.draft ?? false,
			fromFork: o.fromFork ?? false,
			labels: o.labels ?? [],
			headUpdatedAt: this.now,
			state: "open",
			conversations: [],
			approvers: new Set(),
		});
		this.startCi(headSha, "pr");
		return number;
	}

	/** Puts a PR in a GitHub stack, or takes it out. Its head does not move. */
	setStacked(number: number, stacked: boolean): void {
		this.pull(number).stacked = stacked;
	}

	pushToPull(number: number, changes: Changes): void {
		const p = this.pull(number);
		p.headSha = this.commit(apply(this.tree(p.headSha), changes), [p.headSha]);
		p.headUpdatedAt = this.now;
		this.startCi(p.headSha, "pr");
	}

	setLabels(number: number, labels: string[]): void {
		this.pull(number).labels = labels;
	}

	/** A direct push to the base branch, bypassing the queue. */
	pushToBase(changes: Changes): void {
		const base = this.main();
		this.branches.set("main", this.commit(apply(this.tree(base), changes), [base]));
	}

	/** What the base branch's rules require of reviews (a ruleset's pull_request rule). */
	/** Turn "require branches to be up to date" (`strict`) on or off. */
	requireUpToDate(on: boolean): void {
		this.strict = on;
	}

	requireReviews(r: Partial<ReviewRequirements>): void {
		this.reviewRules = { ...this.reviewRules, ...r };
	}

	openConversation(number: number): void {
		this.pull(number).conversations.push(false);
	}

	resolveConversations(number: number): void {
		const p = this.pull(number);
		p.conversations = p.conversations.map(() => true);
	}

	approve(number: number, reviewer: string): void {
		this.pull(number).approvers.add(reviewer);
	}

	refuseMerge(number: number, refusal: MergeRefusal): void {
		this.refusals.set(number, { ...refusal });
	}

	closePull(number: number): void {
		this.pull(number).state = "closed";
	}

	/** Complete every running CI run. Returns how many finished. */
	finishCi(): number {
		const ci = this.opts.ci ?? (() => ({ ci: "success" as const }));
		const n = this.pendingCi.size;
		for (const sha of this.pendingCi) this.results.set(sha, ci(this.tree(sha)));
		this.pendingCi.clear();
		return n;
	}

	// --- What a test asserts on ---------------------------------------------

	mainTree(): Tree {
		return this.tree(this.main());
	}

	pullState(number: number): SimPull["state"] {
		return this.pull(number).state;
	}

	branchNames(): string[] {
		return [...this.branches.keys()];
	}

	batchRuns(): number {
		return this.ciRuns.filter((r) => r.kind === "batch").length;
	}

	/** What the PR's `merge-queue` check reads now. */
	queueCheck(number: number): string | undefined {
		return this.queueCheckTitles.get(this.pull(number).headSha);
	}

	lastReport(number: number): ActionOf<"report"> | undefined {
		return this.reports.findLast((r) => r.number === number);
	}

	/** The machine running a batch's CI goes away: its checks fail, a re-run is due. */
	loseBatchCi(): void {
		for (const { sha, kind } of this.ciRuns) {
			if (kind !== "batch" || !this.pendingCi.delete(sha)) continue;
			this.results.set(sha, { ci: "failure" });
			this.awaitingRerun.add(sha);
		}
	}

	/** The re-run starts: the checks are pending again until `finishCi`. */
	rerunLostCi(): void {
		for (const sha of this.awaitingRerun) {
			this.results.delete(sha);
			this.pendingCi.add(sha);
		}
		this.awaitingRerun.clear();
	}

	// --- GitHubPort ---------------------------------------------------------

	async readQueue(config: RepoConfig): Promise<QueueRead> {
		const baseSha = this.main();
		const pulls: PullState[] = [];
		for (const p of this.pulls.values()) {
			if (p.state !== "open") continue;
			pulls.push({
				number: p.number,
				headSha: p.headSha,
				headUpdatedAt: p.headUpdatedAt,
				draft: p.draft,
				fromFork: p.fromFork,
				stacked: p.stacked ?? false,
				labels: [...p.labels],
				checks: await this.readChecks(p.headSha, config.prChecks),
				upToDate: p.forkBase === baseSha,
				reviews: {
					unresolvedConversations: p.conversations.filter((resolved) => !resolved).length,
					approvals: p.approvers.size,
				},
			});
		}
		return {
			baseSha,
			pulls,
			reviewRequirements: { ...this.reviewRules },
			strictChecks: this.strict,
		};
	}

	async readChecks(sha: string, names: string[]): Promise<Rollup> {
		const results = this.results.get(sha) ?? {};
		const failed = names.filter((n) => results[n] === "failure");
		if (failed.length > 0) return { state: "failure", failed };
		const pending = names.filter((n) => results[n] === undefined);
		if (pending.length > 0) return { state: "pending", failed: [], pending };
		return { state: "success", failed: [] };
	}

	async readBatchChecks(sha: string, names: string[]): Promise<Rollup> {
		return this.awaitingRerun.has(sha)
			? { state: "pending", failed: [], pending: names }
			: this.readChecks(sha, names);
	}

	async build(a: ActionOf<"build">): Promise<BuildResult> {
		const existing = this.branches.get(a.branch);
		if (existing) return { batchId: a.batchId, sha: existing, conflicts: [] };

		let tip = a.baseSha;
		const merged: SimPull[] = [];
		const conflicts: BuildResult["conflicts"] = [];
		for (const m of a.members) {
			const p = this.pull(m.number);
			const tree = merge3(this.tree(p.forkBase), this.tree(tip), this.tree(m.headSha));
			if (tree === null) {
				const mine = this.changedPaths(p);
				conflicts.push({
					number: m.number,
					conflictsWith: merged
						.filter((other) => this.changedPaths(other).some((path) => mine.includes(path)))
						.map((other) => other.number),
				});
				continue;
			}
			tip = this.commit(tree, a.mergeMethod === "merge" ? [tip, m.headSha] : [tip]);
			merged.push(p);
		}
		if (merged.length === 0) return { batchId: a.batchId, sha: null, conflicts };

		// One ref creation at the final commit: exactly one CI run per batch.
		this.branches.set(a.branch, tip);
		if (a.branch.startsWith(`${this.opts.branchPrefix ?? "mq"}/`)) this.startCi(tip, "batch");
		return { batchId: a.batchId, sha: tip, conflicts };
	}

	async land(a: ActionOf<"land">): Promise<LandResult> {
		const none = { batchId: a.batchId, merged: [], failed: null, treeMatches: null };
		if (this.main() !== a.baseSha) return { ...none, baseMoved: true };

		const merged: number[] = [];
		let failed: LandResult["failed"] = null;
		for (const m of a.members) {
			const p = this.pull(m.number);
			if (p.state !== "open" || p.headSha !== m.headSha) {
				const message = "head changed or pull request closed";
				failed = { number: m.number, message, kind: "final" };
				break;
			}
			if (a.mergeMethod === "squash") {
				this.queueCheckTitles.set(m.headSha, `merging with batch ${a.batchId}`);
				const refusal = this.refusals.get(m.number);
				if (refusal && (refusal.times === undefined || refusal.times-- > 0)) {
					failed = mergeFailure(m.number, refusal.message, { status: refusal.status });
					break;
				}
				const tree = merge3(this.tree(p.forkBase), this.mainTree(), this.tree(p.headSha));
				if (tree === null) {
					failed = { number: m.number, message: "merge conflict", kind: "retry" };
					break;
				}
				this.branches.set("main", this.commit(tree, [this.main()]));
			}
			// Like the adapter: the check says landed only once the PR has merged.
			this.queueCheckTitles.set(m.headSha, `landed with batch ${a.batchId}`);
			p.state = "merged";
			merged.push(m.number);
		}
		// Merge mode is one fast-forward to the tested commit, all or nothing.
		if (a.mergeMethod === "merge" && failed === null) this.branches.set("main", a.testedSha);

		const treeMatches =
			failed === null ? treeId(this.mainTree()) === treeId(this.tree(a.testedSha)) : null;
		return { batchId: a.batchId, baseMoved: false, merged, failed, treeMatches };
	}

	async deleteBranch(branch: string): Promise<void> {
		this.branches.delete(branch);
	}

	async cancelRuns(sha: string): Promise<void> {
		if (this.pendingCi.delete(sha)) this.cancelled.push(sha);
	}

	async report(a: ActionOf<"report">): Promise<void> {
		this.reports.push(a);
		this.queueCheckTitles.set(a.headSha, a.summary);
	}

	async comment(a: ActionOf<"comment">): Promise<void> {
		this.comments.push(a);
	}

	async openIssue(a: ActionOf<"openIssue">): Promise<void> {
		this.issues.push(a);
	}

	// --- Internals ----------------------------------------------------------

	private commit(tree: Tree, parents: string[]): string {
		const sha = createHash("sha1")
			.update(`${treeId(tree)}|${parents.join(",")}|${this.counter++}`)
			.digest("hex");
		this.commits.set(sha, { tree, parents });
		return sha;
	}

	private tree(sha: string): Tree {
		const c = this.commits.get(sha);
		if (!c) throw new Error(`sim: unknown commit ${sha}`);
		return c.tree;
	}

	private main(): string {
		const sha = this.branches.get("main");
		if (!sha) throw new Error("sim: no main branch");
		return sha;
	}

	private pull(number: number): SimPull {
		const p = this.pulls.get(number);
		if (!p) throw new Error(`sim: unknown pull request #${number}`);
		return p;
	}

	private changedPaths(p: SimPull): string[] {
		const before = this.tree(p.forkBase);
		const after = this.tree(p.headSha);
		return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
			(path) => before[path] !== after[path],
		);
	}

	private startCi(sha: string, kind: CiRun["kind"]): void {
		this.pendingCi.add(sha);
		this.ciRuns.push({ sha, kind });
	}
}

export class MemoryStore implements QueueStore {
	state: QueueState = emptyState();

	async load(): Promise<QueueState> {
		return structuredClone(this.state);
	}

	async save(state: QueueState): Promise<void> {
		this.state = structuredClone(state);
		this.stored = true;
	}

	async discard(): Promise<void> {
		this.state = emptyState();
		this.stored = false;
	}

	/** Whether a queue is being kept at all (false once discarded as idle). */
	stored = false;
}
