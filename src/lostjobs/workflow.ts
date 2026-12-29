/**
 * Can re-running this job change anything outside CI? Read from the workflow
 * files the run used. Pure: the caller fetches the files.
 *
 * The rule is about what a job is ABLE to do, not only what it is called: a job
 * with no deployment environment, no secret and no write permission has nothing
 * to deploy, migrate or publish with. Its name is a second, independent veto.
 * Anything that cannot be read or matched is refused.
 *
 * Re-running a job also runs every job that needs it, so all of those must pass
 * the same rule (docs/adr/0030-rerun-lost-jobs.md).
 */

import { parse } from "yaml";

/** Every workflow file of a run: the one that started it, and each one it calls. */
export interface WorkflowFiles {
	/** `owner/repo/.github/workflows/ci.yml@<ref>` of the file that started the run. */
	entry: string;
	/** File text by the same kind of key, lower-cased. */
	text: Map<string, string>;
}

type Dict = Record<string, unknown>;
const dict = (v: unknown): Dict =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Dict) : {};

/** One job that runs steps, wherever in the call tree it is defined. */
interface Leaf {
	/** Where it sits: the calling job in each file, outermost first, then itself. */
	chain: { file: string; id: string }[];
	/** Matches the names GitHub gives it, e.g. `ci / Unit tests (1)`. */
	name: RegExp;
	/** Why it must not be re-run, or null. */
	risk: string | null;
}

/** Write scopes that only report on a commit. */
const REPORTING_SCOPES = new Set(["checks", "statuses", "security-events"]);
/**
 * "Migrate" is left out on purpose: most jobs called that test migrations on a
 * throwaway database, and one that reaches a real database needs a secret, an
 * environment or an identity token to do it. "Deploy guards" and "Deploy logs"
 * name checks that read the deploy workflow.
 */
const CHANGES_THINGS =
	/deploy(?![ _-]?(?:guards?|logs?)\b)|releas|publish|provision|promot|roll-?back|\bappl(y|ies)\b/i;
const SECRET = /\bsecrets\b(?:\s*\.\s*([\w-]+)|\s*\[\s*'([\w-]+)'\s*\])?/gi;
const MAX_DEPTH = 5;

function secretRisk(...parts: unknown[]): string | null {
	const text = JSON.stringify(parts);
	for (const expression of text.match(/\$\{\{.*?\}\}/g) ?? []) {
		for (const m of expression.matchAll(SECRET)) {
			if ((m[1] ?? m[2])?.toUpperCase() !== "GITHUB_TOKEN") return "uses a secret";
		}
	}
	return null;
}

function permissionRisk(permissions: unknown): string | null {
	// Undeclared: the repository's default, which never includes `id-token` and
	// must be read-only (docs/setup/github-app.md).
	if (permissions === undefined || permissions === null) return null;
	if (permissions === "read-all") return null;
	if (typeof permissions === "string") return "has write permissions";
	for (const [scope, level] of Object.entries(dict(permissions))) {
		if (level === "write" && !REPORTING_SCOPES.has(scope)) return `has ${scope}: write`;
	}
	return null;
}

function namePattern(id: string, job: Dict): string {
	const name = typeof job.name === "string" ? job.name : id;
	const literal = name
		.split(/\$\{\{.*?\}\}/)
		.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	// GitHub appends the matrix values to a name that does not mention them.
	return dict(job.strategy).matrix === undefined ? literal : `${literal}(?: \\(.*\\))?`;
}

function jobsOf(text: string): { doc: Dict; jobs: Dict } | null {
	try {
		const doc = dict(parse(text));
		const jobs = dict(doc.jobs);
		return Object.keys(jobs).length > 0 ? { doc, jobs } : null;
	} catch {
		return null;
	}
}

/** The key of the file a `uses:` names, or null when the run did not list it. */
function calledFile(files: WorkflowFiles, from: string, uses: string): string | null {
	const wanted = uses.toLowerCase();
	if (files.text.has(wanted)) return wanted;
	if (!wanted.startsWith("./")) return null;
	const repo = from.split("/").slice(0, 2).join("/");
	const prefix = `${repo}/${wanted.slice(2)}@`;
	return [...files.text.keys()].find((k) => k.startsWith(prefix)) ?? null;
}

