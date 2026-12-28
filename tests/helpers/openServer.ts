import type { Server } from 'bun';

import { resolveHttpResponsePolicy } from '#bootstrap/httpResponsePolicy';
import { isServedRoute, ownedPublicHttpRoute } from '#bootstrap/ownedHttpRoute';
import { routeRecord, writeRouteRecord } from '#bootstrap/routeRecord';
import {
	createInProcessHandler,
	createTransport,
	type HttpTransport,
	openWebServer,
	type WebServerOptions,
} from '#bootstrap/web/server';
import type { LifecycleCoordinator } from '#core/lifecycle/gracefulShutdown';

type Environment = Readonly<Record<string, string | undefined>>;

/** Route maps as a test writes them: handlers may be plain functions. */
type Routes = Readonly<Record<string, unknown>>;

type Described<Options> = Omit<Options, 'policy' | 'routes'> & {
	readonly policy?: HttpTransport['policy'];
	/** The settings the response policy comes from; an application with views when omitted. */
	readonly env?: Environment;
	readonly routes?: Routes;
};

export type ServeOptions = Described<Omit<WebServerOptions, 'port'>> & { readonly port?: number };

/** A plain handler as a public route that adds no response policy and keeps its route record. */
export function publicRoute(handler: unknown): unknown {
	if (typeof handler !== 'function' || isServedRoute(handler)) {
		return handler;
	}

	const composed = ownedPublicHttpRoute(
		(request: Request) => handler(request) as Response | Promise<Response>,
		async (request, work) => await work(request),
	);

	const record = routeRecord(handler);

	if (record) {
		writeRouteRecord(composed, record);
	}

	return composed;
}

function publicRoutes(routes: Routes): HttpTransport['routes'] {
	return Object.fromEntries(
		Object.entries(routes).map(([path, value]) => [
			path,
			value && Object.getPrototypeOf(value) === Object.prototype
				? Object.fromEntries(
						Object.entries(value).map(([method, handler]) => [method, publicRoute(handler)]),
					)
				: publicRoute(value),
		]),
	) as HttpTransport['routes'];
}

function described<Options extends { env?: Environment }>({
	env,
	policy,
	routes,
	...options
}: Options & { policy?: HttpTransport['policy']; routes?: Routes }) {
	return {
		...options,
		policy: policy ?? resolveHttpResponsePolicy({ FRONTEND_MODE: 'react', ...env }),
		...(routes ? { routes: publicRoutes(routes) } : {}),
	};
}

/** What a server is opened with: a free port of this machine, unless the test says otherwise. */
export function serverOptions(options: ServeOptions = {}): WebServerOptions {
	return { port: 0, hostname: '127.0.0.1', ...described(options) };
}

/** The server an application opens. */
export function openServer(options: ServeOptions = {}) {
	return openWebServer(serverOptions(options));
}

export function serve(options: ServeOptions = {}): Server<unknown> {
	return openServer(options).server;
}

/** A server that stops and drains in the phases of a shutdown, as an application's does. */
export function serveUnder(
	lifecycle: LifecycleCoordinator,
	options: ServeOptions = {},
): Server<unknown> {
	const web = openServer(options);

	const name = `http:${crypto.randomUUID()}`;

	lifecycle.register(`${name}:stop`, (context) => web.stop(context), 'stop');
	lifecycle.register(`${name}:drain`, () => web.drain(), 'drain');

	return web.server;
}

/** The in-process handler over the same description as a server. */
export function inProcess(options: Described<HttpTransport>) {
	return createInProcessHandler(described(options));
}

/** The route table a server registers, for a test that listens with Bun itself. */
export function bunRoutes(routes: Routes, options: Described<HttpTransport> = {}) {
	return createTransport(described({ ...options, routes }), {
		socket: false,
		active: new Set(),
		isStopping: () => false,
	}).handlers;
}
