import { describe, expect, test } from 'bun:test';

import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_POLICY_GATE_TOKEN,
} from '#bootstrap/config';
import { getRouteInventory } from '#bootstrap/routeCompiler';
import { defineRoutes, get, group, match, patch, post, resource } from '#bootstrap/routes';
import { PolicyGate } from '#core/auth/policy';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { Middleware } from '#core/http/middleware';
import { validateThrottles } from '#core/http/throttleMiddleware';
import { generateOpenApiSpec } from '#core/openapi/generator';
import type { RegisteredRoute } from '#core/openapi/registeredRoute';

import { ServiceContainer } from '../../src/core/contracts/container';
import { moduleRoutes } from '../helpers/compileRoutes';
import { rulesOf } from '../helpers/routeRules';

import { createMockDependencies } from './testHelpers';

class Task extends defineModel({
	table: 'tasks',
	fields: { id: field.number(), title: field.string() },
}) {}

const audit: Middleware = (_request, next) => next();

const reply = () => new Response();

const workspace = async () => 1;

class Tasks {
	index() {
		return [];
	}
	create() {
		return reply();
	}
	store() {
		return reply();
	}
	show() {
		return reply();
	}
	edit() {
		return reply();
	}
	update() {
		return reply();
	}
	destroy() {}
}

const view = { resource: 'tasks', action: 'view' } as const;

const rules = {
	open: {},
	guest: { auth: 'guest' },
	required: { auth: 'required' },
	verified: { auth: 'verified' },
	account: { auth: 'account' },
	ability: { ability: 'reports:read' },
	tokenAbility: { auth: 'required', tokenAbility: 'reports:read' },
	identityToken: { auth: 'required', token: 'identity' },
	admin: { admin: true },
	signed: { signed: true },
	confirm: { auth: 'required', passwordConfirm: true },
	register: { throttle: 'register' },
	named: { throttle: 'reports' },
	policy: { auth: 'required', policy: { resource: 'tasks', action: 'viewAny' } },
	limited: { middleware: [audit] as Middleware[], request: { maxBodyBytes: 2048 } },
} as const;

const declared = defineRoutes({
	open: get('/open', reply),
	guest: get('/guest', reply, rules.guest),
	required: get('/required', reply, rules.required),
	verified: get('/verified', reply, rules.verified),
	account: get('/account', reply, rules.account),
	ability: get('/ability', reply, rules.ability),
	tokenAbility: get('/tokenAbility', reply, rules.tokenAbility),
	identityToken: get('/identityToken', reply, rules.identityToken),
	admin: get('/admin', reply, rules.admin),
	signed: get('/signed', reply, rules.signed),
	confirm: post('/confirm', reply, rules.confirm),
	register: post('/register', reply, rules.register),
	named: get('/named', reply, rules.named),
	policy: get('/policy', reply, rules.policy),
	limited: match(['PUT', 'PATCH'], '/limited', reply, rules.limited),
	hook: post('/hook', reply, { csrf: 'exempt', verifiedWorkspace: workspace }),
	record: get('/records/:id', reply, { model: Task, policy: view }),
	grouped: group(
		{ prefix: '/grouped', auth: 'verified', ability: 'reports:read', middleware: [audit] },
		{ show: get('/:year', reply) },
	),
	tasks: resource('/tasks', Tasks, {
		model: Task,
		actions: {
			show: { etag: true },
			destroy: { conceal: false, ability: 'tasks:purge', tokenAbility: 'tasks:purge' },
		},
	}),
});

const webDeclared = defineRoutes({
	home: get('/', reply),
	form: post('/form', reply, { auth: 'required' }),
	signup: get('/signup', reply, { auth: 'guest' }),
	tasks: resource('/tasks', Tasks, { model: Task }),
});

