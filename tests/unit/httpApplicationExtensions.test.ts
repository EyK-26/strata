import { expect, test } from 'bun:test';

import { CORE_POLICY_GATE_TOKEN } from '#bootstrap/config';
import type {
	ApplicationHttpExtensions,
	RecordPolicyContext,
} from '#bootstrap/persistenceContracts';
import type { AuthUser } from '#core/auth/authContext';
import { absentAuth, authenticatedAuth, invalidAuth } from '#core/auth/guard';
import { Policy, PolicyGate } from '#core/auth/policy';
import type { SelectedSession } from '#core/contracts/persistence';
import { ForbiddenError, ValidationError } from '#core/errors/http';
import type { RouteRequest } from '#core/http/route';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { enterTransport } from '../helpers/enterTransport';
import { inProcess } from '../helpers/openServer';
import { byId, byKey } from '../helpers/recordFinders';

import { createMockDependencies } from './testHelpers';

const principal = { id: 7, isActive: true, authVersion: 0 };

const renderError: NonNullable<ApplicationHttpExtensions['renderError']> = (error, request) => ({
	status: error.status,
	path: new URL(request.url).pathname,
	message: error.message,
	issues: error.details,
});

function fixture(
	policies: Record<string, Policy> = {},
	extensions: ApplicationHttpExtensions = {},
) {
	const events: string[] = [];

	const container = new ServiceContainer();

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate(policies));
	const kernel = createHttpKernel(
		createMockDependencies(container, undefined, undefined, undefined, {
			extensions,
			metadata: () => ({
				async authenticate(request) {
					events.push('authenticate');
					const credential = request.headers.get('authorization');

					return credential === 'Token valid'
						? authenticatedAuth(principal, 'basic')
						: credential === null
							? absentAuth
							: invalidAuth('basic');
				},
				memberships: async () => [],
				workspaceAbilities: () => [],
				workspace: async () => ({ id: 1, slug: 'fixture' }),
			}),
		}),
	);

	return { kernel, events };
}

test('the declared hook precedes authentication and framework JSON errors retain status and headers', async () => {
	const calls: string[] = [];

	const { events, kernel } = fixture(
		{},
		{
			beforeAuthentication({ headers, method }) {
				calls.push(method);
				expect(events.length).toBe(calls.length - 1);

				if (headers.has('x-blocked')) {
					throw new ForbiddenError('Request paused.');
				}
			},
			renderError,
		},
	);

	const routes = {
		'/items': {
			GET: kernel.route(() => Response.json({ ok: true }), { auth: 'required' }),
			POST: kernel.route(
				() => {
					throw new ValidationError('Invalid item', { name: ['Required'] });
				},
				{
					auth: 'required',
					csrf: 'exempt',
				},
			),
		},
	};

	const handle = inProcess({
		routes,
		env: { FRONTEND_MODE: 'api' },
		renderJsonError: renderError,
	});

	for (const auth of [undefined, 'Token invalid']) {
		const response = await handle(
			new Request('https://example.test/items', {
				headers: auth ? { authorization: auth } : undefined,
			}),
		);

		expect(response.status).toBe(401);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.has('x-request-id')).toBe(true);
		expect(await response.json()).toMatchObject({ status: 401, path: '/items' });
	}

	const guestWrite = await handle(new Request('https://example.test/items', { method: 'POST' }));

	expect(guestWrite.status).toBe(401);
	const invalid = await handle(
		new Request('https://example.test/items', {
			method: 'POST',
			headers: { authorization: 'Token valid' },
		}),
	);

	expect(invalid.status).toBe(422);
	expect(await invalid.json()).toEqual({
		status: 422,
		path: '/items',
		message: 'Invalid item',
		issues: { name: ['Required'] },
	});
	const blocked = await handle(
		new Request('https://example.test/items', { headers: { 'x-blocked': 'true' } }),
	);

	expect(blocked.status).toBe(403);
	expect(events).toEqual(['authenticate', 'authenticate', 'authenticate', 'authenticate']);
	const missing = await handle(new Request('https://example.test/unregistered'));

	expect(missing.status).toBe(404);
	expect(await missing.json()).toMatchObject({ status: 404, path: '/unregistered' });
	expect(calls).toEqual(['GET', 'GET', 'POST', 'POST', 'GET']);
});

test('a custom record action is awaited with the model and its selected database', async () => {
	let selected: SelectedSession | undefined;

	let handled = 0;

	class TaskPolicy extends Policy {
		static resource = 'tasks';

		async complete(user: AuthUser | null, task: { id: number }, context: RecordPolicyContext) {
			expect(context.database === selected).toBe(true);
			await Promise.resolve();

			return user?.id === 7 && task.id === 1;
		}
	}

	const policies = { tasks: new TaskPolicy() };

	const { kernel } = fixture(policies, { renderError });

	const complete = kernel.bindRecord(
		{
			param: 'id',
			find: byId(async (id, _request, { database }) => {
				selected = database;

				return id < 3 ? { id } : null;
			}),
			authorization: { resource: 'tasks', action: 'complete' },
		},
		(_request: RouteRequest<{ id: string }>, task, ports) => {
			expect(ports.database === selected).toBe(true);
			handled++;

			return Response.json({ id: task.id });
		},
		{ auth: 'required', csrf: 'exempt' },
	);

	const bySku = kernel.bindRecord(
		{
			param: 'sku',
			keyType: 'string',
			find: byKey(async (key, _request, { database }) => {
				selected = database;

				return key === 'blue-001' ? { id: 1 } : key === 'hidden' ? { id: 2 } : null;
			}),
			authorization: { resource: 'tasks', action: 'complete' },
		},
		(_request, task, ports) => {
			expect(ports.database === selected).toBe(true);

			return Response.json(task);
		},
		{ auth: 'required' },
	);

	const read = inProcess({
		routes: { '/stock/:sku': { GET: bySku } },
		env: { FRONTEND_MODE: 'api' },
	});

	for (const [sku, status] of [
		['blue-001', 200],
		['hidden', 404],
		['missing', 404],
	] as const) {
		const response = await read(
			new Request(`https://example.test/stock/${sku}`, {
				headers: { authorization: 'Token valid' },
			}),
		);

		expect(response.status).toBe(status);
	}

	const handle = inProcess({
		routes: { '/tasks/:id/complete': { POST: complete } },
		env: { FRONTEND_MODE: 'api' },
	});

	for (const [id, status] of [
		[1, 200],
		[2, 404],
		[3, 404],
	] as const) {
		const response = await handle(
			new Request(`https://example.test/tasks/${id}/complete`, {
				method: 'POST',
				headers: { authorization: 'Token valid' },
			}),
		);

		expect(response.status).toBe(status);

		if (status !== 200) {
			expect(await response.json()).toMatchObject({ status });
		}
	}

	expect(handled).toBe(1);
});

test('a failing JSON renderer preserves the status and the standard refusal', async () => {
	const { kernel } = fixture(
		{},
		{
			renderError: () => {
				throw new Error('render failed');
			},
		},
	);

	const route = enterTransport(
		kernel.route(() => {
			throw new ValidationError('Invalid item', { name: ['Required'] });
		}),
	);

	const response = await route(new Request('https://example.test/items'));

	expect(response.status).toBe(422);
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(await response.json()).toEqual({
		code: 'validation_failed',
		error: 'Invalid item',
		details: { name: ['Required'] },
	});
});
