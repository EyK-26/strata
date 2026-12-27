import type { AuthUser } from '#core/auth/authContext';
import { establishedAuthReader } from '#core/auth/authReader';
import { hasVerifiedEmail } from '#core/auth/emailVerification';
import { RECORD_POLICY_ACTIONS, type RoutePolicy } from '#core/auth/policy';
import { resolveAbilityChecker } from '#core/contracts/serviceTokens';
import { createAuthorizeMiddleware } from '#core/http/authorizeMiddleware';
import { requestPrefersJson } from '#core/http/contentNegotiation';
import { createFlashMiddleware } from '#core/http/flashMiddleware';
import type { Middleware } from '#core/http/middleware';
import { createRequireAbilityMiddleware } from '#core/http/requireAbilityMiddleware';
import { createRequireAuthMiddleware } from '#core/http/requireAuthMiddleware';
import { createRequireGlobalAdminMiddleware } from '#core/http/requireGlobalAdminMiddleware';
import { createRequirePasswordConfirmMiddleware } from '#core/http/requirePasswordConfirmMiddleware';
import { createRequireVerifiedMiddleware } from '#core/http/requireVerifiedMiddleware';
import { createRequireWebAuthMiddleware } from '#core/http/requireWebAuthMiddleware';
import { withMiddleware } from '#core/http/routeMiddleware';
import { createValidateSignatureMiddleware } from '#core/http/signedUrl';

import { CORE_POLICY_GATE_TOKEN } from './config';
import type { AppDependencies } from './contracts';
import type { RouteTokens } from './httpPersistence';
import { readRouteEntry } from './ownedHttpRoute';
import type {
	BusinessRouteHandler,
	HttpPersistenceOptions,
	RouteEntry,
} from './persistenceContracts';
import type { RouteRequestPolicy } from './requestPolicy';
import type { HttpRouteContract } from './routeContract';

/**
 * What a signed-in user with no membership of the workspace is on a route: refused (`member`),
 * an account without a role (`account`) or a guest (`visitor`). The framework's account routes
 * are `identity`: they reach account data alone, with any credential.
 */
type RouteAudience = 'identity' | 'account' | 'member' | 'visitor';

type WebGuestHome = string | ((user: AuthUser) => string | Promise<string>);

/** `api`, `login`, `register` or an application's registered throttle name. */
type RouteThrottleName = 'api' | 'login' | 'register' | (string & {});

interface HttpRouteOptions<T extends Request = Request> {
	/** Choose HTML behavior for a browser route or JSON behavior for an API route. */
	readonly surface?: 'web' | 'api';
	/**
	 * Who may call the route. Without it anyone may, and a signed-in user with no membership of
	 * the workspace is served as a guest. `account` takes any signed-in account, `required` a
	 * member of the workspace, `verified` a member with a verified address.
	 */
	readonly auth?: 'guest' | 'account' | 'required' | 'verified';
	readonly home?: WebGuestHome;
	/**
	 * An account route: it needs no membership of the selected workspace and reaches only account
	 * data. Use it for sign-in, sign-out, recovery and other account operations.
	 */
	readonly identity?: boolean;
	/** Signature-authenticated integration. Selects tenant identity independently of HTTP host and credentials. */
	readonly verifiedTenant?: import('./persistenceContracts').VerifiedTenantResolver<T>;
	/** Required of every credential: session users need it from their role. */
	readonly ability?: string;
	/** Required of bearer and API tokens only; session users are limited by the policy alone. */
	readonly tokenAbility?: string;
	/** Admit opaque tokens for an account operation that needs identity alone. */
	readonly token?: 'identity';
	/** A policy check without a record: `viewAny`, `create` or an action of the application. */
	readonly policy?: RoutePolicy;
	readonly admin?: boolean;
	readonly signed?: boolean | readonly string[];
	readonly passwordConfirm?: boolean;
	/**
	 * A named throttle: the built-in `api` request limit or the credential throttles `login` and
	 * `register`, or one the
	 * application declares in the `throttles` of `defineApplication`.
	 */
	readonly throttle?: RouteThrottleName;
	readonly onThrottled?: BusinessRouteHandler<T>;
	readonly scim?: readonly Middleware[];
	/** Bypass cookie CSRF protection for an independently authenticated integration. */
	readonly csrf?: 'exempt';
	readonly request?: RouteRequestPolicy;
	readonly openApi?: HttpRouteContract;
	readonly middleware?: readonly Middleware[];
}

