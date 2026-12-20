import type { AuthUser } from '@getstrata/core/auth/authContext';
import { establishedAuthReader } from '@getstrata/core/auth/authReader';
import { hasVerifiedEmail } from '@getstrata/core/auth/emailVerification';
import { isCheckedRoutePolicy, type RoutePolicy } from '@getstrata/core/auth/policy';
import { resolveAbilityChecker } from '@getstrata/core/contracts/serviceTokens';
import { createAuthorizeMiddleware } from '@getstrata/core/http/authorizeMiddleware';
import { requestPrefersJson } from '@getstrata/core/http/contentNegotiation';
import { createFlashMiddleware } from '@getstrata/core/http/flashMiddleware';
import type { Middleware } from '@getstrata/core/http/middleware';
import { createRequireAbilityMiddleware } from '@getstrata/core/http/requireAbilityMiddleware';
import { createRequireAuthMiddleware } from '@getstrata/core/http/requireAuthMiddleware';
import { createRequireGlobalAdminMiddleware } from '@getstrata/core/http/requireGlobalAdminMiddleware';
import { createRequirePasswordConfirmMiddleware } from '@getstrata/core/http/requirePasswordConfirmMiddleware';
import { createRequireVerifiedMiddleware } from '@getstrata/core/http/requireVerifiedMiddleware';
import { createRequireWebAuthMiddleware } from '@getstrata/core/http/requireWebAuthMiddleware';
import { withMiddleware } from '@getstrata/core/http/routeMiddleware';
import { createValidateSignatureMiddleware } from '@getstrata/core/http/signedUrl';

import { CORE_POLICY_GATE_TOKEN } from './config';
import type { AppDependencies } from './contracts';
import type { BusinessRouteHandler, HttpPersistenceOptions } from './persistenceContracts';
import type { RouteRequestPolicy } from './requestPolicy';
import type { HttpRouteContract } from './routeContract';

type WebGuestHome = string | ((user: AuthUser) => string | Promise<string>);

/** `login`, `register` or an application's registered throttle name. */
type RouteThrottleName = 'login' | 'register' | (string & {});

interface HttpRouteOptions<T extends Request = Request> {
	/** Choose HTML behavior for a browser route or JSON behavior for an API route. */
	readonly surface?: 'web' | 'api';
	/** Set the route's sign-in or verification requirement. Public reads follow the app setting. */
	readonly auth?: 'guest' | 'required' | 'verified' | 'public-read';
	readonly allowAnonymous?: boolean;
	readonly home?: WebGuestHome;
	/** Use account identity for a route that handles its own verification or credential proof. */
	readonly identity?: boolean;
	/** Signature-authenticated integration. Selects tenant identity independently of HTTP host and credentials. */
	readonly verifiedTenant?: import('./persistenceContracts').VerifiedTenantResolver<T>;
	readonly ability?: string;
	/** Admit opaque tokens for an account operation that needs identity alone. */
	readonly token?: 'identity';
	/** Permit account operations before joining the selected workspace. Requires identity. */
	readonly workspace?: 'account';
	/** A record-less policy check (`viewAny`, `create`, or an app action via `routePolicy`). */
	readonly policy?: RoutePolicy;
	readonly admin?: boolean;
	readonly signed?: boolean | readonly string[];
	readonly passwordConfirm?: boolean;
	/**
	 * A named throttle: the built-in credential throttles `login` and `register`, or one the
	 * application registered with `defineThrottles` under `CORE_HTTP_THROTTLES_TOKEN`.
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
	readonly publicReadsEnabled: boolean;
	readonly csrf: Middleware;
	readonly exempt: Middleware;
	/** Resolves a throttle name when the route is declared; an unknown name throws. */
	readonly throttle: (name: string) => Middleware;
}

const metadataKey = Symbol.for('@getstrata/http-route-policy');

/** Base actions that decide for one loaded record; a route has no record to pass. */
const RECORD_POLICY_ACTIONS = new Set(['view', 'update', 'delete']);

function routePolicyCheck(policy: RoutePolicy): { resource: string; action: string } {
	const { resource, action } = policy;

	if (typeof resource !== 'string' || !resource || typeof action !== 'string' || !action) {
		throw new TypeError('Invalid route policy.');
	}

	if (!isCheckedRoutePolicy(policy) && RECORD_POLICY_ACTIONS.has(action)) {
		throw new TypeError(
			`Route policy action "${action}" needs a record: use "viewAny" for collections and securedBindRouteModel for one record.`,
		);
	}

	return { resource, action };
}

function readHttpRoutePolicy(handler: unknown): readonly string[] | undefined {
	return typeof handler === 'function'
		? Object.getOwnPropertyDescriptor(handler, metadataKey)?.value
		: undefined;
}

function recordHttpRoutePolicy<T extends Request>(
	handler: BusinessRouteHandler<T>,
	labels: readonly string[],
): void {
	Object.defineProperty(handler, metadataKey, { value: Object.freeze([...new Set(labels)]) });
}

function guestOnly(home: WebGuestHome, verification: boolean): Middleware {
	return async (request, next) => {
		const user = await establishedAuthReader.resolve(request);

		if (!user) {
			return next();
		}

		if (verification && !hasVerifiedEmail(user)) {
			return Response.redirect('/email/verify', 302);
		}

		const location = typeof home === 'function' ? await home(user) : home;

		return Response.redirect(location, 302);
	};
}

