import type { AuthReader } from '#core/auth/authReader';
import type { AppRouteDeclarations, AppRouteMap } from '#core/contracts/di';
import type { TransactionSession } from '#core/database/session';
import { createLoginAdmission } from '#core/http/loginThrottleMiddleware';
import {
	assertMemoryThrottleStoreOptions,
	createMemoryThrottleStore,
} from '#core/http/memoryThrottleMiddleware';
import type { Middleware, RouteHandler } from '#core/http/middleware';
import { selectThrottleStore } from '#core/http/redisThrottleStore';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import type { RouteRequest } from '#core/http/route';
import { withMiddleware } from '#core/http/routeMiddleware';
import {
	createScimThrottleMiddleware,
	type ScimThrottleOptions,
} from '#core/http/scimThrottleMiddleware';
import {
	checksModelPrecondition,
	prepareModelAuthorization,
	type RouteModelAuthorization,
	type RouteModelBindingPorts,
	securedBindRouteModel,
	securedBindRouteModelByKey,
} from '#core/http/securedRouteModelBinding';
import {
	admissionMiddleware,
	type ApplicationThrottles,
	assertThrottlePolicy,
	createCredentialAdmission,
	createThrottleAdmission,
	createThrottleMiddleware,
	type CredentialAdmission,
	routeThrottleKeyPrefix,
	type ThrottleAdmission,
	type ThrottleStore,
	throttleUnavailableResponse,
	validateThrottles,
} from '#core/http/throttleMiddleware';

import {
	APPLICATION_SETTINGS,
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_POLICY_GATE_TOKEN,
} from './config';
import type { AppDependencies } from './contracts';
import { createHttpPersistence, HTTP_PERSISTENCE_OPTIONS } from './httpPersistence';
import {
	createHttpResponseMiddleware,
	resolveHttpResponseSettings,
} from './httpResponseComposition';
import {
	compileHttpRoute,
	type HttpRouteOptions,
	readHttpRoutePolicy,
	recordHttpRoutePolicy,
	type RouteServices,
} from './httpRoutePolicy';
import { enterModuleRoutes } from './moduleRouteMiddleware';
import type { ComposedRouteHandler } from './ownedHttpRoute';
import {
	assertHttpHandler,
	businessPorts,
	identityModes,
	isThrottled,
	ownedHttpRoute,
	ownedPublicHttpRoute,
	scimMiddleware,
	verifiedTenantResolver,
} from './ownedHttpRoute';
import type {
	BusinessRequestPorts,
	BusinessRouteHandler,
	HttpPersistenceOptions,
	RecordPolicyContext,
	RouteEntry,
} from './persistenceContracts';
import { resolveLoginRateLimit, resolveRegisterRateLimit } from './rateLimit';
import { withRouteRequestPolicy } from './requestPolicy';
import { recordModelRouteContract, recordRouteContract } from './routeContract';

/** How the application's throttle store is opened: in Redis when the settings name one. */
export function throttleStoreFactory(
	container: AppDependencies['container'],
	memory: Parameters<typeof createMemoryThrottleStore>[0],
): () => ThrottleStore {
	const redisUrl = container.has(APPLICATION_SETTINGS)
		? container.resolve(APPLICATION_SETTINGS).redisUrl.trim()
		: '';

	return () => selectThrottleStore({ redisUrl }, () => createMemoryThrottleStore(memory)).store;
}

/** Custom throttles may expose a `dispose` method; only a callable one is owned. */
function isDisposable<T extends Middleware>(throttle: T): throttle is T & { dispose(): void } {
	return 'dispose' in throttle && typeof throttle.dispose === 'function';
}

type Lookup<Key, Model> = (
	key: Key,
	request: RouteRequest<Record<string, string>>,
	ports: BusinessRequestPorts,
) => Promise<Model | null | undefined>;

type RecordAction<Params extends Record<string, string>, Model> = (
	request: RouteRequest<Params>,
	model: Model,
	ports: BusinessRequestPorts,
) => Response | Promise<Response>;