interface RouteServices {
	readonly dependencies: AppDependencies;
	readonly http?: HttpPersistenceOptions;
	readonly viewsEnabled: boolean;
	readonly emailVerificationRequired: boolean;
	readonly csrf: Middleware;
	readonly exempt: Middleware;
	/** Resolves a throttle name when the route is declared; an unknown name throws. */
	readonly throttle: (name: string) => Middleware;
}

const metadataKey = Symbol.for('@getstrata/http-route-policy');

function routePolicyCheck(policy: RoutePolicy): { resource: string; action: string } {
	const { resource, action } = policy;

	if (typeof resource !== 'string' || !resource || typeof action !== 'string' || !action) {
		throw new TypeError('Invalid route policy.');
	}

	if (RECORD_POLICY_ACTIONS.has(action)) {
		throw new TypeError(
			`Route policy action "${action}" needs a record: use "viewAny" for collections and declare "model" on the route for one record.`,
		);
	}

	return { resource, action };
}

/** A value recorded on a compiled route handler. */
function readRouteRecord(handler: unknown, key: symbol) {
	return typeof handler === 'function'
		? Object.getOwnPropertyDescriptor(handler, key)?.value
		: undefined;
}

function readHttpRoutePolicy(handler: unknown): readonly string[] | undefined {
	return readRouteRecord(handler, metadataKey);
}

const guestKey: unique symbol = Symbol('http.route.guest');

/** Where a guest route sends a visitor who is already signed in. */
type GuestRedirect = (user: AuthUser) => Promise<string>;

function recordHttpRoutePolicy<T extends Request>(
	handler: BusinessRouteHandler<T>,
	labels: readonly string[],
	guest?: GuestRedirect,
): void {
	Object.defineProperty(handler, metadataKey, { value: Object.freeze([...new Set(labels)]) });
	Object.defineProperty(handler, guestKey, { value: guest });
}

function guestRedirect(home: WebGuestHome, verification: boolean): GuestRedirect {
	return async (user) => {
		if (verification && !hasVerifiedEmail(user)) {
			return '/email/verify';
		}

		return typeof home === 'function' ? await home(user) : home;
	};
}

