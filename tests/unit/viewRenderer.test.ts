import { expect, test } from 'bun:test';

import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { CORE_VIEW_RENDERER_TOKEN } from '#core/view/tokens';

import { pageRendererOptions, pageResponses } from '../../src/bootstrap/viewProvider';
import { fakePageRenderer } from '../helpers/fakePageRenderer';
import { startViews } from '../helpers/startViews';

function pages() {
	return pageResponses(async (name, data) => {
		if (name !== 'page') {
			throw new Error('Unknown page');
		}

		return `<p>${String((data as { title?: string }).title ?? '')}</p>`;
	});
}

test('native HTML responses preserve rendered output, status and copied headers', async () => {
	const headers = new Headers({ 'X-Page': 'admin', 'Content-Type': 'application/json' });

	const response = await pages().render(
		'page',
		{ title: 'Rendered by the app' },
		{ status: 422, headers },
	);

	expect(response.status).toBe(422);
	expect(response.headers.get('X-Page')).toBe('admin');
	expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
	expect(headers.get('Content-Type')).toBe('application/json');
	expect(await response.text()).toBe('<p>Rendered by the app</p>');
});

test('default HTML headers are owned by each response', async () => {
	const renderer = pages();

	const first = await renderer.render('page');

	first.headers.set('Content-Type', 'text/plain');
	first.headers.append('Set-Cookie', 'example=1');

	const second = await renderer.render('page');

	expect(second.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
	expect(second.headers.getSetCookie()).toEqual([]);
});

test('template failures propagate instead of producing a successful blank page', async () => {
	await expect(pages().render('missing')).rejects.toThrow('Unknown page');
});

test('two app providers and interleaved requests retain isolated shared data', async () => {
	const env = { APP_ENV: 'test', FRONTEND_MODE: 'react' };

	const previousMode = process.env.FRONTEND_MODE;

	process.env.FRONTEND_MODE = 'api';
	try {
		const containers = await Promise.all(
			[0, 1].map(async (index) => {
				const { container } = await startViews({
					env: { ...env, APP_NAME: `app${index}` },
					pages: fakePageRenderer((_name, _data, { layoutData, csrfToken }) => {
						const user = layoutData?.currentUser as { email: string };

						const flash = layoutData?.flash as { message: string };

						return `<p>${user.email}:${layoutData?.appName}:${layoutData?.cspNonce}:${csrfToken}:${flash.message}</p>`;
					}),
				});

				return container;
			}),
		);

		const csrf = Array.from({ length: 8 }, () =>
			createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(env)),
		);

		const result = await Promise.all(
			csrf.map((proof, index) => {
				const actor = index % 2 ? `actor${index}` : `actor${index}-slow`;

				const user = { id: index + 1, email: actor, isActive: true, authVersion: 0 };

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
						presentation: { user },
					},
					async () => {
						const container = containers[index % 2];

						if (!container) {
							throw new Error('Expected app container');
						}

						const renderer = container.resolve(CORE_VIEW_RENDERER_TOKEN);

						await Bun.sleep(actor.endsWith('slow') ? 10 : 1);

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

test('rendering forwards the selected page, data and explicit request', async () => {
	const explicit = new Request('https://app.test/explicit');

	const props = { title: 'Account' };

	const renderer = pageResponses(async (name, data, options) => {
		expect(name).toBe('account');
		expect(data).toBe(props);
		expect(options.request).toBe(explicit);

		return '<section>owned page</section>';
	});

	const response = await renderer.render('account', props, {
		request: explicit,
		headers: { Vary: 'Accept', 'Cache-Control': 'private' },
	});

	expect(await response.text()).toBe('<section>owned page</section>');
	expect(response.headers.get('vary')).toBe('Accept');
	expect(response.headers.get('cache-control')).toBe('private');
});

test('the page build is required wherever production rules apply', () => {
	const required = (env: Readonly<Record<string, string | undefined>>) =>
		pageRendererOptions({ env, root: '/srv/app', serving: false, routes: {} }).production;

	for (const env of [
		{ APP_ENV: 'production' },
		{ APP_ENV: 'staging' },
		{ APP_ENV: 'prod' },
		{ APP_ENV: 'local', NODE_ENV: 'production' },
	]) {
		expect(required(env)).toBe(true);
	}

	for (const APP_ENV of ['local', 'development', 'test']) {
		expect(required({ APP_ENV })).toBe(false);
	}
});
