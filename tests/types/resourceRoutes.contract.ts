import type { AppRouteMap } from '@getstrata/bootstrap/contracts';
import type { HttpKernel } from '@getstrata/bootstrap/httpKernel';
import { defineModel, field } from '@getstrata/core/database/model';
import type { RouteHandler } from '@getstrata/core/http/middleware';
import { mergeRouteMaps, resourceRoutes } from '@getstrata/core/http/route';

const routes = resourceRoutes('/orders', {
	index: (_request: Request) => Response.json([]),
	show: (request) => Response.json({ id: request.params.id }),
});

const appRoutes: AppRouteMap = routes;

void appRoutes;
const get: RouteHandler<Request> | undefined = routes['/orders']?.GET;

void get;
const nativeServer = () => Bun.serve({ routes, fetch: () => new Response() });

void nativeServer;
const combined = mergeRouteMaps(routes, { '/health': { GET: () => new Response('ok') } });

combined['/health'].GET();
// @ts-expect-error No implicit custom action exposure.
resourceRoutes('/orders', { refund: () => new Response() });
resourceRoutes('/orders', {
	// @ts-expect-error Member actions require the declared id contract, not a different parameter.
	show: (request: Request & { params: { slug: string } }) => new Response(request.params.slug),
});

function kernelContract(kernel: HttpKernel) {
	return resourceRoutes('/orders', {
		show: kernel.route(
			(request: Request & { params: { id: string } }) => new Response(request.params.id),
			{ surface: 'web', auth: 'verified' },
		),
	});
}

void kernelContract;
const extra = { index: (_request: Request) => new Response(), refund: () => new Response() };

// @ts-expect-error Extra actions also fail when supplied through a variable.
resourceRoutes('/orders', extra);
// @ts-expect-error Omitted actions are not present in the inferred map.
routes['/orders/create'];

class Order extends defineModel({
	table: 'orders',
	fields: { id: field.number(), slug: field.string(), active: field.boolean() },
}) {}

function modelResourceContract(
	kernel: HttpKernel,
	memberRequest: Request & { params: { id: string } },
) {
	const orders = kernel.resource('/orders', {
		model: Order,
		policy: 'orders',
		key: 'slug',
		controller: {
			show(request, order, { database }) {
				const slug: string = order.get('slug');

				return Response.json({ slug, id: request.params.id, dialect: database.dialect });
			},
		},
		actions: { show: true },
	});

	const app: AppRouteMap = orders;

	void app;
	orders['/orders/:id'].GET(memberRequest);
	// @ts-expect-error Omitted methods do not appear in the expanded map.
	orders['/orders/:id'].DELETE;
	// @ts-expect-error Omitted paths do not appear in the expanded map.
	orders['/orders'];

	kernel.resource('/orders', {
		model: Order,
		policy: 'orders',
		// @ts-expect-error Model binding only accepts string and number fields.
		key: 'active',
		controller: { show: () => new Response() },
		actions: { show: true },
	});
	kernel.resource('/orders', {
		model: Order,
		policy: 'orders',
		// @ts-expect-error Selected actions must correspond to controller methods.
		controller: {},
		actions: { show: true },
	});
	kernel.resource('/orders', {
		model: Order,
		policy: 'orders',
		controller: {
			// @ts-expect-error A controller method must accept the model named by the resource.
			show: (_request, order: { sku: string }) => new Response(order.sku),
		},
		actions: { show: true },
	});
}

void modelResourceContract;
