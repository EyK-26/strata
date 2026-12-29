import { describe, expect, test } from 'bun:test';

import { createHttpKernel } from '#bootstrap/httpKernel';
import { getRouteInventory } from '#bootstrap/routeCompiler';
import { defineRoutes, get, group, post } from '#bootstrap/routes';
import { absentAuth } from '#core/auth/guard';
import { PolicyGate } from '#core/auth/policy';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_POLICY_GATE_TOKEN,
} from '#core/contracts/serviceTokens';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { type ThrottleStore, validateThrottles } from '#core/http/throttleMiddleware';
/**
 * What a declared route decides about a request, from its declaration to the answer the server
 * gives: who is admitted, what it counts, and what the compiled map holds.
 */

import { APPLICATION_SETTINGS, CORE_HTTP_THROTTLE_STORE_TOKEN } from '../../src/bootstrap/config';
import type { AppModule } from '../../src/bootstrap/contracts';
import { resolveHttpResponsePolicy } from '../../src/bootstrap/httpResponsePolicy';
import { compileRoutes } from '../../src/bootstrap/routeCompiler';
import { ServiceContainer } from '../../src/core/contracts/container';
import { moduleRoutes } from '../helpers/compileRoutes';
import { enterTransport } from '../helpers/enterTransport';
import { inProcess } from '../helpers/openServer';
import { runtimeSettings } from '../helpers/runtimeSettings';
import { sharedThrottles } from '../helpers/sharedThrottles';

import { createMockDependencies } from './testHelpers';

const environment = { APP_ENV: 'testing', RATE_LIMIT_PER_MINUTE: '3' };

const user = {
	id: 7,
	role: 'member',
	isActive: true,
	authVersion: 1,
	emailVerifiedAt: '2026-01-01T00:00:00.000Z',
};

interface Limits {
	readonly registration?: { maxAttempts: number; decaySeconds: number };
	readonly maxBuckets?: number;
	readonly store?: ThrottleStore;
	/** Every ability the route checks asked for. */
	readonly asked?: string[];
}

/** A signed-in visitor by header: a browser session, or a token with the abilities listed. */
function signedIn(request: Request) {
	const token = request.headers.get('x-token');

	if (request.headers.get('cookie')?.includes('sid=expired')) {
		return { status: 'invalid' as const, credentialSource: 'session' as const, user: null };
	}

	if (request.headers.get('authorization') === 'Bearer stale') {
		return { status: 'invalid' as const, credentialSource: 'bearer' as const, user: null };
	}

	if (token !== null) {
		return {
			status: 'authenticated' as const,
			credentialSource: 'bearer' as const,
			user: { ...user, tokenId: 1, tokenScoped: true, abilities: token.split(',') },
		};
	}

	return request.headers.has('x-session')
		? { status: 'authenticated' as const, credentialSource: 'session' as const, user }
		: absentAuth;
}

function setUp(phases: string[], { registration, maxBuckets, store, asked }: Limits = {}) {
	const container = new ServiceContainer();

	if (store) {
		container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, sharedThrottles(store));
	}

	const settings = runtimeSettings();

	settings.redisUrl = '';
	container.set(APPLICATION_SETTINGS, settings);
	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({}));
	container.set(
		CORE_HTTP_THROTTLES_TOKEN,
		validateThrottles({
			wide: { maxAttempts: 5, decaySeconds: 60 },
			tight: { maxAttempts: 1, decaySeconds: 60 },
		}),
	);
	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: (_user: unknown, ability: string) => {
			asked?.push(ability);
		},
		tokenCan: () => true,
	});

	const real = createMockDependencies(new ServiceContainer()).invoke;

	const invoke: PersistenceInvocation = (envelope, work) => {
		phases.push(String(envelope.metadata?.phase));

		return real(envelope, work);
	};

	return createMockDependencies(container, undefined, undefined, invoke, {
		metadata: () => ({
			authenticate: async (request) => signedIn(request),
			memberships: async () => [],
			workspaceAbilities: () => [],
			workspace: async () => null,
		}),
		responsePolicy: {
			...resolveHttpResponsePolicy(environment),
			...(registration ? { registerRateLimit: registration } : {}),
			...(maxBuckets ? { memoryThrottle: { maxBuckets } } : {}),
		},
		invalidSessionCookie: { name: 'sid', expiredHeader: 'sid=; Max-Age=0' },
		intendedUrl: { cookieName: 'intended', ttlSeconds: 60, production: false },
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
	});
}

