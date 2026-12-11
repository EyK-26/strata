import type { RedisClient } from 'bun';

import type { QueueJobEnvelope } from './jobRunner';
import { DEFAULT_QUEUE_VISIBILITY_MS } from './queueConfig';
import type { QueueReservationAction } from './queueQuarantine';
import {
	ASSERT_DRAINED,
	CANCEL_STREAM,
	CLAIM_STREAM,
	POLL_STREAM_PRIORITIES,
	PROMOTE_RETRIES,
	READ_STREAM,
	SCHEDULE_RETRY,
	UPDATE_STREAM,
} from './redisStreamsScripts.ts';

const STREAM_GROUP = 'strata-workers-v1';

function streamQueueKey(queueKey: string): string {
	return `${queueKey}:stream`;
}

function streamDeadLetterKey(queueKey: string): string {
	return `${streamQueueKey(queueKey)}:invalid`;
}

function streamRetryKey(queueKey: string): string {
	return `${streamQueueKey(queueKey)}:retries`;
}

interface StreamsEnqueueOptions {
	/** Total lifetime including time waiting and retries, measured from Redis server time. */
	timeoutMs?: number;
	cancellable?: boolean;
}

function streamControlKey(key: string, jobId: string): string {
	const prefix = `${streamQueueKey(key)}/`;

	if (
		!jobId.startsWith(prefix) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
			jobId.slice(prefix.length),
		)
	) {
		throw new Error('Invalid cancellable Streams job ID');
	}

	return `${streamQueueKey(key)}:control:${jobId.slice(prefix.length)}`;
}

async function cancelStreamJob(client: RedisClient, key: string, jobId: string): Promise<boolean> {
	return (
		Number(
			await client.send('EVAL', [
				CANCEL_STREAM,
				'2',
				streamControlKey(key, jobId),
				streamRetryKey(key),
			]),
		) === 1
	);
}

async function readStreamCancellation(client: RedisClient, controlKey: string): Promise<boolean> {
	const state = await client.send('HGET', [controlKey, 'state']);

	if (state !== 'active' && state !== 'cancelled') {
		throw new Error('Missing or invalid Streams control state');
	}

	return state === 'cancelled';
}

const MAX_TIMER_MS = 2147483647;

async function readStreamTime(client: RedisClient): Promise<number> {
	const value = await client.send('TIME', []);

	if (
		!Array.isArray(value) ||
		value.length !== 2 ||
		typeof value[0] !== 'string' ||
		typeof value[1] !== 'string' ||
		!/^\d+$/.test(value[0]) ||
		!/^\d+$/.test(value[1])
	) {
		throw new Error('Invalid Redis TIME response');
	}

	const seconds = Number(value[0]);

	const micros = Number(value[1]);

	const now = seconds * 1000 + Math.floor(micros / 1000);

	if (
		!Number.isSafeInteger(seconds) ||
		seconds < 0 ||
		!Number.isSafeInteger(micros) ||
		micros < 0 ||
		micros >= 1000000 ||
		!Number.isSafeInteger(now)
	) {
		throw new Error('Invalid Redis TIME response');
	}

	return now;
}

// Long deadlines use bounded timers; each wakeup rechecks the authoritative server clock.
function watchStreamDeadline(
	client: RedisClient,
	deadlineAtMs: number,
	remainingMs: number,
	expire: () => void,
	fail: (error: unknown) => void,
): () => void {
	let stopped = false;

	let timer: ReturnType<typeof setTimeout>;

	const schedule = (remaining: number) => {
		timer = setTimeout(
			() => {
				void (async () => {
					try {
						const remaining = deadlineAtMs - (await readStreamTime(client));

						if (stopped) {
							return;
						}

						if (remaining <= 0) {
							expire();
						} else {
							schedule(remaining);
						}
					} catch (error) {
						if (!stopped) {
							fail(error);
						}
					}
				})();
			},
			Math.max(1, Math.min(MAX_TIMER_MS, remaining)),
		);
	};

	schedule(remainingMs);

	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}

// The entire next envelope is the sorted-set member; no orphan payload hash is needed.
// Fence ownership, preflight types, then persist before removing the source reservation.
async function scheduleStreamRetry(
	client: RedisClient,
	key: string,
	reservation: StreamReservation,
	envelope: QueueJobEnvelope,
	delayMs: number,
	visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
): Promise<void> {
	// Keep server timestamp arithmetic exact, including its epoch component.
	if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > Number.MAX_SAFE_INTEGER / 2) {
		throw new Error('Invalid Streams retry delay');
	}

	const scheduled = await client.send('EVAL', [
		SCHEDULE_RETRY,
		'3',
		streamQueueKey(key),
		streamRetryKey(key),
		envelope.cancellable ? streamControlKey(key, envelope.jobId ?? '') : streamQueueKey(key),
		STREAM_GROUP,
		reservation.id,
		reservation.owner,
		String(visibilityMs),
		String(delayMs),
		JSON.stringify(envelope),
		envelope.deadlineAtMs === undefined ? '' : String(envelope.deadlineAtMs),
		envelope.cancellable ? '1' : '0',
	]);

	if (Number(scheduled) !== 1) {
		throw new Error('Queue lease lost while scheduling retry');
	}
}

async function promoteStreamRetries(client: RedisClient, key: string): Promise<number> {
	return Number(
		await client.send('EVAL', [PROMOTE_RETRIES, '2', streamQueueKey(key), streamRetryKey(key)]),
	);
}

