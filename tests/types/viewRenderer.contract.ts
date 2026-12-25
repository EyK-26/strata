import { CORE_VIEW_RENDERER_TOKEN, type ViewRenderer } from '@getstrata/core/view';
import { createPageResponder } from '@getstrata/core/view/navigation';

import type { ServiceContainer } from '../../src/core/contracts/container';

function viewContract(container: ServiceContainer, renderer: ViewRenderer): void {
	container.set(CORE_VIEW_RENDERER_TOKEN, renderer);
	const response: Promise<Response> = container
		.resolve(CORE_VIEW_RENDERER_TOKEN)
		.render('orders', {}, { layout: false, headers: new Headers(), status: 422 });

	void response;
	const scoped = renderer.namespace('orders', {
		headers: new Headers({ 'Cache-Control': 'private, no-store' }),
	});

	// @ts-expect-error Header defaults require native header values.
	renderer.namespace('orders', { headers: { 'X-Invalid': false } });
	const scopedResponse: Promise<Response> = scoped.render('show', {}, { status: 200 });

	void scopedResponse;
	// @ts-expect-error Rendering stays explicit and requires a template name.
	scoped.render();
	// @ts-expect-error Scoped rendering preserves layout types.
	scoped.render('show', {}, { layout: true });
	// @ts-expect-error Typed view DI tokens reject unrelated services.
	container.set(CORE_VIEW_RENDERER_TOKEN, {});
	// @ts-expect-error Layout selection is a template name or false.
	renderer.render('orders', {}, { layout: true });
}

interface OrderProps {
	readonly order: { readonly id: string };
}

type AppPages = {
	'orders/index': { readonly orders: readonly OrderProps['order'][] };
	'orders/show': OrderProps;
	'orders/empty': { readonly notice?: string };
	dashboard: Record<never, never>;
};

function typedPagesContract(renderer: ViewRenderer): void {
	const pages = renderer.withPages<AppPages>();

	const respond = createPageResponder(pages, 'version');

	const req = new Request('https://strata.test');

	void respond(req, 'dashboard');
	void respond(req, 'orders/show', { order: { id: '7' } });
	// @ts-expect-error Opting in cannot bypass the declared page map.
	void respond(req, 'orders/missing', {});
	// @ts-expect-error Public page props retain their declared field types.
	void respond(req, 'orders/show', { order: { id: 7 } });
	// @ts-expect-error Required props stay mandatory.
	void respond(req, 'orders/show');

	void pages.render('orders/show', { order: { id: '7' } }, { status: 200 });
	void pages.render('orders/empty');
	void pages.render('dashboard');
	// @ts-expect-error A typed page map rejects unlisted page names.
	void pages.render('orders/missing', {});
	// @ts-expect-error A page whose props have required fields needs its data.
	void pages.render('orders/show');
	// @ts-expect-error Props are checked against the page's declared type.
	void pages.render('orders/show', { order: { id: 7 } });

	const orders = pages.namespace('orders');

	void orders.render('show', { order: { id: '7' } });
	void orders.render('empty', {}, { layout: false });
	// @ts-expect-error A namespace narrows names to the pages under its prefix.
	void orders.render('dashboard');
	// @ts-expect-error Namespaced props stay checked.
	void orders.render('index', { orders: [{ id: 1 }] });

	// The default map stays open: any name, optional props.
	void renderer.namespace('anything').render('page');
	void renderer.render('page', { anything: true });
}

void viewContract;
void typedPagesContract;
