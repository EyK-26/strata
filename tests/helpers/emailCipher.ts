import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { encryptedColumnsOf, TableCipher } from '#core/database/encryptedColumns';

/** How an application with `encryptEmail` stores and reads account addresses. */
export function emailCipher(environment: Readonly<Record<string, string | undefined>>) {
	const configured = resolveFieldEncryptionKeyring(environment);

	if (!configured) {
		throw new Error('Set KMS_ENCRYPTION_KEYRING.');
	}

	const cipher = new TableCipher(
		'users',
		'id',
		encryptedColumnsOf(undefined, true),
		configured.keyring,
	);

	const emailLookupForQuery = (email: string): string =>
		cipher.lookup('email', email.trim().toLowerCase());

	return Object.freeze({
		protectEmail(email: string) {
			const stored = cipher.seal({ email: email.trim().toLowerCase() } as {
				email: string;
				email_lookup?: string;
			});

			return { storedEmail: stored.email, emailLookup: String(stored.email_lookup) };
		},
		revealEmail: (stored: string): string => cipher.open({ email: stored }).email,
		emailLookupForQuery,
		/** The condition of a query on `users` that finds an address. */
		byEmail: (email: string): Record<string, string> => ({
			email_lookup: emailLookupForQuery(email),
		}),
	});
}