// One script walks priorities in order: promote due retries, reclaim one idle entry, then read one new entry.
// Idle workers pay one Redis round trip instead of a claim and a read on every priority.

async function pollStreamPriorities(
	client: RedisClient,
	queueKeys: readonly string[],
	owner: string,
	cursors: readonly string[],
	visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
): Promise<{
	cursors: string[];
	hit: { index: number; reservation: StreamReservation } | null;
}> {
	const keys: string[] = [];

	for (const key of queueKeys) {
		keys.push(streamQueueKey(key), streamRetryKey(key));
	}

	const raw = await client.send('EVAL', [
		POLL_STREAM_PRIORITIES,
		String(keys.length),
		...keys,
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

	if (flag !== '1' || raw.length !== cursorCount + 4) {
		throw new Error('Invalid Redis stream poll response');
	}

	const index = Number(raw[1]);

	if (!Number.isInteger(index) || index < 1 || index > queueKeys.length) {
		throw new Error('Invalid Redis stream poll response');
	}

	return {
		cursors: raw.slice(4).map(String),
		hit: {
			index: index - 1,
			reservation: { id: String(raw[2]), owner, payload: String(raw[3]) },
		},
	};
}

async function readStreamQueueDepth(client: RedisClient, key: string): Promise<number> {
	// An atomic snapshot avoids double-counting during promotion or scheduling.
	return Number(
		await client.send('EVAL', [
			"return redis.call('XLEN', KEYS[1]) + redis.call('ZCARD', KEYS[2])",
			'2',
			streamQueueKey(key),
			streamRetryKey(key),
		]),
	);
}

type StreamReservation = { id: string; owner: string; payload: string };

// Never mix old writers/workers with Streams. Maintenance conversion handles old state.
async function assertLegacyDrained(client: RedisClient, key: string): Promise<void> {
	await client.send('EVAL', [
		ASSERT_DRAINED,
		'3',
		key,
		`${key}:processing`,
		`${key}:processing:leases`,
	]);
}

// XPENDING owner+idle fencing prevents an expired owner from renewing or acknowledging.
// Validate the quarantine destination before writing: Lua command errors do not roll back.

// Capture only the bounded scan window so dead consumers can be cleaned without XINFO scans.

async function ensureStreamGroup(client: RedisClient, key: string): Promise<void> {
	await assertLegacyDrained(client, key);
	try {
		await client.send('XGROUP', ['CREATE', streamQueueKey(key), STREAM_GROUP, '0', 'MKSTREAM']);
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

function readStreamEntry(value: unknown, owner: string): StreamReservation | null {
	const entry = parseStreamEntry(value);

	// Missing envelope fields are quarantined by the same worker path as malformed JSON.
	return { id: entry.id, owner, payload: entry.field('payload') ?? '' };
}

async function updateStreamReservation(
	client: RedisClient,
	key: string,
	reservation: StreamReservation,
	action: QueueReservationAction,
	controlKey?: string,
	visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
): Promise<boolean> {
	return (
		Number(
			await client.send('EVAL', [
				UPDATE_STREAM,
				'3',
				streamQueueKey(key),
				streamDeadLetterKey(key),
				controlKey ?? streamQueueKey(key),
				STREAM_GROUP,
				reservation.id,
				reservation.owner,
				String(visibilityMs),
				typeof action === 'string' ? action : 'quarantine',
				reservation.payload,
				controlKey ? '1' : '0',
				typeof action === 'string' ? '' : action.quarantine,
			]),
		) === 1
	);
}

async function reserveStreamJob(
	client: RedisClient,
	key: string,
	owner: string,
	cursor = '0-0',
	visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
): Promise<{ reservation: StreamReservation | null; cursor: string }> {
	// COUNT 1 bounds Redis's pending scan; retain its cursor across polling cycles.
	const claimed = await client.send('EVAL', [
		CLAIM_STREAM,
		'1',
		streamQueueKey(key),
		STREAM_GROUP,
		owner,
		String(visibilityMs),
		cursor,
	]);

	if (!Array.isArray(claimed) || typeof claimed[0] !== 'string' || !Array.isArray(claimed[1])) {
		throw new Error('Invalid Redis XAUTOCLAIM response');
	}

	const nextCursor = claimed[0];

	if (claimed[1].length > 0) {
		return { reservation: readStreamEntry(claimed[1][0], owner), cursor: nextCursor };
	}

	const fresh = await client.send('EVAL', [
		READ_STREAM,
		'1',
		streamQueueKey(key),
		STREAM_GROUP,
		owner,
	]);

	if (fresh === null) {
		return { reservation: null, cursor: nextCursor };
	}

	if (!Array.isArray(fresh) || !Array.isArray(fresh[0]) || !Array.isArray(fresh[0][1])) {
		throw new Error('Invalid Redis XREADGROUP response');
	}

	return { reservation: readStreamEntry(fresh[0][1][0], owner), cursor: nextCursor };
}

export {
	MAX_TIMER_MS,
	STREAM_GROUP,
	assertLegacyDrained,
	cancelStreamJob,
	ensureStreamGroup,
	pollStreamPriorities,
	promoteStreamRetries,
	readStreamCancellation,
	parseStreamEntry,
	readStreamEntry,
	readStreamQueueDepth,
	readStreamTime,
	reserveStreamJob,
	scheduleStreamRetry,
	streamControlKey,
	streamDeadLetterKey,
	streamQueueKey,
	streamRetryKey,
	updateStreamReservation,
	watchStreamDeadline,
};
export type { StreamReservation, StreamsEnqueueOptions };
