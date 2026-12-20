import { currentRequestMeta, resolveRequestId, runWithRequestMeta } from './requestMetaContext';

type Middleware = (request: Request, next: () => Promise<Response>) => Promise<Response>;

type RouteHandler<TRequest extends Request = Request, TArguments extends unknown[] = []> = (
	request: TRequest,
	...arguments_: TArguments
) => Response | Promise<Response>;

function isRouteHandler(value: unknown): value is RouteHandler<Request, unknown[]> {
	return typeof value === 'function';
}

function isMethodRouteMap(
	value: unknown,
): value is Record<string, RouteHandler<Request, unknown[]>> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}

	const entries = Object.entries(value);

	return entries.length > 0 && entries.every(([, handler]) => isRouteHandler(handler));
}

/** Plain JavaScript or an `any` cast can return a non-Response, which would become an empty 200. */
function assertResponse(value: unknown): Response {
	if (value instanceof Response) {
		return value;
	}

	const route = currentRequestMeta().routeTemplate ?? 'unknown route';

	throw new TypeError(
		`The handler for ${route} returned ${value === null ? 'null' : typeof value} instead of a Response.`,
	);
}

function composeMiddleware(...middleware: Middleware[]) {
	return <TRequest extends Request = Request, TArguments extends unknown[] = []>(
		handler: RouteHandler<TRequest, TArguments>,
	): ((request: TRequest, ...arguments_: TArguments) => Promise<Response>) => {
		if (!middleware.length) {
			return async (request, ...args) => assertResponse(await handler(request, ...args));
		}

		return (request: TRequest, ...arguments_: TArguments) => {
			let index = 0;

			const dispatch = (): Promise<Response> => {
				try {
					while (index < middleware.length) {
						const current = middleware[index++];

						// A hole in a sparse list is skipped; it must never end the chain early.
						if (current) {
							return Promise.resolve(current(request, dispatch));
						}
					}

					return Promise.resolve(handler(request, ...arguments_)).then(assertResponse);
				} catch (error) {
					return Promise.reject(error);
				}
			};

			return dispatch();
		};
	};
}

async function requestIdMiddleware(
	request: Request,
	next: () => Promise<Response>,
): Promise<Response> {
	const requestId = resolveRequestId(request);

	const response = await runWithRequestMeta({ ...currentRequestMeta(), request, requestId }, next);

	const result = new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});

	result.headers.set('x-request-id', requestId);

	return result;
}

type AnyRouteFunction = (...arguments_: never[]) => Response | Promise<Response>;

type Callable = (...arguments_: never[]) => unknown;

type CheckedRoute<Value> = Value extends Callable
	? Value extends AnyRouteFunction
		? Value
		: never
	: Value extends Readonly<Record<string, Callable>>
		? Value extends Readonly<Record<string, AnyRouteFunction>>
			? Value
			: never
		: Value;

/**
 * What wrapping does to a callable route: the parameters are kept and the result is awaited,
 * and any middleware may answer with its own Response instead of calling the handler.
 */
type WrappedRouteFunction<THandler> = THandler extends (
	request: infer TRequest,
	...arguments_: infer TArguments
) => infer TResult
	? (request: TRequest, ...arguments_: TArguments) => Promise<Awaited<TResult> | Response>
	: never;

/** A route-map entry after wrapping: handlers and method maps of handlers are wrapped. */
type WrappedRoute<TValue> = TValue extends AnyRouteFunction
	? WrappedRouteFunction<TValue>
	: TValue extends Readonly<Record<string, AnyRouteFunction>>
		? { [Method in keyof TValue]: WrappedRouteFunction<TValue[Method]> }
		: TValue;

type WrappedRoutes<TRoutes> = { [Path in keyof TRoutes]: WrappedRoute<TRoutes[Path]> };

/** Wrap one handler; it keeps its parameters and resolves to its result or a middleware Response. */
function wrapRouteHandler<THandler extends AnyRouteFunction>(
	handler: THandler,
	middleware: Middleware[],
): WrappedRouteFunction<THandler>;

/** Wrap every handler of a method map whose entries are all handlers. */
function wrapRouteHandler<TMethods extends Readonly<Record<string, AnyRouteFunction>>>(
	handler: TMethods,
	middleware: Middleware[],
): WrappedRoute<TMethods>;

/** Any other value (a static Response, metadata, a mixed method map) is returned unchanged. */
function wrapRouteHandler<TValue>(
	handler: TValue extends Callable | Readonly<Record<string, Callable>> ? never : TValue,
	middleware: Middleware[],
): TValue;

function wrapRouteHandler(handler: unknown, middleware: Middleware[]): unknown {
	if (isMethodRouteMap(handler)) {
		const wrapped: Record<string, RouteHandler<Request, unknown[]>> = {};

		for (const [method, routeHandler] of Object.entries(handler)) {
			wrapped[method] = composeMiddleware(...middleware)(routeHandler);
		}

		return wrapped;
	}

	if (isRouteHandler(handler)) {
		return composeMiddleware(...middleware)(handler);
	}

	return handler;
}

/** Wrap every route of a map, recording each route's template for the request metadata. */
function applyMiddlewareToRoutes<TRoutes extends Record<string, unknown>>(
	routes: TRoutes & { [Path in keyof TRoutes]: CheckedRoute<TRoutes[Path]> },
	middleware: Middleware[],
): WrappedRoutes<TRoutes>;

function applyMiddlewareToRoutes(
	routes: Record<string, unknown>,
	middleware: Middleware[],
): Record<string, unknown> {
	const wrapped: Record<string, unknown> = {};

	for (const [path, routeHandler] of Object.entries(routes)) {
		const identity: Middleware = async (_request, next) =>
			await runWithRequestMeta({ ...currentRequestMeta(), routeTemplate: path }, next);

		wrapped[path] = wrapRouteHandler(routeHandler, [identity, ...middleware]);
	}

	return wrapped;
}

export type { Middleware, RouteHandler, WrappedRoute, WrappedRouteFunction, WrappedRoutes };
export { applyMiddlewareToRoutes, composeMiddleware, requestIdMiddleware, wrapRouteHandler };
