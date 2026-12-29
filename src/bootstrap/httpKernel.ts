import { NotFoundError } from '#core/errors/http';
import { composeMiddleware, type Middleware, type RouteHandler } from '#core/http/middleware';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import type { RouteRequest } from '#core/http/route';
import {
	bindRecord as bindSecuredRecord,
	type BoundRecord,
	checksModelPrecondition,
	prepareModelAuthorization,
	type RouteModelAuthorization,
} from '#core/http/securedRouteModelBinding';
import type { RouteModelContract, RouteRecord } from '#core/openapi/registeredRoute';
import { MISSING_PAGE } from '#core/view/webErrorView';

import { APPLICATION_SETTINGS, CORE_POLICY_GATE_TOKEN } from './config';
import type { AppDependencies } from './contracts';
import { createHttpPersistence, HTTP_PERSISTENCE_OPTIONS } from './httpPersistence';
import { createFormPolicy, createHttpResponseMiddleware } from './httpResponseComposition';
import { compileHttpRoute, type HttpRouteOptions, type RouteServices } from './httpRoutePolicy';
import { createHttpThrottles, type HttpThrottles } from './httpThrottles';
import type { ComposedRouteHandler } from './ownedHttpRoute';
import {
	assertHttpHandler,
	isServedRoute,
	ownedHttpRoute,
	ownedPublicHttpRoute,
} from './ownedHttpRoute';
import type {
	BusinessRequestPorts,
	BusinessRouteHandler,
	HttpPersistenceOptions,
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
	private readonly persistence: ReturnType<typeof createHttpPersistence>;
	private readonly beforeAuthentication: Middleware | undefined;
	/** The response policy of a public answer, which opens no persistence. */
	private readonly publicStack: (request: Request, work: RouteHandler) => Promise<Response>;
	constructor(private readonly dependencies: AppDependencies) {
		const { container } = dependencies;

		const http = container.resolve<HttpPersistenceOptions>(HTTP_PERSISTENCE_OPTIONS);

		const forms = createFormPolicy(container.resolve(APPLICATION_SETTINGS), http);

		const beforeAuthentication = http.extensions?.beforeAuthentication;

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

		this.etagEnabled = http.features.etagEnabled;
		this.throttles = createHttpThrottles(container, http.responsePolicy);
		this.routeServices = {
			dependencies,
			http,
			csrf: forms.check,
			exempt: forms.exemptCheck,
		};
		this.responses = Object.freeze({
			json: Object.freeze(createHttpResponseMiddleware(container, http, forms, 'json')),
			web: Object.freeze(createHttpResponseMiddleware(container, http, forms, 'web')),
		});
		this.publicStack = composeMiddleware(...this.responses.web)(
			(request: Request, work: RouteHandler) => work(request),
		);

		this.persistence = createHttpPersistence(dependencies.invoke, http);
	}

	/** Declare a record route. Lookup, policy and controller receive the same request scope. */
	bindRecord<Model extends object, Params extends Record<string, string> = Record<string, string>>(
		{ param, keyType, find, authorization }: KernelRecordBinding<Model>,
		handler: RecordAction<Params, Model>,
		options?: HttpRouteOptions<RouteRequest<NoInfer<Params>>>,
	): ComposedRouteHandler<RouteRequest<Params>> {
		const policy = prepareModelAuthorization(authorization);

		const conditional = this.etagEnabled && policy.precondition !== false;

		const gate = this.dependencies.container.resolve(CORE_POLICY_GATE_TOKEN);

		const bound = bindSecuredRecord<RouteRequest<Params>, Model, BusinessRequestPorts>(
			{
				param,
				find,
				authorization: policy,
				conditional,
				authorize: (resource, action, user, record, { database }) =>
					gate.authorizeRecord(resource, action, user, record, { database }),
			},
			handler,
		);

		const bindRequest: BusinessRouteHandler<RouteRequest<Params>> = (request, ports) => {
			const { database } = ports;

			// Run the lookup, authorization and action together so the bound model and any aliases
			// the handler resolves use the transaction that owns the lock.
			return conditional &&
				checksModelPrecondition(request.method) &&
				(request.headers.has('if-match') || request.headers.has('if-none-match')) &&
				!('requestRollback' in database)
				? database.transaction((selected) =>
						bound(request, Object.freeze({ ...ports, database: selected })),
					)
				: bound(request, ports);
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

		if (isServedRoute(handler)) {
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

		if (
			captured.verifiedWorkspace !== undefined &&
			typeof captured.verifiedWorkspace !== 'function'
		) {
			throw new TypeError('Verified workspace routes require a resolver function.');
		}

		const verifiedWorkspace = captured.verifiedWorkspace;

		if (
			verifiedWorkspace &&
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
				'Verified workspace routes require exclusive external authentication and explicit CSRF exemption.',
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
					? this.throttles.api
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
			verifiedWorkspace,
		});

		const enter = composeMiddleware(
			...this.responses[format],
			...(this.beforeAuthentication && !scim && !verifiedWorkspace
				? [this.beforeAuthentication]
				: []),
			...(scim ?? []),
		)((request: T, entry: RouteEntry<T>) => this.persistence(request, entry, record, admission));

		const route = ownedHttpRoute(compiled.entry, (request, entry) =>
			scim
				? runWithRequestMeta({ ...currentRequestMeta(), scim: true }, () => enter(request, entry))
				: enter(request, entry),
		);

		writeRouteRecord(route, record);

		return route;
	}

	/** Answer a page no route serves for its visitor, so a signed-in visitor stays signed in. */
	missingPage(request: Request): Promise<Response> {
		const missing = () => {
			throw new NotFoundError(MISSING_PAGE);
		};

		return Promise.resolve(this.route(missing, { surface: 'web', identity: true })(request));
	}

	/** A public answer of the transport: a file, a refusal or a missing page. */
	respond(request: Request, work: RouteHandler): Promise<Response> {
		return this.publicStack(request, work);
	}

	/** Public documents own response policy without opening persistence. */
	document<T extends Request = Request>(handler: RouteHandler<T>): RouteHandler<T> {
		assertHttpHandler(handler);

		return ownedPublicHttpRoute(handler, (request, work) =>
			this.publicStack(request, work as RouteHandler),
		);
	}
}

function createHttpKernel(dependencies: AppDependencies): HttpKernel {
	return new HttpKernel(dependencies);
}

export type { KernelRecordBinding };
export type { HttpRouteOptions, RouteThrottleName, WebGuestHome } from './httpRoutePolicy';
export { createHttpKernel, HttpKernel };
