import { copyApplicationConfig } from '../config/configSnapshot';
import { validTraceparent } from '../tracing/traceContext';

import { snapshotQueuePayload } from './queuePayload';

interface QueueJobEnvelope {
	name: string;
	traceparent?: string;
	handoff?: string;
	payload: Record<string, unknown>;
	/** Attempts already made: 0 when the job is dispatched. */
	attempts: number;
	/** The logical job id, kept across retries and replays. */
	jobId: string;
}

/** What identity checks read from an envelope; the job id and attempt come from the attempt. */
type QueueJobIdentityFields = Pick<QueueJobEnvelope, 'name' | 'payload' | 'handoff'>;

/**
 * An envelope as a dispatcher builds it: the job's typed payload object, not yet checked to be
 * a plain JSON record. Snapshotting or a Redis round trip turns it into a QueueJobEnvelope.
 */
type OutgoingQueueJobEnvelope = Omit<QueueJobEnvelope, 'payload'> & { readonly payload: object };

/** Names the stored form. A message of any other version is malformed. */
const ENVELOPE_VERSION = 3;

const MAX_HANDOFF_LENGTH = 32768;

const ENVELOPE_FIELDS: readonly PropertyKey[] = [
	'name',
	'payload',
	'attempts',
	'jobId',
	'handoff',
	'traceparent',
];

/** Capture the exact data that admission authenticates, before any asynchronous resource acquisition. */
function snapshotQueueJobEnvelope(input: OutgoingQueueJobEnvelope): QueueJobEnvelope {
	if (
		!input ||
		typeof input !== 'object' ||
		Array.isArray(input) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(input))
	) {
		throw new TypeError('Queue envelope must be plain data.');
	}

	// A subset of input's own fields; the payload record is checked after the copy below.
	const data: Partial<OutgoingQueueJobEnvelope> = {};

	for (const key of Reflect.ownKeys(input)) {
		if (!ENVELOPE_FIELDS.includes(key)) {
			throw new TypeError('Unknown queue envelope field.');
		}

		const descriptor = Object.getOwnPropertyDescriptor(input, key);

		if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
			throw new TypeError('Queue envelope must contain own data fields.');
		}

		if (
			descriptor.value !== undefined &&
			(key !== 'traceparent' || validTraceparent(descriptor.value))
		) {
			Object.defineProperty(data, key, {
				// The payload gets the producers' check, so every driver reports it the same way.
				value: key === 'payload' ? snapshotQueuePayload(descriptor.value) : descriptor.value,
				enumerable: true,
			});
		}
	}

	const captured = copyApplicationConfig(data);

	if (!isCompleteEnvelope(captured)) {
		throw new TypeError(
			'Queue envelope requires a job name, a job id, an attempt count and a payload record.',
		);
	}

	return captured;
}

function isCompleteEnvelope<
	Envelope extends {
		readonly name?: unknown;
		readonly payload?: unknown;
		readonly jobId?: unknown;
		readonly attempts?: unknown;
	},
>(
	envelope: Envelope,
): envelope is Envelope & {
	readonly name: string;
	readonly payload: Readonly<Record<string, unknown>>;
	readonly jobId: string;
	readonly attempts: number;
} {
	const { name, jobId, attempts, payload } = envelope;

	return (
		typeof name === 'string' &&
		name.trim() !== '' &&
		typeof jobId === 'string' &&
		jobId.trim() !== '' &&
		typeof attempts === 'number' &&
		Number.isSafeInteger(attempts) &&
		attempts >= 0 &&
		!!payload &&
		typeof payload === 'object' &&
		!Array.isArray(payload)
	);
}

/** The message a queue stores for an envelope; `parseQueueJobEnvelope` reads it. */
function serializeQueueJobEnvelope(envelope: OutgoingQueueJobEnvelope): string {
	return JSON.stringify({ version: ENVELOPE_VERSION, ...envelope });
}

/**
 * Reads a stored message, or null when it is not an envelope: malformed JSON, another version,
 * an unknown field or a field of the wrong type. A well-formed envelope naming a job this worker
 * does not know is still an envelope: running it records a failed job under that name, which
 * `queue:retry` can run once the job is deployed.
 */
function parseQueueJobEnvelope(message: string): QueueJobEnvelope | null {
	try {
		const { version, ...stored } = JSON.parse(message);

		const { handoff } = stored;

		if (
			version !== ENVELOPE_VERSION ||
			(handoff !== undefined &&
				(typeof handoff !== 'string' || !handoff || handoff.length > MAX_HANDOFF_LENGTH))
		) {
			return null;
		}

		return snapshotQueueJobEnvelope(stored);
	} catch {
		return null;
	}
}

export type { QueueJobEnvelope, QueueJobIdentityFields };
export { parseQueueJobEnvelope, serializeQueueJobEnvelope, snapshotQueueJobEnvelope };
