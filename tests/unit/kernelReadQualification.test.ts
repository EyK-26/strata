import { expect, test } from 'bun:test';

import { CORE_CONFIG_TOKEN } from '@getstrata/bootstrap/config';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import type { HttpPersistenceOptions } from '@getstrata/bootstrap/persistenceContracts';
import { createInProcessHandler, webServerResource } from '@getstrata/bootstrap/web/server';
import {
	currentAuthUser,
	currentCredentialSource,
	runWithAuthContext,
} from '@getstrata/core/auth/authContext';
import { absentAuth, authenticatedAuth } from '@getstrata/core/auth/authOutcome';
import {
	CORE_HTTP_METRICS_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { ValidationError } from '@getstrata/core/errors/http';
import { verifyCsrfTokenValue } from '@getstrata/core/http/csrfToken';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';
import { createApplication } from '@getstrata/core/runtime/application';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';
import { currentTraceId } from '@getstrata/core/tracing/traceContext';
import { createTracingRuntime } from '@getstrata/core/tracing/tracingMiddleware';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';

import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';

import { createMockDependencies } from './testHelpers';

const origin = 'http://127.0.0.1';

function metadata(authenticate: ReturnType<HttpPersistenceOptions['metadata']>['authenticate']) {
	return {
		authenticate,
		memberships: async () => [],
		userTenantId: async () => 6,
		tenant: async (id: number) => ({ id, slug: 'fixture' }),
	};
}

const anonymous = Object.assign(() => metadata(async () => absentAuth), {
	standardCredentials: true as const,
});

test('nested transports isolate CSRF demand and apply private caching to plain JSON', async () => {
	const token = {
		secret: 'request-owned-token-fixture-at-least-thirty-two-characters',
		cookieName: 'local_csrf',
		production: false,
	};

	const { kernel } = instrumentedKernel({ csrf: { token } });

	const demand = () => {
		const value = currentRequestMeta().resolveCsrfToken?.();

		if (!value) {
			throw new Error('Missing CSRF demand');
		}

		expect(verifyCsrfTokenValue(value, token)).toBe(true);

		return value;
	};

	const inner = kernel.read(() => Response.json({ token: demand() }));

	const outer = kernel.route(async () => {
		const value = demand();

		const nested = await handle(new Request(origin + '/inner'));

		const cookie = nested.headers.getSetCookie();

		expect(cookie).toHaveLength(1);
		expect(cookie[0]).not.toContain(value);
		expect(nested.headers.get('cache-control')).toBe('private, no-store');
		expect(await nested.json()).toEqual({ token: cookie[0]?.split(';')[0]?.split('=')[1] });
		expect(demand()).toBe(value);

		return Response.json({ token: value });
	});

	const handle = createInProcessHandler({
		environment: {},
		routes: { '/outer': { GET: outer }, '/inner': { GET: inner } },
	});

	try {
		const response = await handle(new Request(origin + '/outer'));

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		const cookies = response.headers.getSetCookie();

		expect(cookies).toHaveLength(1);
		expect(cookies[0]).toStartWith('local_csrf=');
		expect(await response.json()).toEqual({ token: cookies[0]?.split(';')[0]?.split('=')[1] });
	} finally {
		await handle.drain();
		kernel.dispose();
	}
});

function instrumentedKernel(
	http: Partial<HttpPersistenceOptions> = {},
	container = new ServiceContainer(),
) {
	const invocations: unknown[] = [];

	const descriptors: unknown[] = [];

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		production: false,
		metadata: anonymous,
		...http,
	});

	const kernel = createHttpKernel({
		...dependencies,
		invoke(envelope, work, options) {
			invocations.push(envelope.metadata?.phase);
			descriptors.push(envelope.metadata);

			return dependencies.invoke(envelope, work, options);
		},
	});

	return { kernel, invocations, descriptors };
}

test('anonymous business routes share only a frozen descriptor for the current template', async () => {
	const { kernel, descriptors } = instrumentedKernel();

	const route = kernel.route(() => new Response(currentRequestMeta().requestId));

	const handle = createInProcessHandler({
		environment: {},
		routes: { '/api/first': { GET: route }, '/api/second': { GET: route } },
	});

	try {
		for (const [index, path] of ['first', 'first', 'second', 'first'].entries()) {
			const id = 'request-' + String(index);

			const response = await handle(
				new Request(origin + '/api/' + path, { headers: { 'x-request-id': id } }),
			);

			expect(await response.text()).toBe(id);
			expect(descriptors[index]).toEqual({
				phase: 'business',
				routeTemplate: '/api/' + path,
				credentialSource: null,
			});
			expect(Object.isFrozen(descriptors[index])).toBe(true);
		}

		expect(descriptors[1]).toBe(descriptors[0]);
		expect(descriptors[2]).not.toBe(descriptors[0]);
	} finally {
		await handle.drain();
		kernel.dispose();
	}
});

