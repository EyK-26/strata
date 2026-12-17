import { createHash } from 'node:crypto';

import { currentAuthUser } from '@getstrata/core/auth/authContext';
import { currentTenant, type TenantContext } from '@getstrata/core/tenant/tenantContext';
import { RedisClient } from 'bun';

import { readClientIp, throttleAddressIdentity } from './clientIp';
import type { Middleware } from './middleware';
import { currentRequestMeta } from './requestMetaContext';
import { tooManyRequestsResponse } from './throttleResponse';

interface ThrottleQuotaContext {
	readonly request: Request;
	readonly tenant: TenantContext | null;
	readonly identity: string;
	readonly routeTemplate: string;
	readonly maxAttempts: number;
}

/** A synchronous application-owned attempt limit; the window remains fixed. */
type ThrottleQuotaPolicy = (context: ThrottleQuotaContext) => number;

interface ThrottleIdentityPolicy {
	readonly namespace?: string;
}

/** What one throttle counts: who, how many attempts, per how long. */
interface ThrottlePolicy extends ThrottleIdentityPolicy {
	maxAttempts: number;
	decaySeconds: number;
	keyPrefix?: string;
	quotaPolicy?: ThrottleQuotaPolicy;
	/**
	 * Memory stores only: once the scope's buckets are full, new identities share one
	 * overflow bucket per limit instead of being refused. Never set it for credential
	 * limits, where the overflow would multiply the guesses allowed against one account.
	 */
	overflow?: boolean;
}

type ThrottleDecision = 'allowed' | 'limited' | 'unavailable';

/**
 * Counts attempts per key in fixed windows. An application holds one store, shared by
 * every throttle, so each route never opens its own connection. `unavailable` means the
 * store cannot decide: callers refuse the request rather than admit it.
 */
/** One counted attempt. `scope` separates throttle families that share a memory store. */
interface ThrottleAttempt {
	readonly scope: string;
	readonly maxAttempts: number;
	readonly decaySeconds: number;
	readonly overflow?: boolean;
}

interface ThrottleStore {
	attempt(key: string, attempt: ThrottleAttempt): Promise<ThrottleDecision>;
	/** Reserve before verifying. The returned function refunds only this window. */
	reserve?(
		key: string,
		attempt: ThrottleAttempt,
	): Promise<ThrottleRefund | 'limited' | 'unavailable'>;
	dispose(): void;
}

type ThrottleRefund = () => void | Promise<void>;

/** A store that throws cannot decide: the request is refused, never admitted. */
async function attemptOrUnavailable(
	store: ThrottleStore,
	key: string,
	attempt: ThrottleAttempt,
): Promise<ThrottleDecision> {
	try {
		return await store.attempt(key, attempt);
	} catch {
		return 'unavailable';
	}
}

interface RedisThrottleStoreOptions {
	redisUrl: string;
	commandTimeoutMs?: number;
	redisClient?: RedisThrottleClient;
}

/** A throttle over a shared store, or over a Redis store it owns. */
type ThrottleOptions = ThrottlePolicy & ({ store: ThrottleStore } | RedisThrottleStoreOptions);

/** Refuses a request with a response, or admits it with undefined. */
type ThrottleAdmission = (request: Request) => Promise<Response | undefined>;

/** Admits credential work for a submitted account identifier, or just the client when unknown. */
type CredentialAdmission = (
	request: Request,
	account?: string | null,
	reservation?: (refund: () => Promise<void>) => void,
	purpose?: 'recovery-request' | 'recovery-complete',
) => Promise<Response | undefined>;

function resolveThrottleIdentity(): string {
	const user = currentAuthUser();

	if (user?.tokenId !== undefined) {
		return `token:${user.tokenId}`;
	}

	if (user) {
		return `user:${user.id}`;
	}

	const address = readClientIp();

	return address === undefined ? 'unknown' : throttleAddressIdentity(address);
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

function redisThrottleKey(
	request: Request,
	prefix: string,
	identity: string,
	tenantId: number | null = currentTenant()?.id ?? null,
	namespace = 'strata',
): string {
	const bucket = JSON.stringify([
		tenantId,
		request.method,
		currentRequestMeta().routeTemplate ?? '__unmatched__',
		identity,
	]);

	return `${namespace}:${prefix}:${createHash('sha256').update(bucket).digest('hex')}`;
}

async function consumeRedisThrottle(
	client: RedisThrottleClient,
	key: string,
	decaySeconds: number,
	timeoutMs = 1000,
	signal?: AbortSignal,
	reservation?: RedisReservation,
): Promise<number | string> {
	const expiryMs = Math.max(1, Math.ceil(decaySeconds * 1000));

	if (
		!Number.isFinite(decaySeconds) ||
		decaySeconds < 0 ||
		!Number.isSafeInteger(expiryMs) ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1
	) {
		throw new Error('Invalid throttle expiry or command timeout.');
	}

	if (signal?.aborted) {
		throw new Error('Throttle consumer is disposed.');
	}

	let onAbort: (() => void) | undefined;

	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		const cancelled = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(new Error('Throttle consumer is disposed.'));
			signal?.addEventListener('abort', onAbort, { once: true });
		});

		const command = Promise.resolve().then(() => {
			if (signal?.aborted) {
				throw new Error('Throttle consumer is disposed.');
			}

			const args = [CONSUME_THROTTLE, '1', key, String(expiryMs)];

			if (reservation?.kind === 'reserve') {
				args[0] = RESERVE_THROTTLE;
				args.push(String(reservation.limit), reservation.window);
			} else if (reservation?.kind === 'refund') {
				args[0] = REFUND_THROTTLE;
				args.push(reservation.window);
			}

			return client.send('EVAL', args);
		});

		const result = await Promise.race([
			cancelled,
			command,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error('Throttle store deadline exceeded.')), timeoutMs);
			}),
		]);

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
	} finally {
		clearTimeout(timer);

		if (onAbort) {
			signal?.removeEventListener('abort', onAbort);
		}
	}
}

