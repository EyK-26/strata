import type { AuthReader } from '#core/auth/authReader';
import type { TransactionSession } from '#core/database/session';
import type { Middleware, RouteHandler } from '#core/http/middleware';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import type { RouteRequest } from '#core/http/route';
import { withMiddleware } from '#core/http/routeMiddleware';
import {
	bindRecord as bindSecuredRecord,
	type BoundRecord,
	checksModelPrecondition,
	prepareModelAuthorization,
	type RouteModelAuthorization,
	type RouteModelBindingPorts,
} from '#core/http/securedRouteModelBinding';
import type { RouteModelContract, RouteRecord } from '#core/openapi/registeredRoute';

import { CORE_POLICY_GATE_TOKEN } from './config';
import type { AppDependencies } from './contracts';
import { createHttpPersistence, HTTP_PERSISTENCE_OPTIONS } from './httpPersistence';
import {
	createHttpResponseMiddleware,
	resolveHttpResponseSettings,
} from './httpResponseComposition';
import { compileHttpRoute, type HttpRouteOptions, type RouteServices } from './httpRoutePolicy';
import { createHttpThrottles, type HttpThrottles } from './httpThrottles';
import type { ComposedRouteHandler } from './ownedHttpRoute';
import {
	assertHttpHandler,
	ownedHttpRoute,
	ownedPublicHttpRoute,
	readOwnedRouteDispatch,
} from './ownedHttpRoute';
import type {
	BusinessRequestPorts,
	BusinessRouteHandler,
	HttpPersistenceOptions,
	RecordPolicyContext,
	RouteEntry,
} from './persistenceContracts';
import { checkedRouteRequestPolicy } from './requestPolicy';
import { describeContract } from './routeContract';
import { writeRouteRecord } from './routeRecord';

/** A record route: which segment names the record, how it is found and who may act on it. */
interface KernelRecordBinding<Model> {
	readonly param: string;
	/** Set for a slug or a UUID; a record is otherwise named by its numeric id. */
	readonly keyType?: 'string' | undefined;
	readonly find: (
		key: string,
		request: RouteRequest<Record<string, string>>,
		ports: BusinessRequestPorts,
	) => Promise<BoundRecord<Model> | null | undefined>;
	readonly authorization: RouteModelAuthorization;
}

type RecordAction<Params extends Record<string, string>, Model> = (
	request: RouteRequest<Params>,
	record: Model,
	ports: BusinessRequestPorts,
	parent?: object,
) => Response | Promise<Response>;

class HttpKernel {
	private readonly throttles: HttpThrottles;
	private readonly routeServices: RouteServices;
	private readonly etagEnabled: boolean;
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
		this.throttles = createHttpThrottles(dependencies.container, settings.responsePolicy);
		this.routeServices = {
			dependencies,
			http,
			viewsEnabled: settings.viewsEnabled,
			emailVerificationRequired: settings.emailVerificationRequired,
			csrf: settings.csrfCheck,
			exempt: settings.exemptCsrfCheck,
		};
		this.responses = Object.freeze({
			json: Object.freeze(createHttpResponseMiddleware(dependencies, settings, 'json')),
			web: Object.freeze(createHttpResponseMiddleware(dependencies, settings, 'web')),
		});

		this.persistence = dependencies.container.has(HTTP_PERSISTENCE_OPTIONS)
			? createHttpPersistence(
					dependencies.invoke,
					dependencies.container.resolve<HttpPersistenceOptions>(HTTP_PERSISTENCE_OPTIONS),
				)
			: undefined;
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