test('eligible reads retain method, middleware, streaming and telemetry behavior without persistence', async () => {
	const exporter = new InMemorySpanExporter();

	const tracing = createTracingRuntime({ exporter, scheduledDelayMillis: 60_000 });

	const registry = new PrometheusRegistry();

	const container = new ServiceContainer();

	const visits: Array<string | null | undefined> = [];

	const headCancelled: string[] = [];

	container.set(CORE_HTTP_METRICS_TOKEN, registry);
	container.set(CORE_TRACING_RUNTIME_TOKEN, tracing);

	const { kernel, invocations } = instrumentedKernel(
		{
			extensions: {
				beforeAuthentication: () => {
					visits.push('before authentication');
				},
			},
		},
		container,
	);

	const serve = (kind: 'read' | 'route') => {
		const work = (request: Request) => {
			visits.push('handler', currentRequestMeta().requestId, currentTraceId());

			if (new URL(request.url).searchParams.has('invalid')) {
				throw new ValidationError('Invalid order.');
			}

			return new Response(
				new ReadableStream({
					start(stream) {
						if (request.method === 'GET') {
							stream.enqueue(new TextEncoder().encode('order'));
							stream.close();
						}
					},
					cancel() {
						headCancelled.push(kind);
					},
				}),
				{ headers: { 'x-order': 'order-1' } },
			);
		};

		const middleware = {
			middleware: [
				async (_request: Request, next: () => Promise<Response>) => {
					visits.push('middleware:before');
					const response = await next();

					visits.push('middleware:after');

					return response;
				},
			],
		};

		return kind === 'read' ? kernel.read(work, middleware) : kernel.route(work, middleware);
	};

	const handle = createInProcessHandler({
		environment: {},
		routes: {
			'/api/read': { GET: serve('read') },
			'/api/route': { GET: serve('route') },
		},
	});

	const traceId = 'a'.repeat(32);

	try {
		for (const kind of ['read', 'route'] as const) {
			invocations.length = 0;
			const path = `/api/${kind}`;

			const headers = {
				'x-request-id': `fixture-${kind}`,
				traceparent: `00-${traceId}-${'b'.repeat(16)}-01`,
			};

			const send = (method: string, search = '') =>
				handle(new Request(origin + path + search, { method, headers }));

			visits.length = 0;
			const response = await send('GET');

			expect(response.status).toBe(200);
			expect(response.headers.get('x-request-id')).toBe(headers['x-request-id']);
			expect(response.headers.get('x-trace-id')).toBe(traceId);
			expect(response.headers.get('x-order')).toBe('order-1');
			expect(response.headers.get('x-content-type-options')).toBe('nosniff');
			expect(await response.text()).toBe('order');
			expect(visits).toEqual([
				'before authentication',
				'middleware:before',
				'handler',
				headers['x-request-id'],
				traceId,
				'middleware:after',
			]);

			const head = await send('HEAD');

			expect(head.status).toBe(200);
			expect(head.headers.get('x-order')).toBe('order-1');
			expect(head.body).toBeNull();
			expect(headCancelled).toContain(kind);
			const invalid = await send('GET', '?invalid');

			expect(invalid.status).toBe(422);
			expect(invalid.headers.get('x-request-id')).toBe(headers['x-request-id']);
			expect(await invalid.json()).toMatchObject({ error: 'Invalid order.' });
			const beforeMethod = visits.length;

			const unsupported = await send('POST');

			expect(unsupported.status).toBe(405);
			expect(unsupported.headers.get('allow')).toContain('GET');
			expect(visits).toHaveLength(beforeMethod);
			expect(invocations).toEqual(kind === 'read' ? [] : ['business', 'business', 'business']);
			expect(registry.renderMetrics()).toContain(`path="${path}",status="422"} 1`);
		}

		await tracing.forceFlush();
		const names = exporter.getFinishedSpans().map((span) => span.name);

		expect(names.sort()).toEqual([
			'GET /api/read',
			'GET /api/read',
			'GET /api/route',
			'GET /api/route',
			'HEAD /api/read',
			'HEAD /api/route',
		]);
	} finally {
		await handle.drain();
		kernel.dispose();
		await tracing.shutdown();
	}
});

