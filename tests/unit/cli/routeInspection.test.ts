import { expect, test } from 'bun:test';

import { printRoutes, showRoute } from '#cli/openapi';
import type { RegisteredRoute } from '#core/openapi/registeredRoute';

import { record } from '../../helpers/routeRules';

import { captureConsole } from './helpers';

const update: Omit<RegisteredRoute, 'method'> = {
	path: '/api/v1/tasks/:id',
	record: record({
		csrf: true,
		auth: 'verified',
		tokens: 'refuse',
		tokenAbility: 'tasks:update',
		throttle: 'writes',
		model: { parameter: 'id', action: 'update', conceal: true, etagEnabled: true },
		declared: {
			name: 'tasks.update',
			action: 'TaskController.update',
			source: '/app/src/routes/api.ts:4',
			input: {
				class: 'UpdateTask',
				schema: {
					type: 'object',
					required: ['title'],
					properties: {
						title: { type: 'string', minLength: 1, description: 'Shown to people' },
						note: { type: ['string', 'null'] },
						extra: true,
					},
				},
			},
			query: 'TaskQuery',
			output: { type: 'object', properties: { id: { type: 'integer' } } },
			throttle: 'writes',
			middleware: ['audit'],
		},
	}),
};

const routes: readonly RegisteredRoute[] = [
	{ ...update, method: 'PUT' },
	{ ...update, method: 'PATCH' },
	{
		method: 'GET',
		path: '/health',
		record: record({
			csrf: true,
			declared: { name: 'health', action: 'function', input: { class: 'Nothing' } },
		}),
		openApi: { operationId: 'health' },
	},
	{ method: 'HEAD', path: '/health', implicitHead: true, record: record({ csrf: true }) },
];

function printed(work: () => void): string {
	const output = captureConsole();

	try {
		work();
	} finally {
		output.restore();
	}

	return output.logs.join('\n');
}

test('route:list shows name, action and access in columns, filtered by path and name', () => {
	const table = printed(() => printRoutes(routes, { name: 'tasks' }));

	expect(table.split('\n')[0]).toMatch(/method\s+path\s+name\s+action\s+access/);
	expect(table).toContain('tasks.update  TaskController.update');
	expect(table).toContain('member, policy update, throttle writes');
	expect(table).not.toContain('token ability');
	expect(table).not.toContain('/health');
	// One row for the GET and the HEAD that answers for it; JSON keeps both.
	const health = printed(() => printRoutes(routes, { path: 'health' })).split('\n');

	expect(health).toHaveLength(2);
	expect(health[1]).toMatch(/GET\|HEAD\s+\/health\s+health\s+function\s+public/);
	expect(JSON.parse(printed(() => printRoutes(routes, { path: 'health', json: true })))).toEqual([
		expect.objectContaining({ method: 'GET' }),
		expect.objectContaining({ method: 'HEAD', implicitHead: true }),
	]);
	expect(printed(() => printRoutes(routes, { name: 'absent' }))).toBe('No routes registered.');
	expect(JSON.parse(printed(() => printRoutes(routes, { name: 'health', json: true })))).toEqual([
		{
			method: 'GET',
			path: '/health',
			name: 'health',
			action: 'function',
			middleware: ['global', 'api', 'csrf'],
		},
	]);
});

test('route:show prints one route with its access rules, input, output and source', () => {
	const shown = printed(() => showRoute(routes, 'tasks.update'));

	for (const line of [
		'tasks.update',
		'PUT /api/v1/tasks/:id',
		'PATCH /api/v1/tasks/:id',
		'Action: TaskController.update',
		'Declared at: /app/src/routes/api.ts:4',
		'Access: verified email, token ability tasks:update',
		'Throttle: writes',
		'Middleware: audit',
		'Query: TaskQuery',
		'Input: UpdateTask',
		'Input fields:',
		'Output fields:',
	]) {
		expect(shown).toContain(line);
	}

	expect(shown).toMatch(/title\s+string\s+required, minLength 1/);
	expect(shown).toMatch(/note\s+string or null/);
	expect(shown).toMatch(/extra\s+any/);

	const health = printed(() => showRoute(routes, 'health'));

	expect(health).toContain('Access: public');
	expect(health).toContain('OpenAPI operation: health');
	expect(health).not.toContain('fields');
	expect(health).not.toContain('Declared at');
});

test('route:show refuses a missing or unknown name', () => {
	for (const target of ['', 'nope', '/api/v1/tasks']) {
		expect(() => showRoute(routes, target)).toThrow('No route has that name or path');
	}
});

