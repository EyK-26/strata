import { describe, expect, test } from 'bun:test';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import { AuthManager, GuestGuard } from '#core/auth/guard';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { enterTransport } from '../helpers/enterTransport';
import { restoreEnvVar } from '../helpers/restoreEnv';

import { createMockDependencies } from './testHelpers';

describe('web routes on the HTTP kernel', () => {
	function kernel() {
		const container = new ServiceContainer();

		container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));

		return createHttpKernel(
			createMockDependencies(container, new CacheRepository(new SimpleCache(60_000, 20))),
		);
	}

	test('a browser the registration limit refuses is shown the throttle page, a JSON client is not', async () => {
		const previous = process.env.FRONTEND_MODE;

		const previousLimit = process.env.REGISTER_RATE_LIMIT_PER_WINDOW;

		process.env.FRONTEND_MODE = 'react';
		process.env.REGISTER_RATE_LIMIT_PER_WINDOW = '1';

		try {
			const handler = enterTransport(
				kernel().route(async () => new Response('registered'), {
					surface: 'web',
					throttle: 'register',
					identity: true,
					onThrottled: async () => new Response('html-slow', { status: 429 }),
				}),
			);

			const get = (accept: string) =>
				handler(new Request('http://example.test/register', { headers: { accept } }));

			expect(await (await get('text/html')).text()).toBe('registered');

			const html = await get('text/html');

			expect(html.status).toBe(429);
			expect(await html.text()).toBe('html-slow');

			const json = await get('application/json');

			expect(json.status).toBe(429);
			expect(await json.json()).toMatchObject({ error: 'Too many requests.' });
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
			restoreEnvVar('REGISTER_RATE_LIMIT_PER_WINDOW', previousLimit);
		}
	});

	test('web registration route applies the web group so a POST without CSRF is an HTML 403', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const handler = enterTransport(
				kernel().route(async () => new Response('registered'), {
					surface: 'web',
					throttle: 'register',
					identity: true,
					onThrottled: async () => new Response('html-slow', { status: 429 }),
				}),
			);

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
