import { resolve } from 'node:path';

import type { HTMLBundle, Serve, Server } from 'bun';

import type { AppRouteDeclarations } from '#core/contracts/di';
import { InternalServerError, NotFoundError } from '#core/errors/http';
import { requestPrefersJson } from '#core/http/contentNegotiation';
import {
	type CorsOptions,
	createCorsMiddleware,
	resolveCorsConfig,
} from '#core/http/corsMiddleware';
import { NO_PROXY_TRUST, type ProxyTrust } from '#core/http/proxyTrust';
import {
	currentRequestMeta,
	type JsonErrorRenderer,
	type RequestMeta,
	requestMetaContext,
	resolveRequestId,
	runWithRequestMeta,
} from '#core/http/requestMetaContext';
import { errorResponse } from '#core/http/response';
import { requestLanguage } from '#core/language/language';
import type {
	LifecycleCoordinator,
	ShutdownHandler,
	ShutdownPhase,
} from '#core/lifecycle/gracefulShutdown';
import { appLogger, type LogWriter, runWithLogger } from '#core/logging/logger';
import { notFoundHtmlResponse, type WebErrorView } from '#core/view/webErrorView';

import type { AppNativeRouteValue } from '../contracts.ts';
import { resolveHttpResponsePolicy } from '../httpResponsePolicy';
import { dispatchOwnedRoute, readOwnedRouteDispatch } from '../ownedHttpRoute';
import type { BusinessRequestPorts, BusinessRouteHandler } from '../persistenceContracts';
import { compileRoutes } from '../routeCompiler';
import { routeRecord } from '../routeRecord';
import { isBunFile, isDirectoryRoute, isHtmlBundle, isNativeRouteValue } from '../routeValues';

import { assertIdleConnectionGrace, closeIdleConnections } from './idleConnections';
import {
	createRequestBudgets,
	edgeErrorResponse,
	type RequestBudget,
	runWithRequestBudget,
} from './requestBudget';
import { indexRoutes, UNDECODABLE } from './routeIndex';
import { findPublicAsset, isPublicAsset, staticFileResponse } from './staticFileResponse';

export type NativeServerOptions<T = unknown> = Omit<Serve.HostnamePortServeOptions<T>, 'port'> & {
	websocket?: Bun.WebSocketHandler<T>;
};

// biome-ignore lint/suspicious/noConfusingVoidType: native request hooks may return no interception.
type RequestInterception = Response | void;

export interface WebServerOptions<T = unknown> {
	port: number;
	readonly maintenance?: { readonly retryAfter?: number };
	logger?: LogWriter;
	/** Default time to produce response headers. Defaults to 9 seconds. */
	requestDeadlineMs?: number | false;
	/**
	 * How long a stopping server keeps connections that carry no request once no request,
	 * handler or WebSocket is pending. Defaults to 2000; `false` leaves them to Bun's drain.
	 */
	idleConnectionGraceMs?: number | false;
	/**
	 * Settings the server resolves its response policy from when none is passed. Never the
	 * live process environment: omitted, the framework defaults apply.
	 */
	env?: Readonly<Record<string, string | undefined>>;
	/**
	 * A policy the owner already resolved, such as boot's. The server then reads no
	 * environment: CORS, body and upload limits, proxy trust and the production flag come from it.
	 */
	responsePolicy?: WebServerResponsePolicy;
	enter?: (request: Request, handler: BusinessRouteHandler) => Promise<Response>;
	/**
	 * Render the page no route serves inside the visitor's identity scope. Used for a browser
	 * page request that carries cookies; other misses answer without opening persistence.
	 */
	missingPage?: (
		request: Request,
		handler: (request: Request) => Response | Promise<Response>,
	) => Promise<Response>;
	/** Response policy for public assets and transport responses. */
	respond?: (request: Request, handler: () => Response | Promise<Response>) => Promise<Response>;
	handle?: (
		request: Request,
		server: Server<T>,
		ports?: BusinessRequestPorts,
	) => Promise<Response | null | undefined> | Response | null | undefined;
	/** Bun transport options. Framework dispatch and route composition remain owned here. */
	native?: NativeServerOptions<T>;
	lifecycle?: Pick<LifecycleCoordinator, 'isShuttingDown' | 'register'>;
	routes?: AppRouteDeclarations;
	publicDir?: string;
	/** Where the excerpts of the development error page are read from; the working directory. */
	applicationRoot?: string;
	/** Owned renderer for transport fallbacks, including missing public assets. */
	errorView?: WebErrorView;
	renderJsonError?: JsonErrorRenderer;
	onRequest?: (
		request: Request,
		server: Server<T>,
		ports?: BusinessRequestPorts,
	) => Promise<RequestInterception> | RequestInterception;
}

