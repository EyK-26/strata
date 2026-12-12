import { describe, expect, test } from 'bun:test';

import { ConfigStore, ServiceContainer } from '@getstrata/core/contracts/container';
import { createCsrfTokenCookie, type CsrfTokenOptions } from '@getstrata/core/http/csrfToken';
import { createFlashCookie, type FlashSessionOptions } from '@getstrata/core/http/flashSession';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view';
import { CORE_VIEW_TOKEN } from '@getstrata/core/view/tokens';

import { createViewProvider, type ViewProviderOptions } from '../../src/bootstrap/providers/view';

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