function dependencies() {
	const container = new ServiceContainer();

	const created = createMockDependencies(container);

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({}));
	container.set(
		CORE_HTTP_THROTTLES_TOKEN,
		validateThrottles({ reports: { maxAttempts: 5, decaySeconds: 60 } }),
	);
	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => undefined,
		tokenCan: () => true,
	});

	return created;
}

/**
 * Everything about a route that decides who may reach it, and how: the rules of its record, whether it takes
 * a bearer token, what it does with its record, and what the document says of each.
 */
function security(inventory: readonly RegisteredRoute[]) {
	const spec = generateOpenApiSpec(inventory);

	const operations = Object.entries(spec.paths).flatMap(([path, methods]) =>
		Object.entries(methods as Record<string, Record<string, unknown>>).map(
			([method, operation]) => {
				const schemes = (operation.security ?? []) as object[];

				const access = operation['x-strata-token-access'] as
					string | { abilities: string[] } | undefined;

				return [
					`${method} ${path}:`,
					schemes.length
						? `security=${schemes.map((scheme) => Object.keys(scheme).join('+')).join('|')}`
						: '',
					access ? `tokens=${typeof access === 'string' ? access : access.abilities}` : '',
				]
					.filter(Boolean)
					.join(' ');
			},
		),
	);

	return {
		operations,
		routes: inventory.map(({ method, path, record }) => {
			const { credentials, model } = record ?? {};

			return [
				`${method} ${path}: ${rulesOf(record).join(' ')}`,
				credentials?.bearer ? '+bearer' : '',
				model
					? `{${Object.entries(model)
							.filter(([, value]) => value !== undefined)
							.map(([key, value]) => `${key}=${value}`)
							.join(' ')}}`
					: '',
			]
				.filter(Boolean)
				.join(' ');
		}),
	};
}

