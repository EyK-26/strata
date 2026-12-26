import { expect, test } from 'bun:test';
import { createCipheriv } from 'node:crypto';

import {
	createFieldEncryptionKeyring,
	type FieldEncryptionKeyringOptions,
	hashLookupValue,
} from '#core/crypto/fieldEncryption';

const original = Buffer.alloc(32, 11);

const next = Buffer.alloc(32, 22);

const config = (): FieldEncryptionKeyringOptions => ({
	activeKeyId: 'old',
	encryptionKeys: { old: original, next },
	lookupKey: Buffer.alloc(32, 33),
});

test('identified writes, retained reads and pinned lookups survive write-key rotation', () => {
	const old = createFieldEncryptionKeyring(config());

	const rotated = createFieldEncryptionKeyring({ ...config(), activeKeyId: 'next' });

	for (const value of ['', 'user@example.test', 'JBSWY3DPEHPK3PXP', 'é🙂']) {
		const existing = old.encrypt(value, 'email');

		const current = rotated.encrypt(value, 'email');

		expect(existing.startsWith('enc:v2:old:')).toBe(true);
		expect(current.startsWith('enc:v2:next:')).toBe(true);
		for (const encrypted of [existing, current]) {
			expect(rotated.decrypt(encrypted, 'email')).toBe(value);
		}

		expect(rotated.lookup(value, 'email')).toBe(old.lookup(value, 'email'));
		expect(rotated.lookup(value, 'email')).toBe(
			hashLookupValue(`email\0${value}`, Buffer.alloc(32, 33)),
		);
		// Each column has its own lookup space.
		expect(rotated.lookup(value, 'users.passport')).not.toBe(rotated.lookup(value, 'email'));
		expect(rotated.encrypt(value, 'email')).not.toBe(current);
	}

	const rollback = createFieldEncryptionKeyring(config());

	expect(rollback.decrypt(rotated.encrypt('value', 'mfa'), 'mfa')).toBe('value');
	const retired = createFieldEncryptionKeyring({
		activeKeyId: 'next',
		encryptionKeys: { next },
		lookupKey: Buffer.alloc(32, 33),
	});

	expect(() => retired.decrypt(old.encrypt('private', 'email'), 'email')).toThrow(
		'Unable to decrypt',
	);
	expect(() => retired.decrypt('enc:v1:unsupported', 'email')).toThrow('Unable to decrypt');
});
test('GCM authenticates key identifier, purpose, ciphertext, IV and full tag', () => {
	const ring = createFieldEncryptionKeyring({
		...config(),
		encryptionKeys: { old: original, alias: original },
	});

	const stored = ring.encrypt('private', 'email');

	expect(() => ring.decrypt(stored, 'mfa')).toThrow('Unable to decrypt');
	expect(() => ring.decrypt(stored.replace(':old:', ':alias:'), 'email')).toThrow(
		'Unable to decrypt',
	);
	const encoded = stored.split(':')[3] ?? '';

	for (const offset of [0, 12, Buffer.from(encoded, 'base64').length - 1]) {
		const payload = Buffer.from(encoded, 'base64');

		payload[offset] = (payload[offset] ?? 0) ^ 1;
		expect(() => ring.decrypt(`enc:v2:old:${payload.toString('base64')}`, 'email')).toThrow(
			'Unable to decrypt',
		);
	}

	for (const value of [
		'plaintext',
		'enc:v3:old:any',
		'enc:v2:missing:any',
		'enc:v2:old:!!!!',
		'enc:v2:old:AA==',
		`${stored}:extra`,
		`${stored} `,
		'enc:v1:AA==',
		`enc:v2:old:${Buffer.alloc(28).toString('base64')}`,
	]) {
		expect(() => ring.decrypt(value, 'email')).toThrow('Unable to decrypt encrypted field.');
	}

	expect(() => ring.encrypt('private', 'bad:purpose')).toThrow('Invalid field encryption purpose');
	expect(() => ring.decrypt(stored, '')).toThrow('Invalid field encryption purpose');
});
test('keyring configuration fails closed and takes immutable copies', () => {
	for (const options of [
		{ ...config(), encryptionKeys: {} },
		{
			...config(),
			encryptionKeys: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, original])),
		},
		{ ...config(), encryptionKeys: { 'bad:id': original } },
		{ ...config(), activeKeyId: 'missing' },
		{ ...config(), lookupKey: Buffer.alloc(31) },
		{ ...config(), lookupKey: original },
		{ ...config(), lookupKey: next },
		{ ...config(), encryptionKeys: { old: Buffer.alloc(31) } },
		{ ...config(), lookupKey: 'not bytes' as unknown as Uint8Array },
	]) {
		expect(() => createFieldEncryptionKeyring(options)).toThrow();
	}

	const mutable = Buffer.alloc(32, 7);

	const mutableLookup = Buffer.alloc(32, 33);

	const options = {
		activeKeyId: 'old',
		encryptionKeys: { old: mutable },
		lookupKey: mutableLookup,
	};

	const ring = createFieldEncryptionKeyring(options);

	const ciphertext = ring.encrypt('private', 'email');

	const hash = ring.lookup('private', 'email');

	mutable.fill(9);
	mutableLookup.fill(10);
	options.activeKeyId = 'other';
	options.encryptionKeys.old = next;
	expect(ring.decrypt(ciphertext, 'email')).toBe('private');
	expect(ring.lookup('private', 'email')).toBe(hash);
	expect(Object.isFrozen(ring)).toBe(true);
});

test('previous secure v2 envelopes remain readable under the versioned configuration', () => {
	const iv = Buffer.alloc(12, 9);

	const cipher = createCipheriv('aes-256-gcm', original, iv, { authTagLength: 16 });

	cipher.setAAD(Buffer.from('strata:field:v2:old:email'));
	const encrypted = Buffer.concat([cipher.update('existing@example.test', 'utf8'), cipher.final()]);

	const payload = Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString('base64');

	const rotated = createFieldEncryptionKeyring({ ...config(), activeKeyId: 'next' });

	expect(rotated.decrypt(`enc:v2:old:${payload}`, 'email')).toBe('existing@example.test');
});
