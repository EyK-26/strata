import type { AuthReader } from '@getstrata/core/auth/authReader';
import type { AppRouteDeclarations, AppRouteMap } from '@getstrata/core/contracts/di';
import { compileHandlerDependencies } from '@getstrata/core/contracts/executionOwnership';
import type { HandlerDependencies, HandlerServices } from '@getstrata/core/contracts/services';
import type { AnyModelClass } from '@getstrata/core/database/model';
import type { TransactionSession } from '@getstrata/core/database/session';
import { createLoginAdmission } from '@getstrata/core/http/loginThrottleMiddleware';
import {
	assertMemoryThrottleStoreOptions,
	createMemoryThrottleStore,
} from '@getstrata/core/http/memoryThrottleMiddleware';
import type { Middleware, RouteHandler } from '@getstrata/core/http/middleware';
import { selectThrottleStore } from '@getstrata/core/http/redisThrottleStore';
import { currentRequestMeta, runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import type { RouteRequest } from '@getstrata/core/http/route';
import { withMiddleware } from '@getstrata/core/http/routeMiddleware';
import {
	createScimThrottleMiddleware,
	type ScimThrottleOptions,
} from '@getstrata/core/http/scimThrottleMiddleware';
import {
	checksModelPrecondition,
	prepareModelAuthorization,
	type RouteModelAuthorization,
	type RouteModelBindingPorts,
	securedBindRouteModel,
	securedBindRouteModelByKey,
} from '@getstrata/core/http/securedRouteModelBinding';
import {
	admissionMiddleware,
	assertThrottlePolicy,
	createCredentialAdmission,
	createThrottleAdmission,
	createThrottleMiddleware,
	type CredentialAdmission,
	defineThrottles,
	type NamedThrottles,
	routeThrottleKeyPrefix,
	type ThrottleAdmission,
	type ThrottleStore,
	throttleUnavailableResponse,
} from '@getstrata/core/http/throttleMiddleware';

import type { ComposedRouteHandler } from '#strata-http-route';
import {
	assertHttpHandler,
	businessPorts,
	identityModes,
	isThrottled,
	ownedHttpRoute,
	ownedPublicHttpRoute,
	scimMiddleware,
	verifiedTenantResolver,
} from '#strata-http-route';

import {
	CORE_CONFIG_TOKEN,
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_THROTTLE_QUOTA_POLICY_TOKEN,
	REDIS_URL_CONFIG_KEY,
} from './config';
import type { AppDependencies } from './contracts';
import { createHttpPersistence, HTTP_PERSISTENCE_OPTIONS } from './httpPersistence';
import {
	type ModelResourceActions,
	type ModelResourceOptions,
	type ModelResourceRouteMap,
	modelResourceRoutes,
} from './httpResourceRoutes';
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
import type {
	BusinessRequestPorts,
	BusinessRouteHandler,
	HttpPersistenceOptions,
	RecordPolicyContext,
} from './persistenceContracts';
import { resolveLoginRateLimit, resolveRegisterRateLimit } from './rateLimit';
import { withRouteRequestPolicy } from './requestPolicy';
import { recordModelRouteContract, recordRouteContract } from './routeContract';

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
	private namedThrottles: NamedThrottles | undefined;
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
			publicReadsEnabled: settings.publicReadsEnabled,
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

	/** Declare conventional controller routes and resolve members through the selected database. */
	resource<
		const P extends string,
		const C extends AnyModelClass,
		const A extends ModelResourceActions,
	>(path: P, options: ModelResourceOptions<C, A>): ModelResourceRouteMap<P, A> {
		return modelResourceRoutes(this, path, options);
	}

	/** Declare a record route. Model lookup, policy and the controller receive the same request scope. */
	bindModel<
		const Param extends string,
		Model extends object,
		Params extends Record<Param, string> & Record<string, string> = Record<Param, string>,
	>(
		param: Param,
		resolve: Lookup<number, Model>,
		authorization: RouteModelAuthorization<Model>,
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
		authorization: RouteModelAuthorization<Model>,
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
		authorization: RouteModelAuthorization<Model>,
		handler: RecordAction<Params, Model>,
		options?: HttpRouteOptions<RouteRequest<NoInfer<Params>>>,
	): ComposedRouteHandler<RouteRequest<Params>> {
		const policy = prepareModelAuthorization(authorization);

		const bind = (request: RouteRequest<Params>, ports: BusinessRequestPorts) => {
			const actionPorts = (database?: TransactionSession) =>
				database && database !== ports.database ? businessPorts({ ...ports, database }) : ports;

			const bound = (req: RouteRequest<Params>, model: Model, database?: TransactionSession) =>
				handler(req, model, actionPorts(database));

			const binding = this.routeModelBindingPorts(ports.auth, { database: ports.database });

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

		const route = this.route<RouteRequest<Params>>((request, ports) => {
			const database = ports.database;

			if (
				this.etagEnabled &&
				checksModelPrecondition(policy, request.method) &&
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
		}, options);

		return recordModelRouteContract(route, {
			parameter: param,
			...('key' in resolve ? { keyType: 'string' as const } : {}),
			action: policy.action,
			etagEnabled: this.etagEnabled,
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

		const redisUrl = container.has(CORE_CONFIG_TOKEN)
			? (container.resolve(CORE_CONFIG_TOKEN).get<string>(REDIS_URL_CONFIG_KEY)?.trim() ?? '')
			: '';

		const create = () =>
			selectThrottleStore({ redisUrl }, () =>
				createMemoryThrottleStore(this.responsePolicy.memoryThrottle),
			).store;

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

	/** Read-only API endpoint without database ports. Credentials and RLS still take the full path. */
	read<T extends Request = Request>(
		handler: RouteHandler<T>,
		options: Pick<HttpRouteOptions<T>, 'middleware' | 'request' | 'openApi'> = {},
	): ComposedRouteHandler<T> {
		assertHttpHandler(handler);
		const captured = { ...options };

		for (const key of Object.keys(captured)) {
			if (!['middleware', 'request', 'openApi'].includes(key)) {
				throw new TypeError('Use kernel.route for additional route policies.');
			}
		}

		const read: RouteHandler<T> = (request) => {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
			}

			return handler(request);
		};

		return this.composeRoute(read, captured, read);
	}
	route<T extends Request = Request>(
		handler: BusinessRouteHandler<T>,
		options: HttpRouteOptions<T> = {},
	): ComposedRouteHandler<T> {
		return this.composeRoute(handler, options);
	}
	/** Resolve named dependencies after request admission, within the business execution. */
	routeWithServices<T extends Request, const D extends HandlerDependencies>(
		dependencies: D,
		handler: (
			request: T,
			ports: BusinessRequestPorts,
			services: HandlerServices<D>,
		) => Response | Promise<Response>,
		options: HttpRouteOptions<T> = {},
	): ComposedRouteHandler<T> {
		assertHttpHandler(handler);
		const { resolve } = compileHandlerDependencies(dependencies);

		return this.route(
			(request, ports) => handler(request, ports, resolve(ports.execution)),
			options,
		);
	}
	private composeRoute<T extends Request>(
		handler: BusinessRouteHandler<T>,
		options: HttpRouteOptions<T>,
		read?: RouteHandler<T>,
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
				captured.allowAnonymous ||
				(captured.verifiedTenant && captured.csrf !== 'exempt'))
		) {
			throw new TypeError(
				'Verified tenant routes require exclusive external authentication and explicit CSRF exemption.',
			);
		}

		const format = captured.surface === 'web' ? 'web' : 'json';

		const throttled =
			scim === undefined &&
			((format === 'json' && captured.throttle === undefined) || isThrottled(handler));

		const compiled = compileHttpRoute(
			this.routeServices,
			handler,
			captured,
			this.handlers.has(handler),
		);

		const serveRead = read && withMiddleware(...compiled.chain)(read);

		const routePersistence = Object.freeze({
			// Account routes reach account data alone, so they need no workspace membership.
			workspaceAccount: identity !== undefined,
			guestRedirect: compiled.guest,
			admitApiTokens: !compiled.labels.includes('token:denied'),
		});

		const enter = withMiddleware(
			...this.responses[format],
			...(this.beforeAuthentication && !scim && !verifiedTenant ? [this.beforeAuthentication] : []),
			...(scim ?? []),
		)((request: T, work: BusinessRouteHandler<T>) => {
			return this.requirePersistence()(
				request,
				work,
				identity,
				scim !== undefined,
				throttled ? (this.admission() ?? undefined) : undefined,
				verifiedTenant,
				routePersistence,
				work === compiled.handler ? serveRead : undefined,
			);
		});

		const route = ownedHttpRoute(
			compiled.handler,
			(request, work) =>
				scim
					? runWithRequestMeta({ ...currentRequestMeta(), scim: true }, () => enter(request, work))
					: enter(request, work),
			identity,
			scim,
			throttled,
			verifiedTenant,
		);

		recordHttpRoutePolicy<T>(route, compiled.labels, compiled.guest);
		recordRouteContract(route, compiled.labels, this.routeServices.http, captured.openApi, handler);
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

	/** A route's named throttle, resolved when the route is declared. */
	private routeThrottle(name: string): Middleware {
		if (name === 'login' || name === 'register') {
			return this.credentialThrottle(name);
		}

		// One validated, frozen snapshot of the application's names serves every route.
		this.namedThrottles ??= this.dependencies.container.has(CORE_HTTP_THROTTLES_TOKEN)
			? defineThrottles(this.dependencies.container.resolve(CORE_HTTP_THROTTLES_TOKEN))
			: Object.freeze({});

		const limit = Object.hasOwn(this.namedThrottles, name) ? this.namedThrottles[name] : undefined;

		if (!limit) {
			throw new TypeError(
				`Unknown route throttle "${name}". Register it with defineThrottles under CORE_HTTP_THROTTLES_TOKEN.`,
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
