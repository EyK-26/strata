/**
 * How the framework stores an account outside a request: in the development seed and in test
 * fixtures. Both write the same row, and under row-level security its workspace membership.
 */

import assert from 'node:assert/strict';

import { hashPassword } from '@getstrata/core/auth/password';
import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { modelTable } from '@getstrata/core/database/model';
import type { TransactionSession } from '@getstrata/core/database/session';

import type { AccountDirectoryDefinition } from './accountDirectory';

type Environment = Readonly<Record<string, string | undefined>>;

interface NewAccount {
	readonly name?: string;
	readonly email: string;
	readonly password: string;
	/** The hash of `password`, when the caller already has it. */
	readonly passwordHash?: string;
	/** Whether the address counts as verified. */
	readonly verified?: boolean;
	/** Columns the application added to its User model, and any framework column to override. */
	readonly attributes?: Readonly<Record<string, unknown>>;
}

interface Membership {
	readonly tenantId: number;
	readonly role: string;
}

interface AccountStorage {
	readonly accounts: AccountDirectoryDefinition;
	readonly environment: Environment;
}

/** Insert the account, and its membership when the application has workspaces. */
async function insertAccount(
	db: TransactionSession,
	{ accounts, environment }: AccountStorage,
	account: NewAccount,
	{ tenantId, role }: Membership,
): Promise<number> {
	const declared: readonly string[] = modelTable(accounts.models.user).columns;

	const unknown = Object.keys(account.attributes ?? {}).filter((key) => !declared.includes(key));

	if (unknown.length > 0) {
		throw new TypeError(`The User model has no column ${unknown.join(', ')}.`);
	}

	const values: Record<string, unknown> = {
		name: account.name ?? 'Test User',
		...accounts.bindEmails(createFieldEncryptionCodec(environment)).emailColumns(account.email),
		password: account.passwordHash ?? (await hashPassword(account.password)),
		email_verified_at: account.verified ? db.dialect.timestampValue(new Date()) : null,
		...(accounts.schema.tenantColumn ? { tenant_id: tenantId } : {}),
		...account.attributes,
	};

	const columns = Object.keys(values);

	const [row] = await db.execute<{ id: number }>({
		text: `INSERT INTO users (${columns.join(', ')}) VALUES (${columns
			.map((_, index) => `$${index + 1}`)
			.join(', ')}) RETURNING id`,
		params: Object.values(values),
	});

	assert(row, 'Account creation returned no row.');

	if (accounts.rls) {
		const [membership] = await db.execute<{ user_id: number }>({
			text: "INSERT INTO workspace_memberships (role, tenant_id, user_id, status) VALUES ($1, $2, $3, 'active') RETURNING user_id",
			params: [role, tenantId, row.id],
		});

		assert(membership, 'Account workspace membership is missing.');
	}

	return row.id;
}

/** The accounts of a seed or a command: created once, and left as they are when the address has one. */
function createSeedAccounts(
	db: TransactionSession,
	storage: AccountStorage,
	tenantId: number,
	/** A line to show the developer once the seed has committed. */
	report: (line: string) => void,
) {
	return Object.freeze({
		async create(account: NewAccount): Promise<{ readonly id: number; readonly created: boolean }> {
			const { emailWhere } = storage.accounts.bindEmails(
				createFieldEncryptionCodec(storage.environment),
			);

			const existing = await db
				.model(storage.accounts.models.user)
				.where(emailWhere(account.email))
				.first();

			if (existing) {
				report(`Skipped ${account.email}: an account has that email.`);

				return Object.freeze({ id: Number(existing.get('id')), created: false });
			}

			const id = await insertAccount(db, storage, account, { tenantId, role: 'member' });

			report(`Created ${account.email}.`);

			return Object.freeze({ id, created: true });
		},
	});
}

export type SeedAccounts = ReturnType<typeof createSeedAccounts>;

const NO_ACCOUNTS: SeedAccounts = Object.freeze({
	create() {
		throw new Error('This application has no auth, so it has no accounts to create.');
	},
});

export type { NewAccount };
export { createSeedAccounts, insertAccount, NO_ACCOUNTS };
