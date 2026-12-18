import { readClientIp, throttleAddressIdentity } from './clientIp';
import type { MemoryThrottleStoreOptions } from './memoryThrottleMiddleware';
import type { RedisThrottleClient } from './redisThrottleStore';
import {
	assertThrottlePolicy,
	attemptOrUnavailable,
	redisThrottleKey,
	type ThrottleAdmission,
	type ThrottleIdentityPolicy,
	type ThrottleStore,
	throttleUnavailableResponse,
} from './throttleMiddleware';
import { tooManyRequestsResponse } from './throttleResponse';

interface LoginThrottleOptions extends MemoryThrottleStoreOptions, ThrottleIdentityPolicy {
	/** A shared application store; the throttle never disposes it. */
	store?: ThrottleStore;
	redisUrl?: string;
	maxAttempts: number;
	decaySeconds: number;
	keyPrefix?: string;
	commandTimeoutMs?: number;
	redisClient?: RedisThrottleClient;
}

function resolveLoginIdentity(): string {
	const address = readClientIp();

	return address === undefined ? 'unknown' : throttleAddressIdentity(address);
}

async function resolveLoginEmail(request: Request): Promise<string> {
	const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';

	try {
		if (
			contentType.includes('application/x-www-form-urlencoded') ||
			contentType.includes('multipart/form-data')
		) {
			const formData = await request.clone().formData();

			const email = formData.get('email');

			return typeof email === 'string' ? email.trim().toLowerCase() : 'unknown';
		}

		const payload: unknown = await request.clone().json();

		const email =
			typeof payload === 'object' && payload !== null && 'email' in payload
				? payload.email
				: undefined;

		return typeof email === 'string' ? email.trim().toLowerCase() : 'unknown';
	} catch {
		return 'unknown';
	}
}

/** Counts login attempts per client address and submitted email. */
function createLoginAdmission(
	store: ThrottleStore,
	options: LoginThrottleOptions,
): ThrottleAdmission {
	options = Object.freeze({ ...options });
	assertThrottlePolicy(options);

	const prefix = options.keyPrefix ?? 'login-throttle';

	return async (request) => {
		const identity = resolveLoginIdentity();

		const email = await resolveLoginEmail(request);

		const key = redisThrottleKey(
			request,
			prefix,
			JSON.stringify([identity, email]),
			undefined,
			options.namespace,
		);

		// No overflow: past the bucket bound a login is refused, so a flood of addresses or
		// emails can never raise the guesses allowed against one account.
		const decision = await attemptOrUnavailable(store, key, {
			scope: prefix,
			maxAttempts: options.maxAttempts,
			decaySeconds: options.decaySeconds,
		});

		if (decision === 'unavailable') {
			return throttleUnavailableResponse();
		}

		if (decision === 'limited') {
			return await tooManyRequestsResponse(
				request,
				'Too many login attempts. Try again later.',
				options.decaySeconds,
			);
		}

		return undefined;
	};
}

export type { LoginThrottleOptions };
export { createLoginAdmission, resolveLoginEmail, resolveLoginIdentity };
