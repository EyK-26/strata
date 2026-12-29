import { afterAll, expect, test } from 'bun:test';

import { ValidationError } from '#core/errors/http';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { createWebErrorMiddleware, errorResponse, withErrorHandling } from '#core/http/response';
import { tooManyRequestsResponse } from '#core/http/throttleResponse';
import { webErrorResponse } from '#core/http/webErrorResponse';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '#core/view/tokens';
import * as view from '#core/view/webErrorView';

import { fakePageRenderer } from '../helpers/fakePageRenderer';
import { serve } from '../helpers/openServer';
import { startViews } from '../helpers/startViews';

const applications: Awaited<ReturnType<typeof startViews>>['application'][] = [];

afterAll(async () => {
	await Promise.all(applications.map((application) => application.stop()));
});

async function owner(name: string) {
	const env = { APP_ENV: 'test', APP_NAME: name };

	const started = startViews({
		env,
		pages: fakePageRenderer(
			(page, props, { layoutData }) =>
				`<main>${name}:${layoutData?.appName}:<h1>${name}:${page.split('/').at(-1)}:${(props as { message: string }).message}</h1></main>`,
		),
	});

	// Later caller mutation cannot retarget this owner.
	env.APP_NAME = 'mutated';
	const { application, container } = await started;

	applications.push(application);

	return container.resolve(CORE_WEB_ERROR_VIEW_TOKEN);
}

test('custom error pages, chrome, and owner data remain isolated across interleaved requests', async () => {
	const first = await owner('first');

	const second = await owner('second');

	const previousAppName = process.env.APP_NAME;

	const previousMode = process.env.FRONTEND_MODE;

	process.env.APP_NAME = 'retargeted';
	process.env.FRONTEND_MODE = 'api';
	try {
		const responses = await Promise.all(
			Array.from({ length: 8 }, async (_, i) => {
				const name = i % 2 ? 'second' : 'first';

				const middleware = createWebErrorMiddleware({
					enabled: true,
					render: i % 2 ? second : first,
				});

				const response = await middleware(
					new Request(`https://${name}.test/profile`, { headers: { accept: 'text/html' } }),
					async () => {
						await Bun.sleep(i % 2 ? 1 : 8);

						if (i < 6) {
							throw new ValidationError(`message${i}`);
						}

						return tooManyRequestsResponse(
							new Request(`https://${name}.test/limit`, { headers: { accept: 'text/html' } }),
							'Too many requests.',
							17,
						);
					},
				);

				expect(response.status).toBe(i < 6 ? 422 : 429);
				expect(response.headers.get('cache-control')).toBe('no-store');

				if (i >= 6) {
					expect(response.headers.get('retry-after')).toBe('17');
				}

				expect(await response.text()).toBe(
					`<main>${name}:${name}:<h1>${name}:error:${i < 6 ? `message${i}` : 'Too many requests.'}</h1></main>`,
				);

				return response;
			}),
		);

		expect(responses).toHaveLength(8);

		const missing = await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, webErrorView: first },
			view.notFoundHtmlResponse,
		);

		expect(await missing.text()).toBe(
			'<main>first:first:<h1>first:not-found:The page you requested was not found.</h1></main>',
		);
	} finally {
		if (previousAppName === undefined) {
			delete process.env.APP_NAME;
		} else {
			process.env.APP_NAME = previousAppName;
		}

		if (previousMode === undefined) {
			delete process.env.FRONTEND_MODE;
		} else {
			process.env.FRONTEND_MODE = previousMode;
		}
	}
});

test('missing and failed owned templates use escaped safe chrome without borrowing another owner', async () => {
	const custom = await owner('custom');

	const broken = view.createWebErrorView(() => {
		throw new Error('broken template');
	});

	const missing = view.createWebErrorView(() => undefined);

	const input = {
		status: 422,
		title: '<unsafe>',
		message: '<script>',
		request: new Request('https://app.test/post', {
			method: 'POST',
			headers: { referer: 'https://evil.test/private?secret=1' },
		}),
	};

	const [customHtml, ...safe] = await Promise.all(
		[custom, broken, missing, undefined].map(async (render) =>
			(await view.htmlErrorResponse(input, render)).text(),
		),
	);

	expect(customHtml).toContain('custom:custom');
	for (const html of safe) {
		expect(html).toContain('&lt;script&gt;');
		expect(html).toContain('href="/">Go back');
		expect(html).not.toContain('custom:custom');
		expect(html).not.toContain('evil.test');
		expect(html).not.toContain('<script>');
	}
});

test('two transports render their own missing assets and paths with isolated safe defaults', async () => {
	const first = await owner('transport-first');

	const second = await owner('transport-second');

	const servers = [first, second, undefined].map((errorView) =>
		serve({
			port: 0,
			hostname: '127.0.0.1',
			errorView,
		}),
	);

	try {
		await Promise.all(
			servers.flatMap((server, index) =>
				['/assets/missing.css', '/missing'].map(async (path) => {
					const response = await fetch(`http://127.0.0.1:${server.port}${path}`);

					expect(response.status).toBe(404);
					expect(response.headers.get('cache-control')).toBe('no-store');
					const body = await response.text();

					if (index < 2) {
						const name = index ? 'transport-second' : 'transport-first';

						expect(body).toBe(
							`<main>${name}:${name}:<h1>${name}:not-found:The page you requested was not found.</h1></main>`,
						);
						expect(body).not.toContain(index ? 'transport-first' : 'transport-second');
					} else {
						expect(body).toContain('<!doctype html>');
						expect(body).not.toContain('transport-first');
						expect(body).not.toContain('transport-second');
					}
				}),
			),
		);
	} finally {
		await Promise.all(servers.map((server) => server.stop(true)));
	}
});

test("an error answered inside a request renders with that request's error page", async () => {
	const render = view.createWebErrorView((input) => `application:${input.message}`);

	const request = new Request('https://app.test/profile', { headers: { accept: 'text/html' } });

	await runWithRequestMeta(
		{ ipAddress: null, userAgent: null, webErrorView: render, viewsEnabled: true },
		async () => {
			const error = new ValidationError('first', { name: ['required'] });

			const refuse = (message: string) =>
				withErrorHandling((_request: Request): Response => {
					throw new ValidationError(message);
				})(request);

			const [first, second] = await Promise.all([refuse('first'), refuse('second')]);

			for (const [response, text] of [
				[
					await view.htmlErrorResponse({ status: 422, title: 'first', message: 'first', request }),
					'application:first',
				],
				[await webErrorResponse(error, request), 'application:first'],
				[first, 'application:first'],
				[second, 'application:second'],
			] as const) {
				expect(response?.headers.get('cache-control')).toBe('no-store');
				expect(await response?.text()).toBe(text);
			}

			// A refusal for an API stays JSON, whatever page the request has.
			expect(await errorResponse(error).json()).toEqual({
				error: 'first',
				code: 'validation_failed',
				details: { name: ['required'] },
			});
		},
	);
});
