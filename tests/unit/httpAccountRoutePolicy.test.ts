import { expect, test } from 'bun:test';

import * as membershipService from '#bootstrap/membershipService';
import { getRouteInventory } from '#bootstrap/routeCompiler';
import { absentAuth, authenticatedAuth, invalidAuth } from '#core/auth/authOutcome';
import { createPasswordConfirmCookie } from '#core/auth/passwordConfirmCookie';
import { Policy, PolicyGate } from '#core/auth/policy';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { FormRequest } from '#core/http/formRequest';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { defineJsonResource } from '#core/http/resources';
import { generateOpenApiSpec } from '#core/openapi/generator';
import { rule } from '#core/validation/rules';

import { APPLICATION_SETTINGS, CORE_POLICY_GATE_TOKEN } from '../../src/bootstrap/config';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { routeRecord } from '../../src/bootstrap/routeRecord';
import { ServiceContainer } from '../../src/core/contracts/container';
import { compileMap } from '../helpers/compileRoutes';
import { enterTransport } from '../helpers/enterTransport';
import type { HttpOptionChanges } from '../helpers/httpOptions';
import { withPolicyPersistence } from '../helpers/policyPersistence';
import { byId } from '../helpers/recordFinders';
import { runtimeSettings } from '../helpers/runtimeSettings';

import { createMockDependencies } from './testHelpers';

function kernel(options: HttpOptionChanges, container: ServiceContainer = new ServiceContainer()) {
	const invoke: PersistenceInvocation = (envelope, work) =>
		withPolicyPersistence({ unsafe: async () => [] }, work, { envelope });

	return createHttpKernel(createMockDependencies(container, undefined, undefined, invoke, options));
}

const identity = {
	id: 5,
	isActive: true,
	authVersion: 0,
	mfaEnabled: true,
	tokenId: 8,
	role: 'admin',
};

const details = {
	memberships: async () => [],
	workspaceAbilities: () => [],
	workspace: async (id: number) => ({ id, slug: 'fixture' }),
};

test('an opaque token needs a named route ability or explicit identity admission', async () => {
	const routes = kernel({
		metadata: () => ({
			...details,
			authenticate: async () => authenticatedAuth(identity, 'bearer'),
		}),
	});

	let handled = 0;

	const handler = () => {
		handled++;

		return Response.json({ ok: true });
	};

	const protectedRoute = routes.route(handler, { auth: 'required' });

	const identityRoute = routes.route(handler, { auth: 'required', token: 'identity' });

	const request = new Request('http://example.test/');

	const denied = await enterTransport(protectedRoute)(request);

	expect(denied.status).toBe(403);
	expect(await denied.json()).toEqual({
		code: 'credential_not_supported',
		error: 'This route does not accept API tokens.',
	});
	expect(handled).toBe(0);
	expect((await enterTransport(identityRoute)(request)).status).toBe(200);
	expect(handled).toBe(1);
	expect(routeRecord(identityRoute)?.tokens).toBe('identity');
});

test('route composition rejects unsupported opaque token admission policies from JavaScript', () => {
	const routes = kernel({});

	expect(routeRecord({ token: 'identity' })).toBeUndefined();
	expect(() =>
		Reflect.apply(routes.route, routes, [() => Response.json({}), { token: '*' }]),
	).toThrow('Invalid opaque token policy.');
});