	/** Declare a record route. Lookup, policy and controller receive the same request scope. */
	bindRecord<Model extends object, Params extends Record<string, string> = Record<string, string>>(
		{ param, keyType, find, authorization }: KernelRecordBinding<Model>,
		handler: RecordAction<Params, Model>,
		options?: HttpRouteOptions<RouteRequest<NoInfer<Params>>>,
	): ComposedRouteHandler<RouteRequest<Params>> {
		const policy = prepareModelAuthorization(authorization);

		const conditional = this.etagEnabled && policy.precondition !== false;

		const bind = (request: RouteRequest<Params>, ports: BusinessRequestPorts) => {
			const actionPorts = (database?: TransactionSession) =>
				database && database !== ports.database ? Object.freeze({ ...ports, database }) : ports;

			return bindSecuredRecord<RouteRequest<Params>, Model>(
				{
					param,
					authorization: policy,
					find: (key, req, database) => find(key, req, actionPorts(database)),
				},
				(req, record, database, parent) => handler(req, record, actionPorts(database), parent),
				{
					...this.routeModelBindingPorts(ports.auth, { database: ports.database }),
					etagEnabled: conditional,
				},
			)(request);
		};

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
					bind(request, Object.freeze({ ...ports, database: selected })),
				);
			}

			return bind(request, ports);
		};

		const model = Object.freeze({
			parameter: param,
			...(keyType ? { keyType } : {}),
			action: policy.action,
			...('open' in policy ? { open: true as const } : {}),
			etagEnabled: conditional,
			etag: policy.etag,
			requireIfMatch: policy.requireIfMatch,
			conceal: policy.conceal,
		});

		return this.composeRoute(bindRequest, options ?? {}, !('open' in policy), model);
	}

	scimThrottle(options: Parameters<HttpThrottles['scim']>[0]) {
		return this.throttles.scim(options);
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
		model?: RouteModelContract,
	): ComposedRouteHandler<T> {
		assertHttpHandler(handler);

		if (readOwnedRouteDispatch(handler)) {
			throw new TypeError('A route is composed once: give its handler to the kernel, not a route.');
		}

		const captured = Object.freeze({ ...options });

		if (captured.identity !== undefined && typeof captured.identity !== 'boolean') {
			throw new TypeError('Invalid identity route policy modes.');
		}

		const identity = captured.identity === true;

		const scim = captured.scim && Object.freeze([...captured.scim]);

		if (identity && scim !== undefined) {
			throw new TypeError('SCIM and identity operation declarations cannot be combined.');
		}

		if (captured.verifiedTenant !== undefined && typeof captured.verifiedTenant !== 'function') {
			throw new TypeError('Verified tenant routes require a resolver function.');
		}

		const verifiedTenant = captured.verifiedTenant;

		if (
			verifiedTenant &&
			(identity ||
				scim ||
				captured.auth ||
				captured.admin ||
				captured.ability ||
				captured.tokenAbility ||
				captured.policy ||
				captured.csrf !== 'exempt')
		) {
			throw new TypeError(
				'Verified tenant routes require exclusive external authentication and explicit CSRF exemption.',
			);
		}

		if (captured.onThrottled && !identity) {
			throw new TypeError('A route with onThrottled must be an identity route.');
		}

		const format = captured.surface === 'web' ? 'web' : 'json';

		const request = captured.request && checkedRouteRequestPolicy(captured.request);

		const compiled = compileHttpRoute(this.routeServices, handler, captured, checksRecord);

		// One limit: the route's own if it names one, else the API limit on the API surface.
		const throttle =
			captured.throttle ?? (format === 'json' && scim === undefined ? 'api' : undefined);

		const admit =
			throttle === undefined
				? undefined
				: throttle === 'api'
					? this.throttles.api()
					: this.throttles.named(throttle);

		const limit = admit && Object.freeze({ admit, page: compiled.refusedPage });

		const contract = describeContract(
			compiled.record.tokens === 'admit' || compiled.record.tokens === 'identity',
			this.routeServices.http,
			captured.openApi,
			// SCIM authenticates for itself, so its audience says nothing of a workspace.
			compiled.record.audience === 'scim' || compiled.record.audience === 'member',
		);

		const record: RouteRecord = Object.freeze({
			...compiled.record,
			throttle,
			request,
			...contract,
			model,
		});

		const admission = Object.freeze({
			formCheck: compiled.formCheck,
			guestRedirect: compiled.guest,
			limit,
			verifiedTenant,
		});

		const enter = withMiddleware(
			...this.responses[format],
			...(this.beforeAuthentication && !scim && !verifiedTenant ? [this.beforeAuthentication] : []),
			...(scim ?? []),
		)((request: T, entry: RouteEntry<T>) =>
			this.requirePersistence()(request, entry, record, admission),
		);

		const route = ownedHttpRoute(compiled.entry, (request, entry) =>
			scim
				? runWithRequestMeta({ ...currentRequestMeta(), scim: true }, () => enter(request, entry))
				: enter(request, entry),
		);

		writeRouteRecord(route, record);

		return route;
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
}

function createHttpKernel(dependencies: AppDependencies): HttpKernel {
	return new HttpKernel(dependencies);
}

export type { KernelRecordBinding };
export type { HttpRouteOptions, RouteThrottleName, WebGuestHome } from './httpRoutePolicy';
export { createHttpKernel, HttpKernel };
