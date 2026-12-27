import { resourceService, type ServiceDeclaration } from '#core/contracts/services';
import { createServiceToken, type ServiceToken } from '#core/contracts/token';
import { type FieldEncryptionKeyring, normalizeEmail } from '#core/crypto/fieldEncryption';
import { isSealedValue } from '#core/database/encryptedColumns';
import { classifyPostgresFailure } from '#core/database/errors';
import type { DatabaseManager } from '#core/database/manager';
import type { SqlStatement } from '#core/database/session';
import type { LogWriter } from '#core/logging/logger';

import { bootRefusal } from '../bootRefusal';

interface StoredEmail {
	readonly email: unknown;
	readonly email_lookup?: unknown;
}

function sqlState(error: unknown): string | undefined {
	for (let current = error, depth = 0; current instanceof Error && depth < 8; depth++) {
		const state = classifyPostgresFailure(current)?.sqlState;

		if (state) {
			return state;
		}

		current = current.cause;
	}

	return undefined;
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
 * covers the whole table, so those two show which setting wrote it. Without the table there is
 * nothing to check, and only encrypted addresses require the grant to read them. Any other failure
 * to read refuses.
 */
async function assertStoredEmailForm(
	read: (statement: SqlStatement) => Promise<readonly StoredEmail[]>,
	keyring: FieldEncryptionKeyring | undefined,
	logger: LogWriter,
): Promise<void> {
	const encrypted = keyring !== undefined;

	const columns = encrypted ? 'email, email_lookup' : 'email';

	let rows: readonly StoredEmail[];

	try {
		rows = await read({
			text: `(SELECT ${columns} FROM users ORDER BY id LIMIT 1) UNION ALL (SELECT ${columns} FROM users ORDER BY id DESC LIMIT 1)`,
			params: [],
		});
	} catch (error) {
		const state = sqlState(error);

		if (encrypted && state === '42501') {
			throw bootRefusal(
				`Cannot read accounts at start: GRANT SELECT (id, ${columns}) ON users to its database role (the operations role with workspaces).`,
				{ cause: error },
			);
		}

		// No users table, or no grant to read plaintext addresses.
		if (state !== '42P01' && state !== '42501') {
			throw error;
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

/** Runs the check before any transport is admitted, over the connection that reads all accounts. */
function createStoredEmailReadiness(
	database: ServiceToken<DatabaseManager>,
	keyring: () => FieldEncryptionKeyring | undefined,
	logger: LogWriter,
): ServiceDeclaration {
	return resourceService(createServiceToken<boolean>('accounts.email-form'), {
		lifetime: 'application',
		dependencies: [database] as const,
		create: (manager) => ({
			name: 'accounts.email-form',
			async open(signal) {
				try {
					await assertStoredEmailForm(
						async (statement) =>
							manager.connection().execute<Record<'email' | 'email_lookup', unknown>>(statement, {
								signal,
								cancel: signal,
							}),
						keyring(),
						logger,
					);

					return { ok: true as const, value: true };
				} catch (error) {
					return { ok: false as const, error, disposition: 'not-acquired' as const };
				}
			},
			close: () => undefined,
		}),
	});
}

export { assertStoredEmailForm, createStoredEmailReadiness };
