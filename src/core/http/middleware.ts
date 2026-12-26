import { currentRequestMeta } from './requestMetaContext';

type Middleware = (request: Request, next: () => Promise<Response>) => Promise<Response>;

type RouteHandler<TRequest extends Request = Request, TArguments extends unknown[] = []> = (
	request: TRequest,
	...arguments_: TArguments
) => Response | Promise<Response>;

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

export type { Middleware, RouteHandler };
export { composeMiddleware };
