import { expect, test } from 'bun:test';

import type { PersistenceInvocation } from '#core/contracts/persistence';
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

function reading(rows: readonly object[] | Error): PersistenceInvocation {
	return (async () => {
		if (rows instanceof Error) {
			throw rows;
		}

		return rows;
	}) as unknown as PersistenceInvocation;
}

const denied = new Error('wrapped', {
	cause: Object.assign(new Error('permission denied'), {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno: '42501',
	}),
});

const plain = { email: 'a@example.test' };

test.each([
	['no accounts', [], keys],
	['no accounts', [], undefined],
	['encrypted accounts', [sealed, sealed], keys],
	['plaintext accounts', [plain], undefined],
	['an address that begins like ciphertext', [{ email: 'enc:v2:a@example.test' }], undefined],
	['a database that cannot be read', new Error('no table'), keys],
	['accounts it has no grant to read', denied, undefined],
] as const)('starts over %s with encryptEmail %#', async (_, rows, given) => {
	await expect(assertStoredEmailForm(reading(rows), given, silent)).resolves.toBeUndefined();
});

test.each([
	['plaintext under encryptEmail', [sealed, plain], keys, 'Run `bun strata encryption:rotate`.'],
	['ciphertext without it', [sealed], undefined, 'Set encryptEmail: true in defineAuth.'],
	['a dropped key', [sealed], keyring('second'), 'no longer holds the key'],
	['a changed lookupKey', [sealed], keyring('first', 52), 'lookupKey in KMS_ENCRYPTION_KEYRING'],
	['a missing grant', denied, keys, 'GRANT SELECT (id, email, email_lookup) ON users'],
] as const)('refuses %s', async (_, rows, given, fix) => {
	await expect(assertStoredEmailForm(reading(rows), given, silent)).rejects.toThrow(fix);
});
