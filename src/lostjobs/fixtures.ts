/**
 * GitHub's answers about lost and failed jobs, as recorded from the REST API in
 * December 2026, with ids, names and URLs replaced. Test support only.
 */

/** Recorded word for word. All 24 lost jobs found carried exactly this, and no steps. */
export const LOST_COMMUNICATION = {
	path: ".github",
	start_line: 1,
	end_line: 1,
	annotation_level: "failure",
	title: "",
	message:
		"The self-hosted runner lost communication with the server. Verify the machine is running and has a healthy network connection. Anything in your workflow that terminates the runner process, starves it for CPU/Memory, or blocks its network access can cause this error.",
	raw_details: "",
};

const failure = (message: string) => ({ ...LOST_COMMUNICATION, message });

/** From the runner's source (JobRunner.cs); no recorded example was found. */
export const SHUTDOWN_SIGNAL = failure(
	"The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.",
);
export const OS_SHUTDOWN = failure("Operating system is shutting down for computer 'host-1'");

export interface Step {
	name: string;
	conclusion: string | null;
}
const ok = (name: string): Step => ({ name, conclusion: "success" });

export interface Outcome {
	conclusion: string;
	steps: Step[];
	annotations: ReturnType<typeof failure>[];
}

export const LOST: Outcome = {
	conclusion: "failure",
	steps: [],
	annotations: [LOST_COMMUNICATION],
};
export const SUCCESS: Outcome = {
	conclusion: "success",
	steps: [ok("Set up job"), ok("Run pnpm test")],
	annotations: [],
};

/**
 * Endings that are not a lost machine, by what happened. The messages are
 * recorded, but for the time limit's and the last three cases, which are made up.
 */
export const NOT_LOST: Record<string, Outcome> = {
	"a failing test": {
		conclusion: "failure",
		steps: [ok("Set up job"), { name: "Run pnpm test", conclusion: "failure" }],
		annotations: [failure("Process completed with exit code 1.")],
	},
	"a step killed for using too much memory": {
		conclusion: "failure",
		steps: [ok("Set up job"), { name: "Run pnpm build", conclusion: "failure" }],
		annotations: [failure("Process completed with exit code 137.")],
	},
	"a cancelled run": {
		conclusion: "cancelled",
		steps: [ok("Set up job"), { name: "Run pnpm test", conclusion: "cancelled" }],
		annotations: [failure("The run was canceled by @someone.")],
	},
	"a superseded run": {
		conclusion: "cancelled",
		steps: [ok("Set up job"), { name: "Run pnpm test", conclusion: "cancelled" }],
		annotations: [
			failure("Canceling since a higher priority waiting request for CI-refs/pull/7/merge exists"),
			failure("The operation was canceled."),
		],
	},
	"a job over its time limit": {
		conclusion: "cancelled",
		steps: [ok("Set up job"), { name: "Run pnpm test", conclusion: "cancelled" }],
		annotations: [failure("The job has exceeded the maximum execution time of 30m0s")],
	},
	"a test that prints GitHub's message and fails": {
		conclusion: "failure",
		steps: [{ name: "Run pnpm test", conclusion: "failure" }],
		annotations: [LOST_COMMUNICATION],
	},
	"a job that ended without a failed step for another reason": {
		conclusion: "failure",
		steps: [ok("Set up job")],
		annotations: [
			failure("Artifact storage quota has been hit. Unable to upload any new artifacts."),
			{ ...LOST_COMMUNICATION, annotation_level: "warning" },
		],
	},
	"a job with no steps and no explanation": {
		conclusion: "failure",
		steps: [],
		annotations: [],
	},
};
