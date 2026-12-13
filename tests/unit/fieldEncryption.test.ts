import { describe, expect, test } from 'bun:test';

import {
	createFieldEncryptionCodec,
	emailLookupForQuery,
	isFieldEncryptionEnabled,
	protectEmail,
	revealEmail,
} from '@getstrata/core/crypto/fieldEncryption';

import { encryptionKeyring } from '../helpers/encryptionKeyring';

describe('fieldEncryption', () => {
	const env = { KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

	test('encrypts normalized emails with randomized ciphertext and deterministic lookups', () => {
		const codec = createFieldEncryptionCodec(env);

		const first = protectEmail(' Admin@Strata.test ', codec);

		const second = protectEmail('admin@strata.test', codec);

		expect(first.storedEmail.startsWith('enc:v2:test:')).toBe(true);
		expect(first.storedEmail).not.toBe(second.storedEmail);
		expect(first.emailLookup).toBe(second.emailLookup);
		expect(first.emailLookup).not.toBe('admin@strata.test');
		expect(revealEmail(first.storedEmail, codec)).toBe('admin@strata.test');
		expect(emailLookupForQuery('ADMIN@strata.test', codec)).toBe(first.emailLookup);
	});

	test('leaves normalized plaintext when encryption is disabled or not configured', () => {
		for (const options of [{}, { ...env, FEATURE_FIELD_ENCRYPTION: 'false' }]) {
			const codec = createFieldEncryptionCodec(options);

			expect(isFieldEncryptionEnabled(codec)).toBe(false);
			expect(protectEmail(' Plain@Example.com ', codec)).toEqual({
				storedEmail: 'plain@example.com',
				emailLookup: 'plain@example.com',
			});
			expect(revealEmail('plain@example.com', codec)).toBe('plain@example.com');
			expect(emailLookupForQuery('Plain@Example.com', codec)).toBe('plain@example.com');
		}
	});

	test('requires keys for enabled encryption and uses configured keys by default', () => {
		expect(isFieldEncryptionEnabled(createFieldEncryptionCodec(env))).toBe(true);
		expect(
			isFieldEncryptionEnabled(
				createFieldEncryptionCodec({
					...env,
					FEATURE_FIELD_ENCRYPTION: 'true',
				}),
			),
		).toBe(true);
		expect(() => createFieldEncryptionCodec({ FEATURE_FIELD_ENCRYPTION: 'true' })).toThrow(
			'Field encryption requires KMS_ENCRYPTION_KEYRING.',
		);
	});

	test('reads with writes disabled and rejects unconfigured ciphertext', () => {
		const stored = createFieldEncryptionCodec(env).protectEmail('user@example.test').storedEmail;

		expect(
			createFieldEncryptionCodec({ ...env, FEATURE_FIELD_ENCRYPTION: 'false' }).revealEmail(stored),
		).toBe('user@example.test');
		for (const value of [stored, 'enc:v1:unsupported', 'enc:v3:unknown']) {
			expect(() => createFieldEncryptionCodec({}).revealEmail(value)).toThrow(
				'Encrypted fields require KMS_ENCRYPTION_KEYRING.',
			);
		}
	});
});