test('declared API routes compile to these rules and options', () => {
	const compiled = moduleRoutes(dependencies(), {
		modules: [{ name: 'application', routes: declared }],
	});

	expect(security(getRouteInventory(compiled))).toEqual({
		routes: [
			'GET /api/v1/ability: surface=api audience=member auth=required csrf tokens=admit ability=reports:read throttle=api +bearer',
			'HEAD /api/v1/ability: surface=api audience=member auth=required csrf tokens=admit ability=reports:read throttle=api +bearer',
			'GET /api/v1/account: surface=api audience=account auth=account csrf tokens=refuse throttle=api',
			'HEAD /api/v1/account: surface=api audience=account auth=account csrf tokens=refuse throttle=api',
			'GET /api/v1/admin: surface=api audience=member auth=required csrf tokens=refuse admin throttle=api',
			'HEAD /api/v1/admin: surface=api audience=member auth=required csrf tokens=refuse admin throttle=api',
			'POST /api/v1/confirm: surface=api audience=member auth=required csrf tokens=refuse passwordConfirm throttle=api',
			'GET /api/v1/grouped/:year: surface=api audience=member auth=verified csrf tokens=admit ability=reports:read throttle=api +bearer',
			'HEAD /api/v1/grouped/:year: surface=api audience=member auth=verified csrf tokens=admit ability=reports:read throttle=api +bearer',
			'GET /api/v1/guest: surface=api audience=visitor auth=guest csrf tokens=ignore throttle=api',
			'HEAD /api/v1/guest: surface=api audience=visitor auth=guest csrf tokens=ignore throttle=api',
			'POST /api/v1/hook: surface=api audience=visitor tokens=ignore throttle=api',
			'GET /api/v1/identityToken: surface=api audience=member auth=required csrf tokens=identity throttle=api +bearer',
			'HEAD /api/v1/identityToken: surface=api audience=member auth=required csrf tokens=identity throttle=api +bearer',
			'PUT /api/v1/limited: surface=api audience=visitor csrf tokens=ignore throttle=api',
			'PATCH /api/v1/limited: surface=api audience=visitor csrf tokens=ignore throttle=api',
			'GET /api/v1/named: surface=api audience=visitor csrf tokens=ignore throttle=reports',
			'HEAD /api/v1/named: surface=api audience=visitor csrf tokens=ignore throttle=reports',
			'GET /api/v1/open: surface=api audience=visitor csrf tokens=ignore throttle=api',
			'HEAD /api/v1/open: surface=api audience=visitor csrf tokens=ignore throttle=api',
			'GET /api/v1/policy: surface=api audience=member auth=required csrf tokens=refuse policy=tasks.viewAny throttle=api',
			'HEAD /api/v1/policy: surface=api audience=member auth=required csrf tokens=refuse policy=tasks.viewAny throttle=api',
			'GET /api/v1/records/:id: surface=api audience=visitor csrf tokens=refuse throttle=api {parameter=id action=view etagEnabled=true conceal=true}',
			'HEAD /api/v1/records/:id: surface=api audience=visitor csrf tokens=refuse throttle=api {parameter=id action=view etagEnabled=true conceal=true}',
			'POST /api/v1/register: surface=api audience=visitor csrf tokens=ignore throttle=register',
			'GET /api/v1/required: surface=api audience=member auth=required csrf tokens=refuse throttle=api',
			'HEAD /api/v1/required: surface=api audience=member auth=required csrf tokens=refuse throttle=api',
			'GET /api/v1/signed: surface=api audience=visitor csrf tokens=ignore signed throttle=api',
			'HEAD /api/v1/signed: surface=api audience=visitor csrf tokens=ignore signed throttle=api',
			'GET /api/v1/tasks: surface=api audience=member auth=required csrf tokens=admit tokenAbility=tasks:list policy=tasks.viewAny throttle=api +bearer',
			'POST /api/v1/tasks: surface=api audience=member auth=required csrf tokens=admit tokenAbility=tasks:create policy=tasks.create throttle=api +bearer',
			'HEAD /api/v1/tasks: surface=api audience=member auth=required csrf tokens=admit tokenAbility=tasks:list policy=tasks.viewAny throttle=api +bearer',
			'GET /api/v1/tasks/:id: surface=api audience=member auth=required csrf tokens=admit tokenAbility=tasks:view throttle=api +bearer {parameter=id action=view etagEnabled=true etag=true conceal=true}',
			'PUT /api/v1/tasks/:id: surface=api audience=member auth=required csrf tokens=admit tokenAbility=tasks:update throttle=api +bearer {parameter=id action=update etagEnabled=true etag=true conceal=true}',
			'PATCH /api/v1/tasks/:id: surface=api audience=member auth=required csrf tokens=admit tokenAbility=tasks:update throttle=api +bearer {parameter=id action=update etagEnabled=true etag=true conceal=true}',
			'DELETE /api/v1/tasks/:id: surface=api audience=member auth=required csrf tokens=admit ability=tasks:purge tokenAbility=tasks:purge throttle=api +bearer {parameter=id action=delete etagEnabled=true conceal=false}',
			'HEAD /api/v1/tasks/:id: surface=api audience=member auth=required csrf tokens=admit tokenAbility=tasks:view throttle=api +bearer {parameter=id action=view etagEnabled=true etag=true conceal=true}',
			'GET /api/v1/tokenAbility: surface=api audience=member auth=required csrf tokens=admit tokenAbility=reports:read throttle=api +bearer',
			'HEAD /api/v1/tokenAbility: surface=api audience=member auth=required csrf tokens=admit tokenAbility=reports:read throttle=api +bearer',
			'GET /api/v1/verified: surface=api audience=member auth=verified csrf tokens=refuse throttle=api',
			'HEAD /api/v1/verified: surface=api audience=member auth=verified csrf tokens=refuse throttle=api',
		],
		operations: [
			'get /api/v1/ability: security=bearerAuth tokens=reports:read',
			'get /api/v1/account: tokens=denied',
			'get /api/v1/admin: tokens=denied',
			'post /api/v1/confirm: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=denied',
			'get /api/v1/grouped/{year}: security=bearerAuth tokens=reports:read',
			'get /api/v1/guest:',
			'post /api/v1/hook:',
			'get /api/v1/identityToken: security=bearerAuth tokens=identity',
			'put /api/v1/limited: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader',
			'patch /api/v1/limited: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader',
			'get /api/v1/named:',
			'get /api/v1/open:',
			'get /api/v1/policy: tokens=denied',
			'get /api/v1/records/{id}: tokens=denied',
			'post /api/v1/register: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader',
			'get /api/v1/required: tokens=denied',
			'get /api/v1/signed: security=signedUrlAuth',
			'get /api/v1/tasks: security=bearerAuth tokens=tasks:list',
			'post /api/v1/tasks: security=bearerAuth|csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=tasks:create',
			'get /api/v1/tasks/{id}: security=bearerAuth tokens=tasks:view',
			'put /api/v1/tasks/{id}: security=bearerAuth|csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=tasks:update',
			'patch /api/v1/tasks/{id}: security=bearerAuth|csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=tasks:update',
			'delete /api/v1/tasks/{id}: security=bearerAuth|csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=tasks:purge',
			'get /api/v1/tokenAbility: security=bearerAuth tokens=reports:read',
			'get /api/v1/verified: tokens=denied',
		],
	});
});

