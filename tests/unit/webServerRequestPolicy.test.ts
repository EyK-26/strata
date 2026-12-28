import { expect, test } from 'bun:test';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import { type Context, defineRoutes, patch, post, put } from '#bootstrap/routes';
import { createInProcessHandler, createWebServer } from '#bootstrap/web/server';
import { establishedAuthReader } from '#core/auth/authReader';
import { LifecycleCoordinator } from '#core/lifecycle/gracefulShutdown';
import { Logger } from '#core/logging/logger';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { checkedRouteRequestPolicy } from '../../src/bootstrap/requestPolicy';
import { ServiceContainer } from '../../src/core/contracts/container';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { moduleRoutes } from '../helpers/compileRoutes';
import { withRequestPolicy } from '../helpers/routeRules';

import { createMockDependencies } from './testHelpers';

test('body ceilings account for per-method limits through module wrapping', async () => {
	const env = { MAX_REQUEST_BODY_BYTES: '8', MAX_UPLOAD_BYTES: '32' };

	const container = new ServiceContainer();

	const user = { id: 1, role: 'admin', isActive: true, authVersion: 0 };

	const credentialSource = 'basic' as const;

	container.set(CORE_AUTH_TOKEN, {
		...establishedAuthReader,
		authenticate: async () => ({ status: 'authenticated', user, credentialSource }),
		resolveWithSource: async () => ({ user, credentialSource }),
	});

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		responsePolicy: { maxBodyBytes: 8 },
	});

	const read = async ({ request }: Context) => new Response(await request.text());

	const routes = moduleRoutes(dependencies, {
		modules: [
			{
				name: 'application',
				routes: defineRoutes({
					plain: post('/body', read),
					upload: put('/body', read, { request: { maxBodyBytes: 'upload' } }),
					small: patch('/body', read, { request: { maxBodyBytes: 4 } }),
					large: post('/large', read, { request: { maxBodyBytes: 64 } }),
				}),
			},
		],
	});

	const server = createWebServer({
		port: 0,
		env,
		native: { hostname: '127.0.0.1' },
		routes,
	});

	const send = (path: string, method: string, bytes: number) =>
		fetch(new URL(`/api/v1${path}`, server.url), { method, body: 'x'.repeat(bytes) });

	try {
		const plain = await send('/body', 'POST', 8);

		expect(await plain.text()).toBe('x'.repeat(8));

		for (const [path, method, bytes] of [
			['/body', 'POST', 9],
			['/body', 'PUT', 33],
			['/body', 'PATCH', 5],
			['/large', 'POST', 65],
		] as const) {
			const denied = await send(path, method, bytes);

			expect(denied.status).toBe(413);
			await denied.body?.cancel();
		}

		const limited = await send('/body', 'PATCH', 4);

		const upload = await send('/body', 'PUT', 32);

		const largest = await send('/large', 'POST', 64);

		expect(await limited.text()).toBe('xxxx');
		expect(await upload.text()).toBe('x'.repeat(32));
		expect(await largest.text()).toBe('x'.repeat(64));

		const streamed = await fetch(new URL('/api/v1/body', server.url), {
			method: 'POST',
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('abcde'));
					controller.enqueue(new TextEncoder().encode('fghij'));
					controller.close();
				},
			}),
		});

		expect(streamed.status).toBe(413);
		expect(streamed.headers.get('x-request-id')).toBeTruthy();
		await streamed.body?.cancel();
	} finally {
		await server.stop(true);
	}
});

test('rejects invalid route and server limits before serving', () => {
	expect(() => checkedRouteRequestPolicy({ maxBodyBytes: 0 })).toThrow('Body limit');
	expect(() => checkedRouteRequestPolicy({ deadlineMs: -1 })).toThrow('Request deadline');
	expect(() => checkedRouteRequestPolicy({ deadlineMs: 2_147_483_648 })).toThrow(
		'Request deadline',
	);
	expect(() => checkedRouteRequestPolicy({ idleTimeoutSeconds: 256 })).toThrow(
		'Route idle timeout',
	);
	expect(() => createWebServer({ port: 0, requestDeadlineMs: Number.NaN })).toThrow(
		'Request deadline',
	);
	expect(() => createWebServer({ port: 0, env: { MAX_REQUEST_BODY_BYTES: '0' } })).toThrow();
});

