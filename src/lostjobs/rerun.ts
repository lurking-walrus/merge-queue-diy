/**
 * Re-run a CI job whose machine went away, once (docs/adr/0030-rerun-lost-jobs.md).
 *
 * GitHub never moves a running job to another runner. It marks the job failed
 * about ten minutes after the machine goes silent, and lets it be re-run once
 * the whole run has ended. This does that re-run, for jobs that can only affect
 * CI, and says so in an issue when it decides not to.
 */

import { httpStatus, isRateLimit, type Kit } from "../github/octokit";
import { isLost, type JobView, lossId, mayBeLost, originalOf } from "./evidence";
import type { Entry, JobKey, Ledger } from "./ledger";
import { planRerun, type RerunPlan, type WorkflowFiles } from "./workflow";

export type LostJobsMode = "off" | "dry-run" | "live";

export interface LostJobsConfig {
	/** `dry-run` decides and logs, and changes nothing. */
	mode: LostJobsMode;
	/** Re-runs allowed per clock hour, over every repository served. */
	maxPerHour: number;
	ledger: Ledger;
}

export interface LostJobsDeps extends LostJobsConfig {
	kit: Kit;
	owner: string;
	repo: string;
	/** A client for another repository of the same owner, to read a workflow it shares. */
	sibling(repo: string): Promise<Kit>;
	/** Epoch seconds. */
	now(): number;
	log(line: Record<string, unknown>): void;
}

type Run = Awaited<ReturnType<Kit["rest"]["actions"]["getWorkflowRun"]>>["data"];

interface Verdict {
	/** The job in the run's latest attempt. */
	job: JobView;
	key: JobKey;
	loss: string;
	/** Where its evidence is; also what a report of it is known by. */
	originalId: number;
	/**
	 * `rerun`: do it. `refuse`: do not, and say so. `skip`: nobody is waiting for
	 * it. `handled`: this very loss already has a ledger entry.
	 */
	action: "rerun" | "refuse" | "skip" | "handled";
	reason: string;
	covers: RerunPlan["covers"];
	entry: Entry | null;
}

export const ISSUE_TITLE = "CI jobs lost when a runner disconnected";
const ISSUE_MARKER = "<!-- merge-queue:lost-jobs -->";
/**
 * How long a batch waits for a re-run that is due but not there to see yet. The
 * message about a finished run normally arrives within seconds.
 */
export const HOLD_SECONDS = 15 * 60;

const seconds = (iso: string | null | undefined) => Math.floor(Date.parse(iso ?? "") / 1000) || 0;

export class LostJobs {
	constructor(private readonly deps: LostJobsDeps) {}

	private get at() {
		return { owner: this.deps.owner, repo: this.deps.repo };
	}

	/**
	 * A run has ended in failure: re-run what was lost. Safe to repeat. Returns
	 * how many jobs were (or, in a dry run, would be) re-run.
	 */
	async handleRun(ref: { id: number; attempt: number }): Promise<{ lost: number; rerun: number }> {
		const none = { lost: 0, rerun: 0 };
		const { kit, mode, ledger } = this.deps;
		if (mode === "off") return none;
		const { data: run } = await kit.rest.actions.getWorkflowRun({ ...this.at, run_id: ref.id });
		// Re-run since, by us or by a person: this message is about the past.
		if (run.run_attempt !== ref.attempt) return none;
		if (run.status !== "completed") throw new Error(`run ${ref.id} has not ended yet`);
		if (run.conclusion !== "failure") return none;

		const { failed, verdicts } = await this.assess(run);
		if (verdicts.length === 0) return none;
		// A claim without an outcome: the attempt that made it did not finish.
		const unfinished = (v: Verdict) =>
			v.entry?.state === "claimed" && v.entry.attempt === run.run_attempt;
		const due = verdicts.filter(
			(v) => v.action === "rerun" || (v.action === "handled" && unfinished(v)),
		);
		// GitHub re-runs either one job (and what needs it) or every failed job.
		// The second is right only when nothing else failed. Otherwise take one
		// now; the run ends again and the next one is handled then.
		const together = failed.every((f) => due.some((v) => v.job.id === f.id || v.covers(f.name)));
		const now = together ? due : due.slice(0, 1);
		for (const v of verdicts) {
			const later = due.includes(v) && !now.includes(v);
			this.log(run, v, later ? "after the job re-run first" : v.reason);
		}
		if (mode === "dry-run") return { lost: verdicts.length, rerun: now.length };

		const refused = verdicts.filter((v) => v.action === "refuse");
		let rerun = 0;
		if (now.length > 0) {
			const why = await this.rerun(run, now, together && now.length > 1);
			if (why === null) rerun = now.length;
			else {
				for (const v of now) {
					await ledger.settle(v.key, "refused");
					refused.push({ ...v, action: "refuse", reason: why });
					this.log(run, { ...v, action: "refuse" }, why);
				}
			}
		}
		if (refused.length > 0) await this.report(run, refused);
		return { lost: verdicts.length, rerun };
	}

