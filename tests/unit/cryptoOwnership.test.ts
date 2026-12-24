import { expect, test } from 'bun:test';

import { BasicAuthGuard } from '@getstrata/core/auth/basicAuthGuard';
import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { generateTotp } from '@getstrata/core/security/totp';

import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { restoreEnvVar } from '../helpers/restoreEnv';

test('interleaved crypto owners retain keyrings and feature flags and reject plaintext MFA', () => {
	const firstEnv = {
		KMS_ENCRYPTION_KEYRING: encryptionKeyring('11'.repeat(32)),
		FEATURE_FIELD_ENCRYPTION: 'true',
		APP_ENV: 'production',
	};

	const secondEnv = {
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			activeKeyId: 'second',
			encryptionKeys: { second: '22'.repeat(32) },
			lookupKey: '33'.repeat(32),
			version: 2,
		}),
		FEATURE_FIELD_ENCRYPTION: 'true',
		APP_ENV: 'test',
	};

	const first = createFieldEncryptionCodec(firstEnv);

	const second = createFieldEncryptionCodec(secondEnv);

	const firstMfa = createMfaSecretCodec(firstEnv);

	const secondMfa = createMfaSecretCodec(secondEnv);

	// MFA is on unless FEATURE_MFA=false; an MFA-free application has no keyring to capture.
	expect(() => createMfaSecretCodec({ APP_ENV: 'production' })).toThrow('KMS_ENCRYPTION_KEYRING');
	const plaintextPolicy = { APP_ENV: 'production', FEATURE_MFA: 'false' };

	const productionMfa = createMfaSecretCodec(plaintextPolicy);

	const developmentMfa = createMfaSecretCodec({ APP_ENV: 'test', FEATURE_MFA: 'false' });

	firstEnv.KMS_ENCRYPTION_KEYRING = 'invalid';
	firstEnv.FEATURE_FIELD_ENCRYPTION = 'false';
	secondEnv.KMS_ENCRYPTION_KEYRING = 'invalid';
	plaintextPolicy.APP_ENV = 'test';
	for (const [fields, secrets, prefix] of [
		[first, firstMfa, 'enc:v2:test:'],
		[second, secondMfa, 'enc:v2:second:'],
	] as const) {
		const value = fields.protectEmail(' User@Example.test ');

		expect(value.storedEmail.startsWith(prefix)).toBe(true);
		expect(fields.revealEmail(value.storedEmail)).toBe('user@example.test');
		expect(fields.emailLookupForQuery('USER@example.test')).toBe(value.emailLookup);
		expect(secrets.revealMfaSecret(secrets.protectMfaSecret('secret'))).toBe('secret');
	}

	expect(() => productionMfa.revealMfaSecret('legacy-plaintext')).toThrow('must be encrypted');
	expect(() => developmentMfa.revealMfaSecret('legacy-plaintext')).toThrow('must be encrypted');
	expect(() => createFieldEncryptionCodec(firstEnv)).toThrow('KMS_ENCRYPTION_KEYRING');
	expect(() => createMfaSecretCodec(secondEnv)).toThrow('KMS_ENCRYPTION_KEYRING');
});

test("Basic authentication receives each application's captured MFA codec despite ambient key changes", async () => {
	const secret = 'JBSWY3DPEHPK3PXP';

	const codecs = [
		createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring('11'.repeat(32)) }),
		createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: encryptionKeyring('22'.repeat(32)) }),
	];

	const guards = codecs.map((mfaSecrets, index) => {
		const record = {
			id: index + 1,
			role: 'member',
			is_active: true,
			auth_version: 0,
			mfa_enabled: true,
			mfa_secret: mfaSecrets.protectMfaSecret(secret),
		};

		return new BasicAuthGuard({
			mfaSecrets,
			accounts: { findByIdOrThrow: async () => record },
			credentials: {
				verifyCredentials: async () => ({ isActive: true, authVersion: 0, id: record.id }),
			},
			persistRecovery: async () => false,
			persistTotp: async () => true,
		});
	});

	const previous = process.env.KMS_ENCRYPTION_KEYRING;

	process.env.KMS_ENCRYPTION_KEYRING = 'invalid-after-assembly';
	try {
		for (const index of [0, 1, 0, 1]) {
			const authenticated = await guards[index]?.resolve(
				new Request('http://fixture.test', {
					headers: {
						authorization: `Basic ${btoa('user@example.test:password')}`,
						'x-mfa-code': generateTotp(secret),
					},
				}),
			);

			expect(authenticated?.id).toBe(index + 1);
		}
	} finally {
		restoreEnvVar('KMS_ENCRYPTION_KEYRING', previous);
	}
});
