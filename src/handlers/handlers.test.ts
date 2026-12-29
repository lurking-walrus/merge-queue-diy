import { createHmac, generateKeyPairSync } from "node:crypto";
import {
	ConflictException,
	CreateScheduleCommand,
	SchedulerClient,
	UpdateScheduleCommand,
} from "@aws-sdk/client-scheduler";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { LambdaFunctionURLEvent, SQSEvent } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { strictSummary } from "../core/decide";
import type { QueueState } from "../core/types";
import { RestGitHub } from "../github/adapter";
import { CONFIG_PATH } from "../github/config";
import { FAKE_APP_ID, FAKE_OWNER, FAKE_REPO, FakeGitHub } from "../github/fake";
import { currentRepositoryName, QueueOctokit } from "../github/octokit";
import { API, interceptGitHub } from "../github/testing";
import type { Ledger } from "../lostjobs/ledger";
import { DynamoQueueTable } from "../store/dynamo";
import { memoryDynamo } from "../store/testing";
import { atExpression, SchedulerWaker, SqsOutbox, scheduleName } from "./aws";
import { createIngestHandler } from "./ingest";
import { deduplicationId, messageGroupId, type QueueMessage } from "./messages";
import {
	createReconcileHandler,
	handleMessage,
	MISSING_CONFIG_TTL_SECONDS,
	MissingConfigCache,
	type ReconcileDeps,
	supersededInBatch,
	sweep,
} from "./reconcile";

const github = interceptGitHub();
beforeAll(() => github.server.listen({ onUnhandledFrame: "error" }));
afterEach(() => github.server.resetHandlers());
afterAll(() => github.server.close());

