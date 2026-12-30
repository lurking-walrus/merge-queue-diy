import { describe, expect, it } from "vitest";
import { parseRepoConfig } from "./config";
import { applyBuildResult, applyCommand, applyLandResult, decide } from "./decide";
import {
	emptyState,
	isIdle,
	NO_REVIEW_REQUIREMENTS,
	type PullState,
	type QueueState,
	type Snapshot,
} from "./types";

const cfg = parseRepoConfig({
	mode: "enforce",
	required_checks: ["ci"],
	settle_seconds: 0,
	max_wait_seconds: 0,
});

function pull(number: number, over: Partial<PullState> = {}): PullState {
	return {
		number,
		headSha: `head-${number}`,
		headUpdatedAt: 0,
		draft: false,
		fromFork: false,
		labels: [],
		checks: { state: "success", failed: [] },
		upToDate: false,
		reviews: { unresolvedConversations: 0, approvals: 0 },
		...over,
	};
}

function snap(over: Partial<Snapshot> = {}): Snapshot {
	return {
		now: 1000,
		config: cfg,
		baseBranch: "main",
		baseSha: "base-1",
		pulls: [],
		reviewRequirements: NO_REVIEW_REQUIREMENTS,
		strictChecks: false,
		state: emptyState(),
		batchChecks: null,
		...over,
	};
}

function landing(): QueueState {
	return {
		...emptyState(),
		entries: [
			{ number: 1, headSha: "head-1", enqueuedAt: 0 },
			{ number: 2, headSha: "head-2", enqueuedAt: 0 },
		],
		batch: {
			id: 7,
			baseSha: "base-1",
			members: [
				{ number: 1, headSha: "head-1" },
				{ number: 2, headSha: "head-2" },
			],
			sha: "batch-7",
			branch: "mq/main/7",
			status: "landing",
		},
		nextBatchId: 8,
	};
}

