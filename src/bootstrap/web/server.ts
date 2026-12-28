import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { HTMLBundle, Server } from 'bun';

import type { CleanupContext, ResourceSpec } from '#core/contracts/application';
import type { AppRouteMap } from '#core/contracts/di';
import { InternalServerError, NotFoundError } from '#core/errors/http';
import { requestPrefersJson } from '#core/http/contentNegotiation';
import { createCorsMiddleware, resolveCorsConfig } from '#core/http/corsMiddleware';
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
import { appLogger, type LogWriter, runWithLogger } from '#core/logging/logger';
import { notFoundHtmlResponse, type WebErrorView } from '#core/view/webErrorView';

import type { AppNativeRouteValue } from '../contracts.ts';
import type { resolveHttpResponsePolicy } from '../httpResponsePolicy';
import { isServedRoute } from '../ownedHttpRoute';
import { compileRoutes } from '../routeCompiler';
import { routeRecord } from '../routeRecord';
import { isBunFile, isDirectoryRoute, isHtmlBundle } from '../routeValues';

import { assertIdleConnectionGrace, closeIdleConnections } from './idleConnections';
import {
	createRequestBudgets,
	edgeErrorResponse,
	type RequestBudget,
	runWithRequestBudget,
} from './requestBudget';
import { indexRoutes, UNDECODABLE } from './routeIndex';
import { findPublicAsset, isPublicAsset, staticFileResponse } from './staticFileResponse';

/** What the server takes from a resolved HTTP response policy. */
type WebServerResponsePolicy = Pick<
	ReturnType<typeof resolveHttpResponsePolicy>,
	'cors' | 'maxBodyBytes' | 'maxUploadBytes' | 'proxyTrust' | 'securityHeaders'
> & {
	/** Absent means off: generic failure responses, on every interface. */
	readonly development?: boolean;
};

/** What answers requests, over a socket or in process. */
export interface HttpTransport {
	/** Resolved by the owner: the server reads no environment of its own. */
	readonly policy: WebServerResponsePolicy;
	readonly routes?: AppRouteMap;
	/** Response policy for public assets and transport responses. */
	readonly respond?: (
		request: Request,
		work: () => Response | Promise<Response>,
	) => Promise<Response>;
	/**
	 * Render the page no route serves inside the visitor's identity scope. Used for a browser
	 * page request that carries cookies; other misses answer without opening persistence.
	 */
	readonly missingPage?: (
		request: Request,
		page: (request: Request) => Promise<Response>,
	) => Promise<Response>;
	readonly publicDirectory?: string;
	/** Default time to produce response headers. Defaults to 9 seconds. */
	readonly deadlineMs?: number | false;
	readonly maintenance?: { readonly retryAfter?: number };
	readonly logger?: LogWriter;
	/** Owned renderer for transport fallbacks, including missing public assets. */
	readonly errorView?: WebErrorView;
	readonly renderJsonError?: JsonErrorRenderer;
	/** Where the excerpts of the development error page are read from; the working directory. */
	readonly applicationRoot?: string;
}

export interface WebServerOptions extends HttpTransport {
	readonly port: number;
	readonly hostname?: string;
	/**
	 * How long a stopping server keeps connections that carry no request once no request or
	 * handler is pending. Defaults to 2000; `false` leaves them to Bun's drain.
	 */
	readonly idleGraceMs?: number | false;
}

type BunRouteHandler = (request: Request, server?: Server<unknown>) => Promise<Response>;

/**
 * A route Bun serves itself: a file or directory as declared, or an HTML bundle inside a method
 * map that limits it to GET and HEAD.
 */
type NativeBunRoute =
	Exclude<AppNativeRouteValue, HTMLBundle> | Readonly<Record<string, BunRouteHandler | HTMLBundle>>;

