import { expect, test } from 'bun:test';

import { ViewRenderer } from '@getstrata/core/view';
import { createPageNavigation, createPageResponder } from '@getstrata/core/view/navigation';

const url = 'https://strata.test/products';

const assetHeaders = { 'X-Strata-Page': '1', 'X-Strata-Version': 'v1' };

const publicProps = { title: 'Desk' };

const headers = {
	Vary: 'Accept, X-Strata-Page',
	'Cache-Control': 'public',
	'Content-Type': 'text/html',
	'Set-Cookie': 'theme=dark',
};

test('page responses negotiate private SSR and explicit controller props without resolving layout data for JSON', async () => {
	const requests: Array<Request | undefined> = [];

	const views = new ViewRenderer({
		async render(_name, _props, options) {
			requests.push(options?.request);

			return '<p>server only</p>';
		},
	}).withPages<{ product: { title: string }; home: Record<never, never> }>();

	expect(() => createPageResponder(views, 'bad version')).toThrow('asset version');
	const page = createPageResponder(views, 'v1');

	const request = new Request(url, { headers: assetHeaders });

	const data = await page(request, 'product', publicProps, { headers });

	expect(await data.json()).toEqual({ name: 'product', props: publicProps, version: 'v1' });
	expect(data.headers.get('Vary')).toBe('Accept, X-Strata-Page, X-Strata-Version, Sec-Fetch-Site');
	expect(data.headers.get('Set-Cookie')).toBe('theme=dark');
	expect(data.headers.get('Cache-Control')).toBe('private, no-store');
	expect(data.headers.get('X-Content-Type-Options')).toBe('nosniff');
	expect(data.headers.get('Content-Type')).toContain('application/json');
	expect(await (await page(request, 'home')).json()).toEqual({
		name: 'home',
		props: {},
		version: 'v1',
	});
	const outdated = await page(
		new Request(url, { headers: { ...assetHeaders, 'X-Strata-Version': 'old' } }),
		'product',
		publicProps,
	);

	expect(outdated.status).toBe(409);
	expect(outdated.headers.get('X-Strata-Version')).toBe('v1');
	expect(await outdated.text()).toBe('');
	expect(requests).toEqual([]);
	const plain = new Request(url);

	const html = await page(plain, 'product', publicProps, { headers });

	expect(html.headers.get('Vary')).toBe(data.headers.get('Vary'));
	expect(html.headers.get('Cache-Control')).toBe('private, no-store');
	expect(await html.text()).toContain('server only');
	expect(requests).toEqual([plain]);
	const error = await page(request, 'product', publicProps, {
		status: 403,
		headers: { Vary: '*' },
	});

	expect(error.status).toBe(403);
	expect(error.headers.get('Vary')).toBe('*');
	for (const blocked of [
		new Request(url, { headers: assetHeaders, method: 'POST' }),
		new Request(url, { headers: { ...assetHeaders, 'Sec-Fetch-Site': 'cross-site' } }),
	]) {
		expect((await page(blocked, 'product', publicProps)).headers.get('Content-Type')).toContain(
			'text/html',
		);
	}
});

function browser(
	fetch: (href: string, init: RequestInit) => Promise<Response>,
	onRender?: () => void,
) {
	const events: unknown[] = [];

	const rendered = Promise.withResolvers<void>();

	const listeners = new Set<() => void>();

	const client = {
		location: {
			href: url,
			assign(target: string) {
				events.push(['assign', target]);
			},
		},
		history: {
			pushState(data: null, _unused: string, target: string) {
				events.push(['push', data, target]);
			},
		},
		addEventListener(_type: 'popstate', listener: () => void) {
			listeners.add(listener);
		},
		removeEventListener(_type: 'popstate', listener: () => void) {
			listeners.delete(listener);
		},
		fetch,
	};

	const nav = createPageNavigation(client, 'v1', {
		product(props) {
			events.push(['render', props]);
			onRender?.();

			if (events.length === 3) {
				rendered.resolve();
			}
		},
	});

	return { nav, events, listeners, rendered: rendered.promise };
}