/** Reuse healthy connections; retiring one never cancels another admitted request. */
function createRedisThrottleConsumer(
	options: RedisThrottleStoreOptions,
	connect: (url: string) => Pick<RedisClient, 'send' | 'close'> = (url) =>
		new RedisClient(url, { autoReconnect: false, maxRetries: 0 }),
) {
	type OwnedConnection = {
		client: Pick<RedisClient, 'send' | 'close'>;
		active: number;
		retired: boolean;
		closed: boolean;
	};

	let current: OwnedConnection | undefined;

	const owned = new Set<OwnedConnection>();

	const controller = new AbortController();

	const close = (connection: OwnedConnection) => {
		if (connection.closed) {
			return;
		}

		connection.closed = true;
		owned.delete(connection);
		connection.client.close();
	};

	const retire = (connection: OwnedConnection) => {
		connection.retired = true;

		if (current === connection) {
			current = undefined;
		}
	};

	const ownClient = (): OwnedConnection => {
		if (!current) {
			current = {
				client: connect(options.redisUrl),
				active: 0,
				retired: false,
				closed: false,
			};
			owned.add(current);
		}

		return current;
	};

	const consume = async (
		key: string,
		decaySeconds: number,
		reservation?: RedisReservation,
	): Promise<number | string> => {
		if (controller.signal.aborted) {
			throw new Error('Throttle consumer is disposed.');
		}

		let client = options.redisClient;

		let connection: OwnedConnection | undefined;

		if (!client) {
			connection = ownClient();
			connection.active++;
			client = connection.client;
		}

		try {
			const attempts = await consumeRedisThrottle(
				client,
				key,
				decaySeconds,
				options.commandTimeoutMs,
				controller.signal,
				reservation,
			);

			if (controller.signal.aborted) {
				throw new Error('Throttle consumer is disposed.');
			}

			return attempts;
		} catch (error) {
			if (connection) {
				retire(connection);
			}

			throw error;
		} finally {
			if (connection) {
				connection.active--;

				if (connection.retired && connection.active === 0) {
					close(connection);
				}
			}
		}
	};

	return Object.assign(consume, {
		isDisposed: () => controller.signal.aborted,
		dispose() {
			if (controller.signal.aborted) {
				return;
			}

			controller.abort();
			current = undefined;
			for (const connection of [...owned]) {
				close(connection);
			}
		},
	});
}

type DisposableThrottle = Middleware & { dispose(): void };

function throttleUnavailableResponse(): Response {
	return Response.json(
		{ error: 'Rate limiting is temporarily unavailable.' },
		{
			status: 503,
			headers: { 'retry-after': '1' },
		},
	);
}

function resolveThrottleQuota(
	request: Request,
	options: Pick<ThrottlePolicy, 'maxAttempts' | 'quotaPolicy'>,
	identity = resolveThrottleIdentity(),
): number {
	const limit = options.quotaPolicy
		? options.quotaPolicy({
				request,
				tenant: currentTenant(),
				identity,
				routeTemplate: currentRequestMeta().routeTemplate ?? '__unmatched__',
				maxAttempts: options.maxAttempts,
			})
		: options.maxAttempts;

	if (!Number.isSafeInteger(limit) || limit < 0) {
		throw new Error('Invalid application quota.');
	}

	return limit;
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

function assertThrottlePolicy(policy: ThrottlePolicy): void {
	if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 0) {
		throw new Error('Throttle maxAttempts must be a non-negative safe integer.');
	}

	if (
		!Number.isFinite(policy.decaySeconds) ||
		policy.decaySeconds < 0 ||
		policy.decaySeconds * 1000 > 2_147_483_647
	) {
		throw new Error('Throttle decaySeconds must be a finite window of at most 24 days.');
	}
}

