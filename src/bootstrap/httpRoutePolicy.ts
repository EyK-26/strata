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
import type { RouteRecord, RouteRequestPolicy } from '#core/openapi/registeredRoute';

import { CORE_POLICY_GATE_TOKEN } from './config';
import type { AppDependencies } from './contracts';
import type {
	BusinessRouteHandler,
	HttpPersistenceOptions,
	RouteEntry,
} from './persistenceContracts';
import type { HttpRouteContract } from './routeContract';
import { isSignedOption } from './routeValues';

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

/** Where a guest route sends a visitor who is already signed in. */
type GuestRedirect = (user: AuthUser) => Promise<string>;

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

	const route = handler.name ? `handled by "${handler.name}"` : 'handler';

	assertRouteAbilities(options, route);

	assertRouteFlags(options, route);

	const web = surface === 'web';

	const stateless = !web && http?.features?.sessionEnabled === false;

	const exempt = options.csrf === 'exempt' || stateless;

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

	const signedIn = required || options.passwordConfirm;

	const audience: RouteRecord['audience'] = account ? 'account' : signedIn ? 'member' : 'visitor';

	// A route that decides something from who is calling refuses a token it does not admit.
	const tokens: RouteRecord['tokens'] =
		tokenIdentity || scoped || options.scim
			? 'admit'
			: checksRecord || options.policy || audience !== 'visitor'
				? 'refuse'
				: 'ignore';

	// The persistence boundary redirects a signed-in visitor before anything in the route runs.
	const guest =
		options.auth === 'guest'
			? guestRedirect(options.home ?? '/', emailVerificationRequired)
			: undefined;

	if (required) {
		gate.push(
			web && intendedUrl
				? createRequireWebAuthMiddleware(establishedAuthReader, intendedUrl)
				: createRequireAuthMiddleware(establishedAuthReader),
		);
	}

	if (verified && intendedUrl) {
		gate.push(
			createRequireVerifiedMiddleware(
				establishedAuthReader,
				emailVerificationRequired,
				intendedUrl,
			),
		);
	}

	if (options.signed && signatureSecret) {
		gate.push(
			createValidateSignatureMiddleware({
				secret: signatureSecret,
				alternatePaths: Array.isArray(options.signed) ? options.signed : undefined,
				workspaceBound: http?.tenancy === 'rls',
			}),
		);
	}

	if (options.passwordConfirm && passwordConfirmation) {
		gate.push(createRequirePasswordConfirmMiddleware(passwordConfirmation));
	}

	if (options.admin) {
		gate.push(createRequireGlobalAdminMiddleware(http?.authEvents));
	}

	if (options.ability !== undefined) {
		const check = resolveAbilityChecker(dependencies.container);

		abilities.push(createRequireAbilityMiddleware(check, viewsEnabled)(options.ability));
	}

	if (options.tokenAbility !== undefined) {
		const check = resolveAbilityChecker(dependencies.container);

		abilities.push(
			createRequireAbilityMiddleware(check, viewsEnabled)(options.tokenAbility, {
				tokensOnly: true,
			}),
		);
	}

	const policy = options.policy && Object.freeze(routePolicyCheck(options.policy));

	if (policy) {
		const { resource, action } = policy;

		checks.push(
			createAuthorizeMiddleware(
				dependencies.container.resolve(CORE_POLICY_GATE_TOKEN),
				establishedAuthReader,
				resource,
				action,
			),
		);
	}

	if (options.middleware) {
		checks.push(...options.middleware);
	}

	const checked = withMiddleware(...checks);

	const work = checked(handler);

	const entry: RouteEntry<T> = (_request, open) => open(work);

	const { onThrottled } = options;

	const behind = (middleware: readonly Middleware[], inner: RouteEntry<T>) =>
		middleware.length ? withMiddleware(...middleware)(inner) : inner;

	const record = Object.freeze({
		surface,
		audience: options.identity ? 'identity' : options.scim ? 'scim' : audience,
		auth: options.auth ?? (required ? 'required' : 'none'),
		csrf: !exempt,
		tokens: tokenIdentity ? 'identity' : tokens,
		passwordConfirm: Boolean(options.passwordConfirm),
		admin: Boolean(options.admin),
		ability: options.ability,
		tokenAbility: options.tokenAbility,
		policy,
		signed: options.signed
			? Object.freeze(Array.isArray(options.signed) ? [...options.signed] : [])
			: false,
	} satisfies Partial<RouteRecord>);

	return {
		record,
		// Runs ahead of the route's limit, so a request it refuses is not counted.
		formCheck: exempt ? services.exempt : services.csrf,
		entry: behind([...gate, ...abilities], entry),
		// Shown to a browser the limit refuses; no ability, policy or route middleware runs for it.
		refusedPage: onThrottled && behind(gate, (_request, open) => open(onThrottled)),
		guest,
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

/** A switch of another type would be read as on or off by its truthiness. */
function assertRouteFlags(
	options: Pick<HttpRouteOptions, 'admin' | 'passwordConfirm' | 'signed' | 'auth' | 'ability'> & {
		readonly tokenAbility?: unknown;
	},
	route: string,
): void {
	for (const key of ['admin', 'passwordConfirm'] as const) {
		if (options[key] !== undefined && typeof options[key] !== 'boolean') {
			throw new TypeError(`Route ${route}: ${key} must be a boolean.`);
		}
	}

	if (options.signed !== undefined && !isSignedOption(options.signed)) {
		throw new TypeError(`Route ${route}: signed must be a boolean or a list of paths.`);
	}

	const restricted =
		options.admin || options.ability !== undefined || options.tokenAbility !== undefined;

	if (options.auth === 'guest' && restricted) {
		throw new TypeError(
			`Route ${route}: a guest route cannot require an administrator or an ability.`,
		);
	}
}

export type {
	FormCheck,
	GuestRedirect,
	HttpRouteOptions,
	RouteServices,
	RouteThrottleName,
	WebGuestHome,
};
export { compileHttpRoute };
