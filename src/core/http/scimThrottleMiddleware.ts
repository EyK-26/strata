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
	/** Maps an issued token to its tenant. Without it every request is counted per client address. */
	resolveTenant?: (token: string) => number | null;
	redisUrl?: string;
	maxAttempts: number;
	decaySeconds: number;
	commandTimeoutMs?: number;
	redisClient?: RedisThrottleClient;
	keyPrefix?: string;
}

function presentedScimToken(request: Request): string {
	const authorization = request.headers.get('authorization') ?? '';

	return authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : '';
}

/**
 * The throttle bucket for one SCIM request. A token that resolves to a tenant is counted
 * under that tenant and a hash of the token. Anything else (no token, or a token nobody
 * issued) is counted under the client address, so guessing credentials neither escapes the
 * limit nor creates a bucket per guess.
 */
function resolveScimIdentity(
	request: Request,
	resolveTenant?: (token: string) => number | null,
): { readonly identity: string; readonly tenantId: number | null } {
	const presented = presentedScimToken(request);

	const tenantId = presented ? (resolveTenant?.(presented) ?? null) : null;

	if (tenantId !== null) {
		return {
			identity: `token:${createHash('sha256').update(presented).digest('hex')}`,
			tenantId,
		};
	}

	return { identity: `address:${readClientIp() ?? 'unknown'}`, tenantId: null };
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
			const { identity, tenantId } = resolveScimIdentity(request, options.resolveTenant);

			key = redisThrottleKey(request, prefix, identity, tenantId, options.namespace);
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
