import { expect, test } from 'bun:test';

import { ConfigStore, ServiceContainer } from '@getstrata/core/contracts/container';
import {
	createCsrfTokenCookie,
	csrfTokenOptionsFromEnvironment,
} from '@getstrata/core/http/csrfToken';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { CORE_VIEW_RENDERER_TOKEN, ViewRenderer } from '@getstrata/core/view';

import { CORE_VIEW_TOKEN, createViewProvider } from '../../src/bootstrap/viewProvider';

function engine() {
	return {
		async render(name: string, data: Record<string, unknown> = {}) {
			if (!['page', 'orders/show', 'products/show'].includes(name)) {
				throw new Error('Unknown page');
			}

			const prefix = name.includes('/') ? `${name.split('/')[0]}:` : '';

			return `<p>${prefix}${String(data.title ?? '')}</p>`;
		},
	};
}

test('native HTML responses preserve rendered output, status and copied headers', async () => {
	const renderer = new ViewRenderer(engine());

	const headers = new Headers({ 'X-Page': 'admin', 'Content-Type': 'application/json' });

	const response = await renderer.render(
		'page',
		{ title: 'Rendered by the app' },
		{ status: 422, statusText: 'Invalid', headers },
	);

	expect(response.status).toBe(422);
	expect(response.statusText).toBe('Invalid');
	expect(response.headers.get('X-Page')).toBe('admin');
	expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
	expect(headers.get('Content-Type')).toBe('application/json');
	expect(await response.text()).toBe('<p>Rendered by the app</p>');
});

test('default HTML headers are owned by each response', async () => {
	const renderer = new ViewRenderer(engine());

	const first = await renderer.render('page');

	first.headers.set('Content-Type', 'text/plain');
	first.headers.append('Set-Cookie', 'example=1');

	const second = await renderer.render('page');

	expect(second.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
	expect(second.headers.getSetCookie()).toEqual([]);
});

test('template failures propagate instead of producing a successful blank page', async () => {
	const renderer = new ViewRenderer(engine());

	await expect(renderer.render('missing')).rejects.toThrow();
});

test('a typed page map keeps the engine, layout and data of the renderer it came from', async () => {
	const calls: unknown[] = [];

	const renderer = new ViewRenderer(
		{
			async render(name, data, options) {
				calls.push([name, data, options?.layout]);

				return '<p>typed</p>';
			},
		},
		'admin',
	);

	const data = { title: 'Order 7' };

	const typed = renderer.withPages<{ 'orders/show': { title: string } }>();

	expect(typed).toBeInstanceOf(ViewRenderer);
	expect(await (await typed.render('orders/show', data)).text()).toBe('<p>typed</p>');
	await typed.namespace('orders').render('show', data);
	expect(calls).toEqual([
		['orders/show', data, 'admin'],
		['orders/show', data, 'admin'],
	]);
	expect(calls[0]).toContain(data);
});

test('two app providers and interleaved requests retain isolated shared data', async () => {
	const env = { APP_ENV: 'test', FRONTEND_MODE: 'react' };

	const previousMode = process.env.FRONTEND_MODE;

	process.env.FRONTEND_MODE = 'api';
	try {
		const containers = [new ServiceContainer(), new ServiceContainer()];

		for (const [index, container] of containers.entries()) {
			const provider = createViewProvider({
				env,
				renderPage: (_name, props) => {
					const user = props.currentUser as { email: string };

					const flash = props.flash as { message: string };

					return `<p>${user.email}:${props.app}:${props.cspNonce}:${props.csrfToken}:${flash.message}</p>`;
				},
				data: {
					userKey: 'currentUser',
					extra: { app: `app${index}` },
					loadUser: async (_container, request) => {
						if (!request) {
							throw new Error('Expected request context');
						}

						await Bun.sleep(request?.url.endsWith('slow') ? 10 : 1);

						return { email: new URL(request.url).pathname.slice(1) };
					},
				},
			});

			if (!provider.register) {
				throw new Error('Expected view registration');
			}

			await provider.register({
				container,
				config: new ConfigStore(),
				dependencies: { container },
				invoke: () => {
					throw new Error('This structural provider test must not invoke persistence.');
				},
				onCleanup() {},
			});
			expect(typeof container.resolve(CORE_VIEW_TOKEN).render).toBe('function');
		}

		const csrf = Array.from({ length: 8 }, () =>
			createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(env)),
		);

		const result = await Promise.all(
			csrf.map((proof, index) => {
				const actor = index % 2 ? `actor${index}` : `actor${index}-slow`;

				return runWithRequestMeta(
					{
						ipAddress: null,
						userAgent: null,
						request: new Request(`http://test/${actor}`, {
							headers: { cookie: proof.cookie },
						}),
						resolveCspNonce: () => `nonce${index}`,
						csrfToken: proof.token,
						flash: { level: 'info', message: `flash${index}` },
					},
					async () => {
						const container = containers[index % 2];

						if (!container) {
							throw new Error('Expected app container');
						}

						const renderer = container.resolve(CORE_VIEW_RENDERER_TOKEN);

						return (await renderer.render('identity')).text();
					},
				);
			}),
		);

		result.forEach((body, index) => {
			const proof = csrf[index];

			if (!proof) {
				throw new Error('Expected request CSRF proof');
			}

			expect(body).toBe(
				`<p>actor${index}${index % 2 ? '' : '-slow'}:app${index % 2}:nonce${index}:${proof.token}:flash${index}</p>`,
			);
		});
	} finally {
		if (previousMode === undefined) {
			delete process.env.FRONTEND_MODE;
		} else {
			process.env.FRONTEND_MODE = previousMode;
		}
	}
});

