import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigStore, ServiceContainer } from '@getstrata/core/contracts/container';
import { createCsrfTokenCookie, type CsrfTokenOptions } from '@getstrata/core/http/csrfToken';
import { createFlashCookie, type FlashSessionOptions } from '@getstrata/core/http/flashSession';
import { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view';

import { createViewProvider, type ViewProviderOptions } from '../../src/bootstrap/providers/view';

let directory: string;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'strata-view-layout-data-'));
	await writeFile(
		join(directory, 'shell.eta'),
		'<%= it.appName %>|<%= it.section %>|<%= it.organizations.length %>|<%= it.csrfToken %>|<%= it.flash?.message ?? "none" %>',
	);
});

afterAll(async () => {
	await rm(directory, { recursive: true, force: true });
});

async function renderShell(
	provider: ReturnType<typeof createViewProvider>,
	request: Request,
): Promise<string> {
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
			directory,
			layout: false,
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
				directory,
				layout: false,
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