/** What the server takes from a resolved HTTP response policy. */
type WebServerResponsePolicy = Pick<
	ReturnType<typeof resolveHttpResponsePolicy>,
	'cors' | 'maxBodyBytes' | 'maxUploadBytes' | 'proxyTrust' | 'securityHeaders'
> & {
	/** Absent means off: generic failure responses, on every interface. */
	readonly development?: boolean;
};

/** What openWebServer needs from an owner: it registers hooks and never unregisters them. */
type LifecycleHooks = {
	readonly isShuttingDown: boolean;
	register(name: string, handler: ShutdownHandler, phase: ShutdownPhase): unknown;
};

type TrackRequest = <T>(work: () => Promise<T>) => Promise<T>;

type BunRouteHandler<T = unknown> = (
	request: Request,
	server?: Server<T>,
) => Response | Promise<Response>;

/**
 * A route Bun serves itself: a file or directory as declared, or an HTML bundle inside a method
 * map that limits it to GET and HEAD.
 */
type NativeBunRoute<T = unknown> =
	| Exclude<AppNativeRouteValue, HTMLBundle>
	| Readonly<Record<string, BunRouteHandler<T> | HTMLBundle>>;

type NativeRouteCallback<T> = (
	request: Request,
	server: Server<T> | undefined,
	ports?: BusinessRequestPorts,
) => unknown;

/** What every entry path applies before application code: admission and transport metadata. */
type TransportEntry<T> = {
	validate(
		request: Request,
		server: Server<T> | undefined,
	): Response | Promise<Response> | undefined;
	proxyTrust: ProxyTrust;
	/** Set by the server that owns the listening socket, never by an embedding host. */
	socket?: true;
	presentation?: Pick<
		RequestMeta,
		| 'viewsEnabled'
		| 'webErrorsProduction'
		| 'webErrorView'
		| 'jsonErrorRenderer'
		| 'developmentErrors'
	>;
	logger?: LogWriter;
};

/** What a development application shows failures with; undefined everywhere else. */
function developmentErrors(
	policy: { readonly development?: boolean },
	applicationRoot = '.',
): RequestMeta['developmentErrors'] {
	return policy.development ? { root: resolve(applicationRoot) } : undefined;
}

function socketAddress<T>(server: Server<T> | undefined, request: Request): string | null {
	const address = server?.requestIP(request)?.address;

	return address ? address.replace(/^::ffff:/i, '') : null;
}

function directTransport<T>(): TransportEntry<T> {
	return {
		validate: () => undefined,
		proxyTrust: NO_PROXY_TRUST,
	};
}

// Keep the original operation in the drain set, even after its socket is gone.
// Both settlement paths release ownership without wrapping the handler promise.
function trackOperation<T>(active: Set<Promise<unknown>>, running: Promise<T>): Promise<T> {
	active.add(running);
	const release = () => active.delete(running);

	void running.then(release, release);

	return running;
}

/**
 * The response for a path no route serves. An API-only application (its response policy marks
 * views disabled) always answers JSON; otherwise a request that prefers JSON (an `/api/` path or
 * an `Accept: application/json` without `text/html`) gets JSON and every other request the HTML
 * page.
 */
async function missingRouteResponse(request: Request): Promise<Response> {
	if (currentRequestMeta().viewsEnabled === false || requestPrefersJson(request)) {
		return errorResponse(new NotFoundError(), request);
	}

	return await notFoundHtmlResponse();
}

/**
 * Outermost boundary: an error that escapes every middleware (a throwing hook, a logging or
 * tracing step) is logged and answered with a bare 500, never Bun's development error page.
 */
function unhandledErrorResponse(error: unknown, logger: LogWriter = appLogger): Response {
	// Bun calls this outside the request's async context, so no request metadata is available.
	logger.error('Unhandled error escaped the request pipeline', { error });

	const response = errorResponse(new InternalServerError(), undefined, false);

	response.headers.set('x-content-type-options', 'nosniff');

	return response;
}