test('a timed-out request returns 504, aborts work, and drains before cleanup', async () => {
	const lifecycle = new LifecycleCoordinator({ timeoutMs: 1_000 });

	const release = deferred();

	const aborted = deferred<unknown>();

	const cancelled = deferred<unknown>();

	const logs: string[] = [];

	const logger = new Logger('tests', {
		sink: {
			write: (line) => {
				logs.push(line);
			},
		},
	});

	const server = createWebServer({
		port: 0,
		lifecycle,
		logger,
		requestDeadlineMs: false,
		native: { hostname: '127.0.0.1' },
		respond: async (_request, work) => {
			const response = await work();

			response.headers.set('x-policy', 'public');

			return response;
		},
		routes: {
			'/slow': withRequestPolicy(
				async (request: Request) => {
					request.signal.addEventListener('abort', () => aborted.resolve(request.signal.reason), {
						once: true,
					});
					await release.promise;

					return new Response(new ReadableStream({ cancel: cancelled.resolve }));
				},
				{ deadlineMs: 30 },
			),
		},
	});

	try {
		const response = await bounded(fetch(new URL('/slow', server.url)), 'deadline response');

		expect(response.status).toBe(504);
		expect(response.headers.get('x-policy')).toBe('public');
		expect(await response.json()).toEqual({
			code: 'gateway_timeout',
			error: 'Request deadline exceeded.',
		});
		const reason = await bounded(aborted.promise, 'handler abort');

		expect(reason).toBeInstanceOf(DOMException);
		expect((reason as DOMException).name).toBe('TimeoutError');

		const shutdown = lifecycle.shutdown('DEADLINE_DRAIN');

		await pending(shutdown);
		release.resolve();
		expect(await bounded(cancelled.promise, 'unclaimed stream cancellation')).toBe(reason);
		expect((await bounded(shutdown, 'deadline shutdown')).successful).toBe(true);
		const entries = logs
			.map((line) => JSON.parse(line))
			.filter((entry) => entry.requestId === response.headers.get('x-request-id'));

		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ status: 504, phase: 'handler', route: '/slow' });
		expect(entries[0].durationMs).toBeGreaterThanOrEqual(20);
	} finally {
		release.resolve();
		await server.stop(true);
	}
});

test('the fallback uses the default deadline and an event stream can opt out', async () => {
	const entered = deferred();

	const release = deferred();

	const server = createWebServer({
		port: 0,
		requestDeadlineMs: 30,
		native: { hostname: '127.0.0.1' },
		handle: async (request) => {
			request.signal.throwIfAborted();
			await release.promise;
			request.signal.throwIfAborted();

			return new Response('fallback');
		},
		routes: {
			'/events': withRequestPolicy(
				async (request: Request) => {
					entered.resolve();
					await release.promise;
					request.signal.throwIfAborted();

					return new Response('data: ready\n\n', {
						headers: { 'content-type': 'text/event-stream' },
					});
				},
				{ deadlineMs: false, idleTimeoutSeconds: 0 },
			),
		},
	});

	const events = fetch(new URL('/events', server.url));

	void events.catch(() => undefined);

	try {
		await bounded(entered.promise, 'event stream admission');
		const fallback = await bounded(fetch(new URL('/slow', server.url)), 'fallback deadline');

		expect(fallback.status).toBe(504);
		await fallback.text();
		await pending(events);

		release.resolve();
		const response = await bounded(events, 'event stream response');

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/event-stream');
		expect(await response.text()).toBe('data: ready\n\n');
	} finally {
		release.resolve();
		await server.stop(true);
		await Promise.allSettled([events]);
	}
});

test('SCIM transport errors preserve the protocol, request identity and allowed methods', async () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	let handlers = 0;

	const handler = kernel.route(
		async () => {
			handlers++;

			return new Response(null, { status: 204 });
		},
		{ scim: [] },
	);

	const server = createWebServer({
		port: 0,
		native: { hostname: '127.0.0.1' },
		routes: { '/scim/Users': { GET: handler } },
	});

	try {
		const response = await fetch(new URL('/scim/Users', server.url), {
			method: 'POST',
			headers: { accept: 'text/html', 'x-request-id': 'scim-method-refusal' },
		});

		expect(response.status).toBe(405);
		expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('content-type')).toBe('application/scim+json');
		expect(response.headers.get('x-request-id')).toBe('scim-method-refusal');
		expect(await response.json()).toEqual({
			schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
			detail: 'Method Not Allowed',
			status: '405',
		});
		expect(handlers).toBe(0);
	} finally {
		await server.stop(true);
	}
});

test('a refusal ahead of a route is written for the surface of the route, wherever it is', async () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const answer = () => new Response('unreachable');

	const handle = createInProcessHandler({
		environment: { FRONTEND_MODE: 'react' },
		routes: {
			'/hooks': { POST: kernel.route(answer) },
			'/api/pages': { GET: kernel.route(answer, { surface: 'web' }) },
		},
	});

	const refused = async (path: string, accept: string) => {
		const response = await handle(
			new Request(`https://example.test${path}`, { method: 'DELETE', headers: { accept } }),
		);

		return [response.status, response.headers.get('content-type')?.split(';')[0]];
	};

	expect(await refused('/hooks', 'text/html')).toEqual([405, 'application/json']);
	expect(await refused('/api/pages', 'text/html')).toEqual([405, 'text/html']);
	expect(await refused('/api/pages', 'application/json')).toEqual([405, 'application/json']);
});
