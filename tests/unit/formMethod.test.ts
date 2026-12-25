import { describe, expect, test } from 'bun:test';

import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import { CORE_HTTP_THROTTLES_TOKEN, CORE_POLICY_GATE_TOKEN } from '@getstrata/bootstrap/config';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { defineRoutes, del, get, match, patch, post, put } from '@getstrata/bootstrap/routes';
import { createInProcessHandler } from '@getstrata/bootstrap/web/server';
import { PolicyGate } from '@getstrata/core/auth/policy';
import {
	createCsrfTokenCookie,
	csrfTokenOptionsFromEnvironment,
} from '@getstrata/core/http/csrfToken';
import { QueryFormRequest } from '@getstrata/core/http/formRequest';
import { validateThrottles } from '@getstrata/core/http/throttleMiddleware';
import { runWithLogger } from '@getstrata/core/logging/logger';

import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies } from './testHelpers';

const ran: string[] = [];

const mark = (name: string) => () => {
	ran.push(name);

	return new Response(name);
};

class Keys extends QueryFormRequest<string[]> {
	protected override parseQuery(request?: Request) {
		return [...new URL(request?.url ?? 'http://x').searchParams.keys()];
	}
}

const web = defineRoutes({
	store: post('/things/:id', mark('post')),
	update: put('/things/:id', mark('put'), { throttle: 'once' }),
	amend: patch('/things/:id', mark('patch'), { request: { maxBodyBytes: 256 } }),
	destroy: del('/things/:id', mark('delete'), { auth: 'required' }),
	only: put('/only', mark('only-put')),
	search: put('/search', ({ query }) => Response.json(query), { query: Keys }),
	hook: post('/hook', mark('hook-post'), { csrf: 'exempt' }),
	hookPut: put('/hook', mark('hook-put'), { csrf: 'exempt' }),
	mixed: post('/mixed', mark('mixed-post')),
	mixedPut: put('/mixed', mark('mixed-put'), { csrf: 'exempt' }),
	mixedDelete: del('/mixed', mark('mixed-delete')),
	page: get('/page', mark('page')),
});

const api = defineRoutes({
	store: post('/items', mark('api-post')),
	replace: match(['PUT'], '/items', mark('api-put')),
});

function application() {
	const container = new ServiceContainer();

	const dependencies = createMockDependencies(container);

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({}));
	container.set(
		CORE_HTTP_THROTTLES_TOKEN,
		validateThrottles({ once: { maxAttempts: 1, decaySeconds: 60 } }),
	);

	const routes = buildModuleRoutes(dependencies, {
		surfaces: ['api', 'web'],
		modules: [{ name: 'application', routes: api, webRoutes: web }],
	});

	const handle = createInProcessHandler({ routes, environment: { FRONTEND_MODE: 'react' } });

	const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

	/** A browser form post: the cookie and the hidden field of a page of this origin. */
	const submit = (path: string, fields: Record<string, string> = {}, origin?: string) =>
		handle(
			new Request(`https://example.test${path}`, {
				method: 'POST',
				headers: {
					cookie: cookie.split(';')[0] as string,
					origin: origin ?? 'https://example.test',
				},
				body: new URLSearchParams({ _token: token, ...fields }),
			}),
		);

	return { handle, routes, submit, token, cookie: cookie.split(';')[0] as string };
}

async function outcome(response: Promise<Response>) {
	ran.length = 0;
	const { status } = await response;

	return { status, ran: [...ran] };
}