test('declared web routes compile to these rules and options', () => {
	const compiled = moduleRoutes(dependencies(), {
		surfaces: ['web'],
		modules: [{ name: 'application', webRoutes: webDeclared }],
	});

	expect(security(getRouteInventory(compiled))).toEqual({
		routes: [
			'GET /: surface=web audience=visitor csrf tokens=ignore',
			'HEAD /: surface=web audience=visitor csrf tokens=ignore',
			'POST /form: surface=web audience=member auth=required csrf tokens=refuse',
			'GET /signup: surface=web audience=visitor auth=guest csrf tokens=ignore',
			'HEAD /signup: surface=web audience=visitor auth=guest csrf tokens=ignore',
			'GET /tasks: surface=web audience=member auth=required csrf tokens=refuse policy=tasks.viewAny',
			'POST /tasks: surface=web audience=member auth=required csrf tokens=refuse policy=tasks.create',
			'HEAD /tasks: surface=web audience=member auth=required csrf tokens=refuse policy=tasks.viewAny',
			'GET /tasks/:id: surface=web audience=member auth=required csrf tokens=refuse {parameter=id action=view etagEnabled=true conceal=true}',
			'PUT /tasks/:id: surface=web audience=member auth=required csrf tokens=refuse {parameter=id action=update etagEnabled=true conceal=true}',
			'PATCH /tasks/:id: surface=web audience=member auth=required csrf tokens=refuse {parameter=id action=update etagEnabled=true conceal=true}',
			'DELETE /tasks/:id: surface=web audience=member auth=required csrf tokens=refuse {parameter=id action=delete etagEnabled=true conceal=true}',
			'HEAD /tasks/:id: surface=web audience=member auth=required csrf tokens=refuse {parameter=id action=view etagEnabled=true conceal=true}',
			'GET /tasks/:id/edit: surface=web audience=member auth=required csrf tokens=refuse {parameter=id action=update etagEnabled=true conceal=true}',
			'HEAD /tasks/:id/edit: surface=web audience=member auth=required csrf tokens=refuse {parameter=id action=update etagEnabled=true conceal=true}',
			'GET /tasks/create: surface=web audience=member auth=required csrf tokens=refuse policy=tasks.create',
			'HEAD /tasks/create: surface=web audience=member auth=required csrf tokens=refuse policy=tasks.create',
		],
		operations: [
			'get /:',
			'post /form: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=denied',
			'get /signup:',
			'get /tasks: tokens=denied',
			'post /tasks: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=denied',
			'get /tasks/{id}: tokens=denied',
			'put /tasks/{id}: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=denied',
			'patch /tasks/{id}: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=denied',
			'delete /tasks/{id}: security=csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=denied',
			'get /tasks/{id}/edit: tokens=denied',
			'get /tasks/create: tokens=denied',
		],
	});
});