function build(modules: readonly AppModule[], phases: string[] = []) {
	return moduleRoutes(setUp(phases), { modules, surfaces: ['api', 'web'] });
}

function serve(modules: readonly AppModule[], phases: string[] = []) {
	const handler = inProcess({ routes: build(modules, phases), env: environment });

	return (path: string, init?: RequestInit) => handler(new Request(`http://app.test${path}`, init));
}

const application = (module: Omit<AppModule, 'name'>): AppModule => ({
	name: 'application',
	...module,
});

const reply = () => ({ ok: true });

const statuses = async (send: () => Promise<Response>, count: number) => {
	const seen: number[] = [];

	for (let index = 0; index < count; index += 1) {
		seen.push((await send()).status);
	}

	return seen;
};

describe('who a declared route admits', () => {
	const routes = defineRoutes({
		open: get('/open', (context) => ({ user: context.visitor?.id ?? null })),
		required: get('/required', reply, { auth: 'required' }),
		account: get('/account', reply, { auth: 'account' }),
		scoped: get('/scoped', reply, { auth: 'required', tokenAbility: 'reports:read' }),
		identity: get('/identity', reply, { auth: 'required', token: 'identity' }),
		grouped: group({ auth: 'required' }, { show: get('/grouped', reply) }),
		guest: get('/guest', reply, { auth: 'guest', home: '/dashboard' }),
		write: post('/write', reply),
		hook: post('/hook', reply, { csrf: 'exempt', verifiedWorkspace: async () => 1 }),
	});

	const web = defineRoutes({
		form: post('/form', () => new Response('ok')),
		exempt: post('/exempt', () => new Response('ok'), { csrf: 'exempt' }),
	});

	const sender = () => serve([application({ routes, webRoutes: web })]);

	const token = { headers: { 'x-token': 'reports:read' } };

	const session = { headers: { 'x-session': '1' } };

	test('a route that decides who is calling refuses a token it does not admit', async () => {
		const send = sender();

		for (const path of ['/required', '/account', '/grouped']) {
			expect((await send(`/api/v1${path}`, token)).status).toBe(403);
			expect((await send(`/api/v1${path}`, session)).status).toBe(200);
		}

		expect((await send('/api/v1/scoped', token)).status).toBe(200);
		expect((await send('/api/v1/identity', token)).status).toBe(200);
		expect(await (await send('/api/v1/open', token)).json()).toEqual({ user: null });
	});

	test('a signed-in visitor of a guest route is sent home', async () => {
		const send = sender();

		const response = await send('/api/v1/guest', session);

		expect([response.status, response.headers.get('location')]).toEqual([302, '/dashboard']);
		expect((await send('/api/v1/guest')).status).toBe(200);
	});

	test('a write needs a CSRF token unless the route is exempt', async () => {
		const send = sender();

		const form = { method: 'POST', headers: { cookie: 'x=1', origin: 'http://app.test' } };

		expect((await send('/form', form)).status).toBe(403);
		expect((await send('/exempt', form)).status).toBe(200);
		expect((await send('/api/v1/hook', form)).status).toBe(200);
	});
});

