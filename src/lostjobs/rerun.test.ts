import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RestGitHub } from "../github/adapter";
import { QueueOctokit } from "../github/octokit";
import { memoryDynamo } from "../store/testing";
import {
	LOST,
	LOST_COMMUNICATION,
	NOT_LOST,
	OS_SHUTDOWN,
	type Outcome,
	SHUTDOWN_SIGNAL,
	SUCCESS,
} from "./fixtures";
import { DynamoLedger } from "./ledger";
import { HOLD_SECONDS, ISSUE_TITLE, LostJobs, type LostJobsMode } from "./rerun";

const API = "https://api.github.com";
const REPO = `${API}/repos/example-org/widgets`;
const SHA = "a".repeat(40);
const NOW = 1_797_361_900;
const iso = (s: number) => new Date(s * 1000).toISOString().replace(".000", "");

const CI = `
name: CI
jobs:
  lint: { runs-on: self-hosted, steps: [] }
  test: { runs-on: self-hosted, steps: [] }
  build: { runs-on: self-hosted, steps: [] }
  report: { needs: [test, build], runs-on: self-hosted, steps: [] }
  ship: { environment: production, runs-on: self-hosted, steps: [] }`;

interface Job {
	id: number;
	name: string;
	run_attempt: number;
	status: string;
	conclusion: string | null;
	steps: unknown[];
	runner_name: string | null;
	started_at: string;
	completed_at: string | null;
}

/** One repository with one run, behaving as the recorded ones did. */
class Actions {
	run = {
		id: 500,
		name: "CI",
		run_attempt: 1,
		event: "push",
		status: "completed",
		conclusion: "failure" as string | null,
		head_branch: "mq/main/1",
		head_sha: SHA,
		path: ".github/workflows/ci.yml",
		head_repository: { full_name: "example-org/widgets" },
		referenced_workflows: [],
		html_url: "https://github.test/runs/500",
		updated_at: iso(NOW),
	};
	jobs: Job[] = [];
	annotations = new Map<number, unknown[]>();
	branches = new Map([["mq/main/1", SHA]]);
	pulls: { head: { sha: string } }[] = [];
	issues: { number: number; title: string; body: string }[] = [];
	comments: string[] = [];
	/** What was asked for, e.g. `job 1001` or `failed jobs`. */
	reruns: string[] = [];
	/** Status codes to answer the next re-run requests with. */
	refuse: number[] = [];
	private ids = 1000;
	private runners = 0;

	add(name: string, o: Outcome): Job {
		const job = {
			id: ++this.ids,
			name,
			run_attempt: this.run.run_attempt,
			status: "completed",
			conclusion: o.conclusion,
			steps: o.steps,
			runner_name: `slot-${++this.runners}`,
			started_at: iso(NOW - 700 + this.runners),
			completed_at: iso(NOW - 100),
		};
		this.jobs.push(job);
		this.annotations.set(job.id, o.annotations);
		return job;
	}

	/**
	 * A new attempt: `ran` ran again with these outcomes; every other job is
	 * copied under a new id, with its runner and times but without annotations.
	 */
	nextAttempt(ran: Record<string, Outcome>): void {
		const before = this.jobs.filter((j) => j.run_attempt === this.run.run_attempt);
		this.run.run_attempt++;
		for (const old of before) {
			const again = ran[old.name];
			if (again) this.add(old.name, again);
			else this.jobs.push({ ...old, id: ++this.ids, run_attempt: this.run.run_attempt });
		}
		const now = this.jobs.filter((j) => j.run_attempt === this.run.run_attempt);
		this.run.conclusion = now.some((j) => j.conclusion === "failure") ? "failure" : "success";
	}

