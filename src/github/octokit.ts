/**
 * Octokit construction and authentication.
 *
 * Automatic retries are off. A reconcile that fails half-way is repaired by
 * the next one (docs/DESIGN.md §4), whereas a blind retry of a non-idempotent
 * call — a squash merge whose response was lost, say — would act twice. The
 * queue's own redelivery is the only retry.
 *
 * A request is given up on after REQUEST_TIMEOUT_MS. Without that, one GitHub
 * never answers holds the function until it times out, and the whole batch is
 * redelivered. GitHub itself ends a request after 10 seconds.
 */

import { App, Octokit } from "octokit";

export const REQUEST_TIMEOUT_MS = 15_000;

export const QueueOctokit = Octokit.defaults({
	request: {
		fetch: (url: string, init: RequestInit) =>
			globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
	},
	retry: { enabled: false },
	throttle: { enabled: false },
});

export type Kit = InstanceType<typeof QueueOctokit>;

export interface AppCredentials {
	appId: string;
	/** PEM. Never logged, never passed anywhere but the JWT signer. */
	privateKey: string;
}

/**
 * Mint an installation token scoped to exactly one repository and return a
 * client that uses it. The token lives only in the returned client; it is
 * never stored or logged.
 */
export async function repositoryOctokit(
	creds: AppCredentials,
	installationId: number,
	repo: string,
): Promise<Kit> {
	const { token } = await mintToken(creds, installationId, repo);
	return new QueueOctokit({ auth: token });
}

async function mintToken(
	creds: AppCredentials,
	installationId: number,
	repo: string,
): Promise<{ token: string; expiresAt: number }> {
	const app = new App({ appId: creds.appId, privateKey: creds.privateKey, Octokit: QueueOctokit });
	const { data } = await app.octokit.request(
		"POST /app/installations/{installation_id}/access_tokens",
		{ installation_id: installationId, repositories: [repo] },
	);
	return { token: data.token, expiresAt: Math.floor(Date.parse(data.expires_at) / 1000) };
}

/**
 * The `owner/name` GitHub now gives the repository asked for, or null when the
 * installation cannot see it. A renamed repository answers to its old name
 * with a redirect, but no token can be scoped to that name, so this one covers
 * the installation's repositories and can only read their metadata. Used only
 * after a scoped token was refused; never cached.
 */
export async function currentRepositoryName(
	creds: AppCredentials,
	installationId: number,
	owner: string,
	repo: string,
): Promise<string | null> {
	const app = new App({ appId: creds.appId, privateKey: creds.privateKey, Octokit: QueueOctokit });
	const { data } = await app.octokit.request(
		"POST /app/installations/{installation_id}/access_tokens",
		{ installation_id: installationId, permissions: { metadata: "read" } },
	);
	try {
		const kit = new QueueOctokit({ auth: data.token });
		return (await kit.rest.repos.get({ owner, repo })).data.full_name;
	} catch (e) {
		if (httpStatus(e) === 404) return null;
		throw e;
	}
}

/** A cached token is handed out only while it has at least this long left. */
export const TOKEN_REUSE_MARGIN_SECONDS = 15 * 60;

/**
 * `repositoryOctokit`, reusing a repository's token across messages while it
 * has at least TOKEN_REUSE_MARGIN_SECONDS left (GitHub issues them for an
 * hour). Minting one is a signed request to GitHub, and it used to be paid on
 * every message: most of a reconcile that ends `idle` or `disabled`.
 *
 * The cache is this process's memory only: never written anywhere, never
 * logged, gone with the container. Each token is still scoped to one
 * repository, so a cached token can reach nothing an uncached one could not.
 */
export function cachedRepositoryOctokit(
	creds: AppCredentials,
	now: () => number,
): (installationId: number, repo: string) => Promise<Kit> {
	const tokens = new Map<string, { token: string; expiresAt: number }>();
	return async (installationId, repo) => {
		const key = `${installationId}/${repo.toLowerCase()}`;
		let entry = tokens.get(key);
		if (!entry || entry.expiresAt - now() < TOKEN_REUSE_MARGIN_SECONDS) {
			entry = await mintToken(creds, installationId, repo);
			tokens.set(key, entry);
		}
		return new QueueOctokit({ auth: entry.token });
	};
}

/** HTTP status of an Octokit `RequestError`, or undefined for anything else. */
export function httpStatus(e: unknown): number | undefined {
	if (typeof e === "object" && e !== null && "status" in e && typeof e.status === "number") {
		return e.status;
	}
	return undefined;
}

/** A 429, or a 403 that says it is a rate limit (primary or secondary). */
export function isRateLimit(e: unknown): boolean {
	const status = httpStatus(e);
	if (status === 429) return true;
	if (status !== 403) return false;
	const headers = (e as { response?: { headers?: Record<string, unknown> } }).response?.headers;
	return (
		headers?.["retry-after"] !== undefined ||
		headers?.["x-ratelimit-remaining"] === "0" ||
		/rate limit|abuse detection/i.test(httpMessage(e))
	);
}

/** GitHub's own error message, without request details (which can include headers). */
export function httpMessage(e: unknown): string {
	if (typeof e === "object" && e !== null && "response" in e) {
		const data = (e as { response?: { data?: { message?: unknown } } }).response?.data;
		if (typeof data?.message === "string") return data.message;
	}
	return httpStatus(e) !== undefined ? `HTTP ${httpStatus(e)}` : "request failed";
}
