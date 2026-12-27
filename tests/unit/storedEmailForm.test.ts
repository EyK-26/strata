import { expect, test } from 'bun:test';

import { createFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';

import { assertStoredEmailForm } from '../../src/bootstrap/application/storedEmailForm';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function keyring(activeKeyId: string, lookupByte = 51) {
	return createFieldEncryptionKeyring({
		activeKeyId,
		encryptionKeys: { [activeKeyId]: Buffer.alloc(32, 17) },
		lookupKey: Buffer.alloc(32, lookupByte),
	});
}

const keys = keyring('first');

const sealed = {
	email: keys.encrypt('a@example.test', 'users.email'),
	email_lookup: keys.lookup('a@example.test', 'users.email'),
};

function reading(rows: readonly { email?: unknown }[] | Error) {
	return async () => {
		if (rows instanceof Error) {
			throw rows;
		}

		return rows as readonly { email: unknown }[];
	};
}

function failure(state: string): Error {
	return new Error('wrapped', {
		cause: Object.assign(new Error('refused by the server'), {
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: state,
		}),
	});
}

const denied = failure('42501');

const plain = { email: 'a@example.test' };

test.each([
	['no accounts', [], keys],
	['no accounts', [], undefined],
	['encrypted accounts', [sealed, sealed], keys],
	['plaintext accounts', [plain], undefined],
	['an address that begins like ciphertext', [{ email: 'enc:v2:a@example.test' }], undefined],
	['a database without the users table', failure('42P01'), keys],
] as const)('starts over %s with encryptEmail %#', async (_, rows, given) => {
	for (const login of ['operations', 'runtime'] as const) {
		await expect(
			assertStoredEmailForm(reading(rows), login, given, silent),
		).resolves.toBeUndefined();
	}
});

test('the operations login needs no grant to read plaintext accounts; the runtime login does', async () => {
	await expect(
		assertStoredEmailForm(reading(denied), 'operations', undefined, silent),
	).resolves.toBeUndefined();
	await expect(
		assertStoredEmailForm(reading(denied), 'runtime', undefined, silent),
	).rejects.toThrow('GRANT SELECT (id, email) ON users');
});

test.each([
	['plaintext under encryptEmail', [sealed, plain], keys, 'Run `bun strata encryption:rotate`.'],
	['ciphertext without it', [sealed], undefined, 'Set encryptEmail: true in defineAuth.'],
	['a dropped key', [sealed], keyring('second'), 'no longer holds the key'],
	['a changed lookupKey', [sealed], keyring('first', 52), 'lookupKey in KMS_ENCRYPTION_KEYRING'],
	['a missing grant', denied, keys, 'GRANT SELECT (id, email, email_lookup) ON users'],
] as const)('refuses %s', async (_, rows, given, fix) => {
	for (const login of ['operations', 'runtime'] as const) {
		await expect(assertStoredEmailForm(reading(rows), login, given, silent)).rejects.toThrow(fix);
	}
});

test.each([
	['a missing column', failure('42703')],
	['an error that is not from the server', new Error('connection lost')],
])('refuses %s', async (_, error) => {
	for (const given of [keys, undefined]) {
		await expect(assertStoredEmailForm(reading(error), 'operations', given, silent)).rejects.toBe(
			error,
		);
	}
});