describe("decide", () => {
	it("is a no-op when the queue is disabled", () => {
		const step = decide(snap({ config: { ...cfg, enabled: false }, pulls: [pull(1)] }));
		expect(step.actions).toEqual([]);
		expect(step.state).toEqual(emptyState());
	});

	it("does not mutate the state it was given", () => {
		const state = emptyState();
		decide(snap({ pulls: [pull(1)], state }));
		expect(state).toEqual(emptyState());
	});

	it("builds a batch in queue order on a branch CI triggers on", () => {
		const step = decide(snap({ pulls: [pull(2), pull(1)] }));
		expect(step.actions[0]).toEqual({
			type: "build",
			batchId: 1,
			baseSha: "base-1",
			members: [
				{ number: 1, headSha: "head-1" },
				{ number: 2, headSha: "head-2" },
			],
			branch: "mq/main/1",
			scratchBranch: "mq-build/main/1",
			mergeMethod: "squash",
		});
	});

	it("puts a jump-labelled PR at the front", () => {
		const step = decide(snap({ pulls: [pull(1), pull(2), pull(3, { labels: ["queue:jump"] })] }));
		expect(step.state.entries.map((e) => e.number)).toEqual([3, 1, 2]);
	});

	const built = (step: ReturnType<typeof decide>) =>
		step.actions.flatMap((a) => (a.type === "build" ? [a.members.map((m) => m.number)] : []))[0];
	const summaries = (step: ReturnType<typeof decide>) =>
		step.actions.flatMap((a) => (a.type === "report" ? [`${a.number} ${a.summary}`] : []));
	const high = { labels: ["queue:jump"] };
	const low = { labels: ["queue:low"] };

	/** A queue busy testing PR 9, so the others wait in line. */
	function busy(now: number, pulls: PullState[], state = emptyState()) {
		if (!state.batch) {
			state.entries = [{ number: 9, headSha: "head-9", enqueuedAt: 0 }];
			state.batch = {
				id: 1,
				baseSha: "base-1",
				members: [{ number: 9, headSha: "head-9" }],
				sha: "batch-1",
				branch: "mq/main/1",
				status: "testing",
			};
			state.nextBatchId = 2;
		}
		return decide(
			snap({
				now,
				state,
				pulls: [...pulls, pull(9)],
				batchChecks: { state: "pending", failed: [] },
			}),
		);
	}
	const line = (step: ReturnType<typeof decide>) =>
		step.state.entries.map((e) => e.number).filter((n) => n !== 9);

	it("orders the line high, normal, low and says so in each report", () => {
		const step = busy(1000, [pull(1, low), pull(2), pull(3, high)]);
		expect(line(step)).toEqual([3, 2, 1]);
		expect(summaries(step)).toEqual([
			"1 queued (#3 of 3, low priority)",
			"2 queued (#2 of 3)",
			"3 queued (#1 of 3, high priority)",
			"9 testing in batch 1",
		]);
	});

	it("applies a label changed while the PR waits, and undoes it when removed", () => {
		const first = busy(1000, [pull(1), pull(2)]);
		const later = busy(1001, [pull(1, low), pull(2), pull(3, high)], first.state);
		expect(line(later)).toEqual([3, 2, 1]);
		expect(summaries(later)).toContain("1 queued (#3 of 3, low priority)");
		const removed = busy(1002, [pull(1), pull(2), pull(3)], later.state);
		expect(line(removed)).toEqual([1, 2, 3]);
	});

	it("treats a PR with both labels as high", () => {
		const step = busy(1000, [pull(1), pull(2, { labels: ["queue:low", "queue:jump"] })]);
		expect(line(step)).toEqual([2, 1]);
	});

	it("never mixes levels in a batch", () => {
		expect(built(decide(snap({ pulls: [pull(1, low), pull(2), pull(3, high)] })))).toEqual([3]);
		expect(built(decide(snap({ pulls: [pull(1, low), pull(2), pull(3)] })))).toEqual([2, 3]);
		expect(built(decide(snap({ pulls: [pull(1, low), pull(2, low)] })))).toEqual([1, 2]);
	});

	it("counts a low PR as normal after four hours, ahead of newer normal ones", () => {
		const waiting = busy(0, [pull(1, low)]).state;
		const fresh = [pull(1, low), pull(2)];
		expect(line(busy(4 * 3600 - 1, fresh, waiting))).toEqual([2, 1]);
		expect(line(busy(4 * 3600, fresh, waiting))).toEqual([1, 2]);
	});

	it("holds lower levels back while a higher PR settles", () => {
		const config = { ...cfg, settleSeconds: 120 };
		const step = decide(
			snap({ config, pulls: [pull(1), pull(2, { ...high, headUpdatedAt: 950 })] }),
		);
		expect(built(step)).toBeUndefined();
		expect(step.wakeAfterSeconds).toBe(70);
	});

	it("does not hold a high batch open to fill it", () => {
		const config = { ...cfg, maxWaitSeconds: 300 };
		const other = pull(2, { checks: { state: "pending", failed: [] } });
		expect(built(decide(snap({ config, pulls: [pull(1), other] })))).toBeUndefined();
		expect(built(decide(snap({ config, pulls: [pull(1, high), other] })))).toEqual([1]);
	});

	it("builds a high PR before the halves of a failed batch, and keeps them", () => {
		const state = emptyState();
		state.entries = [1, 2].map((n) => ({ number: n, headSha: `head-${n}`, enqueuedAt: 0 }));
		state.pending = [[1], [2]];
		const step = decide(snap({ state, pulls: [pull(1), pull(2), pull(3, high)] }));
		expect(built(step)).toEqual([3]);
		expect(step.state.pending).toEqual([[1], [2]]);
	});

	it("only queues labelled PRs when enqueue is `label`", () => {
		const step = decide(
			snap({
				config: { ...cfg, enqueue: "label" },
				pulls: [pull(1), pull(2, { labels: ["queue"] })],
			}),
		);
		expect(step.state.entries.map((e) => e.number)).toEqual([2]);
	});

	it("repeats the same build when re-run before the result arrived", () => {
		const first = decide(snap({ pulls: [pull(1), pull(2)] }));
		const second = decide(snap({ pulls: [pull(1), pull(2)], state: first.state }));
		expect(second.actions.filter((a) => a.type === "build")).toEqual(
			first.actions.filter((a) => a.type === "build"),
		);
		expect(second.state.nextBatchId).toBe(first.state.nextBatchId);
	});

	it("reports a status once, not on every pass", () => {
		const first = decide(snap({ pulls: [pull(1, { checks: { state: "pending", failed: [] } })] }));
		expect(first.actions.map((a) => a.type)).toEqual(["report"]);
		const second = decide(
			snap({
				pulls: [pull(1, { checks: { state: "pending", failed: [] } })],
				state: first.state,
			}),
		);
		expect(second.actions).toEqual([]);
	});

	it("keeps landing members queued while they vanish from the open list", () => {
		// PR 1 has already merged and is no longer open; PR 2 is next.
		const step = decide(snap({ pulls: [pull(2)], state: landing() }));
		expect(step.state.batch?.status).toBe("landing");
		expect(step.actions.find((a) => a.type === "land")).toMatchObject({ testedSha: "batch-7" });
	});
});

