import { createServiceToken } from '#core/contracts/token';

import type {
	BusinessRequestPorts,
	HttpPersistenceOptions,
	RouteEntry,
} from './persistenceContracts';

export const HTTP_PERSISTENCE_OPTIONS = createServiceToken<HttpPersistenceOptions>(
	'bootstrap.httpPersistence',
);

export interface ComposedRouteHandler<T extends Request = Request> {
	(request: T): Response | Promise<Response>;
	<TData>(request: T, server: Bun.Server<TData>): Response | Promise<Response>;
}

// biome-ignore lint/suspicious/noConfusingVoidType: request hooks may return no interception.
type Interception = Response | void;

/** A hook ahead of the route; a public route has no ports to give it. */
type BeforeRoute = (ports?: BusinessRequestPorts) => Interception | Promise<Interception>;

// A method type, so that the dispatch of a route with its own request type is one.
type OwnedRouteDispatch = {
	dispatch(request: Request, before?: BeforeRoute): Promise<Response>;
}['dispatch'];

/** Reject malformed JavaScript handlers before metadata inspection or wrapper effects. */
export function assertHttpHandler(
	handler: unknown,
): asserts handler is (...args: never[]) => unknown {
	if (typeof handler !== 'function') {
		throw new TypeError('HTTP route handler must be a function.');
	}
}

const routeDispatches = new WeakMap<object, OwnedRouteDispatch>();

export function ownedHttpRoute<T extends Request>(
	entry: RouteEntry<T>,
	enter: (request: T, entry: RouteEntry<T>) => Promise<Response>,
): ComposedRouteHandler<T> {
	assertHttpHandler(entry);
	assertHttpHandler(enter);
	/** The route inside work that is open already. */
	const within = (request: T, ports: BusinessRequestPorts) =>
		entry(request, (work) => work(request, ports));

	const dispatch = (request: T, before?: BeforeRoute) =>
		!before
			? enter(request, entry)
			: enter(request, (_request, open) =>
					open(async (req, ports) => {
						const intercepted = await before(ports);

						return intercepted instanceof Response ? intercepted : within(req, ports);
					}),
				);

	const route = (request: T) => dispatch(request);

	routeDispatches.set(route, dispatch);

	return route;
}

export async function dispatchOwnedRoute(
	handler: unknown,
	request: Request,
	before: BeforeRoute,
): Promise<Response | undefined> {
	return readOwnedRouteDispatch(handler)?.(request, before);
}

/** Transport binds the dispatch of each registered route at construction. */
export function readOwnedRouteDispatch(handler: unknown): OwnedRouteDispatch | undefined {
	return typeof handler === 'function' ? routeDispatches.get(handler) : undefined;
}

/** Pure public/operational response policy; persistence probes enter their own explicit invocations. */
export function ownedPublicHttpRoute<T extends Request>(
	handler: (request: T) => Response | Promise<Response>,
	enter: (request: T, work: (request: T) => Response | Promise<Response>) => Promise<Response>,
) {
	assertHttpHandler(handler);
	assertHttpHandler(enter);
	const dispatch = (request: T, before?: BeforeRoute) =>
		!before
			? enter(request, handler)
			: enter(request, async (req) => {
					const intercepted = await before();

					return intercepted instanceof Response ? intercepted : handler(req);
				});

	const route = (request: T) => dispatch(request);

	routeDispatches.set(route, dispatch);

	return route;
}