const SECRET = "test-only-webhook-secret";
const sign = (body: string) => `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;

// --- Ingest -----------------------------------------------------------------

function urlEvent(o: {
	body: string;
	headers?: Record<string, string>;
	method?: string;
	base64?: boolean;
}): LambdaFunctionURLEvent {
	return {
		body: o.base64 ? Buffer.from(o.body).toString("base64") : o.body,
		isBase64Encoded: o.base64 ?? false,
		headers: o.headers ?? {},
		requestContext: { http: { method: o.method ?? "POST" } },
	} as unknown as LambdaFunctionURLEvent;
}

describe("ingest handler", () => {
	const payload = JSON.stringify({
		installation: { id: 42 },
		repository: { name: FAKE_REPO, owner: { login: FAKE_OWNER } },
		pull_request: { base: { ref: "main" } },
	});
	const headers = (body: string) => ({
		"x-hub-signature-256": sign(body),
		"x-github-event": "pull_request",
		"x-github-delivery": "delivery-1",
	});
	const setup = () => {
		const sent: QueueMessage[] = [];
		const handle = createIngestHandler({
			env: {
				webhookSecret: SECRET,
				allowedOwners: [FAKE_OWNER],
				queueUrl: "https://sqs.example.test/q",
			},
			outbox: { send: async (m) => void sent.push(m) },
		});
		return { sent, handle };
	};

	it("verifies the raw body, routes it and enqueues one poke keyed by delivery", async () => {
		const { sent, handle } = setup();
		const res = await handle(urlEvent({ body: payload, headers: headers(payload) }));
		expect(res.statusCode).toBe(202);
		expect(sent).toEqual([
			{
				installationId: 42,
				owner: FAKE_OWNER,
				repo: FAKE_REPO,
				base: "main",
				id: "webhook:delivery-1",
			},
		]);
	});

	it("accepts a base64-encoded body, verifying the decoded bytes", async () => {
		const { sent, handle } = setup();
		const res = await handle(urlEvent({ body: payload, headers: headers(payload), base64: true }));
		expect(res.statusCode).toBe(202);
		expect(sent).toHaveLength(1);
	});

	it("rejects anything unsigned or mis-signed with 401 and enqueues nothing", async () => {
		const { sent, handle } = setup();
		const { "x-hub-signature-256": _, ...unsigned } = headers(payload);
		expect((await handle(urlEvent({ body: payload, headers: unsigned }))).statusCode).toBe(401);
		const reformatted = JSON.stringify(JSON.parse(payload), null, 2);
		expect(
			(await handle(urlEvent({ body: reformatted, headers: headers(payload) }))).statusCode,
		).toBe(401);
		expect(sent).toEqual([]);
	});

	it("answers non-POST, non-JSON and ignorable events without enqueuing", async () => {
		const { sent, handle } = setup();
		expect((await handle(urlEvent({ body: payload, method: "GET" }))).statusCode).toBe(405);
		expect((await handle(urlEvent({ body: "nope", headers: headers("nope") }))).statusCode).toBe(
			400,
		);
		const star = JSON.stringify({
			installation: { id: 42 },
			repository: JSON.parse(payload).repository,
		});
		const res = await handle(
			urlEvent({ body: star, headers: { ...headers(star), "x-github-event": "star" } }),
		);
		expect(res.statusCode).toBe(202);
		expect(sent).toEqual([]);
	});
});

// --- Messages and AWS adapters ---------------------------------------------

describe("message grouping", () => {
	const m: QueueMessage = {
		installationId: 1,
		owner: "Example-Org",
		repo: "Widgets",
		base: "main",
		id: "x",
	};

	it("groups by repository and base, with one separate group for 'every base'", () => {
		expect(messageGroupId(m)).toBe("example-org/widgets#main");
		expect(messageGroupId({ ...m, base: null })).toBe("example-org/widgets#*");
		expect(messageGroupId({ ...m, base: "feature/ünïcode" })).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it("deduplicates on the message id within a group", () => {
		expect(deduplicationId(m)).toBe(deduplicationId({ ...m }));
		expect(deduplicationId(m)).not.toBe(deduplicationId({ ...m, id: "y" }));
		expect(deduplicationId(m)).toHaveLength(64);
	});
});

describe("AWS adapters", () => {
	const m: QueueMessage = {
		installationId: 1,
		owner: "example-org",
		repo: "widgets",
		base: "main",
		id: "wake:1",
	};
	const sqs = mockClient(SQSClient);
	const scheduler = mockClient(SchedulerClient);
	afterEach(() => {
		sqs.reset();
		scheduler.reset();
	});

	it("sends to SQS FIFO with the queue's group and a dedup id", async () => {
		await new SqsOutbox(new SQSClient({ region: "us-east-1" }), "https://sqs.example.test/q").send(
			m,
		);
		expect(sqs.commandCalls(SendMessageCommand)[0]?.args[0].input).toEqual({
			QueueUrl: "https://sqs.example.test/q",
			MessageBody: JSON.stringify(m),
			MessageGroupId: "example-org/widgets#main",
			MessageDeduplicationId: deduplicationId(m),
		});
	});

	it("schedules one self-deleting wake-up per queue, replacing a pending one", async () => {
		const sent: QueueMessage[] = [];
		const waker = new SchedulerWaker(
			new SchedulerClient({ region: "us-east-1" }),
			{ send: async (x) => void sent.push(x) },
			{
				queueArn: "arn:aws:sqs:r:a:q.fifo",
				roleArn: "arn:aws:iam::a:role/r",
				group: "default",
				now: () => 1_000,
			},
		);
		await waker.wakeAt(m, 1_120);
		const input = scheduler.commandCalls(CreateScheduleCommand)[0]?.args[0].input;
		expect(input).toMatchObject({
			Name: scheduleName(m),
			ScheduleExpression: atExpression(1_120),
			ActionAfterCompletion: "DELETE",
			Target: {
				Arn: "arn:aws:sqs:r:a:q.fifo",
				SqsParameters: { MessageGroupId: "example-org/widgets#main" },
			},
		});

		scheduler
			.on(CreateScheduleCommand)
			.rejects(new ConflictException({ message: "exists", Message: "exists", $metadata: {} }));
		await waker.wakeAt(m, 1_010); // sooner than Scheduler can fire: rounded up to a minute
		expect(scheduler.commandCalls(UpdateScheduleCommand)[0]?.args[0].input.ScheduleExpression).toBe(
			atExpression(1_060),
		);

		await waker.wakeAt(m, 1_001); // "come straight back"
		expect(sent).toEqual([m]);
	});
});

// --- Reconcile ---------------------------------------------------------------

let db: ReturnType<typeof memoryDynamo> | undefined;
afterEach(() => {
	db?.restore();
	db = undefined;
});

function reconcileWorld(
	configText:
		| string
		| null = "mode: enforce\nrequired_checks: [ci]\nsettle_seconds: 0\nmax_wait_seconds: 0\n",
	fakeOptions: ConstructorParameters<typeof FakeGitHub>[0] = {},
) {
	const fake = new FakeGitHub(fakeOptions);
	github.use(fake);
	if (configText !== null) fake.files.set(CONFIG_PATH, configText);
	db = memoryDynamo();
	const sent: QueueMessage[] = [];
	const wakes: { m: QueueMessage; at: number }[] = [];
	const logs: Record<string, unknown>[] = [];
	const table = new DynamoQueueTable(db.client, "merge-queue");
	const deps: ReconcileDeps = {
		appId: FAKE_APP_ID,
		allowedOwners: [FAKE_OWNER],
		table,
		github: async () => new QueueOctokit({ auth: "test-token" }),
		currentName: async () => `${FAKE_OWNER}/${FAKE_REPO}`,
		outbox: { send: async (m) => void sent.push(m) },
		waker: { wakeAt: async (m, at) => void wakes.push({ m, at }) },
		now: () => fake.now,
		log: (l) => void logs.push(l),
	};
	const poke = (o: Partial<QueueMessage> = {}): QueueMessage => ({
		installationId: 42,
		owner: FAKE_OWNER,
		repo: FAKE_REPO,
		base: "main",
		id: "webhook:d1",
		...o,
	});
	return { fake, db, sent, wakes, logs, table, deps, poke };
}

describe("reconcile handler", () => {
	it("reconciles one queue end to end and stores its state", async () => {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" });
		w.fake.openPull({ "b.txt": "b" });
		w.fake.finishCi();

		expect(await handleMessage(w.deps, w.poke())).toEqual({
			kind: "reconciled",
			wakeAfterSeconds: 1800,
			batchId: 1,
			actions: { build: 1, report: 2 },
		});

		expect(w.fake.branchNames()).toEqual(["main", "mq/main/1"]);
		expect(
			(await w.table.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base: "main" }, 42).load()).batch
				?.status,
		).toBe("testing");
	});

	it.each([
		["failing", "failure"],
		["running", null],
		["missing", undefined],
	])("does not batch a PR with a %s required check", async (_, lint) => {
		const w = reconcileWorld("mode: enforce\nrequired_checks: [ci, lint]\nsettle_seconds: 0\n");
		const pr = w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi(); // `ci` passes
		if (lint !== undefined) w.fake.addCheckRun(w.fake.headOf(pr), "lint", lint);

		await handleMessage(w.deps, w.poke());

		expect(w.fake.branchNames()).toEqual(["main"]);
		expect(w.fake.pullState(pr)).toBe("open");
	});

	it("schedules the wake-up the core asks for", async () => {
		const w = reconcileWorld("mode: enforce\nrequired_checks: [ci]\nsettle_seconds: 120\n");
		w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();

		await handleMessage(w.deps, w.poke());

		expect(w.wakes).toEqual([
			{ m: w.poke({ id: `wake:${w.fake.now + 120}` }), at: w.fake.now + 120 },
		]);
	});

	it("fails the message when a report cannot be sent, after setting the wake-up", async () => {
		const w = reconcileWorld("mode: enforce\nrequired_checks: [ci]\nsettle_seconds: 120\n");
		w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();
		const report = vi
			.spyOn(RestGitHub.prototype, "report")
			.mockRejectedValueOnce(new Error("GitHub said no"));

		await expect(handleMessage(w.deps, w.poke())).rejects.toThrow("GitHub said no");
		expect(w.wakes).toHaveLength(1);

		// The redelivery sends it.
		expect(await handleMessage(w.deps, w.poke())).toMatchObject({ actions: { report: 1 } });
		expect(report).toHaveBeenCalledTimes(2);
		report.mockRestore();
	});

	/** A world whose next reconcile has an ejection comment to post on `pr`. */
	async function aboutToEject() {
		const w = reconcileWorld(
			"mode: enforce\nrequired_checks: [ci]\npr_checks: []\nsettle_seconds: 0\nmax_wait_seconds: 0\n",
			{ ci: () => ({ ci: "failure" }) },
		);
		const pr = w.fake.openPull({ "a.txt": "a" });
		await handleMessage(w.deps, w.poke());
		w.fake.finishCi();
		return { ...w, pr };
	}

	const refusal = (status: number, message: string, headers: Record<string, string> = {}) =>
		HttpResponse.json({ message }, { status, headers });
	const COMMENTS = `${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/issues/:number/comments`;
	const CHECK_RUNS = `${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/check-runs`;

	it.each([
		[403, "Unable to create comment because issue is locked."],
		[404, "Not Found"],
		[410, "Gone"],
		[422, "Validation Failed"],
	])("gives up on a comment refused with %i, logging it once", async (status, message) => {
		const w = await aboutToEject();
		const post = vi.fn(() => refusal(status, message));
		github.server.use(http.post(COMMENTS, post));

		await expect(handleMessage(w.deps, w.poke())).resolves.toMatchObject({ kind: "reconciled" });
		await handleMessage(w.deps, w.poke());

		expect(post).toHaveBeenCalledTimes(1);
		expect(w.logs).toEqual([
			expect.objectContaining({ level: "warn", effect: "comment", number: w.pr, status }),
		]);
	});

	it.each([404, 422])("gives up on a report refused with %i", async (status) => {
		const w = reconcileWorld("mode: enforce\nrequired_checks: [ci]\nsettle_seconds: 120\n");
		const pr = w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();
		const post = vi.fn(() => refusal(status, "no"));
		github.server.use(http.post(CHECK_RUNS, post));

		await expect(handleMessage(w.deps, w.poke())).resolves.toMatchObject({ kind: "reconciled" });
		await handleMessage(w.deps, w.poke());

		expect(post).toHaveBeenCalledTimes(1);
		expect(w.logs).toEqual([
			expect.objectContaining({ level: "warn", effect: "report", number: pr, status }),
		]);
	});

	it.each([
		["a primary rate limit", 403, "Forbidden", { "x-ratelimit-remaining": "0" }],
		["a secondary rate limit", 403, "You have exceeded a secondary rate limit.", {}],
		["a 403 with retry-after", 403, "Forbidden", { "retry-after": "60" }],
		["a 429", 429, "Too Many Requests", {}],
		["a server error", 502, "Bad Gateway", {}],
	] as [string, number, string, Record<string, string>][])(
		"retries a comment refused by %s",
		async (_, status, message, headers) => {
			const w = await aboutToEject();
			github.server.use(
				http.post(COMMENTS, () => refusal(status, message, headers), { once: true }),
			);

			await expect(handleMessage(w.deps, w.poke())).rejects.toMatchObject({ status });
			await expect(handleMessage(w.deps, w.poke())).resolves.toMatchObject({
				actions: { comment: 1 },
			});
			expect(w.fake.comments).toHaveLength(1);
		},
	);

	it.each([
		[
			"a secondary rate limit",
			"You have exceeded a secondary rate limit.",
			{ "retry-after": "60" },
		],
		["a primary rate limit", "Forbidden", { "x-ratelimit-remaining": "0" }],
	] as [string, string, Record<string, string>][])(
		"does not take %s on the branch rules to mean there are none",
		async (_, message, headers) => {
			const w = reconcileWorld();
			w.fake.requireReviews({ resolvedConversations: true });
			const pr = w.fake.openPull({ "a.txt": "a" });
			w.fake.openConversation(pr);
			w.fake.finishCi();
			github.server.use(
				http.get(
					`${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/rules/branches/*`,
					() => refusal(403, message, headers),
					{ once: true },
				),
			);

			await expect(handleMessage(w.deps, w.poke())).rejects.toMatchObject({ status: 403 });

			expect(w.fake.pullState(pr)).toBe("open");
			expect(w.fake.requests.filter((r) => r.startsWith("PUT "))).toEqual([]);
			expect(w.fake.comments).toEqual([]);
		},
	);

	it("retries a report that hit a rate limit", async () => {
		const w = reconcileWorld("mode: enforce\nrequired_checks: [ci]\nsettle_seconds: 120\n");
		w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();
		github.server.use(
			http.post(CHECK_RUNS, () => refusal(403, "API rate limit exceeded"), { once: true }),
		);

		await expect(handleMessage(w.deps, w.poke())).rejects.toMatchObject({ status: 403 });
		await expect(handleMessage(w.deps, w.poke())).resolves.toMatchObject({
			actions: { report: 1 },
		});
	});

	const ISSUES = `${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/issues`;
	const RUNS = `${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/actions/runs`;
	const REFS = `${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/git/refs/heads/*`;

	/** A world whose stored queue owes one clean-up. */
	async function owing(cleanup: NonNullable<QueueState["cleanup"]>[number]) {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" });
		const store = w.table.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base: "main" }, 42);
		const frozen = cleanup.type === "openIssue" ? "trees differ" : null;
		await store.save({ ...(await store.load()), nextBatchId: 7, frozen, cleanup: [cleanup] });
		return { ...w, stored: () => store.load() };
	}

	const owed = {
		deleteBranch: { type: "deleteBranch", branch: "mq/main/6" },
		cancelRuns: { type: "cancelRuns", sha: "abc" },
		openIssue: { type: "openIssue", title: "frozen", body: "stopped" },
	} as const;
	const route = {
		deleteBranch: (r: () => Response) => http.delete(REFS, r),
		cancelRuns: (r: () => Response) => http.get(RUNS, r),
		openIssue: (r: () => Response) => http.post(ISSUES, r),
	};

	it.each([
		["deleteBranch", 403],
		["cancelRuns", 403],
		["cancelRuns", 404],
		["openIssue", 403],
		["openIssue", 410],
		["openIssue", 422],
	] as const)("gives up on a %s refused with %i, logging it once", async (effect, status) => {
		const w = await owing(owed[effect]);
		const call = vi.fn(() => refusal(status, "no"));
		github.server.use(route[effect](call));

		await expect(handleMessage(w.deps, w.poke())).resolves.toMatchObject({ kind: "reconciled" });
		await handleMessage(w.deps, w.poke());

		expect(call).toHaveBeenCalledTimes(1);
		expect((await w.stored()).cleanup).toBeUndefined();
		expect(w.logs).toEqual([expect.objectContaining({ level: "warn", effect, status })]);
	});

	it.each(["deleteBranch", "cancelRuns", "openIssue"] as const)(
		"keeps a %s that hit a server error",
		async (effect) => {
			const w = await owing(owed[effect]);
			github.server.use(route[effect](() => refusal(502, "Bad Gateway")));

			await expect(handleMessage(w.deps, w.poke())).rejects.toMatchObject({ status: 502 });
			expect((await w.stored()).cleanup).toEqual([owed[effect]]);
		},
	);

	it("does nothing for a repository without a config file", async () => {
		const w = reconcileWorld(null);
		w.fake.openPull({ "a.txt": "a" });
		expect(await handleMessage(w.deps, w.poke())).toEqual({ kind: "disabled" });
		expect(w.db.items.size).toBe(0);
	});

	it("says why on each PR's check when the config file is invalid", async () => {
		const w = reconcileWorld("required_checks: [ci]\nbatch_sise: 3\n");
		const pr = w.fake.openPull({ "a.txt": "a" });
		expect(await handleMessage(w.deps, w.poke())).toEqual({ kind: "invalid-config" });
		expect(w.fake.queueChecks(w.fake.headOf(pr))[0]?.output.title).toContain("batch_sise");
		expect(w.db.items.size).toBe(0);
	});

	it("fans a poke for every base out to stored bases and bases with open PRs", async () => {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" });
		const release = w.table.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base: "release" }, 42);
		await release.save(await release.load());

		const out = await handleMessage(w.deps, w.poke({ base: null, id: "webhook:d2" }));

		expect(out.kind).toBe("fanned-out");
		expect(w.sent.map((m) => [m.base, m.id]).sort()).toEqual([
			["main", "webhook:d2>main"],
			["release", "webhook:d2>release"],
		]);
	});

	it("settles a poke for a branch no queue lives on with one read, forgetting a stale queue", async () => {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" }); // targets main, not the branch below
		const stale = w.table.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base: "backup/x" }, 42);
		await stale.save(await stale.load());
		w.fake.requests.length = 0;

		const out = await handleMessage(w.deps, w.poke({ base: "backup/x", id: "webhook:d3" }));

		expect(out).toEqual({ kind: "idle" });
		expect(w.fake.requests).toEqual(["GET /pulls"]);
		expect(await w.table.bases(FAKE_OWNER, FAKE_REPO)).toEqual([]);
	});

	it("routes a /dequeue to its PR's base, then applies it before reconciling", async () => {
		const w = reconcileWorld();
		const pr = w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();
		const command = { kind: "dequeue" as const, number: pr };

		await handleMessage(w.deps, w.poke({ base: null, command }));
		expect(w.sent).toEqual([w.poke({ base: "main", command, id: "webhook:d1>main" })]);

		await handleMessage(w.deps, w.sent[0] as QueueMessage);
		const state = await w.table
			.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base: "main" }, 42)
			.load();
		expect(state.held).toEqual([pr]);
		expect(state.entries).toEqual([]);
		expect(w.fake.lastReport(pr)?.state).toBe("held");
	});

	it("on a version conflict reloads and decides again instead of overwriting", async () => {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" });
		w.fake.openPull({ "b.txt": "b" });
		w.fake.finishCi();
		// Another writer bumps the item between this reconcile's load and its first save.
		const other = w.table.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base: "main" }, 42);
		await other.save(await other.load());
		w.db.interleave(() => {
			const item = [...w.db.items.values()][0] as Record<string, unknown>;
			item.version = Number(item.version) + 1;
		});

		expect((await handleMessage(w.deps, w.poke())).kind).toBe("reconciled");
		expect(w.fake.branchNames()).toEqual(["main", "mq/main/1"]);
	});

	it("drops a message for an owner the deployment does not serve, without calling GitHub", async () => {
		const w = reconcileWorld();
		expect(await handleMessage(w.deps, w.poke({ owner: "someone-else" }))).toEqual({
			kind: "not-allowed",
		});
		expect(w.fake.requests).toEqual([]);
	});

	it("reports a failed message and every later one in the batch back to SQS", async () => {
		const w = reconcileWorld();
		const handler = createReconcileHandler({
			...w.deps,
			github: async () => {
				throw Object.assign(new Error("boom"), { status: 502 });
			},
		});
		const record = (id: string, body: string) =>
			({ messageId: id, body }) as SQSEvent["Records"][number];
		const res = await handler({
			Records: [
				record("bad-json", "{"),
				record("fails", JSON.stringify(w.poke())),
				record("after", JSON.stringify(w.poke({ base: "release", id: "webhook:d9" }))),
			],
		});
		expect(res.batchItemFailures).toEqual([
			{ itemIdentifier: "fails" },
			{ itemIdentifier: "after" },
		]);
		expect(JSON.stringify(w.logs)).not.toContain("test-token");
	});

	it("does not fan out for a repository without a config file", async () => {
		const w = reconcileWorld(null);
		w.fake.openPull({ "a.txt": "a" });
		expect(await handleMessage(w.deps, w.poke({ base: null, id: "webhook:d4" }))).toEqual({
			kind: "disabled",
		});
		expect(w.sent).toEqual([]);
		expect(w.fake.requests.some((r) => r.startsWith("GET /pulls"))).toBe(false);
	});

	it("remembers a missing config file for a few minutes, and only a missing one", async () => {
		const w = reconcileWorld(null);
		w.fake.openPull({ "a.txt": "a" });
		const deps = { ...w.deps, configCache: new MissingConfigCache(() => w.fake.now) };
		expect((await handleMessage(deps, w.poke({ base: null }))).kind).toBe("disabled");
		const asked = w.fake.requests.length;

		w.fake.files.set(CONFIG_PATH, "mode: enforce\nrequired_checks: [ci]\n");
		expect((await handleMessage(deps, w.poke({ base: null }))).kind).toBe("disabled");
		expect(w.fake.requests.length).toBe(asked); // believed without asking GitHub again

		w.fake.now += MISSING_CONFIG_TTL_SECONDS + 1;
		expect((await handleMessage(deps, w.poke({ base: null }))).kind).toBe("fanned-out");
	});

	it("reconciles a queue once for a burst of pokes in one batch, keeping commands", async () => {
		const w = reconcileWorld();
		const pr = w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();
		const handler = createReconcileHandler(w.deps);
		const record = (id: string, m: QueueMessage) =>
			({ messageId: id, body: JSON.stringify(m) }) as SQSEvent["Records"][number];
		const queueCmd = { kind: "queue" as const, number: pr };
		const records = [
			record("look-1", w.poke({ id: "webhook:a" })),
			record("look-2", w.poke({ id: "webhook:b" })),
			record("cmd", w.poke({ id: "webhook:c", command: queueCmd })),
			record("other-base", w.poke({ base: "release", id: "webhook:d" })),
			record("look-3", w.poke({ id: "webhook:e" })),
		];
		expect([...supersededInBatch(records)].sort()).toEqual([
			["look-1", "look-3"],
			["look-2", "look-3"],
		]);

		const res = await handler({ Records: records });
		expect(res.batchItemFailures).toEqual([]);
		const handled = w.logs.filter((l) => l.msg === "reconcile").map((l) => l.trigger);
		expect(handled).toHaveLength(3);
		expect(w.logs.filter((l) => l.msg === "coalesced")).toHaveLength(2);
	});

	describe("a finished check", () => {
		const config =
			"mode: enforce\nrequired_checks: [ci]\npr_checks: [pr-only]\nsettle_seconds: 0\n";
		const world = () => {
			const w = reconcileWorld(config);
			const pr = w.fake.openPull({ "a.txt": "a" });
			const check = (checks: string[] | undefined, o: Partial<QueueMessage> = {}) =>
				w.poke({ base: null, id: "webhook:c1", ...(checks ? { checks } : {}), ...o });
			return { ...w, pr, check };
		};

		it.each([
			["a required check", ["ci"]],
			["a check required of PRs only", ["pr-only"]],
			["one of several that is waited for", ["docs", "ci"]],
			["nothing named", undefined],
		])("fans out for %s", async (_, checks) => {
			const w = world();
			expect(await handleMessage(w.deps, w.check(checks))).toEqual({
				kind: "fanned-out",
				bases: ["main"],
			});
			expect(w.sent).toEqual([w.poke({ id: "webhook:c1>main" })]);
		});

		it("is not fanned out when no queue waits for it", async () => {
			const w = world();
			expect(await handleMessage(w.deps, w.check(["docs"]))).toEqual({ kind: "unwatched-check" });
			expect(w.sent).toEqual([]);
			expect(w.fake.requests.some((r) => r.startsWith("GET /pulls"))).toBe(false);
		});

		it("is fanned out whatever its name when the config file is invalid", async () => {
			const w = reconcileWorld("required_checks: [ci]\nbatch_sise: 3\n");
			w.fake.openPull({ "a.txt": "a" });
			const out = await handleMessage(w.deps, w.poke({ base: null, checks: ["docs"] }));
			expect(out.kind).toBe("fanned-out");
		});

		// Nothing announces these clearing, so any look may be the one that finds it.
		it.each([
			["an unresolved review conversation", "[shadow] 1 unresolved review conversation"],
			["missing approvals", "waiting: 0 of 1 required approvals"],
			["strict", strictSummary("release")],
		])("still looks at a queue waiting on %s", async (_, summary) => {
			const w = world();
			const release = w.table.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base: "release" }, 42);
			const state = await release.load();
			await release.save({ ...state, reported: { "7": `abc|waiting|${summary}|enforce` } });

			expect(await handleMessage(w.deps, w.check(["docs"]))).toEqual({
				kind: "fanned-out",
				bases: ["release"],
			});
		});

		it("answers for every check of the pokes it stands in for", async () => {
			const outcomes = async (...checks: (string[] | undefined)[]) => {
				const w = world();
				const records = checks.map((c, i) => rec(`m${i}`, w.check(c, { id: `webhook:${i}` })));
				await createReconcileHandler(w.deps)({ Records: records });
				return w.logs.filter((l) => l.msg === "reconcile").map((l) => l.outcome);
			};
			// The awaited one comes first, and is skipped for the later, unawaited one.
			expect(await outcomes(["ci"], ["docs"])).toEqual(["fanned-out"]);
			expect(await outcomes(["docs"], ["ci"], ["lint"])).toEqual(["fanned-out"]);
			// A sweep or a PR event in the burst still looks.
			expect(await outcomes(undefined, ["docs"])).toEqual(["fanned-out"]);
			expect(await outcomes(["docs"], undefined)).toEqual(["fanned-out"]);
			expect(await outcomes(["docs"], ["lint"])).toEqual(["unwatched-check"]);
		});

		it("lands a batch from its own check events, ignoring the others", async () => {
			const w = world();
			const deliver = async (m: QueueMessage) => {
				w.sent.push(m);
				for (let next = w.sent.shift(); next; next = w.sent.shift()) {
					await handleMessage(w.deps, next);
				}
			};
			w.fake.addCheckRun(w.fake.headOf(w.pr), "pr-only", "success");
			w.fake.finishCi();
			await deliver(w.check(["ci"]));
			expect(w.fake.branchNames()).toContain("mq/main/1");

			w.fake.finishCi();
			await deliver(w.check(["docs"], { id: "webhook:c2" }));
			expect(w.fake.pullState(w.pr)).toBe("open");
			await deliver(w.check(["ci"], { id: "webhook:c3" }));
			expect(w.fake.pullState(w.pr)).toBe("merged");
		});
	});

	it("sweeps each repository with a stored queue once, and the fan-out reaches every queue", async () => {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" });
		for (const base of ["main", "release"]) {
			const s = w.table.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base }, 42);
			await s.save(await s.load());
		}
		expect(await sweep(w.deps)).toBe(1);
		expect(w.sent).toEqual([w.poke({ base: null, id: `sweep:${w.fake.now}` })]);

		const fanned = w.sent.splice(0);
		await handleMessage(w.deps, fanned[0] as QueueMessage);
		expect(w.sent.map((m) => [m.base, m.id]).sort()).toEqual([
			["main", `sweep:${w.fake.now}>main`],
			["release", `sweep:${w.fake.now}>release`],
		]);
	});

	it("batches a PR that went green with every later webhook lost, within one sweep", async () => {
		const w = reconcileWorld();
		const at = { owner: FAKE_OWNER, repo: FAKE_REPO, base: "main" };
		const pr = w.fake.openPull({ "a.txt": "a" });

		// The one look it gets: its check is still running.
		await handleMessage(w.deps, w.poke());
		expect(w.fake.lastReport(pr)?.state).toBe("waiting");
		expect(w.fake.pullState(pr)).toBe("open");
		expect(w.wakes).toEqual([]); // no wake-up will bring the queue back to it

		w.fake.finishCi(); // green, and nothing is delivered
		w.fake.now += 10 * 60;

		// Only what the sweep sends, and what that sends in turn, is processed.
		await sweep(w.deps);
		const outcomes = [];
		for (let m = w.sent.shift(); m; m = w.sent.shift()) {
			outcomes.push(await handleMessage(w.deps, m));
		}

		expect(outcomes).toMatchObject([
			{ kind: "fanned-out", bases: [at.base] },
			{ kind: "reconciled", actions: { land: 1 } },
		]);
		expect(w.fake.pullState(pr)).toBe("merged");
		expect((await w.table.queue(at, 42).load()).nextBatchId).toBe(2);
	});
});

