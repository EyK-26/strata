import { RedisClient } from 'bun';

import { runScript } from '../runtime/redisScript';

import type { QueuePriority } from './job';
import { parseQueueJobEnvelope, type QueueJobEnvelope } from './jobEnvelope';
import type { QueueServices } from './queueServices';
import { defaultQueueKeys, streamDeliveryKey } from './redisQueueKeys';
import { parseStreamEntry, streamDeadLetterKey } from './redisStreamsProtocol';

/**
 * Why a worker set a message aside. Quarantine holds messages for review and deletion.
 * A valid message for a job the worker does not know is recorded as a failed job instead,
 * so `queue:retry` can run it once that job is deployed.
 */
type QueueQuarantineReason =
	/** Not a queue envelope: malformed JSON, another version, unknown fields or wrong field types. */
	| 'QUEUE_ENVELOPE_INVALID'
	/** The signature is missing where one is required, tampered or from another key. */
	| 'QUEUE_HANDOFF_INVALID'
	/** Terminal recovery storage remained unavailable through the delivery limit. */
	| 'QUEUE_FAILURE_STORAGE_UNAVAILABLE';

const QUEUE_QUARANTINE_REASONS: readonly QueueQuarantineReason[] = Object.freeze([
	'QUEUE_ENVELOPE_INVALID',
	'QUEUE_HANDOFF_INVALID',
	'QUEUE_FAILURE_STORAGE_UNAVAILABLE',
]);

/**
 * What a worker does with a message it has reserved: extend the reservation, take back that it
 * was delivered, take that back and end the reservation, acknowledge it, or set the message aside.
 * Setting it aside always names the reason.
 */
type QueueReservationAction =
	| 'renew'
	| 'uncount'
	| 'return'
	| 'ack'
	| { readonly quarantine: QueueQuarantineReason; readonly minDeliveries?: number };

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

/** What recovery needs from the application that owns the queue. */
type QueueQuarantineRecoveryServices = Pick<
	QueueServices,
	'admit' | 'assertStorageReady' | 'recordFailure'
>;

interface QueueQuarantineRecovery {
	/** Messages recorded as failed jobs and then deleted from quarantine. */
	readonly recovered: number;
	/** Messages left in quarantine: the check that each failed, or what refused its record. */
	readonly retained: readonly {
		readonly id: string;
		readonly reason: string;
		readonly error?: unknown;
	}[];
}

interface QueueQuarantine {
	/** The newest messages of each priority, at most `limit` per priority. */
	list(limit?: number): Promise<QuarantinedQueueMessage[]>;
	/** Deletes one message by its id; false when it is no longer there. */
	forget(id: string): Promise<boolean>;
	/** Deletes every quarantined message and returns how many there were. */
	flush(): Promise<number>;
	/**
	 * Records every `QUEUE_FAILURE_STORAGE_UNAVAILABLE` message as a failed job, then deletes it.
	 * Each message must still be a queue envelope that the application admits. The record uses
	 * the delivery key the worker used, so running recovery again, or after a write the worker
	 * could not confirm, keeps one row. A message whose record is refused stays and recovery goes
	 * on; storage that no longer answers stops it and keeps the rest.
	 */
	recoverStorageUnavailable(
		services: QueueQuarantineRecoveryServices,
	): Promise<QueueQuarantineRecovery>;
	/**
	 * The id of the `QUEUE_FAILURE_STORAGE_UNAVAILABLE` message whose recovery records the given
	 * failed-job delivery key, or null when none does. While one does, that failed job may be
	 * recorded again, so `queue:retry` refuses it until recovery has deleted the message.
	 */
	holding(deliveryKey: string): Promise<string | null>;
	close(): void;
}

/** Stored as the failed job's exception: the worker's own error was never written anywhere. */
const QUARANTINE_RECOVERY_EXCEPTION =
	'Failure storage was unavailable through the Streams delivery limit; recovered from queue quarantine.';

const RECOVERY_PAGE_SIZE = 100;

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

/**
 * Reads and deletes the quarantine of the Redis queue workers. It never replays a message;
 * recovery records storage-unavailable messages as failed jobs for `queue:retry`.
 */
