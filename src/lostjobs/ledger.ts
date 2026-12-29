/**
 * What has already been re-run, and how much this hour. One DynamoDB table:
 *
 *   pk = "job#<owner>/<repo>"   sk = "<sha>#<workflow file>#<job name>"
 *   pk = "hour"                 sk = "<hours since the epoch>"
 *
 * The first is written before the re-run is asked for, on the condition that it
 * does not exist, so a job is re-run at most once per commit however many times
 * GitHub tells us about it. Items expire by themselves.
 */

import { ConditionalCheckFailedException, type DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
	DynamoDBDocumentClient,
	GetCommand,
	PutCommand,
	UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

/** GitHub refuses to re-run anything older than 30 days. */
const KEEP_JOB_SECONDS = 35 * 24 * 3600;
const KEEP_HOUR_SECONDS = 2 * 24 * 3600;

export interface JobKey {
	owner: string;
	repo: string;
	sha: string;
	workflow: string;
	job: string;
}

export interface Entry {
	/** Which loss this was for; see `lossId`. */
	loss: string;
	runId: number;
	attempt: number;
	/** `claimed`: about to ask. `done`: GitHub took it. `refused`: it will not happen. */
	state: "claimed" | "done" | "refused";
	/** Epoch seconds. */
	at: number;
}

export interface Ledger {
	get(key: JobKey): Promise<Entry | null>;
	/** False when the job already has an entry, which is left as it is. */
	claim(key: JobKey, entry: Entry): Promise<boolean>;
	/** Record how a claim ended. */
	settle(key: JobKey, state: "done" | "refused"): Promise<void>;
	/** Take `count` from this hour's allowance: all of it, or nothing and false. */
	take(count: number, max: number, now: number): Promise<boolean>;
}

const itemKey = (k: JobKey) => ({
	pk: `job#${k.owner}/${k.repo}`.toLowerCase(),
	sk: `${k.sha}#${k.workflow}#${k.job}`,
});

export class DynamoLedger implements Ledger {
	private readonly doc: DynamoDBDocumentClient;

	constructor(
		client: DynamoDBClient,
		private readonly tableName: string,
	) {
		this.doc = DynamoDBDocumentClient.from(client);
	}

	async get(key: JobKey): Promise<Entry | null> {
		const { Item } = await this.doc.send(
			new GetCommand({ TableName: this.tableName, Key: itemKey(key), ConsistentRead: true }),
		);
		if (!Item) return null;
		const { loss, runId, attempt, state, at } = Item as Entry;
		return { loss, runId, attempt, state, at };
	}

	claim(key: JobKey, entry: Entry): Promise<boolean> {
		return conditional(() =>
			this.doc.send(
				new PutCommand({
					TableName: this.tableName,
					Item: { ...itemKey(key), ...entry, expiresAt: entry.at + KEEP_JOB_SECONDS },
					ConditionExpression: "attribute_not_exists(pk)",
				}),
			),
		);
	}

	async settle(key: JobKey, state: "done" | "refused"): Promise<void> {
		await this.doc.send(
			new UpdateCommand({
				TableName: this.tableName,
				Key: itemKey(key),
				UpdateExpression: "SET #s = :s",
				ExpressionAttributeNames: { "#s": "state" },
				ExpressionAttributeValues: { ":s": state },
			}),
		);
	}

	async take(count: number, max: number, now: number): Promise<boolean> {
		if (count > max) return false;
		return conditional(() =>
			this.doc.send(
				new UpdateCommand({
					TableName: this.tableName,
					Key: { pk: "hour", sk: String(Math.floor(now / 3600)) },
					UpdateExpression: "ADD used :n SET expiresAt = :e",
					ConditionExpression: "attribute_not_exists(used) OR used <= :room",
					ExpressionAttributeValues: {
						":n": count,
						":e": now + KEEP_HOUR_SECONDS,
						":room": max - count,
					},
				}),
			),
		);
	}
}

async function conditional(write: () => Promise<unknown>): Promise<boolean> {
	try {
		await write();
		return true;
	} catch (e) {
		if (e instanceof ConditionalCheckFailedException) return false;
		throw e;
	}
}