describe("applyBuildResult", () => {
	it("ignores a result for a batch that is no longer building", () => {
		const step = applyBuildResult(landing(), { batchId: 7, sha: "x", conflicts: [] });
		expect(step.state).toEqual(landing());
	});
});

describe("applyLandResult", () => {
	it("freezes the queue and raises an issue when the landed tree differs", () => {
		const step = applyLandResult(
			landing(),
			{
				batchId: 7,
				baseMoved: false,
				merged: [1, 2],
				failed: null,
				treeMatches: false,
			},
			100,
		);
		expect(step.state.frozen).toMatch(/batch 7/);
		expect(step.actions.map((a) => a.type)).toEqual(["deleteBranch", "openIssue"]);

		// Frozen means frozen: a new PR is told why and nothing is built.
		const next = decide(snap({ pulls: [pull(3)], state: step.state }));
		expect(next.actions.map((a) => a.type)).toEqual(["report"]);
		expect(next.state.batch).toBeNull();

		const thawed = applyCommand(next.state, { kind: "unfreeze" });
		expect(decide(snap({ pulls: [pull(3)], state: thawed })).state.batch).not.toBeNull();
	});

	it("requeues the rest when the base moved under a landing", () => {
		const step = applyLandResult(
			landing(),
			{
				batchId: 7,
				baseMoved: true,
				merged: [],
				failed: null,
				treeMatches: null,
			},
			100,
		);
		expect(step.state.batch).toBeNull();
		expect(step.state.entries.map((e) => e.number)).toEqual([1, 2]);
	});

	it("ejects the PR GitHub refused instead of retrying it forever", () => {
		const step = applyLandResult(
			landing(),
			{
				batchId: 7,
				baseMoved: false,
				merged: [1],
				failed: { number: 2, message: "405 not mergeable", kind: "final" },
				treeMatches: null,
			},
			100,
		);
		expect(step.state.entries).toEqual([]);
		expect(step.state.ejected["2"]).toEqual({
			headSha: "head-2",
			reason: "merge_failed",
			unsentComment: { batch: 7, message: "405 not mergeable" },
		});
		expect(step.state.frozen).toBeNull();
	});
});

describe("applyCommand", () => {
	it("/dequeue holds a PR out and /queue brings it back", () => {
		const held = applyCommand(emptyState(), { kind: "dequeue", number: 1 });
		expect(decide(snap({ pulls: [pull(1)], state: held })).state.entries).toEqual([]);
		const back = applyCommand(held, { kind: "queue", number: 1 });
		expect(decide(snap({ pulls: [pull(1)], state: back })).state.entries).toHaveLength(1);
	});

	const queue = (at?: number) => ({ kind: "queue" as const, number: 1, at });
	const dequeue = (at?: number) => ({ kind: "dequeue" as const, number: 1, at });

	it("ignores a /queue written before the /dequeue it arrives after", () => {
		const held = applyCommand(emptyState(), dequeue(200));
		expect(applyCommand(held, queue(100))).toEqual(held);
		expect(applyCommand(held, queue(300)).held).toEqual([]);
	});

	it("ignores a /dequeue written before the /queue it arrives after", () => {
		const queued = applyCommand(emptyState(), queue(200));
		expect(applyCommand(queued, dequeue(100))).toEqual(queued);
		expect(applyCommand(queued, dequeue(300)).held).toEqual([1]);
	});

	it("lets /dequeue win two commands of the same second, in either order", () => {
		for (const [a, b] of [
			[queue(100), dequeue(100)],
			[dequeue(100), queue(100)],
		] as const) {
			expect(applyCommand(applyCommand(emptyState(), a), b).held).toEqual([1]);
		}
	});

	it("orders each PR's commands on their own", () => {
		const held = applyCommand(emptyState(), dequeue(200));
		expect(applyCommand(held, { kind: "queue", number: 2, at: 100 }).requested).toEqual([2]);
	});

	it("applies a command that carries no time, or finds none stored", () => {
		const fromLive: QueueState = { ...emptyState(), held: [1] };
		expect(applyCommand(fromLive, queue(100)).held).toEqual([]);
		expect(applyCommand(applyCommand(emptyState(), dequeue(200)), queue()).held).toEqual([]);
	});

	it("does not remember command times for good", () => {
		const old = applyCommand(emptyState(), dequeue(100));
		const later = applyCommand(old, { kind: "queue", number: 2, at: 100 + 15 * 86_400 });
		expect(Object.keys(later.commandedAt ?? {})).toEqual(["2"]);
	});

	it("does not let an unfreeze written before the freeze clear it", () => {
		const frozen: QueueState = {
			...emptyState(),
			frozen: "trees differ",
			frozenSince: { reason: "trees differ", at: 200 },
		};
		expect(applyCommand(frozen, { kind: "unfreeze", at: 100 }).frozen).toBe("trees differ");
		expect(applyCommand(frozen, { kind: "unfreeze", at: 300 }).frozen).toBeNull();
		expect(applyCommand(frozen, { kind: "unfreeze" }).frozen).toBeNull();
		// A stamp left over from another freeze says nothing about this one.
		const stale = { ...frozen, frozen: "another" };
		expect(applyCommand(stale, { kind: "unfreeze", at: 100 }).frozen).toBeNull();
	});
});