class HttpKernel {
	private readonly ownedThrottles = new Set<{ dispose(): void }>();
	private disposed = false;
	private readonly routeServices: RouteServices;
	private readonly handlers = new WeakSet<object>();
	private store: ThrottleStore | undefined;
	private apiAdmission: ThrottleAdmission | undefined;
	private credentialAdmission: CredentialAdmission | undefined;
	private throttleSettings: ApplicationThrottles | undefined;
	private readonly etagEnabled: boolean;
	private readonly responsePolicy: NonNullable<HttpPersistenceOptions['responsePolicy']>;
	private readonly responses: Readonly<Record<'json' | 'web', readonly Middleware[]>>;
	private readonly persistence: ReturnType<typeof createHttpPersistence> | undefined;
	private readonly beforeAuthentication: Middleware | undefined;
	constructor(private readonly dependencies: AppDependencies) {
		const http = dependencies.container.has(HTTP_PERSISTENCE_OPTIONS)
			? dependencies.container.resolve<HttpPersistenceOptions>(HTTP_PERSISTENCE_OPTIONS)
			: undefined;

		const settings = resolveHttpResponseSettings(dependencies, http);

		const beforeAuthentication = http?.extensions?.beforeAuthentication;

		if (beforeAuthentication) {
			this.beforeAuthentication = async ({ headers, method, url, signal }, next) => {
				await beforeAuthentication({
					method,
					url,
					signal,
					headers: Object.freeze({
						get: headers.get.bind(headers),
						has: headers.has.bind(headers),
					}),
				});
				signal.throwIfAborted();

				return next();
			};
		}

		this.etagEnabled = settings.etagEnabled;
		this.responsePolicy = settings.responsePolicy;
		this.routeServices = {
			dependencies,
			http,
			viewsEnabled: settings.viewsEnabled,
			emailVerificationRequired: settings.emailVerificationRequired,
			csrf: settings.configuredCsrfMiddleware,
			exempt: settings.exemptCsrfMiddleware,
			throttle: (name) => this.routeThrottle(name),
		};
		assertThrottlePolicy(settings.responsePolicy.loginRateLimit);
		this.responses = Object.freeze({
			json: Object.freeze(createHttpResponseMiddleware(dependencies, settings, 'json')),
			web: Object.freeze(createHttpResponseMiddleware(dependencies, settings, 'web')),
		});

		// A throttle misconfiguration fails here, at boot, not on the first API request.
		if (dependencies.container.has(APPLICATION_SETTINGS)) {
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

	routeModelBindingPorts(
		auth: Pick<AuthReader, 'resolve'>,
		context?: RecordPolicyContext,
	): RouteModelBindingPorts {
		const gate = this.dependencies.container.resolve(CORE_POLICY_GATE_TOKEN);

		const authorize = gate.authorizeRecord;

		return Object.freeze({
			auth,
			authorize: (...args: Parameters<RouteModelBindingPorts['authorize']>) =>
				authorize.call(gate, ...args, context),
			etagEnabled: this.etagEnabled,
		});
	}

	/** Declare a record route. Model lookup, policy and the controller receive the same request scope. */
	bindModel<
		const Param extends string,
		Model extends object,
		Params extends Record<Param, string> & Record<string, string> = Record<Param, string>,
	>(
		param: Param,
		resolve: Lookup<number, Model>,
		authorization: RouteModelAuthorization,
		handler: RecordAction<Params, Model>,
		options?: HttpRouteOptions<RouteRequest<NoInfer<Params>>>,
	): ComposedRouteHandler<RouteRequest<Params>> {
		return this.bindRecord(param, { id: resolve }, authorization, handler, options);
	}
	/** Bind a non-empty string key without converting slugs or UUIDs to numbers. */
	bindModelByKey<
		const Param extends string,
		Model extends object,
		Params extends Record<Param, string> & Record<string, string> = Record<Param, string>,
	>(
		param: Param,
		resolve: Lookup<string, Model>,
		authorization: RouteModelAuthorization,
		handler: RecordAction<Params, Model>,
		options?: HttpRouteOptions<RouteRequest<NoInfer<Params>>>,
	): ComposedRouteHandler<RouteRequest<Params>> {
		return this.bindRecord(param, { key: resolve }, authorization, handler, options);
	}
	private bindRecord<
		const Param extends string,
		Model extends object,
		Params extends Record<Param, string> & Record<string, string> = Record<Param, string>,
	>(
		param: Param,
		resolve: { id: Lookup<number, Model> } | { key: Lookup<string, Model> },
		authorization: RouteModelAuthorization,
		handler: RecordAction<Params, Model>,
		options?: HttpRouteOptions<RouteRequest<NoInfer<Params>>>,
	): ComposedRouteHandler<RouteRequest<Params>> {
		const policy = prepareModelAuthorization(authorization);

		const bind = (request: RouteRequest<Params>, ports: BusinessRequestPorts) => {
			const actionPorts = (database?: TransactionSession) =>
				database && database !== ports.database ? businessPorts({ ...ports, database }) : ports;

			const bound = (req: RouteRequest<Params>, model: Model, database?: TransactionSession) =>
				handler(req, model, actionPorts(database));

			const binding = {
				...this.routeModelBindingPorts(ports.auth, { database: ports.database }),
				etagEnabled: conditional,
			};

			const run =
				'key' in resolve
					? securedBindRouteModelByKey<Params, Model | null | undefined, Param>(
							param,
							(key, req, database) => resolve.key(key, req, actionPorts(database)),
							policy,
							bound,
							binding,
						)
					: securedBindRouteModel<Params, Model | null | undefined, Param>(
							param,
							(id, req, database) => resolve.id(id, req, actionPorts(database)),
							policy,
							bound,
							binding,
						);

			return run(request);
		};

		const conditional = this.etagEnabled && policy.precondition !== false;

		const bindRequest: BusinessRouteHandler<RouteRequest<Params>> = (request, ports) => {
			const database = ports.database;

			if (
				conditional &&
				checksModelPrecondition(request.method) &&
				(request.headers.has('if-match') || request.headers.has('if-none-match')) &&
				!('requestRollback' in database)
			) {
				// Run the lookup, authorization and action together so the bound model and
				// any aliases the handler resolves use the transaction that owns the lock.
				return database.transaction((selected) =>
					bind(request, businessPorts({ ...ports, database: selected })),
				);
			}

			return bind(request, ports);
		};

		const route = this.composeRoute(bindRequest, options ?? {}, !('open' in policy));

		return recordModelRouteContract(route, {
			parameter: param,
			...('key' in resolve ? { keyType: 'string' as const } : {}),
			action: policy.action,
			...('open' in policy ? { open: true as const } : {}),
			etagEnabled: conditional,
			etag: policy.etag,
			requireIfMatch: policy.requireIfMatch,
			conceal: policy.conceal,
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

		const create = throttleStoreFactory(container, this.responsePolicy.memoryThrottle);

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

		if (!container.has(APPLICATION_SETTINGS)) {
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
				quotaPolicy: this.throttles().api?.quota,
			});

			this.apiAdmission = (request) =>
				this.disposed ? Promise.resolve(throttleUnavailableResponse()) : admit(request);
		}

		return this.apiAdmission;
	}

	async admitCredential(...args: Parameters<CredentialAdmission>): Promise<Response | undefined> {
		if (this.disposed) {
			return throttleUnavailableResponse();
		}

		try {
			this.credentialAdmission ??= createCredentialAdmission(this.throttleStore(), {
				...(this.responsePolicy.loginRateLimit ?? resolveLoginRateLimit()),
				namespace: this.responsePolicy.namespace,
			});

			const refusal = await this.credentialAdmission(...args);

			return this.disposed ? throttleUnavailableResponse() : refusal;
		} catch {
			return throttleUnavailableResponse();
		}
	}

	private apiRateLimit(): number {
		const maxAttempts = this.responsePolicy.rateLimitPerMinute ?? 120;

		return Number.isFinite(maxAttempts) ? maxAttempts : 120;
	}
	globalMiddleware(errorFormat: 'json' | 'web' = 'json'): Middleware[] {
		return [...this.responses[errorFormat]];
	}

	route<T extends Request = Request>(
		handler: BusinessRouteHandler<T>,
		options: HttpRouteOptions<T> = {},
	): ComposedRouteHandler<T> {
		return this.composeRoute(handler, options, false);
	}

	/** `checksRecord`: a policy decides for the record the route binds. */
	private composeRoute<T extends Request>(
		handler: BusinessRouteHandler<T>,
		options: HttpRouteOptions<T>,
		checksRecord: boolean,
	): ComposedRouteHandler<T> {
		assertHttpHandler(handler);
		const captured = Object.freeze({ ...options });

		if (captured.identity !== undefined && typeof captured.identity !== 'boolean') {
			throw new TypeError('Invalid identity route policy modes.');
		}

		const identity = captured.identity ? (['identifier'] as const) : identityModes(handler);

		const scim =
			captured.scim === undefined ? scimMiddleware(handler) : Object.freeze([...captured.scim]);

		if (identity !== undefined && scim !== undefined) {
			throw new TypeError('SCIM and identity operation declarations cannot be combined.');
		}

		if (captured.verifiedTenant !== undefined && typeof captured.verifiedTenant !== 'function') {
			throw new TypeError('Verified tenant routes require a resolver function.');
		}

		const verifiedTenant = captured.verifiedTenant ?? verifiedTenantResolver<T>(handler);

		if (
			verifiedTenant &&
			(identity ||
				scim ||
				captured.auth ||
				captured.admin ||
				captured.ability ||
				captured.tokenAbility ||
				captured.policy ||
				(captured.verifiedTenant && captured.csrf !== 'exempt'))
		) {
			throw new TypeError(
				'Verified tenant routes require exclusive external authentication and explicit CSRF exemption.',
			);
		}

		const format = captured.surface === 'web' ? 'web' : 'json';

		// The API limit: every JSON route without a throttle of its own, and any route naming it.
		const throttled =
			scim === undefined &&
			(captured.throttle === 'api' ||
				(format === 'json' && captured.throttle === undefined) ||
				isThrottled(handler));

		const compiled = compileHttpRoute(
			this.routeServices,
			handler,
			captured,
			this.handlers.has(handler),
			checksRecord,
		);

		const routePersistence = Object.freeze({
			audience: identity === undefined ? compiled.audience : ('identity' as const),
			guestRedirect: compiled.guest,
			tokens: compiled.tokens,
			signInRequired: compiled.audience !== 'visitor',
		});

		const enter = withMiddleware(
			...this.responses[format],
			...(this.beforeAuthentication && !scim && !verifiedTenant ? [this.beforeAuthentication] : []),
			...(scim ?? []),
		)((request: T, entry: RouteEntry<T>) => {
			return this.requirePersistence()(
				request,
				entry,
				identity,
				scim !== undefined,
				throttled ? (this.admission() ?? undefined) : undefined,
				verifiedTenant,
				routePersistence,
			);
		});

		const route = ownedHttpRoute(
			compiled.entry,
			(request, entry) =>
				scim
					? runWithRequestMeta({ ...currentRequestMeta(), scim: true }, () => enter(request, entry))
					: enter(request, entry),
			identity,
			scim,
			throttled,
			verifiedTenant,
		);

		// Labelled, so that a route that loses the limit shows in the route inventory.
		const labels =
			throttled && !compiled.labels.includes('throttle:api')
				? [...compiled.labels, 'throttle:api']
				: compiled.labels;

		recordHttpRoutePolicy<T>(route, labels, compiled.guest);
		recordRouteContract(
			route,
			compiled.tokens === 'admit',
			this.routeServices.http,
			captured.openApi,
			handler,
			// SCIM authenticates for itself, so its compiled audience says nothing.
			scim !== undefined || routePersistence.audience === 'member',
		);
		this.handlers.add(route);

		return captured.request ? withRouteRequestPolicy(route, captured.request) : route;
	}

	/** Module defaults also apply to handlers declared without an explicit route policy. */
	routes(routes: AppRouteDeclarations, options: HttpRouteOptions = {}): AppRouteMap {
		return enterModuleRoutes(routes, (handler) => {
			const policy = this.handlers.has(handler) ? readHttpRoutePolicy(handler) : undefined;

			if (
				policy &&
				policy[1] === (options.surface ?? 'api') &&
				Object.keys(options).every((key) => key === 'surface') &&
				(policy[1] === 'web' || isThrottled(handler))
			) {
				return handler;
			}

			return this.route(handler, options);
		});
	}
	private requirePersistence() {
		if (!this.persistence) {
			throw new Error('Explicit HTTP persistence composition is required.');
		}

		return this.persistence;
	}

	run<T extends Request>(
		request: T,
		handler: BusinessRouteHandler<T>,
		format: 'json' | 'web' = 'json',
	): Promise<Response> {
		assertHttpHandler(handler);

		this.requirePersistence();

		return Promise.resolve(
			this.route(handler, { surface: format === 'web' ? 'web' : 'api' })(request),
		);
	}

	/** Render the page no route serves for its visitor, so a signed-in visitor stays signed in. */
	runMissingPage<T extends Request>(
		request: T,
		handler: (request: T) => Response | Promise<Response>,
	): Promise<Response> {
		return Promise.resolve(
			this.route((visited: T) => handler(visited), { surface: 'web', identity: true })(request),
		);
	}

	runPublic<T extends Request>(request: T, handler: RouteHandler<T>): Promise<Response> {
		return Promise.resolve(this.document(handler)(request));
	}

	/** Public documents own response policy without opening persistence. */
	document<T extends Request = Request>(handler: RouteHandler<T>): RouteHandler<T> {
		assertHttpHandler(handler);
		const serve = withMiddleware(...this.responses.web)((request: T, work: RouteHandler<T>) =>
			work(request),
		);

		return ownedPublicHttpRoute(handler, async (request, work) => serve(request, work));
	}

	/** One validated, frozen snapshot of the application's settings serves every route. */
	private throttles(): ApplicationThrottles {
		const { container } = this.dependencies;

		this.throttleSettings ??= container.has(CORE_HTTP_THROTTLES_TOKEN)
			? validateThrottles(container.resolve(CORE_HTTP_THROTTLES_TOKEN))
			: Object.freeze({});

		return this.throttleSettings;
	}

	/** A route's named throttle, resolved when the route is declared. */
	private routeThrottle(name: string): Middleware {
		if (name === 'login' || name === 'register') {
			return this.credentialThrottle(name);
		}

		const throttles = this.throttles();

		const limit = Object.hasOwn(throttles, name) ? throttles[name] : undefined;

		if (!limit || !('maxAttempts' in limit)) {
			throw new TypeError(
				`Unknown route throttle "${name}". Declare it in the throttles of defineApplication.`,
			);
		}

		return this.ownThrottle(
			createThrottleMiddleware({
				store: this.throttleStore(),
				namespace: this.responsePolicy.namespace,
				maxAttempts: limit.maxAttempts,
				decaySeconds: limit.decaySeconds,
				keyPrefix: routeThrottleKeyPrefix(name),
			}),
		);
	}

	private credentialThrottle(scope: 'login' | 'register'): Middleware {
		const rateLimit =
			scope === 'login'
				? (this.responsePolicy.loginRateLimit ?? resolveLoginRateLimit())
				: (this.responsePolicy.registerRateLimit ?? resolveRegisterRateLimit());

		const policy = {
			store: this.throttleStore(),
			namespace: this.responsePolicy.namespace,
			maxAttempts: rateLimit.maxAttempts,
			decaySeconds: rateLimit.decaySeconds,
		};

		return this.ownThrottle(
			scope === 'login'
				? admissionMiddleware(createLoginAdmission(policy.store, policy), () => undefined)
				: createThrottleMiddleware({ ...policy, keyPrefix: 'register-throttle:' }),
		);
	}
}

function createHttpKernel(dependencies: AppDependencies): HttpKernel {
	return new HttpKernel(dependencies);
}

export type { HttpRouteOptions, RouteThrottleName, WebGuestHome } from './httpRoutePolicy';
export { createHttpKernel, HttpKernel, readHttpRoutePolicy };
