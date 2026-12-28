import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { BunRequest } from 'bun';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { asset, defineRoutes } from '#bootstrap/routes';
import { createDatabaseBindings } from '#core/database/bindings';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { createApplication } from '#core/runtime/application';

import { ServiceContainer } from '../../src/core/contracts/container';
import { moduleRoutes } from '../helpers/compileRoutes';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
} from '../helpers/isolatedPostgres';
import { kernelRoutes } from '../helpers/kernelRoutes';
import { serve } from '../helpers/openServer';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies } from '../unit/testHelpers';

let previousOrigin: string | undefined;

let previousTenancy: string | undefined;

beforeEach(() => {
	previousOrigin = process.env.CORS_ALLOWED_ORIGINS;
	process.env.CORS_ALLOWED_ORIGINS = 'https://client.example';
	previousTenancy = process.env.TENANCY_DRIVER;
	process.env.TENANCY_DRIVER = 'none';
});
afterEach(() => {
	restoreEnvVar('CORS_ALLOWED_ORIGINS', previousOrigin);
	restoreEnvVar('TENANCY_DRIVER', previousTenancy);
});

describe('native route values at the framework server boundary', () => {
	test('module builders preserve BunFile identity and snapshot validated directory declarations', () => {
		const dependencies = createMockDependencies(new ServiceContainer());

		const file = Bun.file(new URL('../fixtures/native/index.html', import.meta.url));

		const directory = { dir: './public' };

		const values = defineRoutes({
			file: asset('/file', file),
			directory: asset('/directory/*', directory),
		});

		const api = moduleRoutes(dependencies, {
			modules: [{ name: 'native-values', routes: values }],
		});

		const web = moduleRoutes(dependencies, {
			surfaces: ['web'],
			modules: [{ name: 'native-values', webRoutes: values }],
		});

		for (const [prefix, routes] of [
			['/api/v1', api],
			['', web],
		] as const) {
			expect(routes[`${prefix}/file`]).toBe(file);
			expect(routes[`${prefix}/file`]).toBeInstanceOf(Blob);
			expect(routes[`${prefix}/directory/*`]).toEqual(directory);
			expect(Object.isFrozen(routes[`${prefix}/directory/*`])).toBe(true);
		}
	});

	test('inert method-map fields cannot disable middleware around executable callbacks', async () => {
		const dependencies = createMockDependencies(new ServiceContainer());

		const callbacks = { GET: () => new Response('read'), POST: () => new Response('write') };

		expect(() =>
			kernelRoutes(dependencies, () => ({ '/partial': { ...callbacks, inert: false } })),
		).toThrow('Unsupported route method: inert');
		const routes = kernelRoutes(dependencies, () => ({ '/partial': callbacks }));

		const server = serve({ port: 0, hostname: '127.0.0.1', routes });

		try {
			const rejected = await fetch(new URL('/partial', server.url), { method: 'POST' });

			expect(rejected.status).toBe(403);
			expect(await rejected.json()).toEqual({
				error: 'Invalid or missing CSRF token.',
				code: 'csrf_token_mismatch',
			});
			const read = await fetch(new URL('/partial', server.url));

			expect(await read.text()).toBe('read');
			expect(read.headers.get('x-request-id')).toBeTruthy();
			expect(read.headers.getSetCookie()).toEqual([]);
			const issued = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

			const cookie = issued.cookie.split(';')[0] ?? '';

			const allowed = await fetch(new URL('/partial', server.url), {
				method: 'POST',
				headers: {
					cookie,
					'x-csrf-token': decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1)),
					origin: server.url.origin,
				},
			});

			expect(allowed.status).toBe(200);
			expect(await allowed.text()).toBe('write');
			expect(allowed.headers.get('x-request-id')).toBeTruthy();
		} finally {
			await server.stop(true);
		}
	});

	test('a route parameter is percent-decoded exactly once', async () => {
		const server = serve({
			port: 0,
			hostname: '127.0.0.1',
			routes: {
				'/encoded/:id': (request: BunRequest<'/encoded/:id'>) =>
					Response.json({ ...request.params }),
			},
		});

		try {
			for (const [encoded, id] of [
				['42', '42'],
				['caf%C3%A9', 'café'],
				['100%25', '100%'],
				['%252F', '%2F'],
				['a%2Fb', 'a/b'],
				['%2525', '%25'],
				['%25E0%25A4%25A', '%E0%A4%A'],
			]) {
				const response = await fetch(new URL(`/encoded/${encoded}`, server.url));

				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ id });
			}
		} finally {
			await server.stop(true);
		}
	});
});

test('public module route composition runs the module middleware around the handler it composes', async () => {
	const { createHttpKernel } = await import('../../src/bootstrap/httpKernel');

	const { runWithRequestMeta } = await import('#core/http/requestMetaContext');

	const events: string[] = [];

	const phases: unknown[] = [];

	const isolated = await createIsolatedPostgres('route_values');

	const application = createApplication({
		providers: [isolatedPostgresProvider(isolated)],
		services: createDatabaseBindings({
			main: isolatedConnection(isolated),
		}),
	});

	await startIsolatedPostgresApplication(application, [isolated]);

	const base = createMockDependencies(
		new ServiceContainer(),
		undefined,
		undefined,
		createPersistenceInvocation(application),
	);

	// Keep the generic invocation signature; record only its externally visible envelopes.
	const invoke: typeof base.invoke = (envelope, work) => {
		phases.push(envelope.metadata?.phase);

		return base.invoke(envelope, work);
	};

	const kernel = createHttpKernel({ ...base, invoke });

	const middleware: import('#core/http/middleware').Middleware[] = [
		async (request, next) =>
			runWithRequestMeta({ ...currentRequestMeta(), userAgent: 'module-owned' }, async () => {
				events.push('outer.before');
				const response = await next();

				expect(currentRequestMeta().userAgent).toBe('module-owned');
				events.push('outer.after');
				response.headers.set('x-module-outer', 'applied');
				expect(request.url).toContain('/composed');

				return response;
			}),
		async (_request, next) => {
			events.push('inner.before');
			expect(currentRequestMeta().userAgent).toBe('module-owned');
			const response = await next();

			events.push('inner.after');

			return response;
		},
	];

	const handler = async () => {
		events.push('handler');
		expect(currentRequestMeta().userAgent).toBe('module-owned');

		return new Response('native middleware', { status: 201 });
	};

	const wrapped = {
		'/composed': { GET: kernel.route(handler, { middleware }) },
		'/static': kernel.route(() => new Response('static response', { status: 202 })),
	};

	const server = serve({ routes: wrapped });

	try {
		const before = currentRequestMeta().userAgent;

		const response = await fetch(new URL('/composed', server.url));

		expect(response.status).toBe(201);
		expect(await response.text()).toBe('native middleware');
		expect(response.headers.get('x-module-outer')).toBe('applied');
		expect(events).toEqual([
			'outer.before',
			'inner.before',
			'handler',
			'inner.after',
			'outer.after',
		]);
		expect(currentRequestMeta().userAgent).toBe(before);
		// A separate empty middleware declaration keeps the static transport contract
		// observable without the /composed-only assertions above.
		events.length = 0;
		const staticResponse = await fetch(new URL('/static', server.url));

		expect(staticResponse.status).toBe(202);
		expect(await staticResponse.text()).toBe('static response');
		expect(phases.filter(Boolean)).toEqual(['metadata', 'business', 'metadata', 'business']);
	} finally {
		await server.stop(true);
		await application.stop();
	}
});
