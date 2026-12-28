import { MFA_PURPOSE, webhookPurpose } from '../crypto/fieldEncryption';

import { registeredCiphers } from './ormInternal';
import type { DatabaseSession, TransactionSession } from './session';

/** One column the keyring encrypts. */
interface EncryptedStore {
	readonly table: string;
	readonly primaryKey: string;
	readonly column: string;
	/** A column holding the keyed hash of the value. */
	readonly lookup?: string | undefined;
	readonly normalize?: ((value: string) => string) | undefined;
	/** A declared column may hold plaintext written before the declaration; rotation encrypts it. */
	readonly plaintext: boolean;
	/** Columns the purpose is derived from. */
	readonly context: readonly string[];
	purpose(row: Readonly<Record<string, unknown>>): string;
}

interface EncryptedStoreSelection {
	/** Accounts with MFA keep `users.mfa_secret`. */
	readonly mfa: boolean;
	/** Outbound webhooks keep a signing secret per subscription. */
	readonly webhooks: boolean;
	readonly workspaces: boolean;
}

/**
 * Everything an application encrypts with its keyring, which is what `encryption:rotate`
 * re-encrypts. A new use of the keyring belongs in this list.
 */
function encryptedStores(
	session: DatabaseSession | TransactionSession,
	{ mfa, webhooks, workspaces }: EncryptedStoreSelection,
): EncryptedStore[] {
	const stores: EncryptedStore[] = [...registeredCiphers(session).values()].flatMap((cipher) =>
		[...cipher.columns].map(([column, { lookup, normalize }]) => ({
			table: cipher.table,
			primaryKey: cipher.primaryKey,
			column,
			lookup,
			normalize,
			plaintext: true,
			context: [],
			purpose: () => cipher.purpose(column),
		})),
	);

	if (mfa) {
		stores.push({
			table: 'users',
			primaryKey: 'id',
			column: 'mfa_secret',
			plaintext: false,
			context: [],
			purpose: () => MFA_PURPOSE,
		});
	}

	if (webhooks) {
		stores.push({
			table: 'webhooks',
			primaryKey: 'id',
			column: 'secret',
			plaintext: false,
			context: workspaces ? ['workspace_id'] : [],
			purpose: (row) => webhookPurpose(row.workspace_id),
		});
	}

	return stores;
}

export type { EncryptedStore };
export { encryptedStores };