describe('the one limit of a route', () => {
	const modules = [
		application({
			routes: defineRoutes({
				plain: get('/plain', reply),
				wide: get('/wide', reply, { throttle: 'wide' }),
				tight: get('/tight', reply, { throttle: 'tight' }),
			}),
			webRoutes: defineRoutes({ page: get('/page', () => new Response('ok')) }),
		}),
	];

	test('an API route counts against the general limit', async () => {
		const send = serve(modules);

		expect(await statuses(() => send('/api/v1/plain'), 4)).toEqual([200, 200, 200, 429]);
	});

	test('a limit of its own replaces the general one, above it and below it', async () => {
		const send = serve(modules);

		expect(await statuses(() => send('/api/v1/wide'), 6)).toEqual([200, 200, 200, 200, 200, 429]);
		expect(await statuses(() => send('/api/v1/tight'), 2)).toEqual([200, 429]);
		expect(await statuses(() => send('/page'), 5)).toEqual([200, 200, 200, 200, 200]);

		expect(
			getRouteInventory(build(modules)).find((route) => route.path === '/api/v1/wide')?.record
				?.throttle,
		).toBe('wide');
	});

	test('the refusal page of a route runs as an identity operation, without the route checks', async () => {
		const phases: string[] = [];

		const ran: string[] = [];

		const asked: string[] = [];

		const dependencies = setUp(phases, {
			registration: { maxAttempts: 1, decaySeconds: 60 },
			asked,
		});

		const kernel = createHttpKernel(dependencies);

		const route = enterTransport(
			kernel.route(() => new Response('done'), {
				surface: 'web',
				throttle: 'register',
				identity: true,
				auth: 'required',
				ability: 'reports:read',
				onThrottled: () => new Response('slow down', { status: 429 }),
				middleware: [
					async (_request, next) => {
						ran.push('middleware');

						return await next();
					},
				],
			}),
		);

		const visit = () =>
			route(new Request('http://app.test/register', { headers: { 'x-session': '1' } }));

		expect(await (await visit()).text()).toBe('done');
		expect(asked).toEqual(['reports:read']);
		phases.length = 0;
		ran.length = 0;
		asked.length = 0;

		const refused = await visit();

		expect([refused.status, await refused.text()]).toEqual([429, 'slow down']);
		expect(phases).toEqual(['metadata', 'identity-operation']);
		expect(ran).toEqual([]);
		expect(asked).toEqual([]);
	});

	test('a browser is answered 503, not the refusal page, when the store cannot decide', async () => {
		const kernel = createHttpKernel(
			setUp([], {
				store: { attempt: async () => 'unavailable' as const, dispose: () => undefined },
			}),
		);

		const route = enterTransport(
			kernel.route(() => new Response('done'), {
				surface: 'web',
				identity: true,
				throttle: 'register',
				onThrottled: () => new Response('slow down', { status: 429 }),
			}),
		);

		const response = await route(new Request('http://app.test/register'));

		expect(response.status).toBe(503);
		expect(await response.text()).not.toContain('slow down');
	});

	test('only an identity route takes a refusal page', () => {
		const kernel = createHttpKernel(setUp([]));

		const page = () => new Response('page');

		expect(() => kernel.route(page, { onThrottled: page })).toThrow(
			'A route with onThrottled must be an identity route.',
		);
	});

	const required = { auth: 'required' } as const;

	const forms = application({
		routes: defineRoutes({
			general: post('/general', reply, required),
			named: post('/named', reply, { ...required, throttle: 'tight' }),
		}),
		webRoutes: defineRoutes({
			page: post('/page', () => new Response('ok'), { ...required, throttle: 'tight' }),
		}),
	});

	const kinds = [
		['the API limit', '/api/v1/general', 3, 401],
		['a named limit of an API route', '/api/v1/named', 1, 401],
		['a named limit of a web route', '/page', 1, 302],
	] as const;

	test.each(kinds)(
		'%s: refused form posts leave the allowance, refused sign-ins use it',
		async (_kind, path, allowance, signInRefusal) => {
			const send = serve([forms]);

			const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

			const headers = { cookie: cookie.split(';')[0] as string, origin: 'http://app.test' };

			const withoutToken = () => send(path, { method: 'POST', headers });

			expect(await statuses(withoutToken, 5)).toEqual([403, 403, 403, 403, 403]);

			const signedOut = () =>
				send(path, { method: 'POST', headers: { ...headers, 'x-csrf-token': token } });

			expect(await statuses(signedOut, allowance + 1)).toEqual([
				...Array<number>(allowance).fill(signInRefusal),
				429,
			]);
		},
	);

	test('a token that is not accepted is refused as one, and uses the allowance', async () => {
		const send = serve([forms]);

		const stale = () =>
			send('/api/v1/named', { method: 'POST', headers: { authorization: 'Bearer stale' } });

		expect(await statuses(stale, 2)).toEqual([401, 429]);
	});

	test('an ended session is reported ahead of a missing form token, and only a valid one uses the allowance', async () => {
		let written = 0;

		const send = serve([
			forms,
			{
				name: 'open',
				routes: defineRoutes({
					note: post('/note', () => {
						written += 1;

						return reply();
					}),
				}),
			},
		]);

		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		const form = cookie.split(';')[0] as string;

		const write = (path: string, sent: { session?: boolean; token?: string }) =>
			send(path, {
				method: 'POST',
				headers: {
					origin: 'http://app.test',
					cookie: sent.session ? `sid=expired; ${form}` : form,
					...(sent.token ? { 'x-csrf-token': sent.token } : {}),
				},
			});

		const stale = await write('/api/v1/note', { session: true, token: 'stale' });

		// A write of a signed-in user is not sent again as a guest's: the client learns of it first.
		expect([stale.status, stale.headers.getSetCookie()]).toEqual([401, ['sid=; Max-Age=0']]);
		expect((await write('/api/v1/note', { token: 'stale' })).status).toBe(403);
		expect(written).toBe(0);
		expect((await write('/api/v1/note', { token })).status).toBe(200);
		expect(written).toBe(1);

		const named = (sent: { token?: string }) => write('/api/v1/named', { session: true, ...sent });

		expect(await statuses(() => named({}), 3)).toEqual([401, 401, 401]);
		const signedOut = await named({ token });

		expect([signedOut.status, signedOut.headers.getSetCookie()]).toEqual([
			401,
			['sid=; Max-Age=0'],
		]);
		// The limit says nothing of the session, so the cookie stays for the answer that does.
		const limited = await named({ token });

		expect([limited.status, limited.headers.getSetCookie()]).toEqual([429, []]);
	});

	test('an answer without a decision keeps the cookie of an ended session', async () => {
		const handler = inProcess({
			routes: moduleRoutes(
				setUp([], {
					store: { attempt: async () => 'unavailable' as const, dispose: () => undefined },
				}),
				{ modules: [forms], surfaces: ['api', 'web'] },
			),
			env: environment,
		});

		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		const response = await handler(
			new Request('http://app.test/api/v1/general', {
				method: 'POST',
				headers: {
					origin: 'http://app.test',
					cookie: `sid=expired; ${cookie.split(';')[0]}`,
					'x-csrf-token': token,
				},
			}),
		);

		expect([response.status, response.headers.getSetCookie()]).toEqual([503, []]);
	});

	test('anonymous addresses filling a named limit leave a signed-in caller served', async () => {
		const kernel = createHttpKernel(setUp([], { maxBuckets: 3 }));

		const route = enterTransport(
			kernel.route(() => new Response('ok'), { auth: 'required', throttle: 'wide' }),
		);

		const from = (ipAddress: string, headers: Record<string, string> = {}) =>
			runWithRequestMeta({ ipAddress, userAgent: null }, async () =>
				route(new Request('http://app.test/wide', { headers })),
			);

		for (let host = 1; host <= 5; host += 1) {
			expect((await from(`203.0.113.${host}`)).status).toBe(401);
		}

		expect((await from('198.51.100.1', { 'x-session': '1' })).status).toBe(200);
	});

	test('a request either limit refuses runs only the metadata phase', async () => {
		const phases: string[] = [];

		const send = serve(modules, phases);

		for (const [path, admitted] of [
			['/api/v1/plain', 3],
			['/api/v1/tight', 1],
		] as const) {
			await statuses(() => send(path, { headers: { 'x-session': '1' } }), admitted);
			phases.length = 0;
			expect((await send(path, { headers: { 'x-session': '1' } })).status).toBe(429);
			expect(phases).toEqual(['metadata']);
		}
	});
});

