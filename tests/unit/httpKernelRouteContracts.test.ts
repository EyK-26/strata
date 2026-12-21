import { expect, mock, test } from 'bun:test';

import { CORE_CONFIG_TOKEN, CORE_HTTP_THROTTLE_STORE_TOKEN } from '@getstrata/bootstrap/config';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel, type HttpRouteOptions } from '@getstrata/bootstrap/httpKernel';
import { invalidAuth } from '@getstrata/core/auth/authOutcome';
import { CORE_EXECUTION_CONTEXT_TOKEN } from '@getstrata/core/contracts/executionContext';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import {
	currentRequestMeta,
	type RequestMeta,
	runWithRequestMeta,
} from '@getstrata/core/http/requestMetaContext';

import { dispatchOwnedRoute } from '../../src/bootstrap/ownedHttpRoute';

import { createMockDependencies } from './testHelpers';

const endpoint = 'https://app.example.test/integrations';

test('named route services use the business invocation and keep database authority in its ports', async () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const route = kernel.routeWithServices(
		{ execution: CORE_EXECUTION_CONTEXT_TOKEN },
		(_request, ports, services) => {
			expect(ports.execution).toBe(services.execution);
			expect(services.execution.kind).toBe('request');

			return Response.json({ id: ports.established.tenant.id });
		},
	);

	const refused = mock(() => new Response('Unexpected handler.'));

	const unsafe = kernel.routeWithServices({ database: DATABASE_SESSION_TOKEN }, refused);

	expect(await (await route(new Request(endpoint))).json()).toEqual({ id: 1 });
	expect((await unsafe(new Request(endpoint))).status).toBe(500);
	expect(refused).not.toHaveBeenCalled();
});

