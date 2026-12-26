import { describe, expect, test } from 'bun:test';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import { AuthManager, GuestGuard } from '#core/auth/guard';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { restoreEnvVar } from '../helpers/restoreEnv';

import { createMockDependencies } from './testHelpers';

describe('web routes on the HTTP kernel', () => {
	function kernel() {
		const container = new ServiceContainer();

		container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));

		return createHttpKernel(
			createMockDependencies(
				container,
				new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
			),
		);
	}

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
