import { describe, expect, test } from 'bun:test';

import { absentAuth, authenticatedAuth, invalidAuth } from '#core/auth/authOutcome';
import { NotFoundError } from '#core/errors/http';
import { createCsrfTokenCookie, type CsrfTokenOptions } from '#core/http/csrfToken';
import { createFlashCookie, type FlashSessionOptions } from '#core/http/flashSession';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { CORE_VIEW_RENDERER_TOKEN } from '#core/view/index';
import { CORE_VIEW_TOKEN, CORE_WEB_ERROR_VIEW_TOKEN } from '#core/view/tokens';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import type { PageRendererOptions, RenderContext } from '../../src/bootstrap/react/renderer';
import { createViewProvider, type ViewProviderOptions } from '../../src/bootstrap/viewProvider';
import { ServiceContainer } from '../../src/core/contracts/container';
import { fakePageRenderer } from '../helpers/fakePageRenderer';

import { createMockDependencies, defaultTestTenant } from './testHelpers';

const shell = fakePageRenderer((_name, _data, { layoutData, csrfToken }) => {
	const organizations = layoutData?.organizations as unknown[];

	const flash = layoutData?.flash as { message: string } | null;

	return [
		layoutData?.appName,
		layoutData?.section,
		organizations.length,
		csrfToken,
		flash?.message ?? 'none',
	].join('|');
});

async function register(provider: ReturnType<typeof createViewProvider>) {
	const container = new ServiceContainer();

	await provider.register?.({
		container,
		dependencies: { container },
		invoke: () => {
			throw new Error('Layout data must not invoke persistence.');
		},
		onCleanup() {},
	});

	return container;
}

async function renderShell(
	provider: ReturnType<typeof createViewProvider>,
	request: Request,
): Promise<string> {
	const container = await register(provider);

	return (
		await container.resolve(CORE_VIEW_RENDERER_TOKEN).render('shell', {}, { request })
	).text();
}

describe('view provider layout data', () => {
	test('explicit csrf and flash options are captured at construction and used for each request', async () => {
		const csrf: CsrfTokenOptions = {
			secret: 'explicit-view-csrf-secret-at-least-32-chars',
			cookieName: 'fixture_csrf',
			production: false,
		};

		const flash: FlashSessionOptions = {
			secret: 'explicit-view-flash-secret-at-least-32-chars',
			cookieName: 'fixture_flash',
			production: false,
		};

		const options: ViewProviderOptions = {
			enabled: true,
			env: { APP_ENV: 'test', APP_NAME: 'Ledger' },
			createRenderer: shell,
			data: {
				csrf: { ...csrf },
				flash: { ...flash },
				extra: { section: 'static' },
			},
		};

		const provider = createViewProvider(options);

		const data = options.data;

		if (!data?.csrf || !data.flash) {
			throw new Error('Expected explicit layout data options');
		}

		// Later caller mutation cannot redirect the cookies this provider already captured.
		Object.assign(data.csrf, { cookieName: 'redirected_csrf' });
		Object.assign(data.flash, { cookieName: 'redirected_flash' });

		const proof = createCsrfTokenCookie(csrf);

		const flashCookie = createFlashCookie({ level: 'info', message: 'Saved' }, flash).split(';')[0];

		const request = new Request('http://localhost/shell', {
			headers: { cookie: `${proof.cookie.split(';')[0]}; ${flashCookie}` },
		});

		expect(await renderShell(provider, request)).toBe(`Ledger|static|0|${proof.token}|Saved`);
	});

	test('function extra data receives the shown user and keeps provider defaults underneath', async () => {
		const seen: unknown[] = [];

		const request = new Request('http://localhost/shell');

		const user = { id: 7, email: 'owner@example.test', isActive: true, authVersion: 0 };

		const provider = createViewProvider({
			enabled: true,
			env: { APP_ENV: 'test', APP_NAME: 'Ledger' },
			createRenderer: shell,
			data: {
				csrf: {
					secret: 'explicit-view-csrf-secret-at-least-32-chars',
					cookieName: 'fixture_csrf',
					production: false,
				},
				extra: async (user) => {
					seen.push(user);

					return { section: `user-${String(user?.id)}` };
				},
			},
		});

		const html = await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, request, presentation: { user } },
			() => renderShell(provider, request),
		);

		// An account that is no member of the workspace has no role.
		expect(seen).toEqual([
			{ id: 7, name: '', email: 'owner@example.test', role: undefined, abilities: [] },
		]);
		expect(html.split('|').slice(0, 3)).toEqual(['Ledger', 'user-7', '0']);
		expect(html.endsWith('|none')).toBe(true);
	});
});

test.each([
	['test', true],
	['development', false],
	['production', false],
])('records rendered pages for assertPage under APP_ENV=%s: %p', async (APP_ENV, recording) => {
	let seen: boolean | undefined;

	await register(
		createViewProvider({
			enabled: true,
			env: { APP_ENV, SESSION_SECRET: 's'.repeat(48) },
			createRenderer: async (options) => {
				seen = options.recording;

				return shell();
			},
		}),
	);

	expect(seen).toBe(recording);
});