	handlers() {
		const rerun = (what: string) => {
			const status = this.refuse.shift();
			if (status) return HttpResponse.json({ message: "no" }, { status });
			this.reruns.push(what);
			return HttpResponse.json({}, { status: 201 });
		};
		const notFound = () => HttpResponse.json({ message: "Not Found" }, { status: 404 });
		return [
			http.get(`${REPO}/actions/runs`, () =>
				HttpResponse.json({ total_count: 1, workflow_runs: [this.run] }),
			),
			http.get(`${REPO}/actions/runs/500`, () => HttpResponse.json(this.run)),
			http.get(`${REPO}/actions/runs/500/jobs`, () =>
				HttpResponse.json({ total_count: this.jobs.length, jobs: this.jobs }),
			),
			http.get(`${REPO}/check-runs/:id/annotations`, ({ params }) =>
				HttpResponse.json(this.annotations.get(Number(params.id)) ?? []),
			),
			http.get(`${REPO}/commits/:sha/check-runs`, () =>
				HttpResponse.json({ total_count: this.jobs.length, check_runs: this.jobs }),
			),
			http.get(`${REPO}/commits/:sha/statuses`, () => HttpResponse.json([])),
			http.get(`${REPO}/contents/*`, () =>
				HttpResponse.json({ type: "file", content: Buffer.from(CI).toString("base64") }),
			),
			http.get(`${REPO}/git/ref/*`, ({ request }) => {
				const branch = decodeURIComponent(new URL(request.url).pathname).split("/heads/")[1];
				const sha = this.branches.get(branch ?? "");
				return sha ? HttpResponse.json({ object: { sha } }) : notFound();
			}),
			http.get(`${REPO}/pulls`, () => HttpResponse.json(this.pulls)),
			http.post(`${REPO}/actions/jobs/:id/rerun`, ({ params }) => rerun(`job ${params.id}`)),
			http.post(`${REPO}/actions/runs/500/rerun-failed-jobs`, () => rerun("failed jobs")),
			http.get(`${REPO}/issues`, () => HttpResponse.json(this.issues)),
			http.post(`${REPO}/issues`, async ({ request }) => {
				const body = (await request.json()) as { title: string; body: string };
				this.issues.push({ number: this.issues.length + 1, ...body });
				return HttpResponse.json({}, { status: 201 });
			}),
			http.get(`${REPO}/issues/1/comments`, () =>
				HttpResponse.json(this.comments.map((body) => ({ body }))),
			),
			http.post(`${REPO}/issues/1/comments`, async ({ request }) => {
				this.comments.push(((await request.json()) as { body: string }).body);
				return HttpResponse.json({}, { status: 201 });
			}),
		];
	}
}

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterAll(() => server.close());

let gh: Actions;
let db: ReturnType<typeof memoryDynamo>;
let logs: Record<string, unknown>[];
let now: number;
beforeEach(() => {
	gh = new Actions();
	db = memoryDynamo();
	logs = [];
	now = NOW;
	server.use(...gh.handlers());
});
afterEach(() => {
	server.resetHandlers();
	db.restore();
});

function lostJobs(mode: LostJobsMode = "live", maxPerHour = 20): LostJobs {
	const kit = new QueueOctokit({ auth: "test-token" });
	return new LostJobs({
		mode,
		maxPerHour,
		ledger: new DynamoLedger(db.client, "LostJobs"),
		kit,
		owner: "example-org",
		repo: "widgets",
		sibling: async () => kit,
		now: () => now,
		log: (line) => void logs.push(line),
	});
}
const handle = (attempt = gh.run.run_attempt, jobs = lostJobs()) =>
	jobs.handleRun({ id: 500, attempt });

describe("recognising a lost job", () => {
	it.each([
		["lost communication", [LOST_COMMUNICATION], []],
		["a shutdown signal", [SHUTDOWN_SIGNAL], [{ name: "Run x", conclusion: "cancelled" }]],
		["an operating system shutdown", [OS_SHUTDOWN], [{ name: "Run x", conclusion: "cancelled" }]],
	])("re-runs a job that ended with %s", async (_what, annotations, steps) => {
		const job = gh.add("test", { conclusion: "failure", annotations, steps });
		expect(await handle()).toEqual({ lost: 1, rerun: 1 });
		expect(gh.reruns).toEqual([`job ${job.id}`]);
		expect(gh.issues).toEqual([]);
	});

	it.each(Object.entries(NOT_LOST))("leaves %s alone", async (_what, outcome) => {
		gh.add("test", outcome);
		expect(await handle()).toEqual({ lost: 0, rerun: 0 });
		expect(gh.reruns).toEqual([]);
		expect(gh.issues).toEqual([]);
	});

	it("does nothing for a run that was cancelled as a whole", async () => {
		gh.add("test", LOST);
		gh.run.conclusion = "cancelled";
		await handle();
		expect(gh.reruns).toEqual([]);
	});
});

