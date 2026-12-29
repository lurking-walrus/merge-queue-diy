/**
 * The one log line written per handled message.
 *
 * Built from an allowlist of fields, so nothing can leak in by accident: no
 * secrets, no token fragments, no PR titles or bodies, no comment text. Only
 * names, numbers, counts and timings.
 */

import { httpMessage, httpStatus } from "../github/octokit";
import type { QueueMessage } from "./messages";
import type { Outcome } from "./reconcile";

/** Written on every reconcile of a base branch that has `strict` on, until it is off. */
export const STRICT_WARNING =
	"base branch requires branches to be up to date (strict): enforce mode is paused until it is turned off";

const WARNINGS: Partial<Record<Outcome["kind"], string>> = {
	renamed: "repository was renamed: the queue stored under its old name is forgotten",
	unreachable: "the installation cannot reach this repository: skipped, stored state kept",
};

const MAX_DETAIL = 200;
/** GitHub tokens, JWTs and authorization values. */
const CREDENTIALS =
	/gh[a-z]_\w+|github_pat_\w+|eyJ[\w-]+\.[\w-]+\.[\w-]+|(bearer|token) [\w.~+/-]{16,}/gi;

/**
 * Why something failed, safe to log: GitHub's own message for its errors,
 * otherwise the error's first line; credentials blanked, length capped. Never
 * the request, the response body or a payload.
 */
export function errorDetail(e: unknown): string {
	const text =
		httpStatus(e) !== undefined ? httpMessage(e) : e instanceof Error ? e.message : "unknown";
	return (text.split("\n", 1)[0] ?? "").replace(CREDENTIALS, "[redacted]").slice(0, MAX_DETAIL);
}

export interface ReconcileLogLine {
	/** `warn` when something needs a human, e.g. `strict` on the base branch. */
	level: "info" | "warn";
	msg: "reconcile";
	repo: string;
	base: string | null;
	/** Why the message was sent: webhook, wake, sweep. Never the payload. */
	trigger: string;
	outcome: Outcome["kind"];
	batch: number | null;
	actions: Record<string, number>;
	wakeAfterSeconds: number | null;
	lostJobs?: { lost: number; rerun: number };
	fannedOutTo?: string[];
	/** A fixed sentence from this file, never data. */
	warning?: string;
	renamedTo?: string;
	/** See {@link errorDetail}. */
	error?: string;
	durationMs: number;
}

export function triggerKind(id: string): string {
	const kind = id.split(":", 1)[0] ?? "";
	return /^[a-z]+$/.test(kind) ? kind : "unknown";
}

export function reconcileLogLine(
	m: QueueMessage,
	outcome: Outcome,
	durationMs: number,
): ReconcileLogLine {
	const warning = outcome.strictChecks ? STRICT_WARNING : WARNINGS[outcome.kind];
	return {
		level: warning ? "warn" : "info",
		msg: "reconcile",
		repo: `${m.owner}/${m.repo}`,
		base: m.base,
		trigger: triggerKind(m.id),
		outcome: outcome.kind,
		batch: outcome.batchId ?? null,
		actions: Object.fromEntries(
			Object.entries(outcome.actions ?? {}).filter(
				(e): e is [string, number] => e[1] !== undefined,
			),
		),
		wakeAfterSeconds: outcome.wakeAfterSeconds ?? null,
		...(outcome.lostJobs ? { lostJobs: outcome.lostJobs } : {}),
		...(outcome.bases ? { fannedOutTo: outcome.bases } : {}),
		...(warning ? { warning } : {}),
		...(outcome.renamedTo ? { renamedTo: outcome.renamedTo } : {}),
		...(outcome.error ? { error: outcome.error } : {}),
		durationMs: Math.round(durationMs),
	};
}
