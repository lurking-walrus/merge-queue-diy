/**
 * Lambda entry point for the reconcile function: SQS FIFO batches, and the
 * EventBridge sweep schedule.
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { SQSClient } from "@aws-sdk/client-sqs";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { loadReconcileEnv } from "../env";
import { cachedRepositoryOctokit, currentRepositoryName } from "../github/octokit";
import { DynamoQueueTable } from "../store/dynamo";
import { SchedulerWaker, SqsOutbox } from "./aws";
import { createReconcileHandler, MissingConfigCache, type ReconcileDeps, sweep } from "./reconcile";
import { withLinkedSecrets } from "./secrets";

let deps: ReconcileDeps | undefined;

function build(): ReconcileDeps {
	const env = loadReconcileEnv(
		withLinkedSecrets({ GITHUB_APP_PRIVATE_KEY: "GithubAppPrivateKey" }),
	);
	const now = () => Math.floor(Date.now() / 1000);
	const outbox = new SqsOutbox(new SQSClient({}), env.queueUrl);
	const creds = { appId: env.appId, privateKey: env.privateKey };
	const github = cachedRepositoryOctokit(creds, now);
	return {
		appId: Number(env.appId),
		allowedOwners: env.allowedOwners,
		table: new DynamoQueueTable(new DynamoDBClient({}), env.table),
		github,
		currentName: (installationId, owner, repo) =>
			currentRepositoryName(creds, installationId, owner, repo),
		configCache: new MissingConfigCache(now),
		outbox,
		waker: new SchedulerWaker(new SchedulerClient({}), outbox, {
			queueArn: env.queueArn,
			roleArn: env.schedulerRoleArn,
			group: env.scheduleGroup,
			now,
		}),
		now,
		// `warn` lines go to stderr, so CloudWatch shows them at WARN level.
		log: (line) =>
			line.level === "warn"
				? console.warn(JSON.stringify(line))
				: console.log(JSON.stringify(line)),
	};
}

type ScheduledEvent = { "detail-type": "Scheduled Event" };

export async function handler(
	event: SQSEvent | ScheduledEvent,
): Promise<SQSBatchResponse | { swept: number }> {
	deps ??= build();
	if ("Records" in event) return createReconcileHandler(deps)(event);
	return { swept: await sweep(deps) };
}