test('both route declarations preserve owned scopes for presented credentials and custom identity', async () => {
	const principal = { id: 21, isActive: true, authVersion: 0 };

	const resolver = () => metadata(async () => authenticatedAuth(principal, 'basic'));

	for (const strategy of ['presented credential', 'custom identity'] as const) {
		const { kernel, invocations } = instrumentedKernel({
			metadata:
				strategy === 'custom identity'
					? resolver
					: Object.assign(() => resolver(), { standardCredentials: true as const }),
		});

		const present =
			strategy === 'custom identity' ? undefined : { authorization: 'Bearer fixture' };

		const work = () => Response.json({ user: currentAuthUser()?.id, tenant: currentTenant()?.id });

		try {
			for (const route of [kernel.read(work), kernel.route(work)]) {
				invocations.length = 0;
				const response = await route(new Request(origin, { headers: present }));

				expect(response.status).toBe(200);
				const result = await response.json();

				expect(result).toMatchObject({ user: 21, tenant: 1 });
				expect(invocations).toEqual(['metadata', 'business']);
			}
		} finally {
			kernel.dispose();
		}
	}
});

test('deadline and caller cancellation keep actual read and ordinary work tracked to settlement', async () => {
	for (const kind of ['read', 'route'] as const) {
		for (const trigger of ['deadline', 'caller'] as const) {
			const { kernel, invocations } = instrumentedKernel();

			const entered = deferred<AbortSignal>();

			const release = deferred();

			const caller = new AbortController();

			const lateBodyCancelled = deferred();

			const work = async (request: Request) => {
				entered.resolve(request.signal);
				await release.promise;

				return new Response(new ReadableStream({ cancel: () => lateBodyCancelled.resolve() }));
			};

			const handle = createInProcessHandler({
				environment: {},
				requestDeadlineMs: trigger === 'deadline' ? 600 : false,
				routes: {
					'/api/orders': { GET: kind === 'read' ? kernel.read(work) : kernel.route(work) },
				},
			});

			try {
				const result = handle(new Request(`${origin}/api/orders`, { signal: caller.signal }));

				const signal = await bounded(entered.promise);

				if (trigger === 'caller') {
					caller.abort('qualification cancellation');
				}

				expect((await bounded(result)).status).toBe(trigger === 'deadline' ? 504 : 499);
				expect(signal.aborted).toBe(true);

				if (trigger === 'caller') {
					expect(signal.reason).toBe('qualification cancellation');
				}

				const draining = handle.drain();

				await pending(draining);
				release.resolve();
				await bounded(draining);
				await bounded(lateBodyCancelled.promise);
				expect(invocations).toEqual(kind === 'read' ? [] : ['business']);
			} finally {
				release.resolve();
				await handle.drain();
				kernel.dispose();
			}
		}
	}
});

test.each([false, true])(
	'native read shutdown waits for admitted work with transport hooks %s',
	async (withHook) => {
		const entered = deferred();

		const release = deferred();

		const listening = deferred<URL>();

		const { kernel, invocations } = instrumentedKernel();

		const stopEvents: string[] = [];

		const hooks: string[] = [];

		const app = createApplication({
			providers: [
				{
					name: 'backing',
					async setup(scope) {
						await scope.acquire({
							name: 'backing',
							open: () => ({ ok: true, value: true }),
							close: () => {
								stopEvents.push('backing.close');
							},
						});
					},
				},
			],
			transports: [
				{
					name: 'http',
					requires: ['backing'],
					async setup(scope) {
						const server = await scope.acquire(
							webServerResource({
								port: 0,
								native: { hostname: '127.0.0.1' },
								routes: {
									'/api/orders': {
										GET: kernel.read(async () => {
											entered.resolve();
											await release.promise;
											stopEvents.push('handler');

											return new Response('order');
										}),
									},
								},
								onRequest: withHook
									? (request, _server, ports) => {
											expect(ports?.database).toBeDefined();
											hooks.push(new URL(request.url).pathname);
										}
									: undefined,
							}),
						);

						listening.resolve(server.url);
					},
				},
			],
		});

		try {
			await app.start();
			const response = fetch(new URL('/api/orders', await bounded(listening.promise)));

			await bounded(entered.promise);
			const stopping = app.stop();

			await pending(stopping);
			expect(stopEvents).toEqual([]);
			release.resolve();
			expect(await (await bounded(response)).text()).toBe('order');
			expect((await bounded(stopping)).successful).toBe(true);
			expect(await app.stop()).toBe(await stopping);
			expect(hooks).toEqual(withHook ? ['/api/orders'] : []);
			expect(stopEvents).toEqual(['handler', 'backing.close']);
			expect(invocations).toEqual(withHook ? ['business'] : []);
		} finally {
			release.resolve();
			await app.stop();
			kernel.dispose();
		}
	},
);