	/**
	 * Which of these failed checks on a batch commit are waiting for a re-run, so
	 * that the queue does not take them for a verdict on the pull requests.
	 */
	async heldChecks(sha: string, names: string[]): Promise<Set<string>> {
		const held = new Set<string>();
		if (this.deps.mode !== "live") return held;
		const { kit, now } = this.deps;
		const runs = await kit.paginate(kit.rest.actions.listWorkflowRunsForRepo, {
			...this.at,
			head_sha: sha,
			per_page: 100,
		});
		for (const run of runs) {
			const ended = run.status === "completed";
			if (ended && run.conclusion !== "failure") continue;
			for (const v of (await this.assess(run)).verdicts) {
				const since = v.entry ? v.entry.at : ended ? seconds(run.updated_at) : now();
				const coming =
					v.action === "rerun" || (v.action === "handled" && v.entry?.state !== "refused");
				if (!coming || now() - since > HOLD_SECONDS) continue;
				for (const n of names) if (n === v.job.name || v.covers(n)) held.add(n);
			}
		}
		return held;
	}

	/** Every failed job of the run's latest attempt, and a verdict on each lost one. */
	private async assess(run: Run): Promise<{ failed: JobView[]; verdicts: Verdict[] }> {
		const { kit, ledger } = this.deps;
		const all: JobView[] = await kit.paginate(kit.rest.actions.listJobsForWorkflowRun, {
			...this.at,
			run_id: run.id,
			filter: "all",
			per_page: 100,
		});
		const failed = all.filter(
			(j) => j.run_attempt === run.run_attempt && j.conclusion === "failure",
		);
		const lost: { job: JobView; originalId: number }[] = [];
		for (const job of failed) {
			if (!mayBeLost(job)) continue;
			const original = originalOf(job, all);
			const { data: annotations } = await kit.rest.checks.listAnnotations({
				...this.at,
				check_run_id: original.id,
				per_page: 100,
			});
			if (isLost(job, annotations)) lost.push({ job, originalId: original.id });
		}
		if (lost.length === 0) return { failed, verdicts: [] };

		const files = await this.workflowFiles(run);
		const stale = await this.stale(run);
		const verdicts: Verdict[] = [];
		for (const { job, originalId } of lost) {
			const key: JobKey = {
				...this.at,
				sha: run.head_sha,
				workflow: workflowPath(run),
				job: job.name,
			};
			const loss = lossId(job);
			const entry = await ledger.get(key);
			const plan = planRerun(files, job.name);
			const verdict = (action: Verdict["action"], reason: string) =>
				verdicts.push({ job, key, loss, originalId, action, reason, covers: plan.covers, entry });

			if (entry?.loss === loss) verdict("handled", `already ${entry.state}`);
			else if (stale && run.event === "pull_request") verdict("skip", stale);
			else if (plan.risk) verdict("refuse", plan.risk);
			else if (stale) verdict("skip", stale);
			else if (run.event !== "pull_request" && run.event !== "push") {
				verdict("refuse", `its run was started by ${run.event}, not by a push or a pull request`);
			} else if (entry) {
				verdict(
					"refuse",
					entry.state === "refused"
						? "it was lost on this commit before"
						: "it was re-run once for this commit already, and was lost again",
				);
			} else verdict("rerun", "its machine went away");
		}
		return { failed, verdicts };
	}

	/** Why nobody is waiting for this run any more, or null. */
	private async stale(run: Run): Promise<string | null> {
		const { kit, owner, repo } = this.deps;
		const branch = run.head_branch ?? "";
		if (run.event === "pull_request") {
			const from = run.head_repository?.full_name?.toLowerCase();
			if (from !== `${owner}/${repo}`.toLowerCase()) return "it comes from a fork";
			const { data: open } = await kit.rest.pulls.list({
				...this.at,
				state: "open",
				head: `${owner}:${branch}`,
				per_page: 100,
			});
			return open.some((p) => p.head.sha === run.head_sha)
				? null
				: "the pull request is closed or has a newer commit";
		}
		if (run.event !== "push") return null;
		try {
			const { data } = await kit.rest.git.getRef({ ...this.at, ref: `heads/${branch}` });
			return data.object.sha === run.head_sha ? null : "the branch has a newer commit";
		} catch (e) {
			if (httpStatus(e) !== 404) throw e;
			return "the branch is gone";
		}
	}

	private async workflowFiles(run: Run): Promise<WorkflowFiles> {
		const { owner, repo } = this.deps;
		const entry = `${owner}/${repo}/${workflowPath(run)}@${run.head_sha}`;
		const text = new Map<string, string>();
		const wanted = [
			{ key: entry, ref: run.head_sha },
			...(run.referenced_workflows ?? []).map((w) => ({ key: w.path, ref: w.sha })),
		];
		for (const { key, ref } of wanted) {
			const [fileOwner = "", fileRepo = "", ...rest] = (key.split("@", 1)[0] ?? "").split("/");
			const content = await this.readFile(fileOwner, fileRepo, rest.join("/"), ref);
			if (content !== null) text.set(key.toLowerCase(), content);
		}
		return { entry, text };
	}

