/** `redirect(path, { flash })`: the next page shows the message once. */
import { expect, test } from 'bun:test';

import { createLayoutData } from '#bootstrap/layoutData';
import { defineRoutes, get, post, redirect, view } from '#bootstrap/routes';
import { absentAuth } from '#core/auth/authOutcome';
import { Policy, PolicyGate } from '#core/auth/policy';
import { CORE_POLICY_GATE_TOKEN } from '#core/contracts/serviceTokens';
import { NotFoundError } from '#core/errors/http';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { CORE_VIEW_RENDERER_TOKEN, CORE_WEB_ERROR_VIEW_TOKEN } from '#core/view/tokens';
import { createWebErrorView } from '#core/view/webErrorView';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { pageResponses } from '../../src/bootstrap/viewProvider';
import { ServiceContainer } from '../../src/core/contracts/container';
import { moduleRoutes } from '../helpers/compileRoutes';
import { inProcess } from '../helpers/openServer';

import { createMockDependencies, defaultTestWorkspace } from './testHelpers';

const flash = flashSessionOptionsFromEnvironment(process.env);

/** Nobody may do anything. */
class TaskPolicy extends Policy<unknown> {}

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
	gone: get('/gone', () => {
		throw new NotFoundError();
	}),
	closed: get('/closed', () => new Response('open'), {
		policy: { resource: 'tasks', action: 'viewAny' },
	}),
	slow: get(
		'/slow',
		({ request }) =>
			new Promise<Response>((_, reject) => {
				request.signal.addEventListener('abort', () => reject(request.signal.reason));
			}),
		{ request: { deadlineMs: 20 } },
	),
});

const api = defineRoutes({
	move: post('/move', () => redirect('/tasks')),
	say: post('/say', () => redirect('/tasks', { flash: 'Unseen.' })),
});

/** What the error page of the application shows: the message its layout is given. */
type ErrorPage = (flash: unknown) => string | undefined;

function application(errorPage: ErrorPage = JSON.stringify) {
	const container = new ServiceContainer();

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		features: {
			emailVerificationRequired: false,
			viewsEnabled: true,
			etagEnabled: true,
		},
		flash,
		metadata: () => ({
			authenticate: async () => absentAuth,
			memberships: async () => [],
			workspaceAbilities: () => [],
			workspace: async () => defaultTestWorkspace,
		}),
	});

	// The page reports the message its layout would be given.
	container.set(
		CORE_VIEW_RENDERER_TOKEN,
		pageResponses(async () => JSON.stringify(currentRequestMeta().flash ?? null)),
	);

	const layout = createLayoutData(
		{ csrf: csrfTokenOptionsFromEnvironment(process.env), flash },
		{},
	);

	container.set(
		CORE_WEB_ERROR_VIEW_TOKEN,
		createWebErrorView(({ request }) => errorPage(layout(request).flash)),
	);

	const gate = new PolicyGate();

	gate.register('tasks', new TaskPolicy());
	container.set(CORE_POLICY_GATE_TOKEN, gate);

	const kernel = createHttpKernel(dependencies);

	const handle = inProcess({
		respond: (request, work) => kernel.respond(request, work),
		missingPage: (request) => kernel.missingPage(request),
		routes: moduleRoutes(dependencies, {
			surfaces: ['api', 'web'],
			modules: [{ name: 'application', routes: api, webRoutes: web }],
		}),
		env: { FRONTEND_MODE: 'react' },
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

test.each([
	['a handler that throws', '/gone', 404],
	['a guard that refuses', '/closed', 403],
	['a path without a route', '/nowhere', 404],
])('the error page of %s shows the waiting message once', async (_name, path, status) => {
	const { send, flashCookie } = application();

	const [held] = flashCookie(await send('POST', '/tasks'));

	const page = await send('GET', path, held?.split(';')[0]);

	expect(page.status).toBe(status);
	expect(await page.text()).toBe('{"level":"success","message":"Task created."}');
	expect(flashCookie(page)).toEqual([expect.stringContaining('Max-Age=0')]);

	const plain = await send('GET', path);

	expect([await plain.text(), flashCookie(plain)]).toEqual(['null', []]);
});

test.each<[string, ErrorPage]>([
	['is missing', () => undefined],
	[
		'throws',
		() => {
			throw new Error('broken page');
		},
	],
])('an error page that %s leaves the waiting message for the next one', async (_name, page) => {
	const { send, flashCookie } = application(page);

	const [held] = flashCookie(await send('POST', '/tasks'));

	for (const [path, status, title] of [
		['/closed', 403, 'Forbidden'],
		['/nowhere', 404, 'Not Found'],
	] as const) {
		const refused = await send('GET', path, held?.split(';')[0]);

		expect(await refused.text()).toContain(`<title>${title}</title>`);
		expect([refused.status, flashCookie(refused)]).toEqual([status, []]);
	}
});

test('a page that runs out of time leaves the waiting message for the next one', async () => {
	const { send, flashCookie } = application();

	const [held] = flashCookie(await send('POST', '/tasks'));

	const late = await send('GET', '/slow', held?.split(';')[0]);

	expect([late.status, flashCookie(late)]).toEqual([504, []]);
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
