import { RedisClient } from 'bun';

import type { QueuePriority } from './job';
import { queueInvalidKey } from './redisQueue';
import { defaultQueueKeys } from './redisQueueKeys';
import { parseStreamEntry, streamDeadLetterKey } from './redisStreamsProtocol';

/**
 * Why a worker set a message aside instead of running it. Quarantine holds messages that
 * cannot be trusted or interpreted: they are kept for review and deletion, never replayed.
 * A valid message for a job the worker does not know is recorded as a failed job instead,
 * so `queue:retry` can run it once that job is deployed.
 */
type QueueQuarantineReason =
	/** Not a queue envelope: malformed JSON, unknown fields or wrong field types. */
	| 'QUEUE_ENVELOPE_INVALID'
	/** The signature is missing where one is required, tampered or from another key. */
	| 'QUEUE_HANDOFF_INVALID'
	/** A cancellable Streams job whose cancellation state cannot be addressed. */
	| 'QUEUE_CONTROL_INVALID';

const QUEUE_QUARANTINE_REASONS: readonly QueueQuarantineReason[] = Object.freeze([
	'QUEUE_ENVELOPE_INVALID',
	'QUEUE_HANDOFF_INVALID',
	'QUEUE_CONTROL_INVALID',
]);

/**
 * What a worker does with a message it has reserved: extend the reservation, acknowledge it,
 * or set the message aside. Setting it aside always names the reason.
 */
type QueueReservationAction = 'renew' | 'ack' | { readonly quarantine: QueueQuarantineReason };

function isQueueQuarantineReason(value: unknown): value is QueueQuarantineReason {
	return QUEUE_QUARANTINE_REASONS.some((reason) => reason === value);
}

interface QuarantinedQueueMessage {
	/** Pass to `forget` to delete this message. */
	readonly id: string;
	readonly priority: QueuePriority;
	/** Null for a message quarantined before 7.0, which stored no reason. */
	readonly reason: QueueQuarantineReason | null;
	/** Null for a list message quarantined before 7.0, which stored no time. */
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
	readonly transport: 'lists' | 'streams';
	/** The queue keys by priority (high, default, low); the application's keys by default. */
	readonly keys?: readonly [string, string, string];
}

/**
 * A list worker stores `{"reason","quarantinedAt","payload"}`. Releases before 7.0 pushed the
 * raw message itself, so anything else is read as such a message, with no reason or time.
 */
function readListEntry(
	stored: string,
): Pick<QuarantinedQueueMessage, 'reason' | 'quarantinedAt' | 'payload'> {
	let parsed: unknown;

	try {
		parsed = JSON.parse(stored);
	} catch {
		parsed = undefined;
	}

	if (
		parsed &&
		typeof parsed === 'object' &&
		!Array.isArray(parsed) &&
		Object.keys(parsed).length === 3 &&
		'reason' in parsed &&
		isQueueQuarantineReason(parsed.reason) &&
		'quarantinedAt' in parsed &&
		typeof parsed.quarantinedAt === 'number' &&
		Number.isSafeInteger(parsed.quarantinedAt) &&
		'payload' in parsed &&
		typeof parsed.payload === 'string'
	) {
		return {
			reason: parsed.reason,
			quarantinedAt: new Date(parsed.quarantinedAt),
			payload: parsed.payload,
		};
	}

	return { reason: null, quarantinedAt: null, payload: stored };
}

/**
 * A Streams quarantine entry holds `sourceId`, `payload` and, from 7.0, `reason`. Its id is
 * the time Redis added it.
 */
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

function sha1(value: string): string {
	return new Bun.CryptoHasher('sha1').update(value).digest('hex');
}

const COUNT_AND_DELETE = `
local total = 0
for _, key in ipairs(KEYS) do
  local kind = redis.call('TYPE', key).ok
  if kind == 'list' then total = total + redis.call('LLEN', key)
  elseif kind == 'stream' then total = total + redis.call('XLEN', key)
  elseif kind ~= 'none' then return redis.error_reply('Unexpected queue quarantine key type') end
  redis.call('DEL', key)
end
return total
`;

const PAGE = 500;

/** Reads and deletes the quarantine of the Redis queue workers; it never replays a message. */
function createRedisQueueQuarantine(options: RedisQueueQuarantineOptions): QueueQuarantine {
	const { redisUrl, transport, keys = defaultQueueKeys() } = options;

	if (typeof redisUrl !== 'string' || !redisUrl.trim()) {
		throw new TypeError('Queue quarantine requires a Redis URL.');
	}

	if (transport !== 'lists' && transport !== 'streams') {
		throw new TypeError('Queue quarantine requires the lists or streams transport.');
	}

	const quarantineKey = transport === 'lists' ? queueInvalidKey : streamDeadLetterKey;

	const byPriority: readonly { readonly priority: QueuePriority; readonly key: string }[] = [
		{ priority: 'high', key: quarantineKey(keys[0]) },
		{ priority: 'default', key: quarantineKey(keys[1]) },
		{ priority: 'low', key: quarantineKey(keys[2]) },
	];

	const client = new RedisClient(redisUrl);

	const range = async (key: string, start: number, stop: number): Promise<string[]> => {
		const stored: unknown = await client.send('LRANGE', [key, String(start), String(stop)]);

		return Array.isArray(stored) ? stored.map(String) : [];
	};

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
				if (transport === 'streams') {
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

					continue;
				}

				for (const stored of await range(key, 0, limit - 1)) {
					messages.push({ id: `${priority}:${sha1(stored)}`, priority, ...readListEntry(stored) });
				}
			}

			return messages;
		},

		async forget(id: string) {
			const target = typeof id === 'string' ? locate(id) : null;

			if (!target) {
				return false;
			}

			if (transport === 'streams') {
				return (
					/^\d+-\d+$/.test(target.entry) &&
					Number(await client.send('XDEL', [target.key, target.entry])) === 1
				);
			}

			// List entries have no stored id; theirs is the hash of the stored text. New entries
			// are only ever pushed at the head, so a found value is still there to remove.
			for (let start = 0; ; start += PAGE) {
				const page = await range(target.key, start, start + PAGE - 1);

				const stored = page.find((candidate) => sha1(candidate) === target.entry);

				if (stored !== undefined) {
					return Number(await client.send('LREM', [target.key, '1', stored])) === 1;
				}

				if (page.length < PAGE) {
					return false;
				}
			}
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