	/** Null when it cannot be read; the job is then not re-run. */
	private async readFile(
		owner: string,
		repo: string,
		path: string,
		ref: string,
	): Promise<string | null> {
		const { kit, sibling } = this.deps;
		const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
		try {
			// This repository's token reads its own files and any public repository's.
			const reader =
				same(owner, this.deps.owner) && !same(repo, this.deps.repo) ? await sibling(repo) : kit;
			const { data } = await reader.rest.repos.getContent({ owner, repo, path, ref });
			if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return null;
			return Buffer.from(data.content, "base64").toString("utf8");
		} catch (e) {
			const status = httpStatus(e);
			if (isRateLimit(e) || status === undefined || status >= 500) throw e;
			return null;
		}
	}

	/** Null when GitHub took it, otherwise why it will not happen. */
	private async rerun(run: Run, jobs: Verdict[], allFailed: boolean): Promise<string | null> {
		const { kit, ledger, maxPerHour, now } = this.deps;
		const fresh = jobs.filter((v) => v.entry === null);
		const allowed = fresh.length === 0 || (await ledger.take(fresh.length, maxPerHour, now()));
		for (const v of fresh) {
			const entry: Entry = {
				loss: v.loss,
				runId: run.id,
				attempt: run.run_attempt ?? 1,
				state: "claimed",
				at: now(),
			};
			if (!(await ledger.claim(v.key, entry))) {
				throw new Error(`run ${run.id}: a lost job was claimed concurrently`);
			}
		}
		if (!allowed) return `the limit of ${maxPerHour} automatic re-runs an hour was reached`;
		const first = jobs[0];
		if (!first) return null;
		try {
			if (allFailed) {
				await kit.rest.actions.reRunWorkflowFailedJobs({ ...this.at, run_id: run.id });
			} else {
				await kit.rest.actions.reRunJobForWorkflowRun({ ...this.at, job_id: first.job.id });
			}
		} catch (e) {
			const status = httpStatus(e);
			// Left `claimed`: the message is delivered again and picks it up.
			if (isRateLimit(e) || status === undefined || status >= 500) throw e;
			return `GitHub refused the re-run (HTTP ${status})`;
		}
		for (const v of jobs) await ledger.settle(v.key, "done");
		return null;
	}

	/** One open issue per repository; each loss is added to it once. */
	private async report(run: Run, refused: Verdict[]): Promise<void> {
		const { kit } = this.deps;
		const open = await kit.paginate(kit.rest.issues.listForRepo, {
			...this.at,
			state: "open",
			per_page: 100,
		});
		const issue = open.find((i) => !i.pull_request && i.body?.includes(ISSUE_MARKER));
		let known = issue?.body ?? "";
		if (issue) {
			const comments = await kit.paginate(kit.rest.issues.listComments, {
				...this.at,
				issue_number: issue.number,
				per_page: 100,
			});
			known += comments.map((c) => c.body ?? "").join("\n");
		}
		const marker = (v: Verdict) => `<!-- lost-job:${v.originalId} -->`;
		const added = refused.filter((v) => !known.includes(marker(v)));
		if (added.length === 0) return;
		const code = (s: string) => `\`${s.replaceAll("`", "'")}\``;
		const lines = added.map(
			(v) =>
				`- ${code(v.job.name)} in [${code(run.name ?? "run")} run ${run.id}](${run.html_url}), attempt ${run.run_attempt}, on ${code(v.job.runner_name ?? "?")}: not re-run because ${v.reason}. ${marker(v)}`,
		);
		if (issue) {
			await kit.rest.issues.createComment({
				...this.at,
				issue_number: issue.number,
				body: lines.join("\n"),
			});
			return;
		}
		await kit.rest.issues.create({
			...this.at,
			title: ISSUE_TITLE,
			body: [
				ISSUE_MARKER,
				"The machine running these jobs went away before they ended, and they were not",
				"re-run automatically. Check what each one had already done, then re-run it by",
				"hand if that is safe. Close this issue when they are dealt with; the next one",
				"opens a new issue.",
				"",
				...lines,
			].join("\n"),
		});
	}

	private log(run: Run, v: Verdict, reason: string): void {
		this.deps.log({
			level: v.action === "refuse" ? "warn" : "info",
			msg: "lost job",
			mode: this.deps.mode,
			repo: `${this.deps.owner}/${this.deps.repo}`,
			run: run.id,
			attempt: run.run_attempt,
			job: v.job.name,
			runner: v.job.runner_name,
			verdict: v.action,
			reason,
		});
	}
}

/** `path` can carry the ref it was read at. */
function workflowPath(run: Run): string {
	return run.path.split("@", 1)[0] ?? run.path;
}
