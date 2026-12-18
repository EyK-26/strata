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
	is_admin: boolean | number;
	is_active: boolean | number;
	auth_version: number;
	password: string;
	email_verified_at: Stamp;
	session_valid_after: Stamp;
	mfa_enabled?: boolean | number;
	mfa_secret?: string | null;
	mfa_recovery_codes?: string | null;
}

interface TokenColumns {
	id: number;
	user_id: number;
	token_hash: string;
	last_used_at: Stamp;
	expires_at: Stamp;
	abilities: string;
}

export interface AccountModels {
	readonly model: AccountModel<AccountColumns>;
	readonly tokenModel?: AccountModel<TokenColumns>;
	readonly rls: boolean;
	/**
	 * The users table has an `email_lookup` column: account lookups, uniqueness and the RLS
	 * identifier use it, and field encryption can store `email` as ciphertext.
	 */
	readonly emailLookup?: boolean;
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

function mapUserRow(user: LoadedUser, emails: AccountEmailCodec): AccountRecord {
	const active = user.get('is_active');

	const version = user.get('auth_version');

	if (
		(active !== true && active !== false && active !== 0 && active !== 1) ||
		typeof version !== 'number' ||
		!Number.isSafeInteger(version) ||
		version < 0
	) {
		throw new Error(
			'Account state missing or invalid. Apply the account-state migration before deploying auth readers.',
		);
	}

	return {
		is_active: active === true || active === 1,
		auth_version: version,
		id: Number(user.get('id')),
		name: String(user.get('name') ?? ''),
		email: emails.revealEmail(String(user.get('email') ?? '')),
		role: accountRole(user.get('is_admin'), user.get('mfa_enabled'), user.get('email_verified_at')),
		email_verified_at: asTimestamp(user.get('email_verified_at')),
		password: String(user.get('password') ?? ''),
		mfa_enabled: user.get('mfa_enabled') === true || user.get('mfa_enabled') === 1,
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
	rls,
	emailLookup = false,
}: AccountModels) {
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
		tokenPepper: string | undefined,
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

				const hashed = hashApiToken(token, tokenPepper ?? '');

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
			createAccountDirectory: (ports: AccountPersistence, tokenPepper?: string) =>
				createAccountDirectory(ports, tokenPepper, emails),
			runWithLockedAuthUser: <T>(
				ports: AccountPersistence,
				id: number,
				operation: (record: AccountRecord | null, child: AccountPersistence) => Promise<T>,
			) => runWithLockedAuthUser(ports, id, operation, emails),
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

	// Account reads and writes exist only bound to an email codec, so no reader can mistake
	// stored ciphertext for an address.
	return Object.freeze({
		withAuthIdentifier,
		bindEmails,
		rls,
		emailLookup,
		hasTokens: !!ApiToken,
	});
}
