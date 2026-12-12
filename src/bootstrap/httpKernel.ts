import type { AuthUser } from '@getstrata/core/auth/authContext';
import { type AuthReader, establishedAuthReader } from '@getstrata/core/auth/authReader';
import { hasVerifiedEmail } from '@getstrata/core/auth/emailVerification';
import type { Policy } from '@getstrata/core/auth/policy';
import { resolveAbilityChecker } from '@getstrata/core/contracts/serviceTokens';
import { createAuthorizeMiddleware } from '@getstrata/core/http/authorizeMiddleware';
import { createFlashMiddleware } from '@getstrata/core/http/flashMiddleware';
import { createLoginThrottleMiddleware } from '@getstrata/core/http/loginThrottleMiddleware';
import {
	assertMemoryThrottleStoreOptions,
	createMemoryThrottleStore,
} from '@getstrata/core/http/memoryThrottleMiddleware';
import type { Middleware, RouteHandler } from '@getstrata/core/http/middleware';
import { createRequireAbilityMiddleware } from '@getstrata/core/http/requireAbilityMiddleware';
import { createRequireAuthMiddleware } from '@getstrata/core/http/requireAuthMiddleware';
import { createRequireGlobalAdminMiddleware } from '@getstrata/core/http/requireGlobalAdminMiddleware';
import { createRequirePasswordConfirmMiddleware } from '@getstrata/core/http/requirePasswordConfirmMiddleware';
import { createRequireVerifiedMiddleware } from '@getstrata/core/http/requireVerifiedMiddleware';
import { createRequireWebAuthMiddleware } from '@getstrata/core/http/requireWebAuthMiddleware';
import { withMiddleware } from '@getstrata/core/http/routeMiddleware';
import {
	createScimThrottleMiddleware,
	type ScimThrottleOptions,
} from '@getstrata/core/http/scimThrottleMiddleware';
import type { RouteModelBindingPorts } from '@getstrata/core/http/securedRouteModelBinding';
import { createValidateSignatureMiddleware } from '@getstrata/core/http/signedUrl';
import {
	assertThrottlePolicy,
	type CredentialAdmission,
	createCredentialAdmission,
	createRedisThrottleStore,
	createThrottleAdmission,
	createThrottleMiddleware,
	type ThrottleAdmission,
	type ThrottleStore,
	throttleUnavailableResponse,
} from '@getstrata/core/http/throttleMiddleware';

import type { ComposedRouteHandler } from '#strata-http-route';
import {
	assertHttpHandler,
	identityModes,
	isThrottled,
	ownedHttpRoute,
	ownedPublicHttpRoute,
	scimMiddleware,
} from '#strata-http-route';

import {
	CORE_CONFIG_TOKEN,
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_THROTTLE_QUOTA_POLICY_TOKEN,
	REDIS_URL_CONFIG_KEY,
} from './config';
import type { AppDependencies } from './contracts';
import { createHttpPersistence, HTTP_PERSISTENCE_OPTIONS } from './httpPersistence';
import {
	createHttpResponseMiddleware,
	resolveHttpResponseSettings,
} from './httpResponseComposition';
import { enterModuleRoutes } from './moduleRouteMiddleware';
import type {
	BusinessRouteHandler,
	HttpPersistenceOptions,
	IdentityPolicyMode,
} from './persistenceContracts';
import { resolveLoginRateLimit, resolveRegisterRateLimit } from './rateLimit';

type MiddlewareGroupName = 'api' | 'authenticated' | 'web';

type WebGuestHome = string | ((user: AuthUser) => string | Promise<string>);

/** Custom throttles may expose a `dispose` method; only a callable one is owned. */
function isDisposable<T extends Middleware>(throttle: T): throttle is T & { dispose(): void } {
	return 'dispose' in throttle && typeof throttle.dispose === 'function';
}

