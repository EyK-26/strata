/**
 * How the framework stores an account outside a request: in the development seed and in test
 * fixtures. Both write the same row, and under row-level security its workspace membership.
 */

import assert from 'node:assert/strict';

import { hashPassword } from '@getstrata/core/auth/password';
import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { modelTable } from '@getstrata/core/database/model';
import type { TransactionSession } from '@getstrata/core/database/session';
import type { AuthEvents } from '@getstrata/core/security/securityEvents';

import type { AccountDirectoryDefinition } from './accountDirectory';
import { recordAuthEventAfterCommit } from './authEvents';
import { enterpriseIdentityBinding, type EnterpriseMechanism } from './enterpriseIdentity';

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

/** What linking a single sign-on identity takes from the application's configuration. */
interface IdentityLinking {
	/** The workspace's connection; undefined without one. */
	readonly target: (
		workspaceId: number,
		mechanism: EnterpriseMechanism,
	) =>
		| { readonly identityScope: string; readonly acceptsSubject: (subject: string) => boolean }
		| undefined;
	readonly events: AuthEvents;
}

interface IdentityLink {
	/** The address of the account. */
	readonly email: string;
	readonly provider: EnterpriseMechanism;
	/** The provider's stable subject: OIDC `sub`, or the SAML subject. */
	readonly subject: string;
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

/**
 * Bind an existing account of the workspace to a provider's subject. It only creates: a binding
 * that names this account is left as it is, and any other is refused.
 */
async function linkIdentity(
	db: TransactionSession,
	storage: AccountStorage,
	linking: IdentityLinking,
	workspaceId: number,
	{ email, provider, subject }: IdentityLink,
): Promise<{ readonly linked: boolean; readonly id: number }> {
	const { accounts, environment } = storage;

	const target = linking.target(workspaceId, provider);

	if (!target) {
		throw new Error(`Workspace ${workspaceId} has no ${provider} connection.`);
	}

	if (subject.trim() !== subject) {
		throw new Error('A subject has no surrounding whitespace.');
	}

	if (!target.acceptsSubject(subject)) {
		throw new Error(
			`Sign-in would refuse that ${provider} subject. Without SAML_SUBJECT_ATTRIBUTE it is an opaque NameID, not an address.`,
		);
	}

	const { bindingKey, providerKey } = enterpriseIdentityBinding(
		workspaceId,
		provider,
		target.identityScope,
		subject,
	);

	const { emailWhere } = accounts.bindEmails(createFieldEncryptionCodec(environment));

	const user = await db.model(accounts.models.user).where(emailWhere(email)).first();

	const id = Number(user?.get('id'));

	let member = user !== null && user !== undefined;

	if (member && accounts.rls) {
		const [membership] = await db.execute<{ user_id: number }>({
			text: 'SELECT user_id FROM workspace_memberships WHERE tenant_id = $1 AND user_id = $2',
			params: [workspaceId, id],
		});

		member = membership !== undefined;
	} else if (member && accounts.schema.tenantColumn) {
		member = Number(user?.get('tenant_id')) === workspaceId;
	}

	if (!member) {
		throw new Error(`No account of workspace ${workspaceId} has the email ${email}.`);
	}

	// The identity table shows a row to the transaction that names its binding.
	const name = (identifier: string) =>
		db.execute({
			text: "SELECT set_config('app.bypass_identifier', $1, true)",
			params: [identifier],
		});

	await name(bindingKey);

	const [inserted] = await db.execute<{ user_id: number }>({
		text: 'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING user_id',
		params: [bindingKey, providerKey, workspaceId, id],
	});

	const [owner] = inserted
		? [inserted]
		: await db.execute<{ user_id: number }>({
				text: 'SELECT user_id FROM auth_external_identities WHERE binding_key = $1',
				params: [bindingKey],
			});

	await name('');

	if (!owner) {
		throw new Error(`${email} is already linked to another ${provider} subject.`);
	}

	if (Number(owner.user_id) !== id) {
		throw new Error(`That ${provider} subject is linked to another account.`);
	}

	if (inserted) {
		recordAuthEventAfterCommit(db, linking.events, 'provisioning', 'success', provider);
	}

	return { linked: inserted !== undefined, id };
}

interface SeedStorage extends AccountStorage {
	readonly linking: IdentityLinking;
}

/** The accounts of a seed or a command: created once, and left as they are when the address has one. */
function createSeedAccounts(
	db: TransactionSession,
	storage: SeedStorage,
	tenantId: number,
	/** A line to show the developer once the seed has committed. */
	report: (line: string) => void,
) {
	return Object.freeze({
		/** Let an existing account sign in as a subject of the workspace's OIDC or SAML provider. */
		async linkIdentity(link: IdentityLink): Promise<{ readonly linked: boolean }> {
			const { linked, id } = await linkIdentity(db, storage, storage.linking, tenantId, link);

			report(
				linked
					? `Linked ${link.email} to ${link.provider} (account ${id}).`
					: `Skipped ${link.email}: already linked (account ${id}).`,
			);

			return Object.freeze({ linked });
		},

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

const refuseAccounts = (): never => {
	throw new Error('This application has no auth, so it has no accounts.');
};

const NO_ACCOUNTS: SeedAccounts = Object.freeze({
	linkIdentity: refuseAccounts,
	create: refuseAccounts,
});

export type { IdentityLink, IdentityLinking, NewAccount };
export { createSeedAccounts, insertAccount, NO_ACCOUNTS };
