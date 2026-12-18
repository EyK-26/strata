import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
	CORE_AUTH_TOKEN,
	CORE_CONFIG_TOKEN,
	REDIS_URL_CONFIG_KEY,
} from '@getstrata/bootstrap/config';
import type { AppDependencies } from '@getstrata/bootstrap/contracts';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import type { HttpPersistenceOptions } from '@getstrata/bootstrap/persistenceContracts';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import {
	createPasswordConfirmCookie,
	passwordConfirmOptionsFromEnvironment,
} from '@getstrata/core/auth/passwordConfirmCookie';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';

import {
	enableDevAuthHeaders,
	guestGuardOptions,
	restoreDevAuthHeaders,
} from '../helpers/devAuthHeaders';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies } from '../unit/testHelpers';

function dependencies(
	http?: Partial<HttpPersistenceOptions>,
	config?: ConfigStore,
): AppDependencies {
	const container = new ServiceContainer();

	container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));

	if (config) {
		container.set(CORE_CONFIG_TOKEN, config);
	}

	return createMockDependencies(
		container,
		new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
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

	test('running a route requires explicit HTTP persistence composition', () => {
		const config = new ConfigStore();

		config.set('http.features', { viewsEnabled: false });
		const base = dependencies();

		const container = new ServiceContainer();

		container.set(CORE_CONFIG_TOKEN, config);
		const kernel = createHttpKernel({ ...base, container });

		try {
			expect(() => kernel.run(new Request('http://example.test/'), handler)).toThrow(
				'Explicit HTTP persistence composition is required.',
			);
		} finally {
			kernel.dispose();
		}
	});

	test('rejects unknown route surfaces and invalid identity declarations', () => {
		const kernel = createHttpKernel(dependencies());

		expect(() => kernel.route(handler, { surface: 'admin' as never })).toThrow(
			'Unknown route surface "admin".',
		);
		expect(() => kernel.route(handler, { surface: 'web', identity: ['tenant'] as never })).toThrow(
			'Invalid identity route policy modes.',
		);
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

	let previousVerify: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
		previousMode = process.env.FRONTEND_MODE;
		previousVerify = process.env.FEATURE_EMAIL_VERIFICATION;
		process.env.FRONTEND_MODE = 'react';
		process.env.FEATURE_EMAIL_VERIFICATION = 'true';
	});
	afterEach(() => {
		restoreEnvVar('FRONTEND_MODE', previousMode);
		restoreEnvVar('FEATURE_EMAIL_VERIFICATION', previousVerify);
		restoreDevAuthHeaders(previousHeaders);
	});

	test('allow-unverified admits unverified users; verified sends them to the notice', async () => {
		const kernel = createHttpKernel(dependencies());

		const unverified = { 'x-authenticated-email-verified': 'false' };

		const allowUnverified = kernel.route(handler, { surface: 'web', auth: 'required' });

		expect((await allowUnverified(signedIn('/logout', unverified))).status).toBe(200);

		const guest = await allowUnverified(new Request('http://example.test/logout'));

		expect(guest.status).toBe(302);
		expect(guest.headers.get('Location')).toBe('/login?redirect=%2Flogout');

		const verifiedOnly = kernel.route(handler, { surface: 'web', auth: 'verified' });

		const redirected = await verifiedOnly(signedIn('/billing', unverified));

		expect(redirected.status).toBe(302);
		expect(redirected.headers.get('Location')).toBe('/email/verify');
		expect(
			(await verifiedOnly(signedIn('/billing', { 'x-authenticated-email-verified': 'true' })))
				.status,
		).toBe(200);
	});

	test('public reads require sign-in unless anonymous access is allowed', async () => {
		const kernel = createHttpKernel(dependencies());

		const guest = () => new Request('http://example.test/projects');

		const closed = await kernel.route(handler, {
			surface: 'web',
			auth: 'public-read',
			allowAnonymous: false,
		})(guest());

		expect(closed.status).toBe(302);
		expect(closed.headers.get('Location')).toBe('/login?redirect=%2Fprojects');
		expect(
			(
				await kernel.route(handler, { surface: 'web', auth: 'public-read', allowAnonymous: true })(
					guest(),
				)
			).status,
		).toBe(200);
	});

	test('password-confirmation route answers JSON 423 until the confirmation cookie is fresh', async () => {
		const kernel = createHttpKernel(dependencies());

		const confirmed = kernel.route(handler, { passwordConfirm: true });

		const json = { accept: 'application/json' };

		const locked = await confirmed(signedIn('/api/account/export', json));

		expect(locked.status).toBe(423);
		expect(await locked.json()).toEqual({ error: 'Password confirmation required.' });

		const cookie = createPasswordConfirmCookie(
			9,
			undefined,
			passwordConfirmOptionsFromEnvironment(process.env),
		);

		const open = await confirmed(signedIn('/api/account/export', { ...json, cookie }));

		expect(open.status).toBe(200);
	});
});

test.skipIf(!process.env.REDIS_URL)(
	'register throttling uses distributed admission when Redis is configured',
	async () => {
		const config = new ConfigStore();

		config.set(REDIS_URL_CONFIG_KEY, process.env.REDIS_URL);
		const kernel = createHttpKernel(dependencies(undefined, config));

		// This test isolates Redis admission; web registration CSRF has separate coverage.
		const register = kernel.route(handler, { throttle: 'register', csrf: 'exempt' });

		const request = () =>
			new Request('http://example.test/register', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-forwarded-for': crypto.randomUUID() },
				body: JSON.stringify({ email: `${crypto.randomUUID()}@example.test` }),
			});

		try {
			expect((await register(request())).status).toBe(200);
			kernel.dispose();
			expect((await register(request())).status).toBe(503);
		} finally {
			kernel.dispose();
		}
	},
);
