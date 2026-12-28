import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { CORE_AUTH_TOKEN, CORE_HTTP_THROTTLE_STORE_TOKEN } from '#bootstrap/config';
import type { AppDependencies } from '#bootstrap/contracts';
import type { HttpPersistenceOptions } from '#bootstrap/persistenceContracts';
import { AuthManager, GuestGuard } from '#core/auth/guard';
import {
	createPasswordConfirmCookie,
	passwordConfirmOptionsFromEnvironment,
} from '#core/auth/passwordConfirmCookie';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { appLogger } from '#core/logging/logger';

import type { RuntimeSettings } from '../../src/bootstrap/config';
import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import {
	enableDevAuthHeaders,
	guestGuardOptions,
	restoreDevAuthHeaders,
} from '../helpers/devAuthHeaders';
import { enterTransport } from '../helpers/enterTransport';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { runtimeSettings } from '../helpers/runtimeSettings';
import { sharedThrottles } from '../helpers/sharedThrottles';
import { createMockDependencies } from '../unit/testHelpers';

function dependencies(
	http?: Partial<HttpPersistenceOptions>,
	config?: RuntimeSettings,
	throttles = sharedThrottles(),
): AppDependencies {
	const container = new ServiceContainer();

	container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));

	if (config) {
		container.set(APPLICATION_SETTINGS, config);
	}

	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, throttles);

	return createMockDependencies(
		container,
		new CacheRepository(new SimpleCache(60_000, 20)),
		undefined,
		undefined,
		http as HttpPersistenceOptions | undefined,
	);
}

const handler = async () => new Response('ok');

function signedIn(path: string, headers: Record<string, string> = {}): Request {
	return new Request(`http://example.test${path}`, {
		headers: { 'x-authenticated-user-id': '9', ...headers },
	});
}

describe('HttpKernel explicit configuration guards', () => {
	let previousHeaders: string | undefined;

	let previousMode: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
		previousMode = process.env.FRONTEND_MODE;
		process.env.FRONTEND_MODE = 'react';
	});
	afterEach(() => {
		restoreEnvVar('FRONTEND_MODE', previousMode);
		restoreDevAuthHeaders(previousHeaders);
	});

	test('web routes require explicit flash configuration when views are enabled', () => {
		const kernel = createHttpKernel(dependencies({ flash: undefined }));

		expect(() => kernel.route(handler, { surface: 'web' })).toThrow(
			'Explicit flash configuration is required for web routes.',
		);
	});

	test('web authentication requires explicit intended URL cookie configuration', () => {
		const kernel = createHttpKernel(dependencies({ intendedUrl: undefined }));

		expect(() => kernel.route(handler, { surface: 'web', auth: 'verified' })).toThrow(
			'Explicit intended URL cookie configuration is required for web authentication.',
		);
	});

	test('password confirmation wrappers require explicit configuration', () => {
		const kernel = createHttpKernel(dependencies({ passwordConfirmation: undefined }));

		expect(() => kernel.route(handler, { passwordConfirm: true })).toThrow(
			'Explicit password confirmation configuration is required.',
		);
		expect(() =>
			kernel.route(handler, { surface: 'web', auth: 'verified', passwordConfirm: true }),
		).toThrow('Explicit password confirmation configuration is required.');
	});

	test('signed routes require an explicit signature secret', () => {
		const kernel = createHttpKernel(dependencies({ signatureSecret: undefined }));

		expect(() => kernel.route(handler, { signed: true })).toThrow(
			'Signed routes need a signed URL key: set SIGNED_URL_SECRET.',
		);
	});

	test('running a route requires explicit HTTP persistence composition', async () => {
		const config = runtimeSettings();

		const base = dependencies();

		const container = new ServiceContainer();

		container.set(APPLICATION_SETTINGS, config);
		const kernel = createHttpKernel({ ...base, container });

		const logged = spyOn(appLogger, 'error').mockImplementation(() => {});

		try {
			const response = await enterTransport(kernel.route(handler))(
				new Request('http://example.test/'),
			);

			expect(response.status).toBe(500);
			expect(String(logged.mock.calls[0]?.[1]?.error)).toContain(
				'Explicit HTTP persistence composition is required.',
			);
		} finally {
			logged.mockRestore();
		}
	});

	test('rejects unknown route surfaces and invalid identity declarations', () => {
		const kernel = createHttpKernel(dependencies());

		expect(() => kernel.route(handler, { surface: 'admin' as never })).toThrow(
			'Unknown route surface "admin".',
		);
		expect(() =>
			kernel.route(handler, { surface: 'web', identity: ['workspace'] as never }),
		).toThrow('Invalid identity route policy modes.');
		expect(() =>
			kernel.route(handler, { surface: 'web', identity: 'identifier' as never }),
		).toThrow('Invalid identity route policy modes.');
		expect(() => kernel.route(handler, { surface: 'api', identity: true, scim: [] })).toThrow(
			'SCIM and identity operation declarations cannot be combined.',
		);
	});
});