function validResponse() {
	return Response.json(
		{ name: 'product', props: publicProps, version: 'v1' },
		{ headers: assetHeaders },
	);
}

test('allowlisted pages navigate with no props in history, re-fetch on traversal and clean up on disposal', async () => {
	const fetches: string[] = [];

	const { events, listeners, nav, rendered } = browser(async (href, init) => {
		fetches.push(href);
		expect(init).toMatchObject({
			headers: assetHeaders,
			mode: 'same-origin',
			credentials: 'same-origin',
			cache: 'no-store',
			redirect: 'error',
		});

		return validResponse();
	});

	for (const href of [
		'//elsewhere.test/',
		'javascript:void(0)',
		'https://user@strata.test',
		'https://:pass@strata.test',
	]) {
		await expect(nav.visit(href)).rejects.toThrow('same-origin');
	}

	await nav.visit('/products/2?q=2');
	expect(events).toEqual([
		['render', publicProps],
		['push', null, `${url}/2?q=2`],
	]);
	for (const listener of listeners) {
		listener();
	}

	await rendered;
	expect(fetches).toEqual([`${url}/2?q=2`, url]);
	expect(events).toHaveLength(3);
	expect(events[2]).toEqual(['render', publicProps]);
	nav.dispose();
	expect(listeners.size).toBe(0);
	await expect(nav.visit('/')).rejects.toThrow('live');
});

test('out-of-order responses and failures after disposal cannot render or force a reload', async () => {
	const deferred = Promise.withResolvers<Response>();

	let active: AbortSignal | null | undefined;

	const { events, nav } = browser(async (href, init) => {
		if (href.includes('slow')) {
			active = init.signal;

			return deferred.promise;
		}

		return validResponse();
	});

	const slow = nav.visit('/slow');

	await nav.visit('/fast');
	expect(active?.aborted).toBeTrue();
	deferred.resolve(validResponse());
	await slow;
	expect(events).toEqual([
		['render', publicProps],
		['push', null, 'https://strata.test/fast'],
	]);
	const pending = nav.visit('/slow');

	nav.dispose();
	await pending;
	expect(events).toHaveLength(2);
});

test('synchronous renderer disposal or replacement prevents a stale history entry', async () => {
	const disposed = browser(
		async () => validResponse(),
		() => disposed.nav.dispose(),
	);

	await disposed.nav.visit('/first');
	expect(disposed.events).toEqual([['render', publicProps]]);
	expect(disposed.listeners.size).toBe(0);

	let next: Promise<void> | undefined;

	const active = browser(
		async () => validResponse(),
		() => {
			next ??= active.nav.visit('/second');
		},
	);

	await active.nav.visit('/first');
	await next;
	expect(active.events).toEqual([
		['render', publicProps],
		['render', publicProps],
		['push', null, 'https://strata.test/second'],
	]);
	active.nav.dispose();
});

test('redirects, HTML, stale assets, malformed or unknown pages, and transport failures restart the original document request', async () => {
	for (const bad of [
		async () => new Response('old', { status: 409 }),
		async () => new Response('<html/>'),
		async () => Response.json({ name: 'product', props: {}, version: 'v1' }),
		async () =>
			Response.json({ name: 'constructor', props: {}, version: 'v1' }, { headers: assetHeaders }),
		async () =>
			Response.json({ name: 'product', props: [], version: 'v1' }, { headers: assetHeaders }),
		async () =>
			Response.json({ name: 'product', props: {}, version: 'old' }, { headers: assetHeaders }),
		async () => {
			throw new Error('redirect');
		},
	]) {
		const { nav, events } = browser(bad);

		await nav.visit('/products');
		expect(events).toEqual([['assign', url]]);
	}
});