function enterTransportRequest<T, Result extends Response | undefined>(
	request: Request,
	server: Server<T> | undefined,
	track: TrackRequest,
	transport: TransportEntry<T>,
	budget: RequestBudget,
	work: () => Promise<Result>,
	path?: string,
	refusals?: ReturnType<typeof refusalsOf>,
	formMethod?: string,
): Promise<Response | Result> {
	const receipt: NonNullable<RequestMeta['transport']> = {};

	const started = performance.now();

	const requestId = resolveRequestId(request);

	const peer = socketAddress(server, request);

	const { proxyTrust } = transport;

	const outer = requestMetaContext.getStore();

	return runWithRequestMeta(
		{
			// A nested dispatch of a different request owns a fresh presentation
			// and token demand. Same-request wrappers can share their owner.
			...(outer?.request && outer.request !== request ? undefined : outer),
			...transport.presentation,
			peerAddress: peer,
			ipAddress: proxyTrust.clientAddress(request.headers.get('x-forwarded-for'), peer),
			forwardedHostTrusted: proxyTrust.trustsForwardedHost(peer),
			request,
			requestId,
			transport: receipt,
			logCorrelation: {},
			routeTemplate: path,
			formMethod,
			// Decided before anything can refuse the request.
			scim: refusals?.scim,
			errorFormat: refusals?.errorFormat,
			language: requestLanguage(request, refusals?.scim),
			userAgent: request.headers.get('user-agent'),
		},
		async () => {
			let status = 500;

			try {
				const response = await runWithRequestBudget(request, server, budget, () =>
					track(() =>
						budget.limitBody<Response | Result>(
							request,
							() => {
								const invalid = transport.validate(request, server);

								if (invalid) {
									return Promise.resolve(invalid);
								}

								receipt.phase = 'handler';

								return work();
							},
							// Only a socket has a peer: `server.fetch` passes the server without one.
							transport.socket === true && peer !== null,
						),
					),
				);

				status = response?.status ?? 101;

				// Every refusal of an over-limit body passes here. Closing the connection stops
				// Bun from receiving the rest of it, however much the client still sends.
				const close = response?.status === 413;

				if (response && (close || !response.headers.has('X-Request-Id'))) {
					const result = new Response(response.body, response);

					if (close) {
						result.headers.set('Connection', 'close');
					}

					if (!result.headers.has('X-Request-Id')) {
						result.headers.set('X-Request-Id', requestId);
					}

					return result;
				}

				return response;
			} finally {
				const elapsedMs = performance.now() - started;

				const durationMs = Math.round(elapsedMs);

				const phase = receipt.status ? (receipt.phase ?? 'admission') : undefined;

				receipt.observe?.(receipt.status ?? status, elapsedMs);

				if (receipt.log) {
					receipt.log(receipt.status ?? status, durationMs, phase);
				} else {
					(transport.logger ?? appLogger).info('HTTP request completed', {
						method: formMethod ?? request.method,
						status: receipt.status ?? status,
						durationMs,
						...(phase ? { phase } : {}),
					});
				}
			}
		},
	);
}

/** How the route of a handler has its refusals written; SCIM has the shape of its protocol. */
function refusalsOf(handler: unknown): Pick<RequestMeta, 'scim' | 'errorFormat'> | undefined {
	const record = routeRecord(handler);

	return (
		record && {
			scim: record.audience === 'scim',
			errorFormat: record.surface === 'web' ? 'web' : 'json',
		}
	);
}

function wrapRouteHandler<T>(
	handler: NativeRouteCallback<T>,
	path: string,
	budget: RequestBudget,
	onRequest?: WebServerOptions<T>['onRequest'],
	track: TrackRequest = (work) => work(),
	enter?: WebServerOptions<T>['enter'],
	transport: TransportEntry<T> = directTransport(),
	refusals = refusalsOf(handler),
	formMethod?: string,
): BunRouteHandler<T> {
	const dispatch = readOwnedRouteDispatch(handler);

	if (dispatch) {
		return (request, server) =>
			enterTransportRequest(
				request,
				server,
				track,
				transport,
				budget,
				() =>
					dispatch(
						request,
						server && onRequest ? (ports) => onRequest(request, server, ports) : undefined,
					),
				path,
				refusals,
				formMethod,
			);
	}

	return (request, server) =>
		enterTransportRequest(
			request,
			server,
			track,
			transport,
			budget,
			async () => {
				if (!server && handler.length > 1) {
					throw new TypeError('In-process requests do not support native server callbacks.');
				}

				const work = async (_request: Request, ports?: BusinessRequestPorts) => {
					const intercepted = server ? await onRequest?.(request, server, ports) : undefined;

					if (intercepted instanceof Response) {
						return intercepted;
					}

					const response = await handler(request, server, ports);

					return (response as Response | null | undefined) ?? (await missingRouteResponse(request));
				};

				return enter ? enter(request, work) : work(request);
			},
			path,
			refusals,
			formMethod,
		);
}

