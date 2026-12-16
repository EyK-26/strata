import { RedisClient } from 'bun';

import type { QueuePriority } from './job';
import { streamDeadLetterKey } from './redisQueue';
import { defaultQueueKeys } from './redisQueueKeys';
import { parseStreamEntry } from './redisStreamsProtocol';

/**
 * Why a worker set a message aside. Quarantine holds messages for review and deletion.
 * A valid message for a job the worker does not know is recorded as a failed job instead,
 * so `queue:retry` can run it once that job is deployed.
 */
type QueueQuarantineReason =
	/** Not a queue envelope: malformed JSON, unknown fields or wrong field types. */
	| 'QUEUE_ENVELOPE_INVALID'
	/** The signature is missing where one is required, tampered or from another key. */
	| 'QUEUE_HANDOFF_INVALID'
	/** A cancellable Streams job whose cancellation state cannot be addressed. */
	| 'QUEUE_CONTROL_INVALID'
	/** Terminal recovery storage remained unavailable through the delivery limit. */
	| 'QUEUE_FAILURE_STORAGE_UNAVAILABLE';

const QUEUE_QUARANTINE_REASONS: readonly QueueQuarantineReason[] = Object.freeze([
	'QUEUE_ENVELOPE_INVALID',
	'QUEUE_HANDOFF_INVALID',
	'QUEUE_CONTROL_INVALID',
	'QUEUE_FAILURE_STORAGE_UNAVAILABLE',
]);

/**
 * What a worker does with a message it has reserved: extend the reservation, acknowledge it,
 * or set the message aside. Setting it aside always names the reason.
 */
type QueueReservationAction =
	'renew' | 'ack' | { readonly quarantine: QueueQuarantineReason; readonly minDeliveries?: number };

function isQueueQuarantineReason(value: unknown): value is QueueQuarantineReason {
	return QUEUE_QUARANTINE_REASONS.some((reason) => reason === value);
}

interface QuarantinedQueueMessage {
	/** Pass to `forget` to delete this message. */
	readonly id: string;
	readonly priority: QueuePriority;
	/** Null when the stored reason is missing or unrecognized. */
	readonly reason: QueueQuarantineReason | null;
	/** The time Redis added the quarantine entry. */
	readonly quarantinedAt: Date | null;
	/** The stored message exactly as the worker received it. */
	readonly payload: string;
}

interface QueueQuarantine {
	/** The newest messages of each priority, at most `limit` per priority. */
	list(limit?: number): Promise<QuarantinedQueueMessage[]>;
	/** Deletes one message by its id; false when it is no longer there. */
	forget(id: string): Promise<boolean>;
	/** Deletes every quarantined message and returns how many there were. */
	flush(): Promise<number>;
	close(): void;
}

interface RedisQueueQuarantineOptions {
	readonly redisUrl: string;
	/** The queue keys by priority (high, default, low); the application's keys by default. */
	readonly keys?: readonly [string, string, string];
}

/** A quarantine entry holds the source id, payload and reason. Its id records its time. */
function readStreamQuarantineEntry(
	priority: QueuePriority,
	value: unknown,
): QuarantinedQueueMessage {
	const entry = parseStreamEntry(value);

	const reason = entry.field('reason');

	return {
		id: `${priority}:${entry.id}`,
		priority,
		reason: isQueueQuarantineReason(reason) ? reason : null,
		quarantinedAt: new Date(Number(entry.id.split('-')[0])),
		payload: entry.field('payload') ?? '',
	};
}

const COUNT_AND_DELETE = `
local total = 0
for _, key in ipairs(KEYS) do
  local kind = redis.call('TYPE', key).ok
  if kind == 'stream' then total = total + redis.call('XLEN', key)
  elseif kind ~= 'none' then return redis.error_reply('Unexpected queue quarantine key type') end
end
for _, key in ipairs(KEYS) do
  redis.call('DEL', key)
end
return total
`;

/** Reads and deletes the quarantine of the Redis queue workers; it never replays a message. */
function createRedisQueueQuarantine(options: RedisQueueQuarantineOptions): QueueQuarantine {
	const { redisUrl, keys = defaultQueueKeys() } = options;

	if (typeof redisUrl !== 'string' || !redisUrl.trim()) {
		throw new TypeError('Queue quarantine requires a Redis URL.');
	}

	const byPriority: readonly { readonly priority: QueuePriority; readonly key: string }[] = [
		{ priority: 'high', key: streamDeadLetterKey(keys[0]) },
		{ priority: 'default', key: streamDeadLetterKey(keys[1]) },
		{ priority: 'low', key: streamDeadLetterKey(keys[2]) },
	];

	const client = new RedisClient(redisUrl);

	const locate = (id: string) => {
		const separator = id.indexOf(':');

		const priority = id.slice(0, separator);

		const target = byPriority.find((candidate) => candidate.priority === priority);

		return separator > 0 && target ? { key: target.key, entry: id.slice(separator + 1) } : null;
	};

	return Object.freeze({
		async list(limit = 50) {
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
				throw new RangeError('Quarantine listing limit must be between 1 and 1000.');
			}

			const messages: QuarantinedQueueMessage[] = [];

			for (const { priority, key } of byPriority) {
				const entries: unknown = await client.send('XREVRANGE', [
					key,
					'+',
					'-',
					'COUNT',
					String(limit),
				]);

				for (const entry of Array.isArray(entries) ? entries : []) {
					messages.push(readStreamQuarantineEntry(priority, entry));
				}
			}

			return messages;
		},

		async forget(id: string) {
			const target = typeof id === 'string' ? locate(id) : null;

			if (!target) {
				return false;
			}

			return (
				/^\d+-\d+$/.test(target.entry) &&
				Number(await client.send('XDEL', [target.key, target.entry])) === 1
			);
		},

		async flush() {
			return Number(
				await client.send('EVAL', [
					COUNT_AND_DELETE,
					String(byPriority.length),
					...byPriority.map(({ key }) => key),
				]),
			);
		},

		close() {
			client.close();
		},
	});
}

export type {
	QuarantinedQueueMessage,
	QueueQuarantine,
	QueueQuarantineReason,
	QueueReservationAction,
	RedisQueueQuarantineOptions,
};
export { createRedisQueueQuarantine, isQueueQuarantineReason, QUEUE_QUARANTINE_REASONS };