test('group rules reach every resource action as if written on each', () => {
	const rules = { admin: true, throttle: 'reports', middleware: [audit] as Middleware[] } as const;

	const routes = defineRoutes({
		staff: group(
			{ auth: 'verified', ...rules },
			{ tasks: resource('/tasks', Tasks, { model: Task, only: ['index', 'destroy'] }) },
		),
	});

	const compiled = moduleRoutes(dependencies(), {
		modules: [{ name: 'application', routes }],
	});

	expect(security(getRouteInventory(compiled))).toEqual({
		routes: [
			'GET /api/v1/tasks: surface=api audience=member auth=verified csrf tokens=admit admin tokenAbility=tasks:list policy=tasks.viewAny throttle=reports +bearer',
			'HEAD /api/v1/tasks: surface=api audience=member auth=verified csrf tokens=admit admin tokenAbility=tasks:list policy=tasks.viewAny throttle=reports +bearer',
			'DELETE /api/v1/tasks/:id: surface=api audience=member auth=verified csrf tokens=admit admin tokenAbility=tasks:delete throttle=reports +bearer {parameter=id action=delete etagEnabled=true conceal=true}',
		],
		operations: [
			'get /api/v1/tasks: security=bearerAuth tokens=tasks:list',
			'delete /api/v1/tasks/{id}: security=bearerAuth|csrfCookieDevelopment+csrfHeader|csrfCookieProduction+csrfHeader tokens=tasks:delete',
		],
	});
});

test('a group ability keeps the token abilities of a resource', () => {
	const routes = defineRoutes({
		staff: group(
			{ ability: 'staff' },
			{ tasks: resource('/tasks', Tasks, { model: Task, only: ['index', 'destroy'] }) },
		),
	});

	const inventory = getRouteInventory(
		moduleRoutes(dependencies(), { modules: [{ name: 'application', routes }] }),
	);

	for (const [method, ability] of [
		['GET', 'tasks:list'],
		['DELETE', 'tasks:delete'],
	]) {
		expect(rulesOf(inventory.find((route) => route.method === method)?.record)).toEqual(
			expect.arrayContaining(['ability=staff', `tokenAbility=${ability}`]),
		);
	}
});

test('a group cannot replace or reopen the token access of a resource', () => {
	const declare = (access: { ability?: string; tokenAbility?: string }, abilities?: false) =>
		defineRoutes({
			staff: group(access, {
				tasks: resource('/tasks', Tasks, { model: Task, only: ['index'], abilities }),
			}),
		});

	expect(() => declare({ tokenAbility: 'staff' })).toThrow('Route "staff.tasks"');
	expect(() => declare({ ability: 'staff' }, false)).toThrow('Route "staff.tasks"');
});

class Extras extends Tasks {
	extra() {}
}

const reports = { resource: 'tasks', action: 'view' } as const;

type Access = Omit<Parameters<typeof group>[0], 'prefix'>;

/** Every way to put an access rule on a route, as a tree and the path it guards. */
const placements = (rule: Access) => ({
	route: defineRoutes({ x: post('/x', reply, rule) }),
	group: defineRoutes({ g: group(rule, { x: post('/x', reply) }) }),
	'outer group': defineRoutes({ g: group(rule, { h: group({}, { x: post('/x', reply) }) }) }),
	'inner group': defineRoutes({ g: group({}, { h: group(rule, { x: post('/x', reply) }) }) }),
	'bound route': defineRoutes({
		g: group(rule, { x: post('/x/:id', reply, { model: Task, policy: reports }) }),
	}),
});

