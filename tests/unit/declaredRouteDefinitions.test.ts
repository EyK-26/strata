import { describe, expect, test } from 'bun:test';

import { LINKS_TOKEN } from '#bootstrap/applicationTokens';
import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
} from '#bootstrap/config';
import type { AppModule, ModuleServices } from '#bootstrap/contracts';
import { applicationUrl, createModuleServices } from '#bootstrap/moduleServices';
import { compileRoutes, getRouteInventory } from '#bootstrap/routeCompiler';
import {
	asset,
	type Declaration,
	defineRoutes,
	del,
	get,
	group,
	match,
	patch,
	post,
	put,
	redirect,
	resource,
	type RouteTree,
	view,
} from '#bootstrap/routes';
import { Policy, PolicyGate } from '#core/auth/policy';
import { EVENTS_TOKEN, LOGGER_TOKEN, MAIL_TOKEN } from '#core/contracts/serviceTokens';
import { defineModel, field } from '#core/database/modelAuthoring';
import { defineJsonResource } from '#core/http/resources';

import { buildApplicationRoutes } from '../../src/bootstrap/application/http';
import { buildModuleRoutes } from '../../src/bootstrap/buildModuleRoutes';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { readDefinition } from '../../src/bootstrap/router/define';
import { ServiceContainer } from '../../src/core/contracts/container';
import { moduleRoutes } from '../helpers/compileRoutes';

import { createMockDependencies } from './testHelpers';

class Task extends defineModel({
	table: 'tasks',
	fields: { id: field.number(), slug: field.string(), done: field.boolean() },
}) {}

class Tasks {
	index() {}
	create() {}
	store() {}
	show() {}
	edit() {}
	update() {}
	destroy() {}
	list() {}
}

const output = defineJsonResource<Task>()({
	id: { schema: { type: 'integer' }, read: (task) => task.get('id') },
});

const run = () => ({});

const file = Bun.file(import.meta.path);

class UpdatePolicy extends Policy {
	override update() {
		return true;
	}
}

/** Declarations the types refuse still have to fail for untyped callers. */
const unchecked = (tree: Record<string, unknown>) => defineRoutes(tree as RouteTree);

// biome-ignore lint/suspicious/noExplicitAny: feeds values the types refuse
const any = <T = any>(value: unknown) => value as T;

function dependencies() {
	const container = new ServiceContainer();

	const created = createMockDependencies(container);

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({}));
	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => undefined,
		tokenCan: () => true,
	});

	return created;
}

/** With what `services.url` makes its links absolute with. */
function linkedDependencies() {
	const shared = dependencies();

	shared.container.set(LINKS_TOKEN, {
		secret: 'link-signing-secret',
		appUrl: 'http://app.test',
		linkMethod: () => undefined,
	});

	return shared;
}

const api = (modules: readonly AppModule[], shared = dependencies()) =>
	moduleRoutes(shared, { modules });

const web = (modules: readonly AppModule[], shared = dependencies()) =>
	moduleRoutes(shared, { modules, surfaces: ['web'] });

const paths = (routes: ReturnType<typeof api>) =>
	getRouteInventory(routes)
		.filter((route) => route.method !== 'HEAD')
		.map((route) => `${route.method} ${route.path}`);

describe('dotted route keys', () => {
	test('are accepted, as the types accept them', () => {
		const routes = defineRoutes({ 'tickets.show': get('/tickets', () => null) });

		expect(readDefinition(routes).map((entry) => entry.name)).toEqual(['tickets.show']);
	});
});