test('anonymous single-tenant routes enter business once and still refuse presented credentials', async () => {
	const visits: unknown[] = [];

	const authenticate = mock(async () => invalidAuth('bearer'));

	const metadata = Object.assign(
		() => ({
			authenticate,
			memberships: async () => [],
			userTenantId: async () => 1,
			tenant: async () => ({ id: 1, slug: 'default' }),
		}),
		{ standardCredentials: true as const },
	);

	const dependencies = createMockDependencies(
		new ServiceContainer(),
		undefined,
		undefined,
		undefined,
		{
			features: {
				sessionEnabled: false,
				emailVerificationRequired: false,
				viewsEnabled: false,
				publicReadsEnabled: false,
			},
			metadata,
			extensions: {
				beforeAuthentication: () => {
					visits.push('beforeAuthentication');
				},
			},
		},
	);

	const kernel = createHttpKernel({
		...dependencies,
		invoke: (envelope, work, options) => {
			visits.push(envelope.metadata?.phase);

			return dependencies.invoke(envelope, work, options);
		},
	});

	const route = kernel.route(
		() => {
			visits.push('handler');

			return Response.json({ ok: true });
		},
		{
			csrf: 'exempt',
			middleware: [
				(_request, next) => {
					visits.push('middleware');

					return next();
				},
			],
		},
	);

	expect(await (await route(new Request(endpoint))).json()).toEqual({ ok: true });
	expect(visits).toEqual(['beforeAuthentication', 'business', 'middleware', 'handler']);
	expect(authenticate).not.toHaveBeenCalled();

	visits.length = 0;
	const rejected = await route(
		new Request(endpoint, { headers: { authorization: 'Bearer invalid' } }),
	);

	expect(rejected.status).toBe(401);
	expect(visits).toEqual(['beforeAuthentication', 'metadata']);
	expect(authenticate).toHaveBeenCalledTimes(1);
	const read = kernel.read(
		() => {
			visits.push('read');

			return Response.json({ ok: true });
		},
		{
			middleware: [
				(_request, next) => {
					visits.push('read middleware');

					return next();
				},
			],
		},
	);

	visits.length = 0;
	const transport: NonNullable<RequestMeta['transport']> = {};

	const reply = await runWithRequestMeta({ ...currentRequestMeta(), transport }, () =>
		read(new Request(endpoint)),
	);

	expect(transport.phase).toBe('business');

	expect(await reply.json()).toEqual({ ok: true });
	expect(reply.headers.get('x-request-id')).toBeTruthy();
	expect(reply.headers.get('x-content-type-options')).toBe('nosniff');
	expect(visits).toEqual(['beforeAuthentication', 'read middleware', 'read']);
	for (const header of ['authorization', 'cookie', 'x-authenticated-user-id']) {
		visits.length = 0;
		expect((await read(new Request(endpoint, { headers: { [header]: 'invalid' } }))).status).toBe(
			401,
		);
		expect(visits).toEqual(['beforeAuthentication', 'metadata']);
	}

	expect((await read(new Request(endpoint, { method: 'HEAD' }))).status).toBe(200);
	expect((await read(new Request(endpoint, { method: 'POST' }))).status).toBe(405);
	visits.length = 0;
	const intercepted = await dispatchOwnedRoute(read, new Request(endpoint), (ports) => {
		expect(ports.database).toBeDefined();

		return new Response('intercepted');
	});

	expect(await intercepted?.text()).toBe('intercepted');
	expect(visits).toEqual(['beforeAuthentication', 'business']);

	const bypass = mock(() => Response.json({ ok: true }));

	for (const tenancy of ['none', 'rls'] as const) {
		const custom = createHttpKernel(
			createMockDependencies(new ServiceContainer(), undefined, undefined, undefined, {
				tenancy,
				metadata: tenancy === 'rls' ? metadata : () => metadata(),
			}),
		);

		expect((await custom.read(bypass)(new Request(endpoint))).status).toBe(401);
		expect(bypass).not.toHaveBeenCalled();
		custom.dispose();
	}

	const limitedContainer = new ServiceContainer();

	limitedContainer.set(CORE_CONFIG_TOKEN, new ConfigStore());
	const limited = createHttpKernel(
		createMockDependencies(limitedContainer, undefined, undefined, undefined, {
			metadata,
			responsePolicy: { rateLimitPerMinute: 1 },
		}),
	);

	const handle = mock(() => Response.json({ ok: true }));

	const endpointRead = limited.read(handle);

	expect((await endpointRead(new Request(endpoint))).status).toBe(200);
	expect((await endpointRead(new Request(endpoint))).status).toBe(429);
	expect(handle).toHaveBeenCalledTimes(1);
	limited.dispose();
	// @ts-expect-error Identity policies require the ordinary route declaration.
	expect(() => kernel.read(() => new Response(), { auth: 'required' })).toThrow('kernel.route');
});

test('composed response policy retains duplicate cookies, Vary and the handler response headers', async () => {
	const kernel = createHttpKernel(
		createMockDependencies(new ServiceContainer(), undefined, undefined, undefined, {
			production: true,
			responsePolicy: { cors: { allowedOrigins: ['https://client.example.test'] } },
		}),
	);

	const original = new Response('body', {
		status: 202,
		statusText: 'Queued',
		headers: [
			['Set-Cookie', 'first=1; Path=/'],
			['Set-Cookie', 'second=2; Path=/'],
			['Vary', 'Accept-Encoding'],
		],
	});

	const route = kernel.route(() => original);

	const response = await route(
		new Request(endpoint, {
			headers: { origin: 'https://client.example.test', 'x-request-id': 'test-request-id' },
		}),
	);

	expect(response.status).toBe(202);
	expect(response.statusText).toBe('Queued');
	expect(await response.text()).toBe('body');
	expect(response.headers.get('Vary')).toBe('Accept-Encoding, Origin');
	expect(response.headers.getSetCookie()).toEqual(['first=1; Path=/', 'second=2; Path=/']);
	expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://client.example.test');
	expect(response.headers.get('X-Frame-Options')).toBe('DENY');
	expect(response.headers.get('X-Request-Id')).toBe('test-request-id');
	expect(response.headers.get('Cache-Control')).toBe('private, no-store');
	expect(original.headers.get('Vary')).toBe('Accept-Encoding');
	expect(original.headers.has('X-Frame-Options')).toBeFalse();
});

