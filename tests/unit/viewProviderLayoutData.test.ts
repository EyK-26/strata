import { expect, test } from 'bun:test';

import { absentAuth, authenticatedAuth, invalidAuth } from '#core/auth/authOutcome';
import { NotFoundError } from '#core/errors/http';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { CORE_VIEW_RENDERER_TOKEN, CORE_WEB_ERROR_VIEW_TOKEN } from '#core/view/tokens';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import type { RenderContext } from '../../src/bootstrap/react/renderer';
import { pageRendererOptions } from '../../src/bootstrap/viewProvider';
import { ServiceContainer } from '../../src/core/contracts/container';
import { enterTransport } from '../helpers/enterTransport';
import { fakePageRenderer } from '../helpers/fakePageRenderer';
import { startViews } from '../helpers/startViews';

import { createMockDependencies, defaultTestWorkspace } from './testHelpers';

const options = (env: Record<string, string>) =>
	pageRendererOptions({ env, root: '/srv/app', serving: true, routes: {} });

test.each([
	['test', true],
	['development', false],
	['production', false],
])('records rendered pages for assertPage under APP_ENV=%s: %p', (APP_ENV, recording) => {
	expect(options({ APP_ENV }).recording).toBe(recording);
});

test('a page gets exactly its data, and the shared request data goes to the layout', async () => {
	const calls: Array<{ data: object; context: RenderContext }> = [];

	const { container } = await startViews({
		env: { APP_ENV: 'test', APP_NAME: 'Owned app' },
		shared: { source: 'shared' },
		pages: fakePageRenderer((_name, data, context) => {
			calls.push({ data, context });

			return 'rendered';
		}),
	});

	const ambient = new Request('https://app.test/ambient');

	const explicit = new Request('https://app.test/explicit');

	const props = { source: 'page', appName: 'page app', csrfToken: 'page token' };

	const presentation = { user: { id: 7, isActive: true, authVersion: 0 } };

	const meta = { request: ambient, ipAddress: null, userAgent: null, presentation };

	await runWithRequestMeta(meta, async () => {
		const renderer = container.resolve(CORE_VIEW_RENDERER_TOKEN);

		expect(await (await renderer.render('account', props)).text()).toBe('rendered');
		expect(await (await renderer.render('account', props, { request: explicit })).text()).toBe(
			'rendered',
		);
	});
	// Only the request being served shows who is signed in.
	expect(calls.map(({ context }) => context.layoutData?.currentUser)).toEqual([
		expect.objectContaining({ id: 7 }),
		null,
	]);
	for (const { data, context } of calls) {
		expect(data).toEqual(props);
		expect(context.layoutData).toMatchObject({ source: 'shared', appName: 'Owned app' });
		expect(context.csrfToken).not.toBe('page token');
	}
});

test('a renderer is made with the settings of its boot', () => {
	expect(
		['production', 'test']
			.map((APP_ENV) => options({ APP_ENV }))
			.map(({ root, serving, production, recording }) => [root, serving, production, recording]),
	).toEqual([
		['/srv/app', true, true, false],
		['/srv/app', true, false, true],
	]);
});

test('page callback rejection propagates and can be retried', async () => {
	const failure = new Error('page failed');

	let calls = 0;

	const { container } = await startViews({
		env: { APP_ENV: 'test' },
		pages: fakePageRenderer(() => {
			calls++;

			if (calls === 1) {
				throw failure;
			}

			return 'recovered';
		}),
	});

	const renderer = container.resolve(CORE_VIEW_RENDERER_TOKEN);

	await expect(renderer.render('account')).rejects.toBe(failure);
	expect(await (await renderer.render('account')).text()).toBe('recovered');
	expect(calls).toBe(2);
});

