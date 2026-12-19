import { isValidAuthVersion } from '@getstrata/core/auth/accountState';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import { verifyAccountPassword } from '@getstrata/core/auth/password';
import { hashApiToken, readApiToken } from '@getstrata/core/auth/tokenHash';
import {
	AuthAccountNotFoundError,
	type AuthUserDirectory,
	type AuthUserRecord,
} from '@getstrata/core/contracts/authUserDirectory';
import type { ScopedPolicy, SelectedSession } from '@getstrata/core/contracts/persistence';
import type { AnyModelClass, AuthoredModelClass, Model } from '@getstrata/core/database/model';

// Only the model identity and the columns consumed by this adapter are required.
// Application models retain their own additional fields and methods.
type AccountModel<R extends { id: number }> = AnyModelClass &
	Omit<AuthoredModelClass<R, 'id', Model<R, 'id'>>, 'prototype'>;

type Stamp = Date | string | null;

interface AccountColumns {
	id: number;
	name: string;
	email: string;
	email_lookup?: string | null;
	is_admin: boolean;
	is_active: boolean;
	auth_version: number;
	password: string;
	email_verified_at: Stamp;
	session_valid_after: Stamp;
	mfa_enabled?: boolean;
	mfa_secret?: string | null;
	mfa_recovery_codes?: string | null;
	mfa_last_totp_step?: string | null;
	tenant_id?: number;
}

interface TokenColumns {
	id: number;
	user_id: number;
	tenant_id?: number | null;
	name?: string;
	token_hash: string;
	last_used_at: Stamp;
	expires_at: Stamp;
	abilities: string;
}

interface OneTimeTokenColumns {
	id: number;
	purpose: string;
	user_id: number;
	token_hash: string;
	expires_at: Stamp;
	consumed_at: Stamp;
}

export interface AccountModels {
	readonly model: AccountModel<AccountColumns>;
	readonly tokenModel?: AccountModel<TokenColumns>;
	/** Signed-link proofs for email verification and password reset (`auth_one_time_tokens`). */
	readonly oneTimeTokenModel: AccountModel<OneTimeTokenColumns>;
	readonly rls: boolean;
	/**
	 * The users table has an `email_lookup` column: account lookups, uniqueness and the RLS
	 * identifier use it, and field encryption can store `email` as ciphertext.
	 */
	readonly emailLookup?: boolean;
	/** The users table has the MFA columns (`mfa_secret`, `mfa_enabled`, ...). */
	readonly mfa?: boolean;
	/** The users table has a `tenant_id` column that new accounts take from the request. */
	readonly tenantColumn?: boolean;
	/** The passkey tables exist; a password reset or account claim removes the passkeys. */
	readonly passkeys?: boolean;
}

/** The stored form of an email: ciphertext and its lookup, or the normalized plaintext alone. */
export interface AccountEmailColumns {
	readonly email: string;
	readonly email_lookup?: string;
}

/** How account emails are stored and found. `createFieldEncryptionCodec` satisfies it. */
export interface AccountEmailCodec {
	isFieldEncryptionEnabled(): boolean;
	protectEmail(email: string): { storedEmail: string; emailLookup: string };
	revealEmail(storedEmail: string): string;
	emailLookupForQuery(email: string): string;
}

function normalizeAccountEmail(email: string): string {
	return email.trim().toLowerCase();
}

export function accountRole(admin: unknown, mfa: unknown, verified: unknown) {
	return admin === true && mfa === true && verified ? 'admin' : 'member';
}

type LoadedUser = {
	get(
		key:
			| 'id'
			| 'name'
			| 'email'
			| 'is_admin'
			| 'email_verified_at'
			| 'password'
			| 'session_valid_after'
			| 'is_active'
			| 'auth_version'
			| 'mfa_enabled'
			| 'mfa_secret'
			| 'mfa_recovery_codes',
	): unknown;
};

function asTimestamp(value: unknown): Date | string | null {
	return value instanceof Date || typeof value === 'string' ? value : null;
}

