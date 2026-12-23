import { expect, test } from 'bun:test';

import { CORE_ABILITY_CHECKER_TOKEN, CORE_POLICY_GATE_TOKEN } from '@getstrata/bootstrap/config';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { defineRoutes } from '@getstrata/bootstrap/namedRoutes';
import { compileRouteMap, getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { createInProcessHandler } from '@getstrata/bootstrap/web/server';
import { authenticatedAuth, type AuthOutcome } from '@getstrata/core/auth/authOutcome';
import { Policy, PolicyGate } from '@getstrata/core/auth/policy';
import { createTokenAbilityChecker } from '@getstrata/core/auth/tokenAbilityChecker';
import { defineModel, field } from '@getstrata/core/database/model';
import { resourceAbilities } from '@getstrata/core/http/resources';

import { createMockDependencies } from './testHelpers';

class Thing extends defineModel({ table: 'things', fields: { id: field.number() } }) {}

class ThingPolicy extends Policy {
	override viewAny() {
		return true;
	}
	override create() {
		return true;
	}
}

const principals = {
	apiToken: () =>
		authenticatedAuth(
			{ id: 1, authVersion: 0, isActive: true, tokenId: 7, abilities: ['things:list'] },
			'bearer',
		),
	signedToken: () =>
		authenticatedAuth(
			{ id: 1, authVersion: 0, isActive: true, abilities: ['things:list'] },
			'bearer',
		),
	session: () =>
		authenticatedAuth({ id: 1, authVersion: 0, isActive: true, abilities: [] }, 'session'),
} satisfies Record<string, () => AuthOutcome>;

type Principal = keyof typeof principals;

function harness() {
	const container = new ServiceContainer();

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({ things: new ThingPolicy() }));
	container.set(CORE_ABILITY_CHECKER_TOKEN, createTokenAbilityChecker());

	const kernel = createHttpKernel(
		createMockDependencies(container, undefined, undefined, undefined, {
			features: {
				sessionEnabled: false,
				etagEnabled: false,
				emailVerificationRequired: false,
				viewsEnabled: false,
				publicReadsEnabled: false,
			},
			metadata: () => ({
				authenticate: async (request) =>
					principals[request.headers.get('x-principal') as Principal](),
				memberships: async () => [],
				userTenantId: async () => 1,
				tenant: async (id) => ({ id, slug: 'default' }),
			}),
		}),
	);

	const controller = {
		index: () => new Response(),
		create: () => new Response(),
		store: () => new Response(),
		show: () => new Response(),
		edit: () => new Response(),
		update: () => new Response(),
		destroy: () => new Response(),
	};

	const all = {
		index: true,
		create: true,
		store: true,
		show: true,
		edit: true,
		update: true,
		destroy: true,
	} as const;

	const base = { model: Thing, policy: 'things', controller };

	const app = {
		...kernel.resource('/things', { ...base, actions: all }),
		...kernel.resource('/renamed', { ...base, abilities: 'widgets', actions: all }),
		...kernel.resource('/closed', { ...base, abilities: false, actions: all }),
		...kernel.resource('/pages', { ...base, surface: 'web', actions: { index: true, show: true } }),
		...kernel.resource('/explicit', {
			...base,
			actions: { index: { ability: 'things:audit' }, store: { tokenAbility: 'things:list' } },
		}),
	};

	Object.assign(app, {
		'/plain': { GET: kernel.route(() => new Response(), { auth: 'required' }) },
	});

	const handle = createInProcessHandler({ routes: app, environment: { FRONTEND_MODE: 'api' } });

	const call = async (path: string, principal: Principal, method = 'GET') => {
		const response = await handle(
			new Request(`https://example.test${path}`, {
				method,
				headers: { 'x-principal': principal, accept: 'application/json' },
			}),
		);

		return { status: response.status, body: await response.text() };
	};

	return { kernel, app, call, base };
}

test('resource abilities are named after the resource, one per action', () => {
	expect(resourceAbilities('projects')).toEqual([
		'projects:list',
		'projects:view',
		'projects:create',
		'projects:update',
		'projects:delete',
	]);
});