test('error pages render with a guest layout or the request’s established display user', async () => {
	const calls: Array<{ name: string; data: object; context: RenderContext }> = [];

	const { container } = await startViews({
		env: { APP_ENV: 'test' },
		pages: fakePageRenderer((name, data, context) => {
			calls.push({ name, data, context });

			return '<title>Custom error page</title>';
		}),
	});

	const render = container.resolve(CORE_WEB_ERROR_VIEW_TOKEN);

	const request = new Request('http://localhost/missing');

	const input = { status: 404, title: 'Not Found', message: 'Missing', request };

	expect(await render(input)).toBe('<title>Custom error page</title>');
	const user = {
		id: 8,
		name: 'Owner',
		email: 'owner@example.test',
		isActive: true,
		authVersion: 0,
	};

	expect(
		await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, request, presentation: { user } },
			() => render(input),
		),
	).toBe('<title>Custom error page</title>');
	expect(calls[0]).toMatchObject({
		name: 'errors/not-found',
		data: { status: 404 },
		context: { layout: { title: 'Not Found' }, layoutData: { currentUser: null } },
	});
	expect(calls[1]?.context.layoutData?.currentUser).toMatchObject({ id: 8, name: 'Owner' });
	// A signed-in layout posts to the account routes on an error page too.
	expect(calls[1]?.context.route?.('auth.logout')).toEqual(['POST', '/logout']);
});

test('web requests clear stale session cookies and default authenticated HTML to private no-store', async () => {
	const container = new ServiceContainer();

	const kernel = createHttpKernel(
		createMockDependencies(container, undefined, undefined, undefined, {
			features: { viewsEnabled: true, emailVerificationRequired: false },
			invalidSessionCookie: {
				name: 'fixture_session',
				expiredHeader: 'fixture_session=; Path=/; Max-Age=0',
			},
			metadata: () => ({
				authenticate: async (request) => {
					const credential = request.headers.get('Cookie');

					if (credential === 'fixture_session=stale') {
						return invalidAuth('session');
					}

					if (credential === 'fixture_session=active') {
						return authenticatedAuth({ id: 8, isActive: true, authVersion: 0 }, 'session');
					}

					return absentAuth;
				},
				memberships: async () => [],
				workspaceAbilities: () => [],
				workspace: async () => defaultTestWorkspace,
			}),
		}),
	);

	const request = (session?: string) =>
		new Request('http://localhost/account', {
			headers: session ? { Cookie: `fixture_session=${session}` } : undefined,
		});

	const html = (headers?: Record<string, string>) =>
		new Response('<h1>Account</h1>', { headers: { 'Content-Type': 'text/html', ...headers } });

	const run = (
		incoming: Request,
		handler: Parameters<typeof kernel.route>[0],
		surface: 'api' | 'web' = 'api',
	) => enterTransport(kernel.route(handler, { surface }))(incoming);

	const stale = await run(request('stale'), () => html(), 'web');

	expect(stale.status).toBe(200);
	expect(stale.headers.getSetCookie()).toEqual(['fixture_session=; Path=/; Max-Age=0']);
	expect(stale.headers.get('Cache-Control')).toBe('private, no-store');

	const protectedResponse = await run(
		request('stale'),
		async (request, ports) => {
			await ports.auth.requireUser(request);

			return html();
		},
		'web',
	);

	expect(protectedResponse.status).toBe(302);
	expect(protectedResponse.headers.get('Location')).toBe('/login?redirect=%2Faccount');
	expect(protectedResponse.headers.getSetCookie()).toContain('fixture_session=; Path=/; Max-Age=0');

	const fresh = await run(
		request('stale'),
		() => html({ 'Set-Cookie': 'fixture_session=fresh' }),
		'web',
	);

	expect(fresh.headers.getSetCookie()).toEqual(['fixture_session=fresh']);
	const unauthorized = await run(request('stale'), () => html(), 'api');

	expect(unauthorized.status).toBe(401);

	const active = await run(request('active'), () => html(), 'web');

	expect(active.headers.get('Cache-Control')).toBe('private, no-store');
	expect(active.headers.get('Vary')).toContain('Cookie');
	expect(active.headers.get('Vary')).toContain('Authorization');
	const explicit = await run(
		request('active'),
		() => html({ 'Cache-Control': 'private, max-age=60' }),
		'web',
	);

	expect(explicit.headers.get('Cache-Control')).toBe('private, no-store');
	const guest = await run(request(), () => html(), 'web');

	expect(guest.headers.get('Cache-Control')).toBeNull();

	const missing = await run(
		request('active'),
		() => {
			throw new NotFoundError();
		},
		'web',
	);

	expect(missing.status).toBe(404);
	expect(missing.headers.get('Cache-Control')).toBe('private, no-store');
});
