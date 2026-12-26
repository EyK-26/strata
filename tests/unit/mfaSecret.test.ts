import { describe, expect, test } from 'bun:test';

import { createMfaSecretCodec } from '#core/crypto/mfaSecret';

import { emailCipher } from '../helpers/emailCipher';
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

	test('an MFA secret is not readable as an account address', () => {
		const env = { KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

		const codec = createMfaSecretCodec(env);

		const stored = codec.protectMfaSecret('JBSWY3DPEHPK3PXP');

		expect(stored.startsWith('enc:v2:test:')).toBe(true);
		expect(codec.revealMfaSecret(stored)).toBe('JBSWY3DPEHPK3PXP');
		expect(() => emailCipher(env).revealEmail(stored)).toThrow('Cannot decrypt');
		expect(() => codec.revealMfaSecret('plain-secret')).toThrow('must be encrypted');
		expect(() => codec.revealMfaSecret('enc:v1:unsupported')).toThrow('Unable to decrypt');
	});
});
