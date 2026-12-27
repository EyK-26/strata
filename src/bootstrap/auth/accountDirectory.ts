import { isValidAuthVersion } from '#core/auth/accountState';
import type { AuthUser } from '#core/auth/authContext';
import { verifyAccountPassword } from '#core/auth/password';
import { hashApiToken, readApiToken } from '#core/auth/tokenHash';
import {
	AuthAccountNotFoundError,
	type AuthUserDirectory,
	type AuthUserRecord,
} from '#core/contracts/authUserDirectory';
import type { ScopedPolicy, SelectedSession } from '#core/contracts/persistence';
import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { encryptedColumnsOf, type TableCipher, tableCipher } from '#core/database/encryptedColumns';
import type { Model } from '#core/database/model';
import type { AnyModelClass, AuthoredModelClass } from '#core/database/modelAuthoring';
import { modelEncryptedColumns } from '#core/database/modelAuthoring';

// Only the model identity and the columns consumed by this adapter are required.
// Application models retain their own additional fields and methods.
type AccountModel<R extends { id: number }> = AnyModelClass &
	Omit<AuthoredModelClass<R, 'id', Model<R, 'id'>>, 'prototype'>;

type Stamp = Date | string | null;

type Environment = Readonly<Record<string, string | undefined>>;

export interface AccountColumns {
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

/** An encrypted column's value, or null when there is none or the running keys cannot read it. */
export function readStored(
	reveal: (stored: string) => string,
	stored: string | null | undefined,
): string | null {
	try {
		return stored ? reveal(stored) : null;
	} catch {
		return null;
	}
}

export interface TokenColumns {
	id: number;
	user_id: number;
	tenant_id?: number | null;
	name?: string;
	token_hash: string;
	last_used_at: Stamp;
	expires_at: Stamp;
	abilities: string;
}

export interface OneTimeTokenColumns {
	id: number;
	purpose: string;
	user_id: number;
	token_hash: string;
	expires_at: Stamp;
	consumed_at: Stamp;
	/** The address a verification link was mailed to, stored like `users.email`. */
	email: string | null;
}

export interface AccountModels {
	readonly model: AccountModel<AccountColumns>;
	readonly tokenModel?: AccountModel<TokenColumns>;
	/** Signed-link proofs for email verification and password reset (`auth_one_time_tokens`). */
	readonly oneTimeTokenModel: AccountModel<OneTimeTokenColumns>;
	readonly rls: boolean;
	/**
	 * The users table has an `email_lookup` column: account lookups, uniqueness and the RLS
	 * identifier use it.
	 */
	readonly emailLookup?: boolean;
	/** `users.email` is an encrypted column, found through `email_lookup`. */
	readonly encryptEmail?: boolean;
	/** The users table has the MFA columns (`mfa_secret`, `mfa_enabled`, ...). */
	readonly mfa?: boolean;
	/** The users table has a `tenant_id` column that new accounts take from the request. */
	readonly tenantColumn?: boolean;
	/** The passkey tables exist; a password reset or account claim removes the passkeys. */
	readonly passkeys?: boolean;
}

/** The columns a write of an address sets. */
export interface AccountEmailColumns {
	readonly email: string;
	readonly email_lookup?: string;
}

function normalizeAccountEmail(email: string): string {
	return email.trim().toLowerCase();
}

/**
 * The cipher of the `users` statements that account services write as SQL: the columns the
 * model declares encrypted, and the address when `encryptEmail` is on.
 */
function usersCipher(
	User: AnyModelClass | undefined,
	encryptEmail: boolean,
	environment: Environment,
): TableCipher | undefined {
	const columns = encryptedColumnsOf(User && modelEncryptedColumns(User), encryptEmail);

	return Object.keys(columns).length === 0
		? undefined
		: tableCipher('users', 'id', columns, resolveFieldEncryptionKeyring(environment)?.keyring);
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
function mapUserRow(user: LoadedUser): AccountRecord {
	const version = user.get('auth_version');

	const epoch = isValidAuthVersion(version) ? version : INVALID_AUTH_VERSION;

	return {
		is_active: user.get('is_active') === true && epoch !== INVALID_AUTH_VERSION,
		auth_version: epoch,
		id: Number(user.get('id')),
		name: String(user.get('name') ?? ''),
		email: String(user.get('email') ?? ''),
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
	encryptEmail = false,
	mfa = false,
	tenantColumn = false,
	passkeys = false,
}: AccountModels) {
	if (encryptEmail && !emailLookup) {
		throw new TypeError(
			'encryptEmail needs the users.email_lookup column: pass emailLookup: true to defineAccountDirectory.',
		);
	}

	// Account workflows store reset, verification and other one-time proofs through this model;
	// a directory without it would fail on the first account action instead of at boot.
	const oneTimeTokenModel: unknown = OneTimeToken;

	if (typeof oneTimeTokenModel !== 'function') {
		throw new TypeError('defineAccountDirectory requires oneTimeTokenModel.');
	}

	// Account services write finished hashes through this model; a cast would act on them again.
	if (Reflect.get(Reflect.get(User, '$casts') ?? {}, 'password')) {
		throw new TypeError('The framework hashes account passwords; remove the cast on password.');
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

	/** The columns of a model write: the model layer encrypts an encrypted address. */
	function emailColumns(email: string, cipher: TableCipher | undefined): AccountEmailColumns {
		const address = normalizeAccountEmail(email);

		return emailLookup && !cipher?.columns.has('email')
			? { email: address, email_lookup: address }
			: { email: address };
	}

	/** The stored form, for a statement the model layer does not build. */
	function storedEmailColumns(email: string, cipher: TableCipher | undefined): AccountEmailColumns {
		const columns = emailColumns(email, cipher);

		return cipher ? cipher.seal(columns) : columns;
	}

	/** The predicate that finds an account by email. */
	function emailWhere(identifier: string) {
		return emailLookup ? { email_lookup: identifier } : { email: identifier };
	}

	/** The RLS bypass identifier that pins an account by email. */
	function emailIdentifier(email: string, cipher: TableCipher | undefined): string {
		const address = normalizeAccountEmail(email);

		return cipher?.columns.has('email') ? cipher.lookup('email', address) : address;
	}

	function createAccountDirectory(
		ports: AccountPersistence,
		tokenPepper: string,
		cipher: TableCipher | undefined,
	) {
		async function findUserById(id: number) {
			return await withAuthIdentifier(ports, id, async (database) => {
				const user = await database.model(User).find(id);

				if (!user) {
					throw new AuthAccountNotFoundError();
				}

				return mapUserRow(user);
			});
		}

		async function findUserByEmail(email: string) {
			const identifier = emailIdentifier(email, cipher);

			return await withAuthIdentifier(ports, identifier, async (database) => {
				const user = await database.model(User).where(emailWhere(identifier)).first();

				return user ? mapUserRow(user) : null;
			});
		}

		return {
			async resolveUserFromToken(token: string) {
				if (!ApiToken || !token) {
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

				const record = await withAuthIdentifier(ports, user_id, async (database) => {
					const account = await database.model(User).find(user_id);

					const current = account ? mapUserRow(account) : null;

					if (!current?.is_active) {
						return null;
					}

					// Coalesce writes during bursts. A concurrent touch must never move the timestamp backwards.
					if (credential.touch) {
						await database
							.table(database.model(ApiToken).definition.table)
							.where({
								id: tokenRow.get('id'),
								user_id,
								token_hash: hashed,
								last_used_at: tokenRow.get('last_used_at'),
							})
							.update({
								last_used_at: new Date().toISOString(),
							});
					}

					return current;
				});

				if (!record) {
					return null;
				}

				return {
					id: user_id,
					isActive: record.is_active,
					authVersion: record.auth_version,
					role: record.role,
					mfaEnabled: record.mfa_enabled === true,
					abilities: credential.abilities,
					tokenId: Number(tokenRow.get('id')),
					emailVerifiedAt: record.email_verified_at ?? null,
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
	): Promise<T> {
		return withAuthIdentifier(ports, id, async (database) => {
			const user = await database.model(User).where({ id }).lockForUpdate().first();

			return operation(user ? mapUserRow(user) : null, { ...ports, database });
		});
	}

	/**
	 * Bind the keys of the environment. Every finder and writer of account addresses goes
	 * through the result, so each one stores and looks up the same form.
	 */
	function bindEmails(environment: Environment) {
		return emailsThrough(usersCipher(User, encryptEmail, environment));
	}

	function emailsThrough(cipher: TableCipher | undefined) {
		return Object.freeze({
			/** Values for the email columns of a model insert or update. */
			emailColumns: (email: string) => emailColumns(email, cipher),
			/** The same columns as stored, for raw SQL. */
			storedEmailColumns: (email: string) => storedEmailColumns(email, cipher),
			/** A `where` predicate that finds an account by email. */
			emailWhere: (email: string) => emailWhere(emailIdentifier(email, cipher)),
			/** The `withAuthIdentifier` identifier that pins an account by email under RLS. */
			emailIdentifier: (email: string) => emailIdentifier(email, cipher),
			/** A `users` row for a raw SQL write, with what is encrypted sealed. */
			storedColumns: (row: Readonly<Record<string, unknown>>) => cipher?.seal(row) ?? row,
			/** The name of a stored name value that raw SQL read. */
			revealName: (storedName: string) =>
				cipher ? cipher.open({ name: storedName }).name : storedName,
			/** The address of a stored email value that raw SQL read. */
			revealEmail: (storedEmail: string) =>
				cipher ? cipher.open({ email: storedEmail }).email : storedEmail,
		});
	}

	/**
	 * The account store of the account services: the keys and the token pepper bound once, so
	 * there is one directory and no reader can hash a credential with a missing pepper.
	 */
	function bindAccounts(environment: Environment, tokenPepper: string) {
		if (typeof tokenPepper !== 'string' || !tokenPepper.trim()) {
			throw new TypeError('Account services require the token pepper (TOKEN_HASH_PEPPER).');
		}

		const cipher = usersCipher(User, encryptEmail, environment);

		return Object.freeze({
			...emailsThrough(cipher),
			/** The account directory of these ports: lookups, token resolution and credentials. */
			directory: (ports: AccountPersistence) => createAccountDirectory(ports, tokenPepper, cipher),
			withAuthIdentifier,
			runWithLockedAuthUser,
		});
	}

	return Object.freeze({
		withAuthIdentifier,
		bindEmails,
		bindAccounts,
		rls,
		emailLookup,
		encryptEmail,
		hasTokens: !!ApiToken,
		schema: Object.freeze({ mfa, tenantColumn, passkeys }),
		models: Object.freeze({ user: User, apiToken: ApiToken, oneTimeToken: OneTimeToken }),
	});
}

export type AccountDirectoryDefinition = ReturnType<typeof defineAccountDirectory>;

/** The account store the account services bind: one directory, its locks and its email columns. */
export type AccountStore = ReturnType<AccountDirectoryDefinition['bindAccounts']>;
