import { expect, test } from 'bun:test';

import { createAuthRuntimeConfig } from '@getstrata/bootstrap/auth/runtimeConfig';
import { resolveHttpResponsePolicy } from '@getstrata/bootstrap/httpResponsePolicy';
import { completePasswordLogin } from '@getstrata/core/auth/passwordLogin';
import { hashApiToken } from '@getstrata/core/auth/tokenHash';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { createMemoryThrottleStore } from '@getstrata/core/http/memoryThrottleMiddleware';
import { hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';

const features = { users: true, cookie: false, token: true, jwt: false, signedUrls: false };

test('auth owners capture independent peppers and ignore later environment mutations', () => {
	const environment = { APP_ENV: 'production', TOKEN_HASH_PEPPER: 'owner-a-pepper' };

	const first = createAuthRuntimeConfig({ environment, production: true, jwtSecret: '' }, features);

	const second = createAuthRuntimeConfig(
		{
			environment: { ...environment, TOKEN_HASH_PEPPER: 'owner-b-pepper' },
			production: true,
			jwtSecret: '',
		},
		features,
	);

	environment.TOKEN_HASH_PEPPER = 'changed-after-composition';
	const codes = JSON.stringify([hashRecoveryCode('recovery-code', first.tokenPepper)]);

	const account = {
		is_active: true,
		auth_version: 0,
		mfa_enabled: true,
		mfa_recovery_codes: codes,
	};

	const secrets = createMfaSecretCodec({ APP_ENV: 'local', FEATURE_MFA: 'false' });

	expect(
		completePasswordLogin(account, { mfaCode: 'recovery-code' }, secrets, first.tokenPepper),
	).toMatchObject({ ok: true, consumedRecoveryHash: expect.any(String) });
	expect(
		completePasswordLogin(account, { mfaCode: 'recovery-code' }, secrets, second.tokenPepper),
	).toEqual({ ok: false, error: 'mfa_invalid' });
	expect(first.tokenPepper).toBe('owner-a-pepper');
	expect(second.tokenPepper).toBe('owner-b-pepper');
	expect(hashApiToken('same-token', first.tokenPepper)).not.toBe(
		hashApiToken('same-token', second.tokenPepper),
	);
	expect(() =>
		createAuthRuntimeConfig({ environment: {}, production: true, jwtSecret: '' }, features),
	).toThrow('TOKEN_HASH_PEPPER');
	expect(
		createAuthRuntimeConfig(
			{ environment: {}, production: true, jwtSecret: '' },
			{ ...features, users: false },
		).tokenPepper,
	).toBe('');
});

test('THROTTLE_MAX_BUCKETS configures the owned memory store and rejects invalid bounds', async () => {
	const policy = resolveHttpResponsePolicy({ THROTTLE_MAX_BUCKETS: '1' });

	const store = createMemoryThrottleStore(policy.memoryThrottle);

	try {
		const attempt = { scope: 'login', maxAttempts: 1, decaySeconds: 60 };

		expect(await store.attempt('first', attempt)).toBe('allowed');
		expect(await store.attempt('second', attempt)).toBe('unavailable');
		expect(await store.attempt('first', attempt)).toBe('limited');
	} finally {
		store.dispose();
	}

	expect(resolveHttpResponsePolicy({}).memoryThrottle).toEqual({ maxBuckets: 10_000 });
	for (const value of ['0', '-1', '1.5', '1000001', 'invalid']) {
		expect(() => resolveHttpResponsePolicy({ THROTTLE_MAX_BUCKETS: value })).toThrow(
			'THROTTLE_MAX_BUCKETS',
		);
	}
});