describe('the verb of a form post', () => {
	test('runs the declared route the action names, and POST without one', async () => {
		const { submit } = application();

		expect(await outcome(submit('/things/1'))).toEqual({ status: 200, ran: ['post'] });
		expect(await outcome(submit('/things/1?_method=PUT'))).toEqual({ status: 200, ran: ['put'] });
		expect(await outcome(submit('/things/1?_method=PATCH'))).toEqual({
			status: 200,
			ran: ['patch'],
		});
		expect(await outcome(submit('/only?_method=PUT'))).toEqual({ status: 200, ran: ['only-put'] });
		expect(await outcome(submit('/only'))).toEqual({ status: 405, ran: [] });
	});

	test('needs the CSRF token and the origin of this application', async () => {
		const { handle, submit, token, cookie } = application();

		const send = (headers: Record<string, string>, body: Record<string, string>) =>
			handle(
				new Request('https://example.test/things/1?_method=PUT', {
					method: 'POST',
					headers,
					body: new URLSearchParams(body),
				}),
			);

		const origin = 'https://example.test';

		expect(await outcome(send({ origin, cookie }, {}))).toEqual({ status: 403, ran: [] });
		expect(await outcome(send({ origin }, { _token: token }))).toEqual({ status: 403, ran: [] });
		expect(await outcome(submit('/things/1?_method=PUT', {}, 'https://evil.test'))).toEqual({
			status: 403,
			ran: [],
		});
	});

	test('never reaches a route without CSRF protection, or a verb the path does not declare', async () => {
		const { submit } = application();

		for (const path of [
			'/mixed?_method=PUT',
			'/mixed?_method=PATCH',
			'/things/1?_method=put',
			'/things/1?_method=GET',
			'/things/1?_method=',
		]) {
			expect(await outcome(submit(path))).toEqual({ status: 405, ran: [] });
		}

		// A path with no route a form may name ignores the parameter.
		expect(await outcome(submit('/hook?_method=PUT'))).toEqual({ status: 200, ran: ['hook-post'] });
	});

	test('is not read on an API route', async () => {
		const { handle, token, cookie } = application();

		const response = handle(
			new Request('https://example.test/api/v1/items?_method=PUT', {
				method: 'POST',
				headers: { cookie, origin: 'https://example.test', 'x-csrf-token': token },
			}),
		);

		expect(await outcome(response)).toEqual({ status: 200, ran: ['api-post'] });
	});

	test('takes the policy and the body limit of the named route', async () => {
		const { submit } = application();

		const anonymous = await outcome(submit('/things/1?_method=DELETE'));

		expect(anonymous.ran).toEqual([]);
		expect(anonymous.status).not.toBe(200);

		expect(await outcome(submit('/things/1?_method=PATCH', { note: 'x'.repeat(400) }))).toEqual({
			status: 413,
			ran: [],
		});
		expect((await outcome(submit('/things/1', { note: 'x'.repeat(400) }))).status).toBe(200);
	});

	test('counts against the throttle of the declared verb', async () => {
		const { handle, submit, token, cookie } = application();

		const direct = handle(
			new Request('https://example.test/things/1', {
				method: 'PUT',
				headers: { cookie, origin: 'https://example.test', 'x-csrf-token': token },
			}),
		);

		expect((await direct).status).toBe(200);
		expect((await submit('/things/1?_method=PUT')).status).toBe(429);
	});

	test('is the method the access log records', async () => {
		const { submit } = application();

		const methods: unknown[] = [];

		const record = (_message: string, context?: object) => {
			methods.push(context && Reflect.get(context, 'method'));
		};

		await runWithLogger({ debug: record, info: record, warn: record, error: record }, async () => {
			await submit('/only?_method=PUT');
		});

		expect(methods.filter(Boolean)).toEqual(['PUT']);
	});

	test('is not part of what the query class validates', async () => {
		const { submit } = application();

		const response = await submit('/search?_method=PUT&term=a');

		expect(await response.json()).toEqual(['term']);
	});

	test('leaves the inventory showing the declared verbs', () => {
		const { routes } = application();

		expect(
			getRouteInventory(routes)
				.filter((route) => route.path === '/things/:id')
				.map((route) => route.method)
				.sort(),
		).toEqual(['DELETE', 'PATCH', 'POST', 'PUT']);
	});
});
