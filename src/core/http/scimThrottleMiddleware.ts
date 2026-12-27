import { createHash } from 'node:crypto';

import { jsonScimError, readScimBearer } from '../auth/scimAuthMiddleware';

import { readClientIp } from './clientIp';
import type { Middleware } from './middleware';
import {
	assertThrottlePolicy,
	attemptOrUnavailable,
	redisThrottleKey,
	type ThrottleIdentityPolicy,
	type ThrottleStore,
} from './throttleMiddleware';

interface ScimThrottleOptions extends ThrottleIdentityPolicy {
	/** The application's store, which its owner disposes. */
	store: ThrottleStore;
	/** Once true, every request is refused. */
	closed?: () => boolean;
	/** Maps an issued token to its tenant. Without it every request is counted per client address. */
	resolveTenant?: (token: string) => number | null;
	maxAttempts: number;
	decaySeconds: number;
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
	const presented = readScimBearer(request);

	const tenantId = presented ? (resolveTenant?.(presented) ?? null) : null;

	if (presented && tenantId !== null) {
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

	const { store, closed } = options;

	const prefix = 'scim-throttle';

	const unavailable = () => jsonScimError('Service Unavailable', 503, { 'Retry-After': '1' });

	const middleware: Middleware = async (request, next) => {
		if (closed?.()) {
			return unavailable();
		}

		let key: string;

		try {
			const { identity, tenantId } = resolveScimIdentity(request, options.resolveTenant);

			key = redisThrottleKey(request, prefix, identity, tenantId, options.namespace);
		} catch {
			return unavailable();
		}

		const decision = await attemptOrUnavailable(store, key, {
			scope: prefix,
			maxAttempts: options.maxAttempts,
			decaySeconds: options.decaySeconds,
		});

		if (closed?.() || decision === 'unavailable') {
			return unavailable();
		}

		if (decision === 'limited') {
			return jsonScimError('Too many SCIM requests.', 429, {
				'Retry-After': String(options.decaySeconds),
			});
		}

		return await next();
	};

	return middleware;
}

export type { ScimThrottleOptions };
export { createScimThrottleMiddleware, resolveScimIdentity };