describe("parseRepoConfig", () => {
	it("defaults to shadow mode, so a new install changes nothing", () => {
		expect(parseRepoConfig({ required_checks: ["ci"] }).mode).toBe("shadow");
	});

	it("rejects unknown keys rather than ignoring a typo", () => {
		expect(() => parseRepoConfig({ required_checks: ["ci"], batchsize: 3 })).toThrow();
	});

	it("requires at least one check to gate on", () => {
		expect(() => parseRepoConfig({ required_checks: [] })).toThrow();
	});
});

describe("shadow reports", () => {
	const shadowCfg = parseRepoConfig({
		mode: "shadow",
		required_checks: ["ci"],
		settle_seconds: 0,
		max_wait_seconds: 0,
	});

	it("are flagged as shadow and sent once per change", () => {
		const first = decide(snap({ config: shadowCfg, pulls: [pull(1)] }));
		const report = first.actions.find((a) => a.type === "report");
		expect(report).toMatchObject({ shadow: true, summary: "[shadow] would be queued (#1 of 1)" });

		const again = decide(snap({ config: shadowCfg, pulls: [pull(1)], state: first.state }));
		expect(again.actions.filter((a) => a.type === "report")).toEqual([]);
	});

	it("are sent again when the last one predates the shadow flag", () => {
		const first = decide(snap({ config: shadowCfg, pulls: [pull(1)] }));
		const legacy = structuredClone(first.state);
		legacy.reported["1"] = "head-1|queued|[shadow] would be queued (#1 of 1)";

		const step = decide(snap({ config: shadowCfg, pulls: [pull(1)], state: legacy }));
		expect(step.actions.filter((a) => a.type === "report")).toMatchObject([{ shadow: true }]);
	});
});

describe("recorded clean-ups", () => {
	const issue = { type: "openIssue", title: "frozen", body: "stopped" } as const;
	const run = { type: "cancelRuns", sha: "batch-7" } as const;

	it("loads a state stored before they existed", () => {
		const old: QueueState = JSON.parse(
			'{"entries":[],"batch":null,"pending":[],"nextBatchId":8,"ejected":{},"requested":[],"held":[],"reported":{},"frozen":null}',
		);
		const step = decide(snap({ state: old }));
		expect(step.actions).toEqual([]);
		expect(step.state).toEqual(old);
	});

	it("keeps a queue that still owes one", () => {
		expect(isIdle({ ...emptyState(), cleanup: [run] })).toBe(false);
		expect(isIdle({ ...emptyState(), cleanup: [] })).toBe(true);
	});

	it("emits them again", () => {
		const state = {
			...emptyState(),
			nextBatchId: 8,
			frozen: "trees differ",
			cleanup: [issue, run],
		};
		expect(decide(snap({ state })).actions).toEqual([issue, run]);
	});

	it("drops a freeze issue still unopened once the queue is unfrozen", () => {
		const step = decide(snap({ state: { ...emptyState(), nextBatchId: 8, cleanup: [issue] } }));
		expect(step.actions).toEqual([]);
		expect(step.state.cleanup).toBeUndefined();
	});
});
