/**
 * How the framework stores an account outside a request: in the development seed and in test
 * fixtures. Both write the same row, and with workspaces its membership.
 */

import assert from 'node:assert/strict';

import { hashPassword } from '#core/auth/password';
import type { ScopedPolicy, SelectedSession } from '#core/contracts/persistence';
import { modelTable } from '#core/database/modelAuthoring';
import type { TransactionSession } from '#core/database/session';
import type { AuthEvents } from '#core/security/securityEvents';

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

interface SeedStorage extends AccountStorage {
	readonly linking: IdentityLinking;
	/** Opens the scope of one account inside the workspace's. */
	readonly policy: ScopedPolicy;
}

interface IdentityLink {
	/** The address of the account. */
	readonly email: string;
	readonly provider: EnterpriseMechanism;
	/** The provider's stable subject: OIDC `sub`, or the SAML subject. */
	readonly subject: string;
}

/** Insert the account, in a scope that may write it: its address, or the operations role. */
async function insertAccount(
	db: SelectedSession,
	{ accounts, environment }: AccountStorage,
	account: NewAccount,
): Promise<number> {
	const declared: readonly string[] = modelTable(accounts.models.user).columns;

	const unknown = Object.keys(account.attributes ?? {}).filter((key) => !declared.includes(key));

	if (unknown.length > 0) {
		throw new TypeError(`The User model has no column ${unknown.join(', ')}.`);
	}

	const values: Record<string, unknown> = {
		name: account.name ?? 'Test User',
		...accounts.bindEmails(environment).emailColumns(account.email),
		password: account.passwordHash ?? (await hashPassword(account.password)),
		email_verified_at: account.verified ? new Date().toISOString() : null,
		...account.attributes,
	};

	const stored = accounts.bindEmails(environment).storedColumns(values);

	const columns = Object.keys(stored);

	const [row] = await db.execute<{ id: number }>({
		text: `INSERT INTO users (${columns.join(', ')}) VALUES (${columns
			.map((_, index) => `$${index + 1}`)
			.join(', ')}) RETURNING id`,
		params: Object.values(stored),
	});

	assert(row, 'Account creation returned no row.');

	return row.id;
}

/** Make an account that was just inserted a member of the workspace. */
async function insertMembership(
	db: TransactionSession,
	{ workspaceId, userId, role }: { workspaceId: number; userId: number; role: string },
): Promise<void> {
	await db.execute({
		text: "INSERT INTO workspace_memberships (role, workspace_id, user_id, status) VALUES ($1, $2, $3, 'active')",
		params: [role, workspaceId, userId],
	});
}

/**
 * Bind an existing account of the workspace to a provider's subject. It only creates: a binding
 * that names this account is left as it is, and any other is refused.
 */
async function linkIdentity(
	db: TransactionSession,
	{ accounts, environment, linking, policy }: SeedStorage,
	workspaceId: number,
	{ email, provider, subject }: IdentityLink,
): Promise<{ readonly linked: boolean; readonly id: number }> {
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

	const { emailWhere } = accounts.bindEmails(environment);

	const user = await db.model(accounts.models.user).where(emailWhere(email)).first();

	const id = Number(user?.get('id'));

	let member = user !== null && user !== undefined;

	if (member && accounts.workspaces) {
		const [membership] = await db.execute<{ user_id: number }>({
			text: 'SELECT user_id FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2',
			params: [workspaceId, id],
		});

		member = membership !== undefined;
	}

	if (!member) {
		throw new Error(`No account of workspace ${workspaceId} has the email ${email}.`);
	}

	// The identity table shows a row to the transaction that names its binding.
	const { inserted, owner } = await accounts.withAuthIdentifier(
		{ database: db, policy },
		bindingKey,
		async (database) => {
			const [inserted] = await database.execute<{ user_id: number }>({
				text: 'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING user_id',
				params: [bindingKey, providerKey, workspaceId, id],
			});

			const [owner] = inserted
				? [inserted]
				: await database.execute<{ user_id: number }>({
						text: 'SELECT user_id FROM auth_external_identities WHERE binding_key = $1',
						params: [bindingKey],
					});

			return { inserted, owner };
		},
	);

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

/** The accounts of a seed or a command: created once, and left as they are when the address has one. */
function createSeedAccounts(
	db: TransactionSession,
	storage: SeedStorage,
	workspaceId: number,
	/** A line to show the developer once the seed has committed. */
	report: (line: string) => void,
) {
	return Object.freeze({
		/** Let an existing account sign in as a subject of the workspace's OIDC or SAML provider. */
		async linkIdentity(link: IdentityLink): Promise<{ readonly linked: boolean }> {
			const { linked, id } = await linkIdentity(db, storage, workspaceId, link);

			report(
				linked
					? `Linked ${link.email} to ${link.provider} (account ${id}).`
					: `Skipped ${link.email}: already linked (account ${id}).`,
			);

			return Object.freeze({ linked });
		},

		async create(account: NewAccount): Promise<{ readonly id: number; readonly created: boolean }> {
			const { accounts, environment, policy } = storage;

			const { emailIdentifier, emailWhere } = accounts.bindEmails(environment);

			const { id, created } = await accounts.withAuthIdentifier(
				{ database: db, policy },
				emailIdentifier(account.email),
				async (database) => {
					const existing = await database
						.model(accounts.models.user)
						.where(emailWhere(account.email))
						.first();

					return existing
						? { id: Number(existing.get('id')), created: false }
						: { id: await insertAccount(database, storage, account), created: true };
				},
			);

			if (created && accounts.workspaces) {
				await accounts.inAccount(db, id, () =>
					insertMembership(db, { workspaceId, userId: id, role: 'member' }),
				);
			}

			report(
				created
					? `Created ${account.email}.`
					: `Skipped ${account.email}: an account has that email.`,
			);

			return Object.freeze({ id, created });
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
export { createSeedAccounts, insertAccount, insertMembership, NO_ACCOUNTS };
