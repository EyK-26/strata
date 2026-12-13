import { describe, expect, test } from 'bun:test';

import { CORE_AUTH_TOKEN } from '@getstrata/bootstrap/config';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { createCsrfProtection, parseFormBody } from '@getstrata/bootstrap/web/forms';
import * as web from '@getstrata/bootstrap/web/index';
import * as routing from '@getstrata/bootstrap/web/routing';
import * as server from '@getstrata/bootstrap/web/server';
import * as session from '@getstrata/bootstrap/web/session';
import { slugify } from '@getstrata/bootstrap/web/slug';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { BadRequestError } from '@getstrata/core/errors/http';
import { createCsrfProtection as coreCreateCsrfProtection } from '@getstrata/core/http/csrfProtection';

import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { restoreEnvVar } from '../helpers/restoreEnv';

import { createMockDependencies } from './testHelpers';

describe('slugify', () => {
	test('lowercases, collapses non-alphanumerics into single dashes and trims dashes', () => {
		expect(slugify('  Hello, World!  ')).toBe('hello-world');
		expect(slugify('--Already--Dashed__Title--')).toBe('already-dashed-title');
		expect(slugify('Café au lait')).toBe('caf-au-lait');
		expect(slugify('!!!')).toBe('');
	});

	test('caps slugs at 80 characters', () => {
		expect(slugify('a'.repeat(120))).toBe('a'.repeat(80));
	});
});

describe('parseFormBody', () => {
	test('decodes urlencoded fields, including + as space, and retains empty fields without =', async () => {
		const form = await parseFormBody(
			new Request('http://example.test/', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
				body: 'title=Hello+there&note=caf%C3%A9%20%26%20more&flag&empty=',
			}),
		);

		expect(form).toEqual({
			fields: { title: 'Hello there', note: 'café & more', flag: '', empty: '' },
			files: {},
		});
	});

	test('separates multipart text fields from uploaded files', async () => {
		const body = new FormData();

		body.set('name', 'report');
		body.set('upload', new File(['payload'], 'report.txt', { type: 'text/plain' }));

		const form = await parseFormBody(new Request('http://example.test/', { method: 'POST', body }));

		expect(form.fields).toEqual({ name: 'report' });
		expect(Object.keys(form.files)).toEqual(['upload']);
		expect(form.files.upload?.name).toBe('report.txt');
		expect(await form.files.upload?.text()).toBe('payload');
	});

	test('rejects non-form and missing content types consistently with core', async () => {
		const json = new Request('http://example.test/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{"a":1}',
		});

		await expect(parseFormBody(json)).rejects.toThrow(BadRequestError);
		await expect(parseFormBody(new Request('http://example.test/'))).rejects.toThrow(
			BadRequestError,
		);
	});

	test('re-exports the core CSRF protection factory', () => {
		expect(createCsrfProtection).toBe(coreCreateCsrfProtection);
	});
});

describe('web bootstrap barrel', () => {
	test('re-exports the same bindings as its source modules', () => {
		expect(web.parseFormBody).toBe(parseFormBody);
		expect(web.createCsrfProtection).toBe(coreCreateCsrfProtection);
		expect(web.slugify).toBe(slugify);
		expect(web.createRouteKernel).toBe(routing.createRouteKernel);
		expect(web.routeParams).toBe(routing.routeParams);
		expect(web.toRouteRequest).toBe(routing.toRouteRequest);
		expect(web.wrapSecuredRouteModelByKey).toBe(routing.wrapSecuredRouteModelByKey);
		expect('wrapWebLogin' in web).toBe(false);
		expect('wrapWebLogin' in routing).toBe(false);
		expect('wrapWebRegister' in web).toBe(false);
		expect('wrapWebRegister' in routing).toBe(false);
		expect(web.convertAppRoutesToBunRoutes).toBe(server.convertAppRoutesToBunRoutes);
		expect(web.createWebServer).toBe(server.createWebServer);
		expect(web.CookieSessionAuthManager).toBe(session.CookieSessionAuthManager);
		expect(web.CookieSessionGuard).toBe(session.CookieSessionGuard);
		expect(web.CookieSessionStore).toBe(session.CookieSessionStore);
		expect(web.createCookieSessionAuthManager).toBe(session.createCookieSessionAuthManager);
	});
});

describe('web routing helpers', () => {
	test('routeParams returns an empty map for requests Bun did not route', () => {
		expect(routing.routeParams(new Request('http://example.test/items/1'))).toEqual({});
		expect(routing.toRouteRequest(new Request('http://example.test/items/1')).params).toEqual({});
	});

	function kernel() {
		const container = new ServiceContainer();

		container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));

		return routing.createRouteKernel(
			createMockDependencies(
				container,
				new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
			),
		);
	}

	test('createRouteKernel builds an HttpKernel for the given dependencies', async () => {
		const container = new ServiceContainer();

		container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
		const dependencies = createMockDependencies(container);

		const routeKernel = routing.createRouteKernel(dependencies);

		expect(routeKernel).toBeInstanceOf(createHttpKernel(dependencies).constructor);
		const page = routeKernel.route(async () => new Response('page'), { surface: 'web' });

		expect(await (await page(new Request('http://example.test/page'))).text()).toBe('page');
	});

	test('web registration route swaps a throttled HTML response for the throttle page but keeps JSON 429', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const handler = kernel().route(async () => new Response('json-slow', { status: 429 }), {
				surface: 'web',
				throttle: 'register',
				onThrottled: async () => new Response('html-slow', { status: 429 }),
			});

			const html = await handler(new Request('http://example.test/register'));

			expect(html.status).toBe(429);
			expect(await html.text()).toBe('html-slow');

			const json = await handler(
				new Request('http://example.test/register', { headers: { accept: 'application/json' } }),
			);

			expect(json.status).toBe(429);
			expect(await json.text()).toBe('json-slow');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('web registration route applies the web group so a POST without CSRF is an HTML 403', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const handler = kernel().route(async () => new Response('registered'), {
				surface: 'web',
				throttle: 'register',
				onThrottled: async () => new Response('html-slow', { status: 429 }),
			});

			const response = await handler(
				new Request('http://example.test/register', { method: 'POST' }),
			);

			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Invalid or missing CSRF token.');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});
});