const aroundResources = (rule: object) => ({
	'group around a resource': defineRoutes({
		g: group(rule, { t: resource('/tasks', Extras, { model: Task, only: ['update'] }) }),
	}),
	'group around an extra route': defineRoutes({
		g: group(rule, {
			t: resource('/tasks', Extras, {
				model: Task,
				only: ['index'],
				routes: { extra: post('/:id/extra', 'extra') },
			}),
		}),
	}),
});

/** The rules a resource takes, on each kind of its routes. */
const resourcePlacements = (action: object) => ({
	// A group cannot replace the token ability a resource derives, so it is refused there.
	...('tokenAbility' in action ? {} : aroundResources(action)),
	'resource action': defineRoutes({
		t: resource('/tasks', Extras, { model: Task, only: ['update'], actions: { update: action } }),
	}),
	'nested resource action': defineRoutes({
		t: resource('/projects/:project/tasks', Extras, {
			model: Task,
			parent: { model: Task, column: 'id' },
			only: ['update'],
			actions: { update: action },
		}),
	}),
	'extra member route': defineRoutes({
		t: resource('/tasks', Extras, {
			model: Task,
			only: ['index'],
			routes: { extra: post('/:id/extra', 'extra', action) },
		}),
	}),
	'extra collection route': defineRoutes({
		t: resource('/tasks', Extras, {
			model: Task,
			only: ['index'],
			routes: { extra: post('/extra', 'extra', action) },
		}),
	}),
});

const placedRules = (surface: 'api' | 'web', routes: ReturnType<typeof defineRoutes>) => {
	const built =
		surface === 'api'
			? moduleRoutes(dependencies(), { modules: [{ name: 'application', routes }] })
			: moduleRoutes(dependencies(), {
					surfaces: ['web'],
					modules: [{ name: 'application', webRoutes: routes }],
				});

	// The collection's index keeps its own rules; the placed one is the last route.
	const placed = getRouteInventory(built).filter(
		(route) => route.method === 'POST' || route.method === 'PATCH',
	);

	expect(placed.length).toBeGreaterThan(0);

	return placed.map((route) => rulesOf(route.record));
};

const accessRules: readonly (readonly [string, Access, boolean])[] = [
	['admin', { admin: true }, true],
	['ability=x', { ability: 'x' }, true],
	['tokenAbility=x', { tokenAbility: 'x' }, true],
	['signed', { signed: true }, true],
	['passwordConfirm', { auth: 'required', passwordConfirm: true }, true],
	['throttle=reports', { throttle: 'reports' }, true],
	['auth=verified', { auth: 'verified' }, false],
];

describe.each(['api', 'web'] as const)('access rules on the %s surface', (surface) => {
	test.each(accessRules)('%s holds wherever it is written', (expected, rule, onActions) => {
		for (const [placement, routes] of Object.entries(placements(rule))) {
			for (const rules of placedRules(surface, routes)) {
				expect([placement, rules]).toEqual([placement, expect.arrayContaining([expected])]);
			}
		}

		if (!onActions) {
			return;
		}

		const { auth, ...action } = rule;

		for (const [placement, routes] of Object.entries(resourcePlacements(action))) {
			for (const rules of placedRules(surface, routes)) {
				expect([placement, rules]).toEqual([placement, expect.arrayContaining([expected])]);
			}
		}
	});

	test('a resource under a group keeps the group and the action rules', () => {
		const routes = defineRoutes({
			g: group(
				{ auth: 'verified', admin: true },
				{
					t: resource('/tasks', Extras, {
						model: Task,
						only: ['update'],
						actions: { update: { signed: true } },
						routes: { extra: post('/:id/extra', 'extra', { throttle: 'reports' }) },
					}),
				},
			),
		});

		const [updated, extra] = placedRules(surface, routes);

		expect(updated).toEqual(expect.arrayContaining(['auth=verified', 'admin', 'signed']));
		expect(extra).toEqual(expect.arrayContaining(['auth=verified', 'admin', 'throttle=reports']));
	});

	test('record options reach every kind of bound route', () => {
		const options = { conceal: false, requireIfMatch: true } as const;

		const trees = [
			defineRoutes({
				x: patch('/x/:id', reply, { model: Task, key: 'title', policy: reports, ...options }),
			}),
			defineRoutes({
				t: resource('/tasks', Extras, {
					model: Task,
					key: 'title',
					only: ['update'],
					actions: { update: options },
				}),
			}),
			defineRoutes({
				t: resource('/projects/:project/tasks', Extras, {
					model: Task,
					key: 'title',
					parent: { model: Task, column: 'id' },
					only: ['update'],
					actions: { update: options },
				}),
			}),
			defineRoutes({
				t: resource('/tasks', Extras, {
					model: Task,
					key: 'title',
					only: ['index'],
					routes: { extra: patch('/:id/extra', 'extra', options) },
				}),
			}),
		];

		for (const routes of trees) {
			const built =
				surface === 'api'
					? moduleRoutes(dependencies(), { modules: [{ name: 'application', routes }] })
					: moduleRoutes(dependencies(), {
							surfaces: ['web'],
							modules: [{ name: 'application', webRoutes: routes }],
						});

			const bound = getRouteInventory(built).filter((route) => route.method === 'PATCH');

			expect(bound).toHaveLength(1);
			expect(bound[0]?.record?.model).toMatchObject({
				conceal: false,
				requireIfMatch: true,
				keyType: 'string',
			});
		}
	});
});