// --- Failures: who else they hold back, and which never come back -----------

const refusal = (status: number, message = "refused") =>
	Object.assign(new Error(message), { status, response: { data: { message } } });

const rec = (id: string, m: QueueMessage) =>
	({
		messageId: id,
		body: JSON.stringify(m),
		attributes: { MessageGroupId: messageGroupId(m), ApproximateReceiveCount: "2" },
	}) as unknown as SQSEvent["Records"][number];

const failedIds = async (deps: ReconcileDeps, records: SQSEvent["Records"]) =>
	(await createReconcileHandler(deps)({ Records: records })).batchItemFailures.map(
		(f) => f.itemIdentifier,
	);

describe("a failed run", () => {
	const m: QueueMessage = {
		installationId: 42,
		owner: FAKE_OWNER,
		repo: FAKE_REPO,
		base: null,
		run: { id: 500, attempt: 1 },
		id: "run:500:1",
	};

	it("is looked at whether or not the repository has a queue, and reaches no queue", async () => {
		const w = reconcileWorld(null);
		const run = vi.fn(() =>
			HttpResponse.json({ run_attempt: 1, status: "completed", conclusion: "success" }),
		);
		github.server.use(http.get(`${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/actions/runs/500`, run));
		const lostJobs = { mode: "dry-run" as const, maxPerHour: 1, ledger: {} as Ledger };

		const outcome = { kind: "run-checked", lostJobs: { lost: 0, rerun: 0 } };
		expect(await handleMessage({ ...w.deps, lostJobs }, m)).toEqual(outcome);
		expect(run).toHaveBeenCalledTimes(1);
		expect(w.sent).toEqual([]);
		expect(await handleMessage(w.deps, m)).toEqual(outcome);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("has its own message group, and is never taken for a poke", () => {
		const poke = { ...m, run: undefined, id: "webhook:1" };
		expect(messageGroupId(m)).not.toBe(messageGroupId(poke));
		const records = [m, poke, { ...m, run: { id: 501, attempt: 1 } }, poke].map((body, i) => ({
			messageId: String(i),
			body: JSON.stringify(body),
		})) as SQSEvent["Records"];
		expect([...supersededInBatch(records)]).toEqual([["1", "3"]]);
	});

	it("is enqueued once per attempt, however often GitHub delivers it", async () => {
		const sent: QueueMessage[] = [];
		const handle = createIngestHandler({
			env: { webhookSecret: SECRET, allowedOwners: [FAKE_OWNER], queueUrl: "https://q.test" },
			outbox: { send: async (x) => void sent.push(x) },
		});
		const body = JSON.stringify({
			action: "completed",
			installation: { id: 42 },
			repository: { name: FAKE_REPO, owner: { login: FAKE_OWNER } },
			workflow_run: { id: 500, run_attempt: 1, conclusion: "failure" },
		});
		for (const delivery of ["d1", "d2"]) {
			await handle(
				urlEvent({
					body,
					headers: {
						"x-hub-signature-256": sign(body),
						"x-github-event": "workflow_run",
						"x-github-delivery": delivery,
					},
				}),
			);
		}
		expect(sent).toEqual([m, m]);
		expect(new Set(sent.map(deduplicationId)).size).toBe(1);
	});
});

describe("a failing message in a batch", () => {
	/** `poisoned` can never get a token; every other repository works. */
	const world = () => {
		const w = reconcileWorld();
		const asked: string[] = [];
		const deps: ReconcileDeps = {
			...w.deps,
			github: async (id, repo) => {
				asked.push(repo);
				if (repo === "poisoned") throw refusal(502, "Bad Gateway");
				return w.deps.github(id, repo);
			},
		};
		return { ...w, deps, asked };
	};

	it("holds back only its own group, so other repositories are still processed", async () => {
		const w = world();
		const pr = w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();
		const records = [
			rec("poison", w.poke({ repo: "poisoned", base: null, command: { kind: "unfreeze" } })),
			rec("healthy", w.poke()),
			rec("poison-later", w.poke({ repo: "poisoned", base: null, id: "webhook:2" })),
			rec("healthy-too", w.poke({ base: null, id: "webhook:3" })),
		];
		expect(await failedIds(w.deps, records)).toEqual(["poison", "poison-later"]);
		expect(w.asked).toEqual(["poisoned", FAKE_REPO, FAKE_REPO]);
		expect(w.fake.pullState(pr)).toBe("merged");
	});

	it("hands back the rest of its group, in order, without processing it", async () => {
		const w = world();
		const command = { kind: "dequeue" as const, number: 1 };
		const bad = (id: string) => rec(id, w.poke({ repo: "poisoned", command, id }));
		expect(await failedIds(w.deps, [bad("first"), bad("second"), bad("third")])).toEqual([
			"first",
			"second",
			"third",
		]);
		expect(w.asked).toEqual(["poisoned"]);
	});

	it("does not drop a coalesced message whose stand-in was not processed", async () => {
		const w = world();
		const at = { repo: "poisoned" };
		const records = [
			rec("look", w.poke({ ...at, id: "webhook:a" })),
			rec("command", w.poke({ ...at, command: { kind: "unfreeze" }, id: "webhook:b" })),
			rec("stand-in", w.poke({ ...at, id: "webhook:c" })),
		];
		expect(await failedIds(w.deps, records)).toEqual(["look", "command", "stand-in"]);
		expect(w.logs.filter((l) => l.msg === "coalesced")).toEqual([]);
	});

	it("logs why, without credentials", async () => {
		const w = reconcileWorld();
		const deps = {
			...w.deps,
			github: async () => {
				throw new Error("socket hang up for ghs_abcdefghijklmnop\nAuthorization: secret");
			},
		};
		await failedIds(deps, [rec("m", w.poke())]);
		expect(w.logs[0]).toMatchObject({ detail: "socket hang up for [redacted]", receiveCount: 2 });
		expect(JSON.stringify(w.logs)).not.toContain("secret");
	});
});

describe("a message about to be dead-lettered that no sweep can recreate", () => {
	const nth = (receive: number, m: QueueMessage, id = "m") =>
		({
			...rec(id, m),
			attributes: {
				MessageGroupId: messageGroupId(m),
				ApproximateReceiveCount: String(receive),
			},
		}) as SQSEvent["Records"][number];

	/** A queued, untested PR and a `/dequeue` for it. */
	async function dequeueing() {
		const w = reconcileWorld("mode: enforce\nrequired_checks: [ci]\nsettle_seconds: 600\n");
		const pr = w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();
		await handleMessage(w.deps, w.poke());
		const m = w.poke({ command: { kind: "dequeue", number: pr }, base: null, id: "webhook:c" });
		return { ...w, pr, m };
	}

	const answer = (status: number, headers?: Record<string, string>) =>
		HttpResponse.json({ message: "no" }, { status, headers });
	const PULL = `${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/pulls/:number`;

	it.each([
		["a secondary rate limit", 403, { "retry-after": "60" }],
		["a 429", 429, {}],
		["a server error", 503, {}],
	] as [string, number, Record<string, string>][])(
		"delivers a /dequeue again later after %s, and it then takes effect",
		async (_, status, headers) => {
			const w = await dequeueing();
			github.server.use(http.get(PULL, () => answer(status, headers), { once: true }));
			w.wakes.length = 0;

			expect(await failedIds(w.deps, [nth(5, w.m)])).toEqual([]);

			expect(w.wakes).toEqual([{ m: { ...w.m, deferrals: 1 }, at: w.fake.now + 30 * 60 }]);
			await handleMessage(w.deps, w.wakes[0]?.m as QueueMessage);
			expect(w.sent).toEqual([expect.objectContaining({ base: "main", command: w.m.command })]);
		},
	);

	it("leaves it to SQS while receives remain", async () => {
		const w = await dequeueing();
		github.server.use(http.get(PULL, () => answer(503)));
		w.wakes.length = 0;
		expect(await failedIds(w.deps, [nth(4, w.m)])).toEqual(["m"]);
		expect(w.wakes).toEqual([]);
	});

	it("gives up to the dead-letter queue after a day of trying", async () => {
		const w = await dequeueing();
		github.server.use(http.get(PULL, () => answer(503)));
		w.wakes.length = 0;
		expect(await failedIds(w.deps, [nth(5, { ...w.m, deferrals: 24 } as QueueMessage)])).toEqual([
			"m",
		]);
		expect(w.wakes).toEqual([]);
	});

	it("keeps the message when it cannot be scheduled", async () => {
		const w = await dequeueing();
		github.server.use(http.get(PULL, () => answer(503)));
		const waker = { wakeAt: async () => Promise.reject(new Error("throttled")) };
		expect(await failedIds({ ...w.deps, waker }, [nth(5, w.m)])).toEqual(["m"]);
	});

	it("also saves one waiting behind a failed message of its group", async () => {
		const w = await dequeueing();
		github.server.use(http.get(PULL, () => answer(503)));
		w.wakes.length = 0;
		const behind = { ...w.m, id: "webhook:behind" };
		const records = [nth(2, w.m, "first"), nth(5, behind, "behind")];
		expect(await failedIds(w.deps, records)).toEqual(["first"]);
		expect(w.wakes.map((x) => x.m.id)).toEqual(["webhook:behind"]);
	});

	it.each([
		["a /queue", { command: { kind: "queue", number: 1, at: 100 } }],
		["an unfreeze", { command: { kind: "unfreeze", at: 100 }, base: null }],
	] as [string, Partial<QueueMessage>][])("delivers %s again later", async (_, o) => {
		const w = reconcileWorld();
		const deps = { ...w.deps, github: async () => Promise.reject(refusal(502)) };
		expect(await failedIds(deps, [nth(5, w.poke(o))])).toEqual([]);
		expect(w.wakes.map((x) => x.m.command)).toEqual([o.command]);
	});

	it.each([
		["queue", "dequeue"],
		["dequeue", "queue"],
	] as const)("does not let a late /%s overrule a newer /%s", async (late, newer) => {
		const w = reconcileWorld();
		const pr = w.fake.openPull({ "a.txt": "a" });
		const command = (kind: "queue" | "dequeue", at: number) =>
			w.poke({ command: { kind, number: pr, at }, id: `webhook:${kind}` });

		await handleMessage(w.deps, command(newer, 200));
		await handleMessage(w.deps, command(late, 100));

		const state = await w.table
			.queue({ owner: FAKE_OWNER, repo: FAKE_REPO, base: "main" }, 42)
			.load();
		expect(state.held).toEqual(newer === "dequeue" ? [pr] : []);
	});

	it("delivers a failed run's message again later", async () => {
		const w = reconcileWorld();
		const deps = { ...w.deps, github: async () => Promise.reject(refusal(502)) };
		const m = w.poke({ base: null, run: { id: 7, attempt: 1 }, id: "run:7:1" });
		expect(await failedIds(deps, [nth(5, m)])).toEqual([]);
		expect(w.wakes.map((x) => x.m)).toEqual([{ ...m, deferrals: 1 }]);
	});

	it.each([
		["a /queue of unknown age", { command: { kind: "queue", number: 1 } }],
		["an unfreeze of unknown age", { command: { kind: "unfreeze" }, base: null }],
	] as [string, Partial<QueueMessage>][])("does not defer %s", async (_, o) => {
		const w = reconcileWorld();
		const deps = { ...w.deps, github: async () => Promise.reject(refusal(502)) };
		expect(await failedIds(deps, [nth(5, w.poke(o))])).toEqual(["m"]);
		expect(w.wakes).toEqual([]);
	});

	it.each([
		["a secondary rate limit", 403, { "retry-after": "60" }],
		["a 429", 429, {}],
		["a server error", 502, {}],
	] as [string, number, Record<string, string>][])(
		"delivers a poke again later after %s when the sweep does not visit the repository",
		async (_, status, headers) => {
			const w = reconcileWorld();
			github.server.use(
				http.get(
					`${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/pulls`,
					() => HttpResponse.json({ message: "no" }, { status, headers }),
					{ once: true },
				),
			);
			const m = w.poke({ base: null, checks: ["ci"] });

			expect(await failedIds(w.deps, [nth(5, m)])).toEqual([]);

			// Whichever poke is kept stands for all of them, so it looks at everything.
			expect(w.wakes.map((x) => x.m)).toEqual([{ ...m, checks: undefined, deferrals: 1 }]);
		},
	);

	it("leaves a poke to the sweep when the repository has a stored queue", async () => {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" });
		await handleMessage(w.deps, w.poke());
		const deps = { ...w.deps, github: async () => Promise.reject(refusal(502)) };
		w.wakes.length = 0;
		expect(await failedIds(deps, [nth(5, w.poke())])).toEqual(["m"]);
		expect(w.wakes).toEqual([]);
	});

	it("keeps the poke with SQS when the stored queues cannot be read", async () => {
		const w = reconcileWorld();
		const table = Object.assign(Object.create(w.table), {
			bases: async () => Promise.reject(new Error("throttled")),
		});
		const deps = { ...w.deps, table, github: async () => Promise.reject(refusal(502)) };
		expect(await failedIds(deps, [nth(5, w.poke())])).toEqual(["m"]);
	});

	it("does not keep one for a repository that has disappeared", async () => {
		const w = await dequeueing();
		const deps: ReconcileDeps = {
			...w.deps,
			github: async () => Promise.reject(refusal(404, "Not Found")),
		};
		w.wakes.length = 0;
		expect(await failedIds(deps, [nth(5, w.m)])).toEqual([]);
		expect(w.wakes).toEqual([]);
	});

	it("schedules each such message apart from the queue's wake-up", () => {
		const poke = { installationId: 42, owner: "o", repo: "r", base: "main" };
		const a = { ...poke, id: "webhook:a", command: { kind: "dequeue" as const, number: 1 } };
		const b = { ...a, id: "webhook:b" };
		expect(new Set([a, b, { ...poke, id: "wake:1" }].map(scheduleName)).size).toBe(3);
		expect(scheduleName({ ...poke, id: "wake:1" })).toBe(scheduleName({ ...poke, id: "wake:2" }));
	});
});

describe("a batch that would outlast the function", () => {
	it("hands back the messages it has no time for, without starting them", async () => {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" });
		let asked = 0;
		const deps: ReconcileDeps = {
			...w.deps,
			github: async (id, repo) => {
				asked++;
				w.fake.now += 50;
				return w.deps.github(id, repo);
			},
		};
		const records = [
			rec("first", w.poke()),
			rec("late", w.poke({ base: "release", id: "webhook:2" })),
			rec("later", w.poke({ base: null, id: "webhook:3" })),
		];

		expect(await failedIds(deps, records)).toEqual(["late", "later"]);
		expect(asked).toBe(1);
		expect(w.logs.filter((l) => l.level === "error")).toEqual([]);
	});

	it("still saves a /dequeue it has no time for on its last receive", async () => {
		const w = reconcileWorld();
		const deps: ReconcileDeps = {
			...w.deps,
			github: async (id, repo) => {
				w.fake.now += 50;
				return w.deps.github(id, repo);
			},
		};
		const m = w.poke({ command: { kind: "dequeue", number: 1 }, base: null, id: "webhook:c" });
		const last = {
			...rec("late", m),
			attributes: { MessageGroupId: messageGroupId(m), ApproximateReceiveCount: "5" },
		} as SQSEvent["Records"][number];

		expect(await failedIds(deps, [rec("first", w.poke()), last])).toEqual([]);
		expect(w.wakes.map((x) => x.m.id)).toContain("webhook:c");
	});
});

describe("a repository that cannot get a token", () => {
	const OLD = "old-widgets";
	const key = (base: string, repo = OLD) => ({ owner: FAKE_OWNER, repo, base });
	/** A queue stored under a name GitHub now refuses with `error`. */
	const world = async (error: unknown, currentName: () => Promise<string | null>) => {
		const w = reconcileWorld();
		const deps: ReconcileDeps = {
			...w.deps,
			currentName,
			github: async (id, repo) => {
				if (repo === OLD) throw error;
				return w.deps.github(id, repo);
			},
		};
		const store = w.table.queue(key("main"), 42);
		await store.save({ ...(await store.load()), nextBatchId: 7 });
		return { ...w, deps, stored: () => w.table.bases(FAKE_OWNER, OLD) };
	};
	const renamed = async () => `${FAKE_OWNER}/${FAKE_REPO}`;

	it("is forgotten under its old name once renamed, each queue from its own group", async () => {
		const w = await world(refusal(422), renamed);

		expect(await handleMessage(w.deps, w.poke({ repo: OLD, base: null }))).toMatchObject({
			kind: "renamed",
			bases: ["main"],
		});
		expect(await w.stored()).toEqual(["main"]);

		expect(await handleMessage(w.deps, w.sent[0] as QueueMessage)).toMatchObject({
			kind: "renamed",
		});
		expect(await w.stored()).toEqual([]);
	});

	it("starts cleanly under its new name", async () => {
		const w = await world(refusal(422), renamed);
		await handleMessage(w.deps, w.poke({ repo: OLD }));
		w.fake.openPull({ "a.txt": "a" });
		w.fake.openPull({ "b.txt": "b" });
		w.fake.finishCi();

		expect(await handleMessage(w.deps, w.poke())).toMatchObject({
			kind: "reconciled",
			batchId: 1,
		});
		expect(w.fake.branchNames()).toEqual(["main", "mq/main/1"]);
	});

	it("keeps a frozen queue even when renamed", async () => {
		const w = await world(refusal(422), renamed);
		const store = w.table.queue(key("main"), 42);
		await store.save({ ...(await store.load()), frozen: "trees differ" });
		await handleMessage(w.deps, w.poke({ repo: OLD }));
		expect(await w.stored()).toEqual(["main"]);
	});

	it.each([
		["the installation has no such repository", 422],
		["the installation is gone", 404],
	])("is skipped, not retried, and kept when %s", async (_, status) => {
		const w = await world(refusal(status), async () => null);
		expect(await failedIds(w.deps, [rec("m", w.poke({ repo: OLD, base: null }))])).toEqual([]);
		expect(w.logs[0]).toMatchObject({ level: "warn", outcome: "unreachable", error: "refused" });
		expect(await w.stored()).toEqual(["main"]);
	});

	it.each([
		["a server error", refusal(502), renamed],
		["a rate limit", refusal(429), renamed],
		["a forbidden or secondary rate limit", refusal(403), renamed],
		["a network failure", new TypeError("fetch failed"), renamed],
		["a refusal although the name is current", refusal(422), async () => `Example-Org/${OLD}`],
		[
			"a failed rename lookup",
			refusal(422),
			async () => {
				throw refusal(502);
			},
		],
	])("is retried, keeping state, after %s", async (_, error, currentName) => {
		const w = await world(error, currentName);
		expect(await failedIds(w.deps, [rec("m", w.poke({ repo: OLD }))])).toEqual(["m"]);
		expect(await w.stored()).toEqual(["main"]);
	});
});

describe("a queue whose base branch was deleted", () => {
	const key = { owner: FAKE_OWNER, repo: FAKE_REPO, base: "gone" };
	const world = async (frozen: string | null = null) => {
		const w = reconcileWorld();
		const store = w.table.queue(key, 42);
		await store.save({ ...(await store.load()), nextBatchId: 7, frozen });
		return { ...w, stored: () => w.table.bases(FAKE_OWNER, FAKE_REPO) };
	};

	it("is forgotten", async () => {
		const w = await world();
		expect(await handleMessage(w.deps, w.poke({ base: "gone" }))).toEqual({ kind: "base-deleted" });
		expect(await w.stored()).toEqual([]);
	});

	it("does what it still owes first, and is forgotten even if refused", async () => {
		const w = await world();
		const store = w.table.queue(key, 42);
		const state = await store.load();
		await store.save({ ...state, cleanup: [{ type: "cancelRuns", sha: "abc" }] });
		const list = vi.fn(() => HttpResponse.json({ message: "no" }, { status: 403 }));
		github.server.use(http.get(`${API}/repos/${FAKE_OWNER}/${FAKE_REPO}/actions/runs`, list));

		expect(await handleMessage(w.deps, w.poke({ base: "gone" }))).toEqual({ kind: "base-deleted" });
		expect(list).toHaveBeenCalledTimes(1);
		expect(await w.stored()).toEqual([]);
	});

	it("is kept while frozen, without being retried", async () => {
		const w = await world("trees differ");
		expect(await failedIds(w.deps, [rec("m", w.poke({ base: "gone" }))])).toEqual([]);
		expect(await w.stored()).toEqual(["gone"]);
	});

	it.each(["/git/ref/heads/gone", "/pulls"])(
		"is retried and kept when GitHub errors on %s",
		async (path) => {
			const w = await world();
			github.server.use(
				http.get(`${API}/repos/${FAKE_OWNER}/${FAKE_REPO}${path}`, () =>
					HttpResponse.json({ message: "Server Error" }, { status: 500 }),
				),
			);
			expect(await failedIds(w.deps, [rec("m", w.poke({ base: "gone" }))])).toEqual(["m"]);
			expect(await w.stored()).toEqual(["gone"]);
		},
	);
});

describe("currentRepositoryName", () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "spki", format: "pem" },
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
	});
	const ask = () =>
		currentRepositoryName({ appId: "1", privateKey }, 42, FAKE_OWNER, "old-widgets");
	const token = (seen: unknown[]) =>
		http.post(`${API}/app/installations/42/access_tokens`, async ({ request }) => {
			seen.push(await request.json());
			return HttpResponse.json({ token: "t", expires_at: "2030-01-01T00:00:00Z" }, { status: 201 });
		});
	const old = `${API}/repos/${FAKE_OWNER}/old-widgets`;

	it("follows a rename's redirect with a token that reads metadata only", async () => {
		const seen: unknown[] = [];
		github.server.use(
			token(seen),
			http.get(old, () => HttpResponse.redirect(`${API}/repositories/9`, 301)),
			http.get(`${API}/repositories/9`, () =>
				HttpResponse.json({ full_name: `${FAKE_OWNER}/${FAKE_REPO}` }),
			),
		);
		expect(await ask()).toBe(`${FAKE_OWNER}/${FAKE_REPO}`);
		expect(seen).toEqual([{ permissions: { metadata: "read" } }]);
	});

	it("is null for a repository it cannot see, and throws otherwise", async () => {
		const answer = (status: number) =>
			http.get(old, () => HttpResponse.json({ message: "no" }, { status }));
		github.server.use(token([]), answer(404));
		expect(await ask()).toBeNull();
		github.server.use(answer(500));
		await expect(ask()).rejects.toMatchObject({ status: 500 });
	});
});