class HttpKernel {
	private readonly ownedThrottles = new Set<{ dispose(): void }>();
	private disposed = false;
	private store: ThrottleStore | undefined;
	private apiAdmission: ThrottleAdmission | undefined;
	private credentialAdmission: CredentialAdmission | undefined;
	private readonly emailVerificationRequired: boolean;
	private readonly viewsEnabled: boolean;
	private readonly publicReadsEnabled: boolean;
	private readonly etagEnabled: boolean;
	private readonly httpOptions: HttpPersistenceOptions | undefined;
	private readonly responsePolicy: NonNullable<HttpPersistenceOptions['responsePolicy']>;
	private readonly configuredCsrfMiddleware: Middleware;
	private readonly responses: Readonly<Record<'json' | 'web', readonly Middleware[]>>;
	private readonly persistence: ReturnType<typeof createHttpPersistence> | undefined;
	constructor(private readonly dependencies: AppDependencies) {
		const http = dependencies.container.has(HTTP_PERSISTENCE_OPTIONS)
			? dependencies.container.resolve<HttpPersistenceOptions>(HTTP_PERSISTENCE_OPTIONS)
			: undefined;

		this.httpOptions = http;
		const settings = resolveHttpResponseSettings(dependencies, http);

		this.emailVerificationRequired = settings.emailVerificationRequired;
		this.viewsEnabled = settings.viewsEnabled;
		this.publicReadsEnabled = settings.publicReadsEnabled;
		this.etagEnabled = settings.etagEnabled;
		this.responsePolicy = settings.responsePolicy;
		this.configuredCsrfMiddleware = settings.configuredCsrfMiddleware;
		assertThrottlePolicy(settings.responsePolicy.loginRateLimit);
		this.responses = Object.freeze({
			json: Object.freeze(createHttpResponseMiddleware(dependencies, settings, 'json')),
			web: Object.freeze(createHttpResponseMiddleware(dependencies, settings, 'web')),
		});

		// A throttle misconfiguration fails here, at boot, not on the first API request.
		if (dependencies.container.has(CORE_CONFIG_TOKEN)) {
			assertThrottlePolicy({ maxAttempts: this.apiRateLimit(), decaySeconds: 60 });
			assertMemoryThrottleStoreOptions(this.responsePolicy.memoryThrottle);
		}

		this.persistence = dependencies.container.has(HTTP_PERSISTENCE_OPTIONS)
			? createHttpPersistence(
					dependencies.invoke,
					dependencies.container.resolve<HttpPersistenceOptions>(HTTP_PERSISTENCE_OPTIONS),
				)
			: undefined;

		if (dependencies.container.has(CORE_HTTP_CLEANUP_TOKEN)) {
			dependencies.container.resolve(CORE_HTTP_CLEANUP_TOKEN)(() => this.dispose());
		}
	}

	private requireFlashOptions() {
		const options = this.httpOptions?.flash;

		if (!options) {
			throw new TypeError('Explicit flash configuration is required for web routes.');
		}

		return options;
	}
	private requireIntendedOptions() {
		const options = this.httpOptions?.intendedUrl;

		if (!options) {
			throw new TypeError(
				'Explicit intended URL cookie configuration is required for web authentication.',
			);
		}

		return options;
	}
	routeModelBindingPorts(auth: Pick<AuthReader, 'resolve'>): RouteModelBindingPorts {
		const gate = this.dependencies.container.resolve(CORE_POLICY_GATE_TOKEN);

		const authorize = gate.authorize;

		return Object.freeze({
			auth,
			authorize: (...args: Parameters<RouteModelBindingPorts['authorize']>) =>
				authorize.call(gate, ...args),
			etagEnabled: this.etagEnabled,
		});
	}

	dispose(): void {
		this.disposed = true;
		const owned = [...this.ownedThrottles];

		this.ownedThrottles.clear();
		const errors: unknown[] = [];

		for (const throttle of owned.reverse()) {
			try {
				throttle.dispose();
			} catch (error) {
				errors.push(error);
			}
		}

		if (errors.length) {
			throw new AggregateError(errors, 'HTTP throttle cleanup failed.');
		}
	}