describe('route definitions', () => {
	test.each<[string, () => unknown, string]>([
		[
			'misspelled route option',
			() => unchecked({ a: get('/a', run, any({ athu: 'required' })) }),
			'Route "a": unknown route option "athu".',
		],
		[
			'framework-only option',
			() => unchecked({ a: get('/a', run, any({ scim: true })) }),
			'unknown route option "scim"',
		],
		['relative path', () => unchecked({ a: get('a', run) }), 'a path starts with "/";'],
		['bad segment', () => unchecked({ a: get('/a b', run) }), 'Invalid route segment.'],
		[
			'repeated parameter',
			() => unchecked({ a: get('/:id/:id', run) }),
			'Duplicate route parameter.',
		],
		['no method', () => unchecked({ a: match([], '/a', run) }), 'methods are GET'],
		['unknown method', () => unchecked({ a: match(any(['TRACE']), '/a', run) }), 'methods are GET'],
		[
			'no handler',
			() => unchecked({ a: get('/a', any<never>('x') as () => null) }),
			'a handler is a function',
		],
		['bad key', () => unchecked({ 'a b': get('/a', run) }), 'a route key is a word'],
		['empty part', () => unchecked({ 'a..b': get('/a', run) }), 'a route key is a word'],
		[
			'dotted and grouped',
			() => unchecked({ 'a.b': get('/a', run), a: group({}, { b: get('/b', run) }) }),
			'Route "a.b": two declarations have this name.',
		],
		['not a declaration', () => unchecked({ a: {} }), 'Route "a": is not a route declaration.'],
		[
			'body on a read',
			() => unchecked({ a: get('/a', run, { input: any(Task) }) }),
			'declare query',
		],
		['cache on a write', () => unchecked({ a: post('/a', run, { cache: {} }) }), 'only a GET'],
		[
			'cache status',
			() => unchecked({ a: get('/a', run, { cache: {}, status: 201 }) }),
			'a cached response has status 200.',
		],
		[
			'cache shape',
			() => unchecked({ a: get('/a', run, { cache: any(true) }) }),
			'cache options are a plain object.',
		],
		[
			'cache option',
			() => unchecked({ a: get('/a', run, { cache: any({ ttl: 1 }) }) }),
			'unknown cache option "ttl".',
		],
		['status', () => unchecked({ a: get('/a', run, { status: 404 }) }), 'success status'],
		[
			'pagination',
			() => unchecked({ a: get('/a', run, { pagination: any('yes') }) }),
			'pagination is a boolean',
		],
		[
			'paginated list',
			() => unchecked({ a: get('/a', run, { output: [output], pagination: true }) }),
			'without pagination',
		],
		[
			'output',
			() => unchecked({ a: get('/a', run, { output: any({}) }) }),
			'output must be a JSON resource',
		],
		[
			'model without policy',
			() => unchecked({ a: get('/a/:id', run, { model: Task }) }),
			'a bound model needs a policy',
		],
		[
			'an unchecked write',
			() => unchecked({ a: post('/a/:id', run, { model: Task, policy: false }) }),
			'policy: false applies to a GET that binds a model.',
		],
		[
			'policy: false without a model',
			() => unchecked({ a: get('/a', run, { policy: false }) }),
			'policy: false applies to a GET that binds a model.',
		],
		[
			'conceal without a check',
			() => unchecked({ a: get('/a/:id', run, { model: Task, policy: false, conceal: false }) }),
			'conceal applies to a record a policy checks.',
		],
		[
			'model without parameter',
			() =>
				unchecked({
					a: get('/a', run, { model: Task, policy: { resource: 'tasks', action: 'view' } }),
				}),
			'needs a path parameter',
		],
		[
			'model option without model',
			() => unchecked({ a: get('/a', run, { etag: true }) }),
			'etag applies to a bound model or to a route that writes.',
		],
		[
			'conceal without model',
			() => unchecked({ a: get('/a', run, { conceal: true }) }),
			'conceal applies to a bound model.',
		],
		[
			'duplicate path',
			() => unchecked({ a: get('/a/:id', run), b: get('/a/:other', run) }),
			'Route "b": duplicate route GET /a/:other.',
		],
		[
			'group relaxes auth',
			() => unchecked({ g: group({ auth: 'required' }, { a: get('/a', run, { auth: 'guest' }) }) }),
			'Route "g.a": conflicting route group authentication.',
		],
		[
			'account within a sign-in requirement',
			() =>
				unchecked({ g: group({ auth: 'required' }, { a: get('/a', run, { auth: 'account' }) }) }),
			'Route "g.a": conflicting route group authentication.',
		],
		[
			'account with a role ability',
			() => unchecked({ a: get('/a', run, { auth: 'account', ability: 'x' }) }),
			'Route "a": a route with auth "account" cannot require an ability of a member.',
		],
		[
			'group replaces ability',
			() => unchecked({ g: group({ ability: 'x' }, { a: get('/a', run, { ability: 'y' }) }) }),
			'conflicting route group ability.',
		],
		[
			'group option',
			() => unchecked({ g: group(any({ model: Task }), { a: get('/a', run) }) }),
			'Route "g": unknown group option "model".',
		],
		[
			'group prefix',
			() => unchecked({ g: group({ prefix: '/:team' }, { a: get('/a', run) }) }),
			'a group prefix is a static path',
		],
		[
			'guest with access',
			() => unchecked({ a: get('/a', run, { auth: 'guest', admin: true }) }),
			'guest routes cannot require',
		],
		[
			'asset in an access group',
			() => unchecked({ g: group({ auth: 'required' }, { a: asset('/a', file) }) }),
			'the transport serves an asset itself',
		],
		['asset path', () => unchecked({ a: asset('a', file) }), 'a path starts with "/";'],
		[
			'resource option',
			() => unchecked({ t: resource('/t', Tasks, any({ model: Task, polcy: 'x' })) }),
			'unknown resource option "polcy".',
		],
		[
			'resource controller',
			() => unchecked({ t: resource('/t', any({}), { model: Task }) }),
			'needs a controller class',
		],
		[
			'resource model',
			() => unchecked({ t: resource('/t', Tasks, any({})) }),
			'a resource needs a model.',
		],
		[
			'empty only',
			() => unchecked({ t: resource('/t', Tasks, { model: Task, only: [] }) }),
			'only lists at least one action.',
		],
		[
			'unknown action',
			() => unchecked({ t: resource('/t', Tasks, { model: Task, only: any(['list']) }) }),
			'unknown resource action "list".',
		],
		[
			'configured but left out',
			() =>
				unchecked({
					t: resource('/t', Tasks, { model: Task, only: ['index'], actions: { show: {} } }),
				}),
			'which only leaves out',
		],
		[
			'input action',
			() => unchecked({ t: resource('/t', Tasks, { model: Task, input: any({ show: Task }) }) }),
			'unknown input option "show".',
		],
		[
			'action option',
			() =>
				unchecked({
					t: resource('/t', Tasks, { model: Task, actions: { show: any({ auth: 'guest' }) } }),
				}),
			'Route "t.show": unknown action option "auth".',
		],
		[
			'cached write action',
			() =>
				unchecked({ t: resource('/t', Tasks, { model: Task, actions: { store: { cache: {} } } }) }),
			'only index and show',
		],
		[
			'public resource',
			() => unchecked({ t: resource('/t', Tasks, { model: Task, auth: any('guest') }) }),
			'resources require signed-in visitors.',
		],
		[
			'group CSRF exemption',
			() =>
				unchecked({
					g: group(any({ csrf: 'exempt' }), { t: resource('/t', Tasks, { model: Task }) }),
				}),
			'Route "g": unknown group option "csrf".',
		],
		[
			'parameterised resource',
			() => unchecked({ t: resource('/a/:id', Tasks, { model: Task }) }),
			'a resource path ends with the name of the resource',
		],
		[
			'parameter without a parent',
			() => unchecked({ t: resource('/a/:a/things', Tasks, { model: Task }) }),
			'needs parent',
		],
		[
			'second level of nesting',
			() =>
				unchecked({
					t: resource('/a/:a/b/:b/things', Tasks, { model: Task, parent: Task }),
				}),
			'one parent parameter',
		],
		[
			'parent parameter called id',
			() => unchecked({ t: resource('/a/:id/things', Tasks, { model: Task, parent: Task }) }),
			'one parent parameter',
		],
		[
			'parent of a static path',
			() => unchecked({ t: resource('/things', Tasks, { model: Task, parent: Task }) }),
			'one parent parameter',
		],
		[
			'parent column the model lacks',
			() => unchecked({ t: resource('/a/:owner/things', Tasks, { model: Task, parent: Task }) }),
			'the model has no "owner_id" field',
		],
		[
			'parent that is no model',
			() =>
				unchecked({
					t: resource('/a/:owner/things', Tasks, {
						model: Task,
						parent: any({ model: {}, column: 'id' }),
					}),
				}),
			'parent is a model',
		],
		[
			'misspelled parent option',
			() =>
				unchecked({
					t: resource('/a/:owner/things', Tasks, {
						model: Task,
						parent: any({ model: Task, colum: 'id' }),
					}),
				}),
			'unknown parent option "colum".',
		],
		[
			'action written as true',
			() =>
				unchecked({ t: resource('/t', Tasks, any({ model: Task, actions: { update: true } })) }),
			'Route "t.update": action options are a plain object.',
		],
		[
			'actions written as a list',
			() => unchecked({ t: resource('/t', Tasks, any({ model: Task, actions: ['show'] })) }),
			'actions and routes are plain objects.',
		],
		[
			'two records in one plain route',
			() =>
				unchecked({
					a: get('/p/:project/tasks/:task', run, {
						model: Task,
						policy: { resource: 'tasks', action: 'view' },
					}),
				}),
			'resource("/projects/:project/tasks", Controller, { model, parent })',
		],
		['trailing slash', () => unchecked({ a: get('/a/', run) }), 'does not end with "/"'],
		[
			'access rule left undefined',
			() => unchecked({ a: get('/a', run, { ability: undefined }) }),
			'ability is declared as undefined.',
		],
		[
			'access rule left undefined on an action',
			() =>
				unchecked({
					t: resource('/t', Tasks, { model: Task, actions: { show: { admin: undefined } } }),
				}),
			'admin is declared as undefined.',
		],
		[
			'inherited options',
			() => unchecked({ a: get('/a', run, Object.create({ auth: 'required' })) }),
			'route options are a plain object.',
		],
		[
			'inherited group options',
			() => unchecked({ g: group(Object.create({ auth: 'required' }), { a: get('/a', run) }) }),
			'group(options, routes): options are a plain object',
		],
		[
			'options as an instance',
			() => unchecked({ a: get('/a', run, any(new Map())) }),
			'route options are a plain object.',
		],
		[
			'empty ability',
			() => unchecked({ a: get('/a', run, { ability: ' ' }) }),
			'an ability is a non-empty string.',
		],
		...(
			[
				['admin', 'yes'],
				['admin', 0],
				['passwordConfirm', 'no'],
			] as const
		).map(([key, value]): [string, () => unknown, string] => [
			`non-boolean ${key} ${JSON.stringify(value)}`,
			() => unchecked({ a: get('/a', run, any({ [key]: value })) }),
			`Route "a": ${key} is a boolean.`,
		]),
		...['yes', 0, [1], ['id', ' ']].map((signed): [string, () => unknown, string] => [
			`mistyped signed ${JSON.stringify(signed)}`,
			() => unchecked({ a: get('/a/:id', run, { signed: any(signed) }) }),
			'Route "a": signed is a boolean or a list of paths.',
		]),
		[
			'directory under a path without /*',
			() => unchecked({ a: asset('/a', { dir: './public' }) }),
			'Route "a": Directory route must end in /*: /a',
		],
		['handler as an asset', () => unchecked({ a: asset('/a', any(run)) }), 'an asset is a file'],
		[
			'response as an asset',
			() => unchecked({ a: asset('/a', any(new Response('fixed'))) }),
			'answer with get() instead',
		],
		[
			'method map as an asset',
			() => unchecked({ a: asset('/a', any({ GET: run })) }),
			'an asset is a file',
		],
		[
			'method name outside a resource',
			() => unchecked({ a: get('/a', any<never>('index')) }),
			'a handler is a function',
		],
		[
			'extra route named like an action',
			() =>
				unchecked({
					t: resource('/t', Tasks, { model: Task, routes: { show: get('/x', 'list') } }),
				}),
			'Route "t.show": is a resource action',
		],
		[
			'extra route with a controller',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						routes: any({ list: get('/x', [Tasks, 'list']) }),
					}),
				}),
			'Route "t.list": an extra route names a method',
		],
		[
			'extra route with its own model',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						routes: { list: get('/:id/x', 'list', { model: Task }) },
					}),
				}),
			'unknown resource route option "model".',
		],
		[
			'extra route that relaxes sign-in',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						routes: { list: get('/x', 'list', { auth: 'guest' }) },
					}),
				}),
			'cannot relax CSRF or sign-in.',
		],
		[
			'extra route that is a group',
			() =>
				unchecked({
					t: resource('/t', Tasks, { model: Task, routes: any({ list: group({}, {}) }) }),
				}),
			'an extra route of a resource is get',
		],
		[
			'policy name',
			() => unchecked({ t: resource('/t', Tasks, { model: Task, policy: ' ' }) }),
			'policy is a name.',
		],
		[
			'abilities name',
			() => unchecked({ t: resource('/t', Tasks, { model: Task, abilities: any(true) }) }),
			'abilities is a name, or false',
		],
	])('refuses a %s', (_case, declare, message) => {
		expect(declare).toThrow(message);
	});

	test('refuses a cyclic group and a value defineRoutes did not return', () => {
		const loop: Record<string, Declaration> = {};

		loop.again = { kind: 'group', prefix: '', options: {}, routes: loop };
		expect(() => unchecked(loop)).toThrow('cyclic route group');
		expect(() => readDefinition(any({ kind: 'routes' }))).toThrow('must come from defineRoutes');
	});

	test('names routes by surface and module, under the prefix the application serves', () => {
		const routes = defineRoutes({
			root: get('/', run),
			task: get('/tasks/:task', run),
			nested: group({ prefix: '/reports' }, { show: get('/:year', run), home: get('/', run) }),
			tasks: resource('/things', Tasks, { model: Task }),
			bundle: asset('/assets/*', { dir: './public' }),
		});

		const pages = defineRoutes({
			root: get('/', run),
			tasks: resource('/t', Tasks, { model: Task }),
		});

		const shared = dependencies();

		const url = applicationUrl(shared.container);

		expect(() => url('api.root')).toThrow('Unknown route "api.root".');
		api(
			[
				{ name: 'application', routes },
				{ name: 'reports', routes: defineRoutes({ task: get('/r', run) }) },
			],
			shared,
		);
		web(
			[
				{ name: 'application', webRoutes: pages },
				{ name: 'reports', webRoutes: defineRoutes({ task: get('/r', run) }) },
			],
			shared,
		);
		expect(url('api.root')).toBe('/api/v1');
		expect(url('api.task', { task: 'a b' })).toBe('/api/v1/tasks/a%20b');
		expect(url('api.nested.show', { year: 2026 })).toBe('/api/v1/reports/2026');
		expect(url('api.nested.home')).toBe('/api/v1/reports');
		expect(url('api.tasks.index')).toBe('/api/v1/things');
		expect(url('root')).toBe('/');
		expect(url('tasks.edit', { id: 3 })).toBe('/t/3/edit');
		expect(url('reports.task')).toBe('/r');
		expect(url('reports.api.task')).toBe('/api/v1/r');
		expect(() => url('api.tasks.edit', { id: 3 })).toThrow('Unknown route');
		expect(() => url('api.task')).toThrow(
			'Route "api.task": missing or invalid route parameter "task".',
		);
		expect(() => url('api.task', { task: 'a', other: 'b' })).toThrow(
			'Route "api.task": unexpected route parameter "other".',
		);
		for (const task of ['', '.', '..', 'a/b', 'a\\b', 'a\n', 'a\u0000']) {
			expect(() => url('api.task', { task })).toThrow(
				/Route "api.task": .*invalid route parameter "task"/,
			);
		}
	});

	test('drops a module prefix the key already spells, in either case', () => {
		const shared = dependencies();

		api(
			[
				{
					name: 'work-note',
					routes: defineRoutes({
						workNotes: get('/work-notes', run),
						workNote: get('/work-note', run),
						other: get('/other', run),
					}),
				},
			],
			shared,
		);
		const url = applicationUrl(shared.container);

		expect(url('api.workNotes')).toBe('/api/v1/work-notes');
		expect(url('api.workNote')).toBe('/api/v1/work-note');
		expect(url('work-note.api.other')).toBe('/api/v1/other');
	});

	test('serves every verb, matched methods and assets', () => {
		const routes = defineRoutes({
			a: get('/a', run),
			b: post('/a', run),
			c: put('/a', run),
			d: patch('/a', run),
			e: del('/a', run),
			f: match(['PUT', 'PATCH'], '/b', run),
			g: group({}, { file: asset('/file', file) }),
		});

		expect(paths(api([{ name: 'application', routes }]))).toEqual([
			'GET /api/v1/a',
			'POST /api/v1/a',
			'PUT /api/v1/a',
			'PATCH /api/v1/a',
			'DELETE /api/v1/a',
			'PUT /api/v1/b',
			'PATCH /api/v1/b',
			// The transport decides which methods a file answers.
			'* /api/v1/file',
		]);
	});

	test('keeps the paths under /_strata/ to the framework', () => {
		for (const path of ['/_strata', '/_strata/mine', '/_STRATA/mine']) {
			const routes = defineRoutes({ mine: get(path, run) });

			expect(() =>
				buildApplicationRoutes(dependencies(), [{ name: 'shop', webRoutes: routes }], {
					kernel: createHttpKernel(dependencies()),
					frontend: 'react',
				}),
			).toThrow('Paths under /_strata/ belong to the framework.');
		}
	});

	test('serves the conventional actions of each surface, narrowed by only', () => {
		const routes = () =>
			defineRoutes({ tasks: resource('/tasks', Tasks, { model: Task, key: 'slug' }) });

		expect(paths(api([{ name: 'application', routes: routes() }]))).toHaveLength(6);
		expect(paths(web([{ name: 'application', webRoutes: routes() }]))).toContain(
			'GET /tasks/create',
		);
		const narrowed = defineRoutes({
			tasks: resource('/tasks', Tasks, {
				model: Task,
				policy: 'jobs',
				abilities: false,
				auth: 'verified',
				only: ['show'],
			}),
		});

		const [shown] = getRouteInventory(api([{ name: 'application', routes: narrowed }]));

		expect(shown?.record?.model).toMatchObject({ parameter: 'id', action: 'view' });
		expect(shown?.record).toMatchObject({ auth: 'verified' });
		expect(shown?.record?.tokenAbility).toBeUndefined();
	});

	test('checks at boot what only an application can check', () => {
		const boot = (routes: ReturnType<typeof unchecked>) => () =>
			api([{ name: 'application', routes }]);

		expect(boot(unchecked({ a: get('/a', [Tasks, any<'index'>('gone')]) }))).toThrow(
			'Route "api.a": Tasks has no method "gone".',
		);
		expect(
			boot(unchecked({ a: get('/a', [any<typeof Tasks>(class {}), any<'index'>('gone')]) })),
		).toThrow('has no method "gone"');
		expect(
			boot(unchecked({ t: resource('/t', Tasks, { model: Task, only: ['create'] }) })),
		).toThrow('Route "api.t.create": API resources have no create or edit action.');
		expect(
			boot(
				unchecked({
					t: resource('/t', Tasks, { model: Task, actions: { edit: { status: 200 } } }),
				}),
			),
		).toThrow('API resources have no create or edit action.');
		expect(
			boot(unchecked({ t: resource('/t', class {} as typeof Tasks, { model: Task }) })),
		).toThrow('has no method "index"');
		expect(
			boot(
				unchecked({
					a: get('/a/:id', run, {
						model: Task,
						key: 'done',
						policy: { resource: 'tasks', action: 'view' as const },
					}),
				}),
			),
		).toThrow('must be a declared string or number field');
		expect(() =>
			web([{ name: 'application', webRoutes: defineRoutes({ a: get('/a', run, { cache: {} }) }) }]),
		).toThrow('output and cache apply to API routes');
	});

	test('boots the same route keys in both files and in two modules', () => {
		const tasks = () =>
			defineRoutes({ projects: get('/projects', run), index: get('/index', run) });

		const reports = () => defineRoutes({ index: get('/reports', run) });

		const shared = dependencies();

		const modules = [
			{ name: 'application', routes: tasks(), webRoutes: tasks() },
			{ name: 'reports', routes: reports(), webRoutes: reports() },
		];

		expect(() => api(modules, shared)).not.toThrow();
		expect(() => web(modules, shared)).not.toThrow();

		const url = applicationUrl(shared.container);

		expect(url('api.index')).toBe('/api/v1/index');
		expect(url('index')).toBe('/index');
		expect(url('reports.api.index')).toBe('/api/v1/reports');
		expect(url('reports.index')).toBe('/reports');
		expect(url('api.projects')).toBe('/api/v1/projects');
		expect(url('projects')).toBe('/projects');
	});

	test('copies a value declared twice once, and refuses routes that are not an object', () => {
		const one = get('/a', run);

		const { routes } = group({}, { a: one, b: one });

		expect(Reflect.get(routes, 'a')).toBe(Reflect.get(routes, 'b'));
		expect(Reflect.get(routes, 'a')).not.toBe(one);
		expect(() => unchecked(Object(new Date()))).toThrow('routes are a plain object');
	});

	test('refuses a policy action that does not fit whether the route binds a record', () => {
		for (const action of ['view', 'update', 'delete']) {
			expect(() =>
				unchecked({ a: post('/a', run, { policy: { resource: 'tasks', action } }) }),
			).toThrow(`the "${action}" policy action decides for one record; declare "model".`);
		}

		for (const action of ['viewAny', 'create']) {
			expect(() =>
				unchecked({
					a: get('/a/:id', run, { model: Task, policy: { resource: 'tasks', action } }),
				}),
			).toThrow(`the "${action}" policy action decides without a record; remove "model".`);
		}
	});

	test('refuses at start a policy resource or method that does not exist', () => {
		class Tasks extends Policy {
			static resource = 'tasks';

			readonly label = 'not an action';

			publish(_user: unknown, _record: unknown) {
				return true;
			}

			export(_user: unknown) {
				return true;
			}

			override viewAny(_user: unknown, _filter?: unknown) {
				return true;
			}
		}

		const gate = new PolicyGate({ tasks: new Tasks() });

		const boot = (resource: string, action: string, model?: typeof Task) => () => {
			const shared = dependencies();

			shared.container.set(CORE_POLICY_GATE_TOKEN, gate);
			shared.container.set(CORE_POLICY_REGISTRY_TOKEN, gate);

			return api(
				[
					{
						name: 'application',
						routes: defineRoutes({
							a: get('/a/:id', run, {
								policy: { resource, action },
								...(model ? { model } : {}),
							}),
						}),
					},
				],
				shared,
			);
		};

		for (const model of [undefined, Task]) {
			expect(boot('nowhere', 'export', model)).toThrow('No policy is registered as "nowhere"');

			for (const action of ['archive', 'label', 'constructor', 'toString', '__proto__']) {
				expect(boot('tasks', action, model)).toThrow(`has no method "${action}".`);
			}
		}

		// A method with a record parameter is given one by the model the route binds.
		expect(boot('tasks', 'publish')).toThrow(
			'Route "api.a": the "publish" policy action decides for one record, and this route binds none: declare "model", or put "/:id" into the path of a resource\'s own route.',
		);
		expect(boot('tasks', 'publish', Task)).not.toThrow();
		expect(boot('tasks', 'export')).not.toThrow();
		expect(boot('tasks', 'viewAny')).not.toThrow();
	});

	test('a group admits identity tokens to its routes', () => {
		const routes = defineRoutes({
			account: group({ auth: 'verified', token: 'identity' }, { me: get('/me', run) }),
		});

		expect(getRouteInventory(api([{ name: 'application', routes }]))[0]?.record).toMatchObject({
			tokens: 'identity',
		});
		expect(() =>
			defineRoutes({
				closed: group(
					{ token: 'identity' },
					{ t: resource('/t', Tasks, { model: Task, abilities: false }) },
				),
			}),
		).toThrow('the group would let API tokens into a resource that refuses them.');
	});

	test('binds a record by any method of its policy', () => {
		const routes = defineRoutes({
			a: post('/a/:slug', run, {
				model: Task,
				key: 'slug',
				policy: { resource: 'tasks', action: 'publish' },
			}),
		});

		expect(getRouteInventory(api([{ name: 'application', routes }]))[0]).toMatchObject({
			path: '/api/v1/a/:slug',
			record: { model: { parameter: 'slug', action: 'publish', keyType: 'string' } },
		});
	});

	test('names both sources when two routes collide', () => {
		const list = () => defineRoutes({ list: get('/list', run) });

		const shared = dependencies();

		api([{ name: 'application', routes: list() }], shared);
		// A module called "api" spells its web names like the application's API names.
		expect(() => web([{ name: 'api', webRoutes: list() }], shared)).toThrow(
			'Duplicate route name "api.list" (API routes of the application and web routes of module "api").',
		);

		const samePath = [
			{ name: 'application', routes: list() },
			{ name: 'reports', routes: defineRoutes({ reports: get('/list', run) }) },
		];

		expect(() => api(samePath)).toThrow(
			'Duplicate route: GET /api/v1/list (the application (api.list) and module "reports" (api.reports))',
		);
		// The sources keep their declaration names until the application compiles them.
		const later = dependencies();

		const declared = buildModuleRoutes(later, {
			kernel: createHttpKernel(later),
			modules: [samePath[1] as AppModule],
		});

		const account = {
			name: 'account routes',
			routes: { '/api/v1/list': { GET: () => new Response() } },
		};

		expect(() => compileRoutes([account, ...declared])).toThrow(
			'(account routes and module "reports" (api.reports))',
		);
		expect(() => compileRoutes([...declared, account])).toThrow(
			'(module "reports" (api.reports) and account routes)',
		);
	});

	test('accepts the same set built twice by one application', () => {
		const shared = dependencies();

		const modules = [{ name: 'application', routes: defineRoutes({ a: get('/a', run) }) }];

		expect(paths(api(modules, shared))).toEqual(paths(api(modules, shared)));
	});

	test('records where a declaration was written and keeps declarations frozen', () => {
		const declaration = get('/a', run, { auth: 'required' });

		expect(declaration.source).toContain('declaredRouteDefinitions.test.ts:');
		expect(Object.isFrozen(declaration)).toBe(true);
		expect(Object.isFrozen(declaration.options)).toBe(true);
		expect(Object.isFrozen(defineRoutes({ a: declaration }))).toBe(true);
		const Home = () => null;

		expect(view(Home, {})).toMatchObject({ page: Home });
		expect(redirect('/').status).toBe(303);
	});

	test('gives controllers the application services', () => {
		const shared = dependencies();

		const stubs = [EVENTS_TOKEN, LOGGER_TOKEN, MAIL_TOKEN];

		for (const token of stubs) {
			shared.container.set(any<typeof MAIL_TOKEN>(token), any({ token }));
		}

		const services = createModuleServices(shared);

		expect(services.cache).toBe(shared.cache);
		expect(services.storage).toBe(shared.storage);
		expect<unknown>(services.events).toBe(shared.container.resolve(EVENTS_TOKEN));
		expect<unknown>(services.logger).toBe(shared.container.resolve(LOGGER_TOKEN));
		expect<unknown>(services.mail).toBe(shared.container.resolve(MAIL_TOKEN));
	});

	test.each<[string, () => unknown, string]>([
		[
			'route option',
			() => unchecked({ a: get('/a', run, any({ summary: undefined })) }),
			'summary is declared as undefined',
		],
		[
			'group prefix',
			() => unchecked({ g: group({ prefix: any(undefined) }, { a: get('/a', run) }) }),
			'prefix is declared as undefined',
		],
		[
			'resource option',
			() => unchecked({ t: resource('/t', Tasks, any({ model: Task, key: undefined })) }),
			'key is declared as undefined',
		],
		[
			'input',
			() =>
				unchecked({ t: resource('/t', Tasks, any({ model: Task, input: { store: undefined } })) }),
			'store is declared as undefined',
		],
		[
			'action',
			() =>
				unchecked({ t: resource('/t', Tasks, any({ model: Task, actions: { show: undefined } })) }),
			'show is declared as undefined',
		],
		[
			'parent column',
			() =>
				unchecked({
					t: resource(
						'/tasks/:owner/t',
						Tasks,
						any({ model: Task, parent: { model: Task, column: undefined } }),
					),
				}),
			'column is declared as undefined',
		],
		[
			'cache tags',
			() => unchecked({ a: get('/a', run, any({ cache: { tags: undefined } })) }),
			'tags is declared as undefined',
		],
		[
			'another parameter before the record of an extra route',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						routes: { a: any(get('/:task/archive', 'index')) },
					}),
				}),
			'the record of a resource is "/:id"',
		],
		[
			'the record parameter further down an extra route',
			() =>
				unchecked({
					t: resource('/t', Tasks, { model: Task, routes: { a: any(get('/x/:id', 'index')) } }),
				}),
			'the record of a resource is "/:id"',
		],
		[
			'ability of an action on a resource that refuses tokens',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						abilities: false,
						actions: { show: { ability: 'x' } },
					}),
				}),
			'would let API tokens into a resource that refuses them',
		],
		[
			'ability of an extra route on a resource that refuses tokens',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						abilities: false,
						routes: { a: any(post('/a', 'index', { ability: 'x' })) },
					}),
				}),
			'would let API tokens into a resource that refuses them',
		],
		[
			'token admission of an extra route on a resource that refuses tokens',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						abilities: false,
						routes: { a: any(get('/a', 'index', { token: 'identity' })) },
					}),
				}),
			'would let API tokens into a resource that refuses them',
		],
		[
			'extra collection route named after a record action',
			() =>
				unchecked({
					t: resource('/t', Tasks, { model: Task, routes: { view: any(get('/a', 'index')) } }),
				}),
			'which a collection path lacks; choose another key or path.',
		],
		[
			'extra member route named after a collection action',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						routes: { viewAny: any(get('/:id/a', 'index')) },
					}),
				}),
			'which a member path has; choose another key or path.',
		],
		[
			'group token ability around a resource',
			() =>
				unchecked({
					g: group({ tokenAbility: 'x' }, { t: resource('/t', Tasks, { model: Task }) }),
				}),
			'a resource action derives its token ability',
		],
		[
			'value inside a nested option',
			() => unchecked({ a: post('/a', run, any({ request: { maxBodyBytes: undefined } })) }),
			'maxBodyBytes is declared as undefined',
		],
		[
			'set of group options',
			() => group(any(undefined), { a: get('/a', run) }),
			'group(options, routes): options are a plain object, {} for none.',
		],
		[
			'token ability of an action on a resource that refuses tokens',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						abilities: false,
						actions: { show: { tokenAbility: 'x' } },
					}),
				}),
			'would let API tokens into a resource that refuses them',
		],
		[
			'token ability of an extra route on a resource that refuses tokens',
			() =>
				unchecked({
					t: resource('/t', Tasks, {
						model: Task,
						abilities: false,
						routes: { a: any(post('/a', 'index', { tokenAbility: 'x' })) },
					}),
				}),
			'would let API tokens into a resource that refuses them',
		],
		[
			'empty parent policy',
			() =>
				unchecked({
					t: resource('/tasks/:owner/t', Tasks, {
						model: Task,
						parent: { model: Task, column: 'id', policy: '' },
					}),
				}),
			'parent is a model, with a policy name',
		],
	])('refuses an undefined or unsafe %s', (_case, define, message) => {
		expect(define).toThrow(message);
	});

	test('fails the boot on a policy name that nothing registered, naming the route', () => {
		const registered = () => {
			const shared = dependencies();

			shared.container.set(
				CORE_POLICY_REGISTRY_TOKEN,
				new PolicyGate({ tasks: new UpdatePolicy() }),
			);

			return shared;
		};

		const boot = (routes: ReturnType<typeof unchecked>) => () =>
			api([{ name: 'application', routes }], registered());

		const nested = (parent: object) =>
			unchecked({
				t: resource('/boards/:owner/tasks', Tasks, any({ model: Task, parent, only: ['index'] })),
			});

		expect(
			boot(unchecked({ a: get('/a', run, { policy: { resource: 'tsks', action: 'viewAny' } }) })),
		).toThrow('Route "api.a": No policy is registered as "tsks"');
		expect(boot(unchecked({ t: resource('/things', Tasks, { model: Task }) }))).toThrow(
			'Route "api.t.index": No policy is registered as "things"',
		);
		expect(boot(nested({ model: Task, column: 'id' }))).toThrow(
			'Route "api.t.index": No policy is registered as "boards"',
		);
		expect(boot(nested({ model: Task, column: 'id', policy: 'tasks' }))).not.toThrow();
	});

	test('knows every name before it builds a controller, on both surfaces', async () => {
		const seen: Promise<string>[] = [];

		class Linker {
			constructor({ url }: ModuleServices) {
				seen.push(url('later'), url('reports.api.later'), url('api.first'));
			}
			show() {
				return {};
			}
		}

		const modules = [
			{
				name: 'application',
				routes: defineRoutes({ first: get('/first', [Linker, 'show']) }),
				webRoutes: defineRoutes({ first: get('/first', [Linker, 'show']) }),
			},
			{
				name: 'reports',
				routes: defineRoutes({ later: get('/reports', run) }),
				webRoutes: defineRoutes({}),
			},
			{ name: 'application', webRoutes: defineRoutes({ later: get('/later', run) }) },
		];

		const linked = linkedDependencies();

		buildApplicationRoutes(linked, modules, {
			kernel: createHttpKernel(linked),
			frontend: 'react',
		});

		expect(await Promise.all(seen)).toEqual([
			'http://app.test/later',
			'http://app.test/api/v1/reports',
			'http://app.test/api/v1/first',
		]);
	});

	test('fails the boot on a policy action that no method decides', async () => {
		const gate = new PolicyGate({ tasks: new UpdatePolicy() });

		const boot = (routes: ReturnType<typeof unchecked>) => () => {
			const shared = dependencies();

			shared.container.set(CORE_POLICY_REGISTRY_TOKEN, gate);
			api([{ name: 'application', routes }], shared);
		};

		expect(
			boot(unchecked({ a: get('/a', run, { policy: { resource: 'tasks', action: 'viewAny' } }) })),
		).not.toThrow();
		expect(
			boot(
				unchecked({ a: get('/a', run, any({ policy: { resource: 'tasks', action: 'viewAyn' } })) }),
			),
		).toThrow('Route "api.a": Policy class UpdatePolicy ("tasks") has no method "viewAyn".');
		expect(
			boot(
				unchecked({
					t: resource('/tasks', Tasks, {
						model: Task,
						only: ['index'],
						routes: { archive: any(post('/:id/archive', 'list')) },
					}),
				}),
			),
		).toThrow(
			'Route "api.t.archive": Policy class UpdatePolicy ("tasks") has no method "archive".',
		);

		// Asking the gate directly: a misspelling is a fault, not a denial.
		await expect(gate.authorize(any('tsks'), 'update', any({}), any({}))).rejects.toThrow(
			'No policy is registered as "tsks"',
		);
		await expect(gate.authorize('tasks', any('updte'), any({}), any({}))).rejects.toThrow(
			'has no method "updte"',
		);
		await expect(gate.authorize('tasks', 'delete', {}, {})).rejects.toThrow('Forbidden');
		await expect(gate.allows(any('tsks'), 'update', any({}), any({}))).resolves.toBeFalse();
	});

	test('lets an extra route that only reads through `show` leave the ETag to member routes', () => {
		const routes = defineRoutes({
			t: resource('/tasks', Tasks, {
				model: Task,
				only: ['show'],
				requireIfMatch: true,
				routes: { latest: get('/latest', 'show') },
			}),
		});

		expect(
			Object.fromEntries(
				readDefinition(routes).map((entry) => [
					entry.name,
					entry.kind === 'route' ? entry.options.etag : undefined,
				]),
			),
		).toEqual({ 't.show': true, 't.latest': undefined });
	});

	test('lets a controller of one module link to a web route of a later one', async () => {
		const seen: Promise<string>[] = [];

		class Linker {
			constructor({ url }: ModuleServices) {
				seen.push(url('zeta.later'));
			}
			show() {
				return {};
			}
		}

		web(
			[
				{ name: 'alpha', webRoutes: defineRoutes({ a: get('/a', [Linker, 'show']) }) },
				{ name: 'zeta', webRoutes: defineRoutes({ later: get('/later', run) }) },
			],
			linkedDependencies(),
		);

		expect(await Promise.all(seen)).toEqual(['http://app.test/later']);
	});
});

