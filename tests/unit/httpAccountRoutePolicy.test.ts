import { expect, test } from 'bun:test';

import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel, readHttpRoutePolicy } from '@getstrata/bootstrap/httpKernel';
import type { HttpPersistenceOptions } from '@getstrata/bootstrap/persistenceContracts';
import { compileRouteMap, getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { absentAuth, authenticatedAuth } from '@getstrata/core/auth/authOutcome';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { FormRequest } from '@getstrata/core/http/formRequest';
import { defineJsonResource } from '@getstrata/core/http/resources';
import { generateOpenApiSpec } from '@getstrata/core/openapi/generator';
import { integerRange, required } from '@getstrata/core/validation/rules';

import { withPolicyPersistence } from '../helpers/policyPersistence';

import { createMockDependencies } from './testHelpers';

function kernel(options: Partial<HttpPersistenceOptions>) {
	const invoke: PersistenceInvocation = (envelope, work) =>
		withPolicyPersistence({ unsafe: async () => [] }, work, { envelope });

	return createHttpKernel(
		createMockDependencies(new ServiceContainer(), undefined, undefined, invoke, options),
	);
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
	userTenantId: async () => 1,
	tenant: async (id: number) => ({ id, slug: 'fixture' }),
};

test('an opaque token needs a named route ability or explicit identity admission', async () => {
	const routes = kernel({
		metadata: () => ({
			...details,
			authenticate: async () => authenticatedAuth(identity, 'bearer'),
		}),
	});

	const handler = () => Response.json({ ok: true });

	const protectedRoute = routes.route(handler, { auth: 'required' });

	const identityRoute = routes.route(protectedRoute, { token: 'identity' });

	const request = new Request('http://example.test/');

	expect((await protectedRoute(request)).status).toBe(403);
	expect((await identityRoute(request)).status).toBe(200);
	expect(readHttpRoutePolicy(identityRoute)).toContain('token:identity');
});

test('stateless API writes omit CSRF while browser writes continue to require it', async () => {
	const write = new Request('http://example.test/', { method: 'POST' });

	for (const sessionEnabled of [true, false]) {
		const routes = kernel({
			features: {
				sessionEnabled,
				viewsEnabled: false,
				publicReadsEnabled: false,
				emailVerificationRequired: false,
			},
			metadata: () => ({ ...details, authenticate: async () => absentAuth }),
		});

		const route = routes.route(() => Response.json({ ok: true }));

		expect((await route(write)).status).toBe(sessionEnabled ? 403 : 200);
	}
});

test('describes the request, response and actual credentials together at the route', async () => {
	const Input = FormRequest.rules({ value: [required(), integerRange(1, 10)] });

	const resource = defineJsonResource<{ value: number }>()({
		value: { schema: { type: 'integer' }, read: ({ value }) => value },
	});

	for (const sessionEnabled of [true, false]) {
		const routes = kernel({
			tenancy: 'rls',
			features: {
				sessionEnabled,
				tokenEnabled: true,
				viewsEnabled: false,
				publicReadsEnabled: false,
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
				workspace: 'account',
				token: 'identity',
				openApi: { summary: 'Set the value', body: Input, resource, status: 201 },
			},
		);

		const spec = generateOpenApiSpec(
			getRouteInventory(compileRouteMap({ '/test/:id': { POST: handler } })),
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
	const routes = kernel({
		features: {
			etagEnabled: true,
			viewsEnabled: false,
			publicReadsEnabled: false,
			emailVerificationRequired: false,
		},
	});

	const resolve = async (id: number) => ({ id });

	const show = () => Response.json({});

	const compiled = compileRouteMap({
		'/items/:id': {
			GET: routes.bindModel('id', resolve, { resource: 'items', action: 'view' }, show),
			PATCH: routes.bindModel('id', resolve, { resource: 'items', action: 'update' }, show),
			DELETE: routes.bindModel(
				'id',
				resolve,
				{
					resource: 'items',
					action: 'delete',
					requireIfMatch: false,
					conceal: true,
				},
				show,
			),
		},
	});

	const methods = generateOpenApiSpec(getRouteInventory(compiled)).paths['/items/{id}'];

	expect(methods?.get).toMatchObject({
		parameters: [
			{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } },
			{ name: 'If-None-Match', in: 'header', required: false },
		],
		responses: {
			200: { headers: { ETag: { schema: { type: 'string' } } } },
			304: { headers: { ETag: { schema: { type: 'string' } } } },
			404: { description: 'Record not found' },
			422: { description: 'Request validation failed' },
		},
	});
	expect(methods?.patch).toHaveProperty('parameters.1.required', true);
	expect(methods?.patch).toHaveProperty('responses.412');
	expect(methods?.delete).toHaveProperty('parameters.1.required', false);
	expect(methods?.delete).toHaveProperty('responses.412');
	expect(methods?.head).toBeUndefined();
});

test('an identity-only account request can report its membership without workspace grants', async () => {
	const routes = kernel({
		tenancy: 'rls',
		publicTenancy: { resolveTenantId: async () => 1 },
		metadata: () => ({
			...details,
			authenticate: async () => authenticatedAuth(identity, 'bearer'),
			workspaceAbilities: () => ['workspace:manage'],
			memberships: async (user) =>
				user.tokenId === undefined ? [{ organization_id: 1, role: 'owner' }] : [],
		}),
	});

	const show = routes.route((_request, { established }) => Response.json(established), {
		auth: 'required',
		identity: true,
		workspace: 'account',
		token: 'identity',
	});

	const business = routes.route(() => Response.json({ ok: true }), { auth: 'required' });

	const request = new Request('http://example.test/');

	const account = await show(request);

	expect(account.status).toBe(200);
	expect(await account.json()).toMatchObject({
		auth: { user: { abilities: [] } },
		memberships: [],
		workspaceMembershipRole: 'owner',
	});
	expect((await business(request)).status).toBe(403);
});
