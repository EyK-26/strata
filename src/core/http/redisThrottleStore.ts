import type { RedisClient } from 'bun';

import {
	createRedisCommandChannel,
	type RedisChannelConnection,
} from '../runtime/redisCommandChannel';

import type { ThrottleAttempt, ThrottleStore } from './throttleMiddleware';

interface RedisThrottleStoreOptions {
	redisUrl: string;
	commandTimeoutMs?: number;
	redisClient?: RedisThrottleClient;
}

type RedisThrottleClient = Pick<RedisClient, 'send'>;

// One script prevents a crashed requester from leaving an immortal counter.
// Repair an existing counter whose expiry is missing in the same operation.
const CONSUME_THROTTLE = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return count
`;

// A credential window is a hash of its count and a token chosen by the client that opened it.
// A refund names the token it reserved under, so it can never reach a later window, even one
// opened in the same millisecond. Every command here exists in Redis 6.2.
const RESERVE_THROTTLE = `
local count = tonumber(redis.call('HGET', KEYS[1], 'count') or '0')
if count >= tonumber(ARGV[2]) then
  return 0
end
local window = redis.call('HGET', KEYS[1], 'window')
if not window then
  window = ARGV[3]
  redis.call('HSET', KEYS[1], 'window', window)
end
redis.call('HINCRBY', KEYS[1], 'count', 1)
if redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return window
`;

const REFUND_THROTTLE = `
if redis.call('HGET', KEYS[1], 'window') == ARGV[2] then
  local count = tonumber(redis.call('HGET', KEYS[1], 'count') or '0')
  if count > 0 then
    redis.call('HINCRBY', KEYS[1], 'count', -1)
  end