/** The verbs an HTML form cannot send, which it names in the query of its action. */
const FORM_VERBS = new Set(['PUT', 'PATCH', 'DELETE']);

/** A form may name only a web route that verifies the CSRF token. */
function takesFormPost(handler: unknown): boolean {
	const record = routeRecord(handler);

	return record?.surface === 'web' && record.csrf;
}

/** Read from the URL alone, so the named route is chosen before any body is read. */
function namedVerb(url: string): string | null {
	const query = url.indexOf('?');

	return query < 0 ? null : new URLSearchParams(url.slice(query)).get('_method');
}

/**
 * The callable routes of an application route map, for an embedding host or `Bun.serve`. Native
 * values (HTML bundles, files and directories) are left out: Bun serves them itself, and
 * `createWebServer` adds them.
 */
function convertAppRoutesToBunRoutes<T = unknown>(
	routes: Readonly<Record<string, unknown>>,
	cors: CorsOptions = {},
	onRequest?: WebServerOptions<T>['onRequest'],
	track?: TrackRequest,
	enter?: WebServerOptions<T>['enter'],
	transport: TransportEntry<T> = directTransport(),
	budgets = createRequestBudgets(),
): Record<string, BunRouteHandler<T>> {
	return convertRoutes(routes, cors, onRequest, track, enter, transport, budgets).handlers;
}

function convertRoutes<T>(
	routes: Readonly<Record<string, unknown>>,
	cors: CorsOptions | undefined,
	onRequest: WebServerOptions<T>['onRequest'],
	track: TrackRequest | undefined,
	enter: WebServerOptions<T>['enter'],
	transport: TransportEntry<T>,
	budgets: ReturnType<typeof createRequestBudgets>,
): {
	handlers: Record<string, BunRouteHandler<T>>;
	native: Record<string, NativeBunRoute<T>>;
} {
	const bunRoutes: Record<string, BunRouteHandler<T>> = Object.create(null);

	const native: Record<string, NativeBunRoute<T>> = Object.create(null);

	const middleware = createCorsMiddleware(cors);

	const defaultBudget = budgets.resolve();

	for (const [path, handler] of Object.entries(routes)) {
		const preflight = wrapRouteHandler<T>(
			// The CORS middleware answers every OPTIONS request itself; the 404 is only its fallback.
			(request) =>
				budgets.present(request, () =>
					middleware(request, missingRouteResponse.bind(undefined, request)),
				),
			path,
			defaultBudget,
			onRequest,
			track,
			undefined,
			transport,
		);

		const methodNotAllowed = (allow: string, refusals?: ReturnType<typeof refusalsOf>) =>
			wrapRouteHandler<T>(
				(request) =>
					budgets.present(request, () =>
						edgeErrorResponse(request, 405, 'Method Not Allowed', { Allow: allow }),
					),
				path,
				defaultBudget,
				undefined,
				track,
				undefined,
				transport,
				refusals,
			);

		// Bun answers a bare HTML bundle for every method in production and only GET and HEAD in
		// development. A method map serves it as the route inventory lists it, in both modes.
		if (isHtmlBundle(handler)) {
			const rejected = methodNotAllowed('GET, HEAD, OPTIONS');

			native[path] = Object.freeze({
				GET: handler,
				HEAD: handler,
				OPTIONS: preflight,
				POST: rejected,
				PUT: rejected,
				DELETE: rejected,
				PATCH: rejected,
				TRACE: rejected,
			});

			continue;
		}

		// Bun answers every method for a file or directory, in both modes, as the inventory lists.
		if (isBunFile(handler) || isDirectoryRoute(handler)) {
			native[path] = handler;

			continue;
		}

		// A wildcard fallback (`/prefix/*`), such as a catch-all 404, answers every method.
		if (typeof handler === 'function' && path.endsWith('/*')) {
			const dispatch = wrapRouteHandler(
				handler as NativeRouteCallback<T>,
				path,
				budgets.resolve(handler),
				onRequest,
				track,
				enter,
				transport,
			);

			bunRoutes[path] = (request, server) =>
				request.method === 'OPTIONS' &&
				request.headers.has('origin') &&
				request.headers.has('access-control-request-method')
					? preflight(request, server)
					: dispatch(request, server);

			continue;
		}

		const methods = new Map<string, BunRouteHandler<T>>();

		/** The routes of this path that a form reaches with `?_method=`. */
		const formRoutes = new Map<string, BunRouteHandler<T>>();

		const addMethod = (method: string, methodHandler: unknown) => {
			const callback =
				methodHandler instanceof Response ? () => methodHandler.clone() : methodHandler;

			if (typeof callback === 'function') {
				const verb = method.toUpperCase();

				const wrap = (formMethod?: string) =>
					wrapRouteHandler(
						callback as NativeRouteCallback<T>,
						path,
						budgets.resolve(callback),
						onRequest,
						track,
						enter,
						transport,
						undefined,
						formMethod,
					);

				methods.set(verb, wrap());

				if (FORM_VERBS.has(verb) && takesFormPost(callback)) {
					formRoutes.set(verb, wrap(verb));
				}
			}
		};

		if (handler instanceof Response) {
			for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH']) {
				addMethod(method, handler);
			}
		} else if (typeof handler === 'function') {
			// Any other bare handler serves GET and HEAD; TRACE, writes and extension methods get 405.
			addMethod('GET', handler);
		} else if (handler && typeof handler === 'object' && !Array.isArray(handler)) {
			for (const [method, methodHandler] of Object.entries(handler)) {
				addMethod(method, methodHandler);
			}
		}

		if (!methods.size) {
			continue;
		}

		if (formRoutes.size) {
			const post = methods.get('POST');

			methods.set('POST', (request, server) => {
				const verb = namedVerb(request.url);

				return ((verb === null ? post : formRoutes.get(verb)) ?? rejected)(request, server);
			});
		}

		const get = methods.get('GET');

		if (get && !methods.has('HEAD')) {
			methods.set('HEAD', get);
		}

		if (!methods.has('OPTIONS')) {
			methods.set('OPTIONS', preflight);
		}

		const routed = (
			handler && typeof handler === 'object' ? Object.values(handler).map(refusalsOf) : []
		).filter((refusals) => refusals !== undefined);

		const rejected = methodNotAllowed(
			[...methods.keys()].join(', '),
			routed.find((refusals) => refusals.scim) ?? routed[0],
		);

		// Let Bun select the path and populate params before checking its allowed methods.
		bunRoutes[path] = (request, server) =>
			(methods.get(request.method) ?? rejected)(request, server);
	}

	return { handlers: bunRoutes, native };
}