test('a stale browser session reaches the guest view and expires only its old cookie', async () => {
	const name = 'fixture_session';

	const expiredHeader = `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;

	const routeOrder: string[] = [];

	const routes = kernel({
		invalidSessionCookie: { name, expiredHeader },
		metadata: () => ({ ...details, authenticate: async () => invalidAuth('session') }),
	});

	const browser = routes.route(
		async (request, { auth, established }) => {
			routeOrder.push('handler');
			expect(await auth.resolveWithSource(request)).toEqual({ user: null, credentialSource: null });
			expect(established.auth).toEqual({ user: null, credentialSource: null });

			return new Response('Signed out', { headers: { 'content-type': 'text/html' } });
		},
		{
			surface: 'web',
			middleware: [
				async (_request, next) => {
					routeOrder.push('middleware');

					const response = await next();

					response.headers.set('x-test-middleware', 'finished');

					return response;
				},
			],
		},
	);

	const createRequest = () =>
		new Request('https://example.test/account', {
			headers: { cookie: `preference=compact; ${name}=synthetic-expired-value` },
		});

	const response = await enterTransport(browser)(createRequest());

	expect(response.status).toBe(200);
	expect(await response.text()).toBe('Signed out');
	expect(response.headers.getSetCookie()).toEqual([expiredHeader]);
	expect(response.headers.get('x-test-middleware')).toBe('finished');
	expect(response.headers.get('cache-control')).toBe('private, no-store');
	expect(routeOrder).toEqual(['middleware', 'handler']);

	const replacement = `${name}=new; Path=/; HttpOnly; SameSite=Lax`;

	const reissue = routes.route(
		() => new Response('Signed back in', { headers: { 'set-cookie': replacement } }),
		{ surface: 'web' },
	);

	expect((await enterTransport(reissue)(createRequest())).headers.getSetCookie()).toEqual([
		replacement,
	]);
});

test('stateless API writes omit CSRF while browser writes continue to require it', async () => {
	const write = new Request('http://example.test/', { method: 'POST' });

	for (const sessionEnabled of [true, false]) {
		const routes = kernel({
			features: {
				sessionEnabled,
				viewsEnabled: false,
				emailVerificationRequired: false,
			},
			metadata: () => ({ ...details, authenticate: async () => absentAuth }),
		});

		const route = routes.route(() => Response.json({ ok: true }));

		expect((await enterTransport(route)(write)).status).toBe(sessionEnabled ? 403 : 200);
	}
});

test('documents a bearer credential unless the application turned API tokens off', () => {
	for (const tokenEnabled of [true, false]) {
		const routes = kernel({
			features: {
				sessionEnabled: false,
				tokenEnabled,
				viewsEnabled: false,
				emailVerificationRequired: false,
			},
		});

		const handler = routes.route(() => Response.json({ ok: true }), {
			auth: 'required',
			token: 'identity',
		});

		const [route] = getRouteInventory(compileMap({ '/test': { GET: handler } }));

		expect(route?.record?.credentials?.bearer).toBe(tokenEnabled);
	}
});

test('describes the request, response and actual credentials together at the route', async () => {
	const Input = FormRequest.rules({
		value: [rule.required(), rule.integer({ minimum: 1, maximum: 10 })],
	});

	const resource = defineJsonResource<{ value: number }>()({
		value: { schema: { type: 'integer' }, read: ({ value }) => value },
	});

	for (const sessionEnabled of [true, false]) {
		const routes = kernel({
			workspaces: true,
			features: {
				sessionEnabled,
				tokenEnabled: true,
				viewsEnabled: false,
				emailVerificationRequired: false,
			},
			invalidSessionCookie: { name: '__Host-fixture_session', expiredHeader: '' },
			csrf: sessionEnabled
				? { token: { cookieName: '__Host-fixture_csrf', production: true, secret: 'fixture' } }
				: undefined,
		});

		const handler = routes.route(
			async (request) =>
				Response.json(resource(await new Input().validate(request)), { status: 201 }),
			{
				auth: 'required',
				identity: true,
				token: 'identity',
				openApi: { summary: 'Set the value', body: Input, resource, status: 201 },
			},
		);

		const spec = generateOpenApiSpec(
			getRouteInventory(compileMap({ '/test/:id': { POST: handler } })),
		);

		const expectedSecurity = sessionEnabled
			? [
					{ bearerAuth: [] },
					{ sessionCookieDevelopment: [], csrfCookieDevelopment: [], csrfHeader: [] },
					{ sessionCookieProduction: [], csrfCookieProduction: [], csrfHeader: [] },
				]
			: [{ bearerAuth: [] }];

		expect(spec.paths['/test/{id}']?.post).toMatchObject({
			summary: 'Set the value',
			security: expectedSecurity,
			requestBody: {
				required: true,
				content: {
					'application/json': {
						schema: {
							type: 'object',
							properties: { value: { type: 'integer', minimum: 1, maximum: 10 } },
							required: ['value'],
						},
					},
				},
			},
			responses: {
				'201': { content: { 'application/json': { schema: resource.schema } } },
				'422': { description: 'Request validation failed' },
			},
			'x-strata-workspace': 'account',
		});
		expect(Object.hasOwn(spec.components.securitySchemes, 'csrfHeader')).toBe(sessionEnabled);
	}

	expect(resource({ value: 5 })).toEqual({ value: 5 });
	expect(() => new Input().validatePayload({ value: 11 })).toThrow('The given data was invalid.');
});

test('model binding publishes lookup errors and respects its method-specific ETag policy', () => {
	const container = new ServiceContainer();

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate());

	const routes = kernel(
		{ features: { etagEnabled: true, viewsEnabled: false, emailVerificationRequired: false } },
		container,
	);

	const resolve = async (id: number) => ({ id });

	const show = () => Response.json({});

	const compiled = compileMap({
		'/composite/:id': {
			GET: routes.bindRecord(
				{ param: 'id', find: byId(resolve), authorization: { resource: 'items', action: 'view' } },
				show,
			),
		},
		'/items/:id': {
			GET: routes.bindRecord(
				{
					param: 'id',
					find: byId(resolve),
					authorization: { resource: 'items', action: 'view', etag: true },
				},
				show,
			),
			PATCH: routes.bindRecord(
				{
					param: 'id',
					find: byId(resolve),
					authorization: { resource: 'items', action: 'update', requireIfMatch: true },
				},
				show,
			),
			DELETE: routes.bindRecord(
				{
					param: 'id',
					find: byId(resolve),
					authorization: {
						resource: 'items',
						action: 'delete',
						requireIfMatch: false,
						conceal: true,
					},
				},
				show,
			),
		},
	});

	const { paths } = generateOpenApiSpec(getRouteInventory(compiled));

	const methods = paths['/items/{id}'];

	const composite = paths['/composite/{id}']?.get;

	expect(composite).toHaveProperty('responses.404');
	expect(composite).not.toHaveProperty('responses.304');
	expect(composite).not.toHaveProperty('responses.200.headers.ETag');

	expect(methods?.get).toMatchObject({
		parameters: [
			{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } },
			{ name: 'If-Match', in: 'header', required: false },
			{ name: 'If-None-Match', in: 'header', required: false },
		],
		responses: {
			200: { headers: { ETag: { schema: { type: 'string' } } } },
			304: { headers: { ETag: { schema: { type: 'string' } } } },
			404: { description: 'Record not found' },
			412: { description: 'If-Match precondition failed' },
		},
	});
	expect(methods?.patch).toHaveProperty('parameters.1.required', true);
	expect(methods?.patch).toHaveProperty('responses.412');
	expect(methods?.delete).toHaveProperty('parameters.1.required', false);
	expect(methods?.delete).toHaveProperty('responses.412');
	expect(methods?.head).toBeUndefined();
});

test('an identity-only account request can report its membership without workspace grants', async () => {
	const lookups: Array<number | undefined> = [];

	const routes = kernel({
		workspaces: true,
		workspaceSelection: { resolveWorkspaceId: async () => 1 },
		metadata: () => ({
			...details,
			authenticate: async () => authenticatedAuth(identity, 'bearer'),
			workspaceAbilities: () => ['workspace:manage'],
			memberships: async (user) => {
				lookups.push(user.tokenId);

				return user.tokenId === undefined
					? [
							{ workspace_id: 2, role: 'admin' },
							{ workspace_id: 1, role: 'owner' },
						]
					: [];
			},
		}),
	});

	const show = routes.route((_request, { established }) => Response.json(established), {
		auth: 'required',
		identity: true,
		token: 'identity',
	});

	const business = routes.route(() => Response.json({ ok: true }), { auth: 'required' });

	const request = new Request('http://example.test/');

	const account = await enterTransport(show)(request);

	expect(account.status).toBe(200);
	expect(await account.json()).toMatchObject({
		// No membership here, so no role: only the reported membership names one.
		auth: { user: { abilities: [] } },
		memberships: [],
		workspaceMembershipRole: 'owner',
		workspaceHostname: 'example.test',
	});
	expect(lookups).toEqual([8, undefined]);
	expect((await enterTransport(business)(request)).status).toBe(403);
});

test.each(['basic', 'guest'] as const)(
	'a %s identity without a membership is refused, and counts against the rate limit',
	async (source) => {
		const container = new ServiceContainer();

		container.set(APPLICATION_SETTINGS, runtimeSettings());

		const routes = createHttpKernel(
			createMockDependencies(
				container,
				undefined,
				undefined,
				(envelope, work) => withPolicyPersistence({ unsafe: async () => [] }, work, { envelope }),
				{
					workspaces: true,
					responsePolicy: { rateLimitPerMinute: 1 },
					workspaceSelection: { resolveWorkspaceId: async () => 1 },
					metadata: () => ({
						...details,
						authenticate: async () =>
							authenticatedAuth({ ...identity, tokenId: undefined }, source),
					}),
				},
			),
		);

		let handled = 0;

		const route = routes.route(
			() => {
				handled++;

				return new Response('workspace');
			},
			{ auth: 'required' },
		);

		const request = () => new Request('https://workspace.example.test/');

		expect((await enterTransport(route)(request())).status).toBe(403);
		expect((await enterTransport(route)(request())).status).toBe(429);
		expect(handled).toBe(0);
	},
);

test.each(['bearer', 'basic', 'session'] as const)(
	'an unaccepted %s credential is refused and counts against the address, not a valid token',
	async (source) => {
		const container = new ServiceContainer();

		container.set(APPLICATION_SETTINGS, runtimeSettings());

		const routes = createHttpKernel(
			createMockDependencies(
				container,
				undefined,
				undefined,
				(envelope, work) => withPolicyPersistence({ unsafe: async () => [] }, work, { envelope }),
				{
					responsePolicy: { rateLimitPerMinute: 2 },
					invalidSessionCookie: { name: 'fixture_session', expiredHeader: 'fixture_session=' },
					metadata: () => ({
						...details,
						authenticate: async (request) =>
							request.headers.has('x-valid')
								? authenticatedAuth(identity, 'bearer')
								: invalidAuth(source),
					}),
				},
			),
		);

		let handled = 0;

		const route = routes.route(
			() => {
				handled++;

				return new Response('account');
			},
			{ auth: 'required', token: 'identity' },
		);

		const request = (headers: Record<string, string>) =>
			new Request('https://example.test/', { headers });

		const refused = () =>
			enterTransport(route)(
				request(source === 'session' ? { cookie: 'fixture_session=stale' } : {}),
			);

		for (const _ of [1, 2]) {
			const response = await refused();

			expect([response.status, await response.json()]).toMatchObject([
				401,
				{ code: 'unauthorized' },
			]);
			expect(response.headers.getSetCookie()).toEqual(
				source === 'session' ? ['fixture_session='] : [],
			);
		}

		expect((await refused()).status).toBe(429);
		expect(handled).toBe(0);
		expect((await enterTransport(route)(request({ 'x-valid': '1' }))).status).toBe(200);
		expect(handled).toBe(1);
	},
);

test('a selected workspace rejects malformed workspace headers before the handler receives scoped claims', async () => {
	const requests: number[] = [];

	const routes = kernel({
		workspaces: true,
		workspaceSelection: { resolveWorkspaceId: async () => 1 },
		metadata: () => ({
			...details,
			authenticate: async () =>
				authenticatedAuth(
					{
						...identity,
						abilities: ['workspace:read', 'platform:manage'],
						emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
					},
					'bearer',
				),
			workspaceAbilities: (role) =>
				role === 'owner' ? ['workspace:read', 'workspace:manage'] : [],
			memberships: async () => [{ workspace_id: 1, role: 'owner' }],
		}),
	});

	const route = routes.route(
		(_request, { established }) => {
			requests.push(established.workspace.id);

			return Response.json(established);
		},
		{ auth: 'required', identity: true, token: 'identity' },
	);

	const request = (workspaceId: string) =>
		new Request('https://workspace.example.test/', { headers: { 'x-workspace-id': workspaceId } });

	for (const header of ['01', '1e0', '9007199254740992']) {
		const response = await enterTransport(route)(request(header));

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			code: 'bad_request',
			error: 'Invalid x-workspace-id header. Expected a positive integer workspace ID.',
		});
	}

	const wrong = await enterTransport(route)(request('2'));

	expect(wrong.status).toBe(403);
	expect(await wrong.json()).toEqual({
		code: 'forbidden',
		error: 'Workspace header does not match the selected workspace.',
	});
	expect(requests).toEqual([]);

	const admitted = await enterTransport(route)(request('1'));

	expect(admitted.status).toBe(200);
	expect(await admitted.json()).toMatchObject({
		auth: { user: { role: 'member', abilities: ['workspace:read'] } },
		memberships: [{ workspace_id: 1, role: 'owner' }],
		workspaceMembershipRole: 'owner',
	});
	expect(requests).toEqual([1]);
});

test('identity and guest routes need no workspace membership, unlike other routes', async () => {
	const routes = kernel({
		workspaces: true,
		workspaceSelection: { resolveWorkspaceId: async () => 1 },
		metadata: () => ({
			...details,
			authenticate: async () =>
				authenticatedAuth({ id: 5, isActive: true, authVersion: 0 }, 'session'),
			workspaceAbilities: () => [],
			memberships: async () => [],
		}),
	});

	const request = new Request('https://workspace.example.test/');

	const account = routes.route((_request, { established }) => Response.json(established.auth), {
		auth: 'required',
		identity: true,
	});

	const admitted = await enterTransport(account)(request);

	expect(admitted.status).toBe(200);
	const { user }: { user: Record<string, unknown> } = Object(await admitted.json());

	expect(user).toMatchObject({ abilities: [] });
	expect(user.role).toBeUndefined();

	const ran: string[] = [];

	const guest = routes.route(
		() => {
			ran.push('handler');

			return new Response('form');
		},
		{
			auth: 'guest',
			surface: 'web',
			middleware: [
				async () => {
					ran.push('middleware');

					return new Response('served before any guest check');
				},
			],
		},
	);

	// Nothing of a guest route runs for a signed-in visitor.
	const redirected = await enterTransport(guest)(request);

	expect(redirected.status).toBe(302);
	expect(redirected.headers.get('location')).toBe('/email/verify');

	expect(ran).toEqual([]);

	const refused = await runWithRequestMeta(
		{ requestId: 'fixture', ipAddress: null, userAgent: null, request },
		() => enterTransport(routes.route(() => new Response('notes'), { auth: 'required' }))(request),
	);

	expect(refused.status).toBe(403);
	expect(await refused.json()).toEqual({
		code: 'forbidden',
		error:
			'Your account is not a member of this workspace yet. Ask a workspace administrator to invite you.',
	});

	const missing = await enterTransport((served: Request) =>
		routes.runMissingPage(served, async () => Response.json({ missing: true }, { status: 404 })),
	)(request);

	expect(missing.status).toBe(404);
});

test('a token without access to the workspace is refused for the token, not the account', async () => {
	const refusal = async (identity: { tokenId?: number }) => {
		const routes = kernel({
			workspaces: true,
			workspaceSelection: { resolveWorkspaceId: async () => 1 },
			metadata: () => ({
				...details,
				authenticate: async () =>
					authenticatedAuth({ id: 5, isActive: true, authVersion: 0, ...identity }, 'bearer'),
				workspaceAbilities: () => [],
				memberships: async () => [],
			}),
		});

		const response = await enterTransport(
			routes.route(() => new Response('report'), {
				auth: 'required',
				token: 'identity',
			}),
		)(new Request('https://workspace.example.test/', { headers: { accept: 'application/json' } }));

		expect(response.status).toBe(403);

		return await response.text();
	};

	expect(await refusal({ tokenId: 9 })).toContain(
		'This API token does not give access to this workspace.',
	);
	// A bearer credential that is not an API token is the account's own.
	expect(await refusal({})).toContain('Your account is not a member of this workspace yet.');
});

test('no exported means gives a business route identifier database access', async () => {
	const routes = kernel({
		workspaces: true,
		workspaceSelection: { resolveWorkspaceId: async () => 1 },
		metadata: () => ({
			...details,
			authenticate: async () =>
				authenticatedAuth({ id: 5, isActive: true, authVersion: 0 }, 'session'),
			workspaceAbilities: () => [],
			memberships: async () => [{ workspace_id: 1, role: 'member' as const }],
		}),
	});

	const refusals: string[] = [];

	const route = routes.route(
		async (_request, ports) => {
			const attempts = [
				ports.policy,
				// Every export of the membership service that takes ports and hands some back.
				...Object.entries(membershipService).flatMap(([name, value]) =>
					typeof value === 'function' && /ports/i.test(name)
						? [Reflect.apply(value, undefined, [ports]).policy]
						: [],
				),
			];

			for (const policy of attempts) {
				await policy
					.run(ports.database, { kind: 'identifier', identifier: 999 }, async () => 'admitted')
					.then(
						(value: unknown) => refusals.push(String(value)),
						(error: Error) => refusals.push(error.message),
					);
			}

			return new Response('ok');
		},
		{ auth: 'required' },
	);

	expect((await enterTransport(route)(new Request('https://workspace.example.test/'))).status).toBe(
		200,
	);
	expect(refusals).toEqual([
		'Business routes allow only their established workspace database policy.',
	]);
	expect(Object.keys(membershipService).filter((name) => /lookup/i.test(name))).toEqual([]);
});

test('auth "account" requires a signed-in account and takes no member ability', () => {
	const routes = kernel({
		intendedUrl: { cookieName: 'intended', production: false, ttlSeconds: 30 },
	});

	const handler = () => new Response('ok');

	const account = routes.route(handler, { auth: 'account' });

	expect(routeRecord(account)).toMatchObject({ auth: 'account', audience: 'account' });
	expect(() => routes.route(handler, { auth: 'account', ability: 'notes.view' })).toThrow(
		'cannot require an ability of a member',
	);
});

test('OpenAPI marks what a route asks of a visitor in a workspace application', () => {
	const routes = kernel({ workspaces: true });

	const handler = () => new Response('ok');

	const map = {
		'/none': { GET: routes.route(handler) },
		'/account': { GET: routes.route(handler, { auth: 'account' }) },
		'/member': { GET: routes.route(handler, { auth: 'required' }) },
	};

	const spec = generateOpenApiSpec(getRouteInventory(compileMap(map)));

	expect(
		Object.keys(map).map((path) => Reflect.get(spec.paths[path]?.get ?? {}, 'x-strata-workspace')),
	).toEqual(['account', 'account', 'required']);
});

test('a route that only confirms the password still asks for membership', async () => {
	const routes = kernel({
		workspaces: true,
		workspaceSelection: { resolveWorkspaceId: async () => 1 },
		passwordConfirmation: { matches: () => true },
		metadata: () => ({
			...details,
			authenticate: async () =>
				authenticatedAuth({ id: 5, isActive: true, authVersion: 0 }, 'session'),
		}),
	} as never);

	const response = await enterTransport(
		routes.route(() => new Response('secret'), { passwordConfirm: true }),
	)(new Request('https://workspace.example.test/', { headers: { accept: 'application/json' } }));

	expect(response.status).toBe(403);
	expect(await response.text()).toContain('Your account is not a member of this workspace yet.');
});

test('a route with no access rule serves a token caller as no user', async () => {
	const routes = kernel({
		metadata: () => ({
			...details,
			authenticate: async (request) =>
				request.headers.get('authorization') === 'Bearer stale'
					? invalidAuth('bearer')
					: authenticatedAuth(identity, 'bearer'),
		}),
	});

	const open = routes.route(async (request, { auth }) =>
		Response.json(await auth.resolveWithSource(request)),
	);

	const send = (token: string, method = 'GET') =>
		enterTransport(open)(
			new Request('http://example.test/', {
				method,
				headers: { authorization: `Bearer ${token}` },
			}),
		);

	for (const method of ['GET', 'POST']) {
		const served = await send('live', method);

		expect(served.status).toBe(200);
		expect(await served.json()).toEqual({ user: null, credentialSource: 'bearer' });
		expect(served.headers.get('cache-control')).toBe('private, no-store');
	}

	expect((await send('stale')).status).toBe(401);
});

test('a token caller of an open route is a visitor whatever scheme carried the token', async () => {
	const routes = kernel({
		metadata: () => ({
			...details,
			authenticate: async () => authenticatedAuth(identity, 'basic'),
		}),
	});

	const open = routes.route(async (request, { auth }) =>
		Response.json(await auth.resolveWithSource(request)),
	);

	const served = await enterTransport(open)(new Request('http://example.test/'));

	expect(await served.json()).toEqual({ user: null, credentialSource: null });
});

test('a route with a record policy refuses a token, also behind a limit of its own', async () => {
	const container = new ServiceContainer();

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({ items: new (class extends Policy {})() }));

	const routes = kernel(
		{
			metadata: () => ({
				...details,
				authenticate: async () => authenticatedAuth(identity, 'bearer'),
			}),
		},
		container,
	);

	let handled = 0;

	const handler = () => {
		handled++;

		return Response.json({ ok: true });
	};

	const bound = (throttle?: 'register') =>
		routes.bindRecord(
			{
				param: 'id',
				find: byId(async (id: number) => ({ id })),
				authorization: { resource: 'items', action: 'view' },
			},
			handler,
			{ throttle },
		);

	const composed: Record<string, object> = {
		'/checked': { GET: routes.route(handler, { policy: { resource: 'items', action: 'use' } }) },
		'/record/:id': { GET: bound() },
		'/limited/:id': { GET: bound('register') },
	};

	for (const path of ['/checked', '/record/:id', '/limited/:id']) {
		const route = Reflect.get(Object(composed[path]), 'GET');

		const request = Object.assign(new Request('http://example.test/'), { params: { id: '1' } });

		const response: Response = await enterTransport(route)(request);

		expect([path, response.status, await response.json()]).toMatchObject([
			path,
			403,
			{ error: 'This route does not accept API tokens.' },
		]);
		expect(routeRecord(route)?.tokens).toBe('refuse');
	}

	expect(handled).toBe(0);
});

test('OpenAPI says tokens are denied only on the routes that refuse them', () => {
	const container = new ServiceContainer();

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({ items: new (class extends Policy {})() }));

	const routes = kernel({}, container);

	const handler = () => new Response('ok');

	const find = async (id: number) => ({ id });

	const map = {
		'/open': { GET: routes.route(handler) },
		'/open/:id': {
			GET: routes.bindRecord(
				{ param: 'id', find: byId(find), authorization: { open: true, action: 'view' } },
				handler,
			),
		},
		'/member': { GET: routes.route(handler, { auth: 'required' }) },
		'/checked': { GET: routes.route(handler, { policy: { resource: 'items', action: 'use' } }) },
		'/record/:id': {
			GET: routes.bindRecord(
				{ param: 'id', find: byId(find), authorization: { resource: 'items', action: 'view' } },
				handler,
			),
		},
	};

	const { paths } = generateOpenApiSpec(getRouteInventory(compileMap(map)));

	expect(
		['/open', '/open/{id}', '/member', '/checked', '/record/{id}'].map((path) =>
			Reflect.get(paths[path]?.get ?? {}, 'x-strata-token-access'),
		),
	).toEqual([undefined, undefined, 'denied', 'denied', 'denied']);
});

for (const [rule, options] of [
	['auth "account"', { auth: 'account' }],
	['auth "required"', { auth: 'required' }],
	['auth "verified"', { auth: 'verified' }],
	['passwordConfirm', { passwordConfirm: true }],
] as const) {
	test(`the answer of a route with ${rule} is kept out of every cache`, async () => {
		const confirmation = {
			secret: 'account-route-confirmation-secret-of-sufficient-length',
			cookieName: 'confirmed',
			ttlSeconds: 60,
			production: false,
		};

		const routes = kernel({
			intendedUrl: { cookieName: 'intended', production: false, ttlSeconds: 30 },
			passwordConfirmation: confirmation,
			metadata: () => ({
				...details,
				authenticate: async () =>
					authenticatedAuth(
						{ id: 5, isActive: true, authVersion: 0, emailVerifiedAt: new Date() },
						'session',
					),
			}),
		} as never);

		const answer = (route: typeof options | Record<string, never>) =>
			enterTransport(routes.route(() => new Response('ok'), route))(
				new Request('http://example.test/', {
					headers: {
						cookie: createPasswordConfirmCookie(5, 0, confirmation).split(';')[0] ?? '',
					},
				}),
			);

		const served = await answer(options);

		expect([served.status, served.headers.get('cache-control')]).toEqual([
			200,
			'private, no-store',
		]);
		expect((await answer({})).headers.get('cache-control')).toBeNull();
	});
}
