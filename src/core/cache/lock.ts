import { runLeaseHeartbeat } from '../runtime/leaseHeartbeat';
import type { RedisCommandChannel } from '../runtime/redisCommandChannel';
import { runScript } from '../runtime/redisScript';

import { assertWellFormed, CACHE_KEY_MAX_BYTES } from './entryTags';
import type { LockResult, LockWork } from './store';

type LeaseOperation = 'claim' | 'renew' | 'release';

/** Where locks are kept: each call changes one lock at once and says whether it did. */
type LockTransport = (
	op: LeaseOperation,
	key: string,
	token: string,
	ttlMs: number,
) => Promise<boolean>;

/** Locks of this process. */
export function createMemoryLocks(): LockTransport {
	const locks = new Map<string, { token: string; expires: number }>();

	return async (op, key, token, ttlMs) => {
		const now = performance.now();

		const record = locks.get(key);

		const active = record !== undefined && record.expires > now;

		if (op === 'claim' ? active : record?.token !== token || (op === 'renew' && !active)) {
			return false;
		}

		if (op === 'release') {
			locks.delete(key);

			return active;
		}

		locks.set(key, { token, expires: now + ttlMs });

		return true;
	};
}

// A lock is small and expires, and a job that needs one must run on a full Redis to empty it.
const REDIS_LOCK = `#!lua flags=allow-oom
 if ARGV[1]=='claim' then
 return redis.call('SET',KEYS[1],ARGV[2],'NX','PX',ARGV[3]) and 1 or 0
 end
 if redis.call('GET',KEYS[1])~=ARGV[2] then return 0 end
 if ARGV[1]=='renew' then return redis.call('PEXPIRE',KEYS[1],ARGV[3]) end
 return redis.call('DEL',KEYS[1])`;

/** Locks shared by every process of one Redis, each under `prefix` and the hash of its name. */
export function createRedisLocks(channel: RedisCommandChannel, prefix: string): LockTransport {
	return (op, key, token, ttlMs) =>
		channel.run(async (client) => {
			const id = new Bun.CryptoHasher('sha256').update(key).digest('hex');

			const args = [op, token, String(ttlMs)];

			const changed = await runScript(client, REDIS_LOCK, [`${prefix}${id}`], args);

			if (changed !== 0 && changed !== 1) {
				throw new Error('Invalid Redis lock response.');
			}

			return changed === 1;
		});
}

/** Runs `work` while it holds the lock `key`, unless somebody else holds it. */
export async function withLock<T>(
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

	const lost = new Error('Lock ownership lost.');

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
			throw new AggregateError([error, cleanup], 'Work under a lock failed, and its release too.', {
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