export function createWebServer<T = unknown>(options: WebServerOptions<T>): Server<T> {
	return openWebServer(options);
}

/** Private acquisition witness; no application callbacks run between return and capture. */
function openWebServer<T>(
	options: Omit<WebServerOptions<T>, 'lifecycle'> & { lifecycle?: LifecycleHooks },
	ownership?: { acquired(server: Server<T>): void; bindRejected(): void },
): Server<T> {
	if (options.lifecycle?.isShuttingDown) {
		throw new Error('Cannot start HTTP during shutdown.');
	}

	const { idleConnectionGraceMs } = options;

	if (idleConnectionGraceMs !== undefined) {
		assertIdleConnectionGrace(idleConnectionGraceMs);
	}

	const validate = (request: Request): Promise<Response> | undefined => {
		if (options.lifecycle?.isShuttingDown) {
			return edgeErrorResponse(request, 503, 'Service Unavailable', { 'Retry-After': '1' });
		}

		// Bun can expose a relative URL for a malformed wire Host. Reject it before
		// application callbacks or middleware can interpret invalid transport metadata.
		if (!URL.canParse(request.url)) {
			return edgeErrorResponse(request, 400, 'Bad Request');
		}

		const retryAfter = options.maintenance?.retryAfter;

		if (retryAfter !== undefined && new URL(request.url).pathname !== '/live') {
			return edgeErrorResponse(request, 503, 'Service Unavailable', {
				'Retry-After': String(retryAfter),
				'Cache-Control': 'no-store',
			});
		}
	};

	const onRequest = options.onRequest;

	// Defend ownership even when callers bypass TypeScript (JS/config spreads).
	for (const field of ['fetch', 'routes', 'port', 'unix']) {
		if (options.native && field in options.native) {
			throw new TypeError(`native.${field} is owned by createWebServer.`);
		}
	}

	const responsePolicy =
		options.responsePolicy ?? resolveHttpResponsePolicy(Object.freeze({ ...options.env }));

	// Resolution validated its own CORS settings; a supplied policy may come from untyped code.
	if (options.responsePolicy) {
		resolveCorsConfig(options.responsePolicy.cors);
	}

	const cors = responsePolicy.cors;

	const budgets = createRequestBudgets({
		maxBodyBytes: responsePolicy.maxBodyBytes,
		maxUploadBytes: responsePolicy.maxUploadBytes,
		nativeMaxBodyBytes: options.native?.maxRequestBodySize,
		nativeIdleTimeoutSeconds: options.native?.idleTimeout,
		deadlineMs: options.requestDeadlineMs,
		respond: options.respond,
	});

	const fallbackBudget = budgets.resolve(options.handle);

	const renderError = options.errorView;

	const active = new Set<Promise<unknown>>();

	// Use the same logger scope for the entire handler.
	const track: TrackRequest = options.lifecycle
		? (work) => trackOperation(active, runWithLogger(options.logger ?? appLogger, work))
		: (work) => runWithLogger(options.logger ?? appLogger, work);

	const transport: TransportEntry<T> = {
		socket: true,
		validate,
		logger: options.logger,
		proxyTrust: responsePolicy.proxyTrust,
		presentation: {
			viewsEnabled:
				options.responsePolicy || options.env?.FRONTEND_MODE
					? responsePolicy.securityHeaders.frontendMode === 'react'
					: renderError
						? true
						: undefined,
			webErrorsProduction: responsePolicy.securityHeaders.production,
			webErrorView: renderError,
			jsonErrorRenderer: options.renderJsonError,
			developmentErrors: developmentErrors(responsePolicy, options.applicationRoot),
		},
	};

	const publicDir = resolve(options.publicDir ?? './public');

	const respond = budgets.present;

	const converted = options.routes
		? convertRoutes(options.routes, cors, onRequest, track, options.enter, transport, budgets)
		: undefined;

	// Bun 1.5 spends seconds registering thousands of independent callbacks.
	// Keep native asset precedence and Bun-specific patterns intact. Large
	// callable maps can select the same wrapped handlers in one indexed lookup.
	const index =
		converted &&
		!Object.keys(converted.native).length &&
		Object.keys(converted.handlers).length >= 256
			? indexRoutes(converted.handlers)
			: undefined;

	const select = typeof index === 'function' ? index : undefined;

	const bunRoutes =
		converted && !select ? { ...converted.native, ...converted.handlers } : undefined;

	const { websocket, ...native } = options.native ?? {};

	const configuration = {
		// The app environment decides the mode. Bun would otherwise run in production unless
		// started with --hot or --watch.
		development: !responsePolicy.securityHeaders.production,
		// A development server describes its failures, so only this machine may reach it.
		// 127.0.0.1 also answers `localhost`: clients that try ::1 first fall back to it.
		...(responsePolicy.development ? { hostname: '127.0.0.1' } : {}),
		...native,
		error: native.error ?? ((error: Error) => unhandledErrorResponse(error, options.logger)),
		maxRequestBodySize: budgets.maxRequestBodySize(),
		port: options.port,
		...(bunRoutes ? { routes: bunRoutes } : {}),
		async fetch(request: Request, server: Server<T>) {
			const selectedUrl = select ? URL.parse(request.url) : null;

			const matched = select && selectedUrl ? select(request, selectedUrl.pathname) : undefined;

			if (typeof matched === 'function') {
				return matched(request, server);
			}

			return enterTransportRequest(request, server, track, transport, fallbackBudget, async () => {
				if (matched === UNDECODABLE) {
					return respond(request, () => edgeErrorResponse(request, 400, 'Bad Request'));
				}

				const url = selectedUrl ?? new URL(request.url);

				let assetAdmission = false;

				if (isPublicAsset(url.pathname)) {
					const intercepted = await onRequest?.(request, server);

					if (intercepted instanceof Response) {
						return respond(request, () => intercepted);
					}

					assetAdmission = true;
					const file =
						request.method === 'GET' || request.method === 'HEAD'
							? await findPublicAsset(publicDir, url.pathname)
							: undefined;

					if (file) {
						return runWithRequestMeta({ ...currentRequestMeta(), staticFile: true }, () =>
							respond(request, () => staticFileResponse(request, file)),
						);
					}
				}

				if (options.handle) {
					const owned = await dispatchOwnedRoute(options.handle, request, (ports) =>
						assetAdmission ? undefined : onRequest?.(request, server, ports),
					);

					if (owned) {
						return owned;
					}

					if (websocket && !options.enter) {
						const intercepted = assetAdmission ? undefined : await onRequest?.(request, server);

						if (intercepted instanceof Response) {
							return intercepted;
						}

						return (await options.handle(request, server)) ?? undefined;
					}

					const work = async (_request: Request, ports?: BusinessRequestPorts) => {
						const intercepted = assetAdmission
							? undefined
							: await onRequest?.(request, server, ports);

						if (intercepted instanceof Response) {
							return intercepted;
						}

						return (
							(await options.handle?.(request, server, ports)) ??
							(await missingRouteResponse(request))
						);
					};

					if (options.enter) {
						return options.enter(request, work);
					}

					return await work(request);
				}

				if (
					options.missingPage &&
					request.method === 'GET' &&
					request.headers.has('cookie') &&
					request.headers.get('accept')?.includes('text/html')
				) {
					return options.missingPage(request, missingRouteResponse);
				}

				return respond(request, () => missingRouteResponse(request));
			});
		},
	};

	// Construct/spread user configuration before the native-only failure boundary.
	const nativeOptions = websocket
		? { ...configuration, websocket }
		: {
				...configuration,
				async fetch(request: Request, server: Server<T>) {
					return (
						(await configuration.fetch(request, server)) ?? (await missingRouteResponse(request))
					);
				},
			};

	// Only scalar caller options establish that the native call cannot execute a
	// nested accessor/coercion which spoofs listen metadata. TLS/WebSocket/callback
	// configuration remains supported, but failed acquisition there stays unknown.
	const provenScalarOptions =
		typeof configuration.port === 'number' &&
		Number.isSafeInteger(configuration.port) &&
		configuration.port >= 0 &&
		configuration.port <= 65535 &&
		websocket === undefined &&
		scalarNativeOptions(native);

	let server: Server<T>;

	try {
		server = Bun.serve<T, string>(nativeOptions);
	} catch (error) {
		if (provenScalarOptions && isNativeListenConflict(error)) {
			ownership?.bindRejected();
		}

		if (isNativeListenConflict(error)) {
			explainListenConflict(error, Reflect.get(nativeOptions, 'hostname'), configuration.port);
		}

		throw error;
	}
	ownership?.acquired(server);

	if (options.lifecycle) {
		const lifecycle = options.lifecycle;

		const name = `http:${crypto.randomUUID()}`;

		let draining: Promise<void> | undefined;

		lifecycle.register(
			`${name}:stop`,
			() => {
				draining ??= server.stop(false);
				void draining.catch(() => {});
			},
			'stop',
		);
		lifecycle.register(
			`${name}:drain`,
			async () => {
				if (draining) {
					await closeIdleConnections(server, active, draining, {
						graceMs: idleConnectionGraceMs,
					});
				}

				// A disconnected socket does not imply its async business handler finished.
				// Once admitted work settles, per-connection aborts must not block telemetry flush.
				await Promise.allSettled([...active]);
			},
			'drain',
		);
		lifecycle.register(`${name}:force`, () => server.stop(true), 'force');
	}

	return server;
}

