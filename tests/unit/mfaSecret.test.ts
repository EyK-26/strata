import { describe, expect, test } from 'bun:test';

import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';

import { encryptionKeyring } from '../helpers/encryptionKeyring';

describe('mfaSecret', () => {
	test('requires a keyring for an enabled feature and never falls back to plaintext', () => {
		expect(() => createMfaSecretCodec({})).toThrow('KMS_ENCRYPTION_KEYRING');
		const codec = createMfaSecretCodec({}, { required: false });

		expect(() => codec.protectMfaSecret('JBSWY3DPEHPK3PXP')).toThrow('KMS_ENCRYPTION_KEYRING');
		expect(() => codec.revealMfaSecret('enc:v2:missing:value')).toThrow('KMS_ENCRYPTION_KEYRING');
		expect(codec.revealMfaSecret(null)).toBeNull();
		expect(codec.revealMfaSecret(undefined)).toBeNull();
		for (const APP_ENV of ['local', 'production']) {
			expect(() =>
				createMfaSecretCodec({ APP_ENV }, { required: false }).revealMfaSecret('plain-secret'),
			).toThrow('must be encrypted');
		}
	});

	test('always encrypts MFA even when email encryption is disabled', () => {
		for (const FEATURE_FIELD_ENCRYPTION of ['false', undefined]) {
			const env = { KMS_ENCRYPTION_KEYRING: encryptionKeyring(), FEATURE_FIELD_ENCRYPTION };

			const codec = createMfaSecretCodec(env);

			const stored = codec.protectMfaSecret('JBSWY3DPEHPK3PXP');

			expect(stored.startsWith('enc:v2:test:')).toBe(true);
			expect(codec.revealMfaSecret(stored)).toBe('JBSWY3DPEHPK3PXP');
			expect(() => createFieldEncryptionCodec(env).revealEmail(stored)).toThrow(
				'Unable to decrypt',
			);
			expect(() => codec.revealMfaSecret('plain-secret')).toThrow('must be encrypted');
			expect(() => codec.revealMfaSecret('enc:v1:unsupported')).toThrow('Unable to decrypt');
		}
	});
});
