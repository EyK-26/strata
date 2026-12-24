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

/** The framework's own kernel, compiled against source only; not executed. */
import type { HttpKernel } from '../../src/bootstrap/httpKernel';

type ItemRequest = RouteRequest<{ id: string }>;

export function routeHandlerContracts(
	kernel: HttpKernel,
	request: ItemRequest,
	plain: Request,
	server: Bun.Server<{ session: string }>,
	ports: import('@getstrata/bootstrap/contracts').BusinessRequestPorts,
): void {
	kernel.route(
		withJsonErrorHandling(async (req) => new Response(req.url)),
		{ throttle: 'login' },
	);
	kernel.route(withJsonErrorHandling(async (req) => new Response(req.url)));
	kernel.route(withErrorHandling(async (req) => new Response(req.url)));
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
		kernel.route(handler),
		kernel.route(handler, { auth: 'required' }),
		kernel.route(handler, { surface: 'web' }),
		kernel.route(handler, { surface: 'web', auth: 'guest' }),
		kernel.route(handler, { surface: 'web', auth: 'public-read' }),
		kernel.route(handler, { surface: 'web', auth: 'verified' }),
		kernel.route(handler, { surface: 'web', auth: 'required' }),
		kernel.route(handler, { surface: 'web', auth: 'verified' }),
		kernel.route(handler, { surface: 'web', auth: 'verified', passwordConfirm: true }),
		kernel.route(handler, { surface: 'web', auth: 'verified', ability: 'items:read' }),
		kernel.route(handler, { surface: 'web', auth: 'verified', admin: true }),
		kernel.route(handler, { auth: 'required' }),
		kernel.route(handler, { auth: 'verified' }),
		kernel.route(handler, { auth: 'public-read' }),
		kernel.route(handler, { auth: 'required', admin: true }),
		kernel.route(handler, { auth: 'required', ability: 'items:read' }),
		kernel.route(handler, { policy: { resource: 'item', action: 'viewAny' } }),
		kernel.route(handler, { throttle: 'login' }),
		kernel.route(handler, { signed: true }),
		kernel.route(handler, { throttle: 'register' }),
		kernel.route(handler, { surface: 'web', throttle: 'login', onThrottled: handler }),
		kernel.route(handler, { surface: 'web', throttle: 'register', onThrottled: handler }),
		kernel.route(withJsonErrorHandling(bound), { auth: 'public-read' }),
	] as const;

	const noWidening: Extract<(typeof wrapped)[number], RouteHandler> extends never ? true : false =
		true;

	void noWidening;
	for (const route of wrapped) {
		route(request);
	}

	// @ts-expect-error Kernel wrappers cannot erase required route parameters.
	kernel.route(handler, { surface: 'web' })(plain);
	// @ts-expect-error Narrow handlers cannot be widened through an explicit type argument.
	kernel.route<Request>(handler);
	// @ts-expect-error A response handler must return a Response.
	kernel.route((req: ItemRequest) => req.params.id, { surface: 'web' });
	// Plain Request handlers remain supported.
	const legacy: RouteHandler = kernel.route((req: Request) => new Response(req.url), {
		surface: 'web',
	});

	legacy(plain);
	const native = kernel.route(
		(req: Request, selected) => {
			const samePorts: typeof ports = selected;

			void samePorts;

			return new Response(req.url);
		},
		{ surface: 'web' },
	);

	native(plain, server);
	native(plain, ports);
	const bunHandler: (
		request: Request,
		server: Bun.Server<{ session: string }>,
	) => Response | Promise<Response> = native;

	void bunHandler;
	const nativeOptions = {
		fetch: native,
		routes: { '/items': native },
	} satisfies Parameters<typeof Bun.serve<{ session: string }>>[0];

	void nativeOptions;
	// @ts-expect-error Native compatibility must not admit arbitrary second arguments.
	native(plain, { database: ports.database });
	// @ts-expect-error Native compatibility must preserve required route parameters.
	kernel.route(handler, { surface: 'web' })(plain, server);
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
export function routePolicyContracts(kernel: HttpKernel, plain: Request) {
	const handler = async (_request: Request) => new Response(plain.url);

	const policies = definePolicies({ invoices: new InvoicePolicy() });

	kernel.route(handler, { policy: { resource: 'invoices', action: 'viewAny' } });
	kernel.route(handler, { policy: { resource: 'invoices', action: 'create' } });
	kernel.route(handler, { policy: routePolicy(policies, 'invoices', 'approveAll') });
	kernel.route(handler, { policy: routePolicy(policies, 'invoices', 'viewAny') });
	// @ts-expect-error A collection is authorized by viewAny; view decides for one record.
	kernel.route(handler, { policy: { resource: 'invoices', action: 'view' } });
	// @ts-expect-error A route has no record to update.
	kernel.route(handler, { policy: { resource: 'invoices', action: 'update' } });
	// @ts-expect-error A route has no record to delete.
	kernel.route(handler, { policy: { resource: 'invoices', action: 'delete' } });
	// @ts-expect-error An app action reaches a route only through routePolicy.
	kernel.route(handler, { policy: { resource: 'invoices', action: 'approveAll' } });
}

export function routeDeclarationContracts(
	kernel: HttpKernel,
	page: import('bun').HTMLBundle,
	file: import('bun').BunFile,
) {
	const handler = async (request: Request) => new Response(request.url);

	const declared: import('@getstrata/core/contracts/di').AppRouteDeclarations = {
		'/items': { GET: kernel.route(handler), POST: kernel.route(handler) },
		'/health': new Response('ok'),
		'/native': (_request: Request, _server: Bun.Server<undefined>) => new Response('ok'),
		'/page': page,
		'/file': file,
		'/assets/*': { dir: './public', statCache: true },
		'/disabled': false,
	};

	const compiled: import('@getstrata/core/contracts/di').AppRouteMap = {
		'/items': { GET: kernel.route(handler), POST: new Response('created', { status: 201 }) },
		'/native': (_request: Request, _server: Bun.Server<undefined>) => new Response('ok'),
		'/upgrade': (request: Request, server: Bun.Server<undefined>) =>
			server.upgrade(request) ? undefined : new Response('Upgrade required', { status: 400 }),
		'/page': page,
		'/disabled': false,
	};

	void [declared, compiled];

	const unknownMethod: import('@getstrata/core/contracts/di').AppRouteDeclarations = {
		// @ts-expect-error TRACE is not an executable route method.
		'/items': { TRACE: kernel.route(handler) },
	};

	void unknownMethod;
}
