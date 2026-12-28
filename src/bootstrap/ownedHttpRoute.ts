import { createServiceToken } from '#core/contracts/token';
import { currentRequestMeta } from '#core/http/requestMetaContext';

import type { HttpPersistenceOptions, RouteEntry } from './persistenceContracts';

export const HTTP_PERSISTENCE_OPTIONS = createServiceToken<HttpPersistenceOptions>(
	'bootstrap.httpPersistence',
);

export type ComposedRouteHandler<T extends Request = Request> = (
	request: T,
) => Response | Promise<Response>;

/** Reject malformed JavaScript handlers before metadata inspection or wrapper effects. */
export function assertHttpHandler(
	handler: unknown,
): asserts handler is (...args: never[]) => unknown {
	if (typeof handler !== 'function') {
		throw new TypeError('HTTP route handler must be a function.');
	}
}

const servedRoutes = new WeakSet<object>();

/** The transport limits the body and records the request, so no route runs outside it. */
function assertServed(request: Request): void {
	const meta = currentRequestMeta();

	if (!meta.transport || meta.request !== request) {
		throw new Error('A composed route answers only the requests a server gives it.');
	}
}

export function ownedHttpRoute<T extends Request>(
	entry: RouteEntry<T>,
	enter: (request: T, entry: RouteEntry<T>) => Promise<Response>,
): ComposedRouteHandler<T> {
	assertHttpHandler(entry);
	assertHttpHandler(enter);
	const route = (request: T) => {
		assertServed(request);

		return enter(request, entry);
	};

	servedRoutes.add(route);

	return route;
}

/** Whether a handler is a composed route, which a server may register. */
export function isServedRoute(
	handler: unknown,
): handler is (request: Request) => Promise<Response> {
	return typeof handler === 'function' && servedRoutes.has(handler);
}

/** Pure public/operational response policy; persistence probes enter their own explicit invocations. */
export function ownedPublicHttpRoute<T extends Request>(
	handler: (request: T) => Response | Promise<Response>,
	enter: (request: T, work: (request: T) => Response | Promise<Response>) => Promise<Response>,
) {
	assertHttpHandler(handler);
	assertHttpHandler(enter);
	const route = (request: T) => {
		assertServed(request);

		return enter(request, handler);
	};

	servedRoutes.add(route);

	return route;
}