	scimThrottle(
		options: Pick<
			ScimThrottleOptions,
			'namespace' | 'resolveTenant' | 'maxAttempts' | 'decaySeconds'
		>,
	) {
		return this.ownThrottle(
			createScimThrottleMiddleware({ ...options, store: this.throttleStore() }),
		);
	}

	/** Own custom disposable throttle middleware until this application closes. */
	ownThrottle<T extends Middleware>(throttle: T): T {
		if (this.disposed) {
			if (isDisposable(throttle)) {
				throttle.dispose();
			}

			throw new Error('HTTP kernel is disposed.');
		}

		if (isDisposable(throttle)) {
			this.ownedThrottles.add(throttle);
		}

		return throttle;
	}

	/** The application's throttle store; a kernel outside an application owns its own. */
	private throttleStore(): ThrottleStore {
		if (this.disposed) {
			throw new Error('HTTP kernel is disposed.');
		}

		if (this.store) {
			return this.store;
		}

		const { container } = this.dependencies;

		const redisUrl = container.has(CORE_CONFIG_TOKEN)
			? (container.resolve(CORE_CONFIG_TOKEN).get<string>(REDIS_URL_CONFIG_KEY)?.trim() ?? '')
			: '';

		const create = () =>
			redisUrl
				? createRedisThrottleStore({ redisUrl })
				: createMemoryThrottleStore(this.responsePolicy.memoryThrottle);

		if (container.has(CORE_HTTP_THROTTLE_STORE_TOKEN)) {
			this.store = container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN).resolve(create);
		} else {
			this.store = create();
			this.ownedThrottles.add(this.store);
		}