export { convertAppRoutesToBunRoutes };

/**
 * `options` is the rest-spread snapshot taken in openWebServer: any caller accessor
 * already ran there, so every own key is a plain data property of an ordinary object.
 */
function scalarNativeOptions(options: Readonly<Record<PropertyKey, unknown>>): boolean {
	return Reflect.ownKeys(options).every((key) => {
		const value = options[key];

		return (
			value === null ||
			value === undefined ||
			['string', 'number', 'boolean'].includes(typeof value)
		);
	});
}

/** Read only own data metadata: arbitrary errors may contain accessors/proxies. */
function isNativeListenConflict(error: unknown): boolean {
	if (!error || typeof error !== 'object') {
		return false;
	}

	try {
		const code = Object.getOwnPropertyDescriptor(error, 'code');

		const syscall = Object.getOwnPropertyDescriptor(error, 'syscall');

		return (
			code !== undefined &&
			'value' in code &&
			code.value === 'EADDRINUSE' &&
			syscall !== undefined &&
			'value' in syscall &&
			syscall.value === 'listen'
		);
	} catch {
		return false;
	}
}

/** The advice `strata dev` gives, on the error itself, which keeps its code for callers. */
function explainListenConflict(error: unknown, hostname: unknown, port: unknown): void {
	const host = typeof hostname === 'string' ? hostname : '0.0.0.0';

	if (Error.isError(error)) {
		// A frozen error keeps its own message.
		Reflect.set(
			error,
			'message',
			`Cannot listen on ${host}:${String(port)}: ${error.message}. Stop what uses the port, or set PORT.`,
		);
	}
}

