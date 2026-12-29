import { currentAuthUser } from '../auth/authContext';
import { HttpError } from '../errors/http';
import { currentWorkspace, type WorkspaceContext } from '../workspace/workspaceContext';

import { readClientIp, throttleAddressIdentity } from './clientIp';
import { currentRequestMeta, requestMethod } from './requestMetaContext';
import { refusalResponse } from './response';
import { tooManyRequestsResponse } from './throttleResponse';
import { webErrorResponse } from './webErrorResponse';

interface ThrottleQuotaContext {
	readonly request: Request;
	readonly workspace: WorkspaceContext | null;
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
	/** Reserve before verifying. The returned function gives attempts back to this window only. */
	reserve?(
		key: string,
		attempt: ThrottleAttempt,
	): Promise<ThrottleRefund | 'limited' | 'unavailable'>;
	/** Forget every count this process holds. */
	clear?(): void;
	dispose(): void;
}

/** Once per reservation; `attempts` above one gives back what earlier requests counted. */
type ThrottleRefund = (attempts?: number) => void | Promise<void>;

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

/** Refuses a request with a response, or admits it with undefined. */
type ThrottleAdmission = (request: Request) => Promise<Response | undefined>;

/** Admits credential work for a submitted account identifier, or just the client when unknown. */
type CredentialAdmission = (
	request: Request,
	account?: string | null,
	reservation?: (refund: () => Promise<void>) => void,
	purpose?:
		'passkey' | 'passkey-code' | 'recovery-request' | 'recovery-complete' | 'registration-notice',
) => Promise<Response | undefined>;

function redisThrottleKey(
	request: Request,
	prefix: string,
	identity: string,
	workspaceId: number | null = currentWorkspace()?.id ?? null,
	namespace = 'strata',
): string {
	const bucket = JSON.stringify([
		workspaceId,
		requestMethod(request),
		currentRequestMeta().routeTemplate ?? '__unmatched__',
		identity,
	]);

	return `${namespace}:${prefix}:${Bun.SHA256.hash(bucket, 'hex')}`;
}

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

async function throttleUnavailableResponse(): Promise<Response> {
	const message = 'Rate limiting is temporarily unavailable.';

	const { request } = currentRequestMeta();

	const page =
		request &&
		(await webErrorResponse(new HttpError(503, message), request, { logServerError: false }));

	const response = page || refusalResponse(503, message);

	response.headers.set('cache-control', 'private, no-store');
	response.headers.set('retry-after', '1');

	return response;
}

function resolveThrottleQuota(
	request: Request,
	options: Pick<ThrottlePolicy, 'maxAttempts' | 'quotaPolicy'>,
	identity = resolveThrottleIdentity(),
): number {
	const limit = options.quotaPolicy
		? options.quotaPolicy({
				request,
				workspace: currentWorkspace(),
				identity,
				routeTemplate: currentRequestMeta().routeTemplate ?? '__unmatched__',
				maxAttempts: options.maxAttempts,
			})
		: options.maxAttempts;

	if (!Number.isSafeInteger(limit) || limit < 0) {
		throw new TypeError(
			`The quota of the "api" throttle must return a whole number of requests, not ${String(limit)}.`,
		);
	}

	return limit;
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
	closed?: () => boolean,
): ThrottleAdmission {
	policy = Object.freeze({ ...policy });
	assertThrottlePolicy(policy);

	const prefix = policy.keyPrefix ?? 'throttle';

	return async (request) => {
		// A closed limit counts nothing.
		if (closed?.()) {
			return throttleUnavailableResponse();
		}

		const identity = resolveThrottleIdentity();

		// Outside the store's boundary: a quota that fails is an error of the application.
		const maxAttempts = resolveThrottleQuota(request, policy, identity);

		const key = redisThrottleKey(request, prefix, identity, undefined, policy.namespace);

		let decision: ThrottleDecision;

		try {
			decision = await store.attempt(key, {
				scope: prefix,
				maxAttempts,
				decaySeconds: policy.decaySeconds,
				overflow: policy.overflow === true,
			});
		} catch {
			return throttleUnavailableResponse();
		}

		// A limit closed while the store decided never admits the request.
		if (decision === 'unavailable' || closed?.()) {
			return throttleUnavailableResponse();
		}

		if (decision === 'limited') {
			return tooManyRequestsResponse(request, 'Too many requests.', policy.decaySeconds);
		}

		return undefined;
	};
}

/**
 * Shared across transports, methods and workspaces, with separate address and account limits.
 * A purpose counts apart from the password. Passkeys cannot be guessed, so the `passkey` window
 * has no total per account: others' attempts on an address never stop its owner. Every other
 * purpose keeps the total, the second-factor code that follows a passkey included.
 */
