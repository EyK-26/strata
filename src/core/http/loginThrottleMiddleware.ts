import { readClientIp, throttleAddressIdentity } from './clientIp';
import {
	createMemoryThrottleStore,
	type DisposableMemoryThrottle,
	type MemoryThrottleStoreOptions,
} from './memoryThrottleMiddleware';
import {
	admissionMiddleware,
	assertThrottlePolicy,
	attemptOrUnavailable,
	createRedisThrottleStore,
	type DisposableThrottle,
	type RedisThrottleClient,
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

function resolveLoginIdentity(request: Request, trustForwardedFor = false): string {
	const address = readClientIp(request, { TRUST_FORWARDED_FOR: String(trustForwardedFor) });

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
		const identity = resolveLoginIdentity(request, options.trustForwardedFor);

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

function createMemoryLoginThrottleMiddleware(
	options: LoginThrottleOptions,
): DisposableMemoryThrottle {
	assertThrottlePolicy(options);

	const store = createMemoryThrottleStore(options);

	const throttle = admissionMiddleware(createLoginAdmission(store, options), () => store.dispose());

	return Object.assign(throttle, { stats: () => store.stats() });
}

/** Over the shared `store` when given; otherwise over a Redis or memory store it owns. */
function createLoginThrottleMiddleware(options: LoginThrottleOptions): DisposableThrottle {
	if (options.store) {
		return admissionMiddleware(createLoginAdmission(options.store, options), () => undefined);
	}

	const redisUrl = options.redisUrl?.trim() ?? '';

	if (!redisUrl) {
		return createMemoryLoginThrottleMiddleware(options);
	}

	assertThrottlePolicy(options);

	const store = createRedisThrottleStore({ ...options, redisUrl });

	return admissionMiddleware(createLoginAdmission(store, options), () => store.dispose());
}

export type { LoginThrottleOptions };
export {
	createLoginThrottleMiddleware,
	createMemoryLoginThrottleMiddleware,
	resolveLoginEmail,
	resolveLoginIdentity,
};
