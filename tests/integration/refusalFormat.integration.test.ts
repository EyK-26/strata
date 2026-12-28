/**
 * The format of a refusal over a real server of a React application: the surface of the matched
 * route decides it, and where no route matched an `/api/` path is JSON.
 */
import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { defineRoutes, get, post } from '../../src/bootstrap/routes';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
import { pageRoot } from '../helpers/pageRoot';

const api = defineRoutes({
	thing: get('/thing', () => ({ ok: true })),
	save: post('/save', () => ({ ok: true }), { csrf: 'exempt' }),
	slow: get(
		'/slow',
		async () => {
			await Bun.sleep(400);

			return {};
		},
		{ request: { deadlineMs: 20 } },
	),
});

const web = defineRoutes({
	home: get('/home', () => new Response('home')),
	// A page under `/api/` is still a page.
	apiPage: get('/api/page', () => {
		throw new Error('boom');
	}),
});

test('a refusal is JSON on the API and HTML on a page, whatever the client accepts', async () => {
	const database = await createIsolatedPostgres('refusalformat');

	const root = await pageRoot({
		'pages/home.tsx': 'export default function Page() { return null; }\n',
	});

	try {
		const booted = await composeApplication(
			{
				name: 'test',
				frontend: 'react',
				register: { modules: [], jobs: [], listeners: [] } as never,
				routes: { web, api },
			},
			{ root },
		).boot({
			mode: 'http',
			environment: {
				APP_ENV: 'test',
				APP_URL: 'http://localhost',
				DATABASE_URL: database.url,
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				MAIL_DRIVER: 'log',
				OTEL_SDK_DISABLED: 'true',
				SESSION_SECRET: 'refusal-format-session-secret-of-sufficient-length',
				SIGNED_URL_SECRET: 'refusal-format-signing-secret-of-sufficient-length',
				MAX_REQUEST_BODY_BYTES: '1000',
			},
			server: { port: 0, native: { hostname: '127.0.0.1' } },
		});

		try {
			const send = async (path: string, init: RequestInit, headers: Record<string, string>) => {
				const response = await fetch(new URL(path, booted.server.url), { ...init, headers });

				await response.text();

				return [response.status, response.headers.get('content-type')?.split(';')[0]];
			};

			const clients: Record<string, string>[] = [
				{ accept: '*/*' },
				{ accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
				{ accept: '*/*', cookie: 'preference=compact' },
				{ accept: 'text/html', cookie: 'preference=compact' },
			];

			const json = [
				['/api/v1/nope', {}, 404],
				['/api/v1/nope', { method: 'POST', body: '{}' }, 404],
				['/api/v1/thing', { method: 'DELETE' }, 405],
				['/api/v1/save', { method: 'POST', body: 'x'.repeat(2000) }, 413],
				['/api/v1/slow', {}, 504],
			] as const;

			const pages = [
				['/nope', {}, 404],
				['/home', { method: 'DELETE' }, 405],
				['/api/page', {}, 500],
			] as const;

			for (const headers of clients) {
				for (const [path, init, status] of json) {
					expect([path, headers, ...(await send(path, init, headers))]).toEqual([
						path,
						headers,
						status,
						'application/json',
					]);
				}

				for (const [path, init, status] of pages) {
					expect([path, headers, ...(await send(path, init, headers))]).toEqual([
						path,
						headers,
						status,
						'text/html',
					]);
				}
			}
		} finally {
			await booted.application.stop({ reason: 'TEST' });
		}
	} finally {
		await database.drop();
		await rm(root, { recursive: true, force: true });
	}
});
