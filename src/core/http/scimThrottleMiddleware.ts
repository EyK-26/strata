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
	/** Maps an issued token to its workspace. Without it every request is counted per client address. */
	resolveWorkspace?: (token: string) => number | null;
	maxAttempts: number;
	decaySeconds: number;
}

/**
 * The throttle bucket for one SCIM request. A token that resolves to a workspace is counted
 * under that workspace and a hash of the token. Anything else (no token, or a token nobody
 * issued) is counted under the client address, so guessing credentials neither escapes the
 * limit nor creates a bucket per guess.
 */
function resolveScimIdentity(
	request: Request,
	resolveWorkspace?: (token: string) => number | null,
): { readonly identity: string; readonly workspaceId: number | null } {
	const presented = readScimBearer(request);

	const workspaceId = presented ? (resolveWorkspace?.(presented) ?? null) : null;

	if (presented && workspaceId !== null) {
		return {
			identity: `token:${createHash('sha256').update(presented).digest('hex')}`,
			workspaceId,
		};
	}

	return { identity: `address:${readClientIp() ?? 'unknown'}`, workspaceId: null };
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
			const { identity, workspaceId } = resolveScimIdentity(request, options.resolveWorkspace);

			key = redisThrottleKey(request, prefix, identity, workspaceId, options.namespace);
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
