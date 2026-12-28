import { composeMiddleware, type Middleware, type RouteHandler } from '#core/http/middleware';
import { withErrorHandling } from '#core/http/response';
import type { RouteRequest } from '#core/http/route';

import { withJsonErrorHandling } from '../helpers/jsonErrors';
import { routeHandler } from '../helpers/routeHandler';

/** Compiled against both source and packed public declarations; not executed. */
type ItemRequest = RouteRequest<{ id: string }>;

export function routeHandlerContracts(request: ItemRequest, plain: Request): void {
	const noArgs = withErrorHandling(() => new Response('ok'));

	noArgs();
	const manyArgs = withJsonErrorHandling(
		(code: number, title: string) => new Response(title, { status: code }),
	);

	manyArgs(200, 'ok');
	const handler: RouteHandler<ItemRequest> = (req) => new Response(req.params.id);

	const middleware: Middleware = async (_req, next) => next();

	const wrapped = [
		composeMiddleware(middleware)(handler),
		composeMiddleware(middleware)(handler),
		withJsonErrorHandling(handler),
	] as const;

	const noWidening: Extract<(typeof wrapped)[number], RouteHandler> extends never ? true : false =
		true;

	void noWidening;
	for (const route of wrapped) {
		route(request);
	}

	const composed = composeMiddleware(middleware)(handler);

	// @ts-expect-error Composition cannot erase required route parameters.
	composed(plain);
}

export function routeMapContracts(
	compiled: import('#core/contracts/di').AppRouteMap,
	plain: Request,
) {
	const declared: import('#core/contracts/di').AppRouteMap = {
		'/health': () => new Response('ok'),
		'/assets/*': { dir: './public', statCache: true },
		'/disabled': false,
	};

	// @ts-expect-error an entry may be absent, a method map or a native value: read it with routeHandler.
	void compiled['/health'](plain);

	const served: Promise<Response> = routeHandler(compiled, '/items', 'POST')(plain);

	// @ts-expect-error routeHandler reads only executable methods.
	routeHandler(compiled, '/items', 'TRACE');

	void [declared, served];

	const unknownMethod: import('#core/contracts/di').AppRouteMap = {
		// @ts-expect-error TRACE is not an executable route method.
		'/items': { TRACE: () => new Response() },
	};

	const notAHandler: import('#core/contracts/di').AppRouteMap = {
		// @ts-expect-error a method entry must be a handler.
		'/items': { GET: 'list' },
	};

	const staticReply: import('#core/contracts/di').AppRouteMap = {
		// @ts-expect-error a route is a handler or a native value.
		'/items': new Response('ok'),
	};

	const noResponse: import('#core/contracts/di').AppRouteMap = {
		// @ts-expect-error a handler must produce a Response.
		'/items': { GET: async () => 'list' },
	};

	void [unknownMethod, notAHandler, staticReply, noResponse];
}
