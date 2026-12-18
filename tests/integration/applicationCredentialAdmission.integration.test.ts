import { expect, mock, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { BasicAuthGuard } from '@getstrata/core/auth/basicAuthGuard';
import { AuthManager } from '@getstrata/core/auth/guard';
import type { Application } from '@getstrata/core/contracts/application';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import type { CredentialAdmission } from '@getstrata/core/http/throttleMiddleware';

import {
	type AppDefinition,
	type ApplicationAuthServices,
	defineApp,
} from '../../src/bootstrap/application';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('bootstrap refuses preboot credentials and hands the live admission to Basic authentication', async () => {
	await withIsolatedPostgres(async (database) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-credential-admission-'));

		let application: Application | undefined;

		let admit: CredentialAdmission | undefined;

		let preboot: Promise<Response | undefined> | undefined;

		const findByEmail = mock(async () => null);

		const verifyCredentials = mock(async () => null);

		const business = mock(async () => new Response('Must not run.'));

		const authWarnings = mock((_message: string, _context?: Record<string, unknown>) => {});

		const authToken = createServiceToken<ApplicationAuthServices>('fixture.credential.auth');

		const definition: AppDefinition<ApplicationAuthServices> = {
			root,
			database: () => isolatedConnection(database),
			models: [],
			repositories: [],
			outbox: { listeners: [] },
			tenancy: 'none',
			frontend: 'api',
			async migrate() {},
			auth: {
				token: authToken,
				create(options) {
					ok(options.credentialAdmission);
					admit = options.credentialAdmission;
					preboot = admit(new Request('https://api.test/preboot'), 'member@example.test');
					const manager = new AuthManager(
						new BasicAuthGuard({
							accounts: {
								async findByIdOrThrow() {
									throw new Error('Unexpected account lookup.');
								},
							},
							emailLookup: { findByEmail },
							credentials: { verifyCredentials },
							mfaSecrets: createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring() }),
							persistRecovery: async () => true,
							credentialAdmission: options.credentialAdmission,
							authEvents: options.authEvents,
						}),
					);

					return {
						metadata: () => ({
							authenticate: (request) => manager.authenticate(request),
							memberships: async () => [],
							userTenantId: async () => 1,
							tenant: async () => null,
						}),
						config: {
							signatureSecret: 'fixture-signature-secret',
							sessionCookie: { cookieName: 'fixture_session', production: false },
							passwordConfirmation: {
								secret: 'fixture-confirmation-secret',
								cookieName: 'fixture_confirm',
								ttlSeconds: 60,
							},
						},
					};
				},
			},
			routes: (dependencies) => ({
				'/basic': createHttpKernel(dependencies).route(business, { auth: 'required' }),
			}),
		};

		const app = defineApp(definition);

		const request = () =>
			new Request('https://api.test/basic', {
				headers: {
					authorization: `Basic ${btoa('member@example.test:password')}`,
					accept: 'application/json',
				},
			});

		const fromAddress = <T>(address: string, work: () => Promise<T>) =>
			runWithRequestMeta({ ipAddress: address, userAgent: null }, work);

		try {
			const boot = await app.bootstrapApp({
				authEventLogger: { info: () => {}, warn: authWarnings },
				environment: {
					APP_ENV: 'test',
					APP_URL: 'https://api.test',
					DATABASE_URL: database.url,
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					SESSION_SECRET: 'test-session-secret-of-sufficient-length',
					SIGNED_URL_SECRET: 'test-signed-secret-of-sufficient-length',
					LOGIN_RATE_LIMIT_PER_WINDOW: '1',
					LOGIN_RATE_LIMIT_WINDOW_SECONDS: '43',
				},
				onConstructed(owner) {
					application = owner;
				},
			});

			ok(admit);
			ok(preboot);
			const beforeReady = await preboot;

			expect(beforeReady?.status).toBe(503);
			expect(beforeReady?.headers.get('retry-after')).toBe('1');
			expect(await beforeReady?.json()).toEqual({
				error: 'Rate limiting is temporarily unavailable.',
			});
			expect(findByEmail).not.toHaveBeenCalled();
			expect(verifyCredentials).not.toHaveBeenCalled();

			const route = boot.routes['/basic'];

			if (typeof route !== 'function') {
				throw new Error('Missing fixture Basic route.');
			}

			// Preboot refusal never debited the member's budget: the first live proof is checked.
			const first = await fromAddress('203.0.113.81', async () => route(request()));

			expect(first.status).toBe(401);
			expect(findByEmail).toHaveBeenCalledTimes(1);
			expect(verifyCredentials).toHaveBeenCalledTimes(1);

			const pairDenied = await fromAddress('203.0.113.81', async () => route(request()));

			expect(pairDenied.status).toBe(429);
			// A legitimate user on a different address can still attempt authentication.
			for (const suffix of [82, 83, 84, 85]) {
				expect(
					(await fromAddress(`203.0.113.${suffix}`, async () => route(request()))).status,
				).toBe(401);
			}

			// Distributed guessing still reaches the shared account ceiling.
			const denied = await fromAddress('203.0.113.86', async () => route(request()));

			expect(denied.status).toBe(429);
			expect(denied.headers.get('retry-after')).toBe('43');
			expect(await denied.json()).toEqual({
				error: 'Too many credential attempts. Try again later.',
			});
			expect(findByEmail).toHaveBeenCalledTimes(5);
			expect(verifyCredentials).toHaveBeenCalledTimes(5);
			expect(business).not.toHaveBeenCalled();
			expect(authWarnings.mock.calls).toEqual([
				['Security event', { event: 'auth.login', outcome: 'denied', mechanism: 'basic' }],
				['Security event', { event: 'auth.login', outcome: 'rate-limited', mechanism: 'basic' }],
				...Array.from({ length: 4 }, (): (typeof authWarnings.mock.calls)[number] => [
					'Security event',
					{ event: 'auth.login', outcome: 'denied', mechanism: 'basic' },
				]),
				['Security event', { event: 'auth.login', outcome: 'rate-limited', mechanism: 'basic' }],
			]);

			const liveAdmission = admit;

			expect(
				await fromAddress('203.0.113.83', () =>
					liveAdmission(new Request('https://api.test/other'), 'other@example.test'),
				),
			).toBeUndefined();

			expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
			expect((await liveAdmission(request(), 'unused@example.test'))?.status).toBe(503);
		} finally {
			await application?.stop({ reason: 'TEST_DONE' });
			await rm(root, { recursive: true, force: true });
		}
	}, 'credential_admission');
}, 30_000);