// A command prints a boot refusal as it is; any other failure of `route:list` is summarized.
test('a definition error is a boot refusal, wherever it is found', () => {
	const refusal = (work: () => unknown): unknown => {
		try {
			work();
		} catch (error) {
			return Reflect.get(Object(error), 'code');
		}
	};

	const handler = async () => new Response('x');

	const boot = (routes: AppModule['routes']) => () =>
		moduleRoutes(createMockDependencies(new ServiceContainer()), {
			modules: [{ name: 'application', routes }],
		});

	// Found while the file declares, while routes are compiled, and while they are merged.
	expect(refusal(() => defineRoutes({ x: get('nope', handler) }))).toBe('STRATA_BOOT_REFUSAL');
	expect(refusal(boot(defineRoutes({ x: get('/x', [Tasks, 'missing' as never]) })))).toBe(
		'STRATA_BOOT_REFUSAL',
	);
	const x = defineRoutes({ x: get('/x', handler) });

	expect(
		refusal(() =>
			moduleRoutes(createMockDependencies(new ServiceContainer()), {
				modules: [
					{ name: 'one', routes: x },
					{ name: 'two', routes: x },
				],
			}),
		),
	).toBe('STRATA_BOOT_REFUSAL');
	expect(refusal(() => group(null as never, {}))).toBe('STRATA_BOOT_REFUSAL');
});