test('route:show takes a path, and shows every method it answers', () => {
	const signIn: readonly RegisteredRoute[] = [
		{ method: 'GET', path: '/login', record: record({ auth: 'guest', surface: 'web' }) },
		{ method: 'HEAD', path: '/login', implicitHead: true, record: record({ auth: 'guest' }) },
		{ method: 'POST', path: '/login', record: record({ auth: 'verified', csrf: true }) },
		{ method: 'GET', path: '/file' },
	];

	expect(printed(() => showRoute(signIn, '/login'))).toBe(
		[
			'GET /login',
			'Access: no CSRF check, guests only',
			'',
			'POST /login',
			'Access: verified email',
		].join('\n'),
	);
	expect(printed(() => showRoute(signIn, '/file'))).toContain('Access: public');

	// A path of named routes reads as the name does; a name wins over a path spelled alike.
	expect(printed(() => showRoute(routes, '/api/v1/tasks/:id'))).toBe(
		printed(() => showRoute(routes, 'tasks.update')),
	);

	const alike: readonly RegisteredRoute[] = [
		{ method: 'GET', path: '/a', record: record({ declared: { name: '/b', action: 'named' } }) },
		{ method: 'GET', path: '/b', record: record({}) },
	];

	expect(printed(() => showRoute(alike, '/b'))).toContain('GET /a');
});

test('a route that any visitor reads a record from says so in every listing', () => {
	const open: readonly RegisteredRoute[] = [
		{
			method: 'GET',
			path: '/open/:id',
			record: record({
				model: { parameter: 'id', action: 'view', open: true, etagEnabled: true },
				declared: { name: 'open.show', action: 'function' },
			}),
		},
	];

	for (const output of [
		printed(() => printRoutes(open)),
		printed(() => showRoute(open, 'open.show')),
	]) {
		expect(output).toContain('any row, no policy');
		expect(output).not.toContain('record policy');
	}

	expect(JSON.parse(printed(() => printRoutes(open, { json: true })))).toMatchObject([
		{ open: true },
	]);
});

test.each<[string, Parameters<typeof record>[0], string]>([
	['anyone', { csrf: true }, 'public'],
	['a guest route', { auth: 'guest' }, 'public'],
	['any account', { auth: 'account', audience: 'account' }, 'account'],
	['a member', { auth: 'required' }, 'member'],
	['administrators', { auth: 'required', admin: true }, 'administrators'],
	['SCIM', { audience: 'scim' }, 'SCIM token'],
	['an open account route', { audience: 'identity' }, 'public'],
	['a signed-in account route', { audience: 'identity', auth: 'verified' }, 'account'],
	['a signed URL', { signed: [] }, 'signed URL'],
	[
		'an ability and a policy',
		{ auth: 'verified', ability: 'a', policy: { resource: 'tasks', action: 'viewAny' } },
		'member, ability a, policy tasks.viewAny',
	],
	['registration', { auth: 'guest', throttle: 'register' }, 'public, register'],
])('route:list says who may call: %s', (_case, rules, words) => {
	const table = printed(() => printRoutes([{ method: 'GET', path: '/a', record: record(rules) }]));

	expect(table.split('\n')[1]).toBe(`  GET     /a    -     -       ${words}`);
});

test.each<[string, Parameters<typeof record>[0], string]>([
	['nothing', { csrf: true }, 'public'],
	['a guest route', { auth: 'guest', csrf: true }, 'guests only'],
	[
		'a signed-in member',
		{ auth: 'required', csrf: true, tokens: 'identity', admin: true, passwordConfirm: true },
		'access tokens without a named ability, signed in, recent password confirmation, administrators',
	],
	[
		'abilities and a policy',
		{
			auth: 'required',
			csrf: true,
			tokens: 'admit',
			ability: 'a',
			tokenAbility: 'b',
			policy: { resource: 'tasks', action: 'viewAny' },
			throttle: 'api',
		},
		'signed in, ability a, token ability b, policy tasks.viewAny, throttle api',
	],
	[
		'a signed write without CSRF',
		{ signed: [], throttle: 'register' },
		'no CSRF check, signed URL, register',
	],
	['a SCIM route', { audience: 'scim', csrf: true }, 'SCIM token'],
	['an identity route', { audience: 'identity', csrf: true }, 'identity credential'],
])('the access rules of %s are listed in words', (_case, rules, words) => {
	const listed: readonly RegisteredRoute[] = [
		{
			method: 'GET',
			path: '/a',
			record: record({ ...rules, declared: { name: 'a', action: 'function' } }),
		},
	];

	expect(printed(() => showRoute(listed, 'a'))).toEndWith(`Access: ${words}`);
});