function compileHttpRoute<T extends Request>(
	services: RouteServices,
	handler: BusinessRouteHandler<T>,
	options: HttpRouteOptions<T>,
	owned: boolean,
) {
	const { dependencies, http, viewsEnabled, emailVerificationRequired, publicReadsEnabled } =
		services;

	const surface = options.surface ?? 'api';

	if (surface !== 'web' && surface !== 'api') {
		throw new Error(`Unknown route surface "${surface}".`);
	}

	if (options.csrf !== undefined && options.csrf !== 'exempt') {
		throw new TypeError('Invalid route CSRF policy.');
	}

	if (
		options.auth !== undefined &&
		!['guest', 'required', 'verified', 'public-read'].includes(options.auth)
	) {
		throw new TypeError('Invalid route authentication policy.');
	}

	if (
		options.throttle !== undefined &&
		(typeof options.throttle !== 'string' || !options.throttle.trim())
	) {
		throw new TypeError('Invalid route throttle.');
	}

	const web = surface === 'web';

	const inherited = owned ? readHttpRoutePolicy(handler) : undefined;

	const stateless = !web && http?.features?.sessionEnabled === false;

	const exempt = inherited
		? inherited.includes('csrf-exempt')
		: options.csrf === 'exempt' || stateless;

	const labels = ['global', surface, exempt ? 'csrf-exempt' : 'csrf'];

	const chain: Middleware[] = [];

	const { passwordConfirmation, signatureSecret, intendedUrl, flash } = http ?? {};

	if (options.passwordConfirm && !passwordConfirmation) {
		throw new Error('Explicit password confirmation configuration is required.');
	}

	if (options.signed && !signatureSecret) {
		throw new Error('Signed routes need a signed URL key: set SIGNED_URL_SECRET.');
	}

	const publicRead =
		options.auth === 'public-read' && (options.allowAnonymous ?? publicReadsEnabled);

	const required =
		options.ability !== undefined ||
		options.admin ||
		options.auth === 'required' ||
		options.auth === 'verified' ||
		(options.auth === 'public-read' && !publicRead);

	const verified =
		options.auth === 'verified' || (web && options.auth === 'public-read' && !publicRead);

	if (((web && required) || verified) && !intendedUrl) {
		throw new TypeError(
			'Explicit intended URL cookie configuration is required for web authentication.',
		);
	}

	if (web && viewsEnabled && !inherited?.includes('web')) {
		if (!flash) {
			throw new TypeError('Explicit flash configuration is required for web routes.');
		}

		chain.push(createFlashMiddleware(flash));
	}

	if (!inherited) {
		chain.push(exempt ? services.exempt : services.csrf);
	}

	if (options.token !== undefined && options.token !== 'identity') {
		throw new TypeError('Invalid opaque token policy.');
	}

	const tokenIdentity = options.token === 'identity' || inherited?.includes('token:identity');

	const scoped =
		options.ability !== undefined || inherited?.some((label) => label.startsWith('ability:'));

	if (tokenIdentity) {
		labels.push('token:identity');
	}

	if (!tokenIdentity && !scoped && !options.scim && !inherited?.includes('scim')) {
		labels.push('token:denied');
	}

	if (options.auth === 'guest') {
		labels.push('guest');
		chain.push(guestOnly(options.home ?? '/', emailVerificationRequired));
	}

	if (required) {
		labels.push('authenticated');
		chain.push(
			web && intendedUrl
				? createRequireWebAuthMiddleware(establishedAuthReader, intendedUrl)
				: createRequireAuthMiddleware(establishedAuthReader),
		);
	}

	if (verified && intendedUrl) {
		labels.push('verified');
		chain.push(
			createRequireVerifiedMiddleware(
				establishedAuthReader,
				emailVerificationRequired,
				intendedUrl,
			),
		);
	}

	if (options.signed && signatureSecret) {
		labels.push('signed');
		chain.push(
			createValidateSignatureMiddleware({
				secret: signatureSecret,
				alternatePaths: Array.isArray(options.signed) ? options.signed : undefined,
			}),
		);
	}

	if (options.passwordConfirm && passwordConfirmation) {
		labels.push('password-confirm');
		chain.push(createRequirePasswordConfirmMiddleware(passwordConfirmation));
	}

	if (options.admin) {
		labels.push('admin');
		chain.push(createRequireGlobalAdminMiddleware(http?.authEvents));
	}

	if (options.ability !== undefined) {
		labels.push(`ability:${options.ability}`);
		const check = resolveAbilityChecker(dependencies.container);

		chain.push(createRequireAbilityMiddleware(check, viewsEnabled)(options.ability));
	}

	if (options.policy) {
		const { resource, action } = routePolicyCheck(options.policy);

		labels.push(`policy:${resource}.${action}`);
		chain.push(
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

	if (options.workspace === 'account') {
		labels.push('workspace:account');
	}

	const { throttle, onThrottled } = options;

	if (throttle) {
		// Built-in credential throttles are labelled by name; registered ones by `throttle:<name>`.
		labels.push(
			throttle === 'login' || throttle === 'register' ? throttle : `throttle:${throttle}`,
		);
		const limited = withMiddleware(services.throttle(throttle))(handler);

		handler = onThrottled
			? async (request, ports) => {
					const result = await limited(request, ports);

					return result.status === 429 && !requestPrefersJson(request)
						? onThrottled(request, ports)
						: result;
				}
			: limited;
	}

	if (inherited) {
		labels.push(...inherited.slice(3).filter((label) => label !== 'token:denied'));
	}

	if (options.middleware) {
		chain.push(...options.middleware);
	}

	return { chain, handler: chain.length ? withMiddleware(...chain)(handler) : handler, labels };
}

export type { HttpRouteOptions, RouteServices, RouteThrottleName, WebGuestHome };
export { compileHttpRoute, readHttpRoutePolicy, recordHttpRoutePolicy };
