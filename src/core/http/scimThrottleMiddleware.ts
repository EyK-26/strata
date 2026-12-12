import { createHash } from 'node:crypto';

import { readClientIp } from './clientIp';
import {
	createMemoryThrottleStore,
	type MemoryThrottleStoreOptions,
} from './memoryThrottleMiddleware';
import type { Middleware } from './middleware';
import {
	assertThrottlePolicy,
	attemptOrUnavailable,
	createRedisThrottleStore,
	type RedisThrottleClient,
	redisThrottleKey,
	type ThrottleIdentityPolicy,
	type ThrottleStore,
	throttleUnavailableResponse,
} from './throttleMiddleware';

interface ScimThrottleOptions extends MemoryThrottleStoreOptions, ThrottleIdentityPolicy {
	/** A shared application store; disposing this middleware never disposes the store. */
	store?: ThrottleStore;
	resolveTenant?: (token: string) => number | null;
	redisUrl?: string;
	maxAttempts: number;
	decaySeconds: number;
	commandTimeoutMs?: number;
	redisClient?: RedisThrottleClient;
	keyPrefix?: string;
}

function resolveScimIdentity(request: Request): string {
	const authorization = request.headers.get('authorization') ?? '';

	const presented = authorization.startsWith('Bearer ')
		? authorization.slice('Bearer '.length).trim()
		: '';

	if (presented.length > 0) {
		return createHash('sha256').update(presented).digest('hex');
	}

	return readClientIp() ?? 'unknown';
}

function createScimThrottleMiddleware(options: ScimThrottleOptions) {
	options = Object.freeze({ ...options });

	if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 0) {
		throw new Error('Invalid SCIM throttle limit.');
	}

	assertThrottlePolicy(options);
	const redisUrl = options.redisUrl?.trim() ?? '';

	const distributed = Boolean(redisUrl || options.redisClient);

	const memory = !options.store && !distributed ? createMemoryThrottleStore(options) : undefined;

	const store = options.store ?? memory ?? createRedisThrottleStore({ ...options, redisUrl });

	const prefix = options.keyPrefix ?? 'scim-throttle';

	let disposed = false;

	const middleware: Middleware = async (request, next) => {
		if (disposed) {
			return throttleUnavailableResponse();
		}

		let key: string;

		try {
			const identity = resolveScimIdentity(request);

			const authorization = request.headers.get('authorization') ?? '';

			const token = authorization.startsWith('Bearer ')
				? authorization.slice('Bearer '.length).trim()
				: '';

			key = redisThrottleKey(
				request,
				prefix,
				identity,
				options.resolveTenant?.(token) ?? null,
				options.namespace,
			);
		} catch {
			return throttleUnavailableResponse();
		}

		const decision = await attemptOrUnavailable(store, key, {
			scope: prefix,
			maxAttempts: options.maxAttempts,
			decaySeconds: options.decaySeconds,
		});

		if (disposed || decision === 'unavailable') {
			return throttleUnavailableResponse();
		}

		if (decision === 'limited') {
			return Response.json(
				{ error: 'Too many SCIM requests.' },
				{ status: 429, headers: { 'retry-after': String(options.decaySeconds) } },
			);
		}

		return await next();
	};

	return Object.assign(middleware, {
		dispose: () => {
			if (disposed) {
				return;
			}

			disposed = true;

			if (!options.store) {
				store.dispose();
			}
		},
		stats: () => memory?.stats(),
	});
}

export type { ScimThrottleOptions };
export { createScimThrottleMiddleware, resolveScimIdentity };
