import type { AuthUser } from '#core/auth/authContext';
import { establishedAuthReader } from '#core/auth/authReader';
import { hasVerifiedEmail } from '#core/auth/emailVerification';
import { RECORD_POLICY_ACTIONS, type RoutePolicy } from '#core/auth/policy';
import { resolveAbilityChecker } from '#core/contracts/serviceTokens';
import { createAuthorizeMiddleware } from '#core/http/authorizeMiddleware';
import type { createCsrfCheck } from '#core/http/csrfProtection';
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

/** `api`, `register` or an application's registered throttle name. */
type RouteThrottleName = 'api' | 'register' | (string & {});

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
	 * A named throttle: the built-in `api` request limit or `register` limit, or one the
	 * application declares in the `throttles` of `defineApplication`.
	 */
	readonly throttle?: RouteThrottleName;
	/**
	 * What a browser is shown, with status 429, when the limit of an `identity` route refuses it.
	 * The renderer runs without a workspace.
	 */
	readonly onThrottled?: BusinessRouteHandler<T>;
	readonly scim?: readonly Middleware[];
	/** Bypass cookie CSRF protection for an independently authenticated integration. */
	readonly csrf?: 'exempt';
	readonly request?: RouteRequestPolicy;
	readonly openApi?: HttpRouteContract;
	readonly middleware?: readonly Middleware[];
}

type FormCheck = ReturnType<typeof createCsrfCheck>;

interface RouteServices {
	readonly dependencies: AppDependencies;
	readonly http?: HttpPersistenceOptions;
	readonly viewsEnabled: boolean;
	readonly emailVerificationRequired: boolean;
	readonly csrf: FormCheck;
	readonly exempt: FormCheck;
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

function readHttpRoutePolicy(handler: unknown): readonly string[] | undefined {
	return typeof handler === 'function'
		? Object.getOwnPropertyDescriptor(handler, metadataKey)?.value
		: undefined;
}

/** Where a guest route sends a visitor who is already signed in. */
type GuestRedirect = (user: AuthUser) => Promise<string>;

function recordHttpRoutePolicy<T extends Request>(
	handler: BusinessRouteHandler<T>,
	labels: readonly string[],
): void {
	Object.defineProperty(handler, metadataKey, { value: Object.freeze([...new Set(labels)]) });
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

	const stateless = !web && http?.features?.sessionEnabled === false;

	const exempt = options.csrf === 'exempt' || stateless;

	const labels = ['global', surface, exempt ? 'csrf-exempt' : 'csrf'];

	// `gate` and `abilities` answer before the work transaction. `checks` may query, so they run
	// with the work.
	const gate: Middleware[] = [];

	const abilities: Middleware[] = [];

	const checks: Middleware[] = [];

	const { passwordConfirmation, signatureSecret, intendedUrl, flash } = http ?? {};

	if (options.passwordConfirm && !passwordConfirmation) {
		throw new Error('Explicit password confirmation configuration is required.');
	}

	if (options.signed && !signatureSecret) {
		throw new Error('Signed routes need a signed URL key: set SIGNED_URL_SECRET.');
	}

	const account = options.auth === 'account';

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

	if (web && viewsEnabled) {
		if (!flash) {
			throw new TypeError('Explicit flash configuration is required for web routes.');
		}

		gate.push(createFlashMiddleware(flash));
	}

	if (options.token !== undefined && options.token !== 'identity') {
		throw new TypeError('Invalid opaque token policy.');
	}

	const tokenIdentity = options.token === 'identity';

	const scoped = options.ability !== undefined || options.tokenAbility !== undefined;

	if (tokenIdentity) {
		labels.push('token:identity');
	}

	const signedIn = required || options.passwordConfirm;

	const audience: RouteAudience = account ? 'account' : signedIn ? 'member' : 'visitor';

	// A route that decides something from who is calling refuses a token it does not admit.
	const tokens: RouteTokens =
		tokenIdentity || scoped || options.scim
			? 'admit'
			: checksRecord || options.policy || audience !== 'visitor'
				? 'refuse'
				: 'ignore';

	if (tokens === 'refuse') {
		labels.push('token:denied');
	}

	// The persistence boundary redirects a signed-in visitor before anything in the route runs.
	const guest =
		options.auth === 'guest'
			? guestRedirect(options.home ?? '/', emailVerificationRequired)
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

		abilities.push(createRequireAbilityMiddleware(check, viewsEnabled)(options.ability));
	}

	if (options.tokenAbility !== undefined) {
		labels.push(`token-ability:${options.tokenAbility}`);
		const check = resolveAbilityChecker(dependencies.container);

		abilities.push(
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

	const work = checked(handler);

	const entry: RouteEntry<T> = (_request, open) => open(work);

	const { onThrottled } = options;

	if (account) {
		labels.push('account');
	}

	const behind = (middleware: readonly Middleware[], inner: RouteEntry<T>) =>
		middleware.length ? withMiddleware(...middleware)(inner) : inner;

	return {
		// Runs ahead of the route's limit, so a request it refuses is not counted.
		formCheck: exempt ? services.exempt : services.csrf,
		entry: behind([...gate, ...abilities], entry),
		// Shown to a browser the limit refuses; no ability, policy or route middleware runs for it.
		refusedPage: onThrottled && behind(gate, (_request, open) => open(onThrottled)),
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
	FormCheck,
	GuestRedirect,
	HttpRouteOptions,
	RouteAudience,
	RouteServices,
	RouteThrottleName,
	WebGuestHome,
};
export { compileHttpRoute, readHttpRoutePolicy, recordHttpRoutePolicy };
