import { describe, expect, test } from 'bun:test';

import {
	createMetadataAuthManager,
	type MetadataAuthOptions,
} from '@getstrata/bootstrap/auth/metadataAuthManager';
import { assertProductionSecrets } from '@getstrata/bootstrap/secretsGuard';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import { signJwt, verifyJwt } from '@getstrata/core/auth/jwt';
import { createOidcClient } from '@getstrata/core/auth/oauth/oidcIdToken';
import { hashPassword, verifyPassword } from '@getstrata/core/auth/password';
import {
	AuthAccountNotFoundError,
	type AuthUserRecord,
} from '@getstrata/core/contracts/authUserDirectory';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { createScimThrottleMiddleware } from '@getstrata/core/http/scimThrottleMiddleware';
import { resolveScimTenantFromToken } from '@getstrata/core/security/scimTenantTokens';

const secret = 'auth-boundary-regression-signing-secret-at-least-32-bytes';

function authOptions(overrides: Partial<MetadataAuthOptions> = {}): MetadataAuthOptions {
	return {
		mechanisms: ['basic'],
		production: true,
		allowDevHeaders: false,
		jwtSecret: secret,
		mfaSecrets: createMfaSecretCodec({ APP_ENV: 'test' }, { required: false }),
		readSession: () => null,
		abilities: { admin: ['*'], member: ['profile:read'] },
		roleAbilities: (role) => (role === 'admin' ? ['*'] : ['profile:read']),
		...overrides,
	};
}

/** A credentials-only adapter: password verification and account lookup remain independent. */
class PasswordDirectory {
	private readonly record: AuthUserRecord = {
		id: 41,
		role: 'member',
		is_active: true,
		auth_version: 0,
	};

	constructor(
		private readonly passwordHash: string,
		private readonly principal: AuthUser = {
			isActive: true,
			authVersion: 0,
			id: 41,
			role: 'member',
		},
	) {}

	async verifyCredentials(email: string, password: string): Promise<AuthUser | null> {
		const valid = await verifyPassword(password, this.passwordHash);

		return email === 'member@example.test' && valid ? this.principal : null;
	}

	async findByIdOrThrow(id: number): Promise<AuthUserRecord> {
		if (id !== this.record.id) {
			throw new AuthAccountNotFoundError();
		}

		return this.record;
	}
}

function basicRequest(password: string): Request {
	return new Request('https://app.example.test/account', {
		headers: { authorization: `Basic ${btoa(`member@example.test:${password}`)}` },
	});
}

describe('authentication boundary regressions', () => {
	test('credentials-only Basic rejects malformed principal roles', async () => {
		const passwordHash = await hashPassword('boundary-password');

		const auth = createMetadataAuthManager(
			new PasswordDirectory(passwordHash),
			authOptions(),
			async () => false,
		);

		expect(auth.guardNames()).toContain('basic');
		expect(await auth.resolveWithSource(basicRequest('boundary-password'))).toEqual({
			user: { isActive: true, authVersion: 0, id: 41, role: 'member', abilities: ['profile:read'] },
			credentialSource: 'basic',
		});
		expect(await auth.authenticate(basicRequest('wrong-password'))).toEqual({
			status: 'invalid',
			user: null,
			credentialSource: 'basic',
		});

		const malformed = createMetadataAuthManager(
			new PasswordDirectory(
				passwordHash,
				JSON.parse('{"id":41,"role":true,"isActive":true,"authVersion":0}'),
			),
			authOptions(),
			async () => false,
		);

		const outcome = await malformed.authenticate(basicRequest('boundary-password'));

		expect(outcome.status).toBe('error');
		expect(outcome.user).toBeNull();
		expect(outcome.credentialSource).toBe('basic');

		if (outcome.status !== 'error') {
			throw new Error('Malformed principal role was admitted.');
		}

		expect(outcome.error).toEqual(new TypeError('Invalid principal role.'));
		await expect(malformed.resolve(basicRequest('boundary-password'))).rejects.toThrow(
			'Invalid principal role.',
		);
	});

	test('metadata development headers establish identity only when explicitly enabled', async () => {
		const request = new Request('https://app.example.test/account', {
			headers: {
				'x-authenticated-user-id': 'local-admin',
				'x-authenticated-user-role': 'admin',
			},
		});

		for (const [production, allowDevHeaders, expected] of [
			[false, true, 'authenticated'],
			[false, false, 'absent'],
			[true, true, 'absent'],
		] as const) {
			const auth = createMetadataAuthManager(
				{},
				authOptions({ mechanisms: [], production, allowDevHeaders }),
				async () => false,
			);

			const outcome = await auth.authenticate(request);

			expect(outcome.status).toBe(expected);

			if (outcome.status === 'authenticated') {
				expect(outcome.credentialSource).toBe('guest');
				expect(outcome.user).toMatchObject({
					id: 'local-admin',
					role: 'admin',
					abilities: ['*'],
				});
			}
		}
	});

	test('JWT verification rejects nonempty signatures with a different length', () => {
		const token = signJwt({ sub: 41 }, { secret });

		expect(verifyJwt(token, { secret })?.sub).toBe(41);
		const unsigned = token.slice(0, token.lastIndexOf('.'));

		for (const signature of ['AA', 'A'.repeat(100)]) {
			expect(verifyJwt(`${unsigned}.${signature}`, { secret })).toBeNull();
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
		const throttle = createScimThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			resolveTenant: (token) =>
				resolveScimTenantFromToken(token, { SCIM_TENANT_TOKENS: 'invalid-configuration' }),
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
			expect(throttle.stats()?.retainedBuckets).toBe(0);
		} finally {
			throttle.dispose();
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
			assertProductionSecrets({
				...env,
				SCIM_TENANT_TOKENS:
					'7:private-tenant-token-for-directory-sync,8:another-private-tenant-token-for-sync',
			}),
		).not.toThrow();
	});
});