test('route declaration checks workspace and verified integration policies before a request runs', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const handle = mock(() => new Response('committed'));

	const verify = mock(async () => 1);

	expect(() => kernel.route(handle, { workspace: 'unknown' } as never)).toThrow(
		'Invalid route workspace policy.',
	);
	expect(() => kernel.route(handle, { workspace: 'account' })).toThrow(
		'Workspace account routes require identity-only database access.',
	);
	expect(() => kernel.route(handle, { verifiedTenant: 1 } as never)).toThrow(
		'Verified tenant routes require a resolver function.',
	);

	const conflicting: HttpRouteOptions[] = [
		{ identity: true },
		{ scim: [] },
		{ auth: 'required' },
		{ admin: true },
		{ ability: 'integration:update' },
		{ policy: { resource: 'integration', action: 'create' } },
		{ allowAnonymous: true },
	];

	for (const options of conflicting) {
		expect(() =>
			kernel.route(handle, { csrf: 'exempt', verifiedTenant: verify, ...options }),
		).toThrow(
			'Verified tenant routes require exclusive external authentication and explicit CSRF exemption.',
		);
	}

	expect(() => kernel.route(handle, { verifiedTenant: verify })).toThrow(
		'Verified tenant routes require exclusive external authentication and explicit CSRF exemption.',
	);
	expect(handle).not.toHaveBeenCalled();
	expect(verify).not.toHaveBeenCalled();
});

test('SCIM kernel routes enter protocol scope and apply their own credential throttle', async () => {
	const resolve = mock(async () => ({ id: 1, slug: 'directory' }));

	const beforeAuthentication = mock(() => undefined);

	const dependencies = createMockDependencies(
		new ServiceContainer(),
		undefined,
		undefined,
		undefined,
		{
			scim: resolve,
			extensions: { beforeAuthentication },
		},
	);

	const kernel = createHttpKernel(dependencies);

	const scim = kernel.scimThrottle({
		maxAttempts: 1,
		decaySeconds: 30,
		resolveTenant: (token) => (token === 'fixture-directory' ? 1 : null),
	});

	const route = kernel.route(
		(request, ports) => {
			expect(currentRequestMeta().scim).toBeTrue();
			expect(ports.established.tenant.id).toBe(1);

			return Response.json({ url: request.url });
		},
		{ csrf: 'exempt', scim: [scim] },
	);

	const request = () =>
		new Request(endpoint, { headers: { authorization: 'Bearer fixture-directory' } });

	const first = await route(request());

	expect(first.status).toBe(200);
	expect(await first.json()).toEqual({ url: endpoint });
	expect(currentRequestMeta().scim).toBeUndefined();
	const limited = await route(request());

	expect(limited.status).toBe(429);
	expect(limited.headers.get('content-type')).toBe('application/scim+json');
	expect(limited.headers.get('retry-after')).toBe('30');
	expect(resolve).toHaveBeenCalledTimes(1);
	expect(beforeAuthentication).not.toHaveBeenCalled();
});

test('API admission reports throttling unavailability when its application store refuses acquisition', async () => {
	const container = new ServiceContainer();

	const resolve = mock(() => {
		throw new Error('test store is closed');
	});

	const handle = mock(() => new Response('unreachable'));

	container.set(CORE_CONFIG_TOKEN, new ConfigStore());
	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, { resolve });
	const kernel = createHttpKernel(createMockDependencies(container));

	const response = await kernel.route(handle)(new Request(endpoint));

	expect(response.status).toBe(503);
	expect(response.headers.get('retry-after')).toBe('1');
	expect(await response.json()).toEqual({ error: 'Rate limiting is temporarily unavailable.' });
	expect(resolve).toHaveBeenCalledTimes(1);
	expect(handle).not.toHaveBeenCalled();
});

test('composing a browser surface retains handlers already owned by that kernel', async () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const page = kernel.route(() => new Response('body'), { surface: 'web' });

	const routes = kernel.routes({ '/page': { GET: page } }, { surface: 'web' });

	expect(routes['/page']).toEqual({ GET: page });
	expect(await (await page(new Request('https://app.example.test/page'))).text()).toBe('body');
});