test('read and ordinary admission refuse a throttled request before business opens', async () => {
	for (const kind of ['read', 'route'] as const) {
		const container = new ServiceContainer();

		container.set(CORE_CONFIG_TOKEN, new ConfigStore());
		const { kernel, invocations } = instrumentedKernel(
			{ responsePolicy: { rateLimitPerMinute: 1 } },
			container,
		);

		let calls = 0;

		const work = () => {
			calls++;

			return new Response('order');
		};

		const route = kind === 'read' ? kernel.read(work) : kernel.route(work);

		try {
			expect((await route(new Request(origin))).status).toBe(200);
			const refused = await route(new Request(origin));

			expect(refused.status).toBe(429);
			expect(refused.headers.has('retry-after')).toBe(true);
			expect(calls).toBe(1);
			expect(invocations).toEqual(kind === 'read' ? [] : ['business']);
		} finally {
			kernel.dispose();
		}
	}
});

test('an anonymous route shadows an outer credential without losing browser CSRF protection', async () => {
	const principal = { id: 21, isActive: true, authVersion: 0 };

	const { kernel } = instrumentedKernel();

	let entered = 0;

	const work = async () => {
		await Promise.resolve();
		entered++;

		return Response.json({ user: currentAuthUser(), source: currentCredentialSource() });
	};

	const read = kernel.read(work);

	const business = kernel.route(work);

	try {
		await runWithAuthContext(principal, 'bearer', async () => {
			for (const route of [read, business]) {
				const result = await route(new Request(origin));

				expect(await result.json()).toEqual({ user: null, source: null });
				expect(currentAuthUser()).toBe(principal);
				expect(currentCredentialSource()).toBe('bearer');
			}

			const post = await business(new Request(origin, { method: 'POST' }));

			expect(post.status).toBe(403);
			expect(entered).toBe(2);
			expect(currentCredentialSource()).toBe('bearer');
		});
	} finally {
		kernel.dispose();
	}
});

test('nested JSON renderers follow the route and preserve the outer presentation', async () => {
	const outer = instrumentedKernel({ extensions: { renderError: () => ({ owner: 'outer' }) } });

	const inner = instrumentedKernel({ extensions: { renderError: () => ({ owner: 'inner' }) } });

	const inside = inner.kernel.read(() => {
		throw new ValidationError('invalid inner');
	});

	let nested: Response | undefined;

	const outside = outer.kernel.route(async () => {
		nested = await inside(new Request(origin + '/inner'));
		throw new ValidationError('invalid outer');
	});

	try {
		const result = await outside(
			new Request(origin + '/outer', { headers: { Accept: 'text/html' } }),
		);

		expect(result.status).toBe(422);
		expect(await result.json()).toEqual({ owner: 'outer' });
		expect(nested?.status).toBe(422);
		expect(await nested?.json()).toEqual({ owner: 'inner' });
		expect(nested?.headers.get('x-request-id')).not.toBe(result.headers.get('x-request-id'));
	} finally {
		outer.kernel.dispose();
		inner.kernel.dispose();
	}
});

test('signed-in routes reuse one frozen descriptor per route and credential kind', async () => {
	const { kernel, descriptors } = instrumentedKernel({
		metadata: () =>
			metadata(async (request) =>
				authenticatedAuth(
					{ id: 4, isActive: true, authVersion: 0 },
					request?.headers.has('cookie') ? 'session' : 'basic',
				),
			),
	});

	const handle = createInProcessHandler({
		environment: {},
		routes: { '/api/orders': { GET: kernel.route(() => new Response('ok')) } },
	});

	try {
		for (const headers of [
			new Headers({ cookie: 'a=1' }),
			new Headers(),
			new Headers({ cookie: 'a=1' }),
		]) {
			const response = await handle(new Request(origin + '/api/orders', { headers }));

			expect([response.status, await response.text()]).toEqual([200, 'ok']);
		}

		const business = descriptors.filter((_, index) => index % 2 === 1);

		expect(
			business.map((descriptor) => Reflect.get(Object(descriptor), 'credentialSource')),
		).toEqual(['session', 'basic', 'session']);
		expect(business[2]).toBe(business[0]);
		expect(descriptors[2]).toBe(descriptors[0]);
		expect(descriptors.every((descriptor) => Object.isFrozen(descriptor))).toBe(true);
	} finally {
		await handle.drain();
		kernel.dispose();
	}
});