		return this.store;
	}

	/**
	 * The API throttle a throttled route applies once per request; none for a kernel without
	 * configuration. A disposed kernel refuses instead of admitting.
	 */
	private admission(): ThrottleAdmission | null {
		const { container } = this.dependencies;

		if (!container.has(CORE_CONFIG_TOKEN)) {
			return null;
		}

		if (this.disposed) {
			return async () => throttleUnavailableResponse();
		}

		if (!this.apiAdmission) {
			let store: ThrottleStore;

			try {
				store = this.throttleStore();
			} catch {
				// Configuration was validated at construction; what remains is an application
				// that is closing, which refuses rather than admits.
				return async () => throttleUnavailableResponse();
			}

			const admit = createThrottleAdmission(store, {
				namespace: this.responsePolicy.namespace,
				maxAttempts: this.apiRateLimit(),
				decaySeconds: 60,
				overflow: true,
				quotaPolicy: container.has(CORE_THROTTLE_QUOTA_POLICY_TOKEN)
					? container.resolve(CORE_THROTTLE_QUOTA_POLICY_TOKEN)
					: undefined,
			});

			this.apiAdmission = async (request) =>
				this.disposed ? throttleUnavailableResponse() : await admit(request);
		}

		return this.apiAdmission;
	}

	async admitCredential(
		request: Request,
		account?: string | null,
	): Promise<Response | undefined> {
		if (this.disposed) {
			return throttleUnavailableResponse();
		}

		try {
			this.credentialAdmission ??= createCredentialAdmission(this.throttleStore(), {
				...(this.responsePolicy.loginRateLimit ?? resolveLoginRateLimit()),
				namespace: this.responsePolicy.namespace,
			});

			const refusal = await this.credentialAdmission(request, account);

			return this.disposed ? throttleUnavailableResponse() : refusal;
		} catch {
			return throttleUnavailableResponse();
		}
	}

	private apiRateLimit(): number {
		const maxAttempts = this.responsePolicy.rateLimitPerMinute ?? 120;

		return Number.isFinite(maxAttempts) ? maxAttempts : 120;
	}

	/** Wrap `handler` in `middleware`, carrying its identity, SCIM and throttle declarations. */
	private around<TRequest extends Request>(
		handler: BusinessRouteHandler<TRequest>,
		middleware: readonly Middleware[],
		format: 'json' | 'web',
	): ComposedRouteHandler<TRequest> {
		return this.composed(
			withMiddleware(...middleware)(handler),
			format,
			identityModes(handler),
			scimMiddleware(handler),
			isThrottled(handler),
		);
	}

	globalMiddleware(errorFormat: 'json' | 'web' = 'json'): Middleware[] {
		return [...this.responses[errorFormat]];
	}

	run<TRequest extends Request>(
		request: TRequest,
		handler: BusinessRouteHandler<TRequest>,
		format: 'json' | 'web' = 'json',
		identity?: readonly IdentityPolicyMode[],
		scim?: readonly Middleware[],
		throttled = false,
	): Promise<Response> {
		assertHttpHandler(handler);
		const execute = this.persistence;

		if (!execute) {
			throw new Error('Explicit HTTP persistence composition is required.');
		}

		const admit = (throttled ? this.admission() : null) ?? undefined;

		const outer = withMiddleware(...this.responses[format])((req: TRequest) =>
			withMiddleware(...(scim ?? []))((req: TRequest) =>
				execute(req, handler, identity, scim !== undefined, admit),
			)(req),
		);

		return Promise.resolve(outer(request));
	}

	composed<TRequest extends Request>(
		handler: BusinessRouteHandler<TRequest>,
		format: 'json' | 'web',
		identity = identityModes(handler),
		scim = scimMiddleware(handler),
		throttled = isThrottled(handler),
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		if (identity !== undefined && scim !== undefined) {
			throw new TypeError('SCIM and identity operation declarations cannot be combined.');
		}

		return ownedHttpRoute(
			handler,
			(request, work) => this.run(request, work, format, identity, scim, throttled),
			identity,
			scim,
			throttled,
		);
	}

	wrapIdentity<TRequest extends Request>(
		handler: BusinessRouteHandler<TRequest>,
		modes: readonly IdentityPolicyMode[] = ['identifier'],
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		if (scimMiddleware(handler) !== undefined) {
			throw new TypeError('SCIM and identity operation declarations cannot be combined.');
		}

		if (!Array.isArray(modes) || modes.some((mode) => mode !== 'identifier' && mode !== 'bypass')) {
			throw new TypeError('Invalid identity route policy modes.');
		}

		return this.composed(handler, 'web', Object.freeze([...modes]));
	}

	wrapPasswordConfirm<TRequest extends Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const options =
			this.dependencies.container.resolve<HttpPersistenceOptions>(
				HTTP_PERSISTENCE_OPTIONS,
			).passwordConfirmation;

		if (!options) {
			throw new Error('Explicit password confirmation configuration is required.');
		}

		return this.around(handler, [createRequirePasswordConfirmMiddleware(options)], 'json');
	}
	/** API route maps count each request once against the application throttle, as module routes do. */
	wrapRouteMap(
		routes: Record<string, unknown>,
		middleware: readonly Middleware[],
	): Record<string, unknown> {
		return enterModuleRoutes(routes, (callback) =>
			this.composed(
				withMiddleware(...middleware)(callback),
				'json',
				identityModes(callback),
				scimMiddleware(callback),
				true,
			),
		);
	}

	wrapScim<TRequest extends Request>(
		handler: BusinessRouteHandler<TRequest>,
		before: readonly Middleware[] = [],
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		if (identityModes(handler) !== undefined) {
			throw new TypeError('SCIM and identity operation declarations cannot be combined.');
		}

		return this.composed(handler, 'json', undefined, Object.freeze([...before]));
	}

	/** Public responses can use the full response policy without opening persistence. */
	runPublic<TRequest extends Request>(
		request: TRequest,
		handler: RouteHandler<TRequest>,
	): Promise<Response> {
		return Promise.resolve(withMiddleware(...this.responses.web)(handler)(request));
	}

	/** Public application documents still own response policy and observation. */
	wrapPublicDocument<TRequest extends Request = Request>(
		handler: RouteHandler<TRequest>,
	): RouteHandler<TRequest> {
		assertHttpHandler(handler);

		return ownedPublicHttpRoute(handler, (request, work) => this.runPublic(request, work));
	}

	group(name: MiddlewareGroupName): Middleware[] {
		const auth = establishedAuthReader;

		switch (name) {
			case 'authenticated':
				return [createRequireAuthMiddleware(auth)];
			case 'web':
				return this.viewsEnabled
					? [createFlashMiddleware(this.requireFlashOptions()), this.configuredCsrfMiddleware]
					: [];
			case 'api':
				return [this.configuredCsrfMiddleware];
			default:
				throw new Error(`Unknown middleware group "${name}".`);
		}
	}

	wrap<TRequest extends Request = Request>(
		groups: MiddlewareGroupName | MiddlewareGroupName[],
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const names = Array.isArray(groups) ? groups : [groups];

		const middleware = names.flatMap((name) => this.group(name));

		const wrapped = middleware.length === 0 ? handler : withMiddleware(...middleware)(handler);

		const api = names.includes('api');

		return this.composed(
			wrapped,
			api ? 'json' : 'web',
			identityModes(handler),
			scimMiddleware(handler),
			api || isThrottled(handler),
		);
	}

	wrapApi<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		return this.wrap(['api', 'authenticated'], handler);
	}

	wrapWeb<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		return this.wrap('web', handler);
	}

	/** Signed-in HTML users redirect to `home` instead of seeing guest pages. */
	wrapWebGuest<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
		home: WebGuestHome = '/',
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const auth = establishedAuthReader;

		const guest = this.wrapWeb<TRequest>(async (request, ports) => {
			const user = await auth.resolve(request);

			if (user) {
				if (this.emailVerificationRequired && !hasVerifiedEmail(user)) {
					return Response.redirect('/email/verify', 302);
				}

				const location = typeof home === 'function' ? await home(user) : home;

				return Response.redirect(location, 302);
			}

			return handler(request, ports);
		});

		return this.composed(
			guest,
			'web',
			identityModes(handler),
			scimMiddleware(handler),
			isThrottled(handler),
		);
	}

	wrapWebPublicRead<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
		options: { allowAnonymous?: boolean } = {},
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		if (options.allowAnonymous ?? this.publicReadsEnabled) {
			return this.wrapWeb(handler);
		}

		return this.wrapWebAuthenticated(handler);
	}

	wrapWebAuthenticated<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		return this.wrapWebAuth(handler, { verified: true });
	}

	/** Signed-in HTML without the email-verified gate (logout, verification notice). */
	wrapWebAuthenticatedAllowUnverified<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		return this.wrapWebAuth(handler, { verified: false });
	}

	wrapWebVerified<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		return this.wrapWebAuth(handler, { verified: true });
	}

	/** Requires a fresh signed password-confirmation cookie. */
	wrapWebPasswordConfirm<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const options =
			this.dependencies.container.resolve<HttpPersistenceOptions>(
				HTTP_PERSISTENCE_OPTIONS,
			).passwordConfirmation;

		if (!options) {
			throw new Error('Explicit password confirmation configuration is required.');
		}

		return this.wrapWebAuth(
			this.around(handler, [createRequirePasswordConfirmMiddleware(options)], 'web'),
			{
				verified: true,
			},
		);
	}

	wrapWebAbility<TRequest extends Request = Request>(
		ability: string,
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const auth = establishedAuthReader;

		const abilityChecker = resolveAbilityChecker(this.dependencies.container);

		const requireAbility = createRequireAbilityMiddleware(abilityChecker, this.viewsEnabled);

		const middleware = [
			createRequireWebAuthMiddleware(auth, this.requireIntendedOptions()),
			...this.verifiedMiddleware(),
			requireAbility(ability),
		];

		return this.wrapWeb(this.around(handler, [...middleware], 'web'));
	}

	wrapWebGlobalAdmin<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const auth = establishedAuthReader;

		const middleware = [
			createRequireWebAuthMiddleware(auth, this.requireIntendedOptions()),
			...this.verifiedMiddleware(),
			createRequireGlobalAdminMiddleware(),
		];

		return this.wrapWeb(this.around(handler, [...middleware], 'web'));
	}

	wrapAuthenticated<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		return this.wrap('authenticated', handler);
	}

	/** JSON routes that require a verified email. No-op when `FEATURE_EMAIL_VERIFICATION` is off. */
	wrapVerified<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const middleware = [...this.group('authenticated'), ...this.verifiedMiddleware()];

		return this.around(handler, [...middleware], 'json');
	}

	wrapPublicRead<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
		options: { allowAnonymous?: boolean } = {},
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		if (options.allowAnonymous ?? this.publicReadsEnabled) {
			return this.composed(handler, 'json');
		}

		return this.wrapAuthenticated(handler);
	}

	wrapGlobalAdmin<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const middleware = [...this.group('authenticated'), createRequireGlobalAdminMiddleware()];

		return this.around(handler, [...middleware], 'json');
	}

	wrapAbility<TRequest extends Request = Request>(
		ability: string,
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const abilityChecker = resolveAbilityChecker(this.dependencies.container);

		const requireAbility = createRequireAbilityMiddleware(abilityChecker, this.viewsEnabled);

		const middleware = [...this.group('authenticated'), requireAbility(ability)];

		return this.around(handler, [...middleware], 'json');
	}

	wrapPolicy<TRequest extends Request = Request>(
		resource: string,
		action: keyof Policy,
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const auth = establishedAuthReader;

		const gate = this.dependencies.container.resolve(CORE_POLICY_GATE_TOKEN);

		return this.around(handler, [createAuthorizeMiddleware(gate, auth, resource, action)], 'json');
	}

	wrapLogin<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		return this.wrapThrottle(
			'login',
			this.responsePolicy.loginRateLimit ?? resolveLoginRateLimit(),
			handler,
		);
	}

	wrapSigned<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const secret =
			this.dependencies.container.resolve<HttpPersistenceOptions>(
				HTTP_PERSISTENCE_OPTIONS,
			).signatureSecret;

		if (!secret) {
			throw new Error('Explicit signed URL configuration is required.');
		}

		return this.around(handler, [createValidateSignatureMiddleware({ secret })], 'json');
	}

	wrapRegister<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);

		return this.wrapThrottle(
			'register',
			this.responsePolicy.registerRateLimit ?? resolveRegisterRateLimit(),
			handler,
		);
	}

	private wrapWebAuth<TRequest extends Request = Request>(
		handler: BusinessRouteHandler<TRequest>,
		options: { verified: boolean },
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const auth = establishedAuthReader;

		const middleware = [
			createRequireWebAuthMiddleware(auth, this.requireIntendedOptions()),
			...(options.verified ? this.verifiedMiddleware() : []),
		];

		return this.wrapWeb(this.around(handler, [...middleware], 'web'));
	}

	private verifiedMiddleware(): Middleware[] {
		const auth = establishedAuthReader;

		return [
			createRequireVerifiedMiddleware(
				auth,
				this.emailVerificationRequired,
				this.requireIntendedOptions(),
			),
		];
	}

	private wrapThrottle<TRequest extends Request = Request>(
		scope: 'login' | 'register',
		rateLimit: { maxAttempts: number; decaySeconds: number },
		handler: BusinessRouteHandler<TRequest>,
	): ComposedRouteHandler<TRequest> {
		assertHttpHandler(handler);
		const policy = {
			store: this.throttleStore(),
			namespace: this.responsePolicy.namespace,
			maxAttempts: rateLimit.maxAttempts,
			decaySeconds: rateLimit.decaySeconds,
		};

		// Owned, so disposing the kernel stops these routes even while the store stays open.
		const throttle = this.ownThrottle(
			scope === 'login'
				? createLoginThrottleMiddleware(policy)
				: createThrottleMiddleware({ ...policy, keyPrefix: 'register-throttle:' }),
		);

		return this.around(handler, [throttle], 'json');
	}
}

function createHttpKernel(dependencies: AppDependencies): HttpKernel {
	return new HttpKernel(dependencies);
}

export type { MiddlewareGroupName, WebGuestHome };
export { createHttpKernel, HttpKernel };