test('a page gets exactly its data, and the shared request data goes to the layout', async () => {
	const calls: Array<{ data: object; context: RenderContext }> = [];

	const container = await register(
		createViewProvider({
			enabled: true,
			env: { APP_ENV: 'test', APP_NAME: 'Owned app' },
			data: {
				extra: { source: 'shared' },
			},
			createRenderer: fakePageRenderer((_name, data, context) => {
				calls.push({ data, context });

				return 'rendered';
			}),
		}),
	);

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
	expect(calls.map(({ context }) => context.layoutData?.authUser)).toEqual([
		expect.objectContaining({ id: 7 }),
		null,
	]);
	for (const { data, context } of calls) {
		expect(data).toEqual(props);
		expect(context.layoutData).toMatchObject({ source: 'shared', appName: 'Owned app' });
		expect(context.csrfToken).not.toBe('page token');
	}
});

test('a renderer is made only for pages, with the settings of its boot', async () => {
	const made: PageRendererOptions[] = [];

	const createRenderer = async (options: PageRendererOptions) => {
		made.push(options);

		return fakePageRenderer(() => '')();
	};

	for (const env of [{ FRONTEND_MODE: 'api' }, { FRONTEND_MODE: 'react' }]) {
		await register(createViewProvider({ env, enabled: false, createRenderer }));
	}

	const api = await register(createViewProvider({ env: { FRONTEND_MODE: 'api' }, createRenderer }));

	expect(() => api.resolve(CORE_VIEW_TOKEN)).toThrow();
	expect(made).toEqual([]);

	for (const APP_ENV of ['production', 'test']) {
		await register(
			createViewProvider({
				enabled: true,
				env: { APP_ENV, SESSION_SECRET: 'a-session-secret-of-at-least-32-characters' },
				root: '/srv/app',
				serving: true,
				createRenderer,
			}),
		);
	}

	expect(
		made.map(({ root, serving, production, recording }) => [root, serving, production, recording]),
	).toEqual([
		['/srv/app', true, true, false],
		['/srv/app', true, false, true],
	]);
});

test('page callback rejection propagates and can be retried', async () => {
	const failure = new Error('page failed');

	let calls = 0;

	const container = await register(
		createViewProvider({
			enabled: true,
			env: { APP_ENV: 'test' },
			createRenderer: fakePageRenderer(() => {
				calls++;

				if (calls === 1) {
					throw failure;
				}

				return 'recovered';
			}),
		}),
	);

	const engine = container.resolve(CORE_VIEW_TOKEN);

	await expect(engine.render('account')).rejects.toBe(failure);
	expect(await engine.render('account')).toBe('recovered');
	expect(calls).toBe(2);
});

test('error pages render with a guest layout or the request’s established display user', async () => {
	const calls: Array<{ name: string; data: object; context: RenderContext }> = [];

	const container = await register(
		createViewProvider({
			enabled: true,
			env: { APP_ENV: 'test' },
			data: {
				userKey: 'currentUser',
			},
			createRenderer: fakePageRenderer((name, data, context) => {
				calls.push({ name, data, context });

				return '<title>Custom error page</title>';
			}),
		}),
	);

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
				tenant: async () => defaultTestTenant,
			}),
		}),
	);

	const request = (session?: string) =>
		new Request('http://localhost/account', {
			headers: session ? { Cookie: `fixture_session=${session}` } : undefined,
		});

	const html = (headers?: Record<string, string>) =>
		new Response('<h1>Account</h1>', { headers: { 'Content-Type': 'text/html', ...headers } });

	const stale = await kernel.run(request('stale'), () => html(), 'web');

	expect(stale.status).toBe(200);
	expect(stale.headers.getSetCookie()).toEqual(['fixture_session=; Path=/; Max-Age=0']);
	expect(stale.headers.get('Cache-Control')).toBe('private, no-store');

	const protectedResponse = await kernel.run(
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

	const fresh = await kernel.run(
		request('stale'),
		() => html({ 'Set-Cookie': 'fixture_session=fresh' }),
		'web',
	);

	expect(fresh.headers.getSetCookie()).toEqual(['fixture_session=fresh']);
	const unauthorized = await kernel.run(request('stale'), () => html(), 'json');

	expect(unauthorized.status).toBe(401);

	const active = await kernel.run(request('active'), () => html(), 'web');

	expect(active.headers.get('Cache-Control')).toBe('private, no-store');
	expect(active.headers.get('Vary')).toContain('Cookie');
	expect(active.headers.get('Vary')).toContain('Authorization');
	const explicit = await kernel.run(
		request('active'),
		() => html({ 'Cache-Control': 'private, max-age=60' }),
		'web',
	);

	expect(explicit.headers.get('Cache-Control')).toBe('private, no-store');
	const guest = await kernel.run(request(), () => html(), 'web');

	expect(guest.headers.get('Cache-Control')).toBeNull();

	const missing = await kernel.run(
		request('active'),
		() => {
			throw new NotFoundError();
		},
		'web',
	);

	expect(missing.status).toBe(404);
	expect(missing.headers.get('Cache-Control')).toBe('private, no-store');
});