function createRedisQueueQuarantine(options: RedisQueueQuarantineOptions): QueueQuarantine {
	const { redisUrl, keys = defaultQueueKeys() } = options;

	if (typeof redisUrl !== 'string' || !redisUrl.trim()) {
		throw new TypeError('Queue quarantine requires a Redis URL.');
	}

	const byPriority: readonly {
		readonly priority: QueuePriority;
		readonly key: string;
		readonly queueKey: string;
	}[] = [
		{ priority: 'high', key: streamDeadLetterKey(keys[0]), queueKey: keys[0] },
		{ priority: 'default', key: streamDeadLetterKey(keys[1]), queueKey: keys[1] },
		{ priority: 'low', key: streamDeadLetterKey(keys[2]), queueKey: keys[2] },
	];

	// Bun 1.5 otherwise keeps retrying a silent, busy or refusing server for almost four minutes;
	// three retries let an operator command fail within about half a second.
	const client = new RedisClient(redisUrl, { maxRetries: 3 });

	const locate = (id: string) => {
		const separator = id.indexOf(':');

		const priority = id.slice(0, separator);

		const target = byPriority.find((candidate) => candidate.priority === priority);

		return separator > 0 && target ? { key: target.key, entry: id.slice(separator + 1) } : null;
	};

	/** Visits every storage-unavailable entry of every priority, a page at a time. */
	const eachStorageUnavailable = async (
		visit: (message: {
			readonly id: string;
			readonly key: string;
			readonly queueKey: string;
			readonly entry: ReturnType<typeof parseStreamEntry>;
		}) => Promise<void>,
	) => {
		for (const { priority, key, queueKey } of byPriority) {
			let start = '-';

			for (;;) {
				const page: unknown = await client.send('XRANGE', [
					key,
					start,
					'+',
					'COUNT',
					String(RECOVERY_PAGE_SIZE),
				]);

				const entries = Array.isArray(page) ? page : [];

				for (const value of entries) {
					const entry = parseStreamEntry(value);

					start = `(${entry.id}`;

					if (entry.field('reason') === 'QUEUE_FAILURE_STORAGE_UNAVAILABLE') {
						await visit({ id: `${priority}:${entry.id}`, key, queueKey, entry });
					}
				}

				if (entries.length < RECOVERY_PAGE_SIZE) {
					break;
				}
			}
		}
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
				await runScript(
					client,
					COUNT_AND_DELETE,
					byPriority.map(({ key }) => key),
					[],
				),
			);
		},

		async recoverStorageUnavailable(services: QueueQuarantineRecoveryServices) {
			let recovered = 0;

			const retained: { id: string; reason: string; error?: unknown }[] = [];

			await eachStorageUnavailable(async ({ id, key, queueKey, entry }) => {
				const failure = recoveryInput(queueKey, entry, services);

				if ('retain' in failure) {
					retained.push({ id, reason: failure.retain });

					return;
				}

				try {
					await services.recordFailure(failure.record);
				} catch (error) {
					await services.assertStorageReady();
					retained.push({ id, reason: 'its failed job was refused', error });

					return;
				}

				if (Number(await client.send('XDEL', [key, entry.id])) === 1) {
					recovered++;
				}
			});

			return { recovered, retained };
		},

		async holding(deliveryKey: string) {
			let holder: string | null = null;

			await eachStorageUnavailable(async ({ id, queueKey, entry }) => {
				const identity = recoveryIdentity(queueKey, entry);

				if (holder === null && 'deliveryKey' in identity && identity.deliveryKey === deliveryKey) {
					holder = id;
				}
			});

			return holder;
		},

		close() {
			client.close();
		},
	});
}

/**
 * The envelope, job id and delivery key a quarantined message is recorded under, derived as the
 * worker derived them from the same source entry, or why it cannot be recorded.
 */
function recoveryIdentity(
	queueKey: string,
	entry: ReturnType<typeof parseStreamEntry>,
):
	| {
			readonly envelope: QueueJobEnvelope;
			readonly jobId: string;
			readonly deliveryKey: string;
	  }
	| { readonly retain: string } {
	const sourceId = entry.field('sourceId');

	if (sourceId === undefined || !/^\d+-\d+$/.test(sourceId)) {
		return { retain: 'source entry id missing or invalid' };
	}

	const envelope = parseQueueJobEnvelope(entry.field('payload') ?? '');

	if (!envelope) {
		return { retain: 'QUEUE_ENVELOPE_INVALID' };
	}

	const { jobId } = envelope;

	return {
		envelope,
		jobId,
		deliveryKey: streamDeliveryKey(queueKey, sourceId, jobId),
	};
}

/**
 * The failed-job record for a quarantined message, or why it stays quarantined. The job id
 * and delivery key are derived as the worker derived them from the same source entry.
 */
function recoveryInput(
	queueKey: string,
	entry: ReturnType<typeof parseStreamEntry>,
	services: QueueQuarantineRecoveryServices,
):
	{ readonly record: Parameters<QueueServices['recordFailure']>[0] } | { readonly retain: string } {
	const identity = recoveryIdentity(queueKey, entry);

	if ('retain' in identity) {
		return identity;
	}

	const { envelope, jobId, deliveryKey } = identity;

	let verified: ReturnType<QueueQuarantineRecoveryServices['admit']>;

	try {
		verified = services.admit(envelope, {
			jobId,
			signal: new AbortController().signal,
			attempt: envelope.attempts + 1,
		});
	} catch {
		return { retain: 'admission check failed' };
	}

	if ('quarantine' in verified) {
		return { retain: verified.quarantine };
	}

	return {
		record: {
			jobName: envelope.name,
			jobId,
			...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
			deliveryKey,
			payload: envelope.payload,
			exception: QUARANTINE_RECOVERY_EXCEPTION,
		},
	};
}

export type {
	QuarantinedQueueMessage,
	QueueQuarantine,
	QueueQuarantineReason,
	QueueQuarantineRecoveryServices,
	QueueReservationAction,
};
export { createRedisQueueQuarantine, QUEUE_QUARANTINE_REASONS };