test('explicit namespaces preserve native responses and independent page prefixes', async () => {
	const renderer = new ViewRenderer(engine());

	const orders = renderer.namespace('orders');

	const products = renderer.namespace('products');

	const responses = await Promise.all([
		orders.render(
			'show',
			{ title: 'Order' },
			{ status: 202, statusText: 'Accepted', headers: { 'X-Page': 'orders' } },
		),
		products.render('show', { title: 'Product' }),
		renderer.render('page', { title: 'Root' }),
	]);

	expect(responses[0]?.status).toBe(202);
	expect(responses[0]?.statusText).toBe('Accepted');
	expect(responses[0]?.headers.get('X-Page')).toBe('orders');
	expect(responses[0]?.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
	expect(await responses[0]?.text()).toBe('<p>orders:Order</p>');
	expect(await responses[1]?.text()).toBe('<p>products:Product</p>');
	expect(await responses[2]?.text()).toBe('<p>Root</p>');
	await expect(orders.render('missing')).rejects.toThrow('Unknown page');
});

test('namespaces reject ambiguous template paths and never derive names from request input', async () => {
	const renderer = new ViewRenderer(engine());

	for (const invalid of [
		'',
		'/orders',
		'orders/',
		'../orders',
		'orders/./show',
		'orders?x',
		'orders\\show',
	]) {
		expect(() => renderer.namespace(invalid)).toThrow(TypeError);
	}

	const orders = renderer.namespace('orders');

	for (const invalid of ['', '../page', '/page', './show']) {
		await expect(orders.render(invalid)).rejects.toThrow(TypeError);
	}
});

test('namespace defaults are copied, overridable and isolated across concurrent native responses', async () => {
	const renderer = new ViewRenderer(engine());

	const defaults = new Headers({
		'Cache-Control': 'private, no-store',
		Vary: 'Accept',
		'X-Default': 'yes',
	});

	defaults.append('Set-Cookie', 'first=1; HttpOnly');
	defaults.append('Set-Cookie', 'second=2; HttpOnly');
	const views = renderer.namespace('orders', { headers: defaults });

	defaults.set('Cache-Control', 'public');
	const overrides = new Headers({ 'Cache-Control': 'no-store', 'X-Call': 'one' });

	overrides.append('Set-Cookie', 'replacement=1; HttpOnly');
	overrides.append('Set-Cookie', 'another=2; HttpOnly');
	const [plain, custom, publicResponse] = await Promise.all([
		views.render('show', { title: 'Plain' }),
		views.render(
			'show',
			{ title: 'Custom' },
			{ headers: overrides, status: 202, statusText: 'Accepted' },
		),
		renderer.namespace('products').render('show', { title: 'Public' }),
	]);

	expect(plain.headers.get('cache-control')).toBe('private, no-store');
	expect(plain.headers.getSetCookie()).toEqual(['first=1; HttpOnly', 'second=2; HttpOnly']);
	expect(plain.headers.get('x-call')).toBeNull();
	expect(custom.headers.get('cache-control')).toBe('no-store');
	expect(custom.headers.get('x-default')).toBe('yes');
	expect(custom.headers.get('x-call')).toBe('one');
	expect(custom.headers.getSetCookie()).toEqual(overrides.getSetCookie());
	expect(custom.status).toBe(202);
	expect(custom.statusText).toBe('Accepted');
	expect(await custom.text()).toBe('<p>orders:Custom</p>');
	expect(publicResponse.headers.get('cache-control')).toBeNull();
	expect(overrides.get('x-default')).toBeNull();
	expect((await views.render('show')).headers.get('cache-control')).toBe('private, no-store');
});

test('native rendering forwards the selected page, props and explicit request to its engine', async () => {
	const explicit = new Request('https://app.test/explicit');

	const props = { title: 'Account' };

	const renderer = new ViewRenderer({
		async render(name, data, options) {
			expect(name).toBe('account');
			expect(data).toBe(props);
			expect(options?.request).toBe(explicit);

			return '<section>owned page</section>';
		},
	});

	const response = await renderer.render('account', props, {
		request: explicit,
		headers: { Vary: 'Accept', 'Cache-Control': 'private' },
	});

	expect(await response.text()).toBe('<section>owned page</section>');
	expect(response.headers.get('vary')).toBe('Accept');
	expect(response.headers.get('cache-control')).toBe('private');
});
