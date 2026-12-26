/** `redirect(path, { flash })`: the next page shows the message once. */
import { expect, test } from 'bun:test';

import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import { defineRoutes, get, post, redirect, view } from '@getstrata/bootstrap/routes';
import { createInProcessHandler } from '@getstrata/bootstrap/web/server';
import { absentAuth } from '@getstrata/core/auth/authOutcome';
import {
	createCsrfTokenCookie,
	csrfTokenOptionsFromEnvironment,
} from '@getstrata/core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '@getstrata/core/http/flashSession';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { ViewRenderer } from '@getstrata/core/view';
import { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view/tokens';

import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies, defaultTestTenant } from './testHelpers';

const flash = flashSessionOptionsFromEnvironment(process.env);

function TasksPage(_props: object) {
	return null;
}

const web = defineRoutes({
	tasks: get('/tasks', () => view(TasksPage, {})),
	create: post('/tasks', () => redirect('/tasks', { flash: 'Task created.' })),
	refuse: post('/refuse', () =>
		redirect('/tasks', { flash: { level: 'error', message: 'Not now.' }, status: 302 }),
	),
	plain: post('/plain', () => redirect('/tasks', 302)),
});

const api = defineRoutes({
	move: post('/move', () => redirect('/tasks')),
	say: post('/say', () => redirect('/tasks', { flash: 'Unseen.' })),
});

function application() {
	const container = new ServiceContainer();

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		features: {
			emailVerificationRequired: false,
			viewsEnabled: true,
			publicReadsEnabled: false,
			etagEnabled: true,
		},
		flash,
		metadata: () => ({
			authenticate: async () => absentAuth,
			memberships: async () => [],
			workspaceAbilities: () => [],
			tenant: async () => defaultTestTenant,
		}),
	});

	// The page reports the message its layout would be given.
	container.set(
		CORE_VIEW_RENDERER_TOKEN,
		new ViewRenderer({
			render: async () => JSON.stringify(currentRequestMeta().flash ?? null),
		}),
	);

	const handle = createInProcessHandler({
		routes: buildModuleRoutes(dependencies, {
			surfaces: ['api', 'web'],
			modules: [{ name: 'application', routes: api, webRoutes: web }],
		}),
		environment: { FRONTEND_MODE: 'react' },
	});

	const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

	const csrf = cookie.split(';')[0] as string;

	const send = (method: string, path: string, held?: string) =>
		handle(
			new Request(`https://example.test${path}`, {
				method,
				headers: {
					cookie: [csrf, held].filter(Boolean).join('; '),
					origin: 'https://example.test',
					accept: 'text/html',
					'x-csrf-token': decodeURIComponent(csrf.split('=')[1] ?? ''),
				},
				...(method === 'POST' ? { body: new URLSearchParams({ _token: token }) } : {}),
			}),
		);

	const flashCookie = (response: Response) =>
		response.headers.getSetCookie().filter((value) => value.startsWith(`${flash.cookieName}=`));

	return { send, flashCookie };
}

test('the message of a redirect is shown by the next page and gone from the one after', async () => {
	const { send, flashCookie } = application();

	const created = await send('POST', '/tasks');

	expect([created.status, created.headers.get('location')]).toEqual([303, '/tasks']);

	const [set] = flashCookie(created);

	const next = await send('GET', '/tasks', set?.split(';')[0]);

	expect(await next.text()).toContain('{"level":"success","message":"Task created."}');
	expect(flashCookie(next)).toEqual([expect.stringContaining('Max-Age=0')]);

	const after = await send('GET', '/tasks');

	expect(await after.text()).toContain('null');
	expect(flashCookie(after)).toEqual([]);
});

test('a level and status are kept, and a new message survives the one being consumed', async () => {
	const { send, flashCookie } = application();

	const [held] = flashCookie(await send('POST', '/tasks'));

	const refused = await send('POST', '/refuse', held?.split(';')[0]);

	expect(refused.status).toBe(302);
	// Only the new cookie is set: clearing the old one would clear it too.
	expect(flashCookie(refused)).toHaveLength(1);

	const next = await send('GET', '/tasks', flashCookie(refused)[0]?.split(';')[0]);

	expect(await next.text()).toContain('{"level":"error","message":"Not now."}');

	const plain = await send('POST', '/plain');

	expect([plain.status, flashCookie(plain)]).toEqual([302, []]);
});

test('a JSON route redirects as before and cannot flash', async () => {
	const { send, flashCookie } = application();

	const moved = await send('POST', '/api/v1/move');

	expect([moved.status, flashCookie(moved)]).toEqual([303, []]);
	expect((await send('POST', '/api/v1/say')).status).toBe(500);
});