/** What every request of one transport goes through, whichever route it takes. */
type Entry = {
	/** A refusal that comes before any application code. */
	validate(request: Request): Promise<Response> | undefined;
	proxyTrust: HttpTransport['policy']['proxyTrust'];
	/** Whether a server owns the listening socket. */
	socket: boolean;
	presentation: Pick<
		RequestMeta,
		| 'viewsEnabled'
		| 'webErrorsProduction'
		| 'webErrorView'
		| 'jsonErrorRenderer'
		| 'developmentErrors'
	>;
	logger: LogWriter;
	/** Keeps the work of a request in the set a shutdown waits for. */
	track<T>(work: () => Promise<T>): Promise<T>;
};

/** What the transport knows of the route it enters. */
type EnteredRoute = Pick<RequestMeta, 'scim' | 'errorFormat' | 'formMethod'> & {
	budget: RequestBudget;
	template?: string;
};

/** What a development application shows failures with; undefined everywhere else. */
function developmentErrors(
	policy: { readonly development?: boolean },
	applicationRoot = '.',
): RequestMeta['developmentErrors'] {
	return policy.development ? { root: resolve(applicationRoot) } : undefined;
}

function socketAddress(server: Server<unknown> | undefined, request: Request): string | null {
	const address = server?.requestIP(request)?.address;

	return address ? address.replace(/^::ffff:/i, '') : null;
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

function enterTransportRequest(
	entry: Entry,
	route: EnteredRoute,
	request: Request,
	server: Server<unknown> | undefined,
	work: () => Promise<Response>,
): Promise<Response> {
	const receipt: NonNullable<RequestMeta['transport']> = {};

	const started = performance.now();

	const requestId = resolveRequestId(request);

	const peer = socketAddress(server, request);

	const { proxyTrust } = entry;

	const { budget, formMethod, scim } = route;

	const outer = requestMetaContext.getStore();

	return runWithRequestMeta(
		{
			// A nested dispatch of a different request owns a fresh presentation
			// and token demand. Same-request wrappers can share their owner.
			...(outer?.request && outer.request !== request ? undefined : outer),
			...entry.presentation,
			peerAddress: peer,
			ipAddress: proxyTrust.clientAddress(request.headers.get('x-forwarded-for'), peer),
			forwardedHostTrusted: proxyTrust.trustsForwardedHost(peer),
			request,
			requestId,
			transport: receipt,
			logCorrelation: {},
			routeTemplate: route.template,
			formMethod,
			// Decided before anything can refuse the request.
			scim,
			errorFormat: route.errorFormat,
			language: requestLanguage(request, scim),
			userAgent: request.headers.get('user-agent'),
		},
		async () => {
			let status = 500;

			try {
				const response = await runWithRequestBudget(request, server, budget, () =>
					entry.track(() =>
						budget.limitBody(
							request,
							() => {
								const refused = entry.validate(request);

								if (refused) {
									return refused;
								}

								receipt.phase = 'handler';

								return work();
							},
							// Only a socket has a peer: `server.fetch` passes the server without one.
							entry.socket && peer !== null,
						),
					),
				);

				status = response.status;

				// Every refusal of an over-limit body passes here. Closing the connection stops
				// Bun from receiving the rest of it, however much the client still sends.
				const close = status === 413;

				if (close || !response.headers.has('X-Request-Id')) {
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
					entry.logger.info('HTTP request completed', {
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
function refusalsOf(handler: unknown): Pick<EnteredRoute, 'scim' | 'errorFormat'> | undefined {
	const record = routeRecord(handler);

	return (
		record && {
			scim: record.audience === 'scim',
			errorFormat: record.surface === 'web' ? 'web' : 'json',
		}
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

function convertRoutes(
	routes: Readonly<Record<string, unknown>>,
	cors: HttpTransport['policy']['cors'],
	entry: Entry,
	budgets: ReturnType<typeof createRequestBudgets>,
): {
	handlers: Record<string, BunRouteHandler>;
	native: Record<string, NativeBunRoute>;
} {
	const handlers: Record<string, BunRouteHandler> = Object.create(null);

	const native: Record<string, NativeBunRoute> = Object.create(null);

	const middleware = createCorsMiddleware(cors);

	const defaultBudget = budgets.resolve();

	const serve =
		(route: EnteredRoute, work: (request: Request) => Promise<Response>): BunRouteHandler =>
		(request, server) =>
			enterTransportRequest(entry, route, request, server, () => work(request));

	/** A route of the map. Only what the kernel composed applies a response policy of its own. */
	const enterRoute = (path: string, handler: unknown, formMethod?: string): BunRouteHandler => {
		if (!isServedRoute(handler)) {
			throw new TypeError(`Route ${path} has a handler the kernel did not compose.`);
		}

		const budget = budgets.resolve(handler);

		return serve({ ...refusalsOf(handler), budget, template: path, formMethod }, handler);
	};

	for (const [path, handler] of Object.entries(routes)) {
		const plain: EnteredRoute = { budget: defaultBudget, template: path };

		// The CORS middleware answers every OPTIONS request itself; the 404 is only its fallback.
		const preflight = serve(plain, (request) =>
			budgets.present(request, () =>
				middleware(request, missingRouteResponse.bind(undefined, request)),
			),
		);

		const methodNotAllowed = (allow: string, refusals?: ReturnType<typeof refusalsOf>) =>
			serve({ ...plain, ...refusals }, (request) =>
				budgets.present(request, () =>
					edgeErrorResponse(request, 405, 'Method Not Allowed', { Allow: allow }),
				),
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
			const dispatch = enterRoute(path, handler);

			handlers[path] = (request, server) =>
				request.method === 'OPTIONS' &&
				request.headers.has('origin') &&
				request.headers.has('access-control-request-method')
					? preflight(request, server)
					: dispatch(request, server);

			continue;
		}

		const methods = new Map<string, BunRouteHandler>();

		/** The routes of this path that a form reaches with `?_method=`. */
		const formRoutes = new Map<string, BunRouteHandler>();

		const addMethod = (method: string, methodHandler: unknown) => {
			const verb = method.toUpperCase();

			methods.set(verb, enterRoute(path, methodHandler));

			if (FORM_VERBS.has(verb) && takesFormPost(methodHandler)) {
				formRoutes.set(verb, enterRoute(path, methodHandler, verb));
			}
		};

		if (typeof handler === 'function') {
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
		handlers[path] = (request, server) =>
			(methods.get(request.method) ?? rejected)(request, server);
	}

	return { handlers, native };
}

/**
 * The routes of a transport as Bun takes them, and the handler of every other request. The
 * server and the in-process handler are both made of this.
 */
export function createTransport(
	options: HttpTransport,
	owner: { socket: boolean; active: Set<Promise<unknown>>; isStopping(): boolean },
) {
	const { policy, respond, missingPage, errorView } = options;

	// A supplied policy may come from untyped code.
	resolveCorsConfig(policy.cors);

	const budgets = createRequestBudgets({
		maxBodyBytes: policy.maxBodyBytes,
		maxUploadBytes: policy.maxUploadBytes,
		deadlineMs: options.deadlineMs,
		respond,
	});

	const logger = options.logger ?? appLogger;

	const entry: Entry = {
		socket: owner.socket,
		logger,
		proxyTrust: policy.proxyTrust,
		presentation: {
			viewsEnabled: policy.securityHeaders.frontendMode === 'react',
			webErrorsProduction: policy.securityHeaders.production,
			webErrorView: errorView,
			jsonErrorRenderer: options.renderJsonError,
			developmentErrors: developmentErrors(policy, options.applicationRoot),
		},
		track: (work) => trackOperation(owner.active, runWithLogger(logger, work)),
		validate(request) {
			if (owner.isStopping()) {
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
		},
	};

	const publicDirectory = resolve(options.publicDirectory ?? './public');

	const present = budgets.present;

	const unmatched: EnteredRoute = { budget: budgets.resolve() };

	const { handlers, native } = convertRoutes(options.routes ?? {}, policy.cors, entry, budgets);

	/** A request no registered route took: a public file, or the page no route serves. */
	const unrouted = (
		request: Request,
		server: Server<unknown> | undefined,
		undecodable: boolean,
		parsed?: URL | null,
	): Promise<Response> =>
		enterTransportRequest(entry, unmatched, request, server, async () => {
			if (undecodable) {
				return present(request, () => edgeErrorResponse(request, 400, 'Bad Request'));
			}

			const url = parsed ?? new URL(request.url);

			if (isPublicAsset(url.pathname) && (request.method === 'GET' || request.method === 'HEAD')) {
				const file = await findPublicAsset(publicDirectory, url.pathname);

				if (file) {
					return runWithRequestMeta({ ...currentRequestMeta(), staticFile: true }, () =>
						present(request, () => staticFileResponse(request, file)),
					);
				}
			}

			if (
				missingPage &&
				request.method === 'GET' &&
				request.headers.has('cookie') &&
				request.headers.get('accept')?.includes('text/html')
			) {
				return missingPage(request, missingRouteResponse);
			}

			return present(request, () => missingRouteResponse(request));
		});

	return {
		handlers,
		native,
		unrouted,
		maxRequestBodySize: budgets.maxRequestBodySize(),
	};
}

/** Bun's `fetch` over the routes it was not given, found in one lookup. */
function indexedFetch(
	select: Exclude<ReturnType<typeof indexRoutes<BunRouteHandler>>, string>,
	unrouted: ReturnType<typeof createTransport>['unrouted'],
) {
	return (request: Request, server?: Server<unknown>): Promise<Response> => {
		const url = URL.parse(request.url);

		const matched = url ? select(request, url.pathname) : undefined;

		return typeof matched === 'function'
			? matched(request, server)
			: unrouted(request, server, matched === UNDECODABLE, url);
	};
}

/** The listening server, with what a shutdown asks of it. */
export function openWebServer(options: WebServerOptions) {
	const { idleGraceMs, policy, port } = options;

	if (idleGraceMs !== undefined) {
		assertIdleConnectionGrace(idleGraceMs);
	}

	const active = new Set<Promise<unknown>>();

	let stopping = false;

	let draining: Promise<void> | undefined;

	const transport = createTransport(options, {
		socket: true,
		active,
		isStopping: () => stopping,
	});

	const { handlers, native } = transport;

	// Bun 1.5 spends seconds registering thousands of independent callbacks.
	// Keep native asset precedence and Bun-specific patterns intact. Large
	// callable maps can select the same wrapped handlers in one indexed lookup.
	const index =
		!Object.keys(native).length && Object.keys(handlers).length >= 256
			? indexRoutes(handlers)
			: undefined;

	const select = typeof index === 'function' ? index : undefined;

	// A development server describes its failures, so only this machine may reach it.
	// 127.0.0.1 also answers `localhost`: clients that try ::1 first fall back to it.
	const hostname = options.hostname ?? (policy.development ? '127.0.0.1' : undefined);

	let server: Server<unknown>;

	try {
		server = Bun.serve({
			// The app environment decides the mode. Bun would otherwise run in production unless
			// started with --hot or --watch.
			development: !policy.securityHeaders.production,
			...(hostname === undefined ? {} : { hostname }),
			error: (error: Error) => unhandledErrorResponse(error, options.logger),
			maxRequestBodySize: transport.maxRequestBodySize,
			port,
			...(select ? {} : { routes: { ...native, ...handlers } }),
			fetch: select
				? indexedFetch(select, transport.unrouted)
				: (request: Request, server: Server<unknown>) => transport.unrouted(request, server, false),
		});
	} catch (error) {
		if (isNativeListenConflict(error)) {
			explainListenConflict(error, hostname, port);
		}

		throw error;
	}

	return {
		server,
		/** Stops accepting; the signal of the cleanup, once aborted, closes every connection. */
		stop({ signal }: CleanupContext): void {
			stopping = true;

			// A close that fails leaves the drain pending, which the application reports.
			const force = () => void server.stop(true).catch(() => {});

			if (signal.aborted) {
				force();
			} else {
				signal.addEventListener('abort', force, { once: true });
			}

			draining ??= server.stop(false);
			void draining.catch(() => {});
		},
		async drain(): Promise<void> {
			if (draining) {
				await closeIdleConnections(server, active, draining, { graceMs: idleGraceMs });
			}

			// A disconnected socket does not imply its async business handler finished.
			// Once admitted work settles, per-connection aborts must not block telemetry flush.
			await Promise.allSettled([...active]);
		},
	};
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
export function webServerResource(options: WebServerOptions): ResourceSpec<Server<unknown>> {
	let web: ReturnType<typeof openWebServer> | undefined;

	return {
		name: 'http.server',
		open: () => {
			try {
				web = openWebServer(options);
			} catch (error) {
				if (isNativeListenConflict(error)) {
					return { ok: false, error, disposition: 'not-acquired' };
				}

				throw error;
			}

			return { ok: true, value: web.server };
		},
		stop: (_server, context) => web?.stop(context),
		drain: () => web?.drain(),
		close: () => {},
	};
}

/** Marks what the socket server does not serve, for the handler to answer itself. */
const UNSERVED = 'x-strata-unserved';

/**
 * Files, directories and HTML bundles are answered by Bun alone, so the in-process handler asks a
 * server of the same routes on a Unix socket of its own, opened on demand. No application code
 * runs there: what Bun does not serve is answered in process, for the request as it came.
 */
function nativeDispatch(options: HttpTransport, transport: ReturnType<typeof createTransport>) {
	let opened: { server: Server<unknown>; unix: string } | undefined;

	const open = () => {
		const unix = join(tmpdir(), `strata-${crypto.randomUUID()}.sock`);

		const server = Bun.serve({
			unix,
			development: !options.policy.securityHeaders.production,
			routes: transport.native,
			fetch: () => new Response(null, { headers: { [UNSERVED]: '1' } }),
		});

		// A handler that is never drained must not keep the process alive.
		server.unref();

		return { server, unix };
	};

	return {
		async forward(request: Request): Promise<Response> {
			opened ??= open();

			// The socket carries plain HTTP, and Bun's development server answers only a local host.
			const { pathname, search } = new URL(request.url);

			const headers = new Headers(request.headers);

			headers.delete('host');

			// `Bun.fetch`: a test replaces the global `fetch` to keep requests from leaving it.
			// No route of Bun's reads a body, so the request keeps its own.
			const response = await Bun.fetch(`http://localhost${pathname}${search}`, {
				method: request.method,
				headers,
				redirect: 'manual',
				unix: opened.unix,
			});

			return response.headers.has(UNSERVED)
				? transport.unrouted(request, undefined, false)
				: response;
		},
		async close() {
			const server = opened?.server;

			opened = undefined;
			await server?.stop(true);
		},
	};
}

/** Application dispatch without a listening port: the routes, refusals and policy of the server. */
export function createInProcessHandler(
	options: HttpTransport,
): ((request: Request) => Promise<Response>) & { drain(): Promise<void> } {
	const routes = compileRoutes([{ name: 'routes', routes: options.routes ?? {} }]);

	const active = new Set<Promise<unknown>>();

	const transport = createTransport(
		{ ...options, routes },
		{ socket: false, active, isStopping: () => false },
	);

	const native = nativeDispatch(options, transport);

	// Bun serves a bundle's GET and HEAD; the other methods of its path are handlers.
	const assets = Object.entries(transport.native).map(([path, route]) => {
		const handler: BunRouteHandler = (request) => {
			const own = 'GET' in route ? route[request.method] : undefined;

			return typeof own === 'function' ? own(request) : native.forward(request);
		};

		return [path, handler];
	});

	// A bundle's scripts and styles have paths of Bun's own choosing.
	const bundled = Object.values(transport.native).some((route) => 'GET' in route);

	const unmatched: typeof transport.unrouted = bundled
		? (request, server, undecodable, url) =>
				undecodable
					? transport.unrouted(request, server, undecodable, url)
					: native.forward(request)
		: transport.unrouted;

	const select = indexRoutes<BunRouteHandler>({
		...transport.handlers,
		...Object.fromEntries(assets),
	});

	if (typeof select === 'string') {
		throw new TypeError('Unsupported in-process route pattern: ' + select);
	}

	const dispatch = indexedFetch(select, unmatched);

	const handle = async (request: Request): Promise<Response> => {
		const response = await dispatch(request);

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
			await native.close();
		},
	});
}