describe("linked secrets", () => {
	it("prefers a linked sst.Secret and falls back to the environment when unlinked", async () => {
		const { withLinkedSecrets } = await import("./secrets");
		const env = { GITHUB_WEBHOOK_SECRET: "from-env", OTHER: "kept" };
		expect(
			withLinkedSecrets({ GITHUB_WEBHOOK_SECRET: "GithubWebhookSecret" }, env, {
				GithubWebhookSecret: { value: "from-sst" },
			}),
		).toEqual({ GITHUB_WEBHOOK_SECRET: "from-sst", OTHER: "kept" });
		const unlinked = new Proxy(
			{},
			{
				get: () => {
					throw new Error("not linked");
				},
			},
		);
		expect(
			withLinkedSecrets({ GITHUB_WEBHOOK_SECRET: "GithubWebhookSecret" }, env, unlinked),
		).toEqual(env);
	});
});

describe("structured logs", () => {
	it("writes one line per reconciled message with repo, base, batch, actions and duration", async () => {
		const w = reconcileWorld();
		w.fake.openPull({ "a.txt": "a" });
		w.fake.openPull({ "b.txt": "b" });
		w.fake.finishCi();
		const handler = createReconcileHandler(w.deps);

		await handler({
			Records: [{ messageId: "m1", body: JSON.stringify(w.poke()) } as SQSEvent["Records"][number]],
		});

		expect(w.logs).toHaveLength(1);
		const line = w.logs[0] as Record<string, unknown>;
		expect(line).toMatchObject({
			level: "info",
			msg: "reconcile",
			repo: `${FAKE_OWNER}/${FAKE_REPO}`,
			base: "main",
			trigger: "webhook",
			outcome: "reconciled",
			batch: 1,
			actions: { build: 1, report: 2 },
			wakeAfterSeconds: 1800,
		});
		expect(typeof line.durationMs).toBe("number");
		expect(Object.keys(line).sort()).toEqual(
			[
				"actions",
				"base",
				"batch",
				"durationMs",
				"level",
				"msg",
				"outcome",
				"repo",
				"trigger",
				"wakeAfterSeconds",
			].sort(),
		);
		const text = JSON.stringify(w.logs);
		expect(text).not.toContain("test-token");
		expect(text).not.toContain("delivery");
	});

	it("warns on every reconcile while the base branch requires branches to be up to date", async () => {
		const w = reconcileWorld();
		w.fake.requireUpToDate(true);
		w.fake.openPull({ "a.txt": "a" });
		w.fake.finishCi();
		const handler = createReconcileHandler(w.deps);

		await handler({
			Records: [{ messageId: "m1", body: JSON.stringify(w.poke()) } as SQSEvent["Records"][number]],
		});

		const { STRICT_WARNING } = await import("./log");
		expect(w.logs[0]).toMatchObject({
			level: "warn",
			outcome: "reconciled",
			batch: null,
			warning: STRICT_WARNING,
		});
	});

	it("names only the kind of trigger, never its id", async () => {
		const { triggerKind } = await import("./log");
		expect(triggerKind("webhook:72d3162e-cc78>main")).toBe("webhook");
		expect(triggerKind("sweep:123")).toBe("sweep");
		expect(triggerKind("ghs_xxx")).toBe("unknown");
	});
});