describe('the compiled map', () => {
	const module = (name: string, path: string): AppModule => ({
		name,
		routes: defineRoutes({ one: get(path, reply) }),
	});

	test('a duplicate or ambiguous path is refused and names both declarations', () => {
		expect(() => build([module('alpha', '/same'), module('beta', '/same')])).toThrow(
			/GET \/api\/v1\/same .*alpha.*beta/,
		);
		expect(() => build([module('alpha', '/x/:id'), module('beta', '/x/:slug')])).toThrow(
			/x\/:id .*alpha.* and .*x\/:slug .*beta/,
		);
	});

	test('a HEAD declared apart from its GET is listed once, as declared', () => {
		const inventory = getRouteInventory(
			compileRoutes([
				{ name: 'alpha', routes: { '/one': { GET: () => new Response() } } },
				{ name: 'beta', routes: { '/one': { HEAD: () => new Response() } } },
			]),
		);

		expect(inventory.map(({ method, implicitHead }) => [method, implicitHead])).toEqual([
			['GET', undefined],
			['HEAD', undefined],
		]);
	});

	test('the map is frozen and serves HEAD with every GET', async () => {
		const compiled = build([module('alpha', '/one')]);

		expect(Object.isFrozen(compiled)).toBeTrue();
		expect(Object.isFrozen(compiled['/api/v1/one'])).toBeTrue();
		expect(getRouteInventory(compiled).map(({ method }) => method)).toEqual(['GET', 'HEAD']);
		expect((await serve([module('alpha', '/one')])('/api/v1/one', { method: 'HEAD' })).status).toBe(
			200,
		);
	});
});