describe("what is re-run", () => {
	it("re-runs only the lost job when another one really failed", async () => {
		gh.add("lint", NOT_LOST["a failing test"] as Outcome);
		const lost = gh.add("test", LOST);
		await handle();
		expect(gh.reruns).toEqual([`job ${lost.id}`]);
	});

	it("re-runs several lost jobs together when nothing else failed", async () => {
		gh.add("lint", SUCCESS);
		gh.add("test", LOST);
		gh.add("build", LOST);
		// Failed only because the jobs it needs did; it runs again with them.
		gh.add("report", NOT_LOST["a failing test"] as Outcome);
		expect(await handle()).toEqual({ lost: 2, rerun: 2 });
		expect(gh.reruns).toEqual(["failed jobs"]);
	});

	it("re-runs several lost jobs one after the other beside a real failure", async () => {
		gh.add("lint", NOT_LOST["a failing test"] as Outcome);
		const test = gh.add("test", LOST);
		gh.add("build", LOST);
		await handle();
		expect(gh.reruns).toEqual([`job ${test.id}`]);

		gh.nextAttempt({ test: SUCCESS });
		await handle();
		// By its id in the new attempt, on the evidence of the first.
		const build = gh.jobs.find((j) => j.name === "build" && j.run_attempt === 2);
		expect(gh.reruns).toEqual([`job ${test.id}`, `job ${build?.id}`]);

		gh.nextAttempt({ build: SUCCESS });
		await handle();
		expect(gh.reruns).toHaveLength(2);
	});
});

describe("at most once", () => {
	it("ignores a repeated message, before and after GitHub shows the new attempt", async () => {
		gh.add("test", LOST);
		await handle(1);
		await handle(1);
		gh.nextAttempt({ test: SUCCESS });
		await handle(1);
		expect(gh.reruns).toHaveLength(1);
	});

	it("ignores a late message about an attempt that has been followed by another", async () => {
		gh.add("test", LOST);
		gh.nextAttempt({ test: LOST }); // somebody re-ran it by hand, and it was lost again
		await handle(1);
		expect(gh.reruns).toEqual([]);
		await handle(2);
		expect(gh.reruns).toHaveLength(1);
	});

	it("finishes a re-run whose first request did not get through", async () => {
		gh.add("test", LOST);
		gh.refuse = [502];
		await expect(handle()).rejects.toThrow();
		expect(gh.reruns).toEqual([]);
		await handle();
		await handle();
		expect(gh.reruns).toHaveLength(1);
		// Counted once against the hourly limit.
		expect([...db.items.values()].find((i) => i.pk === "hour")?.used).toBe(1);
	});

	it("reports a second loss, once, and does not re-run it", async () => {
		gh.add("test", LOST);
		await handle();
		gh.nextAttempt({ test: LOST });
		await handle();
		await handle();
		expect(gh.reruns).toHaveLength(1);
		expect(gh.issues).toHaveLength(1);
		expect(gh.issues[0]?.title).toBe(ISSUE_TITLE);
		expect(gh.issues[0]?.body).toContain("was lost again");
		expect(gh.comments).toEqual([]);
	});

	it("waits for the run to end", async () => {
		gh.add("test", LOST);
		gh.run.status = "in_progress";
		await expect(handle()).rejects.toThrow("not ended");
		expect(gh.reruns).toEqual([]);
	});

	it("reports a re-run GitHub refuses, and does not ask again", async () => {
		gh.add("test", LOST);
		gh.refuse = [403];
		await handle();
		await handle();
		expect(gh.reruns).toEqual([]);
		expect(gh.issues[0]?.body).toContain("GitHub refused the re-run (HTTP 403)");
	});
});

describe("nobody waiting", () => {
	it.each([
		["the branch moved on", () => gh.branches.set("mq/main/1", "b".repeat(40))],
		["the branch is gone", () => gh.branches.clear()],
		[
			"the pull request is closed",
			() => {
				gh.run.event = "pull_request";
			},
		],
		[
			"the pull request has a newer commit",
			() => {
				gh.run.event = "pull_request";
				gh.pulls = [{ head: { sha: "b".repeat(40) } }];
			},
		],
		[
			"the pull request comes from a fork",
			() => {
				gh.run.event = "pull_request";
				gh.pulls = [{ head: { sha: SHA } }];
				gh.run.head_repository.full_name = "someone/widgets";
			},
		],
	])("does nothing when %s", async (_what, change) => {
		gh.add("test", LOST);
		change();
		await handle();
		expect(gh.reruns).toEqual([]);
		expect(gh.issues).toEqual([]);
		expect(logs[0]).toMatchObject({ verdict: "skip" });
	});

	it("re-runs for an open pull request at this commit", async () => {
		gh.add("test", LOST);
		gh.run.event = "pull_request";
		gh.pulls = [{ head: { sha: SHA } }];
		await handle();
		expect(gh.reruns).toHaveLength(1);
	});
});