/** Count one request against `policy` in `store`; the decision a middleware or kernel applies. */
function createThrottleAdmission(
	store: ThrottleStore,
	policy: ThrottlePolicy,
	defaultKeyPrefix = 'throttle',
): ThrottleAdmission {
	policy = Object.freeze({ ...policy });
	assertThrottlePolicy(policy);

	const prefix = policy.keyPrefix ?? defaultKeyPrefix;

	return async (request) => {
		const identity = resolveThrottleIdentity();

		let maxAttempts: number;

		try {
			maxAttempts = resolveThrottleQuota(request, policy, identity);
		} catch {
			return throttleUnavailableResponse();
		}

		const key = redisThrottleKey(request, prefix, identity, undefined, policy.namespace);

		const decision = await attemptOrUnavailable(store, key, {
			scope: prefix,
			maxAttempts,
			decaySeconds: policy.decaySeconds,
			overflow: policy.overflow === true,
		});

		if (decision === 'unavailable') {
			return throttleUnavailableResponse();
		}

		if (decision === 'limited') {
			return await tooManyRequestsResponse(request, 'Too many requests.', policy.decaySeconds);
		}

		return undefined;
	};
}

/** Shared across transports, methods and tenants, with separate address and account limits. */
function createCredentialAdmission(
	store: ThrottleStore,
	policy: Pick<ThrottlePolicy, 'maxAttempts' | 'decaySeconds' | 'namespace'>,
): CredentialAdmission {
	const { maxAttempts, decaySeconds, namespace = 'strata' } = policy;

	assertThrottlePolicy({ maxAttempts, decaySeconds });

	const limit = (multiplier: number) => Math.min(Number.MAX_SAFE_INTEGER, maxAttempts * multiplier);

	const reserve = (scope: string, identity: string, maxAttempts: number) => {
		const hash = createHash('sha256').update(identity).digest('hex');

		const key = `${namespace}:${scope}:${hash}`;

		const options = { scope, maxAttempts, decaySeconds };

		return store.reserve?.(key, options) ?? attemptOrUnavailable(store, key, options);
	};

	return async (request, account, reservation, purpose) => {
		const address = readClientIp();

		const ip = address === undefined ? 'unknown' : throttleAddressIdentity(address);

		const normalized = account?.trim().toLowerCase();

		// v3 stores each window as a hash; v2 strings are never read with the wrong type.
		const prefix = purpose ? `credential-v3-${purpose}` : 'credential-v3';

		const refunds: ThrottleRefund[] = [];

		const refund = async () => {
			// A repeated success notification cannot refund twice. A failed refund leaves the reservation spent.
			await Promise.allSettled(refunds.splice(0).map(async (release) => release()));
		};

		const charge = async (scope: string, identity: string, maxAttempts: number) => {
			try {
				const result = await reserve(scope, identity, maxAttempts);

				if (typeof result === 'function') {
					refunds.push(result);

					return 'allowed';
				}

				return result;
			} catch {
				return 'unavailable';
			}
		};

		let decision = await charge(`${prefix}-ip`, ip, limit(10));

		// Exhausted addresses and pairs cannot spend another account's distributed budget.
		if (decision === 'allowed' && normalized) {
			decision = await charge(`${prefix}-pair`, JSON.stringify([normalized, ip]), maxAttempts);

			if (decision === 'allowed') {
				decision = await charge(`${prefix}-account`, normalized, limit(5));
			}
		}

		if (decision !== 'allowed') {
			await refund();

			return decision === 'limited'
				? await tooManyRequestsResponse(
						request,
						'Too many credential attempts. Try again later.',
						decaySeconds,
					)
				: throttleUnavailableResponse();
		}

		reservation?.(refund);

		return undefined;
	};
}

/** Middleware form of an admission; `release` frees what the middleware owns. */
function admissionMiddleware(admit: ThrottleAdmission, release: () => void): DisposableThrottle {
	let disposed = false;

	const middleware: Middleware = async (request, next) => {
		const refused = await admit(request);

		if (refused) {
			return refused;
		}

		// A disposal that lands while the decision travels back must never admit the request.
		if (disposed) {
			return throttleUnavailableResponse();
		}

		return await next();
	};

	return Object.assign(middleware, {
		dispose() {
			disposed = true;
			release();
		},
	});
}

/** A throttle over a shared store (never disposed here) or over a Redis store it owns. */
function createThrottleMiddleware(options: ThrottleOptions): DisposableThrottle {
	assertThrottlePolicy(options);

	if ('store' in options) {
		return admissionMiddleware(createThrottleAdmission(options.store, options), () => undefined);
	}

	const store = createRedisThrottleStore(options);

	return admissionMiddleware(createThrottleAdmission(store, options), () => store.dispose());
}

export type {
	CredentialAdmission,
	DisposableThrottle,
	RedisThrottleClient,
	RedisThrottleStoreOptions,
	ThrottleAdmission,
	ThrottleAttempt,
	ThrottleDecision,
	ThrottleIdentityPolicy,
	ThrottleOptions,
	ThrottlePolicy,
	ThrottleQuotaContext,
	ThrottleQuotaPolicy,
	ThrottleStore,
};
export {
	admissionMiddleware,
	assertThrottlePolicy,
	attemptOrUnavailable,
	consumeRedisThrottle,
	createCredentialAdmission,
	createRedisThrottleConsumer,
	createRedisThrottleStore,
	createThrottleAdmission,
	createThrottleMiddleware,
	redisThrottleKey,
	resolveThrottleIdentity,
	resolveThrottleQuota,
	throttleUnavailableResponse,
};
