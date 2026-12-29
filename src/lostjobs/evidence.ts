/**
 * Did this job fail because its machine went away? Pure.
 *
 * GitHub says so in an annotation it writes itself, and a job lost that way has
 * no failed step: a test failure, a non-zero exit or a killed command always
 * leaves one. Both must hold. A cancelled or timed-out job does not conclude
 * `failure` at all.
 *
 * What cannot be told apart: memory running out so badly that the runner
 * process itself dies looks the same to GitHub as the machine going away. One
 * re-run per job and commit bounds that.
 */

export interface JobView {
	id: number;
	name: string;
	run_attempt?: number;
	conclusion: string | null;
	runner_name: string | null;
	started_at: string;
	steps?: { conclusion: string | null }[];
}

export interface Annotation {
	annotation_level: string | null;
	message: string | null;
}

/** GitHub's own words, from its service and from the runner's source. */
const MACHINE_GONE = [
	/^The self-hosted runner(?:: .{1,100}?)? lost communication with the server\./,
	/^The runner has received a shutdown signal\./,
	/^Operating system is shutting down for computer /,
];

/** The cheap half of the test: worth reading the annotations of. */
export function mayBeLost(job: JobView): boolean {
	return (
		job.conclusion === "failure" &&
		Boolean(job.runner_name) &&
		!(job.steps ?? []).some((s) => s.conclusion === "failure" || s.conclusion === "timed_out")
	);
}

export function isLost(job: JobView, annotations: Annotation[]): boolean {
	return (
		mayBeLost(job) &&
		annotations.some(
			(a) =>
				a.annotation_level === "failure" && MACHINE_GONE.some((re) => re.test(a.message ?? "")),
		)
	);
}

/**
 * Identifies one loss. A partial re-run copies every other job into the new
 * attempt under a new id, keeping its runner and start time.
 */
export function lossId(job: JobView): string {
	return `${job.runner_name}@${job.started_at}`;
}

/** The first copy of a job: the only one that carries the annotations. */
export function originalOf(job: JobView, all: JobView[]): JobView {
	return all
		.filter((j) => j.name === job.name && lossId(j) === lossId(job))
		.reduce((first, j) => (j.id < first.id ? j : first), job);
}
