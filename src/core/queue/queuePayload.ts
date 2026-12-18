import { copyPlainValue, type DeepReadonly } from '../config/configSnapshot';

const SUBJECT = 'Queue job payload';

function describeNonRecord(value: unknown): string {
	if (Array.isArray(value)) {
		return 'an array';
	}

	return value === null ? 'null' : `a ${typeof value}`;
}

/**
 * The one payload check every producer applies before a job leaves the process, and the
 * form the worker admits: a plain object of JSON values. Returns a frozen copy, so the job
 * runs with what was dispatched even if the caller changes its object afterwards. Arrays,
 * Map, Set, Date, class instances, functions, undefined, BigInt, NaN, Infinity, symbols,
 * accessors and cycles are rejected rather than changed by JSON serialisation.
 */
function snapshotQueuePayload<T extends object>(payload: T): DeepReadonly<T> {
	const value: unknown = payload;

	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(`${SUBJECT} must be a plain object, not ${describeNonRecord(value)}.`);
	}

	return copyPlainValue(payload, SUBJECT);
}

export { snapshotQueuePayload };
