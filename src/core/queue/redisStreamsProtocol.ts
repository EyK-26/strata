import type { RedisCommandClient } from '../runtime/redisCommandChannel';
import { runScript } from '../runtime/redisScript';

import { type QueueJobEnvelope, serializeQueueJobEnvelope } from './jobEnvelope';
import { DEFAULT_QUEUE_VISIBILITY_MS } from './queueConfig';
import type { QueueReservationAction } from './queueQuarantine';
import { streamQueueKey } from './redisQueueKeys';
import {
	CREATE_GROUP,
	POLL_STREAM_PRIORITIES,
	SCHEDULE_RETRY,
	UPDATE_STREAM,
} from './redisStreamsScripts.ts';

const STREAM_GROUP = 'strata-workers-v1';

/** Keeps the script's arithmetic on server timestamps exact. */
const MAX_RETRY_DELAY_MS = Math.floor(Number.MAX_SAFE_INTEGER / 2);

function streamDeadLetterKey(queueKey: string): string {
	return `${streamQueueKey(queueKey)}:invalid`;
}

function streamRetryKey(queueKey: string): string {
	return `${streamQueueKey(queueKey)}:retries`;
}

// The entire next envelope is the sorted-set member; no orphan payload hash is needed.
// Fence ownership, preflight types, then persist before removing the source reservation.
async function scheduleStreamRetry(
	client: RedisCommandClient,
	key: string,
	reservation: StreamReservation,
	envelope: QueueJobEnvelope,
	delayMs: number,
	visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
): Promise<void> {
	if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > MAX_RETRY_DELAY_MS) {
		throw new Error('Invalid Streams retry delay');
	}

	const keys = [streamQueueKey(key), streamRetryKey(key)];

	const scheduled = await runScript(client, SCHEDULE_RETRY, keys, [
		STREAM_GROUP,
		reservation.id,
		reservation.owner,
		String(visibilityMs),
		String(delayMs),
		serializeQueueJobEnvelope(envelope),
	]);

	if (Number(scheduled) !== 1) {
		throw new Error('Queue lease lost while scheduling retry');
	}
}

// One script walks priorities in order: promote due retries, reclaim one idle entry, then read one new entry.
// Idle workers pay one Redis round trip instead of a claim and a read on every priority.

async function pollStreamPriorities(
	client: RedisCommandClient,
	queueKeys: readonly string[],
	owner: string,
	cursors: readonly string[],
	visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
): Promise<{
	cursors: string[];
	hit: { index: number; reservation: CountedStreamReservation } | null;
}> {
	const keys: string[] = [];

	for (const key of queueKeys) {
		keys.push(streamQueueKey(key), streamRetryKey(key));
	}

	const raw = await runScript(client, POLL_STREAM_PRIORITIES, keys, [
		STREAM_GROUP,
		owner,
		String(visibilityMs),
		...cursors,
	]);

	if (!Array.isArray(raw)) {
		throw new Error('Invalid Redis stream poll response');
	}

	const flag = String(raw[0]);

	const cursorCount = queueKeys.length;

	if (flag === '0') {
		if (raw.length !== cursorCount + 1) {
			throw new Error('Invalid Redis stream poll response');
		}

		return { cursors: raw.slice(1).map(String), hit: null };
	}

	if (flag !== '1' || raw.length !== cursorCount + 5) {
		throw new Error('Invalid Redis stream poll response');
	}

	const index = Number(raw[1]);

	if (!Number.isInteger(index) || index < 1 || index > queueKeys.length) {
		throw new Error('Invalid Redis stream poll response');
	}

	const deliveries = Number(raw[4]);

	if (!Number.isSafeInteger(deliveries) || deliveries < 1) {
		throw new Error('Invalid Redis stream delivery count');
	}

	return {
		cursors: raw.slice(5).map(String),
		hit: {
			index: index - 1,
			reservation: { id: String(raw[2]), owner, payload: String(raw[3]), deliveries },
		},
	};
}

export type StreamReservation = { id: string; owner: string; payload: string };

/**
 * `deliveries` counts this one and the earlier ones whose job started, or whose worker ended before
 * it could take the delivery back.
 */
type CountedStreamReservation = StreamReservation & { deliveries: number };

async function ensureStreamGroup(client: RedisCommandClient, key: string): Promise<void> {
	try {
		await runScript(client, CREATE_GROUP, [streamQueueKey(key)], [STREAM_GROUP]);
	} catch (error) {
		if (!(error instanceof Error) || !error.message.includes('BUSYGROUP')) {
			throw error;
		}
	}
}

interface StreamEntry {
	readonly id: string;
	/** The last string value stored under `name`, or undefined. */
	field(name: string): string | undefined;
}

/** One `[id, [field, value, ...]]` entry of an XRANGE, XREADGROUP or XAUTOCLAIM reply. */
function parseStreamEntry(value: unknown): StreamEntry {
	if (!Array.isArray(value) || typeof value[0] !== 'string' || !Array.isArray(value[1])) {
		throw new Error('Invalid Redis stream entry response');
	}

	const [id, fields] = value;

	return {
		id,
		field(name) {
			let found: string | undefined;

			for (let index = 0; index < fields.length; index += 2) {
				if (fields[index] === name && typeof fields[index + 1] === 'string') {
					found = fields[index + 1];
				}
			}

			return found;
		},
	};
}

async function updateStreamReservation(
	client: RedisCommandClient,
	key: string,
	reservation: StreamReservation,
	action: QueueReservationAction,
	visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
): Promise<boolean> {
	return (
		Number(
			await runScript(
				client,
				UPDATE_STREAM,
				[streamQueueKey(key), streamDeadLetterKey(key)],
				[
					STREAM_GROUP,
					reservation.id,
					reservation.owner,
					String(visibilityMs),
					typeof action === 'string' ? action : 'quarantine',
					reservation.payload,
					typeof action === 'string' ? '' : action.quarantine,
					typeof action === 'string' ? '' : String(action.minDeliveries ?? ''),
				],
			),
		) === 1
	);
}

export {
	STREAM_GROUP,
	ensureStreamGroup,
	pollStreamPriorities,
	parseStreamEntry,
	scheduleStreamRetry,
	streamDeadLetterKey,
	streamRetryKey,
	updateStreamReservation,
};
export type { CountedStreamReservation };