function createCredentialAdmission(
	store: ThrottleStore,
	policy: Pick<ThrottlePolicy, 'maxAttempts' | 'decaySeconds' | 'namespace'>,
): CredentialAdmission {
	const { maxAttempts, decaySeconds, namespace = 'strata' } = policy;

	assertThrottlePolicy({ maxAttempts, decaySeconds });

	const limit = (multiplier: number) => Math.min(Number.MAX_SAFE_INTEGER, maxAttempts * multiplier);

	const reserve = (scope: string, identity: string, maxAttempts: number) => {
		const hash = Bun.SHA256.hash(identity, 'hex');

		const key = `${namespace}:${scope}:${hash}`;

		const options = { scope, maxAttempts, decaySeconds };

		return store.reserve?.(key, options) ?? attemptOrUnavailable(store, key, options);
	};

	return async (request, account, reservation, purpose) => {
		const address = readClientIp();

		const ip = address === undefined ? 'unknown' : throttleAddressIdentity(address);

		const normalized = account?.trim().toLowerCase();

		// Each window is a hash. The version in the prefix changes with the stored shape.
		const prefix = purpose ? `credential-v3-${purpose}` : 'credential-v3';

		const refunds: ThrottleRefund[] = [];

		const refund = async (attempts = 1) => {
			// A repeated success notification cannot refund twice. A failed refund leaves the reservation spent.
			await Promise.allSettled(refunds.splice(0).map(async (release) => release(attempts)));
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

		// A passkey sign-in is two requests, the options and the assertion: its windows count twice
		// as many, and a verified one gives both back.
		const requests = purpose === 'passkey' ? 2 : 1;

		let decision = await charge(`${prefix}-ip`, ip, limit(10 * requests));

		// Exhausted addresses and pairs cannot spend another account's distributed budget.
		if (decision === 'allowed' && normalized) {
			decision = await charge(`${prefix}-pair`, JSON.stringify([normalized, ip]), limit(requests));

			if (decision === 'allowed' && purpose !== 'passkey') {
				decision = await charge(`${prefix}-account`, normalized, limit(5));
			}
		}

		if (decision !== 'allowed') {
			await refund();

			return decision === 'limited'
				? await tooManyRequestsResponse(
						request,
						'Too many attempts. Try again later.',
						decaySeconds,
					)
				: throttleUnavailableResponse();
		}

		reservation?.(() => refund(requests));

		return undefined;
	};
}

/**
 * An application's own route throttle: attempts per window, counted for each caller
 * (token, user or client address) on each route and method that names it.
 */
interface NamedThrottle {
	readonly maxAttempts: number;
	readonly decaySeconds: number;
}

/**
 * The `throttles` setting of an application: its own route throttles, keyed by the name a
 * route's `throttle` option uses, and the attempt limit of the built-in API throttle.
 */
interface ApplicationThrottles {
	readonly api?: { readonly quota: ThrottleQuotaPolicy };
	readonly [name: string]: NamedThrottle | { readonly quota: ThrottleQuotaPolicy } | undefined;
}

const THROTTLE_NAME = /^[a-z][a-z0-9-]{0,47}$/;

/** Untyped callers can pass anything; read a setting without trusting the shape. */
function settingField(setting: unknown, key: string): unknown {
	return typeof setting === 'object' && setting !== null ? Reflect.get(setting, key) : undefined;
}

function isQuota(value: unknown): value is ThrottleQuotaPolicy {
	return typeof value === 'function';
}

function validateApiThrottle(setting: unknown): { readonly quota: ThrottleQuotaPolicy } {
	const quota = settingField(setting, 'quota');

	if (!isQuota(quota) || Object.keys(Object(setting)).length !== 1) {
		throw new TypeError(
			'The "api" throttle takes only a quota function; RATE_LIMIT_PER_MINUTE sets its base limit.',
		);
	}

	return Object.freeze({ quota });
}

function validateNamedThrottle(name: string, setting: unknown): NamedThrottle {
	if (!THROTTLE_NAME.test(name)) {
		throw new TypeError(
			`Invalid throttle name ${JSON.stringify(name)}: use up to 48 lowercase letters, digits and hyphens, starting with a letter.`,
		);
	}

	// The framework's own limit on registrations.
	if (name === 'register') {
		throw new TypeError(`The "${name}" throttle is built in and cannot be redefined.`);
	}

	const maxAttempts = settingField(setting, 'maxAttempts');

	const decaySeconds = settingField(setting, 'decaySeconds');

	if (
		typeof maxAttempts !== 'number' ||
		typeof decaySeconds !== 'number' ||
		!Number.isSafeInteger(maxAttempts) ||
		!Number.isSafeInteger(decaySeconds) ||
		maxAttempts < 1 ||
		decaySeconds < 1
	) {
		throw new TypeError(
			`Throttle "${name}" needs positive whole numbers for maxAttempts and decaySeconds.`,
		);
	}

	const fields = Object.keys(Object(setting));

	if (fields.some((field) => field !== 'maxAttempts' && field !== 'decaySeconds')) {
		throw new TypeError(`Throttle "${name}" takes only maxAttempts and decaySeconds.`);
	}

	assertThrottlePolicy({ maxAttempts, decaySeconds });

	return Object.freeze({ maxAttempts, decaySeconds });
}

/** Validate and freeze an application's `throttles` setting. */
function validateThrottles(throttles: ApplicationThrottles): ApplicationThrottles {
	if (typeof throttles !== 'object' || throttles === null || Array.isArray(throttles)) {
		throw new TypeError('"throttles" must be an object of limits.');
	}

	return Object.freeze(
		Object.fromEntries(
			Object.entries(throttles).map(([name, setting]) => [
				name,
				name === 'api' ? validateApiThrottle(setting) : validateNamedThrottle(name, setting),
			]),
		),
	);
}

/** Every named throttle stores under its own prefix, disjoint from the built-in ones. */
function routeThrottleKeyPrefix(name: string): string {
	return `route-throttle:${name}`;
}

export type {
	CredentialAdmission,
	ApplicationThrottles,
	ThrottleAdmission,
	ThrottleAttempt,
	ThrottleIdentityPolicy,
	ThrottlePolicy,
	ThrottleQuotaPolicy,
	ThrottleStore,
};
export {
	assertThrottlePolicy,
	attemptOrUnavailable,
	createCredentialAdmission,
	createThrottleAdmission,
	redisThrottleKey,
	resolveThrottleIdentity,
	routeThrottleKeyPrefix,
	throttleUnavailableResponse,
	validateThrottles,
};