/** Null when any file is missing or unreadable. */
function leaves(
	files: WorkflowFiles,
	file: string,
	above: { chain: Leaf["chain"]; name: string; permissions: unknown; named: string | null },
): Leaf[] | null {
	const parsed = jobsOf(files.text.get(file) ?? "");
	if (!parsed || above.chain.length >= MAX_DEPTH) return null;
	const { doc, jobs } = parsed;
	const out: Leaf[] = [];
	for (const [id, raw] of Object.entries(jobs)) {
		const job = dict(raw);
		const chain = [...above.chain, { file, id }];
		const name = `${above.name}${namePattern(id, job)}`;
		const permissions = job.permissions ?? doc.permissions ?? above.permissions;
		// A called file's own title is not shown anywhere and describes the file,
		// not this job, so only the title of the file that started the run counts.
		const titles = [id, job.name, ...(above.chain.length === 0 ? [doc.name, file] : [])];
		const title = titles.find((t) => typeof t === "string" && CHANGES_THINGS.test(t));
		const named =
			above.named ?? (title === undefined ? null : `belongs to something named "${title}"`);
		if (typeof job.uses === "string") {
			const called = calledFile(files, file, job.uses);
			const inner =
				called && leaves(files, called, { chain, name: `${name} / `, permissions, named });
			if (!inner) return null;
			out.push(...inner);
			continue;
		}
		const risk =
			(job.environment === undefined ? null : "uses a deployment environment") ??
			permissionRisk(permissions) ??
			secretRisk(job, doc.env) ??
			named;
		out.push({ chain, name: new RegExp(`^${name}$`), risk });
	}
	return out;
}

/** Ids of `id` and every job in the same file that needs it, directly or not. */
function withDependents(jobs: Dict, id: string): Set<string> {
	const found = new Set([id]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const [other, raw] of Object.entries(jobs)) {
			const needs = [dict(raw).needs ?? []].flat();
			if (found.has(other) || !needs.some((n) => found.has(String(n)))) continue;
			found.add(other);
			grew = true;
		}
	}
	return found;
}

export interface RerunPlan {
	/**
	 * Why the job must not be re-run automatically, or null when it, and every
	 * job that would run after it, can only affect CI.
	 */
	risk: string | null;
	/** True for the name of a job that runs again because the lost one does. */
	covers(jobName: string): boolean;
}

/** What re-running the named job would run, and whether that is safe. */
export function planRerun(files: WorkflowFiles, jobName: string): RerunPlan {
	const refuse = (risk: string): RerunPlan => ({ risk, covers: () => false });
	const entry = files.entry.toLowerCase();
	const all = leaves(files, entry, { chain: [], name: "", permissions: undefined, named: null });
	if (!all) return refuse("its workflow file could not be read");
	const matches = all.filter((l) => l.name.test(jobName));
	if (matches.length === 0) return refuse("it could not be found in its workflow file");
	const after: Leaf[] = [];
	for (const lost of matches) {
		if (lost.risk) return refuse(`it ${lost.risk}`);
		for (const [depth, at] of lost.chain.entries()) {
			const jobs = jobsOf(files.text.get(at.file) ?? "")?.jobs ?? {};
			const dependents = withDependents(jobs, at.id);
			dependents.delete(at.id);
			after.push(
				...all.filter((l) => {
					const sameCall = lost.chain.slice(0, depth).every((c, i) => l.chain[i]?.id === c.id);
					return sameCall && dependents.has(l.chain[depth]?.id ?? "");
				}),
			);
		}
	}
	const risky = after.find((l) => l.risk);
	if (risky) {
		return refuse(
			`a job that runs after it (${risky.chain.map((c) => c.id).join(" / ")}) ${risky.risk}`,
		);
	}
	return { risk: null, covers: (name) => after.some((l) => l.name.test(name)) };
}
