import { expect, test } from 'bun:test';

import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import { CORE_ABILITY_CHECKER_TOKEN, CORE_POLICY_GATE_TOKEN } from '@getstrata/bootstrap/config';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { defineRoutes, get, resource } from '@getstrata/bootstrap/routes';
import { createInProcessHandler } from '@getstrata/bootstrap/web/server';
import { authenticatedAuth, type AuthOutcome } from '@getstrata/core/auth/authOutcome';
import { Policy, PolicyGate } from '@getstrata/core/auth/policy';
import { createTokenAbilityChecker } from '@getstrata/core/auth/tokenAbilityChecker';
import { defineModel, field } from '@getstrata/core/database/model';
import { resourceAbilities } from '@getstrata/core/http/resources';

import { ServiceContainer } from '../../src/core/contracts/container';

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

class Things {
	index() {
		return new Response();
	}
	create() {
		return new Response();
	}
	store() {
		return new Response();
	}
	show() {
		return new Response();
	}
	edit() {
		return new Response();
	}
	update() {
		return new Response();
	}
	destroy() {
		return new Response();
	}
}

const thing = { model: Thing, policy: 'things' } as const;

function harness() {
	const container = new ServiceContainer();

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({ things: new ThingPolicy() }));
	container.set(CORE_ABILITY_CHECKER_TOKEN, createTokenAbilityChecker());

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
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
			workspaceAbilities: () => [],
			tenant: async (id) => ({ id, slug: 'default' }),
		}),
	});

	const app = buildModuleRoutes(dependencies, {
		surfaces: ['api', 'web'],
		modules: [
			{
				name: 'application',
				routes: defineRoutes({
					things: resource('/things', Things, thing),
					renamed: resource('/renamed', Things, { ...thing, abilities: 'widgets' }),
					closed: resource('/closed', Things, { ...thing, abilities: false }),
					explicit: resource('/explicit', Things, {
						...thing,
						only: ['index', 'store'],
						actions: { index: { ability: 'things:audit' }, store: { tokenAbility: 'things:list' } },
					}),
					plain: get('/plain', () => new Response(), { auth: 'required' }),
				}),
				webRoutes: defineRoutes({
					pages: resource('/pages', Things, { ...thing, only: ['index', 'show'] }),
				}),
			},
		],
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

	return { app, call };
}

const api = '/api/v1';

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
	const inventory = getRouteInventory(harness().app);

	const labels = (method: string, path: string) =>
		inventory
			.find((route) => route.method === method && route.path === path)
			?.middleware.filter((label) => label.includes('ability:') || label === 'token:denied');

	for (const [method, path, verb] of [
		['GET', '', 'list'],
		['POST', '', 'create'],
		['GET', '/:id', 'view'],
		['PATCH', '/:id', 'update'],
		['DELETE', '/:id', 'delete'],
	] as const) {
		expect(labels(method, `${api}/things${path}`)).toEqual([`token-ability:things:${verb}`]);
		expect(labels(method, `${api}/renamed${path}`)).toEqual([`token-ability:widgets:${verb}`]);
		expect(labels(method, `${api}/closed${path}`)).toEqual(['token:denied']);
	}

	// The web surface never takes a token.
	expect(labels('GET', '/pages/:id')).toEqual(['token:denied']);
	// An action's `ability` is added to the token ability the resource derives.
	expect(labels('GET', `${api}/explicit`)).toEqual([
		'ability:things:audit',
		'token-ability:things:list',
	]);
	expect(labels('POST', `${api}/explicit`)).toEqual(['token-ability:things:list']);
});

test('abilities limit bearer credentials and leave sessions to the policy', async () => {
	const { call } = harness();

	for (const principal of ['apiToken', 'signedToken'] as const) {
		expect((await call(`${api}/things`, principal)).status).toBe(200);

		const denied = await call(`${api}/things`, principal, 'POST');

		expect(denied.status).toBe(403);
		expect(denied.body).toContain('Missing ability: things:create');
		expect((await call(`${api}/explicit`, principal, 'POST')).status).toBe(200);
		expect((await call(`${api}/explicit`, principal)).body).toContain(
			'Missing ability: things:audit',
		);
	}

	expect((await call(`${api}/things`, 'session')).status).toBe(200);
	expect((await call(`${api}/things`, 'session', 'POST')).status).toBe(200);
	expect((await call(`${api}/explicit`, 'session', 'POST')).status).toBe(200);
	// The added `ability` is required of every credential.
	expect((await call(`${api}/explicit`, 'session')).status).toBe(403);
});

test('routes without token access refuse every bearer credential', async () => {
	const { call } = harness();

	for (const path of [`${api}/closed`, '/pages', `${api}/plain`]) {
		for (const principal of ['apiToken', 'signedToken'] as const) {
			const refused = await call(path, principal);

			expect(refused.status).toBe(403);
			expect(refused.body).toContain('This route does not accept API tokens.');
		}

		expect((await call(path, 'session')).status).toBe(200);
	}
});

test('a blank or non-string route ability is a boot error naming the route', () => {
	const handler = () => new Response();

	for (const key of ['ability', 'tokenAbility']) {
		for (const value of ['', ' ', 7, false]) {
			// Untyped, as a JavaScript application would write it.
			const options = JSON.parse(JSON.stringify({ [key]: value }));

			expect(() => defineRoutes({ report: get('/report', handler, options) })).toThrow(
				'Route "report": an ability is a non-empty string.',
			);

			for (const action of ['index', 'show']) {
				expect(() =>
					defineRoutes({
						invalid: resource('/invalid', Things, { ...thing, actions: { [action]: options } }),
					}),
				).toThrow('an ability is a non-empty string.');
			}
		}
	}
});

test('a resource ability namespace must be a name or false', () => {
	for (const abilities of ['', '  ', true, 7]) {
		const options = { ...thing, abilities } as typeof thing;

		expect(() => defineRoutes({ invalid: resource('/invalid', Things, options) })).toThrow(
			'abilities is a name, or false to refuse API tokens.',
		);
	}
});