test('a module is not named twice before a key that already names it', () => {
	const x = () => new Response('x');

	const names = (module: string, key: string) =>
		getRouteInventory(
			moduleRoutes(createMockDependencies(new ServiceContainer()), {
				modules: [{ name: module, routes: defineRoutes({ [key]: get(`/${key}`, x) }) }],
			}),
		).map((route) => route.record?.declared?.name);

	expect(names('ticket', 'tickets')).toContain('api.tickets');
	expect(names('reports', 'reports')).toContain('api.reports');
	expect(names('billing', 'invoices')).toContain('billing.api.invoices');
});

test.each(['//host', '/:', '/a?b', '/./a', '/../', '/:id/:id'])(
	'refuses the path %s before anything is served',
	(path) => {
		expect(() => defineRoutes({ a: get(path, () => new Response()) })).toThrow('Route "a"');
	},
);

test('a group prefix is checked like a path', () => {
	expect(() => defineRoutes({ a: group({ prefix: '//host' }, {}) })).toThrow();
});

test('options are read once, and the inventory is frozen all the way down', () => {
	let reads = 0;

	const options = {
		get auth() {
			reads += 1;

			return 'required' as const;
		},
	};

	const routes = defineRoutes({ a: get('/a', () => new Response(), options) });

	const inventory = getRouteInventory(
		moduleRoutes(createMockDependencies(new ServiceContainer()), {
			modules: [{ name: 'application', routes }],
		}),
	);

	expect(reads).toBe(1);
	expect(inventory.length).toBeGreaterThan(0);
	for (const entry of inventory) {
		expect(Object.isFrozen(entry)).toBe(true);
		expect(Object.isFrozen(entry.record)).toBe(true);
		expect(Object.isFrozen(entry.record?.declared)).toBe(true);
	}

	expect(Object.isFrozen(inventory)).toBe(true);
});

test('an action shadowed by a field of the controller is refused when routes are compiled', () => {
	class Shadowed {
		constructor() {
			Object.assign(this, { index: 'not a method' });
		}

		index() {
			return new Response();
		}
	}

	expect(() =>
		moduleRoutes(createMockDependencies(new ServiceContainer()), {
			modules: [
				{ name: 'application', routes: defineRoutes({ x: get('/x', [Shadowed, 'index']) }) },
			],
		}),
	).toThrow('Route "api.x": Shadowed has no method "index".');
});

test('a group of account routes takes routes that ask for more', () => {
	expect(() =>
		group(
			{ auth: 'account' },
			{
				a: get('/a', () => null, { auth: 'required' }),
				b: get('/b', () => null, { auth: 'verified' }),
			},
		),
	).not.toThrow();
});
