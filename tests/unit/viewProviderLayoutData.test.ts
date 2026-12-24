import { describe, expect, test } from 'bun:test';

import { absentAuth, authenticatedAuth, invalidAuth } from '@getstrata/core/auth/authOutcome';
import { ConfigStore, ServiceContainer } from '@getstrata/core/contracts/container';
import { NotFoundError } from '@getstrata/core/errors/http';
import { createCsrfTokenCookie, type CsrfTokenOptions } from '@getstrata/core/http/csrfToken';
import { createFlashCookie, type FlashSessionOptions } from '@getstrata/core/http/flashSession';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view';
import { CORE_VIEW_TOKEN, CORE_WEB_ERROR_VIEW_TOKEN } from '@getstrata/core/view/tokens';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { createViewProvider, type ViewProviderOptions } from '../../src/bootstrap/viewProvider';

import { createMockDependencies, defaultTestTenant } from './testHelpers';

function renderPage(_name: string, data: Record<string, unknown>): string {
	const organizations = data.organizations as unknown[];

	const flash = data.flash as { message: string } | null;

	return [
		data.appName,
		data.section,
		organizations.length,
		data.csrfToken,
		flash?.message ?? 'none',
	].join('|');
}

async function register(provider: ReturnType<typeof createViewProvider>) {
	const container = new ServiceContainer();

	await provider.register?.({
		container,
		config: new ConfigStore(),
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
	test('pages and error pages link to routes by name', async () => {
		const links: unknown[] = [];

		const container = await register(
			createViewProvider({
				enabled: true,
				env: { APP_ENV: 'test' },
				renderPage: (_name, data) => {
					links.push(data.url);

					return '';
				},
				data: { loadUser: async () => null },
			}),
		);

		const request = new Request('https://app.example.test/');

		await container.resolve(CORE_VIEW_RENDERER_TOKEN).render('shell', {}, { request });
		await container.resolve(CORE_WEB_ERROR_VIEW_TOKEN)({
			request,
			status: 404,
			title: 'Not found',
			message: 'Missing',
		});

		expect(links).toHaveLength(2);
		for (const url of links) {
			// Nothing is registered, so the name is unknown to the application's routes.
			expect(() => (url as (name: string) => string)('nowhere')).toThrow('Unknown route');
		}
	});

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
			renderPage,
			data: {
				csrf: { ...csrf },
				flash: { ...flash },
				loadUser: async () => null,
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

	test('function extra data receives the loaded user and keeps provider defaults underneath', async () => {
		const seen: unknown[] = [];

		const html = await renderShell(
			createViewProvider({
				enabled: true,
				env: { APP_ENV: 'test', APP_NAME: 'Ledger' },
				renderPage,
				data: {
					csrf: {
						secret: 'explicit-view-csrf-secret-at-least-32-chars',
						cookieName: 'fixture_csrf',
						production: false,
					},
					loadUser: async () => ({ id: 7, email: 'owner@example.test' }),
					extra: async (user) => {
						seen.push(user);

						return { section: `user-${String(user?.id)}` };
					},
				},
			}),
			new Request('http://localhost/shell'),
		);

		expect(seen).toEqual([{ id: 7, email: 'owner@example.test' }]);
		expect(html.split('|').slice(0, 3)).toEqual(['Ledger', 'user-7', '0']);
		expect(html.endsWith('|none')).toBe(true);
	});
});

test('shared request props override page props without changing the caller data', async () => {
	const seen: Array<Request | undefined> = [];

	const calls: Array<{ name: string; data: Record<string, unknown> }> = [];

	const container = await register(
		createViewProvider({
			enabled: true,
			env: { APP_ENV: 'test', APP_NAME: 'Owned app' },
			data: {
				loadUser: async (_container, request) => {
					seen.push(request);

					return null;
				},
				extra: { source: 'shared' },
			},
			renderPage: async (name, data) => {
				calls.push({ name, data });

				return 'rendered';
			},
		}),
	);

	const ambient = new Request('https://app.test/ambient');

	const explicit = new Request('https://app.test/explicit');

	const props = { source: 'page', appName: 'spoofed', unique: 42, csrfToken: 'spoofed' };

	await runWithRequestMeta({ request: ambient, ipAddress: null, userAgent: null }, async () => {
		const renderer = container.resolve(CORE_VIEW_RENDERER_TOKEN);

		expect(await (await renderer.render('account', props)).text()).toBe('rendered');
		expect(await (await renderer.render('account', props, { request: explicit })).text()).toBe(
			'rendered',
		);
	});
	expect(seen).toEqual([ambient, explicit]);
	expect(calls.map((call) => call.name)).toEqual(['account', 'account']);
	for (const call of calls) {
		expect(call.data).toMatchObject({ source: 'shared', appName: 'Owned app', unique: 42 });
		expect(call.data.csrfToken).not.toBe('spoofed');
	}

	expect(props).toEqual({ source: 'page', appName: 'spoofed', unique: 42, csrfToken: 'spoofed' });
});

test('React pages require an app renderer while API mode can omit it', async () => {
	for (const options of [
		{ env: { FRONTEND_MODE: 'react', APP_ENV: 'test' } },
		{ enabled: true, env: { FRONTEND_MODE: 'api', APP_ENV: 'test' } },
	]) {
		await expect(register(createViewProvider(options))).rejects.toThrow(
			'React pages require a renderPage function in defineApp.',
		);
	}

	const api = await register(createViewProvider({ env: { FRONTEND_MODE: 'api' } }));

	expect(() => api.resolve(CORE_VIEW_TOKEN)).toThrow();
	const disabled = await register(
		createViewProvider({
			enabled: false,
			env: { FRONTEND_MODE: 'react' },
		}),
	);

	expect(() => disabled.resolve(CORE_VIEW_TOKEN)).toThrow();
});

test('page callback rejection propagates and can be retried', async () => {
	const failure = new Error('page failed');

	let calls = 0;

	const container = await register(
		createViewProvider({
			enabled: true,
			env: { APP_ENV: 'test' },
			renderPage: () => {
				calls++;

				if (calls === 1) {
					throw failure;
				}

				return 'recovered';
			},
		}),
	);

	const engine = container.resolve(CORE_VIEW_TOKEN);

	await expect(engine.render('account')).rejects.toBe(failure);
	expect(await engine.render('account')).toBe('recovered');
	expect(calls).toBe(2);
});

test('error pages render with a guest layout or the request’s established display user', async () => {
	const calls: Array<{ name: string; data: Record<string, unknown> }> = [];

	const container = await register(
		createViewProvider({
			enabled: true,
			env: { APP_ENV: 'test' },
			data: {
				userKey: 'currentUser',
				loadUser: async () => {
					throw new Error('Persistence is unavailable');
				},
			},
			renderPage(name, data) {
				calls.push({ name, data });

				return '<title>Custom error page</title>';
			},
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
		data: { layout: { title: 'Not Found' }, status: 404, currentUser: null },
	});
	expect(calls[1]?.data.currentUser).toMatchObject({ id: 8, name: 'Owner' });
});

test('web requests clear stale session cookies and default authenticated HTML to private no-store', async () => {
	const container = new ServiceContainer();

	const kernel = createHttpKernel(
		createMockDependencies(container, undefined, undefined, undefined, {
			features: { viewsEnabled: true, emailVerificationRequired: false, publicReadsEnabled: false },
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
				userTenantId: async () => defaultTestTenant.id,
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

	expect(explicit.headers.get('Cache-Control')).toBe('private, max-age=60');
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
	expect(missing.headers.get('Cache-Control')).toBe('no-store');
});