/** Native transport descriptor owned by the same Application journal as persistence. */
export function webServerResource<T = unknown>(
	options: Omit<WebServerOptions<T>, 'lifecycle'>,
): import('#core/contracts/application').ResourceSpec<Server<T>> {
	const hooks = new Map<ShutdownPhase, ShutdownHandler[]>();

	let stopping = false;

	const lifecycle: LifecycleHooks = {
		get isShuttingDown() {
			return stopping;
		},
		register(_name, handler, phase) {
			hooks.set(phase, [...(hooks.get(phase) ?? []), handler]);
		},
	};

	const run = async (
		phase: ShutdownPhase,
		context: import('#core/contracts/application').CleanupContext,
	) => {
		for (const hook of hooks.get(phase) ?? []) {
			await hook(context);
		}
	};

	return {
		name: 'http.server',
		open: async () => {
			let acquired: Server<T> | undefined;

			let bindRejected = false;

			try {
				const server = openWebServer(
					{ ...options, lifecycle },
					{
						acquired: (server) => {
							acquired = server;
						},
						bindRejected: () => {
							bindRejected = true;
						},
					},
				);

				return { ok: true, value: server };
			} catch (error) {
				if (acquired) {
					try {
						await acquired.stop(true);

						return { ok: false, error, disposition: 'cleaned' };
					} catch (cleanupError) {
						return { ok: false, error, disposition: 'unknown', cleanupErrors: [cleanupError] };
					}
				}

				if (bindRejected) {
					return { ok: false, error, disposition: 'not-acquired' };
				}

				throw error;
			}
		},
		stop: async (_server, context) => {
			stopping = true;

			// An application has no force phase: its deadline aborts the cleanup signal instead.
			// A close that fails leaves the drain pending, which the application reports.
			const force = () => void run('force', context).catch(() => {});

			if (context.signal.aborted) {
				force();
			} else {
				context.signal.addEventListener('abort', force, { once: true });
			}

			await run('stop', context);
		},
		drain: (_server, context) => run('drain', context),
		close: (_server, context) => run('close', context),
	};
}

