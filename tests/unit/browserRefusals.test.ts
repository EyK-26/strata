import { describe, expect, test } from 'bun:test';

import { buildModuleRoutes } from '#bootstrap/buildModuleRoutes';
import { defineRoutes, get, post } from '#bootstrap/routes';
import { createInProcessHandler, createWebServer } from '#bootstrap/web/server';
import { authenticatedAuth } from '#core/auth/authOutcome';
import { PolicyGate } from '#core/auth/policy';
import { CORE_ABILITY_CHECKER_TOKEN, CORE_POLICY_GATE_TOKEN } from '#core/contracts/serviceTokens';
import { ForbiddenError } from '#core/errors/http';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { rule, validateObject } from '#core/validation/rules';
import { ViewRenderer } from '#core/view/index';
import { CORE_VIEW_RENDERER_TOKEN } from '#core/view/tokens';

import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies, defaultTestTenant } from './testHelpers';

const ORIGIN = 'https://example.test';

const ok = () => new Response('ok');

const no = () => false;

const web = defineRoutes({
	admin: get('/admin', ok, { admin: true }),
	policy: get('/policy', ok, { policy: { resource: 'things', action: 'viewAny' } }),
	ability: get('/ability', ok, { ability: 'things:list' }),
	save: post('/save', ok),
	limited: post('/limited', ok, { throttle: 'login' }),
	input: get('/input', () => validateObject({}, { name: [rule.required()] })),
	shown: get('/shown/:id', ok),
});

const api = defineRoutes({ admin: get('/admin', ok, { admin: true }) });

function application() {
	const container = new ServiceContainer();

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		flash: flashSessionOptionsFromEnvironment(process.env),
		features: {
			emailVerificationRequired: false,
			viewsEnabled: true,
			publicReadsEnabled: false,
			etagEnabled: true,
		},
		metadata: () => ({
			authenticate: async () =>
				authenticatedAuth(
					{ id: 7, role: 'member', authVersion: 0, isActive: true, abilities: [] },
					'session',
				),
			memberships: async () => [],
			workspaceAbilities: () => [],
			tenant: async () => defaultTestTenant,
		}),
	});

	container.set(
		CORE_POLICY_GATE_TOKEN,
		new PolicyGate({
			things: { viewAny: no, view: no, create: no, update: no, delete: no },
		}),
	);
	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => {
			throw new ForbiddenError('Missing ability.');
		},
		tokenCan: () => false,
	});
	container.set(
		CORE_VIEW_RENDERER_TOKEN,
		new ViewRenderer({ render: async () => '<p>unused</p>' }),
	);

	return buildModuleRoutes(dependencies, {
		surfaces: ['api', 'web'],
		modules: [{ name: 'application', routes: api, webRoutes: web }],
	});
}

const environment = { FRONTEND_MODE: 'react', MAX_REQUEST_BODY_BYTES: '64' };

const form = { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN };

const issued = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

const csrf = { token: issued.token, cookie: issued.cookie.split(';')[0] ?? '' };

interface Refusal {
	readonly path: string;
	readonly status: number;
	readonly init?: RequestInit;
	/** Requests made first, to use up a limit. */
	readonly before?: number;
	readonly send?: (request: Request) => Promise<Response>;
}

const inProcess = () => createInProcessHandler({ routes: application(), environment });

const elsewhere = (request: Request) =>
	createInProcessHandler({
		routes: application(),
		environment: { ...environment, CSRF_TARGET_ORIGIN: 'https://shop.example' },
	})(request);

async function underMaintenance(request: Request): Promise<Response> {
	const server = createWebServer({
		port: 0,
		routes: application(),
		env: environment,
		maintenance: { retryAfter: 30 },
	});

	try {
		const url = new URL(new URL(request.url).pathname, server.url);

		const response = await fetch(url, { headers: request.headers });

		return new Response(await response.text(), response);
	} finally {
		await server.stop(true);
	}
}

const refusals: ReadonlyArray<readonly [string, Refusal]> = [
	['admin only', { path: '/admin', status: 403 }],
	['a route policy', { path: '/policy', status: 403 }],
	['a token ability', { path: '/ability', status: 403 }],
	['a missing CSRF token', { path: '/save', status: 403, init: { method: 'POST', headers: form } }],
	[
		'a rate limit',
		{
			path: '/limited',
			status: 429,
			before: 100,
			init: {
				method: 'POST',
				headers: { ...form, cookie: csrf.cookie, 'x-csrf-token': csrf.token },
				body: 'email=a@b.co',
			},
		},
	],
	[
		'a body too large',
		{
			path: '/save',
			status: 413,
			init: { method: 'POST', headers: form, body: `name=${'x'.repeat(100)}` },
		},
	],
	['bad input', { path: '/input', status: 422 }],
	['a path that does not decode', { path: '/shown/%E0%A4%A', status: 400 }],
	['no such page', { path: '/nowhere', status: 404 }],
	['a method the path does not take', { path: '/admin', status: 405, init: { method: 'DELETE' } }],
	[
		'a host the application does not answer to',
		{ path: '/save', status: 403, send: elsewhere, init: { method: 'POST', headers: form } },
	],
	['maintenance', { path: '/admin', status: 503, send: underMaintenance }],
];

describe('a refusal made before the page handler', () => {
	test.each(refusals)('%s: a browser gets the error page', async (_name, refusal) => {
		const send = refusal.send ?? inProcess();

		const ask = (accept: string) => {
			const headers = new Headers(refusal.init?.headers);

			headers.set('accept', accept);

			return send(new Request(`${ORIGIN}${refusal.path}`, { ...refusal.init, headers }));
		};

		for (let i = 0; i < (refusal.before ?? 0); i += 1) {
			await ask('text/html');
		}

		const page = await ask('text/html,application/xhtml+xml');

		expect([page.status, page.headers.get('content-type')?.split(';')[0]]).toEqual([
			refusal.status,
			'text/html',
		]);

		const json = await ask('application/json');

		expect([json.status, json.headers.get('content-type')?.split(';')[0]]).toEqual([
			refusal.status,
			'application/json',
		]);
	});

	test('an API path answers JSON whatever the request accepts', async () => {
		const response = await inProcess()(
			new Request(`${ORIGIN}/api/v1/admin`, { headers: { accept: 'text/html' } }),
		);

		expect(response.status).toBe(403);
		expect(response.headers.get('content-type')).toContain('application/json');
	});
});
