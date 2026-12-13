import { resolve } from 'node:path';

import {
	type CorsOptions,
	createCorsMiddleware,
	resolveCorsConfig,
} from '@getstrata/core/http/corsMiddleware';
import { NO_PROXY_TRUST, type ProxyTrust } from '@getstrata/core/http/proxyTrust';
import {
	currentRequestMeta,
	type RequestMeta,
	resolveRequestId,
	runWithRequestMeta,
} from '@getstrata/core/http/requestMetaContext';
import { resolveMaxUploadBytes } from '@getstrata/core/http/uploads';
import type {
	LifecycleCoordinator,
	ShutdownHandler,
	ShutdownPhase,
} from '@getstrata/core/lifecycle/gracefulShutdown';
import { appLogger, type LogWriter, runWithLogger } from '@getstrata/core/logging/logger';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import { assertUrlPathUnderRoot } from '@getstrata/core/security/safePath';
import type { WebErrorView } from '@getstrata/core/view';
import { notFoundHtmlResponse } from '@getstrata/core/view';
import type { Serve, Server } from 'bun';

import { dispatchOwnedRoute } from '#strata-http-route';

import type { AppRouteMap } from '../contracts.ts';
import type { BusinessRequestPorts, BusinessRouteHandler } from '../persistenceContracts';
import { resolveHttpResponsePolicy } from '../providers/config';
import { compileRouteMap } from '../routePlan';

import { createRequestBudgets, type RequestBudget, runWithRequestBudget } from './requestBudget';

export type NativeServerOptions<T = unknown> = Omit<Serve.HostnamePortServeOptions<T>, 'port'> & {
	websocket?: Bun.WebSocketHandler<T>;
};

// biome-ignore lint/suspicious/noConfusingVoidType: native request hooks may return no interception.
type RequestInterception = Response | void;

export interface WebServerOptions<T = unknown> {
	port: number;
	logger?: LogWriter;
	/** Default time to produce response headers. Defaults to 9 seconds. */
	requestDeadlineMs?: number | false;
	/** Environment adapter input captured before transport acquisition. */
	env?: Readonly<Record<string, string | undefined>>;
	enter?: (request: Request, handler: BusinessRouteHandler) => Promise<Response>;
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
	routes?: AppRouteMap;
	publicDir?: string;
	/** Owned renderer for transport fallbacks, including missing public assets. */
	errorView?: WebErrorView;
	/** Additional approved headers for synthesized route preflights; origins still use framework policy. */
	cors?: CorsOptions;
	onRequest?: (
		request: Request,
		server: Server<T>,
		ports?: BusinessRequestPorts,
	) => Promise<RequestInterception> | RequestInterception;
}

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

type NativeRouteCallback<T> = (
	request: Request,
	server: Server<T> | undefined,
	ports?: BusinessRequestPorts,
) => unknown;

/** What every entry path applies before application code: admission and transport metadata. */
type TransportEntry<T> = {
	validate(request: Request, server: Server<T> | undefined): Response | undefined;
	meta(request: Request, server: Server<T> | undefined): Partial<RequestMeta>;
};

function socketAddress<T>(server: Server<T> | undefined, request: Request): string | null {
	const address = server?.requestIP(request)?.address;

	return address ? address.replace(/^::ffff:/i, '') : null;
}

/** The client address is resolved once, here, from the socket peer and the trusted proxies. */
function transportMeta<T>(
	proxyTrust: ProxyTrust,
	server: Server<T> | undefined,
	request: Request,
): Partial<RequestMeta> {
	const peer = socketAddress(server, request);

	return {
		peerAddress: peer,
		ipAddress: proxyTrust.clientAddress(request.headers.get('x-forwarded-for'), peer),
		forwardedHostTrusted: proxyTrust.trustsForwardedHost(peer),
	};
}

function directTransport<T>(): TransportEntry<T> {
	return {
		validate: () => undefined,
		meta: (request, server) => transportMeta(NO_PROXY_TRUST, server, request),
	};
}

async function missingHtmlResponse(): Promise<Response> {
	return notFoundHtmlResponse();
}

/**
 * Outermost boundary: an error that escapes every middleware (a throwing hook, a logging or
 * tracing step) is logged and answered with a bare 500, never Bun's development error page.
 */
function unhandledErrorResponse(error: unknown, logger: LogWriter = appLogger): Response {
	// Bun calls this outside the request's async context, so no request metadata is available.
	logger.error('Unhandled error escaped the request pipeline', { error });

	return new Response('Internal Server Error', {
		status: 500,
		headers: {
			'cache-control': 'no-store',
			'content-type': 'text/plain;charset=utf-8',
			'x-content-type-options': 'nosniff',
		},
	});
}