function compileHttpRoute<T extends Request>(
	services: RouteServices,
	handler: BusinessRouteHandler<T>,
	options: HttpRouteOptions<T>,
	owned: boolean,
	/** A policy decides for the record the route binds. */
	checksRecord: boolean,
) {
	const { dependencies, http, viewsEnabled, emailVerificationRequired } = services;

	const surface = options.surface ?? 'api';

	if (surface !== 'web' && surface !== 'api') {
		throw new Error(`Unknown route surface "${surface}".`);
	}

	if (options.csrf !== undefined && options.csrf !== 'exempt') {
		throw new TypeError('Invalid route CSRF policy.');
	}

	if (
		options.auth !== undefined &&
		!['guest', 'account', 'required', 'verified'].includes(options.auth)
	) {
		throw new TypeError('Invalid route authentication policy.');
	}

	if (
		options.throttle !== undefined &&
		(typeof options.throttle !== 'string' || !options.throttle.trim())
	) {
		throw new TypeError('Invalid route throttle.');
	}

	assertRouteAbilities(options, handler.name ? `handled by "${handler.name}"` : 'handler');

	const web = surface === 'web';

	const inherited = owned ? readHttpRoutePolicy(handler) : undefined;

	const stateless = !web && http?.features?.sessionEnabled === false;

	const exempt = inherited
		? inherited.includes('csrf-exempt')
		: options.csrf === 'exempt' || stateless;

	const labels = ['global', surface, exempt ? 'csrf-exempt' : 'csrf'];

	// `gate` answers from the request alone. `checks` may query, so they run with the work.
	const gate: Middleware[] = [];

	const checks: Middleware[] = [];

	const { passwordConfirmation, signatureSecret, intendedUrl, flash } = http ?? {};

	if (options.passwordConfirm && !passwordConfirmation) {
		throw new Error('Explicit password confirmation configuration is required.');
	}

	if (options.signed && !signatureSecret) {
		throw new Error('Signed routes need a signed URL key: set SIGNED_URL_SECRET.');
	}

	// `auth: 'account'` on a handler holds until a wrapper names a sign-in requirement of its own.
	const account =
		options.auth === 'account' || (options.auth === undefined && inherited?.includes('account'));

	// Only a member holds abilities from a role.
	if (account && options.ability !== undefined) {
		throw new TypeError('A route with auth "account" cannot require an ability of a member.');
	}

	const required =
		options.ability !== undefined ||
		options.tokenAbility !== undefined ||
		options.admin ||
		options.auth === 'account' ||
		options.auth === 'required' ||
		options.auth === 'verified';

	const verified = options.auth === 'verified';

	if (((web && required) || verified) && !intendedUrl) {
		throw new TypeError(
			'Explicit intended URL cookie configuration is required for web authentication.',
		);
	}

	if (web && viewsEnabled && !inherited?.includes('web')) {
		if (!flash) {
			throw new TypeError('Explicit flash configuration is required for web routes.');
		}

		gate.push(createFlashMiddleware(flash));
	}

	if (!inherited) {
		gate.push(exempt ? services.exempt : services.csrf);
	}

	if (options.token !== undefined && options.token !== 'identity') {
		throw new TypeError('Invalid opaque token policy.');
	}

	const tokenIdentity = options.token === 'identity' || inherited?.includes('token:identity');

	const scoped =
		options.ability !== undefined ||
		options.tokenAbility !== undefined ||
		inherited?.some((label) => /^(token-)?ability:/.test(label));

	if (tokenIdentity) {
		labels.push('token:identity');
	}

	const signedIn =
		required ||
		options.passwordConfirm ||
		inherited?.includes('authenticated') ||
		inherited?.includes('password-confirm');

	const audience: RouteAudience = account ? 'account' : signedIn ? 'member' : 'visitor';

	// A route that decides something from who is calling refuses a token it does not admit.
	// Composed again, it keeps refusing: the record check is known only to the first composition.
	const tokens: RouteTokens =
		tokenIdentity || scoped || options.scim || inherited?.includes('scim')
			? 'admit'
			: checksRecord ||
				  options.policy ||
				  audience !== 'visitor' ||
				  inherited?.includes('token:denied')
				? 'refuse'
				: 'ignore';

	if (tokens === 'refuse') {
		labels.push('token:denied');
	}

	// The persistence boundary redirects a signed-in visitor before anything in the route runs.
	const guest =
		options.auth === 'guest'
			? guestRedirect(options.home ?? '/', emailVerificationRequired)
			: owned
				? readRouteRecord(handler, guestKey)
				: undefined;

	if (options.auth === 'guest') {
		labels.push('guest');
	}

	if (required) {
		labels.push('authenticated');
		gate.push(
			web && intendedUrl
				? createRequireWebAuthMiddleware(establishedAuthReader, intendedUrl)
				: createRequireAuthMiddleware(establishedAuthReader),
		);
	}

	if (verified && intendedUrl) {
		labels.push('verified');
		gate.push(
			createRequireVerifiedMiddleware(
				establishedAuthReader,
				emailVerificationRequired,
				intendedUrl,
			),
		);
	}

	if (options.signed && signatureSecret) {
		labels.push('signed');
		gate.push(
			createValidateSignatureMiddleware({
				secret: signatureSecret,
				alternatePaths: Array.isArray(options.signed) ? options.signed : undefined,
				workspaceBound: http?.tenancy === 'rls',
			}),
		);
	}

	if (options.passwordConfirm && passwordConfirmation) {
		labels.push('password-confirm');
		gate.push(createRequirePasswordConfirmMiddleware(passwordConfirmation));
	}

	if (options.admin) {
		labels.push('admin');
		gate.push(createRequireGlobalAdminMiddleware(http?.authEvents));
	}

	if (options.ability !== undefined) {
		labels.push(`ability:${options.ability}`);
		const check = resolveAbilityChecker(dependencies.container);

		gate.push(createRequireAbilityMiddleware(check, viewsEnabled)(options.ability));
	}

	if (options.tokenAbility !== undefined) {
		labels.push(`token-ability:${options.tokenAbility}`);
		const check = resolveAbilityChecker(dependencies.container);

		gate.push(
			createRequireAbilityMiddleware(check, viewsEnabled)(options.tokenAbility, {
				tokensOnly: true,
			}),
		);
	}

	if (options.policy) {
		const { resource, action } = routePolicyCheck(options.policy);

		labels.push(`policy:${resource}.${action}`);
		checks.push(
			createAuthorizeMiddleware(
				dependencies.container.resolve(CORE_POLICY_GATE_TOKEN),
				establishedAuthReader,
				resource,
				action,
			),
		);
	}

	if (options.scim) {
		labels.push('scim');
	}

	if (options.identity) {
		labels.push('identity');
	}

	if (options.middleware) {
		checks.push(...options.middleware);
	}

	const checked = withMiddleware(...checks);

	// A route around another one asks both sets of questions before the work of either.
	const inner = owned ? readRouteEntry<T>(handler) : undefined;

	const work = checked(handler);

	let entry: RouteEntry<T> = inner
		? (request, open) => inner(request, (nested) => open(checked(nested)))
		: (_request, open) => open(work);

	const { throttle, onThrottled } = options;

	// `api` is the request limit, which the route counts once it knows the caller and workspace.
	if (throttle && throttle !== 'api') {
		// Built-in credential throttles are labelled by name; registered ones by `throttle:<name>`.
		labels.push(
			throttle === 'login' || throttle === 'register' ? throttle : `throttle:${throttle}`,
		);
		const limited = withMiddleware(services.throttle(throttle))(entry);

		entry = onThrottled
			? async (request, open) => {
					const result = await limited(request, open);

					return result.status === 429 && !requestPrefersJson(request) ? open(onThrottled) : result;
				}
			: limited;
	}

	if (inherited) {
		labels.push(
			...inherited.slice(3).filter((label) => label !== 'token:denied' && label !== 'account'),
		);
	}

	if (account) {
		labels.push('account');
	}

	return {
		entry: gate.length ? withMiddleware(...gate)(entry) : entry,
		labels,
		guest,
		audience,
		tokens,
	};
}

/** A blank or non-string ability is a boot error; `route` names it in the message. */
function assertRouteAbilities(
	options: { readonly ability?: unknown; readonly tokenAbility?: unknown },
	route: string,
): void {
	for (const key of ['ability', 'tokenAbility'] as const) {
		const value = options[key];

		if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
			throw new TypeError(`Route ${route}: ${key} must be a non-empty string.`);
		}
	}
}

export type {
	GuestRedirect,
	HttpRouteOptions,
	RouteAudience,
	RouteServices,
	RouteThrottleName,
	WebGuestHome,
};
export { compileHttpRoute, readHttpRoutePolicy, recordHttpRoutePolicy };