test.each<[string, Access, object]>([
	['auth', { auth: 'required' }, { auth: 'guest' }],
	['ability', { ability: 'a' }, { ability: 'b' }],
	['tokenAbility', { tokenAbility: 'a' }, { tokenAbility: 'b' }],
	['admin', { admin: true }, { admin: false }],
	['signed', { signed: true }, { signed: ['id'] }],
	['passwordConfirm', { passwordConfirm: true }, { passwordConfirm: false }],
	['throttle', { throttle: 'register' }, { throttle: 'reports' }],
	['request', { request: { maxBodyBytes: 1 } }, { request: { maxBodyBytes: 2 } }],
])('a route cannot replace the %s of its group', (key, outer, own) => {
	const message =
		key === 'auth' ? 'conflicting route group authentication' : `conflicting route group ${key}`;

	expect(() => defineRoutes({ g: group(outer, { x: post('/x', reply, own) }) })).toThrow(message);
	expect(() =>
		defineRoutes({ g: group(outer, { h: group(own, { x: post('/x', reply) }) }) }),
	).toThrow(message);
});

test('an extra route keeps its derived token ability, and an ability is added to it', () => {
	const routes = defineRoutes({
		t: resource('/tasks', Extras, {
			model: Task,
			only: ['update'],
			actions: { update: { ability: 'reports:read' } },
			routes: {
				extra: post('/:id/extra', 'extra', { ability: 'reports:read' }),
				own: post('/own', 'extra', { tokenAbility: 'mine' }),
			},
		}),
	});

	const [update, extra, own] = placedRules('api', routes);

	expect(update).toEqual(
		expect.arrayContaining(['ability=reports:read', 'tokenAbility=tasks:update']),
	);
	expect(extra).toEqual(
		expect.arrayContaining(['ability=reports:read', 'tokenAbility=tasks:extra']),
	);
	expect(own).toContain('tokenAbility=mine');
	expect(own).not.toContain('tokenAbility=tasks:extra');
});

test('a signed list naming a parameter its route does not have is refused at boot', () => {
	const built = (signed: string[]) => () =>
		moduleRoutes(dependencies(), {
			modules: [
				{
					name: 'application',
					routes: defineRoutes({ accept: post('/accept/:id', reply, { signed }) }),
				},
			],
		});

	expect(built(['/invoices/:invoice/accept'])).toThrow(
		'the signed path "/invoices/:invoice/accept" names :invoice, which /api/v1/accept/:id does not have.',
	);
});
