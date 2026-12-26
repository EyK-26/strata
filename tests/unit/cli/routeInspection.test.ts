import { expect, test } from 'bun:test';

import { printRoutes, showRoute } from '#cli/openapi';
import type { RegisteredRoute } from '#core/openapi/registeredRoute';

import { captureConsole } from './helpers';

const update: Omit<RegisteredRoute, 'method'> = {
	path: '/api/v1/tasks/:id',
	middleware: [
		'global',
		'api',
		'csrf',
		'token:denied',
		'authenticated',
		'verified',
		'token-ability:tasks:update',
		'throttle:writes',
		'tenant-audit',
	],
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
};

const routes: readonly RegisteredRoute[] = [
	{ ...update, method: 'PUT' },
	{ ...update, method: 'PATCH' },
	{
		method: 'GET',
		path: '/health',
		middleware: ['global'],
		openApi: { operationId: 'health' },
		declared: { name: 'health', action: 'function', input: { class: 'Nothing' } },
	},
	{ method: 'HEAD', path: '/health', implicitHead: true, middleware: ['global'] },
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
	const table = printed(() => printRoutes(routes, ['--name=tasks']));

	expect(table.split('\n')[0]).toMatch(/method\s+path\s+name\s+action\s+access/);
	expect(table).toContain('tasks.update  TaskController.update');
	expect(table).toContain(
		'verified email, token ability tasks:update, throttle writes, tenant-audit, record policy update',
	);
	expect(table).not.toContain('signed in');
	expect(table).not.toContain('/health');
	expect(printed(() => printRoutes(routes, ['--path', 'health']))).toMatch(
		/HEAD\s+\/health\s+-\s+-\s+public/,
	);
	expect(printed(() => printRoutes(routes, ['--name', 'absent']))).toBe('No routes registered.');
	expect(JSON.parse(printed(() => printRoutes(routes, ['--name=health', '--json'])))).toEqual([
		{ method: 'GET', path: '/health', name: 'health', action: 'function', middleware: ['global'] },
	]);
});

test('route:show prints one route with its access rules, input, output and source', () => {
	const shown = printed(() => showRoute(routes, ['tasks.update']));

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
		'OpenAPI operation: PUT /api/v1/tasks/:id',
	]) {
		expect(shown).toContain(line);
	}

	expect(shown).toMatch(/title\s+string\s+required, minLength 1/);
	expect(shown).toMatch(/note\s+string or null/);
	expect(shown).toMatch(/extra\s+any/);

	const health = printed(() => showRoute(routes, ['health']));

	expect(health).toContain('Access: public');
	expect(health).toContain('OpenAPI operation: health');
	expect(health).not.toContain('fields');
	expect(health).not.toContain('Declared at');
});

test('route:show refuses a missing or unknown name', () => {
	expect(() => showRoute(routes, [])).toThrow('No route has that name');
	expect(() => showRoute(routes, ['nope'])).toThrow('No route has that name');
});

test('a route that any visitor reads a record from says so in every listing', () => {
	const open: readonly RegisteredRoute[] = [
		{
			method: 'GET',
			path: '/open/:id',
			middleware: ['global'],
			model: { parameter: 'id', action: 'view', open: true, etagEnabled: true },
			declared: { name: 'open.show', action: 'function' },
		},
	];

	for (const output of [
		printed(() => printRoutes(open, [])),
		printed(() => showRoute(open, ['open.show'])),
	]) {
		expect(output).toContain('any row, no policy');
		expect(output).not.toContain('record policy');
	}

	expect(JSON.parse(printed(() => printRoutes(open, ['--json'])))).toMatchObject([{ open: true }]);
});

test('a route that admits any account is not described as one that asks to be a member', () => {
	const table = printed(() =>
		printRoutes(
			[{ method: 'GET', path: '/a', middleware: ['global', 'authenticated', 'account'] }],
			[],
		),
	);

	expect(table).toContain('any account');
	expect(table).not.toContain('signed in');
});
