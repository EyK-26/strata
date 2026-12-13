import {
	applyMiddlewareToRoutes,
	composeMiddleware,
	type RouteHandler,
	wrapRouteHandler,
} from '@getstrata/core/http/middleware';

function contracts(request: Request, server: { port: number }) {
	const single: RouteHandler = () => new Response('single');

	const singleWrapped = composeMiddleware()(single);

	singleWrapped(request);
	// @ts-expect-error Legacy one-argument handlers do not gain arbitrary arguments.
	singleWrapped(request, server);

	const required = composeMiddleware()(
		(request: Request, native: { port: number }) =>
			new Response(`${request.method}:${native.port}`),
	);

	required(request, server);
	// @ts-expect-error Required native callback arguments remain required.
	required(request);
	// @ts-expect-error Native callback argument types are not erased to unknown.
	required(request, { port: 'invalid' });

	return required;
}

async function wrappedContracts(request: Request, server: { port: number }) {
	const handler = Object.assign(
		(request: Request, native: { port: number }) => new Response(`${request.url}:${native.port}`),
		{ meta: 'lost when wrapped' },
	);

	const wrapped = wrapRouteHandler(handler, []);

	// @ts-expect-error A middleware endpoint must return a Response.
	wrapRouteHandler((_request: Request) => 'wrong', []);
	// @ts-expect-error Invalid method maps cannot fall back to the static overload.
	wrapRouteHandler({ GET: async () => ({ value: 1 }) }, []);
	// @ts-expect-error A route map must preserve the response contract at each path.
	applyMiddlewareToRoutes({ '/wrong': () => 204 }, []);

	const response: Response = await wrapped(request, server);

	// @ts-expect-error Required native callback arguments remain required.
	wrapped(request);
	// @ts-expect-error The wrapper is a new function: properties of the handler are not carried over.
	void wrapped.meta;

	const methods = wrapRouteHandler({ GET: (_request: Request) => new Response('get') }, []);

	const fromMap: Response = await methods.GET(request);

	const fixed = new Response('static');

	const unchanged: Response = wrapRouteHandler(fixed, []);

	const routes = applyMiddlewareToRoutes(
		{
			'/static': fixed,
			'/one': (_request: Request) => new Response('one'),
			'/methods': {
				POST: (_request: Request, native: { port: number }) => new Response(`${native.port}`),
			},
			'/mixed': { GET: fixed, POST: (_request: Request) => new Response('post') },
		},
		[],
	);

	const staticRoute: Response = routes['/static'];

	const one: Response = await routes['/one'](request);

	const post: Response = await routes['/methods'].POST(request, server);

	// @ts-expect-error Mixed method maps are not wrapped, so their entries keep their own types.
	const mixed: Promise<Response> = routes['/mixed'].GET;

	return [response, fromMap, unchanged, staticRoute, one, post, mixed];
}

void contracts;
void wrappedContracts;
