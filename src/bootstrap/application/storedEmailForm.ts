import type { PersistenceInvocation } from '#core/contracts/persistence';
import { type FieldEncryptionKeyring, normalizeEmail } from '#core/crypto/fieldEncryption';
import { isSealedValue } from '#core/database/encryptedColumns';
import { classifyPostgresFailure } from '#core/database/errors';
import type { LogWriter } from '#core/logging/logger';

import { bootRefusal } from '../bootRefusal';

interface StoredEmail {
	readonly email: unknown;
	readonly email_lookup?: unknown;
}

function permissionDenied(error: unknown): boolean {
	for (let current = error, depth = 0; current instanceof Error && depth < 8; depth++) {
		if (classifyPostgresFailure(current)?.sqlState === '42501') {
			return true;
		}

		current = current.cause;
	}

	return false;
}

/** The keyring must still read what it wrote, or sign-in would fail for every account. */
function assertReadable(
	{ email, email_lookup }: StoredEmail,
	keyring: FieldEncryptionKeyring,
): void {
	let plain: string;

	try {
		plain = keyring.decrypt(String(email), 'users.email');
	} catch (cause) {
		throw bootRefusal(
			'users.email cannot be decrypted: KMS_ENCRYPTION_KEYRING no longer holds the key that wrote it. Restore that key, then run `bun strata encryption:rotate`.',
			{ cause },
		);
	}

	if (email_lookup !== keyring.lookup(normalizeEmail(plain), 'users.email')) {
		throw bootRefusal(
			'users.email_lookup does not match its address: lookupKey in KMS_ENCRYPTION_KEYRING is not the one that wrote it. Restore it.',
		);
	}
}

/**
 * Refuse to start over accounts stored the other way than `encryptEmail` says, or under a
 * keyring that cannot read them. It reads the oldest and newest account: a write or a rotation
 * covers the whole table, so those two show which setting wrote it. Encrypted addresses need the
 * grant to read them; a database that cannot be read otherwise is left to the readiness checks.
 */
async function assertStoredEmailForm(
	invoke: PersistenceInvocation,
	keyring: FieldEncryptionKeyring | undefined,
	logger: LogWriter,
): Promise<void> {
	const encrypted = keyring !== undefined;

	const columns = encrypted ? 'email, email_lookup' : 'email';

	let rows: readonly StoredEmail[];

	try {
		rows = await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'boot.account-emails' } },
			({ database }) =>
				database.execute<StoredEmail & Record<string, unknown>>({
					text: `(SELECT ${columns} FROM users ORDER BY id LIMIT 1) UNION ALL (SELECT ${columns} FROM users ORDER BY id DESC LIMIT 1)`,
					params: [],
				}),
		);
	} catch (error) {
		if (encrypted && permissionDenied(error)) {
			throw bootRefusal(
				`Cannot read accounts at start: GRANT SELECT (id, ${columns}) ON users to its database role (the operations role with workspaces).`,
				{ cause: error },
			);
		}

		logger.debug('Could not read the stored form of account emails at start.', { error });

		return;
	}

	if (!rows.every(({ email }) => isSealedValue(String(email)) === encrypted)) {
		throw bootRefusal(
			encrypted
				? 'encryptEmail is on, but users.email holds addresses in plaintext. Run `bun strata encryption:rotate`.'
				: 'users.email holds encrypted addresses, but encryptEmail is off. Set encryptEmail: true in defineAuth.',
		);
	}

	if (keyring) {
		for (const row of rows) {
			assertReadable(row, keyring);
		}
	}
}

export { assertStoredEmailForm };
