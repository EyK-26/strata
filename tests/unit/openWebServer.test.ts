import { describe, expect, spyOn, test } from 'bun:test';

import { currentRequestMeta } from '#core/http/requestMetaContext';
import { Logger } from '#core/logging/logger';

import { serve } from '../helpers/openServer';

describe('openWebServer', () => {
	test('unknown routes return an HTML 404', async () => {
		const server = serve({ port: 0, hostname: '127.0.0.1' });

		const response = await fetch(`http://127.0.0.1:${server.port}/forum/nope/nope`);

		const html = await response.text();

		expect(response.status).toBe(404);
		expect(response.headers.get('content-type')).toContain('text/html');
		expect(html).toContain('<!doctype html>');
		expect(html).not.toContain('href="/assets/app.css"');
		expect(html).toContain('Not Found');

		server.stop(true);
	});

	test('unknown routes answer JSON to JSON clients and in API-only applications', async () => {
		const negotiated = serve({
			port: 0,
			hostname: '127.0.0.1',
		});

		// An API-only application's response policy marks views disabled for every request.
		const apiOnly = serve({
			port: 0,
			hostname: '127.0.0.1',
			env: { FRONTEND_MODE: 'api' },
		});

		const probe = async (server: ReturnType<typeof serve>, path: string, accept?: string) => {
			const response = await fetch(new URL(path, server.url), {
				headers: accept ? { accept } : {},
			});

			const body = await response.text();

			expect(response.status).toBe(404);

			if (!response.headers.get('content-type')?.startsWith('application/json')) {
				expect(body).toContain('<!doctype html>');

				return 'html';
			}

			expect(JSON.parse(body)).toEqual({ error: 'Not Found', code: 'not_found' });
			expect(response.headers.get('cache-control')).toBe('no-store');

			return 'json';
		};

		try {
			expect(await probe(negotiated, '/nope')).toBe('html');
			expect(await probe(negotiated, '/nope', 'text/html,application/xhtml+xml')).toBe('html');
			expect(await probe(negotiated, '/nope', 'application/json')).toBe('json');
			expect(await probe(negotiated, '/api/nope', 'text/html')).toBe('json');
			for (const path of ['/nope', '/api/nope']) {
				for (const accept of [undefined, 'text/html', 'application/json']) {
					expect(await probe(apiOnly, path, accept)).toBe('json');
				}
			}
		} finally {
			negotiated.stop(true);
			apiOnly.stop(true);
		}
	});

	test('records the socket address so throttles key on the real client', async () => {
		const server = serve({
			port: 0,
			hostname: '127.0.0.1',
			routes: {
				'/whoami': async () => new Response(currentRequestMeta().ipAddress ?? 'none'),
				'/*': async () => new Response(currentRequestMeta().ipAddress ?? 'none'),
			},
		});

		const viaRoute = await fetch(`http://127.0.0.1:${server.port}/whoami`);

		expect(await viaRoute.text()).toBe('127.0.0.1');

		const viaFetch = await fetch(`http://127.0.0.1:${server.port}/anything-else`);

		expect(await viaFetch.text()).toBe('127.0.0.1');

		server.stop(true);
	});

	test('an error escaping every middleware is logged and answered with a neutral JSON 500', async () => {
		const logged = spyOn(console, 'error').mockImplementation(() => undefined);

		try {
			for (const errorDetails of [false, true]) {
				logged.mockClear();
				const server = serve({
					port: 0,
					env: { APP_ENV: 'production' },
					// Private development diagnostics must be an explicit owner choice.
					...(errorDetails ? { logger: new Logger('diagnostic', { errorDetails }) } : {}),
					hostname: '127.0.0.1',
					routes: {
						'/boom': () => {
							throw new Error('route exploded at /srv/app/secret.ts');
						},
						'/*': () => {
							throw new Error('fallback exploded');
						},
					},
				});

				try {
					expect(server.development).toBe(false);

					// A declared route and the wildcard fallback both end at the same boundary.
					for (const path of ['/boom', '/not-a-route']) {
						const response = await fetch(`http://127.0.0.1:${server.port}${path}`);

						expect(response.status).toBe(500);
						expect(response.headers.get('content-type')).toContain('application/json');
						expect(response.headers.get('x-content-type-options')).toBe('nosniff');
						expect(response.headers.get('cache-control')).toBe('no-store');
						expect(await response.json()).toEqual({
							code: 'internal_error',
							error: 'Internal server error.',
						});
					}

					expect(logged).toHaveBeenCalledTimes(2);
					const entries = logged.mock.calls.map(([line]) => JSON.parse(String(line)));

					for (const entry of entries) {
						expect(entry).toMatchObject({
							level: 'error',
							channel: errorDetails ? 'diagnostic' : 'app',
							message: 'Unhandled error escaped the request pipeline',
							timestamp: expect.any(String),
							error: { name: 'Error' },
						});
					}

					if (errorDetails) {
						expect(String(logged.mock.calls[0]?.[0])).toContain('route exploded');
						expect(String(logged.mock.calls[1]?.[0])).toContain('fallback exploded');
						expect(entries.every((entry) => typeof entry.error.stack === 'string')).toBe(true);
					} else {
						expect(entries.map((entry) => entry.error.message)).toEqual([
							'[redacted]',
							'[redacted]',
						]);
						expect(entries.every((entry) => entry.error.stack === undefined)).toBe(true);
						expect(JSON.stringify(entries)).not.toContain('/srv/app/secret.ts');
						expect(JSON.stringify(entries)).not.toContain('route exploded');
						expect(JSON.stringify(entries)).not.toContain('fallback exploded');
					}
				} finally {
					await server.stop(true);
				}
			}
		} finally {
			logged.mockRestore();
		}
	});

	test('runs Bun in development mode only outside production', () => {
		for (const [env, development] of [
			[{}, false],
			[{ NODE_ENV: 'production' }, false],
			[{ APP_ENV: 'local' }, true],
		] as const) {
			const server = serve({ port: 0, env, hostname: '127.0.0.1' });

			try {
				expect(server.development).toBe(development);
			} finally {
				server.stop(true);
			}
		}
	});
});