end
return 0
`;

const THROTTLE_WINDOW = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type RedisReservation =
	{ kind: 'reserve'; limit: number; window: string } | { kind: 'refund'; window: string };

const disposedError = () => new Error('Throttle consumer is disposed.');

const deadlineError = () => new Error('Throttle store deadline exceeded.');

function validTimeout(timeoutMs: number): boolean {
	return Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 2_147_483_647;
}

/** Validates the arguments and returns the work that counts one attempt on a connection. */
function throttleCommand(
	key: string,
	decaySeconds: number,
	timeoutMs: number,
	reservation?: RedisReservation,
): (client: RedisThrottleClient) => Promise<number | string> {
	const expiryMs = Math.max(1, Math.ceil(decaySeconds * 1000));

	if (
		!Number.isFinite(decaySeconds) ||
		decaySeconds < 0 ||
		!Number.isSafeInteger(expiryMs) ||
		!validTimeout(timeoutMs)
	) {
		throw new Error('Invalid throttle expiry or command timeout.');
	}

	return async (client) => {
		const args = [CONSUME_THROTTLE, '1', key, String(expiryMs)];

		if (reservation?.kind === 'reserve') {
			args[0] = RESERVE_THROTTLE;
			args.push(String(reservation.limit), reservation.window);
		} else if (reservation?.kind === 'refund') {
			args[0] = REFUND_THROTTLE;
			args.push(reservation.window);
		}

		const result = await client.send('EVAL', args);

		if (reservation?.kind === 'reserve') {
			// 0 refuses the attempt; anything else names the window it was counted in.
			const window = String(result);

			if (window !== '0' && !THROTTLE_WINDOW.test(window)) {
				throw new Error('Invalid throttle store response.');
			}

			return window === '0' ? 0 : window;
		}

		const count = Number(result);

		if (!Number.isSafeInteger(count) || count < (reservation ? 0 : 1)) {
			throw new Error('Invalid throttle store response.');
		}

		return count;
	};
}

/** One attempt on a borrowed client, bounded by `timeoutMs` and cancelled by `signal`. */
async function consumeRedisThrottle(
	client: RedisThrottleClient,
	key: string,
	decaySeconds: number,
	timeoutMs = 1000,
	signal?: AbortSignal,
	reservation?: RedisReservation,
): Promise<number | string> {
	const work = throttleCommand(key, decaySeconds, timeoutMs, reservation);

	if (signal?.aborted) {
		throw disposedError();
	}

	const channel = createRedisCommandChannel({
		redisUrl: '',
		client,
		timeoutMs,
		deadlineError,
		closedError: disposedError,
	});

	const abort = () => channel.close();

	signal?.addEventListener('abort', abort, { once: true });

	try {
		return await channel.run(work);
	} finally {
		signal?.removeEventListener('abort', abort);
	}
}

/**
 * Counts attempts over the shared Redis command channel: one healthy connection, replaced
 * after a failure without cancelling another admitted request.
 */
function createRedisThrottleConsumer(
	options: RedisThrottleStoreOptions,
	connect?: (url: string) => RedisChannelConnection,
) {
	const timeoutMs = options.commandTimeoutMs ?? 1000;

	if (!validTimeout(timeoutMs)) {
		throw new RangeError('Invalid throttle expiry or command timeout.');
	}

	const channel = createRedisCommandChannel({
		redisUrl: options.redisUrl,
		timeoutMs,
		...(options.redisClient === undefined ? {} : { client: options.redisClient }),
		...(connect === undefined ? {} : { connect }),
		deadlineError,
		closedError: disposedError,
	});

	const consume = async (
		key: string,
		decaySeconds: number,
		reservation?: RedisReservation,
	): Promise<number | string> => {
		if (channel.closed) {
			throw disposedError();
		}

		return await channel.run(throttleCommand(key, decaySeconds, timeoutMs, reservation));
	};

	return Object.assign(consume, {
		isDisposed: () => channel.closed,
		dispose: () => channel.close(),
	});
}

/** One Redis connection for every throttle that shares this store; recreated after a failure. */
function createRedisThrottleStore(options: RedisThrottleStoreOptions): ThrottleStore {
	const consume = createRedisThrottleConsumer(options);

	return Object.freeze({
		async reserve(key: string, { maxAttempts, decaySeconds }: ThrottleAttempt) {
			try {
				const window = await consume(key, decaySeconds, {
					kind: 'reserve',
					limit: maxAttempts,
					window: crypto.randomUUID(),
				});

				if (consume.isDisposed()) {
					return 'unavailable' as const;
				}

				if (typeof window !== 'string') {
					return 'limited' as const;
				}

				let refunded = false;

				return async () => {
					if (!refunded) {
						refunded = true;
						await consume(key, decaySeconds, { kind: 'refund', window });
					}
				};
			} catch {
				return 'unavailable' as const;
			}
		},
		async attempt(key: string, { maxAttempts, decaySeconds }: ThrottleAttempt) {
			let attempts: number;

			try {
				// Without a reservation the consumer returns the validated counter.
				attempts = Number(await consume(key, decaySeconds));
			} catch {
				return 'unavailable' as const;
			}

			// A disposal that lands after the command resolves must never admit the request.
			if (consume.isDisposed()) {
				return 'unavailable' as const;
			}

			return attempts > maxAttempts ? ('limited' as const) : ('allowed' as const);
		},
		dispose: () => consume.dispose(),
	});
}

interface ThrottleStoreSelection {
	/** A shared application store; the caller never disposes it. */
	readonly store?: ThrottleStore;
	readonly redisUrl?: string;
	readonly redisClient?: RedisThrottleClient;
	readonly commandTimeoutMs?: number;
}

/** The chosen store, and whether the caller owns (and so disposes) it. */
interface SelectedThrottleStore {
	readonly store: ThrottleStore;
	readonly owned: boolean;
}

/**
 * The one store-selection rule for every throttle: a shared store wins; otherwise a Redis store
 * when a URL or client is configured; otherwise the caller's fallback. Without a fallback a
 * throttle needs Redis, and a missing URL fails here rather than on the first request.
 */
function selectThrottleStore(
	options: ThrottleStoreSelection,
	fallback?: () => ThrottleStore,
): SelectedThrottleStore {
	if (options.store !== undefined) {
		return { store: options.store, owned: false };
	}

	const redisUrl = options.redisUrl?.trim() ?? '';

	if (redisUrl || options.redisClient) {
		return {
			store: createRedisThrottleStore({
				redisUrl,
				...(options.commandTimeoutMs === undefined
					? {}
					: { commandTimeoutMs: options.commandTimeoutMs }),
				...(options.redisClient === undefined ? {} : { redisClient: options.redisClient }),
			}),
			owned: true,
		};
	}

	if (!fallback) {
		throw new TypeError('A throttle needs a shared store, a Redis URL or a Redis client.');
	}

	return { store: fallback(), owned: true };
}

export type {
	RedisThrottleClient,
	RedisThrottleStoreOptions,
	SelectedThrottleStore,
	ThrottleStoreSelection,
};
export {
	consumeRedisThrottle,
	createRedisThrottleConsumer,
	createRedisThrottleStore,
	selectThrottleStore,
};