async function enterTransportRequest<T, Result extends Response | undefined>(
	request: Request,
	server: Server<T> | undefined,
	track: TrackRequest,
	transport: TransportEntry<T>,
	budget: RequestBudget,
	work: () => Promise<Result>,
	path?: string,
): Promise<Response | Result> {
	return await runWithRequestMeta(
		{
			...currentRequestMeta(),
			...transport.meta(request, server),
			request,
			requestId: resolveRequestId(request),
			routeTemplate: path,
			transportBodyLimitEnforced: server !== undefined,
			userAgent: request.headers.get('user-agent'),
		},
		() =>
			runWithRequestBudget(request, server, budget, () =>
				track(async () => {
					const invalid = transport.validate(request, server);

					return invalid ?? budget.limitBody(request, work);
				}),
			),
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
): BunRouteHandler<T> {
	return (request, server) =>
		enterTransportRequest(
			request,
			server,
			track,
			transport,
			budget,
			async () => {
				const owned = await dispatchOwnedRoute(handler, request, (ports) =>
					server ? onRequest?.(request, server, ports) : undefined,
				);

				if (owned) {
					return owned;
				}

				if (!server && handler.length > 1) {
					throw new TypeError('In-process requests do not support native server callbacks.');
				}

				const work = async (_request: Request, ports?: BusinessRequestPorts) => {
					const intercepted = server ? await onRequest?.(request, server, ports) : undefined;

					if (intercepted instanceof Response) {
						return intercepted;
					}

					const response = await handler(request, server, ports);

					return (response as Response | null | undefined) ?? (await missingHtmlResponse());
				};

				return enter ? enter(request, work) : work(request);
			},
			path,
		);
}

function convertAppRoutesToBunRoutes<T = unknown>(
	routes: AppRouteMap,
	cors: CorsOptions = {},
	onRequest?: WebServerOptions<T>['onRequest'],
	track?: TrackRequest,
	enter?: WebServerOptions<T>['enter'],
	transport: TransportEntry<T> = directTransport(),
	budgets = createRequestBudgets(),
): Record<string, BunRouteHandler<T>> {
	const bunRoutes: Record<string, BunRouteHandler<T>> = Object.create(null);

	const middleware = createCorsMiddleware(cors);

	const defaultBudget = budgets.resolve();

	for (const [path, handler] of Object.entries(routes)) {
		const preflight = wrapRouteHandler<T>(
			(request) => budgets.present(request, () => middleware(request, missingHtmlResponse)),
			path,
			defaultBudget,
			onRequest,
			track,
			undefined,
			transport,
		);

		if (typeof handler === 'function') {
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

		const addMethod = (method: string, methodHandler: unknown) => {
			const callback =
				methodHandler instanceof Response ? () => methodHandler.clone() : methodHandler;

			if (typeof callback === 'function') {
				methods.set(
					method.toUpperCase(),
					wrapRouteHandler(
						callback as NativeRouteCallback<T>,
						path,
						budgets.resolve(callback),
						onRequest,
						track,
						enter,
						transport,
					),
				);
			}
		};

		if (handler instanceof Response) {
			for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH']) {
				addMethod(method, handler);
			}
		} else if (handler && typeof handler === 'object' && !Array.isArray(handler)) {
			for (const [method, methodHandler] of Object.entries(handler)) {
				addMethod(method, methodHandler);
			}
		}

		if (!methods.size) {
			continue;
		}

		const get = methods.get('GET');

		if (get && !methods.has('HEAD')) {
			methods.set('HEAD', get);
		}

		if (!methods.has('OPTIONS')) {
			methods.set('OPTIONS', preflight);
		}

		const allow = [...methods.keys()].join(', ');

		const methodNotAllowed = wrapRouteHandler<T>(
			(request) =>
				budgets.present(
					request,
					() => new Response(null, { status: 405, headers: { Allow: allow } }),
				),
			path,
			defaultBudget,
			undefined,
			track,
			undefined,
			transport,
		);

		// Let Bun select the path and populate params before checking its allowed methods.
		bunRoutes[path] = (request, server) =>
			(methods.get(request.method) ?? methodNotAllowed)(request, server);
	}

	return bunRoutes;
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

	const validate = (request: Request, _server: Server<T> | undefined): Response | undefined => {
		if (options.lifecycle?.isShuttingDown) {
			return new Response('Service Unavailable', { status: 503 });
		}

		// Bun can expose a relative URL for a malformed wire Host. Reject it before
		// application callbacks or middleware can interpret invalid transport metadata.
		if (!URL.canParse(request.url)) {
			return new Response('Bad Request', {
				status: 400,
				headers: { 'Cache-Control': 'no-store' },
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

	const environment = Object.freeze({ ...(options.env ?? process.env) });

	const responsePolicy = resolveHttpResponsePolicy(environment);

	if (options.cors) {
		resolveCorsConfig(options.cors);
	}

	const cors: CorsOptions = {
		...responsePolicy.cors,
		...options.cors,
		additionalAllowedHeaders: [
			...(responsePolicy.cors?.additionalAllowedHeaders ?? []),
			...(options.cors?.additionalAllowedHeaders ?? []),
		],
	};

	const budgets = createRequestBudgets({
		maxBodyBytes: responsePolicy.maxBodyBytes,
		maxUploadBytes: resolveMaxUploadBytes(
			environment.MAX_UPLOAD_BYTES?.trim() || environment.MAX_REQUEST_BODY_BYTES?.trim(),
		),
		nativeMaxBodyBytes: options.native?.maxRequestBodySize,
		nativeIdleTimeoutSeconds: options.native?.idleTimeout,
		deadlineMs: options.requestDeadlineMs,
		respond: options.respond,
	});

	const fallbackBudget = budgets.resolve(options.handle);

	const renderError = options.errorView;

	const active = new Set<Promise<unknown>>();

	const trackOwned: TrackRequest = (work) => {
		if (!options.lifecycle) {
			return work();
		}

		const running = work();

		active.add(running);

		return running.finally(() => {
			active.delete(running);
		});
	};

	const track: TrackRequest = (work) =>
		trackOwned(
			async () =>
				await runWithLogger(options.logger ?? appLogger, () =>
					runWithRequestMeta({ ...currentRequestMeta(), webErrorView: renderError }, work),
				),
		);

	const transport: TransportEntry<T> = {
		validate,
		meta: (request, server) => transportMeta(responsePolicy.proxyTrust, server, request),
	};

	const publicDir = resolve(options.publicDir ?? './public');

	const respond = budgets.present;

	const bunRoutes = options.routes
		? convertAppRoutesToBunRoutes(
				options.routes,
				cors,
				onRequest,
				track,
				options.enter,
				transport,
				budgets,
			)
		: undefined;

	const { websocket, ...native } = options.native ?? {};

	const configuration = {
		// Bun otherwise derives this from NODE_ENV, which production images often leave unset.
		development: !isProductionEnv(environment),
		...native,
		error: native.error ?? ((error: Error) => unhandledErrorResponse(error, options.logger)),
		maxRequestBodySize: budgets.maxRequestBodySize(),
		port: options.port,
		...(bunRoutes ? { routes: bunRoutes } : {}),
		async fetch(request: Request, server: Server<T>) {
			return enterTransportRequest(request, server, track, transport, fallbackBudget, async () => {
				const url = new URL(request.url);

				let assetAdmission = false;

				if (url.pathname.startsWith('/assets/')) {
					const intercepted = await onRequest?.(request, server);

					if (intercepted instanceof Response) {
						return respond(request, () => intercepted);
					}

					assetAdmission = true;
					try {
						const filePath = assertUrlPathUnderRoot(publicDir, url.pathname);

						const file = Bun.file(filePath);

						if (await file.exists()) {
							return respond(request, () => new Response(file));
						}
					} catch {
						return respond(request, missingHtmlResponse);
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
							(await options.handle?.(request, server, ports)) ?? (await missingHtmlResponse())
						);
					};

					if (options.enter) {
						return options.enter(request, work);
					}

					return await work(request);
				}

				return respond(request, missingHtmlResponse);
			});
		},
	};

	// Construct/spread user configuration before the native-only failure boundary.
	const nativeOptions = websocket
		? { ...configuration, websocket }
		: {
				...configuration,
				async fetch(request: Request, server: Server<T>) {
					return (await configuration.fetch(request, server)) ?? (await missingHtmlResponse());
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
				await draining;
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

/** Native transport descriptor owned by the same Application journal as persistence. */
export function webServerResource<T = unknown>(
	options: Omit<WebServerOptions<T>, 'lifecycle'>,
): import('@getstrata/core/contracts/application').ResourceSpec<Server<T>> {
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
		context: import('@getstrata/core/contracts/application').CleanupContext,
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
	readonly routes: AppRouteMap;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly requestDeadlineMs?: number | false;
}): ((request: Request) => Promise<Response>) & { drain(): Promise<void> } {
	const declarations = compileRouteMap(options.routes);

	const active = new Set<Promise<unknown>>();

	const track: TrackRequest = (work) => {
		const running = work();

		active.add(running);

		return running.finally(() => active.delete(running));
	};

	const policy = resolveHttpResponsePolicy(Object.freeze({ ...options.environment }));

	const budgets = createRequestBudgets({
		maxBodyBytes: policy.maxBodyBytes,
		maxUploadBytes: resolveMaxUploadBytes(
			options.environment.MAX_UPLOAD_BYTES?.trim() ||
				options.environment.MAX_REQUEST_BODY_BYTES?.trim(),
		),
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
			meta: () => ({ peerAddress: null, ipAddress: null, forwardedHostTrusted: false }),
		},
		budgets,
	);

	const patterns = Object.entries(routes)
		.map(([path, handler]) => {
			const value = declarations[path];

			if (
				value instanceof Blob ||
				(value &&
					typeof value === 'object' &&
					!(value instanceof Response) &&
					('dir' in value || Object.prototype.toString.call(value) === '[object HTMLBundle]'))
			) {
				throw new TypeError('In-process requests do not support native asset routes: ' + path);
			}

			const names: string[] = [];

			const rank: number[] = [];

			const parts = path
				.split('/')
				.slice(1)
				.map((part, index, all) => {
					if (part === '*' && index === all.length - 1) {
						rank.push(0);

						return '.*';
					}

					if (/^:[A-Za-z_]\w*$/.test(part)) {
						names.push(part.slice(1));
						rank.push(1);

						return '([^/]+)';
					}

					if (/[:*?()[\]{}\\]/.test(part)) {
						throw new TypeError('Unsupported in-process route pattern: ' + path);
					}

					rank.push(2);

					return part.replace(/[.*+?^{}()|[\]\\$]/g, '\\$&');
				});

			return { handler, expression: new RegExp('^/' + parts.join('/') + '
		})
		.sort((left, right) => {
			for (let index = 0; index < Math.max(left.rank.length, right.rank.length); index++) {
				const difference = (right.rank[index] ?? -1) - (left.rank[index] ?? -1);

				if (difference) {
					return difference;
				}
			}

			return 0;
		});

	const handle = async (request: Request): Promise<Response> => {
		const pathname = new URL(request.url).pathname;

		for (const { handler, expression, names } of patterns) {
			const match = expression.exec(pathname);

			if (!match) {
				continue;
			}

			const params: Record<string, string> = Object.create(null);

			try {
				names.forEach((name, index) => {
					params[name] = decodeURIComponent(match[index + 1] ?? '');
				});
			} catch {
				return new Response('Bad Request', { status: 400 });
			}
			Object.defineProperty(request, 'params', { value: params, configurable: true });

			const response = await handler(request);

			if (request.method !== 'HEAD') {
				return response;
			}

			await response.body?.cancel();

			return new Response(null, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
		}

		const missing = await missingHtmlResponse();

		if (request.method !== 'HEAD') {
			return missing;
		}

		await missing.body?.cancel();

		return new Response(null, {
			status: missing.status,
			statusText: missing.statusText,
			headers: missing.headers,
		});
	};

	return Object.assign(handle, {
		async drain() {
			await Promise.allSettled([...active]);
		},
	});
}
), names, rank };
		})
		.sort((left, right) => {
			for (let index = 0; index < Math.max(left.rank.length, right.rank.length); index++) {
				const difference = (right.rank[index] ?? -1) - (left.rank[index] ?? -1);

				if (difference) {
					return difference;
				}
			}

			return 0;
		});

	const handle = async (request: Request): Promise<Response> => {
		const pathname = new URL(request.url).pathname;

		for (const { path, expression, names } of patterns) {
			const match = expression.exec(pathname);

			if (!match) {
				continue;
			}

			const params: Record<string, string> = Object.create(null);

			try {
				names.forEach((name, index) => {
					params[name] = decodeURIComponent(match[index + 1]!);
				});
			} catch {
				return new Response('Bad Request', { status: 400 });
			}
			Object.defineProperty(request, 'params', { value: params, configurable: true });

			const response = await routes[path]!(request);

			if (request.method !== 'HEAD') {
				return response;
			}

			await response.body?.cancel();

			return new Response(null, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
		}

		const missing = await missingHtmlResponse();

		if (request.method !== 'HEAD') {
			return missing;
		}

		await missing.body?.cancel();

		return new Response(null, {
			status: missing.status,
			statusText: missing.statusText,
			headers: missing.headers,
		});
	};

	return Object.assign(handle, {
		async drain() {
			await Promise.allSettled([...active]);
		},
	});
}