/**
 * Socket-free application dispatch shares the native transport's route/method wrappers.
 * File, directory, HTML bundle, WebSocket and server-dependent callbacks need native HTTP tests.
 */
export function createInProcessHandler(options: {
	readonly routes: AppRouteDeclarations;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly requestDeadlineMs?: number | false;
	readonly renderJsonError?: JsonErrorRenderer;
	/** Where the excerpts of the development error page are read from; the working directory. */
	readonly applicationRoot?: string;
}): ((request: Request) => Promise<Response>) & { drain(): Promise<void> } {
	const declarations = compileRoutes([{ name: 'routes', routes: options.routes }]);

	for (const [path, value] of Object.entries(declarations)) {
		if (isNativeRouteValue(value)) {
			throw new TypeError('In-process requests do not support native asset routes: ' + path);
		}
	}

	const active = new Set<Promise<unknown>>();

	const track: TrackRequest = (work) => trackOperation(active, work());

	const policy = resolveHttpResponsePolicy(Object.freeze({ ...options.environment }));

	const budgets = createRequestBudgets({
		maxBodyBytes: policy.maxBodyBytes,
		maxUploadBytes: policy.maxUploadBytes,
		deadlineMs: options.requestDeadlineMs,
	});

	const routes = convertAppRoutesToBunRoutes(
		declarations,
		policy.cors,
		undefined,
		track,
		undefined,
		{
			validate: () => undefined,
			proxyTrust: NO_PROXY_TRUST,
			presentation: {
				viewsEnabled: policy.securityHeaders.frontendMode === 'react',
				webErrorsProduction: policy.securityHeaders.production,
				jsonErrorRenderer: options.renderJsonError,
				developmentErrors: developmentErrors(policy, options.applicationRoot),
			},
		},
		budgets,
	);

	const select = indexRoutes(routes);

	if (typeof select === 'string') {
		throw new TypeError('Unsupported in-process route pattern: ' + select);
	}

	const handle = async (request: Request): Promise<Response> => {
		const selected = select(request, new URL(request.url).pathname);

		const response =
			typeof selected === 'function'
				? await selected(request)
				: await runWithRequestMeta(
						{
							...currentRequestMeta(),
							language: requestLanguage(request),
							viewsEnabled: policy.securityHeaders.frontendMode === 'react',
							jsonErrorRenderer: options.renderJsonError,
						},
						() =>
							selected === UNDECODABLE
								? edgeErrorResponse(request, 400, 'Bad Request')
								: missingRouteResponse(request),
					);

		if (request.method !== 'HEAD') {
			return response;
		}

		await response.body?.cancel();

		return new Response(null, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};

	return Object.assign(handle, {
		async drain() {
			await Promise.allSettled([...active]);
		},
	});
}