test('each resource action requires its ability of API tokens', () => {
	const inventory = getRouteInventory(compileRouteMap(harness().app, { middleware: ['api'] }));

	const labels = (method: string, path: string) =>
		inventory
			.find((route) => route.method === method && route.path === path)
			?.middleware.filter((label) => label.includes('ability:') || label === 'token:denied');

	for (const [method, path, verb] of [
		['GET', '', 'list'],
		['GET', '/create', 'create'],
		['POST', '', 'create'],
		['GET', '/:id', 'view'],
		['GET', '/:id/edit', 'update'],
		['PATCH', '/:id', 'update'],
		['DELETE', '/:id', 'delete'],
	] as const) {
		expect(labels(method, `/things${path}`)).toEqual([`token-ability:things:${verb}`]);
		expect(labels(method, `/renamed${path}`)).toEqual([`token-ability:widgets:${verb}`]);
		expect(labels(method, `/closed${path}`)).toEqual(['token:denied']);
	}

	expect(labels('GET', '/pages/:id')).toEqual(['token:denied']);
	expect(labels('GET', '/explicit')).toEqual(['ability:things:audit']);
	expect(labels('POST', '/explicit')).toEqual(['token-ability:things:list']);
});

test('abilities limit bearer credentials and leave sessions to the policy', async () => {
	const { call } = harness();

	for (const principal of ['apiToken', 'signedToken'] as const) {
		expect((await call('/things', principal)).status).toBe(200);

		const denied = await call('/things', principal, 'POST');

		expect(denied.status).toBe(403);
		expect(denied.body).toContain('Missing ability: things:create');
		expect((await call('/explicit', principal, 'POST')).status).toBe(200);
		expect((await call('/explicit', principal)).body).toContain('Missing ability: things:audit');
	}

	expect((await call('/things', 'session')).status).toBe(200);
	expect((await call('/things', 'session', 'POST')).status).toBe(200);
	expect((await call('/explicit', 'session', 'POST')).status).toBe(200);
	// An action's own `ability` is required of every credential.
	expect((await call('/explicit', 'session')).status).toBe(403);
});

test('routes without token access refuse every bearer credential', async () => {
	const { call } = harness();

	for (const path of ['/closed', '/pages', '/plain']) {
		for (const principal of ['apiToken', 'signedToken'] as const) {
			const refused = await call(path, principal);

			expect(refused.status).toBe(403);
			expect(refused.body).toContain('This route does not accept API tokens.');
		}

		expect((await call(path, 'session')).status).toBe(200);
	}
});

test('a blank or non-string route ability is a boot error naming the route', () => {
	const { kernel, base } = harness();

	const handler = function report() {
		return new Response();
	};

	for (const key of ['ability', 'tokenAbility'] as const) {
		for (const value of ['', ' ', 7, false]) {
			expect(() => Reflect.apply(kernel.route, kernel, [handler, { [key]: value }])).toThrow(
				`Route handled by "report": ${key} must be a non-empty string.`,
			);
			expect(() =>
				Reflect.apply(kernel.resource, kernel, [
					'/invalid',
					{ ...base, actions: { index: { [key]: value } } },
				]),
			).toThrow(`Route /invalid (viewAny): ${key} must be`);
			expect(() =>
				Reflect.apply(kernel.resource, kernel, [
					'/invalid',
					{ ...base, actions: { show: { [key]: value } } },
				]),
			).toThrow(`Route /invalid (view): ${key} must be`);
		}
	}

	const named = defineRoutes({ audit: { method: 'GET', path: '/audit' } });

	expect(() =>
		named.group(kernel, { audit: { handle: handler, options: { ability: '' } } }),
	).toThrow('Route GET /audit: ability must be a non-empty string.');
});

test('a resource ability namespace must be a name or false', () => {
	const { kernel, base } = harness();

	for (const abilities of ['', '  ', true, 7]) {
		expect(() =>
			Reflect.apply(kernel.resource, kernel, [
				'/invalid',
				{ ...base, abilities, actions: { index: true } },
			]),
		).toThrow('Resource abilities are a name');
	}
});