describe("jobs that change something outside CI", () => {
	it("reports a lost deploy instead of re-running it, even once its branch moved on", async () => {
		const ship = gh.add("ship", LOST);
		gh.branches.set("mq/main/1", "b".repeat(40));
		await handle();
		await handle();
		expect(gh.reruns).toEqual([]);
		expect(gh.issues).toHaveLength(1);
		expect(gh.issues[0]?.body).toContain("uses a deployment environment");
		expect(gh.issues[0]?.body).toContain(gh.run.html_url);
		expect(gh.issues[0]?.body).toContain(`lost-job:${ship.id}`);
	});

	it("adds the next one to the open issue", async () => {
		gh.add("ship", LOST);
		await handle();
		gh.nextAttempt({ ship: LOST });
		await handle();
		expect(gh.issues).toHaveLength(1);
		expect(gh.comments).toHaveLength(1);
	});

	it("re-runs the test lost beside it, and only that", async () => {
		gh.add("ship", LOST);
		const test = gh.add("test", LOST);
		await handle();
		expect(gh.reruns).toEqual([`job ${test.id}`]);
		expect(gh.issues[0]?.body).not.toContain("`test`");
	});

	it.each(["workflow_dispatch", "schedule", "release"])(
		"reports rather than re-runs a job of a %s run",
		async (event) => {
			gh.add("test", LOST);
			gh.run.event = event;
			await handle();
			expect(gh.reruns).toEqual([]);
			expect(gh.issues[0]?.body).toContain(`started by ${event}`);
		},
	);
});

describe("the hourly limit", () => {
	it("stops at the limit, says so, and allows more the next hour", async () => {
		gh.add("test", LOST);
		await handle(1, lostJobs("live", 1));
		gh.add("build", LOST);
		await handle(1, lostJobs("live", 1));
		expect(gh.reruns).toHaveLength(1);
		expect(gh.issues[0]?.body).toContain("limit of 1 automatic re-runs an hour");

		const ledger = new DynamoLedger(db.client, "LostJobs");
		expect(await ledger.take(1, 1, NOW)).toBe(false);
		expect(await ledger.take(1, 1, NOW + 3600)).toBe(true);
		expect(await ledger.take(5, 4, NOW + 7200)).toBe(false);
	});
});

describe("dry run and off", () => {
	it("decides and logs, and changes nothing", async () => {
		gh.add("test", LOST);
		gh.add("ship", LOST);
		expect(await handle(1, lostJobs("dry-run"))).toEqual({ lost: 2, rerun: 1 });
		expect(logs.map((l) => [l.mode, l.job, l.verdict])).toEqual([
			["dry-run", "test", "rerun"],
			["dry-run", "ship", "refuse"],
		]);
		expect(gh.reruns).toEqual([]);
		expect(gh.issues).toEqual([]);
		expect(db.items.size).toBe(0);
	});

	it("does not even look when off", async () => {
		gh.add("test", LOST);
		expect(await handle(1, lostJobs("off"))).toEqual({ lost: 0, rerun: 0 });
		expect(logs).toEqual([]);
	});
});

describe("a merge queue batch", () => {
	const batch = (jobs = lostJobs()) =>
		new RestGitHub({
			octokit: new QueueOctokit({ auth: "test-token" }),
			owner: "example-org",
			repo: "widgets",
			baseBranch: "main",
			heldChecks: (sha, failed) => jobs.heldChecks(sha, failed),
		}).readBatchChecks(SHA, ["lint", "test", "report"]);

	it("stays pending from the loss until the re-run has reported", async () => {
		gh.add("lint", SUCCESS);
		gh.add("test", LOST);
		// The required summary check fails only because the job it needs was lost.
		gh.add("report", NOT_LOST["a failing test"] as Outcome);
		gh.run.status = "in_progress";
		gh.run.conclusion = null;
		expect((await batch()).state).toBe("pending");

		gh.run.status = "completed";
		gh.run.conclusion = "failure";
		expect((await batch()).state).toBe("pending");
		await handle();
		expect((await batch()).state).toBe("pending");

		gh.nextAttempt({ test: SUCCESS, report: SUCCESS });
		for (const j of gh.jobs.slice(-2)) j.completed_at = iso(NOW + 60);
		expect((await batch()).state).toBe("success");
	});

	it("fails at once on a real failure beside the lost job", async () => {
		gh.add("lint", NOT_LOST["a failing test"] as Outcome);
		gh.add("test", LOST);
		expect(await batch()).toEqual({ state: "failure", failed: ["lint"] });
	});

	it("fails on a second loss, and when no re-run is coming", async () => {
		gh.add("lint", SUCCESS);
		gh.add("report", SUCCESS);
		gh.add("test", LOST);
		expect((await batch(lostJobs("dry-run"))).state).toBe("failure");

		now = NOW + HOLD_SECONDS + 1;
		expect((await batch()).state).toBe("failure");
		now = NOW;
		await handle();
		gh.nextAttempt({ test: LOST });
		expect((await batch()).state).toBe("failure");
	});
});
