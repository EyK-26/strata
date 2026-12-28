import { expect, mock, test } from 'bun:test';

import { CORE_HTTP_THROTTLE_STORE_TOKEN } from '#bootstrap/config';
import { invalidAuth } from '#core/auth/authOutcome';
import {
	currentRequestMeta,
	type RequestMeta,
	runWithRequestMeta,
} from '#core/http/requestMetaContext';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { createHttpKernel, type HttpRouteOptions } from '../../src/bootstrap/httpKernel';
import { dispatchOwnedRoute } from '../../src/bootstrap/ownedHttpRoute';
import { ServiceContainer } from '../../src/core/contracts/container';
import { runtimeSettings } from '../helpers/runtimeSettings';

import { createMockDependencies } from './testHelpers';

const endpoint = 'https://app.example.test/integrations';

test('anonymous single-tenant routes enter business once and still refuse presented credentials', async () => {
	const visits: unknown[] = [];

	const authenticate = mock(async () => invalidAuth('bearer'));

	const metadata = Object.assign(
		() => ({
			authenticate,
			memberships: async () => [],
			workspaceAbilities: () => [],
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
	visits.length = 0;
	const transport: NonNullable<RequestMeta['transport']> = {};

	const reply = await runWithRequestMeta({ ...currentRequestMeta(), transport }, () =>
		route(new Request(endpoint)),
	);

	expect(transport.phase).toBe('business');
	expect(reply.headers.get('x-request-id')).toBeTruthy();
	expect(reply.headers.get('x-content-type-options')).toBe('nosniff');
	visits.length = 0;
	const intercepted = await dispatchOwnedRoute(route, new Request(endpoint), (ports) => {
		expect(ports?.database).toBeDefined();

		return new Response('intercepted');
	});

	expect(await intercepted?.text()).toBe('intercepted');
	expect(visits).toEqual(['beforeAuthentication', 'business']);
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
	expect(() => kernel.route(handle, { ability: ' ' })).toThrow(
		'ability must be a non-empty string',
	);
});

test('a route option of the wrong type is refused at boot, naming the handler', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	function show() {
		return new Response('shown');
	}

	for (const [options, message] of [
		[{ admin: 'yes' }, 'admin must be a boolean.'],
		[{ passwordConfirm: 0 }, 'passwordConfirm must be a boolean.'],
		[{ signed: 'yes' }, 'signed must be a boolean or a list of paths.'],
		[{ signed: 0 }, 'signed must be a boolean or a list of paths.'],
		[{ signed: [1] }, 'signed must be a boolean or a list of paths.'],
		[
			{ auth: 'guest', admin: true },
			'a guest route cannot require an administrator or an ability.',
		],
		[
			{ auth: 'guest', ability: 'reports:read' },
			'a guest route cannot require an administrator or an ability.',
		],
	] as const) {
		expect(() => kernel.route(show, options as never)).toThrow(
			`Route handled by "show": ${message}`,
		);
	}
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

	container.set(APPLICATION_SETTINGS, runtimeSettings());
	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, { closed: false, resolve, clear() {} });
	const kernel = createHttpKernel(createMockDependencies(container));

	const response = await kernel.route(handle)(new Request(endpoint));

	expect(response.status).toBe(503);
	expect(response.headers.get('retry-after')).toBe('1');
	expect(await response.json()).toEqual({
		code: 'service_unavailable',
		error: 'Rate limiting is temporarily unavailable.',
	});
	expect(resolve).toHaveBeenCalledTimes(1);
	expect(handle).not.toHaveBeenCalled();
});

test('the kernel refuses a handler that is a route already', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const page = kernel.route(() => new Response('body'), { surface: 'web' });

	for (const route of [page, kernel.document(() => new Response('public'))]) {
		expect(() => kernel.route(route)).toThrow('A route is composed once');
	}
});