function asNullableString(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

export type AccountRecord = AuthUserRecord & { is_active: boolean; auth_version: number };

/** The epoch of a row whose stored epoch is missing or invalid: it never matches a credential. */
const INVALID_AUTH_VERSION = -1;

/**
 * A row whose stored state is missing or of another type reads as an inactive account, so
 * every path denies it exactly as it denies a deactivated one: sign-in reports
 * `account_inactive`, guards authenticate no one and nothing is issued. Its epoch is kept when
 * valid and otherwise is -1, which no credential carries.
 */
function mapUserRow(user: LoadedUser, emails: AccountEmailCodec): AccountRecord {
	const version = user.get('auth_version');

	const epoch = isValidAuthVersion(version) ? version : INVALID_AUTH_VERSION;

	return {
		is_active: user.get('is_active') === true && epoch !== INVALID_AUTH_VERSION,
		auth_version: epoch,
		id: Number(user.get('id')),
		name: String(user.get('name') ?? ''),
		email: emails.revealEmail(String(user.get('email') ?? '')),
		role: accountRole(user.get('is_admin'), user.get('mfa_enabled'), user.get('email_verified_at')),
		email_verified_at: asTimestamp(user.get('email_verified_at')),
		password: String(user.get('password') ?? ''),
		mfa_enabled: user.get('mfa_enabled') === true,
		mfa_secret: asNullableString(user.get('mfa_secret')),
		mfa_recovery_codes: asNullableString(user.get('mfa_recovery_codes')),
		session_valid_after: asTimestamp(user.get('session_valid_after')),
	};
}

export interface AccountPersistence {
	readonly database: SelectedSession;
	readonly policy: ScopedPolicy;
}

export function defineAccountDirectory({
	model: User,
	tokenModel: ApiToken,
	oneTimeTokenModel: OneTimeToken,
	rls,
	emailLookup = false,
	mfa = false,
	tenantColumn = false,
	passkeys = false,
}: AccountModels) {
	// Account workflows store reset, verification and other one-time proofs through this model;
	// a directory without it would fail on the first account action instead of at boot.
	const oneTimeTokenModel: unknown = OneTimeToken;

	if (typeof oneTimeTokenModel !== 'function') {
		throw new TypeError('defineAccountDirectory requires oneTimeTokenModel.');
	}

	function withAuthIdentifier<T>(
		ports: AccountPersistence,
		identifier: string | number,
		work: (database: SelectedSession) => T | Promise<T>,
	): Promise<T> {
		if (
			!(typeof identifier === 'number'
				? Number.isSafeInteger(identifier) && identifier > 0
				: typeof identifier === 'string' && identifier.trim().length > 0)
		) {
			throw new TypeError('Auth operation requires a validated row identifier.');
		}

		return rls
			? ports.policy.run(ports.database, { kind: 'identifier', identifier }, work)
			: ports.database.transaction(work);
	}

	/** Column values that store an email: ciphertext and its lookup, or the normalized plaintext. */
	function emailColumns(email: string, emails: AccountEmailCodec): AccountEmailColumns {
		const { storedEmail, emailLookup: lookup } = emails.protectEmail(email);

		return emailLookup
			? { email: storedEmail, email_lookup: lookup }
			: { email: normalizeAccountEmail(email) };
	}

	/** The predicate that finds an account by email. */
	function emailWhere(email: string, emails: AccountEmailCodec) {
		return emailLookup
			? { email_lookup: emails.emailLookupForQuery(email) }
			: { email: normalizeAccountEmail(email) };
	}

	/** The RLS bypass identifier that pins an account by email. */
	function emailIdentifier(email: string, emails: AccountEmailCodec): string {
		return emailLookup ? emails.emailLookupForQuery(email) : normalizeAccountEmail(email);
	}

	function createAccountDirectory(
		ports: AccountPersistence,
		tokenPepper: string,
		emails: AccountEmailCodec,
	) {
		async function findUserById(id: number) {
			return await withAuthIdentifier(ports, id, async (database) => {
				const user = await database.model(User).find(id);

				if (!user) {
					throw new AuthAccountNotFoundError();
				}

				return mapUserRow(user, emails);
			});
		}

		async function findUserByEmail(email: string) {
			return await withAuthIdentifier(ports, emailIdentifier(email, emails), async (database) => {
				const user = await database.model(User).where(emailWhere(email, emails)).first();

				return user ? mapUserRow(user, emails) : null;
			});
		}

		return {
			async resolveUserFromToken(token: string) {
				if (!ApiToken || !token || token.split('.').length === 3) {
					return null;
				}

				const hashed = hashApiToken(token, tokenPepper);

				const tokenRow = await withAuthIdentifier(ports, hashed, async (database) => {
					return await database.model(ApiToken).where({ token_hash: hashed }).first();
				});

				if (!tokenRow) {
					return null;
				}

				const credential = readApiToken(tokenRow);

				if (!credential) {
					return null;
				}

				const user_id = Number(tokenRow.get('user_id'));

				const user = await withAuthIdentifier(ports, user_id, async (database) => {
					const account = await database.model(User).find(user_id);

					if (!account || !mapUserRow(account, emails).is_active) {
						return null;
					}

					// Coalesce writes during bursts. A concurrent touch must never move the timestamp backwards.
					if (credential.touch) {
						await database
							.model(ApiToken)
							.repository()
							.updateWhere(
								{
									last_used_at: database.dialect.timestampValue(new Date()),
								},
								{
									where: {
										id: tokenRow.get('id'),
										user_id,
										token_hash: hashed,
										last_used_at: tokenRow.get('last_used_at'),
									},
								},
							);
					}

					return account;
				});

				if (!user) {
					return null;
				}

				const record = mapUserRow(user, emails);

				return {
					id: user_id,
					isActive: record.is_active,
					authVersion: record.auth_version,
					role: record.role,
					mfaEnabled: record.mfa_enabled === true,
					abilities: credential.abilities,
					tokenId: Number(tokenRow.get('id')),
					emailVerifiedAt: asTimestamp(user.get('email_verified_at')),
				};
			},

			findByIdOrThrow: findUserById,

			findByEmail: findUserByEmail,

			async verifyCredentials(email: string, password: string): Promise<AuthUser | null> {
				const user = await findUserByEmail(email);

				const verified = await verifyAccountPassword(password, user?.password);

				if (!user?.is_active || !verified) {
					return null;
				}

				if ('mfa_enabled' in user && user.mfa_enabled) {
					return null;
				}

				return {
					id: user.id,
					isActive: user.is_active,
					authVersion: user.auth_version,
					role: user.role,
					emailVerifiedAt: user.email_verified_at ?? null,
				};
			},
		} satisfies AuthUserDirectory;
	}

	async function runWithLockedAuthUser<T>(
		ports: AccountPersistence,
		id: number,
		operation: (record: AccountRecord | null, child: AccountPersistence) => Promise<T>,
		emails: AccountEmailCodec,
	): Promise<T> {
		return withAuthIdentifier(ports, id, async (database) => {
			const user = await database.model(User).where({ id }).lockForUpdate().first();

			return operation(user ? mapUserRow(user, emails) : null, { ...ports, database });
		});
	}

	/**
	 * Bind the email codec the account services built from their environment. Every reader and
	 * writer of account emails goes through the result, so stored ciphertext never leaves it.
	 */
	function bindEmails(emails: AccountEmailCodec) {
		if (emails.isFieldEncryptionEnabled() && !emailLookup) {
			throw new Error(
				'Field encryption needs the users.email_lookup column. Apply the email lookup migration and pass emailLookup: true to defineAccountDirectory, or set FEATURE_FIELD_ENCRYPTION=false.',
			);
		}

		return Object.freeze({
			/** Values for the email columns of a users insert or update. */
			emailColumns: (email: string) => emailColumns(email, emails),
			/** A `where` predicate that finds an account by email. */
			emailWhere: (email: string) => emailWhere(email, emails),
			/** The `withAuthIdentifier` identifier that pins an account by email under RLS. */
			emailIdentifier: (email: string) => emailIdentifier(email, emails),
			/** The plaintext address of a stored email value. */
			revealEmail: (storedEmail: string) => emails.revealEmail(storedEmail),
		});
	}

	/**
	 * The account store of the account services: the email codec and the token pepper bound once,
	 * so there is one directory and no reader can hash a credential with a missing pepper.
	 */
	function bindAccounts(emails: AccountEmailCodec, tokenPepper: string) {
		if (typeof tokenPepper !== 'string' || !tokenPepper.trim()) {
			throw new TypeError('Account services require the token pepper (TOKEN_HASH_PEPPER).');
		}

		const columns = bindEmails(emails);

		return Object.freeze({
			...columns,
			/** The account directory of these ports: lookups, token resolution and credentials. */
			directory: (ports: AccountPersistence) => createAccountDirectory(ports, tokenPepper, emails),
			withAuthIdentifier,
			runWithLockedAuthUser: <T>(
				ports: AccountPersistence,
				id: number,
				operation: (record: AccountRecord | null, child: AccountPersistence) => Promise<T>,
			) => runWithLockedAuthUser(ports, id, operation, emails),
		});
	}

	// Account reads and writes exist only bound to an email codec, so no reader can mistake
	// stored ciphertext for an address.
	return Object.freeze({
		withAuthIdentifier,
		bindEmails,
		bindAccounts,
		rls,
		emailLookup,
		hasTokens: !!ApiToken,
		schema: Object.freeze({ mfa, tenantColumn, passkeys }),
		models: Object.freeze({ user: User, apiToken: ApiToken, oneTimeToken: OneTimeToken }),
	});
}

export type AccountDirectoryDefinition = ReturnType<typeof defineAccountDirectory>;

/** The account store the account services bind: one directory, its locks and its email columns. */
export type AccountStore = ReturnType<AccountDirectoryDefinition['bindAccounts']>;
