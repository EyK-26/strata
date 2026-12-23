import { runLeaseHeartbeat } from '../runtime/leaseHeartbeat';

import { assertWellFormed, CACHE_KEY_MAX_BYTES } from './entryTags';
import type { LockResult, LockWork } from './store';

type LeaseOperation = 'claim' | 'renew' | 'release';

export type LockTransport = (
	op: LeaseOperation,
	key: string,
	token: string,
	ttlMs: number,
) => Promise<boolean>;

export async function withCacheLock<T>(
	execute: LockTransport,
	key: string,
	leaseMs: number,
	work: LockWork<T>,
): Promise<LockResult<T>> {
	if (
		!key ||
		typeof key !== 'string' ||
		Buffer.byteLength(key) > CACHE_KEY_MAX_BYTES ||
		!Number.isSafeInteger(leaseMs) ||
		leaseMs < 30 ||
		leaseMs > 2147483647
	) {
		throw new RangeError('Expected a valid lock name and lease of 30 to 2147483647 milliseconds.');
	}

	assertWellFormed(key);
	const token = crypto.randomUUID();

	const call = (op: LeaseOperation) => execute(op, key, token, leaseMs);

	if (!(await call('claim'))) {
		return { acquired: false };
	}

	const abort = new AbortController();

	const lost = new Error('Cache lock ownership lost.');

	const heartbeat = runLeaseHeartbeat({
		leaseMs,
		renew: () => call('renew'),
		onLost: () => abort.abort(lost),
	});

	async function assertOwnership() {
		if (!(await heartbeat.confirm()) || !heartbeat.check()) {
			throw lost;
		}
	}

	let value: T;

	async function release() {
		await heartbeat.stop();

		return call('release');
	}

	try {
		// A delayed acquisition reply may refer to a lease that has already expired.
		await assertOwnership();
		value = await work({ signal: abort.signal, assertOwnership });
	} catch (error) {
		try {
			await release();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], 'Cache lock work and release failed.', {
				cause: error,
			});
		}
		throw error;
	}

	if (!(await release()) || !heartbeat.check()) {
		throw lost;
	}

	return { acquired: true, value };
}
