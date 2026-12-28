import { describe, expect, test } from 'bun:test';

import {
	createMetadataAuthManager,
	type MetadataAuthOptions,
} from '#bootstrap/auth/metadataAuthManager';
import { assertProductionSecrets } from '#bootstrap/secretsGuard';
import { createOidcClient } from '#core/auth/oauth/oidcIdToken';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import { createScimThrottleMiddleware } from '#core/http/scimThrottleMiddleware';
import { createScimTokenResolver } from '#core/security/scimTenantTokens';

import { authDirectory, noAccountWrites } from '../helpers/authDirectory';

const secret = 'auth-boundary-regression-signing-secret-at-least-32-bytes';

function authOptions(overrides: Partial<MetadataAuthOptions> = {}): MetadataAuthOptions {
	return {
		apiTokens: false,
		basic: false,
		production: true,
		allowDevHeaders: false,
		mfaSecrets: createMfaSecretCodec({ APP_ENV: 'test' }, { required: false }),
		abilities: { admin: ['*'], member: ['profile:read'] },
		roleAbilities: (role) => (role === 'admin' ? ['*'] : ['profile:read']),
		...overrides,
	};
}

describe('authentication boundary regressions', () => {
	test('metadata development headers establish identity only when explicitly enabled', async () => {
		const request = new Request('https://app.example.test/account', {
			headers: {
				'x-authenticated-user-id': '5',
				'x-authenticated-user-role': 'admin',
			},
		});

		for (const [production, allowDevHeaders, expected] of [
			[false, true, 'authenticated'],
			[false, false, 'absent'],
			[true, true, 'absent'],
		] as const) {
			const auth = createMetadataAuthManager(
				authDirectory(),
				authOptions({ production, allowDevHeaders }),
				noAccountWrites,
			);

			const outcome = await auth.authenticate(request);

			expect(outcome.status).toBe(expected);

			if (outcome.status === 'authenticated') {
				expect(outcome.credentialSource).toBe('guest');
				expect(outcome.user).toMatchObject({
					id: 5,
					role: 'admin',
					abilities: ['*'],
				});
			}
		}
	});

	test('OIDC rejects invalid issuers and fails closed on bad URLs', async () => {
		const client = createOidcClient({ production: false });

		for (const issuer of [
			'ftp://issuer.example.test',
			'https://user:password@issuer.example.test',
			'https://issuer.example.test?tenant=1',
			'https://issuer.example.test#fragment',
			' https://issuer.example.test',
		]) {
			await expect(client.loadDiscovery(issuer)).rejects.toThrow('Invalid OIDC issuer URL.');
		}

		expect(client.fetchOptions('not a URL')).toEqual({
			production: false,
			allowHttp: true,
			allowPrivate: false,
			timeoutMs: 10_000,
			maxRedirects: 0,
		});
		expect(client.fetchOptions('http://127.0.0.1:8080').allowPrivate).toBe(true);
		expect(client.fetchOptions('https://issuer.example.test').allowPrivate).toBe(false);
	});

	test('SCIM tenant resolution failures refuse requests without consuming buckets', async () => {
		const store = createMemoryThrottleStore();

		const throttle = createScimThrottleMiddleware({
			store,
			maxAttempts: 1,
			decaySeconds: 60,
			resolveTenant: (token) =>
				createScimTokenResolver({ SCIM_TENANT_TOKENS: 'invalid-configuration' })(token),
		});

		try {
			const response = await throttle(
				new Request('https://app.example.test/scim/v2/Users', {
					headers: { authorization: 'Bearer private-scim-credential' },
				}),
				async () => {
					throw new Error('A failed tenant resolution must not admit the request.');
				},
			);

			expect(response.status).toBe(503);
			expect(response.headers.get('retry-after')).toBe('1');
			expect(await response.json()).toEqual({
				schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
				status: '503',
				detail: 'Service Unavailable',
			});
			expect(store.stats().retainedBuckets).toBe(0);
		} finally {
			store.dispose();
		}
	});

	test('production rejects published SCIM credentials inside tenant token mappings', () => {
		const env = {
			APP_ENV: 'production',
			APP_URL: 'https://app.example.test',
			FRONTEND_MODE: 'api',
			AUTH_DEV_HEADERS: 'false',
			TOKEN_HASH_PEPPER: secret,
			MAIL_DRIVER: 'smtp',
			CACHE_DRIVER: 'redis',
			QUEUE_DRIVER: 'redis',
			STORAGE_DRIVER: 's3',
			REDIS_URL: 'redis://localhost',
			MAIL_HOST: 'mail.example.test',
			MAIL_FROM: 'noreply@example.test',
			DATABASE_URL: 'postgres://app@db.internal/app',
			CSRF_SECRET: 'c'.repeat(32),
			SCIM_TENANT_TOKENS: '7:private-tenant-token-for-directory-sync,8:strata-scim-test-token',
		};

		expect(() => assertProductionSecrets(env, { accounts: { scim: true } })).toThrow(
			'rotate SCIM_BEARER_TOKEN away from published test defaults.',
		);
		expect(() =>
			assertProductionSecrets(
				{
					...env,
					SCIM_TENANT_TOKENS:
						'7:private-tenant-token-for-directory-sync,8:another-private-tenant-token-for-sync',
				},
				{ accounts: { scim: true } },
			),
		).not.toThrow();
	});
});