describe('HttpKernel authenticated web wrappers', () => {
	let previousHeaders: string | undefined;

	let previousMode: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
		previousMode = process.env.FRONTEND_MODE;
		process.env.FRONTEND_MODE = 'react';
	});
	afterEach(() => {
		restoreEnvVar('FRONTEND_MODE', previousMode);
		restoreDevAuthHeaders(previousHeaders);
	});

	test('allow-unverified admits unverified users; verified sends them to the notice', async () => {
		const kernel = createHttpKernel(dependencies());

		const unverified = { 'x-authenticated-email-verified': 'false' };

		const allowUnverified = enterTransport(
			kernel.route(handler, { surface: 'web', auth: 'required' }),
		);

		expect((await allowUnverified(signedIn('/logout', unverified))).status).toBe(200);

		const guest = await allowUnverified(new Request('http://example.test/logout'));

		expect(guest.status).toBe(302);
		expect(guest.headers.get('Location')).toBe('/login?redirect=%2Flogout');

		const verifiedOnly = enterTransport(
			kernel.route(handler, { surface: 'web', auth: 'verified' }),
		);

		const redirected = await verifiedOnly(signedIn('/billing', unverified));

		expect(redirected.status).toBe(302);
		expect(redirected.headers.get('Location')).toBe('/email/verify');
		expect(
			(await verifiedOnly(signedIn('/billing', { 'x-authenticated-email-verified': 'true' })))
				.status,
		).toBe(200);
	});

	test('password-confirmation route answers JSON 423 until the confirmation cookie is fresh', async () => {
		const kernel = createHttpKernel(dependencies());

		const confirmed = enterTransport(kernel.route(handler, { passwordConfirm: true }));

		const json = { accept: 'application/json' };

		const locked = await confirmed(signedIn('/api/account/export', json));

		expect(locked.status).toBe(423);
		expect(await locked.json()).toEqual({
			error: 'Password confirmation required.',
			code: 'password_confirmation_required',
		});

		const cookie = createPasswordConfirmCookie(
			9,
			0,
			passwordConfirmOptionsFromEnvironment(process.env),
		);

		const open = await confirmed(signedIn('/api/account/export', { ...json, cookie }));

		expect(open.status).toBe(200);
	});

	test('a guest on a password-confirmation page returns to it after signing in', async () => {
		const kernel = createHttpKernel(dependencies());

		const confirmed = enterTransport(
			kernel.route(handler, { surface: 'web', passwordConfirm: true }),
		);

		const refused = await confirmed(
			new Request('http://example.test/account/export?format=csv', {
				headers: { accept: 'text/html' },
			}),
		);

		expect(refused.status).toBe(302);
		expect(refused.headers.get('Location')).toBe(
			'/login?redirect=%2Faccount%2Fexport%3Fformat%3Dcsv',
		);
		expect(refused.headers.getSetCookie().filter((cookie) => cookie.includes('intended='))).toEqual(
			[expect.stringContaining('=%2Faccount%2Fexport%3Fformat%3Dcsv; Path=/;')],
		);
	});
});

test.skipIf(!process.env.REDIS_URL)(
	'register throttling uses distributed admission when Redis is configured',
	async () => {
		const config = runtimeSettings();

		config.redisUrl = process.env.REDIS_URL ?? '';
		const throttles = sharedThrottles();

		const kernel = createHttpKernel(dependencies(undefined, config, throttles));

		// This test isolates Redis admission; web registration CSRF has separate coverage.
		const register = enterTransport(
			kernel.route(handler, { throttle: 'register', csrf: 'exempt' }),
		);

		const request = () =>
			new Request('http://example.test/register', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-forwarded-for': crypto.randomUUID() },
				body: JSON.stringify({ email: `${crypto.randomUUID()}@example.test` }),
			});

		try {
			expect((await register(request())).status).toBe(200);
		} finally {
			throttles.close();
		}
		expect((await register(request())).status).toBe(503);
	},
);
