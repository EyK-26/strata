import { routeHandler } from '@getstrata/bootstrap/testing';
import { definePolicies, Policy, routePolicy } from '@getstrata/core/auth/policy';
import {
	composeMiddleware,
	type Middleware,
	type RouteHandler,
} from '@getstrata/core/http/middleware';
import { withErrorHandling, withJsonErrorHandling } from '@getstrata/core/http/response';
import type { RouteRequest } from '@getstrata/core/http/route';
import { withMiddleware } from '@getstrata/core/http/routeMiddleware';
import { bindRouteModel } from '@getstrata/core/http/routeModelBinding';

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

	const bound = bindRouteModel(
		'id',
		async (_id, _req: ItemRequest) => ({ title: 'item' }),
		(req, item) => new Response(`${req.params.id}:${item.title}`),
	);

	const wrapped = [
		composeMiddleware(middleware)(handler),
		withMiddleware(middleware)(handler),
		withJsonErrorHandling(bound),
	] as const;

	const noWidening: Extract<(typeof wrapped)[number], RouteHandler> extends never ? true : false =
		true;

	void noWidening;
	for (const route of wrapped) {
		route(request);
	}

	const composed = withMiddleware(middleware)(handler);

	// @ts-expect-error Composition cannot erase required route parameters.
	composed(plain);
	bindRouteModel(
		// @ts-expect-error The parameter name must match the request contract.
		'slug',
		async (_id, _req: ItemRequest) => ({}),
		(req: ItemRequest) => new Response(req.params.id),
	);
}

class InvoicePolicy extends Policy {
	approveAll(user: { id: number } | null): boolean {
		return user !== null;
	}

	approve(user: { id: number } | null, invoice: { id: number }): boolean {
		return user !== null && invoice.id > 0;
	}
}

/** Route policies decide without a record: list and create, or an app's own record-less action. */
export function routePolicyContracts() {
	const policies = definePolicies({ invoices: new InvoicePolicy() });

	routePolicy(policies, 'invoices', 'approveAll');
	routePolicy(policies, 'invoices', 'viewAny');
	// @ts-expect-error An app action that needs a record is not a route action.
	routePolicy(policies, 'invoices', 'approve');
	// @ts-expect-error The action must exist on the resource's policy.
	routePolicy(policies, 'invoices', 'archive');
	// @ts-expect-error The resource must exist in the policy map.
	routePolicy(policies, 'invoice', 'viewAny');
}

export function routeMapContracts(
	compiled: import('@getstrata/core/contracts/di').AppRouteMap,
	plain: Request,
) {
	const declared: import('@getstrata/core/contracts/di').AppRouteDeclarations = {
		'/health': new Response('ok'),
		'/native': (_request: Request, _server: Bun.Server<undefined>) => new Response('ok'),
		'/assets/*': { dir: './public', statCache: true },
		'/disabled': false,
	};

	// A compiled map is a declaration: it composes again and a module hook can return it.
	const recomposed: import('@getstrata/core/contracts/di').AppRouteDeclarations = compiled;

	const notCompiled: import('@getstrata/core/contracts/di').AppRouteMap = {
		// @ts-expect-error a compiled map serves a bare Response as a method map.
		'/health': new Response('ok'),
	};

	// @ts-expect-error an entry may be absent, a method map or a native value: read it with routeHandler.
	void compiled['/native'](plain);

	const served: Promise<Response> = routeHandler(compiled, '/items', 'POST')(plain);

	// @ts-expect-error routeHandler reads only executable methods.
	routeHandler(compiled, '/items', 'TRACE');

	void [declared, recomposed, notCompiled, served];

	const unknownMethod: import('@getstrata/core/contracts/di').AppRouteDeclarations = {
		// @ts-expect-error TRACE is not an executable route method.
		'/items': { TRACE: () => new Response() },
	};

	const notAHandler: import('@getstrata/core/contracts/di').AppRouteDeclarations = {
		// @ts-expect-error a method entry must be a handler or a Response.
		'/items': { GET: 'list' },
	};

	const noResponse: import('@getstrata/core/contracts/di').AppRouteDeclarations = {
		// @ts-expect-error a handler must produce a Response.
		'/items': { GET: async () => 'list' },
	};

	void [unknownMethod, notAHandler, noResponse];
}
